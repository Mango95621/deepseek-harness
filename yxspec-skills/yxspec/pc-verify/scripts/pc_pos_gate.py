#!/usr/bin/env python3
"""PC 验证 — UI 位置门禁（U 组，冒烟前导）。

背景：G2 冒烟里大量失败是渲染层位置断言（组件不在预期位置/未渲染），拖到冒烟才暴露。
本脚本在冒烟（pc_smoke_run --mode smoke）前对目标屏做「位置门禁」：
  渲染目标屏 → 检测各组件实际位置 → 与期望规格比对 → 偏差自动修码 → 重渲染重检测收敛
  → 全部屏收敛（SHIFTED=0 且无缺失、身份核证通过：MISMATCH/DUP 均为 0）才放行冒烟。

复用 ui-autotune 引擎（六阶段闭环）：本脚本只是编排器，逐屏调 `ui_pos_loop.sh`，
汇聚每屏偏差报告。引擎脚本在 ui-autotune 包 scripts/autotune-engine/（LD-037），
由本文件位置自动推导（PCV_ROOT 契约：不硬编码相对路径，见 pc-verify SKILL.md「路径注入契约」——
引擎与 tools/pc-verify 同仓，故用 __file__ 推导是唯一权威来源）。

项目级配置由 project/params.yaml 的 `pc_pos_gate:` 节驱动（行解析子集，不依赖 PyYAML）：
  enabled      bool     总开关（false → 整组 skipped，不阻断冒烟）
  screens      [str]    目标屏清单（与 project/posgate/specs/<screen>.json 一一对应）
  specs_dir    str      spec 目录（相对工程根；<specs_dir>/<screen>.json）
  adapter      str      适配器（相对工程根；默认 pc_sim/scripts/ui_autotune_adapter.sh）
  detect       str      检测通道（lvgl/pixel，默认 lvgl）
  tol          int      判定 SHIFTED 的质心容差 px（默认 8）
  iters        int      每屏最大迭代（默认 3）
  fix          bool     开启自动修复（默认 true）
  apply        bool     门控改码（默认 true；false 只出补丁不碰码）
  timeout_s    int      每屏超时（默认 600）
  escalation:
    enabled    bool     是否启用升格（默认 false；true 时 orchestrator 按 failure_types spawn fix-worker）
    failure_types [str] 升格触发类型：ui_pos_missing / ui_pos_shifted_unfixable
                        / ui_pos_identity_mismatch（图/文错，需人工或资源层核） / ui_pos_identity_dup（重影）

用法:
  pc_pos_gate.py --project-root <dir> [--json] [--out <path>] [--report-dir <dir>]
  pc_pos_gate.py --project-root <dir> --screens selfcheck main   # 只跑子集（诊断）
  pc_pos_gate.py --project-root <dir> --no-fix                   # 只检测不修（诊断）

退出码:
  0  全部屏收敛（或 pc_pos_gate.enabled=false → skipped）
  1  有屏未收敛 / 门禁执行失败（超时、循环异常）→ 冒烟应 skipped_precondition_failed
  2  配置错误（params 缺失、spec/适配器/引擎缺失、参数错误）→ 报告并停
"""

import argparse
import glob
import json
import os
import re
import shlex
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Windows 控制台默认 cp936：中文元素标签/原因会乱码。统一强制 UTF-8（与 pc_smoke_run 同）。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

# ui_pos_diff.py 末尾输出的汇总行（loop 把它经 stderr 透传出来）；key=value 形态便于扩展判定类别
_RESULT_RE = re.compile(r"RESULT\s+([A-Za-z_=0-9 ]+)")


def _parse_result_fields(s):
    """解析 RESULT 行的 key=value 对（ok/shifted/missing/mismatch/dup/total...），缺省键返回 None。"""
    return {k: int(v) for k, v in re.findall(r"(\w+)=(\d+)", s)}
# loop 自身报错前缀（die 函数）
_LOOP_ERROR_RE = re.compile(r"\[ui-autotune\]\s+ERROR:")

DEFAULT_TIMEOUT = int(os.environ.get("VERIFY_POS_GATE_TIMEOUT", "600"))


def find_project_root():
    """从脚本位置向上查找工程根目录（与 pc_smoke_run 同策略）。"""
    d = os.path.dirname(os.path.abspath(__file__))
    for _ in range(8):
        if os.path.isdir(os.path.join(d, "project")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return os.getcwd()


def _engine_dir():
    """ui-autotune 引擎目录。候选顺序（teamai 拍平安装优先，legacy yxspec 布局兜底）：
    ① teamai 分发：本脚本在 <工程根>/.claude/skills/pc-verify/scripts/，
       引擎技能在 <工程根>/.claude/skills/ui-autotune/scripts/autotune-engine/；
    ② legacy yxspec 布局：本脚本在 <yxspec>/tools/pc-verify/，
       引擎在 <yxspec>/.claude/scripts/ui-autotune/。"""
    here = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        os.path.normpath(os.path.join(here, "..", "..", "ui-autotune", "scripts", "autotune-engine")),
        os.path.normpath(os.path.join(here, "..", "..", "..", "..", ".claude", "scripts", "ui-autotune")),
    ]
    for cand in candidates:
        if os.path.isdir(cand):
            return cand
    return None


