"""pre_extract_gap_scan.py — F0: 锚点模板 vs SOR 预扫描（预防锚点覆盖缺失）。

在 Extract 之前扫描 SOR parsed 文件的章节标题/表格标题行，
与锚点模板的类别（category）做交叉检查，发现未覆盖的章节时提前预警。

原则: 只读 + 只报告，不修改任何文件，不阻塞流水线。
"""

from __future__ import annotations
import os
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple


# ── SOR 章节/表格标题提取 ────────────────────────────────────────────

def _is_table_header_line(line: str) -> bool:
    """判断是否为表格标题行（如 | 参数项 | ... | 规格 |）。"""
    stripped = line.strip()
    if not stripped.startswith("|"):
        return False
    # 排除纯分隔线（|---|---|）
    cells = [c.strip() for c in stripped.split("|")[1:-1]]
    if all(c == "" or set(c) <= set("-:") for c in cells):
        return False
    # 至少包含一个中文字段名
    has_chinese = any(re.search(r'[一-鿿]', c) for c in cells)
    return has_chinese


def _extract_section_title(line: str) -> Optional[str]:
    """从 Markdown 标题行提取章节名。"""
    m = re.match(r'^#{1,4}\s+(.+)$', line.strip())
    if m:
        return m.group(1).strip()
    return None


# ── W1(2026-08-18): 功能枚举表行级 section 化 ──────────────────────────
# 背景：DIRECT_CMD（V1.0.63 §2.5 Topic 表 L228）在 skip 清单之外，但表格行无
# section 身份——extract 锚不上、GAP 检测（N2 降噪跳过 table_header）也看不见，
# 双盲区导致静默丢失。行级伪 section 把"功能枚举表"的行纳入 GAP 视野：
# 未覆盖的行进 ENUM-ROW-UNMATCHED（P3 按表聚合），匹配的行说明锚点模板可锚定。

_TOPIC_RE = re.compile(r'TL_[SA]/[A-Z0-9_]+')
_HEX_CODE_RE = re.compile(r'0[xX][0-9A-Fa-f]{2,4}')
_ENUM_ROW_MAX_PER_TABLE = 50   # 单表收集上限（防大表爆炸）
_ENUM_ROW_MAX_PER_FILE = 200   # 单文件收集上限


def _is_enum_function_row(cells: List[str]) -> bool:
    """判定表格数据行是否为功能枚举行（topic 行 / 指令码行）。

    判定（行内容特征，不依赖表头——协议表格多无规范表头）：
      - 含 TL_S/TL_A topic 模式，或
      - 含 ≥1 个 0x 指令码 且 含中文功能词
    """
    joined = " ".join(cells)
    if _TOPIC_RE.search(joined):
        return True
    if len(_HEX_CODE_RE.findall(joined)) >= 1 and re.search(r'[一-鿿]{2,}', joined):
        return True
    return False


def _enum_row_title(cells: List[str]) -> str:
    """枚举行伪 section 标题：前两个非空 cell 拼接（截断）。"""
    non_empty = [c.strip() for c in cells if c.strip()]
    return " | ".join(non_empty[:2])[:100]


