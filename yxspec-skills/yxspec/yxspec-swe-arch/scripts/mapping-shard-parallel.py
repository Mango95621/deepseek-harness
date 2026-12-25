#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mapping/shard-parallel run.py —— 前置门禁 + 分片 brief 生成（自包含，仅 stdlib）。

收编两处旧仓判定（原 .claude/scripts/gate_arch.py --gate mapping 与 .agents/skills/
yxspec-swe-arch/scripts/arch_clq_gate.py 的 blocking 判定）：

  --mode entry   前置门禁（旧 gate_arch --gate mapping 反向规则 + Gate Check 三项：① 上游产物存在
                 （SW-SRS 主文档＝裸 spec_id 命名，SI-19）② 无 blocking CLQ ③ 上游审查已通过
                 + 输入存在性）rc=0 放行；rc=2 阻断（stderr 给原因，停步）；rc=1 CLQ 未关闭 blocking。
  --mode shards  生成映射分片 brief（旧 mapping_shard_build.py 语义：SWR-ID 连续区间切分 +
                 catalog 瘦身 + 映射规则摘要 + 用户临场约束注入）rc=13 duty 健康门未过。
  --mode merge   合并片段回 mapping（旧 mapping_shard_merge.py 语义：回填 primary/secondary/
                 rationale + 重复归属/覆盖缺失检测 + proposal 跨片聚类并持久化 _meta.proposals）rc=1 需主会话介入。
  --mode cohesion 协议内聚机械门（mapping-rules §C.6 硬规则）：按 families-file 的协议族关键词
                 识别「协议实现类」SWR（动作词含组包/解包/打包/拆包等，§C.6.1 组包/解包集中律），
                 校验其 primary 落在该族已声明的协议模块
                 （module_catalog[MOD-ID].protocol_owner=true）；同族多个 owner → 违规。
                 rc=14 违规（停步）；无 owner 的族只告警（候选清单 + §C.6.2 fragmentation
                 分散聚合/收归建议 + 已收拢候选 owner 提示），不阻断。
                 只对**单族命中**的行做硬判据：命中 >1 族（跨族标题，如 1002H 透传同含「蓝牙」
                 与「1002h」）或含业务动作词（BIZ_RE）的行 = 归属靠人工裁决，登记 mixed、不阻断。

零 DEFAULT 路径参数（required=True）；魔法值进 config（由 strategy.md 显式传参）。
UTF-8 输出；--json 吐计数（mapping 表项数 / 分片数 / 回填数 / 重复与缺失清单）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path


# ─────────────────────────────────────────────────────────────────────────────
# 工具
# ─────────────────────────────────────────────────────────────────────────────
def _load_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def _norm_layer(layer: str) -> str:
    """归一 layer 键为生成器 LAYERS 契约（基线析出 'HAL/DRV' → 脚本常量 'HAL_DRV'）。

    基线 SW-ARCH 文档把硬件抽象/驱动合并写为 'HAL/DRV'，docgen 生成器 LAYERS 常量用
    'HAL_DRV'；若 module_catalog 原样落盘 'HAL/DRV'，生成器 by_layer['HAL_DRV'] 桶为空 → 20
    模块整节跳过 → C4 FAIL（两轮复现）。此处 mapping 数据源侧归一（上界：strip+upper+分隔符
    统一为下划线并折叠重复），使全链下游（worker brief / contract / docgen）取到契约键；
    生成器机械常量不可改，故只动数据源。已知键型：APP/SRV/HAL_DRV/BSP。
    """
    if not layer:
        return ""
    norm = re.sub(r"[ /\-]+", "_", layer.strip().upper())
    return re.sub(r"_+", "_", norm)


def _emit(payload: dict, as_json: bool) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    if as_json:
        print(json.dumps(payload, ensure_ascii=False))
    return 0


# ─────────────────────────────────────────────────────────────────────────────
# mode=entry —— 前置门禁（旧 gate_arch --gate mapping + arch_clq_gate 收编）
# ─────────────────────────────────────────────────────────────────────────────
CLOSED_CLQ_STATUS = ("answered", "closed", "resolved", "dismissed")


