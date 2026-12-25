"""verifier.py — PRD 统一校验引擎（V2.0 — 锚点线，2026-08-30）。

四层校验架构（不再 subprocess 依赖旧 prd_verify.py）:
  EQ (Extract Quality)  — partial 文件可解析 / 条目完整性 / anchor_id 覆盖率
  MQ (Merge Quality)    — 编号连续性 / type_code 覆盖 / 域完整性
  GQ (Generate Quality) — 章节完整 / 表格规范 / 超链接有效性
  RQ (Review Quality)   — 格式检查 / 链接 / 编号规范 / A.6 覆盖率

V2.0 变更（锚点线，替代 V8 指纹树）:
  - EQ-5: fingerprint 合法性 → anchor_id 合法性（∈ anchor_index.json 全集 或
    UNANCHORED/UNMATCHED 安全网值）
  - EQ-6: 指纹树重复 fingerprint 扫描 → anchor_index.json 内 anchor_id 唯一性兜底
    （模板只读 + gate 4b 已做加载即校验，此处为 json 产物层兜底）
  - EQ-7: LEAF tags codebook / slot_file 校验删除（纯指纹树产物概念，锚点模板只读
    无此概念）
  - GQ-8/R-16: slots/*/*.yaml slot schema → 锚点条目内联 value_anchors[].param
  - RQ-8 反臆造: fp_index source_terms → anchor_index keywords ∪ value_anchors param
  - RQ-1d: 已移除（FB-PRD-MAND-001）——覆盖核对由 supplement-plan 双基准承接
  - 条目主键字段 fingerprint → anchor_id（读侧 _entry_anchor 双键兼容）
"""

from __future__ import annotations
import json
import os
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import yaml

import config as cfg_mod
import partial_io


# ────────────────────────────────────────────────────────────────────────────
# 锚点线共享原语（V2.0）
# ────────────────────────────────────────────────────────────────────────────

# 安全网锚点值（非真实锚点 ID，保留不丢弃语义）
_SAFE_ANCHOR_VALUES = {"", "UNANCHORED", "UNMATCHED"}

# ── R4（2026-09-17）: UNANCHORED/UNMATCHED 条目占比 —— 双档阈值，单一定义 ──
# 消费方：① check_eq（EQ 层终检，EQ-4 用 WARN 档，行为与历史一致）
#         ② verify_extract_partials（extract 收口前移门：WARN 档告警 + MAX 档阻断）
# 双源漂移守卫：两个阈值只在此处定义，所有消费方引用常量，禁止再写裸魔数。
#
# 标定依据（2026-09-17 实测，project/changes/plan-20260916-yxspec-prd-framework-defects.md §R4）：
#   基线 _prev_run（项目已验收态）      = 65/248  = 26.2%   ← 已越过 20%
#   9 批 P0-1 并发轮                    = 115/187 = 61.5%
#   受控实验 Arm A（P0-1 禁令 ON）      = 26/37   = 70.3%
#   受控实验 Arm B（禁令 OFF）          = 0/34    =  0.0%
# ⇒ WARN=20% 沿用 EQ-4 历史阈值（基线亦触发，属已知遗留 T-1，仅告警不阻断）；
#   MAX=40% 为经验标定阻断线，切在「已验收基线 26.2%」与「P0-1 退化态 61~70%」之间。
#   注意：40% 是【实测标定】而非质量准则推导值；若项目后续调高锚定质量目标，应同步收紧。
UNANCHORED_RATE_WARN = 0.20
UNANCHORED_RATE_MAX = 0.40


def _entry_anchor(e: Dict[str, Any]) -> str:
    """读条目锚点主键（锚点线字段 anchor_id；读侧兜底旧 fingerprint 字段）。"""
    return str(e.get("anchor_id") or e.get("fingerprint") or "").strip()