def scan_sor_sections(parsed_dir: str, enum_row_scan: bool = True,
                      exclude_patterns: Optional[List[str]] = None) -> List[Dict[str, Any]]:
    """扫描 SOR parsed 目录，提取所有章节标题、表格标题与（W1）功能枚举行。

    exclude_patterns: T6(2026-08-18) 枚举行扫描文件名排除（fnmatch，如 '*mapping*.md'）——
    内部实现映射文档（ble_to_mqtt_mapping 等）的表行是代码映射非需求源，进 GAP 只产生
    噪声（实测 34%）。默认框架排除 *mapping*.md，项目可用 config f0.enum_row_exclude_files
    增删。仅排除枚举行收集，标题级扫描保留（标题级 GAP 仍有信号价值）。

    Returns:
        [{file, line_no, type: "heading"|"table_header"|"enum_row", title, parent_section}]
    """
    results = []
    parsed_path = Path(parsed_dir)
    if not parsed_path.exists():
        return results

    import fnmatch as _fn
    _excl = list(exclude_patterns) if exclude_patterns is not None else ["*mapping*.md"]

    for md_file in sorted(parsed_path.rglob("*.md")):
        _fname = md_file.name
        _skip_enum = any(_fn.fnmatch(_fname, pat) for pat in _excl)
        try:
            lines = md_file.read_text(encoding="utf-8").split("\n")
        except Exception:
            continue

        current_section = ""
        in_table = False  # N2 降噪：表格状态机，只收集表头(表格首行)，跳过表体行
        enum_in_table = 0   # W1: 当前表已收集枚举行数
        enum_in_file = 0    # W1: 当前文件已收集枚举行数
        _enum_on = enum_row_scan and not _skip_enum  # T6: mapping 类文件跳过枚举行收集

        def _try_collect_enum_row(raw_line: str) -> None:
            """W1: 表体行功能枚举行判定（治表格行双盲区；上限防爆）。"""
            nonlocal enum_in_table, enum_in_file
            if not _enum_on or enum_in_file >= _ENUM_ROW_MAX_PER_FILE:
                return
            cells = [c.strip() for c in raw_line.strip().split("|")[1:-1]]
            if not cells or all(set(c) <= set("-: ") or c == "" for c in cells):
                return  # 分隔线/空行
            # T2(2026-08-18): cell 内枚举拆分——报警码表等把全部 0x 码塞在一个单元格
            # （<br> 分隔，实测 V1.0.63 §3.3 单 cell 4000 字含 0x01~0xCB），行级机制够不着
            # cell 内部。拆分为伪行逐项判定，让 GAP 视野覆盖 cell 内枚举（SOS/围栏盲区根因）。
            for ci, cell in enumerate(cells):
                if "<br>" not in cell:
                    continue
                parts = [p.strip() for p in cell.split("<br>") if p.strip()]
                if sum(1 for p in parts if _HEX_CODE_RE.search(p)) >= 3:
                    for p in parts:
                        if enum_in_file >= _ENUM_ROW_MAX_PER_FILE or enum_in_table >= _ENUM_ROW_MAX_PER_TABLE:
                            break
                        sub = [p] + [c for cj, c in enumerate(cells) if cj != ci][:1]
                        if _is_enum_function_row(sub):
                            results.append({
                                "file": str(md_file),
                                "line_no": i + 1,
                                "type": "enum_row",
                                "title": p[:100],
                                "parent_section": current_section,
                            })
                            enum_in_table += 1
                            enum_in_file += 1
                    return  # cell 内枚举已处理，整行不再重复判定
            if _is_enum_function_row(cells) and enum_in_table < _ENUM_ROW_MAX_PER_TABLE:
                results.append({
                    "file": str(md_file),
                    "line_no": i + 1,
                    "type": "enum_row",
                    "title": _enum_row_title(cells),
                    "parent_section": current_section,
                })
                enum_in_table += 1
                enum_in_file += 1

        for i, line in enumerate(lines):
            sec = _extract_section_title(line)
            if sec:
                current_section = sec
                in_table = False  # 标题行重置表格状态
                enum_in_table = 0
                results.append({
                    "file": str(md_file),
                    "line_no": i + 1,
                    "type": "heading",
                    "title": sec,
                    "parent_section": "",
                })
            elif not line.strip().startswith("|"):
                in_table = False  # 离开表格（非 | 行重置；分隔线 |---| 保持表格态）
                enum_in_table = 0
            elif in_table:
                # 表体行：W1 enum 判定（表头分支已消费过的中文行在此处理）
                _try_collect_enum_row(line)
            elif _is_table_header_line(line):
                # 表格起点：首个表头行才收集（883 gap 噪声主因）
                results.append({
                    "file": str(md_file),
                    "line_no": i + 1,
                    "type": "table_header",
                    "title": line.strip()[:120],
                    "parent_section": current_section,
                })
                in_table = True
            else:
                # 无中文表头的表格首行（英文 topic 表）：进表但不收集 header
                _try_collect_enum_row(line)
                in_table = True

    return results


