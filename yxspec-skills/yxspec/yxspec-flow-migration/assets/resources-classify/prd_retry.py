#!/usr/bin/env python3
"""
prd_retry.py — PRD 派发失败分类与退避策略（ISS-007 修复件）

问题（rerun-validation-issues.md ISS-007）：5 个 extract worker + 主编排器并行时，SEG-22 worker
收到 `[1302] Rate limit reached` 失败（运行 283s 后）；框架无自动重试/降并发逻辑，重试全靠编排器
人工判断。修复：**失败分类 + 指数退避策略机械化**——spawn 失败后按 `plan` 给出的延迟与是否重试
决策；退避参数（base/factor/max/max_attempts/jitter）取自 workspace config（prd.spawn_backoff.*），
不在本文件写死。

分类口径（确定性、可测）：
  rate_limit — 限流/配额（429 / Rate limit / 1302 / quota / too many requests）
  transient  — 瞬时故障（timeout / ECONNRESET / 502 / 503 / overloaded / temporarily）
  fatal      — 其它（认证失败、400、语义错误）→ 不重试，直接 escalated

退避公式（确定性，便于断言）：delay = min(base * factor^(attempt-1), max) + jitter
  jitter = jitter_ratio * delay * (hash(attempt, seed) 归一化到 [0,1))
  同 (attempt, seed) 必得同值；调用方可传 --seed 打散并发重试。

用法:
  python3 prd_retry.py classify --text "..." [--workspace-root DIR]
  python3 prd_retry.py backoff  --attempt N [--seed S] [--workspace-root DIR]
  python3 prd_retry.py plan     --text "..." --attempt N [--seed S] [--workspace-root DIR]
退出码: 0=可重试, 1=不可重试（fatal 或次数耗尽）
"""

import hashlib
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prd_config  # noqa: E402

# 1302 必须加词边界：否则任何含 `1302` 子串的文本（行号 1302 / 偏移 1302 / ID SEG-1302）
# 都会被判 rate_limit，把 fatal 错误误导向重试而非 escalate。
RATE_LIMIT_PAT = re.compile(
    r'(\b429\b|rate[\s_-]*limit|rate_limit|\b1302\b|quota|too many requests)', re.IGNORECASE)
TRANSIENT_PAT = re.compile(
    r'(timeout|timed out|ECONNRESET|ECONNABORTED|ETIMEDOUT|\b50[23]\b|overloaded|temporarily|'
    r'connection reset|service unavailable)', re.IGNORECASE)


def _envelope(passed, stats=None, issues=None):
    return {'passed': passed, 'stats': stats or {}, 'issues': issues or [], 'auto_fixed': []}


def classify(text):
    if text and RATE_LIMIT_PAT.search(text):
        return 'rate_limit'
    if text and TRANSIENT_PAT.search(text):
        return 'transient'
    return 'fatal'


def _cfg(root):
    return prd_config.get('spawn_backoff', workspace_root=root) or {}


def _jitter(delay, attempt, seed, ratio):
    if not ratio:
        return 0.0
    h = hashlib.sha256(('%s:%s' % (attempt, seed)).encode('utf-8')).hexdigest()
    frac = int(h[:8], 16) / float(0xFFFFFFFF)
    return round(delay * ratio * frac, 2)


def backoff(root, attempt, seed):
    cfg = _cfg(root)
    base = float(cfg.get('base_sec', 15))
    factor = float(cfg.get('factor', 2.0))
    cap = float(cfg.get('max_sec', 300))
    max_attempts = int(cfg.get('max_attempts', 5))
    ratio = float(cfg.get('jitter_ratio', 0.2))
    attempt = max(1, int(attempt))
    raw = min(base * (factor ** (attempt - 1)), cap)
    jit = _jitter(raw, attempt, seed or 0, ratio)
    retry_allowed = attempt < max_attempts
    return {
        'attempt': attempt,
        'max_attempts': max_attempts,
        'delay_sec': round(raw + jit, 2),
        'base_sec': base, 'factor': factor, 'max_sec': cap, 'jitter_ratio': ratio,
        'retry_allowed': retry_allowed,
        'next_attempt': attempt + 1 if retry_allowed else None,
    }


def cmd_classify(root, text):
    kind = classify(text)
    return _envelope(kind != 'fatal', {'kind': kind, 'text': (text or '')[:200]},
                     [] if kind != 'fatal' else ['SPAWN_FATAL: 非限流/瞬时故障，禁止盲目重试，转 escalated'])


def cmd_backoff(root, attempt, seed):
    info = backoff(root, attempt, seed)
    issues = [] if info['retry_allowed'] else [
        'SPAWN_RETRY_EXHAUSTED: attempt=%s 达上限 %s，转 escalated' % (info['attempt'], info['max_attempts'])]
    return _envelope(info['retry_allowed'], info, issues)


def cmd_plan(root, text, attempt, seed):
    kind = classify(text)
    if kind == 'fatal':
        return _envelope(False, {'kind': kind, 'action': 'escalate'},
                         ['SPAWN_FATAL: 非限流/瞬时故障，转 escalated'])
    info = backoff(root, attempt, seed)
    info['kind'] = kind
    info['action'] = 'retry' if info['retry_allowed'] else 'escalate'
    issues = [] if info['retry_allowed'] else [
        'SPAWN_RETRY_EXHAUSTED: attempt=%s 达上限 %s，转 escalated' % (info['attempt'], info['max_attempts'])]
    return _envelope(info['retry_allowed'], info, issues)


def _arg(args, flag, default=None):
    if flag in args:
        i = args.index(flag)
        if i + 1 < len(args):
            return args[i + 1]
    return default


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
    if not args:
        print('用法: prd_retry.py <classify|backoff|plan> [args]', file=sys.stderr)
        return 1
    cmd, rest = args[0], args[1:]
    if cmd == 'classify':
        result = cmd_classify(root, _arg(rest, '--text'))
    elif cmd == 'backoff':
        result = cmd_backoff(root, _arg(rest, '--attempt', '1'), _arg(rest, '--seed'))
    elif cmd == 'plan':
        result = cmd_plan(root, _arg(rest, '--text'), _arg(rest, '--attempt', '1'), _arg(rest, '--seed'))
    else:
        print('未知命令: %s' % cmd, file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
