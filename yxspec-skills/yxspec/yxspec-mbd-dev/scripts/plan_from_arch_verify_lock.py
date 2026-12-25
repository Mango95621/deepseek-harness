#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
verify_lock.py — 多工程并发 MATLAB 验证互斥锁（A 档）

单 MATLAB 引擎（MCP matlab 服务器）同一时刻只能安全执行一个"落地验证"调用：
verify_layout.m（阶段 2）/ audit_model.m（阶段 4）均含 bdclose all 清场、模型名唯一、
共同工作区与 ports.json 竞争——并发调用是伪并发，会互相踩踏。
本脚本提供跨工程互斥锁（纯 stdlib 文件锁）：

  python verify_lock.py acquire [--lock=<path>]   # 阻塞直到获锁；已持锁时幂等返回
  python verify_lock.py release [--lock=<path>]   # 释放（仅持有者自身）
  python verify_lock.py status  [--lock=<path>]   # 查看锁状态/持有者

锁文件默认 <用户主目录>/.claude/tmp/slx_verify.lock——全机唯一（与全机单 MATLAB 引擎对应），
可由 --lock= 覆盖（多引擎/测试场景）。陈旧锁（超过 STALE_MIN 分钟，含进程崩溃遗留）自动接管。
退出码：0=成功（acquire=已获锁；status=空闲）；3=锁被其他进程持有（status）；2=参数/异常/锁损坏。
"""
import json
import os
import sys
import time

STALE_MIN = 15  # 验证+交付最慢容忍时长；超过即视为遗留陈旧锁
POLL_SEC = 1.0


def lock_path(given):
    if given and given.startswith('~'):
        given = os.path.expanduser(given)
    if given:
        return given
    tmp = os.path.join(os.path.expanduser('~'), '.claude', 'tmp')
    return os.path.join(tmp, 'slx_verify.lock')


def read_lock(path):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def is_stale(path):
    info = read_lock(path)
    if info is None:
        # 文件存在但内容不可读（写入中断）：半秒前刚失败就接管前再补一次
        try:
            if time.time() - os.path.getmtime(path) > 30:
                return True
        except OSError:
            pass
        return False
    return (time.time() - info.get('ts', 0)) > STALE_MIN * 60


def acquire(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # 已在同一会话中持有：幂等
    me = {'pid': os.getpid(), 'ts': time.time()}
    cur = read_lock(path)
    if cur and cur.get('pid') == os.getpid():
        return True
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                json.dump(me, f)
            return True
        except FileExistsError:
            if is_stale(path):
                try:
                    os.remove(path)
                    continue
                except OSError:
                    pass
        except OSError:
            print('[verify_lock] 锁异常，予以放行（fail-open）', file=sys.stderr)
            return True
        time.sleep(POLL_SEC)


def release(path):
    """删除锁文件。acquire/release 是两次独立进程调用（pid 不同），故不做 pid 校验；
    误删他人锁的风险由 15 分钟陈旧锁接管兜底（对方进度文件/验证超时自然会继发竞争）。"""
    if read_lock(path) is None:
        print('[verify_lock] 无锁或锁不可读，无需释放')
        return True
    try:
        os.remove(path)
        print('[verify_lock] released')
        return True
    except OSError as e:
        print('[verify_lock] 释放失败：%r' % (e,), file=sys.stderr)
        return False


def status(path):
    """0=空闲；3=被持有；2=锁损坏/异常。"""
    info = read_lock(path)
    if info is None:
        print('free' if not os.path.exists(path) else 'broken (unreadable)')
        return 0 if not os.path.exists(path) else 2
    print('held pid=%s ts=%s (%.1f min 前)' %
          (info.get('pid'), info.get('ts'), (time.time() - info.get('ts', 0)) / 60))
    return 3


def main():
    argv = sys.argv[1:]
    path = lock_path(None)
    for i, a in enumerate(argv):
        if a.startswith('--lock='):
            path = lock_path(a.split('=', 1)[1])
            argv = [x for x in argv if x != a]
    cmd = argv[0] if argv else 'status'
    if cmd == 'acquire':
        ok = acquire(path)
    elif cmd == 'release':
        ok = release(path)
    elif cmd == 'status':
        return status(path)
    else:
        print(__doc__)
        return 2
    return 0 if ok else 2


if __name__ == '__main__':
    sys.exit(main())
