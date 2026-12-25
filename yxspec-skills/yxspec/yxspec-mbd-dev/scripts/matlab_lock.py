#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""matlab_lock.py — MBD 工具链 MATLAB 落盘调用互斥包装（2026-08-27 C 方案·跨技能共享）

单 MATLAB 引擎同一时刻只能安全执行一个落盘调用（bdclose all 清场 / 模型名会话唯一 /
工作区共享 / ports.json 竞争）——此前仅 slx-layout-optimizer 的 verify_layout/audit 走
verify_lock.py，主链 MIL(run_mil_batch)/preflight(matlab_preflight)/ModelAdvisor 校核
均未纳管。本模块把同一把锁以最小侵入接入任意 MATLAB runner：

    from matlab_lock import matlab_locked
    with matlab_locked("run_mil_batch MOD-007") as lk:
        ... subprocess.run([matlab_exe, "-batch", ...]) ...

语义与 scripts/slx-layout-optimizer/scripts/verify_lock.py 同源同库（默认
~/.claude/tmp/slx_verify.lock 全机唯一；--lock 可覆盖）：
  - 建档时间戳 = 建档成功时刻（非排队起点）
  - 陈旧接管（UF-20260914-011 §3.1.3 **订正版**已落地）= 本模块经 `--holder-pid=<本进程 pid>`
    把**长活持有者**显式声明给锁（见 acquire）；此后 **持有者已死 ⇒ 立即接管**（与锁龄无关）、
    **持有者存活 ⇒ 不接管**。⚠️ **必须显式声明**：acquire 助手是短命进程，锁文件里的 `pid`
    在毫秒级内即失效 ⇒ 对**它**做探活毫无信息量，且会误抢活锁（§7.3）；
    未声明 `holder_pid` 的历史锁只能按锁龄接管。**探不到一律判为存活**（绝不误抢活锁）。
  - fail-closed（UF-20260914-011 §3.1.5 已落地：verify_lock 的 OSError 原为 fail-open
    「予以放行」，与本节声明相反；现改为非成功码拒绝 → 本层抛 LockUnavailable，绝不静默放行）
  - token 归属释放；上下文退出自动 release --token，异常路径同样先 release

CLI 自检：
  python matlab_lock.py status | probe
