"""pipeline.py — PRD Analysis 统一 CLI（V2.0 锚点线）。

thin dispatcher，由 yxspec-prd-analysis skill 显式调用。
每个子命令是确定性 Python 步骤；AI 仅在 Extract/Generate/Review Worker 派发时使用。

核心流水线:
  gate               --config <yaml>
  build-anchor-index --config <yaml>  [--out <json>]   # 6 大板块锚点模板索引
  gen-batch-plan     --config <yaml>  [--out <yaml>]
  gen-briefs         --config <yaml>  --batch-plan <yaml>  [--out-dir <dir>]
  gen-worker-prompts --config <yaml> --batch-plan <yaml> --mode <mode>  [--out <json>]
  merge              --config <yaml>  --batch-plan <yaml>  --partial-dir <dir>  [--out <md>]
  verify             --config <yaml>  --prd <md>  --merged <md>  [--report <md>]
  validate-config    --config <yaml>

V2.0（2026-08-29/30）：指纹树 → 锚点线。数据源 = anchor-templates/ 6 大板块模板 +
anchor_index.json；条目主键 anchor_id。
方案对齐 swe-analysis-pipeline pipeline.py V2.9 架构。
"""

from __future__ import annotations
import argparse
import json
import os
import re
import shutil
import sys
from collections import defaultdict
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))

import yaml

import config as cfg_mod
import anchor_index
import partial_io
import domains
import batch_plan
import brief_gen
import merger
import worker_prompt
import verifier
import coverage_check
import recall_check


# ── 锚点线共享原语（V2.0）──────────────────────────────────────────────────
# 安全网锚点值（非真实锚点 ID，保留不丢弃语义）
_SAFE_ANCHORS = ("UNANCHORED", "UNMATCHED")


def _entry_anchor(e):
    """读条目锚点主键（锚点线字段 anchor_id；读侧兜底旧 fingerprint 字段）。"""
    return str((e or {}).get("anchor_id") or (e or {}).get("fingerprint") or "").strip()


def _is_safe_anchor(aid) -> bool:
    """条目未锚定/未匹配（安全网值）判定。"""
    return (not aid) or str(aid).strip() in _SAFE_ANCHORS


# ── 双文档发布（正文 + 单独附录）────────────────────────────────────────
# 终态：canonical specs/prd/prd-{id}.md 只含正文（第1~8章，供后道/人读）；
# specs/prd/prd-{id}-appendix.md 为单独附录（A.1 统计 / A.2 OI / A.6 锚点映射等）；
# extracted/prd/prd-{id}.full.md 为「正文+附录」全量稿（机器验证/审查对象，过程数据）。
# 验证族（verify/sign-off/recall/diff/gen-review-prompt）默认读全量稿，保证依赖
# 正文附录的 RQ/GQ 门（GQ-5b/RQ-8/RQ-9c/GQ-8/RQ-9e 等）语义不因拆版而失效。


def _prd_full_path(config, project_id=None):
    """全量稿（正文+附录）默认路径：extracted/prd/prd-{id}.full.md。"""
    pid = project_id or config.get("_project_id") or config.get("spec_id", "")
    return os.path.join(config.get("extracted_dir", "project/inputs/extracted/prd"),
                        f"prd-{pid}.full.md")


def _prd_appendix_path(config, project_id=None):
    """单独附录文档默认路径：specs/prd/prd-{id}-appendix.md。"""
    pid = project_id or config.get("_project_id") or config.get("spec_id", "")
    specs = config.get("specs_dir") or "project/specs/prd"
    return os.path.join(specs, f"prd-{pid}-appendix.md")


