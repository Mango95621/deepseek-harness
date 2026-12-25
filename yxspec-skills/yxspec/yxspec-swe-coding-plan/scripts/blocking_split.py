#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""blocking_split.py — 步骤 12b blocking 自动分流（swe-coding-plan-resolve 独占）

经步骤 11（auto_resolve 处理 advisory）后，pending 中剩 blocking 与 blocking_for_TASK-*。
按 proposed_default 分流（不读 stdin、不等用户，零阻塞默认模式）：
  - 有 default 且非 blocking_for_TASK-* → accept_default（decided_by=auto）
  - blocking_for_TASK-* 一律保留为 no_default（强制人工拍板，proposed_default 仅参考）
  - 无 default → no_default（落 resolution_auto_result.json 供 UF 候选）

调用共享 resolution_dialog.py apply-decision（原位引用，不复制）。

用法:
    python3 blocking_split.py \
        --pending-file project/tasks/coding-plan/.spawn/resolution_pending.json \
        --out project/tasks/coding-plan/.spawn/resolution_auto_result.json \
        --plan-dir project/tasks/coding-plan/
"""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# [yxspec 副本] resolution_dialog（coding-resolution-interact）随包 vendored（LD-037 自包含：
# 与本脚本同目录），可用环境变量 YXSPEC_RESOLUTION_DIALOG 覆盖；旧默认宿主路径已不存在。
RESOLUTION_DIALOG = Path(os.environ.get(
    'YXSPEC_RESOLUTION_DIALOG',
    str(Path(__file__).resolve().parent / 'resolution_dialog.py')))


def main() -> int:
    ap = argparse.ArgumentParser(description='blocking unresolved 按 default 自动分流')
    ap.add_argument('--pending-file', required=True,
                    help='resolution_dialog.py scan-pending --json 产物（blocking 列表）')
    ap.add_argument('--out', required=True, help='结果落盘路径（resolution_auto_result.json）')
    ap.add_argument('--plan-dir', default='project/tasks/coding-plan/',
                    help='plan 文件目录（apply-decision --plan-dir，msgbus 自动修复定位用）')
    args = ap.parse_args()

    pending_path = Path(args.pending_file)
    if not pending_path.is_file():
        print(f'[error] pending 文件不存在: {pending_path}', file=sys.stderr)
        return 1
    items = json.loads(pending_path.read_text(encoding='utf-8'))

    auto_applied, no_default = [], []
    for it in items:
        sev = (it.get('severity', '') or '')
        has_default = bool((it.get('proposed_default', '') or '').strip())
        is_bft = sev.startswith('blocking_for_TASK')
        if has_default and not is_bft:
            auto_applied.append(it)
        else:
            no_default.append(it)

    # 宿主脚本缺失且确有待自动决议项 → 停步。
    # 此前 check=False 静默吞错，输出仍把这些项列进 auto_applied，产出
    # 「声称 auto_applied 但实际未落盘」的假产物（下游据此认为决议已闭环）。
    if auto_applied and not Path(RESOLUTION_DIALOG).is_file():
        print(f'[error] 宿主脚本缺失: {RESOLUTION_DIALOG}'
              f'（宿主技能库 coding-resolution-interact 未部署，可用环境变量 '
              f'YXSPEC_RESOLUTION_DIALOG 覆盖）——{len(auto_applied)} 条待自动决议无法落盘，'
              f'拒绝产出假 auto_applied；停步等待宿主依赖就绪。', file=sys.stderr)
        return 2

    py = sys.executable
    applied, apply_failed = [], []
    for it in auto_applied:
        r = subprocess.run([py, str(RESOLUTION_DIALOG), 'apply-decision',
                            '--plan-file', it.get('plan_file', ''),
                            '--u-id', it.get('u_id', ''),
                            '--decision-type', 'accept_default', '--decided-by', 'auto',
                            '--module-id', it.get('module_id', ''),
                            '--plan-dir', args.plan_dir], check=False)
        if r.returncode != 0:
            apply_failed.append({'module_id': it.get('module_id'), 'u_id': it.get('u_id'),
                                 'rc': r.returncode})
        else:
            applied.append(it)

    result = {
        # 语义收紧：列在此处的项 = **确实落盘成功**的项（原为「意图应用」的项）
        'auto_applied': [{'module_id': i.get('module_id'), 'u_id': i.get('u_id')} for i in applied],
        'apply_failed': apply_failed,
        'no_default': [{'module_id': i.get('module_id'), 'u_id': i.get('u_id'),
                        'topic': i.get('topic', ''),
                        'source_anchors': i.get('source_anchors', []),
                        'related_modules': i.get('related_modules', [])} for i in no_default],
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'[auto] accept_default 落盘 {len(applied)} 条；失败 {len(apply_failed)} 条；'
          f'无 default 保留 {len(no_default)} 条')
    return 1 if apply_failed else 0


if __name__ == '__main__':
    sys.exit(main())
