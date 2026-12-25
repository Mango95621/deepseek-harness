#!/usr/bin/env python3
"""PC 进程管理 — 启动、监控、停止 PC Twins 可执行文件。

用法:
  pc_run.py --exe <path> --log-file <path> [--pid-file <path>]
            [--timeout-start <N>] [--daemon]
  pc_run.py --pid-file <path> --monitor --duration <N> [--json]
  pc_run.py --pid-file <path> --stop

退出码:
  0  成功
  1  进程启动失败 / 进程已退出
  2  参数错误
  3  超时（--timeout-start 内进程未就绪）
"""

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

# 共享崩溃签名模块（G1/S1/G2·G3 同源判定）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crash_signature  # noqa: E402

# S1 监控默认值：可通过环境变量覆盖，不硬编码
# Windows 控制台默认 cp936：输出中文 reason 会乱码/抛 UnicodeEncodeError，
# 编排器因此拿不到结构化 verdict。统一强制 UTF-8。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

DEFAULT_S1_DURATION = int(os.environ.get("VERIFY_S1_DURATION", "120"))
DEFAULT_S1_CHECK_INTERVAL = int(os.environ.get("VERIFY_S1_CHECK_INTERVAL", "10"))


def _build_run_env(exe_path):
    """构造启动进程的环境：win 上把工具链 bin 目录(含 libmosquitto.dll 等运行期 DLL)
    prepend 到 PATH，否则 win Twins 因找不到 DLL 启动失败(WinError 2)。

    定位策略(零硬编码)：
      1) 环境变量 PC_TWINS_DLL_DIR 显式指定
      2) shutil.which('gcc') 的目录（UCRT64/MinGW 的 gcc 与 libmosquitto.dll 同在 bin/）
    非 win 平台原样返回（Linux Twins 走系统 .so，无需此处理）。
    """
    env = os.environ.copy()
    if os.name != "nt" and sys.platform != "win32":
        return env
    dll_dir = os.environ.get("PC_TWINS_DLL_DIR", "")
    if not dll_dir:
        gcc = shutil.which("gcc")
        if gcc:
            dll_dir = os.path.dirname(gcc)
    if dll_dir and os.path.isdir(dll_dir):
        env["PATH"] = dll_dir + os.pathsep + env.get("PATH", "")
    return env


# 崩溃签名（CRASH_KEYWORDS/_SOFT_KEYWORDS/_NEGATION_HINTS/TAIL_SCAN_BYTES）
# 已收敛到 crash_signature.py（G1/S1/G2·G3 同源判定）。旧定义删除。
TAIL_SCAN_BYTES = crash_signature.DEFAULT_TAIL_BYTES  # 兼容外部引用


def pid_alive(pid):
    """检查进程是否存活（跨平台）。

    Windows 下 ``os.kill(pid, 0)`` 不可靠——CPython 在 Win 上对 signal 0 探活会抛
    ``SystemError: [WinError 87 参数错误]``（os.kill 的 Windows 实现仅支持实际信号），
    致 ``--stop`` / ``--monitor`` 在判定存活阶段崩溃。Windows 改用 ctypes
    ``OpenProcess`` + ``GetExitCodeProcess``（STILL_ACTIVE=259 才算真活）。
    POSIX 仍用 ``os.kill(pid, 0)``。
    """
    if sys.platform == "win32":
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = ctypes.c_void_p
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except (OSError, PermissionError):
        return False


def stop_process(pid):
    """优雅停止进程：SIGTERM → 等 5s → SIGKILL。"""
    if not pid_alive(pid):
        return True

    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(pid)], capture_output=True, timeout=10)
        time.sleep(2)
        if pid_alive(pid):
            subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True, timeout=10)
    else:
        os.kill(pid, signal.SIGTERM)
        for _ in range(50):
            time.sleep(0.1)
            if not pid_alive(pid):
                return True
        os.kill(pid, signal.SIGKILL)

    time.sleep(0.5)
    return not pid_alive(pid)