def _current_track() -> str:
    """本次承接轨（mcu/mpu）：优先读 project/runtime/swe-arch/track_current（本命令自有轨标，M33），
    回退 swe-analysis 轨标（上游单源），均缺失（单轨/绿地项目）返回 ""，调用方回退全扫描。"""
    for w in (Path.cwd(), *Path.cwd().parents):
        for rel in ("project/runtime/swe-arch/track_current",
                    "project/runtime/swe-analysis/track_current"):
            tc = w / rel
            if tc.is_file():
                try:
                    t = tc.read_text(encoding="utf-8").strip()
                except OSError:
                    t = ""
                if t:
                    return t
    return ""


def _srs_main_docs(srs_dir: str, pattern: str, exclude_prefixes: str) -> list:
    """SW-SRS 主文档发现——支持两种布局：

    布局 A（单层，SI-19 原口径）：``{srs_dir}/sw-srs-<裸 spec_id>.md``
    布局 B（双轨分目录）：``{srs_dir}/<track>/sw-srs-<spec_id>-<track>.md``

    伴生文件（verify-/tbd-/id-map-/review- 前缀）排除，防「字典序末位」误取报告类产物。
    布局 B 下按 ``track_current`` 收敛到本次承接轨；轨文件缺失或无法判定时回退
    单层 → 递归兜底，保证「零阻塞」语义不被破坏（绿地/单轨项目仍按布局 A 命中）。
    """
    d = Path(srs_dir)
    if not d.is_dir():
        return []
    prefixes = tuple(p.strip() for p in (exclude_prefixes or "").split(",") if p.strip())

    def hit(base: Path) -> list:
        return sorted(p for p in base.glob(pattern) if not p.name.startswith(prefixes))

    track = _current_track()
    if track:
        td = d / track
        if td.is_dir():
            got = hit(td)
            if got:
                return got
    # 布局 A：单层
    got = hit(d)
    if got:
        return got
    # 布局 B 兜底：递归（无 track_current 时不漏）
    return sorted(p for p in d.glob("**/" + pattern) if not p.name.startswith(prefixes))


def _review_verdict(review_glob: str) -> tuple[str, str]:
    """上游审查裁决读取：返回 (最新报告名, verdict 小写)。缺席 → ("", "")。

    按轨分目录布局下，审查报告与被审产物同目录（``{srs_dir}/<track>/review-*.md``）。
    先按 track 收敛路径命中，再回退原始 glob（单层布局）。
    """
    cands = sorted(Path().glob(review_glob)) if review_glob else []
    if not cands:
        track = _current_track()
        if track:
            # 把 glob 的目录段插入 <track>：a/b/review-x-*.md → a/b/<track>/review-x-*.md
            p = Path(review_glob)
            cands = sorted(Path().glob(str(p.parent / track / p.name)))
    if not cands:
        return "", ""
    newest = cands[-1]
    try:
        text = newest.read_text(encoding="utf-8")
    except OSError:
        return newest.name, ""
    m = re.search(r"(?m)^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)", text)
    return newest.name, (m.group(1).strip().lower() if m else "")