# ── 模板类别/锚点提取 ─────────────────────────────────────────────────

def _collect_template_coverage(anchor_idx: Dict, domains: List[Dict]) -> Dict[str, Dict]:
    """从锚点索引 + 类别元信息提取所有 type:category 的 description 和 keywords 集合。

    Args:
        anchor_idx: anchor_index.load_anchor_templates 返回的锚点扁平索引
            {anchor_id: {anchor_id, type_code, domain, name, keywords, ...}}
        domains: 类别元信息列表 [{type_code, domain_code, domain_name, description, ...}]

    Returns:
        {type_code: {domain_code: {"desc": str, "keywords": set, "anchor_names": set}}}
    """
    coverage: Dict[str, Dict] = defaultdict(dict)

    # 类别元信息（id + 描述）
    for d in domains:
        tc = str(d.get("type_code", ""))
        dc = str(d.get("domain_code", ""))
        if not tc or not dc:
            continue
        coverage[tc].setdefault(dc, {
            "desc": str(d.get("description", "") or ""),
            "keywords": set(),
            "anchor_names": set(),
        })
        # 类别描述词也进匹配池（提升章节标题命中率）
        if d.get("domain_name"):
            coverage[tc][dc]["keywords"].add(str(d["domain_name"]))

    # 类内锚点 keywords + 名称聚合
    for _aid, e in anchor_idx.items():
        tc = str(e.get("type_code", ""))
        dc = str(e.get("domain", ""))
        if not tc or not dc or dc not in coverage.get(tc, {}):
            continue
        coverage[tc][dc]["keywords"] |= set(str(k) for k in (e.get("keywords") or []))
        if e.get("name"):
            coverage[tc][dc]["anchor_names"].add(str(e["name"]))

    return dict(coverage)


# ── 交叉检查 ──────────────────────────────────────────────────────────

def _fuzzy_match_any(text: str, candidates: List[str]) -> Tuple[bool, float, str]:
    """模糊匹配: text 是否与 candidates 中任一项相似。

    Returns (matched, score, best_candidate).
    """
    best_score = 0.0
    best_candidate = ""
    for c in candidates:
        # 简单重叠系数
        text_chars = set(text)
        c_chars = set(c)
        if not text_chars or not c_chars:
            continue
        overlap = len(text_chars & c_chars) / min(len(text_chars), len(c_chars))
        if overlap > best_score:
            best_score = overlap
            best_candidate = c
    return (best_score >= 0.4, best_score, best_candidate)


def _tokenize_chinese(text: str) -> Set[str]:
    """中文文本简单分词：提取连续中文字段 + 英文单词。"""
    tokens = set()
    tokens |= set(re.findall(r'[一-鿿]{2,}', text))
    tokens |= set(re.findall(r'[A-Za-z0-9]+', text.lower()))
    return tokens