def _parse_scalar_val(val):
    """把行解析拿到的标量值归一化：内联列表 `[a, b]` → list；其余去包裹引号。"""
    val = val.strip()
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [v.strip().strip('"').strip("'") for v in inner.split(",") if v.strip()]
    return val.strip('"').strip("'")


def _load_pos_gate_params(proj):
    """读 project/params.yaml 的 pc_pos_gate 节（行解析子集）。

    支持的形态：顶层键 pc_pos_gate 下的标量（enabled/specs_dir/adapter/...）、
    列表（screens / failure_types，支持 `- item` 行与内联 `[a, b]` 两种写法）、
    嵌套 map（escalation）。用显式 target 追踪当前写入目标（cfg / cfg['escalation']），
    与 pc_smoke_run._load_func_suites 同一解析口径（缩进 + partition）。
    """
    path = os.path.join(proj, "project", "params.yaml")
    cfg = {}
    if not os.path.isfile(path):
        return cfg
    try:
        lines = open(path, encoding="utf-8", errors="replace").readlines()
    except OSError:
        return cfg

    in_gate = False
    target = cfg            # 当前写入目标（cfg 或 cfg['escalation']）
    list_key = None         # 当前收集中的列表键（None | screens | failure_types）
    for raw in lines:
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()
        if indent == 0:
            in_gate = stripped.startswith("pc_pos_gate:")
            target = cfg
            list_key = None
            continue
        if not in_gate:
            continue
        if stripped.startswith("- "):
            if list_key:
                target.setdefault(list_key, []).append(stripped[2:].strip().strip('"'))
            continue
        if ":" not in stripped:
            continue
        key, _, val = stripped.partition(":")
        key = key.strip()
        val = _parse_scalar_val(val)
        if indent <= 2:
            # pc_pos_gate 直接子项
            target = cfg
            list_key = key if (not val and key in ("screens", "failure_types")) else None
            if val:
                cfg[key] = val
            elif key == "escalation":
                target = cfg.setdefault("escalation", {})
            continue
        # escalation 子项（indent>2 且在 escalation 目标内）
        if target is not cfg:
            list_key = key if (not val and key in ("screens", "failure_types")) else None
            if val:
                target[key] = val
    # 布尔归一化（行解析拿到的是字符串）
    for k in ("enabled", "fix", "apply"):
        if k in cfg:
            cfg[k] = str(cfg[k]).lower() in ("true", "yes", "1")
    if isinstance(cfg.get("escalation"), dict):
        e = cfg["escalation"]
        if "enabled" in e:
            e["enabled"] = str(e["enabled"]).lower() in ("true", "yes", "1")
    for k in ("tol", "iters", "timeout_s"):
        if k in cfg:
            try:
                cfg[k] = int(cfg[k])
            except ValueError:
                pass
    return cfg


def _resolve_path(proj, p):
    """配置路径（相对工程根）→ 绝对路径。"""
    if not p:
        return None
    return p if os.path.isabs(p) else os.path.normpath(os.path.join(proj, p))


def _wsl_path(p):
    """Windows 盘符路径 → WSL /mnt/<drive>/<...> 形式；已是 Unix 绝对/相对路径原样返回。"""
    if not p:
        return p
    p = os.path.normpath(p)
    if p.startswith("/") or not os.path.splitdrive(p)[0]:
        return p.replace("\\", "/")
    drive, rest = os.path.splitdrive(p)
    return "/mnt/{}{}".format(drive[0].lower(), rest.replace("\\", "/"))


def _loop_cmd(engine_dir, loop_sh, args_list, env=""):
    """构造调用 ui_pos_loop.sh 的命令。

    在 WSL（Linux ELF 宿主）里直接 bash；Windows 宿主包一层 `wsl bash -lc`，
    并把 loop 脚本路径与 --spec/--adapter/--root/--report 等路径参数转 /mnt/<drive>/ 形式。
    env="KEY=val ..."：作为环境变量内联前缀（WSL 不传 Windows env）——如
    UI_SDL_DRIVER=x11 → 检测期间弹真实 sim 窗口（--window）。
    """
    loop = os.path.join(engine_dir, loop_sh)
    if os.name == "nt":
        conv = [_wsl_path(loop)]
        i = 0
        while i < len(args_list):
            a = args_list[i]
            conv.append(a)
            if a in ("--spec", "--adapter", "--root", "--report") and i + 1 < len(args_list):
                conv.append(_wsl_path(args_list[i + 1]))
                i += 2
                continue
            i += 1
        cmd_str = " ".join(shlex.quote(a) for a in ["bash"] + conv)
        if env:
            cmd_str = env + " " + cmd_str
        return ["wsl", "bash", "-lc", cmd_str]
    if env:
        cmd = "bash {} {}".format(shlex.quote(loop),
                                  " ".join(shlex.quote(a) for a in args_list))
        return ["bash", "-lc", env + " " + cmd]
    return ["bash", loop] + args_list


