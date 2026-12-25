#!/usr/bin/env python3
"""
prd_state.py — PRD 工作流状态文件的机械读写（ISS-001/ISS-010 修复件）

问题（rerun-validation-issues.md ISS-001）：`project/tasks/workflow-prd-state.md` 由 controller
以散文职责维护，中段从不回写 → 断点续跑判定读到错误状态。修复：把状态文件变成**脚本独占的
确定性落盘物**，controller 只能在 Phase 边界通过本脚本写；`assert` 子命令作为机械门禁。

格式（无 YAML 依赖——ISS-014 双解释器混用环境下 PyYAML 不可假定存在）：
  * YAML frontmatter：仅标量（schema/stage/spec_id/session_id/created_at/updated_at）；
  * 正文一张 markdown 表，**表即机读源**：
      | phase | status | retry_count | started_at | finished_at | duration | note |

阶段状态枚举（阶段级，独立于任务级五态；LD-016 维度不混用）：
  pending | running | done | failed | escalated | skipped

用法:
  python3 prd_state.py init  --session <sid> [--spec-id <id>] [--phases a,b,c] [--force]
  python3 prd_state.py set   <phase> <status> [--note TEXT] [--retry-inc]
  python3 prd_state.py get   <phase>
  python3 prd_state.py assert <phase> <status> [<status> ...]
  python3 prd_state.py show
退出码: 0=成功/断言成立, 1=失败/断言不成立
"""

import json
import os
import re
import sys
from datetime import datetime

STATE_REL = os.path.join('project', 'tasks', 'workflow-prd-state.md')
CONFIG_REL = os.path.join('project', 'config', 'yxspec.json')

VALID_STATUS = ('pending', 'running', 'done', 'failed', 'escalated', 'skipped')

DEFAULT_PHASES = [
    'step-0 session-open', 'step-1 gate-check', 'step-2 checkpoint', 'step-3 prepare',
    'step-4 brief-gen', 'step-5 user-confirm', 'phase-0-plan', 'phase-1-extract',
    'phase-2-merge', 'phase-2-finalizer', 'phase-3-generate', 'phase-4-review',
    'step-7 merge/verify', 'step-8 finalize', 'step-9 suggest-next',
]

TABLE_HEADER = ('| phase | status | retry_count | started_at | finished_at | duration | note |',
                '|---|---|---|---|---|---|---|')


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _duration(start, end):
    try:
        a = datetime.strptime(start, '%Y-%m-%d %H:%M:%S')
        b = datetime.strptime(end, '%Y-%m-%d %H:%M:%S')
    except (TypeError, ValueError):
        return ''
    sec = int((b - a).total_seconds())
    if sec < 0:
        return ''
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return (('%dh ' % h) if h else '') + (('%dm ' % m) if (h or m) else '') + '%ds' % s


def _spec_id(root):
    try:
        with open(os.path.join(root, CONFIG_REL), 'r', encoding='utf-8') as f:
            return json.load(f).get('spec_id', 'unknown')
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return 'unknown'


def _split_row(line):
    """按未转义竖线切分（note 中的 `|` 由 write_state 转义为 `\\|`）。"""
    body = line.strip()
    if body.startswith('|'):
        body = body[1:]
    if body.endswith('|') and not body.endswith('\\|'):
        body = body[:-1]
    return [c.strip().replace('\\|', '|') for c in re.split(r'(?<!\\)\|', body)]


def _esc(value):
    """单元格转义：竖线与换行不得破坏表格结构。"""
    return str(value).replace('|', '\\|').replace('\n', ' ').replace('\r', ' ')


LEGACY_HEADER_RE = re.compile(r'^\|\s*phase\s*\|\s*状态\s*\|\s*retry_count\s*\|')


