"""merger.py — PRD 确定性合并引擎（V9.1 锚点线）。

替代 yxspec-prd-merge-worker ×4 + yxspec-prd-merge-finalizer。
核心算法（主键 = anchor_id，数据源唯一入口 anchor_index.load_anchor_templates）：
  1. 加载全量 partial-extract-*.md 条目
  2. 按 anchor_id 的域 (type_code + domain 类别 id) 分组
  3. 域内去重: 同 anchor_id + 同 derived_from section → 合并(叠加来源)
                     同 anchor_id + 不同 section + 同归一化标题 → 合并(N29，保 _merged_sources 防语义丢失)
                     同 anchor_id + 跨源取值不同 → 保双值(不合并)
  4. 分配 MERGED 占位 ID: MERGED-{TYPE}-{domain}-{seq:03d}
     （fc 码推迟到 pipeline.py splice-prd 在章节排序确定后统一分配）
  5. F3 AC 覆盖契约标注（_ac_contract）— 唯一的 AC 完整性保障
  6. 组装 prd-merged.md

F2（_split_compound_params）已废弃删除 — F3 的 _ac_contract 标注 + Generate Worker 的 AC 富化
取代了按 unit 拆分条目的旧方案。

UNMATCHED 安全网（anchor-common.yaml unmatched_safety_net；V9.1）：
  anchor_id 缺失/为 UNMATCHED 的条目仅标记 + 计数 + 追加到合并结果末尾，
  供下游 A.2 开放问题表人工裁决；本模块不再尝试自动归锚（auto-anchor 已随树废弃）。

去重原则（严格唯一性架构，2026-08-11；N29 对齐 / reverse T-N3·D4 保双值）:
  - 同锚点 + 同归一化标题 → **无损折叠为 1 条**（Layer 1，严格唯一性）：
      params 全 key 并集，每 key 权威主值(extracted>fallback) + 其余进 _value_alternatives；
      derived_from 全叠加；低置信描述进 _merged_sources。零丢失（_assert_collapse_lossless 兜底）。
  - 同锚点 + 不同归一化标题 → 不折叠，各保留（待人工裁决：折叠/拆锚点/重映射）
  - 取值差异不再"保双值"（reverse T-N3/D4）→ 唯一性 > 双值；值进 _value_alternatives 不丢
  - 不确定场景（标题相似但非同标题） → 标记 [POTENTIAL-DUP] 保留两条，不丢弃
  唯一性不变式由 verify 锚点唯一性检查门控强制；零丢失由 collapse_loss_report 门控强制。
"""

from __future__ import annotations
import json
import os
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import yaml

import anchor_index
import partial_io


# ── Section 格式标准化（修复跨 Worker section 格式不一致导致去重失败） ───

def _normalize_section(sec: str) -> str:
    """标准化 section 引用格式。

    不同 Extract Worker 可能输出不同格式的 section 引用：
      - Worker A: "§5.2" / "§6.4.1" (Unicode § 符号)
      - Worker B: "S5.2" / "S6.4.1" (ASCII S 前缀)
      - 部分 Worker: "5.2" / "6.4.1" (纯数字)

    统一标准化为 "§N.N[.N]" 格式，确保跨 batch 去重时能正确匹配同章节。
    """
    if not sec:
        return "unknown"
    # 去除前后空白
    sec = sec.strip()
    # 移除已有的 § 或 S 前缀
    cleaned = sec.lstrip("§S")
    # 统一添加 § 前缀
    return f"§{cleaned}"


# ── 标题相似度辅助（增强去重精度） ────────────────────────────────────────

def _title_similarity(t1: str, t2: str) -> float:
    """Token 级 Jaccard 相似度。

    中文按字符 bigram，英文/数字按 word token。
    返回值 [0.0, 1.0]，阈值 >= 0.7 标记 POTENTIAL-DUP。
    """
    def _tokens(s: str) -> Set[str]:
        # 中文: character bigrams
        bigrams = set()
        chars = list(s)
        for i in range(len(chars) - 1):
            bigrams.add(chars[i] + chars[i + 1])
        # 英文/数字: split by non-alphanumeric
        words = set(re.findall(r'[A-Za-z0-9]+', s.lower()))
        return bigrams | words

    t1_set, t2_set = _tokens(t1), _tokens(t2)
    if not t1_set or not t2_set:
        return 0.0
    return len(t1_set & t2_set) / len(t1_set | t2_set)


# W2(2026-08-18): 折叠语义发散检测 ——"同锚点+同归一化标题"组内描述差异度。
# 低于阈值的组说明"同标题不同功能"被折叠（N_BMS 多包并入单包、MQTT-HEARTBEAT 3合1 模式），
# 次要语义只进 _merged_sources 不进正文 → 必须登记 A.2 供人工拆分锚点裁决。
#
# W2-R1(2026-08-18 晚，真实回归修正)：首版用描述 bigram Jaccard（阈值 0.35）在真实数据上
# 29/29 全误报——同功能不同 worker 措辞的正常 Jaccard 就在 0.10~0.25 区间，与"不同功能"
# 无法区分。特征空间不行，非阈值问题。改用**硬 token 集合**（0x 指令码 / TL_ topic /
# N_BMS 类通道名 / CLQ 编号）：同功能折叠的硬 token 天然高重叠（同含 0x30F2/0x02），
# 不同功能（单包 BMS_TLVINFO vs 多包 N_BMS_TLVINFO）硬 token 不同 → 低重叠。
# 任一方描述无硬 token → 不判定（保守，宁漏报不误报——漏报由 golden set 断言兜底）。
_SEMANTIC_DIVERGENCE_THRESHOLD = 0.30

_HARD_TOKEN_RE = re.compile(
    r"0[xX][0-9A-Fa-f]{2,4}"          # 0x 指令码/寄存器码
    r"|TL_[SA]/[A-Z0-9_]+"            # MQTT topic
    r"|N_BMS[A-Z_]*"                  # 多包通道名
    r"|BMS_TLVINFO|GB_ALARM|CHARGER_SERIALINFO|BMS_SERIALINFO|BMS_RAWINFO"  # topic 变体
    r"|CLQ-\d+|OI-\d+|AMB-\d+"        # 决议编号
)


def _hard_token_set(desc: str) -> Set[str]:
    """描述中的硬 token 集合（指令码/topic/通道名/决议号——区分功能的强信号）。"""
    return set(m.group(0).upper() for m in _HARD_TOKEN_RE.finditer(str(desc or "")))


def _semantic_divergence_score(entries: List[Dict[str, Any]]) -> Optional[float]:
    """组内 pairwise 硬 token Jaccard 的最小值（最强发散对）。

    返回 None = 不判定（组内 <2 条，或任一描述无硬 token——保守跳过）。
    W2-R1: 仅硬 token 可判定；描述文本 Jaccard 已证实无区分度（29/29 误报实证）。
    """
    if len(entries) < 2:
        return None
    token_sets = [_hard_token_set(e.get("description", "")) for e in entries]
    if any(not ts for ts in token_sets):
        return None  # 无硬 token 不判定（宁漏报，golden set 断言兜底）
    min_j = 1.0
    for i in range(len(token_sets)):
        for j in range(i + 1, len(token_sets)):
            a, b = token_sets[i], token_sets[j]
            jaccard = len(a & b) / len(a | b) if (a | b) else 1.0
            min_j = min(min_j, jaccard)
    return min_j


def resolve_potential_dups(
    dup_records: List[Dict[str, Any]],
    entries: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """N3 批量裁决：跨 section POTENTIAL-DUP → auto_merge / manual_review。

    确定性裁决规则（不依赖 LLM，可直接批量执行）：
      - 标题 sim>=0.85 且 描述字符集 Jaccard>=0.60 → auto_merge(high)
      - 标题 sim>=0.80 且 描述 Jaccard>=0.45 → auto_merge(medium)
      - 其余 → manual_review（保留人工审核，不自动合并）
    判 auto_merge 的重复对由编排器/人工按清单执行合并（叠加 derived_from），
    本函数只产出裁决清单不改数据（保审计可回滚，merge-drift-report 留痕）。
    """
    def _char_jaccard(a: str, b: str) -> float:
        if not a or not b:
            return 0.0
        sa, sb = set(a), set(b)
        u = sa | sb
        return len(sa & sb) / len(u) if u else 0.0

    by_id: Dict[str, Dict[str, Any]] = {}
    for e in entries or []:
        tid = e.get("temp_id", "") or e.get("req_id", "")
        if tid:
            by_id[tid] = e

    results: List[Dict[str, Any]] = []
    for d in dup_records or []:
        e1 = by_id.get(d.get("temp_id_1", ""), {})
        e2 = by_id.get(d.get("temp_id_2", ""), {})
        desc1 = str(e1.get("description", "") or "")
        desc2 = str(e2.get("description", "") or "")
        sim = float(d.get("similarity", 0.0))
        dsim = _char_jaccard(desc1, desc2)
        if sim >= 0.85 and dsim >= 0.60:
            verdict, conf = "auto_merge", "high"
        elif sim >= 0.80 and dsim >= 0.45:
            verdict, conf = "auto_merge", "medium"
        else:
            verdict, conf = "manual_review", "low"
        results.append({
            "anchor_id": d.get("anchor_id", ""),
            "temp_id_1": d.get("temp_id_1", ""),
            "temp_id_2": d.get("temp_id_2", ""),
            "title_1": d.get("title_1", ""),
            "title_2": d.get("title_2", ""),
            "similarity": round(sim, 3),
            "desc_similarity": round(dsim, 3),
            "section_1": d.get("section_1", ""),
            "section_2": d.get("section_2", ""),
            "verdict": verdict,
            "confidence": conf,
            "reason": (
                f"标题相似{sim:.0%}+描述重叠{dsim:.0%}，证据{'强' if conf == 'high' else '中'}可自动合并"
                if verdict == "auto_merge"
                else f"标题相似{sim:.0%}+描述重叠{dsim:.0%}，证据不足需人工审核"
            ),
        })
    return results


# ── T 型条目确定性派生 ───────────────────────────────────────────────

# 派生规则文件路径（相对于项目根目录）
_T_DERIVATION_RULES_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "t_derivation_rules.yaml",
)


