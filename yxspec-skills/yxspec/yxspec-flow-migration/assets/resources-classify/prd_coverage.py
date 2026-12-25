#!/usr/bin/env python3
"""
prd_coverage.py — PRD Phase 1 行段覆盖门（ISS-005 修复件）

问题（rerun-validation-issues.md ISS-005）：`$VERIFY extract` 只校验「文件数 ≥11 且条目数 ≥150
且 TYPE 覆盖率 ≥80%」，不校验行段覆盖 → 停摆会话留下的 13 文件/200+ 条目可过门，但 5 个大文件
约一半行范围未提取（GB regulatory_exact 缺 L501-934 尤其严重），缺口要到 Phase 2 Finalizer
段落覆盖矩阵才暴露，返工成本后置。修复：**在 extract 门后增加行段覆盖门**——按源文件聚合
partial-extract 声明的行段，与 parsed 源文件实际行数比对，缺口显式列出并给出补派清单。

数据源（不新增产物、不依赖预切段计划）：
  * 期望集：`project/tasks/task_prd.md` 中标记 `mandatory` 的源文件行；解析失败时回退为
    `project/inputs/parsed/` 下全部 `.md`（回退事实记入 stats.source_of_expected）；
  * 实际集：`project/inputs/extracted/prd/partial/partial-extract-*.md` 的 `_meta.source_file`
    与 `_meta.segment`（形如 `L104-505`，同一文件多 batch 时按区间并集合并）。

阈值取自 workspace config（prd.coverage.*），不在本文件写死：
  min_file_coverage — 期望文件中「有任意覆盖」的比例下限（缺文件检测）
  min_line_coverage — 单文件行覆盖比例下限

用法:
  python3 prd_coverage.py check [--workspace-root DIR]
退出码: 0=达标, 2=有缺口（auto_fixed 给出补派清单，属可自动修复），1=前置缺失（如 parsed 为空）
"""

import glob
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prd_config  # noqa: E402

PARSED_REL = os.path.join('project', 'inputs', 'parsed')
EXTRACT_REL = os.path.join('project', 'inputs', 'extracted', 'prd', 'partial')
TASK_REL = os.path.join('project', 'tasks', 'task_prd.md')

SEG_RE = re.compile(r'L\s*(\d+)\s*-\s*(\d+)', re.IGNORECASE)

# --- fail-open 修复（原 L133-137）：整文件提取判定改为**正例白名单**整段匹配 ---
# 场景：原实现用无边界子串匹配 `full[-_ ]?file|整文件|全文`，使 `segment: 非全文` /
# `not-full-file` / `部分全文` 被误判为「整文件提取」，进而在下方
# `if name in full_file and total: ranges = [(1, total)]` 里按 100% 覆盖放行（fail-open）。
# 修复：整段必须命中白名单形态才认整文件——可选 `SEG-16 ` 式前缀（大写代号 + 数字，故
# `not-`/`partial-` 不成立）、主体 full-file / 整文件 / 全文（可带「提取」）、可带括号内
# L 区间；其余一律不认（fail-closed：判成缺口而非放行）。否定词黑名单无法穷举
# （无全文 / 片段全文 / 全文节选 / 节选全文 / 截断全文 …），故改用正例白名单。
_FULL_FILE_RE = re.compile(
    r'^(?:(?-i:[A-Z]{1,6}[-_]?\d{1,4})\s+)?\(?\s*(?:full[-_ ]?file|整文件|全文)(?:提取)?'
    r'\s*(?:L\s*\d+\s*-\s*\d+)?\s*\)?$',
    re.IGNORECASE)


def _envelope(passed, stats=None, issues=None, auto_fixed=None):
    return {'passed': passed, 'stats': stats or {}, 'issues': issues or [], 'auto_fixed': auto_fixed or []}


def _read_text(path):
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read()
    except OSError:
        return ''


def _expected_files(root):
    """期望集：task_prd.md 中 mandatory 行；回退 parsed 全量。返回 (set, source_of_expected)。"""
    task_text = _read_text(os.path.join(root, TASK_REL))
    names = set()
    if task_text:
        for line in task_text.splitlines():
            if not line.strip().startswith('|') or 'mandatory' not in line:
                continue
            cells = [c.strip() for c in line.strip().strip('|').split('|')]
            if not cells:
                continue
            cand = cells[0]
            if cand and not cand.startswith('---') and '.' in os.path.basename(cand):
                names.add(os.path.basename(cand))
    if names:
        return names, 'task_prd.md:mandatory'
    parsed = {os.path.basename(p) for p in
              glob.glob(os.path.join(root, PARSED_REL, '**', '*.md'), recursive=True)
              if '.bak' not in p and 'snapshot' not in os.path.basename(p).lower()}
    return parsed, 'parsed:fallback'


def _parsed_index(root):
    """basename -> 绝对路径（parsed 树）。"""
    idx = {}
    for p in glob.glob(os.path.join(root, PARSED_REL, '**', '*.md'), recursive=True):
        if '.bak' in p or 'snapshot' in os.path.basename(p).lower():
            continue
        idx.setdefault(os.path.basename(p), p)
    return idx


