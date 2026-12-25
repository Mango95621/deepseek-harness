#!/usr/bin/env python3
"""PC 编译检查 — 调用 make win / make test，解析 gcc 错误，输出结构化 JSON。

用法:
  pc_build_check.py --platform win|linux [--project-root <dir>] [--json]

退出码:
  0  passed       编译通过
  1  failed       编译错误（业务代码问题）
  2  toolchain    环境问题（gcc/make 未找到）
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys


def find_project_root():
    """从脚本位置向上查找工程根目录。"""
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
    """读取 project/params.yaml 的 pc_sim 节（不依赖 PyYAML，行解析子集）。

    历史缺陷：本脚本曾把 make target 与产物路径写死为 `make win` +
    `_build/eb_tbox.exe`，无视 params.yaml 里项目自报的 pc_sim.exe_name /
    target / build_dir，导致任何非该命名的工程 G0 恒 failed 且 errors 为空
    （编排器拿到"失败但无错误"，fix loop 空转）。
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
        if not in_pc_sim:
            continue
        if ":" not in stripped:
            continue
        key, _, val = stripped.partition(":")
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if indent <= 2:
            sub = key if not val else None
            if val:
                cfg[key] = val
        elif sub and val:
            # 通用嵌套 map（build_dir/pid_path/target 等）
            cfg.setdefault(sub, {})[key] = val
            if sub == "target":
                cfg.setdefault("target_map", {})[key] = val  # 兼容别名
    return cfg


def _resolve_build_spec(proj, platform):
    """决定 make target 与期望产物路径：params.yaml 优先。

    必填字段（exe_name）由 run_build 前置 guard 保证存在；此处仅留中性防御值，
    不再回落任何项目历史命名（旧版 eb_tbox 回退曾让缺参项目静默按旧产物判定）。
    """
    cfg = _load_params(proj)
    target_map = cfg.get("target_map") or {}
    target = target_map.get(platform) or {"win": "win", "linux": "test"}.get(platform, "win")

    exe_name = cfg.get("exe_name") or "sim_app"
    if platform == "win" and not exe_name.lower().endswith(".exe"):
        exe_name += ".exe"

    build_dir = cfg.get("build_dir") or "_build"
    # build_dir 支持平台 map（{win: build, linux: build_linux}）：Windows/WSL 共享
    # 同一工程时 CMakeCache 生成器锁互踩（MinGW vs Unix Makefiles），必须分目录；
    # 与 baseline（build/ + build_linux/ 并存）一致。
    if isinstance(build_dir, dict):
        build_dir = build_dir.get(platform) or "build"
    # 2026-08-24 方案A：pc_sim.platform_dir 非空 → 产物在 <proj>/<platform_dir>/<build_dir>/
    # （新布局：平台层 pc_sim/ 与业务根平级）；缺省回退 <proj>/<build_dir>/（历史布局）。
    platform_dir = cfg.get("platform_dir") or ""
    exe_path = os.path.join(proj, build_dir, exe_name)
    if platform_dir:
        exe_path = os.path.join(proj, platform_dir, build_dir, exe_name)
    return target, exe_path, bool(cfg)


def check_toolchain():
    """检查 gcc 和 make 是否可用。"""
    try:
        r = subprocess.run(["gcc", "--version"], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=10)
        gcc_ok = r.returncode == 0
        gcc_version = r.stdout.splitlines()[0].strip() if gcc_ok else None
    except (FileNotFoundError, subprocess.TimeoutExpired):
        gcc_ok = False
        gcc_version = None

    try:
        r = subprocess.run(["make", "--version"], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=10)
        make_ok = r.returncode == 0
    except (FileNotFoundError, subprocess.TimeoutExpired):
        make_ok = False

    return gcc_ok, make_ok, gcc_version