def _entry_source_files(e: Dict[str, Any]) -> Set[str]:
    """提取条目来源源文件集合（跨源冲突判定用）。"""
    files: Set[str] = set()
    d = e.get("derived_from", [])
    if isinstance(d, dict):
        d = [d]
    for s in (d or []):
        if isinstance(s, dict):
            f = s.get("source_path", "") or s.get("file", "")
            if f:
                files.add(f)
        elif isinstance(s, str):
            files.add(s)
    return files


def _norm_desc(e: Dict[str, Any]) -> str:
    """归一化描述用于跨源值差异比较。"""
    return re.sub(r"[\s\-_/:：,，。.()（）]+", "", str(e.get("description", ""))).lower()


def _is_cross_source_conflict(entries: List[Dict[str, Any]]) -> bool:
    """同 anchor_id + 同标题组内：跨不同源文件且描述不同 → 跨源冲突（保双值）。"""
    if len(entries) < 2:
        return False
    all_files: Set[str] = set()
    descs: Set[str] = set()
    for e in entries:
        all_files.update(_entry_source_files(e))
        descs.add(_norm_desc(e))
    return len(all_files) >= 2 and len(descs) >= 2


# N1(2026-08-12): 试验核心词表——用于 T-DERIVE 派生去重（避免同试验直提+派生双轨）
_TEST_KEYWORDS = [
    "盐雾", "振动", "冲击", "跌落", "拉脱", "拉拔", "温度循环", "高低温冲击",
    "湿热", "高温", "低温", "老化", "耐久", "防水", "防尘", "燃烧", "阻燃",
]


def _test_name_key(title: str) -> str:
    """从试验标题提取核心词（盐雾/振动/冲击/拉脱…），用于语义去重。

    无已知关键词时返回空串（回退精确 anchor_id 去重）。多关键词命中取首个
    （"机械振动"→振动；"盐雾(Ka)试验"→盐雾）。
    """
    t = str(title or "")
    for kw in _TEST_KEYWORDS:
        if kw in t:
            return kw
    return ""


def _anchor_domain(aid: str) -> str:
    """S8(2026-08-13)·锚点线: 从锚点 ID 提取类别域段（T-04-001 → 04）。

    用于 T-DERIVE 同域去重约束，避免跨域同字面核心词误杀（机械冲击 vs 高低温/热冲击
    共享"冲击"二字 → 旧逻辑把机械冲击当温度循环重复项误杀，§7.7 缺机械冲击试验）。
    非锚点 ID 格式返回空串。
    """
    s = str(aid or "")
    parts = s.split("-")
    if len(parts) >= 3 and parts[0] in "FPHMTR" and parts[0]:
        return parts[1]
    return ""