def cross_check(
    sor_sections: List[Dict],
    template_coverage: Dict[str, Dict],
) -> List[Dict[str, Any]]:
    """交叉检查 SOR 章节 vs 锚点模板类别（category）。

    Returns:
        [{type: "unmatched_section"|"weak_match", section, candidates, suggestion}]
    """
    gaps = []
    enum_unmatched: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}  # W1: (file, section) → rows

    # 构建跨 type 的类别 desc + keywords 池
    all_domain_texts: List[Tuple[str, str, str]] = []  # (type_code, domain_code, combined_text)
    for tc, domains in template_coverage.items():
        for dc, info in domains.items():
            kw_strs = [str(k) for k in info['keywords']]
            an_strs = [str(n) for n in info['anchor_names']]
            combined = f"{info['desc']} {' '.join(kw_strs)} {' '.join(an_strs)}"
            all_domain_texts.append((tc, dc, combined))

    # FB-PRD-MAND-001：类别级最高命中分追踪（零命中预警数据源，证据驱动召回仪表）
    _dom_best: Dict[Tuple[str, str], float] = {}

    for sec in sor_sections:
        title = sec.get("title", "")
        if not title:
            continue

        # W1: 功能枚举行——独立通道（域匹配 ≥0.30 视为可锚定；未覆盖按表聚合报 ENUM-ROW-UNMATCHED）
        if sec.get("type") == "enum_row":
            best = 0.0
            best_dc = ""
            row_tokens = _tokenize_chinese(title)
            if row_tokens:
                for tc, dc, text in all_domain_texts:
                    text_tokens = _tokenize_chinese(text)
                    if not text_tokens:
                        continue
                    overlap = len(row_tokens & text_tokens) / len(row_tokens)
                    if overlap > _dom_best.get((tc, dc), 0.0):
                        _dom_best[(tc, dc)] = overlap
                    if overlap > best:
                        best = overlap
                        best_dc = dc
            if best < 0.30:
                enum_unmatched.setdefault(
                    (sec.get("file", ""), sec.get("parent_section", "")), []).append(
                    {"line_no": sec.get("line_no", 0), "title": title,
                     "best_match_score": round(best, 3), "best_domain": best_dc})
            continue

        # N2 降噪 L2.5：跳过 table_header 类型（表格首行，非章节需求，信息由 extract 阶段处理）
        if sec.get("type") == "table_header":
            continue

        # N2 降噪 L3：跳过通用文档标题。精确匹配优先（防误杀"功能概述"），辅以前缀/子串
        _SKIP_EXACT = {"目录", "目次", "前言", "概述", "常见问题", "FAQ", "范围", "适用范围",
                       "引用文件", "规范性引用文件", "术语和定义", "术语", "定义", "缩略语",
                       "符号", "修订记录", "修订履历", "签署页", "参考文献",
                       "封面", "变更履历", "文档", "送检", "原理框图", "图例", "外观", "示意图",
                       "标签样式", "连接器视图", "尺寸图",
                       "Clarification Notes", "Notes", "Contents", "Introduction",
                       "Overview", "References", "Scope"}
        _SKIP_PREFIX = ("常见问题",)  # "常见问题解答" 等
        _SKIP_SUBSTR = ("试验", "参考")  # 语义宽，保留子串
        if title in _SKIP_EXACT or title.startswith(_SKIP_PREFIX) or any(p in title for p in _SKIP_SUBSTR):
            continue

        # N2 降噪 L2：单 token 标题信息量不足（如残留短词），跳过
        title_tokens = _tokenize_chinese(title)
        if len(title_tokens) < 2:
            continue

        best_score = 0.0
        best_tc = ""
        best_dc = ""
        for tc, dc, text in all_domain_texts:
            text_tokens = _tokenize_chinese(text)
            if not text_tokens:
                continue
            overlap = len(title_tokens & text_tokens) / len(title_tokens)
            if overlap > _dom_best.get((tc, dc), 0.0):
                _dom_best[(tc, dc)] = overlap
            if overlap > best_score:
                best_score = overlap
                best_tc = tc
                best_dc = dc

        # N2 降噪 L4：unmatched 阈值 0.15→0.20，减少单 token 偶然命中造成的弱匹配误判
        if best_score < 0.20:
            gaps.append({
                "type": "unmatched_section",
                "section": title,
                "file": sec.get("file", ""),
                "line_no": sec.get("line_no", 0),
                "parent_section": sec.get("parent_section", ""),
                "best_match_score": round(best_score, 3),
                "suggestion": (
                    f"SOR 章节 '{title[:60]}' 在锚点模板中无匹配类别 "
                    f"(best={best_tc}:{best_dc}, score={best_score:.3f})。"
                    f"建议人工编辑锚点模板，在对应 type 下补充类别 keywords 或新增锚点"
                ),
            })
        elif best_score < 0.30:
            gaps.append({
                "type": "weak_match",
                "section": title,
                "file": sec.get("file", ""),
                "line_no": sec.get("line_no", 0),
                "parent_section": sec.get("parent_section", ""),
                "best_match": f"{best_tc}:{best_dc}",
                "best_match_score": round(best_score, 3),
                "suggestion": (
                    f"SOR 章节 '{title[:60]}' 与 {best_tc}:{best_dc} 弱匹配 "
                    f"(score={best_score:.3f})，建议人工确认或追加 keywords"
                ),
            })

    # W1: 枚举行未覆盖聚合 → 每表一条 gap（P3，防单行级 GAP 爆炸）
    for (f, parent), rows in sorted(enum_unmatched.items()):
        if not rows:
            continue
        gaps.append({
            "type": "enum_row_uncovered",
            "file": f,
            "parent_section": parent,
            "row_count": len(rows),
            "rows": rows[:8],
            "suggestion": (
                f"功能枚举表 {len(rows)} 行未被锚点模板覆盖（表格行双盲区，DIRECT_CMD 模式）。"
                f"建议为该表对应功能在模板中新增锚点或确认 out-of-scope"
            ),
        })

    # FB-PRD-MAND-001：类别级零命中预警（证据驱动召回仪表）——
    # 模板类别在全部 SOR 文档从未达到有效命中（<0.20，与 unmatched 同阈值）：
    # 二选一人工裁决：确认本项目不含该域 / 关键词缺口（补 keywords 或登记 golden-claims）
    for (tc, dc), info in sorted(
            {(t, d): i for t, ds in template_coverage.items()
             for d, i in ds.items()}.items()):
        if _dom_best.get((tc, dc), 0.0) >= 0.20:
            continue
        gaps.append({
            "type": "zero_hit_category",
            "type_code": tc,
            "domain_code": dc,
            "name": str(info.get("desc", "") or dc)[:40],
            "best_score": round(_dom_best.get((tc, dc), 0.0), 3),
            "suggestion": (
                f"模板类别 {tc}:{dc} 在全部 SOR 文档零有效命中——确认本项目不含该域，"
                f"或为关键词缺口（补模板 keywords / 登记 golden-claims 必保断言）"
            ),
        })

    return gaps