def parse_gcc_errors(output: str) -> list:
    """解析 gcc/clang 编译错误。"""
    errors = []
    # 格式: file.c:line:col: error: message / fatal error: message / warning: message
    # M1 审查发现：漏 `fatal error`（GCC 缺头文件最常见），缺头文件时 errors 为空 → fix loop 空转
    pattern = re.compile(
        r"^(.+?):(\d+):(\d+):\s*(?:fatal\s+)?(error|warning):\s*(.+)$",
        re.MULTILINE,
    )
    for m in pattern.finditer(output):
        # 过滤掉不在项目源码中的路径（如系统头文件）
        errors.append({
            "file": m.group(1).strip(),
            "line": int(m.group(2)),
            "col": int(m.group(3)),
            "severity": m.group(4),
            "message": m.group(5).strip(),
        })
    return errors


def parse_linker_errors(output: str, project_root: str) -> list:
    """解析链接错误：同时覆盖 ld.lld 与 GNU ld（MinGW / Linux binutils）两种措辞。

    只认 ld.lld 语法时，MinGW GNU ld 的 `undefined reference to 'x'` /
    `multiple definition of 'x'` 全部漏解析 → fix_hints 恒空，编排器拿不到
    可操作线索（verdict 仍 failed，但修复路径失效）。
    """
    hints = []
    seen = set()

    def _add(kind, symbol, suggestion, extra=None):
        if not symbol or (kind, symbol) in seen:
            return
        seen.add((kind, symbol))
        hint = {"error_index": -1, "type": kind, "symbol": symbol, "suggestion": suggestion}
        if extra:
            hint.update(extra)
        hints.append(hint)

    # 重复定义：ld.lld `duplicate symbol: x` / GNU ld `multiple definition of \`x'`
    dup_pats = [r'duplicate symbol:\s+(\S+)',
                r'multiple definition of\s+[`\'"]([^\'"`]+)[\'"`]']
    for pat in dup_pats:
        for m in re.finditer(pat, output):
            symbol = m.group(1)
            _add("linker_duplicate", symbol,
                 f"链接错误：{symbol} 重复定义。搜索所有定义位置后移除冗余拷贝"
                 f"（ARM CC 弱符号合并 vs GCC ODR 严格检查）")

    # 未定义：ld.lld `undefined symbol: x` / GNU ld `undefined reference to \`x'`
    undef_pats = [r'undefined symbol:\s+(\S+)',
                  r'undefined reference to\s+[`\'"]([^\'"`]+)[\'"`]']
    for pat in undef_pats:
        for m in re.finditer(pat, output):
            symbol = m.group(1)
            _add("linker_undefined", symbol,
                 f"链接错误：{symbol} 未定义。若为 public API → 实现函数体；若为 HAL 层 → out_of_pc_scope",
                 {"declared_in": _search_header_declarations(symbol, project_root)})
    return hints


def parse_make_error(output: str) -> str:
    """提取 make 级别的致命错误。

    M2 审查发现：GNU make 的 `*** No rule to make target 'x'. Stop.` /
    `*** missing separator` 无 [target] 括号，原正则只认带 [target] 的形式 → 漏报。
    """
    m = re.search(r"make(\[\d+\])?:\s*\*\*\*?\s*\[(.+?)\]\s*(.+?)(?:\n|$)", output)
    if m:
        return f"make{m.group(1) or ''}: *** [{m.group(2)}] {m.group(3).strip()}"
    m = re.search(r"make(\[\d+\])?:\s*\*\*\*?\s*(.+?)(?:\n|$)", output)
    if m:
        return f"make{m.group(1) or ''}: *** {m.group(2).strip()}"
    return ""


# 项目分层目录——头文件符号声明搜索范围。
# 可移植性（2026-09-07）：读 params.yaml `pc_sim.verify_scope.dirs`（项目自声明）；
# 缺位由 run_build 前置 guard 拦截（config_error），此处不再回退任何历史布局。
_SEARCH_DIRS_DEFAULT = []