def _parse_rows(lines, start, legacy):
    phases = {}
    for row in lines[start:]:
        if not row.strip().startswith('|'):
            break
        cells = _split_row(row)
        if len(cells) < 3 or cells[0].lower() == 'phase':
            continue
        rec = {'status': cells[1],
               'retry_count': int(cells[2]) if cells[2].isdigit() else 0,
               'started_at': '', 'finished_at': '', 'duration': '',
               'note': cells[3] if len(cells) > 3 else ''}
        if not legacy:
            rec['started_at'] = cells[3] if len(cells) > 3 else ''
            rec['finished_at'] = cells[4] if len(cells) > 4 else ''
            rec['duration'] = cells[5] if len(cells) > 5 else ''
            rec['note'] = cells[6] if len(cells) > 6 else ''
        phases[cells[0]] = rec
    return phases


def read_state(root):
    """解析状态文件 → {'meta': {...}, 'phases': {name: {...}}, 'legacy_format': bool}。

    兼容旧版 4 列表头（| phase | 状态 | retry_count | 备注 |）：按位置映射，时间列留空，
    并在返回值里标记 legacy_format=true 供调用方提示。
    """
    path = os.path.join(root, STATE_REL)
    meta, phases, legacy = {}, {}, False
    try:
        with open(path, 'r', encoding='utf-8') as f:
            lines = f.read().splitlines()
    except OSError:
        return {'meta': meta, 'phases': phases, 'legacy_format': legacy}

    in_fm = False
    for i, line in enumerate(lines):
        if line.strip() == '---':
            in_fm = not in_fm
            continue
        if in_fm and ':' in line:
            k, v = line.split(':', 1)
            meta[k.strip()] = v.strip()
        if line.strip() == TABLE_HEADER[0].strip():
            phases = _parse_rows(lines, i + 2, False)
            break
        if LEGACY_HEADER_RE.match(line.strip()):
            legacy = True
            phases = _parse_rows(lines, i + 2, True)
            break
    return {'meta': meta, 'phases': phases, 'legacy_format': legacy}


def write_state(root, meta, phases, order):
    """渲染 frontmatter + 人读表（表即机读源）。"""
    path = os.path.join(root, STATE_REL)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    out = ['---']
    for k in ('schema', 'stage', 'spec_id', 'session_id', 'created_at', 'updated_at'):
        if meta.get(k) is not None:
            out.append('%s: %s' % (k, meta[k]))
    out += ['---', '', '# PRD 工作流状态（workflow-prd-state）', '',
            '> 本文件由 `scripts/prd_state.py` 机械维护，禁止手改（改前请走脚本）。', '',
            TABLE_HEADER[0], TABLE_HEADER[1]]
    for name in order:
        p = phases.get(name, {})
        out.append('| %s | %s | %s | %s | %s | %s | %s |' % (
            _esc(name), _esc(p.get('status', 'pending')), _esc(p.get('retry_count', 0)),
            _esc(p.get('started_at', '')), _esc(p.get('finished_at', '')), _esc(p.get('duration', '')),
            _esc(p.get('note', ''))))
    out.append('')
    # 原子落盘（tmp + os.replace）：避免单次写被中断留下「可被 show 判为可读」的半截文件
    tmp = '%s.tmp-%d' % (path, os.getpid())
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write('\n'.join(out))
    os.replace(tmp, path)


def _envelope(passed, stats=None, issues=None):
    return {'passed': passed, 'stats': stats or {}, 'issues': issues or [], 'auto_fixed': []}


def cmd_init(root, session_id, spec_id, phase_list, force):
    path = os.path.join(root, STATE_REL)
    if os.path.exists(path) and not force:
        return _envelope(False, {'state_file': path},
                         ['STATE_EXISTS: 状态文件已存在。断点续跑请用 show/get/assert；'
                          '确需重建请先按备份策略另存 .bak 再 --force'])
    now = _now()
    meta = {'schema': 'yxspec-prd-state/v1', 'stage': 'prd',
            'spec_id': spec_id or _spec_id(root), 'session_id': session_id,
            'created_at': now, 'updated_at': now}
    phases = {p: {'status': 'pending', 'retry_count': 0, 'started_at': '',
                  'finished_at': '', 'duration': '', 'note': ''} for p in phase_list}
    write_state(root, meta, phases, phase_list)
    return _envelope(True, {'state_file': path, 'session_id': session_id,
                            'phases': len(phase_list)})


