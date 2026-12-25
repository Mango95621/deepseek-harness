#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/coding_batch.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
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


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='SWE.4 编码批次序号生成器')
    sub = ap.add_subparsers(dest='cmd', required=True)
    p1 = sub.add_parser('next-seq', help='扫 coding-{date}-{seq}/ 取 max+1')
    p1.add_argument('--root', default='.')
    p1.set_defaults(func=cmd_next_seq)
    p2 = sub.add_parser('current-batch', help='扫 coding-{date}-{seq}/ 取最新批次 token')
    p2.add_argument('--root', default='.')
    p2.set_defaults(func=cmd_current_batch)
    args = ap.parse_args(argv)
    args.func(args)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
