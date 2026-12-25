"""render_blocks.py — PRD 正文表格段确定性渲染（方案 B）。

从 prd-merged.md 的结构化 entry 渲染 §3.2 F 类 + §4~§8 NFR 表格段，
替代 generate-worker 的表格搬运（搬运不可靠：已引发 3.2.X 占位符编号 bug、
MERGED- 残留、Block 误命名、竞态漏渲染等）。

设计要点：
  - REQ-ID 列保持 MERGED-{tc}-{dom}-{seq} 占位，编号终定仍由
    pipeline._assign_final_req_ids 完成（不前移 domain_to_fc 构建）。
  - 表格统一 7 列，对齐当前 worker 实际产出 + verifier RQ-3 的 cols[6]=来源 口径。
  - 复刻 yxspec-prd-generate-worker.md 的表格渲染规则（_ac_contract must_cover
    注入 / source_link 超链接 / title 清洗），此处做确定性实现。
  - 字段以真实 merged 为准（title 非 name、derived_from 非 source、derived_from
    有 dict/list 双形态需归一化），不依赖 partial_io.ENTRY_FIELDS（已过时）。

依赖：domains（同目录，F 域常量与排序）。无 Jinja2，纯字符串拼接。

锚点线 V2.0（2026-08-30）：条目锚点主键 = anchor_id（读侧兜底旧 fingerprint 字段）；
域名映射 / spec 模板 / 参数中文词典数据源从 fp_index.json + slots/ 切换为
anchor_index.json（+ anchor-templates/ 全局词典），锚点模板只读无 slots 概念。
"""
from __future__ import annotations
import os
import re
import json
from typing import Dict, List, Tuple, Optional
import yaml

import domains

# ── 表格列定义（7 列）──────────────────────────────────────────────
F_HEADER_7COL = "| REQ-ID | 名称 | 描述 | 优先级 | 验收准则 | 来源 | 知识库ID |"
F_SEP_7COL = "|---|---|---|:---:|---|---|---|"
NFR_HEADER_7COL = "| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 | 知识库ID |"
NFR_SEP_7COL = "|---|---|---|:---:|---|---|---|"
SOURCE_PREFIX = "../../inputs/"
KB_DASH = "—"

# NFR 章节：(_type_code, 章号, 章标题)
NFR_CHAPTERS: List[Tuple[str, int, str]] = [
    ("P", 4, "性能需求 — P类"),
    ("H", 5, "硬件需求 — H类"),
    ("M", 6, "结构需求 — M类"),
    ("T", 7, "试验验证 — T类"),
    ("R", 8, "法规认证 — R类"),
]


# ── 私有工具 ──────────────────────────────────────────────────────

def _entry_anchor(e: dict) -> str:
    """读条目锚点主键（锚点线字段 anchor_id；读侧兜底旧 fingerprint 字段）。"""
    return str(e.get("anchor_id") or e.get("fingerprint") or "").strip()


def _normalize_derived_from(e: dict) -> List[dict]:
    """derived_from 实测有 dict(198) / list[dict](67) 双形态，统一成 list。"""
    df = e.get("derived_from")
    if isinstance(df, dict):
        return [df]
    if isinstance(df, list):
        return df
    return []


