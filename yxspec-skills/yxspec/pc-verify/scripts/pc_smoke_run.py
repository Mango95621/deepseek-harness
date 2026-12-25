#!/usr/bin/env python3
"""PC 功能验证 — 驱动 sim 自带的 smoke 用例集（G2）与注入断言集（G3）。

背景（为什么需要这个脚本）：
  pc-verify 原有 5 个脚本只覆盖 G0 编译 / G1 启动关键词 / S1 进程存活 + 像素断言。
  但被测 sim 工程自身带有两套**真断言**的功能验证设施，此前完全未被编排：
    - SIM_SMOKE=1        63 个用例：CAN 帧注入、BLE/BT 协议帧、MMI 编解码、
                         SWR 需求逐条（FUN-00xx）、跨模块联动。断言 cache +
                         LVGL 对象树文本 + 出站抓包，不是只截图。
    - SIM_INJECT_ASSERT=1  67 条注入断言：cache:N=V / speed=V / battery=V /
                         top:N=V / pixel:x:y:R:G:B:tol。
  两者都以**退出码 = 失败用例数**收口，天然适合做门禁——比 G1 搜关键词强得多。

用法:
  pc_smoke_run.py --mode smoke  --project-root <dir> [--json] [--out <path>]
  pc_smoke_run.py --mode assert --project-root <dir> [--json] [--out <path>]

退出码:
  0  全部用例通过
  1  有用例失败（fail_count > 0）
  2  环境/配置错误（exe 缺失、sim 目录不存在、参数错误）
  3  超时（用例集未在 timeout 内跑完）
"""

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time

# 共享崩溃签名模块（G1/S1/G2·G3 同源判定）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crash_signature  # noqa: E402

# Windows 控制台默认 cp936：中文用例名会乱码/抛 UnicodeEncodeError，
# 编排器因此拿不到结构化结果。统一强制 UTF-8。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

DEFAULT_TIMEOUT = int(os.environ.get("VERIFY_SMOKE_TIMEOUT", "600"))

# 致命关键字（补充证据，判定以退出码为准）已收敛到 crash_signature.py。
# [SMOKE] 12/63  [FC15] 胎压(CAN帧) : PASS
_SMOKE_CASE_RE = re.compile(
    r"^\[SMOKE\]\s+(\d+)/(\d+)\s+(.+?)\s*:\s*(PASS|FAIL)(?:\s*->\s*(.+))?$",
    re.MULTILINE)
_SMOKE_SUMMARY_RE = re.compile(r"结果:\s*通过\s*(\d+)\s*,\s*失败\s*(\d+)\s*,\s*共\s*(\d+)")

# [ASSERT] ====== results: 67 PASS, 0 FAIL, 67 TOTAL ======
_ASSERT_SUMMARY_RE = re.compile(
    r"\[ASSERT\]\s*=+\s*results:\s*(\d+)\s*PASS,\s*(\d+)\s*FAIL,\s*(\d+)\s*TOTAL")
# 实际 G3 逐条输出格式（sim_inject_assert.c）：
#   PASS   1  CAN:info:0                       | any[any=0,exp=0]
# 此前正则期望 [ASSERT] [N/M]... 与实际完全不符 → cases 恒空，审计/明细全丢。
# 修正则匹配 (PASS|FAIL) idx name | msg。
_ASSERT_CASE_RE = re.compile(
    r"^(PASS|FAIL)\s+(\d+)\s+(.+?)\s*\|\s*(.*)$",
    re.MULTILINE)

# =====================================================================
# JSON 行通道 — SIM 输出格式漂移的最终解（SKILL.md「已知风险」roadmap 落地）
# 契约（SIM 侧在 printf 人类可读行之后追加一行 JSON；字段见下方注释）：
#   用例行: {"type":"smoke_case","idx":12,"total":63,"name":"FC15 胎压(CAN帧)",
#             "result":"PASS","msg":""}
#           {"type":"assert_case","idx":1,"name":"CAN:info:0","result":"PASS",
#             "msg":"any[any=0,exp=0]"}
#   汇总行: {"type":"smoke_summary","passed":63,"failed":0,"total":63}
#           {"type":"assert_summary","passed":67,"failed":0,"total":67}
# 免疫空格/ANSI 色码/字段顺序漂移；regex 通道仅作历史 SIM 二进制兜底。
# =====================================================================
_JSON_CASE_TYPES = {"smoke": "smoke_case", "assert": "assert_case"}
_JSON_SUMMARY_TYPES = {"smoke": "smoke_summary", "assert": "assert_summary"}