def _parse_meta(text):
    """从 partial-extract 的 YAML frontmatter 抓 source_file / segment（无 PyYAML 依赖）。"""
    meta = {}
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---':
        return meta
    for line in lines[1:]:
        if line.strip() == '---':
            break
        if ':' in line:
            k, v = line.split(':', 1)
            meta[k.strip()] = v.strip().strip('"').strip("'")
    return meta


def _merge_ranges(ranges):
    merged = []
    for a, b in sorted(ranges):
        if merged and a <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], b))
        else:
            merged.append((a, b))
    return merged


def _coverage(merged):
    return sum(b - a + 1 for a, b in merged)


def cmd_check(root):
    cfg = prd_config.get('coverage', workspace_root=root) or {}
    min_file = float(cfg.get('min_file_coverage', 0.98))
    min_line = float(cfg.get('min_line_coverage', 0.95))

    expected, source_of_expected = _expected_files(root)
    parsed = _parsed_index(root)
    if not parsed:
        return _envelope(False, {'source_of_expected': source_of_expected},
                         ['COVERAGE_NO_PARSED: project/inputs/parsed/ 下无 .md，前置缺失'])

    produced, full_file = {}, set()
    for f in sorted(glob.glob(os.path.join(root, EXTRACT_REL, 'partial-extract-*.md'))):
        meta = _parse_meta(_read_text(f))
        src = meta.get('source_file')
        if not src:
            continue
        key = os.path.basename(src)
        seg = (meta.get('segment') or '').strip()
        ranges = [(int(a), int(b)) for a, b in SEG_RE.findall(seg)]
        if not ranges and _FULL_FILE_RE.match(seg):
            # 合法形态：整文件提取（非 L 区间），视为覆盖 [1, total]
            # fail-open 修复：须整段命中正例白名单（见模块级 _FULL_FILE_RE），子串/否定形态一律不放行
            full_file.add(key)
        produced.setdefault(key, []).extend(ranges)

    per_file, missing_files, gaps = {}, [], []
    for name in sorted(expected):
        src_path = parsed.get(name)
        total = len(_read_text(src_path).splitlines()) if src_path else 0
        if name in full_file and total:
            ranges = [(1, total)]
        else:
            ranges = _merge_ranges(produced.get(name, []))
        covered = _coverage(ranges)
        ratio = (covered / total) if total else (1.0 if covered else 0.0)
        per_file[name] = {'covered_lines': covered, 'total_lines': total,
                          'ratio': round(ratio, 4), 'batches': len(produced.get(name, [])),
                          'full_file': name in full_file}
        if src_path is None:
            # mandatory 源文件在 parsed/ 中找不到 → 无法核验覆盖，判缺口而非按 100% 放行
            missing_files.append(name)
            gaps.append({'file': name, 'reason': 'SOURCE_NOT_FOUND', 'uncovered': []})
        elif not ranges:
            missing_files.append(name)
            gaps.append({'file': name, 'reason': 'NO_COVERAGE', 'uncovered': [[1, total]] if total else []})
        elif total and ratio < min_line:
            uncovered = []
            cursor = 1
            for a, b in ranges:
                if a > cursor:
                    uncovered.append([cursor, a - 1])
                cursor = max(cursor, b + 1)
            if cursor <= total:
                uncovered.append([cursor, total])
            gaps.append({'file': name, 'reason': 'LINE_COVERAGE_BELOW',
                         'ratio': round(ratio, 4), 'uncovered': uncovered[:20]})

    file_ratio = ((len(expected) - len(missing_files)) / len(expected)) if expected else 1.0
    passed = not gaps and file_ratio >= min_file
    stats = {
        'expected_files': len(expected),
        'source_of_expected': source_of_expected,
        'file_coverage': round(file_ratio, 4),
        'min_file_coverage': min_file,
        'min_line_coverage': min_line,
        'missing_files': missing_files,
        'gaps': gaps,
        'per_file': per_file,
    }
    issues, auto_fixed = [], []
    if missing_files:
        issues.append('COVERAGE_MISSING_FILES: %d 个 mandatory 源文件零覆盖: %s'
                      % (len(missing_files), missing_files[:10]))
    for g in gaps:
        if g['reason'] == 'LINE_COVERAGE_BELOW':
            issues.append('COVERAGE_LINE_BELOW: %s 行覆盖 %s < %s，未覆盖区间 %s'
                          % (g['file'], g.get('ratio'), min_line, g['uncovered'][:5]))
    if not passed:
        for g in gaps:
            for rng in (g.get('uncovered') or [[None, None]])[:5]:
                auto_fixed.append('REDISPATCH: file=%s range=L%s-%s' % (g['file'], rng[0], rng[1]))
    return _envelope(passed, stats, issues, auto_fixed)


def _strip_global(argv):
    root, out, i = os.getcwd(), [], 0
    while i < len(argv):
        if argv[i] == '--workspace-root' and i + 1 < len(argv):
            root = argv[i + 1]
            i += 2
            continue
        out.append(argv[i])
        i += 1
    return root, out


def main():
    root, args = _strip_global(sys.argv[1:])
    if not args or args[0] != 'check':
        print('用法: prd_coverage.py check [--workspace-root DIR]', file=sys.stderr)
        return 1
    result = cmd_check(root)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if result['passed']:
        return 0
    return 2 if result.get('auto_fixed') else 1


if __name__ == '__main__':
    sys.exit(main())
