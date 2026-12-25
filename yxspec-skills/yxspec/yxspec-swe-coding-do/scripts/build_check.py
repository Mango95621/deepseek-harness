#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
编译验证脚本（多平台产物门控；平台来源见下）

判定模型（三层门控，以**当前平台**的编译产物为基准）：
  PASSED  = exit==0 ∧ L0+L1 产物全齐
  FAILED  = exit≠0 ∨ L0/L1 任一缺失（独立于编译退出码，抓 [WARN] 吞错）
  清理通过 = clean 后构建产物目录实际不存在（实证校验，不信退出码）
  OTA 包缺失仅 INFO 提示，不计成败

平台来源（按序，首个命中即停）：
  ① --platform <id>                 显式指定（未知 id 报错 rc=2）
  ② project/config/yxspec.json      有 .platform 字段则用它；否则全文关键词扫描
  ③ 未配置平台 → 报错 rc=2（须先在 PLATFORMS 登记平台产物集并在项目中声明）

两种构建器：
  build.py 工程：发现工程 build.py 并以 python 调用，产物门控在 _build/；
  原生 make 工程（profile 声明 native）：无 build.py，source 工具链环境脚本
    （环境变量 NATIVE_BUILD_ENV_SETUP）后执行 profile 指定的 build_script，
    产物门控在 profile 指定的产物路径。