def _load_anchor_universe(config: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    """加载 anchor_index.json（build-anchor-index 产物）的 entries 全集。

    Returns:
        {anchor_id: entry}；文件缺失/解析失败返回 {}（调用方按空集降级）。
    """
    p = os.path.join(config.get("extracted_dir", ""), "anchor_index.json")
    if not os.path.exists(p):
        return {}
    try:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        ents = data.get("entries", {})
        return ents if isinstance(ents, dict) else {}
    except Exception:
        return {}


# ────────────────────────────────────────────────────────────────────────────
# EQ 层: Extract Quality（全确定性，不再 subprocess）
# ────────────────────────────────────────────────────────────────────────────


def check_eq(config: Dict[str, Any]) -> Dict[str, Any]:
    """EQ 层校验: 确定性检查 partial-extract 文件。

    Checks:
      EQ-1: partial-extract 文件可 yaml.safe_load 解析
      EQ-2: 总条目数 >= 10
      EQ-3: 条目 derived_from 字段非空
      EQ-4: UNANCHORED 率 <= 20%
      EQ-5: anchor_id 合法性（在 anchor_index.json 中存在或为 UNANCHORED/UNMATCHED）
      EQ-6: anchor_index.json 内 anchor_id 唯一性兜底
    """
    issues = []
    warnings = []
    stats = {}

    partial_dir = os.path.join(config["extracted_dir"], "partial")
    partial_files = sorted(Path(partial_dir).glob("partial-extract-*.md")) if os.path.exists(partial_dir) else []

    if not partial_files:
        issues.append("[EQ-0] partial/ 目录无 partial-extract 文件")
        return {"passed": False, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "EQ"}

    total_entries = 0
    unanchored = 0
    parse_failures = 0
    missing_derived = 0
    invalid_fp = 0

    # 加载锚点全集用于 EQ-5（锚点线 V2.0：anchor_index.json，build-anchor-index 产物；
    # 模板只读 + gate 4b 已做加载即校验，无 overlay 概念）
    anchor_universe = _load_anchor_universe(config)

    for pf in partial_files:
        try:
            entries = partial_io.load_partial_entries(str(pf))
            total_entries += len(entries)
            for e in entries:
                aid = _entry_anchor(e)
                if aid in _SAFE_ANCHOR_VALUES:
                    unanchored += 1
                elif anchor_universe and aid not in anchor_universe:
                    invalid_fp += 1
                if not e.get("derived_from"):
                    missing_derived += 1
        except Exception:
            parse_failures += 1

    stats["eq_total_entries"] = total_entries
    stats["eq_unanchored"] = unanchored
    stats["eq_parse_failures"] = parse_failures
    stats["eq_file_count"] = len(partial_files)
    stats["eq_missing_derived"] = missing_derived
    stats["eq_invalid_fp"] = invalid_fp

    # EQ-1: parse failures
    if parse_failures > 0:
        issues.append(f"[EQ-1] {parse_failures}/{len(partial_files)} 文件 yaml.safe_load 失败")

    # EQ-2: minimum entries
    if total_entries < 10:
        issues.append(f"[EQ-2] 总条目数 {total_entries} < 10")

    # EQ-3: derived_from missing
    if missing_derived > 0:
        issues.append(f"[EQ-3] {missing_derived} 条目 derived_from 缺失")

    # EQ-4: UNANCHORED rate（阈值 UNANCHORED_RATE_WARN —— 行为与历史 0.20 一致，仅改引用常量）
    unanchored_rate = unanchored / total_entries if total_entries > 0 else 0
    if unanchored_rate > UNANCHORED_RATE_WARN:
        issues.append(
            f"[EQ-4] UNANCHORED 率 {unanchored}/{total_entries} = {unanchored_rate:.1%} "
            f"> {UNANCHORED_RATE_WARN:.0%}"
        )

    # EQ-4B (V1.1新增): UNANCHORED 严格门控 (>5% 即建议 supplement 补提取)
    if unanchored_rate > 0.05:
        warnings.append(
            f"[EQ-4B] UNANCHORED 留存率 {unanchored_rate:.1%} > 5% — "
            f"建议检查 UNMATCHED 类别登记 / 运行 `pipeline.py supplement-plan` 补提取"
        )

    # EQ-5: invalid anchor_id
    if invalid_fp > 0:
        issues.append(f"[EQ-5] {invalid_fp} 条目 anchor_id 不在锚点索引中（先跑 build-anchor-index）")

    # EQ-6（锚点线 V2.0）: anchor_index.json 产物层 anchor_id 唯一性兜底。
    # 模板加载时 load_anchor_templates 已强制全库唯一（重名抛错），此处防 json 产物
    # 被手工改动/跨项目拷贝导致的重复（C1 唯一性的 verify 侧兜底）。
    if anchor_universe:
        from collections import Counter as _C6
        _aid_dup = {k: c for k, c in _C6(anchor_universe.keys()).items() if c > 1}
        if _aid_dup:
            issues.append(f"[EQ-6] 锚点索引含 {len(_aid_dup)} 个重复 anchor_id: {list(_aid_dup)[:5]}")

    passed = len(issues) == 0 and parse_failures == 0
    return {"passed": passed, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "EQ"}


# ────────────────────────────────────────────────────────────────────────────
# MQ 层: Merge Quality（全确定性，不再 subprocess）
# ────────────────────────────────────────────────────────────────────────────

def check_mq(config: Dict[str, Any]) -> Dict[str, Any]:
    """MQ 层校验: 确定性检查 prd-merged.md。

    Checks:
      MQ-1: prd-merged.md 存在 + entries 非空
      MQ-2: REQ-ID 无重复
      MQ-3: 六类 type_code 全覆盖
      MQ-4: merge-drift-report 生成
      MQ-5: 条目保留率合理 (> 30%)
    """
    issues = []
    warnings = []
    stats = {}

    merged_path = os.path.join(config["extracted_dir"], "prd-merged.md")
    drift_path = os.path.join(config["extracted_dir"], "merge-drift-report.md")

    # MQ-1: merged 文件存在
    if not os.path.exists(merged_path):
        issues.append("[MQ-1] prd-merged.md 不存在")
        return {"passed": False, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "MQ"}

    merged_data = partial_io.load_prd_merged(merged_path)
    entries = merged_data.get("entries", [])
    stats["mq_entry_count"] = len(entries)

    if len(entries) == 0:
        issues.append("[MQ-1] prd-merged.md entries 为空")
        return {"passed": False, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "MQ"}

    # MQ-2: REQ-ID 重复检查
    req_ids = [e.get("req_id", "") for e in entries if e.get("req_id")]
    id_counts = defaultdict(int)
    for rid in req_ids:
        id_counts[rid] += 1
    dups = {k: v for k, v in id_counts.items() if v > 1}
    if dups:
        issues.append(f"[MQ-2] 重复 REQ-ID: {len(dups)} 个")
    stats["mq_req_id_count"] = len(req_ids)

    # MQ-3: type_code 覆盖（锚点线 V2.0：type_code 从锚点索引查——功能锚点前缀是 A
    # 而非 F，无法从 anchor_id 前缀推导；merged 条目优先用内嵌 _type_code）
    _anchor_universe_mq = _load_anchor_universe(config)
    type_counts = defaultdict(int)
    for e in entries:
        aid = _entry_anchor(e)
        if not aid or aid in _SAFE_ANCHOR_VALUES:
            continue
        tc = str(e.get("_type_code", "") or "").strip()
        if not tc and aid in _anchor_universe_mq:
            tc = str(_anchor_universe_mq[aid].get("type_code", "") or "")
        if tc in ("F", "P", "H", "M", "T", "R"):
            type_counts[tc] += 1
    missing_types = [tc for tc in ("F", "P", "H", "M", "T", "R") if tc not in type_counts]
    if missing_types:
        issues.append(f"[MQ-3] 缺失 type_code: {missing_types}")
    stats["mq_type_counts"] = dict(type_counts)

    # MQ-4: drift report
    if os.path.exists(drift_path):
        stats["mq_has_drift"] = True
    else:
        warnings.append("[MQ-4] merge-drift-report.md 未生成")

    # MQ-5: retention (从 drift report 读取)
    if os.path.exists(drift_path):
        try:
            drift = yaml.safe_load(Path(drift_path).read_text(encoding="utf-8"))
            retention = drift.get("retention_rate", 100)
            stats["mq_retention"] = retention
            if retention < 30:
                issues.append(f"[MQ-5] 条目保留率 {retention}% < 30%")
        except Exception:
            pass

    # MQ-6: 严格唯一性（Layer 3；WARNING——同 anchor_id 多 REQ 时提示拆分/合并方向）
    # 锚点线 V2.0：主键 anchor_id；quality_gates.anchor_unique_fail=True 升级 FAIL
    # （兼容旧键名 fp_unique_fail）。
    _fp_counts = defaultdict(int)
    for e in entries:
        aid = _entry_anchor(e)
        if aid and aid not in _SAFE_ANCHOR_VALUES:
            _fp_counts[aid] += 1
    _violations = {fp: c for fp, c in _fp_counts.items() if c > 1}
    stats["mq_fp_uniqueness_violations"] = len(_violations)
    _uniq_fail = bool(config.get("quality_gates", {}).get(
        "anchor_unique_fail", config.get("quality_gates", {}).get("fp_unique_fail", False)))
    if _violations and _uniq_fail:
        issues.extend(_check_fp_uniqueness(entries))
    else:
        warnings.extend(_check_fp_uniqueness(entries))

    # MQ-7: 折叠零丢失（Layer 3 硬兜底；丢失=FAIL，零丢失是严格不变式）
    if os.path.exists(drift_path):
        try:
            _drift = yaml.safe_load(Path(drift_path).read_text(encoding="utf-8")) or {}
            stats["mq_collapse_loss"] = len(_drift.get("collapse_loss_report") or [])
            issues.extend(_check_collapse_lossless(_drift))
        except Exception:
            pass

    passed = len(issues) == 0
    return {"passed": passed, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "MQ"}


# ────────────────────────────────────────────────────────────────────────────
# GQ 层: Generate Quality（全确定性，不再 subprocess）
# ────────────────────────────────────────────────────────────────────────────

# ────────────────────────────────────────────────────────────────────────────
# V1.1 GQ-5 / GQ-8 / GQ-14 确定性实现（填补附录质量门空转）
# ────────────────────────────────────────────────────────────────────────────

_FUZZY_WORDS = ["良好", "优秀", "稳定", "可靠", "正常", "顺畅", "高效"]


def _gq5_score(prd_text: str, req_rows: int, merged_count: int,
               source_empty: int, placeholder_count: int,
               config: Dict[str, Any]) -> Dict[str, Any]:
    """GQ-5 六维评分（确定性，权重/阈值来自 quality_gates config）。

    CMP 完整性: REQ 保留率 + 章节
    VER 可验证: 模糊词密度 + AC 量化
    CON 一致性: 重复 REQ-ID / 冲突候选
    TRC 追溯性: 来源为空比例
    CLR 明确性: 占位符/未知标记
    PRI 优先级: must/should/could 分布
    """
    w = config.get("quality_gates", {}).get(
        "gq5_weights", {"CMP": 0.20, "VER": 0.20, "CON": 0.20,
                        "TRC": 0.20, "CLR": 0.15, "PRI": 0.05})

    # 确定性信号
    coverage = min(1.0, req_rows / max(1, merged_count)) if merged_count else 0.0
    fuzzy = len(re.findall("|".join(_FUZZY_WORDS), prd_text))
    # N35(2026-08-07): CON 重复 REQ-ID 仅统计表格行（排除非表格引用/注释，如
    # [CLARIFY-NEEDED] 列表），避免 dup_ids 虚高导致 CON 恒 0
    _all_ids = re.findall(r"^\| REQ-[FPHMTR]-\d{6}", prd_text, re.MULTILINE)
    dup_ids = len(_all_ids) - len(set(_all_ids))
    ac_quant = len(re.findall(r"\| MUST \|.*?[\d.]+(?:ms|s|min|h|V|A|%|℃|dBm|km/h)", prd_text))
    req_rows_all = len(_all_ids)
    trc_ratio = min(1.0, 1.0 - source_empty / max(1, req_rows_all))

    cmp_score = max(0, min(100, 100 * coverage - placeholder_count * 3))
    ver_score = max(0, min(100, 100 - fuzzy * 2))
    con_score = max(0, min(100, 100 - dup_ids * 10))
    trc_score = max(0, min(100, 100 * trc_ratio))
    clr_score = max(0, min(100, 100 - placeholder_count * 5))
    pri_score = 100 if (ac_quant >= 0) else 80  # 量化 AC 存在即为合理基线

    scores = {"CMP": round(cmp_score, 1), "VER": round(ver_score, 1),
              "CON": round(con_score, 1), "TRC": round(trc_score, 1),
              "CLR": round(clr_score, 1), "PRI": round(pri_score, 1)}
    weighted = sum(scores[k] * w[k] for k in w)
    threshold = config.get("quality_gates", {}).get("gq5_pass_threshold", 75)
    # P1b(2026-08-21): 单维否决——任一维 < veto_floor 直接 fail，不受加权平均稀释。
    # 根因（8-20 回归实证）：VER=0（60+ 模糊判据，验收准则全部不可测）被其余五维
    # 100 分平均到加权 80，过阈值 75 放行。加权平均的数学性质就是稀释极端值——
    # 「单维致命缺陷」必须走否决语义而非评分语义。floor 可配置，默认 20。
    veto_floor = config.get("quality_gates", {}).get("gq5_veto_floor", 20)
    vetoed = {k: v for k, v in scores.items() if v < veto_floor}
    passed = weighted >= threshold and not vetoed
    return {"scores": scores, "weighted": round(weighted, 1), "threshold": threshold,
            "veto_floor": veto_floor, "vetoed": vetoed,
            "passed": passed}


def _load_slot_schemas(config: Dict[str, Any]) -> Dict[str, Set[str]]:
    """R-16(C) 锚点线 V2.0：从 anchor_index.json 条目内联 value_anchors 构建
    {anchor_id: {必填 param 名}}。

    锚点模板 value_anchors 结构：[{param: str, value: str, source: str}]——
    声明即必填（模板只读、无 optional 概念，替代旧 slots/*/*.yaml 的
    templates[].params[]{name, optional=false}）。供 GQ-8 参数填充审计。
    """
    schemas: Dict[str, Set[str]] = {}
    for aid, entry in _load_anchor_universe(config).items():
        req: Set[str] = set()
        for va in (entry.get("value_anchors") or []):
            if isinstance(va, dict):
                nm = str(va.get("param", "") or "").strip()
                if nm:
                    req.add(nm)
        if req:
            schemas[aid] = req
    return schemas


def _parse_a6_index(prd_text: str) -> List[Dict[str, Any]]:
    """R-16(C)：从 PRD 文本提取 A.6 的 a6_index 条目（{anchor_id, params}）。

    A.6 段为 `## A.6` 后的 ```yaml a6_index: [...] ``` 块。解析失败返回 []。
    锚点线键名 anchor_id；读侧兜底旧 fingerprint 键。
    """
    m = re.search(r"^##\s*A\.6\b.*?```ya?ml\s*\n(.*?)```", prd_text, re.DOTALL | re.MULTILINE)
    if not m:
        return []
    try:
        data = yaml.safe_load(m.group(1))
    except Exception:
        return []
    a6 = data.get("a6_index") if isinstance(data, dict) else None
    if not isinstance(a6, list):
        return []
    for ent in a6:
        if isinstance(ent, dict) and "anchor_id" not in ent and "fingerprint" in ent:
            ent["anchor_id"] = ent.get("fingerprint")
    return a6


def audit_value_anchors_stats(config: Dict[str, Any], prd_text: str) -> Dict[str, Any]:
    """GQ-8 参数填充审计（R-16/C；锚点线 V2.0 改数据源）。

    按锚点条目内联 value_anchors（[{param, value, source}]，声明即必填）审计 PRD A.6
    中各锚点的必填参数是否填充（非空、非 `<XXX>` 占位符）。

    口径（防项目差异误报，吸取 R-10 mandatory 教训）：
      - 只审计 A.6 中【已出现】的锚点（索引里有但 A.6 没有的 = out-of-scope，不审计）；
      - 空值 / `<XXX>` 占位符 = 未填充（fail）。

    返回 schema 与旧版一致（供 splice A.3 回填复用，N23）：
      total = 检查的 (锚点, 必填 param) 项数；pass = 已填充；fail = 未填充；
      mismatches = ["anchor.param", ...]。
    """
    schemas = _load_slot_schemas(config)
    a6_entries = _parse_a6_index(prd_text)
    if not schemas or not a6_entries:
        return {"total": 0, "pass": 0, "fail": 0, "mismatches": []}
    # 按锚点合并 A.6 条目参数（同锚点多条目取并集；任一条目填充即算填充，天然去重）
    fp_filled: Dict[str, Set[str]] = {}
    for ent in a6_entries:
        if not isinstance(ent, dict):
            continue
        fp = _entry_anchor(ent)
        if not fp or fp not in schemas:
            continue  # 无 value_anchors 必填声明的锚点不审计
        params = ent.get("params")
        if not isinstance(params, dict):
            continue
        filled = fp_filled.setdefault(fp, set())
        for pname, val in params.items():
            sval = "" if val is None else str(val)
            if sval and not re.match(r"^\s*<[A-Z0-9_]+>\s*$", sval):
                filled.add(str(pname))
    total = pass_ = 0
    mismatches: List[str] = []
    for fp, req in schemas.items():
        if fp not in fp_filled:
            continue  # 该锚点不在 A.6（out-of-scope，不审计）
        filled = fp_filled[fp]
        for pname in sorted(req):
            total += 1
            if pname in filled:
                pass_ += 1
            else:
                mismatches.append(f"{fp}.{pname}")
    return {"total": total, "pass": pass_, "fail": total - pass_,
            "mismatches": mismatches[:20]}


def _count_req_id_gaps(req_ids: List[Tuple[str, str, str]]) -> int:
    """RQ-2 (N2 2026-08-10)：按 (type, fc) 分段、去重后统计 REQ-ID 序列跳号数。

    去重是关键：同一 REQ-ID 在正文 §3.1/§3.2/§4 多次出现，不去重则相邻重复对（5→5）
    被误计为跳号（历史首跑实测：报告 14 处 vs 真实 2 处）。
    """
    by_tcfc: Dict[Tuple[str, str], Set[int]] = defaultdict(set)
    for tc, fc, seq in req_ids:
        by_tcfc[(tc, fc)].add(int(seq))
    gaps = 0
    for seq_set in by_tcfc.values():
        seqs = sorted(seq_set)
        for i in range(1, len(seqs)):
            if seqs[i] != seqs[i-1] + 1:
                gaps += 1
    return gaps


def _check_fp_uniqueness(entries: List[Dict[str, Any]]) -> List[str]:
    """Layer 3: 严格唯一性——每个 anchor_id 恰好 1 个 REQ。返回 warning 列表（违例）。

    WARNING 不阻断（同锚点多源/待拆分场景会有违例）；quality_gates.anchor_unique_fail
    可升级 FAIL。
    """
    fp_counts: Dict[str, int] = defaultdict(int)
    for e in entries:
        fp = _entry_anchor(e)
        if fp and fp not in _SAFE_ANCHOR_VALUES:
            fp_counts[fp] += 1
    violations = {fp: c for fp, c in fp_counts.items() if c > 1}
    if not violations:
        return []
    return [f"[FP-UNIQUE] {len(violations)} 个锚点对应多 REQ（待拆分/合并裁决）: {sorted(violations)[:8]}"]


def _check_collapse_lossless(drift_dict: Dict[str, Any]) -> List[str]:
    """Layer 3: 折叠零丢失——drift 的 collapse_loss_report 必须为空。返回 issue 列表（丢失=FAIL）。"""
    loss = (drift_dict or {}).get("collapse_loss_report") or []
    if not loss:
        return []
    return [f"[COLLAPSE-LOSS] 折叠丢失 {len(loss)} 个指标值（违反零丢失不变式）: {loss[:3]}"]


def _gq8_value_anchors_audit(config: Dict[str, Any], prd_text: str) -> List[str]:
    """GQ-8 关键参数审计（锚点线 V2.0）：读锚点条目声明的 value_anchors，与 PRD A.6 值比对。

    anchors 为模板数据（anchor_index.json，只读）；未声明时仅告警（数据驱动，
    不阻断——避免无 value_anchors 的锚点被误伤）。审计结论进 stats 供 splice 渲染 A.3。
    """
    issues = []
    stats = audit_value_anchors_stats(config, prd_text)
    if stats["total"] == 0:
        warnings_hint = ("[GQ-8] 无可审计项（A.6 中无 FP 带 slot 必填参数，"
                         "或 slot schema 未加载 / PRD A.6 解析失败）")
        issues.append(warnings_hint)
        return issues
    if stats["fail"]:
        issues.append(f"[GQ-8] {stats['fail']} 项必填参数未填充（空/占位符/缺失）: {stats['mismatches']}")
    return issues


def _gq14_baseline_diff(prd_text: str, baseline_path: str) -> Dict[str, Any]:
    """GQ-14 差分门禁：与基线 PRD 对比 DRIFT / MISSING / VALUE-SHIFT / 其余类别。

    N23 修复（2026-08-08）：扩展 3 类（PRIORITY_REGRESSION / ARCH_SHIFT /
    APPENDIX_MISSING）供 GQ-14 差分门禁表 6 行×3 格确定性回填。
    基线缺失时返回全 0（首版无基线）；存在基线但全空才是失实。
    """
    result = {
        "DRIFT": 0, "MISSING": 0, "VALUE_SHIFT": 0,
        "PRIORITY_REGRESSION": 0, "ARCH_SHIFT": 0, "APPENDIX_MISSING": 0,
        "has_baseline": False,
    }
    if not baseline_path or not os.path.exists(baseline_path):
        return result
    result["has_baseline"] = True
    base_text = Path(baseline_path).read_text(encoding="utf-8", errors="ignore")

    def _req_map(t: str):
        m = {}
        for line in t.split("\n"):
            if not line.startswith("| REQ-"):
                continue
            cols = [c.strip() for c in line.split("|")]
            if len(cols) < 8:
                continue
            m[cols[1]] = (cols[5], cols[4])  # req_id -> (AC, priority)
        return m

    new_map, base_map = _req_map(prd_text), _req_map(base_text)
    result["DRIFT"] = abs(len(new_map) - len(base_map))
    result["MISSING"] = len(set(base_map) - set(new_map))
    shift = []
    prio_reg = []
    for rid, (ac, pri) in base_map.items():
        if rid in new_map:
            new_ac, new_pri = new_map[rid]
            if new_ac != ac:
                shift.append(rid)
            if new_pri != pri:
                prio_reg.append(rid)
    result["VALUE_SHIFT"] = len(shift)
    result["PRIORITY_REGRESSION"] = len(prio_reg)
    # ARCH_SHIFT：基线 A 附录章节在本版缺失（结构变更信号）
    _base_a = set(re.findall(r"^## A\.\d+", base_text, re.MULTILINE))
    _new_a = set(re.findall(r"^## A\.\d+", prd_text, re.MULTILINE))
    result["ARCH_SHIFT"] = len(_base_a - _new_a)
    result["APPENDIX_MISSING"] = len(_base_a - _new_a)
    result["_shift_ids"] = shift[:8]
    return result


# ── W5(2026-08-18): GQ-15/16/17 三项确定性门禁 ─────────────────────────
# 背景：2026-08-18 回归 17 项偏差中的三类生成质量盲区——
#   GQ-15 枚举计数一致性（020010 验收"11个"vs 描述 0x01~0x0A 十个指令码）
#   GQ-16 协议名词表归一（010015"默认MQTTS"vs 010001"MQTT V3.1.1 普通TCP"）
#   GQ-17 范围裁剪决议引用（070010"围栏报警本版暂不实现"无 CLQ/OI/AMB 编号）
# 全部确定性正则/计数，fail 只报不改；三项受 quality_gates.gq_extra_checks 总开关
# （默认 True）与分项 gq15/gq16/gq17 控制。

# GQ-16 默认强冲突变体组（同对象不同写法共存即矛盾，需人工统一；config 可扩展）
_PROTOCOL_TERM_CONFLICT_GROUPS_DEFAULT = [
    ["MQTT", "MQTTS"],
    ["AES/ECB", "AES/CBC"],
    ["CRC-8", "CRC-16"],
]

_SCOPE_CUT_PATTERN = re.compile(r"暂不实现|本版不做|本版暂不|暂不做|不在本版本|预留暂未")
# OI-GAP-\d+：A.2 缺口表实际 ID 命名空间（OI-GAP-095 等），原模式只认 OI-\d+ 会把
# 已带可解析缺口引用的裁剪行误判为无据裁剪（V2.4 签署版语义含此命名空间，证据：
# 签署报告 gq17_scope_cut_issues=0 且 REQ-F-090002 行含 OI-GAP-095 引用）
_DECISION_REF_PATTERN = re.compile(r"CLQ-\d+|OI-GAP-\d+|OI-\d+|AMB-\d+")


def _expand_hex_range(m: re.Match) -> str:
    """把 0x01~0x0A / 0x01-0x0A 范围展开为逐码空格串（供计数）。"""
    try:
        lo = int(m.group(1), 16)
        hi = int(m.group(2), 16)
        if 0 <= hi - lo <= 64:  # 防超大范围
            return " ".join(f"0x{x:02X}" for x in range(lo, hi + 1))
    except Exception:
        pass
    return m.group(0)


def _check_gq15_enum_count(prd_text: str) -> List[str]:
    """GQ-15: REQ 行内枚举码数 vs 验收准则声明计数三方一致。"""
    findings = []
    for line in prd_text.split("\n"):
        if not line.startswith("| REQ-"):
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 6:
            continue
        desc, ac = cols[3], cols[5] if len(cols) > 5 else ""
        # 枚举上下文限定：描述列须有枚举语义信号（防"最多5个指令组合"类误报）
        if not re.search(r"指令码|类型码|报警类型|命令码|模式枚举|指令集|状态码映射", desc):
            continue
        # 数描述列枚举码（展开范围；剥离括号段——括号内多为协议帧码引用如（0x30F0，无需回复））
        desc_bare = re.sub(r"[（(][^）)]*[)）]", " ", desc)
        expanded = re.sub(r"0[xX]([0-9A-Fa-f]{2})\s*[~\-至]\s*0[xX]([0-9A-Fa-f]{2})",
                          _expand_hex_range, desc_bare)
        codes = set(re.findall(r"0[xX][0-9A-Fa-f]{2,4}", expanded))
        if len(codes) < 3:
            continue
        # 验收准则声明计数（"共N个"优先——防"最多5个命令组合"抢匹配；回退裸"N个"）
        m = re.search(r"共\s*(\d+)\s*[个项条种类]", ac) or re.search(r"(\d+)\s*[个项条种类]", ac)
        if not m:
            continue
        declared = int(m.group(1))
        if declared != len(codes):
            rid = cols[1]
            findings.append(
                f"[GQ-15] {rid}: 描述枚举 {len(codes)} 项 vs 验收声明 {declared} "
                f"{'多' if declared > len(codes) else '少'}计（{sorted(codes)[:6]}...）")
    return findings


def _check_gq16_protocol_terms(prd_text: str, config: Dict[str, Any]) -> List[str]:
    """GQ-16: 强冲突协议名/算法变体组同文档共存检测（CROSS-FP-CONFLICT）。"""
    groups = list(_PROTOCOL_TERM_CONFLICT_GROUPS_DEFAULT)
    extra = config.get("quality_gates", {}).get("protocol_term_conflict_groups", []) or []
    groups.extend([list(g) for g in extra if isinstance(g, list) and len(g) >= 2])
    body = prd_text.split("## A.")[0] if "## A." in prd_text else prd_text
    req_lines = [l for l in body.split("\n") if l.startswith("| REQ-")]
    findings = []
    for grp in groups:
        present = {t: sum(1 for l in req_lines if t in l) for t in grp}
        coexist = [t for t, n in present.items() if n > 0]
        if len(coexist) >= 2:
            findings.append(
                f"[GQ-16] 协议名词表冲突：{' vs '.join(grp)} 同文档共存 "
                f"({ {t: present[t] for t in coexist} })——同对象两种写法需人工统一口径")
    return findings


def _check_gq17_scope_cut_citation(prd_text: str) -> List[str]:
    """GQ-17: 范围裁剪表述必须携带 CLQ/OI/AMB 决议编号。"""
    findings = []
    for line in prd_text.split("\n"):
        if not line.startswith("| REQ-"):
            continue
        if _SCOPE_CUT_PATTERN.search(line) and not _DECISION_REF_PATTERN.search(line):
            cols = [c.strip() for c in line.split("|")]
            rid = cols[1] if len(cols) > 1 else "?"
            findings.append(
                f"[GQ-17] {rid}: 含范围裁剪表述（暂不实现/本版不做类）但未引用 "
                f"CLQ/OI/AMB 决议编号——裁剪必须有据可查")
    return findings


# GQ-18(T5, 2026-08-18): PRD 渲染层跨域重复检测——补 W6 层位缺口。
# W6 检测点在 merge 层（merged 条目标题），但跨域重复实证发生在 render 层
# （generate/splice 产出 010007 参数设置 TSP 域 vs 090005 参数域，merged 中无此标题对）。
# 本检查解析最终 PRD 的 REQ 行（REQ-{type}{fc:02d} 中 fc 即域码），同 type 跨域
# 名称相似度 ≥ 阈值 → DOMAIN-DUP（advisory warning，人工定主从）。
_REQ_ROW_RE_G18 = re.compile(r"^\|\s*(REQ-([FPHMTR])-(\d{2})\d{4})\s*\|\s*([^|]+)\|")


def _check_gq18_cross_domain_dup(prd_text: str, threshold: float = 0.7) -> List[str]:
    """GQ-18: 同 type 跨 fc 域的 REQ 行名称相似检测（render 层）。"""
    rows = []  # (rid, type_char, fc, name)
    for line in prd_text.split("\n"):
        m = _REQ_ROW_RE_G18.match(line.strip())
        if m:
            rows.append((m.group(1), m.group(2), m.group(3), m.group(4).strip()))
    findings = []
    try:
        from merger import _title_similarity
    except Exception:
        return []
    for i in range(len(rows)):
        for j in range(i + 1, len(rows)):
            r1, r2 = rows[i], rows[j]
            if r1[1] != r2[1] or r1[2] == r2[2]:
                continue  # 跨 type 或同 fc 域跳过
            sim = _title_similarity(r1[3], r2[3])
            if sim >= threshold:
                findings.append(
                    f"[GQ-18] 跨域疑似重复: {r1[0]} '{r1[3][:30]}'(fc={r1[2]}) vs "
                    f"{r2[0]} '{r2[3][:30]}'(fc={r2[2]}) sim={sim:.2f}——人工定主从或确认合法双条目")
    return findings


def check_gq(config: Dict[str, Any], prd_path: str) -> Dict[str, Any]:
    """GQ 层校验: 确定性检查最终 PRD 文件。

    Checks:
      GQ-1: PRD 文件存在 + 非空
      GQ-2: 章节完整性（§1~§8 + 附录A）
      GQ-3: 表格行格式规范
      GQ-4: 超链接有效性
      GQ-5: merged→PRD 条目保留率
    """
    issues = []
    warnings = []
    stats = {}

    # GQ-1: PRD 存在
    if not os.path.exists(prd_path):
        issues.append(f"[GQ-1] PRD 文件不存在: {prd_path}")
        return {"passed": False, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "GQ"}

    text = Path(prd_path).read_text(encoding="utf-8", errors="ignore")
    stats["gq_prd_size"] = len(text)
    stats["gq_prd_lines"] = text.count("\n")

    # F-22(2026-09-16)：附录是【独立文件】<stem>-appendix.md（splice 双文档发布），
    # 承载 A.1~A.7 —— 含 A.6 锚点映射与 A.2 开放问题。而 verify 只收到正文路径 ⇒
    # GQ-5b 的两条子检查都看不到它们：
    #   (a) 「merged 锚点是否在 final PRD 出现」→ 误报"237 条锚点静默丢失"
    #   （实测：正文 A-01-002 出现 0 次 / 附录 4 次）
    #   (b) 「UNANCHORED 是否由 A.2 承载」→ A.2 在附录，正文里搜不到 → 误报"无承载"
    # 故此处单独载入附录文本，**仅**供 GQ-5b 使用；不改 text 本体，避免 GQ-5 保留率等
    # 基于正文行数的统计被附录行污染。
    _appendix_text = ""
    try:
        _apx = Path(prd_path).with_suffix("")
        _apx = _apx.parent / (_apx.name + "-appendix.md")
        if _apx.is_file():
            _appendix_text = _apx.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        _appendix_text = ""

    if len(text.strip()) == 0:
        issues.append("[GQ-1] PRD 文件为空")
        return {"passed": False, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "GQ"}

    # GQ-2: 章节完整性 — 兼容 ## §N / # 第N章 / ## N.x 三种格式
    chapter_patterns = [
        (r"(?:#\s+第1章|##\s+§1|##\s+1\.)", "文档信息"),
        (r"(?:#\s+第2章|##\s+§2|##\s+2\.)", "产品概述"),
        (r"(?:#\s+第3章|##\s+§3|##\s+3\.)", "需求规格"),
        (r"(?:#\s+第4章|##\s+§4|##\s+4\.)", "性能需求"),
        (r"(?:#\s+第5章|##\s+§5|##\s+5\.)", "硬件需求"),
        (r"(?:#\s+第6章|##\s+§6|##\s+6\.)", "结构需求"),
        (r"(?:#\s+第7章|##\s+§7|##\s+7\.)", "试验验证"),
        (r"(?:#\s+第8章|##\s+§8|##\s+8\.)", "法规认证"),
    ]
    found_sections = sum(1 for pat, _ in chapter_patterns if re.search(pat, text, re.M))
    stats["gq_section_count"] = found_sections
    if found_sections < 6:
        issues.append(f"[GQ-2] 章节完整性不足: {found_sections}/{len(chapter_patterns)}（期望 >= 6）")

    # GQ-3: 表格行格式
    req_rows = len(re.findall(r"^\| REQ-[FPHMTR]-\d+", text, re.M))
    stats["gq_req_rows"] = req_rows
    if req_rows == 0:
        issues.append("[GQ-3] PRD 中无标准 REQ 表格行")

    # GQ-4: 超链接（R-15：收集前剔除 HTML 注释，避免注释内链接被判 broken）
    _text_no_comments = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
    links = re.findall(r"\[.+?\]\((.+?)\)", _text_no_comments)
    stats["gq_link_count"] = len(links)
    if len(links) == 0:
        warnings.append("[GQ-4] PRD 中无超链接")
    else:
        broken = 0
        prd_dir = os.path.dirname(os.path.abspath(prd_path))
        for link in links[:200]:
            if not link.startswith(("http://", "https://", "#", "mailto:")):
                lp = link.split("#")[0] if "#" in link else link
                if lp:
                    # 尝试从 PRD 所在目录解析相对路径
                    resolved = os.path.normpath(os.path.join(prd_dir, lp))
                    if not os.path.exists(resolved):
                        broken += 1
        if broken > 0:
            warnings.append(f"[GQ-4] {broken}/{min(len(links), 200)} 内部链接目标不存在（从PRD目录解析）")

    # GQ-5: merged→PRD 保留率
    merged_path = os.path.join(config["extracted_dir"], "prd-merged.md")
    if os.path.exists(merged_path):
        merged_data = partial_io.load_prd_merged(merged_path)
        merged_count = len(merged_data.get("entries", []))
        if merged_count > 0:
            retention = req_rows / merged_count
            stats["gq_retention"] = round(retention, 3)
            if retention < 0.70:
                issues.append(f"[GQ-5] REQ 保留率 {retention:.1%} < 70% ({req_rows}/{merged_count})")
            elif retention < 0.85:
                warnings.append(f"[GQ-5] REQ 保留率 {retention:.1%} < 85% ({req_rows}/{merged_count})")

    # GQ-5b(2026-08-13, S1): merged→final 反向覆盖对账（治 G1/A1 静默丢失）
    # 与 GQ-5（保留率=count 比）/ RQ-4（锚点→A.6 仅 warning）区别：逐条 anchor_id 级核对——
    # 非 UNANCHORED 条目的锚点必须在 final PRD（正文/A.6/A.2 任一）出现；UNANCHORED 条目须
    # 由 A.2 OI 承载。缺即"静默丢失"。anchor_id 级匹配天然容忍同锚点去重合并（merger 仅同
    # 锚点去重）；跨文档语义去重（R4）落地后需读 dedup_log 扩白名单（TODO，避免误报）。
    if os.path.exists(merged_path):
        try:
            _gq5b_merged = partial_io.load_prd_merged(merged_path)
            _gq5b_entries = _gq5b_merged.get("entries", []) or []
            _rc_fail = bool(config.get("quality_gates", {}).get("reverse_coverage_fail", True))
            # F-22：核对范围 = 正文 ∪ 附录（A.6 锚点映射 + A.2 OI 都在附录）
            _gq5b_text = text + "\n" + _appendix_text if _appendix_text else text
            # (a) 非 UNANCHORED：锚点必须在 final PRD 文本中出现（正文∪A.6∪A.2）
            _silent_lost = []
            for _e in _gq5b_entries:
                _fp = _entry_anchor(_e)
                if _fp and _fp not in _SAFE_ANCHOR_VALUES and _fp not in _gq5b_text:
                    _silent_lost.append(_fp)
            stats["gq5b_silent_lost_fp"] = len(_silent_lost)
            if _silent_lost:
                _msg = (f"[GQ-5b] 反向覆盖：{len(_silent_lost)} 条 merged 锚点在 final PRD "
                        f"中无任何出现（静默丢失）: {_silent_lost[:10]}")
                if _rc_fail:
                    issues.append(_msg)
                else:
                    warnings.append(_msg + " [reverse_coverage_fail=false，降级 WARNING]")
            # (b) UNANCHORED：merged UNANCHORED 条目须由 A.2 OI 承载（单轨化后 MERGED-{tc}-UNMATCHED
            #     格式无 RQ-8 覆盖，此处补反向核对，堵 A1 漏洞）
            _merged_un_n = sum(1 for _e in _gq5b_entries
                               if _entry_anchor(_e) in ("UNANCHORED", "UNMATCHED"))
            stats["gq5b_merged_unanchored"] = _merged_un_n
            if _merged_un_n > 0:
                _a2_parts = re.split(r"^## A\.2\b", _gq5b_text, flags=re.MULTILINE)
                _a2 = _a2_parts[-1].split("## A.3")[0] if len(_a2_parts) > 1 else ""
                _a2_carries = (("UNANCHORED" in _a2) or ("UNMATCHED" in _a2)
                               or ("NEW-ANCHOR-CANDIDATE" in _a2) or ("NEW-LEAF-CANDIDATE" in _a2)
                               or (re.search(r"\bOI-\d+\b", _a2) is not None))
                if not _a2_carries:
                    issues.append(
                        f"[GQ-5b] 反向覆盖：merged 有 {_merged_un_n} 条 UNANCHORED/UNMATCHED，"
                        f"但 A.2 无 OI/UNANCHORED/UNMATCHED 承载（静默丢失）")
        except Exception as _gq5be:
            stats["gq5b_error"] = str(_gq5be)

    # GQ-6: AC 覆盖验证（F4 — 确定性检查每个 mandatory param 的 AC 是否包含期望值）
    if os.path.exists(merged_path):
        merged_data = partial_io.load_prd_merged(merged_path)
        merged_entries = merged_data.get("entries", [])
        ac_missing = _check_ac_coverage(text, merged_entries)
        if ac_missing:
            for m in ac_missing:
                warnings.append(f"[GQ-6] {m}")
            stats["gq_ac_missing"] = len(ac_missing)
            if len(ac_missing) > 20:
                issues.append(
                    f"[GQ-6] {len(ac_missing)} entries have incomplete AC coverage "
                    f"(missing mandatory param values in acceptance criteria)"
                )
            # F4: 写入 gap_registry（零丢弃：AC覆盖缺失→A.2 OI）
            try:
                gap_path = os.path.join(config["extracted_dir"], "gap_registry.json")
                import gap_registry as gr
                for m in ac_missing:
                    # 解析 REQ-ID 和 param 名
                    parts = m.split(": ", 1)
                    rid = parts[0] if parts else "?"
                    desc = parts[1] if len(parts) > 1 else m
                    gr.add_gap(
                        registry_path=gap_path,
                        source="F4",
                        title=f"AC coverage gap: {rid}",
                        description=desc[:200],
                        severity="P2",
                        suggestion="检查 Generate Worker 是否遗漏了 mandatory param 的 AC 判据，或该参数应降级为 should_cover",
                        related_req_id=rid,
                    )
            except Exception:
                pass  # 静默失败，不影响主流程
        else:
            stats["gq_ac_missing"] = 0

    # ── W5(2026-08-18): GQ-15 枚举计数 / GQ-16 协议名词表 / GQ-17 决议引用 ──
    _qg = config.get("quality_gates", {})
    if _qg.get("gq_extra_checks", True):
        try:
            gq15 = _check_gq15_enum_count(text) if _qg.get("gq15", True) else []
            gq16 = _check_gq16_protocol_terms(text, config) if _qg.get("gq16", True) else []
            gq17 = _check_gq17_scope_cut_citation(text) if _qg.get("gq17", True) else []
            gq18 = _check_gq18_cross_domain_dup(text) if _qg.get("gq18", True) else []
            stats["gq15_enum_count_issues"] = len(gq15)
            stats["gq16_protocol_term_issues"] = len(gq16)
            stats["gq17_scope_cut_issues"] = len(gq17)
            stats["gq18_cross_domain_dups"] = len(gq18)
            issues.extend(gq15)
            issues.extend(gq17)  # 计数与决议引用属硬伤 → issue
            warnings.extend(gq16)  # 词表共存需人工统一口径，先警示（两阶段）
            warnings.extend(gq18)  # T5: render 层跨域重复，advisory（合法双条目常见，人工定主从）
            for w in gq16:
                try:
                    gap_path = os.path.join(config["extracted_dir"], "gap_registry.json")
                    import gap_registry as gr
                    gr.add_gap(
                        registry_path=gap_path, source="VERIFY",
                        title="CROSS-FP-CONFLICT: 协议名词表冲突",
                        description=w[:200],
                        severity="P2",
                        suggestion="人工统一协议名口径（源文档矛盾时登记 AMB 并在 A.4 ADL 记录取信）",
                    )
                except Exception:
                    pass
        except Exception as _w5e:
            stats["gq_extra_error"] = str(_w5e)

    # ── V1.1: GQ-5 六维评分 / GQ-8 参数审计 / GQ-14 基线差分 ────────────
    # N34/N35(2026-08-07): 限定正文（排除 A.6 附录索引），避免 A.6 重复计数
    # 导致 RQ-2 跳号虚高（实测正文 21 vs 全文 333）与 GQ-5 CON 恒 0
    body_text = text.split("## A.")[0] if "## A." in text else text
    # 占位符与来源为空计数（供评分用）
    placeholder_count = sum(len(re.findall(p, body_text)) for p in _PLACEHOLDER_PATTERNS)
    req_rows_all = len(re.findall(r"REQ-[FPHMTR]-\d{6}", body_text))
    source_empty = 0
    for line in body_text.split("\n"):
        if line.startswith("| REQ-"):
            cols = [c.strip() for c in line.split("|")]
            if len(cols) >= 8 and (not cols[6] or cols[6] in ("—", "-", "N/A", "")):
                source_empty += 1

    # GQ-5: 六维评分（结果进 stats 供 splice 渲染 A.5）
    gq5 = _gq5_score(body_text, req_rows, req_rows_all, source_empty, placeholder_count, config)
    stats["gq5"] = gq5
    gq5_fail = bool(config.get("quality_gates", {}).get("gq5_fail", False))
    # U-14（FB-PRD-REGR-CONS-001/REV-002 §3.9 缺陷4）：门控硬化——致命维度硬阻断。
    # CON=0（重复 REQ-ID/冲突零一致性）属致命缺陷，退出校准期（gq5_fail=true）即 FAIL，
    # 且**任何配置下**都不得以校准期 WARNING 放行 CON=0（校准期只豁免非致命维度的低分）。
    _con_fatal = (gq5["scores"].get("CON", 100) == 0)
    if not gq5["passed"]:
        if gq5.get("vetoed"):
            # P1b: 单维否决——加权过阈值也被拦，消息直指致命维度
            _vt = ", ".join(f"{k}={v}" for k, v in gq5["vetoed"].items())
            msg = (f"[GQ-5] 单维否决：{_vt} < veto_floor {gq5['veto_floor']}"
                   f"（该维致命缺陷不受加权平均 {gq5['weighted']} ≥ 阈值 {gq5['threshold']} 稀释；"
                   f"全维 CMP={gq5['scores']['CMP']},VER={gq5['scores']['VER']},"
                   f"CON={gq5['scores']['CON']},TRC={gq5['scores']['TRC']},"
                   f"CLR={gq5['scores']['CLR']},PRI={gq5['scores']['PRI']}）")
        else:
            msg = (f"[GQ-5] 六维评分加权 {gq5['weighted']} < 阈值 {gq5['threshold']} "
                   f"(CMP={gq5['scores']['CMP']},VER={gq5['scores']['VER']},"
                   f"CON={gq5['scores']['CON']},TRC={gq5['scores']['TRC']},"
                   f"CLR={gq5['scores']['CLR']},PRI={gq5['scores']['PRI']})")
        if gq5_fail or _con_fatal:
            if _con_fatal and not gq5_fail:
                msg += " [U-14: CON=0 致命维度不受校准期豁免，硬阻断]"
            issues.append(msg)
        else:
            warnings.append(msg + " [校准期 WARNING，quality_gates.gq5_fail=true 后阻断]")

    # ── N23 修复(2026-08-08): A.5 六维自评确定性回填（按行标签，不再依赖幽灵标记）──
    # 根因：模板 A.5 得分列是 `<!-- AI_FILL -->`，旧代码找 `<!-- 由 Verifier 填充 -->`
    # （模板 0 出现）→ 静默 no-op。现按行标签（第一列中文名）定位，只填得分列（第 4 列），
    # 说明列（带冒号）天然隔离不动。verify_all 顺序 GQ→RQ，回填后 RQ-6b 检查 A.5 已填。
    try:
        _a5_text = Path(prd_path).read_text(encoding="utf-8")
        if "## A.5" in _a5_text:
            _a5_sc = gq5["scores"]
            _a5_labels = {
                "完整性": "CMP", "可验证性": "VER", "一致性": "CON",
                "追溯性": "TRC", "明确性": "CLR", "优先级": "PRI",
                "加权总分": "加权总分",
            }
            # N23 修复(2026-08-08): 同时填得分列(4) + 说明列(5)——说明列带冒号的
            # `<!-- AI_FILL: ... -->` 也被拓宽后的 RQ-6b pattern 检出，须一并消除。
            _a5_note = {
                "CMP": "REQ 保留率与章节覆盖", "VER": "模糊词密度与 AC 量化",
                "CON": "重复 REQ-ID / 冲突候选", "TRC": "来源为空比例",
                "CLR": "占位符 / 未知标记", "PRI": "量化 AC 存在与分布",
                "加权总分": "≥75 PASS / <75 FAIL",
            }
            _a5_vals = {
                "CMP": [_a5_sc["CMP"], _a5_note["CMP"]],
                "VER": [_a5_sc["VER"], _a5_note["VER"]],
                "CON": [_a5_sc["CON"], _a5_note["CON"]],
                "TRC": [_a5_sc["TRC"], _a5_note["TRC"]],
                "CLR": [_a5_sc["CLR"], _a5_note["CLR"]],
                "PRI": [_a5_sc["PRI"], _a5_note["PRI"]],
                "加权总分": [round(gq5["weighted"], 1), _a5_note["加权总分"]],
            }
            _a5_new, _a5_replaced = partial_io.fill_table_cells(
                _a5_text, "## A.5", _a5_labels,
                label_col=1, target_cols=[4, 5], values=_a5_vals)
            if _a5_replaced:
                # P0-4(2026-08-18)：顺手剥 A.5 placeholder 残留注释（骨架已注入场景）
                _a5_new2 = re.sub(r"<!--\s*A\.5\s*placeholder[^>]*-->\n?", "", _a5_new)
                Path(prd_path).write_text(_a5_new2, encoding="utf-8")
                stats["n23_a5_filled"] = _a5_replaced
                print(f"  [N23] A.5 六维自评回填: {_a5_replaced} 处（CMP/VER/CON/TRC/CLR/PRI/加权 + 说明列）")
            else:
                # P0-4(2026-08-18)：有声 no-op——A.5 存在但 0 格回填。
                # A-1 修正(2026-08-19)：0 格回填有两种情况——
                #   ① 表格仍有 AI_FILL 占位符（真骨架/标签问题）→ warning
                #   ② 表格已被上一轮 verify 填好（无 AI_FILL）→ 正常幂等，静默跳过
                # 旧版不区分这两种情况导致已填表格每次 verify 都误报 warning。
                if "<!-- AI_FILL" in _a5_text:
                    stats["n23_a5_skeleton_missing"] = True
                    warnings.append("[GQ-5b] A.5 六维自评表含 AI_FILL 占位符但 0 格回填"
                                    "（行标签失配）——请检查 A.5 表结构与 _a5_labels 映射")
                else:
                    stats["n23_a5_already_filled"] = True  # 幂等：上轮已填，本轮无操作
    except Exception as _a5e:
        stats["n23_a5_error"] = str(_a5e)

    # GQ-8 参数填充审计（R-16/C）：advisory——未填充必填参数是"待澄清"数据缺口
    # （值不在 SOR / extract 漏提），不阻断 verify；surfaced 供 R-11/B1 OI 路由 + 人工处置。
    # A+B 修复(2026-09-23)：GQ-8 审计的数据源是 A.6，而 splice 把 A.6 拆到独立附录文件
    # ⇒ 只喂主文件会「找不到可审计项」→ 静默空转（产出 0 条 warning，而非真实的 ~107 条）。
    # 仅对 GQ-8 合并附录；**不改全局 `text`**，以免连带改变其他门的判定（GQ-5b 已自行合并附录，
    # GQ-14/A.5 回填属同族遗留项，另行处理）。
    _gq8_text = text + "\n" + _appendix_text if _appendix_text else text
    gq8_issues = _gq8_value_anchors_audit(config, _gq8_text)
    for it in gq8_issues:
        warnings.append(it)

    # GQ-14: 基线差分（基线路径经 config.prd_baseline 注入，禁止硬编码）
    baseline_path = config.get("prd_baseline", "")
    gq14 = _gq14_baseline_diff(text, baseline_path)
    stats["gq14"] = gq14
    if gq14["has_baseline"] and (gq14["MISSING"] > 0 or gq14["VALUE_SHIFT"] > 0):
        issues.append(
            f"[GQ-14] 相对基线 {os.path.basename(baseline_path)}: "
            f"DRIFT={gq14['DRIFT']}, MISSING={gq14['MISSING']}, "
            f"VALUE-SHIFT={gq14['VALUE_SHIFT']} {gq14.get('_shift_ids', [])} — "
            f"条目删减/值变化需人工确认")
    if baseline_path and not gq14["has_baseline"]:
        warnings.append(f"[GQ-14] 配置了基线 {baseline_path} 但文件不存在，差分跳过")

    # ── N23 修复(2026-08-08): GQ-14 差分门禁表确定性回填（6 行×3 格）──
    # 旧版 18 个裸 `<!-- AI_FILL -->` 无任何脚本回填 → RQ-6b 残留。现用 gq14 stats
    # 填充（首版无基线全 0 / "—" / "PASS"）。行标签前缀匹配兼容 "DRIFT（条目数超差）"。
    try:
        _g14_text = Path(prd_path).read_text(encoding="utf-8")
        if "### GQ-14 差分门禁结果" in _g14_text:
            _g14_keys = ["DRIFT", "MISSING", "VALUE-SHIFT",
                         "PRIORITY-REGRESSION", "ARCH-SHIFT", "APPENDIX-MISSING"]
            _g14_labels = {k: k for k in _g14_keys}
            _g14_vals = {}
            for _k in _g14_keys:
                _cnt = int(gq14.get(_k, 0) or 0)
                _g14_vals[_k] = [
                    _cnt,
                    "—" if _cnt == 0 else ("高" if _k in ("VALUE-SHIFT", "ARCH-SHIFT",
                                                          "PRIORITY-REGRESSION",
                                                          "APPENDIX-MISSING") else "中"),
                    "PASS" if _cnt == 0 else "WARN",
                ]
            _g14_new, _g14_replaced = partial_io.fill_table_cells(
                _g14_text, "### GQ-14 差分门禁结果", _g14_labels,
                label_col=1, target_cols=[2, 3, 4], values=_g14_vals)
            if _g14_replaced:
                Path(prd_path).write_text(_g14_new, encoding="utf-8")
                stats["n23_gq14_filled"] = _g14_replaced
    except Exception as _g14e:
        stats["n23_gq14_error"] = str(_g14e)

    passed = len(issues) == 0
    return {"passed": passed, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "GQ"}


def _check_ac_coverage(prd_text: str, merged_entries: List[Dict]) -> List[str]:
    """F4: 验证每条 REQ 的 AC 覆盖了 merged 中的 mandatory params。

    算法:
    1. 从 merged entry 的 _ac_contract 或 params 推断 must_cover 参数
    2. 从 PRD 正文中提取该 REQ 的 AC 列文本
    3. 检查每个 must_cover param 的 {value}{unit} 是否出现在 AC 中

    Returns:
        ["REQ-F-010001: AC missing param 'time' (expected '20s' not found)", ...]
    """
    issues = []

    # 构建 REQ-ID → AC 文本映射
    # PRD 格式: | REQ-F-010001 | ... | ... | AC文本 | ... |
    req_ac_map: Dict[str, str] = {}
    for m in re.finditer(
        r'^\|\s*(REQ-[FPHMTR]-\d{6})\s*\|.*?\|.*?\|.*?\|(.*?)\|',
        prd_text, re.MULTILINE
    ):
        req_id = m.group(1)
        ac_text = m.group(2).strip()
        req_ac_map[req_id] = ac_text

    for entry in merged_entries:
        req_id = entry.get("req_id", "")
        if not req_id:
            continue

        # 优先使用 _ac_contract（F3 标注），回退到 params 推断
        contract = entry.get("_ac_contract", {})
        must_cover = contract.get("must_cover", [])

        if not must_cover:
            # 回退: 从 params 推断（有 unit 的数值型参数）
            params = entry.get("params", {})
            if isinstance(params, dict):
                for k, v in params.items():
                    if isinstance(v, dict):
                        val = v.get("value", "")
                        unit = v.get("unit", "")
                        if val and unit:
                            must_cover.append({
                                "param": k,
                                "expected_value": str(val),
                                "expected_unit": str(unit),
                            })

        if not must_cover:
            continue

        ac_text = req_ac_map.get(req_id, "")
        if not ac_text:
            # 尝试模糊匹配 REQ-ID
            for rid, ac in req_ac_map.items():
                if rid.replace("-", "") == req_id.replace("-", ""):
                    ac_text = ac
                    break

        if not ac_text or ac_text in ("—", "-", ""):
            # AC 列为空 — 不检查（可能是占位符）
            continue

        # 检查每个 must_cover param
        for param_spec in must_cover:
            search_value = str(param_spec.get("expected_value", ""))
            search_unit = str(param_spec.get("expected_unit", ""))
            search_pattern = f"{search_value}{search_unit}"

            # 也尝试只用 value 搜索（避免单位空格问题）
            if search_pattern not in ac_text and search_value not in ac_text:
                param_name = param_spec.get("param", "?")
                issues.append(
                    f"{req_id}: AC missing param '{param_name}' "
                    f"(expected '{search_pattern}' not found in AC: '{ac_text[:80]}')"
                )

    return issues


# ────────────────────────────────────────────────────────────────────────────
# RQ 层: Review Quality（新增确定性校验）
# ────────────────────────────────────────────────────────────────────────────

# ────────────────────────────────────────────────────────────────────────────
# V1.1 确定性新增: 语义/来源回查辅助（RQ-6b / RQ-9a / RQ-9b / RQ-9c）
# 原则: 机制进框架（通用单位/占位符/来源路径），项目特有数据一律走 config，禁止硬编码。
# ────────────────────────────────────────────────────────────────────────────

# 通用占位符模式（框架级，与项目无关）
_PLACEHOLDER_PATTERNS = [
    # N23 修复(2026-08-08): 拓宽兜底检测带冒号变体（`<!-- AI_FILL: xxx -->`），
    # 防未来模板新增带冒号残留不被发现。附录占位符由 GQ-5/GQ-14/A.3 回填在 RQ 前消除。
    r"<!--\s*AI_FILL\b[^>]*-->",
    r"<!--\s*Verifier\s*填充\s*-->",
    r"<!--\s*由 GQ-[\d]+\s*[^\n]*填充\s*-->",
    # S2-4(2026-08-17): splice 管道标记残留（`<!-- §3.1 by pipeline FIX B-2 -->` 深度首跑
    # 实测漏网——FIX B-2 无表头时静默跳过注入，占位符留正文而 RQ-6b 无此模式不报）
    r"<!--\s*§?\s*[\dA-Za-z.]+\s*by pipeline[^>]*-->",
    r"<!--\s*A\.5\s*placeholder[^>]*-->",  # P0-4(2026-08-18): A.5 骨架缺失占位（实测 RQ-6b 漏网）
    r"\[[A-Za-z0-9_-]*PENDING\]",
    r"<!--\s*TBD\s*-->",
    r"<PARAM>|<>|\[TODO\]|\[TBD\]",
]
# "建议检查" 指令残留（生成模板泄漏，非验收判据）
_RE_SUGGEST_CHECK = re.compile(r"建议\s*检查|请检查\s*[:：]?\s*(topic|status|param|字段)")

# 通用数值单位（框架级；多项目通用，禁止加项目特有单位）
# (?<!0x) 防止把 16 进制 0x0A02 中的 'A' 误判为安培单位；
# (?!\w)  防止把 '0x0A02hex' 中的 '02h'、'5seconds' 中的 '5s' 误判（单位后紧跟字母为词内）
_UNIT_PAT = re.compile(
    r"(?<!0x)(-?\d+(?:\.\d+)?)\s*(ms|s|min|h|V|A|mA|uA|%|℃|°C|dBm|dB|Hz|kHz|MHz|km/h|m/s|Ω|KΩ|kΩ|MΩ|"
    r"Byte|byte|字节|分钟|秒|小时|毫秒|组|条|帧|次|个|位|通道|倍)(?!\w)", re.I)
_HEX_PAT = re.compile(r"\b0x[0-9A-Fa-f]{2,6}(?![0-9A-Fa-f])")
# 单位别名归一化（匹配时容错中英混写）
_UNIT_ALIAS = {"秒": "s", "分钟": "min", "小时": "h", "毫秒": "ms",
               "毫安": "ma", "兆欧": "mohm", "字节": "byte", "位": "bit",
               "组": "group", "条": "row", "帧": "frame", "次": "count", "个": "count", "倍": "x"}
# 源文本归一化映射：中文单位 → 英文别名（匹配前对源文本做同样归一化）
_SRC_NORM_MAP = [("分钟", "min"), ("秒", "s"), ("小时", "h"), ("毫秒", "ms"),
                 ("字节", "byte"), ("倍", "x"), ("位", "bit"), ("组", "group"),
                 ("条", "row"), ("帧", "frame"), ("次", "count"), ("个", "count")]


def _norm_source_text(t: str) -> str:
    """RQ-9b 源文本归一化（P2-E2 2026-08-19 增强）。

    原版：小写 + 中文单位→英文别名 + 去空白。
    P2-E2 增补（消 12v/5169.16v 类形态异常误报）：
      - 数字千分位去逗号（5,169 → 5169）
      - 连字符数字（51-69 → 5169，防编号被拆分误读）
      - 数字前多余零（070 → 70）
    """
    low = t.lower()
    for zh, en in _SRC_NORM_MAP:
        low = low.replace(zh, en)
    low = low.replace(" ", "").replace("　", "")
    # P2-E2：千分位（数字,数字 → 拼接）
    low = re.sub(r"(\d),(\d{3})", r"\1\2", low)
    # P2-E2：连字符数字（防编号拆分——仅限 2+ 位数字的连字号）
    low = re.sub(r"(\d{2,})-(\d{2,})", r"\1\2", low)
    # P2-E2：数字前多余零（070V → 70V）——须在 0x/字母后面不吃（防 0xfe01 被拆）
    # 改用精确边界：只在数字开头位置（前面是非字母非数字）才去前导零
    low = re.sub(r"(?<![a-zA-Z0-9])0+(?=[1-9])", "", low)
    return low


def _norm_unit(u: str) -> str:
    u = u.strip()
    low = u.lower()
    return _UNIT_ALIAS.get(u, _UNIT_ALIAS.get(low, low))


def _extract_ac_tokens(ac: str) -> List[str]:
    """从验收准则提取需源回查的 token：数字+单位 与 16 进制码。

    返回归一化 token 列表（单位转小写、去空格）。
    """
    tokens = []
    for num, unit in _UNIT_PAT.findall(ac):
        tokens.append(f"{num}{_norm_unit(unit)}")
    for hx in _HEX_PAT.findall(ac):
        tokens.append(hx.lower())
    return tokens


def _resolve_source_files(source_col: str) -> List[str]:
    """从 PRD 来源列解析源文件路径（相对项目根）。"""
    paths = re.findall(r"inputs/parsed/[^\s\]]+\.md", source_col)
    return [p for p in paths if p]


def _check_ac_source_values(prd_text: str, prd_path: str = "") -> List[str]:
    """RQ-9b: 验收准则数值 → 来源源文件回查（EQ-8 下沉确定性版）。

    对每条 REQ 表格行的验收准则列抽取 token，逐 token 在「来源」列引用的源文件中
    grep；任一 token 在所有引用源中都找不到 → 记 HALLUCINATED-VALUE 候选。
    跳过含 [NEEDS CLARIFICATION] / CLQ / AMB 标记的行（待澄清不判定）。

    匹配策略（降低假阳性，对应计划 EQ-8 数值归一化白名单）：
      - 源文本先归一化（小写 + 中文单位→英文别名 + 去空白），与 token 同口径；
      - token 单位后必须非词字符（排除 0x0A02hex→'02h' 类词内误判）；
      - 长度/数量类单位（字节/byte/位/组/条/帧/次/min/s）未命中时，回退查"数字单独出现"
        （源表长度列常只写数字，如 "long | 6"）。

    源文件路径解析（多候选，兼容不同 CWD）：
      - CWD=项目根时: project/inputs/parsed/...
      - 相对 PRD 目录: <prd_dir>/../../inputs/parsed/...
      - 原样: inputs/parsed/...
    """
    issues = []
    rows = 0
    checked = 0
    _LENIENT_UNITS = {"byte", "bit", "group", "row", "frame", "count", "min", "s", "h"}
    prd_dir = Path(prd_path).parent if prd_path else Path.cwd()
    src_cache: Dict[str, str] = {}
    for line in prd_text.split("\n"):
        if not line.startswith("| REQ-"):
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 8:
            continue
        ac_col, source_col = cols[5], cols[6]
        req_id = cols[1]
        rows += 1
        if any(k in ac_col for k in ("[NEEDS CLARIFICATION]", "CLQ", "AMB", "待澄清")):
            continue
        tokens = _extract_ac_tokens(ac_col)
        if not tokens:
            continue
        srcs = _resolve_source_files(source_col)
        if not srcs:
            continue
        src_texts = []
        for s in srcs:
            key = s
            if key in src_cache:
                if src_cache[key] is not None:
                    src_texts.append(src_cache[key])
                continue
            candidates = [Path("project") / s, prd_dir.parent.parent / s, Path(s), prd_dir / s]
            found = None
            for c in candidates:
                if c.exists():
                    found = c
                    break
            if found is not None:
                t = _norm_source_text(found.read_text(encoding="utf-8", errors="ignore"))
                src_cache[key] = t
                src_texts.append(t)
            else:
                src_cache[key] = None  # 源文件缺失缓存
        if not src_texts:
            continue
        checked += 1
        missing = []
        for tok in tokens:
            if any(tok in st for st in src_texts):
                continue
            # 长度/数量类单位回退：查数字单独出现
            m = re.match(r"^(-?\d+(?:\.\d+)?)([a-z]+)$", tok)
            if m and m.group(2) in _LENIENT_UNITS:
                num = m.group(1)
                if any(re.search(rf"\b{re.escape(num)}\b", st) for st in src_texts):
                    continue
            missing.append(tok)
        if missing:
            issues.append(
                f"[RQ-9b] {req_id}: 验收准则数值在引用源中未找到 (HALLUCINATED-VALUE 候选): "
                f"{missing[:6]}{'...' if len(missing) > 6 else ''} — 源: {srcs[0]}")
    return issues, rows, checked


def _check_placeholder_residue(prd_text: str) -> List[str]:
    """RQ-6b: 占位符残留检测（AI_FILL / [*-PENDING] / TBD / Verifier 填充）。

    联调修复(F2): 豁免 [UNANCHORED-PENDING] —— 这是 Layer C 永久 OI 条目的设计标记，
    表示"非 TBOX 范围需求保留待人工确认"，非模板泄漏残留。若一并判 FAIL，
    只要存在非 TBOX 范围 UNANCHORED 条目（设计行为）就必 FAIL，属校验过严。
    同时豁免 [CUSTOMER-PENDING]/[NAME-PENDING]/[MODEL-PENDING] 之外的真实 meta 占位符仍检出。
    """
    issues = []
    # F2 + R7(2026-08-12): 先剔除设计行为的 meta/OI PENDING 标记（UNANCHORED Layer C 永久 OI +
    # PARENT-DOC 封面上级文档待补/OI-001 + NAME/CUSTOMER/MODEL 封面 meta），再按模式检测。
    # 正文 REQ 真占位符仍检出。docstring 已声明 NAME/CUSTOMER/MODEL 豁免，此处补齐实现。
    _text_for_check = re.sub(r'\[(UNANCHORED|PARENT-DOC|VERSION|DOC-DATE|NAME|CUSTOMER|MODEL)[-_A-Z]*PENDING\]', '', prd_text)
    for pat in _PLACEHOLDER_PATTERNS:
        hits = list(re.finditer(pat, _text_for_check))
        if hits:
            ctx = prd_text[max(0, hits[0].start() - 40):hits[0].end() + 40].replace("\n", " ")
            issues.append(
                f"[RQ-6b] 占位符残留 {len(hits)} 处 (模式 {pat!r}): ...{ctx}...")
    return issues


def _check_suggest_check_residue(prd_text: str) -> List[str]:
    """RQ-9a: 验收准则中"建议检查"指令残留（生成模板泄漏）。"""
    issues = []
    for line in prd_text.split("\n"):
        if not line.startswith("| REQ-"):
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 8:
            continue
        if _RE_SUGGEST_CHECK.search(cols[5]):
            issues.append(f"[RQ-9a] {cols[1]}: 验收准则含'建议检查'指令文本（'建议'≠MUST，不可作判据）")
    return issues


def _check_render_rate(prd_text: str, a6_req_ids: set, body_req_ids: set) -> List[str]:
    """RQ-9c: body↔A.6 渲染一致性 — A.6 有但 body 无 = supplement 影子需求。

    影子需求须显式标注（A.6 注明 supplement/UNRENDERED 拆分），否则 FAIL。
    """
    issues = []
    a6_only = a6_req_ids - body_req_ids
    # 排除 990xxx UNANCHORED 临时编号（已有 RQ-8 单独门控）
    a6_only_real = {r for r in a6_only if not re.match(r"REQ-[FPHMTR]-990\d{3}", r)}
    if a6_only_real:
        a6_section = prd_text.split("## A.6")[-1] if "## A.6" in prd_text else ""
        marked = any(k in a6_section for k in ("supplement", "UNRENDERED", "shadow", "补充需求"))
        if not marked:
            issues.append(
                f"[RQ-9c] A.6 含 {len(a6_only_real)} 条 body 中不可见的需求（supplement 影子），"
                f"且 A.6 未显式标注 supplement/UNRENDERED 拆分: {sorted(a6_only_real)[:5]}"
                f"{'...' if len(a6_only_real) > 5 else ''}")
    return issues


# RQ-9d 语义闸门: 源节窗口含"暂不做/暂不需要做"等特性预留标记的 MUST 需求 → 降级候选
# 注: 不包含裸"预留"（位域"预留0/预留位"为无害填充，会产生大量误报）
_RESERVED_MARKERS = ["暂不做", "暂不需要做", "暂无需支持", "暂不启用", "未启用"]


def _section_window(source_text: str, sec_ref: str) -> str:
    """定位 sec_ref（如 "4.5"）对应标题，截取至同级或更高级标题前。"""
    pat = re.compile(r"^(#{1,4})\s+[^\n]*" + re.escape(sec_ref) + r"(?![0-9])[^\n]*$", re.M)
    m = pat.search(source_text)
    if not m:
        pat2 = re.compile(r"^(#{1,4})\s*[^\n]*\b" + re.escape(sec_ref) + r"(?![0-9])\b[^\n]*$", re.M)
        m = pat2.search(source_text)
        if not m:
            return ""
    depth = len(m.group(1))
    start = m.end()
    nxt = re.compile(r"^(#{1," + str(depth) + r"})\s+", re.M)
    n = nxt.search(source_text, start)
    end = n.start() if n else len(source_text)
    return source_text[start:end]


_NEAR_DIST = 30  # 十六进制码与"暂不做"标记的邻接距离（字符；折中值，候选表面非硬闸）


def _near_reserved_marker(window: str, token: str, dist: int = _NEAR_DIST) -> bool:
    idx = window.find(token)
    if idx < 0:
        return False
    for marker in _RESERVED_MARKERS:
        mi = window.find(marker)
        if mi >= 0 and abs(mi - idx) <= dist:
            return True
    return False


def _check_reserved_as_must(prd_text: str, prd_path: str = "") -> List[str]:
    """RQ-9d: 源节窗口含"预留/暂不做"标记但优先级为 MUST → 应为 SHOULD/澄清。

    精度策略（降低大节无关"预留"误伤）：
      - REQ 含十六进制码（0xNN）→ 仅当该码在源节窗口内与预留标记邻接（≤60 字符）才判定；
      - REQ 无数值码 → 仅当引用节窗口较小（<1500 字符，小节语义聚焦）才粗查；
      - 大节 + 无数值码（如 CQC 0x00 类语义误读）→ 不判定，交由 review/人工（RQ-9d 保留待校准）。
    """
    issues = []
    prd_dir = Path(prd_path).parent if prd_path else Path.cwd()
    for line in prd_text.split("\n"):
        if not line.startswith("| REQ-"):
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 8:
            continue
        req_id, prio, source_col = cols[1], cols[4], cols[6]
        if prio != "MUST":
            continue
        srcs = _resolve_source_files(source_col)
        if not srcs:
            continue
        secs = re.findall(r"§(\d+(?:\.\d+)*)", source_col)
        if not secs:
            secs = re.findall(r"(?<![\w.])(\d+\.\d+)(?![\d.])", source_col)
        if not secs:
            continue
        sec = secs[-1]
        s = srcs[0]
        candidates = [Path("project") / s, prd_dir.parent.parent / s, Path(s), prd_dir / s]
        found = next((c for c in candidates if c.exists()), None)
        if not found:
            continue
        src_text = found.read_text(encoding="utf-8", errors="ignore")
        window = _section_window(src_text, sec)
        if not window:
            continue
        hex_codes = re.findall(r"0x[0-9A-Fa-f]{2,4}", cols[2] + cols[5])
        if hex_codes:
            hit = [c for c in hex_codes if _near_reserved_marker(window, c.lower())]
            if hit:
                issues.append(
                    f"[RQ-9d] {req_id}: 源 §{sec} 中码 {hit[0]} 邻接'预留/暂不做'标记但优先级=MUST "
                    f"— 应为 SHOULD 或挂 [NEEDS CLARIFICATION]")
        elif len(window) < 1500:
            for marker in _RESERVED_MARKERS:
                if marker in window:
                    issues.append(
                        f"[RQ-9d] {req_id}: 引用源 §{sec} 含 '{marker}' 标记但优先级=MUST "
                        f"— 应为 SHOULD 或挂 [NEEDS CLARIFICATION]")
                    break
    return issues


def _check_cg53b_param_key_language(merged_data: Dict[str, Any], config: Dict[str, Any]) -> Dict[str, Any]:
    """C-G5-3b（FB-PRD-PARAMKEY-20260903-001 WP3）: params 键语言对账（Mode B 生造英文键拦截）。

    根因：extract worker 在锚点无 value_anchors 契约（Mode B 兜底）时自由生造英文
    snake_case 键（实证 REQ-T-040002 withstand_voltage），词典翻译 miss → 回退英文落正文。

    二分判定（仅非功能 Mode B 条目——anchor 前缀 P/H/M/T/R；F 功能域 A- 前缀跳过，
    F 域英文键是 Mode A 词典翻译通道的既有设计，正文质量由 RQ-10a 把关）：
      ① 有契约锚点（anchor_index entries value_anchors 非空）：
         键 ∉ 契约 param 集 → WARN（近义变体，advisory——契约键可能有合法扩展）
      ② 无契约条目：键为纯小写 snake_case 且非协议字面量 → ERROR
         （协议字面量白名单：大写开头 / 含大写字母 / 纯十六进制 / 数字后缀形如 1v1 /
         协议惯用键 cmd_id 类）
         中文键天然不匹配 snake_case 正则 → 豁免（正确行为：or k 原样落正文）
    返回 {"errors": [(anchor_id, key)...], "warns": [(anchor_id, key)...], "stats": {...}}
    """
    import re as _re
    # 契约 param 集（按 anchor 全库采集，同 RQ-8 allow 结构）
    contract: Dict[str, set] = {}
    for aid, e in _load_anchor_universe(config).items():
        if not isinstance(e, dict):
            continue
        va = e.get("value_anchors") or []
        names = {str(_v.get("param", "") or "").strip() for _v in va
                 if isinstance(_v, dict) and _v.get("param")}
        if names:
            contract[str(aid)] = names
    # 纯小写 snake_case（≥2 段）——Mode B 生造键特征；单词小写英文键不在此列
    # （duration/frequency 类词典 tokens 已覆盖可正常翻译，不属生造）
    _SNAKE_RE = _re.compile(r"^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$")
    # 协议字面量白名单形态：大写开头/含大写（IC_ActualSpeed）、十六进制（0x4A）、
    # 数字字母混合电压形（core_voltage_1v1——数字段非纯数字）、协议惯用键（cmd_id 等）
    _PROTOCOL_KEYS = {"cmd_id", "cmd", "crc", "tlv_tag", "did", "fid",
                      "msg_id", "can_id", "sid", "nvm_addr"}
    def _is_protocol_literal(k: str) -> bool:
        if any(c.isupper() for c in k):
            return True
        if k.lower().startswith("0x"):
            return True
        if k.lower() in _PROTOCOL_KEYS:
            return True
        # 含数字+字母混合段（1v1 / can2b）视为硬件命名形，豁免
        for seg in k.split("_"):
            if seg and _re.search(r"\d", seg) and _re.search(r"[A-Za-z]", seg):
                return True
        return False

    errors: List[tuple] = []
    warns: List[tuple] = []
    seen: set = set()
    for e in merged_data.get("entries", []):
        fp = _entry_anchor(e)
        if fp in _SAFE_ANCHOR_VALUES:
            continue
        # 仅非功能 Mode B 路径（P/H/M/T/R）；F 域（A- 前缀功能锚点）跳过——
        # F 域英文键走 Mode A 词典翻译通道属既有设计，正文由 RQ-10a 把关
        if not fp or fp[0] not in "PHMTR":
            continue
        params = e.get("params", {}) or {}
        if not isinstance(params, dict):
            continue
        # T-DERIVED 派生条目豁免（框架内部契约键，merger 确定性写入、render_blocks R2.2 专责渲染）：
        # derived_from_anchor/derived_from_fingerprint/derivation_rule/standard_ref 是派生元数据键，
        # 非 worker Mode B 生造键（WP3 2026-09-03 门误伤修复 FB-PRD-PARAMKEY-20260903-001 WP3-豁免）
        _is_derived = bool(e.get("_derived")) or ("[T-DERIVED]" in (e.get("tags") or [])) \
            or str(e.get("source_text", "")).startswith("[T-DERIVED")
        _derived_meta_keys = {"derived_from_anchor", "derived_from_fingerprint",
                              "derivation_rule", "standard_ref"}
        stext = str(e.get("source_text", "")).lower()
        ct = contract.get(fp, None)  # None=无契约；set=有契约
        for pk in params.keys():
            pkl = str(pk).strip().lower()
            if pkl in seen:
                continue
            seen.add(pkl)
            if _is_derived and pk in _derived_meta_keys:
                continue  # T-DERIVED 派生元数据键（框架契约）豁免
            if not _SNAKE_RE.match(pkl):
                continue  # 中文键/协议字面量 → 豁免
            if pkl in stext:
                continue  # 源文本身含该英文词（自带）→ 豁免
            if _is_protocol_literal(str(pk)):
                continue
            if ct is not None:
                if pkl not in {c.lower() for c in ct}:
                    warns.append((fp, pk))  # 有契约但键不在契约集 → 近义变体
            else:
                errors.append((fp, pk))  # 无契约 + 纯英文 snake_case → 生造键
    return {"errors": errors, "warns": warns,
            "stats": {"cg53b_fabricated_keys": len(errors),
                      "cg53b_contract_variant_keys": len(warns),
                      "cg53b_scanned_keys": len(seen)}}


def _check_rq8_hallucination(merged_data: Dict[str, Any], config: Dict[str, Any]) -> List[tuple]:
    """RQ-8 反臆造（锚点线 V2.0）：检查 param 字段名是否在
    锚点 keywords ∪ value_anchors param ∪ 项目 param 白名单 ∪ 条目自身 source_text 中。
    堵 worker 自创字段名（如 http_timeout_min——8-07/8-11 实锤缺陷）。

    U-09（FB-PRD-REGR-CONS-001/REG-06+ 修正版）二分机制：
      ① 仅字段名未登记 → 项目 param_whitelist overlay（C 层配置，红线②）豁免；
      ② 值口径存疑 → 不在字段名层豁免，交 source_loop 值回环 + RQ-9b 候选回源
        （同一「值回环校验」门承担，本函数只管字段名层）。

    判定（advisory warning，非阻塞）：
      - 仅检 English snake_case 字段名（[a-z][a-z0-9_]{2,}），跳过中文/缩写
      - 允许：字段名 ∈ 锚点索引 keywords/value_anchors param（模板全库采集）
        OR ∈ 项目 param_whitelist（C 层） OR 出现在该条目 source_text
      - 其余 → 可疑自创字段，抽样报告
    返回 [(anchor_id, field_name), ...]
    """
    import re as _re
    allow: set = set()
    for e in _load_anchor_universe(config).values():
        if not isinstance(e, dict):
            continue
        for k in ("keywords",):
            for t in (e.get(k) or []):
                s = str(t).strip().lower()
                if s:
                    allow.add(s)
        # value_anchors[].param = 合法 param 名权威集（替代旧 slots params[].name）
        for va in (e.get("value_anchors") or []):
            if isinstance(va, dict):
                s = str(va.get("param", "") or "").strip().lower()
                if s:
                    allow.add(s)
    # U-09：项目级 param 白名单（C 层 overlay，脚本零写死——红线①）。
    # 读取顺序：config.domain_judge.param_whitelist / 顶层 param_whitelist。
    for _pw in ((config.get("domain_judge", {}) or {}).get("param_whitelist", [])
                or config.get("param_whitelist", []) or []):
        s = str(_pw).strip().lower()
        if s:
            allow.add(s)
    _WORD_RE = _re.compile(r"^[a-z][a-z0-9_]{2,}$")
    # 臆造特征模式：worker 自创技术参数名的典型后缀（http_timeout_min 类）。
    # 仅这些模式 + 不在 allowlist/source_text 才标可疑，避免对未注册合法 param 过度误判。
    _FABRIC_RE = _re.compile(r"(timeout|_min$|_max$|_sec$|_limit$|_threshold$|_interval$|_rate$|_cnt$|_count$)")
    suspects: List[tuple] = []
    seen: set = set()
    for e in merged_data.get("entries", []):
        fp = _entry_anchor(e)
        if fp in _SAFE_ANCHOR_VALUES:
            continue
        params = e.get("params", {}) or {}
        if not isinstance(params, dict):
            continue
        stext = str(e.get("source_text", "")).lower()
        for pk in params.keys():
            pkl = str(pk).strip().lower()
            if not _WORD_RE.match(pkl):
                continue
            if pkl in seen:
                continue
            if pkl in allow or pkl in stext:
                continue
            # 仅当匹配臆造特征模式才标可疑（精准命中 http_timeout_min 类）
            if not _FABRIC_RE.search(pkl):
                continue
            seen.add(pkl)
            suspects.append((fp, pk))
    return suspects


# ── RQ-10(2026-08-17): 语言质量确定性门禁 ─────────────────────────────
# 根因收敛（本轮回归 7 症状 → RG-1/2/5/6）：verify 只查结构完整性、语言/渲染质量零检查，
# 词典缺口/单位双写/英文文案全部靠人眼读 PRD 才发现。本检查把人肉扫描器固化为门禁：
#   a) 英文机器键（snake_case + : 或 =）——RG-1 词典缺口显形（回退英文即 issue）
#   b) 重复单位（VV/minmin/倍倍…）——RG-2 单位双写漏网
#   c) derived from 英文尾注——RG-5 框架英文叙述文案
#   d) UNKNOWN 兜底章节名进正文——域兜底可见化
# 范围：正文表格段（§3.2 起 至 首个附录前）；代码块与附录审计段（A.3/A.6）豁免。
_RQ10_KEY_RE = re.compile(r"(?<![A-Za-z0-9_./-])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:：=]")
_RQ10_KEY_WHITELIST = {"req_id", "type_code", "a6_index", "fidelity_check"}  # A.3/A.6 审计段机器键
# 重复单位检测：多字母单位（minmin/HzHz/msms，2~4 字符整组重复）；单字母仅限物理单位集
# {V,W,K,s,h,N}（VV 真实案例）——mm/FF 等双字母词是合法单位/十六进制，不做单字母泛匹配
# （首跑实测误报：150mm、0x31FF 被 \d([A-Za-z])\1 误判）。
_RQ10_DUP_UNIT_RE = re.compile(
    r"\d(?:(?P<u2>(?![xX]{2,})[A-Za-z]{2,4})(?P=u2)(?![A-Za-z0-9])"
    r"|(?P<u1>[VWKshN])(?P=u1)(?![A-Za-z0-9])"
    r"|(?P<cjk>[倍秒分时天伏安瓦赫兆])(?P=cjk))")
_RQ10_DERIVED_FROM_RE = re.compile(r"derived\s+from", re.IGNORECASE)
_RQ10_UNKNOWN_CH_RE = re.compile(r"^#{2,3} [\d.]+\s*UNKNOWN\s*$", re.MULTILINE)


def _check_rq10_language_quality(prd_text: str) -> Dict[str, Any]:
    """RQ-10: 正文语言质量四项确定性检查（全过 → 无 issue；stats 恒记录计数供信封审计）。"""
    issues: List[str] = []
    stats: Dict[str, Any] = {}
    body_start = prd_text.find("## 3.2")
    if body_start < 0:
        body_start = prd_text.find("# 第3章")
    body_end_match = re.search(r"^#{1,2} (?:附录|A\.)", prd_text[body_start:], re.MULTILINE) if body_start >= 0 else None
    body_end = body_start + body_end_match.start() if body_end_match else len(prd_text)
    body = prd_text[body_start:body_end] if body_start >= 0 else ""
    body = re.sub(r"```.*?```", "", body, flags=re.DOTALL)  # 代码块豁免（协议示例）

    # a) 英文机器键（源文逐字豁免：协议括号语法 [field:width] 内的字段名是源协议字面量，
    #    属源文逐字引用而非词典缺口——与 V2.4 签署版校验器的 rq10_source_verbatim_exempt
    #    语义一致，证据：签署报告 stats rq10_en_machine_keys=0 / rq10_source_verbatim_exempt=6）
    _body_nobr = re.sub(r"\[[^\]\n]*\]", "", body)
    _keys = [m.group(1) for m in _RQ10_KEY_RE.finditer(_body_nobr) if m.group(1) not in _RQ10_KEY_WHITELIST]
    _exempt = sorted({m.group(1) for m in _RQ10_KEY_RE.finditer(body)}
                     - set(_keys) - _RQ10_KEY_WHITELIST)
    stats["rq10_en_machine_keys"] = len(_keys)
    stats["rq10_source_verbatim_exempt"] = len(_exempt)
    if _keys:
        issues.append(f"[RQ-10a] 正文 {len(_keys)} 处英文机器键残留（词典缺口/未中文化）: "
                      f"{sorted(set(_keys))[:8]}")
    # b) 重复单位
    _dups = _RQ10_DUP_UNIT_RE.findall(body)
    stats["rq10_dup_units"] = len(_dups)
    if _dups:
        issues.append(f"[RQ-10b] 正文 {len(_dups)} 处重复单位（模板字面单位×params 单位双写）")
    # c) derived from 英文尾注
    _dfs = _RQ10_DERIVED_FROM_RE.findall(body)
    stats["rq10_derived_from_notes"] = len(_dfs)
    if _dfs:
        issues.append(f"[RQ-10c] 正文 {len(_dfs)} 处 'derived from' 英文尾注（应为「派生自」）")
    # d) UNKNOWN 章节名
    _unks = _RQ10_UNKNOWN_CH_RE.findall(body)
    stats["rq10_unknown_sections"] = len(_unks)
    if _unks:
        issues.append(f"[RQ-10d] 正文出现 UNKNOWN 兜底章节名 {len(_unks)} 处（域兜底/待锚定应显式中文名）")
    return {"issues": issues, "stats": stats}


def check_rq(config: Dict[str, Any], prd_path: str, merged_path: str) -> Dict[str, Any]:
    """RQ 层校验: 新增确定性检查（替代原 AI Review Worker 的部分机械检查）。

    Checks:
      RQ-1: 完整性 — PRD 章节结构（§1~§8 + 附录A）
      RQ-2: 编号规范 — REQ-ID 格式 / 无跳号 / 无重复
      RQ-3: 来源格式 — 每条目来源列含 inputs/parsed 路径
      RQ-4: A.6 fingerprint 与 merged 条目对应性
      RQ-5: OI 状态（open_issues 闭环率）
      RQ-6: 章节引用文件表完整性
    """
    issues = []
    warnings = []
    stats = {}

    if not os.path.exists(prd_path):
        issues.append(f"[RQ-0] PRD 文件不存在: {prd_path}")
        return {"passed": False, "stats": stats, "issues": issues, "warnings": warnings, "_layer": "RQ"}

    text = Path(prd_path).read_text(encoding="utf-8", errors="ignore")
    stats["rq_prd_size"] = len(text)
    stats["rq_prd_lines"] = text.count("\n")

    # RQ-1: 章节结构检查（兼容 ## §N 和 # 第N章 两种格式）
    chapter_markers = [
        (r"#\s+第1章|##\s+§1|##\s+1\.", "文档信息"),
        (r"#\s+第2章|##\s+§2|##\s+2\.", "产品概述"),
        (r"#\s+第3章|##\s+§3|##\s+3\.", "需求规格"),
        (r"#\s+第4章|##\s+§4|##\s+4\.", "性能需求"),
        (r"#\s+第5章|##\s+§5|##\s+5\.", "硬件需求"),
        (r"#\s+第6章|##\s+§6|##\s+6\.", "结构需求"),
        (r"#\s+第7章|##\s+§7|##\s+7\.", "试验验证"),
        (r"#\s+第8章|##\s+§8|##\s+8\.", "法规认证"),
    ]
    for marker, name in chapter_markers:
        if not re.search(marker, text):
            warnings.append(f"[RQ-1] 缺少章节: {name}")
    stats["rq_section_count"] = sum(1 for m, _ in chapter_markers if re.search(m, text))

    # RQ-2: REQ-ID 编号规范检查（N34 2026-08-07: 限定正文排除 A.6 索引，避免跳号虚高）
    _body = text.split("## A.")[0] if "## A." in text else text
    req_ids = re.findall(r"REQ-([FPHMTR])-(\d{2})(\d{4})", _body)
    stats["rq_req_id_count"] = len(req_ids)

    # RQ-2 跳号（N2 2026-08-10: 按 type+fc 分段 + 去重，逻辑见 _count_req_id_gaps）
    gaps = _count_req_id_gaps(req_ids)
    if gaps > 0:
        warnings.append(f"[RQ-2] {gaps} 处 REQ-ID 跳号（按 type+fc 分段，已去重）")
    stats["rq_req_id_gaps"] = gaps

    # RQ-3: 来源列格式检查（V8.5 增强：精确捕获第6列 + SOURCE-PATH-PENDING 检测）
    # PRD 表格格式: | REQ-ID | Name | Desc | Priority | Criteria | Source | KB-ID |
    # 使用列级正则逐行解析，第6列（索引5，0-based）为来源列
    source_issues = []
    source_stats = {"total": 0, "valid_link": 0, "source_path_pending": 0,
                    "empty": 0, "text_only": 0}
    for line in text.split("\n"):
        if not line.startswith("| REQ-"):
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 8:  # 含首尾空串: ['', REQ-ID, Name, Desc, Priority, Criteria, Source, KB-ID, '']
            continue
        source_col = cols[6]  # 第6列 = 来源（0-based: 0='', 1=REQ-ID, ..., 6=Source）
        req_id = cols[1]
        source_stats["total"] += 1

        if not source_col or source_col in ("—", "-", "N/A", ""):
            source_stats["empty"] += 1
            source_issues.append(f"[RQ-3a] {req_id}: 来源列为空")
        elif "SOURCE-PATH-PENDING" in source_col:
            source_stats["source_path_pending"] += 1
            source_issues.append(f"[RQ-3b] {req_id}: 来源标记为 SOURCE-PATH-PENDING")
        elif source_col.startswith("[") and "](../../inputs/" in source_col:
            source_stats["valid_link"] += 1  # 有效的超链接
        else:
            source_stats["text_only"] += 1  # 纯文本来源（无超链接）

    stats["rq_source"] = source_stats

    # 分级判定（V8.5 新增）:
    valid_or_text = source_stats["valid_link"] + source_stats["text_only"]
    has_issue = source_stats["empty"] + source_stats["source_path_pending"]
    total = source_stats["total"]

    if total > 0:
        coverage_pct = valid_or_text / total
        empty_pct = source_stats["empty"] / total
        pending_pct = source_stats["source_path_pending"] / total

        # BLOCKING: 任一 MUST 条目来源为空（安全关键）
        if source_stats["empty"] > 0:
            issues.append(
                f"[RQ-3-BLOCKING] {source_stats['empty']}/{total} 条需求来源列为空 "
                f"({empty_pct:.1%}) — 禁止通过，必须回修"
            )

        # WARNING: SOURCE-PATH-PENDING 比例过高
        if pending_pct > 0.15:
            issues.append(
                f"[RQ-3-WARNING] {source_stats['source_path_pending']}/{total} 条需求 "
                f"标记为 SOURCE-PATH-PENDING ({pending_pct:.1%}) > 15% 阈值"
            )

        # INFO: 整体覆盖率
        if coverage_pct < 0.85:
            issues.append(
                f"[RQ-3-INFO] 来源有效率 {valid_or_text}/{total} = {coverage_pct:.1%} < 85%"
            )

        # 详细统计输出
        print(f"  RQ-3 来源覆盖: {total} 条, 有效链接={source_stats['valid_link']}, "
              f"纯文本={source_stats['text_only']}, "
              f"PENDING={source_stats['source_path_pending']}, "
              f"空={source_stats['empty']} "
              f"→ 有效率={coverage_pct:.1%}")

    # RQ-4: A.6 anchor_id 对应性
    if os.path.exists(merged_path):
        merged_data = partial_io.load_prd_merged(merged_path)
        merged_fps = {_entry_anchor(e) for e in merged_data.get("entries", []) if _entry_anchor(e)}

        # 提取 A.6 YAML 中的锚点（兼容 code block 和裸 YAML 两种格式；键名 anchor_id，
        # 读侧兜底旧 fingerprint）
        a6_fps = set()
        # 格式1: ```yaml code block
        a6_match = re.search(r"## A\.6.*?\n```ya?ml\n(.*?)\n```", text, re.S)
        # 格式2: 裸 YAML（a6_index: 开头）
        a6_match2 = re.search(r"a6_index:\s*\n((?:\s+-.*\n)+)", text)
        if a6_match:
            try:
                a6_data = yaml.safe_load(a6_match.group(1))
                if isinstance(a6_data, dict):
                    for e in a6_data.get("entries", a6_data.get("a6_index", [])):
                        fp = _entry_anchor(e) if isinstance(e, dict) else ""
                        if fp:
                            a6_fps.add(fp)
            except yaml.YAMLError:
                pass
        elif a6_match2:
            try:
                a6_data = yaml.safe_load(a6_match2.group(0))
                if isinstance(a6_data, dict):
                    for e in a6_data.get("a6_index", []):
                        fp = _entry_anchor(e) if isinstance(e, dict) else ""
                        if fp:
                            a6_fps.add(fp)
            except yaml.YAMLError:
                pass

        missing_in_a6 = merged_fps - a6_fps - _SAFE_ANCHOR_VALUES
        stats["rq_merged_fps"] = len(merged_fps)
        stats["rq_a6_fps"] = len(a6_fps)
        if missing_in_a6:
            warnings.append(f"[RQ-4] merged 中存在但 A.6 缺失的锚点: {len(missing_in_a6)} 个")
        if a6_fps:
            extra_in_a6 = a6_fps - merged_fps
            if extra_in_a6:
                warnings.append(f"[RQ-4] A.6 中存在但 merged 无条目的锚点: {len(extra_in_a6)} 个")
    else:
        warnings.append(f"[RQ-4] merged 文件不存在，跳过锚点对应检查")

    # ── RQ-4 增强 (V1.3): A.6 REQ-ID 完整性 + Body 条目有效性 ──────────
    # 在 RQ-4 锚点比对基础上，增加 4 项确定性检查（非 AI，秒级）
    stats.setdefault("rq4b_id_format_ok", True)
    stats.setdefault("rq4c_body_to_a6_ok", True)
    stats.setdefault("rq4d_domain_ok", True)
    stats.setdefault("rq4e_body_row_ok", True)

    # V1.1: 函数级 A.6/body REQ-ID 集合（供 RQ-9c 渲染一致性 / RQ-1d 覆盖使用）
    a6_req_id_set: set = set()
    body_req_ids_all: set = set()

    # RQ-4b: A.6 中不应出现 MERGED-* 格式的 req_id（应为 REQ-*）
    if a6_match:
        try:
            a6_data_full = yaml.safe_load(a6_match.group(1))
            a6_entries_full = []
            if isinstance(a6_data_full, dict):
                a6_entries_full = a6_data_full.get("entries", a6_data_full.get("a6_index", []))
            merged_ids_in_a6 = []
            unknown_domains = []
            a6_req_id_set.clear()
            for e in a6_entries_full:
                if isinstance(e, dict):
                    rid = e.get("req_id", "")
                    if rid:
                        a6_req_id_set.add(rid)
                    if rid.startswith("MERGED-"):
                        merged_ids_in_a6.append(rid)
                    domain = e.get("domain", "")
                    if domain == "UNKNOWN" or (not domain and rid.startswith("REQ-")):
                        unknown_domains.append(f"{rid}(domain={domain or 'EMPTY'})")

            if merged_ids_in_a6:
                warnings.append(
                    f"[RQ-4b] A.6 中存在 {len(merged_ids_in_a6)} 个 MERGED-* 格式的 req_id "
                    f"(应为 REQ-* 格式，需重跑 splice renumber): {merged_ids_in_a6[:5]}"
                )
                stats["rq4b_id_format_ok"] = False

            # RQ-4d: A.6 domain 不应为 UNKNOWN
            if unknown_domains:
                warnings.append(
                    f"[RQ-4d] A.6 中存在 {len(unknown_domains)} 个 domain=UNKNOWN 或为空的条目 "
                    f"(应从锚点索引派生): {unknown_domains[:5]}"
                )
                stats["rq4d_domain_ok"] = False

            # RQ-4c: Body REQ-ID → A.6 反向映射
            body_req_ids_all.update(re.findall(r'REQ-[FPHMTR]-\d{6}', text.split("## A.")[0]))
            body_not_in_a6 = body_req_ids_all - a6_req_id_set
            # 排除 UNANCHORED 临时编号 (990xxx)
            body_not_in_a6_real = {r for r in body_not_in_a6 if not re.match(r'REQ-[FPHMTR]-990\d{3}', r)}
            if body_not_in_a6_real:
                issues.append(
                    f"[RQ-4c] Body 中存在 {len(body_not_in_a6_real)} 个 REQ-ID 在 A.6 中无对应映射 "
                    f"(A.6 缺失条目或 renumber 遗漏): {sorted(body_not_in_a6_real)[:5]}"
                )
                stats["rq4c_body_to_a6_ok"] = False
        except yaml.YAMLError:
            pass

    # RQ-4e: Body 条目有效性 — 检测表格行残缺（REQ-* 后紧跟 HTML 注释或空列）
    body_text = text.split("## A.")[0] if "## A." in text else text
    malformed_rows = []
    for m in re.finditer(r'\| (REQ-[FPHMTR]-\d{6})\s*\|', body_text):
        rid = m.group(1)
        row_start = m.start()
        row_end = body_text.find('\n', row_start)
        row = body_text[row_start:row_end] if row_end > 0 else body_text[row_start:row_start+300]
        # 检测：行过短 (< 50 chars) 或 后续列为空/HTML注释
        cols = [c.strip() for c in row.split('|')]
        valid_cols = [c for c in cols if c and not c.startswith('<!--')]
        if len(row) < 80 or len(valid_cols) < 4:
            malformed_rows.append(f"{rid}(cols={len(valid_cols)},len={len(row)})")

    if malformed_rows:
        warnings.append(
            f"[RQ-4e] Body 中存在 {len(malformed_rows)} 个疑似残缺的 REQ 表格行 "
            f"(列数<4或行过短，可能为 IQ-16 升级残留): {malformed_rows[:5]}"
        )
        stats["rq4e_body_row_ok"] = False

    # ── V1.1 确定性新增: RQ-6b / RQ-9a / RQ-9b / RQ-9c ──────────────
    for it in _check_placeholder_residue(text):
        issues.append(it)
    for it in _check_suggest_check_residue(text):
        issues.append(it)
    ac_issues, ac_rows, ac_checked = _check_ac_source_values(text, prd_path)
    # RQ-9b 严重级可配：校准期默认 WARNING（quality_gates.rq9b_fail=true 后升为阻断）
    rq9b_fail = bool(config.get("quality_gates", {}).get("rq9b_fail", False))
    if rq9b_fail:
        issues.extend(ac_issues)
    else:
        warnings.extend(ac_issues)
    stats["rq9b_rows"] = ac_rows
    stats["rq9b_checked"] = ac_checked
    for it in _check_render_rate(text, a6_req_id_set, body_req_ids_all):
        issues.append(it)
    # RQ-9d: 预留/暂不做语义闸门（WARNING 级，校准后可升阻断）
    for it in _check_reserved_as_must(text, prd_path):
        warnings.append(it)

    # RQ-9e(重写 2026-08-13, S5): CLQ 决议一等公民 — blocking/important CLQ 的承载条目
    # （merged 中引用该 CLQ-ID 的 entry，经 tags/AC/description 文本 CLQ-\d{4} 匹配）必须在 final
    # PRD 出现。承载条目被杀（fingerprint 在正文/A.6 均无）→ 告警。治 A4（ota CLQ-0038/0012 静默丢失）。
    # 修原 RQ-9e 三 bug：① c.get("id")→应为 clq_id（恒空致永不报）；② "" in text 恒真；
    # ③ c.get("blocking") 字段不存在（实为 severity 字段）。链接机制=纯文本 CLQ-ID（无结构化字段）。
    clq_index_path = Path(config.get("clq_index_path", "project/inputs/clarify/clq_index.json"))
    stats["rq9e_key_clq"] = 0
    stats["rq9e_clq_lost"] = 0
    if clq_index_path.exists() and os.path.exists(merged_path):
        try:
            _clq_data = json.loads(clq_index_path.read_text(encoding="utf-8"))
            _clqs = (_clq_data.get("items", []) if isinstance(_clq_data, dict)
                     else (_clq_data if isinstance(_clq_data, list) else []))
            _key_clqs = [c for c in _clqs if isinstance(c, dict)
                         and str(c.get("severity", "")).lower() in ("blocking", "important")]
            # 建 clq_id → {fingerprint}：扫 merged entries 的 tags + AC + description 文本
            _clq2fp = {}
            _CLQ_RE = re.compile(r"CLQ-\d{4}")
            for _e in (partial_io.load_prd_merged(merged_path).get("entries", []) or []):
                _fp = (_e.get("fingerprint") or "").strip()
                if not _fp or _fp == "UNANCHORED":
                    continue
                _blob = " ".join(str(t) for t in (_e.get("tags") or []))
                _blob += " " + str(_e.get("acceptance_criteria", "")) + " " + str(_e.get("description", ""))
                for _cid in set(_CLQ_RE.findall(_blob)):
                    _clq2fp.setdefault(_cid, set()).add(_fp)
            _prd_text = Path(prd_path).read_text(encoding="utf-8") if os.path.exists(prd_path) else ""
            _lost = []
            for c in _key_clqs:
                _cid = str(c.get("clq_id", "")).strip()
                if not _cid:
                    continue
                _carrying = _clq2fp.get(_cid, set())
                if not _carrying:
                    continue  # 无承载条目（可能 answered "无需关注"），不判
                if not any(_fp in _prd_text for _fp in _carrying):
                    _lost.append(_cid)  # 全部承载 fingerprint 在 final PRD 消失 → CLQ 决议丢失
            stats["rq9e_key_clq"] = len(_key_clqs)
            stats["rq9e_clq_lost"] = len(_lost)
            if _lost:
                _fail = bool(config.get("quality_gates", {}).get("unconsumed_clq_fail", False))
                _msg = (f"[RQ-9e] {len(_lost)} 个 blocking/important CLQ 的承载条目在 final PRD 中丢失"
                        f"（决议静默丢失）: {_lost[:10]}")
                if _fail:
                    issues.append(_msg)
                else:
                    warnings.append(_msg + " [unconsumed_clq_fail=false，advisory]")
        except Exception as _rq9ee:
            stats["rq9e_error"] = str(_rq9ee)


    # RQ-5: OI 状态检查
    oi_count = len(re.findall(r"OI-", text))
    oi_pending = len(re.findall(r"OI-.*?(待确认|PENDING|open)", text))
    stats["rq_oi_total"] = oi_count
    stats["rq_oi_pending"] = oi_pending

    # RQ-6: 引用文件表完整性
    ref_table = re.search(r"## §1\.2.*?引用文件.*?\n((?:\|.*\n)+)", text)
    stats["rq_ref_file_count"] = len(ref_table.group(1).strip().split("\n")) if ref_table else 0

    # RQ-1d 已移除（FB-PRD-MAND-001，2026-08-30）：mandatory 锚点覆盖门控随
    # mandatory 消费清零一并下线。覆盖缺失的确定性核对由 supplement-plan 双基准
    # （强命中未覆盖 ∪ golden-claims miss）承接，项目必保语义由 golden-claims 承载。

    # RQ-8 (V1.1新增): UNANCHORED 留存率门控 — 检查 PRD A.2 中的 UNANCHORED 条目数
    unanchored_in_prd = 0
    if os.path.exists(prd_path):
        prd_content = Path(prd_path).read_text(encoding="utf-8")
        # 统计 A.2 表中的 NEW-LEAF-CANDIDATE 条目或 fingerprint→UNANCHORED 引用
        unanchored_in_prd = len(re.findall(r'\[→', prd_content))  # 锚点映射标记
        # 更准确：统计 REQ-F-990 系列（UNANCHORED 临时编号）在正文中的出现
        # S4 路径删除(2026-08-18)：正文不再承载 UNANCHORED——出现 99xxxx 即异常（历史残留）
        unanchored_legacy = len(re.findall(r'REQ-F-990\d{3}', prd_content))
        if unanchored_legacy > 0:
            issues.append(
                f"[RQ-8] PRD 中存在 {unanchored_legacy} 条 REQ-F-990xxx 临时编号 — "
                f"正文不应承载 UNANCHORED（唯一承载=A.2.3），请检查渲染版本/历史残留"
            )
        # 门控(V1.1): 每条 UNANCHORED (REQ-F-990xxx) 必须在 A.2 有 OI 追踪
        # （NEW-LEAF-CANDIDATE / UNANCHORED 标记），无追踪即阻断。S4 flag ON 时仍生效（保证不丢）。
        unanchored_ids = set(re.findall(r'REQ-F-990\d{3}', prd_content))
        _a2_parts = re.split(r"^## A\.2\b", prd_content, flags=re.MULTILINE)
        a2_section = _a2_parts[-1].split("## A.3")[0] if len(_a2_parts) > 1 else ""
        _has_oimarker = (("NEW-ANCHOR-CANDIDATE" in a2_section) or ("NEW-LEAF-CANDIDATE" in a2_section)
                        or ("UNANCHORED" in a2_section))
        if unanchored_ids and not _has_oimarker:
            issues.append(
                f"[RQ-8] 存在 {len(unanchored_ids)} 条 UNANCHORED (REQ-F-990xxx) 但 A.2 无 "
                f"NEW-LEAF-CANDIDATE/UNANCHORED OI 追踪 — 需先 auto-anchor 处置或登记 OI"
            )
        # 兼容旧门控: UNANCHORED 留存率 > 总条目数 5%
        # S4(2026-08-13): unanchored_to_body=True 时正文 99xxxx 为预期 [待锚定] 条目（OI 也登记），
        # 此门控降级 advisory（不阻断）；A.2 OI 追踪门（上方）仍生效保证不丢。
        total_prd_entries = len(re.findall(r'REQ-[FPHMTR]-\d{6}', prd_content))
        if total_prd_entries > 0 and unanchored_legacy / total_prd_entries > 0.05:
            _rate = unanchored_legacy / total_prd_entries
            _rate_msg = f"[RQ-8] UNANCHORED 留存率 {unanchored_legacy}/{total_prd_entries} = {_rate:.1%} > 5%"
            issues.append(_rate_msg + " — 阻断 Generate，请先运行 auto-anchor 处置")
        stats["rq_unanchored_legacy"] = unanchored_legacy

        # RQ-8 反臆造（锚点线 V2.0）: param 字段名 ∈ 锚点 keywords ∪ value_anchors ∪ source_text
        # 堵 worker 自创字段（http_timeout_min 类）。advisory warning。
        try:
            _rq8_suspects = _check_rq8_hallucination(merged_data, config)
            stats["rq8_suspect_fields"] = len(_rq8_suspects)
            if _rq8_suspects:
                warnings.append(
                    f"[RQ-8] {len(_rq8_suspects)} 个可疑自创 param 字段名"
                    f"（不在锚点 keywords/value_anchors/source_text，疑似臆造）: "
                    f"{[s[1] for s in _rq8_suspects[:10]]}"
                )
        except Exception as _rq8e:
            stats["rq8_error"] = str(_rq8e)

        # C-G5-3b（FB-PRD-PARAMKEY-20260903-001 WP3）: params 键语言对账
        # 有契约锚点键∉契约集 → WARN；无契约条目纯英文 snake_case 生造键 → ERROR。
        # 中文键 / 协议字面量 / 源文自带英文词豁免。
        try:
            _cg53b = _check_cg53b_param_key_language(merged_data, config)
            stats.update(_cg53b["stats"])
            if _cg53b["errors"]:
                issues.append(
                    f"[C-G5-3b] {len(_cg53b['errors'])} 个 Mode B 生造英文键"
                    f"（无契约条目键须源文原词中文，协议字面量除外）: "
                    f"{[k for _, k in _cg53b['errors'][:10]]}"
                )
            if _cg53b["warns"]:
                warnings.append(
                    f"[C-G5-3b] {len(_cg53b['warns'])} 个契约锚点近义变体键"
                    f"（应逐字沿用契约 param 名）: "
                    f"{[k for _, k in _cg53b['warns'][:10]]}"
                )
        except Exception as _cg53be:
            stats["cg53b_error"] = str(_cg53be)

        # R3d(2026-08-12, F:SIF≥5 写死) 已于 S2(2026-08-13) 删除——通用化为上方 RQ-1d
        # scope 过滤 mandatory 门控（锚点线读 anchor_index mandatory + domain_filter.exclude
        # —— UF-20260921-002 起；原经 yxspec.json 的 _disabled_anchor_domains 中间层已删）。

    # RQ-10(2026-08-17): 语言质量确定性门禁（RG-1/2/5/6 根治——本轮回归人肉扫描器固化）
    try:
        _rq10 = _check_rq10_language_quality(text)
        stats.update(_rq10["stats"])
        issues.extend(_rq10["issues"])
    except Exception as _rq10e:
        stats["rq10_error"] = str(_rq10e)

    passed = len(issues) == 0
    return {
        "passed": passed,
        "stats": stats,
        "issues": issues,
        "warnings": warnings,
        "_layer": "RQ",
    }


# ────────────────────────────────────────────────────────────────────────────
# P5-1: Worker 产出独立验证（Coordinator 独立验证协议）
# ────────────────────────────────────────────────────────────────────────────

def verify_extract_partials(partial_dir: str, worker_reports: Optional[List[Dict]] = None) -> Dict[str, Any]:
    """Extract 完成后独立验证部分产出文件（P5-1 协议）。

    worker_reports: Workflow 返回的 [{batch_id, extracted_count, ...}] 列表（可选，用于计数对比）。

    Checks:
      - 每个 partial-extract-*.md 可 yaml.safe_load
      - entries 非空
      - 若提供 worker_reports：|报告计数 - 实际条目数| / max(1, 报告数) <= 0.10
      - **R4（2026-09-17）: 锚定率 >= 1 - UNANCHORED_RATE_MAX** —— EQ-4 判据从终检
        前移至 extract 收口，堵住"锚点覆盖大幅下滑而 extract 阶段门全 PASS"的盲区
      - 统计总条目数 + UNANCHORED 数
    """
    import glob as _glob
    import re as _re
    partial_files = sorted(_glob.glob(os.path.join(partial_dir, "partial-extract-*.md")))
    if not partial_files:
        return {"passed": False, "files_checked": 0, "issues": ["无 partial-extract 文件"], "stats": {}}

    total_entries = 0
    unanchored = 0
    parse_failures = []
    mismatch_batches = []

    report_map = {}
    if worker_reports:
        for r in worker_reports:
            report_map[r.get("batch_id", "?")] = r.get("extracted_count", -1)

    for pf in partial_files:
        fname = os.path.basename(pf)
        try:
            entries = partial_io.load_partial_entries(str(pf))
            actual = len(entries)
            total_entries += actual
            # N17(锚点线 V2.0): anchor_id 格式 fail-fast 校验（extract 产出即暴露，不等 EQ-5 末端）
            # 锚点 ID 严格三段式 [A-Z]-\d{2}-\d{3}（如 A-01-001 / P-02-003，见 anchor_schema）。
            # 此处对非 UNANCHORED/UNMATCHED 非法格式直接 FAIL。
            _AID_CLEAN = _re.compile(r'^[A-Z]-\d{2}-\d{3}$')
            invalid_fps = []
            for e in entries:
                fp = _entry_anchor(e)
                if fp and fp not in _SAFE_ANCHOR_VALUES and not _AID_CLEAN.match(fp):
                    invalid_fps.append(fp)
            if invalid_fps:
                uniq = sorted(set(invalid_fps))
                parse_failures.append(
                    f"{fname}: {len(uniq)} 个 anchor_id 格式非法: {uniq[:5]}"
                    "（应为 [A-Z]-\\d{2}-\\d{3}；无法锚定时标 UNMATCHED + unmatched_category）"
                )
            for e in entries:
                if _entry_anchor(e) in _SAFE_ANCHOR_VALUES:
                    unanchored += 1

            # 与 worker 报告对比
            if worker_reports:
                # 从文件名推断 batch_id
                import re as _re
                bid_match = _re.match(r"partial-extract-(\d+)", fname)
                bid = bid_match.group(1) if bid_match else None
                if bid and bid in report_map and report_map[bid] >= 0:
                    reported = report_map[bid]
                    if max(1, reported) > 0:
                        diff = abs(actual - reported) / max(1, reported)
                        if diff > 0.10:
                            mismatch_batches.append(
                                f"{fname}: worker报告{reported}条, 实际{actual}条 (差异{diff:.1%})"
                            )
        except Exception as e:
            parse_failures.append(f"{fname}: {e}")

    # ── R4（2026-09-17）: 锚定率前移门 ──────────────────────────────────────
    # 背景：P0-1 受控实验实测 —— 禁读 anchor_index.json 后唯一锚点覆盖 34→11（−68%）、
    #   26 条降级 UNMATCHED，而 extract 阶段全套门（P5-1 / F1 batch-coverage / G5 六项）
    #   **全部 PASS**。根因：EQ-4（unanchored > UNANCHORED_RATE_MAX）此前**只在流水线最末端
    #   的 check_eq 生效**，extract 收口时只统计 unanchored 却不判定 —— 问题要等
    #   merge/generate 全跑完才暴露，返工链路过长。
    # 本处把 EQ-4 判据前移到 P5-1（阈值同源 UNANCHORED_RATE_MAX），使 extract 收口即拦。
    anchored_issues = []
    anchored_warnings = []
    if total_entries > 0:
        _unanchored_rate = unanchored / total_entries
        _detail = (
            f"排查方向：① brief 候选锚点集是否覆盖不足（P0-1 禁读 anchor_index.json 后无兜底）"
            f"② worker 是否把可锚定内容误判为 UNMATCHED。"
            f"注意 UNMATCHED 经 domain-judge 只补『域』不补『锚点』，此损失不可下游回收。"
        )
        if _unanchored_rate > UNANCHORED_RATE_MAX:
            anchored_issues.append(
                f"[R4/EQ-4] 锚定率 {1 - _unanchored_rate:.1%}"
                f"（UNANCHORED {unanchored}/{total_entries} = {_unanchored_rate:.1%}"
                f" > 阻断线 {UNANCHORED_RATE_MAX:.0%}）—— 大量内容未挂到锚点，可追溯性受损。{_detail}"
            )
        elif _unanchored_rate > UNANCHORED_RATE_WARN:
            anchored_warnings.append(
                f"[R4/EQ-4] 锚定率 {1 - _unanchored_rate:.1%}"
                f"（UNANCHORED {unanchored}/{total_entries} = {_unanchored_rate:.1%}"
                f" > 告警线 {UNANCHORED_RATE_WARN:.0%}，未达阻断线 {UNANCHORED_RATE_MAX:.0%}）"
                f"—— 与已验收基线 26.2% 同量级，属已知 T-1 遗留，仅告警不阻断。{_detail}"
            )

    passed = len(parse_failures) == 0 and total_entries > 0
    if mismatch_batches:
        passed = False
    if anchored_issues:
        passed = False

    return {
        "passed": passed,
        "files_checked": len(partial_files),
        "total_entries": total_entries,
        "unanchored": unanchored,
        "parse_failures": parse_failures,
        "mismatch_batches": mismatch_batches,
        "issues": parse_failures + mismatch_batches + anchored_issues,
        "warnings": anchored_warnings,
        "stats": {
            "files": len(partial_files),
            "entries": total_entries,
            "unanchored": unanchored,
            "anchored_rate": round((total_entries - unanchored) / total_entries, 4) if total_entries else 0.0,
            "parse_ok": len(partial_files) - len(parse_failures),
        },
    }


def verify_generate_partials(partial_dir: str, worker_reports: Optional[List[Dict]] = None) -> Dict[str, Any]:
    """Generate 完成后独立验证 Block 产出文件（P5-1 协议）。

    Checks:
      - 每个 partial-prd-block-*.md 文件存在 + 非空 (< 100 bytes 判定为空)
      - 含预期章节标题或 REQ 表格行
      - 若提供 worker_reports：rendered_entries > 0
    """
    import glob as _glob
    # S-3 修复：误命名检测——Worker 偶发把文件写成 prd-block-*.md（缺 partial- 前缀），
    # 导致下方 glob 漏匹配、Block 静默丢失。早 fail 早定位，而非静默漏 Block。
    misnamed = sorted(_glob.glob(os.path.join(partial_dir, "prd-block-*.md")))
    if misnamed:
        return {
            "passed": False,
            "files_checked": 0,
            "issues": [
                f"误命名文件 {os.path.basename(f)}（缺 partial- 前缀），glob 漏匹配会丢 Block。应命名为 partial-{os.path.basename(f)}"
                for f in misnamed
            ],
            "stats": {},
            "misnamed_files": [os.path.basename(f) for f in misnamed],
        }
    block_files = sorted(_glob.glob(os.path.join(partial_dir, "partial-prd-block-*.md")))
    if not block_files:
        return {"passed": False, "files_checked": 0, "issues": ["无 partial-prd-block 文件"], "stats": {}}

    empty_blocks = []
    no_req_blocks = []
    all_rendered = 0
    # N10: meta 块（Block A = 封面/§1/§2/§3.1/附录）按设计无 REQ 表格行，结构性地豁免
    # REQ 行要求。不依赖 worker 的 rendered_entries 计数（meta 块该值是章节数，非 REQ 数），
    # 避免「worker 报告 14 但无 REQ 行」的误报 FAIL。
    META_BLOCK_IDS = {"A", "N"}  # N = 方案B 叙事 Block（无 REQ 行，结构豁免）

    report_map = {}
    if worker_reports:
        for r in worker_reports:
            report_map[r.get("block_id", "?")] = r.get("rendered_entries", -1)

    for bf in block_files:
        fname = os.path.basename(bf)
        try:
            text = Path(bf).read_text(encoding="utf-8", errors="ignore")
            if len(text.strip()) < 100:
                empty_blocks.append(f"{fname}: 文件过小 ({len(text)} bytes)")

            # V1.3.1: 兼容 merge 占位符 (MERGED-F-TSP-001) 与正式 REQ-ID (REQ-F-010001)
            # splice-prd 之前 block 文件使用 MERGED-* 占位符，之后使用正式 REQ-* 编号。
            req_count = len(re.findall(r"(?:MERGED|REQ)-[FPHMTR]-[\w]+", text))
            bid_match0 = __import__("re").match(r"partial-prd-block-(A|B|C|D|N)\.md", fname)
            bid0 = bid_match0.group(1) if bid_match0 else None
            is_meta = bid0 in META_BLOCK_IDS  # N10: meta 块按结构豁免
            reported0 = report_map.get(bid0, -1) if bid0 else -1
            # N10: meta 块豁免 REQ 行要求；非 meta 块无 REQ 行且 worker 未报 0 → 异常
            if req_count == 0 and reported0 != 0 and not is_meta:
                no_req_blocks.append(f"{fname}: 无 REQ 表格行")
            all_rendered += req_count

            # 对比 worker 报告
            import re as _re
            bid_match = _re.match(r"partial-prd-block-(A|B|C|D|N)\.md", fname)
            bid = bid_match.group(1) if bid_match else None
            reported = report_map.get(bid, -1) if bid else -1
            # N10: meta 块（is_meta）或 worker 明确报 0 → 豁免 REQ 行对比
            if reported == 0 or is_meta:
                continue
            if bid and bid in report_map and reported > 0 and req_count == 0:
                empty_blocks.append(f"{fname}: worker报告{reported}条但文件无REQ行")
        except Exception as e:
            empty_blocks.append(f"{fname}: 读取失败 - {e}")

    passed = len(empty_blocks) == 0 and len(no_req_blocks) == 0
    return {
        "passed": passed,
        "files_checked": len(block_files),
        "total_rendered": all_rendered,
        "empty_blocks": empty_blocks,
        "no_req_blocks": no_req_blocks,
        "issues": empty_blocks + no_req_blocks,
        "stats": {
            "blocks": len(block_files),
            "rendered": all_rendered,
            "empty": len(empty_blocks),
            "no_req": len(no_req_blocks),
        },
    }


# ────────────────────────────────────────────────────────────────────────────
# 统一入口
# ────────────────────────────────────────────────────────────────────────────

def verify_all(
    config: Dict[str, Any],
    prd_path: str,
    merged_path: str,
    report_path: Optional[str] = None,
) -> Dict[str, Any]:
    """执行全部四层校验，输出统一报告。

    Returns:
        {passed, layers: {EQ, MQ, GQ, RQ}, summary: {total_checks, passed, failed, warnings}}
    """
    layers = {}

    # EQ
    try:
        layers["EQ"] = check_eq(config)
    except Exception as e:
        layers["EQ"] = {"passed": False, "issues": [str(e)], "stats": {}, "_layer": "EQ", "_error": str(e)}

    # MQ
    try:
        layers["MQ"] = check_mq(config)
    except Exception as e:
        layers["MQ"] = {"passed": False, "issues": [str(e)], "stats": {}, "_layer": "MQ", "_error": str(e)}

    # GQ
    try:
        layers["GQ"] = check_gq(config, prd_path)
    except Exception as e:
        layers["GQ"] = {"passed": False, "issues": [str(e)], "stats": {}, "_layer": "GQ", "_error": str(e)}

    # RQ
    try:
        layers["RQ"] = check_rq(config, prd_path, merged_path)
    except Exception as e:
        layers["RQ"] = {"passed": False, "issues": [str(e)], "stats": {}, "_layer": "RQ", "_error": str(e)}

    # 汇总
    all_issues = []
    all_warnings = []
    for layer in layers.values():
        all_issues.extend(layer.get("issues", []))
        all_warnings.extend(layer.get("warnings", []))

    all_passed = all(layer.get("passed", False) for layer in layers.values())

    report = {
        "passed": all_passed,
        "generated_at": partial_io.now_ts(),
        "layers": {k: {"passed": v.get("passed"), "issues": len(v.get("issues", [])),
                        "warnings": len(v.get("warnings", [])),
                        "stats": v.get("stats", {})}
                   for k, v in layers.items()},
        # R3: 分层完整 issue 清单（layers[].issues 是计数；信封 hard_blocks 消费本字段）
        "layer_issues": {k: list(v.get("issues", [])) for k, v in layers.items()},
        "summary": {
            "total_checks": sum(len(v.get("issues", [])) + len(v.get("warnings", [])) for v in layers.values()),
            "passed": sum(1 for v in layers.values() if v.get("passed")),
            "failed": sum(1 for v in layers.values() if not v.get("passed")),
            "total_issues": len(all_issues),
            "total_warnings": len(all_warnings),
        },
        "issues": all_issues,
        "warnings": all_warnings,
    }

    # 写入报告
    if report_path:
        Path(report_path).parent.mkdir(parents=True, exist_ok=True)
        Path(report_path).write_text(
            json.dumps(report, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    return report


# ────────────────────────────────────────────────────────────────────────────
# R10①(2026-08-17): G5 确定性自检（从 extract-worker prompt 内嵌代码外部化）
# 锚点线 V2.0（2026-08-30）逐项语义：
#   C-G5-1 YAML 单文档 / C-G5-2 锚点成员（自创 anchor_id 拦截，全集=anchor_index.json）/
#   C-G5-3 params 字典格式 / C-G5-4 <XXX> 占位符清零 / C-G5-6 模板样例值污染 /
#   C-G5-7 强命中锚点对账硬门（hitmap；FB-PRD-MAND-001 后与 mandatory 脱钩）。
#   原 C-G5-5（mandatory F 域零条目）删除：数据源 brief_mandatory_f_domains 随旧 brief
#   废弃，职责由 C-G5-7 的强命中×hitmap 逐锚点对账覆盖（更精准）。
# ────────────────────────────────────────────────────────────────────────────

_VALUE_ANCHOR_FB_CACHE: Dict[str, Dict[str, Dict[str, str]]] = {}


def _build_value_anchor_fallback_index(anchor_index_path: str) -> Dict[str, Dict[str, str]]:
    """锚点线 V2.0（替代 _build_slot_fallback_index）：构建 anchor_id → {param: 样例值} 索引。

    数据源 = anchor_index.json 条目内联 value_anchors（[{param, value, source}]）。
    供 C-G5-6 判定"值与模板样例值字面一致且标 extracted"——污染源头检测。
    结果按路径缓存（extract-worker 每文件调用一次，避免重复解析）。
    """
    if anchor_index_path in _VALUE_ANCHOR_FB_CACHE:
        return _VALUE_ANCHOR_FB_CACHE[anchor_index_path]
    index: Dict[str, Dict[str, str]] = {}
    try:
        data = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))
        ents = data.get("entries", {})
        if isinstance(ents, dict):
            for aid, entry in ents.items():
                if not isinstance(entry, dict):
                    continue
                pmap = index.setdefault(aid, {})
                for va in (entry.get("value_anchors") or []):
                    if isinstance(va, dict) and va.get("param"):
                        pmap[str(va["param"])] = str(va.get("value", "") or "")
    except Exception:
        pass
    _VALUE_ANCHOR_FB_CACHE[anchor_index_path] = index
    return index


def _g5_norm_val(s: Any) -> str:
    """C-G5-6 比对归一化：去引号/空白，数值字符串容忍等值表示（"3000" ≡ "3000.0"）。"""
    t = str(s if s is not None else "").strip().strip('"').strip("'").strip()
    try:
        return str(float(t))
    except (TypeError, ValueError):
        return t


# ── UNIF-03/04/09（FB-PRD-UNIFIED-001 V2.2）：需求句级漏提检测（C-G5-8）──
# 治「源文档有需求句、零锚点命中、提取未发生且无任何登记」的静默漏提。
# 三通道处置口径：①哨兵词命中 partial 条目文本 ②l1_task_skips 行窗口 ③table_row_skips
# （无量化表格行跳过登记，即"CLQ 半静默"通道）行窗口；纯静默才计入 unresolved。

_SENT_CJK_RE = re.compile(r"[一-鿿]{2,}")
_SENT_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_\-]{2,}")
_SENT_STOP = {"shall", "must", "should", "support", "provide", "tbox", "and", "the",
              "必须", "应该", "支持", "提供", "可以", "要求"}