def auto_backtrace(exe_path):
    """Crash 时自动采 gdb 堆栈（只采数据不做分类，分类留给命令编排）。

    注意语义边界：这里是**重跑一次**进程取栈，不是原崩溃现场的栈——原进程已
    退出，pid 不可 attach。因此 frames 仅在崩溃可稳定复现时才有参考价值；对
    GUI/SDL 程序还会再弹一次窗口。`replayed: True` 显式标注这一点，避免读者
    把它当作事故现场证据。

    本函数**绝不抛异常**：任何失败都降级为 available/error 字段。此前
    `proc.stdout + proc.stderr` 在 stdout 为 None 时抛 TypeError，令调用方
    （cmd_start / cmd_monitor 的 crash 分支）在 print(JSON) 之前崩栈，
    编排器只能看到堆栈而拿不到 crashed/unstable 判定。
    """
    base = {"available": False, "frames": [], "error": None, "replayed": True}
    if not exe_path:
        base["error"] = "no --exe"
        return base
    try:
        gdb = shutil.which("gdb")
        if not gdb:
            base["error"] = "gdb not found"
            return base
        exe_abs = os.path.abspath(exe_path)
        base["available"] = True
        # M6 审查发现：gdb 子进程须继承 _build_run_env（含 PC_TWINS_DLL_DIR/gcc bin PATH），
        # 否则 Windows 重跑 exe 因找不到 DLL 启动失败，栈信息是 DLL 加载失败而非真实崩溃点。
        proc = subprocess.run(
            [gdb, "-batch", "-ex", "run", "-ex", "bt", "--args", exe_abs],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=30, cwd=os.path.dirname(exe_abs) or ".",
            env=_build_run_env(exe_abs),
        )
        output = (proc.stdout or "") + (proc.stderr or "")
    except Exception as e:  # noqa: BLE001 — 采证辅助路径，任何失败都不得阻断判定
        base["error"] = f"{type(e).__name__}: {e}"
        return base

    frames = []
    for m in re.finditer(r'#(\d+)\s+(0x[0-9a-f]+)\s+in\s+(\S+)\s*(.*?)(?:\n|$)', output):
        if m.group(1) == "0":
            continue
        loc_m = re.search(r'at\s+(\S+:\d+)', m.group(4))
        frames.append({
            "frame": int(m.group(1)),
            "function": m.group(3),
            "location": loc_m.group(1) if loc_m else "",
        })
        if len(frames) >= 3:
            break
    base["frames"] = frames
    return base


