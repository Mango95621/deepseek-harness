#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""coding_review.py — 编码完成机械门禁

检查项：

  tbd_residue      在 source_files 内 grep \\b(TBD|TODO|FIXME)\\b
                   命中任何位置（含注释行）都算失败，不开白名单。
                   仅记录前 5 条命中以避免 JSON 过长。

  orphan_function  （--check-orphans + --search-root 启用）反死代码门：
                   source_files 中新增的非 static 业务出口函数
                   （pub_/report_/handle_/on_/mqtt_pub_ 前缀）若在 search_root
                   下全部 .c 中既无 name() 调用也无 &name 取地址 → 死代码失败。
                   &name 取地址豁免函数指针注册风格，避免误报。

  tasks_status     （--check-tasks-status + --plan-file 启用）计划完成性门：
                   plan frontmatter tasks[] 中所有 type=business 的 task
                   必须 status=done；存在 blocked/pending/in_progress/coding
                   状态的 task 即失败。unresolved[] 中无 resolution 的 open
                   阻塞项同样计失败。

  baseline_diff    （--check-baseline + --plan-file 启用）基线符号保持门：
                   evolve 模块 baseline_frozen.public_apis[] 中每个符号的
                   name 在 file 指定头文件中仍存在且 signature 未变。
                   new 模块（无 baseline_frozen 或 public_apis 为空）自动跳过。

约定：source_files 中不存在的路径会被静默跳过（调用方自行保证路径有效）。

CLI:
  coding_review.py --module <MOD_ID> --source-files <p1> <p2> ...
                   [--plan-file <plan.md>]
                   [--check-tasks-status]
                   [--check-orphans --search-root <dir>]
                   [--check-baseline]
                   [--since-commit <sha>]
                   [--output-format json]

stdout: JSON {passed, module, checks_run, failures}
退出码:
  0 - 脚本正常运行（无论 passed=true/false）
  非 0 - 脚本自身异常（参数错、文件 IO 错等）
