"""prd_parser.py — Step 2a PRD 结构解析。

职责：
- 动态识别 PRD 中需求编号格式（候选正则池试探，取覆盖率最高者）
- 扫描所有 `##` / `###` 标题，建立章节树
- 提取每个需求条目：编号 / 标题 / 锚点 / 所属功能域 / 描述摘要 / 引用文件

通用性原则：不绑定具体项目 PRD 格式，但若 PRD 提供"功能清单总览"形态的表格，优先用表格抽取（更精确）。

输出 JSON 结构：
{
  "prd_file": "...",
  "prd_mtime": <unix-ts>,
  "prd_id_pattern": "F-\\d{6}",
  "total_entries": N,
  "functional_domains": [{"id": "FD01", "name": "TSP平台协议",
                          "section": "3.2.1", "anchor": "321-tsp...",
                          "prd_id_start": "F-010001", "prd_id_end": "F-010007",
                          "entry_count": 7}, ...],
  "entries": [{"prd_id": "F-010001", "title": "...", "description": "...",
               "domain_id": "FD01", "domain_name": "TSP平台协议",
               "section": "3.2.1", "anchor": "321-tsp...",
               "priority": "must", "ref_section": "3.2.1"}, ...]
}
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Optional

# ---------------------------------------------------------------------------
# 候选 PRD 编号正则（按"匹配数量优先"策略选择）
# ---------------------------------------------------------------------------

ID_CANDIDATES = [
    r'REQ-[A-Z]-\d+',
    r'F-\d{6}',
    r'PRD-FD\d+-\d+',
    r'PRD-[A-Z]+-\d+',
    r'REQ-\d+',
    r'FR-\d+',
    r'NFR-\d+',
]


def detect_id_pattern(text: str) -> tuple[str, int]:
    """从 ID_CANDIDATES 中找出在 text 中匹配出唯一编号最多的那个。

    返回 (pattern, unique_match_count)。若全无匹配返回 (None, 0)。
    """
    best, best_count = None, 0
    for pat in ID_CANDIDATES:
        matches = set(re.findall(pat, text))
        if len(matches) > best_count:
            best, best_count = pat, len(matches)
    return best, best_count


# ---------------------------------------------------------------------------
# PRD-ID 形状派生（单一源 — 避免 config_gen 等消费方各自硬编码 REQ-X- 形态）
# ---------------------------------------------------------------------------

# 捕获紧贴尾部数字串之前的字母段：REQ-F-010001→F, F-010001→F, P-130001→P,
# REQ-P-130001→P。多段无清晰单字母（如 PRD-FD1-001）→ None。
_CLASS_FROM_ID_RE = re.compile(r'([A-Za-z]+)-?\d+$')


def extract_class_letter(prd_id: str) -> Optional[str]:
    """从 PRD-ID 提取类别字母（F/P/H/M/T/R...），格式无关。

    取尾部数字串前紧邻的字母段。无法判定（多段 ID / 无数字尾）返回 None。
    """
    m = _CLASS_FROM_ID_RE.search(prd_id or '')
    return m.group(1).upper() if m else None


def extract_perf_prefix(prd_id: str) -> Optional[str]:
    """对 P 类性能 ID（如 REQ-P-130001 / P-130001）提取 2 位性能子域前缀（'13'）。

    取尾部数字串的前 2 位。非 P 类或数字尾不足 2 位返回 None。
    """
    m = re.search(r'(\d{2})\d*$', prd_id or '')
    return m.group(1) if m else None


# ---------------------------------------------------------------------------
# GitHub-style markdown slug（用于生成锚点）
# ---------------------------------------------------------------------------

_SLUG_DROP = re.compile(r'[^\w一-鿿\- ]+', re.UNICODE)


def slugify(title: str) -> str:
    """把 markdown 标题转换为锚点。

    规则参考 markdown-it / pandoc gfm slug：
    - 转小写
    - 去除标点符号（保留中文、字母、数字、空格、连字符）
    - 空格转连字符
    - 多个连字符合并为一个
    """
    s = title.strip().lower()
    s = _SLUG_DROP.sub('', s)
    s = re.sub(r'\s+', '-', s)
    s = re.sub(r'-{2,}', '-', s).strip('-')
    return s


# ---------------------------------------------------------------------------
# 标题树扫描
# ---------------------------------------------------------------------------

HEADING_RE = re.compile(r'^(#{1,6})\s+(.+?)\s*$')


def scan_headings(text: str) -> list[dict]:
    """扫描所有 markdown 标题，返回 [{level, title, line_no, anchor}, ...]。"""
    out = []
    for i, line in enumerate(text.splitlines(), 1):
        m = HEADING_RE.match(line)
        if not m:
            continue
        level = len(m.group(1))
        title = m.group(2).strip()
        out.append({
            'level': level,
            'title': title,
            'line_no': i,
            'anchor': slugify(title),
        })
    return out


# ---------------------------------------------------------------------------
# 功能域识别（PRD §3.2.X 风格标题）
# ---------------------------------------------------------------------------

# 形如 "3.2.1 TSP平台协议 (REQ-F-010001 ~ REQ-F-010012)" 或 "3.2.1 X (F-010001~F-010007)"
# V2.9 修正：旧 ([A-Z]+-?\w+) 的 \w+ 遇第二个连字符即停（REQ-F-010001 只捕获到 REQ-F），
# 改为 ([A-Z0-9]+(?:-[A-Z0-9]+)*) 完整捕获多段连字符 ID；补全角 ～ 与短横线分隔。
DOMAIN_TITLE_RE = re.compile(
    r'^(\d+(?:\.\d+)+)\s+(.+?)\s*\(\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)\s*[~～\-]\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)\s*\)\s*$'
)

# 纯 §3.2.x 标题（无括号 ID 区间）回退：形如 "3.2.1 TSP平台通信通道"。
# 仅匹配 3.2.x 子节（排除 3.2 父标题与 4.x/5.x 等非功能域章节）。
# prd-analysis 流水线产出的 PRD 标题不带 ID 区间，靠此回退 + 表格行位置归属。
PLAIN_DOMAIN_RE = re.compile(r'^(3\.2\.\S+)\s+(.+)$')


def _expand_abbrev_end_id(id_a: str, id_b: str, id_re) -> Optional[str]:
    """展开缩写区间末端 ID。

    PRD 功能域标题常写缩写区间，如 ``REQ-F-010001~012`` 表示 REQ-F-010001 ~ REQ-F-010012。
    id_b="012" 不完整匹配编号正则，需从 id_a 的尾部数字段借前缀展开。

    返回展开后的完整 id_b；无法展开返回 None。
    """
    if id_re.fullmatch(id_b):
        return id_b
    if not id_re.fullmatch(id_a):
        return None
    if not id_b.isdigit():
        return None
    # id_a 尾部连续数字段
    m = re.search(r'\d+$', id_a)
    if not m:
        return None
    tail = m.group(0)
    if len(id_b) > len(tail):
        return None
    new_tail = tail[:len(tail) - len(id_b)] + id_b
    expanded = id_a[:m.start()] + new_tail
    return expanded if id_re.fullmatch(expanded) else None


def identify_domains(headings: list[dict], prd_id_pattern: str) -> list[dict]:
    """从标题中识别功能域。

    返回 [{id, name, section, anchor, prd_id_start, prd_id_end, line_no}, ...]

    支持缩写区间标题（如 ``3.2.1 X (REQ-F-010001~012)``）：当末端 ID 不完整匹配
    编号正则但起点匹配时，从起点尾部数字段展开。

    支持纯标题（无 ID 区间，prd-analysis 流水线产物）：按 ``PLAIN_DOMAIN_RE`` 识别
    3.2.x 子节，注册为 prd_id_start=None 的「位置域」，由 extract_entries 按表格行
    所处标题位置归属。
    """
    id_re = re.compile(prd_id_pattern)
    domains = []
    idx = 1
    for h in headings:
        title = h['title']
        m = DOMAIN_TITLE_RE.match(title)
        if m:
            section, name, id_a, id_b = m.groups()
            id_b_full = _expand_abbrev_end_id(id_a, id_b, id_re)
            if id_b_full is None:
                continue
            domains.append({
                'id': f'FD{idx:02d}',
                'name': name.strip(),
                'section': section,
                'anchor': h['anchor'],
                'prd_id_start': id_a,
                'prd_id_end': id_b_full,
                'line_no': h['line_no'],
                'entry_count': 0,  # 由 entries 反推
            })
            idx += 1
            continue
        # 回退：纯 §3.2.x 标题（无括号 ID 区间）
        pm = PLAIN_DOMAIN_RE.match(title)
        if pm:
            section, name = pm.group(1), pm.group(2).strip()
            # 剥离尾部方括号标签（如 [UNANCHORED-PENDING]）
            name = re.sub(r'\s*\[[^\]]*\]\s*$', '', name).strip()
            if not name:
                continue
            domains.append({
                'id': f'FD{idx:02d}',
                'name': name,
                'section': section,
                'anchor': h['anchor'],
                'prd_id_start': None,   # 位置域：按行号归属
                'prd_id_end': None,
                'line_no': h['line_no'],
                'entry_count': 0,
            })
            idx += 1
    return domains


# ---------------------------------------------------------------------------
# 需求条目提取（优先解析"功能清单表"）
# ---------------------------------------------------------------------------

TABLE_ROW_RE = re.compile(r'^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|', re.UNICODE)

# markdown 链接 [显示名](路径) —— 用于解析需求条目「来源」列。
# 普通分支路径部分用「一层括号平衡」[^()]*(?:\([^()]*\)[^()]*)*?：文件名可含 ASCII 括号
# （如 多媒体屏_协处理器与主处理器通信协议V2.0(260814)(1).md），纯 [^)]+? 会在文件名
# 首个 ')' 处提前截断（实证：path 落成 ...V2.0(260814 → 27 条 PRD 条目文档解析失败）。
_MD_LINK_RE = re.compile(r'\[([^\]]+?)\]\((?:<([^>]+)>|([^()]*(?:\([^()]*\)[^()]*)*))\)')
# 显示名里剥离的章节号后缀，如 "通讯协议V1.0.63.md §2.1, §2.3" / "协议.md §表A.5"
_SEC_SUFFIX_RE = re.compile(r'\s*§[^,\]\|]+(?:\s*,\s*§[^,\]\|]+)*')


def parse_source_cell(cell: str) -> list[dict]:
    """解析 PRD 需求条目「来源」单元格 → [{name, sections, path}, ...]。

    支持三种形态（单元格内多文档以 `` + `` 分隔）：
      1. markdown 链接：``[文档名.md §2.1, §2.3](../../inputs/parsed/.../文档名.md)``
         → name="文档名.md", sections=["§2.1","§2.3"], path="../../inputs/parsed/.../..."
      2. 含空格 URL 的链接（pandoc ``<...>`` 包裹）同理
      3. 散文回退（无链接，如 ``基线需求细节.md（基线 F-010003）``）
         → name=剥离后原文, sections=[], path=""

    本函数纯字符串解析，不校验路径是否落盘存在。
    """
    if not cell:
        return []
    # pandoc 含空格路径会把 URL 写成 <a b> 形态：先把 <...> 内的空格占位以免被 split 误切
    placeholder_map: list[str] = []

    def _stash(m):
        # 连 <> 一起存——还原后仍是 angle 形态，交由 _MD_LINK_RE 的 angle 分支取全 URL
        placeholder_map.append(m.group(0))
        return f"\x00URL{len(placeholder_map) - 1}\x00"

    buf = re.sub(r'<([^>]+)>', _stash, cell)
    # SI-18：先占位整条 markdown 链接再按 " + " 切分多文档引用——链接 label 自身可含
    # " + "（如 "§6 主报文-报文ID列表 + 表A.10 电池并联状态信息"），不占位会把单条
    # 链接切成两个残片、双双落入散文回退 → docs 误判不可解析
    buf = re.sub(r'\[[^\]]+?\]\([^)]+?\)', _stash, buf)
    # 按 " + " 切分多个文档引用（要求分隔符两侧均有空白，避免误切
    # 文件名内的连字号加号，如 "产品规格书-...-485+一线通.md"）。
    raw_refs = [s.strip() for s in re.split(r'\s+\+\s+', buf) if s.strip()]
    out: list[dict] = []
    for ref in raw_refs:
        # 还原占位——循环到稳定：外层链接占位（第二轮 stash）还原后会露出内层
        # URL 占位（第一轮 <...> stash），单遍 re.sub 不重扫替换文本会残留占位符
        # （实证：pandoc 尖括号 URL 形态 path 落成 ../\x00URL0\x00，下游 72 文档解析失败）。
        while True:
            restored = re.sub(r"\x00URL(\d+)\x00", lambda m: placeholder_map[int(m.group(1))], ref)
            if restored == ref:
                break
            ref = restored
        m = _MD_LINK_RE.search(ref)
        if m:
            label = m.group(1).strip()
            # angle 形态（URL 含 ASCII ')'，如「（正式).md」）取 <> 内全量；否则取普通分组
            path = (m.group(2) or m.group(3) or '').strip()
            sec_m = _SEC_SUFFIX_RE.search(label)
            if sec_m:
                sections = [s.strip() for s in re.split(r'\s*,\s*', sec_m.group(0).strip())]
                name = label[:sec_m.start()].strip()
            else:
                sections, name = [], label
            out.append({'name': name, 'sections': sections, 'path': path})
        else:
            # 散文回退：无链接（如 "协议.md §3.21" 或 "基线 F-010003"）。
            # 仍尝试剥离尾部 § 章节号，使 name 可与 §1.2 引用文件表 basename 对齐。
            sec_m = _SEC_SUFFIX_RE.search(ref)
            if sec_m:
                sections = [s.strip() for s in re.split(r'\s*,\s*', sec_m.group(0).strip())]
                name = ref[:sec_m.start()].strip()
            else:
                sections, name = [], ref
            out.append({'name': name, 'sections': sections, 'path': ''})
    return out


def extract_entries_from_table(
    text: str, prd_id_pattern: str, domains: list[dict]
) -> list[dict]:
    """从 markdown 表格中提取 PRD 需求条目。

    识别策略：扫描所有 `| ... | ... |` 行，第一列匹配 prd_id_pattern 即认定为
    需求条目。后续列尝试解析为：标题 / 描述 / 优先级 / 功能域 / ref_section 等。
    """
    id_re = re.compile(f'^{prd_id_pattern}$')
    domain_lookup_by_id = {(d['prd_id_start'], d['prd_id_end']): d for d in domains}

    def find_domain(prd_id: str) -> Optional[dict]:
        for d in domains:
            if d.get('prd_id_start') is None:
                continue  # 位置域：跳过 ID 区间查找
            # 编号区间字典序比较；F-010001~F-010007 区间内
            if d['prd_id_start'] <= prd_id <= d['prd_id_end']:
                return d
        return None

    # 位置域（无 ID 区间）按行号排序，供 F 类条目按所处标题位置归属。
    # 仅 F 类走位置回退：P/H/M/T/R 条目位于 §4+ 章节，不应误归入最后的 §3.2.x 域。
    positional_domains = sorted(
        [d for d in domains if d.get('prd_id_start') is None],
        key=lambda d: d.get('line_no', 0),
    )

    def find_domain_by_line(line_no: int) -> Optional[dict]:
        cur = None
        for d in positional_domains:
            if d.get('line_no', 0) <= line_no:
                cur = d
            else:
                break
        return cur

    entries = []
    col_map: dict[str, int] = {}          # 表头名 → 列序（每遇 REQ-ID 表头行重建）
    for line_no, line in enumerate(text.splitlines(), 1):
        if not line.startswith('|'):
            continue
        # 列切分须避开单元格内转义竖线 `\|`（如 "TAG \| 0x82"）：按未转义 | 切分后再还原，
        # 否则列错位会把来源链接切成两半、docs 误判不可解析（SI-18 残余 9 条即此因）
        cols = [c.strip().replace('\\|', '|')
                for c in re.split(r'(?<!\\)\|', line)[1:-1]]
        if not cols:
            continue
        if cols[0] == 'REQ-ID':           # 表头行：登记列名 → 列序（列序单一来源）
            col_map = {name: i for i, name in enumerate(cols)}
            continue
        if not id_re.match(cols[0]):
            continue
        prd_id = cols[0]
        # 列序按表头解析：F 类表 9 列 / P·T 类表 6 列两种形态，来源恒在表尾。
        # 硬编码列号会把「预期输出」当来源（docs[] 全空）——表头未登记时回退旧序。
        title = cols[col_map.get('名称', 1)] if len(cols) > col_map.get('名称', 1) else ''
        desc = cols[col_map.get('描述', 2)] if len(cols) > col_map.get('描述', 2) else ''
        prio = cols[col_map.get('优先级', 3)] if len(cols) > col_map.get('优先级', 3) else ''
        ref_idx = col_map.get('验收准则', col_map.get('验收准则/判据', 6))
        ref_section = cols[ref_idx] if len(cols) > ref_idx else ''
        # 「来源」列：来源恒为表尾列（表头登记优先）——解析源文档 + §章节锚 + 路径
        source_idx = col_map.get('来源', len(cols) - 1)
        source_raw = cols[source_idx] if len(cols) > source_idx else ''
        source_docs = parse_source_cell(source_raw)
        # 描述摘要：截取前 100 字（中文按字符）
        desc_summary = desc[:100]
        domain = find_domain(prd_id)
        if domain is None and extract_class_letter(prd_id) == 'F':
            # 位置回退：纯 §3.2.x 标题下的 F 类条目按行号归属
            domain = find_domain_by_line(line_no)
        entries.append({
            'prd_id': prd_id,
            'title': title,
            'description': desc,
            'description_summary': desc_summary,
            'domain_id': domain['id'] if domain else None,
            'domain_name': domain['name'] if domain else None,
            'section': domain['section'] if domain else None,
            'anchor': domain['anchor'] if domain else None,
            'priority': prio,
            'ref_section': ref_section,
            'source_raw': source_raw,
            'source_docs': source_docs,
        })
    return entries


# ---------------------------------------------------------------------------
# 引用文件抽取（§1.2 引用文件表 → 文档名 + 路径）
# ---------------------------------------------------------------------------

REF_TABLE_TITLE_RE = re.compile(r'^##+\s+1\.2[^\n]*引用文件')


def extract_ref_docs(text: str) -> list[dict]:
    """从 §1.2 引用文件表中抽取文档清单。

    返回 [{seq, doc_id, doc_name, path}, ...]
    """
    lines = text.splitlines()
    start = None
    for i, line in enumerate(lines):
        if REF_TABLE_TITLE_RE.match(line):
            start = i
            break
    if start is None:
        return []
    docs = []
    for line in lines[start:start + 200]:
        if not line.startswith('|'):
            continue
        cols = [c.strip() for c in line.split('|')[1:-1]]
        if len(cols) < 3:
            continue
        # 跳过表头与分隔行
        if cols[0] in ('序号', '---', ':---') or cols[0].startswith('-'):
            continue
        if not cols[0].isdigit():
            continue
        seq = cols[0]
        doc_id = cols[1]
        name_cell = cols[2]
        # name_cell 形如 "[实际文档名](路径)" 或纯名字
        m = re.match(r'\[([^\]]+?)\]\(([^)]+?)\)', name_cell)
        if m:
            doc_name = m.group(1)
            path = m.group(2)
        else:
            doc_name = name_cell
            path = ''
        docs.append({
            'seq': seq,
            'doc_id': doc_id,
            'doc_name': doc_name,
            'path': path,
        })
    return docs


# ---------------------------------------------------------------------------
# 文档名版本剥离（vendored：= 旧 partial_io.split_doc_name 单一源，config_gen 消费；
# 本仓约束 stdlib-only 且零跨 cell import——两份 prd_parser 副本同改）
# ---------------------------------------------------------------------------

_VERSION_STRIP_RE = re.compile(r"_?[VA]\d+(?:\.\d+)*")


def split_doc_name(name: str) -> tuple[str, str]:
    """Split doc name into (base, version). Strips trailing .md.

    '蓝牙协议V1.0.18.md' → ('蓝牙协议', 'V1.0.18')；'协议.md' → ('协议', '')
    """
    name = name.strip()
    if name.endswith(".md"):
        name = name[:-3]
    m = _VERSION_STRIP_RE.search(name)
    if m:
        return name[:m.start()].rstrip("_- "), m.group(0).lstrip("_-")
    return name, ""


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------

def parse_prd(prd_path: Path) -> dict:
    """解析 PRD 文件，返回完整结构化数据。"""
    text = prd_path.read_text(encoding='utf-8')

    prd_id_pattern, match_count = detect_id_pattern(text)
    if not prd_id_pattern:
        raise RuntimeError(
            f'未在 {prd_path} 中识别出任何 PRD 编号模式 '
            f'(尝试: {ID_CANDIDATES})'
        )

    headings = scan_headings(text)
    domains = identify_domains(headings, prd_id_pattern)
    entries = extract_entries_from_table(text, prd_id_pattern, domains)
    ref_docs = extract_ref_docs(text)

    # 反推每域条目数
    domain_count = {}
    for e in entries:
        did = e['domain_id']
        if did:
            domain_count[did] = domain_count.get(did, 0) + 1
    for d in domains:
        d['entry_count'] = domain_count.get(d['id'], 0)

    return {
        'prd_file': str(prd_path),
        'prd_mtime': int(os.path.getmtime(prd_path)),
        'prd_id_pattern': prd_id_pattern,
        'prd_id_match_count': match_count,
        'total_entries': len(entries),
        'functional_domains': domains,
        'entries': entries,
        'ref_docs': ref_docs,
    }


def save(parsed: dict, out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(parsed, ensure_ascii=False, indent=2),
        encoding='utf-8',
    )