"""
from __future__ import annotations

import atexit
import contextlib
import json
import os
import plan_from_arch_subprocess
import sys
import time
import uuid
from pathlib import Path

# verify_lock.py 位于 skill scripts/；本文件随 yxspec-mbd-dev 包分发于 <pkg>/scripts/ —— 定位：
# 包内源（LD-037 首选）→ <pkg>/scripts/stages/slx-layout-optimizer/scripts/verify_lock.py；
# 旧框架布局回退 → <根>/.claude/skills/slx-layout-optimizer/scripts/verify_lock.py。
# 行为契约与 verify_lock.py 头注一致；找不到时 fail-closed（可经 VERIFY_LOCK 显式指定）。
_SKILL_LOCK_CANDIDATES = [
    Path(__file__).resolve().parents[0] / "stages" / "slx-layout-optimizer" / "scripts" / "verify_lock.py",
    Path(__file__).resolve().parents[2] / ".claude" / "skills" / "slx-layout-optimizer" / "scripts" / "verify_lock.py",
    Path(__file__).resolve().parents[1] / ".claude" / "skills" / "slx-layout-optimizer" / "scripts" / "verify_lock.py",
]
DEFAULT_LOCK = os.path.join(os.path.expanduser("~"), ".claude", "tmp", "slx_verify.lock")
STALE_MIN = 15
POLL_SEC = 1.0
ERR_RETRY = 5


class LockUnavailable(RuntimeError):
    """fail-closed：无法确认获得锁（编排层应中止而非照跑）。"""


def _lock_script() -> Path | None:
    env = os.environ.get("VERIFY_LOCK", "").strip()
    if env and Path(env).is_file():
        return Path(env)
    for p in _SKILL_LOCK_CANDIDATES:
        if p.is_file():
            return p
    return None


def lock_status(lock: str | None = None) -> int:
    """0=空闲 3=被持有 2=损坏（与 verify_lock.py status 一致）。"""
    script = _lock_script()
    path = lock or DEFAULT_LOCK
    if script:
        r = subprocess.run([sys.executable, str(script), "status", f"--lock={path}"],
                           capture_output=True, text=True)
        return r.returncode
    return _fallback_status(path)


def acquire(lock: str | None = None, wait_timeout: int = 3600,
            label: str = "") -> str:
    """阻塞获锁直至成功；返回 token。wait_timeout 秒仍未获 → LockUnavailable。
    实现：每轮以 `--max-block=min(60, 剩余预算/2, 15)` 短程调用 verify_lock
    （有界阻塞，2026-08-27 C 方案——原生无限阻塞会让包装层遥测/总超时失效），
    到期由 verify_lock 返回 rc=4 再轮询；排队遥测：每轮打一行 [matlab_lock] waiting …
    （label/已等时长），供编排层观测。

    ⚠️ UF-20260914-011 订正：此前本注释写「每轮以 --max-block=60」，**两处与实况不符**——
    (a) `verify_lock.py` 当时**根本没有解析该参数**（只剥 `--lock=`，其余静默丢弃）
        ⇒ **上界根本不存在**，rc=4 也永不返回，本函数的续等/遥测分支与 wait_timeout
        **全为死码**；(b) 本函数实际传入的 block 上限是 **15**（见下方 `min(...)`）。
    两处均已随该 UF 一并修复。"""

    script = _lock_script()
    path = lock or DEFAULT_LOCK
    deadline = time.time() + wait_timeout
    waited = 0
    # 去重缓存（B①：rc==4 的**锁侧**告警按内容去重）。⚠️ 必须在**循环外**初始化——
    # 放在循环内会每轮清空，去重失效、变成刷屏。
    last_lock_warn = ""
    # UF-20260914-011 §1.1（甲）：**本模块自己铸 token** 并随 acquire 落进锁文件，
    # 使 release 成为「仅持有者可释放」——此前锁文件里根本没有 token，
    # `.claude/agents/slx-layout-optimizer.md` 所写的「acquire 回显 token / release --token=」
    # 在主链上从未真正生效（装饰性字段）。
    token = uuid.uuid4().hex[:16]
    if script is None:
        raise LockUnavailable(
            f"verify_lock.py 不可定位（VERIFY_LOCK={os.environ.get('VERIFY_LOCK','')}）："
            "fail-closed 拒绝无锁执行 MATLAB 落盘调用")
    while True:
        # 单轮有界阻塞 = min(60, 剩余预算/2, 15)——保证遥测节奏与总超时响应
        remain = deadline - time.time()
        block = min(60.0, max(1.0, remain / 2), 15.0)
        cmd = [sys.executable, str(script), "acquire", f"--lock={path}",
               f"--max-block={block:.0f}", f"--holder-pid={os.getpid()}",
               f"--token={token}"]
        try:
            r = subprocess.run(cmd, capture_output=True, text=True,
                               timeout=block + 10)   # max-block + 进程开销余量
        except subprocess.TimeoutExpired:
            # UF-20260914-011 §0.2：原实现让 TimeoutExpired **原样穿透**本函数
            # （acquire 体内无 try），而 matlab_locked 的 acquire(...) 又在 try 之外、
            # atexit 兜底因 token 尚空而空操作 ⇒ 该异常与 **MATLAB 自身的超时是同一个类**
            # ⇒ run_mil_batch 的 `except subprocess.TimeoutExpired` 原理上无法分辨，
            # 把「取锁挂住」记成「MATLAB 超时」并覆盖日志（在盘实物见该 UF §7.2.1：
            # 25s 的运行被记成「MATLAB 超时(900s)」）。此处转成语义明确的锁异常，
            # 使 run_mil_batch 早已写好的 `except LockUnavailable` 真正可达。
            raise LockUnavailable(
                f"取锁调用未在 {block + 10:.0f}s 内返回（verify_lock acquire 无响应）"
                f" label={label!r} lock={path}")
        if r.returncode == 0:
            # UF-20260914-011 §7.5.2（规则 C4 的首个实例）：**获锁成功不等于没有话要说**。
            # verify_lock 成功路径上唯一的 stderr 输出是「接管不可读(损坏)的锁文件」警告；
            # 原实现 `capture_output=True` 且 rc==0 时只从 stdout 取 token ⇒ **该警告在主消费
            # 路径上从未可见**（只有 CLI 直调能看到）⇒ 那条"可见性"修复被自己架空。
            # 现把非空 stderr 原样转发，使警告到达 runner/编排层。
            if (r.stderr or "").strip():
                # B（cosmetic，bcm-40 建议）：加**归属前缀**——转发的原文带 `[verify_lock]`
                # 前缀，在 runner 输出里没有归属标记，读者得猜这句话是谁说的。
                sys.stderr.write("[matlab_lock] 转述: "
                                 + r.stderr.strip().replace("\n", " ") + "\n")
                sys.stderr.flush()
            got = ""
            for line in (r.stdout or "").splitlines():
                if "token=" in line:
                    got = line.split("token=", 1)[1].strip()
                    break
            # 回显优先（幂等重入时锁内是上一次的 token）；否则用本模块自己铸的那一个
            return got or token
        if r.returncode == 4:   # max-block 到期，锁仍被持有 → 遥测+继续等
            # UF-20260914-011 待批包 B①（bcm-40 落地前提醒的洞）：**rc==4 这条分支原先不转发
            # stderr**，而"硬龄告警（声明持有者存活 + 锁龄超阈值）"**恰好只可能出现在这条路上**
            # ⇒ 那条告警会打给空气。三条分支里只有它漏了（rc==0 已修、其它码本来就带）。
            # ⚠️ **按内容去重**：每轮都转发会刷屏（wait_timeout/每轮 ≈ 240 行）。
            #    锁侧硬龄告警的文案是**稳定的**（不含随轮次变化的时间量）⇒ 去重可收敛为"首见一次"。
            _warn = (r.stderr or "").strip()
            if _warn and _warn != last_lock_warn:
                sys.stderr.write("[matlab_lock] 转述: " + _warn.replace("\n", " ") + "\n")
                sys.stderr.flush()
                last_lock_warn = _warn
            waited = time.time() - (deadline - wait_timeout)
            print(f"[matlab_lock] waiting {waited}s label={label!r} lock={path}",
                  file=sys.stderr)
            if time.time() > deadline:
                # UF-20260914-011 待批包 B②③：原文案是**单因断言**（"持有者存活长任务或队列拥堵"），
                # 而"声明持有者存活 + 锁龄异常长"这一因（**可能 pid 复用**）根本不在里面
                # ⇒ 又是一次归因错位。现改为**带锁侧最后警告的两因表述**，
                # 并把警告**带进异常文案** ⇒ 使其进入 runner 写的 BLOCKED 证据，而不只是控制台。
                raise LockUnavailable(
                    f"acquire 超时（>{wait_timeout}s）label={label!r}；"
                    f"锁侧最后警告：{last_lock_warn or '（无）'}。"
                    f"两种可能：① 持有者确为**存活的长任务**（等待或降级）；"
                    f"② 锁龄异常长而声明持有者仍存活（**可能 pid 复用**）"
                    f"⇒ 此时应人工确认后用 verify_lock.py release --force 处置")
            continue
        # 2=fail-closed 锁系统异常；其余异常码同样不裸奔
        raise LockUnavailable(
            f"verify_lock acquire 失败 rc={r.returncode} label={label!r}: "
            f"{(r.stderr or '').strip()[:200]}")


def release(token: str, lock: str | None = None, force: bool = False) -> bool:
    script = _lock_script()
    path = lock or DEFAULT_LOCK
    if not script:
        return False
    argv = [sys.executable, str(script), "release", f"--lock={path}", f"--token={token}"]
    if force:
        argv.append("--force")
    r = subprocess.run(argv, capture_output=True, text=True)
    return r.returncode == 0


@contextlib.contextmanager
def matlab_locked(label: str = "", lock: str | None = None,
                  wait_timeout: int = 3600):
    """MATLAB 落盘调用互斥上下文。获锁失败抛 LockUnavailable（fail-closed）；
    异常路径保证 release（atexit 兜底 + finally）。"""
    token_holder = {"t": ""}

    def _cleanup():
        if token_holder["t"]:
            try:
                release(token_holder["t"], lock=lock)
            except Exception:
                pass

    atexit.register(_cleanup)
    token = acquire(lock=lock, wait_timeout=wait_timeout, label=label)
    token_holder["t"] = token
    print(f"[matlab_lock] acquired label={label!r} token={token[:8]}…",
          file=sys.stderr)
    try:
        yield token
    finally:
        release(token, lock=lock)
        token_holder["t"] = ""
        print(f"[matlab_lock] released label={label!r}", file=sys.stderr)


# ------------------------------------------------------------------ 内嵌兜底（skill 锁缺失时）
def _fallback_status(path: str) -> int:
    try:
        info = json.loads(Path(path).read_text(encoding="utf-8"))
        age = time.time() - float(info.get("ts", 0))
        print(f"held ts={info.get('ts')} ({age/60:.1f}min ago)")
        return 3
    except FileNotFoundError:
        print("free")
        return 0
    except Exception:
        print("broken")
        return 2


if __name__ == "__main__":
    try:
        argv = [a for a in sys.argv[1:] if a != "--force"]
        force = "--force" in sys.argv
        cmd = argv[0] if argv else "status"
        lk = os.environ.get("VERIFY_LOCK") or DEFAULT_LOCK
        if cmd == "status":
            sys.exit(lock_status(lk))
        elif cmd == "probe":
            # 快速自检：idle 时拿即放
            t = acquire(lock=lk, wait_timeout=5, label="probe")
            ok = release(t, lock=lk)
            print("[matlab_lock] probe OK" if ok else "[matlab_lock] probe release FAIL")
            sys.exit(0 if ok else 2)
        elif cmd == "release":
            # 运维直通：残留锁强释（须 --force；正常路径由 with 块自动释放）
            script = _lock_script()
            if script is None:
                raise LockUnavailable("verify_lock.py 不可定位（VERIFY_LOCK 可显式指定）")
            r = subprocess.run([sys.executable, str(script), "release", f"--lock={lk}"]
                               + (["--force"] if force else []),
                               capture_output=True, text=True)
            sys.stdout.write(r.stdout or "")
            sys.stderr.write(r.stderr or "")
            sys.exit(r.returncode)
        else:
            print(__doc__)
            sys.exit(2)
    except LockUnavailable as e:
        print(f"[matlab_lock] FAIL-CLOSED: {e}", file=sys.stderr)
        sys.exit(3)