def _source_link(e: dict) -> str:
    """来源列超链接：[{file} §{section}](../../inputs/{source_path})，多源用 ' + ' 拼。

    复刻 yxspec-prd-generate-worker.md:401-405。source_path 缺失→[SOURCE-PATH-PENDING]。
    """
    parts: List[str] = []
    for d in _normalize_derived_from(e):
        file_name = d.get("file") or d.get("file_name") or ""
        sp = d.get("source_path") or ""
        sec = (d.get("section") or "").lstrip("§").strip()  # 统一去前导§，避免 §§ 双号
        # 兜底：file 指向 partial 中间产物 或 source_path 非有效路径（T-DERIVED 派生条目）。
        #   T-DERIVED 的 derived_from: file=<partial-extract 路径>, source_path="derived from P:xxx"
        #   此时超链接 path 无效，改为 真实文件名 + 派生标注。
        _partial_file = bool(file_name) and ("partial-extract" in file_name or re.search(r"[\\/]partial[\\/]", file_name))
        _derived_sp = bool(sp) and ("derived from" in sp.lower() or not re.search(r"[\\/]", sp))
        if _partial_file or _derived_sp:
            real_fname = re.sub(r"^.*partial-extract-\d+-?", "", file_name) if _partial_file else file_name
            real_fname = real_fname.replace("\\", "/").split("/")[-1] if real_fname else (file_name or "未知")
            # R2.2(2026-08-17)：派生尾注中文化（"derived from P:xxx" → "派生自 P:xxx"）
            _dm = re.match(r"(?i)derived\s+from\s+(\S+)", (sp or "").strip())
            if _dm:
                deriv = f"派生自 {_dm.group(1)}"
            else:
                deriv = sp if _derived_sp else "派生条目"
            label = f"{real_fname} §{sec}" if sec else real_fname
            parts.append(f"{label}（{deriv}）")
            continue
        if not sp:
            parts.append(f"[SOURCE-PATH-PENDING]{file_name}" if file_name else "[SOURCE-PENDING]")
            continue
        # U-13（FB-PRD-REGR-CONS-001/REV-002 §3.10）：来源列补 paragraph_id 行号——
        # 软件阶段（SWE.1/SQT）按「文件+章节+行号」三元组回读原文，缺行号只能章节级
        # 定位（大 section 内人工找行、易错位）。paragraph_id 形态兼容 L592/L592-593/L592,L595。
        pid = str(d.get("paragraph_id") or d.get("paragraph_ids") or "").strip()
        if pid:
            sec_part = f"§{sec} {pid}" if sec else pid
        else:
            sec_part = f"§{sec}" if sec else ""
        label = f"{file_name} {sec_part}".strip() if sec_part else file_name
        parts.append(f"[{label}]({SOURCE_PREFIX}{sp})")
    # P1+P2 G4 Q1: 来源去重（同文本只保留首次，避免 REQ-F-010001 同来源 7 次重复）
    _seen = set()
    _uniq = []
    for _p in parts:
        if _p not in _seen:
            _seen.add(_p)
            _uniq.append(_p)
    return " + ".join(_uniq) if _uniq else "[SOURCE-PENDING]"


def _format_param_conflicts(params: dict, param_zh: Optional[dict] = None) -> str:
    """S10(2026-08-13): 收集 params 中带 _value_alternatives 的矛盾值，返回 ' [CONFLICT: ...]'。

    跨/同源取值差异由 merger 折叠进 _value_alternatives（merger.py:836），旧逻辑只渲染主值、
    备选埋 OI → 读者无感。S10 在规格列内联标 CONFLICT，治 B4 可读性（冲突可见，非静默埋 OI）。
    R2(2026-08-14): 参数键经 translate_param 转中文标签（无词典回退英文）。
    """
    notes: List[str] = []
    for k, v in (params or {}).items():
        if not isinstance(v, dict):
            continue
        alts = v.get("_value_alternatives") or []
        if not alts:
            continue
        alt_vals = []
        for a in alts:
            if not isinstance(a, dict):
                continue
            av, au = str(a.get("value", "")), translate_unit(str(a.get("unit", "")), param_zh)
            alt_vals.append(f"{av}{au}" if (au and au not in av) else av)
        if alt_vals:
            _k_zh = translate_param(k, param_zh) or k
            notes.append(f"{_k_zh}备选{'/'.join(alt_vals[:3])}")
    return f" [CONFLICT: {'; '.join(notes)}]" if notes else ""


# ── R2(2026-08-14): 槽位参数中文标签（P0-1 槽位键自然语言化）─────────

PARAM_ZH_MAP_FILENAME = "slot-param-zh-map.yaml"