def _cross_type_dup_detect(merged_entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """N2(2026-08-12): 跨 type_code 同参数去重检测（advisory，不自动合并）。

    扫描同 (value, unit) 出现在多个 type_code 的条目（如直流电压 P+H 都有 12V，
    防护 IPX6 跨 M/P/R）。返回跨类重复清单供 A.2 OI 人工裁决。

    保守判定（避免误合并不同语境）：
      - value 必须含数字（排除纯文本描述）
      - value 长度 ≤ 16（排除长描述串）
      - unit 非空
      - value+unit 在 >1 个 type_code 出现
    不自动合并——P 直流电压 vs H 电源硬件同值可能语义不同，留人工裁决（OI 通道）。
    """
    import re as _re
    groups: Dict = {}
    for e in merged_entries:
        aid = str(e.get("anchor_id", "") or e.get("fingerprint", "") or "")
        if aid in ("", "UNMATCHED"):
            continue
        tc = e.get("_type_code") or (aid[0] if aid[:1] in "FPHMTR" else "?")
        params = e.get("params", {}) or {}
        if not isinstance(params, dict):
            continue
        for _pk, pv in params.items():
            if not isinstance(pv, dict):
                continue
            val = str(pv.get("value", "")).strip()
            unit = str(pv.get("unit", "")).strip()
            if not val or not unit or len(val) > 16:
                continue
            if not _re.search(r"\d", val):
                continue  # 必须含数字
            key = (val.lower(), unit.lower())
            groups.setdefault(key, {}).setdefault(tc, set()).add(
                f"{e.get('temp_id', '')}|{aid}")
    findings = []
    for (val, unit), tc_map in groups.items():
        if len(tc_map) > 1:
            findings.append({
                "value": val, "unit": unit,
                "type_codes": sorted(tc_map.keys()),
                "entries": {tc: sorted(s) for tc, s in tc_map.items()},
            })
    return findings


def _cross_domain_dup_detect(
    merged_entries: List[Dict[str, Any]],
    threshold: float = 0.7,
    exemptions: Optional[List[List[str]]] = None,
) -> List[Dict[str, Any]]:
    """W6(2026-08-18): 同 type 跨域重复检测（S8 同域与 F4 跨类之间的作用域空白）。

    同 type_code 不同 _domain 的条目对，标题相似度 ≥ 阈值 → 疑似域间重复
    （010007 参数设置 TSP域 vs 090005 参数域 模式）。只标记不自动合并：
    域边界条目可能合法双条目（协议文档多域交叉章节常态），人工定主从。

    exemptions: [[title_key_1, title_key_2]] 已裁决豁免对（title_key 为归一化标题，
    裁决结果持久化，一次裁决不再重复标记）。
    """
    _ex = set()
    for pair in (exemptions or []):
        if len(pair) == 2:
            _ex.add((min(pair[0], pair[1]), max(pair[0], pair[1])))

    # 同 type 分桶（跳过 UNMATCHED）
    by_type: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for e in merged_entries:
        aid = str(e.get("anchor_id", "") or e.get("fingerprint", "") or "")
        if aid in ("", "UNMATCHED"):
            continue
        tc = e.get("_type_code") or (aid[0] if aid[:1] in "FPHMTR" else "?")
        by_type[tc].append(e)

    def _tkey(t: str) -> str:
        return re.sub(r"[\s\-_/:：,，。.()（）]+", "", str(t)).lower()

    findings = []
    for tc, es in by_type.items():
        for i in range(len(es)):
            for j in range(i + 1, len(es)):
                e1, e2 = es[i], es[j]
                if e1.get("_domain") == e2.get("_domain"):
                    continue
                sim = _title_similarity(str(e1.get("title", "")), str(e2.get("title", "")))
                if sim < threshold:
                    continue
                k1, k2 = _tkey(e1.get("title", "")), _tkey(e2.get("title", ""))
                if (min(k1, k2), max(k1, k2)) in _ex:
                    continue
                findings.append({
                    "type_code": tc,
                    "title_1": str(e1.get("title", "")),
                    "title_2": str(e2.get("title", "")),
                    "domain_1": e1.get("_domain", "?"),
                    "domain_2": e2.get("_domain", "?"),
                    "req_1": e1.get("req_id") or e1.get("temp_id", "?"),
                    "req_2": e2.get("req_id") or e2.get("temp_id", "?"),
                    "similarity": round(sim, 3),
                })
                e1.setdefault("_potential_cross_domain_dup", []).append(e2.get("temp_id", "?"))
                e2.setdefault("_potential_cross_domain_dup", []).append(e1.get("temp_id", "?"))
    return findings


def _cross_type_absorption_detect(merged_entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """W3(2026-08-18): 跨 type 吸收检测——同源文本出现在多个 type_code 的条目组。

    客户规格书"§3 参数表 + §4.1 功能清单"双写同一功能时，extract 各 worker 分别
    归 P/F → 双条目共存（AGPS 模式的双侧形态）。本检测登记该事件供 ADL pending
    裁决（F/P 双视角互引或显式裁决单边）；单侧吸收（F 缺失）由 W8 golden set
    断言（expect_type）抓——两者互补，本函数只做确定性可判的部分。

    判定：source_text 归一化后完全相同（不同 worker 抄同一段原文）→ 跨 type 分组。
    相似度判（>0.8）成本 O(n²) 且误报高，不用；同源原文相同是强信号。
    """
    def _n(t: str) -> str:
        return re.sub(r"\s+", "", str(t or ""))[:200]

    by_src: Dict[str, Dict[str, Dict[str, Any]]] = {}
    for e in merged_entries:
        src = _n(e.get("source_text", ""))
        if len(src) < 20:  # 太短无区分性
            continue
        aid = str(e.get("anchor_id", "") or e.get("fingerprint", "") or "")
        if aid in ("", "UNMATCHED"):
            continue
        tc = e.get("_type_code") or (aid[0] if aid[:1] in "FPHMTR" else "?")
        by_src.setdefault(src, {}).setdefault(tc, e)

    findings = []
    for src, tc_map in by_src.items():
        if len(tc_map) < 2:
            continue
        tcs = sorted(tc_map.keys())
        # F 与 P/H 共存是最高风险组合（功能语义被属性条目吸收/分裂）
        findings.append({
            "type_codes": tcs,
            "source_excerpt": src[:120],
            "entries": {tc: (e.get("req_id") or e.get("temp_id", "?")) for tc, e in tc_map.items()},
            "titles": {tc: str(e.get("title", ""))[:50] for tc, e in tc_map.items()},
        })
    return findings


def _derive_t_entries(merged_entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """基于 P/M 型条目确定性派生 T 型试验条目。

    读取 t_derivation_rules.yaml（锚点线字段：trigger_anchor_id / derived.anchor_id，
    值为锚点 ID 如 P-02-001 → T-04-001），对每条规则:
      1. 检查 merged_entries 中是否存在触发锚点条目 (trigger_anchor_id)
      2. 检查 merged_entries 中是否已存在派生条目 (derived.anchor_id)
      3. 若触发存在且派生不存在，创建新的 T 条目

    派生条目带 [T-DERIVED] tag 和 derived_from 追溯。

    Returns:
        dedup_log 条目列表（用于记录派生操作）
    """
    rules_path = _T_DERIVATION_RULES_PATH
    if not os.path.exists(rules_path):
        return []

    with open(rules_path, encoding="utf-8") as f:
        rules_data = yaml.safe_load(f)

    rules = rules_data.get("rules", []) if rules_data else []
    if not rules:
        return []

    # 构建已有锚点 ID 集合
    existing_aids: Set[str] = set()
    for e in merged_entries:
        aid = str(e.get("anchor_id", "") or "")
        if aid:
            existing_aids.add(aid)

    # 构建可触发锚点 → entry 的映射（取第一个匹配条目作为 derived_from 源）
    trigger_map: Dict[str, Dict[str, Any]] = {}
    for e in merged_entries:
        aid = str(e.get("anchor_id", "") or "")
        if aid and aid not in trigger_map:
            trigger_map[aid] = e

    derived_log: List[Dict[str, Any]] = []
    derived_count = 0

    for rule in rules:
        trigger_aid = str(rule.get("trigger_anchor_id", "") or "")
        if not trigger_aid:
            continue

        derived_aid = str((rule.get("derived", {}) or {}).get("anchor_id", "") or "")
        if not derived_aid:
            continue

        # 检查触发条件: trigger anchor 是否存在
        if trigger_aid not in trigger_map:
            continue

        # 检查派生目标是否已存在
        if derived_aid in existing_aids:
            continue

        # 可选: 检查触发条目的描述是否包含指定关键词
        trigger_entry = trigger_map[trigger_aid]
        desc_contains = rule.get("trigger_desc_contains", "")
        if desc_contains:
            desc_text = str(trigger_entry.get("description", ""))
            title_text = str(trigger_entry.get("title", ""))
            combined = f"{title_text} {desc_text}".lower()
            keywords = [kw.strip() for kw in desc_contains.split("|")]
            if not any(kw.lower() in combined for kw in keywords):
                continue

        # N1 修复(2026-08-12): 试验名语义去重——worker 可能直提同试验的 T 条目
        # （不同锚点，如 T-04-003 vs 规则 T-04-005），精确 anchor_id 去重不拦 →
        # §7 双轨（盐雾/振动/拉脱 各 2 条）。按试验核心词匹配：同试验已有 T 条目则跳过派生。
        derived_title = rule["derived"].get("title", "")
        derived_key = _test_name_key(derived_title)
        if derived_key:
            _derived_dom = _anchor_domain(derived_aid)  # S8: 同域约束
            dup_aid = ""
            for e in merged_entries:
                _eaid = str(e.get("anchor_id", "") or "")
                if not _eaid.startswith("T-"):
                    continue
                # S8(2026-08-13): 必须同域（T-04-* 只与 T-04-* 去重），避免跨域同字面
                # 核心词误杀（机械冲击 vs 高低温冲击共享"冲击"→旧逻辑误杀机械冲击）
                if _derived_dom and _anchor_domain(_eaid) != _derived_dom:
                    continue
                if _test_name_key(e.get("title", "") or e.get("name", "")) == derived_key:
                    dup_aid = _eaid
                    break
            if dup_aid:
                derived_log.append({
                    "action": "t_derive_skip_semantic_dup",
                    "rule_trigger": trigger_aid,
                    "derived_anchor_id": derived_aid,
                    "skipped_due_to": dup_aid,
                    "reason": f"同域[{_derived_dom}]同试验核心词[{derived_key}]已有 T 条目 {dup_aid}，跳过派生避免双轨",
                })
                continue

        # 创建派生条目
        d = rule["derived"]
        source_req_id = trigger_entry.get("temp_id", "DERIVED")
        derived_count += 1
        temp_id = f"T-DERIVED-{derived_count:03d}"

        new_entry = {
            "temp_id": temp_id,
            "anchor_id": derived_aid,
            "title": d.get("title", derived_aid),
            "description": d.get("description", ""),
            "source_text": f"[T-DERIVED from {trigger_aid}] {trigger_entry.get('title', '')}: {str(trigger_entry.get('description', ''))[:200]}",
            "acceptance_criteria": d.get("acceptance_criteria", "PASS/FAIL"),
            "priority": "MUST",
            "confidence": 0.85,
            "derived_from": [
                {
                    "file": trigger_entry.get("_source_file", "unknown"),
                    "section": "T-DERIVED",
                    "source_path": f"derived from {trigger_aid}",
                }
            ],
            "params": {
                "standard_ref": d.get("standard_ref", ""),
                "derivation_rule": rule.get("id", ""),
                "derived_from_anchor": trigger_aid,
            },
            "tags": ["[T-DERIVED]", f"[DERIVED-FROM:{trigger_aid}]"],
            "_type_code": "T",
            "_domain": _anchor_domain(derived_aid) or "UNKNOWN",
            "_source_file": f"T-DERIVATION-RULE:{rule.get('id', '?')}",
            "_derived": True,
        }
        merged_entries.append(new_entry)
        existing_aids.add(derived_aid)

        derived_log.append({
            "anchor_id": derived_aid,
            "action": "derived",
            "source_count": 1,
            "merged_from": [temp_id],
            "sections": ["T-DERIVED"],
            "reason": f"规则 {rule.get('id','?')}: {trigger_aid} -> {derived_aid}",
        })

    return derived_log


# ──────────────────────────────────────────────────────────────────────


def merge(
    partial_dir: str,
    batch_plan_path: str,
    anchor_templates_dir: str,
    product_type: str,
    out_merged: str,
    out_drift: Optional[str] = None,
    domain_dup_exemptions: Optional[List[List[str]]] = None,
) -> Dict[str, Any]:
    """执行确定性合并，输出 prd-merged.md。

    Args:
        partial_dir: partial-extract-*.md 文件所在目录
        batch_plan_path: batch-plan.yaml 路径
        anchor_templates_dir: 锚点模板目录（@pkg/templates/anchor-templates）
        product_type: 产品形态（tbox/bcm/ic，选功能锚点模板）
        out_merged: prd-merged.md 输出路径
        out_drift: merge-drift-report.md 输出路径（可选）
        domain_dup_exemptions: W6 已裁决跨域重复豁免对

    Returns:
        {merged_count, type_breakdown, dedup_log, drift_summary}
    """
    # 1. 加载锚点模板索引 + batch-plan
    anchor_idx, _kw_index, _domains, _meta = anchor_index.load_anchor_templates(
        anchor_templates_dir, product_type)
    plan = yaml.safe_load(Path(batch_plan_path).read_text(encoding="utf-8"))

    if not plan or "numbering" not in plan:
        raise ValueError(f"batch-plan.yaml 格式异常：缺少 numbering 段")

    numbering = plan["numbering"]

    # 2. 加载全量 partial-extract 条目
    partial_path = Path(partial_dir)
    if not partial_path.exists():
        raise FileNotFoundError(f"partial 目录不存在：{partial_dir}")

    all_entries: List[Dict[str, Any]] = []
    for f in sorted(partial_path.glob("partial-extract-*.md")):
        entries = partial_io.load_partial_entries(str(f))
        for e in entries:
            e["_source_file"] = str(f)
        all_entries.extend(entries)

    extract_count = len(all_entries)
    if extract_count == 0:
        raise ValueError(f"partial 目录无有效条目：{partial_dir}")

    # 3. 按 anchor_id 分组（缺失/UNMATCHED → UNMATCHED 安全网桶）
    anchor_groups: Dict[str, List[Dict]] = defaultdict(list)
    for e in all_entries:
        aid = str(e.get("anchor_id", "") or "") or "UNMATCHED"
        anchor_groups[aid].append(e)

    # 4. 去重 + 合并
    merged_entries: List[Dict[str, Any]] = []
    dedup_log: List[Dict] = []
    unmatched: List[Dict] = []
    cross_source_conflicts: List[Dict] = []
    semantic_divergences: List[Dict] = []  # W2: 折叠语义发散（待人工拆分锚点）

    for aid, group in sorted(anchor_groups.items()):
        if aid == "UNMATCHED":
            for e in group:
                e["_dedup_status"] = "unmatched"
                # U-Check（2026-09-01 校验发现）：extract 兜底把非功能内容一律标 F 类
                #（实测 50 条看押中 48 条 _type_code=F，而 unmatched_category 显示真实
                # 语义 H×4/M×5/T×7/P×2）。此处按 unmatched_category 修正 type_code，
                # 使 domain-judge/域卡分流按真实类别走（不再挤占 F 域编号空间）。
                cat = str(e.get("unmatched_category", "") or "").strip().upper()
                if cat in ("F", "P", "H", "M", "T", "R"):
                    if e.get("_type_code") != cat:
                        e["_type_code"] = cat
                        e.setdefault("tags", []).append(
                            f"[U-CHECK: type_code 按 unmatched_category 修正 → {cat}]")
                elif not e.get("_type_code"):
                    e["_type_code"] = "F"  # 无类别声明时维持 F 兜底
                unmatched.append(e)
            continue

        if len(group) == 1:
            merged_entries.append(group[0])
            continue

        # N3: 分组键改为归一化 title（跨 section 同标题自动合并），消除 potential_dup 噪声。
        # _merge_same_section 会叠加所有 derived_from（list/dict 均处理），来源追溯不丢；
        # 合并在 dedup_log 标 auto_merged_same_title，便于 review 阶段审计/回滚。
        # 联调修复(D4): 归一化时剥离括号后缀（如 "(DIRECT_CMD_CTR)" / "（C39/C39U专用）"），
        # 使 "控制器指令透传通道" 与 "控制器指令透传通道(DIRECT_CMD_CTR)" 视为同标题合并，
        # 消除同锚点同功能的括号后缀变体重复条目（本轮实测 60 个重复标题）。
        def _norm_title(t: str) -> str:
            t = re.sub(r"[（(][^）)]*[)）]", "", str(t))  # 去括号及内容
            return re.sub(r"[\s\-_/:：,，。.()（）]+", "", t).lower()

        title_groups: Dict[str, List[Dict]] = defaultdict(list)
        for e in group:
            title_groups[_norm_title(e.get("title", ""))].append(e)

        for _ntitle, tg in title_groups.items():
            if len(tg) == 1:
                merged_entries.append(tg[0])
                continue
            # Layer 1(严格唯一性, 2026-08-11): 同 norm_title 一律无损折叠成 1 条
            # （reverse T-N3/D4 保双值；取值差异进 _value_alternatives 不丢，零丢失由
            # _assert_collapse_lossless 门控兜底）。
            collapsed = _collapse_to_unique(tg, aid)
            # W2(2026-08-18): 折叠差异度守卫——组内描述 token Jaccard 最低对 < 阈值时，
            # 说明"同标题不同功能"被归一化标题吸收（N_BMS 多包并入单包 / HEARTBEAT 3合1 模式）。
            # 折叠行为不变（_merged_sources 保描述不丢），但语义发散必须进 A.2 供人工裁决，
            # 禁止静默折叠后次要语义从正文消失。
            _div = _semantic_divergence_score(tg)
            if _div is not None and _div < _SEMANTIC_DIVERGENCE_THRESHOLD:
                collapsed["_suspect_semantic_divergence"] = {
                    "min_pairwise_jaccard": round(_div, 3),
                    "source_count": len(tg),
                    "titles": [str(e.get("title", ""))[:50] for e in tg],
                }
                semantic_divergences.append({
                    "anchor_id": aid,
                    "min_pairwise_jaccard": round(_div, 3),
                    "merged_from": [e.get("temp_id", "?") for e in tg],
                    "titles": [str(e.get("title", ""))[:60] for e in tg],
                })
            merged_entries.append(collapsed)
            # params 跨条取值不同 → 登记冲突 OI（ADL 复核；值已无损保留待裁决）
            _pkey = lambda e: repr(sorted((e.get("params") or {}).items()))
            if len({_pkey(e) for e in tg}) > 1:
                _all_files: Set[str] = set()
                for e in tg:
                    _all_files.update(_entry_source_files(e))
                _is_cross = len(_all_files) >= 2
                # F-19(2026-09-16)：emit【候选取值】，使 merge-judge 该类可裁决。
                # 原实现只在 reason 里提 "_value_alternatives" 却从未 emit —— 而 worker 被
                # UNIF-07 禁止读取其它文件（拿不到 merged/config），切片又无候选值
                # ⇒ 整类不可判定、只能留 OI（实测 2/2 条 RESOLVE=0）。
                #
                # 另需区分两类差异（实测绝大多数是后者，原实现把两者混为一谈）：
                #   value_differs     —— 同 param 取值确实不同 → RESOLVE 可决（winner_value 取自 values）
                #   param_set_differs —— 仅【参数集不同】（部分条目缺该键），并非取值冲突；
                #                        是"多 REQ 共享同一锚点"的派生现象，属 F-20 的 SPLIT 议题，
                #                        不应伪装成取值冲突去走 RESOLVE。
                _pmap: Dict[str, list] = {}
                for _e in tg:
                    _sf = sorted(_entry_source_files(_e)) or ["?"]
                    for _k, _pv in (_e.get("params") or {}).items():
                        if isinstance(_pv, dict):
                            _val, _unit = _pv.get("value", ""), _pv.get("unit", "")
                        else:
                            _val, _unit = _pv, ""
                        _pmap.setdefault(str(_k), []).append(
                            {"value": str(_val), "unit": str(_unit), "source": _sf[0]})
                _genuine = [k for k, vs in _pmap.items()
                            if len({v["value"] for v in vs}) > 1]
                _base = {
                    "anchor_id": aid,
                    "source_count": len(tg),
                    "merged_from": [e.get("temp_id", "?") for e in tg],
                    "sources": sorted(_all_files)[:4],
                }
                for _k in _genuine:
                    _seen_v, _vals = set(), []
                    for _v in _pmap[_k]:
                        if _v["value"] in _seen_v:
                            continue
                        _seen_v.add(_v["value"])
                        _vals.append(_v)
                    cross_source_conflicts.append(dict(_base, **{
                        "action": ("CROSS-SOURCE-VALUE-CONFLICT" if _is_cross
                                   else "SAME-SOURCE-VALUE-CONFLICT"),
                        "conflict_kind": "value_differs",
                        "param": _k,
                        "values": _vals,
                        "reason": ("同锚点+同 param 跨源取值不同 → 按 priority_hint 取信"
                                   "（winner_value 必须来自 values 列表）"),
                    }))
                if not _genuine:
                    cross_source_conflicts.append(dict(_base, **{
                        "action": "PARAM-SET-DIFFERS",
                        "conflict_kind": "param_set_differs",
                        "param": "",
                        "values": [],
                        "reason": ("同锚点多条【参数集不同】而非取值冲突（多 REQ 共享锚点的派生现象）"
                                   "→ 不适用 RESOLVE，应回到 anchor_dups/SPLIT 议题裁决"),
                    }))
            dedup_log.append({
                "anchor_id": aid,
                "action": "collapsed_to_unique",
                "source_count": len(tg),
                "merged_from": [e.get("temp_id", "?") for e in tg],
                "reason": f"同锚点+同标题 {len(tg)} 条无损折叠为 1（严格唯一性）",
            })

    # 4b. 跨 section 标题相似度检测（标记 POTENTIAL-DUP，不自动合并）
    potential_dups: List[Dict] = []
    for aid, group in sorted(anchor_groups.items()):
        if aid in ("UNMATCHED", None, ""):
            continue
        titles = [(e.get("title", ""), e.get("temp_id", "?")) for e in group]
        for i in range(len(titles)):
            for j in range(i + 1, len(titles)):
                sim = _title_similarity(titles[i][0], titles[j][0])
                if sim >= 0.999:
                    continue  # N3: sim≈1.0(标题相同) 已在 step4 按 norm_title 自动合并，不再报 potential_dup
                if sim >= 0.7:
                    # 检查是否来自不同 section
                    si = group[i].get("derived_from", {})
                    sj = group[j].get("derived_from", {})
                    sec_i = _normalize_section(si.get("section", "")) if isinstance(si, dict) else ""
                    sec_j = _normalize_section(sj.get("section", "")) if isinstance(sj, dict) else ""
                    if sec_i != sec_j:
                        potential_dups.append({
                            "anchor_id": aid,
                            "title_1": titles[i][0],
                            "title_2": titles[j][0],
                            "temp_id_1": titles[i][1],
                            "temp_id_2": titles[j][1],
                            "similarity": round(sim, 3),
                            "section_1": sec_i,
                            "section_2": sec_j,
                            "action": "POTENTIAL-DUP",
                            "reason": f"标题相似度{sim:.1%} >= 70%, 不同来源节, 建议人工审核是否合并",
                        })
                        # 标记条目
                        for e in group:
                            if e.get("temp_id") in (titles[i][1], titles[j][1]):
                                e.setdefault("_potential_dup_with",
                                           []).append(titles[j][1] if e.get("temp_id") == titles[i][1] else titles[i][1])

    # UNMATCHED 条目追加到末尾（仅标记，不自动归锚；下游进 A.2 开放问题表人工裁决）
    merged_entries.extend(unmatched)

    # 4c. T 型条目确定性派生（基于 P/M 触发规则）
    t_derived_log = _derive_t_entries(merged_entries)
    if t_derived_log:
        for d in t_derived_log:
            dedup_log.append(d)

    # 4c2. 跨源冲突 → gap_registry OI（V1.1: 保双值 + 强制 cross-source OI，禁止静默扁平）
    # 注：add_gap 末位参数=关联锚点（gap_registry 锚点化后形名改名，届时恢复具名传参）
    if cross_source_conflicts:
        try:
            gap_path = os.path.join(os.path.dirname(out_merged), "gap_registry.json")
            import gap_registry as gr
            for cc in cross_source_conflicts:
                _cc_aid = str(cc.get("anchor_id", "") or "?")
                gr.add_gap(
                    gap_path,
                    "F3",
                    # T-N3(2026-08-10): title 用 action 区分 同源/跨源 冲突
                    f"{cc.get('action', 'CROSS-SOURCE-CONFLICT')}: {_cc_aid}",
                    (
                        f"同 anchor_id {_cc_aid} "
                        f"({'不同源文件取值不同' if cc.get('action') != 'SAME-SOURCE-CONFLICT' else '同源不同语义(同标题但 param 值不同)'})，"
                        f"已折叠保备选（不丢值）。来源: {cc.get('sources','')}。"
                        f"需 ADL 裁决取信口径 / 拆分锚点（勿静默取一值）。"
                    ),
                    "P2",
                    "人工确认冲突取信口径并记录到 A.4 ADL；同源冲突建议人工编辑锚点模板拆分",
                    _cc_aid,
                )
            print(f"  Gap->OI: {len(cross_source_conflicts)} CROSS-SOURCE conflicts written to gap_registry")
        except Exception as e:
            print(f"  Gap->OI: cross-source gap write skipped ({e})")

    # 4c3. N2(2026-08-12): 跨类同参数去重检测 → gap_registry OI（advisory，不自动合并）
    cross_type_dups = _cross_type_dup_detect(merged_entries)
    if cross_type_dups:
        try:
            gap_path = os.path.join(os.path.dirname(out_merged), "gap_registry.json")
            import gap_registry as gr
            for cd in cross_type_dups:
                gr.add_gap(
                    registry_path=gap_path, source="F4",
                    title=f"CROSS-TYPE-DUP: {cd['value']}{cd['unit']}",
                    description=(
                        f"同参数值 {cd['value']}{cd['unit']} 跨类出现: {cd['type_codes']}。"
                        f"可能跨类重复（如 P 直流电压 vs H 电源硬件、防护 IPX6 跨 M/P/R）。"
                        f"条目: {cd['entries']}。需人工确认语义是否相同。"
                    ),
                    severity="P3",
                    suggestion="确认跨类同参数语义相同→保留主类(P>H>R>T>M>F)其余引用；不同→保留独立勿合并。",
                )
            print(f"  Gap->OI: {len(cross_type_dups)} cross-type dups written to gap_registry (advisory)")
        except Exception as e:
            print(f"  Gap->OI: cross-type dup write skipped ({e})")

    # 4c4. W6(2026-08-18): 同 type 跨域重复检测 → gap_registry（010007/090005 模式，S8/F4 作用域空白）
    cross_domain_dups = _cross_domain_dup_detect(merged_entries, exemptions=domain_dup_exemptions)
    if cross_domain_dups:
        try:
            gap_path = os.path.join(os.path.dirname(out_merged), "gap_registry.json")
            import gap_registry as gr
            for cd in cross_domain_dups:
                gr.add_gap(
                    registry_path=gap_path, source="MERGE",
                    title=f"DOMAIN-DUP: {cd['title_1'][:40]} ~ {cd['title_2'][:40]}",
                    description=(f"同 type {cd['type_code']} 跨域疑似重复（相似度 {cd['similarity']}）："
                                 f"[{cd['domain_1']}] {cd['req_1']} '{cd['title_1'][:40]}' vs "
                                 f"[{cd['domain_2']}] {cd['req_2']} '{cd['title_2'][:40]}'。"
                                 f"域边界交叉章节可能合法双条目，人工定主从。"),
                    severity="P3",
                    suggestion="确认同义→保留主条目其余改引用（同 REQ-xxx）；合法双条目→加入 merge.domain_dup_exemptions 豁免",
                )
            print(f"  Gap->OI: {len(cross_domain_dups)} cross-domain dups written to gap_registry [W6]")
        except Exception as e:
            print(f"  Gap->OI: W6 cross-domain gap write skipped ({e})")

    # 4c5. W3(2026-08-18): 跨 type 吸收检测 → gap_registry（AGPS F/P 双侧形态，ADL pending 通道）
    cross_type_absorptions = _cross_type_absorption_detect(merged_entries)
    if cross_type_absorptions:
        try:
            gap_path = os.path.join(os.path.dirname(out_merged), "gap_registry.json")
            import gap_registry as gr
            for ca in cross_type_absorptions:
                gr.add_gap(
                    registry_path=gap_path, source="MERGE",
                    title=f"CROSS-TYPE-ABSORPTION: {'/'.join(ca['type_codes'])}",
                    description=(f"同源文本跨 type 出现（{ca['type_codes']}）：{ca['titles']}。"
                                 f"疑似规格书参数表+功能清单双写被拆归两类（AGPS F/P 吸收模式）。"
                                 f"需 ADL 裁决：F/P 双条目互引 或 显式裁决单边。"),
                    severity="P2",
                    suggestion="人工确认双视角是否都需保留；F 功能语义缺失的单侧吸收由 golden set 断言（expect_type）另行拦截",
                )
            print(f"  Gap->OI: {len(cross_type_absorptions)} cross-type absorptions written to gap_registry [W3]")
        except Exception as e:
            print(f"  Gap->OI: W3 absorption gap write skipped ({e})")

    # 4d.(已删除，V9.1 锚点线) 原 F1 跨批次自动归锚漂移检测随 auto-anchor 废弃——
    # UNMATCHED 条目仅标记 + 进 A.2 开放问题表，不再尝试自动归锚（见模块头 UNMATCHED 安全网）。

    # 4e. F3: AC 覆盖契约标注（为每条 entry 标注 AC 必须覆盖的参数）
    # F2 (参数原子化拆分) 已废弃 — F3 的 AC 契约标注 + Generate Worker 的 AC 富化
    # 是唯一的 AC 完整性保障机制，不再需要按 unit 拆分条目
    annotated_count = 0
    for e in merged_entries:
        if str(e.get("anchor_id", "") or "") not in ("UNMATCHED", ""):
            _annotate_ac_contract(e)
            if e.get("_ac_contract", {}).get("must_cover"):
                annotated_count += 1
    if annotated_count > 0:
        print(f"  [AC] AC contract: {annotated_count} entries annotated with must_cover params")

    # 5. 按 type_code + domain 分组，分配 MERGED 占位 ID
    # 格式: MERGED-{TYPE}-{domain_code}-{seq:03d}（domain = 锚点类别 id，如 01/04）
    # fc 码不在 merge 阶段分配 — splice 阶段在章节排序确定后统一分配正式 REQ-ID
    typed_entries: Dict[str, List[Dict]] = defaultdict(list)
    for e in merged_entries:
        aid = str(e.get("anchor_id", "") or "") or "UNMATCHED"
        entry = anchor_idx.get(aid, {})
        tc = str(entry.get("type_code", "") or "") or _guess_type_code(e)

        # 域 = 锚点索引类别 id；索引未命中（如 T-DERIVED 派生锚点）从锚点 ID 解析
        domain = str(entry.get("domain", "") or "") or _anchor_domain(aid) or "UNKNOWN"

        e["_type_code"] = tc
        e["_domain"] = domain
        typed_entries[tc].append(e)

    # MERGED 占位符分配 — 域内自增，fc 推迟到 splice 分配
    formal_entries: List[Dict[str, Any]] = []
    id_map: Dict[str, str] = {}  # temp_id → placeholder_id
    domain_seq: Dict[str, int] = defaultdict(int)  # (type, domain) → next_seq

    type_order = ["F", "P", "H", "M", "T", "R"]
    for tc in type_order:
        tc_entries = typed_entries.get(tc, [])
        # 按 domain → temp_id 排序（保持稳定顺序，不依赖 fc 码）
        tc_entries.sort(key=lambda e: (e.get("_domain", ""), e.get("temp_id", "")))

        for e in tc_entries:
            dom = e.get("_domain", "UNK")
            aid = str(e.get("anchor_id", "") or "")
            # UNMATCHED 条目使用特殊 domain 标识
            if not aid or aid == "UNMATCHED":
                dom_for_id = "UNMATCHED"
            else:
                dom_for_id = dom

            key = f"{tc}:{dom_for_id}"
            domain_seq[key] += 1
            seq = domain_seq[key]
            placeholder_id = f"MERGED-{tc}-{dom_for_id}-{seq:03d}"
            temp_id = e.get("temp_id", f"TMP-{seq:03d}")
            id_map[temp_id] = placeholder_id
            e["req_id"] = placeholder_id
            formal_entries.append(e)

    # 6. 组装 prd-merged.md
    _write_merged_output(
        out_path=out_merged,
        entries=formal_entries,
        id_map=id_map,
        extract_count=extract_count,
        merged_count=len(formal_entries),
        dedup_log=dedup_log,
        type_breakdown={tc: len(typed_entries.get(tc, [])) for tc in type_order},
        unmatched_count=len(unmatched),
    )

    # Layer 1/3(严格唯一性, 2026-08-11): 无损自检 + 唯一性违例统计
    _loss_report = _assert_collapse_lossless(
        {aid: es for aid, es in anchor_groups.items() if aid not in ("UNMATCHED", "", None)},
        formal_entries)
    if _loss_report:
        print(f"  [WARN][L1] 折叠丢失检测: {len(_loss_report)} 个指标值未保留（应 0）: {_loss_report[:3]}")
    _merged_by_aid_l3: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for _e in formal_entries:
        _aid = str(_e.get("anchor_id", "") or "")
        if _aid and _aid != "UNMATCHED":
            _merged_by_aid_l3[_aid].append(_e)
    _anchor_unique_violations = {aid: len(es) for aid, es in _merged_by_aid_l3.items() if len(es) > 1}
    if _anchor_unique_violations:
        print(f"  [INFO][L3] 严格唯一性: {len(_anchor_unique_violations)} 个锚点仍多 REQ（待人工拆分/重映射）")

    # W2(2026-08-18): 锚点唯一性违规(ANCHOR-DUP) + 折叠语义发散 → gap_registry
    # （报告升级为 A.2 强制可见，原仅打印 INFO；OI-057~060 实证该类违例曾静默滞留）。
    # sign-off P3 消费计数。注：add_gap 末位参数=关联锚点（gap_registry 锚点化后恢复具名传参）。
    try:
        gap_path = os.path.join(os.path.dirname(out_merged), "gap_registry.json")
        import gap_registry as gr
        for aid, cnt in sorted(_anchor_unique_violations.items()):
            gr.add_gap(
                gap_path,
                "MERGE",
                f"ANCHOR-DUP: {aid}",
                (f"锚点唯一性违规：{aid} 对应 {cnt} 个 REQ"
                 f"（OI-057/058 模式，同锚点多义）。"
                 f"需人工裁决拆分或确认合并；裁决前 sign-off P3 计数不归零。"),
                "P2",
                "人工编辑锚点模板拆分粗粒度锚点（走 review 提交），或确认多条为同功能合并",
                aid,
            )
        for sd in semantic_divergences:
            gr.add_gap(
                gap_path,
                "MERGE",
                f"COLLAPSE-SEMANTIC-DIVERGENCE: {sd['anchor_id']}",
                (f"同锚点+同归一化标题折叠但描述差异度 {sd['min_pairwise_jaccard']}"
                 f" < {_SEMANTIC_DIVERGENCE_THRESHOLD}（疑似同标题不同功能被吸收）。"
                 f"标题: {sd['titles'][:3]}。次要语义仅存 _merged_sources，未进正文。"),
                "P2",
                "人工确认是否为不同功能；是则编辑锚点模板拆分（走 review 提交；N_BMS 多包/HEARTBEAT 3合1 模式）",
                str(sd.get("anchor_id", "") or ""),
            )
        if _anchor_unique_violations or semantic_divergences:
            print(f"  Gap->OI: {len(_anchor_unique_violations)} ANCHOR-DUP + "
                  f"{len(semantic_divergences)} SEMANTIC-DIVERGENCE written to gap_registry [W2]")
    except Exception as e:
        print(f"  Gap->OI: W2 gap write skipped ({e})")

    # 7. Drift report
    # N3 批量裁决：跨 section POTENTIAL-DUP → auto_merge / manual_review
    dup_resolutions = resolve_potential_dups(potential_dups, all_entries)
    drift = {
        "extract_count": extract_count,
        "merged_count": len(formal_entries),
        "dedup_count": len(dedup_log),
        "unmatched_count": len(unmatched),
        "potential_dup_count": len(potential_dups),
        "dup_auto_merge_count": sum(1 for r in dup_resolutions if r["verdict"] == "auto_merge"),
        "dup_manual_review_count": sum(1 for r in dup_resolutions if r["verdict"] == "manual_review"),
        "retention_rate": round(len(formal_entries) / extract_count * 100, 1) if extract_count else 0,
        "dedup_log": dedup_log,
        "potential_dups": potential_dups,
        "dup_resolutions": dup_resolutions,
        "cross_source_conflicts": cross_source_conflicts,
        "collapse_loss_report": _loss_report,
        "anchor_uniqueness_violations": _anchor_unique_violations,
        "semantic_divergences": semantic_divergences,  # W2: 折叠语义发散（供 W7 信封计数）
        "cross_domain_dups": cross_domain_dups,        # W6: 同 type 跨域疑似重复
        "cross_type_absorptions": cross_type_absorptions,  # W3: 同源跨 type 吸收
    }

    if out_drift:
        Path(out_drift).parent.mkdir(parents=True, exist_ok=True)
        Path(out_drift).write_text(
            yaml.dump(drift, allow_unicode=True, default_flow_style=False, sort_keys=False),
            encoding="utf-8",
        )

    return drift


def _param_authority(param_val: Any) -> float:
    """Layer 1: 参数权威度排序键——extracted(真值) > fallback(占位)，叠加 _authority。"""
    if not isinstance(param_val, dict):
        return 0.0
    score = 0.0
    src = str(param_val.get("source", "")).lower()
    if src == "extracted":
        score += 2.0
    auth = str(param_val.get("_authority", "UNKNOWN")).upper()
    score += {"DEFINITIVE": 3, "PRIMARY": 2, "SECONDARY": 1, "UNKNOWN": 0}.get(auth, 0)
    return score


def _norm_param_value(v: Any) -> str:
    """归一化参数值（去重比较 + 丢失检测用）。"""
    if isinstance(v, dict):
        return str(v.get("value", "")).strip().lower()
    return str(v).strip().lower()


def _is_empty_param_value(v: Any) -> bool:
    """F3-Fix1(2026-08-18)：空值/纯占位参数值判定——空串/仅单位(bytes)/占位符(<X>/TBD/-)。

    一方没提取到值不构成"冲突"，折叠时此类备选直接丢弃（实测 10/61 个 F3 误报由此产生）。
    """
    if isinstance(v, dict):
        v = v.get("value", "")
    s = str(v or "").strip()
    if not s or s in ("-", "—", "TBD", "TODO", "N/A"):
        return True
    import re as _re_f1
    # 去占位符与纯单位词后为空（如 "<X>" / "bytes" / " s"）。
    # F3-HETERO 批量治理(2026-08-18)：单位词表扩充——实测 8 指纹的备选是
    # "仅单位无数值"的残值（3seconds vs seconds / 0.2m/s vs m/s / 1Hz vs Hz / ≥0.8mm vs mm /
    # 5count vs count / 3times vs times / 4byte_index vs byte_index），均应按空值丢弃。
    # 注意：纯字母短词不一刀切（RMS 是有效统计口径值），仅枚举已知单位/残值词。
    _UNIT_WORDS = (r"seconds?|sec|s|min|ms|us|h|hz|khz|mhz|bytes?|bits?|count|times?|"
                   r"index|byte_index|mm|cm|km|m|v|a|w|kΩ|mΩ|Ω|格|个")
    # 按长度降序排列（防 'h' 先于 'hz'、'byte' 先于 'byte_index' 截断匹配）
    _words = sorted(re.split(r"\|", _UNIT_WORDS), key=len, reverse=True)
    residual = _re_f1.sub(r"<[^>]*>|" + "|".join(_words), "", s, flags=_re_f1.IGNORECASE)
    residual = _re_f1.sub(r"[\s\-—/%℃_]", "", residual)
    return not residual


_NUM_UNIT_RE_F2 = None  # lazy


def _num_unit_family_set(v: Any) -> set:
    """F3-Fix2：提取值的 (数值, 量纲族) 集合（跨表示形态可比：5V上拉 ≡ 5V）。"""
    global _NUM_UNIT_RE_F2
    import re as _re_f2
    if _NUM_UNIT_RE_F2 is None:
        _NUM_UNIT_RE_F2 = _re_f2.compile(r"(-?\d+(?:\.\d+)?)\s*([a-zA-ZΩ%℃]{1,4})")
    if isinstance(v, dict):
        v = f"{v.get('value', '')}{v.get('unit', '')}"
    s = str(v or "")
    _FAM = {"v": "V", "mv": "V", "kv": "V", "a": "A", "ma": "A", "ua": "A",
            "s": "T", "ms": "T", "us": "T", "min": "T", "h": "T",
            "%": "P", "℃": "C", "c": "C", "hz": "F", "khz": "F", "mhz": "F",
            "w": "W", "kw": "W", "m": "L", "mm": "L", "cm": "L", "km": "L"}
    out = set()
    for m in _NUM_UNIT_RE_F2.finditer(s):
        out.add((m.group(1), _FAM.get(m.group(2).lower(), m.group(2).lower())))
    return out


def _equiv_param_value(a: Any, b: Any) -> bool:
    """F3-Fix2：数值+量纲集合等价 → 同值异文（5V vs 5V上拉；北斗独立定位(B1C/B2a) vs 北斗B1C/B2a独立定位
    若含相同数值集合）。仅当双方都含数值且集合相等时判等价（纯文本不误并）。"""
    sa, sb = _num_unit_family_set(a), _num_unit_family_set(b)
    return bool(sa) and sa == sb


def _collapse_to_unique(entries: List[Dict[str, Any]], aid: str) -> Dict[str, Any]:
    """Layer 1(严格唯一性, 2026-08-11): 同锚点 + 同 norm_title 的多条无损折叠成 1 条。

    无损保证：每个 param 值（主值 or _value_alternatives）、每段描述（_merged_sources）、
    每个来源（derived_from 叠加）都在输出里有归属；零丢失由 _assert_collapse_lossless 门控兜底。

    reverse T-N3/D4 保双值：严格唯一性下唯一性 > 双值，取值差异进 _value_alternatives 不丢。
    params：全 key 并集；每 key 按 _param_authority 取主值，其余去重后进 _value_alternatives（带 _from 溯源）。
    F3-Fix1/Fix2(2026-08-18)：空值/纯占位备选不入 _value_alternatives（一方没值≠冲突，实测 10 误报）；
    数值+量纲集合等价的备选自动并（同值异文≠冲突，实测 5 误报）。主值为空时提升首个非空候选为主值。
    """
    base = _merge_same_section(entries)
    # params 无损并集（覆盖 _merge_same_section 的同值合并）
    key_values: Dict[str, List[Tuple[Any, Dict[str, Any]]]] = defaultdict(list)
    for e in entries:
        for k, v in (e.get("params") or {}).items():
            key_values[k].append((v, e))
    merged_params: Dict[str, Any] = {}
    _dropped_empty = 0
    _merged_equiv = 0
    for k, vals in key_values.items():
        vals_sorted = sorted(vals, key=lambda xv: _param_authority(xv[0]), reverse=True)
        # F3-Fix1：主值为空/占位 → 提升首个非空候选为主值（权威排序内的次序不变语义）
        primary_raw = vals_sorted[0][0]
        if _is_empty_param_value(primary_raw):
            for v, _e in vals_sorted[1:]:
                if not _is_empty_param_value(v):
                    primary_raw = v
                    break
        primary = dict(primary_raw) if isinstance(primary_raw, dict) else {"value": primary_raw}
        seen = {_norm_param_value(primary_raw)}
        alternatives = []
        for v, e in vals_sorted[1:]:
            if _is_empty_param_value(v):
                _dropped_empty += 1
                continue  # F3-Fix1：空/占位备选丢弃
            nv = _norm_param_value(v)
            if nv in seen:
                continue
            # F3-Fix2：与主值或已有备选"数值+量纲集合等价" → 同值异文自动并
            if _equiv_param_value(primary_raw, v) or any(
                    _equiv_param_value(a, v) for a in alternatives):
                _merged_equiv += 1
                continue
            seen.add(nv)
            alt = dict(v) if isinstance(v, dict) else {"value": v}
            alt["_from"] = e.get("temp_id", "?")
            alternatives.append(alt)
        if alternatives:
            primary["_value_alternatives"] = alternatives
        merged_params[k] = primary
    base["params"] = merged_params
    base["_merged_from_ids"] = [e.get("temp_id", "?") for e in entries]
    base["_dedup_status"] = "collapsed_to_unique"
    base["_dedup_source_count"] = len(entries)
    if _dropped_empty or _merged_equiv:
        base["_f3_noise_reduced"] = {"empty_dropped": _dropped_empty, "equiv_merged": _merged_equiv}
    return base


def _assert_collapse_lossless(input_groups: Dict[str, List[Dict[str, Any]]],
                              merged_entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Layer 3 兜底：对每个折叠过的锚点，断言输入 params 值 ⊆ 输出（主值 + _value_alternatives）。

    返回丢失清单 [{anchor_id, param, lost_value, from}]；空 = 零丢失。纯确定性，可单测。
    """
    merged_by_aid: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for e in merged_entries:
        aid = str(e.get("anchor_id", "") or "")
        if aid and aid != "UNMATCHED":
            merged_by_aid[aid].append(e)
    losses: List[Dict[str, Any]] = []
    out_val_objs: Dict[str, Dict[str, List[Any]]] = defaultdict(dict)
    for aid, in_entries in input_groups.items():
        if len(in_entries) <= 1:
            continue
        outs = merged_by_aid.get(aid, [])
        if len(outs) != 1:
            continue  # 唯一性违例由锚点唯一性检查报
        out = outs[0]
        out_vals: Set[str] = set()
        # F3-Fix2：值对象索引（anchor_id→param→[值]），供等价归属判定
        out_val_objs.setdefault(aid, {})
        for k, v in (out.get("params") or {}).items():
            out_val_objs[aid].setdefault(k, [])
            if isinstance(v, dict):
                out_val_objs[aid][k].append(v)
                pv = _norm_param_value(v)
                if pv:
                    out_vals.add(pv)
                for alt in v.get("_value_alternatives", []):
                    out_val_objs[aid][k].append(alt)
                    av = _norm_param_value(alt)
                    if av:
                        out_vals.add(av)
            else:
                out_val_objs[aid][k].append(v)
                pv = _norm_param_value(v)
                if pv:
                    out_vals.add(pv)
        for e in in_entries:
            for k, v in (e.get("params") or {}).items():
                iv = _norm_param_value(v)
                # F3-Fix2：等价并后的输入值用"数值+量纲集合等价"判归属（5V上拉 ∈ 输出 5V）；
                # F3-Fix1：空值本就无信息（下方 if iv 已滤），不计丢失
                if iv and iv not in out_vals and not any(
                        _equiv_param_value(v, ov) for ov in out_val_objs.get(aid, {}).get(k, [])):
                    losses.append({"anchor_id": aid, "param": k,
                                   "lost_value": iv[:50], "from": e.get("temp_id", "?")})
    return losses


def _merge_same_section(entries: List[Dict[str, Any]]) -> Dict[str, Any]:
    """合并同 anchor_id + 同 section 的条目。

    规则：
    - 保留最高 confidence 的 name/description
    - 叠加所有 derived_from
    - 合并 params（冲突键按 authority 排序）
    - 合并 tags
    """
    # 按 confidence 排序
    sorted_entries = sorted(
        entries,
        key=lambda e: float(e.get("confidence", 0.5)),
        reverse=True,
    )
    best = dict(sorted_entries[0])

    # 叠加 derived_from（V1.2 修复：dict 类型输入被遗漏导致空 [] — 现统一处理 list/dict 两种输入）
    # 使用 (file, source_path, section, paragraph_id) 四元组去重，保留完整的追溯字段
    all_sources: Set[Tuple] = set()
    all_source_dicts: List[Dict] = []  # 保留完整字段（含 source_path/version/section_title 等）
    for e in entries:
        derived = e.get("derived_from", [])
        if isinstance(derived, list):
            for d in derived:
                if isinstance(d, dict):
                    key = (d.get("file", ""), d.get("source_path", ""),
                           d.get("section", ""), d.get("paragraph_id", ""))
                    if key not in all_sources:
                        all_sources.add(key)
                        all_source_dicts.append({
                            "file": d.get("file", ""),
                            "source_path": d.get("source_path", ""),
                            "version": d.get("version", ""),
                            "section": d.get("section", ""),
                            "section_title": d.get("section_title", ""),
                            "paragraph_id": d.get("paragraph_id", ""),
                        })
                else:
                    key = (str(d), "", "", "")
                    if key not in all_sources:
                        all_sources.add(key)
                        all_source_dicts.append({"file": str(d), "source_path": "", "section": "", "paragraph_id": ""})
        elif isinstance(derived, dict):
            # V1.2 修复：Extract Worker 输出单 dict 格式 derived_from，之前被完全跳过 → []
            key = (derived.get("file", ""), derived.get("source_path", ""),
                   derived.get("section", ""), derived.get("paragraph_id", ""))
            if key not in all_sources:
                all_sources.add(key)
                all_source_dicts.append({
                    "file": derived.get("file", ""),
                    "source_path": derived.get("source_path", ""),
                    "version": derived.get("version", ""),
                    "section": derived.get("section", ""),
                    "section_title": derived.get("section_title", ""),
                    "paragraph_id": derived.get("paragraph_id", ""),
                })
    # 单来源时返回 dict 保持与 Worker 输出格式一致，多来源时返回 list
    if len(all_source_dicts) == 1:
        best["derived_from"] = all_source_dicts[0]
    else:
        best["derived_from"] = all_source_dicts

    # 合并 params
    merged_params: Dict[str, Any] = {}
    for e in entries:
        params = e.get("params", {})
        if isinstance(params, dict):
            for k, v in params.items():
                if k not in merged_params:
                    merged_params[k] = v
                elif isinstance(v, dict) and isinstance(merged_params[k], dict):
                    # 冲突：保留 value_authority 高的
                    a1 = v.get("_authority", "UNKNOWN")
                    a2 = merged_params[k].get("_authority", "UNKNOWN")
                    authority_order = {"DEFINITIVE": 3, "PRIMARY": 2, "SECONDARY": 1, "UNKNOWN": 0}
                    if authority_order.get(a1, 0) > authority_order.get(a2, 0):
                        merged_params[k] = v
    best["params"] = merged_params

    # 合并 tags
    all_tags = set()
    for e in entries:
        tags = e.get("tags", [])
        if isinstance(tags, list):
            all_tags.update(tags)
    best["tags"] = sorted(all_tags)

    # 标记
    best["_dedup_status"] = "dedup_merged"
    best["_dedup_source_count"] = len(entries)

    # N29(2026-08-07): 保留非最高 confidence 条目的 source_text/description
    # （防跨 section 同标题合并时低 confidence 语义丢失；存 _merged_sources 供 A.6 锚点映射/人工查）
    _merged_notes: List[str] = []
    for _e in entries:
        if _e is best:
            continue
        _st = str(_e.get("source_text", "")).strip()
        _sd = str(_e.get("description", "")).strip()
        if _st and _st not in _merged_notes:
            _merged_notes.append(_st)
        elif _sd and _sd not in _merged_notes:
            _merged_notes.append(_sd)
    if _merged_notes:
        best["_merged_sources"] = _merged_notes

    # 跨文档 enrichment 标记：当同一锚点来自多个不同源文档时标记
    source_files = set()
    for e in entries:
        df = e.get("derived_from", {})
        if isinstance(df, dict):
            source_files.add(df.get("file", ""))
        elif isinstance(df, list):
            for d in df:
                if isinstance(d, dict):
                    source_files.add(d.get("file", ""))
    best["_cross_doc"] = len(source_files) > 1
    if best["_cross_doc"]:
        best["_cross_doc_sources"] = sorted(source_files)
        best["tags"] = sorted(set(best.get("tags", []) + ["[CROSS-DOC]"]))

    return best


# ── F1: 跨批次锚定一致性检测 ───────────────────────────────────────────

def _check_cross_batch_consistency(
    merged_entries: List[Dict[str, Any]],
    unanchored: List[Dict[str, Any]],
    threshold: float = 0.80,
) -> List[Dict[str, Any]]:
    """F1: 检测 UNANCHORED 条目是否与 ANCHORED 条目来自同源文本。

    当不同 Extract Worker 对同一 SOR 内容做出不同锚定判定时
    （一个锚定到具体指纹，另一个标记为 UNANCHORED），标记为 ANCHOR-DRIFT。

    Args:
        merged_entries: 已锚定的条目列表
        unanchored: UNANCHORED 条目列表
        threshold: 文本相似度阈值（默认 0.80）

    Returns:
        [{unanchored_temp_id, anchored_fingerprint, similarity, suggestion}]
    """
    import re as _re

    def _norm_text(t: str) -> str:
        """标准化文本用于比较：去空白、去标点、小写。"""
        t = _re.sub(r'\s+', '', str(t))
        t = _re.sub(r'[|:：=]', '', t)
        return t.lower()

    def _text_overlap(t1: str, t2: str) -> float:
        """计算两段文本的字符级重叠系数。"""
        n1, n2 = _norm_text(t1), _norm_text(t2)
        if not n1 or not n2:
            return 0.0
        # 用 bigram 计算 Jaccard
        def _bigrams(s):
            return {s[i:i+2] for i in range(len(s)-1)}
        b1, b2 = _bigrams(n1), _bigrams(n2)
        if not b1 or not b2:
            return 0.0
        return len(b1 & b2) / len(b1 | b2)

    drift = []
    # G3 修复(2026-08-12): anchor 基准集必须排除 UNANCHORED，否则 UNANCHORED 条目
    # 会匹配到自身/其他 UNANCHORED（temp_id 相同 → 相似度 1.00 自比），产生大量
    # "与 ANCHORED 条目 UNANCHORED 相似" 误报 OI。基准只含真实锚定 fingerprint 条目。
    anchored_baseline = [ae for ae in merged_entries
                         if ae.get("fingerprint", "") not in ("UNANCHORED", "", None)]
    for ue in unanchored:
        ue_text = str(ue.get("source_text", ""))
        if not ue_text:
            continue
        best_sim = 0.0
        best_ae = None
        for ae in anchored_baseline:
            if ae is ue:
                continue  # 兜底：跳过自身
            ae_text = str(ae.get("source_text", ""))
            if not ae_text:
                continue
            sim = _text_overlap(ue_text, ae_text)
            if sim > best_sim:
                best_sim = sim
                best_ae = ae

        if best_sim >= threshold and best_ae:
            drift.append({
                "unanchored_temp_id": ue.get("temp_id", ""),
                "anchored_fingerprint": best_ae.get("fingerprint", ""),
                "anchored_temp_id": best_ae.get("temp_id", ""),
                "similarity": round(best_sim, 3),
                "suggestion": (
                    f"UNANCHORED 条目 '{str(ue.get('title',''))[:60]}' "
                    f"可能应归入 {best_ae.get('fingerprint','')} "
                    f"(source_text 相似度 {best_sim:.2f})"
                ),
            })

    return drift


# ── F3: AC 覆盖契约标注 ────────────────────────────────────────────────
# F2 (_split_compound_params) 已废弃删除 — 参见 merge() 4e 注释

def _annotate_ac_contract(entry: Dict[str, Any]) -> None:
    """F3: 为 entry 标注 AC 必须/建议覆盖的参数。

    规则:
    - 含 unit 的数值型 param → must_cover（AC 必须出现 value+unit）
    - unitless 且有明确 value 的 param → should_cover
    - 描述型 text param → 不标注

    标注直接写入 entry["_ac_contract"]，不修改已有字段。
    """
    params = entry.get("params", {})
    if not isinstance(params, dict):
        return

    must_cover = []
    should_cover = []

    for k, v in params.items():
        if not isinstance(v, dict):
            continue
        val = v.get("value", "")
        unit = v.get("unit", "")
        source = v.get("source", "")

        if not val:
            continue

        if unit:
            must_cover.append({
                "param": k,
                "expected_value": str(val),
                "expected_unit": str(unit),
                "hint": f"MUST mention '{val}{unit}' in acceptance criteria",
            })
        elif val and not unit:
            # 跳过纯描述性值（过长的字符串）
            if len(str(val)) < 40:
                should_cover.append({
                    "param": k,
                    "expected_value": str(val),
                    "hint": f"SHOULD mention '{val}' in acceptance criteria",
                })

    if must_cover or should_cover:
        entry["_ac_contract"] = {
            "must_cover": must_cover,
            "should_cover": should_cover,
        }


# ──────────────────────────────────────────────────────────────────────


def _guess_type_code(entry: Dict[str, Any]) -> str:
    """从未匹配条目的 fingerprint/name 推测 type_code。

    R-1(2026-09-02)：unmatched_category（extract 兜底的权威类型，如 DVPR 试验= T）优先于
    fingerprint 启发式——旧实现默认 F，Step 5 用其结果覆盖了 U-CHECK 已修正的 T，
    致 DVPR 试验被误归 F 域无法归 T 锚点。
    """
    cat = str(entry.get("unmatched_category", "") or "").strip().upper()
    if cat in ("F", "P", "H", "M", "T", "R"):
        return cat
    fp = entry.get("fingerprint", "")
    if fp.startswith("F:"):
        return "F"
    elif fp.startswith("P:"):
        return "P"
    elif fp.startswith("H:"):
        return "H"
    elif fp.startswith("M:"):
        return "M"
    elif fp.startswith("T:"):
        return "T"
    elif fp.startswith("R:"):
        return "R"
    return "F"  # 默认功能类


def _write_merged_output(
    out_path: str,
    entries: List[Dict[str, Any]],
    id_map: Dict[str, str],
    extract_count: int,
    merged_count: int,
    dedup_log: List[Dict],
    type_breakdown: Dict[str, int],
    unmatched_count: int,
) -> None:
    """写入 prd-merged.md 文件（锚点线 V2.0：安全网计数键 unmatched_count）。"""
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)

    output = {
        "_meta": {
            "generated_at": partial_io.now_ts(),
            "extract_count": extract_count,
            "merged_count": merged_count,
            "dedup_count": len(dedup_log),
            "unmatched_count": unmatched_count,
            "type_breakdown": type_breakdown,
            "dedup_log": dedup_log,
            "id_map": id_map,
        },
        "entries": entries,
    }

    # 使用 json 替代 yaml.dump 以避免 PyYAML 对内容中 '---' 的错误处理
    # (PyYAML 不会对含 '---' 的字符串自动加引号，导致文档被撕裂)
    json_text = json.dumps(output, ensure_ascii=False, indent=2, default=str)
    Path(out_path).write_text(
        f"# PRD Merged — {partial_io.now_ts()}\n\n{json_text}\n",
        encoding="utf-8",
    )