def cmd_set(root, phase, status, note, retry_inc):
    if status not in VALID_STATUS:
        return _envelope(False, {}, ['INVALID_STATUS: %s（合法值 %s）' % (status, list(VALID_STATUS))])
    state = read_state(root)
    if not state['phases']:
        return _envelope(False, {}, ['STATE_NOT_FOUND: 请先执行 prd_state.py init'])
    if phase not in state['phases']:
        return _envelope(False, {}, ['UNKNOWN_PHASE: %s' % phase])
    meta, phases = state['meta'], state['phases']
    row = phases[phase]
    if status in ('pending', 'running'):
        if status == 'running' and not row.get('started_at'):
            row['started_at'] = _now()
        # 重开（done/failed/escalated → pending/running，如上游复位与 retry 分支）：
        # 清空上一轮收尾字段，否则状态行会出现「pending/running 却带 finished_at/duration」
        # 的自相矛盾（断点判定会误读）。
        row['finished_at'] = ''
        row['duration'] = ''
    if status in ('done', 'failed', 'escalated'):
        row['finished_at'] = _now()
        row['duration'] = _duration(row.get('started_at'), row['finished_at'])
    row['status'] = status
    if retry_inc:
        row['retry_count'] = int(row.get('retry_count', 0)) + 1
    if note is not None:
        row['note'] = note
    meta['updated_at'] = _now()
    write_state(root, meta, phases, list(phases))
    return _envelope(True, {'phase': phase, 'status': status,
                            'retry_count': row['retry_count'], 'state_file': os.path.join(root, STATE_REL)})


def cmd_get(root, phase):
    state = read_state(root)
    row = state['phases'].get(phase)
    if row is None:
        return _envelope(False, {}, ['UNKNOWN_PHASE: %s' % phase])
    print(row.get('status', ''))
    return 0 if row.get('status') else 1


def cmd_assert(root, phase, expected):
    state = read_state(root)
    row = state['phases'].get(phase)
    actual = row.get('status') if row else None
    ok = actual in expected
    return _envelope(ok, {'phase': phase, 'expected': expected, 'actual': actual},
                     [] if ok else ['STATE_ASSERT_FAILED: %s 期望 %s，实际 %s' % (phase, expected, actual)])


def cmd_show(root):
    state = read_state(root)
    print(json.dumps(state, ensure_ascii=False, indent=2))
    return 0 if state['phases'] else 1


def _arg(args, flag, default=None):
    if flag in args:
        i = args.index(flag)
        if i + 1 < len(args):
            return args[i + 1]
    return default


def _strip_global(argv):
    """剥离全局 `--workspace-root DIR`，返回 (root, 其余 args)。"""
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
    if not args:
        print('用法: prd_state.py <init|set|get|assert|show> [args]', file=sys.stderr)
        return 1
    cmd, rest = args[0], args[1:]

    if cmd == 'init':
        phases = (_arg(rest, '--phases') or '').split(',') if _arg(rest, '--phases') else DEFAULT_PHASES
        result = cmd_init(root, _arg(rest, '--session', 'unknown'),
                          _arg(rest, '--spec-id'), [p.strip() for p in phases if p.strip()],
                          '--force' in rest)
    elif cmd == 'set':
        if len(rest) < 2:
            print('用法: prd_state.py set <phase> <status> [--note TEXT] [--retry-inc]', file=sys.stderr)
            return 1
        result = cmd_set(root, rest[0], rest[1], _arg(rest, '--note'), '--retry-inc' in rest)
    elif cmd == 'get':
        if not rest:
            print('用法: prd_state.py get <phase>', file=sys.stderr)
            return 1
        return cmd_get(root, rest[0])
    elif cmd == 'assert':
        if len(rest) < 2:
            print('用法: prd_state.py assert <phase> <status> [...]', file=sys.stderr)
            return 1
        result = cmd_assert(root, rest[0], rest[1:])
    elif cmd == 'show':
        return cmd_show(root)
    else:
        print('未知命令: %s' % cmd, file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
