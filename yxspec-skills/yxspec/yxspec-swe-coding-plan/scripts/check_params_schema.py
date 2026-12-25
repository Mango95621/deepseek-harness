#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_params_schema.py — 步骤 4 params 切片校验门禁（swe-coding-plan-prepare 独占）

对 confirmed_modules 逐个校验 project/traceability/spawn/{module_id}.params.json：
  - 存在性（contract-slice 是否成功落盘）
  - 9 字段 schema（8 必填 key + protocol_doc_candidates key 必须存在，值可空）

零阻塞语义：失败模块写入 step4_blocked.json（由 init_index.py 补建 blocked 占位行），
存活模块打印到 stdout 继续后续流程；全部失败才 exit 1（无可用输入 → 门槛失败停止）。

用法:
    python3 check_params_schema.py \
        --spawn-dir project/tasks/coding-plan/.spawn \
        --modules-file project/tasks/coding-plan/.spawn/confirmed_modules.txt
    # 或 --modules "MOD-004 MOD-005"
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

# 8 必填 key（值可空，与 params-schema.md 对齐）+ 1 optional（key 必须存在）
REQUIRED_KEYS = [
    'module_id', 'swrs_primary_ids', 'dependency_contract',
    'cross_module_api_contract', 'msgbus_contract', 'dsc_contract',
    'shared_type_contract', 'id_contract',
]
OPTIONAL_KEYS = ['protocol_doc_candidates']


def check_one(spawn_dir: Path, module_id: str):
    params_file = spawn_dir / f'{module_id}.params.json'
    if not params_file.is_file():
        return False, 'params 文件缺失（contract-slice 生成失败）'
    try:
        d = json.loads(params_file.read_text(encoding='utf-8'))
    except Exception as e:  # noqa: BLE001
        return False, f'params JSON 解析失败: {e}'
    missing = [k for k in REQUIRED_KEYS if k not in d]
    missing += [f'{k}(key 缺失)' for k in OPTIONAL_KEYS if k not in d]
    if missing:
        return False, 'schema 缺失字段: ' + ','.join(missing)
    return True, ''


def main() -> int:
    parser = argparse.ArgumentParser(description='params 切片存在性 + 9 字段 schema 校验')
    parser.add_argument('--spawn-dir', required=True, help='.spawn 目录路径')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--modules', help='空格分隔的 module_id 列表')
    group.add_argument('--modules-file', help='每行一个 module_id 的清单文件')
    parser.add_argument('--blocked-out', default=None,
                        help='失败清单落盘路径（默认 <spawn-dir>/step4_blocked.json）')
    parser.add_argument('--confirmed-out', default=None,
                        help='存活模块回写路径（默认回写 --modules-file，剔除 blocked 后覆盖）')
    args = parser.parse_args()

    spawn_dir = Path(args.spawn_dir)
    if args.modules:
        modules = args.modules.split()
    else:
        modules = [l.strip() for l in Path(args.modules_file).read_text(encoding='utf-8').splitlines()
                   if l.strip()]

    ok_modules, blocked = [], []
    for mid in modules:
        ok, reason = check_one(spawn_dir, mid)
        if ok:
            ok_modules.append(mid)
        else:
            blocked.append({'module_id': mid,
                            'reason': f'params 生成/schema 失败（contract-slice）: {reason}，待 UF 闭环'})

    blocked_out = Path(args.blocked_out) if args.blocked_out else spawn_dir / 'step4_blocked.json'
    if blocked:
        blocked_out.parent.mkdir(parents=True, exist_ok=True)
        blocked_out.write_text(json.dumps(blocked, ensure_ascii=False, indent=2), encoding='utf-8')
        for b in blocked:
            print(f"[warn] {b['module_id']}: {b['reason']}", file=sys.stderr)

    # 回写存活模块（剔除 blocked）到 confirmed 清单——SKILL 步骤 4 契约：
    # 步骤 5 init_index.py 据此建 planned 行，blocked 模块不进 confirmed。
    confirmed_out = None
    if ok_modules:
        confirmed_out = Path(args.confirmed_out) if args.confirmed_out else (
            Path(args.modules_file) if args.modules_file else None)
        if confirmed_out:
            confirmed_out.parent.mkdir(parents=True, exist_ok=True)
            confirmed_out.write_text('\n'.join(ok_modules) + '\n', encoding='utf-8')

    summary = {'ok': ok_modules, 'blocked': [b['module_id'] for b in blocked],
               'blocked_file': str(blocked_out) if blocked else None,
               'confirmed_updated': str(confirmed_out) if confirmed_out else None}
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if not ok_modules:
        print('[错误] 全部模块 params 生成/schema 失败，无可用输入。'
              '请检查 sw-contract-registry 与 contract-slice，必要时重跑 /yxspec:swe-arch-if。',
              file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