# ────────────────────────────────────────────────────────────────────────────
def cmd_gate(args):
    """Step 1: 前置条件检查。"""
    print("=" * 60)
    print("PRD Analysis -- Gate Check")
    print("=" * 60)

    errors = []

    # 1. 加载配置
    try:
        config = cfg_mod.load_config(args.config)
    except FileNotFoundError as e:
        print(f"[FAIL] {e}")
        return 1

    # 2. parse-summary 存在
    ps = Path(config["parse_summary"])
    if not ps.exists():
        errors.append(f"parse-summary missing: {ps}")
    else:
        print(f"[PASS] parse-summary: {ps}")

    # 3. parsed/ 目录存在且含 .md
    pd = Path(config["parsed_dir"])
    md_files = list(pd.glob("**/*.md")) if pd.exists() else []
    if not md_files:
        errors.append(f"parsed/ directory has no .md files: {pd}")
    else:
        print(f"[PASS] parsed/: {len(md_files)} .md files")

    # 4. 锚点模板目录 + 功能模板存在（锚点线 V2.0）
    at = Path(config["anchor_templates"])
    if not at.exists():
        errors.append(f"anchor templates dir missing: {at}")
    else:
        print(f"[PASS] anchor_templates: {at}")
        # UF-20260921-002：原 `_pt or "tbox"` 会拿 tbox 模板去校验 → 空配置假绿。
        # 改为先解析（空即报错进 errors），再做存在性检查。
        try:
            _pt = cfg_mod.resolve_product_type(config)
        except ValueError as _e:
            errors.append(str(_e))
            _pt = ""
        if _pt:
            _func = at / anchor_index.FUNCTION_TEMPLATE_FMT.format(product_type=_pt)
            if not _func.exists():
                errors.append(f"function anchor template missing: {_func}（product_type={_pt}）")
            else:
                print(f"[PASS] function template: {_func.name}（product_type={_pt}）")

    # 4b. 锚点模板可加载性 + anchor_id 唯一性（加载即校验，失败即阻塞）
    if not errors:
        try:
            _ai, _kw, _doms, _meta = anchor_index.load_anchor_templates(
                str(at), cfg_mod.resolve_product_type(config))
            print(f"[PASS] anchor load: {len(_ai)} anchors / {len(_doms)} categories "
                  f"/ form_excluded {len(_meta['form_excluded'])}")
            # form_factor 显示用加载后的权威解析值（含 anchor-common product_type_mapping
            # 映射，如 bcm→tbox / ic→idc；与 build-anchor-index 实际裁剪口径一致）
            print(f"[INFO] form_factor: {_meta['form_factor']}"
                  f"（product_type={_meta['product_type']}，NFR applies_to 裁剪用）")
        except Exception as e:
            errors.append(f"anchor templates load failed: {e}")

    # 5. spec_id 可派生
    try:
        sid = cfg_mod.derive_spec_id()
        print(f"[PASS] spec_id: {sid}")
    except Exception as e:
        errors.append(f"spec_id derivation failed: {e}")

    # 6. 约束文件检查
    for cf in config.get("constraint_files", []):
        if not Path(cf).exists():
            errors.append(f"constraint file missing: {cf}")
        else:
            print(f"[PASS] constraint_file: {cf}")

    # 7. F0: 模板 vs SOR 预扫描（预防锚点覆盖缺失）
    # 扫描 SOR parsed 目录的章节标题，与锚点类别关键词交叉检查
    # 只产生 WARNING，不阻塞 gate（即使有 unmatched section 也继续）
    if config.get("enable_f0_gap_scan", True):
        try:
            import pre_extract_gap_scan as f0
            f0_result = f0.run_gap_scan(
                parsed_dir=config["parsed_dir"],
                anchor_templates_dir=config["anchor_templates"],
                product_type=cfg_mod.resolve_product_type(config),
                enum_row_scan=bool(config.get("enable_enum_row_scan", True)),  # W1
                exclude_patterns=(config.get("f0", {}) or {}).get("enum_row_exclude_files"),  # T6
                verbose=False,  # gate 自行 UTF-8 打印（避免 GBK 控制台乱码双路输出）
                extracted_dir=config.get("extracted_dir"),  # gap_registry 与产出目录同源
            )
            unmatched = f0_result.get("unmatched", [])
            weak = f0_result.get("weak_matches", [])
            zero_hit = f0_result.get("zero_hit_categories", [])
            if unmatched:
                print(f"\n  [WARN] [F0] {len(unmatched)} SOR sections have NO matching template domain:")
                for g in unmatched[:5]:
                    print(f"    - {g['section'][:80]}")
                if len(unmatched) > 5:
                    print(f"    ... and {len(unmatched)-5} more")
                print(f"  → Consider adding anchors before Extract to prevent UNMATCHED drift")
            if weak:
                print(f"  [INFO] [F0] {len(weak)} SOR sections have WEAK template match (score < 0.30)")
            # FB-PRD-MAND-001：类别级零命中预警（证据驱动召回仪表，冷启动必看）
            if zero_hit:
                print(f"\n  [WARN] [F0][ZERO-HIT] {len(zero_hit)} template categories have ZERO "
                      f"effective match across all SOR docs:")
                for g in zero_hit[:8]:
                    print(f"    - {g['type_code']}:{g['domain_code']} {g['name']}")
                if len(zero_hit) > 8:
                    print(f"    ... and {len(zero_hit) - 8} more")
                print(f"  → 人工二选一：确认本项目不含该域 / 补 keywords 或登记 golden-claims 必保断言")
        except Exception as e:
            print(f"  [WARN] [F0] gap scan skipped: {e}")

    # 8. P-5: 产出存在性 + SHA 检测（防非 git 环境下产出丢失无法察觉）
    # 关键产出目录已有历史产物 → 打印 SHA-256 摘要，供编排器与上次运行比对，
    # 检测产物是否丢失/变更（两项目均曾因产出丢失全量重跑，~1h 成本）。
    import hashlib as _hashlib
    for _name in ("extracted_dir", "specs_dir"):
        _d = config.get(_name)
        _dpath = Path(_d) if _d else None
        if _dpath is None or not _dpath.exists():
            print(f"  [WARN] [P-5] {_name} 目录不存在: {_dpath}（首次运行可忽略）")
            continue
        _files = sorted(
            p for p in _dpath.rglob("*")
            if p.is_file() and p.suffix.lower() in (".md", ".json", ".yaml", ".yml")
        )
        if not _files:
            print(f"  [WARN] [P-5] {_name} 目录为空: {_dpath}")
            continue
        _h = _hashlib.sha256()
        for _f in _files:
            _h.update(_f.relative_to(_dpath).as_posix().encode("utf-8"))
            try:
                _h.update(_f.read_bytes())
            except Exception:
                pass
        print(f"  [PASS] [P-5] {_name}: {len(_files)} files, sha256={_h.hexdigest()[:16]}")

    # 9. P-5: git 状态检测（非 git 环境产出易丢）
    _git_marker = Path(".git")
    if not _git_marker.exists():
        print("  [WARN] [P-5] 当前目录非 git 仓库（产出无版本控制，丢失后不可回退）")
        print("         → 建议脚手架启用 git init；或定期人工备份 extracted/specs 产出")

    # 10. W9(2026-08-18；锚点线 V2.0 改数据源): 锚点索引冷启动告警
    # 框架质量强依赖项目成熟度：新项目首轮冷启动，GAP/UNANCHORED 必然高企，
    # verify PASS 不代表召回合格。显式横幅防止首轮使用者误读绿灯。
    try:
        _aidx9_path = os.path.join(config["extracted_dir"], "anchor_index.json")
        _anchor_n = 0
        if os.path.exists(_aidx9_path):
            _aidx9 = json.loads(Path(_aidx9_path).read_text(encoding="utf-8"))
            _anchor_n = int(_aidx9.get("total_anchors", 0)) or len(_aidx9.get("entries", {}) or {})
        _pid9 = config.get("_project_id", "")
        # 2026-09-16: 移除非产物 auto_anchor_result.json（auto-anchor 子命令 V2.0 已移除、
        # 全库无写入方 → 该分支恒 False，不改变语义）
        _has_history = os.path.exists(
            os.path.join(config["extracted_dir"], f"verify-{_pid9}.json")
        ) if _pid9 else False
        _anchor_threshold = int(config.get("cold_start", {}).get("min_anchors", 100))
        _cold = (_anchor_n > 0 and _anchor_n < _anchor_threshold) or not _has_history
        _gate_dir = os.path.join(config["extracted_dir"], verifier.GATE_RESULTS_DIRNAME)
        Path(_gate_dir).mkdir(parents=True, exist_ok=True)
        _cs = {
            "generated_at": partial_io.now_ts(),
            "cold_start": _cold,
            "anchor_count": _anchor_n,
            "min_anchors": _anchor_threshold,
            "has_run_history": _has_history,
        }
        _tmp_cs = os.path.join(_gate_dir, "cold-start.json.tmp")
        Path(_tmp_cs).write_text(json.dumps(_cs, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(_tmp_cs, os.path.join(_gate_dir, "cold-start.json"))
        if _cold:
            print(f"\n  !!! [W9][COLD-START] 锚点线冷启动（anchors={_anchor_n} < {_anchor_threshold} 或无运行历史）")
            print("      预期 GAP/UNANCHORED 高企，verify PASS 不代表召回合格。")
            print("      → 建议先跑 recall-check 建 golden set 抽样断言（W8），A.2 待归类项需人工消化。")
    except Exception as _w9e:
        print(f"  [WARN] [W9] cold-start 检测跳过: {_w9e}")

    if errors:
        print(f"\n[FAIL] GATE FAILED -- {len(errors)} errors:")
        for e in errors:
            print(f"  - {e}")
        return 1

    print("\n[PASS] GATE PASSED")
    return 0


def cmd_build_anchor_index(args):
    """Step 2: 构建锚点索引（锚点线 V2.0，替代 build-fp-index）。"""
    config = cfg_mod.load_config(args.config)
    out = args.out or os.path.join(config["extracted_dir"], "anchor_index.json")

    print(f"构建锚点索引: {config['anchor_templates']}（product_type={config.get('product_type')}）")
    result = anchor_index.build_anchor_index_file(
        config["anchor_templates"], out,
        product_type=cfg_mod.resolve_product_type(config),
        form_factor=str(config.get("form_factor", "") or ""),
        overlay_path=str(config.get("anchor_overlay", "") or ""),
    )

    print(f"  Total anchors:   {result['total_anchors']}")
    if result.get("overlay_added"):
        print(f"  [K-AG] overlay 并入: {result['overlay_added']} 个 auto-anchor")
    print(f"  Total domains:   {result['total_domains']}")
    print(f"  FORM-EXCLUDED:   {result['total_excluded']}（form_factor={result['form_factor']}）")
    for tc, ts in sorted(result["type_summary"].items()):
        print(f"  {tc}: {ts['domains']} categories, {ts['anchors']} anchors ({ts['mandatory_anchors']} mandatory)")

    print(f"\n[PASS] anchor_index.json -> {out}")
    return 0



# ── F-17(2026-09-16)：judge-prep 分片切分（slice_path 分片包）──────────────
# V2.2 契约要求 merge-judge worker 的【唯一输入】是 ≤20KB 的 slice_path 分片包
# （零全量读取），但框架内 slice_path 零实现、judge-prep 亦无切分选项
# ⇒ 编排器只能自行切分（此前靠临时脚本，不可复现）。在此固化。
_JUDGE_SLICE_GROUPS = {
    "A": ["manual_review_dups", "semantic_divergence_groups",
          "cross_anchor_same_values", "cross_domain_dups"],
    "B": ["unmatched_high_confidence"],
    "C": ["cross_source_conflicts"],
    "D": ["anchor_dups"],
}
_JUDGE_SLICE_MAX_BYTES = 20 * 1024


def _split_judge_prep(prep_path: str, split_dir: str) -> Dict[str, Any]:
    """按 V2.2 组 A/B/C/D 把 adjudicate-prep.json 切成 ≤20KB 分片包。

    ⚠ 装箱必须按【实际渲染体积】判定：indent=2 对深层嵌套的膨胀远超预估，
      用紧凑 JSON 测体积会低估 ~2x 从而超限（首次实现即踩此坑，故此处逐次实测）。
    Returns: {"groups": [...], "total_slices": N, "total_items": M}
    """
    prep = json.loads(Path(prep_path).read_text(encoding="utf-8"))
    base = {"adjudication_priority_hint": prep.get("adjudication_priority_hint", ""),
            "group": ""}
    Path(split_dir).mkdir(parents=True, exist_ok=True)

    def _rendered(items, gname):
        doc = dict(base)
        doc["group"] = gname
        doc["slice_index"] = 1
        doc["slice_total"] = 1
        doc["items"] = items
        return len(json.dumps(doc, ensure_ascii=False, indent=2).encode("utf-8"))

    groups_out, total_slices, total_items = [], 0, 0
    for gname, keys in _JUDGE_SLICE_GROUPS.items():
        items = []
        for k in keys:
            for it in (prep.get(k) or []):
                items.append({"category": k, "item": it})
        if not items:
            groups_out.append({"group": gname, "slices": [], "items": 0})
            continue
        slices, cur = [], []
        for it in items:
            if cur and _rendered(cur + [it], gname) > _JUDGE_SLICE_MAX_BYTES:
                slices.append(cur)
                cur = []
            cur.append(it)
        if cur:
            slices.append(cur)
        names = []
        for i, sl in enumerate(slices, 1):
            doc = dict(base)
            doc["group"] = gname
            doc["slice_index"] = i
            doc["slice_total"] = len(slices)
            doc["items"] = sl
            _p = Path(split_dir) / f"slice-{gname}-{i:02d}.json"
            _p.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            names.append({"file": str(_p).replace("\\", "/"),
                          "items": len(sl), "bytes": _p.stat().st_size})
        groups_out.append({"group": gname, "slices": names, "items": len(items)})
        total_slices += len(slices)
        total_items += len(items)

    manifest = {"groups": groups_out, "total_slices": total_slices,
                "total_items": total_items,
                "max_bytes": _JUDGE_SLICE_MAX_BYTES,
                "counts": prep.get("counts", {})}
    (Path(split_dir) / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def cmd_judge_prep(args):
    # UNIF-06：prep 扩 7 类切片（+drift 报告 + 锚点索引，供内联 snippet 与域锚点候选）
    """FB-PRD-MASTER-001/K-15（M-05）：merge 语义裁决候选提取（确定性）。"""
    import adjudicate
    config = cfg_mod.load_config(args.config)
    merged = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    out = args.out or os.path.join(config["extracted_dir"], "adjudicate-prep.json")
    if not os.path.isfile(merged):
        print(f"[FAIL][K-15] merged 不存在: {merged}")
        return 2
    s = adjudicate.prep_candidates(
        merged, out,
        drift_path=os.path.join(config["extracted_dir"], "merge-drift-report.md"),
        anchor_index_path=os.path.join(config["extracted_dir"], "anchor_index.json"),
        # F-18(2026-09-16): 传入真实裁决基准值（原实现只写"由 config 提供"的指针，
        # 而 worker 被 UNIF-07 禁止读 config → 无法引用）
        priority_hint=str((config.get("merge", {}) or {}).get("adjudication_priority", "")))
    print(f"[K-15] 裁决候选: 跨锚点同值组 {s['cross_anchor']}｜语义分歧组 {s['divergence']}"
          f"｜高置信 UNMATCHED {s['unmatched_high']}")
    print(f"[UNIF-06] 新增切片: manual_review {s['manual_review']}｜auto_merge {s['auto_merge']}"
          f"｜anchor_dups {s['anchor_dups']}(entries {s['anchor_dup_entries']})"
          f"｜cross_source {s['cross_source']}｜cross_domain {s['cross_domain']} → {out}")
    # F-17(2026-09-16)：可选切分 —— 产出 merge-judge worker 的 ≤20KB 分片包
    _split_out = getattr(args, "split_out", "") or ""
    if _split_out:
        _mf = _split_judge_prep(out, _split_out)
        print(f"[F-17] 分片包: {_mf['total_slices']} 片 / {_mf['total_items']} 条 → {_split_out}")
        _over = [(x["file"], x["bytes"]) for g in _mf["groups"] for x in g["slices"]
                 if x["bytes"] > _mf["max_bytes"]]
        if _over:
            print(f"  [WARN] {len(_over)} 片超 {_mf['max_bytes']}B（单条本身过大，无法再切）")
        for g in _mf["groups"]:
            print(f"  组 {g['group']}: {g['items']} 条 → {len(g['slices'])} 片")
    return 0


def cmd_pre_gate(args):
    """UNIF-09 L0 前置闸门（FB-PRD-UNIFIED-001 V2.2，merge 后 generate 前）：

    ① source_loop 全量回环（含 UNIF-09 AC 数值 token 扩展——臆造值 merge 层拦截）
    ② RQ-8 自创 param（复用 verifier._check_rq8_hallucination，输入本就是 merged，零适配）
    ③ GQ-8 必填参数缺失（merged 版审计：value_anchors 必填集 × merged params）
    FAIL 项输出清单 → 编排器打回对应 partial 修复；不阻塞降级路径（--no-strict 转 WARNING）。
    """
    import source_loop
    config = cfg_mod.load_config(args.config)
    merged = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    waiver = getattr(args, "waiver", "") or os.path.join(
        "project", "config", "source-loop-waiver.yaml")
    report_out = args.out or os.path.join(config["extracted_dir"], "pre-gate-report.json")
    if not os.path.isfile(merged):
        print(f"[FAIL][UNIF-09] merged 不存在: {merged}")
        return 2

    print("=" * 60)
    print("Pre-Gate (L0) -- source_loop(AC) / RQ-8 / GQ-8")
    print("=" * 60)
    gate = {"generated_at": None, "passed": True, "sections": {}}

    from datetime import datetime as _dt
    gate["generated_at"] = _dt.now().strftime("%Y-%m-%d %H:%M:%S")

    # ① source_loop（含 AC token）
    _sl = source_loop.run_check(".", merged, waiver_path=waiver)
    gate["sections"]["source_loop"] = {
        "total": _sl["total"], "ok": _sl["ok"], "values_checked": _sl["values_checked"],
        "loop_fail_rate": _sl["loop_fail_rate"],
        "ac_fail_entries": sum(1 for f in _sl["loop_fail"]
                               if any(str(x.get("param", "")).startswith("ac::")
                                      for x in f["loop_fail"])),
        "fails": [{"req_id": f["req_id"],
                   "items": [{"param": x["param"], "value": x["value"]}
                             for x in f["loop_fail"][:6]]} for f in _sl["loop_fail"][:40]],
    }
    print(f"  source_loop: {_sl['ok']}/{_sl['total']} ok, loop_fail_rate={_sl['loop_fail_rate']}")

    # ② RQ-8 自创 param（输入=merged_data，复用既有检查器）
    _rq8_items = []
    try:
        _text = Path(merged).read_text(encoding="utf-8")
        _i = _text.find("{")
        _merged_data, _ = json.JSONDecoder().raw_decode(_text[_i:])
        _rq8_items = verifier._check_rq8_hallucination(_merged_data, config) or []
    except Exception as _e:
        gate["sections"]["rq8_error"] = str(_e)
    gate["sections"]["rq8_self_created_params"] = {
        "count": len(_rq8_items),
        "items": [{"req_id": str(s[0]), "param": str(s[1])} for s in _rq8_items[:40]],
    }
    print(f"  RQ-8 自创 param: {len(_rq8_items)}")

    # ③ GQ-8 必填参数缺失（merged 版：value_anchors 必填集 × merged params）
    _gq8_items = []
    try:
        _schemas = verifier._load_slot_schemas(config)
        for _e in (_merged_data.get("entries") or []):
            if not isinstance(_e, dict):
                continue
            _aid = str(_e.get("anchor_id", "") or "")
            if _aid not in _schemas:
                continue
            _pv = _e.get("params") or {}
            for _need in sorted(_schemas[_aid]):
                _val = str((_pv.get(_need) or {}).get("value", "")
                           if isinstance(_pv.get(_need), dict) else (_pv.get(_need) or ""))
                if not _val.strip() or any(
                        re.search(p, _val) for p in verifier._PLACEHOLDER_PATTERNS):
                    _gq8_items.append({"req_id": _e.get("req_id", ""), "anchor_id": _aid,
                                       "param": _need})
    except Exception as _e2:
        gate["sections"]["gq8_error"] = str(_e2)
    gate["sections"]["gq8_missing_required"] = {"count": len(_gq8_items),
                                                "items": _gq8_items[:40]}
    print(f"  GQ-8 必填缺失: {len(_gq8_items)}")

    # 门禁判定（--no-strict：只报告不 FAIL——降级路径不阻塞）
    _sl_bad = _sl["loop_fail_rate"] > 0 and not args.no_strict
    if _sl_bad or (_rq8_items and not args.no_strict):
        gate["passed"] = False
    if not gate["passed"]:
        print("  [FAIL] 前置闸门未过——FAIL 项打回对应 partial 修复（详见 pre-gate-report.json）")
    Path(report_out).parent.mkdir(parents=True, exist_ok=True)
    Path(report_out).write_text(json.dumps(gate, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"  -> {report_out}  ({'PASS' if gate['passed'] else 'FAIL'})")
    return 0 if gate["passed"] else 1


def cmd_judge_apply(args):
    """FB-PRD-MASTER-001/K-15（M-05）：按 merge-judge-worker 裁决 JSON 执行合并（脚本执行）。"""
    import adjudicate
    config = cfg_mod.load_config(args.config)
    merged = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    if not os.path.isfile(merged) or not os.path.isfile(args.adjudication):
        print("[FAIL][K-15] merged 或 adjudication 文件不存在")
        return 2
    s = adjudicate.apply_adjudication(
        merged, args.adjudication,
        out_merged=args.out or merged,
        out_audit=args.audit or os.path.join(config["extracted_dir"], "adjudicate-audit.json"))
    print(f"[K-15] 裁决执行: {s['applied']}｜决策总数 {s['total_decisions']}｜合并后条目 {s['entries_after']}")
    print("  audit -> " + (args.audit or os.path.join(config["extracted_dir"], "adjudicate-audit.json")))
    return 0



def cmd_anchor_gen_prep(args):
    """FB-PRD-ANCHOR-GEN-001/K-AG2（P1）：PENDING 收集 + 簇级聚类（确定性）。"""
    import anchor_gen
    config = cfg_mod.load_config(args.config)
    merged = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    out = args.out or os.path.join(config["extracted_dir"], "anchor-gen-candidates.json")
    ag = config.get("anchor_gen", {}) or {}
    s = anchor_gen.prep_clusters(
        merged, out,
        judge_dir=os.path.join(config["extracted_dir"], "domain_judge_results"),
        min_cluster=int(ag.get("min_cluster", 2)))
    print(f"[K-AG] PENDING {s['pending']} 条 → 簇 {s['clusters']}（≥min_cluster）｜单条 {s['singletons']} → {out}")
    return 0


def cmd_anchor_gen_apply(args):
    """FB-PRD-ANCHOR-GEN-001/K-AG2：校验 anchor-worker 裁决 + ID 分配 + overlay 落库 + merged 回填。"""
    import anchor_gen
    config = cfg_mod.load_config(args.config)
    merged = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    aidx = args.anchor_index or os.path.join(config["extracted_dir"], "anchor_index.json")
    overlay = args.overlay or config.get("anchor_overlay", "")
    if not overlay:
        print("[FAIL][K-AG] config 缺 anchor_overlay 路径")
        return 2
    ag = config.get("anchor_gen", {}) or {}
    # 域白名单 = 锚点索引 type:domain 全集（封闭词表，脚本派生，零 AI 自创）
    _idx = json.loads(open(aidx, encoding="utf-8").read()).get("entries", {})
    wl = sorted({f"{e.get('type_code')}:{e.get('domain')}" for e in _idx.values()})
    v = anchor_gen.validate_and_allocate(
        args.decisions, aidx, overlay, wl,
        sim_max_jaccard=float(ag.get("sim_max_jaccard", 0.5)))
    print(f"[K-AG] 校验通过 {len(v['valid'])}｜驳回 {len(v['errors'])}")
    for e_ in v["errors"][:5]:
        print(f"  - 驳回: {e_['error']}")
    r = anchor_gen.apply_decisions(
        v, merged, overlay,
        log_path=args.log or os.path.join(config["extracted_dir"], "anchor-gen-log.jsonl"))
    print(f"[K-AG] overlay 新增 {r['overlay_added']}｜回填 {r['assigned']}｜驳回累计 {r['errors']}")
    print("  提示：重跑 build-anchor-index 使 overlay 并入索引")
    return 0


def cmd_source_loop_check(args):
    """FB-PRD-MASTER-001/K-23（M-13）：来源回环全量校验门。

    对 merged 每条目 derived_from{file,section} × params 值做归一化 grep 回环；
    失环率 >0（白名单外）→ exit 3。纯脚本、零 AI（红线①）。
    """
    import source_loop
    config = cfg_mod.load_config(args.config)
    merged = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    waiver = args.waiver or os.path.join("project", "config", "source-loop-waiver.yaml")
    out = args.out or os.path.join(config["extracted_dir"], "source-loop-report.json")

    if not os.path.isfile(merged):
        print(f"[FAIL][K-23] merged 不存在: {merged}")
        return 2

    summary = source_loop.run_check(
        repo_root=".", merged_path=merged, waiver_path=waiver,
        strict=bool(args.strict), report_out=out)

    print(f"[K-23] 来源回环校验: 条目 {summary['total']}｜参数值 {summary['values_checked']}｜"
          f"ok {summary['ok']}｜waived {summary['waived']}｜"
          f"loop_fail {len(summary['loop_fail'])}｜no_source {len(summary['no_source'])}")
    for r in summary["loop_fail"][:8]:
        fails = "; ".join(f"{f['param']}={f['value'][:40]}" for f in r["loop_fail"][:3])
        print(f"  - 失环 {r['req_id']} ({r['anchor_id']}): {fails}")
    if summary["no_source"]:
        print(f"  [WARN] {len(summary['no_source'])} 条无 derived_from（需补来源或豁免）")
    print(f"[K-23] 失环率 = {summary['loop_fail_rate']*100:.2f}%｜报告 -> {out}")

    if summary["loop_fail"] or (args.strict and summary["no_source"]):
        print("[FAIL][K-23] 来源回环门未通过——禁止进入 sign-off/splice（修复来源或登记白名单）")
        return 3
    print("[PASS][K-23] 来源回环门通过")
    return 0


def cmd_gen_batch_plan(args):
    """Step 3: 确定性分批计划生成。"""
    config = cfg_mod.load_config(args.config)
    out = args.out or os.path.join(config["extracted_dir"], "batch-plan.yaml")

    print(f"生成分批计划...")
    print(f"  parse-summary: {config['parse_summary']}")
    print(f"  parsed_dir:    {config['parsed_dir']}")
    print(f"  max_lines:     {config['extract']['max_lines_per_batch']}")

    plan = batch_plan.gen_batch_plan(
        parse_summary_path=config["parse_summary"],
        anchor_templates_dir=config["anchor_templates"],
        product_type=cfg_mod.resolve_product_type(config),
        parsed_dir=config["parsed_dir"],
        out_path=out,
        max_lines_per_batch=config["extract"]["max_lines_per_batch"],
        # R10④(2026-08-17)：纯数据表前置剔除（试点，默认 False；config extract.skip_data_tables）
        skip_data_tables=bool(config.get("extract", {}).get("skip_data_tables", False)),
        # R-A5(2026-08-17)：项目 source-catalog 接线（目录→类型/权威 glob 映射，项目自维护）
        source_catalog_path=config.get("source_catalog"),
        # FB-PRD-MASTER-001/K-11（R-05）：每文件 extraction_mode 分派（config 可覆盖默认规则）
        mode_rules=config.get("extract", {}).get("extraction_mode_rules"),
    )

    print(f"  Files:       {plan['total_files']}")
    print(f"  Batches:     {plan['total_batches']}")
    print(f"  Estimated:   {plan['total_estimated']} entries")
    for tc, ts in plan["type_summary"].items():
        print(f"  {tc}: {ts['domains']} categories, {ts['anchors']} anchors → ~{ts['estimated']} entries")

    # FB-PRD-MASTER-001/K-01（源 R-01）：批次缺口 fail-fast——禁止静默丢文件
    skipped = plan.get("skipped_files") or []
    missing = plan.get("missing_from_batch") or []
    relocated = plan.get("relocated_files") or []
    for r in relocated:
        print(f"  [WARN][K-01] 路径重定位: {r['registered_path']} -> {r['actual_path']}")
    if skipped or missing:
        print(f"\n[FAIL][K-01] 批次文件缺口：skipped={len(skipped)} missing_from_batch={len(missing)}")
        for s in skipped:
            print(f"  - skipped: {s['parsed_path']}（{s['reason']}）")
        for m_ in missing:
            print(f"  - missing: {m_}")
        print("  处置：核对 parse-summary 登记路径与 parsed/ 实际布局后重跑；禁止带缺口进入 briefs/extract。")
        return 2
    if relocated:
        print(f"  [INFO][K-01] {len(relocated)} 个文件经重定位入批（详见 batch-plan.yaml relocated_files）")

    print(f"\n[PASS] batch-plan.yaml -> {out}")
    return 0


def cmd_gen_briefs(args):
    """Step 5: 确定性 Brief 批量生成。"""
    config = cfg_mod.load_config(args.config)
    batch_plan_path = args.batch_plan
    out_dir = args.out_dir or os.path.join(config["extracted_dir"], "briefs")

    spec_id = config["_spec_id"]

    # 项目禁用域 → 传给 brief_gen 过滤（项目不启用的域不进 brief）。
    # UF-20260921-002：原读 yxspec.json 经 config.py 中转的 `_disabled_anchor_domains`；
    # 中间层已删，改读 PRD 自有配置键 `domain_filter.exclude`（域名级，语义等价）。
    _disabled_domains = [str(d) for d in ((config.get("domain_filter") or {})
                                          .get("exclude") or []) if d]

    print(f"生成 Extract Worker briefs...")
    if _disabled_domains:
        print(f"  [P0 G1] 项目禁用域过滤: {_disabled_domains}")
    # A1(2026-08-20): L1 确定性引擎开关——开启时 gen-briefs 预跑句子级匹配，
    # hit-map 进 brief S2.2 + 落盘 l1-hitmap-{bid}.json（C-G5-7 数据源）。
    _l1_det = bool(config.get("extract", {}).get("l1_deterministic", False))
    if _l1_det:
        print("  [A1] L1 确定性引擎: ON（hit-map 任务清单模式）")
    # FB-PRD-MASTER-001/K-03（红线①）：Worker 可调参数统一经 extract.worker_params 注入 brief
    # （如 mode_b_max_items——原 extract-worker「缺省上限 3」硬编码），脚本零产品/阈值感知。
    _worker_params = dict(config.get("extract", {}).get("worker_params") or {})
    # content-first（2026-09-01）：l1_capture 配置化截断上限（原硬编码 unmatched 200 / s2.3 30）
    _l1_capture = config.get("l1_capture") or {}
    _s2_3_max_items = int(_l1_capture.get("s2_3_max_items", 100))
    _unmatched_cap = int(_l1_capture.get("unmatched_req_cap", 500))

    briefs = brief_gen.gen_all_briefs(
        batch_plan_path=batch_plan_path,
        anchor_templates_dir=config["anchor_templates"],
        product_type=cfg_mod.resolve_product_type(config),
        spec_id=spec_id,
        output_dir=out_dir,
        disabled_domains=_disabled_domains,
        mandatory_hint_extra=config.get("extract", {}).get("mandatory_hint_extra", ""),
        l1_deterministic=_l1_det,
        worker_params=_worker_params,
        s2_3_max_items=_s2_3_max_items,
        unmatched_req_cap=_unmatched_cap,
    )

    print(f"  Brief 文件数: {len(briefs)}")
    for bp in briefs[:5]:
        print(f"  - {bp}")
    if len(briefs) > 5:
        print(f"  ... 共 {len(briefs)} 个")

    # 配套-1(2026-08-20): 命中率汇总——低命中率文件 = 词典薄弱区提示（W9 冷启动告警延伸）
    if _l1_det:
        _weak = []
        for bp in briefs:
            hm = Path(bp).parent / (Path(bp).stem.replace("brief-", "l1-hitmap-") + ".json")
            if hm.exists():
                try:
                    st = json.loads(hm.read_text(encoding="utf-8")).get("stats", {})
                    hr = st.get("hit_rate", 0)
                    if hr < 0.30 and st.get("candidate_anchor_count", 0) >= 20:
                        _weak.append(f"{Path(bp).name}(hit_rate={hr:.2f})")
                except Exception:
                    pass
        if _weak:
            print(f"  [配套-1][WARN] 词典薄弱区候选（hit_rate<30%）: {', '.join(_weak)}"
                  f" — 建议人工补锚点 keywords 后重跑 gen-briefs")

    print(f"\n[PASS] briefs -> {out_dir}/")
    return 0


def cmd_merge(args):
    """Step 7: 确定性合并。"""
    config = cfg_mod.load_config(args.config)
    partial_dir = args.partial_dir or os.path.join(config["extracted_dir"], "partial")
    out = args.out or os.path.join(config["extracted_dir"], "prd-merged.md")
    # M-1 修复（2026-08-11）：drift-report 默认跟随主产物 prd-merged.md 同目录
    # （--out 默认即 extracted_dir → 向后兼容下游 verify/fp-triage；--out 指向别处时
    #   drift 同步隔离，避免测试/CI 污染项目状态）。显式 --out-drift 仍最高优先。
    # 注意：下游 verifier.py / cmd_gen_fp_triage_prompts 默认从 extracted_dir 读 drift，
    # 若 --out 改向非 extracted_dir 且需下游消费，请用 --out-drift 显式指回。
    out_drift = args.out_drift or os.path.join(os.path.dirname(os.path.abspath(out)), "merge-drift-report.md")

    print(f"确定性合并...")
    print(f"  partial_dir: {partial_dir}")
    print(f"  batch_plan:  {args.batch_plan}")

    result = merger.merge(
        partial_dir=partial_dir,
        batch_plan_path=args.batch_plan,
        anchor_templates_dir=config["anchor_templates"],
        product_type=cfg_mod.resolve_product_type(config),
        out_merged=out,
        out_drift=out_drift,
        # W6(2026-08-18): 域间重复豁免对（config merge.domain_dup_exemptions，已裁决不再重复标记）
        domain_dup_exemptions=list(config.get("merge", {}).get("domain_dup_exemptions", []) or []),
    )

    print(f"  Extract:    {result['extract_count']} entries")
    print(f"  Merged:     {result['merged_count']} entries")
    print(f"  Dedup:      {result['dedup_count']} merges")
    print(f"  UNANCHORED: {result['unmatched_count']} entries")
    print(f"  Retention:  {result['retention_rate']}%")
    # W2/W3/W6 检测统计
    print(f"  [W2] FP-DUP: {len(result.get('fp_uniqueness_violations', {}))} "
          f"/ SEMANTIC-DIVERGENCE: {len(result.get('semantic_divergences', []))}")
    print(f"  [W3] CROSS-TYPE-ABSORPTION: {len(result.get('cross_type_absorptions', []))}")
    print(f"  [W6] DOMAIN-DUP: {len(result.get('cross_domain_dups', []))}")
    # N3 批量裁决统计
    print(f"  POTENTIAL-DUP: {result.get('potential_dup_count', 0)}")
    print(f"    → auto_merge      {result.get('dup_auto_merge_count', 0)}")
    print(f"    → manual_review   {result.get('dup_manual_review_count', 0)}")
    print(f"    （裁决明细见 merge-drift-report.md 的 dup_resolutions）")

    print(f"\n[PASS] prd-merged.md -> {out}")
    print(f"[PASS] merge-drift-report.md -> {out_drift}")
    return 0


# ── F-14(2026-09-16)：supplement 源文回查线索预扫 ──────────────────────────
_PARSE_INDEX_CACHE: Dict[str, list] = {}


def _load_parsed_index(parsed_dir: str) -> list:
    """返回 [(rel_path, lowercased_text)]，按目录缓存（一次 supplement-plan 内复用）。

    一次性读盘建索引，避免 per-anchor × per-keyword 重复读文件（朴素实现会慢几十秒）。
    """
    if parsed_dir in _PARSE_INDEX_CACHE:
        return _PARSE_INDEX_CACHE[parsed_dir]
    idx: list = []
    try:
        for root, _dirs, files in os.walk(parsed_dir):
            for fn in files:
                if not fn.lower().endswith(".md"):
                    continue
                fp = os.path.join(root, fn)
                try:
                    txt = Path(fp).read_text(encoding="utf-8", errors="ignore")
                except Exception:
                    continue
                rel = os.path.relpath(fp, parsed_dir).replace("\\", "/")
                idx.append((rel, txt.lower()))
    except Exception:
        pass
    _PARSE_INDEX_CACHE[parsed_dir] = idx
    return idx


def _scan_source_hints(config: Dict[str, Any], keywords: list, limit: int = 4) -> list:
    """按锚点 keywords 预扫 parsed/，返回候选源文线索 "<rel_path> L<行号>（<kw>）"。

    F-14：原 missing[] 只给 keywords，补提 worker 须自行盲搜多份文档（不可复现、不可审计）。
    此处确定性预扫并内联进 worker prompt，使回查有明确起点。扫不到返回空列表
    （worker 退回按 keywords 自行检索）。
    """
    parsed_dir = str(config.get("parsed_dir", "project/inputs/parsed"))
    idx = _load_parsed_index(parsed_dir)
    hits = []
    for rel, low in idx:
        for kw in keywords:
            k = str(kw).strip().lower()
            if not k:
                continue
            pos = low.find(k)
            if pos >= 0:
                line_no = low.count("\n", 0, pos) + 1
                hits.append((rel, line_no, str(kw)))
    seen, out = set(), []
    for rel, ln, kw in sorted(hits, key=lambda x: (x[0], x[1])):
        if (rel, ln) in seen:
            continue
        seen.add((rel, ln))
        out.append(f"{rel} L{ln}（{kw}）")
        if len(out) >= limit:
            break
    return out


def cmd_supplement_plan(args):
    """Step 6e (P-4): 锚点缺失补提取计划生成（FB-PRD-MAND-001 证据驱动双基准）。

    确定性计算（无 LLM），关注集（missing 基准）双源：
      ① 强命中未覆盖——全目录 l1-hitmap-*.json 强命中锚点 − partial 已覆盖
        （源文证据：源文强信号提到但产物没有）
      ② golden-claims miss——项目必保断言（config.golden_claims / project/config/
        golden-claims.yaml）关键词在 merged 条目无命中（项目明示必保）
    → 输出 supplement_plan.json，供编排器按锚点 keywords / claim 关键词
      反查源文档 → spawn 补提取 worker → 产出 partial-extract-supplement-*.md
      → 重 merge。

    真假二分（A3 语义保留）：①按 covered_by 终裁分流 covered_exemption /
    force_backfill；②为项目明示必保，直接 force_backfill（若源文确无，
    人工在 golden-claims 中 waived: true 豁免留痕）。模板 mandatory 字段
    不再参与任何判定（消费清零）。
    """
    config = cfg_mod.load_config(args.config)
    anchor_index_path = args.anchor_index or os.path.join(
        config["extracted_dir"], "anchor_index.json")
    partial_dir = args.partial_dir or os.path.join(config["extracted_dir"], "partial")
    out = args.out or os.path.join(config["extracted_dir"], "supplement_plan.json")

    with open(anchor_index_path, "r", encoding="utf-8") as f:
        aidx_doc = json.load(f)
    entries = aidx_doc.get("entries", {})

    # 收集 partial 已覆盖锚点（排除 UNMATCHED）
    import re as _re_supp
    # 2026-09-01 Fixed: partial 条目为 YAML 列表项（`- anchor_id: ...`），原正则 `^\s*anchor_id:` 匹配不到
    # 列表项（covered 虚低 → missing 虚高，suppl worker 确证）。容忍可选 `- ` 前缀。
    _AID_RE = _re_supp.compile(r'^\s*-?\s*anchor_id:\s*"?([A-Z]-\d{2}-\d{3})"?', _re_supp.MULTILINE)
    covered = set()
    if os.path.isdir(partial_dir):
        for pf in sorted(Path(partial_dir).rglob("partial-extract-*.md")):
            try:
                txt = pf.read_text(encoding="utf-8")
            except Exception:
                continue
            for m in _AID_RE.finditer(txt):
                covered.add(m.group(1))

    # 基准①: 强命中未覆盖——全目录 hit-map 汇总（l1_deterministic 开启时 gen-briefs 落盘）。
    # 口径与 C-G5-7 对齐：只认强信号 hit（短码/泛词噪声命中不算源信号）。
    _hit_aids: set = set()
    _briefs_dir = os.path.join(config["extracted_dir"], "briefs")
    if os.path.isdir(_briefs_dir):
        for hm in sorted(Path(_briefs_dir).glob("l1-hitmap-*.json")):
            try:
                _hmj = json.loads(hm.read_text(encoding="utf-8"))
                # 方案2 同口径：有效强命中 = strong ∧ req（与 C-G5-7 一致；旧 hitmap 无 req 视为 True）
                _hit_aids.update(
                    aid for aid, hl in (_hmj.get("hits") or {}).items()
                    if any(h.get("strong") and h.get("req", True) for h in hl))
            except Exception:
                continue
    missing = {aid: entries.get(aid, {}) for aid in sorted(_hit_aids - covered)
               if isinstance(entries.get(aid, {}), dict)}

    # 基准②: golden-claims miss——项目必保断言在 merged/partial 条目文本无关键词命中
    import yaml as _yaml_cl
    claims_path = (getattr(args, "claims", "") or config.get("golden_claims")
                   or "project/config/golden-claims.yaml")
    claims: list = []
    if isinstance(claims_path, list):
        claims = claims_path
    elif claims_path and os.path.exists(str(claims_path)):
        try:
            _cl_doc = _yaml_cl.safe_load(Path(str(claims_path)).read_text(encoding="utf-8"))
            claims = _cl_doc.get("claims", _cl_doc) if isinstance(_cl_doc, dict) else _cl_doc
            claims = [c for c in (claims or []) if isinstance(c, dict)]
        except Exception:
            claims = []
    # 覆盖核对文本 = partial 条目文本（merged 与 partial 条目文本一致，partial 为源头）
    _entry_texts: list = []
    if os.path.isdir(partial_dir):
        for pf in sorted(Path(partial_dir).rglob("partial-extract-*.md")):
            try:
                _doc = _yaml_cl.safe_load(pf.read_text(encoding="utf-8"))
            except Exception:
                continue
            for _e in (_doc.get("entries") or []):
                if isinstance(_e, dict):
                    _entry_texts.append(" ".join(str(_e.get(k, "") or "") for k in
                                                 ("title", "name", "description", "source_text")))
    claims_missing = []
    for c in claims:
        if c.get("waived"):
            continue
        kw_any = [str(k) for k in (c.get("expect_keywords_any") or [])]
        kw_all = [str(k) for k in (c.get("expect_keywords_all") or [])]
        if not kw_any and not kw_all:
            continue
        kws = kw_any or kw_all
        _hits = sum(1 for kw in kws
                    if any(kw.lower() in t.lower() for t in _entry_texts))
        _need = len(kw_all) if kw_all else 1
        if _hits < _need:
            claims_missing.append({
                "claim_id": str(c.get("id", "?")),
                "desc": str(c.get("desc", "")),
                "expect_keywords": kws,
                "keyword_hits": _hits,
                "severity": str(c.get("severity", "P2")),
                "source": "golden-claims",
                "verdict": "force_backfill",
                "backfill_directive": (
                    "项目必保断言（golden-claims）在产物条目中无关键词命中——"
                    "按 expect_keywords 反查全部源文档提取；若源文确无该内容，"
                    "人工在 golden-claims 中 waived: true 豁免留痕"),
            })

    # 终裁前置：全目录 skip 记录汇总（跨 partial 的 l1_task_skips）
    # ——「全员 skip → 全局缺失」的最后一环：单文件视角合法核销，
    # 全局视角由本环节裁决 covered_by 声明的真实性。
    _all_skips: dict = {}   # anchor_id -> [(reason_class, covered_by)]
    _all_entry_aids: set = set(covered)  # 全目录有条目的锚点
    if os.path.isdir(partial_dir):
        import yaml as _yaml_supp
        for pf in sorted(Path(partial_dir).rglob("partial-extract-*.md")):
            try:
                _doc = _yaml_supp.safe_load(pf.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(_doc, dict):
                continue
            for _e in (_doc.get("entries") or []):
                if isinstance(_e, dict):
                    _aid_e = str(_e.get("anchor_id", "") or "")
                    if _aid_e and not _aid_e.startswith("UNMATCHED"):
                        _all_entry_aids.add(_aid_e)
            for sk in ((_doc.get("_meta") or {}).get("l1_task_skips") or []):
                if isinstance(sk, dict) and sk.get("anchor"):
                    # F-16(2026-09-16)：改存【完整 skip 字典】而非 (rc, cb) 元组 ——
                    # waive_not_applicable 判定需要 reason/evidence 字段（原元组丢弃了它们）。
                    _all_skips.setdefault(str(sk["anchor"]), []).append(sk)

    # F-16(2026-09-16)：waive_not_applicable 账目（与 missing / covered_exemptions 分列）
    _NA_MIN_EVIDENCE = 20   # evidence 最小长度，防「万能跳过」
    _waived: list = []
    _missing_list = []
    # 基准③（UNIF-05，2026-08-31）：Strong 需求句未处置——source_recall 缺口，
    # 静默漏提的直接证据（零锚点命中、无条目、无通道登记）。
    # 基准源开关：config supplement.bases（缺省三源全开；Phase 2 content-first 落地后
    # strong_hit 源退役、req_sentence 源并入 C-G5-8 漏提检测常态，T3 寿命声明）。
    _bases = list((config.get("supplement", {}) or {}).get(
        "bases", ["strong_hit", "golden_claims", "req_sentence"]))
    req_missing: list = []
    if "req_sentence" in _bases:
        _briefs_dir_s = os.path.join(config["extracted_dir"], "briefs")
        if os.path.isdir(_briefs_dir_s):
            _sr_sup = verifier.check_source_recall(_briefs_dir_s, partial_dir, threshold=0,
                                                   unresolved_cap=0)
            req_missing = [
                {"batch": u.get("batch"), "line_no": u.get("line_no"),
                 "sentence": u.get("sentence"),
                 "source": "req-sentence", "verdict": "force_backfill",
                 "directive": ("零锚点命中 Strong 需求句：补提取产条目，或以 "
                               "table_row_skips/l1_task_skips 结构化登记并给 reason——"
                               "禁止静默")}
                for u in (_sr_sup.get("unresolved_strong") or [])
            ]
            # content-first（2026-09-01）L2.4：line_register 全量登记召回对账——
            # 补 check_source_recall 看不到的零锚点候选（ASIL/TBOX校时/下电通知等
            # score 特征不足但具协议字段/表格行为语义的行）。supplement.register_base 开关。
            if bool((config.get("supplement", {}) or {}).get("register_base", True)):
                _lrr = verifier.check_line_register_recall(
                    _briefs_dir_s, partial_dir, unresolved_cap=0)
                req_missing += [
                    {"batch": u.get("batch"), "line_no": u.get("line_no"),
                     "sentence": u.get("sentence"),
                     "source": "line-register", "verdict": "force_backfill",
                     "directive": ("零锚点 line_register 候选行：补提取产条目，或以 "
                                   "table_row_skips/unmatched_capture 登记并给 reason——"
                                   "禁止静默")}
                    for u in (_lrr.get("unresolved_candidates") or [])
                ]
    _covered_exemptions = []   # 真覆盖豁免（covered_by 指向的锚点全目录有条目）
    _skip_conflicts = []       # hit 强命中却被 weak_signal skip（补提优先级）
    # FB-PRD-MAND-001：missing 基准 = 强命中未覆盖（源文证据）， waive 分支随
    # mandatory 基准一并移除——证据驱动下目标集天然有源
    for aid, d in missing.items():
        item = {
            "anchor_id": aid,
            "name": d.get("name", ""),
            "domain": d.get("domain", ""),
            "type_code": d.get("type_code", ""),
            "keywords": list(d.get("keywords", []))[:10],
            "has_source_signal": aid in _hit_aids,
            # F-14(2026-09-16)：补【源文回查线索】。原 missing[] 只给 keywords，
            # 补提 worker 必须自行盲搜多份 parsed 文档；此处按 keywords 预扫 parsed/
            # 定位候选源文件（含命中行号），随 prompt 内联，使回查可复现、可审计。
            "source_hints": _scan_source_hints(
                config, list(d.get("keywords", []))[:10]),
        }
        # 有源信号 + 全局无条目 → 终裁 skip 声明
        sk_list = _all_skips.get(aid, [])
        item["one_round_skips"] = [
            {"reason_class": sk.get("reason_class", "?"),
             "covered_by": str(sk.get("covered_by", "") or "")} for sk in sk_list]
        _cov_by = {str(sk.get("covered_by", "") or "") for sk in sk_list
                   if sk.get("covered_by") and "-" in str(sk.get("covered_by"))}
        _valid_cov = {cb for cb in _cov_by if cb in _all_entry_aids}
        # F-16(2026-09-16)：waive_not_applicable 出口。
        # 原实现只有「有效 covered_by」与「force_backfill」两条路 —— 而有些锚点确实
        # **对本产品形态不适用**（实测 H-07-003「脉冲信号」：示例产品接口仅 双向一线通/VIN+/GND/NC
        # 四引脚，无车身硬线脉冲 I/O），且该锚点 form_excluded=False 未被形态裁剪。
        # 结果：每轮都被判 force_backfill，worker 只能给无效 skip 或留 OI，
        # 靠「3 轮收敛上限」降级 —— 语义上把「N/A」记成了「未收敛」。
        # 防滥用：必须显式 reason_class=not_applicable 且 evidence（或 reason）达最小长度；
        # 单列 waived_not_applicable 账目并打印，纳入 review RQ-11 抽检。
        _na_evidence = ""
        for sk in sk_list:
            if str(sk.get("reason_class", "")) == "not_applicable":
                _ev = str(sk.get("evidence", "") or sk.get("reason", "") or "").strip()
                if len(_ev) >= _NA_MIN_EVIDENCE:
                    _na_evidence = _ev
                    break
        # 优先级（A+B 修复 2026-09-23）：显式声明的「形态不适用」(C) 优先于「覆盖」(B)。
        # 原顺序（_valid_cov 在前）使 N/A 结论**永不可达** —— 只要 worker 能给一个机器核验
        # 通过的 covered_by（在"只给 A/B"的旧 prompt 下这是被迫的兜底行为），账目就机械落
        # covered_exemption，把「内容根本不存在」记成「内容被别处承载」，与 F-16 注释所载
        # 的设计意图（让 N/A 可表达、不再记成"未收敛"）相悖。
        # 双写：即便判 N/A，仍保留机器核验通过的覆盖证据，避免信息丢失（两账目均可审计）。
        if _na_evidence:
            item["verdict"] = "waive_not_applicable"
            item["waive_evidence"] = _na_evidence
            if _valid_cov:
                item["covered_evidence"] = sorted(_valid_cov)   # 双写供审计；不重复计入 covered 账目
            _waived.append(item)
        elif _valid_cov:
            item["verdict"] = "covered_exemption"
            item["covered_evidence"] = sorted(_valid_cov)
            _covered_exemptions.append(item)
        else:
            item["verdict"] = "force_backfill"
            # 对抗性指令：二轮补提 worker 必须突破一轮 skip 结论（防同上下文同结论空转）
            item["backfill_directive"] = (
                "一轮全员 skip 且无有效 covered_by——本轮须产出条目，或给出指向"
                "具体覆盖条目 anchor_id 的 duplicate_covered（covered_by 会被机器核验），"
                "禁止再以 weak_signal/out_of_scope 兜底")
            _missing_list.append(item)
        if any(str(sk.get("reason_class", "")) == "weak_signal" for sk in sk_list):
            _skip_conflicts.append(aid)
    plan = {
        "basis": "evidence_driven（FB-PRD-MAND-001 + UNIF-05 三重基准：强命中未覆盖 ∪ "
                 "golden-claims miss ∪ Strong 需求句未处置，模板 mandatory 字段不参与判定）",
        "bases": _bases,
        "total_strong_hit": len(_hit_aids),
        "covered": len(covered),
        "missing_count": len(_missing_list),
        "missing": _missing_list,
        # 终裁豁免：covered_by 声明经全目录核验为真（覆盖者有条目）——非丢失，
        # 证据链可审计。核验失败（缺 covered_by/覆盖者无条目）的留在 missing 强制补提。
        "covered_exemptions": _covered_exemptions,
        # F-16(2026-09-16)：对本产品形态不适用的锚点豁免（evidence 必填，单列可审计）
        "waived_not_applicable": _waived,
        "waived_count": len(_waived),
        "skip_conflicts": _skip_conflicts,
        # golden-claims miss（基准②）：项目必保断言无命中——直接 force_backfill
        "claims_missing": claims_missing,
        "claims_checked": len(claims),
        # 基准③（UNIF-05）：Strong 需求句未处置——静默漏提补提取清单
        "req_sentence_missing": req_missing,
    }
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"[PASS] supplement-plan -> {out}")
    print(f"  强命中锚点: {plan['total_strong_hit']} / covered: {plan['covered']}")
    print(f"  ① 强命中未覆盖→强制补提（skip 无效/无 covered_by）: {len(_missing_list)}")
    print(f"  ② golden-claims miss（项目必保无命中）: {len(claims_missing)} / checked {len(claims)}")
    print(f"  ③ Strong 需求句未处置（静默漏提，UNIF-05）: {len(req_missing)} / bases={_bases}")
    print(f"  真覆盖豁免（covered_by 核验通过）: {len(_covered_exemptions)}")
    # F-16：不适用豁免需显式可见（纳入 review RQ-11 抽检，防「万能跳过」）
    _dual = sum(1 for _w in _waived if _w.get("covered_evidence"))
    print(f"  形态不适用豁免（waive_not_applicable，evidence 已核）: {len(_waived)}"
          + (f"（其中 {_dual} 条同时携机器核验通过的 covered_by，已双写 covered_evidence 供审计）"
             if _dual else ""))
    for _w in _waived:
        print(f"    - {_w['anchor_id']}（{_w.get('type_code','')}:{_w.get('domain','')}）"
              f" {_w.get('name','')}｜依据: {str(_w.get('waive_evidence',''))[:60]}")
    print(f"  skip_conflict（强命中却 weak_signal skip，补提优先）: {len(_skip_conflicts)}")
    if _missing_list or claims_missing:
        print("  → 编排器：按 backfill_directive spawn 对抗性补提取 worker")
        print("  → 产出 partial-extract-supplement-*.md → 重 merge → 重 verify（P-4 闭环）")
    if _covered_exemptions:
        print("  → 豁免清单落 A.2/waive 记录（证据链: covered_evidence 字段）")
    return 0



def cmd_validate_config(args):
    """辅助: 配置深度校验。"""
    try:
        config = cfg_mod.load_config(args.config)
    except Exception as e:
        print(f"[FAIL] config load failed: {e}")
        return 1

    errors = cfg_mod.validate_config(config)
    if errors:
        print(f"[FAIL] config validation failed - {len(errors)} errors:")
        for e in errors:
            print(f"  - {e}")
        return 1

    print("[PASS] config validation passed")
    return 0


def cmd_config_completeness(args):
    """UF-20260921-001：配置完备性门禁（Step 0.5，紧随 gen-config）。

    治「config.base.yaml 键集远小于代码读取集」：缺口键静默走代码 fallback，
    项目参数缺口要到 Step 9 Review 才以 escalated 暴露，被误判为「需人工裁决」。
    同类缺陷已复发 4 次（F-9 model 标定 / S2-5 OI 责任人 / 封面 project_meta /
    N-8 agent 悬空引用）。

    三项检查：
      ① 未声明键（代码读、配置无）→ 按 @meta auto 策略分流：
         required → 阻断；其余 → 提示（--apply 时自动补默认值落盘）
      ② agent 路径悬空（如 N-8 的 yxspec-prd-anchor-worker.md）
      ③ framework_defaults_check：config.base.yaml ↔ config.py setdefault 一致性

    退出码：required 缺失 → 2（阻断）；其余缺失 → 1；全绿 → 0。
    """
    import config_completeness as cc
    import config_gen as cg

    scripts_dir = Path(__file__).resolve().parent
    base_path = Path(args.base) if getattr(args, "base", None) else scripts_dir / "config.base.yaml"
    root = Path(getattr(args, "root", ".") or ".")
    config_path = Path(getattr(args, "config", None) or cg.CONFIG_PATH)

    policies = (cc.parse_meta_policies(base_path.read_text(encoding="utf-8"))
                if base_path.exists() else {})
    code_keys, origins = cc.collect_code_keys(scripts_dir)
    eff_doc = cc.load_effective_doc(config_path)
    eff_keys = cc._load_leaves_obj(eff_doc)
    base_keys = cc.collect_effective_keys(base_path) if base_path.exists() else set()
    report = cc.build_report(code_keys, eff_keys, origins, policies,
                             effective_doc=eff_doc, base_keys=base_keys)
    agent_bad = cc.check_agent_paths(scripts_dir, root)
    fw_bad = cc.check_framework_defaults(scripts_dir, base_path) if base_path.exists() else []
    report["agent_paths_missing"] = agent_bad
    report["framework_defaults_mismatch"] = fw_bad

    required_missing = report["by_policy"].get(cc.POLICY_REQUIRED, [])

    if getattr(args, "json", False):
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(cc.format_report(report, agent_bad, fw_bad))

    # 先补能补的（非 required），再报阻断项 —— 否则用户面对「既补不了、也看不全」。
    filled = False
    if getattr(args, "apply", False) and report["missing_count"]:
        print()
        print(f"[APPLY] 自动补默认值 → {config_path}")
        # ⚠ generate_text 返回 (rc, text, report) 三元组，不是文本 —— 直接写盘会落
        # 出 tuple 的 repr。必须解包并按 rc 判定。
        _rc, _text, _rep = cg.generate_text(config_path=config_path,
                                            ts=partial_io.now_ts())
        if _rc == cg.RC_BLOCK or not _text:
            print(f"  [FAIL] 生成失败 rc={_rc}：{(_rep.get('errors') or [])[:3]}")
            return 2
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(_text, encoding="utf-8")
        print(f"  已落盘（override 保留 {len(_rep.get('override_keys') or [])} 键）；"
              "请复核 `@meta auto=fill` 项是否符合本项目实际。")
        filled = True

    if required_missing:
        # --json 模式：结论已在 JSON 的 by_policy.required 里，不能再打印文本
        # （否则 stdout 变成「JSON + 尾巴」，编排器 json.loads 直接失败）。
        if not getattr(args, "json", False):
            print()
            print("[BLOCK] auto=required 键缺失或为空（外部事实，禁止自动填值）：")
            for k in required_missing:
                _r = report["missing"][k].get("reason", "undeclared")
                print(f"  - {k}（{_r}；消费点: "
                      f"{','.join(report['missing'][k]['sources'][:3]) or '—'}）")
            print("  → 请填入真实值后重跑；占位值会触发 RQ-6 [PLACEHOLDER-RESIDUAL] (P0)")
        return 2

    if filled:
        return 0 if not (agent_bad or fw_bad) else 1
    return 1 if (report["missing_count"] or agent_bad or fw_bad) else 0


def cmd_gen_config(args):
    """Step 0.5: PRD 配置自动生成 / 漂移检查（gen-config）。

    把 prd-pipeline-config.yaml 从「人工维护文档」变为「派生产物」：

        框架基线(config.base.yaml) ⊕ yxspec.json 派生 ⊕ 项目覆盖层 → 全量重生成

    零硬编码：取值来源（框架基线 / 项目宪法 / 命名约定 / 磁盘偏离值）全部由
    config_gen 按约定解析，本函数不含任何产品形态或项目标识。

    退出码：0=一致或已生成 / 1=检测到漂移（需 --write）/ 2=阻断。

    降级 `--no-strict`：**仅对「内容级阻断」**（必填键缺失）降级为告警放行；
    对「配置文件整份缺失」**不降级**——此时放行只会让下游 `gate` 抛 FileNotFoundError，
    把清晰阻断变成难以定位的级联失败。
    """
    import config_gen as cg

    do_write = bool(getattr(args, "write", False))
    as_json = bool(getattr(args, "json", False))
    accept_defaults = bool(getattr(args, "accept_defaults", False))
    out = getattr(args, "out", None) or None

    rc, report = cg.check(config_path=out, accept_defaults=accept_defaults)

    if as_json:
        report["rc"] = rc
        report["action"] = ("block" if rc == cg.RC_BLOCK
                            else "write" if do_write
                            else "drift" if rc == cg.RC_DRIFT
                            else "none")
        print(json.dumps(report, ensure_ascii=False, indent=2))

    if rc == cg.RC_BLOCK:
        if not as_json:
            print("[FAIL] gen-config 阻断：")
            for e in report.get("errors") or []:
                print(f"  - {e}")
            for k in report.get("required_missing") or []:
                print(f"  - 必填键缺失：{k}")
            if report.get("required_missing"):
                print("  → 修复来源：prd-pipeline-config.yaml 的 PROJECT OVERRIDE 段"
                      f"（项目专有，如 product_type） 或 {cg.BASE_FILENAME}（框架基线）")
        # --no-strict 仅对内容级阻断（必填键缺失）降级；文件缺失属资源缺失，不得放行
        _content_level = bool(report.get("required_missing")) and report.get("exists", True)
        if getattr(args, "no_strict", False) and _content_level:
            print("[WARN] --no-strict：内容级阻断降级为告警，放行")
            return 0
        # UF-20260921-002 bootstrap 死锁修复：
        # 「纯内容级阻断」（errors 为空、仅 required_missing）**不阻止 --write 落盘** ——
        # 用户必须先拿到文件才能填 required 值（如 product_type）。此时落盘一份含空值的
        # 配置，由 --check 的 rc=2 继续表达阻断。
        # 「资源级阻断」（errors 非空：基线/宪法缺失、缺文件但有运行历史守卫）仍不落盘。
        # ⚠ 判据是 **errors 是否为空**，不是 _content_level —— 后者含 `exists` 条件，
        #   会误杀「文件不存在 + 无运行历史」这一正是需要 bootstrap 的场景。
        if do_write and not (report.get("errors") or []) and report.get("required_missing"):
            _rc2, _text, _rep2 = cg.generate_text(
                config_path=out, ts=partial_io.now_ts(),
                accept_defaults=accept_defaults)
            if _text:
                _target = Path(out) if out else Path(cg.CONFIG_PATH)
                _target.parent.mkdir(parents=True, exist_ok=True)
                _target.write_text(_text, encoding="utf-8")
                print(f"[WRITE-BOOTSTRAP] 已落盘含空值的配置 → {_target}")
                print(f"  ⚠ {report.get('required_missing')} 仍为空："
                      "请在生成文件中填真值后重跑 --check（此时会 rc=2 阻断）")
        return rc

    # ── 非 --write：只报告，绝不落盘（--check 契约）──────────────────────
    if not do_write:
        _ov = report.get("override_keys") or []
        _drift = report.get("drift_keys") or []
        if not as_json:
            if rc == cg.RC_OK:
                print(f"[PASS] config 与来源一致（项目覆盖键 {len(_ov)} 个）")
            else:
                print(f"[DRIFT] 检测到漂移 {len(_drift)} 项（未写盘）：")
                for k in _drift:
                    print(f"  drift: {k}")
                print("  → 执行：pipeline.py gen-config --write")
            for k in _ov:
                print(f"  覆盖: {k}")
        return rc

    rc2, text, report2 = cg.generate_text(config_path=out, ts=partial_io.now_ts(),
                                          accept_defaults=accept_defaults)
    if rc2 != 0:
        print(f"[FAIL] gen-config 生成失败（rc={rc2}）")
        for e in report2.get("errors") or []:
            print(f"  - {e}")
        return rc2

    target = Path(out) if out else (cg.project_root() / cg.CONFIG_PATH)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")

    if not as_json:
        _drift = report.get("drift_keys") or []
        print(f"[OK] config 已生成：{target}")
        if _drift:
            print(f"  同步漂移键 {len(_drift)} 项：{', '.join(_drift[:12])}"
                  + (" ..." if len(_drift) > 12 else ""))
        _ov = report2.get("override_keys") or []
        print(f"  项目覆盖键 {len(_ov)} 个" + (f"：{', '.join(_ov)}" if _ov else ""))
    return 0


def cmd_gen_worker_prompts(args):
    """Step 5b/8b/9b: Worker prompt 模板化生成。

    V1.2: 同步输出 *_workflow_args.json sidecar，编排器直接透传给 Workflow，
    禁止手动构造 args.prompts。消除 A≠B 脆弱链路。
    """
    config = cfg_mod.load_config(args.config)
    mode = args.mode
    out_dir = os.path.join(config["extracted_dir"], "worker_prompts")

    if mode == "extract":
        batch_plan_path = args.batch_plan
        if not batch_plan_path:
            batch_plan_path = os.path.join(config["extracted_dir"], "batch-plan.yaml")
        out = args.out or os.path.join(out_dir, "worker_prompts_extract.json")
        print(f"生成 Extract Worker prompts ({batch_plan_path})...")
        prompts = worker_prompt.gen_extract_prompts(config, batch_plan_path, out)
        print(f"  生成 {len(prompts)} 个 prompt")
        for p in prompts[:3]:
            print(f"  - batch {p['batch_id']}: {os.path.basename(p['file_path'])}")
        if len(prompts) > 3:
            print(f"  ... 共 {len(prompts)} 个")
        print(f"\n[PASS] -> {out}")

        # V1.2: 输出 Workflow-ready args sidecar（编排器禁止手动构造 prompts）
        _write_workflow_args(prompts, out, mode="extract")

    elif mode == "generate":
        batch_plan_path = args.batch_plan
        if not batch_plan_path:
            batch_plan_path = os.path.join(config["extracted_dir"], "batch-plan.yaml")
        merged_path = args.merged
        if not merged_path:
            merged_path = os.path.join(config["extracted_dir"], "prd-merged.md")
        out = args.out or os.path.join(out_dir, "worker_prompts_generate.json")
        print(f"生成 Generate Worker prompts...")
        prompts = worker_prompt.gen_generate_prompts(config, batch_plan_path, merged_path, out)
        for p in prompts:
            print(f"  - Block {p['block_id']}: {len(p['assigned_f_domains'])} F domains + {len(p['assigned_nfr_types'])} NFR types")
        print(f"\n[PASS] -> {out}")

        # V1.2: 输出 Workflow-ready args sidecar
        _write_workflow_args(prompts, out, mode="generate")

    elif mode == "review":
        prd_path = args.prd
        if not prd_path:
            # review prompt 生成需消费 OI/附录 → 默认读全量稿
            prd_path = _prd_full_path(config)
        merged_path = args.merged
        if not merged_path:
            merged_path = os.path.join(config["extracted_dir"], "prd-merged.md")
        out = args.out or os.path.join(out_dir, "worker_prompts_review.json")
        print(f"生成 Review Worker prompts (pre + post)...")
        prompts = worker_prompt.gen_review_prompts(config, prd_path, merged_path, out)
        for p in prompts:
            print(f"  - Mode {p['mode']}")
        print(f"\n[PASS] -> {out}")

    elif mode == "domain-judge":
        # LLM 语义域判定点（2026-08-08；锚点线 V2.0）：批量对 UNANCHORED 条目生成域判定 prompt
        # U-01（FB-PRD-REGR-CONS-001/RC1）：本分支此前未调 init_from_anchor_index，
        # domains.F_DOMAIN_ORDER 为空 → 白名单仅 P/H/M/T/R（75 行、F=0）→ 功能类
        # UNMATCHED 被误判 UNKNOWN/自创 F 码。与 cmd_splice_prd 同模式补接线（白名单
        # 数据全部由锚点模板派生，脚本零写死——红线①）。
        domains.init_from_anchor_index(str(config.get("anchor_templates", "") or ""),
                                       cfg_mod.resolve_product_type(config))
        merged_path = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
        partial_dir = args.partial_dir
        anchor_index_path = getattr(args, "anchor_index", "") or os.path.join(
            config["extracted_dir"], "anchor_index.json")
        out = args.out or os.path.join(out_dir, "worker_prompts_domain_judge.json")
        print(f"生成 Domain-Judge Worker prompts...")
        prompts = worker_prompt.gen_domain_judge_prompts(
            config, merged_path=merged_path, partial_dir=partial_dir,
            anchor_index_path=anchor_index_path, out_path=out)
        print(f"  生成 {len(prompts)} 个 prompt")
        for p in prompts:
            print(f"  - batch {p['batch_id']}: {len(p['entry_ids'])} entries → {os.path.basename(p['output_path'])}")
        print(f"\n[PASS] -> {out}")
        _write_workflow_args(prompts, out, mode="domain-judge")

    elif mode == "supplement":
        # F-14(2026-09-16)：Step 6d 补提取 worker prompt 生成（UNIF-05 三重基准闭环）
        plan_path = getattr(args, "plan", "") or os.path.join(
            config["extracted_dir"], "supplement_plan.json")
        if not os.path.isfile(plan_path):
            print(f"[FAIL][F-14] supplement_plan.json 不存在: {plan_path}（先跑 supplement-plan）")
            return 2
        out = args.out or os.path.join(out_dir, "worker_prompts_supplement.json")
        print(f"生成 Supplement Worker prompts ({plan_path})...")
        prompts = worker_prompt.gen_supplement_prompts(config, plan_path, out)
        print(f"  生成 {len(prompts)} 个 prompt")
        for p in prompts:
            print(f"  - {p['batch_id']}: {len(p['anchors'])} 锚点 → {os.path.basename(p['output_path'])}")
        print(f"\n[PASS] -> {out}")
        _write_workflow_args(prompts, out, mode="supplement")

    else:
        print(f"[FAIL] unknown mode: {mode}")
        return 1

    return 0


def _write_workflow_args(prompts, prompts_out_path, mode):
    """V1.2: 输出 Workflow-ready args JSON sidecar。

    编排器必须从此文件读取 args 直接透传给 Workflow，禁止手动构造。
    消除 "读取 A → 手动构造 B → 传给 C" 的脆弱链路。

    Sidecar 文件路径: <prompts_out_path> 去掉 .json 后缀 + _workflow_args.json
    """
    from datetime import datetime

    sidecar_path = prompts_out_path.replace(".json", "_workflow_args.json")
    workflow_args = {
        "_meta": {
            "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "source": os.path.basename(prompts_out_path),
            "mode": mode,
            "constraint": "编排器必须从此文件读取 args 直接透传给 Workflow({args: <this content>})，禁止手动构造 prompts 数组",
        },
        "model": "sonnet",
        "prompts": prompts,
    }
    with open(sidecar_path, "w", encoding="utf-8") as f:
        json.dump(workflow_args, f, ensure_ascii=False, indent=2)
    print(f"  [OK] Workflow args sidecar -> {sidecar_path}")


def _batch_coverage_check(args):
    """V1.2 F1: 交叉验证 batch-plan 源文件是否被 extract 产出覆盖。

    从 Worker 产出的 partial-extract 文件中提取 derived_from 的 source_file，
    与 batch-plan.yaml 中的 file_path 对比，检测遗漏/错位。

    Returns: dict with missing_sources / extra_sources / expected_count
    始终返回结果，不抛异常（WARNING 级，不阻塞）。
    """
    try:
        partial_dir = args.partial_dir
        if not partial_dir or not os.path.isdir(partial_dir):
            return None

        # 从 partial 文件中提取 source_file 集合
        extracted_sources = set()
        for fname in os.listdir(partial_dir):
            if not fname.startswith("partial-extract-") or not fname.endswith(".md"):
                continue
            # N16: supplement 补提取 partial（partial-extract-supplement-*.md）无对应
            # batch-plan 条目（补提取源可能超出原 batch-plan 范围），跳过 F1 覆盖检查，
            # 避免误报 "NO matching batch-plan entry"（INFO 级噪音）。
            if "-supplement-" in fname:
                continue
            fpath = os.path.join(partial_dir, fname)
            try:
                with open(fpath, "r", encoding="utf-8") as f:
                    content = f.read(8192)  # 读前 8KB 头信息即可
                # 从 YAML frontmatter 或 derived_from 行提取 source_file
                # F-13(2026-09-16)：字符类收紧为 [^"\n]+（排除引号与换行）。
                # 原式 (.+?) 配贪婪可选引号 "?，在 derived_from 内嵌 file: "xxx.md" 的形态下
                # 会在引号处截断，产出 `file: "定位终端技术要` 这类畸形串 → 落进 extra_sources
                # 触发 F1 假告警（实测 1 例，缺 .md 后缀故 substring 比对也拦不住）。
                # 收紧后该形态因无法跨引号抵达行尾而【匹配失败】，从原理上消除。
                import re
                for m in re.finditer(r'(?:source_file|source_path):\s*"?([^"\n]+)"?\s*$', content, re.MULTILINE):
                    extracted_sources.add(m.group(1).strip())
                # 也检查 derived_from 中的路径（同上收紧）
                for m in re.finditer(r'derived_from:\s*"?([^"\n]+)"?\s*$', content, re.MULTILINE):
                    extracted_sources.add(m.group(1).strip())
            except Exception:
                continue

        # 从 batch-plan 读取预期源文件
        batch_plan_path = args.batch_plan
        if not batch_plan_path:
            config = cfg_mod.load_config(args.config)
            batch_plan_path = os.path.join(config["extracted_dir"], "batch-plan.yaml")

        if not os.path.exists(batch_plan_path):
            return None

        with open(batch_plan_path, "r", encoding="utf-8") as f:
            plan = yaml.safe_load(f)

        planned = []
        for b in plan.get("batches", []):
            planned.append({
                "batch_id": b["batch_id"],
                "file_path": b.get("file_path", ""),
            })

        # 交叉对比
        missing = []
        for p in planned:
            fp = p["file_path"]
            # 检查是否有任一 extracted source 包含此 file_path
            found = any(
                fp in es or os.path.basename(fp) in es
                for es in extracted_sources
            )
            if not found:
                missing.append(p)

        extra = []
        # 检查 extracted sources 中是否有不在 planned 中的
        planned_names = {os.path.basename(p["file_path"]) for p in planned}
        for es in extracted_sources:
            bn = os.path.basename(es)
            if bn not in planned_names and not any(
                pp in es for pp in planned_names
            ):
                # 排除 partial-extract 自己的文件名
                if "partial-extract" not in bn:
                    extra.append(es)

        return {
            "expected_count": len(planned),
            "extracted_sources": sorted(extracted_sources),
            "missing_sources": missing,
            "extra_sources": extra,
        }
    except Exception as e:
        print(f"  [WARN] [F1] batch-coverage check error: {e}")
        return None


def _gen_a6_yaml_section(merged_entries, fc_mapping=None, domain_to_fc=None):
    """从 prd-merged entries 确定性生成 A.6 YAML 段。

    V8.4: A.6 从 Block A Worker 的 AI 自由度剥离为确定性步骤。
    V8.5: 支持 fc_mapping 重编号 REQ-ID。
    V9.0: 支持 MERGED-xxx 占位符 → 正式 REQ-ID 转换（domain_to_fc）。
    """
    type_order = {"F": 0, "P": 1, "H": 2, "M": 3, "T": 4, "R": 5}
    type_names = {"F": "功能需求", "P": "性能需求", "H": "硬件需求",
                  "M": "结构需求", "T": "试验要求", "R": "法规要求"}

    if fc_mapping is None:
        fc_mapping = {}

    a6_entries = []
    stats = {"F": 0, "P": 0, "H": 0, "M": 0, "T": 0, "R": 0, "UNANCHORED": 0}

    for entry in merged_entries:
        fp = _entry_anchor(entry)
        if _is_safe_anchor(fp):
            stats["UNANCHORED"] += 1
            continue

        req_id = entry.get("req_id", "")
        import re as _re_a6

        # V9.0: 处理 MERGED-xxx 占位符 → 正式 REQ-ID
        if domain_to_fc:
            m_merged = _re_a6.match(r'MERGED-([FPHMTR])-(\w+)-(\d{3})', req_id)
            if m_merged:
                tc = m_merged.group(1)
                domain = m_merged.group(2)
                seq = int(m_merged.group(3))
                # U-03：UNANCHORED/UNMATCHED 不转正式编号（保持占位，A.2.3 承载）；
                # 域查表失败同样保持占位（原 fc=99 兜底移除）
                if domain in ("UNANCHORED", "UNMATCHED"):
                    req_id = m_merged.group(0)
                else:
                    fc = domain_to_fc.get((tc, domain))
                    req_id = f"REQ-{tc}-{fc}{seq:04d}" if fc is not None else m_merged.group(0)
        elif fc_mapping:
            # 旧版兼容: REQ-xxx 格式的 fc 重编号
            m = _re_a6.match(r'(REQ-[FPHMTR]-)(\d{2})(\d{4})', req_id)
            if m:
                old_fc = m.group(2)
                new_fc = fc_mapping.get(old_fc, old_fc)
                req_id = m.group(1) + new_fc + m.group(3)

        type_code = entry.get("_type_code", "?")
        domain = entry.get("_domain", "UNKNOWN")

        # Flatten params: {name: {value, unit, source}} → {name: value}
        raw_params = entry.get("params", {})
        params = {}
        for k, v in raw_params.items():
            if isinstance(v, dict):
                val = v.get("value", v)
            else:
                val = v
            if val is not None and val != "" and val != {}:
                params[k] = val

        a6_entries.append({
            "req_id": req_id,
            "anchor_id": fp,
            "type_code": type_code,
            "domain": domain,
            "params": params,
        })

        if type_code in stats:
            stats[type_code] += 1

    # Sort: F→P→H→M→T→R, then anchor_id alpha
    a6_entries.sort(key=lambda x: (type_order.get(x["type_code"], 99), x["anchor_id"]))

    # Render YAML
    lines = []
    lines.append("## A.6 知识库参数（锚点映射）")
    lines.append("")
    total_anchored = sum(stats[t] for t in "FPHMTR")
    unique_fps = len(set(e["anchor_id"] for e in a6_entries))
    lines.append(
        f"> **生成说明**：本附录从 prd-merged.md 全量遍历 §3~§8 全部条目，"
        f"按 anchor_id 分组展示知识库参数。覆盖 F/P/H/M/T/R 六种 type_code。"
        f"共 {total_anchored} 条已锚定需求条目，{stats['UNANCHORED']} 条 UNANCHORED 条目待归类后补充分类。"
    )
    lines.append("")
    lines.append("```yaml")
    lines.append("a6_index:")

    current_type = None
    for entry in a6_entries:
        tc = entry["type_code"]
        if tc != current_type:
            current_type = tc
            tn = type_names.get(tc, tc)
            lines.append(f"  # === {tc}-type: {tn} ===")

        lines.append(f"  - req_id: \"{entry['req_id']}\"")
        lines.append(f"    anchor_id: \"{entry['anchor_id']}\"")
        lines.append(f"    type_code: \"{entry['type_code']}\"")
        lines.append(f"    domain: \"{entry['domain']}\"")

        if entry["params"]:
            params_str = json.dumps(entry["params"], ensure_ascii=False,
                                    separators=(', ', ': '))
            lines.append(f"    params: {params_str}")
        else:
            lines.append("    params: {}")

    lines.append("```")
    lines.append("")
    lines.append(
        f"> 共 {total_anchored + stats['UNANCHORED']} 条需求，{unique_fps} 个唯一锚点，"
        f"覆盖六种 type_code (F:{stats['F']}/P:{stats['P']}/H:{stats['H']}"
        f"/M:{stats['M']}/T:{stats['T']}/R:{stats['R']})。"
        f"{stats['UNANCHORED']} 条 UNANCHORED 条目待归类后补充分类。"
    )
    return "\n".join(lines)


def _replace_a6_section(full_prd, new_a6):
    """在 full_prd 中确定性替换 A.6 段（从 ## A.6 到下一个 ## 或 # 章节）。"""
    lines = full_prd.split("\n")
    start = None
    end = None
    in_code_block = False

    for i, line in enumerate(lines):
        if line.startswith("```"):
            in_code_block = not in_code_block
        if not in_code_block and start is None and line.startswith("## A.6"):
            start = i
        if start is not None and not in_code_block and i > start and \
           (line.startswith("## ") or line.startswith("# ")):
            end = i
            break

    if start is None:
        return full_prd  # No A.6 section — shouldn't happen but be safe

    if end is None:
        end = len(lines)

    new_lines = new_a6.split("\n")
    result = lines[:start] + new_lines + lines[end:]
    return "\n".join(result)


def _build_fc_mapping(config, merged_entries=None):
    """从 domain_filter.include 构建 old_fc → new_fc 映射。

    include 列表的顺序 = 新的 fc 码（01, 02, 03...）。
    若提供 merged_entries，自动跳过无条目的域（空域不占 fc 位）。
    从 anchor_index.json 加载原始 fc 码（锚点线 V2.0：fc = 类别 id domain_code，
    锚点索引 domains[].type_code 区分六类，天然避免同名域覆盖）。
    返回 {old_fc_str: new_fc_str} 和 active_included 列表（仅含实际有条目的域）。
    仅映射 F-type（其他 type 的 fc 码不受 domain_filter 影响）。
    """
    domain_filter = config.get("domain_filter", {})
    included = domain_filter.get("include", [])
    # V1.3.3 联调修复(2026-08-07): domain_filter.include 未配置时，从 merged_entries
    # 收集全部有条目的 F 域（按规范顺序），否则 F 域 fc 映射缺失 → _assign_final_req_ids
    # fallback fc=99 → REQ-F-990xxx 污染正式编号体系（历史轮联调复现）。
    if not included and merged_entries is not None:
        _seen_f = []
        for _e in merged_entries:
            _aid = str(_e.get("anchor_id") or _e.get("fingerprint") or "")
            if not _aid or _aid in ("UNANCHORED", "UNMATCHED"):
                continue
            _tc = _e.get("_type_code", "")
            _dm = _e.get("_domain", "")
            if _tc == "F" and _dm and _dm not in _seen_f:
                _seen_f.append(_dm)
        # N22 收敛：F 域规范顺序唯一权威在 domains.py（锚点功能模板类别派生）
        included = domains.sort_f_domains(_seen_f)
    if not included:
        return {}, []

    # 从 anchor_index.json 加载 F-type domain→fc 映射（锚点线 fc = domain_code 类别 id）
    anchor_index_path = os.path.join(config["extracted_dir"], "anchor_index.json")
    domain_old_fc = {}  # domain_code → old_fc (F-type only)
    if os.path.exists(anchor_index_path):
        try:
            idx_data = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))
            for dom in idx_data.get("domains", []):
                if dom.get("type_code") != "F":
                    continue  # 仅映射 F-type
                dc = dom.get("domain_code", "")
                if dc:
                    domain_old_fc[dc] = str(dc).zfill(2)
        except Exception:
            pass

    # 锚点线 V2.0：指纹树 YAML 回退已随树废弃（anchor_index.json 是唯一 fc 权威）。

    # V8.6: 若提供 merged_entries，自动检测哪些域有实际条目并跳过空域
    # 从 prd-merged 条目的 _domain 字段提取有条目的域集合
    domains_with_entries = set()
    if merged_entries is not None:
        for entry in merged_entries:
            _aid = str(entry.get("anchor_id") or entry.get("fingerprint") or "")
            if not _aid or _aid in ("UNANCHORED", "UNMATCHED"):
                continue
            dom = entry.get("_domain", "")
            if dom:
                domains_with_entries.add(dom)

    # Build mapping: old_fc → new_fc
    # 空域自动跳过，不占 fc 编号位
    fc_mapping = {}
    active_included = []
    fc_idx = 1
    for domain in included:
        if merged_entries is not None and domain not in domains_with_entries:
            continue  # 自动跳过空域，不分配 fc
        new_fc = str(fc_idx).zfill(2)
        fc_idx += 1
        old_fc = domain_old_fc.get(domain)
        active_included.append(domain)
        if old_fc and old_fc != new_fc:
            fc_mapping[old_fc] = new_fc

    return fc_mapping, active_included


def _assign_final_req_ids(full_prd, domain_to_fc, fc_mapping=None):
    """替换 MERGED 占位符 + F-{fc} 域编号为最终 REQ-ID。

    两遍替换：
    1. MERGED-{TYPE}-{domain}-{seq:03d} → REQ-{TYPE}-{fc:02d}{seq:04d}
       - fc 从 domain_to_fc 查表（UNANCHORED → fc=99）
    2. §3.1 中 F-{old_fc} → F-{new_fc}（基于 fc_mapping）

    Args:
        full_prd: 拼接后的完整 PRD 文本
        domain_to_fc: {(type_code, domain_code): final_fc_str}（所有 type，key 含 type_code 防跨 type 覆盖）
        fc_mapping: {old_fc: new_fc}（仅 F-type 重映射）

    Returns:
        替换后的 PRD 文本
    """
    import re as re_mod

    # ── Pass 1: 替换 MERGED 占位符 ──
    def _repl_merged(match):
        tc = match.group(1)
        domain = match.group(2)
        seq_str = match.group(3)
        if domain == "UNANCHORED":
            # S4 路径删除(2026-08-18)：UNANCHORED 不进正文（渲染层已无该路径）——
            # 保持 MERGED-{tc}-UNANCHORED-{seq} 占位，唯一承载 = A.2.3 OI
            return f"MERGED-{tc}-UNANCHORED-{seq_str}"
        fc = domain_to_fc.get((tc, domain))
        if fc is None:
            # U-03：fc 查表失败不再兜底 fc=99（REQ-F-990xxx 污染正式编号体系，历史两轮
            # 复现）——保持 MERGED 占位并显式告警，由编排器归 A.2.3 待归类，禁止进正文编号。
            print(f"  [WARN] [N32/U-03] domain_to_fc 未注册 (type={tc}, domain={domain}, seq={seq_str})"
                  f" → 保持 MERGED 占位（不分配正文编号），请检查锚点索引/merged 域或经 domain-judge 归类")
            return match.group(0)
        seq = int(seq_str)
        return f"REQ-{tc}-{fc}{seq:04d}"

    pattern_merged = r'MERGED-([FPHMTR])-(\w+)-(\d{3})'
    full_prd = re_mod.sub(pattern_merged, _repl_merged, full_prd)

    # ── Pass 2: 重编号 §3.1 中的 F-{fc} 域编号 ──
    if fc_mapping:
        lines = full_prd.split("\n")
        result = []
        in_section_31 = False
        for line in lines:
            if "## 3.1" in line:
                in_section_31 = True
                result.append(line)
                continue
            if in_section_31 and (line.startswith("## ") or line.startswith("# ")):
                in_section_31 = False
                result.append(line)
                continue
            if in_section_31:
                for old_fc, new_fc in sorted(fc_mapping.items(),
                                             key=lambda x: -len(x[0])):
                    if old_fc == new_fc:
                        continue
                    # 匹配 F-{old_fc} 作为独立词（非长数字的一部分）
                    line = re_mod.sub(
                        r'\bF-' + old_fc + r'\b',
                        'F-' + new_fc,
                        line,
                    )
            result.append(line)
        full_prd = "\n".join(result)

    return full_prd


def _sort_sec32_blocks(full_prd: str, domain_to_fc: Dict[tuple, str]) -> str:
    """§3.2 章节按规范域序排序（N22 稳健版）。

    根因：generate worker 渲染的 §3.2 章节顺序不可靠（按 merged 条目字母序/遍历序），
    与规范域序（=fc 升序，TSP=01,BLE=02,...,MFG=14）不一致。
    早期实现"定位 §3.2 区域→切分→排序"依赖区域边界，三次边界 bug：
      ① `^## ` 不识别 Block D 的 `# 第4章`/`### 4.1` → §4~§6 被包含进区域；
      ② 字符偏移 +1 误匹配标题自身子串 → 末块截断；
      ③ `# 第4章`（1 级标题）被当 content 归入 3.2.14 块 → 夹进 3.2.8/3.2.9。
    稳健方案：按【全部 1~3 级标题】前瞻切分全文，只对 `### 3.2.N` 段排序重编号，
    其余段（`# 第4章`、`### 4.1` 等）保持原位 → 天然消除区域边界与标题夹层问题。

    Args:
        full_prd: 拼接后含 MERGED→REQ 替换完成的 PRD 文本
        domain_to_fc: {(type_code, domain_code): final_fc_str}（用于块内 REQ-F-{fc} 反查域）

    Returns:
        排序重编号后的 PRD 文本。
    """
    import re  # 本模块无模块级 import re（各处局部别名），函数内显式导入
    _segments = re.split(r'(?m)^(?=#{1,3} )', full_prd)
    _sec32_indices = [i for i, _s in enumerate(_segments)
                      if re.match(r'^### 3\.2\.(?:\d+|X) ', _s)]
    if len(_sec32_indices) >= 2:
        _sec_blocks = []
        for _i in _sec32_indices:
            # 注意：seg 是整段（标题+内容），不能用 `$` 锚定字符串末尾（标题行后还有内容）
            _hm = re.match(r'^### 3\.2\.(\d+|X) (.*)', _segments[_i])
            _dom = ""
            _fcm = re.search(r'REQ-F-(\d{2})\d{4}', _segments[_i])
            if _fcm:
                for (_t, _d), _v in domain_to_fc.items():
                    if _t == "F" and _v == _fcm.group(1):
                        _dom = _d
                        break
            _sec_blocks.append({"num": _hm.group(1), "title": _hm.group(2).strip(),
                                "content": _segments[_i], "dom": _dom, "_orig": _i})
        _ordered = domains.sort_f_domains([b["dom"] for b in _sec_blocks if b["dom"]])
        _rank = {d: i for i, d in enumerate(_ordered)}
        _sec_blocks.sort(key=lambda b: (_rank.get(b["dom"], 10 ** 9), b["_orig"]))
        # 重编号（按排序后顺序）+ 放回原 §3.2 位置（_sec32_indices 通常连续；其余段原位不动）
        for _new_num, (_b, _slot) in enumerate(zip(_sec_blocks, _sec32_indices), 1):
            _segments[_slot] = re.sub(r'^### 3\.2\.(?:\d+|X) ', f'### 3.2.{_new_num} ',
                                      _b["content"], count=1)
        full_prd = "".join(_segments)
        print(f"  [N22] §3.2 章节按规范域序排序: {len(_sec_blocks)} 章节（fc 升序："
              + ",".join(b["dom"] or b["title"][:8] for b in _sec_blocks) + "）")
    return full_prd


def _remove_empty_domain_sections(full_prd, fc_mapping, merged_entries):
    """从 §3.1（功能清单）和 §3.2（功能详解）中移除空域。

    空域定义：prd-merged.md 中该域锚定条目数 = 0。
    同时处理 excluded domains 中的 BLE/SIF 残存条目。
    """
    import re as re_mod

    # 统计 prd-merged 中每个 domain 的条目数（按新 fc）
    domain_has_entries = {}  # new_fc → bool

    # 从 fc_mapping 反推 new_fc → old_fc → domain entries
    # 先重建 new_fc → old_fc
    new_to_old = {}
    for old_fc, new_fc in fc_mapping.items():
        new_to_old[new_fc] = old_fc

    # 统计每个 domain（按 new_fc）的条目
    for entry in merged_entries:
        fp = _entry_anchor(entry)
        if _is_safe_anchor(fp):
            continue
        req_id = entry.get("req_id", "")
        # 从 req_id 提取 fc
        m = re_mod.match(r'REQ-[FPHMTR]-(\d{2})\d{4}', req_id)
        if m:
            old_fc = m.group(1)
            new_fc = fc_mapping.get(old_fc, old_fc)
            domain_has_entries[new_fc] = True

    # 从 config 获取 included domains，确定期望的 fc
    # 不在 fc_mapping 中的域视为空域

    # 移除 §3.1 中的空域行
    lines = full_prd.split("\n")
    result = []
    skip_until_section_end = False
    in_section_31_table = False

    for line in lines:
        # 检测 §3.1 表格
        if "## 3.1" in line or "### 3.1" in line:
            in_section_31_table = True
            result.append(line)
            continue
        if in_section_31_table and line.startswith("## "):
            in_section_31_table = False
            result.append(line)
            continue
        if in_section_31_table:
            # 检查是否是空域行：| REQ-F-{fc}xxxx |
            m = re_mod.match(r'\| REQ-F-(\d{2})x{4} \|', line)
            if m:
                fc = m.group(1)
                if fc not in domain_has_entries:
                    continue  # 跳过空域行
            # 检查"本域暂无独立需求条目"
            if "本域暂无独立需求条目" in line:
                continue  # 跳过
            result.append(line)
        else:
            result.append(line)

    full_prd = "\n".join(result)

    # 移除 §3.2 中的空域子节
    # 匹配 ### 3.2.N {name} ... 直到下一个 ### 或 ##
    # 如果该节对应的 fc 域无条目，移除整个子节
    # 这比较复杂 — 用简单的启发式方法
    lines = full_prd.split("\n")
    result = []
    i = 0
    while i < len(lines):
        line = lines[i]
        m = re_mod.match(r'^### 3\.2\.\d+ (.+)$', line)
        if m:
            # 找到子节标题，检查该域是否有条目
            # 从后续行中的 REQ-IDs 判断
            section_has_entries = False
            j = i + 1
            while j < len(lines):
                next_line = lines[j]
                if re_mod.match(r'^### 3\.2\.\d+ ', next_line) or next_line.startswith("## "):
                    break
                if re_mod.match(r'\| REQ-F-', next_line):
                    section_has_entries = True
                    break
                # 检查空域标注
                if "本域暂无独立需求条目" in next_line:
                    section_has_entries = False
                    break
                j += 1

            if section_has_entries:
                result.append(line)
            else:
                # 跳过整个空域子节（直到下一个 ### 或 ##）
                while i + 1 < len(lines):
                    i += 1
                    next_line = lines[i]
                    if re_mod.match(r'^### 3\.2\.\d+ ', next_line) or next_line.startswith("## "):
                        result.append(next_line)  # 保留下一个标题
                        break
                i += 1
                continue
        result.append(line)
        i += 1

    return "\n".join(result)


def _postprocess_splice(full_prd: str, config: Dict[str, Any]) -> str:
    """splice 后处理（N22/N23/N24, 2026-08-07）：确定性填充 Block A 渲染的占位符。

    - N22: §3.1 功能清单「详细章节」引用按域名匹配实际 §3.2 章节号重写
          （Block A 静态按 fc 序渲染，与 Block B/C 渲染顺序错位）。
    - N23: A.3 GQ-8 审计表 / A.2 OI [*-PENDING] 占位符确定性填充
          （A.5 六维自评由 verify 阶段回填，见 verifier GQ-5）。
    - N24: A.1 需求统计口径（merged 计数 vs body 渲染）加注。
    """
    import re as _re

    # F-23(2026-09-16)：A.3「审计日期」改为【确定性取值】。
    # 原实现用 partial_io.now_ts() —— 每次 splice 都不同；而全量稿 prd-{id}.full.md
    # = 正文 + 附录，附录含 A.3 ⇒ [N1] 的 sha256「review 基准」每次重跑都变、不可复现
    # （实测同一输入连续两次：fe6b641f… vs 197075ca…；主文因不含 A.3 而字节稳定）。
    # 改用 prd-merged.md 的 _meta.generated_at —— 由 merge 写入一次，对同一输入恒定。
    # 取不到则回退空串（宁可留空，也不引入新的不确定性）。
    _audit_ts = ""
    try:
        _audit_md = partial_io.load_prd_merged(
            os.path.join(config["extracted_dir"], "prd-merged.md"))
        _audit_ts = str((_audit_md.get("_meta") or {}).get("generated_at", "")).strip()
    except Exception:
        _audit_ts = ""

    # ── N22: §3.1 引用按域名匹配实际章节标题 ──
    _headings = {}
    for _m in _re.finditer(r"^### 3\.2\.(\d+) (.*)$", full_prd, _re.MULTILINE):
        _headings[_m.group(1)] = _m.group(2).strip()
    if _headings:
        _lines = full_prd.split("\n")
        _in31 = False
        _n22_fixed = 0
        for _i, _line in enumerate(_lines):
            if "## 3.1" in _line:
                _in31 = True
                continue
            if _in31 and (_line.startswith("## ") or _line.startswith("# ")):
                _in31 = False
            if not _in31:
                continue
            _fm = _re.match(r"^\|\s*F-\d{2}\s*\|\s*([^|]+)\|.*\|\s*见§3\.2\.\d+\s*\|$", _line)
            if _fm:
                _name = _fm.group(1).strip()
                _matched = None
                for _sn, _st in _headings.items():
                    if _name and (_st.startswith(_name) or _name in _st):
                        _matched = _sn
                        break
                if _matched:
                    _new_line = _re.sub(r"见§3\.2\.\d+", f"见§3.2.{_matched}", _line)
                    if _new_line != _line:
                        _lines[_i] = _new_line
                        _n22_fixed += 1
        if _n22_fixed:
            full_prd = "\n".join(_lines)
            print(f"  [N22] §3.1 功能清单引用重写: {_n22_fixed} 处（按域名匹配实际章节号）")

    # ── N23 修复(2026-08-08): A.3 GQ-8 审计汇总确定性回填（按行标签，不再依赖幽灵标记）──
    # 根因：模板用 `<!-- AI_FILL -->`，旧正则找 `<!-- 由 GQ-8 填充 -->`（模板 0 出现）→ 静默 no-op。
    # 现复用 verifier.audit_value_anchors_stats（GQ-8 同一数据源）按行标签填 7 行审计汇总。
    _n23_fixed = 0
    try:
        _va = verifier.audit_value_anchors_stats(config, full_prd)
        _a3_total = _va["total"]
        _a3_concl = ("WARNING（无可审计项：A.6 无 slot 必填参数 / A.6 解析失败）"
                     if _a3_total == 0
                     else ("PASS" if _va["fail"] == 0 else f"WARNING（{_va['fail']} 项必填参数未填充）"))
        _a3_labels = {
            "总锚点数": "total", "fidelity_check=pass": "pass",
            "fidelity_check=fail": "fail",
            "ARCH-SHIFT（已记录ADL）": "arch_logged",
            "ARCH-SHIFT（未记录ADL）": "arch_unlogged",
            "审计日期": "date", "结论": "conclusion",
        }
        _a3_vals = {
            "total": [_a3_total], "pass": [_va["pass"]], "fail": [_va["fail"]],
            "arch_logged": [0], "arch_unlogged": [0],
            "date": [_audit_ts], "conclusion": [_a3_concl],
        }
        _a3_new, _a3_repl = partial_io.fill_table_cells(
            full_prd, "### 审计汇总", _a3_labels,
            label_col=1, target_cols=[2], values=_a3_vals)
        if _a3_repl:
            full_prd = _a3_new
            _n23_fixed += _a3_repl
        # A.3 表体占位行：无 value_anchors 时确定性清空
        if _a3_total == 0:
            _a3_body = _re.sub(
                r"^\|\s*<!-- AI_FILL: 从value_anchors生成 -->.*\|$",
                "| — | 无 value_anchors 声明（数据驱动，GQ-8 审计为空） | — | — | — | — | — |",
                full_prd, flags=_re.MULTILINE)
            if _a3_body != full_prd:
                full_prd = _a3_body
                _n23_fixed += 1
    except Exception as _a3e:
        print(f"  [WARN][N23] A.3 审计汇总回填失败: {_a3e}")

    # ── N23: OI [*-PENDING] → [*-REVIEW]（封面值已取，待正式确认）──
    _before = full_prd
    full_prd = full_prd.replace("[CUSTOMER-PENDING]", "[CUSTOMER-REVIEW]")
    full_prd = full_prd.replace("[MODEL-PENDING]", "[MODEL-REVIEW]")
    if full_prd != _before:
        _n23_fixed += 1

    if _n23_fixed:
        print(f"  [N23] splice 占位符确定性填充: {_n23_fixed} 处（A.3 GQ-8 审计汇总 / OI PENDING→REVIEW）")

    # ── N24 修复(2026-08-08): A.1 双层统计口径（正文渲染 vs A.6 合计含 supplement）──
    # 根因：Block A worker 用 merged 计数（含 UNANCHORED/supplement），与正文实际渲染数不符
    # （第 7 轮实测 F=149/290 vs 正文 F=123/261）。现由 splice 确定性重算：
    #   正文渲染 = 正文表格唯一 REQ-ID 计数；A.6 合计 = merged 锚定条目计数。
    _n24_done = 0
    try:
        # 1) 正文渲染计数（§3.2 + §4~§8 表格，止于 ## A.1）
        _body_all = _re.findall(r"^\|\s*(REQ-[FPHMTR]-\d+)\s*\|",
                                full_prd.split("## A.1")[0], _re.MULTILINE)
        _body_cnt = {t: len({r for r in _body_all if r.split("-")[1] == t})
                     for t in ["F", "P", "H", "M", "T", "R"]}
        # 2) A.6 合计（merged 锚定条目，按 _type_code；含 supplement 影子）
        _merged = partial_io.load_prd_merged(
            os.path.join(config.get("extracted_dir", ""), "prd-merged.md"))
        _a6_cnt = {t: 0 for t in ["F", "P", "H", "M", "T", "R"]}
        _unanchored_n = 0
        for _e in _merged.get("entries", []):
            _fp = _entry_anchor(_e)
            if _is_safe_anchor(_fp):
                _unanchored_n += 1
                continue
            _tc = _e.get("_type_code", "")
            if _tc in _a6_cnt:
                _a6_cnt[_tc] += 1
        # 3) 双层口径行渲染（按行标签定位数量列，parts[2]）
        # 注意：键=行标签，值=类型码（此前键值反了导致 label 查不到 → 只更新了总计行）
        _type_row_label = {"功能需求数(F)": "F", "性能指标数(P)": "P", "硬件规格数(H)": "H",
                           "结构特性(M)": "M", "试验验证项(T)": "T", "法规认证项(R)": "R"}
        _a1_lines = full_prd.split("\n")
        for _i, _l in enumerate(_a1_lines):
            if not _l.startswith("|"):
                continue
            _parts = _l.split("|")
            if len(_parts) < 3:
                continue
            _label = _parts[1].strip().lstrip("**").rstrip("**")
            if _label in _type_row_label:
                _t = _type_row_label[_label]
                _b, _a = _body_cnt[_t], _a6_cnt[_t]
                _cell = (f"{_b}（正文）/ {_a}（A.6 含 {_a - _b} 条 supplement）"
                         if _a > _b else str(_b))
                _bold = "**" in _parts[1]
                _parts[2] = f" **{_cell}** " if _bold else f" {_cell} "
                _a1_lines[_i] = "|".join(_parts)
                _n24_done += 1
            elif _label == "总计":
                _sum_b = sum(_body_cnt.values())
                _sum_a = sum(_a6_cnt.values())
                _cell = f"{_sum_b}（正文）/ {_sum_a}（A.6）"
                _parts[2] = f" **{_cell}** "
                _a1_lines[_i] = "|".join(_parts)
                _n24_done += 1
        if _n24_done:
            full_prd = "\n".join(_a1_lines)
            print(f"  [N24] A.1 双层统计口径回填: {_n24_done} 行"
                  f"（正文 vs A.6；另 {_unanchored_n} 条 UNANCHORED 见 A.2）")
    except Exception as _n24e:
        print(f"  [WARN][N24] A.1 统计回填失败: {_n24e}")

    # ── N22 修复(2026-08-08): 清除破损 OI 行（仅编号无内容，review RQ-5/RQ-7 每轮检出）──
    # 注意：本函数内 re 别名是 _re（见函数头 import re as _re），勿用 re
    _broken_oi = _re.findall(r"^\|\s*OI-[\w-]+\s*\|$", full_prd, _re.MULTILINE)
    if _broken_oi:
        full_prd = _re.sub(r"^\|\s*OI-[\w-]+\s*\|$", "", full_prd, flags=_re.MULTILINE)
        print(f"  [N22] 清除破损 OI 行: {len(_broken_oi)} 条（仅编号无内容）")

    # ── N22 修复(2026-08-08): 清理 generate worker partial 头部注释（非 PRD 内容）──
    # Block A/B/C/D/N partial 的元信息注释（<!-- PRD Block X: ... --> 及其后 <!-- ... --> 行）
    # 不应出现在最终 PRD。清理后移除文件开头多余空行。
    # 2026-08-12 G4: [A-D] → [A-N]（方案 B 单 Block N 头部注释漏匹配致残留）
    _before = full_prd
    full_prd = _re.sub(r'<!-- PRD Block [A-N]:[^\n]*\n(?:<!--[^\n]*\n)*', '', full_prd)
    full_prd = _re.sub(r'^\n+', '', full_prd)
    if full_prd != _before:
        print(f"  [N22] 清理 partial 头部注释块")

    # ── G4 增强(2026-08-12): A.1 统计表 / A.3 审计表 确定性合成 ──
    # 根因（8-07 B4 复发 = Q7）：Block N 模板仅渲染 A.1/A.3 标题 + 注释占位，无表格骨架；
    # N23/N24 的 fill_table_cells 找不到行 → 静默 no-op → A.1/A.3 长期空。
    # 修复：直接把占位注释替换为确定性合成的完整表（不再依赖模板给骨架）。
    _g4_syn = 0
    try:
        _body_part = full_prd.split("## A.1")[0]
        _body_all = _re.findall(r"^\|\s*(REQ-[FPHMTR]-\d+)\s*\|", _body_part, _re.MULTILINE)
        _body_cnt = {t: len({r for r in _body_all if r.split("-")[1] == t}) for t in "FPHMTR"}
        _merged = partial_io.load_prd_merged(
            os.path.join(config.get("extracted_dir", ""), "prd-merged.md"))
        _a6_cnt = {t: 0 for t in "FPHMTR"}
        _unanchored_n = 0
        for _e in _merged.get("entries", []):
            _fp = _entry_anchor(_e)
            if _is_safe_anchor(_fp):
                _unanchored_n += 1; continue
            _tc = _e.get("_type_code", "")
            if _tc in _a6_cnt: _a6_cnt[_tc] += 1
        # A.1 统计表合成
        _a1_rows = [
            "| 需求类别 | 正文渲染数 | A.6合计 | 说明 |",
            "|---|---|---|---|",
            f"| 功能需求(F) | {_body_cnt['F']} | {_a6_cnt['F']} | §3 |",
            f"| 性能指标(P) | {_body_cnt['P']} | {_a6_cnt['P']} | §4 |",
            f"| 硬件规格(H) | {_body_cnt['H']} | {_a6_cnt['H']} | §5 |",
            f"| 结构特性(M) | {_body_cnt['M']} | {_a6_cnt['M']} | §6 |",
            f"| 试验验证(T) | {_body_cnt['T']} | {_a6_cnt['T']} | §7 |",
            f"| 法规认证(R) | {_body_cnt['R']} | {_a6_cnt['R']} | §8 |",
            f"| **总计** | **{sum(_body_cnt.values())}** | **{sum(_a6_cnt.values())}** | — |",
        ]
        if _unanchored_n:
            _a1_rows.append(f"\n> 另有 {_unanchored_n} 条 UNANCHORED 条目见 A.2（待人工归类）")
        _a1_table = "\n".join(_a1_rows)
        # 兼容两种 placeholder 格式：Block N worker 的 `<!-- A.1 placeholder ... -->` + `> 该记录...` 行，
        # 或旧 `<!-- 由 pipeline splice-prd 确定性生成 -->`
        _new, _n = _re.subn(
            r'(## A\.1[^\n]*\n\n)(?:<!-- [^>\n]*A\.1[^>\n]*(?:placeholder|by pipeline|由 pipeline)[^>\n]*-->|<!-- 由 pipeline splice-prd 确定性生成 -->)\n(?:>[^\n]*\n)?',
            lambda m: m.group(1) + _a1_table + "\n", full_prd)
        if _n:
            full_prd = _new; _g4_syn += _n
        # A.3 审计表合成（复用 verifier GQ-8 数据源）
        _va = verifier.audit_value_anchors_stats(config, full_prd)
        _a3_concl = ("WARNING（无可审计项：A.6 无 slot 必填参数）" if _va["total"] == 0
                     else ("PASS" if _va["fail"] == 0 else f"WARNING（{_va['fail']} 项必填参数未填充）"))
        _a3_rows = [
            "| 指标 | 值 |",
            "|---|---|",
            f"| 总锚点数 | {_va['total']} |",
            f"| fidelity_check=pass | {_va['pass']} |",
            f"| fidelity_check=fail | {_va['fail']} |",
            f"| ARCH-SHIFT（已记录ADL） | 0 |",
            f"| ARCH-SHIFT（未记录ADL） | 0 |",
            f"| 审计日期 | {_audit_ts} |",
            f"| 结论 | {_a3_concl} |",
        ]
        _a3_table = "\n".join(_a3_rows)
        _new, _n = _re.subn(
            r'(## A\.3[^\n]*\n\n)(?:<!-- [^>\n]*A\.3[^>\n]*(?:placeholder|by pipeline|由 pipeline)[^>\n]*-->|<!-- 由 pipeline GQ-8 阶段生成 -->)\n(?:>[^\n]*\n)?',
            lambda m: m.group(1) + _a3_table + "\n", full_prd)
        if _n:
            full_prd = _new; _g4_syn += _n
        if _g4_syn:
            print(f"  [G4] A.1/A.3 表合成: {_g4_syn} 处（确定性填充，8-07 B4 闭环）")
    except Exception as _g4e:
        print(f"  [WARN][G4] A.1/A.3 表合成失败: {_g4e}")

    # ── G4 增强(2026-08-12): A.2 合并行修复（Q8 换行断裂合并兜底）──
    # 正常 OI 行 7 列 = 8 个 |；注入行中插入 bug 致两条 OI 拼到一行（>8 个 |）。
    # 兜底：对 OI/OI-GAP 开头的行，若 | 数 > 8，截断保留首条 OI（前 8 个 |），丢弃拼接尾。
    try:
        _a2_lines = full_prd.split("\n")
        _a2_fixed = 0
        for _i, _l in enumerate(_a2_lines):
            if not _re.match(r'^\|\s*OI(-GAP)?-\d+\s*\|', _l):
                continue
            _pipes = _l.count("|")
            if _pipes > 8:
                _parts = _l.split("|", 8)  # 最多切 8 段 → 前 8 个 | 保留，第 9 段为拼接尾
                _a2_lines[_i] = "|".join(_parts[:8]) + "|"  # 重建为 7 列行
                _a2_fixed += 1
        if _a2_fixed:
            full_prd = "\n".join(_a2_lines)
            print(f"  [G4] A.2 合并行修复: {_a2_fixed} 条（截断拼接尾，恢复 7 列）")
    except Exception as _a2e:
        print(f"  [WARN][G4] A.2 合并行修复失败: {_a2e}")

    return full_prd


def _check_block_readiness(blocks: Dict[str, str], stable_sec: int = 3,
                           now: Optional[float] = None) -> Tuple[bool, List[str]]:
    """R-02（2026-08-10）：splice 前置就绪门控。返回 (ok, messages)。

    - ok=False：存在空文件（size==0）或状态读取失败 → hard fail（splice 拒绝执行）；
    - messages 含 [WARN]：mtime 距 now < stable_sec，文件可能仍在写入（编排器应以
      mtime 稳定 + generate worker Step 6b `_done` 标记为完成权威信号）。
    - now 参数供单测注入（避免真实 mtime 抖动）。

    竞态根因（本轮实证）：generate worker 未写完 splice 已执行 → Block 漏渲染。
    """
    import time as _time
    _now = now if now is not None else _time.time()
    messages: List[str] = []
    for bid in list(blocks.keys()):
        p = blocks[bid]
        try:
            sz = os.path.getsize(p)
            age = _now - os.path.getmtime(p)
        except OSError as e:
            messages.append(f"[FAIL][R-02] Block {bid} 状态读取失败：{e}")
            return False, messages
        if sz == 0:
            messages.append(f"[FAIL][R-02] Block {bid} 空文件（generate worker 未写出内容）：{p}")
            return False, messages
        if age < stable_sec:
            messages.append(f"[WARN][R-02] Block {bid} mtime 距今 {age:.1f}s < {stable_sec}s，"
                            f"可能仍在写入（编排器应以 mtime 稳定 + _done 标记为完成权威信号）")
    return True, messages


def _oi_category(row: str) -> str:
    """S10/R10-1: 按 OI 行的描述/来源列归 4 类（源冲突/跨类/新leaf/其他）。"""
    p = [x.strip() for x in row.split("|")]
    src = (p[3] if len(p) > 3 else "").lower()
    desc = (p[2] if len(p) > 2 else "")
    blob = (desc + " " + src).lower()
    # 范围排除登记（SCOPE-EXCLUDED）：蜂窝/ECALL/JT/T/防串扰等 out_of_scope 条目不归"新锚点候选"
    if any(k in blob for k in ("范围排除", "范围外", "项目范围外", "scope-excluded", "scope excluded", "sco-excluded")):
        return "范围排除（scope-excluded）"
    if "unanchored" in blob or "new-leaf" in blob or src == "extract":
        return "新锚点候选（UNANCHORED）"
    if "跨类" in desc or src == "f4" or "cross-type" in blob:
        return "跨类（同标题跨 type 重复）"
    if "跨源" in desc or src == "f3" or "cross-source" in blob or "value-conflict" in blob:
        return "源冲突（跨源取值差异）"
    return "其他（F1 漂移/待合并）"


def _f3_pair_class(main_val: str, alt_val: str) -> str:
    """F3-Fix3(2026-08-18)：值对分类 CONFLICT/HETERO/TEXT/SAME_VALUE/EMPTY。

    与 merger._is_empty_param_value/_equiv_param_value 同口径（splice 侧对已 merge 数据回溯分类）：
      CONFLICT  同量纲不同数值 → 真冲突，人工裁决取信
      HETERO    量纲族无交集 / 一方纯码描述 → 异构语义，建议拆参数槽
      TEXT      双方均无数值 → 需语义判（并文或拆槽）
      SAME_VALUE 数值+量纲集合相等 → 伪冲突（新 merge 不再产生；历史行剔除）
      EMPTY     备选空/占位 → 误报（新 merge 不再产生；历史行剔除）
    """
    import re as _re3
    # 剥证据后缀（"bytes(来自EXT-09-011)" → "bytes"），防 _from 溯源串污染空值/量纲判定
    _strip = lambda s: _re3.sub(r"\(来自[^)]*\)", "", str(s or "")).strip()
    main_val, alt_val = _strip(main_val), _strip(alt_val)
    _NU = _re3.compile(r"(-?\d+(?:\.\d+)?)\s*([a-zA-ZΩ%℃]{1,4})")
    _FAM = {"v": "V", "mv": "V", "kv": "V", "a": "A", "ma": "A", "ua": "A",
            "s": "T", "ms": "T", "us": "T", "min": "T", "h": "T",
            "%": "P", "℃": "C", "c": "C", "hz": "F", "khz": "F", "mhz": "F",
            "w": "W", "kw": "W", "m": "L", "mm": "L", "cm": "L", "km": "L"}

    def _sets(s):
        return {(m.group(1), _FAM.get(m.group(2).lower(), m.group(2).lower()))
                for m in _NU.finditer(str(s))}

    import merger as _mg
    if _mg._is_empty_param_value(alt_val):
        return "EMPTY"
    sm, sa = _sets(main_val), _sets(alt_val)
    if sm and sa:
        if sm == sa:
            return "SAME_VALUE"
        fam_m, fam_a = {f for _, f in sm}, {f for _, f in sa}
        if fam_m & fam_a:
            return "CONFLICT"
        return "HETERO"
    if sm or sa:
        return "HETERO"  # 一方无数值（码/描述 vs 数值）
    return "TEXT"


def _ensure_a5_skeleton(full_prd: str, config: Dict[str, Any]) -> str:
    """P0-4(2026-08-18)：A.5 六维自评骨架表确定性注入。

    根因：N23 回填按表格行标签填 AI_FILL 格子，但 Block N 偶发只写占位注释不渲染表格
    → 回填 0 处**静默 no-op**（本轮实测：PRD 只剩 `<!-- A.5 placeholder … -->`，
    RQ-6b 的 AI_FILL 模式也不认这个文案 → 双漏网，review 定 P0 escalated）。
    修法：splice 端若 A.5 无表格行 → 按模板结构注入骨架（AI_FILL 留给 verify N23 填分），
    同时剥掉占位注释。权重列读 config quality_gates.gq5_weights。
    """
    import re as _re5
    a5_s = full_prd.find("## A.5")
    if a5_s < 0:
        return full_prd
    a5_e = full_prd.find("### GQ-14", a5_s)
    if a5_e < 0:
        a5_e = full_prd.find("## A.6", a5_s)
    if a5_e < 0:
        a5_e = len(full_prd)
    seg = full_prd[a5_s:a5_e]
    if "| 完整性 |" in seg or "| 完整性|" in seg:
        return full_prd  # 骨架已在，N23 负责填分
    _w = (config.get("quality_gates", {}) or {}).get(
        "gq5_weights", {"CMP": 0.20, "VER": 0.20, "CON": 0.20, "TRC": 0.20,
                        "CLR": 0.15, "PRI": 0.05})
    _rows = [("完整性", "CMP"), ("可验证性", "VER"), ("一致性", "CON"),
             ("追溯性", "TRC"), ("明确性", "CLR"), ("优先级", "PRI")]
    _lbl = {"CMP": "覆盖度/占位符/锚点等", "VER": "模糊词/性能量化等",
            "CON": "逻辑矛盾/优先级等", "TRC": "无源项/Must来源等",
            "CLR": "术语/缩写等", "PRI": "优先级分布合理性等"}
    lines = [
        "## A.5 六维自评", "",
        "> **生成说明**：GQ-5 评分体系，加权平均 ≥75 分方可通过。得分由 Verifier 阶段 N23 回填。", "",
        "| 维度 | ID | 权重 | 得分(0-100) | 说明 |",
        "|:---|:---:|:---:|:---:|:---|",
    ]
    for zh, cid in _rows:
        lines.append(f"| {zh} | {cid} | {float(_w.get(cid, 0)):.2f} | <!-- AI_FILL --> "
                     f"| <!-- AI_FILL: {_lbl[cid]} --> |")
    lines.append("| **加权总分** | | **1.00** | **<!-- AI_FILL -->** | **≥75 PASS / <75 FAIL** |")
    lines.append("")
    new_seg = "\n".join(lines)
    full_prd = full_prd[:a5_s] + new_seg + full_prd[a5_e:]
    print("  [P0-4] A.5 骨架表已注入（7 行，AI_FILL 待 verify N23 回填）")
    return full_prd


def _p6_review_freshness(review_files, prd_path: str):
    """P0-3(2026-08-18)：review↔PRD 时效对账——review 落后于 PRD 即失效。

    实测：review 16:35 < PRD 19:25（重拼 4 轮后 finding 已失效仍 sign-off ready）。
    Returns: (ok, note)；review/PRD 任一缺失 → (True, "")（存在性由 P6 主检查负责）。
    """
    import os as _os3
    from datetime import datetime as _dt3
    if not review_files or not prd_path or not os.path.exists(prd_path):
        return True, ""
    _rv_mt = max(os.path.getmtime(f) for f in review_files)
    _prd_mt = os.path.getmtime(prd_path)
    if _rv_mt < _prd_mt:
        _fmt = lambda ts: _dt3.fromtimestamp(ts).strftime("%m-%d %H:%M")
        return False, (f"时效失败：review {_fmt(_rv_mt)} 落后于 PRD {_fmt(_prd_mt)}"
                       f"（重拼后未重跑 review，结论已失效——请重跑 post-review）")
    return True, ""


def _enrich_a2_oi_rows(full_prd: str, merged_entries, config: Dict[str, Any]) -> str:
    """A2-增强(2026-08-18)：A.2 既有 OI 行（Block N worker 生成）富化——从"总结性描述"到"可裁决证据行"。

    用户实测反馈：A.2.1/2.3/2.4 只有总结（无值对/无 REQ-ID/无来源细节），无法人工决策。三类富化：
      [CROSS-SOURCE-CONFLICT] F:xxx → 附 params._value_alternatives 冲突值对 + 关联 merged REQ-ID；
      [UNANCHORED] MERGED-F-UNANCHORED-00N → 附完整描述(≤300字) + 建议归属域 + 来源文件；
      [FP-DUP] F:xxx → 附同指纹全部条目的 REQ-ID/标题/来源文件（供合并方向裁决）。
    附加：责任人/日期为「—」的行统一填 oi_owner_default/oi_date_default。
    幂等：已含「冲突值对/完整描述/同指纹条目」标记的行跳过。
    """
    import re as _re2
    _owner = str(config.get("oi_owner_default") or "—")
    _date = str(config.get("oi_date_default") or "—")
    idx_fp, idx_unanch = {}, {}
    for e in (merged_entries or []):
        if not isinstance(e, dict):
            continue
        fp = _entry_anchor(e)
        if fp and not _is_safe_anchor(fp):
            idx_fp.setdefault(fp, []).append(e)
        elif _is_safe_anchor(fp):
            idx_unanch[str(e.get("req_id", ""))] = e

    def _val_pair(e) -> str:
        for k, pv in (e.get("params") or {}).items():
            if not (isinstance(pv, dict) and pv.get("_value_alternatives")):
                continue
            main = f"{pv.get('value', '')}{pv.get('unit', '')}"[:80]
            alts = []
            for a in pv["_value_alternatives"][:2]:
                if isinstance(a, dict):
                    alts.append(f"{a.get('value', '')}{a.get('unit', '')}"[:60] + f"(来自{a.get('_from', '?')})")
            if alts:
                return f"｜冲突值对: {k} 主值[{main}] vs 备选[{' / '.join(alts)}]"
        return ""

    out_lines = []
    enriched = 0
    dropped_noise = 0
    for line in full_prd.split("\n"):
        if not line.startswith("| OI-") or "|" not in line[5:]:
            out_lines.append(line)
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 8:
            out_lines.append(line)
            continue
        desc = cols[2]
        add = ""
        drop = False
        m_fp = _re2.search(r"(F:[A-Z0-9_\-]+)", desc)
        if "CROSS-SOURCE" in desc and m_fp and "冲突值对" not in desc:
            hits = idx_fp.get(m_fp.group(1)) or []
            if hits:
                add = _val_pair(hits[0])
                add += f"｜关联 {hits[0].get('req_id', '?')}"
        elif "[UNANCHORED]" in desc and "完整描述" not in desc:
            m_rid = _re2.search(r"(MERGED-F-UNANCHORED-\d+)", desc)
            e = idx_unanch.get(m_rid.group(1)) if m_rid else None
            if e:
                d = str(e.get("description", ""))[:300].replace("|", "/")
                _src = str(e.get("_source_file", "") or "")
                _sf = os.path.basename(_src)[:40] if _src else ""
                _dom = str(e.get("_anchor_suggested_domain", "") or "").strip()
                add = f"｜完整描述: {d}"
                if _dom:
                    add += f"｜建议归属: {_dom}"
                if _sf:
                    add += f"｜来源: {_sf}"
        elif "[FP-DUP]" in desc and "同指纹条目" not in desc and m_fp:
            hits = idx_fp.get(m_fp.group(1)) or []
            if len(hits) >= 2:
                _parts = []
                for h in hits[:3]:
                    _df = h.get("derived_from")
                    if isinstance(_df, dict):
                        _df = [_df]
                    _f = os.path.basename(str((_df or [{}])[0].get("file", "")))[:24] if _df else "?"
                    _parts.append(f"{h.get('req_id', '?')}「{(h.get('title') or '')[:20]}」({_f})")
                add = f"｜同指纹条目: {'；'.join(_parts)}"
        if add:
            cols[2] = desc + add
            enriched += 1
        # F3-Fix3：CROSS-SOURCE 行按值对类型打标签；EMPTY/SAME_VALUE 误报行整行剔除。
        # 仅对带值对证据（"vs 备选[...]"）的行分类——无证据行保持原样（不误删）。
        if "CROSS-SOURCE" in cols[2]:
            _cls_done = _re2.search(r"【(CONFLICT|HETERO|TEXT)[^】]*】", cols[2])
            _alt_m = _re2.search(r"vs 备选\[([^\]]*)\]", cols[2])
            if not _cls_done and _alt_m:
                _main_m = _re2.search(r"主值\[([^\]]*)\]", cols[2])
                _main_v = _main_m.group(1) if _main_m else cols[2]
                _cls = _f3_pair_class(_main_v, _alt_m.group(1))
                _LABEL = {
                    "CONFLICT": "【CONFLICT-真冲突：同量纲不同值，请按权威等级裁决取信】",
                    "HETERO": "【HETERO-异构值：语义层不同，建议拆参数槽（slot params）而非裁决】",
                    "TEXT": "【TEXT-需语义判：同一机制两种表述可并，不同机制需拆槽】",
                }.get(_cls)
                if _cls in ("EMPTY", "SAME_VALUE"):
                    drop = True
                    dropped_noise += 1
                elif _LABEL:
                    cols[2] = _LABEL + cols[2]
        if drop:
            continue
        # 责任人/日期兜底（— → config 默认）
        if cols[6] == "—" and _owner != "—":
            cols[6] = _owner
        if cols[7] == "—" and _date != "—":
            cols[7] = _date
        out_lines.append("| " + " | ".join(cols[1:8]) + " |")
    if enriched or dropped_noise:
        print(f"  [A2-增强] OI 行富化: {enriched} 行附证据；F3-Fix3 分类标签已打，"
              f"剔除误报行（空值/同值）: {dropped_noise}")
    return "\n".join(out_lines)


def _regroup_a2_ois(full_prd: str) -> str:
    """S10/R10-1(2026-08-13): 把 A.2 扁平 OI 表按 4 类拆子表（治 B4 可读性，88+ 行 → 分组）。

    仅重排 `## A.2` 段内 `| OI-... |` 行，不动其它章节。空组省略。
    """
    a2_s = full_prd.find("## A.2")
    if a2_s < 0:
        return full_prd
    a2_e = full_prd.find("## A.3", a2_s)
    if a2_e < 0:
        a2_e = len(full_prd)
    a2_lines = full_prd[a2_s:a2_e].split("\n")
    # 数据行：| OI-NNN... 或 | OI-GAP-...（排除表头 | OI-ID |...）
    oi = [ln for ln in a2_lines
          if ln.strip().startswith("| OI-")
          and (ln.strip()[5:6].isdigit() or ln.strip()[5:9] == "GAP-")]
    if not oi:
        return full_prd
    # R2.2(2026-08-17)：表头识别修复——Block N 表头是「| 问题编号 |…」（不含 "OI" 字样），
    # 旧启发式（首个含 OI 的 | 行）误把 OI-001 数据行当表头 → 每个分组表头位嵌一行 OI-001（3 处重复）。
    # 改为：仅认 OI-ID / 问题编号 列名行，否则用规范表头；分隔行用纯 |:-| 字符严格匹配。
    hdr = next((ln for ln in a2_lines if ln.strip().startswith("|")
                and ("OI-ID" in ln or "问题编号" in ln)),
               "| OI-ID | 描述 | 来源 | 严重度 | 状态 | 责任人 | 期望解决日期 |")
    import re as _re_mod
    _sep_re = _re_mod.compile(r"^\|[\s:\-|]+\|$")
    sep = next((ln for ln in a2_lines if _sep_re.match(ln.strip())),
               "|---|---|---|---|---|---|---|")
    cats: Dict[str, List[str]] = {}
    for r in oi:
        cats.setdefault(_oi_category(r), []).append(r)

    # A2-排序(2026-08-18)：组内确定性排序（用户实测"子章节排序乱"）。
    # 规则：① 行内指纹聚簇（同 fp 的 F3/FP-DUP 行相邻，便于成对裁决）；
    # ② 无指纹的 UNANCHORED 行按 MERGED-F-UNANCHORED-序号 升序（审核自然序）；
    # ③ 兜底 OI-ID。此前为"Block N 遇到序 + 注入追加序"，无规则。
    def _oi_sort_key(row: str):
        _m_fp = _re_mod.search(r"(F:[A-Z0-9_\-]+)", row)
        _fp = _m_fp.group(1) if _m_fp else ""
        _m_u = _re_mod.search(r"UNANCHORED-(\d+)", row)
        _useq = int(_m_u.group(1)) if _m_u else (0 if _fp else 10 ** 9)
        _m_o = _re_mod.search(r"\|\s*(OI-(?:GAP-)?\d+)", row)
        _oid = _m_o.group(1) if _m_o else ""
        return (0 if _fp else 1, _fp or _oid, _useq, _oid)

    order = ["源冲突（跨源取值差异）", "跨类（同标题跨 type 重复）",
             "新锚点候选（UNANCHORED）", "范围排除（scope-excluded）", "其他（F1 漂移/待合并）"]
    out = [a2_lines[0], "",
           "> 按 5 类分组（R10-1 + scope-excluded）：源冲突 / 跨类 / 新锚点候选 / 范围排除 / 其他。"
           "空组省略。组内按锚点聚簇 / UNANCHORED 序号排序（确定性）。", ""]
    n = 0
    for c in order:
        if not cats.get(c):
            continue
        n += 1
        rows = sorted(cats[c], key=_oi_sort_key)
        out += [f"### A.2.{n} {c}（{len(rows)} 条）", "", hdr, sep] + rows + [""]
    print(f"  [splice] A.2 OI 4 类分组+组内排序: {dict((k, len(v)) for k, v in cats.items())}")
    return full_prd[:a2_s] + "\n".join(out) + full_prd[a2_e:]


# 2026-09-16: 移除 _inject_a2_auto_notice()。它读 extracted_dir/auto_anchor_result.json，
# 而该产物自 V2.0 移除 auto-anchor 子命令后已无写入方（全库无写入点）→ 函数体首行
# os.path.exists 恒 False、永远原样返回 full_prd。属死代码，随本轮回溯清理删除。
# 注：auto_anchor.py 本身保留（worker_prompt.py:28 仍 import 其两个 helper）。


def cmd_splice_prd(args):
    """确定性拼接 Block A+B+C+附录 -> 最终 PRD。"""
    config = cfg_mod.load_config(args.config)
    # 锚点线 V2.0：F 域规范从锚点功能模板 categories 派生（domains.py 单源）
    domains.init_from_anchor_index(str(config.get("anchor_templates", "") or ""),
                                   cfg_mod.resolve_product_type(config),
                                   overlay_path=str(config.get("anchor_overlay", "") or ""))
    partial_dir = args.partial_dir or os.path.join(config["extracted_dir"], "partial")
    project_id = config["_project_id"]
    prd_path = args.out or os.path.join(config["specs_dir"], f"prd-{project_id}.md")

    print(f"拼接 PRD Block...")
    print(f"  partial_dir: {partial_dir}")

    # render_mode（K-17/M-11）：scripted=脚本渲染表格段（单 Block N + Block D NFR 语义渲染可选）；
    # worker=legacy 4-Block A/B/C/D——generate-worker legacy 模式已删除（K-17），此值保留仅为
    # 兼容旧产物拼接，命中时显式告警。CLI --render-mode 优先，次取 config，缺省 scripted。
    render_mode = getattr(args, "render_mode", None) \
        or (config.get("generate", {}) or {}).get("render_mode") \
        or "scripted"
    if render_mode == "worker":
        print("  [WARN][K-17] render_mode=worker（legacy A/B/C/D）已退役——"
              "generate-worker 不再支持 legacy 模式，建议改用 scripted")
    print(f"  render_mode: {render_mode}")

    # S-3 根因修复：Block 发现——优先规范名 partial-prd-block-{id}.md；
    # worker 偶发误命名（prd-block-{id}.md 缺 partial- 前缀）时 glob fallback 自动识别+告警，
    # 避免要求人工重命名（原 bug：splice 漏匹配 → PRD 静默缺章节）。
    import glob as _gblk
    _block_ids = ["N"] if render_mode == "scripted" else ["A", "B", "C", "D"]
    blocks = {}
    for bid in _block_ids:
        canonical = os.path.join(partial_dir, f"partial-prd-block-{bid}.md")
        if os.path.exists(canonical):
            blocks[bid] = canonical
            continue
        fallback = _gblk.glob(os.path.join(partial_dir, f"*-block-{bid}.md"))
        if fallback:
            blocks[bid] = fallback[0]
            print(f"  [WARN][S-3] Block {bid} fallback: {os.path.basename(fallback[0])}"
                  f"（规范名应为 partial-prd-block-{bid}.md，请检查 generate worker 命名）")
    # scripted: Block N 必需；worker: A/B/C 必需（D 可选）
    _required = ["N"] if render_mode == "scripted" else ["A", "B", "C"]
    missing = [b for b in _required if b not in blocks]
    if missing:
        print(f"[FAIL] 缺失 Block 文件: {missing}（partial_dir={partial_dir}, render_mode={render_mode}）")
        return 1

    # R-02 就绪门控（2026-08-10）：防 splice 竞态漏渲染——存在性之外追加
    # ① 非空（size==0 → FAIL）；② mtime 稳定（< STABLE_SEC → WARN）。逻辑见
    # _check_block_readiness（可单测）。竞态根因：generate worker 未写完 splice 已执行。
    _ok, _msgs = _check_block_readiness(blocks)
    for _m in _msgs:
        print(_m)
    if not _ok:
        return 1

    contents = {}
    for k, v in blocks.items():
        try:
            contents[k] = Path(v).read_text(encoding="utf-8")
        except Exception as e:
            print(f"[FAIL] 读取 Block {k} 失败: {e}")
            return 1

    if render_mode == "scripted":
        # 方案 B：单 Block N（叙事 + sentinel 占位）→ pipeline 脚本渲染 §3.2/§4~§8 表格段。
        # REQ-ID 列保持 MERGED-xxx 占位，编号终定仍由下游 _assign_final_req_ids 完成。
        full_prd = contents["N"]
        import render_blocks
        _merged_path_r = os.path.join(config["extracted_dir"], "prd-merged.md")
        _md_r = partial_io.load_prd_merged(_merged_path_r)
        _merged_entries_r = _md_r.get("entries", [])
        _aidx_r = getattr(args, "anchor_index", "") or os.path.join(
            config["extracted_dir"], "anchor_index.json")
        # 锚点模板权威路径 = config.anchor_templates（@pkg/templates/anchor-templates）
        _anchor_tpl_dir_r = str(config.get("anchor_templates", "") or "")
        _name_map_r = render_blocks.build_domain_name_map(_aidx_r)
        _spec_tpl_r = render_blocks.build_spec_tpl_map(_aidx_r)  # P1+P2 G4 问题2: spec_value_tpl（锚点线：模板可选扩展字段）
        _param_zh_r = render_blocks.build_param_zh_map(_anchor_tpl_dir_r)  # R2: 参数中文标签（锚点线：全局词典）
        _sec32_r = render_blocks.render_sec32_f(_merged_entries_r, None, _name_map_r, _spec_tpl_r, _param_zh_r)
        _nfr_r = render_blocks.render_nfr_sections(_merged_entries_r, _name_map_r, _spec_tpl_r, _param_zh_r)
        # FB-PRD-MASTER-001/K-16（M-07）：Block D NFR 语义渲染回验门——
        # 存在 partial-prd-block-D.md 时逐行回验（数值/标识符零新增），通过行采用 AI 语义成文
        # （REQ-ID/优先级/来源/知识库ID 列以脚本权威重建），失败行回退 scripted（行级回退）。
        _block_d_path = os.path.join(partial_dir, "partial-prd-block-D.md")
        if os.path.isfile(_block_d_path):
            try:
                import nfr_verify
                _bd_text = open(_block_d_path, encoding="utf-8").read()
                _nfr_r, _k16 = nfr_verify.verify_and_merge_block_d(
                    _bd_text, _merged_entries_r, _nfr_r)
                print(f"  [K-16] Block D 回验: NFR 总数 {_k16['total']}｜worker 行 {_k16['worker_rows']}"
                      f"｜通过 {_k16['verified']}｜回退 {len(_k16['fallback'])}"
                      f"｜缺失 {len(_k16['missing'])}")
                for _fb in _k16["fallback"][:5]:
                    print(f"    - 回退 {_fb['req_id']}: {_fb['reason']}")
            except Exception as _e_k16:
                print(f"  [WARN][K-16] Block D 回验异常（整体回退 scripted）: {_e_k16}")
        _S32, _SNFR = "<!-- SCRIPTED: §3.2 -->", "<!-- SCRIPTED: §4-8 -->"
        if _S32 not in full_prd:
            print(f"  [WARN][scripted] Block N 未含 {_S32} → §3.2 缺失")
        if _SNFR not in full_prd:
            print(f"  [WARN][scripted] Block N 未含 {_SNFR} → §4~§8 缺失")
        full_prd = full_prd.replace(_S32, _sec32_r).replace(_SNFR, _nfr_r)
        print(f"  [scripted] sentinel-stitch: §3.2({len(_sec32_r)} chars) + §4~§8({len(_nfr_r)} chars)")
        # S6(2026-08-13): §A.7 法规合规矩阵（R 类合规交叉引用）— 锚 ## A.6 前注入（无则追加）
        _a7_r = render_blocks.render_r_compliance_matrix(_merged_entries_r, _name_map_r)
        _r_n = sum(1 for _e in _merged_entries_r if _e.get("_type_code") == "R")
        if "## A.6" in full_prd:
            full_prd = full_prd.replace("## A.6", _a7_r + "\n## A.6", 1)
        else:
            full_prd += "\n\n" + _a7_r
        print(f"  [scripted] §A.7 法规合规矩阵注入({_r_n} R 条)")
    else:
        # legacy：Block A 提取附录 + A+B+C(+D)+appendix 拼接（worker 渲染全部章节）
        appendix = ""
        block_a_main = contents["A"]
        for pattern in ["\n# 附录A", "\n# 附录 A", "\n## 附录A", "\n## 附录 A"]:
            idx = block_a_main.find(pattern)
            if idx != -1:
                appendix = block_a_main[idx:]
                block_a_main = block_a_main[:idx]
                break
        if appendix:
            print(f"  Block A 附录提取: {len(appendix)} chars")
        else:
            print(f"  Block A 无附录标记，原文拼接")
        full_prd = block_a_main + "\n\n" + contents["B"] + "\n\n" + contents["C"]
        if "D" in contents:
            full_prd += "\n\n" + contents["D"]
        if appendix:
            full_prd += "\n\n" + appendix

    import re

    # ── V1.3.2(B-1): 确定性清理表格间空行 ──────────────────────────
    # Generate Worker 渲染表格时可能在行间插入空行（LLM 非确定性行为），
    # markdown 表格不允许行间空行，会破坏表格连续性。此处确定性清理：
    # 若一个空行的前一个非空行与后一个非空行都是表格行（| 开头），则删除该空行。
    _lines = full_prd.split("\n")
    _cleaned = []
    _removed_blank = 0
    for _li, _line in enumerate(_lines):
        if _line.strip() == "":
            _prev_txt = ""
            for _k in range(len(_cleaned) - 1, -1, -1):
                if _cleaned[_k].strip():
                    _prev_txt = _cleaned[_k].strip()
                    break
            _next_txt = ""
            for _j in range(_li + 1, len(_lines)):
                if _lines[_j].strip():
                    _next_txt = _lines[_j].strip()
                    break
            if _prev_txt.startswith("|") and _next_txt.startswith("|"):
                _removed_blank += 1
                continue  # 表格间空行，删除
        _cleaned.append(_line)
    full_prd = "\n".join(_cleaned)
    if _removed_blank > 0:
        print(f"  [FIX B-1] 清理表格间空行: {_removed_blank} 处")

    # ── V8.6: 动态 fc 映射 + REQ-ID 重编号 ──────────────────────────
    # 从 prd-merged.md 加载条目，_build_fc_mapping 自动跳过空域
    merged_path_for_fc = os.path.join(config["extracted_dir"], "prd-merged.md")
    merged_entries_for_fc = None
    if os.path.exists(merged_path_for_fc):
        try:
            md = partial_io.load_prd_merged(merged_path_for_fc)
            merged_entries_for_fc = md.get("entries", [])
        except Exception:
            pass

    # 构建 fc 映射（自动跳过无条目的域）
    fc_mapping, included_domains = _build_fc_mapping(config, merged_entries_for_fc)
    if fc_mapping:
        print(f"  FC mapping: {len(fc_mapping)} changes ({len(included_domains)} active domains)")
        for old, new in sorted(fc_mapping.items()):
            print(f"    fc {old} → {new}")

    # 构建 domain_to_fc 映射（所有 type）供 _assign_final_req_ids 使用
    # 锚点线 V2.0：merged 条目 _type_code/_domain 由 merger 按锚点索引直接写入，
    # anchor_index.json domains 为 fc（类别 id）唯一权威。
    domain_to_fc: Dict[tuple, str] = {}  # key=(type_code, domain_code)
    # 1. F 类型：按 included_domains 顺序分配（merged 实际 F 域；_build_fc_mapping 已回退收集）
    for _fi, _fdom in enumerate(included_domains):
        domain_to_fc[("F", _fdom)] = str(_fi + 1).zfill(2)
    # 2. 非 F 类型：从 anchor_index.json 加载原始 fc（锚点线 fc = domain_code 类别 id）
    _aidx_fc_path = os.path.join(config["extracted_dir"], "anchor_index.json")
    if os.path.exists(_aidx_fc_path):
        try:
            idx_data = json.loads(Path(_aidx_fc_path).read_text(encoding="utf-8"))
            for dom in idx_data.get("domains", []):
                dc = dom.get("domain_code", "")
                tc = dom.get("type_code", "")
                orig_fc = str(dc).zfill(2) if dc else ""
                if not dc or not orig_fc:
                    continue
                if tc == "F" and dc in included_domains:
                    continue  # F 已由 included_domains 覆盖
                if (tc, dc) not in domain_to_fc:
                    domain_to_fc[(tc, dc)] = orig_fc
        except Exception:
            pass
    # 2.5 去重：锚点索引同 type 内 fc 冲突防御（跨模板类别 id 撞号时）→
    #    冲突域重新分配到空档，避免 REQ-ID 跨章节复用（review RQ-6 复现 2026-08-07）
    _used_by_tc: Dict[str, set] = {}
    for (_t, _d), _fc in domain_to_fc.items():
        if _t == "F":
            continue
        _used_by_tc.setdefault(_t, set()).add(int(_fc))
    _seen_fc: Dict[tuple, str] = {}  # (tc, fc) -> first domain
    for (_t, _d), _fc in sorted(domain_to_fc.items(),
                                key=lambda x: (x[0][0], int(x[1]), x[0][1])):
        if _t == "F":
            continue
        _key = (_t, _fc)
        if _key in _seen_fc:
            _n = 1
            while _n in _used_by_tc[_t]:
                _n += 1
            domain_to_fc[(_t, _d)] = str(_n).zfill(2)
            _used_by_tc[_t].add(_n)
        else:
            _seen_fc[_key] = _d

    # 3. 补分配：merged 中出现的域锚点索引未收录（防御位），
    #    按该 type 现有 fc 之后的空档递增分配，避免 fallback fc=99
    if merged_entries_for_fc:
        _by_type: Dict[str, list] = {}
        for _e in merged_entries_for_fc:
            _aid = str(_e.get("anchor_id") or _e.get("fingerprint") or "")
            _tc = _e.get("_type_code", "")
            _dm = _e.get("_domain", "")
            if not _aid or _aid in ("UNANCHORED", "UNMATCHED") or not _tc or not _dm:
                continue
            if (_tc, _dm) in domain_to_fc:
                continue
            if _dm not in _by_type.setdefault(_tc, []):
                _by_type[_tc].append(_dm)
        for _tc, _dms in _by_type.items():
            _used = {int(fc) for (_t, _d), fc in domain_to_fc.items() if _t == _tc}
            _n = 1
            for _dm in _dms:
                while _n in _used:
                    _n += 1
                domain_to_fc[(_tc, _dm)] = str(_n).zfill(2)
                _used.add(_n)
                _n += 1
    # U-03（FB-PRD-REGR-CONS-001/C1 裁决）：UNANCHORED/UNMATCHED 不再注册 fc=99 特殊域——
    # MERGED-{tc}-UNANCHORED-{seq} 占位符由 _assign_final_req_ids 保持占位不转正式编号
    # （唯一承载 = A.2.3 OI），fc=99 兜底彻底移除，REQ-F-990xxx 正文污染路径关闭。
    # 有归属的 UNMATCHED（domain-judge 复判 ≥阈值）经 ASSIGN_ANCHOR 后走正常域编号。
    print(f"  domain_to_fc: {len(domain_to_fc)} domains mapped")

    # ── N13 告警：merged 条目 vs body 渲染缺口 ─────────────────────────
    # supplement 补提取后重 merge，条目进 §A.6（splice 全量生成）但未必进 body
    # （body 由 Generate Worker 渲染的 block 文件决定）→ 覆盖率缺口。此处对比
    # merged 总条数与 body 已渲染表格行数，缺口显性化供编排器重渲染对应 Block。
    if merged_entries_for_fc:
        _merged_total = len(merged_entries_for_fc)
        _rendered_rows = len(re.findall(r"^\|\s*MERGED-", full_prd, re.MULTILINE))
        _gap = _merged_total - _rendered_rows
        if _gap > 0:
            print(f"  [WARN] [N13] body 渲染缺口: merged {_merged_total} 条 / body 渲染 {_rendered_rows} 条（缺 {_gap}）")
            print("         → 多为 supplement 补提取未进 body（仅 §A.6）。请重渲染受影响 Block，")
            print("           或人工确认缺口为 meta/占位条目（Block A 元信息不计入 body 表格行）。")

    # 替换 MERGED 占位符为正式 REQ-ID + 更新 §3.1 F-{fc} 域编号
    # (必须在章节重编号之前执行，确保占位符全部替换后再调整章节号)
    # 始终执行 — P/H/M/T/R 类型也需要替换 MERGED 占位符（即使 fc_mapping 为空）
    full_prd = _assign_final_req_ids(full_prd, domain_to_fc, fc_mapping if fc_mapping else None)

    # ── N22 修复(2026-08-08): §3.2 章节按规范域序排序（稳健版，逻辑在 _sort_sec32_blocks）──
    full_prd = _sort_sec32_blocks(full_prd, domain_to_fc)

    # 重编号 §3.2 章节标题
    headings = re.findall(r"^(### 3\.2\.)(\d+)( .*)$", full_prd, re.MULTILINE)
    if headings:

        # 章节重编号：按标题出现顺序 → 3.2.1, 3.2.2, ...
        for i, (prefix, old_num, suffix) in enumerate(headings):
            new_num = str(i + 1)
            old = f"{prefix}{old_num}{suffix}"
            new = f"{prefix}{new_num}{suffix}"
            full_prd = full_prd.replace(old, new, 1)

        # 更新 §3.1 功能清单总览的章节引用
        old_to_new = {int(old_num): i + 1 for i, (_p, old_num, _s) in enumerate(headings)}
        def _renumber_ref(match):
            old = int(match.group(1))
            if old in old_to_new:
                return f"§3.2.{old_to_new[old]}"
            return match.group(0)
        full_prd = re.sub(r"§3\.2\.(\d+)", _renumber_ref, full_prd)
        print(f"  Chapter renumber: {len(headings)} headings → 3.2.1~3.2.{len(headings)}")

        # V8.6: 收集 active_included 的新 fc 集合，移除 §3.1 空域行
        active_new_fcs = set()
        if merged_entries_for_fc:
            for e in merged_entries_for_fc:
                fp = _entry_anchor(e)
                if _is_safe_anchor(fp):
                    continue
                rid = e.get("req_id", "")
                m = re.match(r'REQ-F-(\d{2})\d{4}', rid)
                if m:
                    old_fc = m.group(1)
                    new_fc = fc_mapping.get(old_fc, old_fc) if fc_mapping else old_fc
                    active_new_fcs.add(new_fc)
        # Also include domains that kept their fc (old=new, not in fc_mapping)
        if merged_entries_for_fc:
            for e in merged_entries_for_fc:
                fp = _entry_anchor(e)
                if _is_safe_anchor(fp):
                    continue
                dom = e.get("_domain", "")
                if dom in included_domains:
                    # Find the new_fc for this domain
                    # included_domains is ordered, so position = index
                    if dom in included_domains:
                        pos = included_domains.index(dom)
                        active_new_fcs.add(str(pos + 1).zfill(2))

        lines = full_prd.split("\n")
        result = []
        in_31 = False
        for line in lines:
            if "## 3.1" in line:
                in_31 = True
                result.append(line)
                continue
            if in_31 and (line.startswith("## ") or line.startswith("# ")):
                in_31 = False
                result.append(line)
                continue
            if in_31:
                m = re.match(r'\| F-(\d{2}) \|', line)
                if m and m.group(1) not in active_new_fcs:
                    continue  # skip empty domain
                if "本域暂无独立需求条目" in line:
                    continue
                result.append(line)
            else:
                result.append(line)
        full_prd = "\n".join(result)
    else:
        print(f"  Chapter renumber: no §3.2.x headings found")

    # ── V1.3.2(B-2): §3.1 功能清单确定性生成兜底 ─────────────────────
    # Generate Worker 对 §3.1 的渲染非确定：历史轮曾空表、某轮用 REQ-ID 而非域级 F-{fc}。
    # 此处检测 §3.1 表头后是否缺少「域级 F-{fc} 数据行」，缺少则从 prd-merged 的 F 型条目
    # 按域确定性生成（域编号/名称/简述/优先级/章节引用），确保两项目输出一致。
    _sec31_lines = full_prd.split("\n")
    _sec31_start = None
    _sec31_end = None
    for _i, _l in enumerate(_sec31_lines):
        if "## 3.1" in _l:
            _sec31_start = _i
        elif _sec31_start is not None and _sec31_end is None and (_l.startswith("## ") or _l.startswith("# ")) and "## 3.1" not in _l:
            _sec31_end = _i
            break
    if _sec31_start is not None and _sec31_end is None:
        _sec31_end = len(_sec31_lines)

    if _sec31_start is not None:
        _sec31_slice = _sec31_lines[_sec31_start:_sec31_end]
        # N22 修复(2026-08-08): 原逻辑只判"有无 F-{fc} 行"，Block A 渲染 8/14 域也被当已填充
        # → 6 域（BLE/PWR/ALRM/OTA/VCTL/MFG）每轮缺行需手工补。改为检测「既有行是否覆盖
        # 全部需分配域」，不完整/错位即全量确定性替换（§3.1 以 domains.py 规范序为准）。
        _target_domains = (included_domains
                           or domains.sort_f_domains(list(domains.F_DOMAIN_NAMES.keys())))
        _need_fc = {str(i + 1).zfill(2) for i in range(len(_target_domains))}
        _existing_fc = set(re.findall(r"^\|\s*F-(\d{2})\s*\|",
                                      "\n".join(_sec31_slice), re.MULTILINE))
        _incomplete = (not _existing_fc) or (_existing_fc != _need_fc)
        if _incomplete:
            from collections import defaultdict
            # 收集 §3.2.x 章节标题（已重编号），用于章节引用
            _sec31_headings = {}
            for _h in re.findall(r"^(### 3\.2\.)(\d+)( .*)$", full_prd, re.MULTILINE):
                _sec31_headings[_h[1]] = _h[2].strip()
            # 从 prd-merged 统计各 F 域条目数与 MUST 占比
            _dom_stats = defaultdict(lambda: {"count": 0, "must": 0})
            # N22 收敛：域名/描述唯一权威在 domains.py
            _domain_names = domains.F_DOMAIN_NAMES
            _domain_desc = domains.F_DOMAIN_DESC
            if merged_entries_for_fc:
                for _e in merged_entries_for_fc:
                    # 锚点线 V2.0：域取 merged 条目内嵌 _domain（merger 按锚点索引写入）
                    if _e.get("_type_code", "") != "F":
                        continue
                    if _is_safe_anchor(_entry_anchor(_e)):
                        continue
                    _dp = str(_e.get("_domain", "") or "")
                    if not _dp:
                        continue
                    _dom_stats[_dp]["count"] += 1
                    if str(_e.get("priority", "")).lower() == "must":
                        _dom_stats[_dp]["must"] += 1
            # 域 → fc 映射（按 included_domains 顺序；缺省用 domains.py 规范序）
            _fc_order = (included_domains if included_domains
                         else domains.sort_f_domains(list(_domain_names.keys())))
            _fc_map = {d: str(i + 1).zfill(2) for i, d in enumerate(_fc_order)}
            # 生成数据行
            _gen_rows = []
            for _dom, _fc in _fc_map.items():
                _s = _dom_stats.get(_dom, {"count": 0, "must": 0})
                _ratio = _s["must"] / _s["count"] if _s["count"] else 0
                _pri = "MUST" if _ratio > 0.5 else "SHOULD"
                _name = _domain_names.get(_dom, _dom)
                _desc = _domain_desc.get(_dom, "")
                _note = f"{_s['count']}条" if _s["count"] else "空域"
                # 章节引用：按域名匹配实际 §3.2 章节标题（Block 渲染顺序可能与 fc 序错位，
                # 如 BLE fc=02 但章节 3.2.5；review RQ-6 复现 2026-08-07）
                _sec_ref = f"见§3.2.{int(_fc)}"
                _dom_name_for_match = _name.split("（")[0].strip()
                for _sn, _st in _sec31_headings.items():
                    _st_clean = _st.strip()
                    if _dom_name_for_match and (
                        _st_clean.startswith(_dom_name_for_match)
                        or _dom_name_for_match in _st_clean
                    ):
                        _sec_ref = f"见§3.2.{_sn}"
                        break
                _gen_rows.append(f"| F-{_fc} | {_name} | {_desc}（{_note}） | {_pri} | F类功能 | {_sec_ref} |")
            if _gen_rows:
                # 找到 §3.1 表头行，在其后插入数据行 + 分隔行。
                # 跳过原 Block A 表头后的既有分隔行（避免重复 `|---|`）。
                _new_31 = []
                _in_31_table = False
                _inserted = False
                _skip_next_sep = False
                for _l in _sec31_lines[:_sec31_start]:
                    _new_31.append(_l)
                for _l in _sec31_slice:
                    if _skip_next_sep and re.match(r"^\|[\s\-:|]+\|$", _l.strip()) and "---" in _l:
                        _skip_next_sep = False
                        continue
                    if re.match(r"^\|\s*功能编号\s*\|", _l) and not _inserted:
                        _new_31.append(_l)
                        _new_31.append("|---|---|---|---|---|---|")
                        _new_31.extend(_gen_rows)
                        _inserted = True
                        _skip_next_sep = True  # 跳过原表头后的既有分隔行
                    else:
                        # N22 修复(2026-08-08): 跳过既有 F-{fc} 行（不完整/错位时全量替换，避免重复行）
                        if re.match(r"^\|\s*F-\d{2}\s*\|", _l):
                            continue
                        _new_31.append(_l)
                for _l in _sec31_lines[_sec31_end:]:
                    _new_31.append(_l)
                full_prd = "\n".join(_new_31)
                if _inserted:
                    print(f"  [FIX B-2] §3.1 功能清单确定性生成: {len(_gen_rows)} 行")
                else:
                    # S2-4(2026-08-17)：§3.1 无表头行（模板只放占位符注释）→ 整表生成替换占位符。
                    # 旧逻辑找不到 | 功能编号 | 表头即静默跳过，但日志照报 N 行（deepseek 首跑实测：
                    # PRD §3.1 仅剩 `<!-- §3.1 by pipeline FIX B-2 -->`，日志声称 12 行）。
                    _ph31 = "<!-- §3.1 by pipeline FIX B-2 -->"
                    _tbl31 = "\n".join([
                        "| 功能编号 | 功能域 | 功能简述 | 优先级 | 类型 | 详细章节 |",
                        "|---|---|---|---|---|---|",
                    ] + _gen_rows)
                    if _ph31 in full_prd:
                        full_prd = full_prd.replace(_ph31, _tbl31, 1)
                        print(f"  [FIX B-2] §3.1 功能清单整表生成（占位符替换）: {len(_gen_rows)} 行")
                    else:
                        _m31 = re.search(r"^(## 3\.1[^\n]*)$", full_prd, re.MULTILINE)
                        if _m31:
                            full_prd = full_prd[:_m31.end()] + "\n\n" + _tbl31 + full_prd[_m31.end():]
                            print(f"  [FIX B-2] §3.1 功能清单整表生成（标题后插入）: {len(_gen_rows)} 行")
                        else:
                            print(f"  [WARN][FIX B-2] §3.1 未找到表头/占位符/标题，{len(_gen_rows)} 行未注入")

    if not fc_mapping and not headings:
        # 回退到旧逻辑（锚点线 V2.0：fc 域映射从 anchor_index.json domains 读取）
        domain_filter = config.get("domain_filter", {})
        included_domains = domain_filter.get("include", [])
        fc_domain_map = {}
        _aidx_fc2 = os.path.join(config["extracted_dir"], "anchor_index.json")
        if os.path.exists(_aidx_fc2):
            try:
                _aidx_data2 = json.loads(Path(_aidx_fc2).read_text(encoding="utf-8"))
                for _dom2 in _aidx_data2.get("domains", []):
                    if _dom2.get("type_code") == "F" and _dom2.get("domain_code"):
                        fc_domain_map[int(str(_dom2["domain_code"]).zfill(2))] = _dom2["domain_code"]
            except Exception:
                pass
        if included_domains and fc_domain_map:
            headings = re.findall(r"^(### 3\.2\.)(\d+)( .*)$", full_prd, re.MULTILINE)
            if headings:
                for i, (prefix, old_num, suffix) in enumerate(headings, 1):
                    old = f"{prefix}{old_num}{suffix}"
                    new = f"{prefix}{i}{suffix}"
                    full_prd = full_prd.replace(old, new, 1)
                old_to_new = {int(old_num): i + 1 for i, (_p, old_num, _s) in enumerate(headings)}
                def _renumber_ref2(match):
                    old = int(match.group(1))
                    if old in old_to_new:
                        return f"§3.2.{old_to_new[old]}"
                    return match.group(0)
                full_prd = re.sub(r"§3\.2\.(\d+)", _renumber_ref2, full_prd)
                print(f"  Chapter renumber: {len(headings)} headings → 3.2.1~3.2.{len(headings)}")

    # ── V1.3: 来源超链接格式规范化 ──────────────────────────────────
    source_aliases = config.get("source_aliases", {})
    if source_aliases:
        alias_count = 0
        for full_name, alias_info in source_aliases.items():
            short = alias_info if isinstance(alias_info, str) else alias_info.get("short", full_name)
            escaped = re.escape(full_name)
            # 替换 [full_name §section](path) 或 [full_name](path) → [short §section](path)
            def _make_replacer(sn, es):
                return lambda m: f"[{sn}{m.group(1)}]({m.group(2)})"
            full_prd = re.sub(
                r"\[" + escaped + r"(\s*§[^]]*)?\]\(([^)]+)\)",
                _make_replacer(short, escaped),
                full_prd
            )
            alias_count += 1
        if alias_count > 0:
            print(f"  Source aliases: {alias_count} files shortened")

    link_count = len(re.findall(r"\[.+?\]\(.+?\)", full_prd))
    print(f"  Hyperlinks: {link_count}")

    # ── UNANCHORED → OI 注入 (V1.3: 去重 + auto-anchor 感知) ────────
    # 从 prd-merged.md 提取 UNANCHORED 条目，注入附录 A.2 开放问题。
    # V1.3: 与 Block A Worker 已有的 OI 条目去重，避免双重注入。
    merged_path = os.path.join(config["extracted_dir"], "prd-merged.md")
    if os.path.exists(merged_path):
        merged_data = partial_io.load_prd_merged(merged_path)
        merged_entries = merged_data.get("entries", [])
        unanch = [e for e in merged_entries
                  if _is_safe_anchor(_entry_anchor(e))]
        if unanch:
            # 收集 Block A 已注入的 OI 标题/req_id，避免重复
            # V1.3: 宽松 regex 处理 markdown 表格的变长空格
            existing_oi_titles = set()
            existing_oi_rids = set()
            for m in re.finditer(r"\|\s*(OI-[\w-]+)\s*\|(.+?)\|", full_prd):
                existing_oi_titles.add(m.group(2).strip()[:80])
                existing_oi_rids.add(m.group(1))
            existing_oi_count = len(existing_oi_rids)
            max_oi = max((int(o.split("-")[-1]) for o in existing_oi_rids
                          if o.split("-")[-1].isdigit()), default=0)

            new_rows = []
            injected = 0
            for e in unanch:
                title = str(e.get("title", e.get("name", "")))[:80]
                # 去重：跳过 Block A 已存在的 OI
                title_key = title[:60]
                rid = e.get("req_id", "")
                if title_key and any(title_key in t for t in existing_oi_titles):
                    continue
                if rid and rid in existing_oi_rids:
                    continue

                oi_id = f"OI-{max_oi + injected + 1:03d}"
                # A2-增强(2026-08-18)：120→300——截断过短致"只有总结无法审核"实测反馈
                desc = str(e.get("description", e.get("source_text", "")))[:300]
                desc = desc.replace("\n", " ").replace("|", "/")
                src = str(e.get("_source_file", ""))
                src_short = os.path.basename(src)[:40] if src else "unknown"

                # auto-anchor 感知标签：区分 Layer B 待确认 vs 通用 UNANCHORED
                tag = "[NEW-ANCHOR-CANDIDATE]"
                # 列对齐表头：编号|问题描述|来源|优先级|状态|责任人|期望解决日期
                # rid/source 并入描述（原代码 rid 塞责任人、source 塞期望解决日期 → 语义错位 Q8，2026-08-12 G4 修复）
                desc_full = f"{tag} {title}: {desc}"
                if rid:
                    desc_full += f"（关联 {rid}）"
                # A2-增强(2026-08-18)：附建议归属域（auto-anchor 分类结果）供人工裁决建叶
                _sug_dom = str(e.get("_anchor_suggested_domain", "") or "").strip()
                if _sug_dom:
                    desc_full += f"（建议归属: {_sug_dom}）"
                desc_full += f"（锚点索引未覆盖，来源: {src_short}）"
                desc_full = desc_full.replace("|", "/")  # 兜底：防描述残留 | 破坏列结构
                # S2-5(2026-08-17)：消费 oi_owner_default/oi_date_default（此前硬编码 —，
                # 71 OI 无主无法闭环跟踪）
                _oi_owner = str(config.get("oi_owner_default") or "—")
                _oi_date = str(config.get("oi_date_default") or "—")
                row = f"| {oi_id} | {desc_full} | Extract | P2 | 待确认 | {_oi_owner} | {_oi_date} |"
                new_rows.append(row)
                injected += 1

            if new_rows:
                a2_pos = full_prd.find("## A.2")
                if a2_pos < 0:
                    a2_pos = full_prd.find("A.2 ")
                if a2_pos >= 0:
                    # R2.2/RG-3(2026-08-17)：注入方声明结构——A.2 表头统一规范列名。
                    # 根因：Block N 表头「| 问题编号 |」不含 "OI" 字样，_regroup_a2_ois 旧启发式
                    # （首个含 OI 的 | 行）把 OI-001 数据行当表头 → 分组表头位嵌数据行（3 处重复）。
                    # 注入前先把表头规范化，解析方只认列名集合，不再猜。
                    import re as _re_hdr
                    _canonical_hdr = "| OI-ID | 描述 | 来源 | 严重度 | 状态 | 责任人 | 期望解决日期 |"
                    _a3_pos = full_prd.find("\n## A.3", a2_pos)
                    if _a3_pos < 0:
                        _a3_pos = len(full_prd)
                    _hdr_m = _re_hdr.search(r"\n(\|[^\n]*(?:问题编号|OI-ID)[^\n]*\|)\n",
                                            full_prd[a2_pos:_a3_pos])
                    if _hdr_m and _hdr_m.group(1).strip() != _canonical_hdr:
                        full_prd = (full_prd[:a2_pos]
                                    + full_prd[a2_pos:_a3_pos].replace(
                                        _hdr_m.group(1), "\n" + _canonical_hdr + "\n", 1)
                                    + full_prd[_a3_pos:])
                        print("  [splice] A.2 表头规范化 → 规范列名（OI-ID…）")
                    a2_segment = full_prd[a2_pos:]
                    last_oi = None
                    for m in re.finditer(r"\|\s*OI-[\w-]+\s*\|", a2_segment):
                        last_oi = m
                    if last_oi:
                        # insert_at = last_oi 所在行的行末（下一 \n 之后），避免在编号列右|后
                        # 插入把该 OI 行劈成两半（Q8 换行断裂合并根因，2026-08-12 G4 修复）；末尾加 \n 防粘连
                        _line_end = full_prd.find("\n", a2_pos + last_oi.end())
                        insert_at = (_line_end + 1) if _line_end >= 0 else (a2_pos + last_oi.end())
                        injection = "\n".join(new_rows) + "\n"
                        full_prd = full_prd[:insert_at] + injection + full_prd[insert_at:]
                    else:
                        # 无既有 OI 行（scripted 模式 Block N 仅写 A.2 表头，无 OI 数据行）：
                        # 在 A.2 表头分隔行之后插入，避免 UNANCHORED OI 静默丢失（GQ-5b/RQ-8 门）。
                        # 与下方 Gap->OI 注入的 else 分支同构（2026-08-17 修复）。
                        _sep = re.search(r"\n\|[\s:\-|]+\|\n", a2_segment)
                        if _sep:
                            insert_at = a2_pos + _sep.end()
                            injection = "\n".join(new_rows) + "\n"
                            full_prd = full_prd[:insert_at] + injection + full_prd[insert_at:]
                        else:
                            a2_header_end = a2_segment.find("\n")
                            if a2_header_end > 0:
                                insert_at = a2_pos + a2_header_end + 1
                                injection = "\n" + "\n".join(new_rows) + "\n"
                                full_prd = full_prd[:insert_at] + injection + full_prd[insert_at:]
                    print(f"  UNANCHORED->OI: {injected}/{len(unanch)} entries injected "
                          f"(OI-{max_oi+1:03d}~OI-{max_oi+injected:03d}, "
                          f"{len(unanch)-injected} deduplicated)")
    # ──────────────────────────────────────────────────────────────────

    # ── Gap Registry → OI 注入 (V1.3: 去重 + F0过滤) ──────────────
    # 从 gap_registry.json 读取管线阶段的 gap，注入 A.2。
    # V1.3: F0 gaps (pre-extract diagnostics) 不注入 PRD，仅 F1/MERGE/EXTRACT 阶段注入。
    #        与已有 OI + UNANCHORED OI 去重。
    gap_registry_path = os.path.join(config["extracted_dir"], "gap_registry.json")
    if os.path.exists(gap_registry_path):
        try:
            import gap_registry as gr
            all_gaps = gr.get_gaps_for_oi(gap_registry_path)
            # V1.3: 过滤 F0（Gate 预扫描诊断，非 PRD 缺陷）
            # 2026-08-13 降噪：A.2 只留真问题（F3 跨源取值冲突）+ UNANCHORED；剔除 F1（漂移，基线噪声）
            # + F4（跨类同标题重复，多为合法多视角）。F1/F4 仍留 gap_registry.json 供审计，仅不进 A.2。
            gap_ois = [g for g in all_gaps if g.get("source", "") not in ("F0", "F1", "F4")]
            filtered_f0 = len(all_gaps) - len(gap_ois)
            if gap_ois:
                # 收集所有现有 OI（含刚注入的 UNANCHORED OI）
                all_existing = set()
                for m in re.finditer(r"\|\s*(OI-[\w-]+)\s*\|(.+?)\|", full_prd):
                    all_existing.add(m.group(2).strip()[:80])

                existing_oi_ids = re.findall(r"\|\s*(OI-[\w-]+)\s*\|", full_prd)
                max_oi_num = 0
                for o in existing_oi_ids:
                    parts = o.split("-")
                    for p in reversed(parts):
                        if p.isdigit():
                            max_oi_num = max(max_oi_num, int(p))
                            break

                new_rows = []
                # A2-增强(2026-08-18)：锚点→merged 条目索引（F3 冲突值对/关联 REQ-ID 用）
                _oi_merged_index = {}
                if merged_entries_for_fc:
                    for _e in merged_entries_for_fc:
                        _fp_e = _entry_anchor(_e)
                        if _fp_e and not _is_safe_anchor(_fp_e):
                            _oi_merged_index.setdefault(_fp_e, _e)
                for g in gap_ois:
                    # 编号：从 worker OI 最大号之后接续（OI-GAP- 前缀区分 gap 来源），不断裂；
                    # 不取 gap_registry 自带 oi_id（其编号体系独立，会导致 OI-008→OI-GAP-037 跳号）。
                    oi_id = f"OI-GAP-{max_oi_num + len(new_rows) + 1:03d}"
                    title = str(g.get("title", ""))[:80].replace("|", "/")
                    # 先剥离 "来源:" 及之后的 dict repr（在完整串上），再截断；
                    # 若先截断，截尾的 "来源: [{" 无 "]" 结尾 → 正则失配（前版 bug）
                    _desc_raw = re.split(r"\s*来源\s*:", str(g.get("description", "")), maxsplit=1)[0]
                    # A2-增强(2026-08-18)：截断 160→400——"总结性描述无法人工决策"实测反馈
                    desc = _desc_raw[:400].replace("\n", " ").replace("|", "/").strip()

                    # A2-增强(2026-08-18)：F3 源冲突行附可裁决证据——冲突参数值对（主值 vs 备选）
                    # + 关联 merged REQ-ID。值对来自 merger 折叠的 params._value_alternatives。
                    _rel_fp = str(g.get("related_fingerprint", "") or "")
                    if str(g.get("source", "")) == "F3" and _rel_fp and _oi_merged_index:
                        _me = _oi_merged_index.get(_rel_fp)
                        if _me:
                            _rid_m = _me.get("req_id", "")
                            _vals = []
                            for _pk, _pv in (_me.get("params") or {}).items():
                                if not (isinstance(_pv, dict) and _pv.get("_value_alternatives")):
                                    continue
                                _main = f"{_pv.get('value','')}{_pv.get('unit','')}"[:80]
                                for _alt in _pv["_value_alternatives"][:2]:
                                    if isinstance(_alt, dict):
                                        _av = f"{_alt.get('value','')}{_alt.get('unit','')}"[:80]
                                        _vals.append(f"{_pk}: 主值[{_main}] vs 备选[{_av}](来自{_alt.get('_from','?')})")
                                if _vals:
                                    break
                            if _vals:
                                desc += f"｜冲突值对: {'；'.join(_vals)}｜关联 {_rid_m}"

                    # 去重
                    gap_key = (title + desc)[:100]
                    if any(gap_key[:60] in t for t in all_existing):
                        continue

                    severity = g.get("severity", "P2")
                    source = g.get("source", "UNKNOWN")
                    rid = g.get("req_id", "")
                    suggestion = str(g.get("suggestion", ""))[:80].replace("|", "/")
                    # 列对齐表头：编号|问题描述|来源|优先级|状态|责任人|期望解决日期
                    # rid/suggestion 并入描述（原代码把 rid 塞责任人、suggestion 塞期望解决日期 → 语义错位）
                    desc_full = f"{title}: {desc}"
                    if rid:
                        desc_full += f"（关联 {rid}）"
                    if suggestion:
                        desc_full += f" 建议:{suggestion}"
                    desc_full = desc_full.replace("|", "/")  # 兜底：防描述残留 | 破坏列结构（OI-GAP-180 类）
                    # S2-5(2026-08-17)：消费 oi_owner_default/oi_date_default（同 UNANCHORED 注入路径）
                    _oi_owner = str(config.get("oi_owner_default") or "—")
                    _oi_date = str(config.get("oi_date_default") or "—")
                    row = f"| {oi_id} | {desc_full} | {source} | {severity} | 待确认 | {_oi_owner} | {_oi_date} |"
                    new_rows.append(row)

                if new_rows:
                    a2_pos = full_prd.find("## A.2")
                    if a2_pos < 0:
                        a2_pos = full_prd.find("A.2 ")
                    if a2_pos >= 0:
                        a2_segment = full_prd[a2_pos:]
                        last_oi = None
                        for m in re.finditer(r"\|\s*OI-[\w-]+\s*\|", a2_segment):
                            last_oi = m
                        if last_oi:
                            # insert_at = last_oi 所在行的行末（下一 \n 之后），避免在编号列右|后
                            # 插入把该 OI 行劈成两半；injection 末尾加 \n 防最后一条与下文粘连
                            _line_end = full_prd.find("\n", a2_pos + last_oi.end())
                            insert_at = (_line_end + 1) if _line_end >= 0 else (a2_pos + last_oi.end())
                            injection = "\n".join(new_rows) + "\n"
                            full_prd = full_prd[:insert_at] + injection + full_prd[insert_at:]
                        else:
                            a2_header_end = a2_segment.find("\n")
                            if a2_header_end > 0:
                                insert_at = a2_pos + a2_header_end + 1
                                injection = "\n" + "\n".join(new_rows) + "\n"
                                full_prd = full_prd[:insert_at] + injection + full_prd[insert_at:]

                gap_summary = gr.get_summary(gap_registry_path)
                sources_str = {k: v for k, v in gap_summary.get('by_source', {}).items() if k != 'F0'}
                print(f"  Gap->OI: {len(new_rows)}/{len(gap_ois)} non-F0 gaps injected into A.2 "
                      f"(sources: {sources_str}, "
                      f"{len(gap_ois)-len(new_rows)} deduplicated"
                      f"{', F0:' + str(filtered_f0) + ' filtered' if filtered_f0 else ''})")
        except Exception as e:
            print(f"  Gap->OI: skipped ({e})")

    # S10/R10-1(2026-08-13): A.2 扁平 OI 表按 4 类拆子表（治 B4 可读性，88+ 行 → 分组）
    # A2-增强(2026-08-18)：regroup 前对既有 OI 行富化（证据化 + owner/date 兜底）
    full_prd = _enrich_a2_oi_rows(full_prd, merged_entries_for_fc, config)
    # P0-4(2026-08-18)：A.5 骨架保底（Block N 未渲染表格时注入，verify N23 填分）
    full_prd = _ensure_a5_skeleton(full_prd, config)
    full_prd = _regroup_a2_ois(full_prd)
    # 2026-09-16: 原 _inject_a2_auto_notice() 调用点已移除（读非产物 auto_anchor_result.json，死代码）
    # ──────────────────────────────────────────────────────────────────

    # ── A.6 指纹映射确定性重生 (V8.4/V8.5) ──────────────────────────
    # 无论 Block A Worker 输出什么，splice 始终用 prd-merged.md 真实数据覆盖 A.6
    # V8.5: fc_mapping 传入以重编号 REQ-ID
    if os.path.exists(merged_path):
        merged_data = partial_io.load_prd_merged(merged_path)
        merged_entries = merged_data.get("entries", [])
        if merged_entries:
            new_a6 = _gen_a6_yaml_section(merged_entries, fc_mapping if fc_mapping else None, domain_to_fc)
            full_prd = _replace_a6_section(full_prd, new_a6)
            # N23 修复(2026-08-08): A.6 supplement 影子需求标注（RQ-9c 确定性拆分）。
            # a6 有而 body 无 = supplement 影子条目，不显式标注则 RQ-9c FAIL。
            _body_ids = set(re.findall(r"^\|\s*(REQ-[FPHMTR]-\d+)\s*\|",
                                       full_prd.split("## A.1")[0], re.MULTILINE))
            _a6_ids = set(re.findall(r'-\s*req_id:\s*"(REQ-[FPHMTR]-\d+)"', new_a6))
            _supp = sorted(_a6_ids - _body_ids,
                           key=lambda x: (x[4], int(x[6:])))
            if _supp:
                _marker = (
                    "\n> ⚠️ **supplement 影子需求（UNRENDERED）标注**：以下 "
                    f"{len(_supp)} 条需求已分配正式 REQ-ID 并录入本 A.6 指纹映射，但未渲染进正文 "
                    "§3.2/§4~§8 表格（补充提取/跨源变体，正文渲染缺口）："
                    + "、".join(_supp)
                    + "。待人工确认归属后补渲染或归入 OI。\n"
                )
                _a6_pos = full_prd.find("## A.6")
                if _a6_pos >= 0:
                    _nl = full_prd.find("\n", _a6_pos)
                    _insert_at = _nl + 1 if _nl >= 0 else _a6_pos
                    full_prd = full_prd[:_insert_at] + _marker + full_prd[_insert_at:]
                print(f"  [N23] A.6 supplement 影子标注: {len(_supp)} 条")
            anchored = sum(1 for e in merged_entries
                          if not _is_safe_anchor(_entry_anchor(e)))
            unique_fp = len(set(_entry_anchor(e) for e in merged_entries
                               if not _is_safe_anchor(_entry_anchor(e))))
            print(f"  A.6 regenerated: {anchored} anchored entries, {unique_fp} unique anchors")
    # ──────────────────────────────────────────────────────────────────

    # ── N22/N23/N24: splice 后处理（§3.1 引用 / 占位符 / A.1 口径）──
    full_prd = _postprocess_splice(full_prd, config)

    # ── R-07 行数对账门控（2026-08-10）：REQ 表格行 vs merged 条目，防 generate 漏渲染 ──
    # 口径：正文 REQ 行（^\| REQ-{type}-\d{6}）vs merged 全量条目数。UNANCHORED（占位不进正文编号，U-03）、
    # supplement、T-DERIVED 派生条目也会渲染为 REQ 行，故用宽松阈值（0.80）作 sanity 告警，
    # 不 hard fail（精确口径依赖 UNANCHORED 单轨化/supplement 影子标注等配置）。
    # 失败 → 编排器预判返工（R-07 目标：减少 generate 重跑）。
    if merged_entries_for_fc:
        _r07_req_rows = len(re.findall(r"^\| REQ-[FPHMTR]-\d{6}", full_prd, re.MULTILINE))
        _r07_merged_total = len(merged_entries_for_fc)
        if _r07_merged_total > 0 and _r07_req_rows < _r07_merged_total * 0.80:
            print(f"[WARN][R-07] REQ 行数({_r07_req_rows}) 显著少于 merged 条目({_r07_merged_total})，"
                  f"疑似 generate 漏渲染（口径：正文 REQ 行 vs merged 全量；阈值 80%）")
        else:
            print(f"  [R-07] 对账 OK：REQ 行 {_r07_req_rows} / merged {_r07_merged_total}")

    # ── 双文档发布：正文(canonical) + 单独附录 + 全量稿(验证对象) ─────────
    # 全量稿 = 正文+附录，机器验证/审查基准（含 HYPERLINK 计数注释 + sha256）。
    _full_path = _prd_full_path(config, project_id)
    Path(_full_path).parent.mkdir(parents=True, exist_ok=True)
    Path(_full_path).write_text(f"<!-- HYPERLINK-COUNT: {link_count} -->\n" + full_prd,
                                encoding="utf-8")
    import hashlib as _hsh
    _prd_sha = _hsh.sha256(Path(_full_path).read_bytes()).hexdigest()
    Path(_full_path + ".sha256").write_text(f"{_prd_sha}\n", encoding="utf-8")
    print(f"  [N1] PRD 全量稿 sha256: {_prd_sha[:16]}（review 基准，记录到 "
          f"{os.path.basename(_full_path)}.sha256）")

    # 拆分正文 / 附录：优先按 '# 附录A' 一级标题切分；缺失时回退 '## A.1'（不同模板）
    _split_m = re.search(r"(?m)^#\s*附录\s*A\s*$", full_prd) or re.search(r"(?m)^##\s*A\.1\b", full_prd)
    _body_text = (full_prd[:_split_m.start()].rstrip() if _split_m else full_prd.rstrip()) + "\n"
    _app_text = (full_prd[_split_m.start():].rstrip() + "\n") if _split_m else ""

    # 正文 → canonical specs（后道/人读视图：第1~8章，不含附录）
    Path(prd_path).parent.mkdir(parents=True, exist_ok=True)
    _ptr = ("\n---\n"
            f"> 本文档为 PRD 正文视图（供需求分析/人工阅读，不含 OI 台账与锚点映射等附录）。\n"
            f"> 附录（A.1 统计摘要 / A.2 开放问题 / A.3 关键参数 / A.4 ADL / A.5 自评 / "
            f"A.6 知识库参数）见 [`prd-{project_id}-appendix.md`](prd-{project_id}-appendix.md)；\n"
            f"> 完整验证版（正文+附录）为过程数据 `{_full_path}`。\n")
    Path(prd_path).write_text(_body_text + _ptr, encoding="utf-8")
    print(f"\n[PASS] PRD 正文 -> {prd_path}")

    # 单独附录 → specs（数据与全量稿同源）
    if _app_text:
        _app_path = _prd_appendix_path(config, project_id)
        Path(_app_path).parent.mkdir(parents=True, exist_ok=True)
        _app_head = (f"> 本文档为 [`prd-{project_id}.md`](prd-{project_id}.md) 的单独附录（同源数据，"
                     f"全量验证版见 `{_full_path}`）。正文需求以正文文档为准；本附录用于 OI 裁决 / "
                     "参数核对 / 审计留档。\n\n")
        Path(_app_path).write_text(_app_head + _app_text, encoding="utf-8")
        print(f"[PASS] PRD 附录 -> {_app_path}")
    return 0


# ────────────────────────────────────────────────────────────────────────────
def cmd_validate_workflow_args(args):
    """V1.2: 校验 workflow_args JSON 的结构完整性与时效性。

    编排器在 Step 6b/8b spawn Workflow 前运行此命令，确保：
    1. 文件是由 gen-worker-prompts 本次产生的（非过期残留）
    2. prompts 数组结构完整（非手动构造错误）
    """
    import json as _json
    from datetime import datetime

    wf_args_path = args.workflow_args
    stale_minutes = args.stale_minutes or 30

    if not os.path.exists(wf_args_path):
        print(f"[FAIL] workflow_args file not found: {wf_args_path}")
        print(f"  → 请先运行: pipeline.py gen-worker-prompts --mode {args.mode or '<mode>'}")
        return 1

    try:
        with open(wf_args_path, "r", encoding="utf-8") as f:
            data = _json.load(f)
    except Exception as e:
        print(f"[FAIL] 无法解析 {wf_args_path}: {e}")
        return 1

    meta = data.get("_meta", {})
    prompts = data.get("prompts", [])

    # 1. 时效性检查
    generated_at = meta.get("generated_at", "")
    if generated_at:
        try:
            gen_dt = datetime.strptime(generated_at, "%Y-%m-%d %H:%M:%S")
            age = (datetime.now() - gen_dt).total_seconds()
            if age > stale_minutes * 60:
                print(f"[WARN] workflow_args 文件已过期: generated_at={generated_at} "
                      f"({int(age/60)} 分钟前，阈值 {stale_minutes} 分钟)")
                print(f"  → 建议重新运行: pipeline.py gen-worker-prompts --mode {meta.get('mode', '<mode>')}")
                # WARNING 不阻塞，允许人工确认后继续
            else:
                print(f"[PASS] 时效性: generated_at={generated_at} ({int(age/60)} 分钟前)")
        except ValueError:
            print(f"[WARN] 无法解析 generated_at: {generated_at}")
    else:
        print(f"[WARN] workflow_args 缺少 _meta.generated_at 字段，无法校验时效性")

    # 2. 结构完整性检查
    if not isinstance(prompts, list) or len(prompts) == 0:
        print(f"[FAIL] prompts 为空或非数组 (length={len(prompts) if isinstance(prompts, list) else 'N/A'})")
        print(f"  → workflow_args 文件可能已损坏，请重新运行 gen-worker-prompts")
        return 1

    required_fields = {
        "extract": ["batch_id", "file_path", "brief_path", "output_path", "prompt"],
        "generate": ["block_id", "assigned_f_domains", "assigned_nfr_types", "prompt"],
        "domain-judge": ["batch_id", "entry_ids", "output_path", "prompt"],
    }
    mode = meta.get("mode", args.mode or "extract")
    fields = required_fields.get(mode, required_fields["extract"])

    missing = []
    for i, p in enumerate(prompts):
        for fld in fields:
            if fld not in p:
                missing.append(f"prompts[{i}].{fld}")

    if missing:
        print(f"[FAIL] {len(missing)} 个缺失字段:")
        for m in missing[:10]:
            print(f"  - {m}")
        if len(missing) > 10:
            print(f"  ... 共 {len(missing)} 个")
        return 1

    print(f"[PASS] 结构完整性: {len(prompts)} prompts, 所有必需字段齐全")

    # 3. 快速内容校验
    empty_prompts = [i for i, p in enumerate(prompts) if not p.get("prompt", "").strip()]
    if empty_prompts:
        print(f"[FAIL] {len(empty_prompts)} prompts 内容为空: indices {empty_prompts}")
        return 1

    total_prompt_len = sum(len(p.get("prompt", "")) for p in prompts)
    print(f"[PASS] 内容校验: {len(prompts)} prompts, 总长度 {total_prompt_len} chars")

    # 4. 一致性检查（extract 模式）
    if mode == "extract":
        batch_ids = [p.get("batch_id") for p in prompts]
        if len(batch_ids) != len(set(batch_ids)):
            from collections import Counter
            dupes = [bid for bid, cnt in Counter(batch_ids).items() if cnt > 1]
            print(f"[FAIL] 重复 batch_id: {dupes}")
            return 1
        print(f"[PASS] 一致性: batch_ids 无重复")

    print(f"\n[PASS] VALIDATE-WORKFLOW-ARGS PASSED — 可安全透传给 Workflow")
    return 0


# ────────────────────────────────────────────────────────────────────────────
def main():
    # GBK 乱码根治（2026-08-07）: Windows 下 Python stdout 默认 GBK，中文输出乱码。
    # 统一 UTF-8 输出（文件写入本为 UTF-8，仅显示层乱码）。config.py 顶部亦有同款设置。
    for _stream in (sys.stdout, sys.stderr):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    parser = argparse.ArgumentParser(
        description="PRD Analysis Pipeline — 确定性流水线 CLI (V1.0)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # gate
    p_gate = sub.add_parser("gate", help="前置条件检查")
    p_gate.add_argument("--config", required=True)

    # build-anchor-index（锚点线 V2.0，替代 build-fp-index）
    p_fpi = sub.add_parser("build-anchor-index", help="构建锚点索引（6 大板块模板 + form_factor 裁剪）")
    p_fpi.add_argument("--config", required=True)
    p_fpi.add_argument("--out")

    # gen-batch-plan
    p_bp = sub.add_parser("gen-batch-plan", help="确定性分批计划生成")
    p_bp.add_argument("--config", required=True)
    p_bp.add_argument("--out")

    # gen-briefs
    p_br = sub.add_parser("gen-briefs", help="Brief 批量生成")
    p_br.add_argument("--config", required=True)
    p_br.add_argument("--batch-plan", required=True)
    p_br.add_argument("--out-dir")

    # merge
    p_mg = sub.add_parser("merge", help="确定性合并")
    p_mg.add_argument("--config", required=True)
    p_mg.add_argument("--batch-plan", required=True)
    p_mg.add_argument("--partial-dir")
    p_mg.add_argument("--out")
    p_mg.add_argument("--out-drift")

    # supplement-plan (P-4: 锚点缺失补提取计划，证据驱动双基准)
    p_sp = sub.add_parser("supplement-plan", help="P-4: 锚点缺失补提取计划生成（证据驱动双基准）")
    p_sp.add_argument("--config", required=True)
    p_sp.add_argument("--anchor-index")
    p_sp.add_argument("--partial-dir")
    p_sp.add_argument("--merged", help="prd-merged.md 路径（golden-claims 覆盖核对源，缺省重收集 partial）")
    p_sp.add_argument("--claims", help="golden-claims YAML 路径（缺省 config.golden_claims 或 project/config/golden-claims.yaml）")
    p_sp.add_argument("--out")

    # validate-config
    p_vc = sub.add_parser("validate-config", help="配置深度校验")
    p_vc.add_argument("--config", required=True)

    # gen-worker-prompts (stub — 第二期实现)
    p_wp = sub.add_parser("gen-worker-prompts", help="Worker prompt 模板化生成")
    p_wp.add_argument("--config", required=True)
    p_wp.add_argument("--batch-plan")
    p_wp.add_argument("--merged")
    p_wp.add_argument("--prd")
    p_wp.add_argument("--partial-dir", help="unmatched-judge: partial-extract 目录（pre-merge）")
    p_wp.add_argument("--anchor-index", help="unmatched-judge: anchor_index.json 路径")
    # F-14(2026-09-16): 新增 supplement —— Step 6d 补提取 worker 的 prompt 生成器
    # （原缺失 ⇒ 编排器只能手写，不可复现）
    p_wp.add_argument("--mode", required=True,
                      choices=["extract", "generate", "review", "domain-judge", "supplement"])
    p_wp.add_argument("--out")
    p_wp.add_argument("--plan", default="",
                      help="F-14: supplement 模式的 supplement_plan.json 路径")

    # R10①(2026-08-17)：G5 五项自检外部化（extract-worker Write 后一行调用）
    p_ef = sub.add_parser("extract-file", help="G5 确定性自检（partial 文件 Write 后强制）")
    p_ef.add_argument("--config", required=True)
    p_ef.add_argument("--partial", required=True, help="partial-extract-{batch}.md 路径")
    p_ef.add_argument("--anchor-index", default="",
                      help="anchor_index.json 路径（缺省={extracted_dir}/anchor_index.json）")
    p_ef.add_argument("--json", action="store_true", help="机读输出（供 _meta.self_check 回填）")

    # verify (stub — 第三期实现)
    p_vf = sub.add_parser("verify", help="统一校验")
    p_vf.add_argument("--config", required=True)
    p_vf.add_argument("--prd")
    p_vf.add_argument("--merged")
    p_vf.add_argument("--report")

    # R3(2026-08-14)：sign-off 发布前三层复核（P1 inputs_hash / P2 全绿 / P6 审查报告）
    p_so = sub.add_parser("sign-off", help="发布前 sign-off 三层复核（防陈旧绿灯）")
    p_so.add_argument("--config", required=True)
    p_so.add_argument("--prd")
    p_so.add_argument("--report", help="verify 总报告路径（默认 extracted_dir/verify-{spec}.json）")
    p_so.add_argument("--rerun", action="store_true",
                      help="检出失败门时自动重跑一次 verify 再复核（上限 1 次）")
    p_so.add_argument("--override", metavar="REASON",
                      help="人工放行留痕（verdict=ready-override, degraded=true）")

    # V1.1: diff 子命令（版本差异门禁，对比上次定版基线快照）
    p_df = sub.add_parser("diff", help="PRD vs 基线快照 结构化对比（条目增删/值变化）")
    p_df.add_argument("--config", required=True)
    p_df.add_argument("--prd")
    p_df.add_argument("--baseline", help="基线 PRD 路径（默认取 config.prd_baseline）")
    p_df.add_argument("--save-baseline", help="确认后将当前 PRD 保存为新基线（默认存到 baseline 路径）")

    # U-10: source-recall-gate 子命令（源文→PRD 正向召回门 + 句子级对账）
    p_srg = sub.add_parser("source-recall-gate",
                           help="U-10: 源文需求句→PRD 正向召回 + 同 ID 描述雷同检测（REG-11）")
    p_srg.add_argument("--config", required=True)
    p_srg.add_argument("--prd")
    p_srg.add_argument("--parsed-dir", help="源文目录（默认 config.parsed_dir）")
    p_srg.add_argument("--report")
    p_srg.add_argument("--no-strict", action="store_true",
                       help="降级 WARNING（只报告不阻断）")

    # Add splice-prd subcommand
    p_sp = sub.add_parser("splice-prd", help="确定性拼接 Block A+B+C+附录 -> 最终 PRD")
    p_sp.add_argument("--config", required=True)
    p_sp.add_argument("--anchor-index")
    p_sp.add_argument("--partial-dir")
    p_sp.add_argument("--out")
    p_sp.add_argument("--render-mode", choices=["scripted", "worker"], default=None,
                      help="表格段渲染模式：scripted=pipeline 脚本渲染(方案B,单Block N) / "
                           "worker=legacy 4-Block；默认读 config.generate.render_mode")

    # Add coverage-check subcommand (V1.2 — pre-extract 覆盖差距报告)
    p_cc = sub.add_parser("coverage-check", help="parsed × 锚点全集 覆盖差距报告（只读，不修改）")
    p_cc.add_argument("--config", required=True)
    p_cc.add_argument("--strict", action="store_true",
                      help="严格模式：CRITICAL 时返回非零退出码")
    p_cc.add_argument("--out", help="JSON 报告输出路径")

    # FB-PRD-MASTER-001/K-23（M-13）：来源回环全量校验门
    p_slc = sub.add_parser("source-loop-check",
                           help="来源回环全量校验：derived_from(file,section)×param 值归一化 grep 回环（失环非零退出）")
    p_slc.add_argument("--config", required=True)
    p_slc.add_argument("--merged", help="prd-merged.md 路径（缺省 extracted_dir/prd-merged.md）")
    p_slc.add_argument("--waiver", help="豁免白名单 yaml（缺省 project/config/source-loop-waiver.yaml，可不存在）")
    p_slc.add_argument("--strict", action="store_true",
                       help="严格模式：section 不可定位亦计 FAIL（缺省仅 WARN）")
    p_slc.add_argument("--out", help="JSON 报告输出路径（缺省 extracted_dir/source-loop-report.json）")

    # FB-PRD-MASTER-001/K-15（M-05）：merge 语义裁决
    p_jp = sub.add_parser("judge-prep", help="merge 裁决候选提取（确定性，供 merge-judge-worker 消费）")
    p_jp.add_argument("--config", required=True)
    p_jp.add_argument("--merged")
    p_jp.add_argument("--out")
    p_jp.add_argument("--split-out", dest="split_out", default="",
                      help="F-17: 按 V2.2 组 A/B/C/D 切出 ≤20KB 的 merge-judge 分片包目录")

    p_ja = sub.add_parser("judge-apply", help="按 merge-judge-worker 裁决 JSON 执行合并（脚本执行+audit）")
    p_ja.add_argument("--config", required=True)
    p_ja.add_argument("--adjudication", required=True)
    p_ja.add_argument("--merged")
    p_ja.add_argument("--out")
    p_ja.add_argument("--audit")

    # UNIF-09（FB-PRD-UNIFIED-001 V2.2）：L0 前置闸门（merge 后 generate 前）
    p_pg = sub.add_parser("pre-gate", help="L0 前置闸门：source_loop(AC)+RQ-8+GQ-8（merge 后 generate 前）")
    p_pg.add_argument("--config", required=True)
    p_pg.add_argument("--merged")
    p_pg.add_argument("--waiver", default="")
    p_pg.add_argument("--out")
    p_pg.add_argument("--no-strict", action="store_true",
                      help="只报告不 FAIL（降级路径不阻塞）")

    # FB-PRD-ANCHOR-GEN-001/K-AG1~4：锚点后置化
    p_agp = sub.add_parser("anchor-gen-prep", help="PENDING 收集+簇级聚类（确定性，供 anchor-worker anchor_gen 消费）")
    p_agp.add_argument("--config", required=True)
    p_agp.add_argument("--merged")
    p_agp.add_argument("--out")

    p_aga = sub.add_parser("anchor-gen-apply", help="校验 anchor_gen 裁决+ID 分配+overlay 落库+merged 回填")
    p_aga.add_argument("--config", required=True)
    p_aga.add_argument("--decisions", required=True)
    p_aga.add_argument("--merged")
    p_aga.add_argument("--anchor-index")
    p_aga.add_argument("--overlay")
    p_aga.add_argument("--log")

    # Add verify-partials subcommand (P5-1 independent verification)
    p_vp = sub.add_parser("verify-partials", help="Worker 产出独立验证 (P5-1 协议)")
    p_vp.add_argument("--mode", required=True, choices=["extract", "generate"],
                      help="extract: 验证 partial-extract 文件; generate: 验证 partial-prd-block 文件")
    p_vp.add_argument("--partial-dir", required=True)
    p_vp.add_argument("--worker-reports", help="Workflow 返回的 JSON 报告路径（可选，用于计数对比）")
    p_vp.add_argument("--config", help="prd-pipeline-config.yaml 路径（F1 batch-coverage 需要）")
    p_vp.add_argument("--batch-plan", help="batch-plan.yaml 路径（F1 batch-coverage 需要）")

    p_eqc = sub.add_parser("extract-quality-check", help="extract 后置质量检查（A1域一致/B数值源/D brief对账，advisory）")
    p_eqc.add_argument("--config", required=True)
    p_eqc.set_defaults(func=cmd_extract_quality_check)

    # W8(2026-08-18): 功能召回基线测试（golden set）— 防整改自伤的唯一召回门
    p_rc = sub.add_parser("recall-check", help="W8: 功能召回基线断言（golden set，确定性匹配）")
    p_rc.add_argument("--config", required=True)
    p_rc.add_argument("--prd", help="产物 PRD 路径（缺省 specs_dir/prd-{project_id}.md）")
    p_rc.add_argument("--claims", help="断言集 YAML（缺省 config.golden_claims 或 project/config/golden-claims.yaml）")
    p_rc.add_argument("--report", help="报告 JSON 输出路径（缺省 extracted_dir/recall-report.json）")
    p_rc.add_argument("--no-strict", action="store_true", help="miss 不影响退出码")

    # V1.2: validate-workflow-args — 编排器 spawn Workflow 前校验 args 文件
    p_vwa = sub.add_parser("validate-workflow-args", help="校验 *_workflow_args.json 结构与时效性 (V1.2)")
    p_vwa.add_argument("--workflow-args", required=True, help="*_workflow_args.json 路径")
    p_vwa.add_argument("--mode", choices=["extract", "generate"], help="期望的 prompt 类型（用于字段校验）")
    p_vwa.add_argument("--stale-minutes", type=int, default=30, help="过期阈值（分钟），默认 30")

    # Step 0.5: gen-config — PRD 配置自动生成 / 漂移检查（配置派生化）
    # 来源：config.base.yaml（框架基线）⊕ yxspec.json（项目身份）⊕ 约定探测 ⊕ 项目覆盖层
    p_gc = sub.add_parser(
        "gen-config",
        help="从框架基线 + yxspec.json 自动生成 prd-pipeline-config.yaml（零人工维护）")
    p_gc.add_argument("--check", action="store_true",
                      help="只做漂移检查，不写盘（默认行为）")
    p_gc.add_argument("--write", action="store_true",
                      help="生成/覆盖配置文件")
    p_gc.add_argument("--no-strict", action="store_true",
                      help="内容级阻断（必填键缺失）降级为告警放行；"
                           "配置文件整份缺失时不降级（放行会造成下游级联失败）")
    p_gc.add_argument("--json", action="store_true",
                      help="输出结构化 JSON（供编排器消费）")
    p_gc.add_argument("--accept-defaults", action="store_true",
                      help="配置文件缺失且项目有运行历史时，允许以框架默认重建"
                           "（会丢失全部项目覆盖层，仅在确认放弃旧标定时使用）")
    p_gc.add_argument("--out", help="输出路径（缺省约定路径 project/inputs/clarify/prd/prd-pipeline-config.yaml）")

    # UF-20260921-001：配置完备性门禁（Step 0.5，紧随 gen-config）
    p_cmp = sub.add_parser(
        "config-completeness",
        help="配置完备性门禁：代码读取键是否都已声明 + agent 路径悬空 + 基线一致性")
    p_cmp.add_argument("--config", help="生效配置（缺省约定路径）")
    p_cmp.add_argument("--base", help="框架基线（缺省 config.base.yaml）")
    p_cmp.add_argument("--root", default=".", help="项目根（校验 agent 相对路径用）")
    p_cmp.add_argument("--json", action="store_true", help="输出结构化 JSON")
    p_cmp.add_argument("--apply", action="store_true",
                       help="自动补默认值落盘（等价 gen-config --write）；"
                            "auto=required 类不受影响，仍阻断")

    args = parser.parse_args()

    dispatch = {
        "gate": cmd_gate,
        "build-anchor-index": cmd_build_anchor_index,
        "gen-batch-plan": cmd_gen_batch_plan,
        "gen-briefs": cmd_gen_briefs,
        "merge": cmd_merge,
        "supplement-plan": cmd_supplement_plan,
        "validate-config": cmd_validate_config,
        "gen-config": cmd_gen_config,
        "gen-worker-prompts": cmd_gen_worker_prompts,
        "splice-prd": cmd_splice_prd,
        "coverage-check": coverage_check.cmd_coverage_check,
        "source-loop-check": cmd_source_loop_check,
        "judge-prep": cmd_judge_prep,
        "pre-gate": cmd_pre_gate,
        "anchor-gen-prep": cmd_anchor_gen_prep,
        "anchor-gen-apply": cmd_anchor_gen_apply,
        "judge-apply": cmd_judge_apply,
        "verify": cmd_verify,
        "extract-file": cmd_extract_file,
        "sign-off": cmd_sign_off,
        "verify-partials": cmd_verify_partials,
        "extract-quality-check": cmd_extract_quality_check,
        "validate-workflow-args": cmd_validate_workflow_args,
        "diff": cmd_diff,
        "source-recall-gate": cmd_source_recall_gate,
        "recall-check": cmd_recall_check,
        "config-completeness": cmd_config_completeness,
    }

    func = dispatch.get(args.command)
    if func:
        try:
            rc = func(args)
        except Exception as _e:  # N31(2026-08-07): 顶层兜底，避免裸 Traceback
            import traceback as _tb
            print(f"[ERROR] 命令 '{args.command}' 执行异常: {_e}")
            print(_tb.format_exc())
            sys.exit(1)
        sys.exit(rc or 0)
    else:
        print(f"未知子命令: {args.command}")
        sys.exit(1)


def cmd_recall_check(args):
    """W8(2026-08-18): 功能召回基线断言（golden set，确定性匹配）。

    框架任何 extract/merge/anchor/generate/render 组件改动合入前必须重跑。
    产出 extracted_dir/recall-report.json + gate-results/recall.json（供 sign-off P3 消费）。
    退出码：非 waived miss > 0 → 1（--no-strict 除外）。
    """
    config = cfg_mod.load_config(args.config)
    project_id = config["_project_id"]
    specs_dir = config.get("specs_dir") or "project/specs/prd"
    prd_path = args.prd or _prd_full_path(config, project_id)
    claims_path = args.claims or config.get("golden_claims") or "project/config/golden-claims.yaml"
    report_path = args.report or os.path.join(config["extracted_dir"], "recall-report.json")

    summary = recall_check.run_recall_check(prd_path, claims_path, report_path)

    # 写 gate-results/recall.json（信封；无 inputs_hash，不参与 P1 stale 校验）
    gate_dir = os.path.join(config["extracted_dir"], verifier.GATE_RESULTS_DIRNAME)
    Path(gate_dir).mkdir(parents=True, exist_ok=True)
    envelope = {
        "generated_at": partial_io.now_ts(),
        "passed": summary["miss"] == 0,
        "claims_total": summary["claims_total"],
        "hit": summary["hit"],
        "miss": summary["miss"],
        "waived": summary["waived"],
        "recall_rate": summary["recall_rate"],
        "misses": summary["misses"],
        "prd_path": prd_path,
        "claims_path": claims_path,
    }
    _rc_env = os.path.join(gate_dir, "recall.json")
    _tmp = _rc_env + ".tmp"
    Path(_tmp).write_text(json.dumps(envelope, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(_tmp, _rc_env)
    print(f"  → gate-results/recall.json 已保存（供 sign-off P3 消费）")

    if summary["miss"] > 0 and not args.no_strict:
        return 1
    return 0


def cmd_source_recall_gate(args):
    """U-10（FB-PRD-REGR-CONS-001/REG-11）：源文→PRD 正向召回门 + 句子级对账。

    治「检查方向错位」：既有 verify 全部是产物内部一致性检查，远程加热/E2E 类
    静默遗漏（merged 就没有）不在任何检查输入里。本门以源文需求句为对账原子，
    未覆盖 → 严格模式 FAIL 阻断。附带同 base ID 描述雷同检测（-S 复制拦截）。
    """
    import source_recall_gate as _srg
    config = cfg_mod.load_config(args.config)
    project_id = config["_project_id"]
    specs_dir = config.get("specs_dir") or "project/specs/prd"
    prd_path = args.prd or _prd_full_path(config, project_id)
    report_path = args.report or os.path.join(config["extracted_dir"], "source-recall-gate.json")
    if not os.path.isfile(prd_path):
        print(f"[FAIL][U-10] PRD 不存在: {prd_path}")
        return 2
    print("=" * 60)
    print("Source Recall Gate (U-10) -- 源文需求句 → PRD 正向覆盖 + 描述雷同检测")
    print("=" * 60)
    r = _srg.run_source_recall_gate(
        config, prd_path, report_path,
        parsed_dir=args.parsed_dir or config.get("parsed_dir", ""),
        strict=not args.no_strict)
    print(f"  源文需求句: {r['total_sentences']} | 已覆盖: {r['covered']} "
          f"| 未覆盖: {r['uncovered_count']} | 描述雷同组: {r['dup_desc_count']}")
    for u in r.get("uncovered_sample", [])[:8]:
        print(f"    [漏] {u['sid']}: {u['text'][:60]} ← 缺 {u['miss_tokens'][:3]}")
    for d in r.get("dup_desc_sample", [])[:5]:
        print(f"    [雷同] {d['base_id']}: {d['rows']} 行同描述")
    print(f"  -> {report_path}")
    gate_pass = r["passed_strict"] or args.no_strict
    if args.no_strict and not r["passed_strict"]:
        print("  [--no-strict] 降级 WARNING（不阻断）")
    print(f"  [{'PASS' if gate_pass else 'FAIL'}]")
    return 0 if gate_pass else 1


def cmd_diff(args):
    """V1.1 diff: 新 PRD vs 基线快照 结构化对比（条目增删/值变化/域迁移）。

    版本差异门禁核心：定版前与上次定版（.bak/快照）对比，条目删减或值变化需人工确认。
    """
    import verifier as vmod
    config = cfg_mod.load_config(args.config)
    baseline = args.baseline or config.get("prd_baseline", "")
    prd = args.prd or _prd_full_path(config)

    print("=" * 60)
    print("PRD Analysis -- Diff (PRD vs Baseline)")
    print("=" * 60)
    print(f"  PRD:      {prd}")
    print(f"  Baseline: {baseline or '(未配置 prd_baseline, 跳过)'}")

    if not baseline or not os.path.exists(baseline):
        print("\n[WARN] 未配置或找不到基线快照 — 建议: 定版后保存 prd_baseline 供下次差分。")
        print("       配置 config.prd_baseline 指向上次定版 PRD（如 prd-xxx.md.bak）。")
        return 0

    prd_text = Path(prd).read_text(encoding="utf-8", errors="ignore")
    result = vmod._gq14_baseline_diff(prd_text, baseline)

    print(f"\n  基线存在: {result['has_baseline']}")
    print(f"  DRIFT(条目数差):       {result['DRIFT']}")
    print(f"  MISSING(基线有新版无):  {result['MISSING']}")
    print(f"  VALUE-SHIFT(同ID值变): {result['VALUE_SHIFT']} {result.get('_shift_ids', [])}")

    # 差分门禁：条目删减或值变化 → 需人工确认（非零即提示，不自动阻断 diff 本身，
    # 是否阻断由发布门禁按业务决策；此处输出明确结论供 gate 消费）
    if result["MISSING"] > 0 or result["VALUE_SHIFT"] > 0:
        print("\n[GATE] 存在条目删减或值变化 — 定版前需人工确认以下变更是否预期:")
        print("       确认后回填 A.4 ADL 或走变更管理。")
        print("       确认完成可用 `--save-baseline` 将当前 PRD 保存为新基线。")
        if args.save_baseline:
            _snapshot = Path(args.save_baseline) if args.save_baseline else Path(baseline)
            _snapshot.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(prd, str(_snapshot))
            print(f"\n[SAVE] 已将当前 PRD 保存为新基线: {_snapshot}")
        return 1
    if args.save_baseline:
        _snapshot = Path(args.save_baseline) if args.save_baseline else Path(baseline)
        _snapshot.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(prd, str(_snapshot))
        print(f"\n[SAVE] 已将当前 PRD 保存为新基线: {_snapshot}")
    print("\n[PASS] 与基线无条目删减/值变化差异")
    return 0


def _check_disabled_scope(prd_path, merged_path, disabled_domains):
    """P0 G1（2026-08-11）：扫 PRD/merged 的 fingerprint，disabled 域 → issue。

    项目 scope（yxspec.json disabled_fingerprint_domains）禁用的域（按项目配置），
    不应出现在 PRD/merged 的 fingerprint 中。出现则报 issue（项目 scope 违规）。
    """
    import re as _re
    issues = []
    for path in (merged_path, prd_path):
        p = Path(path)
        if not p.exists():
            continue
        try:
            text = p.read_text(encoding="utf-8")
        except Exception:
            continue
        seen = set()
        for m in _re.finditer(r'fingerprint:\s*"?(F:([A-Z0-9]+))', text):
            fp = m.group(1)
            domain = m.group(2)
            if domain in disabled_domains and fp not in seen:
                seen.add(fp)
                issues.append(f"[scope] disabled 域 {fp} 出现在 {p.name}（项目 scope 禁用，见 yxspec.json）")
    return issues


def _check_requirement_source(prd_path, source_catalog_path,
                              source_types=("regulatory", "customer_spec")):
    """收口期「来源回指」门禁（2026-10-09，漏点 A 收口）：

    PRD 每条 REQ 必须有**需求源**文档背书。需求源 = 项目 source-catalog.yaml 中
    type ∈ source_types 的条目（默认 regulatory / customer_spec）。仅被协议/内部资料
    （development_agreement / enterprise_standard / baseline 等）背书的 REQ →
    [NO-REQ-SOURCE]，须人工裁决：能映射到某条需求源要求 → 降为其细节
    （value_anchors/验收判据）；映射不上 → CLQ/OI。

    背景：QR 需求规格书描述常不完整，协议文档是必需的细节来源；但「协议里有」不等于
    「产品要做」。本门禁把「无需求源背书」的条目显式暴露出来强制裁决，而非静默保留。

    无 source-catalog / 无需求源 globs → fail-open（不判，返回空）。
    判定方式：扫最终 PRD 的 REQ 表格行，行内是否出现任一需求源 glob 的字面 token。
    """
    import yaml as _yaml
    req_tokens = []
    try:
        if source_catalog_path and os.path.exists(source_catalog_path):
            cat = _yaml.safe_load(Path(source_catalog_path).read_text(encoding="utf-8"))
        else:
            cat = None
    except Exception:
        cat = None
    if isinstance(cat, dict):
        for ent in cat.get("source_priority_order", []) or []:
            if str(ent.get("type", "")) in source_types:
                for g in (ent.get("globs") or []):
                    tok = str(g).replace("*", "").strip()
                    if tok:
                        req_tokens.append(tok)
    if not req_tokens:
        return []
    p = Path(prd_path)
    if not p.exists():
        return []
    try:
        text = p.read_text(encoding="utf-8")
    except Exception:
        return []
    issues = []
    for line in text.splitlines():
        m = re.match(r'^\|\s*(REQ-[FPHMTR]-\d+)\s*\|', line)
        if not m:
            continue
        if not any(tok in line for tok in req_tokens):
            issues.append(
                f"[scope] {m.group(1)} 无需求源背书（仅协议/内部资料来源；须裁决："
                f"映射到需求源要求→降为其细节，映射不上→CLQ/OI）")
    return issues


def _check_enum_authority(prd_path, source_catalog_path):
    """收口期「枚举权威」门禁（2026-10-09）：

    可枚举域（故障位/故障码/配置字位…）的取值只认项目 source-catalog.yaml 的
    enum_authority 声明。扫最终 PRD：
      ① 出现 forbidden_tokens（协议位域中未被权威表登记的位名）→ [ENUM-OUT-OF-AUTHORITY]；
      ② 出现 F 码但不在 authority_codes（哨兵值除外）→ [ENUM-OUT-OF-AUTHORITY]。
    无 enum_authority 声明 → fail-open（不判）。
    背景：协议文档的位域/故障码表是「总线可能带这些位」，不等于「产品要做这些故障」；
    权威=产品自己的枚举表（如 故障列表）。实证：某项目 V1 协议 16 个故障位里 10 个进了 PRD，
    而权威故障列表只有 4 条。
    """
    import yaml as _yaml
    try:
        if source_catalog_path and os.path.exists(source_catalog_path):
            cat = _yaml.safe_load(Path(source_catalog_path).read_text(encoding="utf-8"))
        else:
            cat = None
    except Exception:
        cat = None
    domains = cat.get("enum_authority") if isinstance(cat, dict) else None
    if not domains:
        return []
    p = Path(prd_path)
    if not p.exists():
        return []
    try:
        text = p.read_text(encoding="utf-8")
    except Exception:
        return []
    _SENTINELS = {"FFFFFFFF", "FFFFFFFE", "FFFFFFFD"}
    issues = []
    for dom in domains:
        dname = dom.get("domain", "?")
        _auth = dom.get("authority", "")
        for tok in (dom.get("forbidden_tokens") or []):
            n = text.count(tok)
            if n:
                issues.append(f"[scope] 枚举越界：{dname} 出现非权威项「{tok}」×{n}"
                              f"（权威={_auth}）")
        allow = {str(c).upper() for c in (dom.get("authority_codes") or [])}
        if allow:
            for m in re.finditer(r'\bF[0-9A-F]{7}\b', text):
                code = m.group(0).upper()
                if code in allow or code in _SENTINELS:
                    continue
                issues.append(f"[scope] 枚举越界：{dname} 出现非权威故障码 {code}"
                              f"（权威={_auth}）")
    seen, out = set(), []
    for s in issues:
        if s not in seen:
            seen.add(s)
            out.append(s)
    return out


def cmd_extract_file(args):
    """R10①(2026-08-17)：G5 确定性自检（原 extract-worker prompt 内嵌代码外部化）。

    extract-worker Write 后一行调用；锚点线 V2.0 语义（C-G5-1~4/6/7，
    原 C-G5-5 删除——职责由 C-G5-7 对账覆盖）。
    rc=0 PASS / rc=1 FAIL；--json 输出机读结果供 _meta.self_check。
    """
    config = cfg_mod.load_config(args.config)
    _aidx = getattr(args, "anchor_index", "") or os.path.join(
        config["extracted_dir"], "anchor_index.json")
    # A3(2026-08-20)：C-G5-7 对账硬门数据源——从 partial 文件名提取 batch_id，
    # 自动探测 briefs/l1-hitmap-{bid}.json（l1_deterministic 开启时 gen-briefs 落盘；
    # 不存在则 C-G5-7 静默跳过，兼容开关关闭路径）。
    _hm = ""
    _m_bid = re.search(r"partial-extract-(\d+)", Path(args.partial).name)
    if _m_bid:
        _hm_candidate = Path(args.partial).parent.parent / "briefs" / f"l1-hitmap-{_m_bid.group(1)}.json"
        if _hm_candidate.exists():
            _hm = str(_hm_candidate)
    # content-first（2026-09-01）：hitmap_required —— l1_deterministic 开启但 hitmap 缺失
    # 属管线错配（C-G5-7/C-G5-8 静默跳过），config verify.l1_hitmap_required 控制。
    _hm_required = bool((config.get("verify", {}) or {}).get("l1_hitmap_required", False))
    # F-15(2026-09-16)：supplement 补提产物豁免 hitmap 守卫。
    # 命名 partial-extract-supplement-{nn}.md 不匹配上面的 batch_id 正则 partial-extract-(\d+)
    # → 探测不到 l1-hitmap-{bid}.json；而补提产物按设计不经 gen-briefs、本就不存在对应 hitmap，
    # 且其锚点横跨多个原 batch，无单一 hitmap 可挂。属结构性误报，非内容缺陷。
    # verify-partials 的 F1 检查已有同样豁免（见 _batch_coverage_check），此处对齐。
    if "-supplement-" in Path(args.partial).name:
        _hm_required = False
    result = verifier.g5_check(args.partial, _aidx, l1_hitmap_path=_hm,
                               hitmap_required=_hm_required)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print("PASS" if result["passed"] else "FAIL")
        for err in result["errors"]:
            print(f"  - {err}")
        print(f"  entries={result['counts']['entries']} "
              f"f_entries={result['counts']['f_entries']} "
              f"unanchored={result['counts']['unanchored']}")
        if result["counts"].get("l1_tasks"):
            print(f"  l1_tasks={result['counts']['l1_tasks']} "
                  f"l1_skip_rate={result['counts']['l1_skip_rate']}"
                  f"{'' if _hm else '  (hit-map 缺失, C-G5-7 跳过)'}")
    return 0 if result["passed"] else 1


def cmd_sign_off(args):
    """R3(2026-08-14)：发布前 sign-off 三层复核（backport new-prd sign-off 模式）。

    P1 逐门 inputs_hash 自洽：gate-results/verify-{eq,mq,gq,rq}.json 四信封必须存在且
       输入指纹与当前磁盘一致（改了输入没重跑 verify → 拦，防陈旧绿灯）。
    P2 门禁全绿：四信封 passed=true + verify-{spec}.json 总报告 passed=true（缺失≠通过）。
    P6 审查报告存在：specs_dir/review-sys_elicitation-*.md 至少一份（PRD 阶段审查产物）。

    --rerun：发现 stale 时自动重跑一次 verify 再复核（上限 1 次）。
    --override "<理由>"：人工放行留痕（verdict=ready-override，degraded=true，审计可查）。
    产出 gate-results/sign-off-preconditions.json（tmp+rename）；verdict ready → rc 0。
    """
    config = cfg_mod.load_config(args.config)
    project_id = config["_project_id"]
    extracted_dir = config["extracted_dir"]
    specs_dir = config.get("specs_dir") or "project/specs/prd"
    gate_dir = os.path.join(extracted_dir, verifier.GATE_RESULTS_DIRNAME)
    root = verifier.project_root(config)
    prd_path = args.prd or _prd_full_path(config, project_id)
    report_path = args.report or os.path.join(extracted_dir, f"verify-{project_id}.json")

    print("=" * 60)
    print("PRD Analysis -- Sign-off Preconditions (P1/P2/P6)")
    print("=" * 60)

    def _load_envelope(gate: str) -> Optional[dict]:
        p = os.path.join(gate_dir, f"{gate}.json")
        if not os.path.exists(p):
            return None
        try:
            return json.loads(Path(p).read_text(encoding="utf-8"))
        except Exception as e:
            return {"_unreadable": str(e), "path": p}

    def _run_p1_p2() -> dict:
        gate_states, p1_fail, p2_fail = {}, [], []
        for layer in verifier.VERIFY_GATE_LAYERS:
            gate = f"verify-{layer.lower()}"
            env = _load_envelope(gate)
            if env is None:
                gate_states[gate] = {"present": False, "passed": False,
                                     "stale_reasons": ["信封缺失（先跑 pipeline.py verify）"]}
                p1_fail.append(gate); p2_fail.append(gate)
                continue
            if env.get("_unreadable"):
                gate_states[gate] = {"present": True, "passed": False,
                                     "stale_reasons": [f"信封不可读: {env['_unreadable']}"]}
                p1_fail.append(gate); p2_fail.append(gate)
                continue
            stale = verifier.gate_stale_reasons(env, config)
            gate_states[gate] = {"present": True, "passed": bool(env.get("passed")),
                                 "stale_reasons": stale,
                                 "generated_at": env.get("generated_at", "")}
            if stale:
                p1_fail.append(gate)
            if not env.get("passed"):
                p2_fail.append(gate)
        return {"gates": gate_states, "p1_fail": p1_fail, "p2_fail": p2_fail}

    checks = _run_p1_p2()

    # --rerun：stale 自动重跑一次 verify 再复核（上限 1 次）
    degraded = False
    if args.rerun and (checks["p1_fail"] or checks["p2_fail"]):
        print("  [--rerun] 检出失败门，自动重跑 verify（上限 1 次）...")
        _ns = argparse.Namespace(config=args.config, prd=args.prd, merged=None, report=None)
        try:
            cmd_verify(_ns)
        except SystemExit as e:
            if e.code not in (0, 1, None):
                raise
        checks = _run_p1_p2()

    # P2 补充：总报告存在且 passed（缺失≠通过）
    overall_ok, overall_note = False, "总报告缺失"
    if os.path.exists(report_path):
        try:
            _ov = json.loads(Path(report_path).read_text(encoding="utf-8"))
            overall_ok = bool(_ov.get("passed"))
            overall_note = f"passed={overall_ok}"
        except Exception as e:
            overall_note = f"总报告不可读: {e}"
    if not overall_ok:
        checks["p2_fail"].append("verify-report")

    # P6：审查报告存在性（缺失 → fail；签名/结论解析属人工审查职责，不机械判定）
    # R2/R3 后续放宽：流水线内置 post-review（review-report-*.md）与 ASPICE 阶段审查
    # （review-sys_elicitation-*.md）任一存在即满足（deepseek 首跑实测命名差异）
    import glob as _glob
    review_files = sorted(sum(
        (_glob.glob(os.path.join(specs_dir, g)) for g in verifier.REVIEW_REPORT_GLOBS), []))
    p6_ok = bool(review_files)
    p6_note = (f"{len(review_files)} 份（最新: {Path(review_files[-1]).name}）" if review_files
               else f"未找到 {' / '.join(verifier.REVIEW_REPORT_GLOBS)}（跑 yxspec-review，stage=sys_elicitation）")
    # P0-3(2026-08-18)：review↔PRD 时效对账——review 落后于 PRD 即失效（实测 3 小时差放行）
    _fresh_ok, _fresh_note = _p6_review_freshness(review_files, prd_path)
    if review_files and not _fresh_ok:
        p6_ok = False
        p6_note += f"；{_fresh_note}"

    # ── W7(2026-08-18): P3 质量报告阻塞层 ──────────────────────────────
    # 治"报告不阻塞"：GAP/UNANCHORED/suppressed/FP-DUP/fidelity/recall 六源计数纳入
    # sign-off 视野。两阶段：sign_off.quality_blockers.mode = warn（默认，仅展示）→
    # block（超标阻塞 verdict）。阈值用两项目历史数据回标后收紧。
    so_cfg = config.get("sign_off", {}) or {}
    qb_cfg = so_cfg.get("quality_blockers", {}) or {}
    qb_mode = str(qb_cfg.get("mode", "warn")).lower()
    _TH = {
        "gap_p1p2": int(qb_cfg.get("gap_p1p2_max", 0)),
        "unanchored_p1p2": int(qb_cfg.get("unanchored_p1p2_max", 0)),
        "suppressed_suspect": int(qb_cfg.get("suppressed_suspect_max", 0)),
        "fp_unique": int(qb_cfg.get("fp_unique_max", 0)),
        "recall_miss": int(qb_cfg.get("recall_miss_max", 0)),
        "fidelity_fail": int(qb_cfg.get("fidelity_fail_max", 10)),  # 存量 72 渐清过渡阈值
    }

    def _run_p3_quality() -> dict:
        p3_blockers, p3_detail = {}, {}

        # (1) gap_registry P1/P2 计数
        gap_counts = {"P1": 0, "P2": 0}
        gap_path = os.path.join(extracted_dir, "gap_registry.json")
        try:
            _g = json.loads(Path(gap_path).read_text(encoding="utf-8"))
            for g in (_g.get("gaps") or []):
                sev = str(g.get("severity", ""))
                if sev in gap_counts:
                    gap_counts[sev] += 1
        except Exception:
            pass
        p3_detail["gap_p1p2"] = gap_counts["P1"] + gap_counts["P2"]
        if p3_detail["gap_p1p2"] > _TH["gap_p1p2"]:
            p3_blockers["gap_p1p2"] = f"{p3_detail['gap_p1p2']} > {_TH['gap_p1p2']} (P1={gap_counts['P1']},P2={gap_counts['P2']})"

        # (2) auto_anchor suppressed 可疑候选 + 历史落库 domain_suspect
        # 2026-09-16: 移除读 auto_anchor_result.json 的死 try 块（该产物已无写入方）。
        # 两变量恒为 0 —— 与移除前 try 捕获 FileNotFoundError 后的取值完全一致，
        # 故下游 p3_detail / p3_blockers 语义不变（见本段末尾对二者的消费）。
        suppressed_n, suspect_applied_n = 0, 0
        p3_detail["suppressed_suspect"] = suppressed_n
        p3_detail["suspect_applied_legacy"] = suspect_applied_n  # W4 前落库的历史条目（advisory）
        if suppressed_n > _TH["suppressed_suspect"]:
            p3_blockers["suppressed_suspect"] = f"{suppressed_n} > {_TH['suppressed_suspect']}"

        # (3) merge drift: FP-DUP + 语义发散
        fp_dup_n, sem_div_n = 0, 0
        try:
            _drift_p = os.path.join(extracted_dir, "merge-drift-report.md")
            if os.path.exists(_drift_p):
                _d = yaml.safe_load(Path(_drift_p).read_text(encoding="utf-8")) or {}
                fp_dup_n = len(_d.get("fp_uniqueness_violations") or {})
                sem_div_n = len(_d.get("semantic_divergences") or [])
        except Exception:
            pass
        p3_detail["fp_unique"] = fp_dup_n
        p3_detail["semantic_divergence"] = sem_div_n
        if fp_dup_n > _TH["fp_unique"]:
            p3_blockers["fp_unique"] = f"{fp_dup_n} > {_TH['fp_unique']}"

        # (4) recall golden set miss
        recall_miss, recall_note = 0, "无报告（跑 pipeline.py recall-check）"
        try:
            _rc = json.loads(Path(os.path.join(gate_dir, "recall.json")).read_text(encoding="utf-8"))
            recall_miss = int(_rc.get("miss", 0))
            recall_note = f"recall {_rc.get('recall_rate', '?')}% ({_rc.get('hit', '?')}/{_rc.get('claims_total', '?')})"
        except Exception:
            pass
        p3_detail["recall_miss"] = recall_miss
        if recall_miss > _TH["recall_miss"]:
            p3_blockers["recall_miss"] = f"{recall_miss} > {_TH['recall_miss']} ({recall_note})"

        # (5) A.3 fidelity fail（PRD 审计表解析）
        fidelity_fail = 0
        try:
            if os.path.exists(prd_path):
                _pt = Path(prd_path).read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"\|\s*fidelity_check=fail\s*\|\s*(\d+)\s*\|", _pt)
                if m:
                    fidelity_fail = int(m.group(1))
        except Exception:
            pass
        p3_detail["fidelity_fail"] = fidelity_fail
        if fidelity_fail > _TH["fidelity_fail"]:
            p3_blockers["fidelity_fail"] = f"{fidelity_fail} > {_TH['fidelity_fail']}"

        return {"blockers": p3_blockers, "detail": p3_detail,
                "thresholds": _TH, "mode": qb_mode}

    p3 = _run_p3_quality()
    p3_hard = [f"p3:{k}" for k in p3["blockers"]] if qb_mode == "block" else []
    if qb_mode == "block" and p3["blockers"]:
        print(f"  [P3][BLOCK] 质量报告超标: {p3['blockers']}")
    elif p3["blockers"]:
        print(f"  [P3][WARN] 质量报告超标（warn 模式不阻断，回标阈值后转 block）: {p3['blockers']}")

    # ── U-14（FB-PRD-REGR-CONS-001/REV-002 §3.9 缺陷4）：P7 review escalated 硬门 ──
    # 治「verify failed + escalated 8 项仍定稿交付」：审查报告含 escalated 未关闭项 →
    # sign-off 一律 blocked（override 不可豁免 escalated——人工放行须走 review 复核关闭，
    # 而非发布层兜底）。escalated 判定：最新 review 报告中 escalated 计数行 >0 或含
    # 「escalated: N（N>0）」条目。
    p7_escalated, p7_note = 0, "无 review 报告"
    if review_files:
        try:
            _rv = Path(review_files[-1]).read_text(encoding="utf-8", errors="ignore")
            _m = re.search(r"escalated[^\d]{0,20}(\d+)", _rv, re.IGNORECASE)
            p7_escalated = int(_m.group(1)) if _m else 0
            p7_note = f"escalated={p7_escalated}（{Path(review_files[-1]).name}）"
        except Exception as e:
            p7_note = f"escalated 解析失败: {e}"
    p7_block = p7_escalated > 0
    if p7_block:
        print(f"  [P7][BLOCK] review escalated 未清零：{p7_note}——阻止定稿（U-14，override 不豁免）")

    hard = sorted(set(checks["p1_fail"] + checks["p2_fail"])) + ([] if p6_ok else ["review-report"]) + p3_hard
    if p7_block:
        hard.append("p7:escalated")
    # P1 stale 属"结果过期"，与 P2"结果为红"都阻塞；override 是唯一逃生口（留痕）。
    # U-14：escalated 不在 override 豁免范围（必须经 review 复核关闭）。
    _overridable = [h for h in hard if h != "p7:escalated"]
    verdict = "ready" if not hard else "blocked"
    if _overridable and args.override and not p7_block:
        verdict, degraded = "ready-override", True

    result = {
        "schema": verifier.SIGN_OFF_SCHEMA,
        "generated_at": partial_io.now_ts(),
        "spec_id": project_id,
        "checks": {
            "p1_input_hash": {
                "passed": not checks["p1_fail"],
                "failed_gates": checks["p1_fail"],
                "gates": checks["gates"],
            },
            "p2_green": {
                "passed": not checks["p2_fail"],
                "failed_gates": checks["p2_fail"],
                "verify_report": report_path,
                "verify_report_note": overall_note,
            },
            "p6_review": {"passed": p6_ok, "note": p6_note,
                          "review_reports": [Path(f).name for f in review_files]},
            # U-14: P7 escalated 硬门（escalated>0 → blocked，override 不豁免）
            "p7_escalated": {
                "passed": not p7_block,
                "escalated_count": p7_escalated,
                "note": p7_note,
            },
            # W7(2026-08-18): P3 质量报告阻塞层（两阶段 warn→block）
            "p3_quality_reports": {
                "passed": not p3["blockers"],
                "mode": p3["mode"],
                "thresholds": p3["thresholds"],
                "metrics": p3["detail"],
                "blockers": p3["blockers"],
                "blocking_enabled": qb_mode == "block",
            },
        },
        "verdict": verdict,
        "degraded": degraded,
        "override_reason": args.override or "",
        "script_sha": verifier._script_sha(),
    }
    out_path = os.path.join(gate_dir, "sign-off-preconditions.json")
    tmp = out_path + ".tmp"
    try:
        os.makedirs(gate_dir, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        os.replace(tmp, out_path)
    except Exception as e:
        print(f"[FAIL] sign-off 结果写入失败: {e}")
        return 2

    print(f"  P1 inputs_hash 自洽: {'[PASS]' if not checks['p1_fail'] else '[FAIL] ' + ','.join(checks['p1_fail'])}")
    print(f"  P2 门禁全绿:        {'[PASS]' if not checks['p2_fail'] else '[FAIL] ' + ','.join(checks['p2_fail'])} ({overall_note})")
    print(f"  P6 审查报告存在:    {'[PASS]' if p6_ok else '[FAIL]'} {p6_note}")
    for gate, st in checks["gates"].items():
        if st.get("stale_reasons"):
            print(f"    - {gate}: {'; '.join(st['stale_reasons'])}")
    if args.override:
        print(f"  [OVERRIDE] {args.override}")
    print(f"\n  verdict: {verdict}" + (" (degraded)" if degraded else ""))
    print(f"  明细: {out_path}")
    return 0 if verdict in ("ready", "ready-override") else 1


def cmd_verify(args):
    """Step 10: 统一校验 EQ/MQ/GQ/RQ 四层。"""
    config = cfg_mod.load_config(args.config)
    project_id = config["_project_id"]

    prd_path = args.prd or _prd_full_path(config, project_id)
    merged_path = args.merged or os.path.join(config["extracted_dir"], "prd-merged.md")
    report_path = args.report or os.path.join(config["extracted_dir"], f"verify-{project_id}.json")

    print("=" * 60)
    print("PRD Analysis -- Unified Verify (EQ/MQ/GQ/RQ)")
    print("=" * 60)
    print(f"  PRD:    {prd_path}")
    print(f"  Merged: {merged_path}")

    report = verifier.verify_all(config, prd_path, merged_path, report_path)

    # scope 校验——项目禁用域的 REQ → issue。
    # UF-20260921-002：原读 `_disabled_fingerprint_domains`（config.py **从未赋值**的
    # 遗留别名 ⇒ 本校验自 2026-08-11 起**从未生效**）。中间层删除后统一改读 PRD 自有
    # 配置键 `domain_filter.exclude`，与 gen-briefs 的域过滤同源。
    # ⚠ 行为变更：exclude 非空的项目将**首次**触发该 scope 校验（对 exclude 为空的项目无影响）。
    _disabled_domains = {str(d) for d in ((config.get("domain_filter") or {})
                                          .get("exclude") or []) if d}
    if _disabled_domains:
        _scope_issues = _check_disabled_scope(prd_path, merged_path, _disabled_domains)
        if _scope_issues:
            report.setdefault("issues", []).extend(_scope_issues)
            rq = report["layers"].setdefault("RQ", {"passed": True, "issues": 0, "warnings": 0})
            rq["issues"] = rq.get("issues", 0) + len(_scope_issues)
            rq["passed"] = False
            report["summary"]["total_issues"] = report["summary"].get("total_issues", 0) + len(_scope_issues)
            report["passed"] = False
            print(f"  [P0 G1] scope 校验: 发现 {len(_scope_issues)} 个 disabled 域 REQ（项目 scope 禁用）")

    # 来源回指门禁（2026-10-09，漏点 A 收口）——仅协议/内部资料背书的 REQ → 强制裁决。
    # 由项目 config.source_corroboration 显式开启（默认关）；level=issue 阻塞 / warning 只报。
    _sc = config.get("source_corroboration") or {}
    if _sc.get("enabled"):
        _src_issues = _check_requirement_source(
            prd_path, config.get("source_catalog"),
            tuple(_sc.get("source_types") or ("regulatory", "customer_spec")))
        if _src_issues:
            _lvl = str(_sc.get("level", "issue")).lower()
            _is_warn = (_lvl == "warning")
            _bucket = "warnings" if _is_warn else "issues"
            report.setdefault(_bucket, []).extend(_src_issues)
            rq = report["layers"].setdefault("RQ", {"passed": True, "issues": 0, "warnings": 0})
            rq[_bucket] = rq.get(_bucket, 0) + len(_src_issues)
            _skey = "total_warnings" if _is_warn else "total_issues"
            report["summary"][_skey] = report["summary"].get(_skey, 0) + len(_src_issues)
            if not _is_warn:
                rq["passed"] = False
                report["passed"] = False
            print(f"  [{'WARN' if _is_warn else 'P0'}] 来源回指: "
                  f"{len(_src_issues)} 条 REQ 无需求源背书（source_corroboration）")

    # 枚举权威门禁（2026-10-09）——PRD 中出现的故障位/故障码须 ⊆ 项目 enum_authority。
    if _sc.get("enabled"):
        _enum_issues = _check_enum_authority(prd_path, config.get("source_catalog"))
        if _enum_issues:
            report.setdefault("issues", []).extend(_enum_issues)
            rq = report["layers"].setdefault("RQ", {"passed": True, "issues": 0, "warnings": 0})
            rq["issues"] = rq.get("issues", 0) + len(_enum_issues)
            rq["passed"] = False
            report["summary"]["total_issues"] = report["summary"].get("total_issues", 0) + len(_enum_issues)
            report["passed"] = False
            print(f"  [P0] 枚举权威: {len(_enum_issues)} 处非权威枚举项（enum_authority）")

    # ── UNIF-04/09（FB-PRD-UNIFIED-001 V2.2，2026-08-31）───────────────────
    # ① 三通道处置总账落盘（skips/ + clq/，单一数据源=partial _meta 汇总抽取）
    _partial_dir = os.path.join(config["extracted_dir"], "partial")
    _briefs_dir = os.path.join(config["extracted_dir"], "briefs")
    _n_ledger = 0
    if os.path.isdir(_partial_dir):
        for _pf in sorted(Path(_partial_dir).glob("partial-extract-*.md")):
            _led = verifier.collect_channel_ledger(str(_pf))
            _bid = re.match(r"partial-extract-(\d+)", _pf.name)
            if not _bid:
                continue
            _sk_dir = os.path.join(config["extracted_dir"], "skips")
            _clq_dir = os.path.join(config["extracted_dir"], "clq")
            os.makedirs(_sk_dir, exist_ok=True)
            os.makedirs(_clq_dir, exist_ok=True)
            Path(_sk_dir, f"{_bid.group(1)}.json").write_text(
                json.dumps({"l1_task_skips": _led["l1_task_skips"],
                            "marginal_match": _led["marginal_match"]},
                           ensure_ascii=False, indent=1), encoding="utf-8")
            Path(_clq_dir, f"{_bid.group(1)}.json").write_text(
                json.dumps({"table_row_skips": _led["table_row_skips"]},
                           ensure_ascii=False, indent=1), encoding="utf-8")
            _n_ledger += 1
        print(f"  [UNIF-04] 三通道总账落盘: {_n_ledger} 批 -> skips/ + clq/")

    # ② source_recall_rate 门（GQ 层扩展；config verify.source_recall_threshold，
    #    缺省 0.85，<=0 禁用硬门；all 口径仅报告——双形态校准期；source_recall_fail=true 后转 issue 阻断）
    if os.path.isdir(_briefs_dir):
        _sr_cfg = config.get("verify", {}) or {}
        _sr_th = float(_sr_cfg.get("source_recall_threshold", 0.85))
        _sr = verifier.check_source_recall(
            _briefs_dir, _partial_dir, threshold=_sr_th,
            hitmap_required=bool(_sr_cfg.get("l1_hitmap_required", False)))
        _sr_path = os.path.join(config["extracted_dir"], "source-recall-report.json")
        Path(_sr_path).write_text(json.dumps(_sr, ensure_ascii=False, indent=1), encoding="utf-8")
        gq = report["layers"].setdefault("GQ", {"passed": True, "issues": 0, "warnings": 0, "stats": {}})
        gq.setdefault("stats", {})["source_recall_strong"] = _sr["source_recall_strong"]
        gq["stats"]["source_recall_all"] = _sr["source_recall_all"]
        gq["stats"]["source_recall_counts"] = _sr["counts"]
        gq["stats"]["source_recall_threshold"] = _sr_th
        print(f"  [UNIF-09] source_recall: strong={_sr['source_recall_strong']} "
              f"(threshold={_sr_th}, counts={_sr['counts']}) -> {_sr_path}")
        if not _sr["passed"]:
            _msg = (f"[SRC-RECALL] Strong 需求句召回率 {_sr['source_recall_strong']} < {_sr_th}"
                    f"（处置 {_sr['counts']['strong_ok']}/{_sr['counts']['strong']}；"
                    f"缺口见 source-recall-report.json unresolved_strong）——静默漏提未清零")
            report.setdefault("warnings", []).append(_msg)
            gq["warnings"] = gq.get("warnings", 0) + 1
            report["summary"]["total_warnings"] = report["summary"].get("total_warnings", 0) + 1
            if bool(_sr_cfg.get("source_recall_fail", False)):
                report.setdefault("issues", []).append(_msg)
                gq["issues"] = gq.get("issues", 0) + 1
                gq["passed"] = False
                report["passed"] = False
                report["summary"]["total_issues"] = report["summary"].get("total_issues", 0) + 1

    # ── content-first（2026-09-01）U-10 source-recall-gate 并入 cmd_verify ──
    # 全源文句子级正向召回门（治"requirement_score<2 的协议字段型需求全链不可见"的洞）。
    # 此前仅为手动子命令，不进四层；此处 config verify.source_recall_gate.enabled 时并入 GQ。
    # 校准期 strict:false → WARNING；strict:true（L3 后默认）→ uncovered>0 即 FAIL。
    _srg_cfg = (config.get("verify", {}) or {}).get("source_recall_gate") or {}
    if bool(_srg_cfg.get("enabled", True)):
        try:
            import source_recall_gate as _srg_mod
            _srg_strict = bool(_srg_cfg.get("strict", False))
            _srg_prd = _srg_cfg.get("prd_path") or args.prd
            if _srg_prd and os.path.isfile(_srg_prd):
                _srg_res = _srg_mod.run_source_recall_gate(
                    config, _srg_prd, strict=_srg_strict)
                gq = report["layers"].setdefault("GQ", {"passed": True, "issues": 0,
                                                        "warnings": 0, "stats": {}})
                _srg_uncovered = int(_srg_res.get("uncovered_count") or len(_srg_res.get("uncovered") or []))
                _srg_dup = int(_srg_res.get("dup_desc_count") or 0)
                gq.setdefault("stats", {})["source_recall_gate_uncovered"] = _srg_uncovered
                gq["stats"]["source_recall_gate_dup"] = _srg_dup
                gq["stats"]["source_recall_gate_total"] = _srg_res.get("total_sentences", 0)
                print(f"  [U-10] source-recall-gate: total={_srg_res.get('total_sentences', 0)} "
                      f"uncovered={_srg_uncovered} dup={_srg_dup} strict={_srg_strict}")
                _srg_msgs = []
                if _srg_uncovered > 0:
                    _srg_msgs.append(f"[SRC-RECALL-GATE] 源文需求句 {_srg_uncovered} 条未在 PRD 找到覆盖证据"
                                     f"（全源文句子级正向召回；清单见 source-recall-gate.json）——静默漏提")
                if _srg_dup > 0:
                    _srg_msgs.append(f"[SRC-RECALL-GATE] {_srg_dup} 组同 base ID 描述雷同"
                                     f"（-S/N 复制变体拦截，见 source-recall-gate.json dup_desc_sample）")
                for _srg_msg in _srg_msgs:
                    if _srg_strict:
                        report.setdefault("issues", []).append(_srg_msg)
                        gq["issues"] = gq.get("issues", 0) + 1
                        gq["passed"] = False
                        report["passed"] = False
                        report["summary"]["total_issues"] = report["summary"].get("total_issues", 0) + 1
                    else:
                        report.setdefault("warnings", []).append(_srg_msg)
                        gq["warnings"] = gq.get("warnings", 0) + 1
                        report["summary"]["total_warnings"] = report["summary"].get("total_warnings", 0) + 1
        except Exception as _srg_e:
            # 门不可用（缺依赖/PRD 缺失）→ 不阻塞主流程，仅告警
            report.setdefault("warnings", []).append(
                f"[SRC-RECALL-GATE] 未执行: {_srg_e}")
            report["summary"]["total_warnings"] = report["summary"].get("total_warnings", 0) + 1

    # 逐层汇总
    for layer_name in ("EQ", "MQ", "GQ", "RQ"):
        layer = report["layers"].get(layer_name, {})
        status = "[PASS]" if layer.get("passed") else "[FAIL]"
        print(f"  {layer_name}: {status} (issues={layer.get('issues', 0)}, warnings={layer.get('warnings', 0)})")

    print(f"\n  总计: {report['summary']['passed']}/{len(report['layers'])} 层通过, "
          f"{report['summary']['total_issues']} issues, {report['summary']['total_warnings']} warnings")

    # R3(2026-08-14)：四门 + 总门信封落盘（scope 扩展之后，含 G1 结果；失败不改变退出码语义）
    _env_paths = verifier.persist_verify_envelopes(
        report, config, args.config, prd_path, merged_path, argv=sys.argv[1:])
    if _env_paths:
        print(f"  gate-results 信封: {len(_env_paths)} 个 -> "
              f"{os.path.join(config['extracted_dir'], 'gate-results')}{os.sep}")

    if report["passed"]:
        print("\n[PASS] VERIFY ALL PASSED")
    else:
        print("\n[FAIL] VERIFY FAILED -- 见报告:")
        if report["issues"]:
            for issue in report["issues"][:10]:
                print(f"  - {issue}")
            if len(report["issues"]) > 10:
                print(f"  ... 共 {len(report['issues'])} 个 issues")

    print(f"\n  详细报告: {report_path}")
    return 0 if report["passed"] else 1


def _extract_check_domain_consistency(entries, anchor_universe):
    """A1(2026-08-11；锚点线 V2.0): 域一致性告警——锚点域与条目文本域命中不一致 →
    SUSPECT-MISEXTRACT（advisory 只告警）。

    从 anchor_index.json 条目 keywords 构建 (type_code, domain) 域命中计数；
    强信号：assigned 域 0 命中且 top 域 ≥3（防误报）。"""
    dom_kws: dict = {}
    for _ent in (anchor_universe or {}).values():
        if not isinstance(_ent, dict) or _ent.get("form_excluded"):
            continue
        _key = (str(_ent.get("type_code", "") or ""), str(_ent.get("domain", "") or ""))
        dom_kws.setdefault(_key, set()).update(
            str(k).strip().lower() for k in (_ent.get("keywords") or []) if str(k).strip())
    warnings = []
    for e in entries:
        aid = _entry_anchor(e)
        if _is_safe_anchor(aid):
            continue
        _ent = (anchor_universe or {}).get(aid) or {}
        tc = str(e.get("_type_code", "") or _ent.get("type_code", "") or "")
        assigned = str(e.get("_domain", "") or _ent.get("domain", "") or "")
        if not tc or not assigned:
            continue
        text = f"{e.get('title', '')} {e.get('description', '')} {e.get('source_text', '')}".lower()
        hits = {}
        for (_ktc, _kd), _kws in dom_kws.items():
            _n = sum(1 for _kw in _kws if _kw and _kw in text)
            if _n:
                hits[(_ktc, _kd)] = _n
        if not hits:
            continue
        (_btc, _bd), _bn = max(hits.items(), key=lambda kv: kv[1])
        if hits.get((tc, assigned), 0) == 0 and _bn >= 3 and (_bd, _btc) != (assigned, tc):
            warnings.append(
                "[SUSPECT-MISEXTRACT] %s anchor=%s 域=%s 文本0命中, 但 top域=%s(%d) — 疑似泛词误配, 建议人工复核"
                % (e.get("temp_id", e.get("req_id", "?")), aid, assigned, _bd, _bn))
    return warnings


def _extract_check_value_sources(entries):
    """B(2026-08-11): 数值源回查——param 数值不在 cited 源 → INFERENCE（advisory）。
    前移 RQ-9b 思路到 extract 后置；只查数值型 value，跳过空/占位符/非数值。"""
    import re as _re
    warnings = []
    src_cache = {}
    for e in entries:
        df = e.get("derived_from", [])
        if isinstance(df, dict):
            df = [df]
        src_paths = [d.get("source_path", "") for d in df if isinstance(d, dict) and d.get("source_path")]
        if not src_paths:
            continue
        for k, v in (e.get("params") or {}).items():
            val = v.get("value", "") if isinstance(v, dict) else v
            sval = str(val).strip()
            if not sval or _re.match(r"^[<\[]", sval) or not _re.search(r"\d", sval):
                continue  # 跳过空/占位符/非数值
            # 只查"纯数值测量型"（无中文描述、≤20字符）；含中文/过长的复合描述值无法可靠 grep，跳过
            if _re.search(r"[一-鿿]", sval) or len(sval) > 20:
                continue
            found = False
            for sp in src_paths:
                if sp not in src_cache:
                    p = sp if (os.path.isabs(sp) or sp.startswith("project")) else os.path.join("project/inputs", sp)
                    try:
                        src_cache[sp] = open(p, encoding="utf-8", errors="ignore").read().lower()
                    except OSError:
                        src_cache[sp] = ""
                if sval.lower() in src_cache[sp]:
                    found = True
                    break
            if not found:
                warnings.append(
                    "[INFERENCE] %s param=%s value=%s 未在 cited 源 %s 找到 — 疑似推断/误引, 建议人工复核"
                    % (e.get("temp_id", e.get("req_id", "?")), k, sval[:25], os.path.basename(src_paths[0])))
    return warnings


def _extract_check_brief_alignment(partial_dir, briefs_dir):
    """D(2026-08-11): brief↔partial 域对账——partial 提取了 brief §S2 未预测的域 → BRIEF-DIVERGE（advisory）。"""
    import glob as _g
    import re as _re
    warnings = []
    if not os.path.isdir(briefs_dir):
        return warnings
    partial_domains = {}
    for f in sorted(_g.glob(os.path.join(partial_dir, "partial-extract-*.md"))):
        bid_m = _re.search(r"partial-extract-(\d+)-", os.path.basename(f))
        bid = bid_m.group(1) if bid_m else "?"
        ds = set()
        for e in partial_io.load_partial_entries(f):
            # 锚点线 V2.0：域取 anchor_id 中段（A-01-001 → 01）；兜底旧 fingerprint 前缀
            fp = _entry_anchor(e)
            if _is_safe_anchor(fp):
                continue
            m_aid = re.match(r"^[A-Z]-(\d{2})-\d{3}$", fp)
            if m_aid:
                ds.add(m_aid.group(1))
            elif ":" in fp and fp != "UNANCHORED":
                ds.add(fp.split(":")[1].split("-")[0])
        partial_domains.setdefault(bid, set()).update(ds)
    brief_domains = {}
    for bf in sorted(_g.glob(os.path.join(briefs_dir, "brief-batch-*.md"))):
        bid_m = _re.search(r"brief-batch-(\d+)", os.path.basename(bf))
        bid = bid_m.group(1) if bid_m else "?"
        ds = set()
        try:
            for line in open(bf, encoding="utf-8"):
                # 锚点线 V2.0：brief §S2 类别表行格式 `| F:01 — TSP平台通信通道 | ...`
                # （数字类别 id；兜底旧字母域码格式 F:TSP —）
                m = _re.match(r"\|\s*([FPHMTR]):(\d{2})\s*[—-]", line)
                if m:
                    ds.add(m.group(2))
                else:
                    m2 = _re.match(r"\|\s*([FPHMTR]):([A-Z]+)\s*[—-]", line)
                    if m2:
                        ds.add(m2.group(2))
        except OSError:
            pass
        brief_domains[bid] = ds
    for bid, pds in partial_domains.items():
        bds = brief_domains.get(bid, set())
        extra = pds - bds
        if extra:
            warnings.append(
                "[BRIEF-DIVERGE] batch %s: partial 提取了 %d 个 brief §S2 未预测的域 %s — L1预筛漏 or worker发现新域, 建议复核"
                % (bid, len(extra), sorted(extra)))
    return warnings


def _extract_check_f_nfr_mix(entries, aid_type=None):
    """E(2026-08-11；锚点线 V2.0): F 型条目含性能语义(电压/电流/温度/功耗/功率+数值) →
    F-NFR-REVIEW（advisory）。防 F/P 误配：性能项被错配到 F 锚点。

    aid_type: {anchor_id: type_code}（锚点索引派生；F 类判定数据源）。"""
    import re as _re
    perf_kw = ("电压", "电流", "温度", "功耗", "功率", "容量", "阻抗", "灵敏度", "频段")
    warnings = []
    for e in entries:
        aid = _entry_anchor(e)
        if (aid_type or {}).get(aid) != "F":
            continue
        text = f"{e.get('title', '')} {e.get('description', '')}"
        if any(kw in text for kw in perf_kw) and _re.search(r"\d", text):
            warnings.append(
                "[F-NFR-REVIEW] %s anchor=%s 含性能语义(电压/电流/温度/功耗+数值) — 可能 P/H 型被误配 F, 建议复核"
                % (e.get("temp_id", e.get("req_id", "?")), aid))
    return warnings


def cmd_extract_quality_check(args):
    """Phase 1 extract 优化(2026-08-11; 锚点线 V2.0): A1 域一致性 + B 数值源回查 + D brief对账，全 advisory（只告警不阻断）。"""
    import glob as _g
    config = cfg_mod.load_config(args.config)
    # 锚点全集（anchor_index.json；缺失时降级为空 → 域一致性/F-NFR 检查跳过）
    anchor_universe = {}
    _aidx_q = os.path.join(config["extracted_dir"], "anchor_index.json")
    if os.path.exists(_aidx_q):
        try:
            anchor_universe = json.loads(Path(_aidx_q).read_text(encoding="utf-8")).get("entries", {}) or {}
        except Exception:
            anchor_universe = {}
    _aid_type = {aid: str(_ent.get("type_code", "") or "")
                 for aid, _ent in anchor_universe.items() if isinstance(_ent, dict)}
    partial_dir = os.path.join(config["extracted_dir"], "partial")
    briefs_dir = os.path.join(config["extracted_dir"], "briefs")
    entries = []
    for f in sorted(_g.glob(os.path.join(partial_dir, "partial-extract-*.md"))):
        entries += partial_io.load_partial_entries(f)
    print("=== Extract 质量后置检查（advisory，只告警不阻断）===")
    print("  partial 条目: %d" % len(entries))
    a1 = _extract_check_domain_consistency(entries, anchor_universe)
    b = _extract_check_value_sources(entries)
    d = _extract_check_brief_alignment(partial_dir, briefs_dir)
    ee = _extract_check_f_nfr_mix(entries, _aid_type)
    for w in a1 + b + d + ee:
        print("  " + w)
    print("  小结: SUSPECT-MISEXTRACT=%d | INFERENCE=%d | BRIEF-DIVERGE=%d | F-NFR-REVIEW=%d"
          % (len(a1), len(b), len(d), len(ee)))
    print("[PASS] extract-quality-check 完成（advisory）")
    return 0


def _g5_extract_gate(partial_dir, anchor_index_path):
    """G5 确定性门控（2026-08-12，P1；锚点线 V2.0）：worker LLM 自检不可靠（实测 batch 仍出
    双---/自创锚点），下沉到 pipeline 确定性强制。检查 G5-2 锚点成员 / G5-3 params 格式 /
    G5-4 占位符清零。G5-1 YAML 单文档由 verify_extract_partials 的 safe_load 兜底
    （ComposerError→FAIL）。返回 (issues[], stats{})。membership/numeric_values/placeholder
    违规为 WARNING（不阻塞，供编排器决策 retry/人工）；自创锚点由下游 domain-judge 再分类兜底。
    """
    import yaml as _yg5, re as _rg5, json as _jg5, glob as _gg5
    fp_set = set()
    if anchor_index_path and os.path.exists(anchor_index_path):
        try:
            _fpd = _jg5.load(open(anchor_index_path, 'r', encoding='utf-8'))
            _ents = _fpd.get("entries", {}) if isinstance(_fpd, dict) else {}
            if isinstance(_ents, dict):
                fp_set = set(_ents.keys())
        except Exception:
            pass
    issues, stats = [], {"files": 0, "entries": 0, "membership_violations": 0,
                         "numeric_values": 0, "placeholders": 0}
    _ph = _rg5.compile(r'<[A-Za-z_][A-Za-z0-9_]*>')
    for f in sorted(_gg5.glob(os.path.join(partial_dir, "partial-extract-*.md"))):
        try:
            _d = _yg5.safe_load(open(f, 'r', encoding='utf-8').read())
        except Exception:
            continue  # G5-1 由 verify_extract_partials 报告
        if not isinstance(_d, dict):
            continue
        entries = _d.get("entries", []) or []
        stats["files"] += 1
        stats["entries"] += len(entries)
        _bn = os.path.basename(f)
        for _i, _e in enumerate(entries):
            if not isinstance(_e, dict):
                continue
            _fp = _entry_anchor(_e)
            if not _is_safe_anchor(_fp) and fp_set and _fp not in fp_set:
                issues.append(f"{_bn} entries[{_i}] '{_fp}' 自创锚点（G5-2 非锚点索引成员）")
                stats["membership_violations"] += 1
            _params = _e.get("params", {}) or {}
            if isinstance(_params, dict):
                if "numeric_values" in _params:
                    issues.append(f"{_bn} entries[{_i}] '{_fp}' 含 numeric_values（G5-3 RAW dump）")
                    stats["numeric_values"] += 1
                for _pk, _pv in _params.items():
                    if isinstance(_pv, dict) and _ph.search(str(_pv.get("value", ""))):
                        issues.append(f"{_bn} entries[{_i}] '{_fp}'.params.{_pk} 占位符（G5-4）")
                        stats["placeholders"] += 1
    return issues, stats


def cmd_verify_partials(args):
    import json as _json
    worker_reports = None
    if args.worker_reports and os.path.exists(args.worker_reports):
        with open(args.worker_reports, 'r', encoding='utf-8') as f:
            worker_reports = _json.load(f)

    # S-2 修复：Workflow 返回 {results:[...]} 等 dict 包裹，verifier 期望裸 list。
    # 归一化为 list，避免 'str' object has no attribute 'get'（对 dict 迭代拿到 key 字符串）。
    if isinstance(worker_reports, dict):
        _unwrapped = None
        for _k in ("results", "reports", "blocks", "data", "items"):
            if isinstance(worker_reports.get(_k), list):
                _unwrapped = worker_reports[_k]
                break
        if _unwrapped is not None:
            worker_reports = _unwrapped
        else:
            print(f"[WARN] worker_reports shape unrecognized: dict without known list key, wrapping as single report")
            worker_reports = [worker_reports]

    if args.mode == "extract":
        result = verifier.verify_extract_partials(args.partial_dir, worker_reports)
        print(f"Extract Partials: files={result['stats'].get('files', 0)}, "
              f"entries={result['stats'].get('entries', 0)}, "
              f"unanchored={result['stats'].get('unanchored', 0)}, "
              f"anchored_rate={result['stats'].get('anchored_rate', 0.0):.1%}")
        # R4（2026-09-17）: 锚定率告警档（> UNANCHORED_RATE_WARN，未达 MAX 阻断线）——
        # 与已验收基线 26.2% 同量级，属已知 T-1 遗留，仅提示不阻塞。
        for _w in result.get("warnings", []):
            print(f"\n  [WARN] {_w}")
        if result.get("mismatch_batches"):
            for m in result["mismatch_batches"]:
                print(f"  MISMATCH: {m}")

        # V1.2: F1 batch-coverage 门控 — WARNING 级，不阻塞
        f1_result = _batch_coverage_check(args)
        if f1_result:
            missing = f1_result.get("missing_sources", [])
            extra = f1_result.get("extra_sources", [])
            if missing:
                print(f"\n  [WARN] [F1] {len(missing)} batch-plan source(s) NOT covered by any extract output:")
                for m in missing:
                    print(f"    - batch {m['batch_id']}: {os.path.basename(m['file_path'])}")
                print(f"  → These sources may have ZERO requirement coverage in the final PRD.")
                print(f"  → 建议: 检查对应 Extract Worker 是否被正确派发/参数是否正确。")
                print(f"  → 本检查为 WARNING，不阻塞流程。人工确认后可继续。")
            if extra:
                print(f"\n  [INFO] [F1] {len(extra)} extract output(s) have NO matching batch-plan entry:")
                for e in extra:
                    print(f"    - {os.path.basename(e)}")
            if not missing and not extra:
                print(f"\n  [OK] [F1] batch-coverage: all {f1_result.get('expected_count', 0)} planned sources covered")

        # G5 确定性门控（2026-08-12，P1）：worker 自检不可靠的 pipeline 级兜底
        _aidx_v = os.path.join(os.path.dirname(os.path.normpath(args.partial_dir)), "anchor_index.json")
        _g5_issues, _g5_stats = _g5_extract_gate(args.partial_dir, _aidx_v)
        print(f"\n  [G5] 确定性门控: files={_g5_stats['files']}, entries={_g5_stats['entries']} | "
              f"自创锚点={_g5_stats['membership_violations']}, numeric_values={_g5_stats['numeric_values']}, "
              f"占位符={_g5_stats['placeholders']}")
        if _g5_issues:
            _show = _g5_issues[:15]
            for _gi in _show:
                print(f"    - {_gi}")
            if len(_g5_issues) > len(_show):
                print(f"    ... 及其余 {len(_g5_issues) - len(_show)} 条")
            print(f"  → G5-2/3/4 违规为 WARNING（自创锚点由 domain-judge 兜底再分类）")
    else:
        result = verifier.verify_generate_partials(args.partial_dir, worker_reports)
        print(f"Generate Partials: blocks={result['stats'].get('blocks', 0)}, "
              f"rendered={result['stats'].get('rendered', 0)}")
        if result.get("empty_blocks"):
            for e in result["empty_blocks"]:
                print(f"  EMPTY: {e}")

    status = "[PASS]" if result["passed"] else "[FAIL]"
    print(f"\n{status} P5-1 Independent Verification {'PASSED' if result['passed'] else 'FAILED'}")
    if not result["passed"]:
        for issue in result.get("issues", []):
            print(f"  - {issue}")
        sys.exit(1)


if __name__ == "__main__":
    main()
