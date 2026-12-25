#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""resolution_group.py — 步骤 12c 人工模式分组（swe-coding-plan-resolve 独占）

仅 --interactive 人工模式展示用（自动模式不消费）。读 resolution_pending.json，
按 (module_id, 主题类别) 分组，批量组（count≥2）优先展示。

用法:
    python3 resolution_group.py \
        --pending-file project/tasks/coding-plan/.spawn/resolution_pending.json \
        --out project/tasks/coding-plan/.spawn/resolution_grouped.json
"""

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


def main() -> int:
    ap = argparse.ArgumentParser(description='人工模式：blocking unresolved 按模块+主题分组')
    ap.add_argument('--pending-file', required=True, help='resolution_pending.json')
    ap.add_argument('--out', required=True, help='resolution_grouped.json 落盘路径')
    args = ap.parse_args()

    pending_path = Path(args.pending_file)
    if not pending_path.is_file():
        print(f'[error] pending 文件不存在: {pending_path}', file=sys.stderr)
        return 1
    items = json.loads(pending_path.read_text(encoding='utf-8'))

    groups = defaultdict(list)
    for item in items:
        mid = item.get('module_id', '')
        topic = item.get('topic', '')
        # 取冒号前的主题类别作分组键；无冒号取 topic 前30字符
        category = topic.split(':')[0].strip() if ':' in topic else topic[:30]
        groups[(mid, category)].append(item)

    result = []
    for (mid, category), group_items in groups.items():
        result.append({'module_id': mid, 'category': category,
                       'count': len(group_items), 'items': group_items})

    # 批量组（count ≥ 2）优先展示
    result.sort(key=lambda g: (-g['count'], g['module_id']))

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding='utf-8')
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