def _gate_entry(a) -> int:
    # ① 反向重入守卫：preview 已冻结 → 禁止重跑 mapping（防 --force 摧毁冻结映射）。
    #    解冻需走变更管理能力或显式 --rebuild 授权（此时 preview 已删/未含 confirmed 标记）。
    preview = Path(a.preview)
    if preview.is_file() and "freeze_status: confirmed" in preview.read_text(encoding="utf-8"):
        print("[mapping] BLOCK：preview 已含 freeze_status: confirmed（映射已冻结）；"
              "重跑需 /yxspec:change 或显式 --rebuild 授权，禁止直接重入 mapping", file=sys.stderr)
        return 2
    # ② Gate Check ①：上游产物存在（SW-SRS 主文档，裸 spec_id 命名）。
    srs = _srs_main_docs(a.srs_dir, a.srs_pattern, a.srs_exclude_prefixes)
    if not srs:
        print(f"[mapping] BLOCK：{a.srs_dir}/{a.srs_pattern} 无 SW-SRS 主文档"
              f"（排除 {a.srs_exclude_prefixes} 前缀伴生文件；先执行 swe-analysis）", file=sys.stderr)
        return 2
    # ③ Gate Check ③：上游审查已通过（verdict ∈ 白名单；缺席即阻断——禁跳过阶段审查执行下游）。
    allowed = tuple(v.strip().lower() for v in (a.review_verdicts or "").split(",") if v.strip())
    review_name, verdict = _review_verdict(a.review_glob)
    if not review_name:
        print(f"[mapping] BLOCK：上游审查报告缺失（{a.review_glob}）——"
              "上游 SWE.1 审查通过后才可进入本阶段（Gate Check ③）", file=sys.stderr)
        return 2
    if verdict not in allowed:
        print(f"[mapping] BLOCK：上游审查 {review_name} verdict='{verdict or '未识别'}'"
              f"不在放行集 {list(allowed)}（Gate Check ③）", file=sys.stderr)
        return 2
    clq = Path(a.clq_index)
    if not clq.is_file():
        print(f"[mapping] BLOCK：{clq} 缺失（先执行 clarify）", file=sys.stderr)
        return 2
    # ④ CLQ blocking 判定（旧 arch_clq_gate.py 语义）。
    try:
        data = _load_json(clq)
    except Exception as e:  # noqa: BLE001
        print(f"[mapping] BLOCK：clq_index.json 解析失败：{e}", file=sys.stderr)
        return 2
    blocking_open = [it for it in data.get("items", [])
                     if it.get("severity") == "blocking"
                     and it.get("status") not in CLOSED_CLQ_STATUS]
    if blocking_open:
        print("✗ 以下 CLQ 为 blocking 且未关闭：", file=sys.stderr)
        for it in blocking_open:
            print(f"  - {it.get('clq_id')}: {(it.get('description') or '')[:80]} "
                  f"[status={it.get('status')}]", file=sys.stderr)
        return 1
    return _emit({"ok": True, "mode": "entry", "srs_count": len(srs),
                  "srs_doc": srs[-1].as_posix(),
                  "upstream_review": review_name, "review_verdict": verdict,
                  "clq_blocking_open": 0}, a.json)


# ─────────────────────────────────────────────────────────────────────────────
# mode=shards —— 连续区间分片 brief（旧 mapping_shard_build.py 语义）
# ─────────────────────────────────────────────────────────────────────────────
def _slim_catalog(catalog: dict) -> dict:
    out = {}
    for mid, info in sorted(catalog.items()):
        out[mid] = {
            "name": info.get("name", ""),
            "layer": _norm_layer(info.get("layer", "")),
            "module_action": info.get("module_action", ""),
            "duty": (info.get("duty") or "")[:200],
            "parent_module": info.get("parent_module"),
        }
    return out


def _contiguous_chunks(seq: list, n: int) -> list:
    if n <= 0 or not seq:
        return []
    k, m = divmod(len(seq), n)
    chunks, start = [], 0
    for i in range(n):
        size = k + (1 if i < m else 0)
        if size == 0:
            break
        chunks.append(seq[start:start + size])
        start += size
    return chunks