依赖：仅 Python 标准库
"""

import glob
import hashlib
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

# 强制 stdout/stderr 使用 UTF-8，避免 Windows GBK 环境乱码
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


# ============================================================
# 1. 过滤规则（已删除旧 bat/make 兼容关键词：BUILD SUCCESSFUL/FAILED/FIRMWARE BUILD/Baseline）
# ============================================================

# 层1：build.py 框架行（始终实时打印）
_RE_TIER1 = re.compile(
    r'\[INFO\]|\[OK\]|\[ERROR\]|\[WARN\]'
    r'|Build ALL completed|APP build completed|Firmware build completed'
    r'|Starting full build|Creating static library'
    r'|Library:|Output:|Copied to SDK'
)

# 层2：GCC 错误关键词
_RE_ERROR = re.compile(
    r'\berror\b|undefined reference|fatal error'
    r'|no such file or directory|cannot find|multiple definition',
    re.IGNORECASE
)

# 层3：GCC 警告关键词
_RE_WARNING = re.compile(r'\bwarning\b', re.IGNORECASE)


def is_tier1(line):
    """判断是否为框架行（始终保留）"""
    return bool(_RE_TIER1.search(line))


def is_error_line(line):
    """判断是否为 GCC 错误行（排除框架自身的 [ERROR] 行）"""
    if is_tier1(line):
        return False
    return bool(_RE_ERROR.search(line))


def is_warning_line(line):
    """判断是否为 GCC 警告行（排除框架自身的 [WARN] 行）"""
    if is_tier1(line):
        return False
    return bool(_RE_WARNING.search(line))


# ============================================================
# 2. 平台产物集（可被 --platform / config 选择）
# ============================================================
# 平台来源（按序，首个命中即停）：
#   ① --platform <id>                  显式指定
#   ② project/config/yxspec.json       有 .platform 字段则用它；否则全文关键词扫描
#   ③ 未配置平台 → 报错（须先登记平台）
# 新增平台 = 在 PLATFORMS 加一条（keywords 供 config 关键词扫描用）。

PLATFORMS = {}

# 未配置平台时的兜底（空字符串表示必须显式配置平台）
DEFAULT_PLATFORM = ""
CONFIG_REL = "project/config/yxspec.json"

# APP-only 模式（--build-app）只校验单件核心产物（L0 子集）；平台表 app_only 优先
APP_ONLY_ARTIFACT = "libGPS.a"


def verify_artifacts(build_dir, mode, platform_id):
    """
    校验产物完整性（清单取自 PLATFORMS[platform_id]）。

    返回 dict:
      checked    : [{name, layer, exists, size_kb}]
      missing    : [str]  L0/L1 缺失项（硬失败），格式 "name [Lx]"
      release_zip: str|None  匹配到的 yx001-*.zip（最新）
      l2_missing : bool  OTA 包是否缺失（INFO，不计 missing）
    """
    build_dir = Path(build_dir)
    checked = []
    missing = []
    prof = PLATFORMS[platform_id]

    if mode == "--build-app":
        targets = [(prof.get("app_only", APP_ONLY_ARTIFACT), "L0")]
    else:  # --build-all / --rebuild
        targets = ([(f, "L0") for f in prof["l0"]]
                   + [(f, "L1") for f in prof["l1"]])

    for name, layer in targets:
        p = build_dir / name
        exists = p.exists()
        size_kb = round(p.stat().st_size / 1024, 1) if exists else 0.0
        checked.append({"name": name, "layer": layer, "exists": exists, "size_kb": size_kb})
        if not exists:
            missing.append(f"{name} [{layer}]")

    release_zip = None
    l2_missing = False

    if mode != "--build-app":
        rz_glob = prof.get("release_zip_glob")
        # release zip 动态匹配（如 yx001-*.zip），缺失算 L1 硬失败；None = 该平台无此概念
        if rz_glob:
            rzs = sorted(build_dir.glob(rz_glob),
                         key=lambda p: p.stat().st_mtime if p.exists() else 0)
            if rzs:
                rz = rzs[-1]
                release_zip = rz.name
                checked.append({"name": release_zip, "layer": "L1", "exists": True,
                                "size_kb": round(rz.stat().st_size / 1024, 1)})
            else:
                missing.append("{ver}.zip (%s) [L1]" % rz_glob)

        # L2: OTA 包（INFO，不计 missing）
        if not list(build_dir.glob(prof["l2_glob"])):
            l2_missing = True

    return {"checked": checked, "missing": missing,
            "release_zip": release_zip, "l2_missing": l2_missing}


def verify_clean(top_dir):
    """
    实证校验清理结果（不信退出码）：检查 _build/ 与 _temp/ 是否实际不存在或为空。

    返回残留目录名列表（空列表 = 清理干净）。
    """
    leftovers = []
    for d in ("_build", "_temp"):
        p = Path(top_dir) / d
        if p.exists() and any(p.iterdir()):
            leftovers.append(d + "/")
    return leftovers


def verify_clean_native(app_root, triple="arm-linux-gnueabi"):
    """
    原生 make 工程（mpu）清理实证：out/<triple>/ 与各模块 build/<triple>-release/
    均不存在或为空才算干净（make clean 删模块 build 目录，--clean-all 另删 out/<triple>/）。
    """
    leftovers = []
    out_p = Path(app_root) / "out" / triple
    if out_p.exists() and any(out_p.iterdir()):
        leftovers.append(f"out/{triple}/")
    for p in Path(app_root).rglob(f"{triple}-release"):
        if p.is_dir() and p.parent.name == "build" and any(p.iterdir()):
            leftovers.append(str(p.relative_to(app_root)) + "/")
    return leftovers


# ============================================================
# 2.5 原生 make 工程：工具链环境脚本由环境变量 NATIVE_BUILD_ENV_SETUP 指定
# ============================================================


def native_env_setup():
    return os.environ.get("NATIVE_BUILD_ENV_SETUP", "").strip()


# ============================================================
# 3. 产物大小基线 / 回归检测
# ============================================================

BASELINE_DIR = Path(__file__).resolve().parent / "baselines"
BASELINE_THRESHOLD = 0.5  # ±50% 外报告


def _baseline_key(build_py_path):
    """工程标识：build.py/工程根 绝对路径 hash，多工程隔离（不同 worktree / 平台不串）。"""
    return hashlib.md5(str(Path(build_py_path).resolve()).encode()).hexdigest()[:12]


def load_baseline(key):
    """读取基线；返回 dict 或 None（无基线=首次）。"""
    f = BASELINE_DIR / f"{key}.json"
    if f.exists():
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return None


def save_baseline(key, sizes):
    """写入基线（仅在编译成功后调用）。"""
    try:
        BASELINE_DIR.mkdir(parents=True, exist_ok=True)
        f = BASELINE_DIR / f"{key}.json"
        f.write_text(json.dumps(sizes, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


def diff_baseline(baseline, current):
    """
    对比当前大小与基线，返回超阈值波动项。
    返回 [{name, baseline_kb, current_kb, delta_pct}]（仅 |delta|>THRESHOLD）。
    """
    diffs = []
    for name, cur in current.items():
        base = baseline.get(name)
        if not base or base <= 0:
            continue
        delta = (cur - base) / base
        if abs(delta) > BASELINE_THRESHOLD:
            diffs.append({
                "name": name,
                "baseline_kb": round(base, 1),
                "current_kb": round(cur, 1),
                "delta_pct": round(delta * 100, 1),
            })
    return diffs


# ============================================================
# 4. GCC 错误 / 警告解析（结构化，供 --json 消费）
# ============================================================

_ANSI_RE = re.compile(r'\x1b\[[0-9;]*m')

# GCC / Clang 错误行：file:line:col: error: msg  /  file:line: error: msg
_GCC_ERROR_RE = (
    re.compile(r'^(?P<file>(?:[A-Za-z]:[^:]+|[^:]+?)):(?P<line>\d+):(?P<col>\d+):\s*(?:fatal\s+)?error:\s*(?P<msg>.*)$'),
    re.compile(r'^(?P<file>(?:[A-Za-z]:[^:]+|[^:]+?)):(?P<line>\d+):\s*(?:fatal\s+)?error:\s*(?P<msg>.*)$'),
)
# ld 链接错误
_LD_REF_RE = re.compile(
    r'^(?:[^:]+:\s+)?(?P<file>[^:\s][^:\s]*\.[oc]\w*)(?::\([^)]+\))?:\s*(?P<msg>undefined reference to .*)$'
)

_CATEGORY_RULES = (
    (re.compile(r"undefined reference to[\s`']+([^\s`']+)", re.IGNORECASE),
     'undefined_reference', 1),
    (re.compile(r"implicit declaration of function\s+['`]([^'`]+)['`]"),
     'implicit_declaration', 1),
    (re.compile(r"['`]([^'`]+)['`]\s+undeclared", re.IGNORECASE),
     'undeclared_identifier', 1),
    (re.compile(
        r"(?:too few arguments|too many arguments|incompatible argument|"
        r"passing argument).*?(?:to function|of)\s+['`]([^'`]+)['`]"),
     'argument_mismatch', 1),
    (re.compile(
        r"(?:incompatible types?|invalid conversion|cannot convert|"
        r"assignment to .* from incompatible)", re.IGNORECASE),
     'incompatible_type', -1),
    (re.compile(r"(?:redefinition|multiple definition) of\s+['`]([^'`]+)['`]"),
     'multiple_definition', 1),
    (re.compile(r"['`<]?([^'`>:\s]+\.h)['`>]?:\s*No such file or directory"),
     'header_not_found', 1),
    (re.compile(r"No such file or directory"),
     'header_not_found', -1),
)


def _classify_msg(msg):
    for pat, cat, idx in _CATEGORY_RULES:
        m = pat.search(msg)
        if m:
            sym = m.group(idx) if idx > 0 else ''
            return cat, sym
    return 'other', ''


def parse_gcc_errors(all_lines):
    """提取结构化错误条目 list[{file, line, col, category, symbol, message}]。"""
    errors = []
    seen = set()
    for raw in all_lines:
        line = _ANSI_RE.sub('', raw).rstrip()
        if not line:
            continue
        parsed = None
        for pat in _GCC_ERROR_RE:
            m = pat.match(line)
            if m:
                d = m.groupdict()
                parsed = {
                    'file': d['file'].strip(),
                    'line': int(d['line']),
                    'col': int(d.get('col') or 0),
                    'message': d['msg'].strip(),
                }
                break
        if parsed is None:
            m = _LD_REF_RE.match(line)
            if m:
                d = m.groupdict()
                parsed = {
                    'file': d['file'].strip(),
                    'line': 0, 'col': 0,
                    'message': d['msg'].strip(),
                }
        if parsed is None:
            continue
        key = (parsed['file'], parsed['line'], parsed['col'], parsed['message'][:80])
        if key in seen:
            continue
        seen.add(key)
        category, symbol = _classify_msg(parsed['message'])
        parsed['category'] = category
        parsed['symbol'] = symbol
        errors.append(parsed)
    return errors


def parse_gcc_warnings(all_lines):
    """轻量提取 GCC 编译警告（file:line: warning:），与框架 [WARN] 区分。"""
    warns = []
    seen = set()
    pat = re.compile(r'^(?P<file>.+?):(?P<line>\d+):(?:\d+:)?\s*warning:\s*(?P<msg>.*)$')
    for raw in all_lines:
        line = _ANSI_RE.sub('', raw).rstrip()
        if 'warning' not in line.lower():
            continue
        m = pat.match(line)
        if not m:
            continue
        d = m.groupdict()
        key = (d['file'], d['line'], d['msg'][:80])
        if key in seen:
            continue
        seen.add(key)
        warns.append({
            'file': d['file'].strip(),
            'line': int(d['line']),
            'message': d['msg'].strip(),
        })
    return warns


def parse_framework_warns(all_lines):
    """
    提取 build.py 框架 [WARN] 行（产物/流程异常信号，如打包失败、LittleFS 失败）。
    与 GCC 编译警告区分——这些往往意味着产物缺失，是判定盲区的关键来源。
    返回去重后的 [str]。
    """
    warns = []
    seen = set()
    for raw in all_lines:
        clean = _ANSI_RE.sub('', raw).strip()
        if clean.startswith('[WARN]'):
            msg = clean[len('[WARN]'):].strip()
            if msg and msg not in seen:
                seen.add(msg)
                warns.append(msg)
    return warns


# ============================================================
# 5. 编译执行
# ============================================================

def compute_project_root():
    """从脚本路径向上4级找到项目根目录"""
    scripts_dir = os.path.dirname(os.path.abspath(__file__))
    root = scripts_dir
    for _ in range(4):
        root = os.path.dirname(root)
    return root


def discover_build_py(root):
    """从项目根递归查找 build.py（最多 3 层深度）。"""
    for depth in range(1, 4):
        pattern = os.path.join(root, *["*"] * depth, "build.py")
        matches = glob.glob(pattern)
        if matches:
            return matches[0]
    return None


def _read_config_text(path):
    """容错读配置文件（非 UTF-8 字节用 errors='replace' 兜底）；读不到返回 None。"""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def resolve_platform(root, cli_platform):
    """
    决定用哪套产物清单。返回 (platform_id, 来源说明)。

    按序，首个命中即停：
      ① --platform <id>                显式指定
      ② project/config/yxspec.json     .platform 字段 → 否则全文关键词扫描（大小写不敏感）
      ③ 判不出 → 返回 DEFAULT_PLATFORM（空 → 由调用方报错要求配置平台）
    config 里同时命中多个平台（歧义）→ 落到 ③。config 读不到 / 非 JSON 同样落到 ③。
    想让某项目走平台专属全量门控，就在该项目里显式给平台（--platform 或 config）。
    """
    if cli_platform:
        return cli_platform, "cli:--platform"

    cfg_path = os.path.join(root, *CONFIG_REL.split("/"))
    text = _read_config_text(cfg_path)
    if text:
        # ②-1 显式 platform 字段（优先，走精确键而非关键词猜测）
        try:
            cfg = json.loads(text)
        except ValueError:
            cfg = None
        val = cfg.get("platform") if isinstance(cfg, dict) else None
        if isinstance(val, str) and val:
            if val in PLATFORMS:
                return val, "config:.platform"
            print(f"[WARN] {CONFIG_REL} 的 platform={val!r} 不是已知平台"
                  f"（{'/'.join(sorted(PLATFORMS))}），该字段已忽略", file=sys.stderr)
        # ②-2 全文关键词扫描
        low = text.lower()
        hits = [pid for pid, prof in PLATFORMS.items()
                if any(k.lower() in low for k in prof["keywords"])]
        if len(hits) == 1:
            return hits[0], "config:keywords"

    return DEFAULT_PLATFORM, "default"


def extract_errors_with_context(all_lines, context_before=3, ctx_max_len=200):
    """提取错误行及其上下文（去重）。返回 (output_lines, error_count)。"""
    error_count = 0
    output = []
    last_printed_idx = -1

    for i, line in enumerate(all_lines):
        if is_error_line(line):
            error_count += 1
            start = max(last_printed_idx + 1, i - context_before)
            for j in range(start, i + 1):
                ctx_line = all_lines[j]
                if j < i and not is_error_line(ctx_line) and len(ctx_line) > ctx_max_len:
                    ctx_line = ctx_line[:ctx_max_len] + f"  ...（共 {len(all_lines[j])} 字符，已截断）"
                output.append(ctx_line)
            last_printed_idx = i

    return output, error_count


# 超时分级（秒）：APP-only 快；全量固件慢
DEFAULT_TIMEOUT = {
    "--build-app": 240,
    "--build-all": 900,
    "--rebuild": 900,
    "--clean-all": 240,
}


def run_python_build(mode, build_py_path, env, timeout_seconds=None):
    """
    执行 build.py（build.py 工程平台的构建入口）。

    mode 直传 build.py（已删除旧 py_args 兼容映射；build.py 原生支持
    --build-all / --build-app / --clean-all）。

    返回 (exit_code, all_lines)，超时返回 exit_code = -1。
    """
    timeout_s = timeout_seconds if timeout_seconds is not None else DEFAULT_TIMEOUT.get(mode, 600)
    cmd = [sys.executable, build_py_path, mode]
    return _run_cmd_streaming(cmd, os.path.dirname(build_py_path), env, timeout_s,
                              banner=f"[INFO] 编译命令: python {' '.join(cmd[1:])}")


def run_native_build(mode, app_root, prof, timeout_seconds=None):
    """
    原生 make 工程构建入口：bash 内 source 工具链环境后执行。

    - build 类模式（--build-app/--build-all）：./<build_script>（profile 指定的构建入口）
    - --rebuild：先 make clean 再 ./<build_script>（一次 bash 内完成）
    - --clean-all：make clean + 删除 out/<triple>/（clean 依赖 CC 推导 PLATFORM，
      必须与构建同样在工具链环境下执行）

    返回 (exit_code, all_lines)，超时返回 exit_code = -1。
    """
    triple = prof["platform_triple"]
    prj = prof["prj_name"]
    env_setup = native_env_setup()
    prelude = (f'unset LD_LIBRARY_PATH; source "{env_setup}"' if env_setup
               else 'unset LD_LIBRARY_PATH')
    if mode == "--clean-all":
        script = (f'{prelude} && make PRJ_NAME={prj} PLATFORM={triple} clean '
                  f'&& rm -rf out/{triple}')
    elif mode == "--rebuild":
        script = (f'{prelude} && make PRJ_NAME={prj} PLATFORM={triple} clean '
                  f'&& ./{prof["build_script"]}')
    else:
        script = f'{prelude} && ./{prof["build_script"]}'

    timeout_s = timeout_seconds if timeout_seconds is not None else \
        prof.get("timeout", {}).get(mode, DEFAULT_TIMEOUT.get(mode, 600))
    env = os.environ.copy()
    env.pop("LD_LIBRARY_PATH", None)  # environment-setup 脚本要求未设置
    return _run_cmd_streaming(["bash", "-c", script], app_root, env, timeout_s,
                              banner=f"[INFO] 原生构建命令: {script}")


def _run_cmd_streaming(cmd, work_dir, env, timeout_s, banner=None):
    """
    通用构建执行：逐行读取输出，框架行实时打印，全部行收集。

    返回 (exit_code, all_lines)，超时返回 exit_code = -1。
    """
    if banner:
        print(banner)
    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd=work_dir,
            env=env,
            encoding="utf-8",
            errors="replace"
        )
    except Exception as e:
        print(f"[ERROR] 启动编译命令失败: {e}")
        return 1, []

    line_queue = queue.Queue()

    def _reader():
        try:
            for raw in proc.stdout:
                line_queue.put(raw)
        finally:
            line_queue.put(None)

    reader = threading.Thread(target=_reader, daemon=True)
    reader.start()

    all_lines = []
    start_time = time.time()
    timed_out = False

    while True:
        elapsed = time.time() - start_time
        if elapsed >= timeout_s:
            proc.kill()
            print(f"\n[ERROR] 编译超时（已超过 {timeout_s // 60} 分钟），强制终止")
            timed_out = True
            break
        try:
            raw = line_queue.get(timeout=1.0)
        except queue.Empty:
            continue
        if raw is None:
            break
        line = raw.rstrip()
        all_lines.append(line)
        if is_tier1(line):
            print(line)

    if timed_out:
        drain_deadline = time.time() + 5.0
        while time.time() < drain_deadline:
            try:
                leftover = line_queue.get(timeout=0.2)
            except queue.Empty:
                break
            if leftover is None:
                break
            all_lines.append(leftover.rstrip())

    proc.wait()
    reader.join(timeout=5.0)
    return (-1 if timed_out else proc.returncode), all_lines


# ============================================================
# 6. main
# ============================================================

def main():
    valid_modes = {"--build-app", "--build-all", "--clean-all", "--rebuild"}
    mode = "--build-all"
    json_mode = False
    timeout_arg = None
    cli_platform = None
    root_arg = None

    i = 1
    while i < len(sys.argv):
        arg = sys.argv[i]
        if arg == "--json":
            json_mode = True
        elif arg == "--timeout":
            if i + 1 >= len(sys.argv) or not sys.argv[i + 1].isdigit():
                print(f"[ERROR] --timeout 需要正整数秒数，例如 --timeout 480")
                sys.exit(2)
            timeout_arg = int(sys.argv[i + 1])
            i += 1
        elif arg == "--platform":
            if i + 1 >= len(sys.argv):
                print("[ERROR] --platform 需要平台 id，例如 --platform <id>")
                sys.exit(2)
            cli_platform = sys.argv[i + 1]
            i += 1
        elif arg == "--root":
            if i + 1 >= len(sys.argv):
                print("[ERROR] --root 需要路径参数")
                sys.exit(2)
            root_arg = sys.argv[i + 1]
            i += 1
        elif arg.startswith("--") and arg in valid_modes:
            mode = arg
        elif arg.startswith("--"):
            # 未识别参数直接报错：不得覆盖已确定的合法 mode（否则被误当模式名，静默走错分支）
            print(f"[ERROR] 未识别的参数: {arg}\n"
                  f"[ERROR] 支持: {' '.join(sorted(valid_modes))} "
                  f"--json --timeout <秒> --platform <id> --root <WS>")
            sys.exit(2)
        i += 1

    if mode not in valid_modes:
        msg = (f"[ERROR] 无效模式: {mode}\n"
               f"[ERROR] 支持的模式: {', '.join(sorted(valid_modes))}")
        print(msg)
        sys.exit(2)

    if cli_platform and cli_platform not in PLATFORMS:
        available = ', '.join(sorted(PLATFORMS)) or '（PLATFORMS 为空，请先登记平台）'
        print(f"[ERROR] --platform={cli_platform} 未知；可选平台: {available}")
        sys.exit(2)

    # JSON 模式：人话日志走 stderr，结构化 JSON 走 stdout
    _orig_stdout = sys.stdout
    if json_mode:
        sys.stdout = sys.stderr

    start_global = time.time()
    exit_code = 1
    all_lines: list = []

    # 结果容器（供 --json）
    art_result = None
    clean_verified = None
    baseline_diff = []
    gcc_warns = []
    framework_warns = []
    is_clean_mode = (mode == "--clean-all")
    platform_id = None
    platform_src = None
    app_root = None
    native = False

    try:
        # 显式 --root 优先（随包迁移布局下 __file__ 上溯不再命中 WS 根，须由 controller 注入 WS）；
        # 未提供时回退旧式 __file__ 上溯（保持对旧调用方的兼容）。
        root = root_arg if root_arg else compute_project_root()

        # 平台先行解析：原生平台（mpu）连 clean 模式都依赖平台信息（构建方式不同）
        platform_id, platform_src = resolve_platform(root, cli_platform)
        if platform_id not in PLATFORMS:
            print("[ERROR] 未配置平台：请在 project/config/yxspec.json 的 platform 字段、"
                  "--platform 指定，并在 PLATFORMS 中登记该平台的产物清单")
            exit_code = 2
            return
        prof = PLATFORMS[platform_id]
        native = bool(prof.get("native"))
        print(f"[INFO] 平台: {platform_id}（来源: {platform_src}）")

        if native:
            app_root = os.path.normpath(os.path.join(root, *prof["app_root_rel"].split("/")))
            if not os.path.isdir(app_root):
                print(f"[ERROR] 应用工程目录不存在: {app_root}")
                exit_code = 2
                return
            top_dir = app_root
            build_dir = app_root  # 产物路径（l0/l1）相对应用工程根
            baseline_anchor = app_root
            print(f"[INFO] 应用工程: {app_root}")
            print(f"[INFO] 构建模式: {mode}")
            if not native_env_setup():
                print("[ERROR] 原生 make 工程构建需要环境变量 NATIVE_BUILD_ENV_SETUP 指向工具链环境脚本")
                exit_code = 2
                return
        else:
            build_py = discover_build_py(root)

            if build_py is None:
                print("[ERROR] 未找到 build.py 编译脚本")
                exit_code = 2
                return

            top_dir = os.path.dirname(build_py)
            build_dir = os.path.join(top_dir, "_build")
            baseline_anchor = build_py
            print(f"[INFO] 编译脚本: {build_py}")
            print(f"[INFO] 构建模式: {mode}")

        env = os.environ.copy()

        # WSL2：交叉工具链幂等同步到 ext4（方案 B），避免跨 9P 文件系统 I/O 损失
        # （仅 build.py 工程）
        if not native:
            try:
                from wsl_toolchain_sync import ensure_native_toolchain
                _tc = ensure_native_toolchain()
                if _tc.get("active"):
                    if _tc.get("cross_root"):
                        env["CROSS_TOOLCHAIN_ROOT"] = _tc["cross_root"]
                    _extra = [d for d in (_tc.get("cmake_dir"), _tc.get("ninja_dir")) if d]
                    if _extra:
                        env["PATH"] = os.pathsep.join(_extra + [env.get("PATH", "")])
                    print(f"[INFO] 工具链同步: {_tc.get('note')}")
            except Exception as _e:
                print(f"[WARN] WSL 工具链同步失败，回退到现有环境变量: {_e}")

        # ---------- 执行 ----------
        raw_code = 1
        if native:
            if mode == "--rebuild":
                print(f"[INFO] 原生 rebuild（make clean + build）...\n")
            elif is_clean_mode:
                print(f"[INFO] 执行清理...\n")
            else:
                print(f"[INFO] 启动编译...\n")
            raw_code, build_lines = run_native_build(mode, app_root, prof,
                                                     timeout_seconds=timeout_arg)
            all_lines.extend(build_lines)
        elif mode == "--rebuild":
            print(f"[INFO] 执行清理（rebuild 前置步骤）...\n")
            clean_code, clean_lines = run_python_build("--clean-all", build_py, env,
                                                       timeout_seconds=timeout_arg)
            all_lines.extend(clean_lines)
            if clean_code != 0:
                print(f"\n[ERROR] 清理失败（退出码 {clean_code}），rebuild 中止")
                raw_code = clean_code
            else:
                print(f"\n[INFO] 清理完成，启动全量编译...\n")
                raw_code, build_lines = run_python_build("--build-all", build_py, env,
                                                         timeout_seconds=timeout_arg)
                all_lines.extend(build_lines)
        elif is_clean_mode:
            print(f"[INFO] 执行清理...\n")
            raw_code, all_lines = run_python_build("--clean-all", build_py, env,
                                                   timeout_seconds=timeout_arg)
        else:
            print(f"[INFO] 启动编译...\n")
            raw_code, all_lines = run_python_build(mode, build_py, env,
                                                   timeout_seconds=timeout_arg)

        # ---------- 警告分类 ----------
        gcc_warns = parse_gcc_warnings(all_lines)
        framework_warns = parse_framework_warns(all_lines)

        print()

        # ---------- 清理实证校验 ----------
        # 原生 rebuild 的 clean+build 在同一次 bash 内完成，无中间态可检，仅 --clean-all 实证
        if is_clean_mode:
            leftovers = verify_clean_native(app_root) if native else verify_clean(top_dir)
            clean_verified = (len(leftovers) == 0)
        elif mode == "--rebuild" and not native:
            leftovers = verify_clean(top_dir)
            clean_verified = (len(leftovers) == 0)

        # ---------- 产物校验 + 判定（build 模式）----------
        build_modes = {"--build-app", "--build-all", "--rebuild"}
        if raw_code == 0 and not is_clean_mode:
            art_result = verify_artifacts(build_dir, mode, platform_id)
            missing = art_result["missing"]

            if missing:
                # 编译退出码 0 但产物缺失 → 失败（抓构建脚本 [WARN] 吞错）
                exit_code = 1
                who = prof.get("build_script", "make") if native else "build.py"
                print(f"❌ 编译失败（产物缺失，exit=0 但 {who} 吞掉了错误）\n")
                print(f"[ERROR] 缺失产物（{len(missing)} 项）：")
                print("-" * 60)
                for m in missing:
                    print(f"  - {m}")
                print("-" * 60)
            else:
                exit_code = 0
                # 产物计数
                l0_ok = sum(1 for a in art_result["checked"] if a["layer"] == "L0" and a["exists"])
                l1_ok = sum(1 for a in art_result["checked"] if a["layer"] == "L1" and a["exists"])
                total = len(art_result["checked"])
                print(f"✅ 编译成功")
                print(f"[OK] 产物校验: {total} 项齐全 (L0:{l0_ok} L1:{l1_ok})")

                # 大小基线 / 回归（基线名集随平台走，key 含平台避免跨平台串档）
                cur_sizes = {a["name"]: a["size_kb"]
                             for a in art_result["checked"]
                             if a["name"] in PLATFORMS[platform_id]["baseline"]
                             and a["exists"]}
                if cur_sizes:
                    bkey = f"{_baseline_key(baseline_anchor)}_{platform_id}"
                    baseline = load_baseline(bkey)
                    if baseline is None:
                        save_baseline(bkey, cur_sizes)
                        tracked_str = " ".join(f"{k}={v:.1f}KB" for k, v in cur_sizes.items())
                        print(f"[OK] 大小基线: 首次记录 ({tracked_str})")
                    else:
                        baseline_diff = diff_baseline(baseline, cur_sizes)
                        if baseline_diff:
                            print(f"[WARN] 大小基线波动（超 ±{int(BASELINE_THRESHOLD*100)}%）：")
                            for d in baseline_diff:
                                print(f"  - {d['name']}: {d['baseline_kb']}→{d['current_kb']} KB ({d['delta_pct']:+.1f}%)")
                        else:
                            print(f"[OK] 大小基线: 无显著波动")
                        save_baseline(bkey, cur_sizes)  # 滚动更新

                # OTA 包缺失提示
                if mode != "--build-app" and art_result["l2_missing"]:
                    print(f"[INFO] L2 提示: {PLATFORMS[platform_id]['l2_note']}")

        elif raw_code == -1:
            exit_code = 2
            print("❌ 编译超时（工具链错误）")
        elif is_clean_mode:
            # 清理模式判定（实证）
            if clean_verified:
                exit_code = 0
                if native:
                    print("✅ 清理完成（out/<triple>/ 与各模块 build/ 目录已清空）")
                else:
                    print("✅ 清理完成（_build/ _temp/ 已清空）")
            else:
                leftovers = verify_clean_native(app_root) if native else verify_clean(top_dir)
                exit_code = 1
                print(f"❌ 清理未净（exit=0 但目录残留）: {' '.join(leftovers)}")
        else:
            # 编译失败（exit≠0）
            exit_code = 1
            print("❌ 编译失败\n")
            error_output, error_count = extract_errors_with_context(all_lines)
            if error_output:
                print(f"[ERROR] 错误详情（共 {error_count} 个错误行）：")
                print("-" * 60)
                for l in error_output:
                    print(f"  {l}")
                print("-" * 60)
            else:
                print("[ERROR] 未识别出具体错误行，输出末尾 30 行日志：")
                print("-" * 60)
                for l in all_lines[-30:]:
                    print(f"  {l}")
                print("-" * 60)

        # rebuild 模式：清理实证作为附加报告（原生平台 clean+build 同一 bash，无中间态可查）
        if mode == "--rebuild" and clean_verified is False and not native:
            leftovers = verify_clean(top_dir)
            print(f"[WARN] rebuild 前置清理未净: {' '.join(leftovers)}（已继续全量编译）")

        # ---------- 警告汇总输出 ----------
        if not is_clean_mode:
            if gcc_warns:
                show = min(10, len(gcc_warns))
                print(f"\n[WARN] GCC 编译警告 {len(gcc_warns)} 条（显示前 {show}）：")
                for w in gcc_warns[:show]:
                    print(f"  {w['file']}:{w['line']}: {w['message']}")
                if len(gcc_warns) > 10:
                    print(f"  ... 还有 {len(gcc_warns) - 10} 条")
            if framework_warns:
                show = min(10, len(framework_warns))
                print(f"\n[WARN] 框架构建警告 {len(framework_warns)} 条（build.py [WARN]，显示前 {show}）：")
                for w in framework_warns[:show]:
                    print(f"  {w}")
                if len(framework_warns) > 10:
                    print(f"  ... 还有 {len(framework_warns) - 10} 条")

    finally:
        if json_mode:
            sys.stdout = _orig_stdout
            elapsed = round(time.time() - start_global, 2)
            result_str = {0: 'passed', 1: 'failed', 2: 'toolchain_error'}.get(exit_code, 'failed')
            out = {
                'result': result_str,
                'elapsed_s': elapsed,
                'exit_code': exit_code,
                'mode': mode,
                'builder': 'native-make' if native else 'build.py',
                'platform': {'id': platform_id, 'source': platform_src},
                'errors': parse_gcc_errors(all_lines),
                'warnings': parse_gcc_warnings(all_lines),       # 保留字段名（向后兼容消费者）
                'framework_warns': framework_warns,
                'artifacts': art_result,
                'clean_verified': clean_verified,
                'baseline_diff': baseline_diff,
            }
            print(json.dumps(out, ensure_ascii=False, indent=2))

    sys.exit(exit_code)


if __name__ == "__main__":
    main()