def build_param_zh_map(anchor_templates_dir: str) -> Optional[dict]:
    """R2: 构建 参数英文键→中文标签 翻译资源 {'params':{}, 'tokens':{}, 'qualifiers':{}, 'units':{}}。

    锚点线 V2.0：词典仅来自 anchor-templates/ 全局词典文件
    （slot-param-zh-map.yaml；slots 域级 zh_label 已随 slots 概念废弃）。
    词典文件缺失 → 返回 None（调用方回退英文原格式，不阻塞渲染）。
    """
    if not anchor_templates_dir or not os.path.isdir(anchor_templates_dir):
        return None
    map_path = os.path.join(anchor_templates_dir.rstrip("\\/"), PARAM_ZH_MAP_FILENAME)
    zh_map: Dict[str, Dict[str, str]] = {
        "params": {}, "tokens": {}, "qualifiers": {}, "units": {}}
    if os.path.exists(map_path):
        try:
            _data = yaml.safe_load(open(map_path, encoding="utf-8")) or {}
            for _sec in ("params", "tokens", "qualifiers", "units"):
                _v = _data.get(_sec)
                if isinstance(_v, dict):
                    zh_map[_sec] = {str(_k): str(_v2) for _k, _v2 in _v.items()}
        except Exception:
            return None
    if not any(zh_map.values()):
        return None
    return zh_map


def translate_param(name: str, param_zh: Optional[dict]) -> Optional[str]:
    """R2: 英文参数键 → 中文标签。三级：精确（zh_label/词典）→ 词元组合 → None（回退英文）。

    词元组合规则：
      - 尾部限定词（normal/alarm/…，来自 qualifiers）提取为「（正常）」式后缀；
      - field_ 前缀特殊规则：field_time → 「时间字段」（后缀"字段"而非前缀）；
      - 其余按 snake_case 拆词逐个查 tokens 全命中才组合（防半中半英）。
    """
    if not name:
        return None
    if not param_zh:
        return None
    exact = param_zh.get("params") or {}
    if name in exact:
        return exact[name]
    toks = param_zh.get("tokens") or {}
    quals = param_zh.get("qualifiers") or {}
    parts = name.split("_")
    suffix = ""
    while len(parts) > 1 and parts[-1] in quals:
        suffix = f"（{quals[parts.pop()]}）" + suffix
    field_rule = parts and parts[0] == "field"
    body = parts[1:] if field_rule else parts
    zh_parts = [toks.get(p) for p in body]
    if not body or any(z is None for z in zh_parts):
        return None
    joined = "".join(zh_parts)
    if field_rule:
        return joined + "字段" + suffix
    return joined + suffix if (joined or suffix) else None


def translate_unit(unit: str, param_zh: Optional[dict]) -> str:
    """R2: 英文单位 → 中文（seconds→秒）。未收录/非 str 原样返回。"""
    if not unit or not isinstance(unit, str) or not param_zh:
        return unit
    return (param_zh.get("units") or {}).get(unit.strip().lower(), unit)


# 注意不能用 \b：中文属 \w，`证h` 之间无词边界会漏匹配（冒烟实测），改用 ASCII 边界断言
_AC_KEY_EQ_RE = re.compile(r"(?<![A-Za-z0-9_])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*=")
_AC_UNIT_TAIL_RE = re.compile(r"(\d)\s?(seconds|minutes|hours|days|ms|us|bytes|bits)\b")


def _normalize_ac_machine_keys(ac: str, param_zh: Optional[dict]) -> str:
    """R2: 归一化 AC 文本中已存在的机器键写法（worker 撰写的历史残留）。

      - `heartbeat_interval=120` → `心跳周期为120`（键在翻译资源可译时才替换，否则原样保留）；
      - `120seconds` → `120秒`（仅限常见全拼英文单位）。
    仅替换可翻译片段，防止破坏十六进制/协议字面量（regex 要求键含下划线、值侧只动单位尾缀）。
    """
    if not ac or not param_zh:
        return ac

    def _sub_key(m: "re.Match") -> str:
        zh = translate_param(m.group(1), param_zh)
        return f"{zh}为" if zh else m.group(0)

    def _sub_unit(m: "re.Match") -> str:
        return f"{m.group(1)}{translate_unit(m.group(2), param_zh)}"

    ac = _AC_KEY_EQ_RE.sub(_sub_key, ac)
    return _AC_UNIT_TAIL_RE.sub(_sub_unit, ac)