def _load_verify_scope_dirs(project_root):
    """从 <root>/project/params.yaml 读 pc_sim.verify_scope.dirs（行解析子集）。

    返回 dirs 列表；params 缺位/无键 → None（调用方用默认值）。
    """
    path = os.path.join(project_root, "project", "params.yaml")
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    in_sim = False
    in_scope = False
    in_dirs = False
    dirs = []
    for line in text.splitlines():
        stripped = line.rstrip()
        top = re.match(r'^([A-Za-z_][A-Za-z0-9_]*):\s*(?:#.*)?$', stripped)
        if top:
            in_sim = (top.group(1) == "pc_sim")
            in_scope = in_dirs = False
            continue
        if not in_sim:
            continue
        if re.match(r'^\s{2}verify_scope:\s*(?:#.*)?$', stripped):
            in_scope = True
            continue
        if not in_scope:
            continue
        if re.match(r'^\S', stripped):
            in_scope = in_dirs = False
            continue
        if re.match(r'^\s{4}dirs:\s*(?:#.*)?$', stripped):
            in_dirs = True
            continue
        if in_dirs:
            mi = re.match(r'^\s*-\s*(.+?)\s*(?:#.*)?$', stripped)
            if mi:
                dirs.append(mi.group(1).strip().strip('"\''))
            elif re.match(r'^\s{4}\S', stripped):
                in_dirs = False
    return dirs or None


def _search_header_declarations(symbol, project_root):
    """在项目头文件中搜索符号声明位置。

    返回: [(header_path, line_no), ...]，最多 5 条。搜索失败返回 []。
    """
    scope_dirs = _load_verify_scope_dirs(project_root) or _SEARCH_DIRS_DEFAULT
    search_dirs = [
        os.path.join(project_root, d) for d in scope_dirs
        if os.path.isdir(os.path.join(project_root, d))
    ]
    if not search_dirs:
        return []
    try:
        result = subprocess.run(
            ["grep", "-rn", "--include=*.h", symbol] + search_dirs,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=5,
        )
        if result.returncode not in (0, 1):  # 0=found, 1=not found
            return []
        hits = []
        for line in result.stdout.strip().split("\n")[:5]:
            if not line:
                continue
            parts = line.rsplit(":", 2)
            if len(parts) == 3 and parts[1].isdigit():
                rel_path = os.path.relpath(parts[0], project_root)
                hits.append({"header": rel_path.replace("\\", "/"), "line": int(parts[1])})
        return hits
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        return []


def _extract_symbol_from_message(message, error_type):
    """从 GCC 错误消息中提取关键符号名。"""
    if error_type == "implicit_function_declaration":
        m = re.search(r"implicit declaration of function '(\w+)'", message)
        return m.group(1) if m else None
    if error_type == "undefined_reference":
        m = re.search(r"undefined reference to [`'](\w+)'", message)
        return m.group(1) if m else None
    return None


def generate_fix_hints(errors, project_root):
    """对编译错误生成确定性修复提示。

    纯模式匹配 + grep 搜索，不调用 LLM。
    每个错误最多生成一个 fix_hint，无法识别模式的跳过。
    """
    hints = []
    for i, err in enumerate(errors):
        message = err.get("message", "")
        hint = None

        if "implicit declaration of function" in message:
            symbol = _extract_symbol_from_message(message, "implicit_function_declaration")
            if symbol:
                decls = _search_header_declarations(symbol, project_root)
                hint = {
                    "error_index": i,
                    "type": "missing_include",
                    "symbol": symbol,
                    "declared_in": decls,
                }
                if decls:
                    hint["suggestion"] = (
                        f"添加 #include \"{decls[0]['header']}\" 到 {err['file']}"
                    )
                else:
                    hint["suggestion"] = (
                        f"在项目头文件中未找到 {symbol} 的声明，请检查函数名拼写"
                    )
        elif "undefined reference to" in message:
            symbol = _extract_symbol_from_message(message, "undefined_reference")
            if symbol:
                hint = {
                    "error_index": i,
                    "type": "missing_link",
                    "symbol": symbol,
                    "declared_in": [],
                    "suggestion": f"检查 {symbol} 是否参与编译链接",
                }
        elif "discards 'const' qualifier" in message:
            hint = {
                "error_index": i,
                "type": "const_mismatch",
                "symbol": None,
                "declared_in": [],
                "suggestion": "被调函数签名缺少 const 限定符，在对应参数类型前添加 const",
            }

        if hint:
            hints.append(hint)
    return hints