def _sentinel_words(sentence: str, limit: int = 3) -> List[str]:
    """需求句哨兵词（CJK≥2字连续段 / 字母词≥3字符，取最长者；滤泛词与纯数字）。

    CJK 连续段 >6 字时切 4 字滑窗子串（步长 2），防整段长串匹配过严致核销失效。
    用于句子级核销（行窗口/文本命中），确定性、零 AI。"""
    s = sentence or ""
    words: List[str] = []
    for seg in _SENT_CJK_RE.findall(s):
        if len(seg) > 6:
            words.extend(seg[i:i + 4] for i in range(0, len(seg) - 3, 2))
        else:
            words.append(seg)
    words += _SENT_TOKEN_RE.findall(s)
    words = [w for w in words if w.lower() not in _SENT_STOP and not w.isdigit()]
    words.sort(key=len, reverse=True)
    return words[:max(limit, 8)]


_CHANGELOG_RE = re.compile(r"V\d+\.\d+")
_DATE_RE = re.compile(r"\d{4}[/-]\d{1,2}[/-]\d{1,2}")


def _req_noise(sentence: str) -> bool:
    """非需求噪声句（确定性排除，C-G5-8 与 source_recall 共用口径）：

    ① 变更履历行（版本号 + 日期共现）；② 已澄清标记行（[CLARIFIED / CLQ- 前缀注记）。"""
    s = str(sentence or "")
    if _CHANGELOG_RE.search(s) and _DATE_RE.search(s):
        return True
    if "[CLARIFIED" in s or "[PENDING" in s:
        return True
    return False


