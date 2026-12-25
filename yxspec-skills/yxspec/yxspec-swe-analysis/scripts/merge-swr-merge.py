#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""merge 策略（implement: merge）—— partial SWR 确定性合并 → sw-srs-{spec_id}.md + id-map + tbd 工作面。

迁移自旧 merger.py（旧 Step 8，正试编号分配唯一处）。合并内部子步顺序有严格依赖
（见 scripts/ops/merger.py::merge）：
  1. validate_no_short_form 拒绝短形式 IF-T{seq} 引用（跨域命名冲突）
  2. 加载全部 partial（按 config 域顺序）+ 剥 §SUMMARY + 按 ``### {temp_id}`` 切 SWR 块
  3. RES/PERF/SAF → FUN 历史类别迁移
  4. strip_category_dividers 清残留类别小标题
  5. 分配正式编号 {SPEC_ID}-SWR-{CAT}-{SEQ:4}（类别内 (shard_index, temp_seq)）
  6. 全局 temp_id → formal_id 改写（长键优先防前缀冲突）+ L1~L6 链接规范化
  7. 接口依赖规范化 → 关联需求注入 → protocol_anchors 补引 → SWR 引用 linkify
     （顺序约束：接口依赖规范化必须在关联需求注入之前，二者必须在正式编号分配之后）
  8. §4 FUN / §5 IF 两章 × N 域子节组装 + RTM + 统计
  9. 产出主文档 + id-map-{裸 spec_id}.json + tbd-{裸 spec_id}.md + not-implemented-{裸 spec_id}.md
     （文件名一律用裸 spec_id——源 SI-19 统一口径，见 ops/merger.py::sibling_stem）

维护模式（旧 pipeline.py extract-tbd / apply-tbd 子命令；非流程内动作、不立步）：
  `--mode extract-tbd --config <config> --output <主文档> [--tbd <工作面>] [--update-srs]`
    反向抽取既有主文档的 TBD 条目并 (重)渲染独立工作面；
  `--mode apply-tbd --tbd <工作面> --output <主文档>`
    把工作面中 status=resolved 的行按「最终字段内容」整行回写主文档字段。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS（residual_temp_ids == 0）；1 = FAIL（partial 缺失 / 短形式 / 残留临时编号）。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS))

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def run_tbd_workbench(args) -> int:
    """维护模式：TBD 澄清工作面（旧 pipeline.py extract-tbd / apply-tbd 子命令）。

    非流程内动作（人工在两次运行之间按需调用），故不立步；产物仍是 merge 步的四件之一。
    """
    result: dict = {"ok": False, "stats": {}, "issues": []}
    tbd_workbench = _load("tbd_workbench")
    if args.mode == "extract-tbd":
        if not args.config or not args.output:
            result["issues"].append("--mode extract-tbd 需要 --config 与 --output（SW-SRS 主文档路径）")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 1
        try:
            res = tbd_workbench.extract_tbd(Path(args.config), Path(args.output),
                                            out=Path(args.tbd) if args.tbd else None,
                                            update_srs=args.update_srs)
        except (OSError, ValueError) as exc:
            result["issues"].append(f"extract-tbd 失败: {exc}")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 1
        result["stats"] = res
        result["ok"] = True
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    # --mode apply-tbd
    if not args.tbd or not args.output:
        result["issues"].append("--mode apply-tbd 需要 --tbd 与 --output（SW-SRS 主文档路径）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    res = tbd_workbench.apply_tbd(Path(args.tbd), Path(args.output))
    result["issues"] = list(res.get("errors") or [])
    result["stats"] = {k: v for k, v in res.items() if k != "errors"}
    result["ok"] = res.get("pass", False)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis merge（旧 merge 子命令；维护模式 extract-tbd / apply-tbd）")
    ap.add_argument("--mode", choices=("merge", "extract-tbd", "apply-tbd"), default="merge",
                    help="默认 merge（流程内）；extract-tbd/apply-tbd = TBD 澄清工作面（维护模式）")
    ap.add_argument("--config", help="swe-swr-config.yaml 路径（= io.inputs.config；merge / extract-tbd 必填）")
    ap.add_argument("--prd-index", help="prd_index.json 路径（= io.inputs.prd_index；--mode merge 必填）")
    ap.add_argument("--partial-dir", help="partial 目录（= io.inputs.partial_dir，含 swe-swr-partial-*.md；--mode merge 必填）")
    ap.add_argument("--out", help="SW-SRS 主文档输出路径（= io.outputs.srs；--mode merge 必填）")
    ap.add_argument("--output", help="既有 SW-SRS 主文档路径（--mode extract-tbd / apply-tbd 必填，就地改写）")
    ap.add_argument("--tbd", help="TBD 工作面文件（--mode apply-tbd 必填；--mode extract-tbd 为可选输出路径）")
    ap.add_argument("--update-srs", action="store_true",
                    help="extract-tbd：同时把主文档 §7 收薄为指针（与 merge 后格式一致）")
    args = ap.parse_args()

    if args.mode in ("extract-tbd", "apply-tbd"):
        return run_tbd_workbench(args)

    missing_args = [k for k in ("config", "prd_index", "partial_dir", "out") if not getattr(args, k)]
    if missing_args:
        print(json.dumps({"ok": False, "stats": {}, "issues": [
            "--mode merge 缺少必填参数: " + ", ".join("--" + k.replace("_", "-") for k in missing_args)]},
            ensure_ascii=False, indent=2))
        return 1

    result: dict = {"ok": False, "stats": {}, "issues": []}
    try:
        cfg = swr_io.load_config(Path(args.config))
    except (OSError, ValueError) as exc:
        result["issues"].append(f"config 装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    if not (cfg.get("domains") or []):
        result["issues"].append("config 无 domains——无 partial 可合并")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    partial_dir = Path(args.partial_dir)
    missing = [d["id"] for d in cfg["domains"]
               if not (partial_dir / f"swe-swr-partial-{d['id']}.md").exists()]
    if missing:
        result["issues"].append(f"partial 缺失 {len(missing)} 个域: {missing[:5]}（worker-spawn 步产物）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    merger = _load("merger")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        summary = merger.merge(spec_id=cfg["spec_id"], partial_dir=partial_dir, config=cfg,
                               prd_index_path=args.prd_index, output_path=out)
    except (ValueError, FileNotFoundError, json.JSONDecodeError) as exc:
        result["issues"].append(f"merge 失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    result["stats"] = {k: v for k, v in summary.items()
                       if k in ("output", "id_map", "tbd_output", "tbd_count", "swr_total",
                                "by_cat", "residual_temp_ids", "prd_id_pattern",
                                "reclassified_res_to_fun", "protocol_anchor_links_injected",
                                "cross_refs_auto_inlined", "swr_not_implemented")}
    if summary["residual_temp_ids"] > 0:
        result["issues"].append(
            f"residual_temp_ids={summary['residual_temp_ids']} —— id_map 不完整，"
            "grep -E '^### [Dd]' 检查 partial 中非标准临时编号")
    result["ok"] = not result["issues"]
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