_DUP_CJK_UNIT_RE = re.compile(r"([一-龥])\1")
# lookaround 只挡字母（单位前是数字合法：60minmin）；数字不挡，否则 60min 的 min 匹配不到
# RQ-10 联动补单位（实测 0.35mmmm 漏网）：按长度降序排列防短单位先匹配截断
_DUP_EN_UNIT_RE = re.compile(
    r"(?<![A-Za-z])(kHz|MHz|min|mm|cm|km|ms|us|dB|Hz|mV|mA|kV|kW|KB|MB|GB|V|A|W|K|k|h|s)(\1)(?![A-Za-z])")


def _collapse_dup_units(text: str) -> str:
    """R2.1(2026-08-17)：坍缩模板字面单位 × params 单位双重书写。

    slot 模板 `施加{multiplier}倍…{time}min` 与 fill 自带单位（1.25倍 / 60min）叠加 →
    「倍倍 / minmin」（deepseek 首跑实测 REQ-P-060002）。既有去重正则只抓 2~3 字中文词组，
    抓不到单字与英文单位，此处补：倍倍→倍、minmin→min。仅规格值/AC 列内使用，误伤面极小。
    """
    text = _DUP_CJK_UNIT_RE.sub(r"\1", text)
    text = _DUP_EN_UNIT_RE.sub(r"\1", text)
    # P1+P2 G4 词组去重一并收口此处（等级等级3 → 等级3）
    for _ in range(2):
        text = re.sub(r"([一-龥]{2,3})\1", r"\1", text)
    return text


def _render_params(e: dict, spec_tpl_map: Optional[Dict[str, Dict[str, str]]] = None,
                   param_zh: Optional[dict] = None) -> str:
    """NFR 规格值列：优先用 slot 模板 spec_value_tpl 渲染自然语言（问题2），兜底 dump '{k}: {value}{unit}'。

    S10(2026-08-13): 末尾内联标 [CONFLICT]（params 带 _value_alternatives 时），冲突可见不埋 OI。
    """
    params = e.get("params")
    if not isinstance(params, dict) or not params:
        return e.get("description", "") or ""
    rendered: Optional[str] = None
    # P1+P2 G4 问题2: 优先用模板 spec_value_tpl 渲染自然语言（消除英文 slot 名）
    if spec_tpl_map:
        _fp = _entry_anchor(e)
        _tpl = (spec_tpl_map.get(_fp) or {}).get("spec_value_tpl", "")
        if _tpl:
            try:
                _fill = {}
                for _k, _v in params.items():
                    _val = str(_v.get("value", "")) if isinstance(_v, dict) else str(_v)
                    _unit = str(_v.get("unit", "")) if isinstance(_v, dict) else ""
                    _fill[_k] = f"{_val}{_unit}" if (_unit and _unit not in _val) else _val
                _rendered = _tpl.format(**_fill)
                _rendered = re.sub(r"\{[^}]+\}", "", _rendered).strip()  # 清未填占位符
                # R2.1 + P1+P2 G4: 词组去重 + 模板字面单位×fill单位坍缩（统一收口 _collapse_dup_units）
                _rendered = _collapse_dup_units(_rendered)
                if _rendered:
                    rendered = _rendered
            except Exception:
                pass
    # R2.2(2026-08-17)：T-DERIVED 派生元数据人性化渲染（治 §7.3 英文机器 dump：
    # "standard_ref: GB/T 9254.1；derivation_rule: DERIVE-T-011；derived_from_anchor: …"）
    # 锚点线参数键 derived_from_anchor；读侧兜底旧 derived_from_fingerprint。
    _df_keys = ("derived_from_anchor", "derived_from_fingerprint")
    if rendered is None and any(_k in params for _k in _df_keys):
        _df = next((params[_k] for _k in _df_keys if _k in params), None)
        _dfv = (_df.get("value") if isinstance(_df, dict) else _df) or ""
        _parts = [f"由 {_dfv} 派生".strip()]
        _rule = params.get("derivation_rule")
        _rv = (_rule.get("value") if isinstance(_rule, dict) else _rule) or ""
        if str(_rv).strip():
            _parts.append(f"规则 {_rv}")
        for _k, _v in params.items():
            if _k in _df_keys + ("derivation_rule",):
                continue
            _val = (_v.get("value") if isinstance(_v, dict) else _v)
            if not str(_val or "").strip():
                continue
            if _k == "standard_ref":
                _parts.append(f"引用标准 {_val}")
            else:
                _parts.append(f"{translate_param(_k, param_zh) or _k}: {_val}")
        rendered = "；".join(_parts)
    # 兜底：dump '{k}: {value}{unit}'（R2: k 经 translate_param 转中文，无词典回退英文）
    if rendered is None:
        segs: List[str] = []
        for k, v in params.items():
            if isinstance(v, dict):
                val = str(v.get("value", ""))
                unit = str(v.get("unit", ""))
            else:
                val, unit = str(v), ""
            if not val.strip():
                continue  # R2.2: 空值参数不渲染（治 "测试标准: " 空键残留）
            _k_zh = translate_param(k, param_zh) or k
            # P1+P2 G4 Q4: 单位拼接修复（val 已含 unit 字符时不重复拼，避免 29V-48VV / 50g/L±5g/Lg/L）
            _txt = f"{val}{unit}" if (unit and unit not in val) else val
            # R2.2: 通用 value 键承载长文本时裸渲染（治 "数值: 正常工作状态，按GB/T…" 前缀噪声）
            segs.append(_txt if (k == "value" and len(val) > 12) else f"{_k_zh}: {_txt}")
        rendered = "；".join(segs)
    # S10: 矛盾值内联标 CONFLICT
    _conf = _format_param_conflicts(params, param_zh)
    return rendered + _conf if _conf else rendered