def _load_make_fallback(proj):
    """读 params.yaml 的 pc_platform.make_fallback.enabled（行解析子集）。

    2026-08-24 双路径契约: enabled=true → 旧 make {target} 路径（Makefile 工程）；
    enabled=false/缺省 → CMake 路径（cmake -S <platform_dir> -B <platform_dir>/<build_dir>）。
    """
    path = os.path.join(proj, "project", "params.yaml")
    if not os.path.isfile(path):
        return "false"
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return "false"
    in_platform = False
    in_mf = False
    for raw in lines:
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        stripped = line.strip()
        if ":" not in stripped:
            continue
        key, _, val = stripped.partition(":")
        key = key.strip()
        val = val.strip()
        indent = len(line) - len(line.lstrip())
        if indent == 0:
            in_platform = False
            in_mf = False
            continue
        if indent <= 2:
            in_platform = (key == "pc_platform")
            in_mf = False
            continue
        if not in_platform:
            continue
        if indent <= 4:
            in_mf = (key == "make_fallback")
            continue
        if in_mf and key == "enabled":
            return val.strip('"').strip("'").lower()
    return "false"


def _prepend_ninja_path():
    """确保 ninja 可执行文件在 PATH（pip 安装的 ninja 位于 python Scripts/ 下）。

    中文路径坑 #31 修复链：Ninja 生成器必需。返回 ninja.exe 路径；None = 已在 PATH。
    """
    if shutil.which("ninja"):
        return None
    candidates = []
    for base in (os.path.dirname(os.path.dirname(sys.executable)), os.path.dirname(sys.executable)):
        candidates.append(os.path.join(base, "Scripts", "ninja.exe"))
    # Windows 平台级 pip 安装位（pythoncore-*/Scripts）：py launcher 环境下
    # sys.executable 可能来自 MSYS 工具 Python 而非 ninja 所在解释器。
    if sys.platform == "win32":
        try:
            local_py = os.path.expanduser("~/AppData/Local/Python")
            if os.path.isdir(local_py):
                for d in sorted(os.listdir(local_py)):
                    candidates.append(os.path.join(local_py, d, "Scripts", "ninja.exe"))
        except OSError:
            pass
    for c in candidates:
        if os.path.isfile(c):
            return c
    return None