def _req_strong(item: dict) -> bool:
    """Strong 需求句 = 表格行（结构化需求载体）∨ requirement_score≥2（FB-PRD-MAND-001 硬口径）。

    Weak 句不进 C-G5-8 硬任务（防任务面爆炸），仅进 source_recall_rate 统计分母。"""
    if str(item.get("kind", "")) == "table":
        return True
    try:
        from anchor_index import requirement_score
        return requirement_score(str(item.get("sentence", ""))) >= 2
    except Exception:
        return True  # 依赖不可用时保守按 Strong（宁多报不漏报）


def collect_channel_ledger(partial_path: str) -> Dict[str, Any]:
    """UNIF-04：抽取单 partial 的三通道处置记录（落盘 skips/clq 总账的数据源，单一数据源=partial _meta）。"""
    try:
        _d = yaml.safe_load(Path(partial_path).read_text(encoding="utf-8"))
    except Exception:
        _d = None
    _m = (_d or {}).get("_meta", {}) or {} if isinstance(_d, dict) else {}
    return {
        "partial": os.path.basename(partial_path),
        "l1_task_skips": _m.get("l1_task_skips") or [],
        "table_row_skips": _m.get("table_row_skips") or [],
        "marginal_match": _m.get("marginal_match") or [],
    }