def _latest_deviations(workdir, screen):
    """取 workdir 里最新一份 deviations_*.json，且 screen 字段与目标屏一致（防残留串扰）。"""
    files = glob.glob(os.path.join(workdir, "deviations_*.json"))
    if not files:
        return None, None
    newest = max(files, key=os.path.getmtime)
    try:
        d = json.load(open(newest, encoding="utf-8"))
    except (OSError, ValueError):
        return newest, None
    if d.get("screen") != screen:
        return newest, None
    return newest, d


# ---------- 实时看板（--serve） ----------

def _new_status(screens):
    """看板状态库初始结构。"""
    return {
        "state": "running", "result": None, "reason": "",
        "screens_total": len(screens), "screens_converged": 0, "screens_failed": 0,
        "screens": [{"screen": s, "status": "pending"} for s in screens],
        "current": None, "started_at": None, "finished_at": None,
    }


def _start_dashboard(port):
    """启动本地 HTTP 看板服务。返回 (status, lock, server)。"""
    dash_dir = os.path.dirname(os.path.abspath(__file__))
    html_path = os.path.join(dash_dir, "pos_gate_dashboard.html")
    status = _new_status([])
    lock = threading.Lock()

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.startswith("/api/status"):
                with lock:
                    body = json.dumps(status, ensure_ascii=False).encode("utf-8")
                ctype = "application/json; charset=utf-8"
            else:
                try:
                    with open(html_path, encoding="utf-8") as f:
                        body = f.read().encode("utf-8")
                except OSError:
                    body = "pos_gate_dashboard.html 缺失".encode("utf-8")
                ctype = "text/html; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:
                pass

        def log_message(self, *args):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", port), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return status, lock, srv


def _refresh_live(cur, workdir, screen):
    """轮询 workdir 最新 deviations_*.json → 更新当前屏元素级/迭代信息。"""
    newest, d = _latest_deviations(workdir, screen)
    if not d:
        return
    m = re.search(r"deviations_(\d+)\.json$", os.path.basename(newest))
    if m:
        cur["iteration"] = int(m.group(1))
    cur["elements"] = [{
        "id": v.get("id"), "label": v.get("label", v.get("id")),
        "verdict": v.get("verdict"),
        "expected": v.get("expected"), "actual": v.get("actual"),
        "dx": v.get("dx"), "dy": v.get("dy"),
    } for v in d.get("deviations", [])]


def _stderr_tty():
    """stderr 是否为交互终端：tty → \\r 就地刷新；非 tty（管道/重定向）→ 只打关键事件行。"""
    try:
        return sys.stderr.isatty()
    except (OSError, AttributeError):
        return False


def _stderr_progress_start(screen, index, total):
    print(f"[U] ({index}/{total}) {screen}: 检测中...", file=sys.stderr, flush=True)


def _stderr_progress_tick(cur, index, total, elapsed):
    """tty 下 \\r 就地刷新当前屏实时状态（迭代 / 元素判定计数 / 耗时）。"""
    ok = sum(1 for e in cur.get("elements") if e.get("verdict") == "OK")
    shifted = sum(1 for e in cur.get("elements") if e.get("verdict") == "SHIFTED")
    missing = sum(1 for e in cur.get("elements") if e.get("verdict") == "MISSING")
    mismatch = sum(1 for e in cur.get("elements") if e.get("verdict") == "IDENTITY_MISMATCH")
    dup = sum(1 for e in cur.get("elements") if e.get("verdict") == "IDENTITY_DUP")
    it = cur.get("iteration")
    line = (f"[U] ({index}/{total}) {cur['screen']}"
            + (f" | 迭代 {it}" if it is not None else "")
            + f" | OK {ok} SHIFTED {shifted} MISSING {missing}"
            + (f" MISMATCH {mismatch}" if mismatch else "")
            + (f" DUP {dup}" if dup else "")
            + f" | {elapsed:.0f}s")
    print(f"\r{line:<70s}", end="", file=sys.stderr, flush=True)


def _stderr_progress_end(base, index, total):
    """屏结束：清掉 \\r 残留并打一行结果（非 tty 也适用）。"""
    mark = {"converged": "✓", "unconverged": "✗", "config_error": "!"}.get(base.get("result"), "?")
    cnt = (f"  OK={base.get('ok_count')} SHIFTED={base.get('shifted_count')} "
           f"MISSING={base.get('missing_count')}"
           if base.get("ok_count") is not None else "")
    if base.get("mismatch_count"):
        cnt += f" MISMATCH={base['mismatch_count']}"
    if base.get("dup_count"):
        cnt += f" DUP={base['dup_count']}"
    line = (f"[U] ({index}/{total}) {base['screen']}: {mark} {base.get('result')}"
            + cnt
            + f"  用时 {base.get('elapsed_s')}s")
    if base.get("error"):
        line += f"  ({base['error'][:100]})"
    if _stderr_tty():
        print("\r" + " " * 70 + "\r", end="", file=sys.stderr, flush=True)
    print(line, file=sys.stderr, flush=True)


