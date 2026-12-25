#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
verify_lock.py — 多工程并发 MATLAB 验证互斥锁（A 档）

单 MATLAB 引擎（MCP matlab 服务器）同一时刻只能安全执行一个"落地验证"调用：
verify_layout.m（阶段 2）/ audit_model.m（阶段 4）均含 bdclose all 清场、模型名唯一、
共同工作区与 ports.json 竞争——并发调用是伪并发，会互相踩踏。
本脚本提供跨工程互斥锁（纯 stdlib 文件锁）：

  python verify_lock.py acquire [--lock=<path>] [--max-block=<秒>] [--token=<t>]
                                [--holder-pid=<长活持有者 pid>]
  python verify_lock.py release [--lock=<path>] [--token=<t>] [--force]
  python verify_lock.py status  [--lock=<path>]

锁文件默认 <用户主目录>/.claude/tmp/slx_verify.lock——全机唯一（与全机单 MATLAB 引擎对应），
可由 --lock= 覆盖（多引擎/测试场景）。

⚠️ ⚠️ **`pid` 字段不是持有者**（UF-20260914-011 §7.3 订正）：
acquire 是一个**短命**的独立进程（调用方 `subprocess.run(...)` 等它写完就退出），
故锁文件里的 `pid` **在毫秒级内就是死的**——**对它的存活探测毫无信息量，且会导致误抢活锁**。
因此**持有者探活只在调用方通过 `--holder-pid=` 显式声明长活持有者时生效**
（`matlab_lock.py` 即传 runner 自身的 pid）。

陈旧接管规则（UF-20260914-011 §3.1.3 订正版）：
  ① 锁文件声明了 `holder_pid`：**持有者已死 ⇒ 立即接管**（与锁龄无关）；
     **持有者存活 ⇒ 不接管**（不按锁龄强夺——判据⑤「不得无差别清理他方正持有的锁」）；
  ② 未声明 `holder_pid`（历史锁 / docs 的 acquire→release 用法）：**只能按锁龄**
     （> STALE_MIN 分钟 ⇒ 接管）。此路径的 pid 无意义，不予探测。
  ③ **锁文件不可读（损坏）**：mtime > 30s ⇒ **接管**（写入中断的遗留；**既有恢复策略**）。
     ⚠️ 这**不是**判据⑥ 的例外——⑥ 管的是「**锁系统** OSError（如目录不可写）」⇒ **拒绝执行**；
     "损坏的锁文件"方向相反，是**恢复**，且**必须可见**（接管时向 stderr 打警告；原来静默）。
  ④ **同 `holder_pid` 重入**：**须再过一次陈旧判定**才幂等——否则等于**拿调用方自述的 pid 当所有权证明**
     （§7.4.1 回归）。活持有者重入 ⇒ 幂等；声明持有者已死 ⇒ **走接管**。
  ⑤ **硬龄告警**（`LONG_HOLD_MIN`）：声明持有者**存活**且锁龄超阈值 ⇒ 打**稳定文案**的显著告警，
     **不改变"不抢"的行为**。存在的理由：本侧为 ④ 加的"活 ⇒ 永不接管"**拆掉了原有的锁龄兜底**，
     一旦发生 **pid 复用**（被杀持有者的 pid 被无关活进程占用），该锁**永不过期**且下游只会**静默**长等
     ⇒ 本告警把"静默"变成"当场可诊断"。⚠️ **文案须稳定**，否则调用侧的去重失效、每轮刷屏。
  ⑥ **`--holder-pid` 须等于 `os.getppid()`**（**鉴权"声明"本身**）：声明值必须就是**调用方**
     （本脚本是其以 subprocess 拉起的**助手**，故父进程即调用方）；不一致 ⇒ **参数层拒绝 rc=2**
     ⇒ "假声明"**不可能发生**。⚠️ 经中间包装或从 **MSYS/Git Bash** 直调时 `$$` 与 Windows pid
     **不同编号域** ⇒ 会误拒；此时**省略 `--holder-pid`**、走锁龄路径（docs 的既有用法）。

退出码：
  0 = 成功（acquire=已获锁并回显 token；release=已释放；status=空闲）
  3 = 锁文件存在（仅 status；输出行给出 pid/holder/alive）
  4 = acquire 的 --max-block 到期而锁仍被持有（**调用方可据此遥测并续等**；
      不给 --max-block 时维持历史行为：无限阻塞直到获锁）
  2 = 参数非法/无法识别、锁损坏、锁系统异常（fail-closed）