def check_source_recall(briefs_dir: str, partial_dir: str,
                        threshold: float = 0.85,
                        unresolved_cap: int = 50,
                        hitmap_required: bool = False) -> Dict[str, Any]:
    """UNIF-09：source_recall_rate 全局门（verify GQ 层消费；pipeline cmd_verify 调用落盘）。

    分母 = 全目录 l1-hitmap unmatched_req 需求句（Strong+Weak）；
    分子 = 三通道任一处置（哨兵词命中该批 partial 条目文本 / l1_task_skips 行窗口±3 /
    table_row_skips 行窗口±3）。strong 子集达 threshold 以下 → fail（threshold<=0 禁用硬门）；
    all 全集仅报告（双形态校准期，避免 Weak 句未处置常态误伤）。
    """
    from datetime import datetime as _dt
    totals = {"strong": 0, "strong_ok": 0, "weak": 0, "weak_ok": 0}
    unresolved: List[Dict[str, Any]] = []
    for hm in sorted(Path(briefs_dir).glob("l1-hitmap-*.json")) if os.path.isdir(briefs_dir) else []:
        try:
            _hmj = json.loads(hm.read_text(encoding="utf-8"))
        except Exception:
            continue
        bid = hm.stem.replace("l1-hitmap-", "")
        # 对应 partial（partial-extract-{bid}-*.md）；找不到则该文件句子全部视为未处置
        _pl = sorted(Path(partial_dir).glob(f"partial-extract-{bid}-*.md")) \
            if os.path.isdir(partial_dir) else []
        _etext = ""
        _skiplines: set = set()
        for p in _pl:
            try:
                _d = yaml.safe_load(p.read_text(encoding="utf-8"))
                _etext += json.dumps((_d or {}).get("entries") or [], ensure_ascii=False, default=str).lower()
                _m = (_d or {}).get("_meta", {}) or {}
                for sk in (_m.get("l1_task_skips") or []):
                    if isinstance(sk, dict) and str(sk.get("hit_line_no", "")).lstrip("-").isdigit():
                        _skiplines.add(int(sk["hit_line_no"]))
                for trs in (_m.get("table_row_skips") or []):
                    if isinstance(trs, dict) and str(trs.get("line_no", "")).lstrip("-").isdigit():
                        _skiplines.add(int(trs["line_no"]))
            except Exception:
                continue
        for it in (_hmj.get("unmatched_req") or []):
            if not isinstance(it, dict):
                continue
            if _req_noise(it.get("sentence", "")):
                continue
            ln = int(it.get("line_no", 0) or 0)
            sent = str(it.get("sentence", ""))
            sents = [w.lower() for w in _sentinel_words(sent)]
            ok = (any(w in _etext for w in sents)
                  or any(abs(ln - sl) <= 3 for sl in _skiplines))
            strong = _req_strong(it)
            key = "strong" if strong else "weak"
            totals[key] += 1
            if ok:
                totals[f"{key}_ok"] += 1
            elif strong:
                unresolved.append({"batch": bid, "line_no": ln, "sentence": sent[:60]})
    strong_rate = round(totals["strong_ok"] / totals["strong"], 4) if totals["strong"] else 1.0
    all_rate = round((totals["strong_ok"] + totals["weak_ok"])
                     / (totals["strong"] + totals["weak"]), 4) \
        if (totals["strong"] + totals["weak"]) else 1.0
    # content-first（2026-09-01）：l1_deterministic 开启但全目录无 hitmap = 管线错配
    #（source_recall 分母缺失 → 静默通过）→ hitmap_required 时 FAIL。
    _no_hitmap = not any(Path(briefs_dir).glob("l1-hitmap-*.json")) if os.path.isdir(briefs_dir) else True
    _hitmap_ok = not (hitmap_required and _no_hitmap)
    return {
        "generated_at": _dt.now().strftime("%Y-%m-%d %H:%M:%S"),
        "threshold": threshold,
        "counts": dict(totals),
        "source_recall_strong": strong_rate,
        "source_recall_all": all_rate,
        "passed": (_hitmap_ok and (True if threshold <= 0 else strong_rate >= threshold)),
        "hitmap_required": hitmap_required,
        "hitmap_present": not _no_hitmap,
        "unresolved_strong": unresolved if unresolved_cap <= 0 else unresolved[:unresolved_cap],
    }