def _stderr_progress_done(out, tol):
    s = out.get("summary") or {}
    print(f"[U] 完成: {s.get('screens_converged')}/{s.get('screens_total')} 屏收敛"
          f"（SHIFTED={s.get('shifted_total')} MISSING={s.get('missing_total')}"
          f" MISMATCH={s.get('mismatch_total')} DUP={s.get('dup_total')}）"
          f" result={out.get('result')}（tol=±{tol}px）", file=sys.stderr, flush=True)


def run_screen(engine_dir, screen, spec_path, adapter, root, detect, tol, iters,
               fix, apply, timeout, report_path, status=None, lock=None,
               progress=False, index=0, total=0, window=False, forward=False):
    """对单屏调 ui_pos_loop.sh，返回 screen_result dict（converged/unconverged/config_error）。

    status/lock 提供时写实时看板：屏开始 → running；运行中轮询 workdir 元素级数据；结束写结果。
    progress=True 时向 stderr 打终端实时进度（tty \\r 就地刷新，非 tty 只打关键事件行）。
    window=True 时给 loop 进程内联 UI_SDL_DRIVER=x11 → 检测渲染弹真实 sim 窗口
    （看到"正在检测哪张图"）；forward=True 时把 loop 输出（含逐元素判定清单）逐行实时
    转发到 stderr，终端像冒烟那样滚动。forward 时不做 \\r tick（避免覆盖冲突）。
    """
    args = [screen, "--spec", spec_path, "--adapter", adapter, "--root", root,
            "--detect", detect, "--tol", str(tol), "--iters", str(iters)]
    if fix:
        args.append("--fix")
    if apply:
        args.append("--apply")
    args += ["--report", report_path]

    workdir = os.path.join(root, "sim", "ui-autotune")
    cur = {"screen": screen, "status": "running",
           "started_at": datetime.now().strftime("%H:%M:%S"),
           "log_tail": [], "iteration": None, "elements": []}
    if status is not None and lock is not None:
        with lock:
            status["current"] = cur
    if progress:
        _stderr_progress_start(screen, index, total)

    start = time.time()
    timed_out = False
    out_lines = []
    loop_env = "UI_SDL_DRIVER=x11" if window else ""
    try:
        proc = subprocess.Popen(_loop_cmd(engine_dir, "ui_pos_loop.sh", args, env=loop_env),
                                cwd=root, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True,
                                encoding="utf-8", errors="replace")
    except OSError as e:
        base = {"screen": screen, "rc": None, "elapsed_s": 0, "result": "config_error",
                "error": f"循环启动失败: {e}"}
        if status is not None and lock is not None:
            with lock:
                status["current"] = None
        return base

    # 后台线程读 stdout 行 → 看板/进度日志尾（list 切片在 GIL 下原子，无需锁）；
    # forward=True 时同时逐行转发到 stderr（终端实时滚动：适配器步骤 + 逐元素判定清单）
    def _reader():
        for line in proc.stdout:
            out_lines.append(line)
            cur["log_tail"] = out_lines[-14:]
            if forward:
                sys.stderr.write(line)
                sys.stderr.flush()
    threading.Thread(target=_reader, daemon=True).start()

    # 主线程：轮询 workdir 元素级数据 + 终端进度 + 等循环结束（超时 kill）
    # 仅当有实时消费方（tty 进度 / --serve 看板）才轮询 deviations，避免无谓 I/O；
    # forward 时（窗口演示/实时流）不做 \\r tick，交给逐行转发
    live_tty = progress and _stderr_tty() and not forward
    while proc.poll() is None:
        if live_tty or status is not None:
            _refresh_live(cur, workdir, screen)
            if live_tty:
                _stderr_progress_tick(cur, index, total, time.time() - start)
        if time.time() - start > timeout:
            try:
                proc.kill()
            except OSError:
                pass
            timed_out = True
            break
        time.sleep(1)
    if live_tty or status is not None:
        _refresh_live(cur, workdir, screen)
    proc.wait(timeout=10)
    rc = proc.returncode
    out = "".join(out_lines)
    elapsed = round(time.time() - start, 1)

    base = {
        "screen": screen, "rc": rc, "elapsed_s": elapsed,
        "ok_count": None, "shifted_count": None, "missing_count": None,
        "mismatch_count": None, "dup_count": None, "total": None,
        "iterations_used": None, "fix_applied": False, "error": None,
        "shifted": [], "missing": [], "mismatch": [], "dup": [],
    }
    m = _RESULT_RE.search(out)
    if m:
        rf = _parse_result_fields(m.group(1))
        base.update(ok_count=rf.get("ok"), shifted_count=rf.get("shifted"),
                    missing_count=rf.get("missing"), total=rf.get("total"),
                    mismatch_count=rf.get("mismatch"), dup_count=rf.get("dup"))
    iter_m = re.findall(r"── 迭代 (\d+)/", out)
    if iter_m:
        base["iterations_used"] = int(iter_m[-1])
    base["fix_applied"] = "已应用修复" in out

    if timed_out:
        base.update(result="unconverged", error="timeout")
        if progress:
            _stderr_progress_end(base, index, total)
        return base
    if rc == 2:
        base.update(result="config_error", error=out.strip()[:500] or "loop 用法错误")
        if progress:
            _stderr_progress_end(base, index, total)
        return base
    if rc == 1 and _LOOP_ERROR_RE.search(out):
        err = _LOOP_ERROR_RE.search(out)
        base.update(result="config_error", error=out.strip()[err.start():err.start() + 300])
        if progress:
            _stderr_progress_end(base, index, total)
        return base

    # 最新 deviations（供 shifted/missing 明细；读不到不阻断，计数以 RESULT 行为准）
    _, dev = _latest_deviations(os.path.join(root, "sim", "ui-autotune"), screen)
    if dev:
        base["shifted"] = [{"id": v["id"], "label": v.get("label", v["id"]),
                            "dx": v.get("dx"), "dy": v.get("dy"), "anchor": v.get("anchor", "top-left")}
                           for v in dev.get("deviations", []) if v["verdict"] == "SHIFTED"]
        base["missing"] = [{"id": v["id"], "label": v.get("label", v["id"]),
                            "reason": v.get("reason", ""), "optional": bool(v.get("optional"))}
                           for v in dev.get("deviations", []) if v["verdict"] == "MISSING"]
        base["mismatch"] = [{"id": v["id"], "label": v.get("label", v["id"]),
                             "reason": v.get("reason", "")}
                            for v in dev.get("deviations", []) if v["verdict"] == "IDENTITY_MISMATCH"]
        base["dup"] = [{"id": v["id"], "label": v.get("label", v["id"]),
                        "reason": v.get("reason", "")}
                       for v in dev.get("deviations", []) if v["verdict"] == "IDENTITY_DUP"]
        # 门禁语义：只统计非 optional 的缺失（optional 缺失不阻断收敛）
        base["missing_count"] = len([v for v in base["missing"] if not v["optional"]])
        if base["mismatch_count"] is None:
            base["mismatch_count"] = len(base["mismatch"])
        if base["dup_count"] is None:
            base["dup_count"] = len(base["dup"])

    if rc == 0:
        base["result"] = "converged"
    else:
        base["result"] = "unconverged"
    if progress:
        _stderr_progress_end(base, index, total)

    # 看板：屏结束 → 状态写结果、current 清空
    if status is not None and lock is not None:
        with lock:
            for sc in status["screens"]:
                if sc["screen"] == screen:
                    sc.update(status="done", result=base.get("result"),
                              ok_count=base.get("ok_count"), shifted_count=base.get("shifted_count"),
                              missing_count=base.get("missing_count"),
                              mismatch_count=base.get("mismatch_count"),
                              dup_count=base.get("dup_count"), total=base.get("total"),
                              iterations_used=base.get("iterations_used"),
                              elapsed_s=base.get("elapsed_s"), shifted=base.get("shifted", []),
                              missing=base.get("missing", []), mismatch=base.get("mismatch", []),
                              dup=base.get("dup", []))
                    break
            status["current"] = None
    return base


