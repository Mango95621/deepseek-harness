#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""init_index.py — 步骤 5 初始化编码计划总索引（swe-coding-plan-prepare 独占）

包裹共享 plan_io.py（init-index / write-index-row）+ step4_blocked 占位行补建，
消除命令内 inline Python④。

两种分支（防御性守门，INDEX 已存在则跳过 init）：
  - INDEX 不存在（首次）：plan_io init-index + 对每个 confirmed 模块 write-index-row(status=planned)
    + 对 step4_blocked 模块补建 status=blocked 占位行
  - INDEX 已存在（断点续传）：跳过 init；对 step4_blocked 模块用 transition.py 标 blocked 留痕

模块元数据（module_name / module_type / module_action / arch_anchor_line）
取自 .arch_modules.json（步骤 2 产物，权威模块清单）。
{nnn} = module_id 三位数字（MOD-004 → 004）。

用法:
    python3 init_index.py \
        --index-file project/tasks/coding-plan/coding-plan-index.md \
        --arch-modules project/tasks/coding-plan/.arch_modules.json \
        --spawn-dir project/tasks/coding-plan/.spawn \
        --modules-file project/tasks/coding-plan/.spawn/confirmed_modules.txt \
        --spec-id 2026-001 \
        --arch-file project/specs/sw-arch/sw-arch-2026-001.md \
        --srs-file project/specs/sw-srs/sw-srs-2026-001.md \
        --project-path project/source/app_src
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

# [yxspec 副本] 本脚本位于 stage 的策略 cell scripts/ops/ 下；
# plan_io 副本随本 cell scripts/ops/ 自包含（与本脚本同目录，源码树与 dist 同构）。
# TRANSITION（coding-state-transition）随包 vendored（LD-037 自包含：与本脚本同目录），
# 可用环境变量 YXSPEC_TRANSITION_SCRIPT 覆盖；旧默认 .claude/skills/coding-state-transition/ 已不存在。
_HERE = Path(__file__).resolve()
PLAN_IO = _HERE.parent / 'plan_io.py'
TRANSITION = Path(os.environ.get(
    'YXSPEC_TRANSITION_SCRIPT',
    str(Path(__file__).resolve().parent / 'transition.py')))


def _nnn(module_id: str) -> str:
    """MOD-004 → 004（取数字部分，三位）"""
    digits = ''.join(ch for ch in module_id if ch.isdigit())
    return digits.zfill(3) if digits else module_id


def _load_module_meta(arch_modules_path: Path):
    """module_id → {module_name, module_type, module_action, arch_anchor_line}"""
    data = json.loads(arch_modules_path.read_text(encoding='utf-8'))
    meta = {}
    for m in data.get('modules', []):
        meta[m['module_id']] = {
            'module_name': m.get('module_name', ''),
            'module_type': m.get('module_type', 'mixed'),
            'module_action': m.get('module_action', 'new'),
            'arch_anchor_line': m.get('arch_anchor_line', ''),
        }
    return meta


def _load_blocked(spawn_dir: Path):
    p = spawn_dir / 'step4_blocked.json'
    if not p.is_file():
        return []
    try:
        return json.loads(p.read_text(encoding='utf-8'))
    except Exception:  # noqa: BLE001
        return []


def main() -> int:
    ap = argparse.ArgumentParser(description='初始化编码计划总索引（含 blocked 占位行补建）')
    ap.add_argument('--index-file', required=True)
    ap.add_argument('--arch-modules', required=True)
    ap.add_argument('--spawn-dir', required=True)
    grp = ap.add_mutually_exclusive_group(required=True)
    grp.add_argument('--modules', help='空格分隔 module_id 列表')
    grp.add_argument('--modules-file', help='每行一个 module_id 的清单文件')
    ap.add_argument('--spec-id', required=True)
    ap.add_argument('--arch-file', required=True)
    ap.add_argument('--srs-file', required=True)
    ap.add_argument('--project-path', required=True)
    ap.add_argument('--batch-dir', default=None,
                    help='批次 plan 目录（如 project/tasks/coding-20260729-001/plan）；'
                         'plan_file 据此拼接。不传则兜底顶层 project/tasks/coding-plan')
    args = ap.parse_args()

    index_file = Path(args.index_file)
    arch_modules = Path(args.arch_modules)
    spawn_dir = Path(args.spawn_dir)
    spec_id = args.spec_id

    if args.modules:
        confirmed = args.modules.split()
    else:
        confirmed = [l.strip() for l in Path(args.modules_file).read_text(encoding='utf-8').splitlines()
                     if l.strip()]
    meta = _load_module_meta(arch_modules)
    blocked_items = _load_blocked(spawn_dir)

    py = sys.executable

    if index_file.is_file():
        # 断点续传：跳过 init；step4_blocked 此时 INDEX 已存在，用 transition 标 blocked 留痕
        print(f'[skip] INDEX 已存在: {index_file}，跳过 init-index/write-index-row', file=sys.stderr)
        for item in blocked_items:
            mid = item.get('module_id', '')
            reason = item.get('reason', '')
            if not mid:
                continue
            subprocess.run([py, str(TRANSITION), '--module', mid, '--to', 'blocked',
                            '--extra-field', f'notes={reason}', '--no-time-stamp'], check=False)
        return 0

    # 首次初始化
    subprocess.run([py, str(PLAN_IO), 'init-index', str(index_file),
                    '--spec-id', spec_id, '--arch-file', args.arch_file,
                    '--srs-file', args.srs_file, '--project-path', args.project_path,
                    '--pretty'], check=True)

    # 对每个 confirmed 模块追加占位行（planned）；blocked 模块不在 confirmed 中（步骤 4 已剔除）
    for mid in confirmed:
        mt = meta.get(mid, {})
        module_name = mt.get('module_name', mid)
        module_type = mt.get('module_type', 'mixed')
        action = mt.get('module_action', 'new')
        line = mt.get('arch_anchor_line', '')
        arch_anchor = f'sw-arch-{spec_id}.md L{line} {mid}' if line else f'sw-arch-{spec_id}.md {mid}'
        plan_prefix = args.batch_dir.rstrip('/') if args.batch_dir else 'project/tasks/coding-plan'
        plan_file = f'{plan_prefix}/coding-plan-mod-{_nnn(mid)}.md'
        subprocess.run([py, str(PLAN_IO), 'write-index-row', str(index_file), mid,
                        '--field', f'module_name={module_name}',
                        '--field', f'type={module_type}',
                        '--field', f'baseline_action_arch={action}',
                        '--field', f'baseline_action_actual={action}',
                        '--field', f'arch_anchor={arch_anchor}',
                        '--field', f'plan_file={plan_file}',
                        '--field', 'status=planned'], check=True)

    # 为 step4_blocked 模块补建 status=blocked 占位行（留痕；首次跑才存在此文件）。
    # blocked 模块已在步骤 4 由 check_params_schema.py 从 confirmed 剔除，此处不冲突。
    for item in blocked_items:
        mid = item.get('module_id', '')
        reason = item.get('reason', '')
        if not mid:
            continue
        subprocess.run([py, str(PLAN_IO), 'write-index-row', str(index_file), mid,
                        '--field', 'status=blocked', '--field', f'notes={reason}'], check=False)

    print(json.dumps({'index_file': str(index_file), 'init': 'created',
                      'planned_rows': len(confirmed), 'blocked_rows': len(blocked_items)},
                     ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