def _parse_json_lines(text, mode):
    """JSON 行优先通道：逐行尝试 json.loads，命中契约 type 即结构化。

    返回 (cases, summary)；summary 为 None 时计数以逐行统计为准。
    """
    case_type = _JSON_CASE_TYPES[mode]
    summary_type = _JSON_SUMMARY_TYPES[mode]
    cases = []
    summary = None
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or "type" not in obj:
            continue
        t = obj.get("type")
        if t == case_type:
            cases.append({
                "idx": int(obj.get("idx") or 0),
                "total": int(obj.get("total") or 0),
                "name": str(obj.get("name") or ""),
                "result": str(obj.get("result") or "").upper(),
                "msg": str(obj.get("msg") or ""),
            })
        elif t == summary_type:
            summary = obj
    return cases, summary

MODES = {
    "smoke": {
        "env": {"SIM_SMOKE": "1", "SIM_AUTO_EXIT": "1"},
        "group": "G2",
        "label": "冒烟功能用例",
        "suite_key": "smoke",           # params.yaml func_suites 下的键名
    },
    "assert": {
        "env": {"SIM_INJECT_ASSERT": "1", "SIM_AUTO_EXIT": "1"},
        "group": "G3",
        "label": "注入断言用例",
        "suite_key": "inject_assert",   # 规范名（历史键名 "assert" 由 _load_func_suites 归一）
    },
}