"""
import json
import os
import re
import plan_from_arch_subprocess
import sys
import time

STALE_MIN = 15  # 验证+交付最慢容忍时长；超过即视为遗留陈旧锁
POLL_SEC = 1.0
# 硬龄阈值（UF-20260914-011 待批包 C）：**声明持有者仍存活**但锁龄已超此值 ⇒ 显著告警。
# 它【不改变】"绝不误抢活锁"的行为，只把"静默长等"变成"当场可诊断"。
# 之所以需要它：本侧为 F2 加的"声明持有者存活 ⇒ 永不接管"**拆掉了原有的锁龄兜底**，
# 若被杀 runner 的 pid 恰好被无关活进程复用，该锁会**永不过期**，
# 其他调用方只会静默等到 wait_timeout 才拿到一个归因错误的 BLOCKED。
LONG_HOLD_MIN = 30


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


def _pid_alive(pid):
    """长活持有者存活探测（仅用于显式声明的 `holder_pid`）。

    **探不到一律判为存活**——保守方向 ⇒ 最坏只是"继续等 / 等锁龄阈值"，
    **绝不误抢其它会话正在持有的锁**（判据⑤）。
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return True          # 未声明 / 不可解析 ⇒ 保守判为存活（绝不误抢活锁）
    if pid <= 0:
        # F3（bcm-40 复核）：0 / 负数**不是合法 pid**（POSIX 0=内核/调度器，Windows 0=Idle）。
        # 原为"保守判活" ⇒ `--holder-pid=0` 会造出**永不接管**的锁（复核实测：status 报 alive=yes、
        # 之后 `acquire --max-block=1` 无人持有却 rc=4）。现判为**已死** ⇒
        # 手工造 / 历史遗留的此类锁**自愈可接管**；参数层同时已拒绝写入（见 acquire）。
        return False
    if os.path.isdir('/proc'):                       # Linux
        return os.path.exists('/proc/%d' % pid)
    if os.name == 'nt':                              # Windows：精确按 PID 过滤
        try:
            r = subprocess.run(['tasklist', '/FI', 'PID eq %d' % pid, '/NH'],
                               capture_output=True, text=True, timeout=10,
                               errors='replace')
            return bool(re.search(r'\b%d\b' % pid, r.stdout or ''))
        except (OSError, subprocess.SubprocessError):
            return True
    try:
        os.kill(pid, 0)                              # POSIX
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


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
    hp = info.get('holder_pid')
    if hp is not None:
        # ① 声明的长活持有者已死 ⇒ 立即可接管（与锁龄无关）。
        #    这正是原实现"持有者已死但锁龄 < STALE_MIN 时既不接管也不返回"的根治。
        if not _pid_alive(hp):
            return True
        # ② 持有者活着 ⇒ **不接管**（哪怕锁龄超阈值）。取舍见 UF-20260914-011 下游跟踪项。
        return False
    # 兼容路径：未声明 holder_pid ⇒ 锁内 pid 是短命的 acquire 助手（无信息量），只能按锁龄
    return (time.time() - info.get('ts', 0)) > STALE_MIN * 60