# ── 主入口 ────────────────────────────────────────────────────────────

def run_gap_scan(
    parsed_dir: str,
    anchor_templates_dir: str,
    product_type: str,
    out_report: Optional[str] = None,
    enum_row_scan: bool = True,
    exclude_patterns: Optional[List[str]] = None,
    verbose: bool = True,
    extracted_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """执行 F0 预扫描。

    Args:
        parsed_dir: SOR parsed 目录
        anchor_templates_dir: 锚点模板目录（@pkg/templates/anchor-templates）
        product_type: 产品形态族（tbox/bcm/ic，选功能锚点模板）
        out_report: 可选，输出报告路径
        enum_row_scan: W1 功能枚举表行级扫描开关（默认开；关则回退旧行为）
        extracted_dir: 可选，$CFG extracted_dir；gap_registry 写入此目录，
            缺省回退旧派生路径 dirname(parsed_dir)/extracted/prd（兼容直调/测试）

    Returns:
        {parsed_dir, sections_found, gaps_found, unmatched, weak_matches, enum_uncovered, report_lines}
    """
    # 1. 扫描 SOR
    sections = scan_sor_sections(parsed_dir, enum_row_scan=enum_row_scan,
                                 exclude_patterns=exclude_patterns)
    if not sections:
        return {
            "parsed_dir": parsed_dir,
            "sections_found": 0,
            "gaps_found": 0,
            "unmatched": [],
            "weak_matches": [],
            "enum_uncovered": [],
            "report_lines": ["[F0] No SOR sections found — skip"],
        }

    # 2. 加载锚点模板（模板只读）
    if not os.path.exists(anchor_templates_dir):
        return {
            "parsed_dir": parsed_dir,
            "sections_found": len(sections),
            "gaps_found": 0,
            "unmatched": [],
            "weak_matches": [],
            "report_lines": [f"[F0] Template dir not found: {anchor_templates_dir}"],
        }
    import anchor_index
    anchor_idx, _kw, domains, _meta = anchor_index.load_anchor_templates(
        anchor_templates_dir, product_type)

    coverage = _collect_template_coverage(anchor_idx, domains)

    # 3. 交叉检查
    gaps = cross_check(sections, coverage)
    unmatched = [g for g in gaps if g["type"] == "unmatched_section"]
    weak = [g for g in gaps if g["type"] == "weak_match"]
    enum_unc = [g for g in gaps if g["type"] == "enum_row_uncovered"]  # W1
    # FB-PRD-MAND-001：类别级零命中预警（不进 gaps_found 计数，独立仪表）
    zero_hit_cats = [g for g in gaps if g["type"] == "zero_hit_category"]
    enum_row_count = sum(1 for s in sections if s.get("type") == "enum_row")

    # 4. 生成报告
    report_lines = [
        f"[F0] Pre-Extract Gap Scan — {len(sections)} SOR sections scanned",
        f"  Template domains: {sum(len(d) for d in coverage.values())}",
        f"  [W1] enum function rows: {enum_row_count} scanned, "
        f"{sum(g['row_count'] for g in enum_unc)} uncovered in {len(enum_unc)} tables",
    ]

    if unmatched:
        report_lines.append(f"  !! UNMATCHED ({len(unmatched)}):")
        for g in unmatched:
            report_lines.append(f"    - [{g['file']}:L{g['line_no']}] {g['section'][:80]}")
            report_lines.append(f"      -> {g['suggestion']}")

    if weak:
        report_lines.append(f"  [WEAK] WEAK MATCH ({len(weak)}):")
        for g in weak:
            report_lines.append(f"    - [{g['file']}:L{g['line_no']}] {g['section'][:80]}")
            report_lines.append(f"      -> best: {g['best_match']} (score={g['best_match_score']})")

    # FB-PRD-MAND-001：类别级零命中预警报告段
    if zero_hit_cats:
        report_lines.append(f"  [ZERO-HIT] {len(zero_hit_cats)} template categories with "
                            f"ZERO effective match across all SOR docs:")
        for g in zero_hit_cats[:15]:
            report_lines.append(f"    - {g['type_code']}:{g['domain_code']} {g['name']}")
        if len(zero_hit_cats) > 15:
            report_lines.append(f"    ... and {len(zero_hit_cats) - 15} more")
        report_lines.append("      -> 人工二选一：确认本项目不含该域 / 补 keywords 或登记 golden-claims")

    if enum_unc:
        report_lines.append(f"  [W1] ENUM-ROW UNCOVERED ({len(enum_unc)} tables):")
        for g in enum_unc[:10]:
            _f = os.path.basename(g['file'])
            report_lines.append(f"    - [{_f} §{g['parent_section'][:40]}] {g['row_count']} rows uncovered")
            for r in g["rows"][:3]:
                report_lines.append(f"        L{r['line_no']}: {r['title'][:70]}")

    if not unmatched and not weak and not enum_unc:
        report_lines.append("  [OK] All SOR sections have reasonable template coverage")

    # 5. 输出报告（ASCII-safe for Windows GBK console）
    report_text = "\n".join(report_lines)
    if verbose:
        # ASCII-safe for Windows GBK console（库调用方传 verbose=False 自行 UTF-8 打印）
        safe_text = report_text.encode("ascii", errors="replace").decode("ascii")
        print(safe_text)

    if out_report:
        Path(out_report).parent.mkdir(parents=True, exist_ok=True)
        Path(out_report).write_text(report_text + "\n", encoding="utf-8")

    # 6. 写入 gap_registry（零丢弃：未匹配章节→A.2 OI）
    # 2026-09-23 修正：原硬编码 dirname(parsed_dir)/extracted/prd 无视 $CFG extracted_dir，
    # 与 gate/后续步骤的产出目录分裂（gate-results 在 extracted_dir、gap_registry 在派生目录）。
    if extracted_dir:
        gap_registry_path = os.path.join(extracted_dir, "gap_registry.json")
    else:
        gap_registry_path = os.path.join(
            os.path.dirname(parsed_dir), "extracted", "prd", "gap_registry.json"
        )
    gap_registry_path = os.path.abspath(gap_registry_path)
    if unmatched or weak:
        try:
            import gap_registry as gr
            for g in unmatched:
                gr.add_gap(
                    registry_path=gap_registry_path,
                    source="F0",
                    title=f"SOR section unmatched: {g['section'][:60]}",
                    description=f"SOR 章节 '{g['section'][:80]}' 在锚点模板中无匹配类别 "
                                f"(best score={g.get('best_match_score', 0):.3f})。"
                                f"来源: {os.path.basename(g.get('file', ''))}:L{g.get('line_no', 0)}",
                    severity="P2",
                    suggestion="建议人工编辑锚点模板，在对应 type 下补充类别 keywords 或新增锚点，"
                               "或确认该章节为 out-of-scope",
                )
            for g in weak:
                gr.add_gap(
                    registry_path=gap_registry_path,
                    source="F0",
                    title=f"SOR section weak match: {g['section'][:60]}",
                    description=f"SOR 章节 '{g['section'][:80]}' 与 {g.get('best_match', '?')} "
                                f"弱匹配 (score={g.get('best_match_score', 0):.3f})",
                    severity="P3",
                    suggestion="建议人工确认匹配是否正确，或追加 keywords 提高匹配度",
                )
            print(f"  Gap->OI: {len(unmatched) + len(weak)} F0 gaps written to {gap_registry_path}")
        except Exception as e:
            print(f"  Gap->OI: F0 gap write skipped ({e})")

    # W1: 枚举行未覆盖 → gap_registry（P3 按表聚合；DIRECT_CMD 表格行双盲区根治）
    if enum_unc:
        try:
            import gap_registry as gr
            for g in enum_unc:
                _f = os.path.basename(g["file"])
                _rows_sample = "; ".join(f"L{r['line_no']} {r['title'][:30]}" for r in g["rows"][:3])
                gr.add_gap(
                    registry_path=gap_registry_path,
                    source="F0",
                    title=f"ENUM-ROW-UNCOVERED: {_f} §{g['parent_section'][:40]}",
                    description=(f"功能枚举表 {g['row_count']} 行未被锚点模板覆盖（表格行双盲区，"
                                 f"DIRECT_CMD 模式）。样例: {_rows_sample}。"
                                 f"匹配得分最低 {min((r.get('best_match_score', 0) for r in g['rows']), default=0):.2f}"),
                    severity="P3",
                    suggestion="为该表功能在锚点模板对应类别补充 keywords（人工编辑模板），"
                               "或确认 out-of-scope",
                )
            print(f"  Gap->OI [W1]: {len(enum_unc)} enum-table gaps "
                  f"({sum(g['row_count'] for g in enum_unc)} rows) written to {gap_registry_path}")
        except Exception as e:
            print(f"  Gap->OI [W1]: enum-row gap write skipped ({e})")

    return {
        "parsed_dir": parsed_dir,
        "sections_found": len(sections),
        "gaps_found": len(unmatched) + len(weak) + len(enum_unc),
        "unmatched": unmatched,
        "weak_matches": weak,
        "enum_uncovered": enum_unc,
        "zero_hit_categories": zero_hit_cats,
        "report_lines": report_lines,
    }


# ── CLI ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="F0: Pre-Extract SOR vs anchor-template gap scan")
    parser.add_argument("--parsed-dir", required=True, help="SOR parsed 目录")
    parser.add_argument("--anchor-templates", required=True, help="锚点模板目录（anchor-templates）")
    parser.add_argument("--product-type", default="tbox", help="产品形态族（tbox/bcm/ic）")
    parser.add_argument("--out", default=None, help="输出报告路径（可选）")
    parser.add_argument("--no-enum-row", action="store_true",
                        help="W1: 关闭功能枚举行扫描（回退旧行为）")
    args = parser.parse_args()

    result = run_gap_scan(args.parsed_dir, args.anchor_templates, args.product_type,
                          args.out, enum_row_scan=not args.no_enum_row)
    if result["gaps_found"] > 0:
        print(f"\n[F0] {result['gaps_found']} gaps found — review before Extract")
    else:
        print("\n[F0] No gaps — safe to proceed with Extract")
