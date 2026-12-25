#!/usr/bin/env python3
"""gate_check.py — 三命令 §1 头部统一封装

Steps:
  1. 验证必需文件存在性
  2. 调 pipeline_state.reconcile 收敛状态
  3. 调 plan_io 读 INDEX 收集模块状态分布
  4. 扫描所有 plan 的 unresolved_pending，找 severity=blocking 未闭合的
  5. 输出 status + drift + unresolved_blocking + modules_by_status + recommendation 的 JSON
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# 公共脚本搜索路径（布局鲁棒）：本脚本可能被宿主铺到 .claude/skills/<skill>/scripts/
# （同层平铺件的规范落点是 .claude/scripts/），也可能在包内 assets/host/skills/<skill>/scripts/
# （同层落点是包内 host/scripts/）。按「候选目录里真有 plan_io.py」选定，禁止写死单一布局。
_SCRIPTS_CANDIDATES = [Path(__file__).resolve().parent]
_parents = Path(__file__).resolve().parents
if len(_parents) > 3:
    _SCRIPTS_CANDIDATES.append(_parents[3] / "scripts")
_SCRIPTS_DIR = next((c for c in _SCRIPTS_CANDIDATES if (c / "plan_io.py").is_file()),
                    _SCRIPTS_CANDIDATES[0])
for _cand in reversed(_SCRIPTS_CANDIDATES):
    if str(_cand) not in sys.path:
        sys.path.insert(0, str(_cand))
try:
    from helpers.subprocess import run_python_subprocess
except ImportError:
    run_python_subprocess = None

from plan_io import read_index, read_resolution  # type: ignore

# pipeline_state.py 用 subprocess 调用（argparse subcommand 风格）；
# 与 plan_io 同目录（_SCRIPTS_DIR），基于 __file__ 组装绝对路径（cwd 语义不受影响：
# pipeline_state 内部按调用方 cwd 解析 state 文件）。
_PIPELINE_STATE = str(_SCRIPTS_DIR / "pipeline_state.py")

# 子进程超时（秒）
_RECONCILE_TIMEOUT = 60.0           # pipeline_state reconcile
_SUBMODULE_STATUS_TIMEOUT = 10      # git submodule status


def reconcile(read_only: bool = False) -> dict:
    """Wrapper: pipeline_state.py reconcile.

    read_only=True 时透传 --dry-run：照常计算并返回 drift，但不写 pipeline_state.json。
    供 next_decision.py 等**纯决策查询**调用，避免「读状态」产生「写文件」副作用。
    plan/do/verify 三命令仍以默认（read_only=False）调用，保持 reconcile 真实落盘
    （含失败 result 归档迁移），行为不变。
    """
    cmd = [_PIPELINE_STATE, "reconcile"]
    if read_only:
        cmd.append("--dry-run")
    if run_python_subprocess is not None:
        try:
            result = run_python_subprocess(cmd, timeout=_RECONCILE_TIMEOUT)
            try:
                return json.loads(result.stdout) if result.stdout else {
                    "drift": [], "exit_code": result.rc
                }
            except json.JSONDecodeError:
                return {"drift": [], "exit_code": result.rc, "stderr": result.stderr}
        except Exception as exc:
            return {"drift": [], "exit_code": -1, "stderr": str(exc)}
    # Fallback when helpers unavailable: bare subprocess without timeout (last-resort).
    import subprocess
    proc = subprocess.run(
        [sys.executable, *cmd],
        capture_output=True, text=True, encoding='utf-8', errors='replace',
    )
    try:
        return json.loads(proc.stdout) if proc.stdout else {"drift": [], "exit_code": proc.returncode}
    except json.JSONDecodeError:
        return {"drift": [], "exit_code": proc.returncode, "stderr": proc.stderr}


def check_registry(registry_file: str) -> dict:
    """校验 SWE.4 契约注册表：存在 + schema + validation.status + 必需字段。

    供 plan 命令 Gate Check 调用，替代命令文档里的内联 assert。
    """
    if not registry_file:
        return {"status": "skip", "detail": "未指定 --registry-file，跳过契约注册表校验"}
    p = Path(registry_file)
    if not p.exists():
        return {"status": "missing", "detail": f"契约注册表不存在：{registry_file}（先执行软件接口规范流程 yxspec-swe-arch-if）"}
    try:
        d = json.loads(p.read_text(encoding='utf-8'))
    except (json.JSONDecodeError, OSError) as e:
        return {"status": "invalid", "detail": f"契约注册表解析失败：{e}"}
    if d.get('schema') != 'yxspec.sw-contract-registry/v1':
        return {"status": "invalid", "detail": "schema 不符 yxspec.sw-contract-registry/v1"}
    vstatus = d.get('validation', {}).get('status')
    if vstatus not in ('pass', 'pass_with_override'):
        return {"status": "invalid", "detail": f"validation.status={vstatus!r}，需 pass/pass_with_override（先执行软件接口规范流程 yxspec-swe-arch-if）"}
    if not (d.get('module_catalog') and d.get('swr_ownership')):
        return {"status": "invalid", "detail": "缺 module_catalog 或 swr_ownership"}
    if d.get('interface_contract') is None:
        return {"status": "invalid", "detail": "缺 interface_contract"}
    return {"status": "ok", "detail": "contract registry ready"}


def check_required_files(command: str, arch_file: str, srs_file: str, index_file: str,
                         registry_file: str = "") -> dict:
    """Verify required files based on command type."""
    result: dict[str, str] = {}

    if command == "plan":
        result["arch"] = "ok" if (arch_file and Path(arch_file).exists()) else "missing"
        result["srs"] = "ok" if (srs_file and Path(srs_file).exists()) else "missing"
        # plan 阶段 INDEX 允许不存在（首次跑场景），存在或不存在均视为 ok
        result["index"] = "ok"
        # SWE.4 契约注册表校验（替代命令文档内联 assert）
        reg = check_registry(registry_file)
        result["registry"] = reg["status"]
        result["registry_detail"] = reg["detail"]
    elif command == "do":
        result["index"] = "ok" if Path(index_file).exists() else "missing"
        result["arch"] = "ok" if (arch_file and Path(arch_file).exists()) else "optional"
        result["srs"] = "ok" if (srs_file and Path(srs_file).exists()) else "optional"
    elif command == "verify":
        result["index"] = "ok" if Path(index_file).exists() else "missing"
        result["arch"] = "optional"
        result["srs"] = "optional"

    return result


def check_submodules() -> list:
    """返回未初始化的 submodule 路径列表。
    空列表 = 全部已初始化或无法检测（git 不可用/超时/异常时放过）。
    """
    try:
        r = subprocess.run(
            ['git', 'submodule', 'status'],
            capture_output=True, text=True, timeout=_SUBMODULE_STATUS_TIMEOUT
        )
    except Exception:
        return []

    if r.returncode != 0:
        return []

    uninit = []
    for line in r.stdout.split('\n'):
        # 未初始化 submodule 以 '-' 开头: -<sha> <path>
        if line.startswith('-'):
            parts = line[1:].strip().split()
            if len(parts) >= 2:
                uninit.append(parts[1])
    return uninit


def scan_unresolved_blocking(index_file: str) -> list:
    """Scan plan files (from INDEX modules[].plan_file) for unresolved_pending severity=blocking.

    v4.1 §5.3：改 index 驱动（替代 glob plan_dir），使命中批次目录内的 plan。
    """
    blocking: list = []
    idx_path = Path(index_file)
    if not idx_path.exists():
        return blocking
    try:
        from plan_io import read_index
        data = read_index(index_file)
    except Exception:
        return blocking
    for m in data.get('modules') or []:
        plan_file = m.get('plan_file')
        if not plan_file:
            continue
        pf = Path(plan_file)
        if not pf.exists():
            continue
        try:
            res = read_resolution(str(pf))
            for item in res.get("unresolved_pending", []):
                if item.get("severity") == "blocking":
                    blocking.append({
                        "plan_file": str(pf),
                        "u_id": item.get("id", "U-?"),
                        "topic": (item.get("topic") or "")[:80],
                        "severity": "blocking",
                    })
        except Exception as e:
            # plan 文件不规范 → 跳过但记录 warning
            print(f"WARNING: failed to read resolution from {pf}: {e}", file=sys.stderr)
            continue

    return blocking


def _norm_mod(mod_id: str) -> str:
    """Normalize module id for matching: strip非字母数字, 大写。
    'MOD-002' / 'MOD002' / 'mod_002' → 'MOD002'."""
    return re.sub(r"[^A-Za-z0-9]", "", mod_id or "").upper()


def scan_coding_plan_review(plan_dir: str = "project/tasks/coding-plan/") -> dict:
    """扫描最新 review-swe_coding_plan-*.md，提取整体 verdict 与已审模块清单。

    返回 {'report': str|None, 'verdict': str|None, 'reviewed_modules': set, 'rejected_modules': set}
    - verdict：§1 审查摘要里的整体 **审查结论**（approved/conditional/rejected）
    - reviewed_modules：§2 检查明细中出现过的模块（归一化 ID 集合）
    - rejected_modules：§3 偏离项中有未关闭 Major 的模块（保守起见，仅用整体 verdict 兜底）
    """
    result: dict = {"report": None, "verdict": None, "reviewed_modules": set(), "rejected_modules": set()}
    plan_path = Path(plan_dir)
    if not plan_path.exists():
        return result

    reports = sorted(plan_path.glob("review-swe_coding_plan-*.md"))
    if not reports:
        return result
    report = reports[-1]  # 文件名含 {yyyy}-{nnn}，字典序最大即最新
    result["report"] = str(report)

    try:
        text = report.read_text(encoding="utf-8", errors="replace")
    except Exception as e:
        print(f"WARNING: failed to read review report {report}: {e}", file=sys.stderr)
        return result

    # 整体 verdict：匹配 §1 摘要表 | **审查结论** | **xxx** |
    m = re.search(r"审查结论.*?\b(approved|conditional|rejected)\b", text, re.IGNORECASE)
    if m:
        result["verdict"] = m.group(1).lower()

    # 已审模块：从 CHK-PLAN-MOD{NNN}- 与 DEV-MOD{NNN}- 编号，以及表头模块行 MOD-{NNN} 中归集
    for mm in re.finditer(r"\bMOD[-_]?(\d{2,4})\b", text):
        result["reviewed_modules"].add("MOD" + mm.group(1))

    return result


def _load_status_counts(state_path, index_file):
    """读取模块状态分布——优先 pipeline_state.json（reconcile 后的事实源），
    缺失/损坏 → fallback read_index（INDEX 声明）。

    返回 (modules_by_status: dict, planned_module_ids: list)。

    A-22 根因：gate 原 read_index 读滞后 INDEX 误判 planned=0（reconcile 已把
    done→planned/partial_done drift 写入 state 但 INDEX 未回写）。gate main 已内置
    reconcile，state 为当场算出的最新事实，故读 state 不滞后。state 缺失/损坏时
    回退 INDEX（保持原行为，向后兼容）。
    """
    modules_by_status = {}
    planned_module_ids = []

    def _count(mid, status):
        modules_by_status[status] = modules_by_status.get(status, 0) + 1
        if status == "planned":
            planned_module_ids.append(mid)

    sp = Path(state_path)
    if sp.is_file():
        try:
            state = json.loads(sp.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = None
        if state is not None:
            mods = state.get("modules") or {}
            if isinstance(mods, dict):
                for mid, ms in mods.items():
                    if isinstance(ms, dict):
                        _count(mid, ms.get("status", "?"))
            elif isinstance(mods, list):
                for m in mods:
                    if isinstance(m, dict):
                        _count(m.get("module_id", "?"), m.get("status", "?"))
            return modules_by_status, planned_module_ids

    # fallback INDEX（state 缺失/损坏）
    try:
        idx = read_index(index_file)
        for m in idx.get("modules", []):
            _count(m.get("module_id", "?"), m.get("status", "?"))
    except Exception:
        pass
    return modules_by_status, planned_module_ids


def determine_status(
    command: str,
    required_files: dict,
    unresolved_blocking: list,
    modules_by_status: dict,
    enforce_resolution: bool,
    review_gate: dict | None = None,
):
    """Return (status, recommendation)."""
    # 必需文件缺失
    for k, v in required_files.items():
        if v == "missing":
            return ("block", f"必需文件缺失：{k}")

    # plan + 契约注册表无效（未传 --registry-file 时 status=skip，放过；缺失走上面 missing 分支）
    if command == "plan" and required_files.get("registry") == "invalid":
        return ("block", f"契约注册表未就绪：{required_files.get('registry_detail', '')}")

    # do + enforce_resolution + 有 blocking 未决议
    if command == "do" and enforce_resolution and unresolved_blocking:
        n = len(unresolved_blocking)
        return ("block", f"请先决议 {n} 个 blocking unresolved（运行 yxspec:swe-coding-plan 完成决议）")

    # do + 无可执行模块：候选扩展为 planned ∪ partial_done ∪ failed（A-19 断点续传）。
    # failed 已含 review_failed（reconcile 将 review_failed 归入 failed 状态）。
    if command == "do":
        resumable = sum(
            modules_by_status.get(k, 0)
            for k in ("planned", "partial_done", "failed")
        )
        if resumable == 0:
            return ("block", "尚无可执行模块（planned/partial_done/failed 均为 0），请先执行 yxspec:swe-coding-plan")

    # do + enforce_review：本次将执行的 planned 模块必须均已通过 swe_coding_plan 审查
    if command == "do" and review_gate is not None:
        rg = review_gate
        scan = rg.get("scan", {})
        target_modules = rg.get("target_modules", [])  # 本次 do 将执行的模块归一化 ID
        if not scan.get("report"):
            return ("block", "编码计划审查未执行，请先执行编码计划审查（yxspec-review swe_coding_plan）")
        if scan.get("verdict") == "rejected":
            return ("block", "编码计划审查结论为 rejected，请修正偏离项后重新执行编码计划审查（yxspec-review swe_coding_plan）")
        reviewed = scan.get("reviewed_modules", set())
        unreviewed = [m for m in target_modules if _norm_mod(m) not in reviewed]
        if unreviewed:
            lst = ", ".join(sorted(unreviewed))
            return ("block", f"以下待编码模块尚未通过编码计划审查：{lst}，请先执行编码计划审查（yxspec-review swe_coding_plan）")

    # verify + 无 done 模块
    if command == "verify":
        done = (
            modules_by_status.get("done", 0)
            + modules_by_status.get("done_with_blocked_tasks", 0)
            + modules_by_status.get("verified", 0)
        )
        if done == 0:
            return ("block", "尚无 done 状态的模块，请先执行 yxspec:swe-coding-do")

    return ("pass", "可以进入下一步")


def main():
    parser = argparse.ArgumentParser(description="Gate Check + reconcile for three commands")
    parser.add_argument("--command", choices=["plan", "do", "verify"], required=True)
    parser.add_argument("--index-file", default="project/tasks/coding-plan/coding-plan-index.md")
    parser.add_argument("--arch-file", default="")
    parser.add_argument("--srs-file", default="")
    parser.add_argument("--registry-file", default="",
                        help="plan 命令：SWE.4 契约注册表路径 sw-contract-registry-{spec}.json")
    parser.add_argument("--enforce-resolution", action="store_true")
    parser.add_argument("--enforce-review", action="store_true",
                        help="do 命令：要求本次将执行的 planned 模块均已通过 swe_coding_plan 审查")
    parser.add_argument("--module", default="",
                        help="do 命令限定单模块时的 module_id；省略则审查门控覆盖全部 planned 模块")
    parser.add_argument("--all", action="store_true",
                        help="显式全模块模式；与省略 --module 等价，与 --module 互斥")
    parser.add_argument("--plan-dir", default="project/tasks/coding-plan/")
    parser.add_argument("--read-only", action="store_true",
                        help="只读模式：reconcile 透传 --dry-run，照常算 drift 但不写 "
                             "pipeline_state.json。供 next_decision.py 纯决策查询调用；"
                             "plan/do/verify 命令不传此开关，保持真实落盘。")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    # --all 与 --module 互斥（--all 是「省略 --module」的显式别名）
    if args.all and args.module:
        parser.error("--all 与 --module 互斥：--all 等价于省略 --module（全模块模式）")

    # Step 1: required files check
    required_files = check_required_files(
        args.command, args.arch_file, args.srs_file, args.index_file,
        args.registry_file,
    )

    # submodule 初始化检测（仅 do/verify 命令阻断，plan 命令放过）。
    # 范围收敛到本批次工程路径（INDEX project_path）所在/所含的子模块：多工程仓（如
    # mpu/app + mpu/sdk + mcu/app + mcu/boot）里与本轨无关的子模块未检出不应拦截本轨编码；
    # project_path 读不到时保持旧口径（全部子模块）。
    if args.command in ('do', 'verify'):
        uninit = check_submodules()
        try:
            _scope = str((read_index(args.index_file) or {}).get("project_path") or "").strip().rstrip("/")
        except Exception:
            _scope = ""
        if _scope:
            uninit = [p for p in uninit
                      if p == _scope or _scope.startswith(p + "/") or p.startswith(_scope + "/")]
        if uninit:
            output = {
                "status": "block",
                "error_type": "gate_block",
                "recommendation": (
                    "子模块未初始化：{}。"
                    "请运行: git submodule update --init".format(', '.join(uninit))
                ),
                "required_files": required_files,
                "reconcile_drift": [],
                "unresolved_blocking": [],
                "modules_by_status": {},
                "review_gate": None,
                "script_errors": [],
            }
            if args.json:
                print(json.dumps(output, indent=2, ensure_ascii=False))
            sys.exit(1)

    # 脚本级错误收集（与 gate_block 区分，供调用方判定是否需要运维介入）
    script_errors: list = []

    # Step 2: reconcile (only if pipeline_state.json exists)
    drift: list = []
    try:
        reconcile_result = reconcile(read_only=args.read_only)
        if isinstance(reconcile_result, dict):
            drift = reconcile_result.get("drift", [])
    except FileNotFoundError:
        pass  # pipeline_state.json 不存在（首次跑）
    except Exception as e:
        msg = f"reconcile 失败: {e}"
        print(f"WARNING: {msg}", file=sys.stderr)
        script_errors.append(msg)

    # Step 3: 读模块状态分布——优先 pipeline_state.json（reconcile 后事实源，A-22），
    # fallback INDEX。gate main 已内置 reconcile，state 为当场算出的最新状态，无滞后。
    try:
        try:
            from pathlib import Path as _P
            from pipeline_state import resolve_state_file
            _state_file = str(resolve_state_file(_P.cwd()))
        except Exception:
            _state_file = None  # F' 顶层不保留；无批次/批次无 state → 降级空 modules
        if _state_file:
            modules_by_status, planned_module_ids = _load_status_counts(
                _state_file, args.index_file
            )
        else:
            modules_by_status, planned_module_ids = {}, []
    except Exception as e:
        msg = f"_load_status_counts 失败: {e}"
        print(f"WARNING: {msg}", file=sys.stderr)
        script_errors.append(msg)
        modules_by_status, planned_module_ids = {}, []

    # Step 4: unresolved blocking scan
    unresolved_blocking = scan_unresolved_blocking(args.index_file)

    # Step 4b: review 门控扫描（仅 do + --enforce-review）
    review_gate: dict | None = None
    if args.command == "do" and args.enforce_review:
        scan = scan_coding_plan_review(args.plan_dir)
        # 本次 do 将执行的模块：指定 --module 则单模块，否则全部 planned 模块
        target_modules = [args.module] if args.module else planned_module_ids
        review_gate = {
            "scan": scan,
            "target_modules": [t for t in target_modules if t],
        }

    # Step 5: determine status
    status, recommendation = determine_status(
        args.command, required_files, unresolved_blocking,
        modules_by_status, args.enforce_resolution,
        review_gate=review_gate,
    )

    # review 门控扫描结果转为可序列化摘要
    review_summary: dict | None = None
    if review_gate is not None:
        scan = review_gate["scan"]
        review_summary = {
            "report": scan.get("report"),
            "verdict": scan.get("verdict"),
            "reviewed_modules": sorted(scan.get("reviewed_modules", set())),
            "target_modules": review_gate["target_modules"],
        }

    # 修订依据 ISS-022：SKILL 约定「pass → 取 project_path」（yxspec-swe-coding-do/
    # SKILL.md:113/:115 与 rules/freeze-rules.md:12 双处消费），但 output 从未带出该键
    # → 消费端恒取 null，被迫用 --path 兜底。INDEX frontmatter 已由 plan_io.init_index
    # 写入 project_path，此处原样带出；读取失败按可观测降级（WARN + script_errors）。
    project_path = None
    try:
        project_path = (read_index(args.index_file) or {}).get("project_path")
    except Exception as e:
        msg = f"project_path 读取失败: {e}"
        print(f"WARNING: {msg}", file=sys.stderr)
        script_errors.append(msg)

    # error_type: 区分业务门禁阻断 (gate_block) 与脚本内部错误 (script_error)
    if script_errors:
        error_type = "script_error" if status == "pass" else "gate_block+script_error"
    else:
        error_type = "gate_block" if status == "block" else "none"

    output = {
        "status": status,
        "error_type": error_type,
        "project_path": project_path,
        "required_files": required_files,
        "reconcile_drift": drift,
        "unresolved_blocking": unresolved_blocking,
        "modules_by_status": modules_by_status,
        "review_gate": review_summary,
        "recommendation": recommendation,
        "script_errors": script_errors,
    }

    if args.json:
        print(json.dumps(output, indent=2, ensure_ascii=False))
    else:
        print(f"status: {status}")
        print(f"recommendation: {recommendation}")
        if unresolved_blocking:
            print(f"blocking unresolved: {len(unresolved_blocking)}")

    sys.exit(0 if status == "pass" else 1)


if __name__ == "__main__":
    main()
