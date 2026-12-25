#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""parse_confirmed_modules.py — 步骤 3 模块范围解析（swe-coding-plan-prepare 独占）

把用户输入的范围表达式解析为 confirmed_modules 清单。

用法:
    python3 parse_confirmed_modules.py \
        --arch-modules project/tasks/coding-plan/.arch_modules.json \
        --scope all|new|evolve|"1,3,5" \
        [--out project/tasks/coding-plan/.spawn/confirmed_modules.txt]

输出: stdout 打印空格分隔的 module_id 列表；--out 时同步落盘（每行一个 ID）。
"""

import argparse
import json
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


def parse_scope(modules, scope: str):
    ui = (scope or 'all').strip().lower()
    if ui in ('', 'all'):
        return [m['module_id'] for m in modules]
    if ui == 'evolve':
        return [m['module_id'] for m in modules if m.get('module_action') == 'evolve']
    if ui == 'new':
        return [m['module_id'] for m in modules if m.get('module_action') == 'new']
    # 序号列表（1 起始）
    indices = [int(x.strip()) - 1 for x in ui.split(',') if x.strip().isdigit()]
    return [modules[i]['module_id'] for i in indices if 0 <= i < len(modules)]


def main() -> int:
    parser = argparse.ArgumentParser(description='解析编码计划模块范围 → confirmed_modules')
    parser.add_argument('--arch-modules', required=True,
                        help='.arch_modules.json 路径（scan_arch.py list-modules 产物）')
    parser.add_argument('--scope', default='all',
                        help='all | new | evolve | 逗号分隔序号列表（默认 all）')
    parser.add_argument('--out', help='可选：结果落盘路径（每行一个 module_id）')
    args = parser.parse_args()

    src = Path(args.arch_modules)
    if not src.is_file():
        print(f'[error] arch_modules 文件不存在: {src}', file=sys.stderr)
        return 1
    try:
        modules = json.loads(src.read_text(encoding='utf-8'))['modules']
    except Exception as e:  # noqa: BLE001
        print(f'[error] arch_modules 解析失败: {e}', file=sys.stderr)
        return 1

    ids = parse_scope(modules, args.scope)
    if not ids:
        print(f'[error] 范围 "{args.scope}" 未匹配任何模块', file=sys.stderr)
        return 1

    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        # newline='\n' 强制 LF：避免 Windows 下 write_text 默认 newline=None 把 \n 翻译为 \r\n，
        # 导致下游 bash `for mid in $(cat ...)` 读出的 module_id 带尾随 \r，contract-slice 查 registry 失败。
        out.write_text('\n'.join(ids) + '\n', encoding='utf-8', newline='\n')

    print(' '.join(ids))
    return 0


if __name__ == '__main__':
    sys.exit(main())
