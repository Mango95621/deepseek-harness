#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""coding_batch.py — SWE.4 编码批次目录序号生成器（单一事实源）。

每次完整 plan→do→verify→verify-pc 闭环 = 一个 coding-{YYYYMMDD}-{NNN}/ 批次目录。
本模块负责序号分配（扫子目录取 max+1）+ 当前批次定位（读 INDEX frontmatter）。

子命令：
  next-seq      --root .               扫 coding-{date}-{seq}/ 取 max+1，返回新批次 token（JSON）
  current-batch --root .               扫 coding-{date}-{seq}/ 取最新批次 token（纯文本，F' §4.4 指针消除）

设计（v4.1 §3 不硬编码原则）：
  - 正则 ^coding-(\d{8})-(\d{3})$ 数字锚定，不误匹配 coding-plan/do/verify 等字母目录
  - file_lock 防并发序号分配（复用 helpers.file_lock，跨平台）
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# scripts 目录入 sys.path，对齐 plan_io.py:60-62 的 helpers import 模式
_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from helpers.file_lock import file_lock  # noqa: E402

BATCH_RE = re.compile(r'^coding-(\d{8})-(\d{3})$')
TASKS_REL = Path('project') / 'tasks'
SEQ_LOCK_REL = TASKS_REL / '.coding_batch.seq.lock'


def _today() -> str:
    return datetime.now().strftime('%Y%m%d')


def next_seq(repo_root: Path) -> dict:
    """扫 repo_root/project/tasks/coding-{date}-{seq}/ 子目录取最大序号 +1。

    Returns: {'batch': 'YYYYMMDD-NNN', 'date': 'YYYYMMDD', 'seq': N}
    """
    tasks = Path(repo_root) / TASKS_REL
    max_seq = 0
    if tasks.is_dir():
        for d in tasks.iterdir():
            if not d.is_dir():
                continue
            m = BATCH_RE.match(d.name)
            if m:
                seq = int(m.group(2))
                if seq > max_seq:
                    max_seq = seq
    new_seq = max_seq + 1
    return {'batch': f'{_today()}-{new_seq:03d}', 'date': _today(), 'seq': new_seq}


def current_batch(repo_root: Path) -> str:
    """扫 coding-{YYYYMMDD}-{NNN}/ 取最新批次 token（max seq；F' §4.4 指针消除）。

    复用 next_seq 的扫描语义；seq 全局唯一递增（next_seq 跨天取 max+1），
    故 max seq 唯一对应一个批次目录。无批次返回空串（调用方判定）。
    """
    tasks = Path(repo_root) / TASKS_REL
    max_seq = 0
    max_date = ''
    if tasks.is_dir():
        for d in tasks.iterdir():
            if not d.is_dir():
                continue
            m = BATCH_RE.match(d.name)
            if m:
                seq = int(m.group(2))
                if seq > max_seq:
                    max_seq = seq
                    max_date = m.group(1)
    if max_seq == 0:
        return ''
    return f'{max_date}-{max_seq:03d}'


def cmd_next_seq(args):
    repo_root = Path(args.root).resolve()
    lock_path = repo_root / SEQ_LOCK_REL
    with file_lock(lock_path):
        result = next_seq(repo_root)
    print(json.dumps(result, ensure_ascii=False))


def cmd_current_batch(args):
    val = current_batch(Path(args.root))
    print(val)


# --------------------------------------------------------------------------
# verify-pc 运行目录（每次运行独立时间戳目录）
#
# 动因：`verify-pc/` 平铺布局下，同一批次的每轮验证都会覆盖上一轮的
# manifest / suite / 报告，无法并存两轮证据。改为**每次运行一个
# `verify-pc/<YYYYMMDD-HHMMSS>/`**，历史轮次自然保留。
#
# 与批次同款策略（F' §4.4 指针消除）：**不写指针文件**，`current-run-dir`
# 扫目录取字典序最大者（run_id 以时间开头，字典序即时间序）。
# --------------------------------------------------------------------------
RUN_DIR_RE = re.compile(r'^\d{8}-\d{6}(?:-\d+)?$')
VERIFY_PC_REL = Path('verify-pc')
LEGACY_VERIFY_PC_REL = Path('project') / 'tasks' / 'coding-verify-pc'


def verify_pc_root(repo_root: Path) -> Path:
    """verify-pc 产物根：随批次 `$BDIR/verify-pc`，无批次回退 legacy。"""
    batch = current_batch(repo_root)
    if batch:
        return Path(repo_root) / TASKS_REL / f'coding-{batch}' / VERIFY_PC_REL
    return Path(repo_root) / LEGACY_VERIFY_PC_REL


def current_run_dir(repo_root: Path) -> str:
    """扫 `verify-pc/<run_id>/` 取最新运行目录名；无则返回空串。

    「最新」= 字典序最大（run_id 形如 `20260915-110530`，字典序 == 时间序）。
    `verify-pc/` 下的非运行目录（declarative-evidence / report / defect-* /
    .spawn）由 RUN_DIR_RE 排除，不会被误当运行目录。
    """
    root = verify_pc_root(repo_root)
    best = ''
    if root.is_dir():
        for d in root.iterdir():
            if d.is_dir() and RUN_DIR_RE.match(d.name) and d.name > best:
                best = d.name
    return best


def new_run_dir(repo_root: Path) -> str:
    """新建 `verify-pc/<现在>/` 并返回其名（同一秒内重入则追加 -2/-3…）。"""
    root = verify_pc_root(repo_root)
    with file_lock(root / '.run_dir.lock'):
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
        name, n = stamp, 1
        while (root / name).exists():
            n += 1
            name = f'{stamp}-{n}'
        (root / name).mkdir(parents=True, exist_ok=True)
    return name


def cmd_new_run_dir(args):
    print(new_run_dir(Path(args.root)))


def cmd_current_run_dir(args):
    print(current_run_dir(Path(args.root)))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='SWE.4 编码批次序号生成器')
    sub = ap.add_subparsers(dest='cmd', required=True)
    p1 = sub.add_parser('next-seq', help='扫 coding-{date}-{seq}/ 取 max+1')
    p1.add_argument('--root', default='.')
    p1.set_defaults(func=cmd_next_seq)
    p2 = sub.add_parser('current-batch', help='扫 coding-{date}-{seq}/ 取最新批次 token')
    p2.add_argument('--root', default='.')
    p2.set_defaults(func=cmd_current_batch)
    p3 = sub.add_parser('new-run-dir',
                        help='新建 verify-pc/<YYYYMMDD-HHMMSS>/ 并返回其名')
    p3.add_argument('--root', default='.')
    p3.set_defaults(func=cmd_new_run_dir)
    p4 = sub.add_parser('current-run-dir',
                        help='扫 verify-pc/<run_id>/ 取最新运行目录名（无则空串）')
    p4.add_argument('--root', default='.')
    p4.set_defaults(func=cmd_current_run_dir)
    args = ap.parse_args(argv)
    args.func(args)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
