#!/usr/bin/env python3
"""
prd_watchdog.py — PRD 派发看门狗（ISS-004 修复件）

问题（rerun-validation-issues.md ISS-004）：Phase 1 停摆 13+ 分钟无任何检测/补派机制，剩余 5 个
大文件续段批次永不调度，流水线卡在部分完成状态且无告警。修复：**派发登记 + 停摆检测 + 有界补派**——
controller 每次 spawn 前 `register`，worker 收口时 `complete`/`fail`；每轮调度前 `check` 取停摆
清单，对停摆项按 `reap` 有界补派（超过 max_redispatch 转 escalated）。

状态文件（workspace 相对，`.spawn` 为框架规定的仓库内临时目录）：
  project/traceability/spawn/prd/watchdog.json
  {schema, updated_at, workers: {<id>: {id, phase, batch, spawn_ts, deadline_sec,
                                       status, attempt, completed_at, reason}}}
  status ∈ inflight | done | failed | redispatched

`stall_sec`（停摆阈值）与 `max_redispatch`（**总派发次数上限，含首发**：2 = 首发 1 次 +
补派 1 次，第 2 次超时即 escalated）取自 workspace config（prd.watchdog.*），不在本文件写死。

补派预算记在 `batches` 账本里，键 = batch（单发 worker 用 `__single__:<phase>`）：账本随状态
文件持久，不依赖是否还有 worker 记录引用该 batch，也不因 wid 被滑窗复用/改派而丢失。

并发安全：register/complete/fail/reap 的读-改-写由同目录 `project/traceability/spawn/prd/watchdog.lock`
（O_EXCL 互斥，陈旧锁 > 10s 可破除）包裹，写盘为临时文件 + os.replace 原子替换——
无锁 + 非原子写会让并发 register/complete 互相覆盖丢登记、撕裂写把在飞派发记录清零
（即 ISS-004 静默停摆的复现路径）。**读状态损坏不得静默当空**：文件存在但无法解析时
抛 WatchdogReadError 并以 passed=false / issues 显式报出，交调用方按显式语义处理。

用法:
  python3 prd_watchdog.py register --id W1 --phase phase-1-extract [--batch SEG-01]
                                   [--budget-key K] [--deadline-sec N]
    --budget-key = 补派预算谱系键（缺省取 --batch）。重派换新 batch_id 写产物时，
    用本参数传回**原谱系键**，使「换 id 写产物」与「预算不重置」并存。
  python3 prd_watchdog.py complete --id W1
  python3 prd_watchdog.py fail     --id W1 --reason TEXT
  python3 prd_watchdog.py check    [--phase P]
  python3 prd_watchdog.py reap     --id W1
  （全局可选 --workspace-root DIR）
退出码: 0=成功/无停摆, 1=有停摆需补派 / 补派次数耗尽 / 参数错误
"""

import contextlib
import json
import os
import sys
import time
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prd_config  # noqa: E402

WATCH_REL = os.path.join('.spawn', 'prd', 'watchdog.json')
# 互斥锁：同目录旁挂，包裹 register/complete/fail/reap 的读-改-写，均不参与状态内容语义。
LOCK_REL = os.path.join('.spawn', 'prd', 'watchdog.lock')
_LOCK_WAIT_SEC = 3.0
_LOCK_POLL_SEC = 0.02
_LOCK_STALE_SEC = 10.0
_READ_RETRY_SEC = 0.02


class WatchdogReadError(Exception):
    """状态文件存在但损坏 / 读不到：必须 fail-closed，不得静默当空状态。

    静默当空 = 在飞派发记录被当成「无登记」，check 返回无停摆，ISS-004 的停摆盲区原样复现。
    """


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _age_sec(ts):
    try:
        return int((datetime.now() - datetime.strptime(ts, '%Y-%m-%d %H:%M:%S')).total_seconds())
    except (TypeError, ValueError):
        return None


def _path(root):
    return os.path.join(root, WATCH_REL)