def acquire(path, max_block=None, token=None, holder_pid=None):
    """获锁。返回退出码：0=已获锁；4=max_block 到期仍被持有；2=锁系统异常（fail-closed）。

    max_block=None ⇒ 历史行为（无限阻塞直到获锁，向后兼容
    docs/MULTI-PROJECT-CONCURRENCY-A.md 的文档用法）；
    给定 ⇒ 到期即返回 4，由调用方决定遥测/续等/放弃（matlab_lock.py 依赖此语义）。
    """
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # 已在同一会话中持有：幂等（回显锁内已有 token，保证随后的 release 能对上）
    me = {'pid': os.getpid(), 'ts': time.time()}
    if token:
        me['token'] = token
    if holder_pid:
        try:
            hp = int(holder_pid)
        except (TypeError, ValueError):
            print('[verify_lock] --holder-pid 非法: %r' % holder_pid, file=sys.stderr)
            return 2
        if hp <= 0:
            # F3（bcm-40 复核）：0 / 负数不是合法 pid ⇒ **参数层直接拒绝**（fail-closed），
            # 否则会写出"永不接管"的锁：无人持有却谁都要不到。
            print('[verify_lock] --holder-pid 必须为正整数: %r' % holder_pid, file=sys.stderr)
            return 2
        # ---- A：**鉴权"声明"本身**（UF-20260914-011 待批包 A）----
        # 根因：`holder_pid` 是调用方**自述**的、无法鉴别；而 token 也鉴别不了
        # （"同一进程重入"与"他人冒用同一 pid"都会带新 token，二者同形）。
        # 唯一能鉴别的是"这个 pid 到底是不是调用方"——本脚本是 acquire **助手**，
        # 由调用方以 subprocess 拉起 ⇒ **它的 os.getppid() 就是调用方**（已实测）。
        # ⇒ 声明值必须等于父进程 pid；否则在参数层拒绝 ⇒ "假声明"**不可能发生**。
        # ⚠️ 边界：经中间包装（shell 脚本/计划任务/IDE）或从 MSYS/Git Bash 直调时，
        #    `$$` 与 Windows pid **不同编号域**（实测 bash $$=1553 vs 子进程 getppid()=23448）
        #    ⇒ 会不一致；此时正确做法是**省略 --holder-pid**，走锁龄路径。
        try:
            ppid = os.getppid()
        except Exception:                       # noqa: BLE001 —— 取不到就不鉴权（不误拒）
            ppid = None
        if ppid is not None and hp != ppid:
            print('[verify_lock] --holder-pid=%d 与调用方 pid(%s) 不一致，拒绝。\n'
                  '  说明：声明值必须等于【调用方自身】的 pid。\n'
                  '  经中间包装（shell 脚本/计划任务/IDE）或从 MSYS/Git Bash 直调时，\n'
                  '  两者处于不同 pid 编号域，会不一致 —— 此时请【省略 --holder-pid】，\n'
                  '  改走锁龄路径（docs/MULTI-PROJECT-CONCURRENCY-A.md 的既有用法）。'
                  % (hp, ppid), file=sys.stderr)
            return 2
        me['holder_pid'] = hp
    cur = read_lock(path)
    # ⚠️ UF-20260914-011 §7.4.1（bcm-40 复核 F2 逮住的本侧回归）：
    # 「同 holder ⇒ 幂等」**必须再过一次 is_stale**，否则就是**拿调用方自述的 pid 当所有权证明**。
    # 实测（修前）：A 用**已死**的 --holder-pid 拿到锁，B 用**同一** holder_pid 也 rc=0 并回显 A 的 token
    # ⇒ B 误以为持锁、且第三方仍可合法接管 ⇒ **两路并发**（正是本链要防的事）。
    # 加了 `not is_stale` 后：活持有者重入仍是幂等；**声明持有者已死 ⇒ 落到下面的接管路径**。
    if cur and cur.get('holder_pid') is not None and \
            cur.get('holder_pid') == me.get('holder_pid') and not is_stale(path):
        if cur.get('token'):
            print('token=%s' % cur['token'])
        return 0
    deadline = None if max_block is None else time.time() + max(0.0, max_block)
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                json.dump(me, f)
            if me.get('token'):
                print('token=%s' % me['token'])
            return 0
        except FileExistsError:
            if is_stale(path):
                if read_lock(path) is None:
                    # UF-20260914-011：**接管损坏锁必须可见**（原来静默接管，实测过一次 59s 的完整运行
                    # 却没有任何提示）。策略本身**不变**（不可读且 mtime>30s ⇒ 接管，属既有恢复策略，
                    # 非 fail-closed 判据⑥ 的对象——⑥ 管的是"锁系统 OSError"）。
                    print('[verify_lock] ⚠️ 接管不可读(损坏)的锁文件: %s' % path, file=sys.stderr)
                try:
                    os.remove(path)
                    continue
                except OSError:
                    pass
            else:
                # ---- C：**硬龄告警**（UF-20260914-011 待批包 C）----
                # 声明持有者**仍存活** ⇒ 按设计永不变陈旧（判据⑤"绝不误抢活锁"）。
                # 但本侧为 F2 加的这条规则**拆掉了原有的锁龄兜底**：若被杀 runner 的 pid
                # 恰好被无关活进程复用，该锁会**永不过期**，其他调用方只会**静默**等到
                # wait_timeout 才拿到一个归因错误的 BLOCKED（"队列拥堵"）。
                # ⇒ 此处**不改变"不抢"的行为**，只把"静默"变成"当场可诊断"。
                # ⚠️ 文案必须**稳定**（不含随轮次变化的时间量）——否则调用侧按内容去重会失效、每轮刷屏。
                _info = read_lock(path) or {}
                _hp = _info.get('holder_pid')
                if _hp is not None and (time.time() - _info.get('ts', 0)) > LONG_HOLD_MIN * 60:
                    print('[verify_lock] ⚠️⚠️ 该锁已持有超过 %d 分钟，而声明的持有者(pid=%s)仍存活：'
                          '可能是 **pid 复用**（原持有者已死、其 pid 被无关进程占用），也可能是真长任务。'
                          '**本锁不会被自动接管**；请人工确认后用 release --force 处置。'
                          % (LONG_HOLD_MIN, _hp), file=sys.stderr)
        except OSError as e:
            # UF-20260914-011 §3.1.5：原实现此处**fail-open**（打印"予以放行"后返回成功），
            # 与 matlab_lock.py「绝不静默放行」、_base.md「fail-closed」、
            # CLAUDE.md「禁止无锁裸跑」三处声明相反。现改为 fail-closed。
            print('[verify_lock] 锁系统异常，fail-closed 拒绝执行 MATLAB 落盘调用: %r' % (e,),
                  file=sys.stderr)
            return 2
        if deadline is not None and time.time() >= deadline:
            held = read_lock(path) or {}
            print('busy pid=%s holder_pid=%s（--max-block=%gs 到期，锁仍被持有）'
                  % (held.get('pid'), held.get('holder_pid'), max_block), file=sys.stderr)
            return 4
        time.sleep(POLL_SEC)