_TITLE_CLEAN_RE = re.compile(r"\[NEEDS\s+CLARIFICATION[^\]]*\]|\[NEEDS-QUANTIFICATION\]")


def _clean_title(e: dict) -> str:
    """剥离 title 残留的质量标记（规范路径在 tags，旧数据残留 title）。复刻 agent:385-397。"""
    return _TITLE_CLEAN_RE.sub("", e.get("title", "") or "").strip()


def _priority_label(e: dict) -> str:
    p = (e.get("priority") or "").strip().lower()
    return {"must": "MUST", "should": "SHOULD", "could": "COULD"}.get(
        p, (e.get("priority") or "").upper() or "MUST"
    )


def _enforce_ac_contract(e: dict, spec_tpl_map: Optional[Dict[str, Dict[str, str]]] = None,
                         param_zh: Optional[dict] = None) -> Optional[str]:
    """消费 _ac_contract.must_cover，向 AC 追加缺失参数的验证子句。

    复刻 yxspec-prd-generate-worker.md:363-381 的确定性部分：
      - 无 _ac_contract → 原 AC 不变
      - must_cover 参数 {expected_value}{expected_unit} 未在 AC 中（模糊匹配忽略空白）→ 追加
      - should_cover 不注入（建议性，登记 review 而非 AC）
      - must_cover ≥5 且 AC 原始为空 → BLOCKING，返回 None（上游跳过渲染，OI 由 splice 登记）
    S10(2026-08-13): 原 AC 为空时，用 slot acceptance_tpl 渲染人性化 AC 基底（双视角 human_desc，
    治 B4；build_slot_spec_tpl 已加载 acceptance_tpl 但此前无消费者）。仅填空 AC，不改已填 AC。
    R2(2026-08-14): ① 追加格式 `验证{label}={ev}{eu}` → `验证{zh_label}为{ev}{eu中文}`，
    zh_label 经 translate_param（slots zh_label/全局词典/词元组合，无译回退旧格式）；
    ② AC 原文先过 _normalize_ac_machine_keys 归一化历史机器键（`k=v` → `中文为v`），
    值匹配逻辑不变（target 为 value+unit，与键名无关）。
    返回处理后的 AC 文本，或 None 表示 BLOCKING。
    """
    ac = e.get("acceptance_criteria", "") or ""
    # S10: 原 AC 为空 → 用 acceptance_tpl 渲染人性化基底（仅空 AC，避免改已填 AC）
    if not ac.strip() and spec_tpl_map:
        _fp = _entry_anchor(e)
        _atpl = (spec_tpl_map.get(_fp) or {}).get("acceptance_tpl", "")
        if _atpl:
            try:
                _fill = {}
                for _k, _v in (e.get("params") or {}).items():
                    _val = str(_v.get("value", "")) if isinstance(_v, dict) else str(_v)
                    _unit = str(_v.get("unit", "")) if isinstance(_v, dict) else ""
                    _fill[_k] = f"{_val}{_unit}" if (_unit and _unit not in _val) else _val
                # 先剔除非 param 键的占位符（如 {unit}/{test_condition}），避免 format() KeyError
                _atpl2 = re.sub(r"\{([^}]+)\}",
                                lambda m: m.group(0) if m.group(1) in _fill else "", _atpl)
                _ac = _atpl2.format(**_fill).strip()
                _ac = _collapse_dup_units(_ac)  # R2.1: 模板字面单位 × fill 单位双重书写坍缩
                if _ac:
                    ac = _ac
            except Exception:
                pass
    contract = e.get("_ac_contract") or {}
    if not contract:
        return _normalize_ac_machine_keys(ac, param_zh)
    must_cover = contract.get("must_cover") or []
    if must_cover and not ac.strip() and len(must_cover) >= 5:
        return None  # BLOCKING
    # R2: 历史机器键归一化（worker 写的 `k=v` → `中文为v`），在值匹配前做（值不变，匹配不受影响）
    ac = _normalize_ac_machine_keys(ac, param_zh)
    ac_norm = re.sub(r"\s", "", ac)
    extra: List[str] = []
    for mc in must_cover:
        ev = str(mc.get("expected_value", ""))
        eu = str(mc.get("expected_unit", ""))
        target = re.sub(r"\s", "", ev + eu)
        if not target:
            continue
        # R2: 双形态匹配 —— 归一化已把 AC 内英文单位转中文（120seconds→120秒），
        # target 须同时比对 原形态 与 中文单位形态，否则误判未覆盖 → 重复追加
        target_zh = re.sub(r"\s", "", ev + translate_unit(eu, param_zh))
        if target not in ac_norm and target_zh not in ac_norm:
            label = mc.get("param") or mc.get("label") or "参数"
            _zh = translate_param(label, param_zh)
            # R2.1: 单位防重守卫——ev 已含单位（5V + V / 60min + min / 1.25倍 + 倍）时不再拼 eu，
            # 治 VV/minmin/倍倍（首轮 deepseek 全流程实测 5 处）
            _eu = ""
            if eu and (eu not in ev) and (translate_unit(eu, param_zh) not in ev):
                _eu = translate_unit(eu, param_zh)
            if _zh:
                # R2: 中文标签 + 英文单位转中文（未收录单位原样）
                extra.append(f"验证{_zh}为{ev}{_eu}")
            else:
                extra.append(f"验证{label}={ev}{_eu}")  # 无译回退旧格式（不阻塞）
    if extra:
        joined = "；".join(extra)
        return (ac.rstrip("；;。. ") + "；" + joined) if ac.strip() else joined
    return ac


