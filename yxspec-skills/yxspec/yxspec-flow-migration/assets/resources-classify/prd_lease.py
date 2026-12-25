#!/usr/bin/env python3
"""
prd_lease.py — PRD workspace 锁（presence-based，无令牌）

语义：同一 workspace 同一时刻只允许一个 PRD 会话在跑。锁文件**存在即占用，不存在即空闲**。
锁只是一枚存在性标记，不是令牌：文件里的 label / host / pid / acquired_at 仅用于展示与人工
裁决，任何调用方都不凭它取得「我仍持有锁」的判定权——没有持有权令牌、没有世代号、没有 TTL、
没有心跳、没有自动过期。

接管（takeover）走人工裁决：锁被占用时 acquire 一律 rc=1 并报出持有者信息；由用户确认旧会话
已退出后，再带 --takeover 重跑一次覆写锁，issues 里留下原 label / acquired_at 的痕迹。本脚本
不做任何自动接管。

锁文件（workspace 相对，`.spawn` 为框架规定的仓库内临时目录）：
  project/traceability/spawn/prd/lease.json
  {schema, label, host, pid, acquired_at}

用法:
  python3 prd_lease.py acquire [--label TEXT] [--takeover] [--workspace-root DIR]
  python3 prd_lease.py status  [--workspace-root DIR]
  python3 prd_lease.py release [--workspace-root DIR]
退出码: 0=取得锁 / 无锁 / 释放成功; 1=锁被他人持有或参数错误

健壮性（与令牌无关的既有资产，全部保留）：
  * acquire / release 的读-改-写由同目录 `project/traceability/spawn/prd/lease.lock`（O_EXCL 互斥，陈旧锁
    > 10s 可破除）包裹，故并发 acquire 恰好一个成功、其余报 LEASE_HELD；
  * 写盘为同目录临时文件 + os.replace 原子替换（Windows 上目标被占用时重试）；
  * 锁文件存在但读不到 → fail-closed 报 LEASE_UNREADABLE；存在但不是合法 JSON 对象 →
    fail-closed 报 LEASE_CORRUPT，两者都按「已占用」处理（acquire 带 --takeover 才覆写）；
  * main 的 catch-all：任何未预期异常都落结构化信封 {passed, stats, issues, auto_fixed}，
    stdout 始终有内容，绝不裸栈。
"""

import contextlib
import json
import os
import socket
import sys
import time
from datetime import datetime

LEASE_REL = os.path.join('.spawn', 'prd', 'lease.json')
# 互斥锁：同目录旁挂，只用于包裹读-改-写，不参与锁内容语义。
LOCK_REL = os.path.join('.spawn', 'prd', 'lease.lock')
_LOCK_WAIT_SEC = 3.0
_LOCK_POLL_SEC = 0.02
_LOCK_STALE_SEC = 10.0
_READ_RETRY_SEC = 0.02


class LeaseStateError(Exception):
    """锁文件存在但不可用（损坏 / 读不到）：fail-closed，一律按「已占用」处理。

    把这种情况当成「无锁」会让并发会话互相覆写；把瞬时共享冲突当成「无锁」会让 status
    误报空闲。故两种情形都收敛到本异常，由调用方决定是否人工 --takeover 覆写。
    """

    def __init__(self, code, message):
        super().__init__('%s: %s' % (code, message))
        self.code = code


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _age_sec(ts):
    try:
        return int((datetime.now() - datetime.strptime(ts, '%Y-%m-%d %H:%M:%S')).total_seconds())
    except (TypeError, ValueError):
        return None


def _lock_path(root):
    return os.path.join(root, LEASE_REL)


def _default_label():
    """缺省 label：<host>:<pid>:<时间戳>。仅供展示与人工裁决，不承载持有权判定。"""
    return '%s:%d:%s' % (socket.gethostname(), os.getpid(), _now())


def _read_lock(root):
    """读锁文件。不存在 → None；存在但读不到 → LeaseStateError(LEASE_UNREADABLE)；
    存在但不是合法 JSON 对象 → LeaseStateError(LEASE_CORRUPT)。
    """
    path = _lock_path(root)
    last = None
    for attempt in range(5):
        try:
            with open(path, 'r', encoding='utf-8') as f:
                raw = f.read()
        except FileNotFoundError:
            return None
        except UnicodeDecodeError as exc:
            raise LeaseStateError('LEASE_CORRUPT', '锁文件存在但不是 UTF-8 文本（%s）；'
                                                   '按「已占用」处理' % exc)
        except OSError as exc:
            last = exc
            time.sleep(_READ_RETRY_SEC * (attempt + 1))
            continue
        try:
            obj = json.loads(raw)
        except ValueError as exc:
            raise LeaseStateError('LEASE_CORRUPT', '锁文件存在但不是合法 JSON（%s）；'
                                                   '按「已占用」处理' % exc)
        if not isinstance(obj, dict):
            raise LeaseStateError('LEASE_CORRUPT', '锁文件内容不是 JSON 对象（%r）；'
                                                   '按「已占用」处理' % (obj,))
        return obj
    raise LeaseStateError('LEASE_UNREADABLE', '锁文件存在但读取失败（%s）；按「已占用」处理' % last)