def find_project_root():
    """从脚本位置向上查找工程根目录（与 pc_build_check.py 同策略）。"""
    d = os.path.dirname(os.path.abspath(__file__))
    for _ in range(6):
        if os.path.isdir(os.path.join(d, "project")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return os.getcwd()


def _load_params(proj):
    """读 project/params.yaml 的 pc_sim 节（行解析子集，不依赖 PyYAML）。

    与 pc_build_check._load_params 保持同一解析口径：顶层键 pc_sim 下的
    标量项与嵌套一层的 map（target / pid_path / smoke）。
    """
    path = os.path.join(proj, "project", "params.yaml")
    cfg = {}
    if not os.path.isfile(path):
        return cfg
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return cfg

    in_pc_sim = False
    sub = None
    for raw in lines:
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()
        if indent == 0:
            in_pc_sim = stripped.startswith("pc_sim:")
            sub = None
            continue
        if not in_pc_sim or ":" not in stripped:
            continue
        key, _, val = stripped.partition(":")
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if indent <= 2:
            sub = key if not val else None
            if val:
                cfg[key] = val
        elif sub and val:
            cfg.setdefault(sub, {})[key] = val
    return cfg


def _parse_inline_dict(s):
    """解析内联 YAML dict：`{SIM_SMOKE: "1", SIM_AUTO_EXIT: "1"}` → dict。"""
    d = {}
    for m in re.finditer(r'(\w+)\s*:\s*"?([^",}]+)"?', s):
        d[m.group(1).strip()] = m.group(2).strip()
    return d


def _load_func_suites(proj):
    """读 params.yaml 的 pc_sim.func_suites（smoke/assert 的 enabled/env/timeout_s/spec_file）。

    契约：params.yaml 声明了，但旧实现用硬编码 env 从不读它。这里按缩进解析
    两级 map（func_suites.<mode>），env 支持内联 dict。
    """
    path = os.path.join(proj, "project", "params.yaml")
    suites = {}
    if not os.path.isfile(path):
        return suites
    try:
        lines = open(path, encoding="utf-8", errors="replace").readlines()
    except OSError:
        return suites
    in_func = False
    cur = None
    for raw in lines:
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()
        if ":" not in stripped:
            continue
        key, _, val = stripped.partition(":")
        key = key.strip()
        val = val.strip()
        if indent == 0:
            # 顶层键（pc_sim 等）
            in_func = False
            cur = None
            continue
        if indent <= 2:
            # pc_sim 直接子项：func_suites 在此层
            in_func = (key == "func_suites")
            cur = None
            continue
        if not in_func:
            continue
        if indent <= 4:
            # func_suites 子项：smoke / inject_assert（规范名；"assert" 为历史键名别名，
            # 文档/schema/orchestrator 均用 inject_assert——照文档写的配置不能静默失效）
            if key in ("smoke", "inject_assert", "assert"):
                cur = "smoke" if key == "smoke" else "inject_assert"
                suites.setdefault(cur, {})
            else:
                cur = None
        elif cur:
            if key == "env" and val.startswith("{"):
                suites[cur]["env"] = _parse_inline_dict(val)
            else:
                suites[cur][key] = val.strip('"')
    return suites


def _shlex(p):
    """Windows 盘符路径 → WSL /mnt/<drive>/ 形式并 bash 引用（供 `wsl bash -lc` 内联）。"""
    p = os.path.normpath(p)
    if not p.startswith("/") and os.path.splitdrive(p)[0]:
        drive, rest = os.path.splitdrive(p)
        p = "/mnt/{}{}".format(drive[0].lower(), rest.replace("\\", "/"))
    return shlex.quote(p)


def _resolve_exe(proj, cfg, platform, override):
    """定位 sim 可执行文件：--exe 显式指定 > params.yaml 推导。

    布局优先级（2026-08-24 方案A）：
      1. pc_sim.platform_dir 非空 → <proj>/<platform_dir>/<build_dir>/<exe_name>
         （新布局：平台层 pc_sim/ 与业务根平级）
      2. 回退旧布局 root_anchor + "sim" 子目录（baseline 布局）
    跨平台回退：请求平台 exe 不存在时试另一平台（Windows 宿主常跑 WSL Linux ELF）。
    """
    if override:
        return os.path.abspath(override)
    # 必填 guard（2026-09-07 可移植性）：exe_name 缺位返回 None，
    # 由 run() 判 config_error——不再回退项目历史命名（旧 pc_sim 回退会误导排查方向）。
    if not cfg.get("exe_name"):
        return None
    last = None
    for pf in (platform, "linux" if platform == "win" else "win"):
        exe_name = cfg.get("exe_name")
        if pf == "win" and not exe_name.lower().endswith(".exe"):
            exe_name += ".exe"
        if pf != "win" and exe_name.lower().endswith(".exe"):
            exe_name = exe_name[:-4]
        build_dir = cfg.get("build_dir") or "build"
        if isinstance(build_dir, dict):
            build_dir = build_dir.get(pf) or "build"

        platform_dir = cfg.get("platform_dir") or ""
        if platform_dir:
            candidates = [os.path.join(proj, platform_dir, build_dir, exe_name)]
        else:
            # 旧布局：root_anchor 指向业务根，sim 目录是它的子目录。
            # root_anchor 可能是相对（相对固件仓库）或绝对路径。
            anchor = cfg.get("root_anchor") or ""
            candidates = []
            if anchor:
                if os.path.isabs(anchor):
                    candidates.append(os.path.join(anchor, "sim", build_dir, exe_name))
                else:
                    candidates.append(os.path.join(proj, anchor, "sim", build_dir, exe_name))
            candidates.append(os.path.join(proj, build_dir, exe_name))
        for c in candidates:
            if os.path.isfile(c):
                return os.path.abspath(c)
        last = candidates[0]
    return os.path.abspath(last)


def _scan_fatal(text):
    """致命关键字补充证据（判定以退出码为准）。统一走 crash_signature。"""
    return [{"pattern": h["pattern"], "context": h["context"]}
            for h in crash_signature.scan_crash(text, tail_bytes=0)]


def _parse_smoke(text):
    # JSON 通道优先（SIM 结构化输出）；零命中回退 regex 兜底历史二进制。
    cases, summary = _parse_json_lines(text, "smoke")
    if cases:
        passed = sum(1 for c in cases if c["result"] == "PASS")
        failed = sum(1 for c in cases if c["result"] == "FAIL")
        total = len(cases)
        # 优先采信 sim 汇总行（用例可能因崩溃提前中断，逐行统计会偏少）
        if summary:
            passed = int(summary.get("passed", passed))
            failed = int(summary.get("failed", failed))
            total = int(summary.get("total", total))
        return cases, passed, failed, total
    cases = [
        {"idx": int(m.group(1)), "total": int(m.group(2)),
         "name": m.group(3).strip(), "result": m.group(4),
         "msg": (m.group(5) or "").strip()}
        for m in _SMOKE_CASE_RE.finditer(text)
    ]
    passed = sum(1 for c in cases if c["result"] == "PASS")
    failed = sum(1 for c in cases if c["result"] == "FAIL")
    total = len(cases)
    # 优先采信 sim 自己打印的汇总行（用例可能因崩溃提前中断，逐行统计会偏少）
    m = _SMOKE_SUMMARY_RE.search(text)
    if m:
        passed, failed, total = int(m.group(1)), int(m.group(2)), int(m.group(3))
    return cases, passed, failed, total


def _parse_assert(text):
    # JSON 通道优先；零命中回退 regex 兜底历史二进制。
    cases, summary = _parse_json_lines(text, "assert")
    if cases:
        passed = sum(1 for c in cases if c["result"] == "PASS")
        failed = sum(1 for c in cases if c["result"] == "FAIL")
        total = len(cases)
        if summary:
            passed = int(summary.get("passed", passed))
            failed = int(summary.get("failed", failed))
            total = int(summary.get("total", total))
        return cases, passed, failed, total
    # 新格式：PASS|FAIL idx name | msg（无 [ASSERT] [N/M] 前缀）
    cases = [
        {"idx": int(m.group(2)), "total": 0,
         "name": m.group(3).strip(), "result": m.group(1),
         "msg": (m.group(4) or "").strip()}
        for m in _ASSERT_CASE_RE.finditer(text)
    ]
    passed = failed = total = 0
    m = _ASSERT_SUMMARY_RE.search(text)
    if m:
        passed, failed, total = int(m.group(1)), int(m.group(2)), int(m.group(3))
    else:
        passed = sum(1 for c in cases if c["result"] == "PASS")
        failed = sum(1 for c in cases if c["result"] == "FAIL")
        total = len(cases)
    return cases, passed, failed, total


def _format_drift_suspect(text, mode):
    """日志含旧格式特征但 JSON/regex 双通道均未命中 → 疑似 SIM 输出格式漂移。

    比笼统的"未解析到任何用例输出"多给一层诊断：问题大概率在 SIM 侧
    printf 格式变更（ANSI 色码/字段增删/前缀改动），而非环境变量、资源
    路径等运行前提——后者表现为日志里根本没有用例行特征。
    """
    if mode == "smoke":
        return "[SMOKE]" in text
    return bool(re.search(r"^(?:PASS|FAIL)\s+\d+", text, re.MULTILINE))


def run(args):
    proj = args.project_root or find_project_root()
    spec = MODES[args.mode]
    cfg = _load_params(proj)
    exe = _resolve_exe(proj, cfg, args.platform, args.exe)

    if exe is None:
        result = {"group": spec["group"], "mode": args.mode, "result": "config_error",
                  "reason": "params.yaml 缺 pc_sim.exe_name（且未 --exe 显式指定）——"
                            "先跑 init_pc_verify.sh 生成骨架并补全"}
        _emit(result, args)
        return 2

    if not os.path.isfile(exe):
        result = {"group": spec["group"], "mode": args.mode, "result": "config_error",
                  "reason": f"可执行文件不存在: {exe}（先跑 G0 编译）", "exe": exe}
        _emit(result, args)
        return 2

    # func_suites 契约：params.yaml pc_sim.func_suites.<suite_key> 可配置 enabled/env/timeout_s
    suite_key = spec.get("suite_key", args.mode)
    suite_cfg = _load_func_suites(proj).get(suite_key) or {}
    if str(suite_cfg.get("enabled", "true")).lower() in ("false", "no", "0"):
        result = {"group": spec["group"], "mode": args.mode, "result": "skipped",
                  "reason": f"params.yaml pc_sim.func_suites.{suite_key}.enabled=false → 跳过"}
        _emit(result, args)
        return 0

    # 载体前置守卫（B' 纪律 2026-09-08）：用例文件缺失 ≠ 代码 bug——config_error 停，
    # 指引 pc-testcase-gen 生成期，禁止落进"空集=失败"→fix loop 的错误路由。
    spec_file = suite_cfg.get("spec_file")
    if spec_file:
        sf_cands = [spec_file] if os.path.isabs(spec_file) else [
            os.path.join(proj, spec_file),
            os.path.join(os.path.dirname(os.path.dirname(exe)), spec_file),
        ]
        if not any(os.path.isfile(sf) for sf in sf_cands):
            result = {"group": spec["group"], "mode": args.mode, "result": "config_error",
                      "reason": f"用例载体缺失: {spec_file}（params 声明的 spec_file 不存在）——"
                                f"开启 {suite_key} 前先经 pc-testcase-gen 从真理源生成"
                                f"（SWR 需求行号+协议原文+cmd_id_map，过 pc_assert_audit），"
                                f"或关闭 func_suites.{suite_key}.enabled 跳过本组"}
            _emit(result, args)
            return 2

    # 用例集读取 sim/ 下的相对路径资源（inject_assert.txt 等），cwd 必须是 sim 工程根，
    # 即 exe 所在 build 目录的上一级。
    cwd = os.path.dirname(os.path.dirname(exe)) or "."
    if not os.path.isdir(cwd):
        cwd = os.path.dirname(exe) or "."

    env = os.environ.copy()
    # 全局运行环境（params.yaml pc_sim.run_env，标量口径 "K=V ..."）。
    # 默认以 gear 世界（SIM_GEAR=1）运行；该键缺失（sim 无 gear 支持）→ 主世界回退。
    # suite env（func_suites.<key>.env）在后覆盖同名键。
    run_env = _load_params(proj).get("run_env")
    if isinstance(run_env, str):
        for _kv in run_env.split():
            if "=" in _kv:
                k, v = _kv.split("=", 1)
                env[k.strip()] = v.strip()
    if isinstance(suite_cfg.get("env"), dict):
        env.update(suite_cfg["env"])          # params.yaml 覆盖
    else:
        env.update(spec["env"])               # 默认硬编码
    # WSL 包装需内联前缀的套件环境变量（仅 SIM_*/SDL_*，WSL 不传 Windows env；SDL dummy 保证无头）
    smoke_env = dict(suite_cfg.get("env")) if isinstance(suite_cfg.get("env"), dict) else dict(spec["env"])
    smoke_env.setdefault("SDL_VIDEODRIVER", "dummy")
    # timeout_s 覆盖（params.yaml > --timeout > 环境变量默认）
    if suite_cfg.get("timeout_s"):
        args.timeout = int(suite_cfg["timeout_s"])
    # Windows：把 gcc 所在 bin 目录 prepend 到 PATH，保证运行期 DLL 可解析
    # （与 pc_run.py:_build_run_env 同源处理）。
    if sys.platform == "win32":
        import shutil
        dll_dir = os.environ.get("PC_TWINS_DLL_DIR", "")
        if not dll_dir:
            gcc = shutil.which("gcc")
            dll_dir = os.path.dirname(gcc) if gcc else ""
        if dll_dir and os.path.isdir(dll_dir):
            env["PATH"] = dll_dir + os.pathsep + env.get("PATH", "")

    log_path = args.log_file or os.path.join(proj, f"{args.mode}_run.log")
    os.makedirs(os.path.dirname(os.path.abspath(log_path)) or ".", exist_ok=True)

    start = time.time()
    timed_out = False
    try:
        with open(log_path, "w", encoding="utf-8", errors="replace") as fh:
            if os.name == "nt" and not exe.lower().endswith(".exe"):
                # Windows 宿主 + WSL Linux ELF：包 `wsl bash -lc`。WSL 内用 timeout 界定
                # sim（Windows 侧杀 wsl.exe 不传播到 Linux 子进程）；env 须内联前缀
                # （WSL 不传任意 Windows 环境变量，且 $VAR 在 Windows→WSL 边界会被吞）。
                env_prefix = " ".join(
                    "{}={}".format(k, shlex.quote(str(v))) for k, v in smoke_env.items())
                inner = "cd {} && {} timeout {} {}".format(
                    _shlex(cwd), env_prefix, args.timeout, _shlex(exe))
                proc = subprocess.run(["wsl", "bash", "-lc", inner], stdout=fh,
                                      stderr=subprocess.STDOUT, timeout=args.timeout + 30)
            else:
                proc = subprocess.run([exe], cwd=cwd, env=env, stdout=fh,
                                      stderr=subprocess.STDOUT, timeout=args.timeout)
        rc = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        rc = None
    elapsed = round(time.time() - start, 1)

    try:
        with open(log_path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        text = ""

    if args.mode == "smoke":
        cases, passed, failed, total = _parse_smoke(text)
    else:
        cases, passed, failed, total = _parse_assert(text)

    fatal = _scan_fatal(text)

    # 断言强度护栏（仅 smoke 模式；G3 的断言写在 inject_assert.txt 里，逐条显式，
    # 不存在"零断言用例"这一形态）。静态扫描用例源码，标注每条用例的断言等级。
    audit_stats = None
    if args.mode == "smoke" and cases and not args.no_assert_audit:
        try:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import pc_assert_audit as _audit
            src = args.case_source or _audit.find_case_source(exe, proj)
            table = _audit.audit_case_source(src)
            if table:
                cases, audit_stats = _audit.annotate(cases, table)
                audit_stats["source"] = src
                warn = _audit.format_warning(audit_stats)
                if warn:
                    print(warn, file=sys.stderr)
        except Exception as e:  # noqa: BLE001 — 护栏失效不得阻断主判定
            audit_stats = {"error": f"{type(e).__name__}: {e}"}

    if timed_out:
        result = {
            "group": spec["group"], "mode": args.mode, "result": "timeout",
            "reason": f"用例集未在 {args.timeout}s 内跑完（已跑 {passed} 通过 / {failed} 失败）",
            "passed": passed, "failed": failed, "total": total,
            "elapsed_s": elapsed, "log_file": log_path,
            "fatal_hits": fatal, "cases": cases,
        }
        _emit(result, args)
        return 3

    # 判定口径：退出码即失败用例数（sim 侧 SIM_AUTO_EXIT 契约）。
    # 但退出码单独不可信——进程可能在跑完前崩溃而返回 0 以外的信号码，
    # 或日志汇总与退出码不一致。三者取严：任一指示失败即判失败。
    exit_says_fail = rc != 0
    log_says_fail = failed > 0
    no_cases = total == 0
    ok = not (exit_says_fail or log_says_fail or no_cases or fatal)

    result = {
        "group": spec["group"], "mode": args.mode,
        "result": "passed" if ok else "failed",
        "passed": passed, "failed": failed, "total": total,
        "exit_code": rc, "elapsed_s": elapsed, "log_file": log_path,
        "fatal_hits": fatal,
        "failed_cases": [c for c in cases if c["result"] == "FAIL"],
        "cases": cases,
    }
    if no_cases:
        # 一条用例都没解析到 = 用例集根本没跑起来（环境变量没生效 / 资源路径错 /
        # 二进制不含用例集）。若此时还判 passed，就是最危险的空集恒真漏检。
        if _format_drift_suspect(text, args.mode):
            result["reason"] = (
                f"日志含旧格式特征但 JSON/regex 双通道均未命中（{spec['label']}）："
                f"疑似 SIM 输出格式变更（ANSI 色码 / 字段增删 / 前缀改动）。"
                f"契约见 pc-verify SKILL.md「已知风险」JSON 行通道；"
                f"若 SIM 已输出 JSON 行仍未命中，请检查 log_file={log_path} 首条用例行")
        else:
            result["reason"] = (
                f"未解析到任何用例输出（{spec['label']}）：检查 cwd={cwd} 是否为 sim 工程根、"
                f"该 exe 是否编入用例集、环境变量 {list(spec['env'])} 是否生效")
    elif not ok:
        result["reason"] = f"{failed}/{total} 用例失败"

    if audit_stats:
        result["assert_audit"] = audit_stats
        n_d = len(audit_stats.get("no_assertion_cases", []))
        # 默认只标注不改判（存量 8 个零断言用例需逐步补，一刀切会让门禁常红）；
        # --fail-on-noassert 供收敛期使用。
        if n_d and args.fail_on_noassert:
            result["result"] = "failed"
            result["reason"] = (
                f"--fail-on-noassert：{n_d} 个用例零断言，"
                f"其 PASS 不构成功能正确性证据（{', '.join(audit_stats['no_assertion_cases'][:5])}"
                f"{' …' if n_d > 5 else ''}）")
            _emit(result, args)
            return 1

    _emit(result, args)
    return 0 if ok else 1


def _emit(result, args):
    payload = json.dumps(result, ensure_ascii=False, indent=2 if args.out else None)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(payload)
    if args.json or not args.out:
        print(payload if args.json else _human(result))


def _human(r):
    head = f"[{r['group']}] {MODES[r['mode']]['label']}: {r['result']}"
    if r.get("total"):
        head += f" — {r.get('passed', 0)}/{r['total']} 通过"
    a = r.get("assert_audit") or {}
    if a.get("graded_total"):
        head += (f"\n  断言强度：A {a['A']} 强 / B {a['B']} 仅数据层 / D {a['D']} 零断言"
                 f"（强断言占 {a.get('effective_pct', 0)}%）")
    if r.get("reason"):
        head += f"\n  {r['reason']}"
    for c in (r.get("failed_cases") or [])[:10]:
        head += f"\n  ✗ [{c['idx']}/{c['total']}] {c['name']}" + (f" -> {c['msg']}" if c["msg"] else "")
    return head


def main():
    ap = argparse.ArgumentParser(
        description="PC 功能验证：驱动 sim 自带 smoke（G2）/ 注入断言（G3）用例集")
    ap.add_argument("--mode", choices=sorted(MODES), required=True,
                    help="smoke=SIM_SMOKE 冒烟用例集；assert=SIM_INJECT_ASSERT 注入断言集")
    ap.add_argument("--project-root", help="工程根（默认向上探测含 project/ 的目录）")
    ap.add_argument("--platform", choices=["win", "linux"],
                    default="win" if sys.platform == "win32" else "linux")
    ap.add_argument("--exe", help="显式指定 sim 可执行文件（默认由 params.yaml 推导）")
    ap.add_argument("--log-file", help="用例集 stdout 落盘路径")
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT,
                    help=f"用例集超时（秒，默认 {DEFAULT_TIMEOUT}，环境变量 VERIFY_SMOKE_TIMEOUT 可覆盖）")
    ap.add_argument("--out", help="结果 JSON 落盘路径")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON")
    ap.add_argument("--no-assert-audit", action="store_true",
                    help="关闭断言强度静态审计（默认开启，仅 smoke 模式生效）")
    ap.add_argument("--case-source",
                    help="用例源码路径（默认由 exe 推导 <sim>/src/sim_smoke_cases.c）")
    ap.add_argument("--fail-on-noassert", action="store_true",
                    help="把「零断言用例」提升为硬失败。默认仅告警——存量零断言用例"
                         "需逐条补断言，一刀切会让门禁常红；收敛期再开")
    return run(ap.parse_args())


if __name__ == "__main__":
    sys.exit(main())