def _domain_display_name(tc: str, dom: str, name_map: Dict[Tuple[str, str], str]) -> str:
    if dom in ("UNKNOWN", "_UNKNOWN", ""):
        return "未锚定"
    if tc == "F":
        return domains.F_DOMAIN_NAMES.get(dom, dom)
    return name_map.get((tc, dom), dom)


def _is_unanchored(e: dict) -> bool:
    fp = _entry_anchor(e)
    return (fp in ("UNANCHORED", "UNMATCHED")
            or "UNANCHORED" in (e.get("req_id", "") or ""))


def _seq_of(req_id: str) -> int:
    m = re.search(r"(\d+)$", req_id or "")
    return int(m.group(1)) if m else 0


# ── 域名映射构建（NFR 域中文名；锚点线 V2.0 数据源=anchor_index.json）────────

def build_domain_name_map(anchor_index_path: str) -> Dict[Tuple[str, str], str]:
    """构建 (type_code, domain_code) → 域中文显示名 映射（锚点线 V2.0）。

    数据源 = anchor_index.json domains[]（build-anchor-index 产物，含
    type_code/domain_code/domain_name/description）。
    F 域不在此构建（用 domains.F_DOMAIN_NAMES）。
    """
    name_map: Dict[Tuple[str, str], str] = {}
    if anchor_index_path and os.path.exists(anchor_index_path):
        try:
            idx = json.loads(open(anchor_index_path, encoding="utf-8").read())
            for d in idx.get("domains", []):
                tc, dom, nm = d.get("type_code", ""), d.get("domain_code", ""), d.get("domain_name", "")
                if tc in ("P", "H", "M", "T", "R") and dom and nm and nm != dom:
                    name_map[(tc, dom)] = nm
        except Exception:
            pass
    return name_map