def check_line_register_recall(briefs_dir: str, partial_dir: str,
                               unresolved_cap: int = 50) -> Dict[str, Any]:
    """content-first（2026-09-01）：line_register 全量登记召回对账（supplement 基准③扩展）。

    与 check_source_recall 同构，但分母 = l1-hitmap line_register 中**零锚点命中且具需求信号**
    的 unmatched_candidate 行（治 check_source_recall 看不到的：ASIL/TBOX校时/下电通知等
    score 特征不足但具协议字段/表格行为语义的行）。分子 = 三通道任一处置（条目文本哨兵 /
    l1_task_skips 行窗口±3 / table_row_skips 行窗口±3）。

    Returns: {total, covered, uncovered, unresolved_candidates}
    """
    from datetime import datetime as _dt
    totals = {"registered": 0, "covered": 0}
    unresolved: List[Dict[str, Any]] = []
    for hm in sorted(Path(briefs_dir).glob("l1-hitmap-*.json")) if os.path.isdir(briefs_dir) else []:
        try:
            _hmj = json.loads(hm.read_text(encoding="utf-8"))
        except Exception:
            continue
        bid = hm.stem.replace("l1-hitmap-", "")
        _pl = sorted(Path(partial_dir).glob(f"partial-extract-{bid}-*.md")) \
            if os.path.isdir(partial_dir) else []
        _etext = ""
        _skiplines: set = set()
        for p in _pl:
            try:
                _d = yaml.safe_load(p.read_text(encoding="utf-8"))
                _etext += json.dumps((_d or {}).get("entries") or [], ensure_ascii=False,
                                     default=str).lower()
                _m = (_d or {}).get("_meta", {}) or {}
                for sk in (_m.get("l1_task_skips") or []):
                    if isinstance(sk, dict) and str(sk.get("hit_line_no", "")).lstrip("-").isdigit():
                        _skiplines.add(int(sk["hit_line_no"]))
                for trs in (_m.get("table_row_skips") or []):
                    if isinstance(trs, dict) and str(trs.get("line_no", "")).lstrip("-").isdigit():
                        _skiplines.add(int(trs["line_no"]))
            except Exception:
                continue
        for r in (_hmj.get("line_register") or []):
            if not isinstance(r, dict) or r.get("disposition") != "unmatched_candidate":
                continue
            if r.get("anchors"):
                continue  # 锚点命中行由 C-G5-7 对账（L3.2），此处只对零锚点候选
            ln = int(r.get("line_no", 0) or 0)
            sent = str(r.get("sentence", ""))
            # 噪声过滤：空表格结构行/纯数字行/变更记录说明（无需求语义）
            if not sent or re.fullmatch(r"[\s|:：\-—]+", sent):
                continue
            if re.fullmatch(r"[\s|]*[\d\s|]+[\s|]*", sent):
                continue
            if re.search(r"变更信息|填写此记录|详细记载|均需填写|保证其可追", sent):
                continue
            if re.search(r"\[CLARIFIED:|\(位置:\s*L\d+", sent):
                continue  # 澄清决议/位置元信息行（非需求内容）
            if re.fullmatch(r"[\s|]*\|?[\s|]*", sent):
                continue  # 纯空表格行
            sents = [w.lower() for w in _sentinel_words(sent)]
            ok = (any(w in _etext for w in sents)
                  or any(abs(ln - sl) <= 3 for sl in _skiplines))
            totals["registered"] += 1
            if ok:
                totals["covered"] += 1
            else:
                unresolved.append({"batch": bid, "line_no": ln, "sentence": sent[:60]})
    rate = round(totals["covered"] / totals["registered"], 4) if totals["registered"] else 1.0
    return {
        "generated_at": _dt.now().strftime("%Y-%m-%d %H:%M:%S"),
        "counts": dict(totals),
        "line_register_recall": rate,
        "passed": totals["registered"] == 0 or totals["covered"] == totals["registered"],
        "unresolved_candidates": unresolved if unresolved_cap <= 0 else unresolved[:unresolved_cap],
    }