def _build_shards(a) -> int:
    if a.shards is None or a.duty_threshold is None:
        print("[mapping] 用法错误：--mode shards 需要 --shards 与 --duty-threshold", file=sys.stderr)
        return 2
    payload = _load_json(Path(a.mapping))
    modules = payload.get("modules", {})
    catalog = payload.get("module_catalog", {})
    slim = _slim_catalog(catalog)
    rules = (payload.get("_meta", {}) or {}).get("rules", [])

    n_cat = len(slim)
    n_empty = sum(1 for v in slim.values() if not (v.get("duty") or "").strip())
    duty_stat = f"duty_empty={n_empty}/{n_cat}" if n_cat else "duty_empty=0/0"
    if a.require_duty and n_cat and (n_empty / n_cat) > a.duty_threshold:
        print(f"[mapping] ⚠ duty 健康门未过（{duty_stat}，超阈值 {a.duty_threshold:.0%}）；"
              "catalog duty 大面积为空通常是盘点未拷基线 duty 的回归，先修数据源勿降级主会话。",
              file=sys.stderr)
        return 13

    constraints: list = []
    cp = Path(a.constraints_file) if a.constraints_file else None
    if cp and cp.is_file():
        try:
            loaded = _load_json(cp)
            if isinstance(loaded, list):
                constraints = [str(c) for c in loaded]
        except Exception as e:  # noqa: BLE001
            print(f"[mapping] ⚠ 约束文件解析失败（{e}），跳过约束注入", file=sys.stderr)

    swr_ids = sorted(sid for sid, m in modules.items() if not (m or {}).get("skipped"))
    chunks = _contiguous_chunks(swr_ids, a.shards)
    out_dir = Path(a.spawn_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    for i, chunk in enumerate(chunks):
        brief = {
            "shard_id": f"shard-{i + 1:02d}",
            "swrs": [{"swr_id": sid, "title": (modules.get(sid) or {}).get("title", "")}
                     for sid in chunk],
            "module_catalog": slim,
            "mapping_rules_digest": rules,
        }
        if constraints:
            brief["orchestrator_constraints"] = constraints
        fp = out_dir / f"map-brief-{i + 1:02d}.json"
        fp.write_text(json.dumps(brief, ensure_ascii=False, indent=2), encoding="utf-8")
        written.append({"brief": fp.name, "swr_count": len(chunk)})
    return _emit({"ok": True, "mode": "shards", "swr_total": len(swr_ids),
                  "shard_count": len(written), "shards": written,
                  "constraints": len(constraints), "duty_stat": duty_stat,
                  "spawn_dir": str(out_dir)}, a.json)


# ─────────────────────────────────────────────────────────────────────────────
# mode=merge —— 片段合并回 mapping（旧 mapping_shard_merge.py 语义）
# ─────────────────────────────────────────────────────────────────────────────
def _norm_name(s: str) -> str:
    return (s or "").strip().lower().replace("-", "_").replace(" ", "_")


def _merge_fragments(a) -> int:
    payload = _load_json(Path(a.mapping))
    modules = payload.get("modules", {})
    frag_mappings: dict = {}
    dup_swrs: list = []
    proposals: list = []
    frag_count = 0
    for fp in sorted(Path(a.spawn_dir).glob("map-frag-*.json")):
        try:
            data = _load_json(fp)
        except (json.JSONDecodeError, OSError):
            continue
        frag_count += 1
        for m in data.get("mappings", []):
            sid = m.get("swr_id")
            if not sid:
                continue
            if sid in frag_mappings:
                dup_swrs.append(sid)
            frag_mappings[sid] = {
                "primary": m.get("primary"),
                "secondary": m.get("secondary") or [],
                "rationale": m.get("rationale", ""),
            }
        proposals.extend(data.get("proposals", []) or [])

    filled = 0
    for sid, ent in modules.items():
        if (ent or {}).get("skipped"):
            continue
        if sid in frag_mappings:
            ent["primary"] = frag_mappings[sid]["primary"]
            ent["secondary"] = frag_mappings[sid]["secondary"]
            ent["rationale"] = frag_mappings[sid]["rationale"]
            filled += 1

    expected = {sid for sid, e in modules.items() if not (e or {}).get("skipped")}
    missing = sorted(expected - set(frag_mappings.keys()))

    clusters: dict = {}
    for p in proposals:
        clusters.setdefault(_norm_name(p.get("proposal_name")), []).append(p)
    dup_proposals = {k: v for k, v in clusters.items() if len(v) > 1}

    # SI-21：proposal 聚合结果持久化到 _meta.proposals——裁决者只读 mapping 即可分配 MOD-ID 并回填
    # assigned_mod_id 与对应 SWR.primary，不必回读各分片 fragment。
    meta_proposals = []
    for key, items in clusters.items():
        first = items[0] or {}
        swr_ids = sorted({s for it in items for s in (it.get("swr_ids") or [])})
        src_shards = sorted({str(it.get("shard") or it.get("src_shard") or "")
                             for it in items} - {""})
        meta_proposals.append({
            "name": first.get("proposal_name") or key,
            "layer": first.get("layer"),
            "swr_ids": swr_ids,
            "src_shards": src_shards,
            "duty_hint": first.get("duty_hint") or first.get("duty") or "",
            "assigned_mod_id": None,
        })
    payload.setdefault("_meta", {})["proposals"] = meta_proposals

    out_path = Path(a.mapping)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # 骨架数据源侧归一层键（HAL/DRV → HAL_DRV）：module_catalog 在此确定性写回，归一后全链
    # 下游（worker brief / freeze / contract / docgen）读到契约键；生成器 LAYERS 常量零改动。
    for _info in payload.get("module_catalog", {}).values():
        if isinstance(_info, dict):
            _info["layer"] = _norm_layer(_info.get("layer", ""))
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    if dup_swrs:
        print(f"⚠ 重复归属 SWR {len(dup_swrs)} 个：{dup_swrs[:10]}", file=sys.stderr)
    if missing:
        print(f"⚠ 未覆盖 SWR {len(missing)} 个：{missing[:10]}（回退主会话串行填充 + UF）",
              file=sys.stderr)
    if proposals:
        print(f"ℹ proposal {len(proposals)} 个（跨片聚类后 {len(clusters)} 个唯一候选）→ 已写入 "
              f"{out_path}._meta.proposals，主会话裁决后回填 assigned_mod_id 与对应 SWR.primary",
              file=sys.stderr)
        for name, items in dup_proposals.items():
            print(f"  ⚠ 跨片同名 proposal '{name}' 出现 {len(items)} 次（去重合并）", file=sys.stderr)
    rc = 1 if (dup_swrs or missing) else 0
    payload_out = {"ok": rc == 0, "mode": "merge", "fragments": frag_count,
                   "filled": filled, "expected": len(expected),
                   "duplicate_swrs": dup_swrs[:20], "missing_swrs": missing[:20],
                   "proposals": len(proposals),
                   "duplicate_proposal_names": sorted(dup_proposals)[:10],
                   "out": str(out_path)}
    if a.json:
        print(json.dumps(payload_out, ensure_ascii=False))
    return rc


# ─────────────────────────────────────────────────────────────────────────────
# mode=cohesion —— 协议内聚机械门（mapping-rules §C.6 硬规则）
# ─────────────────────────────────────────────────────────────────────────────
# 通用工程语义（非流程/产品硬编码）：协议实现类 vs 业务编排类
# 动作词只含通用协议词汇（组包/解包/打包/拆包/编解码/帧…），不含任何具体协议名——
# 协议名识别一律走 families-file 关键词表（§C.6 通用性边界）。
CODEC_RE = re.compile(
    r"报文|帧|组帧|解帧|组包|解包|打包|拆包|拼包|封包|编解码|解析|解码|编码|主题|topic|订阅|发布|"
    r"连接|心跳|保活|重连|登录|注册|鉴权|指令字|TLV|位域|透传|校验|协议|接口|QoS|ClientID|Broker|路由|Topic",
    re.IGNORECASE)
BIZ_RE = re.compile(
    r"上报|触发|策略|周期|调度|状态机|联动|判定|补发|去重|频控|处理|响应|管理|存储|持久化",
    re.IGNORECASE)


def _family_hits(title: str, families: dict) -> list[str]:
    t = (title or "").lower()
    hits = []
    for f, spec in families.items():
        if str(f).startswith("_") or not isinstance(spec, dict):
            continue  # 跳过 _schema/_note 等元数据键
        if any(str(k).lower() in t for k in (spec.get("keywords") or [])):
            hits.append(f)
    return hits


def _check_cohesion(a) -> int:
    mp = Path(a.mapping)
    if not mp.is_file():
        print(f"[mapping] BLOCK：{mp} 缺失", file=sys.stderr)
        return 2
    fam_path = Path(a.families_file) if a.families_file else None
    if not fam_path or not fam_path.is_file():
        print(f"[mapping] BLOCK：families-file 缺失（{a.families_file}）", file=sys.stderr)
        return 2
    families = _load_json(fam_path)
    if not isinstance(families, dict) or not families:
        print("[mapping] BLOCK：families-file 结构非法（应为 {family: {keywords: [...]}}）",
              file=sys.stderr)
        return 2

    payload = _load_json(mp)
    mods = payload.get("modules") or {}
    catalog = payload.get("module_catalog") or {}

    # 声明的协议模块归属：protocol_owner=true + protocol_family / protocol_families
    owners: dict[str, list[str]] = {f: [] for f in families
                                    if not str(f).startswith("_") and isinstance(families.get(f), dict)}
    for mid, info in catalog.items():
        if not isinstance(info, dict) or info.get("protocol_owner") is not True:
            continue
        declared = []
        if info.get("protocol_family"):
            declared.append(str(info["protocol_family"]))
        for f in (info.get("protocol_families") or []):
            declared.append(str(f))
        for f in declared:
            owners.setdefault(f, []).append(mid)

    violations: list[dict] = []
    mixed: list[dict] = []
    warnings: list[str] = []
    checked = 0
    # §C.6.2：无 owner 族的 codec primary 分布聚合（family → {module_id: codec SWR 计数}）
    codec_primary_by_family: dict[str, dict[str, int]] = {}
    for sid, e in mods.items():
        if not isinstance(e, dict) or e.get("skipped") or not e.get("primary"):
            continue
        title = str(e.get("title") or "")
        fams = _family_hits(title, families)
        if not fams or not CODEC_RE.search(title):
            continue
        if BIZ_RE.search(title):
            # 协议实现 + 业务编排混合：归属靠人工裁决，机械门只登记不阻断（避免误伤业务编排类）
            mixed.append({"swr": sid, "families": fams, "primary": e["primary"]})
            continue
        if len(fams) > 1:
            # 跨族命中（如「蓝牙数据透传（1002H/1003H/1008H）」同命中 ble 与 intercore）：标题字面
            # 同时指向多个协议族，机械关键词匹配无法定族——归属靠人工裁决，只登记不阻断（单一族
            # 判据才足以机械拦截；防跨族误导伤真单族违规）。
            mixed.append({"swr": sid, "families": fams, "primary": e["primary"]})
            continue
        checked += 1
        prim = e["primary"]
        for fam in fams:
            own = owners.get(fam) or []
            if len(own) > 1:
                violations.append({"swr": sid, "family": fam, "primary": prim,
                                   "reason": f"族 {fam} 声明了多个协议模块 {own}（单一归属被破坏）"})
                continue
            if not own:
                # 无 owner（§C.6.2）：聚合该族 codec primary 分布，供下方 fragmentation/候选裁决
                codec_primary_by_family.setdefault(fam, {})
                codec_primary_by_family[fam][prim] = codec_primary_by_family[fam].get(prim, 0) + 1
                continue
            owner = own[0]
            if prim == owner or (catalog.get(prim, {}) or {}).get("parent_module") == owner:
                continue
            violations.append({"swr": sid, "family": fam, "primary": prim, "owner": owner,
                               "reason": f"协议实现类 SWR 的 primary={prim} 不在协议模块 {owner} 下"})

    # §C.6.2 收拢裁决：无 owner 族按 codec primary 分布分流——分散（≥2 模块）= fragmentation 告警
    # + 收归建议；已收拢（1 模块）= 候选 owner 提示。均为 warning，不阻断（zero-block-policy）。
    fragmentation: list[dict] = []
    cohesion_candidates: list[dict] = []
    for fam, dist in codec_primary_by_family.items():
        if len(dist) >= 2:
            top = sorted(dist.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
            fragmentation.append({
                "family": fam, "modules": sorted(dist),
                "suggestion": f"族 {fam} 组包/解包 primary 分散在 {sorted(dist)}"
                              f"（§C.6.1/C.6.2：协议动作禁跨模块接力）；建议收归唯一模块 {top}"
                              f"（或升格 protocol_owner）后重跑，不阻断"})
        else:
            mid = next(iter(dist))
            cohesion_candidates.append({
                "family": fam, "module": mid,
                "note": "该族 codec primary 已收拢唯一模块（§C.6.2 合规）；rationale 应标 "
                        "codec-cohesion-owner-candidate，由主会话裁决是否升格 protocol_owner"})

    unowned = sorted(f for f, own in owners.items() if not own)
    if unowned:
        warnings.append(f"以下协议族已声明关键词但无 protocol_owner 模块（候选清单，不阻断）：{unowned}")
    for fr in fragmentation:
        warnings.append(fr["suggestion"])
    if cohesion_candidates:
        warnings.append("以下族 codec primary 已收拢唯一模块（§C.6.2 候选 owner，待升格裁决，不阻断）："
                        + str([f"{c['family']}→{c['module']}" for c in cohesion_candidates]))
    if mixed:
        warnings.append(f"待人工裁决 SWR {len(mixed)} 条（协议实现+业务编排混合 或 跨协议族命中，"
                        f"机械门不阻断）：{[m['swr'] for m in mixed][:10]}")

    payload_out = {"ok": not violations, "mode": "cohesion", "checked_codec_swr": checked,
                   "owners": {f: own for f, own in owners.items() if own},
                   "violations": violations[:50], "violation_count": len(violations),
                   "mixed_swr": mixed[:50], "mixed_count": len(mixed),
                   "fragmentation": fragmentation, "fragmentation_count": len(fragmentation),
                   "cohesion_candidates": cohesion_candidates, "warnings": warnings}
    if a.json:
        print(json.dumps(payload_out, ensure_ascii=False))
    if violations:
        print(f"✗ 协议内聚违规 {len(violations)} 条（mapping-rules §C.6）：", file=sys.stderr)
        for v in violations[:10]:
            print(f"  - {v['swr']} primary={v['primary']}（族 {v['family']}）：{v['reason']}",
                  file=sys.stderr)
        return 14
    for w in warnings:
        print(f"⚠ {w}", file=sys.stderr)
    return 0


# ─────────────────────────────────────────────────────────────────────────────
def build_parser():
    p = argparse.ArgumentParser(prog="mapping-run", description=__doc__)
    p.add_argument("--mode", required=True, choices=["entry", "shards", "merge", "cohesion"])
    p.add_argument("--json", action="store_true")
    # 公共
    p.add_argument("--mapping", required=True, help="mod-swr-mapping.json（= {{%%strategy.config.mapping}}）")
    p.add_argument("--spawn-dir", required=True, help="分片 brief/片段目录（= {{%%strategy.config.spawn_dir}}）")
    p.add_argument("--preview", required=True, help="sw-arch-framework-preview.md（重入守卫判据）")
    # entry
    p.add_argument("--srs-dir", required=True, help="SW-SRS 目录（= {{%%strategy.config.srs_root}}）")
    p.add_argument("--srs-pattern", required=True,
                   help="SW-SRS 主文档候选 glob（= {{%%strategy.config.srs_pattern}}；主文档＝裸 spec_id 命名）")
    p.add_argument("--srs-exclude-prefixes", required=True,
                   help="伴生文件前缀，逗号分隔（= {{%%strategy.config.srs_exclude_prefixes}}）")
    p.add_argument("--review-glob", required=True,
                   help="上游审查报告 glob（= {{%%strategy.config.upstream_review_glob}}；Gate Check ③）")
    p.add_argument("--review-verdicts", required=True,
                   help="放行裁决词，逗号分隔（= {{%%strategy.config.upstream_review_verdicts}}）")
    p.add_argument("--clq-index", required=True, help="clq_index.json（= {{%%artifact.clq_index}}）")
    # shards
    # --mode shards 专用：无缺省值（零 DEFAULT），缺参由 _build_shards 报 rc=2（用法错误）
    p.add_argument("--shards", type=int, help="分片数（= {{%%strategy.config.shards}}）")
    p.add_argument("--require-duty", action="store_true",
                   help="启用 duty 健康门（基线存在且含模块时由正文传入）")
    p.add_argument("--duty-threshold", type=float,
                   help="duty 空比例健康阈值（= {{%%strategy.config.require_duty_threshold}}）")
    p.add_argument("--constraints-file", default=None,
                   help="用户临场约束 JSON（可选；缺省 = 无约束注入）")
    # cohesion
    p.add_argument("--families-file", default=None,
                   help="协议族关键词表 JSON（= {{%%strategy.assets.rules}}/protocol-families.json）；"
                        "结构 {family: {keywords: [...]}}")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if args.mode == "entry":
        return _gate_entry(args)
    if args.mode == "shards":
        return _build_shards(args)
    if args.mode == "cohesion":
        return _check_cohesion(args)
    return _merge_fragments(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