def build_spec_tpl_map(anchor_index_path: str) -> Dict[str, Dict[str, str]]:
    """P1+P2 G4 问题2（锚点线 V2.0）: 预加载 anchor_id → {spec_value_tpl, acceptance_tpl}。

    从 anchor_index.json 条目读 spec_value_tpl / acceptance_tpl（模板可选扩展字段，
    当前锚点模板未声明时返回空 map——调用方按空回退 dump 渲染，不阻塞）。
    """
    tpl_map: Dict[str, Dict[str, str]] = {}
    if not anchor_index_path or not os.path.exists(anchor_index_path):
        return tpl_map
    try:
        idx = json.loads(open(anchor_index_path, encoding="utf-8").read())
    except Exception:
        return tpl_map
    for _aid, _info in (idx.get("entries", {}) or {}).items():
        if not isinstance(_info, dict):
            continue
        _sv = _info.get("spec_value_tpl", "")
        if _sv:
            tpl_map[_aid] = {"spec_value_tpl": _sv,
                             "acceptance_tpl": _info.get("acceptance_tpl", "")}
    return tpl_map


# ── §3.2 F 类功能详解 ─────────────────────────────────────────────

def render_sec32_f(merged_entries: List[dict],
                   included_domains: Optional[List[str]] = None,
                   name_map: Optional[Dict[Tuple[str, str], str]] = None,
                   spec_tpl_map: Optional[Dict[str, Dict[str, str]]] = None,
                   param_zh: Optional[dict] = None) -> str:
    """渲染 §3.2 功能详解：按 domains.sort_f_domains 域序，每域一个 ### 3.2.N 子节 + 7 列表。

    S4 路径删除(2026-08-18)：UNANCHORED 一律不进正文（唯一承载 = A.2.3 新锚点候选），
    无开关——历史上 unanchored_to_body 三次被翻回 true 致「未锚定」兜底章节回归，故移除路径本体。
    """
    name_map = name_map or {}
    # S4 路径删除(2026-08-18)：UNANCHORED 无条件不进正文（唯一承载=A.2.3），无开关
    f_entries = [e for e in merged_entries if e.get("_type_code") == "F"
                 and not _is_unanchored(e)]
    by_dom: Dict[str, List[dict]] = {}
    for e in f_entries:
        by_dom.setdefault(e.get("_domain", "") or "_UNKNOWN", []).append(e)
    ordered_doms = domains.sort_f_domains(list(by_dom.keys()))
    # included_domains（fc 重映射后的活跃域）优先；非 included 域理论上不会出现（splice 会移除空域）
    if included_domains:
        inc = [d for d in ordered_doms if d in included_domains]
        ordered_doms = inc + [d for d in ordered_doms if d not in included_domains]

    lines: List[str] = ["## 3.2 功能详解", ""]
    for i, dom in enumerate(ordered_doms, 1):
        entries = sorted(by_dom[dom], key=lambda e: _seq_of(e.get("req_id", "")))
        lines.append(f"### 3.2.{i} {_domain_display_name('F', dom, name_map)}")
        lines.append("")
        lines.append(F_HEADER_7COL)
        lines.append(F_SEP_7COL)
        for e in entries:
            _ac = _enforce_ac_contract(e, spec_tpl_map, param_zh)
            if _ac is None:
                continue  # BLOCKING：跳过正文渲染，OI 由 splice 登记
            lines.append("| {} | {} | {} | {} | {} | {} | {} |".format(
                e.get("req_id", ""),
                _clean_title(e),
                e.get("description", "") or "",
                _priority_label(e),
                _ac,
                _source_link(e),
                KB_DASH,
            ))
        lines.append("")
    return "\n".join(lines)


# ── §4~§8 NFR 章节 ───────────────────────────────────────────────