def _atomic_replace(tmp, path):
    """Windows 上目标被其它进程打开时 os.replace 抛 PermissionError；重试后仍失败则上抛。"""
    last = None
    for attempt in range(6):
        try:
            os.replace(tmp, path)
            return
        except PermissionError as exc:
            last = exc
            time.sleep(_READ_RETRY_SEC * (attempt + 1))
        except OSError as exc:
            last = exc
            break
    try:
        os.remove(tmp)
    except OSError:
        pass
    raise OSError('LEASE_WRITE_FAILED: 锁文件落盘失败（%s）' % last)


def _write_lock(root, lock):
    """原子落盘：同目录临时文件 + os.replace，避免并发读者读到 0 字节截断态。"""
    path = _lock_path(root)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = '%s.tmp-%d' % (path, os.getpid())
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(lock, f, ensure_ascii=False, indent=2)
    _atomic_replace(tmp, path)


@contextlib.contextmanager
def _lease_lock(root):
    """O_EXCL 互斥锁包裹整段读-改-写；陈旧锁（> _LOCK_STALE_SEC）可破除。"""
    path = os.path.join(root, LOCK_REL)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    deadline = time.time() + _LOCK_WAIT_SEC
    fd = None
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(path) > _LOCK_STALE_SEC:
                    os.remove(path)
                    continue
            except OSError:
                pass
            if time.time() >= deadline:
                raise TimeoutError('LOCK_TIMEOUT')
            time.sleep(_LOCK_POLL_SEC)
    try:
        yield
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.remove(path)
        except OSError:
            pass


def _envelope(passed, stats=None, issues=None):
    return {'passed': passed, 'stats': stats or {}, 'issues': issues or [], 'auto_fixed': []}


def _describe(root, lock):
    """把锁内容规约成对外报告形状；lock=None 表示无锁。"""
    info = {
        'exists': lock is not None,
        'label': None,
        'host': None,
        'pid': None,
        'acquired_at': None,
        'age_sec': None,
        'corrupt': False,
        'lock_file': _lock_path(root),
    }
    if lock is None:
        return info
    info.update({
        'label': lock.get('label'),
        'host': lock.get('host'),
        'pid': lock.get('pid'),
        'acquired_at': lock.get('acquired_at'),
        'age_sec': _age_sec(lock.get('acquired_at')),
    })
    return info


def _acquire_locked(root, label, takeover):
    try:
        current = _read_lock(root)
    except LeaseStateError as exc:
        if not takeover:
            # fail-closed：损坏 / 读不到都按「已占用」处理，交人工裁决
            info = _describe(root, {})
            info['corrupt'] = True
            return _envelope(False, info, [
                str(exc), '确认无并发会话后，用 acquire --takeover 覆写锁（或 release 清除）'])
        current, corrupt_note = None, str(exc)
    else:
        corrupt_note = None

    if current is not None and not takeover:
        info = _describe(root, current)
        return _envelope(False, info, [
            'LEASE_HELD: workspace 锁已被占用（label=%s host=%s pid=%s acquired_at=%s age=%ss）；'
            '请等待其释放，或由用户确认旧会话已退出后加 --takeover 接管。'
            % (info['label'], info['host'], info['pid'], info['acquired_at'], info['age_sec'])])

    issues = []
    if corrupt_note:
        issues.append(corrupt_note)
    if current is not None and takeover:
        prev = _describe(root, current)
        issues.append('LEASE_TAKEOVER: 覆写既有锁（原 label=%s host=%s pid=%s acquired_at=%s age=%ss）'
                      % (prev['label'], prev['host'], prev['pid'], prev['acquired_at'], prev['age_sec']))
    new_lock = {
        'schema': 'yxspec-prd-lease/v1',
        'label': label or _default_label(),
        'host': socket.gethostname(),
        'pid': os.getpid(),
        'acquired_at': _now(),
    }
    _write_lock(root, new_lock)
    return _envelope(True, _describe(root, new_lock), issues)


def cmd_acquire(root, label, takeover):
    try:
        with _lease_lock(root):
            return _acquire_locked(root, label, takeover)
    except TimeoutError:
        return _envelope(False, {'lock': os.path.join(root, LOCK_REL)},
                         ['LEASE_LOCK_TIMEOUT: 无法在 %.1fs 内取得互斥锁（并发争用），'
                          '请稍后重试' % _LOCK_WAIT_SEC])
    except (LeaseStateError, OSError) as exc:
        return _envelope(False, {'lock': os.path.join(root, LOCK_REL)}, [str(exc)])