def _read(root):
    """读派发状态。

    文件不存在 → 空状态（首次运行，合法）；**存在但损坏 / 非 JSON 对象 / 非 UTF-8 →
    抛 WatchdogReadError**（绝不静默当空）；存在但读不到（Windows 共享冲突等）→ 重试后抛。
    """
    path = _path(root)
    last = None
    for attempt in range(5):
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = json.load(f)
            if not isinstance(data, dict):
                raise WatchdogReadError(
                    'WATCHDOG_CORRUPT: %s 不是 JSON 对象（%r），拒绝按空状态继续' % (path, data))
            if not isinstance(data.setdefault('workers', {}), dict):
                raise WatchdogReadError(
                    'WATCHDOG_CORRUPT: %s 的 workers 字段非对象，拒绝按空状态继续' % path)
            for wid, rec in data['workers'].items():
                if not isinstance(rec, dict):
                    raise WatchdogReadError(
                        'WATCHDOG_CORRUPT: %s 的 workers[%s] 非对象（%r），拒绝继续'
                        % (path, wid, rec))
            return data
        except FileNotFoundError:
            return {'schema': 'yxspec-prd-watchdog/v1', 'updated_at': _now(), 'workers': {}}
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise WatchdogReadError(
                'WATCHDOG_CORRUPT: %s 无法解析（%s），拒绝按空状态继续（否则在飞派发记录被清零、'
                '停摆检测静默失明）；请人工确认后删除该文件重建' % (path, exc))
        except OSError as exc:
            last = exc
            time.sleep(_READ_RETRY_SEC * (attempt + 1))
    raise WatchdogReadError('WATCHDOG_UNREADABLE: %s 存在但读取失败（%s）' % (path, last))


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
    raise OSError('WATCHDOG_WRITE_FAILED: 派发状态落盘失败（%s）' % last)


def _write(root, data):
    """原子落盘：同目录临时文件 + os.replace，避免并发读者读到半写 / 撕裂状态。"""
    path = _path(root)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data['updated_at'] = _now()
    tmp = '%s.tmp-%d' % (path, os.getpid())
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    _atomic_replace(tmp, path)


@contextlib.contextmanager
def _watchdog_lock(root):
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
                raise TimeoutError(
                    'WATCHDOG_LOCK_TIMEOUT: 无法在 %.1fs 内取得 %s（并发争用），请稍后重试'
                    % (_LOCK_WAIT_SEC, path))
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


def _as_int(value, default):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default if default is None else int(default)


def _budget_key(batch, phase, wid):
    """补派预算的账本键。

    有 batch → 用 batch；单发 worker（plan / finalizer）→ `__single__:<phase>:<wid>`
    （**含 wid**：同 phase 的多个单发 worker 各自独立预算，一个停摆不得耗尽另一个的额度）。
    重派时若换了产物 batch_id（避免覆盖），controller 用 `--budget-key` 显式传回**原谱系键**，
    使「换 id 写产物」与「预算不重置」并存。
    """
    batch = (batch or '').strip()
    if batch:
        return batch
    return '__single__:%s:%s' % (phase or '', wid or '')


def _ledger(data):
    led = data.setdefault('batches', {})
    if not isinstance(led, dict):
        raise WatchdogReadError('WATCHDOG_CORRUPT: batches 字段非对象，拒绝按空账本继续')
    for k, v in led.items():
        if not isinstance(v, dict):
            raise WatchdogReadError(
                'WATCHDOG_CORRUPT: batches[%s] 非对象（%r），拒绝继续（防止预算被静默重置）' % (k, v))
    return led


def _attempt_of(data, key, fallback=1):
    led = data.get('batches')
    rec = led.get(key) if isinstance(led, dict) else None
    if isinstance(rec, dict):
        return _as_int(rec.get('attempt'), fallback)
    return _as_int(fallback, 1)


def _cfg(root):
    return prd_config.get('watchdog', workspace_root=root) or {}