def render_nfr_sections(merged_entries: List[dict],
                        name_map: Dict[Tuple[str, str], str],
                        spec_tpl_map: Optional[Dict[str, Dict[str, str]]] = None,
                        param_zh: Optional[dict] = None) -> str:
    """渲染 §4~§8 非功能需求：按 _type_code 分章，章内按域分 ### N.M 子节 + 7 列表。

    注：§7 试验验证首版采用与其它章一致的 ### 7.M 结构（不做 7.1 总览/7.2 详情拆分）；
    若 verifier 要求 §7.1 总览表，后续迭代补。
    """
    lines: List[str] = []
    for tc, ch_num, ch_title in NFR_CHAPTERS:
        # S4 路径删除(2026-08-18)：UNANCHORED 无条件不进正文（唯一承载=A.2.3）
        bucket = [e for e in merged_entries if e.get("_type_code") == tc
                  and not _is_unanchored(e)]
        lines.append(f"# 第{ch_num}章：{ch_title}")
        lines.append("")
        if not bucket:
            lines.append("")
            continue
        by_dom: Dict[str, List[dict]] = {}
        for e in bucket:
            by_dom.setdefault(e.get("_domain", "") or "_UNKNOWN", []).append(e)
        # 域内按 req_id seq 升序；域间保持 merged 出现序（稳定）
        for j, dom in enumerate(by_dom.keys(), 1):
            entries = sorted(by_dom[dom], key=lambda e: _seq_of(e.get("req_id", "")))
            lines.append(f"### {ch_num}.{j} {_domain_display_name(tc, dom, name_map)}")
            lines.append("")
            lines.append(NFR_HEADER_7COL)
            lines.append(NFR_SEP_7COL)
            for e in entries:
                _ac = _enforce_ac_contract(e, spec_tpl_map, param_zh)
                if _ac is None:
                    continue
                _title = _clean_title(e)
                _params = _render_params(e, spec_tpl_map, param_zh)
                lines.append("| {} | {} | {} | {} | {} | {} | {} |".format(
                    e.get("req_id", ""),
                    _title,
                    _params,
                    _priority_label(e),
                    _ac,
                    _source_link(e),
                    KB_DASH,
                ))
            lines.append("")
    return "\n".join(lines)


# ── §A.7 法规合规矩阵（S6, 2026-08-13）──────────────────────────────

def render_r_compliance_matrix(merged_entries: List[dict],
                               name_map: Optional[Dict[Tuple[str, str], str]] = None) -> str:
    """S6(2026-08-13): 渲染 §A.7 法规合规矩阵 — R 类（法规认证）需求的合规交叉引用。

    治死法B：R 类需求确定性可见（不悬空）。§A.5 是六维评分（非合规矩阵），故 R 类合规
    交叉引用独立成 §A.7。scripted 模式由 splice 注入（锚 `## A.6` 前）。REQ-ID 列保持
    MERGED-xxx 占位，终定由 _assign_final_req_ids 完成。
    """
    name_map = name_map or {}
    r_entries = [e for e in merged_entries
                 if e.get("_type_code") == "R" and not _is_unanchored(e)]
    lines = [
        "## A.7 法规合规矩阵（R 类合规交叉引用）", "",
        "> **生成说明**：S6 确定性渲染 R 类（法规认证）需求的合规交叉引用，确保 R 类需求"
        "可见、不悬空（治 死法B）。REQ-R-* 与法规文档来源逐条对应。", "",
        "| REQ-ID | 合规需求 | 优先级 | 来源（法规/认证文档） |",
        "|:---|:---|:---:|:---|",
    ]
    if not r_entries:
        lines.append("| — |（本项目无 R 类法规需求）| — | — |")
    for e in sorted(r_entries, key=lambda x: _seq_of(x.get("req_id", ""))):
        lines.append("| {} | {} | {} | {} |".format(
            e.get("req_id", ""),
            _clean_title(e),
            _priority_label(e),
            _source_link(e),
        ))
    lines.append("")
    return "\n".join(lines)


# TODO（后续迭代）：render_sec21_positioning / render_sec23_bom
# §2.1 产品定位（H/F/R + anchor-template 拼装，几乎全确定性）、§2.3 BOM（H-type 字段映射）。
# 首版暂留 worker 渲染，待 §3.2/NFR 脚本化路径稳定后再迁出。