def release(path, token=None, force=False):
    """删除锁文件。acquire/release 是两次独立进程调用（pid 不同），故不做 pid 校验。

    token（UF-20260914-011 §1.1 取甲）：锁文件里记录了 token，且调用方**给出** token 时，
    不一致即拒绝释放（--force 可强释）。**不给 token ⇒ 沿用历史行为**（无条件删），
    以兼容 docs/MULTI-PROJECT-CONCURRENCY-A.md 的无 token 用法。

    ⚠️ **token 不是"强保护"**（bcm-40 复核 1b 第四情形）：它只在**调用方主动给 token 时**才校验；
    **省略 `--token=` 即可无条件释放**。⇒ 它是"**给了才校验**"的约束，**不是**"仅持有者可释放"的保证。
    """
    info = read_lock(path)
    if info is None:
        print('[verify_lock] 无锁或锁不可读，无需释放')
        return True
    if (not force) and token and info.get('token') and info['token'] != token:
        print('[verify_lock] token 不匹配，拒绝释放（--force 可强制）', file=sys.stderr)
        return False
    try:
        os.remove(path)
        print('[verify_lock] released')
        return True
    except OSError as e:
        print('[verify_lock] 释放失败：%r' % (e,), file=sys.stderr)
        return False


def status(path):
    """0=空闲；3=锁文件存在；2=锁损坏/异常。

    退出码集合保持 0/3/2 不变（matlab_lock.lock_status 依赖该契约）；
    持有者存活以输出行的 `alive=` 表达，**仅在锁内声明了 holder_pid 时才有意义**：
    未声明时打印 `alive=n/a`——因为锁内的 `pid` 是短命的 acquire 助手，探测它会误导读者
    （UF-20260914-011 §7.3）。
    """
    info = read_lock(path)
    if info is None:
        print('free' if not os.path.exists(path) else 'broken (unreadable)')
        return 0 if not os.path.exists(path) else 2
    hp = info.get('holder_pid')
    alive = ('n/a' if hp is None else ('yes' if _pid_alive(hp) else 'no'))
    print('held pid=%s holder_pid=%s ts=%s (%.1f min 前) alive=%s' %
          (info.get('pid'), hp, info.get('ts'),
           (time.time() - info.get('ts', 0)) / 60, alive))
    return 3


def main():
    argv = sys.argv[1:]
    path = None
    max_block = None
    token = None
    holder_pid = None
    force = False
    known = []
    for a in argv:
        if a.startswith('--lock='):
            path = lock_path(a.split('=', 1)[1])
            known.append(a)
        elif a.startswith('--max-block='):
            raw = a.split('=', 1)[1]
            try:
                max_block = float(raw)
            except ValueError:
                print('[verify_lock] --max-block 非法: %r' % raw, file=sys.stderr)
                return 2
            known.append(a)
        elif a.startswith('--holder-pid='):
            holder_pid = a.split('=', 1)[1]
            known.append(a)
        elif a.startswith('--token='):
            token = a.split('=', 1)[1]
            known.append(a)
        elif a == '--force':
            force = True
            known.append(a)
    # UF-20260914-011 §3.1.1：无法识别的参数**一律拒绝**（原实现静默丢弃 ⇒
    # 调用方传的 --max-block=60 被无声忽略，两边"各自看都正确"）。
    rest = [a for a in argv if a not in known]
    cmd = rest[0] if rest else 'status'
    if len(rest) > 1:
        print('[verify_lock] 无法识别的参数: %s（拒绝猜测语义；见本文件头注）' % rest[1:],
              file=sys.stderr)
        return 2
    if path is None:
        path = lock_path(None)
    if cmd == 'acquire':
        return acquire(path, max_block=max_block, token=token, holder_pid=holder_pid)
    if cmd == 'release':
        return 0 if release(path, token=token, force=force) else 2
    if cmd == 'status':
        return status(path)
    print(__doc__)
    return 2


if __name__ == '__main__':
    sys.exit(main())
