#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""collect_check.py — 步骤 8 收口校验三合一（swe-coding-plan-spawn 独占）

单入口三种模式（--check）：

  --check watchdog  : 查 worker_timeouts.jsonl 取 start_ts，按 module_type 分档判定是否超时
  --check schema    : decision.json 7 字段 schema 校验（步骤 8 成功分支闸门）
  --check category  : 从 decision.json 取 failure_reason.category（步骤 8 失败分支 UF 分类）

退出码：watchdog/schema 输出 JSON 到 stdout，超时/不合法时 exit 1（编排器据 exit 走分支）；
        category 输出 category 字符串到 stdout，exit 0。

用法:
    python3 collect_check.py --check watchdog --module-id MOD-004 \
        --spawn-dir project/tasks/coding-plan/.spawn
    python3 collect_check.py --check schema \
        --decision-file project/tasks/coding-plan/.spawn/MOD-004.decision.json
    python3 collect_check.py --check category \
        --decision-file project/tasks/coding-plan/.spawn/MOD-004.decision.json
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

WATCHDOG_DEFAULTS = {'plain_logic': 600, 'pp_user': 600, 'mixed': 1500, 'protocol': 2400}
DECISION_REQUIRED = ['module_id', 'baseline_action_actual', 'protocol_related',
                     'protocol_docs', 'swrs_coimpl', 'business_tasks', 'unresolved']
FAILURE_CATEGORIES = {'upstream_contract_missing', 'protocol_unresolved',
                      'api_whitelist_drift', 'local_error'}


def _check_watchdog(spawn_dir: Path, module_id: str,
                    timeouts_file: Path | None = None) -> int:
    now_ts = int(time.time())
    # 若 decision.json 已落盘，worker 已完成 → watchdog 不判 timeout。watchdog 仅兜底
    # "无响应 worker"（decision.json 未落盘）；通知驱动下 worker 完成即收口，此时再按
    # 纯时间判 timeout 会误杀已完成的长时 worker（如 module_type 误标 plain_logic 致
    # 阈值 600s 不足、mixed 模块实际用时 >600s 的合法完成）。
    decision_file = spawn_dir / f'{module_id}.decision.json'
    if decision_file.is_file():
        print(json.dumps({'module_id': module_id, 'timeout': False,
                          'reason': 'decision.json landed (worker completed, watchdog deferred)',
                          'now_ts': now_ts}, ensure_ascii=False, indent=2))
        return 0
    start_ts = 0
    # [yxspec 副本] 运行态打点迁 project/traceability/（invocations_root），由 --timeouts-file 传入；
    # 缺省回落 <spawn-dir>/worker_timeouts.jsonl（旧仓布局兼容）。
    timeouts_path = timeouts_file or (spawn_dir / 'worker_timeouts.jsonl')
    if timeouts_path.is_file():
        try:
            rows = [json.loads(l) for l in timeouts_path.read_text(encoding='utf-8').splitlines() if l.strip()]
            matches = [r for r in rows if r.get('module_id') == module_id]
            if matches:
                start_ts = int(matches[-1].get('start_ts', 0))
        except Exception:  # noqa: BLE001
            start_ts = 0

    params_file = spawn_dir / f'{module_id}.params.json'
    mt = 'mixed'
    if params_file.is_file():
        try:
            mt = json.loads(params_file.read_text(encoding='utf-8')).get('module_type', 'mixed')
        except Exception:  # noqa: BLE001
            mt = 'mixed'

    override = dict(item.split('=') for item in os.environ.get('YXSPEC_PLAN_WATCHDOG_OVERRIDE', '').split(',')
                    if '=' in item)
    threshold = int(override.get(mt, WATCHDOG_DEFAULTS.get(mt, 1500)))

    elapsed = now_ts - start_ts if start_ts > 0 else 0
    timeout = start_ts > 0 and elapsed > threshold
    print(json.dumps({'module_id': module_id, 'timeout': timeout, 'threshold': threshold,
                      'elapsed': elapsed, 'start_ts': start_ts, 'now_ts': now_ts},
                     ensure_ascii=False, indent=2))
    return 1 if timeout else 0


def _check_schema(decision_file: Path) -> int:
    d = json.loads(decision_file.read_text(encoding='utf-8'))
    missing = [k for k in DECISION_REQUIRED if k not in d]
    if missing:
        print(json.dumps({'valid': False, 'missing': missing,
                          'file': str(decision_file)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps({'valid': True, 'module_id': d.get('module_id')}, ensure_ascii=False, indent=2))
    return 0


def _check_category(decision_file: Path) -> int:
    d = json.loads(decision_file.read_text(encoding='utf-8'))
    fr = d.get('failure_reason') or {}
    category = fr.get('category', 'local_error')
    if category not in FAILURE_CATEGORIES:
        category = 'local_error'
    print(category)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description='收口校验三合一（watchdog / decision schema / failure category）')
    ap.add_argument('--check', required=True, choices=['watchdog', 'schema', 'category'])
    ap.add_argument('--module-id', help='watchdog 模式：模块 ID')
    ap.add_argument('--spawn-dir', help='watchdog 模式：.spawn 目录')
    ap.add_argument('--decision-file', help='schema/category 模式：decision.json 路径')
    ap.add_argument('--timeouts-file', default=None,
                    help='watchdog 模式：start_ts 打点文件（v5：project/traceability 运行态；缺省 <spawn-dir>/worker_timeouts.jsonl）')
    args = ap.parse_args()

    if args.check == 'watchdog':
        if not args.module_id or not args.spawn_dir:
            print('[error] watchdog 模式需要 --module-id 与 --spawn-dir', file=sys.stderr)
            return 2
        return _check_watchdog(Path(args.spawn_dir), args.module_id,
                               Path(args.timeouts_file) if args.timeouts_file else None)
    if not args.decision_file:
        print('[error] schema/category 模式需要 --decision-file', file=sys.stderr)
        return 2
    df = Path(args.decision_file)
    if not df.is_file():
        print(f'[error] decision_file 不存在: {df}', file=sys.stderr)
        return 2
    if args.check == 'schema':
        return _check_schema(df)
    return _check_category(df)


if __name__ == '__main__':
    sys.exit(main())