def run_show(proj, cfg, args):
    """可视演示（--show）：真实 sim 窗口逐屏展示门禁覆盖屏（不检测不修码）。

    复用适配器 autotune_show（goal=show）：每屏独立起 sim（SDL x11 → 弹真实仪表
    窗口到桌面，像 G2 冒烟那样看得见界面），渲染到目标屏后保持 hold 秒再换下一屏。
    适合给看效果/演示，不产生门禁判定。
    """
    screens = args.screens or cfg.get("screens") or []
    adapter = _resolve_path(proj, cfg.get("adapter", "pc_sim/scripts/ui_autotune_adapter.sh"))
    demo = os.path.join(os.path.dirname(os.path.abspath(adapter)), "ui_pos_demo.sh")
    result = {"group": "U", "mode": "show", "result": "passed",
              "screens": screens, "summary": None, "escalation": None,
              "reason": None, "output_dir": None, "engine": None}
    if not screens:
        # 不再回退 示例项目 屏清单（2026-09-07 可移植性）——演示模式同样要求显式来源
        result.update(result="config_error",
                      reason="--show 需要 --screens 或 params.yaml pc_pos_gate.screens")
        _emit(result, args)
        return 2
    if not os.path.isfile(demo):
        result.update(result="config_error", reason=f"ui_pos_demo.sh 不存在: {demo}")
        _emit(result, args)
        return 2
    print(f"[pc_pos_gate] 可视演示：真实 sim 窗口逐屏展示 {len(screens)} 屏"
          f"（hold={args.hold}s/屏，Ctrl+C 中断）", file=sys.stderr, flush=True)
    inner = "bash {} --hold {} {}".format(shlex.quote(_wsl_path(demo)),
                                          int(args.hold or 6), " ".join(screens))
    rc = subprocess.call(["wsl", "bash", "-lc", inner])
    result["reason"] = "演示巡览完成（纯视觉，未跑检测/修复）" if rc == 0 \
        else f"演示中断 rc={rc}"
    if rc != 0:
        result["result"] = "failed"
    # --show 的 screens 是屏名字符串列表，_human() 按 dict 格式化会崩 → 非 JSON 走专用行
    if args.json:
        _emit(result, args)
    else:
        print(f"[pc_pos_gate] 演示结果: {result['result']} — {result['reason']}")
    return 0