def _run_cmake_build(proj, cfg, gcc_version, args):
    """CMake 构建路径：configure（幂等）→ build → 解析错误。"""
    platform_dir = cfg.get("platform_dir") or ""
    build_dir = cfg.get("build_dir") or "build"
    if isinstance(build_dir, dict):
        build_dir = build_dir.get(args.platform) or "build"
    sim_dir = os.path.join(proj, platform_dir) if platform_dir else proj
    build_path = os.path.join(sim_dir, build_dir)
    generator = cfg.get("cmake_generator") or ""

    # 坑 #31 的 Ninja 解法仅适用于 Windows 中文路径（MinGW make stat 失败）；
    # Linux/WSL 下 UTF-8 路径无障碍，默认生成器（Unix Makefiles）即可，Ninja 未装时不得强求。
    if args.platform == "linux" and generator.lower() == "ninja":
        generator = ""

    env = os.environ.copy()
    ninja_exe = _prepend_ninja_path()
    if ninja_exe:
        env["PATH"] = os.path.dirname(ninja_exe) + os.pathsep + env.get("PATH", "")
    if generator and generator.lower() == "ninja" and not shutil.which("ninja", path=env.get("PATH")):
        result = {
            "result": "toolchain_error",
            "platform": args.platform,
            "target": "cmake (Ninja)",
            "gcc_version": gcc_version,
            "errors": [{"file": "", "line": 0, "col": 0, "severity": "error",
                        "message": "Ninja 生成器要求 ninja 可执行（pip install ninja 后注入 PATH）"}],
        }
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        return 2

    if generator:
        cmds = [["cmake", "-S", sim_dir, "-B", build_path, "-G", generator]]
    else:
        cmds = [["cmake", "-S", sim_dir, "-B", build_path]]
    cmds.append(["cmake", "--build", build_path, "-j", "8"])

    output = ""
    rc = None
    for cmd in cmds:
        try:
            r = subprocess.run(cmd, capture_output=True, text=True,
                               encoding='utf-8', errors='replace',
                               timeout=600, cwd=proj, env=env)
            output += r.stdout
            output += r.stderr
            if cmd[1] == "--build":
                rc = r.returncode
            elif r.returncode != 0:
                # configure 失败：直接返回（无 build 步骤）
                errors = parse_gcc_errors(output)
                result = {
                    "result": "failed",
                    "platform": args.platform,
                    "target": f"cmake configure ({generator or 'default'})",
                    "gcc_version": gcc_version,
                    "errors": errors or [{"file": "", "line": 0, "col": 0,
                                          "severity": "error", "message": output.strip()[-400:]}],
                    "cmake_output": output[-2000:],
                }
                if args.json:
                    print(json.dumps(result, ensure_ascii=False))
                else:
                    print(f"❌ CMake configure 失败: {output.strip()[-300:]}")
                return 1
        except subprocess.TimeoutExpired:
            result = {
                "result": "failed",
                "platform": args.platform,
                "target": "cmake build",
                "gcc_version": gcc_version,
                "errors": [{"file": "", "line": 0, "col": 0, "severity": "error",
                            "message": "编译超时 (600s)"}],
            }
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            return 1
        except OSError as e:
            result = {
                "result": "toolchain_error",
                "platform": args.platform,
                "target": "cmake",
                "gcc_version": gcc_version,
                "errors": [{"file": "", "line": 0, "col": 0, "severity": "error",
                            "message": f"cmake 不可用: {e}"}],
            }
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            return 2

    return output, rc