def scan_crash_keywords(log_file, tail_bytes=None):
    """扫描日志尾部的 crash 关键字。

    - log_file 为 None 时返回 []（此前直接把 None 交给 os.path.exists 抛
      TypeError，令 monitor 整条路径崩栈而非给出 verdict）。
    - 判定统一走 crash_signature.scan_crash（G1/S1 同源），尾部默认 256KB。
    - 返回 [{keyword, line}]，与旧字段兼容。
    """
    if not log_file:
        return []
    if not os.path.exists(log_file):
        return []
    if tail_bytes is None:
        tail_bytes = crash_signature.DEFAULT_TAIL_BYTES
    try:
        with open(log_file, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return []
    return [{"keyword": h["pattern"], "line": h["line_text"]}
            for h in crash_signature.scan_crash(text, tail_bytes)]


def cmd_start(args):
    """启动进程并后台运行。"""
    if not os.path.exists(args.exe):
        print(json.dumps({"status": "error", "reason": f"可执行文件不存在: {args.exe}"}))
        return 1

    # exe 转绝对路径：下方 Popen 传了 cwd，相对 exe 路径会相对新 cwd 解析(Windows CreateProcess
    # 坑)导致 WinError 2 找不到文件。绝对路径规避。
    exe_abs = os.path.abspath(args.exe)

    log_dir = os.path.dirname(args.log_file) or "."
    os.makedirs(log_dir, exist_ok=True)

    log_fh = open(args.log_file, "w", encoding="utf-8", errors="replace")

    try:
        proc = subprocess.Popen(
            [exe_abs],
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            cwd=os.path.dirname(exe_abs) or ".",
            env=_build_run_env(exe_abs),
        )
    except OSError as e:
        log_fh.close()
        print(json.dumps({"status": "error", "reason": f"启动进程失败: {e}"}))
        return 1

    # 写入 PID 文件
    if args.pid_file:
        with open(args.pid_file, "w") as f:
            f.write(str(proc.pid))

    # 等待进程就绪
    start = time.time()
    timeout = args.timeout_start
    while time.time() - start < timeout:
        if proc.poll() is not None:
            log_fh.close()
            crash_hits = scan_crash_keywords(args.log_file)
            bt = auto_backtrace(args.exe)
            print(json.dumps({
                "status": "crashed",
                "pid": proc.pid,
                "exit_code": proc.returncode,
                "crash_keywords": crash_hits,
                "backtrace": bt,
                "reason": f"进程在 {time.time() - start:.1f}s 内退出，退出码 {proc.returncode}",
            }))
            return 1
        time.sleep(0.5)

    log_fh.close()

    if args.daemon:
        # daemon 模式：进程在后台运行，脚本立即返回
        print(json.dumps({
            "status": "running",
            "pid": proc.pid,
            "pid_file": args.pid_file,
            "elapsed": round(time.time() - start, 1),
        }))
        return 0

    # 非 daemon 模式：返回 proc 对象给调用方（由 --timeout-start 控制超时）
    print(json.dumps({
        "status": "running",
        "pid": proc.pid,
        "pid_file": args.pid_file,
        "elapsed": round(time.time() - start, 1),
    }))
    return 0


def cmd_monitor(args):
    """监控已有进程的稳定性。"""
    if not args.pid_file or not os.path.exists(args.pid_file):
        print(json.dumps({"status": "error", "reason": f"PID 文件不存在: {args.pid_file}"}))
        return 2

    with open(args.pid_file) as f:
        pid = int(f.read().strip())

    if not pid_alive(pid):
        crash_hits = scan_crash_keywords(args.log_file)
        bt = auto_backtrace(args.exe)
        print(json.dumps({
            "verdict": "crashed",
            "pid": pid,
            "crash_keywords": crash_hits,
            "backtrace": bt,
            "reason": "进程在监控开始前已退出",
            "duration_s": 0,
        }))
        return 1

    duration = args.duration if args.duration is not None else DEFAULT_S1_DURATION
    check_interval = args.check_interval if args.check_interval is not None else DEFAULT_S1_CHECK_INTERVAL
    start = time.time()

    while time.time() - start < duration:
        time.sleep(min(check_interval, duration - (time.time() - start)))

        if not pid_alive(pid):
            crash_hits = scan_crash_keywords(args.log_file)
            elapsed = time.time() - start
            bt = auto_backtrace(args.exe)
            print(json.dumps({
                "verdict": "unstable",
                "pid": pid,
                "exit_during_monitor": True,
                "backtrace": bt,
                "survived_s": round(elapsed, 1),
                "required_s": duration,
                "crash_keywords": crash_hits,
                "reason": f"进程在 {elapsed:.1f}s 退出（需要 {duration}s）",
            }))
            return 1

        # 循环内仅做进程存活探测；日志 fatal 扫描在 stable 收口统一做一次（见下方）

    # stable 收口：先复检 pid_alive——进程若在最后一次 poll 之后、duration 之内
    # 干净退出（无 fatal 关键字），旧实现会假判 stable（M5 审查发现）。
    if not pid_alive(pid):
        crash_hits = scan_crash_keywords(args.log_file)
        print(json.dumps({
            "verdict": "unstable",
            "pid": pid,
            "exit_after_last_poll": True,
            "survived_s": round(duration, 1),
            "required_s": duration,
            "crash_keywords": crash_hits,
            "reason": "进程在监控收口时已退出（最后 poll 后干净退出，无 fatal 关键字）",
        }))
        return 1

    # stable 收口：补一次尾部 fatal 扫描（与 crashed/unstable 分支同源 scan_crash_keywords）
    # 进程存活但日志堆 FATAL/assert 属「活但病」，判 unstable
    stable_fatal_hits = scan_crash_keywords(args.log_file)
    if stable_fatal_hits:
        print(json.dumps({
            "verdict": "unstable",
            "pid": pid,
            "duration_s": duration,
            "fatal_hits": len(stable_fatal_hits),
            "crash_keywords": stable_fatal_hits,
            "reason": f"进程存活但日志尾部命中 {len(stable_fatal_hits)} 处 fatal 关键字",
        }))
        return 1

    print(json.dumps({
        "verdict": "stable",
        "pid": pid,
        "duration_s": duration,
        "fatal_hits": 0,
    }))
    return 0


def cmd_stop(args):
    """停止进程。"""
    if not args.pid_file or not os.path.exists(args.pid_file):
        print(json.dumps({"status": "error", "reason": f"PID 文件不存在: {args.pid_file}"}))
        return 2

    with open(args.pid_file) as f:
        pid = int(f.read().strip())

    if not pid_alive(pid):
        print(json.dumps({"status": "already_stopped", "pid": pid}))
        return 0

    ok = stop_process(pid)
    print(json.dumps({
        "status": "stopped" if ok else "force_killed",
        "pid": pid,
    }))
    return 0 if ok else 1


def main():
    parser = argparse.ArgumentParser(description="PC 进程管理")
    parser.add_argument("--exe", help="可执行文件路径")
    parser.add_argument("--log-file", help="日志文件路径")
    parser.add_argument("--pid-file", help="PID 文件路径")
    parser.add_argument("--timeout-start", type=int, default=15,
                        help="启动等待超时（秒，默认 15）")
    parser.add_argument("--daemon", action="store_true",
                        help="后台运行模式")
    parser.add_argument("--monitor", action="store_true",
                        help="监控已有进程")
    parser.add_argument("--duration", type=int, default=None,
                        help=f"监控时长（秒，默认 {DEFAULT_S1_DURATION}，可由环境变量 VERIFY_S1_DURATION 覆盖）")
    parser.add_argument("--check-interval", type=int, default=None,
                        help=f"轮询间隔（秒，默认 {DEFAULT_S1_CHECK_INTERVAL}，可由环境变量 VERIFY_S1_CHECK_INTERVAL 覆盖）")
    parser.add_argument("--stop", action="store_true",
                        help="停止进程")
    parser.add_argument("--json", action="store_true",
                        help="JSON 输出（monitor 模式默认 JSON）")

    args = parser.parse_args()

    if args.stop:
        return cmd_stop(args)
    elif args.monitor:
        return cmd_monitor(args)
    elif args.exe:
        return cmd_start(args)
    else:
        parser.print_help()
        return 2


if __name__ == "__main__":
    sys.exit(main())