def run(args):
    proj = args.project_root or find_project_root()
    cfg = _load_pos_gate_params(proj)
    if getattr(args, "show", False):
        return run_show(proj, cfg, args)

    out = {
        "group": "U", "mode": "pos_gate", "result": None,
        "screens": [], "summary": None, "escalation": None, "reason": None,
        "output_dir": None, "engine": None,
    }

    if str(cfg.get("enabled", "false")).lower() in ("false", "no", "0"):
        out.update(result="skipped", reason="params.yaml pc_pos_gate.enabled=false → 跳过")
        _emit(out, args)
        return 0

    engine = _engine_dir()
    if engine is None:
        out.update(result="config_error",
                   reason="找不到 ui-autotune 引擎（预期 .claude/skills/ui-autotune/scripts/autotune-engine 或 .agents/skills/ui-autotune/scripts/autotune-engine）")
        _emit(out, args)
        return 2
    out["engine"] = engine

    adapter = _resolve_path(proj, cfg.get("adapter", "pc_sim/scripts/ui_autotune_adapter.sh"))
    specs_dir = _resolve_path(proj, cfg.get("specs_dir", "project/posgate/specs"))
    detect = str(cfg.get("detect", "lvgl"))
    tol = int(cfg.get("tol", 8))
    iters = int(cfg.get("iters", 3))
    fix = bool(cfg.get("fix", True))
    apply = bool(cfg.get("apply", True))
    if args.no_fix:          # --no-fix：只检测不修码不重编译（覆盖 params 的 fix/apply）
        fix = apply = False
    timeout = args.timeout or int(cfg.get("timeout_s", DEFAULT_TIMEOUT))
    progress = not args.no_progress
    # --window 或 params pc_pos_gate.window=true：检测渲染弹真实 sim 窗口（x11/WSLg），
    # loop 输出（含逐元素判定）实时转发终端 → "默认前台跑"。脚本/CI 置 false 即无头。
    window = bool(getattr(args, "window", False) or cfg.get("window", False))
    forward = window and progress
    escalation_cfg = cfg.get("escalation") or {}
    escalation_enabled = bool(escalation_cfg.get("enabled", False))
    failure_types = escalation_cfg.get("failure_types") or ["ui_pos_missing", "ui_pos_shifted_unfixable",
                                                            "ui_pos_identity_mismatch", "ui_pos_identity_dup"]

    screens = args.screens or cfg.get("screens") or []
    if not screens:
        out.update(result="config_error", reason="pc_pos_gate.screens 为空（或未配置）")
        _emit(out, args)
        return 2
    if not adapter or not os.path.isfile(adapter):
        out.update(result="config_error", reason=f"适配器不存在: {adapter}")
        _emit(out, args)
        return 2
    if not specs_dir or not os.path.isdir(specs_dir):
        out.update(result="config_error", reason=f"specs 目录不存在: {specs_dir}")
        _emit(out, args)
        return 2

    report_dir = os.path.abspath(args.report_dir or
                                 os.path.join(proj, "project", "tasks", "coding-verify-pc", "pos_gate"))
    os.makedirs(report_dir, exist_ok=True)
    out["output_dir"] = report_dir

    # 实时看板（--serve [port]）：本地 HTTP 服务，浏览器实时看进度/元素/偏差
    if window:
        print("[pc_pos_gate] --window：检测期间弹真实 sim 窗口（当前检测画面可见；"
              "需 X/WSLg，渲染较慢），loop 输出实时转发到终端", file=sys.stderr)
    dash_status = dash_lock = dash_server = None
    if args.serve:
        dash_status, dash_lock, dash_server = _start_dashboard(args.serve)
        with dash_lock:
            dash_status["screens_total"] = len(screens)
            dash_status["screens"] = [{"screen": s, "status": "pending"} for s in screens]
            dash_status["started_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        print(f"[pc_pos_gate] 实时看板: http://127.0.0.1:{args.serve}/", file=sys.stderr)

    for idx, screen in enumerate(screens, 1):
        spec_path = os.path.join(specs_dir, f"{screen}.json")
        if not os.path.isfile(spec_path):
            out["screens"].append({"screen": screen, "result": "config_error",
                                   "error": f"spec 不存在: {spec_path}"})
            continue
        screen_out_dir = os.path.join(report_dir, screen)
        os.makedirs(screen_out_dir, exist_ok=True)
        report_path = os.path.join(screen_out_dir, "report.md")
        sr = run_screen(engine, screen, spec_path, adapter, proj, detect, tol, iters,
                        fix, apply, timeout, report_path, dash_status, dash_lock,
                        progress=progress, index=idx, total=len(screens),
                        window=window, forward=forward)
        if dash_status is not None:
            with dash_lock:
                dash_status["screens_converged"] = sum(
                    1 for s in dash_status["screens"] if s.get("result") == "converged")
                dash_status["screens_failed"] = sum(
                    1 for s in dash_status["screens"]
                    if s.get("status") == "done" and s.get("result") != "converged")
        sr["spec"] = spec_path
        sr["report"] = report_path
        # 拷贝最新 deviations → 门禁目录（逐屏快照，避免 workdir 复用串扰）
        latest = glob.glob(os.path.join(proj, "sim", "ui-autotune", "deviations_*.json"))
        if latest:
            newest = max(latest, key=os.path.getmtime)
            try:
                d = json.load(open(newest, encoding="utf-8"))
                if d.get("screen") == screen:
                    import shutil
                    dst = os.path.join(screen_out_dir, "deviations.json")
                    shutil.copyfile(newest, dst)
                    sr["deviations_file"] = dst
            except (OSError, ValueError):
                pass
        out["screens"].append(sr)

    conv = [s for s in out["screens"] if s.get("result") == "converged"]
    failed = [s for s in out["screens"] if s.get("result") in ("unconverged", "timeout", "failed")]
    cerr = [s for s in out["screens"] if s.get("result") == "config_error"]

    summary = {
        "screens_total": len(out["screens"]),
        "screens_converged": len(conv),
        "screens_failed": len(failed),
        "screens_config_error": len(cerr),
        "shifted_total": sum(s.get("shifted_count") or 0 for s in out["screens"]),
        "missing_total": sum(s.get("missing_count") or 0 for s in out["screens"]),
        "mismatch_total": sum(s.get("mismatch_count") or 0 for s in out["screens"]),
        "dup_total": sum(s.get("dup_count") or 0 for s in out["screens"]),
        "fix_applied_screens": sum(1 for s in out["screens"] if s.get("fix_applied")),
    }
    out["summary"] = summary

    # 升格清单：按 (屏, 类型) 逐类聚合。类型与 failure_types 对齐——
    #   ui_pos_missing（非 optional 缺失，需接线）、ui_pos_shifted_unfixable（迭代耗尽仍 SHIFTED）、
    #   ui_pos_identity_mismatch（位置对但图/文错）、ui_pos_identity_dup（重影/重复创建）。
    # 身份两类是资源/接线层问题，坐标修不了，升格给人工/资源 worker 而非坐标 fix。
    escalation_needed = []
    for s in out["screens"]:
        if s.get("result") != "converged":
            if s.get("shifted_count") and "ui_pos_shifted_unfixable" in failure_types:
                escalation_needed.append({"screen": s["screen"], "type": "ui_pos_shifted_unfixable",
                                          "elements": s.get("shifted", [])})
            missing = [v for v in s.get("missing", []) if not v.get("optional")]
            if missing and "ui_pos_missing" in failure_types:
                escalation_needed.append({"screen": s["screen"], "type": "ui_pos_missing",
                                          "elements": missing})
            if s.get("mismatch") and "ui_pos_identity_mismatch" in failure_types:
                escalation_needed.append({"screen": s["screen"], "type": "ui_pos_identity_mismatch",
                                          "elements": s.get("mismatch", [])})
            if s.get("dup") and "ui_pos_identity_dup" in failure_types:
                escalation_needed.append({"screen": s["screen"], "type": "ui_pos_identity_dup",
                                          "elements": s.get("dup", [])})
    out["escalation"] = {
        "enabled": escalation_enabled,
        "failure_types": failure_types,
        "needed": escalation_needed,
        "note": "enabled=false 时 orchestrator 不 spawn fix-worker，仅记录诊断",
    }

    if cerr:
        out["result"] = "config_error"
        out["reason"] = f"{len(cerr)} 屏配置错误（{'、'.join(s['screen'] for s in cerr)}）"
        _finalize_dashboard(dash_status, dash_lock, out)
        _emit(out, args)
        rc = 2
    elif failed:
        out["result"] = "failed"
        names = "、".join(s["screen"] for s in failed)
        out["reason"] = (f"{len(failed)} 屏未收敛（{names}）：SHIFTED="
                         f"{summary['shifted_total']} MISSING={summary['missing_total']}"
                         f" MISMATCH={summary['mismatch_total']} DUP={summary['dup_total']}；"
                         f"冒烟应标记 g2=skipped_precondition_failed")
        _finalize_dashboard(dash_status, dash_lock, out)
        _emit(out, args)
        rc = 1
    else:
        out["result"] = "passed"
        out["reason"] = (f"全部 {len(conv)} 屏 UI 位置在容差内且身份核证通过"
                         f"（tol=±{tol}px，SHIFTED={summary['shifted_total']} "
                         f"MISSING={summary['missing_total']} MISMATCH={summary['mismatch_total']} "
                         f"DUP={summary['dup_total']}）")
        _finalize_dashboard(dash_status, dash_lock, out)
        _emit(out, args)
        rc = 0

    if progress:
        _stderr_progress_done(out, tol)

    # --serve 独立看板模式：完成后保持在线供人工回看（Ctrl+C / 10 分钟自动关）
    if dash_server is not None:
        _keep_dashboard_alive(dash_server)
    return rc


def _finalize_dashboard(dash_status, dash_lock, out):
    """看板收尾：写最终结论（服务器保持运行，供人工复核）。"""
    if dash_status is None:
        return
    with dash_lock:
        dash_status["state"] = "finished"
        dash_status["result"] = out.get("result")
        dash_status["reason"] = out.get("reason", "")
        dash_status["finished_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _keep_dashboard_alive(dash_server):
    """门禁完成后保持看板在线（Ctrl+C 或 10 分钟自动关），供人工实时/回看。"""
    print("[pc_pos_gate] 门禁完成，看板保持可用（浏览器刷新看最终结果；Ctrl+C 退出，10 分钟后自动关）",
          file=sys.stderr)
    try:
        for _ in range(600):
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            dash_server.shutdown()
        except OSError:
            pass


def _emit(result, args):
    payload = json.dumps(result, ensure_ascii=False, indent=2 if args.out else None)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(payload)
    if args.json or not args.out:
        print(payload if args.json else _human(result))


def _human(r):
    head = f"[U] UI 位置门禁: {r['result']}"
    if r.get("summary"):
        s = r["summary"]
        head += (f" — {s['screens_converged']}/{s['screens_total']} 屏收敛"
                 f"（SHIFTED={s['shifted_total']} MISSING={s['missing_total']}"
                 f" MISMATCH={s['mismatch_total']} DUP={s['dup_total']}）")
    if r.get("reason"):
        head += f"\n  {r['reason']}"
    for s in r.get("screens") or []:
        mark = {"converged": "✓", "unconverged": "✗", "config_error": "!"}.get(s.get("result"), "?")
        head += f"\n  {mark} {s['screen']}: {s.get('result')}"
        if s.get("shifted"):
            head += "  SHIFTED: " + ", ".join(v["id"] for v in s["shifted"][:6])
        if s.get("missing"):
            head += "  MISSING: " + ", ".join(v["id"] for v in s["missing"][:6])
        if s.get("mismatch"):
            head += "  MISMATCH: " + ", ".join(v["id"] for v in s["mismatch"][:6])
        if s.get("dup"):
            head += "  DUP: " + ", ".join(v["id"] for v in s["dup"][:6])
        if s.get("error"):
            head += f"  ({s['error'][:120]})"
    return head


def main():
    ap = argparse.ArgumentParser(
        description="PC 验证：UI 位置门禁（U 组）——逐屏调 ui-autotune 闭环，位置全对才放行冒烟")
    ap.add_argument("--project-root", help="工程根（默认向上探测含 project/ 的目录）")
    ap.add_argument("--screens", nargs="+", help="只跑指定屏（子集诊断，覆盖 params.yaml）")
    ap.add_argument("--timeout", type=int, default=0,
                    help="每屏超时（秒，默认 params.yaml pc_pos_gate.timeout_s=600）")
    ap.add_argument("--no-fix", action="store_true", help="只检测不修复（覆盖 fix/apply）")
    ap.add_argument("--report-dir", help="门禁报告输出目录（默认 <proj>/project/tasks/coding-verify-pc/pos_gate/；编排器应显式传 $PCDIR/pos_gate 落批次目录）")
    ap.add_argument("--out", help="结果 JSON 落盘路径")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON")
    ap.add_argument("--no-progress", action="store_true",
                    help="关闭 stderr 终端实时进度（默认开启；tty 下 \\r 就地刷新，非 tty 只打事件行）")
    ap.add_argument("--serve", nargs="?", type=int, const=8765, default=0,
                    help="启动本地实时看板（默认端口 8765）：http://127.0.0.1:<port>")
    ap.add_argument("--show", action="store_true",
                    help="可视演示：真实 sim 窗口逐屏展示覆盖屏（不检测不修码；可配 --hold/--screens）")
    ap.add_argument("--hold", type=int, default=6, help="--show 每屏窗口保持秒数（默认 6）")
    ap.add_argument("--window", action="store_true",
                    help="真实检测时弹 sim 窗口：逐屏看到正在检测的渲染画面 + 元素判定实时滚动"
                         "（需 X/WSLg，较慢；可叠加 --serve 网页看板）")
    ap.add_argument("--detect-show", action="store_true",
                    help="窗口内检测可视化（推荐）：在 LVGL sim 窗口直接检测并画标注框/结果"
                         "（等价 pc_gate_visualize.py；可配 --screens/--hold）")
    ap.add_argument("--tour", action="store_true",
                    help="单窗口连续巡览（最新）：一次 sim、开机动画仅开场一次，逐屏切页标注"
                         "（等价 pc_gate_tour.py；可配 --screens 只标/--hold）")
    args = ap.parse_args()
    if args.detect_show:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import pc_gate_visualize as _gv
        old = sys.argv
        sys.argv = [a for a in sys.argv if a != "--detect-show"]
        try:
            return _gv.main()
        finally:
            sys.argv = old
    if args.tour:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import pc_gate_tour as _gt
        old = sys.argv
        sys.argv = [a for a in sys.argv if a != "--tour"]
        try:
            return _gt.main()
        finally:
            sys.argv = old
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