def run_build(args):
    proj = args.project_root or find_project_root()

    # 工具链检查
    gcc_ok, make_ok, gcc_version = check_toolchain()
    if not gcc_ok or not make_ok:
        result = {
            "result": "toolchain_error",
            "platform": args.platform,
            "gcc_available": gcc_ok,
            "make_available": make_ok,
            "errors": [],
        }
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print(f"❌ 工具链不可用: gcc={'✓' if gcc_ok else '✗'}, make={'✓' if make_ok else '✗'}")
        return 2

    # 必填字段 guard（2026-09-07 可移植性）：缺位直接 config_error，
    # 不再回退 示例项目 历史默认值（旧回退会让新项目静默按旧项目范围/产物名跑）。
    cfg = _load_params(proj)
    missing = []
    if not cfg.get("exe_name"):
        missing.append("pc_sim.exe_name")
    if _load_verify_scope_dirs(proj) is None:
        missing.append("pc_sim.verify_scope.dirs")
    if missing:
        result = {
            "result": "config_error",
            "platform": args.platform,
            "reason": "params.yaml 缺必填字段: " + ", ".join(missing)
                      + "（先跑 init_pc_verify.sh 生成骨架并补全，勿依赖历史回退值）",
            "errors": [],
        }
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print(f"❌ 配置缺字段: {', '.join(missing)}（project/params.yaml）")
        return 2

    target, exe_path, from_params = _resolve_build_spec(proj, args.platform)

    # 2026-08-24 双路径：pc_platform.make_fallback.enabled=false（缺省）→ CMake 路径；
    # enabled=true → 旧 make {target} -k（Makefile 工程）。
    if _load_make_fallback(proj) != "true":
        out = _run_cmake_build(proj, cfg, gcc_version, args)
        if isinstance(out, tuple):
            output, rc = out
        else:
            return out  # toolchain/config 失败（已输出结果）

        errors = parse_gcc_errors(output)
        make_err = parse_make_error(output)

        if rc == 0:
            exe_exists = os.path.exists(exe_path)
            result = {
                "result": "passed" if exe_exists else "failed",
                "platform": args.platform,
                "target": "cmake build",
                "gcc_version": gcc_version,
                "exe": exe_path,
                "exe_exists": exe_exists,
                "errors": [] if exe_exists else [{"file": "", "line": 0, "col": 0,
                                                  "severity": "error",
                                                  "message": f"编译返回 0 但产物缺失: {exe_path}"}],
            }
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print(f"✅ CMake 编译通过{'，产物存在' if exe_exists else '，但产物缺失!'} ({exe_path})")
            return 0 if exe_exists else 1

        result = {
            "result": "failed",
            "platform": args.platform,
            "target": "cmake build",
            "gcc_version": gcc_version,
            "build_output_tail": output[-600:],
            "errors": errors,
            "make_error": make_err,
        }
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print(f"❌ 编译失败: {errors[0]['message'] if errors else output[-200:]}")
        return 1

    # ═══ 旧路径：Makefile 工程（make {target} -k）═══
    try:
        r = subprocess.run(
            f"make {target} -k",
            shell=True,
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=600,
            cwd=proj,
        )
    except subprocess.TimeoutExpired:
        result = {
            "result": "failed",
            "platform": args.platform,
            "target": f"make {target}",
            "gcc_version": gcc_version,
            "errors": [{"file": "", "line": 0, "col": 0, "severity": "error",
                        "message": "编译超时 (600s)"}],
        }
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        return 1

    output = r.stdout + r.stderr
    errors = parse_gcc_errors(output)
    make_err = parse_make_error(output)

    if r.returncode == 0:
        # 查找产物：复用 _resolve_build_spec 已推导的 exe_path（params.yaml 的
        # exe_name/build_dir）。此前此处硬编码 _build/eb_tbox.exe，覆盖了 params
        # 解析结果，导致成功也报"产物缺失"（G0 修复不完整的残留）。
        exe_exists = os.path.exists(exe_path)
        result = {
            "result": "passed" if exe_exists else "failed",
            "platform": args.platform,
            "target": f"make {target}",
            "gcc_version": gcc_version,
            "exe_path": exe_path,
            "exe_exists": exe_exists,
            "warnings": [e for e in errors if e["severity"] == "warning"],
            "warning_count": sum(1 for e in errors if e["severity"] == "warning"),
            "errors": [] if exe_exists else [
                {"file": "", "line": 0, "col": 0, "severity": "error",
                 "message": f"make rc=0 但产物缺失: {exe_path}（链接器产物名/路径配置错？）"}
            ],
        }
        if not exe_exists:
            # make rc=0 但产物缺失：判 failed + return 1（消费方 BUILD_RC=1 走 fix loop，
            # 不引入第 4 态 exit code，复用现有 failed→fix 路径）
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print(f"❌ PC 编译产物缺失 ({args.platform}): {exe_path}")
            return 1
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print(f"✅ PC 编译成功 ({args.platform})")
            if result["warnings"]:
                print(f"⚠ 警告: {result['warning_count']} 条")
        return 0

    # 编译失败
    err_errors = [e for e in errors if e["severity"] == "error"]
    result = {
        "result": "failed",
        "platform": args.platform,
        "target": f"make {target}",
        "gcc_version": gcc_version,
        "make_error": make_err,
        "errors": err_errors,
        "error_count": len(err_errors),
        "full_output_tail": "\n".join(output.splitlines()[-50:]),
        "fix_hints": generate_fix_hints(err_errors, proj) + parse_linker_errors(output, proj),
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(f"❌ PC 编译失败 ({args.platform}): {len(err_errors)} 个错误")
        for e in err_errors[:10]:
            print(f"  {e['file']}:{e['line']}:{e['col']}: error: {e['message']}")
        if len(err_errors) > 10:
            print(f"  ... 共 {len(err_errors)} 个错误")
    return 1


def main():
    parser = argparse.ArgumentParser(description="PC 编译检查")
    parser.add_argument("--platform", choices=["win", "linux"], default="win")
    parser.add_argument("--project-root")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    return run_build(args)


if __name__ == "__main__":
    sys.exit(main())