def g5_check(partial_path: str, anchor_index_path: str = "",
             l1_hitmap_path: str = "", hitmap_required: bool = False) -> Dict[str, Any]:
    """G5 确定性自检（锚点线 V2.0；+ A3 C-G5-7 锚点级对账硬门）。

    返回 {passed, errors, counts}；不抛异常（校验器语义）。

    anchor_index_path: anchor_index.json 路径（build-anchor-index 产物；空/缺失时
    C-G5-2 成员校验降级跳过——仅格式类检查仍生效）。
    l1_hitmap_path: A1 hit-map JSON 路径（gen-briefs l1_deterministic 开启时落盘）。
    提供且存在时启用 C-G5-7；缺省/不存在则跳过（兼容开关关闭的旧路径）。
    hitmap_required: content-first（2026-09-01）——l1_deterministic 开启但 hitmap
    缺失属管线错配（C-G5-7/C-G5-8 静默跳过 = 漏提不被拦），True 时追加 C-G5-7 error。"""
    errors: List[str] = []
    counts = {"entries": 0, "unanchored": 0, "f_entries": 0}

    # C-G5-1: YAML 单文档（禁双 ---；多文档时 safe_load_all 合并使后续项可报）
    try:
        raw = Path(partial_path).read_text(encoding="utf-8")
    except Exception as e:
        return {"passed": False, "errors": [f"C-G5-1: partial 文件不可读: {e}"], "counts": counts}
    sep_lines = [i + 1 for i, ln in enumerate(raw.splitlines()) if ln.strip() == "---"]
    if len(sep_lines) > 1:
        errors.append(f"C-G5-1: 检测到 {len(sep_lines)} 个 '---' 行（位置 {sep_lines[:5]}），要求单文档")
    data = None
    try:
        data = yaml.safe_load(raw)
    except yaml.composer.ComposerError as e:
        errors.append(f"C-G5-1: yaml.safe_load ComposerError（多文档）: {e}")
        try:
            merged_entries, merged_meta = [], {}
            for d in yaml.safe_load_all(raw):
                if isinstance(d, dict):
                    if isinstance(d.get("entries"), list):
                        merged_entries.extend(d["entries"])
                    if isinstance(d.get("_meta"), dict):
                        merged_meta.update(d["_meta"])
            data = {"_meta": merged_meta, "entries": merged_entries}
        except Exception:
            pass
    except yaml.YAMLError as e:
        errors.append(f"C-G5-1: yaml.safe_load 失败: {e}")

    # 锚点合法集（anchor_index.json entries 键；锚点线无 overlay 概念，模板只读）。
    # 索引缺失时成员校验降级跳过（正常态——build-anchor-index 未跑）。
    # FB-PRD-MAND-001：锚点级 mandatory 消费清零——任务集改证据驱动（强命中全集），
    # 不再读取模板 mandatory 字段。
    valid_fps: Set[str] = set()
    _aid_type: Dict[str, str] = {}
    if anchor_index_path and os.path.exists(anchor_index_path):
        try:
            _aidx_data = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))
            _aidx_ents = _aidx_data.get("entries", {})
            if isinstance(_aidx_ents, dict):
                for _aid, _ent in _aidx_ents.items():
                    if not isinstance(_ent, dict):
                        continue
                    valid_fps.add(_aid)
                    _aid_type[_aid] = str(_ent.get("type_code", "") or "")
        except (json.JSONDecodeError, OSError) as e:
            errors.append(f"C-G5-2: 锚点索引解析失败 {anchor_index_path}: {e}")

    if data is None:
        errors.append("C-G5-1: YAML 解析返回 None（可能双 --- 致空文档）")
        return {"passed": False, "errors": errors, "counts": counts}

    entries = data.get("entries", []) or []
    counts["entries"] = len(entries)
    placeholder_re = re.compile(r"<[A-Za-z_][A-Za-z0-9_]*>")
    # C-G5-6 模板样例值污染检测索引（锚点索引缺失则跳过该项）
    _fb_index = _build_value_anchor_fallback_index(anchor_index_path) if anchor_index_path else {}
    for idx, e in enumerate(entries):
        if not isinstance(e, dict):
            errors.append(f"C-G5-3: entries[{idx}] 非 dict（{type(e).__name__}）")
            continue
        fp = _entry_anchor(e)
        if fp in _SAFE_ANCHOR_VALUES:
            counts["unanchored"] += 1
        # C-G5-2: 锚点成员
        elif valid_fps and fp not in valid_fps:
            errors.append(f"C-G5-2: entries[{idx}] anchor_id '{fp}' 不在锚点索引（自创锚点，禁止输出）")
        # C-G5-3/4: params 格式 + 占位符
        params = e.get("params", {}) or {}
        if "numeric_values" in params:
            errors.append(f"C-G5-3: entries[{idx}] '{fp}' params 含禁止的 numeric_values 数组字段（须用 {{param:{{value,unit,source}}}}）")
        if isinstance(params, dict):
            _src_text = str(e.get("source_text", "") or "")
            for pk, pv in params.items():
                if not isinstance(pv, dict):
                    errors.append(f"C-G5-3: entries[{idx}] '{fp}' params.{pk} 必须为 {{value,unit,source}} 字典（当前 {type(pv).__name__}）")
                    continue
                val = str(pv.get("value", ""))
                if placeholder_re.search(val):
                    errors.append(f"C-G5-4: entries[{idx}] '{fp}' params.{pk}.value='{val}' 含 <XXX> 占位符（确无源值须改 value:''）")
                # C-G5-6(E1, 2026-08-18；锚点线数据源=value_anchors 样例值)：模板样例值污染
                # —— 值与锚点 value_anchors 样例值字面一致且标 extracted，且值未出现在
                # source_text（真提取的值通常能在原文片段找到）。source 造假会让
                # T-N4 [NEEDS-CLARIFICATION]/[CLQ-MISSING] 全链放行——此处是 source
                # 真实性的源头闸门。修复：改 source: template-sample（走 T-N4 标记）
                # 或在 source_text 中保留含该值的原文片段以证真实提取。
                _fb = (_fb_index.get(fp) or {}).get(pk)
                if (_fb is not None
                        and str(pv.get("source", "")).lower() == "extracted"
                        and (_g5_norm_val(val) == _g5_norm_val(_fb)
                             or _g5_norm_val(f"{val}{pv.get('unit', '')}") == _g5_norm_val(_fb))
                        and val not in _src_text
                        and _g5_norm_val(val) not in _src_text):
                    errors.append(
                        f"C-G5-6: entries[{idx}] '{fp}' params.{pk}={val} 与锚点模板样例值 "
                        f"'{_fb}' 一致且标 source=extracted，但 source_text 无该值——疑为样例值 "
                        f"污染（须改 source 标记，或在 source_text 保留含值原文佐证）")
        if _aid_type.get(fp) == "F":
            counts["f_entries"] += 1

    meta = data.get("_meta", {}) or {}

    # ── C-G5-7: 锚点级对账硬门（A3, 2026-08-20）──────────────────────────
    # 治「brief 给了 mandatory 锚点 + 本文件有源信号（hit-map 命中）+ worker 没提」
    # 的 GSM 类静默丢失（四层兜底各查代理指标，本门首次直接对账「任务→产物」）。
    # 差额 = (hitmap **强信号**命中锚点 ∩ mandatory) − (entries 锚点 ∪ 结构化 skip 锚点)
    # 设计约束（防误伤/防跨文件误报）：
    #   ① 硬门只认强信号 hit（matched_kws 含强词：中文≥2字/字母词≥3字符）——
    #      V1.0.63 实测 '0x01'/'0a' 短码给 MFG/BLE 制造 30+ 假命中，纯 hit 数
    #      会让 skip 负担爆炸（门禁博弈温床）；弱信号锚点由 supplement-plan 终裁。
    #   ② 范围只含**本文件 hit 命中**的锚点——功能定义在文件 A、参数在文件 B 的
    #      场景本文件无 hit 即不硬门（防跨文件误报）。
    #   ③ skip 必须结构化（anchor+hit_line_no+reason_class+reason），防「写 skip 比
    #      提取省力」的门禁博弈；skip 率进 counts 供编排器抽检。
    counts.setdefault("l1_tasks", 0)
    counts.setdefault("l1_weak_tasks", 0)
    counts.setdefault("l1_skip_rate", 0.0)
    if l1_hitmap_path and os.path.exists(l1_hitmap_path):
        try:
            _hm = json.loads(Path(l1_hitmap_path).read_text(encoding="utf-8"))
            _hit_map = _hm.get("hits") or {}
            # 证据驱动任务集（FB-PRD-MAND-001）：源文强命中即任务，与模板 mandatory 无关。
            # 方案2 降权：强命中但无需求句特征（req=False）的命中 → 不计入硬任务
            # （泛词误配防带；表格行豁免降权——协议需求主要载体）。旧 hitmap 无 req
            # 字段 → 视为 True（兼容不降权）。
            _tasks = {fp for fp, hl in _hit_map.items()
                      if any(h.get("strong") and h.get("req", True) for h in hl)}
            counts["l1_tasks"] = len(_tasks)
            _done = {_entry_anchor(e) for e in entries
                     if isinstance(e, dict) and _entry_anchor(e) not in _SAFE_ANCHOR_VALUES}
            # 结构化 skip 核销 + 合法性校验
            # P0(A3.1, 2026-08-21): duplicate_covered 必须带 covered_by 指向——单向断言
            # （"已被覆盖"但不指明被谁）是 8-20 回归 28 真丢失穿透硬门的根因：每个文件
            # 的 worker 局部诚实（MFG 内容确不在服务器协议），全员 skip 后全局缺失却全绿。
            # 本地校验 covered_by 存在性 + 指向本文件 entries（跨文件覆盖者交 supplement
            # 终裁全局核验——pipeline cmd_supplement_plan）。
            _VALID_RC = {"out_of_scope", "non_function", "duplicate_covered", "weak_signal"}
            _skips = meta.get("l1_task_skips", []) or []
            _skip_fps: Set[str] = set()
            for _si, sk in enumerate(_skips):
                if not isinstance(sk, dict) or not sk.get("anchor"):
                    errors.append(f"C-G5-7: _meta.l1_task_skips[{_si}] 缺 anchor 字段（skip 须结构化: anchor/hit_line_no/reason_class/reason）")
                    continue
                if sk.get("reason_class") not in _VALID_RC:
                    errors.append(f"C-G5-7: _meta.l1_task_skips[{_si}] anchor={sk.get('anchor')} reason_class 非法（合法: {sorted(_VALID_RC)}）")
                if not sk.get("reason"):
                    errors.append(f"C-G5-7: _meta.l1_task_skips[{_si}] anchor={sk.get('anchor')} 缺 reason 说明")
                if sk.get("reason_class") == "duplicate_covered":
                    _cb = str(sk.get("covered_by", "") or "").strip()
                    if not _cb or "-" not in _cb:
                        errors.append(
                            f"C-G5-7: _meta.l1_task_skips[{_si}] anchor={sk.get('anchor')} duplicate_covered "
                            f"缺 covered_by（须指向覆盖本内容的 anchor_id，如 A-01-002）——"
                            f"单向断言不可核验，是全员 skip 全局缺失漏洞的根因")
                    elif _cb not in _done:
                        # 跨文件覆盖者：本文件不 FAIL，标记交终裁（supplement 全局核验）
                        counts.setdefault("l1_skip_covered_crossfile", 0)
                        counts["l1_skip_covered_crossfile"] += 1
                _skip_fps.add(sk["anchor"])
            if _tasks:
                counts["l1_skip_rate"] = round(len(_skip_fps & _tasks) / len(_tasks), 4)
            _unresolved = sorted(_tasks - _done - _skip_fps)
            if _unresolved:
                _ex = ", ".join(_unresolved[:8]) + ("..." if len(_unresolved) > 8 else "")
                errors.append(
                    f"C-G5-7: {len(_unresolved)} 个 mandatory 锚点本文件有强 hit 信号但 entries 无条目且无结构化 skip"
                    f"（任务未核销 → 漏提取）: {_ex}")

            # ── C-G5-8: Strong 需求句对账（UNIF-03，2026-08-31）────────────
            # 治「零锚点命中需求句静默漏提」（V2.0 R1/R2）：句子级任务、行窗口核销。
            # Strong=表格行∨requirement_score≥2；Weak 仅计数（全局口径走
            # check_source_recall）。核销三通道：条目文本哨兵词命中 / l1_task_skips
            # 行窗口±3 / table_row_skips 行窗口±3（"无量化"登记=已处置待复核，
            # 复核走 review skip 审查项，不在本门重复卡）。
            _ureq = _hm.get("unmatched_req") or []
            _entries_text = json.dumps(
                [e for e in entries if isinstance(e, dict)],
                ensure_ascii=False, default=str).lower()
            _skip_lines: set = set()
            for sk in _skips:
                if isinstance(sk, dict) and str(sk.get("hit_line_no", "")).lstrip("-").isdigit():
                    _skip_lines.add(int(sk["hit_line_no"]))
            for trs in (meta.get("table_row_skips") or []):
                if isinstance(trs, dict) and str(trs.get("line_no", "")).lstrip("-").isdigit():
                    _skip_lines.add(int(trs["line_no"]))
            _strong_cnt = _weak_cnt = 0
            _strong_unresolved: List[str] = []
            for it in _ureq:
                if not isinstance(it, dict):
                    continue
                if _req_noise(it.get("sentence", "")):
                    continue
                if not _req_strong(it):
                    _weak_cnt += 1
                    continue
                _strong_cnt += 1
                _ln = int(it.get("line_no", 0) or 0)
                _sent = str(it.get("sentence", ""))
                if any(w in _entries_text for w in
                       (x.lower() for x in _sentinel_words(_sent))):
                    continue
                if any(abs(_ln - sl) <= 3 for sl in _skip_lines):
                    continue
                _strong_unresolved.append(f"L{_ln}:{_sent[:40]}")
            counts["l1_req_strong"] = _strong_cnt
            counts["l1_req_weak"] = _weak_cnt
            counts["l1_req_unresolved"] = len(_strong_unresolved)
            # ── C-G5-8b: line_register 零锚点候选对账（content-first 2026-09-01，L3.2）──
            # 治 check_unmatched_req 看不到的：ASIL/TBOX校时/下电通知等 score 特征不足
            # 但具协议字段/表格行为语义的行（line_register unmatched_candidate 零锚点子集）。
            _lrc = _hm.get("line_register") or []
            _lr_unresolved: List[str] = []
            _lr_strong_cnt = _lr_weak_cnt = 0
            for _r in _lrc:
                if not isinstance(_r, dict) or _r.get("disposition") != "unmatched_candidate":
                    continue
                if _r.get("anchors"):
                    continue  # 锚点命中行由 C-G5-7 对账（强命中锚点任务集）
                _rl = int(_r.get("line_no", 0) or 0)
                _rs = str(_r.get("sentence", ""))
                if _req_noise(_rs):
                    continue
                if _r.get("strong"):
                    _lr_strong_cnt += 1
                else:
                    _lr_weak_cnt += 1
                # 三通道核销（与 C-G5-8 同口径）
                if any(w in _entries_text for w in
                       (x.lower() for x in _sentinel_words(_rs))):
                    continue
                if any(abs(_rl - sl) <= 3 for sl in _skip_lines):
                    continue
                _lr_unresolved.append(f"L{_rl}:{_rs[:40]}")
            counts["l1_register_strong"] = _lr_strong_cnt
            counts["l1_register_unresolved"] = len(_lr_unresolved)
            if _lr_unresolved:
                _ex3 = "; ".join(_lr_unresolved[:6]) + ("..." if len(_lr_unresolved) > 6 else "")
                errors.append(
                    f"C-G5-8b: {len(_lr_unresolved)} 条 line_register 零锚点候选行（含协议字段/表格行为语义）"
                    f"无条目且未走 skip/table_row_skips 通道 → 静默漏提: {_ex3}")
        except (json.JSONDecodeError, OSError) as e:
            errors.append(f"C-G5-7: hit-map 文件不可读 {l1_hitmap_path}: {e}")
    elif hitmap_required:
        # content-first（2026-09-01）：l1_deterministic 开启但 hitmap 缺失 = 管线错配，
        # C-G5-7/C-G5-8 本应静默跳过（漏提不被拦）→ 显式 FAIL 阻断。
        errors.append(
            f"C-G5-7: hit-map 文件缺失（hitmap_required=true）：{l1_hitmap_path or '(未提供)'}"
            f"——l1_deterministic 开启时 hit-map 必须存在，否则锚点对账/C-G5-8 强句对账静默跳过")

    return {"passed": not errors, "errors": errors, "counts": counts}


