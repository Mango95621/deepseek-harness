"""xref_scan — 跨文档引用扫描 + 摘要提取（init 流水线 A2/A3）。

设计：
- 规则即数据：引用短语从 xref-patterns.yaml（框架默认 + 项目可扩展）加载。
- 摘要通用回退：优先 knowledge/index.md 登记摘要，回退到目标文件首级标题+首段。
- 零项目专属文字：不假设任何具体协议/标准/产品名。

对外函数：
- load_xref_patterns(project_config_dir) -> list[re.Pattern]
- scan_xrefs(parsed_root, entries, patterns) -> list[ref dict]
- build_components(entries, refs) -> dict[path, component_id]（并查集）
- summarize_doc(parsed_root, path, knowledge_index) -> str（通用摘要）
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

_SCRIPTS_DIR = Path(__file__).resolve().parent
FRAMEWORK_RULES = _SCRIPTS_DIR   # M34：xref-patterns.yaml 随脚本同目录（vendored 后自包含，不再依赖 stage templates/）
DEFAULT_XREF_PATTERNS = _SCRIPTS_DIR / 'xref-patterns.yaml'
KNOWLEDGE_INDEX = 'project/knowledge/index.md'


# ---------------------------------------------------------------------------
# 规则加载
# ---------------------------------------------------------------------------

def _load_yaml(path: Path) -> dict:
    if yaml is None or not path.exists():
        return {}
    try:
        return yaml.safe_load(path.read_text(encoding='utf-8')) or {}
    except Exception:
        return {}


def load_xref_patterns(project_config_dir: str | Path | None = None) -> list[re.Pattern]:
    """加载跨文档引用正则。项目配置存在则覆盖框架默认。"""
    data = _load_yaml(DEFAULT_XREF_PATTERNS)
    if project_config_dir:
        proj = Path(project_config_dir) / 'xref-patterns.yaml'
        pdata = _load_yaml(proj)
        if pdata.get('patterns'):
            data = pdata  # 项目覆盖
    out: list[re.Pattern] = []
    for p in data.get('patterns', []):
        try:
            out.append(re.compile(p))
        except re.error:
            continue
    return out


def load_normalize_rules(project_config_dir: str | Path | None = None) -> dict:
    data = _load_yaml(DEFAULT_XREF_PATTERNS)
    if project_config_dir:
        pdata = _load_yaml(Path(project_config_dir) / 'xref-patterns.yaml')
        if pdata:
            data = pdata
    norm = data.get('normalize', {}) or {}
    return {
        'strip_extensions': norm.get('strip_extensions', ['.md', '.pdf', '.docx', '.txt']),
        'strip_version_pattern': norm.get('strip_version_pattern', ''),
    }


# ---------------------------------------------------------------------------
# 归一化与模糊匹配
# ---------------------------------------------------------------------------

def _norm_name(name: str, norm_rules: dict) -> str:
    """文档名归一化：去后缀、去版本尾缀、去空白/分隔符、小写。"""
    s = name.strip()
    for ext in norm_rules.get('strip_extensions', []):
        if s.lower().endswith(ext.lower()):
            s = s[: -len(ext)]
    vpat = norm_rules.get('strip_version_pattern', '')
    if vpat:
        try:
            s = re.sub(vpat, '', s, flags=re.IGNORECASE)
        except re.error:
            pass
    # 去所有空白与常见分隔符，保留文字数字
    s = re.sub(r'[\s_\-/\\（）()《》「」『』\[\]【】.]+', '', s)
    return unicodedata.normalize('NFKC', s).lower()


def match_doc(candidate: str, doc_paths: list[str], norm_rules: dict,
              threshold: float = 0.6) -> str | None:
    """把引用候选名模糊匹配到实际文件清单，返回命中的相对路径。

    匹配策略（从严到宽）：
      1. 归一化后子串包含（候选 ⊂ 文档名 或 文档名 ⊂ 候选）且长度比 ≥ threshold
      2. 公共子串占比 ≥ threshold
    """
    cand = _norm_name(candidate, norm_rules)
    if len(cand) < 2:
        return None
    best, best_score = None, 0.0
    for p in doc_paths:
        base = _norm_name(Path(p).name, norm_rules)
        if not base:
            continue
        if cand in base or base in cand:
            score = min(len(cand), len(base)) / max(len(cand), len(base))
        else:
            score = _lcs_ratio(cand, base)
        if score > best_score:
            best_score, best = score, p
    return best if best_score >= threshold else None


def _lcs_ratio(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    m, n = len(a), len(b)
    prev = [0] * (n + 1)
    for i in range(1, m + 1):
        cur = [0] * (n + 1)
        for j in range(1, n + 1):
            if a[i - 1] == b[j - 1]:
                cur[j] = prev[j - 1] + 1
            else:
                cur[j] = max(prev[j], cur[j - 1])
        prev = cur
    return prev[n] / max(m, n)


# ---------------------------------------------------------------------------
# 引用扫描
# ---------------------------------------------------------------------------

def scan_xrefs(parsed_root: str | Path, doc_paths: list[str],
               patterns: list[re.Pattern], norm_rules: dict) -> list[dict]:
    """扫描各文档正文，抽取跨文档引用并解析到实际文件。

    返回 [{'from', 'to', 'hint', 'line'}]，仅保留 to 解析成功且 to != from 的项。
    """
    parsed_root = Path(parsed_root)
    refs: list[dict] = []
    for rel in doc_paths:
        f = parsed_root / rel
        if not f.exists() or f.suffix.lower() != '.md':
            continue
        try:
            text = f.read_text(encoding='utf-8')
        except OSError:
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            for pat in patterns:
                for m in pat.finditer(line):
                    cand = m.group(1).strip()
                    to = match_doc(cand, doc_paths, norm_rules)
                    if to and to != rel:
                        refs.append({
                            'from': rel,
                            'to': to,
                            'hint': cand[:60],
                            'line': lineno,
                        })
    return refs


# ---------------------------------------------------------------------------
# 并查集（引用连通分量 → 优先同桶）
# ---------------------------------------------------------------------------

class _UnionFind:
    def __init__(self, items):
        self.parent = {x: x for x in items}

    def find(self, x):
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[ra] = rb


def build_components(doc_paths: list[str], refs: list[dict]) -> dict[str, str]:
    """返回 {path: component_root_path}，引用双方归同一连通分量。"""
    uf = _UnionFind(doc_paths)
    for r in refs:
        if r['from'] in uf.parent and r['to'] in uf.parent:
            uf.union(r['from'], r['to'])
    return {p: uf.find(p) for p in doc_paths}


# ---------------------------------------------------------------------------
# 通用摘要提取（knowledge index 优先，回退首级标题+首段）
# ---------------------------------------------------------------------------

def _load_knowledge_index(repo_root: str | Path) -> dict[str, dict]:
    """从 knowledge/index.md 抽取 {归一化源路径: {summary, topics}}。"""
    p = Path(repo_root) / KNOWLEDGE_INDEX
    if not p.exists():
        return {}
    out: dict[str, dict] = {}
    try:
        for line in p.read_text(encoding='utf-8').splitlines():
            if not line.strip().startswith('|'):
                continue
            cells = [c.strip() for c in line.strip().strip('|').split('|')]
            if len(cells) < 5:
                continue
            src = cells[0]
            if not (src.startswith('project/') or '/' in src):
                continue
            # 摘要列 cells[3]，关键主题列 cells[4]
            out[src] = {'summary': cells[3] if len(cells) > 3 else '',
                        'topics': cells[4] if len(cells) > 4 else ''}
    except OSError:
        pass
    return out


def summarize_doc(parsed_root: str | Path, rel_path: str,
                  knowledge: dict[str, dict], max_lines: int = 8) -> str:
    """通用摘要：优先 knowledge 登记，回退到文件首级标题+前 N 行非空正文。"""
    # 1) knowledge index 命中（尝试多种路径前缀）
    for prefix in ('project/inputs/parsed/', 'project/inputs/raw/', ''):
        key = prefix + rel_path
        if key in knowledge:
            info = knowledge[key]
            parts = []
            if info.get('summary'):
                parts.append(info['summary'])
            if info.get('topics'):
                parts.append('关键主题: ' + info['topics'])
            if parts:
                return ' / '.join(parts)
    # 2) 通用回退：首级标题 + 前 N 行非空正文
    f = Path(parsed_root) / rel_path
    if not f.exists():
        return ''
    try:
        lines = f.read_text(encoding='utf-8').splitlines()
    except OSError:
        return ''
    picked = []
    for line in lines:
        s = line.strip()
        if not s:
            continue
        picked.append(s)
        if len(picked) >= max_lines:
            break
    return '\n'.join(picked)