def cmd_register(root, wid, phase, batch, deadline_sec, budget_key=None):
    with _watchdog_lock(root):
        data = _read(root)
        cfg = _cfg(root)
        rec = data['workers'].get(wid, {})
        batch = batch or (rec.get('batch') or '')
        phase_v = phase or rec.get('phase', '')
        # 补派预算记在**独立的 batches 账本**里，按「batch 键」计（单发 worker 用
        # `__single__:<phase>` 作键）：账本随状态文件持久，不依赖是否还有 worker 记录引用该
        # batch，也不因 wid 被滑窗复用/改派而丢失（否则同一 batch 可被无限补派）。
        key = (budget_key or '').strip() or _budget_key(batch, phase_v, wid)
        led = _ledger(data)
        seeded = False
        if key not in led:
            # 老状态文件 / 账本丢失：以既有 worker 记录的 attempt 为下界，避免静默放宽预算。
            # 仅在「该记录本就属于同一预算谱系（或无谱系键=legacy）」时继承；wid 换到**别的**
            # batch 时不得把旧 batch 的消耗带过来（否则新 batch 一停摆就误判 exhausted）。
            prev_key = (rec or {}).get('budget_key')
            inherit = rec and (prev_key is None or prev_key == key)
            seed = max(1, _as_int(rec.get('attempt'), 1)) if inherit else 1
            led[key] = {'attempt': seed, 'batch': batch, 'phase': phase_v, 'seeded': True}
            seeded = True
        attempt = _as_int(led[key].get('attempt'), 1)
        rec.update({
            'id': wid, 'phase': phase_v, 'batch': batch, 'budget_key': key,
            'spawn_ts': _now(),
            'deadline_sec': _as_int(deadline_sec, 0) or _as_int(
                cfg.get('stall_sec'), prd_config.DEFAULTS['watchdog']['stall_sec']),
            'status': 'inflight',
            'attempt': attempt,
            'completed_at': '', 'reason': '',
        })
        data['workers'][wid] = rec
        _write(root, data)
        return _envelope(True, {'id': wid, 'attempt': rec['attempt'], 'budget_key': key,
                                'ledger_seeded': seeded, 'spawn_ts': rec['spawn_ts']})


def cmd_complete(root, wid, status, reason):
    with _watchdog_lock(root):
        data = _read(root)
        rec = data['workers'].get(wid)
        if not rec:
            return _envelope(False, {}, ['WATCHDOG_UNKNOWN_WORKER: %s 未登记' % wid])
        rec['status'] = status
        rec['completed_at'] = _now()
        rec['reason'] = reason or ''
        _write(root, data)
        return _envelope(True, {'id': wid, 'status': status})


def cmd_check(root, phase):
    data = _read(root)
    cfg = _cfg(root)
    _d = prd_config.DEFAULTS['watchdog']
    stall_sec = _as_int(cfg.get('stall_sec'), _d['stall_sec'])
    max_redispatch = max(1, _as_int(cfg.get('max_redispatch'), _d['max_redispatch']))
    _ledger(data)   # 账本损坏即抛（fail-closed），不静默按空账本继续
    inflight, stalled, done, failed = [], [], [], []
    for wid, rec in sorted(data['workers'].items()):
        if phase and rec.get('phase') != phase:
            continue
        st = rec.get('status')
        if st == 'done':
            done.append(wid)
        elif st == 'failed':
            failed.append(wid)
        elif st in ('inflight', 'redispatched'):
            age = _age_sec(rec.get('spawn_ts'))
            limit = _as_int(rec.get('deadline_sec'), 0) or stall_sec
            key = rec.get('budget_key') or _budget_key(rec.get('batch'), rec.get('phase'), wid)
            attempt = _attempt_of(data, key, rec.get('attempt', 1))
            item = {'id': wid, 'batch': rec.get('batch'), 'age_sec': age,
                    'deadline_sec': limit, 'attempt': attempt, 'budget_key': key}
            if age is not None and age > limit:
                item['exhausted'] = attempt >= max_redispatch
                stalled.append(item)
            else:
                inflight.append(item)
    redispatch = [s['id'] for s in stalled if not s.get('exhausted')]
    exhausted = [s['id'] for s in stalled if s.get('exhausted')]
    stats = {'inflight': inflight, 'stalled': stalled, 'done': done, 'failed': failed,
             'redispatch': redispatch, 'exhausted': exhausted,
             'stall_sec': stall_sec, 'max_redispatch': max_redispatch}
    issues = []
    if redispatch:
        issues.append('WATCHDOG_STALLED: %d 个派发超时需补派: %s' % (len(redispatch), redispatch))
    if exhausted:
        issues.append('WATCHDOG_EXHAUSTED: %d 个派发补派次数耗尽，转 escalated: %s'
                      % (len(exhausted), exhausted))
    return _envelope(not stalled, stats, issues)