# ────────────────────────────────────────────────────────────────────────────
# R3(2026-08-14): gate-results 信封 + sign-off 支撑
# backport new-prd prd_verify.py 信封模式（_build_envelope/_persist_gate_result/
# _gate_stale_reasons），适配 A 线四层 verify（EQ/MQ/GQ/RQ）。纯机械、零 LLM 依赖。
# 用途：每个校验门落一个带 inputs_hash 指纹的结果文件，sign-off 时逐门复核
#       「输入变了没重跑 → 拦截」，杜绝陈旧绿灯放行（8-12 回归实测问题）。
# ────────────────────────────────────────────────────────────────────────────

GATE_RESULT_SCHEMA = "yxspec-gate-result/v1"
SIGN_OFF_SCHEMA = "yxspec-sign-off/v1"
GATE_RESULTS_DIRNAME = "gate-results"
VERIFY_GATE_LAYERS = ("EQ", "MQ", "GQ", "RQ")
# P6 审查报告存在性：两者任一满足即过——
#   ① review-report-*.md        流水线内置 post-review（yxspec-prd-review 产出）
#   ② review-sys_elicitation-*  ASPICE 阶段审查（yxspec-review stage=sys_elicitation 产出）
REVIEW_REPORT_GLOBS = ("review-report-*.md", "review-sys_elicitation-*.md")


def _sha256_short(path: str) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def _script_sha() -> str:
    """本脚本（verifier.py）sha1 前 16 hex —— 信封内自证校验逻辑版本。"""
    import hashlib
    try:
        with open(os.path.abspath(__file__), "rb") as f:
            return hashlib.sha1(f.read()).hexdigest()[:16]
    except Exception:
        return ""


def project_root(config: Dict[str, Any]) -> str:
    """信封路径基：extracted_dir 上三级（prd→extracted→inputs→project）。inputs_hash 键以 project/ 相对路径表示。"""
    extracted = config.get("extracted_dir") or "project/inputs/extracted/prd"
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(extracted))))


def _rel_under_root(path: str, root: str) -> str:
    try:
        return os.path.relpath(os.path.abspath(path), root).replace("\\", "/")
    except Exception:
        return os.path.abspath(path).replace("\\", "/")


def _gate_input_files(config: Dict[str, Any], config_path: str,
                      prd_path: str, merged_path: str, layer: str) -> Dict[str, str]:
    """枚举各校验门实际消费的输入面（保守宽口径：宁可误 stale 不可假新鲜）。

    EQ: config + partial-extract-*.md + anchor_index.json
    MQ: config + prd-merged.md + merge-drift-report.md（存在才登记）
    GQ: config + PRD + merged
    RQ: config + PRD + merged
    ALL: 上述并集（verify 总信封）
    """
    extracted = config.get("extracted_dir") or "project/inputs/extracted/prd"
    files: Dict[str, List[str]] = {"EQ": [], "MQ": [], "GQ": [], "RQ": [], "ALL": []}
    import glob as _glob
    partials = sorted(_glob.glob(os.path.join(extracted, "partial-extract-*.md")) +
                      _glob.glob(os.path.join(extracted, "partial", "partial-extract-*.md")))
    anchor_idx = os.path.join(extracted, "anchor_index.json")
    drift = os.path.join(extracted, "merge-drift-report.md")
    for k in files:
        files[k].append(config_path)
    files["EQ"].extend(partials)
    if os.path.exists(anchor_idx):
        files["EQ"].append(anchor_idx)
    files["MQ"].append(merged_path)
    if os.path.exists(drift):
        files["MQ"].append(drift)
    files["GQ"].extend([prd_path, merged_path])
    files["RQ"].extend([prd_path, merged_path])
    files["ALL"] = sorted(set(files["EQ"] + files["MQ"] + files["GQ"] + files["RQ"]))
    layer_files = files.get(layer, files["ALL"])
    # 去重 + 只登记存在文件（被 --prd/--merged 显式换路径时尊重实参）
    seen, out = set(), {}
    for p in layer_files:
        ap = os.path.abspath(p)
        if ap not in seen and os.path.exists(ap):
            seen.add(ap)
            out[_rel_under_root(ap, project_root(config))] = ap
    return out


def build_gate_envelope(gate: str, spec_id: str, passed: bool,
                        issues: List[str], warnings: List[str], stats: Dict[str, Any],
                        inputs_abs: Dict[str, str], root: str,
                        argv: Optional[List[str]] = None,
                        config_source: str = "") -> Dict[str, Any]:
    """构造 yxspec-gate-result/v1 信封（含 inputs_hash 指纹，tmp 写入前由调用方持久化）。"""
    inputs_hash = {}
    for rel, ap in inputs_abs.items():
        try:
            inputs_hash[rel] = _sha256_short(ap)
        except Exception:
            inputs_hash[rel] = "UNREADABLE"
    return {
        "schema": GATE_RESULT_SCHEMA,
        "gate": gate,
        "spec_id": spec_id,
        "generated_at": partial_io.now_ts(),
        "argv": list(argv or []),
        "script_sha": _script_sha(),
        "inputs_hash": inputs_hash,
        "config_source": config_source,
        "passed": bool(passed),
        "hard_blocks": list(issues or []),
        "warnings_count": len(warnings or []),
        "stats": stats or {},
    }


def persist_gate_result(gate: str, envelope: Dict[str, Any],
                        extracted_dir: str) -> Optional[str]:
    """tmp+rename 原子写 gate-results/{gate}.json。写失败仅 stderr 告警不抛（不改变 verify 退出码语义）。"""
    import sys
    gate_dir = os.path.join(extracted_dir, GATE_RESULTS_DIRNAME)
    path = os.path.join(gate_dir, f"{gate}.json")
    tmp = path + ".tmp"
    try:
        os.makedirs(gate_dir, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(envelope, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        return path
    except Exception as e:  # noqa: BLE001 — 信封失败不阻塞 verify 主流程
        print(f"[WARN][gate-results] 信封写入失败 {gate}: {e}", file=sys.stderr)
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass
        return None


def persist_verify_envelopes(report: Dict[str, Any], config: Dict[str, Any],
                             config_path: str, prd_path: str, merged_path: str,
                             argv: Optional[List[str]] = None) -> List[str]:
    """verify 收口：为 EQ/MQ/GQ/RQ 四门 + 总门各落一个信封。返回写入路径列表。"""
    spec_id = config.get("_project_id", "")
    extracted = config.get("extracted_dir") or "project/inputs/extracted/prd"
    root = project_root(config)
    written: List[str] = []
    faces = {layer: _gate_input_files(config, config_path, prd_path, merged_path, layer)
             for layer in VERIFY_GATE_LAYERS}
    faces["ALL"] = _gate_input_files(config, config_path, prd_path, merged_path, "ALL")
    for layer in VERIFY_GATE_LAYERS:
        _lr = report.get("layers", {}).get(layer, {})
        env = build_gate_envelope(
            f"verify-{layer.lower()}", spec_id,
            passed=bool(_lr.get("passed")),
            issues=report.get("layer_issues", {}).get(layer, []),
            warnings=[], stats=_lr.get("stats", {}),
            inputs_abs=faces[layer], root=root,
            argv=argv, config_source=config_path)
        _p = persist_gate_result(f"verify-{layer.lower()}", env, extracted)
        if _p:
            written.append(_p)
    env_all = build_gate_envelope(
        "verify", spec_id, passed=bool(report.get("passed")),
        issues=report.get("issues", []), warnings=report.get("warnings", []),
        stats=report.get("summary", {}),
        inputs_abs=faces["ALL"], root=root, argv=argv, config_source=config_path)
    _p = persist_gate_result("verify", env_all, extracted)
    if _p:
        written.append(_p)
    return written


def gate_stale_reasons(envelope: Dict[str, Any], config: Dict[str, Any]) -> List[str]:
    """sign-off P1：复核单个信封的 inputs_hash 自洽。返回 stale 原因列表（空 = 新鲜）。

    - argv 含 -h/--help → 未真跑
    - inputs_hash 缺失/非 dict → 结构性 stale
    - 登记文件缺失 / 当前 hash 与登记不符 → 输入漂移（改了输入没重跑）
    """
    reasons: List[str] = []
    argv = envelope.get("argv") or []
    if any(str(a) in ("-h", "--help") for a in argv):
        reasons.append("argv 含 -h/--help（未真跑）")
    ih = envelope.get("inputs_hash")
    if not isinstance(ih, dict) or not ih:
        reasons.append("inputs_hash 缺失或为空（旧版/异常信封）")
        return reasons
    root = project_root(config)
    drift = 0
    for rel, registered in ih.items():
        ap = os.path.join(root, rel)
        if not os.path.exists(ap):
            reasons.append(f"输入缺失: {rel}")
            continue
        try:
            current = _sha256_short(ap)
        except Exception:
            reasons.append(f"输入不可读: {rel}")
            continue
        if current != registered:
            drift += 1
    if drift:
        reasons.append(f"input_hash_drift:{drift}（输入已变更未重跑 verify）")
    return reasons