"""

import argparse
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass


TBD_PATTERN = re.compile(r"\b(TBD|TODO|FIXME)\b(?!\-ARCH\-UPDATE)")  # 豁免 TODO-ARCH-UPDATE（followup_arch_update=true 授权的架构更新标记，非未完成代码）
MAX_TBD_HITS = 5

# 反死代码门：本次新增的"业务出口"函数命名前缀（叶子组包/解析/事件回调）。
# 这类函数若无任何调用者，即编码完成但永不被触发的死代码。
_ORPHAN_NAME_PREFIXES = ("mqtt_pub_", "pub_", "report_", "handle_", "on_")
# 函数定义匹配：行首返回类型 + 函数名 + '('，排除 static（内部函数不在公共契约范围）。
_FUNC_DEF_RE = re.compile(
    r"^(?P<static>\s*static\s+)?"
    r"(?:INT8U|INT16U|INT32U|INT8S|INT16S|INT32S|VOID|void|BOOLEAN|int|"
    r"FP32|FP64|CHAR|[A-Za-z_][A-Za-z0-9_]*\s*\*?)\s+"
    r"(?P<name>(?:mqtt_pub_|pub_|report_|handle_|on_)[A-Za-z0-9_]+)\s*\(",
)
MAX_ORPHAN_HITS = 20


def _is_business_name(name):
    return any(name.startswith(p) for p in _ORPHAN_NAME_PREFIXES)


def _normalize_features_path(p: str) -> str:
    """统一 source_files 路径格式便于与 _git_diff_added_lines 的 abs 路径匹配。

    提取 '/features/' 之后的相对部分，统一 POSIX 风格（'/' 分隔），去掉 Windows 盘符前缀。
    - 输入 {abs_project}/project/source/app_src/features/alarm/alarm.c → features/alarm/alarm.c
    - 输入 project/source/app_src/features/alarm/alarm.c → features/alarm/alarm.c
    - 输入 features/alarm/alarm.c → features/alarm/alarm.c
    """
    p_norm = p.replace('\\', '/')
    idx = p_norm.find('/features/')
    if idx >= 0:
        return p_norm[idx + 1:]
    if p_norm.startswith('features/'):
        return p_norm
    return p_norm


def check_orphan_functions(source_files, search_root, reuse_exempt_symbols=None):
    """反死代码门：本次新增的业务出口函数是否有调用者。

    根因②（plan 门的配套）：plan 门保证有"集成装配 task"，但 do-worker 仍会漏接
    个别叶子函数。实证：MOD-004 经 5 轮 PC 验证后，mqtt_pub_alarm/gb_alarm/nbms_tlv
    至今零调用（安全关键报警上报永不触发）。cppcheck unusedFunction 对非 static
    跨 TU 函数系统性漏报，verify 阶段 env_blocked 测不到 → 只能在此静态拦截。

    判据（反方审查后收紧）：
      - 只看 source_files 中定义的、非 static、业务命名（_ORPHAN_NAME_PREFIXES）函数；
      - 跨 search_root 下全部 .c 文件统计该名字的引用：
          调用 `name(`  或  取地址 `&name`
        减去定义自身那一次出现；
      - 引用为 0 → orphan failure。
      - **`&name` 取地址豁免是必须项**：codebase 有函数指针注册风格
        （如 static 回调表），不豁免会误报。

    入参：
      source_files: 本次改动的源文件（在其中找"新增的"业务函数定义）
      search_root : 调用者搜索根（模块目录或工程 source 根），扫其下全部 .c
      reuse_exempt_symbols: 已验证可复用的出口函数名集合（existing 复用），
                            命中则跳过 orphan 判定，防复用函数被误判死代码
    返回：failures 列表（最多 MAX_ORPHAN_HITS 条），元素含
          {check, symbol, file, line, issue}
    """
    root = Path(search_root)
    if not root.exists():
        return []

    # 1) 收集本次源文件里定义的业务函数（name -> (file, lineno)）
    defined = {}
    for src in source_files:
        path = Path(src)
        if not path.exists():
            continue
        try:
            with path.open(encoding="utf-8", errors="replace") as fh:
                for lineno, line in enumerate(fh, start=1):
                    m = _FUNC_DEF_RE.match(line)
                    if not m:
                        continue
                    if m.group("static"):
                        continue  # static 内部函数不检查
                    name = m.group("name")
                    if name not in defined:
                        defined[name] = (str(path).replace("\\", "/"), lineno)
        except OSError as exc:
            print(f"[coding_review] 读取文件失败 {path}: {exc}", file=sys.stderr)
            raise

    if not defined:
        return []

    # 2) 跨 search_root 全部 .c 文件，统计每个名字的"引用次数"
    #    引用 = 调用 name(、取地址 &name、或作为回调表条目（结构体字段/数组元素/函数指针参数）。
    #    第三种豁免覆盖函数指针注册风格：.fn=handler / {ID, handler} / register(handler)
    call_re = {n: re.compile(r"\b" + re.escape(n) + r"\s*\(") for n in defined}
    addr_re = {n: re.compile(r"&\s*" + re.escape(n) + r"\b") for n in defined}
    struct_re = {n: re.compile(r"(?:^|[^\w])" + re.escape(n) + r"\s*[,;}\)]") for n in defined}
    call_cnt = {n: 0 for n in defined}
    addr_cnt = {n: 0 for n in defined}
    struct_cnt = {n: 0 for n in defined}

    for cfile in root.rglob("*.c"):
        try:
            text = cfile.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for n in defined:
            call_cnt[n] += len(call_re[n].findall(text))
            addr_cnt[n] += len(addr_re[n].findall(text))
            struct_cnt[n] += len(struct_re[n].findall(text))

    # 3) 判定 orphan：调用次数（扣除定义自身 1 次）<=0 且 三种豁免（call/addr/struct）全为 0
    failures = []
    exempt = reuse_exempt_symbols or ()
    for name, (dfile, dline) in sorted(defined.items(), key=lambda kv: kv[1]):
        if name in exempt:
            continue  # 已验证可复用的 existing 出口函数，跳过死代码判定
        real_calls = call_cnt[name] - 1  # 定义处 `name(` 也会被 call_re 命中，扣除
        if real_calls <= 0 and addr_cnt[name] == 0 and struct_cnt[name] == 0:
            failures.append({
                "check": "orphan_function",
                "symbol": name,
                "file": dfile,
                "line": dline,
                "issue": (
                    f"业务出口函数 {name} 在 {root} 下无任何调用者（既无 {name}() 调用、"
                    f"也无 &{name} 取地址注册，亦未在回调表/结构体字段中注册）→ 死代码："
                    f"组包/解析逻辑已实现但永不触发。"
                    f"应在集成装配 task 中接入驱动源（tick/dispatch/事件）"
                ),
            })
            if len(failures) >= MAX_ORPHAN_HITS:
                break
    return failures


def _git_diff_added_lines(since_commit, source_files):
    """从 git diff --unified=0 解析 worker 本次新增的 + 行行号。

    返回 dict: {file_path: {lineno, ...}}。仅含 worker 本次 commit 新增的 + 行，
    baseline 已有 TBD 不计入（避免 baseline TBD 误伤）。
    """
    import subprocess
    abs_files = [str(Path(f).resolve()) for f in source_files if Path(f).exists()]
    if not abs_files:
        return {}
    try:
        proc = subprocess.run(
            ['git', '-C', str(Path(source_files[0]).resolve().parent),
             'diff', '--unified=0', '--no-color', since_commit, '--'] + abs_files,
            capture_output=True, text=True, encoding='utf-8', timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {}
    if proc.returncode != 0:
        return {}
    # 解析 git diff --unified=0 输出：
    #   @@ -X,Y +A,B @@
    #   +line1
    #   +line2
    result = {}  # file -> set of added linenos
    current_file = None
    add_start = None
    add_count = 0
    for ln in proc.stdout.splitlines():
        if ln.startswith('+++ '):
            # +++ b/path  或  +++ /dev/null
            if ln == '+++ /dev/null':
                current_file = None
                continue
            current_file = ln[6:] if ln.startswith('+++ b/') else ln[4:]
            continue
        if ln.startswith('@@'):
            # @@ -X,Y +A,B @@
            m = re.match(r'@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@', ln)
            if m:
                add_start = int(m.group(1))
                add_count = int(m.group(2)) if m.group(2) else 1
            else:
                add_start = None
                add_count = 0
            continue
        if ln.startswith('+') and current_file and add_start is not None:
            result.setdefault(current_file, set()).add(add_start)
            add_start += 1
            add_count -= 1
            if add_count <= 0:
                add_start = None
    # 把绝对路径转为 features/... 短路径（跨平台：与 source_files 列表匹配）
    short = {}
    for abs_p, lines in result.items():
        short[_normalize_features_path(abs_p)] = lines
    return short


def check_tbd_residue(source_files, since_commit=None):
    """扫源文件 TBD/TODO/FIXME 残留。

    since_commit=None（默认）：全文件扫描。
    since_commit=<sha>：仅扫 worker 本次 commit 新增的 + 行，
        baseline 已有 TBD 不计入，避免 evolve 模块收口误伤。
    """
    if since_commit:
        diff_lines = _git_diff_added_lines(since_commit, source_files)
    else:
        diff_lines = None  # 全文件扫描

    failures = []
    scanned = 0
    for src in source_files:
        path = Path(src)
        if not path.exists():
            continue
        scanned += 1  # 实际扫描的文件数（暴露为 last_scanned 属性供调用方校验）
        # 跨平台：用 features/... 相对路径归一化，便于与 _git_diff_added_lines 的 abs path 匹配
        src_norm = _normalize_features_path(str(path))
        scan_lines = diff_lines.get(src_norm) if diff_lines is not None else None
        try:
            with path.open(encoding="utf-8", errors="replace") as fh:
                for lineno, line in enumerate(fh, start=1):
                    # diff-only 模式：仅扫 worker 新增行
                    if scan_lines is not None:
                        if lineno not in scan_lines:
                            continue
                    if TBD_PATTERN.search(line):
                        failures.append({
                            "check": "tbd_residue",
                            "file": src_norm,
                            "line": lineno,
                            "snippet": line.rstrip("\n")[:200],
                        })
                        if len(failures) >= MAX_TBD_HITS:
                            check_tbd_residue.last_scanned = scanned
                            return failures
        except OSError as exc:
            print(f"[coding_review] 读取文件失败 {path}: {exc}", file=sys.stderr)
            raise
    check_tbd_residue.last_scanned = scanned
    return failures


_PLAN_FM_DASHED = re.compile(r"^---\s*\n(.*?)\n---\s*$", re.DOTALL | re.MULTILINE)
_PLAN_FM_FENCED = re.compile(r"```yaml\s*\n(.*?)\n```", re.DOTALL)
_DONE_TASK_STATUS = "done"
_NON_DONE_TASK_STATUSES = ("pending", "ready", "in_progress", "blocked", "coding", "failed", "stale", "skipped")
MAX_TASK_STATUS_HITS = 20
MAX_BASELINE_HITS = 20


def _load_plan_frontmatter(plan_file):
    """读取 plan 文件 frontmatter YAML，返回 dict。

    优先匹配 markdown 生态标准 --- 分隔块，回退 ```yaml``` 代码块；
    无 frontmatter 或解析失败返回 None，由调用方决定 skip/fail。
    """
    path = Path(plan_file)
    if not path.exists():
        return None
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    m = _PLAN_FM_DASHED.search(text) or _PLAN_FM_FENCED.search(text)
    if not m:
        return None
    from fm_yaml import safe_load as _yaml_safe_load  # yaml → stdlib（策略 cell 仅 stdlib）
    try:
        data = _yaml_safe_load(m.group(1)) or {}
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def check_tasks_status(plan_file):
    """计划完成性门：business task 全部 done，且无 open 阻塞决议。

    覆盖范围：计划兑现 + 需求覆盖。
    判据：
      - tasks[] 中 type=business（缺省按 business）的 task 必须 status=done；
        其余非 done 状态（pending/ready/in_progress/blocked/coding/failed/stale/skipped）记失败。
      - unresolved[] 中存在无 resolution/resolved 标记的 open 项，且 severity 含
        blocking_for_TASK 或 status 非 closed/resolved 时记失败。
        闭合判断与 read_resolution(plan_io.py) 对齐：unresolved.id ∈ 顶层
        resolution[].id 也视为已闭合（兜底 user 决议路径绕过 write_resolution、
        未回写 item.status 但顶层段已记录决议的场景）。
      - type=non_business/support 等非业务 task 不卡（如文档/审查任务）。
    """
    data = _load_plan_frontmatter(plan_file)
    if not data:
        return []

    failures = []
    tasks = data.get("tasks") or []
    if not isinstance(tasks, list):
        tasks = []

    for task in tasks:
        if not isinstance(task, dict):
            continue
        task_type = str(task.get("type") or "business").strip().lower()
        if task_type != "business":
            continue
        status = str(task.get("status") or "").strip().lower()
        if status == _DONE_TASK_STATUS:
            continue
        failures.append({
            "check": "tasks_status",
            "task_id": task.get("task_id") or task.get("id") or "?",
            "name": task.get("name") or "",
            "status": status or "unknown",
            "issue": f"业务任务 {task.get('task_id') or task.get('id') or '?'} 状态为 {status or 'unknown'}，必须为 done",
        })
        if len(failures) >= MAX_TASK_STATUS_HITS:
            return failures

    unresolved = data.get("unresolved") or []
    # 顶层 resolution 段兜底：与 read_resolution(plan_io.py:1873) 对齐——
    # write_resolution 把决议写入顶层 resolution 段并回写 item.status；但 user 决议
    # 路径可能绕过 write_resolution 只写顶层段、不回写 status。故 id ∈ resolution[].id
    # 也视为闭合，避免 GATE-TASKS-STATUS 对已决议项误报 open。
    resolution_list = data.get("resolution") or []
    resolved_ids = {r.get("id") for r in resolution_list if isinstance(r, dict)}
    if isinstance(unresolved, list):
        for item in unresolved:
            if not isinstance(item, dict):
                continue
            status = str(item.get("status") or "").strip().lower()
            resolution = item.get("resolution")
            resolved = item.get("resolved")
            severity = str(item.get("severity") or "").lower()
            closed = (
                status in ("closed", "resolved", "done")
                or bool(resolution)
                or resolved is True
                or item.get("id") in resolved_ids
            )
            blocking = "blocking_for_task" in severity
            if not closed and blocking:
                failures.append({
                    "check": "tasks_status",
                    "task_id": item.get("blocking_for") or item.get("id") or "?",
                    "name": item.get("topic") or item.get("name") or "",
                    "status": status or "open",
                    "issue": f"未决议阻塞项 {item.get('id') or item.get('topic') or '?'} 未闭环（status={status or 'open'}）",
                })
                if len(failures) >= MAX_TASK_STATUS_HITS:
                    return failures

    return failures


def _normalize_ws(text):
    return re.sub(r"\s+", " ", str(text or "").strip())


def _normalize_signature(text):
    """规范化 C 函数签名，消解空白与空参数列表差异。

    `( void )` / `(void)` / `()` 在 C 声明中同义，统一成 `()`；
    其余空白压缩为单空格，便于子串/声明段比较。
    """
    norm = _normalize_ws(text)
    norm = re.sub(r"\(\s*void\s*\)", "()", norm)
    norm = re.sub(r"\s*\(\s*\)", "()", norm)
    return norm


def _resolve_header_path(header_file, source_root=None):
    """把 baseline_frozen.public_apis[].file 解析为可访问的头文件路径。

    file 可能是：
      - 绝对路径 → 原样返回；
      - 相对 CWD 即存在 → 原样返回；
      - 相对项目根的路径（如 project/source/app_src/...）→ 用 source_root 拼接。
    返回 Path（可能不存在，由调用方据 exists() 判定漂移）。
    """
    p = Path(header_file)
    if p.is_absolute() or p.exists():
        return p
    if source_root:
        return Path(source_root) / p
    return p


def _signature_still_present(header_file, name, signature, source_root=None):
    """在头文件中校验基线 API 仍存在且签名未变。

    判据（宽松但确定性）：
      - 头文件不存在 → 失败（file 漂移）；
      - 以 word boundary 找到函数名；
      - 若提供 signature，则规范化空白后要求 signature 完整子串命中，或
        函数名所在声明行（到分号/左花括号前）规范化后包含 signature 的参数列表。
    source_root 用于解析相对项目根的头文件路径。
    """
    path = _resolve_header_path(header_file, source_root)
    if not path.exists():
        return False
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False

    if not re.search(r"\b" + re.escape(str(name)) + r"\b", text):
        return False

    if not signature:
        return True

    sig_norm = _normalize_signature(signature)
    if sig_norm and sig_norm in _normalize_signature(text):
        return True

    # 回退：抽取每个 name( ... ) 声明段，规范化后比较包含关系。
    for m in re.finditer(re.escape(str(name)) + r"\s*\([^;{}]*\)", text):
        decl = _normalize_signature(m.group(0))
        if sig_norm and (sig_norm in decl or decl.endswith(sig_norm.split(")", 1)[0] + ")")):
            return True
    return False


def check_baseline_diff(plan_file, source_root=None):
    """基线符号保持门：evolve 模块 baseline_frozen.public_apis[] 签名级漂移检查。

    覆盖范围：基线保持（签名级）。
    判据：
      - baseline_frozen 缺失或 public_apis 为空 → 跳过（new 模块或无基线 API）；
      - public_apis[].name 必须在 file 指定头文件中存在；
      - 若提供 signature，则签名必须未变（规范化空白后匹配）。
    source_root：项目根路径，用于解析 file 中的相对路径（project/source/...）。
    行为级漂移（签名不变语义变）不在本机械门范围，由集成测试兜底。
    """
    data = _load_plan_frontmatter(plan_file)
    if not data:
        return []

    baseline = data.get("baseline_frozen")
    if not isinstance(baseline, dict):
        return []
    apis = baseline.get("public_apis") or []
    if not isinstance(apis, list) or not apis:
        return []

    failures = []
    for api in apis:
        if not isinstance(api, dict):
            continue
        name = api.get("name")
        if not name:
            continue
        header = api.get("file")
        signature = api.get("signature")
        if not header:
            failures.append({
                "check": "baseline_diff",
                "symbol": name,
                "file": "",
                "line": api.get("line"),
                "issue": f"baseline_frozen.public_apis[{name}] 缺少 file 字段，无法校验基线保持",
            })
        elif not _signature_still_present(header, name, signature, source_root):
            failures.append({
                "check": "baseline_diff",
                "symbol": name,
                "file": str(header).replace("\\", "/"),
                "line": api.get("line"),
                "issue": (
                    f"基线 API {name} 在 {header} 中缺失或签名漂移"
                    + (f"；期望签名：{signature}" if signature else "")
                ),
            })
        if len(failures) >= MAX_BASELINE_HITS:
            break

    return failures


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--module", required=True)
    parser.add_argument("--source-files", nargs="+", required=True)
    parser.add_argument("--plan-file", default=None,
                        help="plan 文件路径（tasks_status / baseline_diff 检查依赖其 frontmatter）")
    parser.add_argument("--check-tasks-status", action="store_true",
                        help="启用计划完成性门（business task 全部 done + 无 open 阻塞决议）")
    parser.add_argument("--check-orphans", action="store_true",
                        help="额外启用反死代码门（业务出口函数无调用者检查）")
    parser.add_argument("--search-root", default=None,
                        help="orphan 门的调用者搜索根（模块目录或工程 source 根）")
    parser.add_argument("--check-baseline", action="store_true",
                        help="启用基线符号保持门（evolve 模块 baseline_frozen.public_apis 签名级漂移）")
    parser.add_argument("--source-root", default=None,
                        help="项目根路径，用于解析 baseline_frozen 中的相对头文件路径")
    parser.add_argument("--since-commit", default=None,
                        help="仅扫描此 commit 之后新增的 + 行（diff-only）")
    parser.add_argument("--output-format", choices=["json"], default="json")
    args = parser.parse_args(argv)

    failures = check_tbd_residue(args.source_files, since_commit=args.since_commit)
    checks_run = ["tbd_residue"]

    if args.check_tasks_status and args.plan_file:
        failures = failures + check_tasks_status(args.plan_file)
        checks_run.append("tasks_status")

    if args.check_orphans and args.search_root:
        orphan_failures = check_orphan_functions(args.source_files, args.search_root)
        failures = failures + orphan_failures
        checks_run.append("orphan_function")

    if args.check_baseline and args.plan_file:
        failures = failures + check_baseline_diff(args.plan_file, source_root=args.source_root)
        checks_run.append("baseline_diff")

    # scan_mode 区分扫描模式：
    #   since_commit 显式传 → diff_only（仅扫 worker 本次 commit 新增 + 行，baseline TBD 不计入）
    #   since_commit=None    → full（全文件扫描，baseline TBD 计入 failures）
    # 输出 scan_mode 让调用方据此决定是否需要显式传 --since-commit
    scan_mode = "diff_only" if args.since_commit else "full"

    payload = {
        "passed": len(failures) == 0,
        "module": args.module,
        "checks_run": checks_run,
        "scan_mode": scan_mode,
        "since_commit": args.since_commit,
        "failures": failures,
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