def cmd_reap(root, wid):
    with _watchdog_lock(root):
        data = _read(root)
        cfg = _cfg(root)
        _d = prd_config.DEFAULTS['watchdog']
        max_redispatch = max(1, _as_int(cfg.get('max_redispatch'), _d['max_redispatch']))
        rec = data['workers'].get(wid)
        if not rec:
            return _envelope(False, {}, ['WATCHDOG_UNKNOWN_WORKER: %s 未登记' % wid])
        key = rec.get('budget_key') or _budget_key(rec.get('batch'), rec.get('phase'), wid)
        led = _ledger(data)
        attempt = _attempt_of(data, key, rec.get('attempt', 1))
        if attempt >= max_redispatch:
            return _envelope(False, {'id': wid, 'batch': rec.get('batch'), 'budget_key': key,
                                     'attempt': attempt, 'max_redispatch': max_redispatch},
                             ['WATCHDOG_EXHAUSTED: %s 总派发次数 %s 已达上限 max_redispatch=%s'
                              '（即最多补派 %s 次），转 escalated'
                              % (key, attempt, max_redispatch, max_redispatch - 1)])
        led[key] = {'attempt': attempt + 1, 'batch': rec.get('batch') or '',
                    'phase': rec.get('phase') or ''}
        rec['status'] = 'redispatched'
        rec['spawn_ts'] = _now()
        rec['attempt'] = attempt + 1
        _write(root, data)
        return _envelope(True, {'id': wid, 'attempt': rec['attempt'], 'spawn_ts': rec['spawn_ts']})


def _arg(args, flag, default=None):
    if flag in args:
        i = args.index(flag)
        if i + 1 < len(args):
            return args[i + 1]
    return default


def _strip_global(argv):
    root, out, i = os.getcwd(), [], 0
    while i < len(argv):
        if argv[i] == '--workspace-root' and i + 1 < len(argv):
            root = argv[i + 1]
            i += 2
            continue
        out.append(argv[i])
        i += 1
    return root, out


def main():
    root, args = _strip_global(sys.argv[1:])
    if not args:
        print('用法: prd_watchdog.py <register|complete|fail|check|reap> [args]', file=sys.stderr)
        return 1
    cmd, rest = args[0], args[1:]

    try:
        if cmd == 'register':
            wid = _arg(rest, '--id')
            if not wid:
                print('register 需要 --id <worker>', file=sys.stderr)
                return 1
            result = cmd_register(root, wid, _arg(rest, '--phase'), _arg(rest, '--batch'),
                                  _arg(rest, '--deadline-sec'), _arg(rest, '--budget-key'))
        elif cmd == 'complete':
            result = cmd_complete(root, _arg(rest, '--id'), 'done', None)
        elif cmd == 'fail':
            result = cmd_complete(root, _arg(rest, '--id'), 'failed', _arg(rest, '--reason'))
        elif cmd == 'check':
            result = cmd_check(root, _arg(rest, '--phase'))
        elif cmd == 'reap':
            result = cmd_reap(root, _arg(rest, '--id'))
        else:
            print('未知命令: %s' % cmd, file=sys.stderr)
            return 1
    except (WatchdogReadError, TimeoutError, OSError) as exc:
        # 状态损坏 / 不可读 / 取锁超时：fail-closed 并显式报出，绝不静默当空状态。
        result = _envelope(False, {}, [str(exc)])
    except Exception as exc:  # noqa: BLE001
        # 兜底：任何未预期异常都必须出信封（否则 stdout 为空，controller 拿到「无输出」）
        result = _envelope(False, {},
                           ['WATCHDOG_INTERNAL: %s: %s' % (type(exc).__name__, exc)])

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