def cmd_status(root):
    """报告当前锁状态，rc 恒为 0；损坏态以 issues + corrupt 字段显式可见。"""
    try:
        current = _read_lock(root)
    except LeaseStateError as exc:
        info = _describe(root, {})
        info['corrupt'] = True
        return _envelope(True, info, [str(exc)])
    return _envelope(True, _describe(root, current))


def _release_locked(root):
    path = _lock_path(root)
    issues = []
    try:
        current = _read_lock(root)
    except LeaseStateError as exc:
        current = None
        issues.append(str(exc))
    removed = False
    if os.path.exists(path):
        try:
            os.remove(path)
            removed = True
        except FileNotFoundError:
            removed = False
        except OSError as exc:
            return _envelope(False, {'lock_file': path, 'removed': False},
                             ['LEASE_RELEASE_FAILED: 删除锁文件失败（%s）' % exc])
    return _envelope(True, {'lock_file': path, 'removed': removed,
                            'released_label': (current or {}).get('label')}, issues)


def cmd_release(root):
    """删除锁文件，幂等：无锁时同样 rc=0。"""
    try:
        with _lease_lock(root):
            return _release_locked(root)
    except TimeoutError:
        return _envelope(False, {'lock': os.path.join(root, LOCK_REL)},
                         ['LEASE_LOCK_TIMEOUT: 无法在 %.1fs 内取得互斥锁（并发争用），'
                          '请稍后重试' % _LOCK_WAIT_SEC])
    except (LeaseStateError, OSError) as exc:
        return _envelope(False, {'lock': os.path.join(root, LOCK_REL)}, [str(exc)])


def _arg(args, flag, default=None):
    if flag in args:
        i = args.index(flag)
        if i + 1 < len(args):
            return args[i + 1]
    return default


def _split_equals(argv):
    """把 `--flag=value` 归一为 `--flag` `value`。

    否则等号形态会被 `_arg` / `_strip_global` 整体当成未知 token 静默忽略
    （实测 `--label=X` 在他人持锁时仍 rc=0 放行、`--workspace-root=DIR` 把锁写进 cwd）。
    """
    out = []
    for tok in argv:
        if tok.startswith('--') and '=' in tok:
            flag, value = tok.split('=', 1)
            out.extend([flag, value])
        else:
            out.append(tok)
    return out


def _strip_global(argv):
    root, out, i = os.getcwd(), [], 0
    argv = _split_equals(argv)
    while i < len(argv):
        if argv[i] == '--workspace-root' and i + 1 < len(argv):
            root = argv[i + 1]
            i += 2
            continue
        out.append(argv[i])
        i += 1
    return root, out


def _check_flags(rest, with_value=(), bare=()):
    """校验参数：不支持的 flag 或悬空的取值都报错并返回提示，正常返回 None。

    显式报错而非静默忽略：旧形态的令牌类参数传进来时立刻可见（rc=1），不会在锁为空闲时
    静默取得锁、让调用方误以为旧的令牌机制仍在生效。
    """
    i = 0
    while i < len(rest):
        tok = rest[i]
        if not tok.startswith('--'):
            return '无法识别的参数: %s' % tok
        if tok in with_value:
            if i + 1 >= len(rest) or rest[i + 1].startswith('--'):
                return '%s 需要一个值' % tok
            i += 2
            continue
        if tok in bare:
            i += 1
            continue
        return '不支持的参数: %s' % tok
    return None


def main():
    root, args = _strip_global(sys.argv[1:])
    if not args:
        print('用法: prd_lease.py <acquire|status|release> [args]', file=sys.stderr)
        return 1
    cmd, rest = args[0], args[1:]
    try:
        if cmd == 'acquire':
            bad = _check_flags(rest, with_value=('--label',), bare=('--takeover',))
            if bad:
                print('acquire: %s' % bad, file=sys.stderr)
                return 1
            result = cmd_acquire(root, _arg(rest, '--label'), '--takeover' in rest)
        elif cmd == 'status':
            bad = _check_flags(rest)
            if bad:
                print('status: %s' % bad, file=sys.stderr)
                return 1
            result = cmd_status(root)
        elif cmd == 'release':
            bad = _check_flags(rest)
            if bad:
                print('release: %s' % bad, file=sys.stderr)
                return 1
            result = cmd_release(root)
        else:
            print('未知命令: %s，支持: acquire / status / release' % cmd, file=sys.stderr)
            return 1
    except Exception as exc:   # catch-all：未预期异常也落结构化信封，绝不裸栈
        result = _envelope(False, {'command': cmd},
                           ['LEASE_INTERNAL_ERROR: %s: %s' % (type(exc).__name__, exc)])
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
