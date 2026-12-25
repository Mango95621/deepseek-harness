"""anchor_index.py — 锚点模板加载与索引（V2.0 锚点线，替代 fp_tree.py 指纹树）。

2026-08-29 决策：放弃四级指纹树（type→domain→subdomain→LEAF + fingerprint），
退回锚点方案。数据源 = @pkg/templates/anchor-templates/ 下 6 大板块锚点模板：
  功能（{product_type}-function-anchor-template.yaml，按产品形态替换）
  + 性能/硬件/结构/试验/认证 五份 NFR 模板（product_type: common，跨形态通用）
  + anchor-common.yaml（共享段：applies_to 形态裁剪规则等）

扁平化索引（替代 fp_index.json → anchor_index.json）：
  {anchor_id: {anchor_id, type_code, dimension, template_file, domain, domain_name,
               name, keywords, mandatory, priority, note, channels, typical_count,
               disambiguation, scope_boundary, value_anchors, route_to_fc,
               route_to_nfr, applies_to, form_excluded}}

形态裁剪（anchor-common.yaml applies_to_rules 唯一规则源）：
  - 功能模板按 product_type 整份选择；
  - NFR 锚点带 applies_to 且 form_factor 不在列表 → form_excluded=True（保留条目打标，
    下游约定：extract 跳过 / merge 不计覆盖缺失 / generate 不生成子节）。
  - form_factor 缺省从 product_type 映射（common.product_type_mapping：bcm→tbox、ic→idc）。

匹配引擎：自 fp_tree.py A1 引擎原样移植（句子级确定性匹配 / 表格 cell 级 / 行分类 /
强弱关键词判定），算法与数据源无关，仅将 fingerprint 主键换为 anchor_id——
test_l1_deterministic 回归语义不变。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import yaml

# ── 类型别名 ──────────────────────────────────────────────────────────────
AnchorEntry = Dict[str, Any]          # 单条锚点索引条目
AnchorIndex = Dict[str, AnchorEntry]  # anchor_id → 条目
KeywordIndex = Dict[str, List[str]]   # keyword → [anchor_id, ...]
DomainInfo = Dict[str, Any]           # 类别（域）元信息

# dimension → type_code 映射（六板块固定）
DIMENSION_TYPE_MAP = {
    "function": "F",
    "performance": "P",
    "hardware": "H",
    "structure": "M",
    "test": "T",
    "regulation": "R",
}
TYPE_ORDER = {"F": 0, "P": 1, "H": 2, "M": 3, "T": 4, "R": 5}

# 功能模板文件名模式（product_type 直接拼入；当前形态族：tbox / bcm / ic）
FUNCTION_TEMPLATE_FMT = "{product_type}-function-anchor-template.yaml"
# NFR 模板固定文件名（跨产品通用，product_type: common）
NFR_TEMPLATES = {
    "performance": "performance-anchor-template.yaml",
    "hardware": "hardware-anchor-template.yaml",
    "structure": "structure-anchor-template.yaml",
    "test": "test-anchor-template.yaml",
    "regulation": "regulation-anchor-template.yaml",
}
COMMON_FILE = "anchor-common.yaml"


# ── 匹配原语归一（A2，自 fp_tree.py 移植）───────────────────────────────
# 三处匹配（file 级 / sentence 级 / UNMATCHED entry 级）共用同一关键词归一化，
# 防止各处 str()/lower() 规则漂移。

def _kw_normalize(kw: Any) -> str:
    """关键词归一化原语：str() + strip + lower。三处匹配统一走本函数。"""
    return str(kw).strip().lower() if kw is not None else ""


# ── A1 句子级确定性引擎（自 fp_tree.py 原样移植，fp→anchor 换名）─────────
_META_HEADING_RE = re.compile(r'^#{1,6}\s')
_META_TOC_RE = re.compile(
    r'(?:\.{4,}|\.\s*\.\s*)\s*\d{1,4}\s*$'
    r'|^\s*\d+(?:[.．]\d+)+[.．]?\s*\S[^\n]{0,100}?\.?\s*\d{1,4}\s*$')
# content-first（2026-09-01）：变更履历/元数据行识别——含日期模式（V\d+.\d+ / 20xx-xx-xx）
# 或表格含作者名（中文名 2~3 字 + 日期），无独立需求语义，line_register 标 skip。
_META_CHANGELOG_RE = re.compile(
    r'^\s*\|.*(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}|V?\d+[.]\d+(?:[.]\d+)?).*(?:|.*)$',
    re.IGNORECASE)
_META_DATE_ONLY_RE = re.compile(r'20\d{2}[-/]\d{1,2}[-/]\d{1,2}')
_SENT_SPLIT_RE = re.compile(r'[。；;！？\n]')
_L1_SUBSTR_MAX = 8

_WEAK_KW_RE = re.compile(r'^(?:0x[0-9a-f]{1,4}|[0-9a-f]{1,2}|.{1,3})$', re.IGNORECASE)


# ── 需求句确定性判别器（方案2，FB-PRD-MAND-001 后续增强 + content-first 2026-09-01）──
# 目的：治 hit-map 两大残余——①泛词强命中落在元数据/纯数据行（误提取）②无关键词
# 命中的真需求句（漏提取）。纯语言学通用特征（模态动词/指令码/数值单位/行为动词/
# Topic 模式）+ content-first 结构性特征（协议字段定义/裸信号标识符），产品形态无关，
# 零硬编码产品术语。
# 评分：hex(+2) 模态(+2) Topic(+2) 数值单位(+1) 行为动词(+1) 字段定义(+1) 信号标识(+1)
# 双阈值（content-first，2026-09-01）：
#   admit_threshold（默认 1）= 进 unmatched_req / 登记网的准入门槛（治"协议字段型需求
#      score<2 全链不可见"的洞——SYSTEM_POWER_OFF / ASIL / TBOX校时 仅含 1 项结构特征）
#   strong_threshold（默认 2）= C-G5-8 硬任务与 source_recall_strong 分母口径（保持纪律）
# 全部阈值/权重/特征可经 configure_detector(detector_cfg) 配置化（零硬编码，全产品形态通用）。

# 基础特征（默认权重）
_REQ_FEATURES = [
    ("hex",    re.compile(r'0[xX][0-9A-Fa-f]{1,4}\b'), 2),
    ("modal",  re.compile(
        r'\bSHALL\b|必须|应当|需要|不得|禁止|不允许'
        r'|应(?=[支具处执检发上收传储控保显提判运进处完响])'), 2),
    ("topic",  re.compile(r'\b[A-Za-z][A-Za-z0-9_]{1,31}/[A-Za-z0-9_/]{1,63}\b'), 2),
    ("unit",   re.compile(
        r'\d(?:\.\d+)?\s*(?:kV|mV|mA|kHz|MHz|km/h|kW|kB|MB|GB|ms|us|V|A|Ah|W|Hz|s|min|h|km|mm|cm|m|dB|%|℃|°C|Ω'
        r'|字节|Byte|位|次|级|秒|分钟|小时|毫安|伏|瓦)', re.IGNORECASE), 1),
    ("verb",   re.compile(
        r'支持|具备|实现|执行|触发|检测|判定|拒绝|上报|采集|解析|转发|发送|接收|存储|记录'
        r'|校验|监听|控制|提示|报警|告警|唤醒|休眠|重启|恢复|清除|更新|同步|保护|断开|闭合'
        r'|点亮|熄灭|显示|响应|处理|完成|输出'), 1),
]
# content-first 结构性特征（2026-09-01，治协议字段型需求静默漏提）：
#   field_def  协议字段定义行：`SYSTEM_POWER_OFF: 0x10` / `<字段名>: <值>` / `TBOX_TIME_SYNC: 0x2C`
#   symbol     裸信号标识符 + 冒号/等号：`RECEIVEUNIT_ID=` / `VEHICLE_SET:`（命令码/寄存器/字段名行）
#   table_field 表格字段行（2026-09-01 增补，治跨 cell 裸字段名行）：行内含大写标识符
#               （容忍 **加粗** 与 `[]` 序号）且同含 hex/数值——`| **BCM_TBOX_ClockInfo** | 0x14201011 |`
_REQ_FIELD_DEF_RE = re.compile(
    r'\b[A-Z][A-Za-z0-9_]{3,}\s*[:：]\s*(?:0[xX][0-9A-Fa-f]+|\d+[A-Za-z%℃°Ω]*|[A-Za-z][A-Za-z0-9_]{1,})')
_REQ_SYMBOL_RE = re.compile(r'\b[A-Z][A-Z0-9_]{2,}(?:\s*[:：]|\s*[=])')
# 表格字段行：行内"大写标识符（容忍 **加粗** / [] 序号）+ 同行 hex"复合判定（治跨 cell 裸字段名行
# 如 `| **BCM_TBOX_ClockInfo** | CAN Extended | 0x14201011 |`）。拆两子正则，规避单正则跨 cell 顺序假设。
_REQ_TBL_SYM_RE = re.compile(r'\*\*[A-Za-z][A-Za-z0-9_]{3,}\*\*|\b[A-Z][A-Za-z0-9_]{3,}(?:\[\d+\])?\s*[|]')
_REQ_TBL_HEX_RE = re.compile(r'\b0[xX][0-9A-Fa-f]{2,}\b')
_REQ_TABLE_FIELD_RE = None  # 占位（复合判定见 requirement_score）

# 特征开关与权重（configure_detector 可覆写）
_REQ_ENABLE_FIELD_DEF = True
_REQ_ENABLE_SYMBOL = True
_REQ_ENABLE_TABLE_FIELD = True
_REQ_EXTRA_PATTERNS: List[Tuple[str, re.Pattern, int]] = []  # 项目级追加 {name, pattern, weight}
# 双阈值（content-first）
_REQ_ADMIT_THRESHOLD = 1    # 进 unmatched_req / 登记网门槛
_REQ_STRONG_THRESHOLD = 2   # C-G5-8 硬任务 / source_recall_strong 分母口径


def configure_detector(detector_cfg: Optional[Dict] = None) -> None:
    """按 config.requirement_detector 更新判别器阈值/权重/特征（零硬编码，全产品通用）。

    无配置/配置缺键时保持默认，保证测试零配置可跑。detector_cfg 支持：
      admit_threshold / strong_threshold
      feature_weights: {hex, modal, topic, unit, verb, field_def, symbol}
      enable_field_def / enable_symbol / extra_patterns: [{name, pattern, weight}]
    """
    global _REQ_ADMIT_THRESHOLD, _REQ_STRONG_THRESHOLD
    global _REQ_ENABLE_FIELD_DEF, _REQ_ENABLE_SYMBOL, _REQ_EXTRA_PATTERNS
    global _REQ_ENABLE_TABLE_FIELD, _REQ_FEATURES
    if not detector_cfg or not isinstance(detector_cfg, dict):
        return
    _REQ_ADMIT_THRESHOLD = int(detector_cfg.get("admit_threshold", _REQ_ADMIT_THRESHOLD))
    _REQ_STRONG_THRESHOLD = int(detector_cfg.get("strong_threshold", _REQ_STRONG_THRESHOLD))
    _REQ_ENABLE_FIELD_DEF = bool(detector_cfg.get("enable_field_def", _REQ_ENABLE_FIELD_DEF))
    _REQ_ENABLE_SYMBOL = bool(detector_cfg.get("enable_symbol", _REQ_ENABLE_SYMBOL))
    _REQ_ENABLE_TABLE_FIELD = bool(detector_cfg.get("enable_table_field", _REQ_ENABLE_TABLE_FIELD))
    _fw = detector_cfg.get("feature_weights") or {}
    _REQ_FEATURES = [(n, p, int(_fw.get(n, w))) for n, p, w in _REQ_FEATURES]
    _eps = detector_cfg.get("extra_patterns") or []
    _REQ_EXTRA_PATTERNS = []
    for _ep in _eps:
        if isinstance(_ep, dict) and _ep.get("pattern"):
            try:
                _REQ_EXTRA_PATTERNS.append(
                    (str(_ep.get("name", "extra")), re.compile(str(_ep["pattern"])),
                     int(_ep.get("weight", 1))))
            except re.error:
                continue  # 非法项目级正则跳过（不阻塞）


def get_strong_threshold() -> int:
    """C-G5-8 / source_recall_strong 使用的 strong 阈值（verifier._req_strong 同源）。"""
    return _REQ_STRONG_THRESHOLD


def get_admit_threshold() -> int:
    """unmatched_req / 登记网使用的准入阈值。"""
    return _REQ_ADMIT_THRESHOLD


def requirement_score(text: str) -> int:
    """需求句特征评分（确定性，可配置）。任意文本可调用，无状态。"""
    if not text:
        return 0
    score = 0
    for _name, _pat, _w in _REQ_FEATURES:
        if _pat.search(text):
            score += _w
    if _REQ_ENABLE_FIELD_DEF and _REQ_FIELD_DEF_RE.search(text):
        score += 1
    if _REQ_ENABLE_SYMBOL and _REQ_SYMBOL_RE.search(text):
        score += 1
    if _REQ_ENABLE_TABLE_FIELD and _REQ_TBL_SYM_RE.search(text) and _REQ_TBL_HEX_RE.search(text):
        score += 1  # 表格字段行：大写标识符 ∧ 同行 hex（复合）
    for _name, _pat, _w in _REQ_EXTRA_PATTERNS:
        if _pat.search(text):
            score += _w
    return score


def is_requirement_sentence(text: str) -> bool:
    """需求句判定（准入口径）：score ≥ admit_threshold（默认 1）。

    content-first：任一强特征（指令码/模态/Topic）或（数值单位+行为动词）组合，
    或单一结构特征（协议字段定义/信号标识）即纳入捕获网——治"score<2 静默漏提"。
    纪律口径（C-G5-8 硬任务）见 is_strong_requirement。
    """
    return requirement_score(text) >= _REQ_ADMIT_THRESHOLD


def is_strong_requirement(text: str) -> bool:
    """需求句判定（纪律口径）：score ≥ strong_threshold（默认 2）。

    C-G5-8 硬任务 / source_recall_strong 分母用此口径，保持任务纪律（不因准入门槛
    降低而把弱特征行升为硬任务）。"""
    return requirement_score(text) >= _REQ_STRONG_THRESHOLD


def _is_strong_kw(kw: str) -> bool:
    """强关键词：中文≥2字 或 字母数字词≥4字符（排除 3 字母跨域泛词/短码）。"""
    k = kw.strip().lower()
    if not k or _WEAK_KW_RE.match(k):
        return False
    if re.search(r'[一-鿿]{2,}', k):
        return True
    return bool(re.match(r'^[a-z0-9_/:.\-]{4,}$', k))


# content-first（2026-09-01）：表格行"行为描述列"检测——表格行整行 score<admit 但某 cell 含
# 行为动词（支持/上报/控制/检测…）或"命令码+中文功能词"共现时，该行具独立需求语义
# （治路径 G：协议信号表/DVPR 试验表行为描述列被整行 score 判非需求而漏提）。
_REQ_BEHAVIOR_CELL_RE = re.compile(
    r'(?:支持|具备|实现|执行|触发|检测|判定|上报|采集|解析|转发|发送|接收|控制|提示|报警|告警'
    r'|唤醒|休眠|重启|恢复|清除|更新|同步|保护|显示|响应|处理|输出|关闭|开启|上报|下发'
    r'|等级|要求|范围|上限|下限|阈值|标准|须|应|不得|禁止|规定)')


def _table_row_has_behavior(cells: List[str]) -> bool:
    """表格行行为描述列检测：任一 cell 含行为动词（独立需求语义信号）。"""
    for c in cells:
        if c and _REQ_BEHAVIOR_CELL_RE.search(c):
            return True
    return False


def _parse_line_range(line_range: Optional[str], total: int) -> Tuple[int, int]:
    """解析 "L12-340" 形式行范围 → (start_idx, end_idx)（0 基，含端点）。"""
    if not line_range:
        return 0, total - 1
    m = re.match(r'^L(\d+)\s*-\s*L?(\d+)$', str(line_range).strip())
    if not m:
        return 0, total - 1
    s, e = int(m.group(1)), int(m.group(2))
    return max(0, s - 1), min(total - 1, e - 1)


def _match_cell_text(cell_text: str, kw_set: set, anchors_by_kw: Dict[str, List[str]],
                     _memo: Dict[str, set]) -> set:
    """表格行 cell 级匹配（🟡 精确模式，不滑窗）：kw 是 cell（或 <br> 拆分后子段）的子串。
    纯数字 kw 在表格行不计（防 '8'/'22' 噪声命中）。返回命中 anchor 集。"""
    key = cell_text[:120]
    if key in _memo:
        return _memo[key]
    anchors_hit: set = set()
    for seg in [s.strip() for s in cell_text.split("<br>")]:
        if not seg:
            continue
        seg_l = seg.lower()
        for kw in kw_set:
            if kw.isdigit():
                continue
            if kw in seg_l:
                for aid in anchors_by_kw.get(kw, []):
                    anchors_hit.add(aid)
    _memo[key] = anchors_hit
    return anchors_hit


# ── 锚点模板加载 ──────────────────────────────────────────────────────────

def resolve_form_factor(product_type: str, common_cfg: Optional[Dict] = None,
                        explicit: str = "") -> str:
    """解析 form_factor：显式传参 > 映射表（anchor-common applies_to_rules）。

    product_type（tbox/bcm/ic）→ form_factor（13 形态代号）；未命中映射时原样返回。
    """
    if explicit:
        return explicit
    mapping = {}
    if common_cfg:
        rules = common_cfg.get("applies_to_rules") or {}
        mapping = rules.get("product_type_mapping") or {}
    pt = (product_type or "").strip()
    return str(mapping.get(pt, pt))


def _iter_template_anchors(data: Dict, type_code: str, template_file: str,
                           form_factor: str, valid_form_factors: set) -> Tuple[
        List[Tuple[str, AnchorEntry, DomainInfo]], List[Dict]]:
    """解析单份模板 categories[].anchors[] → [(anchor_id, entry, domain_info)] + 裁剪清单。"""
    out: List[Tuple[str, AnchorEntry, DomainInfo]] = []
    excluded: List[Dict] = []
    for cat in data.get("categories") or []:
        if not isinstance(cat, dict):
            continue
        cat_id = str(cat.get("id", "")).strip()
        cat_name = str(cat.get("name", "")).strip()
        cat_desc = str(cat.get("description", "")).strip()
        anchor_count = 0
        excluded_count = 0
        for a in cat.get("anchors") or []:
            if not isinstance(a, dict):
                continue
            aid = str(a.get("anchor_id", "")).strip()
            if not aid:
                continue
            applies_to = [str(x) for x in (a.get("applies_to") or [])]
            # 形态裁剪（anchor-common applies_to_rules.trim_rule）：
            # applies_to 声明且 form_factor 不在列表 → FORM-EXCLUDED（保留条目打标）
            form_excluded = bool(applies_to) and form_factor not in applies_to
            entry: AnchorEntry = {
                "anchor_id": aid,
                "type_code": type_code,
                "dimension": str(data.get("dimension", "")),
                "template_file": template_file,
                "domain": cat_id,
                "domain_name": cat_name,
                "category": cat_id,
                "category_name": cat_name,
                "name": str(a.get("name", "")),
                "keywords": [str(k) for k in (a.get("keywords") or [])],
                "is_umbrella": bool(a.get("is_umbrella", False)),
                "mandatory": bool(a.get("mandatory", False)),
                "priority": str(a.get("priority", "")),
                "note": str(a.get("note", "")),
                "channels": [str(c) for c in (a.get("channels") or [])],
                "typical_count": a.get("typical_count"),
                "disambiguation": a.get("disambiguation", ""),
                "scope_boundary": a.get("scope_boundary") or {},
                "value_anchors": a.get("value_anchors") or [],
                "route_to_fc": a.get("route_to_fc", ""),
                "route_to_nfr": a.get("route_to_nfr", ""),
                "route_to_nfr_anchor": a.get("route_to_nfr_anchor", ""),
                "applies_to": applies_to,
                "form_excluded": form_excluded,
            }
            out.append((aid, entry, {}))  # domain_info 后聚合填充
            anchor_count += 1
            if form_excluded:
                excluded_count += 1
                excluded.append({"anchor_id": aid, "applies_to": applies_to})
        domain_info: DomainInfo = {
            "type_code": type_code,
            "domain_code": cat_id,
            "domain_name": cat_name,
            "description": cat_desc,
            "anchor_count": anchor_count,
            "excluded_count": excluded_count,
        }
        # 回填该类别元信息到输出（占位替换最后追加）
        out.append(("__domain__", domain_info, domain_info))
    return out, excluded


def load_anchor_templates(templates_dir: str, product_type: str,
                          form_factor: str = "") -> Tuple[
        AnchorIndex, KeywordIndex, List[DomainInfo], Dict[str, Any]]:
    """加载 6 大板块锚点模板 + anchor-common，构建扁平化锚点索引。

    Args:
        templates_dir: anchor-templates 目录路径
        product_type: 产品形态（选功能模板文件，如 tbox/bcm/ic）
        form_factor: 显式形态代号（空 = 从 product_type 映射，13 形态裁剪用）

    Returns:
        (anchor_index, keyword_index, domains, meta)
        meta: {templates_dir, product_type, form_factor, function_template,
               form_excluded: [...], common_loaded: bool}
    """
    tdir = Path(templates_dir)
    if not tdir.exists():
        raise FileNotFoundError(f"锚点模板目录不存在：{tdir}")

    # anchor-common.yaml（可选；applies_to_rules 唯一规则源）
    common_cfg: Dict = {}
    common_path = tdir / COMMON_FILE
    if common_path.exists():
        common_cfg = yaml.safe_load(common_path.read_text(encoding="utf-8")) or {}
    ff = resolve_form_factor(product_type, common_cfg, form_factor)

    valid_ff = set((common_cfg.get("applies_to_rules") or {}).get("form_factors") or {})

    anchor_index: AnchorIndex = {}
    keyword_index: KeywordIndex = {}
    domains_map: Dict[Tuple[str, str], DomainInfo] = {}
    form_excluded: List[Dict] = []

    # ── 功能模板（按 product_type 整份选择）──
    func_file = FUNCTION_TEMPLATE_FMT.format(product_type=product_type)
    func_path = tdir / func_file
    if not func_path.exists():
        raise FileNotFoundError(
            f"功能锚点模板不存在：{func_path}（product_type={product_type}；"
            f"可用形态族见 {COMMON_FILE} / 现有 *-function-anchor-template.yaml）")
    _load_one_template(func_path, "F", anchor_index, keyword_index,
                       domains_map, form_excluded, ff, valid_ff)

    # ── 五份 NFR 模板（固定加载，跨产品通用）──
    for dim, fname in NFR_TEMPLATES.items():
        p = tdir / fname
        if not p.exists():
            raise FileNotFoundError(f"NFR 锚点模板缺失：{p}")
        _load_one_template(p, DIMENSION_TYPE_MAP[dim], anchor_index, keyword_index,
                           domains_map, form_excluded, ff, valid_ff)

    domains = sorted(domains_map.values(),
                     key=lambda d: (TYPE_ORDER.get(d["type_code"], 99), d["domain_code"]))

    meta = {
        "templates_dir": str(tdir),
        "product_type": product_type,
        "form_factor": ff,
        "function_template": func_file,
        "form_excluded": form_excluded,
        "common_loaded": bool(common_cfg),
    }
    # FB-PRD-MASTER-001/K-07（源 M-04/V1.1 扩大①）：typical_count 形态占位符治理——
    # <XXX_COUNT> 经 form-factor-params.yaml 按形态解析；未命中 → None（worker 走
    # mode_b_max_items 缺省策略），占位符字面量不再泄漏给任何 worker。
    meta["typical_count_unresolved"] = _resolve_typical_count_placeholders(
        anchor_index, tdir, ff)
    return anchor_index, keyword_index, domains, meta


_TC_PLACEHOLDER_RE = re.compile(r"^<([A-Za-z0-9_]+)>$")


def _resolve_typical_count_placeholders(anchor_index: AnchorIndex,
                                        templates_dir: Path, form_factor: str) -> List[Dict]:
    """typical_count 形态占位符解析（K-07）。

    规则：值形如 <NAME> → 查 form-factor-params.yaml[form_factor][name]（大小写不敏感）；
    命中整数 → 替换为值；否则 → 置 None 并记录 unresolved（反馈模板维护，FB4 闭环原料）。
    红线①：解析映射全为数据文件，本函数零产品专名。
    """
    params_file = templates_dir / "form-factor-params.yaml"
    ff_params: Dict[str, Any] = {}
    if params_file.exists():
        try:
            allp = yaml.safe_load(params_file.read_text(encoding="utf-8")) or {}
            blk = allp.get(form_factor)
            if isinstance(blk, dict):
                ff_params = {str(k).lower(): v for k, v in blk.items()}
        except yaml.YAMLError:
            ff_params = {}
    unresolved: List[Dict] = []
    for aid, entry in anchor_index.items():
        tc = entry.get("typical_count")
        if not isinstance(tc, str):
            continue
        m = _TC_PLACEHOLDER_RE.match(tc.strip())
        if not m:
            continue
        key = m.group(1).lower()
        val = ff_params.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and val > 0:
            entry["typical_count"] = val
        else:
            entry["typical_count"] = None
            entry["typical_count_placeholder"] = m.group(1)
            unresolved.append({"anchor_id": aid, "placeholder": m.group(1)})
    return unresolved


def _load_one_template(path: Path, type_code: str, anchor_index: AnchorIndex,
                       keyword_index: KeywordIndex,
                       domains_map: Dict[Tuple[str, str], DomainInfo],
                       form_excluded: List[Dict], form_factor: str,
                       valid_form_factors: set) -> None:
    """加载单份模板并合并进索引（重名 anchor_id 后者报错——全库唯一性硬约束）。"""
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    items, excluded = _iter_template_anchors(data, type_code, path.name,
                                             form_factor, valid_form_factors)
    form_excluded.extend(excluded)
    for aid, entry, _di in items:
        if aid == "__domain__":
            di = entry
            key = (di["type_code"], di["domain_code"])
            if key in domains_map:
                prev = domains_map[key]
                prev["anchor_count"] += di["anchor_count"]
                prev["excluded_count"] += di.get("excluded_count", 0)
            else:
                domains_map[key] = di
            continue
        if aid in anchor_index:
            raise ValueError(
                f"anchor_id 全库冲突：{aid} 已存在于 "
                f"{anchor_index[aid]['template_file']}，又出现在 {path.name}")
        anchor_index[aid] = entry
        for kw in entry["keywords"]:
            k = _kw_normalize(kw)
            if k:
                keyword_index.setdefault(k, []).append(aid)


def build_anchor_index_file(templates_dir: str, out_path: str, product_type: str,
                            form_factor: str = "", overlay_path: str = "") -> Dict[str, Any]:
    """构建锚点索引文件（JSON），替代 build_fp_index_file。

    Returns:
        {anchor_templates_dir, product_type, form_factor, function_template,
         total_anchors, total_excluded, total_domains, type_summary, domains, entries}
    """
    anchor_index, _kw, domains, meta = load_anchor_templates(
        templates_dir, product_type, form_factor)

    # FB-PRD-ANCHOR-GEN-001/K-AG2：项目 overlay（auto-anchor）确定性并入索引
    overlay_added = 0
    if overlay_path:
        from pathlib import Path as _P
        import yaml as _yaml
        _op = _P(overlay_path)
        if _op.exists():
            _ov = (_yaml.safe_load(_op.read_text(encoding="utf-8")) or {}).get("anchors") or {}
            _DIM = {"F": "function", "P": "performance", "H": "hardware",
                    "M": "structure", "T": "test", "R": "regulation"}
            # K-AG2b（2026-10-02）：overlay 域聚合进 domains 清单——此前只加 entries，
            # 导致 splice 按 domains 渲染时新域无章节 → 条目落 UNKNOWN 伪域 + 双渲染。
            # （本作用域只有已排序的 domains list，无 domains_map——直接 list 聚合后重排）
            for _e0 in _ov.values():
                _tc0 = str(_e0.get("type_code", "F"))
                _dom0 = str(_e0.get("domain", "00") or "00")
                _hit = next((d for d in domains
                             if d.get("type_code") == _tc0 and d.get("domain_code") == _dom0), None)
                if _hit is not None:
                    _hit["anchor_count"] = _hit.get("anchor_count", 0) + 1
                else:
                    domains.append({
                        "type_code": _tc0,
                        "domain_code": _dom0,
                        "domain_name": str(_e0.get("domain_name", "") or "Overlay 域"),
                        "description": f"项目 overlay 域（{_e0.get('domain_name', '') or _dom0}）",
                        "anchor_count": 1,
                        "excluded_count": 0,
                    })
            domains = sorted(domains,
                             key=lambda d: (TYPE_ORDER.get(d["type_code"], 99), d["domain_code"]))
            for _aid, _e in _ov.items():
                if _aid in anchor_index:
                    raise ValueError(f"overlay 锚点与模板冲突：{_aid}")
                _e = dict(_e)
                _tc = str(_e.get("type_code", "F"))
                # overlay 条目字段归一化（与模板条目同构，缺省值兜底）
                _e.setdefault("anchor_id", _aid)
                _e.setdefault("type_code", _tc)
                _e.setdefault("dimension", _DIM.get(_tc, "function"))
                _e.setdefault("template_file", "anchor-overlay(project)")
                _e.setdefault("domain", str(_e.get("domain", "00")))
                _e.setdefault("domain_name", "Overlay 自动生成域")
                _e.setdefault("category", _e["domain"])
                _e.setdefault("category_name", _e["domain_name"])
                _e.setdefault("name", "")
                _e.setdefault("keywords", [])
                _e.setdefault("mandatory", False)
                _e.setdefault("priority", "should")
                _e.setdefault("note", "auto-generated (anchor-gen)")
                _e.setdefault("channels", [])
                _e.setdefault("typical_count", None)
                _e.setdefault("disambiguation", "")
                _e.setdefault("scope_boundary", {})
                _e.setdefault("value_anchors", [])
                _e.setdefault("route_to_fc", "")
                _e.setdefault("route_to_nfr", "")
                _e.setdefault("route_to_nfr_anchor", "")
                _e.setdefault("applies_to", [])
                _e.setdefault("form_excluded", False)
                anchor_index[_aid] = _e
                overlay_added += 1
    meta["overlay_added"] = overlay_added

    type_summary: Dict[str, Dict] = {}
    for aid, entry in anchor_index.items():
        tc = entry["type_code"]
        if tc not in type_summary:
            type_summary[tc] = {"domains": set(), "anchors": 0, "mandatory_anchors": 0}
        type_summary[tc]["domains"].add(entry["domain"])
        type_summary[tc]["anchors"] += 1
        if entry["mandatory"]:
            type_summary[tc]["mandatory_anchors"] += 1
    for tc in type_summary:
        type_summary[tc]["domains"] = len(type_summary[tc]["domains"])

    result = {
        "anchor_templates_dir": meta["templates_dir"],
        "product_type": meta["product_type"],
        "form_factor": meta["form_factor"],
        "function_template": meta["function_template"],
        "total_anchors": len(anchor_index),
        "total_excluded": len(meta["form_excluded"]),
        "total_domains": len(domains),
        "type_summary": type_summary,
        "domains": domains,
        "entries": anchor_index,
        "overlay_added": meta.get("overlay_added", 0),
        "typical_count_unresolved": meta.get("typical_count_unresolved", []),
    }
    out_file = Path(out_path)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    out_file.write_text(json.dumps(result, ensure_ascii=False, indent=2),
                        encoding="utf-8")
    return result


# ── 匹配引擎（A1 移植，fingerprint → anchor_id）──────────────────────────

def match_file_to_anchors(file_path: str, anchor_index: AnchorIndex,
                          keyword_index: KeywordIndex,
                          max_preview_chars: Optional[int] = None) -> List[str]:
    """对单个文件做 L1 关键词匹配，返回候选 anchor_id 列表（按命中次数降序）。

    默认全量扫描（max_preview_chars=None），避免截断导致 §3.x 协议章节遗漏。
    FORM-EXCLUDED 锚点不参与候选（形态裁剪在索引层前置生效）。
    """
    path = Path(file_path)
    if not path.exists():
        return []
    try:
        raw = path.read_text(encoding="utf-8")
        text = raw[:max_preview_chars].lower() if max_preview_chars else raw.lower()
    except (OSError, UnicodeDecodeError):
        return []

    hits: Dict[str, int] = {}
    for kw, aids in keyword_index.items():
        if kw in text:
            for aid in aids:
                e = anchor_index.get(aid)
                if e is not None and (e.get("form_excluded") or e.get("is_umbrella")):
                    continue  # FORM-EXCLUDED / 域伞形兜底锚点不参与 L1（伞形仅 merge-judge fallback 用）
                hits[aid] = hits.get(aid, 0) + 1

    sorted_aids = sorted(hits.items(), key=lambda x: -x[1])
    return [aid for aid, _ in sorted_aids]


def match_sentences_to_anchors(
    file_path: str,
    anchor_index: AnchorIndex,
    keyword_index: KeywordIndex,
    scope_anchors: Optional[List[str]] = None,
    line_range: Optional[str] = None,
    max_hits_per_anchor: int = 40,
    unmatched_req_cap: int = 500,
) -> Dict[str, Any]:
    """L1 句子级确定性匹配 → hit-map（gen-briefs 调用，算法与 fp_tree A1 引擎等价）。

    Args:
        file_path: parsed .md 源文件
        anchor_index / keyword_index: 锚点索引
        scope_anchors: 限定匹配的 anchor_id 候选集（= brief 候选范围；None=全库）
        line_range: "L12-340" 批次行范围（None=全文件）
        max_hits_per_anchor: 单锚点收集命中数上限（防大表爆体积）
        unmatched_req_cap: unmatched_req 无锚点需求句收集上限（默认 500；content-first 提升
            自原硬编码 200——大协议文档 200 条后静默丢失的洞）

    Returns:
        {"hits": {anchor_id: [{"line_no", "sentence", "matched_kws", "line_class",
                               "is_table", "strong"}]},
         "stats": {total_lines, table_lines, body_lines, meta_lines,
                   candidate_anchor_count, anchor_hit_count, hit_rate,
                   hit_sentences, total_sentences, kw_dict_size}}
    """
    path = Path(file_path)
    if not path.exists():
        return {"hits": {}, "stats": {"error": f"file not found: {file_path}"}}

    lines = path.read_text(encoding="utf-8").split("\n")

    # scope 过滤：限定候选锚点的关键词倒排（FORM-EXCLUDED / is_umbrella 一并剔除）
    scope_set = set(scope_anchors) if scope_anchors else None
    anchors_by_kw: Dict[str, List[str]] = {}
    for kw, aids in keyword_index.items():
        if not kw:
            continue
        kept = []
        for aid in aids:
            if scope_set is not None and aid not in scope_set:
                continue
            e = anchor_index.get(aid)
            if e is not None and (e.get("form_excluded") or e.get("is_umbrella")):
                continue  # 域伞形兜底锚点不参与 L1 hit-map（仅 merge-judge fallback 用）
            kept.append(aid)
        if kept:
            anchors_by_kw[kw] = kept
    kw_set = set(anchors_by_kw.keys())
    long_kws = [kw for kw in kw_set if len(kw) > _L1_SUBSTR_MAX]

    hits: Dict[str, List[Dict]] = {}
    stats = {"total_lines": 0, "table_lines": 0, "body_lines": 0, "meta_lines": 0,
             "candidate_anchor_count": (len(scope_set) if scope_set is not None
                                        else len(anchor_index)),
             "anchor_hit_count": 0, "hit_rate": 0.0,
             "hit_sentences": 0, "total_sentences": 0, "kw_dict_size": len(kw_set)}
    # 方案2：需求句判别（req 标记治误提取降权；无锚点命中的需求句治漏提取）
    unmatched_req: List[Dict[str, Any]] = []
    # content-first（2026-09-01）L2.1：全量行登记 line_register——每条非元数据行确定性三选一：
    #   anchor_hit / unmatched_candidate / skip。unmatched_candidate 含"锚点命中但需求信号独立"
    #   的行（治 worker 选择性提取：ASIL 列/TBOX校时被吸收进聚合条目未拆独立 REQ）。
    # 排序：unmatched_candidate 按行序，供 brief S2.4 渲染 + C-G5-7/8 行登记对账（L3.2）消费。
    line_register: List[Dict[str, Any]] = []

    _cell_memo: Dict[str, set] = {}
    start, end = _parse_line_range(line_range, len(lines))

    for i in range(start, end + 1):
        raw = lines[i]
        stripped = raw.strip()
        if not stripped:
            continue
        stats["total_lines"] += 1

        # ── 行分类（三级灰名单代码化）──
        if _META_HEADING_RE.match(stripped) or _META_TOC_RE.search(stripped):
            stats["meta_lines"] += 1
            continue
        is_table = stripped.startswith("|")
        if is_table:
            stats["table_lines"] += 1
            # content-first：变更履历/元数据表格行跳过（版本历史，非需求行）
            if _META_CHANGELOG_RE.match(stripped) and _META_DATE_ONLY_RE.search(stripped):
                stats["meta_lines"] += 1
                line_register.append({"line_no": i + 1, "kind": "table",
                                      "disposition": "skip", "reason": "changelog",
                                      "sentence": stripped[:80]})
                continue
            # 🟡 表格行：cell 级精确匹配（<br> 拆分），不滑窗
            cells = [c.strip() for c in stripped.split("|")[1:-1]]
            if all(c == "" or set(c) <= set("-: ") for c in cells):
                continue  # 分隔线
            anchors_hit: set = set()
            for c in cells:
                if c:
                    anchors_hit |= _match_cell_text(c, kw_set, anchors_by_kw, _cell_memo)
            _row_req = is_requirement_sentence(stripped)
            _ln = i + 1
            if anchors_hit:
                for aid in sorted(anchors_hit):
                    if len(hits.get(aid, [])) >= max_hits_per_anchor:
                        continue
                    kws_hit = sorted(kw for kw in kw_set
                                     if any(kw in c.lower() for c in cells if c)
                                     and not kw.isdigit())
                    hits.setdefault(aid, []).append({
                        "line_no": _ln,
                        "sentence": stripped[:80],
                        "matched_kws": kws_hit[:6],
                        "strong": any(_is_strong_kw(k) for k in kws_hit),
                        "req": _row_req,
                        "line_class": "table",
                        "is_table": True,
                    })
                # content-first：锚点命中但行含独立需求信号（admit 或表格行为描述列）
                # → 登记 unmatched_candidate（治 worker 选择性提取：ASIL/校时被吸收未拆）
                if _row_req or _table_row_has_behavior(cells):
                    line_register.append({
                        "line_no": _ln, "kind": "table", "req_score": requirement_score(stripped),
                        "strong": is_strong_requirement(stripped), "anchors": sorted(anchors_hit),
                        "disposition": "unmatched_candidate", "sentence": stripped[:80]})
                else:
                    line_register.append({"line_no": _ln, "kind": "table",
                                          "disposition": "skip", "reason": "pure_data",
                                          "sentence": stripped[:80]})
            elif _row_req or _table_row_has_behavior(cells):
                # 无锚点但过 admit / 表格行为描述列 → unmatched_candidate（治路径 A+G：
                # 协议字段型需求 + 整行 score 不足但行为描述列有独立语义）
                line_register.append({
                    "line_no": _ln, "kind": "table", "req_score": requirement_score(stripped),
                    "strong": is_strong_requirement(stripped), "anchors": [],
                    "disposition": "unmatched_candidate", "sentence": stripped[:80]})
                if _row_req and len(unmatched_req) < unmatched_req_cap:
                    unmatched_req.append({"line_no": _ln, "kind": "table",
                                          "sentence": stripped[:80]})
            else:
                line_register.append({"line_no": _ln, "kind": "table",
                                      "disposition": "skip", "reason": "non_demand",
                                      "sentence": stripped[:80]})
        else:
            stats["body_lines"] += 1
            # 🟢 正文行：句级全模式（子串枚举 + 长词反查）
            # content-first：行级命中汇总（供 line_register 登记）
            _line_hit_sents = {"any": False, "strong": False, "anchors": set()}
            for sent in [s.strip() for s in _SENT_SPLIT_RE.split(raw) if len(s.strip()) >= 2]:
                stats["total_sentences"] += 1
                sent_l = sent.lower()
                sent_kws: set = set()
                n = len(sent_l)
                for a in range(n - 1):
                    upper = min(_L1_SUBSTR_MAX, n - a)
                    for l in range(2, upper + 1):
                        sub = sent_l[a:a + l]
                        if sub in kw_set:
                            sent_kws.add(sub)
                for kw in long_kws:
                    if kw in sent_l:
                        sent_kws.add(kw)
                if sent_kws:
                    stats["hit_sentences"] += 1
                    anchors_hit = set()
                    for kw in sent_kws:
                        anchors_hit.update(anchors_by_kw.get(kw, []))
                    _strong_sent = any(_is_strong_kw(k) for k in sent_kws)
                    _sent_req = is_requirement_sentence(sent)
                    _line_hit_sents["any"] = True
                    _line_hit_sents["strong"] = _line_hit_sents["strong"] or _strong_sent
                    _line_hit_sents["anchors"] |= anchors_hit
                    for aid in sorted(anchors_hit):
                        if len(hits.get(aid, [])) >= max_hits_per_anchor:
                            continue
                        hits.setdefault(aid, []).append({
                            "line_no": i + 1,
                            "sentence": sent[:80],
                            "matched_kws": sorted(sent_kws)[:6],
                            "strong": _strong_sent,
                            "req": _sent_req,
                            "line_class": "body",
                            "is_table": False,
                        })
                elif is_requirement_sentence(sent) and len(unmatched_req) < unmatched_req_cap:
                    unmatched_req.append({"line_no": i + 1, "kind": "body",
                                          "sentence": sent[:80]})
                    _line_hit_sents["any"] = True
            # content-first：正文行粒度登记（任一句命中锚点或 admit → candidate）
            _ln = i + 1
            if _line_hit_sents.get("any"):
                line_register.append({
                    "line_no": _ln, "kind": "body",
                    "req_score": requirement_score(raw),
                    "strong": _line_hit_sents.get("strong", False),
                    "anchors": sorted(_line_hit_sents.get("anchors", set())),
                    "disposition": "anchor_hit" if _line_hit_sents.get("anchors") else "unmatched_candidate",
                    "sentence": raw.strip()[:80]})
            elif is_requirement_sentence(raw):
                line_register.append({
                    "line_no": _ln, "kind": "body",
                    "req_score": requirement_score(raw),
                    "strong": is_strong_requirement(raw), "anchors": [],
                    "disposition": "unmatched_candidate", "sentence": raw.strip()[:80]})
            else:
                line_register.append({"line_no": _ln, "kind": "body",
                                      "disposition": "skip", "reason": "non_demand",
                                      "sentence": raw.strip()[:80]})

    stats["anchor_hit_count"] = len(hits)
    stats["strong_anchor_count"] = sum(
        1 for hl in hits.values() if any(h.get("strong") for h in hl))
    stats["req_sentence_count"] = len(unmatched_req)
    # content-first：line_register 统计（全量行登记）
    stats["registered_lines"] = len(line_register)
    stats["unmatched_candidate_count"] = sum(
        1 for r in line_register if r.get("disposition") == "unmatched_candidate")
    stats["anchor_hit_line_count"] = sum(
        1 for r in line_register if r.get("disposition") == "anchor_hit")
    stats["skip_count"] = sum(1 for r in line_register if r.get("disposition") == "skip")
    cand = stats["candidate_anchor_count"] or 1
    stats["hit_rate"] = round(len(hits) / cand, 4)
    return {"hits": hits, "stats": stats, "unmatched_req": unmatched_req,
            "line_register": line_register}
