#!/usr/bin/env python3
"""fix_loop.py — 统一失败修复循环

mode=build_fix:  hard_cap=3，对应 swe-coding-do Step 11 编译失败
mode=verify_fix: hard_cap=8（可授权放宽），对应 swe-coding-verify §6 验证失败

注意：本脚本是编排器逻辑的封装；spawn worker 通过 Agent() 工具，
所以本脚本实际**只负责生成 spawn 参数 JSON 给调用方使用**，以及
处理 worker 返回后的收口（mark-fix-round / 三元组卡死检测 / 重 validator）。

工作流（在调用方编排器循环中使用）：
  1. 调用方按 failure_records 调 build_spawn_params() 拿 spawn 参数表
  2. 调用方按 sliding-window（并发上限 5）spawn workers（Agent 工具）
  3. 调用方收集 worker results 后调本脚本 process_round_results()
  4. 本脚本判定是否 verify_stuck / all_passed / continue_next_round
  5. 调用方按本脚本输出决定下一步动作
"""

import argparse
import json
import sys
from pathlib import Path
from typing import Any

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# 导入同目录 build_fix_context + 共享脚本目录的 helpers/plan_io/pipeline_state
# （布局鲁棒：宿主铺到 .claude/skills/<skill>/scripts/ 时同层落点是 .claude/scripts/；
#   包内 assets/host/skills/<skill>/scripts/ 时同层落点是包内 host/scripts/）
_SCRIPT_DIR = Path(__file__).resolve().parent
_parents = Path(__file__).resolve().parents
_SHARED_DIR = next((c for c in [_SCRIPT_DIR] + ([_parents[3] / "scripts"] if len(_parents) > 3 else [])
                    if (c / "pipeline_state.py").is_file()),
                   _SCRIPT_DIR)
sys.path.insert(0, str(_SCRIPT_DIR))
if str(_SHARED_DIR) != str(_SCRIPT_DIR):
    sys.path.insert(0, str(_SHARED_DIR))
from build_fix_context import build_fix_context  # type: ignore
from helpers.subprocess import run_python_subprocess  # type: ignore  # noqa: E402


# pipeline_state.py 是 argparse subcommand 风格（不能直接 import 函数），统一用 subprocess 调用
_PIPELINE_STATE = str(_SHARED_DIR / "pipeline_state.py")


def _run_pipeline_state(subcommand: str, args: list[str]) -> dict:
    """统一 subprocess 调 pipeline_state.py 的 cmd_* 子命令，解析 JSON 输出。"""
    proc = run_python_subprocess([_PIPELINE_STATE, subcommand, *args], timeout=30)
    try:
        return json.loads(proc.stdout) if proc.stdout else {"exit_code": proc.rc}
    except json.JSONDecodeError:
        return {"exit_code": proc.rc, "stdout": proc.stdout, "stderr": proc.stderr}


def classify_fix(error: str, index_file: str | None = None) -> dict:
    """Wrapper: pipeline_state.py classify-fix."""
    args = ["--error", error]
    if index_file:
        args.extend(["--index", index_file])
    return _run_pipeline_state("classify-fix", args)


def build_s1_errors(s1_json: str, involved_files: list[str], output: str) -> dict:
    """Wrapper: pipeline_state.py build-s1-errors."""
    return _run_pipeline_state("build-s1-errors", [
        "--s1-json", s1_json,
        "--involved-files", ",".join(involved_files),
        "--output", output,
    ])


def mark_fix_round(module: str, round_num: int, errors_json: str, result_file: str) -> dict:
    """Wrapper: pipeline_state.py mark-fix-round."""
    return _run_pipeline_state("mark-fix-round", [
        "--module", module,
        "--round", str(round_num),
        "--errors-json", errors_json,
        "--result-file", result_file,
    ])


# 收敛驱动轮次预算：协议合规类多字段缺陷常需多轮逐字段修复，verify_fix 默认 8 留余量；
# build_fix 编译错误通常 1~2 轮，保持 3。用户可会话内授权放宽（写 run_state.user_overrides）。
HARD_CAP_DEFAULT = {"build_fix": 3, "verify_fix": 8}


def _run_state_path(result_dir: str) -> Path:
    """run_state.json 路径：{result_dir}/.spawn/run_state.json"""
    return Path(result_dir.rstrip("/")) / ".spawn" / "run_state.json"


def load_run_state(result_dir: str) -> dict:
    """读 run_state.json（不存在/损坏返回 {}）。

    承载 t_verify_start（替代跨 Bash 块不持久的 shell 变量）、hard_cap、current_round、
    user_overrides[]（用户会话内授权放宽的留痕）。
    """
    p = _run_state_path(result_dir)
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


def save_run_state(result_dir: str, state: dict) -> None:
    p = _run_state_path(result_dir)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(state, indent=2, ensure_ascii=False), encoding="utf-8")


def init_run_state(result_dir: str, t_verify_start: str, mode: str,
                   hard_cap: int | None = None) -> dict:
    """验证开始时创建 run_state：记录开始时间 + hard_cap（默认按 mode）。"""
    cap = hard_cap if hard_cap is not None else HARD_CAP_DEFAULT[mode]
    state = {
        "t_verify_start": t_verify_start,
        "mode": mode,
        "hard_cap": cap,
        "current_round": 0,
        "firmware_stale": False,
        "user_overrides": [],
    }
    save_run_state(result_dir, state)
    return state


def authorize_override(result_dir: str, what: str, default, override,
                       reason: str = "") -> dict:
    """用户会话内授权放宽某项（如 hard_cap），追加 user_overrides 留痕并应用到 state。"""
    from datetime import datetime
    state = load_run_state(result_dir)
    state.setdefault("user_overrides", []).append({
        "what": what,
        "default": default,
        "override": override,
        "reason": reason,
        "authorized_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "scope": "this_run",
    })
    if what == "hard_cap":
        state["hard_cap"] = override
    save_run_state(result_dir, state)
    return state


def _coerce_override(val):
    """CLI 传入的 override 值转合适类型（hard_cap 等数值转 int，其余原样）。"""
    try:
        return int(val)
    except (ValueError, TypeError):
        return val


def _infer_module_id_from_error(error_signature: str, index_file: str | None = None) -> str | None:
    """从 error_signature 路径段推 module_id。

    根因：classify-fix 对 'project/source/app_src/features/bms/bms.c' 形式的路径可能推断失败，
    candidate_modules 为空 → build_spawn_params 返回 [] → 编排器需手工 spawn。
    本函数：取 error_signature 的 file 段 → 提取 features/<sub>/ 子目录名 → 查 INDEX 匹配 module_id。
    不硬编码映射，靠 INDEX + 路径约定。
    """
    import re
    from pathlib import Path
    if not error_signature:
        return None
    # error_signature 形如：project/source/app_src/features/bms/bms.c:317:5: error: ...
    # 绝对路径含 Windows 盘符（如 E:\），需先剥掉盘符前缀避免 [^:]+ 在 E:\ 处只匹配 E
    sig_clean = re.sub(r'^[A-Za-z]:[/\\]', '', error_signature)
    # greedy [^:]+ 一直吃到第一个冒号（file:line:col:message 形式）
    m = re.match(r'^([^:]+):\d+:\d+:', sig_clean)
    if not m:
        # fallback: 无 line:col 时取开头的非空白 token
        m = re.match(r'^(\S+)', sig_clean)
    if not m:
        return None
    file_path = m.group(1).replace('\\', '/').rstrip('/')
    # 复用 plan_io.read_index + plan frontmatter module_dir 反查
    if not index_file:
        from pipeline_state import resolve_index_file
        index_file = str(resolve_index_file(Path.cwd().resolve()))
    try:
        import sys as _sys
        _plan_io_path = _SHARED_DIR
        if str(_plan_io_path) not in _sys.path:
            _sys.path.insert(0, str(_plan_io_path))
        from plan_io import read_index
        idx_data = read_index(index_file)
        # 构建 module_dir → module_id 映射（plan frontmatter module_dir 权威）
        import yaml as _yaml
        dir_to_mid = {}
        for mm in idx_data.get('modules') or []:
            plan_file = mm.get('plan_file')
            mid = mm.get('module_id')
            if not plan_file or not mid:
                continue
            try:
                plan_text = Path(plan_file).read_text(encoding='utf-8')
                if plan_text.startswith('---'):
                    fm_text = plan_text.split('---', 2)[1]
                else:
                    fm_text = plan_text
                plan_data = _yaml.safe_load(fm_text) or {}
                module_dir = plan_data.get('module_dir', '')
                dir_path = module_dir.split(' ')[0].rstrip('/').replace('\\', '/')
                if dir_path:
                    base = dir_path.split('/')[-1]
                    if base:
                        dir_to_mid[base] = mid
            except (OSError, _yaml.YAMLError):
                continue
        # 匹配 file_path 中 features/ 后路径段与 module_dir basename
        parts = file_path.split('/')
        try:
            idx = parts.index('features')
        except ValueError:
            return None
        # candidates: features 后所有段（含 1/2/3 级子目录与文件名去后缀）
        # 例：features/tsp/mqtt/tsp_mqtt.c → ["tsp", "mqtt", "tsp_mqtt", "tsp_mqtt.c"]
        #     features/bms/bms.c → ["bms", "bms.c"]
        candidates = []
        for j in range(idx + 1, len(parts)):
            candidates.append(parts[j])
            if '.' in parts[j]:
                candidates.append(parts[j].rsplit('.', 1)[0])
        for c in candidates:
            if c in dir_to_mid:
                return dir_to_mid[c]
    except (OSError, ImportError, KeyError):
        pass
    return None


def _infer_module_id_for_record(fr: dict) -> str | None:
    """ISS-029：对任意 failure_type 归因 module_id（compile_error 口径保持不变）。

    归因优先序：
      1) error_signature 的 file 段（compile_error 的既有唯一口径，结果与修订前一致）；
      2) 非 compile_error 类型追加 extra_context.source_file 的 file 段兜底
         （protocol_compliance 等类型的权威落点；其 error_signature 可能只是协议描述、
         不含源码路径）。
    返回 None 表示归因失败，调用方据此登记 attribution_failed=true（不再静默丢弃）。
    """
    inferred = _infer_module_id_from_error(
        fr.get("error_signature", ""), fr.get("index_file"),
    )
    if inferred:
        return inferred
    if fr.get("failure_type") == "compile_error":
        # 回归保护：compile_error 只走 error_signature 一路，不引入新来源，保持既有结果。
        return None
    source_file = (fr.get("extra_context") or {}).get("source_file", "")
    if source_file:
        return _infer_module_id_from_error(source_file, fr.get("index_file"))
    return None


def _failure_fingerprint_parts(fr: dict) -> tuple[str, str]:
    """返回 (category, symbol) 指纹键，供 errors-json 与 same_type 卡死检测共用。

    protocol_compliance 按 (case_id, field) 细化 symbol，使不同协议字段缺陷的三元组唯一；
    其余类型沿用 failure_type 作 category、symbol 空。
    避免不同协议字段缺陷互相误判为同一卡死 / 误触发 same_type 早停。
    """
    ftype = fr.get("failure_type", "")
    if ftype == "protocol_compliance":
        ec = fr.get("extra_context", {})
        symbol = f"{ec.get('case_id', '')}/{ec.get('field', '')}".strip("/")
        return "protocol_compliance", symbol
    return ftype, ""


def _build_error_entry(fr: dict) -> dict:
    """把单条 failure_record 转成 errors-json 条目（供 mark-fix-round 三元组检测消费）。"""
    category, symbol = _failure_fingerprint_parts(fr)
    entry: dict = {
        "category": category,
        "candidate_modules": fr.get("candidate_modules", []),
        "evidence": fr.get("evidence_files", []),
    }
    ftype = fr.get("failure_type", "")
    if ftype == "compile_error":
        entry["file"] = fr.get("error_signature", "").split(":")[0]
    elif ftype == "protocol_compliance":
        entry["file"] = fr.get("extra_context", {}).get("source_file", "")
        entry["symbol"] = symbol
    else:
        entry["file"] = ""
    return entry


def build_spawn_params(failure_records: list[dict], mode: str, round_num: int) -> list[dict]:
    """对每条 failure_record 生成一份 spawn 参数 JSON（给 Agent 工具用）。

    输出每项含：
      - module_id
      - subagent_type: "yxspec-coding-worker"
      - description: "fix {module_id} round {N}"
      - prompt_params: dict，含 fix_context / previous_failures / baseline_action="evolve" / max_tasks=1

    ISS-029：归因失败的记录不再静默丢弃，改为输出 module_id=None +
    attribution_failed=true 的登记项（供编排器人工归因 / 上报）。
    """
    spawn_list = []
    for fr in failure_records:
        fix_context = build_fix_context(fr)
        # classify-fix 仅对 compile_error 调用（保持 do Step 11 + verify §6.1 同口径）
        if fr["failure_type"] == "compile_error":
            cf_result = classify_fix(
                error=fr["error_signature"],
                index_file=fr.get("index_file"),
            )
            # cf_result.confidence 优先于 fix_context.confidence（保持现有逻辑）
            fix_context["confidence"] = cf_result.get("confidence", fix_context["confidence"])

        # candidate_modules 为空时从 error_signature / source_file 路径段推 module_id
        # ISS-029：归因兜底从「仅 compile_error」放开到全部 failure_type。
        # 此前非 compile_error（protocol_compliance / verify_fix 类）无兜底，派发清单静默为空。
        # compile_error 优先序不变（仍只吃 error_signature，不新增来源）。
        candidate_modules = fr.get("candidate_modules") or []
        if not candidate_modules:
            inferred = _infer_module_id_for_record(fr)
            if inferred:
                candidate_modules = [inferred]

        if candidate_modules:
            for module_id in candidate_modules:
                spawn_list.append({
                    "module_id": module_id,
                    "subagent_type": "yxspec-coding-worker",
                    "description": f"fix {module_id} round {round_num}",
                    "prompt_params": {
                        "fix_context": fix_context,
                        "previous_failures": fr.get("evidence_files", []),
                        "baseline_action": "evolve",
                        "max_tasks": 1,
                        "fix_round": round_num,
                        "mode": mode,
                    },
                })
        else:
            # ISS-029：归因仍失败时显式登记 attribution_failed=true，不再静默丢弃。
            # module_id=None 表示无归属模块，编排器据此走人工归因 / 上报，禁止盲派发。
            # 其余字段与正常项同构（只新增字段、不改名），既有消费方按 module_id 判空即可跳过。
            spawn_list.append({
                "module_id": None,
                "subagent_type": "yxspec-coding-worker",
                "description": f"fix <unattributed> round {round_num}",
                "attribution_failed": True,
                "failure_type": fr.get("failure_type", ""),
                "error_signature": fr.get("error_signature", ""),
                "prompt_params": {
                    "fix_context": fix_context,
                    "previous_failures": fr.get("evidence_files", []),
                    "baseline_action": "evolve",
                    "max_tasks": 1,
                    "fix_round": round_num,
                    "mode": mode,
                },
            })
    return spawn_list


def process_round_results(
    worker_results: list[dict],
    failure_records: list[dict],
    round_num: int,
    index_file: str,
    result_dir: str,
    mode: str,
) -> dict:
    """处理一轮 worker 返回，调 mark-fix-round + 三元组卡死检测。

    Args:
      worker_results: list of {module_id, self_check, result_file, fix_summary}
      failure_records: 当轮的失败记录（用于 errors-json 构造）
      round_num: 当前轮次
      index_file: 当前批次 INDEX（留空动态 resolve，F' §4.3）
      result_dir: project/tasks/coding-{do|verify}/
      mode: build_fix | verify_fix

    Returns:
      {
        "passed_modules": [...],
        "failed_modules": [...],
        "stuck_modules": [...],       # 三元组重复 2 轮的模块
        "next_action": "continue" | "halt_stuck" | "halt_stuck_same_type" | "halt_max_rounds" | "all_passed"
      }
    """
    passed = []
    failed = []
    stuck = []

    # 构造本轮 errors-json
    errors_json_path = f"{result_dir.rstrip('/')}/round{round_num}_errors.json"
    if mode == "verify_fix" and any(fr.get("failure_type") == "s1_unstable" for fr in failure_records):
        # S1 失败需要先用 build_s1_errors 翻译
        # 简化：批处理时调每条 s1 的 build_s1_errors
        for fr in failure_records:
            if fr["failure_type"] == "s1_unstable":
                build_s1_errors(
                    s1_json=fr["evidence_files"][0],
                    involved_files=fr["extra_context"].get("involved_files", []),
                    output=errors_json_path,
                )
    else:
        # 非 S1 失败：直接把 failure_records 写成 errors-json。
        # protocol_compliance 经 _build_error_entry 把 case_id/field 编码进 symbol、
        # source_file 填进 file，使 pipeline_state.py 的 (file, symbol, category) 三元组
        # 对每个协议字段缺陷唯一，避免不同字段缺陷互相误判卡死。
        errors_array = [_build_error_entry(fr) for fr in failure_records]
        Path(errors_json_path).write_text(json.dumps(errors_array, indent=2), encoding="utf-8")

    # 每模块调 mark-fix-round
    for wr in worker_results:
        module_id = wr["module_id"]
        if wr.get("self_check") == "passed":
            passed.append(module_id)
        else:
            failed.append(module_id)

        mfr_result = mark_fix_round(
            module=module_id,
            round_num=round_num,
            errors_json=errors_json_path,
            result_file=wr.get("result_file", ""),
        )
        if mfr_result.get("verify_stuck"):
            stuck.append(module_id)

    # 同失败指纹集合连续 2 轮未消除 → halt_stuck_same_type
    # 判定标准：上一轮 errors.json 的 (category, symbol) 指纹集合 ⊆ 本轮 failure_records 指纹集合。
    # 用 (category, symbol) 而非纯 failure_type：protocol_compliance 按 case_id/field 细化，
    # 避免"上轮修 GPS、本轮修 dayTime（同为协议合规）"被误判为无进展早停。
    same_type_stuck: list[str] = []
    if round_num >= 2 and result_dir:
        prev_round = round_num - 1
        prev_errors_path = Path(result_dir.rstrip("/")) / f"round{prev_round}_errors.json"
        if prev_errors_path.exists():
            try:
                prev_keys = {
                    (e.get("category", ""), e.get("symbol", ""))
                    for e in json.loads(prev_errors_path.read_text(encoding="utf-8"))
                    if e.get("category")
                }
                curr_keys = {
                    _failure_fingerprint_parts(fr)
                    for fr in failure_records
                    if fr.get("failure_type")
                }
                if prev_keys and prev_keys <= curr_keys:
                    same_type_stuck = sorted(f"{c}/{s}" for c, s in prev_keys)
            except (json.JSONDecodeError, OSError):
                pass

    # hard_cap 优先读 run_state（用户授权放宽后写入），fallback 模式默认；同步本轮次
    run_state = load_run_state(result_dir)
    hard_cap = run_state.get("hard_cap") or HARD_CAP_DEFAULT[mode]
    run_state["current_round"] = round_num
    save_run_state(result_dir, run_state)

    # 决定 next_action（优先级：same_type_stuck > stuck > all_passed > hard_cap > continue）
    # same_type_stuck 即指纹集合连续 2 轮无进展（卡死早停）；hard_cap 防发散（用户可授权放宽）
    if same_type_stuck:
        next_action = "halt_stuck_same_type"
    elif stuck:
        next_action = "halt_stuck"
    elif not failed:
        next_action = "all_passed"
    elif round_num >= hard_cap:
        next_action = "halt_max_rounds"
    else:
        next_action = "continue"

    return {
        "passed_modules": passed,
        "failed_modules": failed,
        "stuck_modules": stuck,
        "same_type_stuck": same_type_stuck,
        "next_action": next_action,
        "hard_cap": hard_cap,
        "user_overrides": run_state.get("user_overrides", []),
        "errors_json_path": errors_json_path,
    }


def write_state_via_b(module_id: str, status: str, **kwargs) -> int:
    """Write module state by invoking B coding-state-transition skill.

    此函数走 coding-state-transition skill（subprocess transition.py），统一封装
    取时间戳 + plan_io.write_index_row + 可选 commit + 可选 mark-* 等多步骤序列。
    """
    # 包内 vendored 同目录 transition.py 优先（LD-037 自包含）；旧宿主布局候选仅作兜底
    _tr = next((c for c in (_SCRIPT_DIR / "transition.py", _SHARED_DIR / "transition.py",
                            _SHARED_DIR.parent / "skills" / "coding-state-transition" / "scripts" / "transition.py")
                if c.is_file()), _SCRIPT_DIR / "transition.py")
    cmd = [
        str(_tr),
        "--module", module_id,
        "--to", status,
    ]
    for k, v in kwargs.items():
        if k == "commit_files":
            cmd.extend(["--commit-files", str(v)])
        elif k == "commit_prefix":
            cmd.extend(["--commit-prefix", str(v)])
        elif k == "commit_message_body":
            cmd.extend(["--commit-message-body", str(v)])
        elif k == "mark_success" and v:
            cmd.append("--mark-success")
        elif k == "mark_verified" and v:
            cmd.append("--mark-verified")
        elif k == "mark_review_failed" and v:
            cmd.append("--mark-review-failed")
        elif k == "mark_review_cleared" and v:
            cmd.append("--mark-review-cleared")
        elif k == "enable_review_gate" and v:
            cmd.append("--enable-review-gate")
        elif k == "source_files":
            cmd.extend(["--source-files", str(v)])
        elif k == "no_time_stamp" and v:
            cmd.append("--no-time-stamp")
        elif k == "index_file":
            cmd.extend(["--index-file", str(v)])
        else:
            cmd.extend(["--extra-field", f"{k}={v}"])
    return run_python_subprocess(cmd, timeout=120).rc


def main():
    """CLI for orchestrator to drive fix-loop.

    Actions:
      build-spawn-params: 输入 failure_records JSON，输出 spawn 参数 JSON
      process-results:    输入 worker_results + failure_records JSON，输出 next_action JSON
      init-run-state:     验证开始时创建 run_state.json（t_verify_start + hard_cap）
      authorize-override: 用户会话内授权放宽（如 hard_cap），追加 user_overrides 留痕
    """
    parser = argparse.ArgumentParser(description="Unified fix-loop orchestrator helper")
    parser.add_argument("--action", choices=[
        "build-spawn-params", "process-results",
        "init-run-state", "authorize-override",
    ], required=True)
    parser.add_argument("--mode", choices=["build_fix", "verify_fix"], required=True)
    parser.add_argument("--failure-records-json")
    parser.add_argument("--round", type=int)
    parser.add_argument("--worker-results-json", help="Required for process-results action")
    parser.add_argument("--index-file", default="",
                        help="留空则动态 resolve 当前批次 INDEX（F' §4.3；显式指定优先）")
    parser.add_argument("--result-dir", required=True)
    parser.add_argument("--t-verify-start", help="验证开始时间（init-run-state）")
    parser.add_argument("--hard-cap", type=int, help="覆盖默认 hard_cap（init-run-state）")
    parser.add_argument("--what", help="放宽项名（authorize-override，如 hard_cap）")
    parser.add_argument("--override", help="放宽后的值（authorize-override）")
    parser.add_argument("--reason", default="", help="放宽原因（authorize-override 留痕）")
    args = parser.parse_args()
    if not args.index_file:
        from pipeline_state import resolve_index_file  # type: ignore
        args.index_file = str(resolve_index_file(Path.cwd().resolve()))

    if args.action == "init-run-state":
        if not args.t_verify_start:
            print("ERROR: --t-verify-start required for init-run-state", file=sys.stderr)
            return 1
        state = init_run_state(args.result_dir, args.t_verify_start, args.mode, args.hard_cap)
        print(json.dumps(state, indent=2, ensure_ascii=False))
        return 0

    if args.action == "authorize-override":
        if not args.what or args.override is None:
            print("ERROR: --what and --override required for authorize-override", file=sys.stderr)
            return 1
        current = load_run_state(args.result_dir).get(args.what)
        state = authorize_override(args.result_dir, args.what, current,
                                   _coerce_override(args.override), args.reason)
        print(json.dumps(state, indent=2, ensure_ascii=False))
        return 0

    # build-spawn-params / process-results 需要 failure_records + round
    if not args.failure_records_json:
        print("ERROR: --failure-records-json required for this action", file=sys.stderr)
        return 1
    if args.round is None:
        print("ERROR: --round required for this action", file=sys.stderr)
        return 1
    with open(args.failure_records_json, "r", encoding="utf-8") as f:
        failure_records = json.load(f)

    if args.action == "build-spawn-params":
        spawn_list = build_spawn_params(failure_records, args.mode, args.round)
        print(json.dumps(spawn_list, indent=2, ensure_ascii=False))
        return 0

    if args.action == "process-results":
        if not args.worker_results_json:
            print("ERROR: --worker-results-json required for process-results", file=sys.stderr)
            return 1
        with open(args.worker_results_json, "r", encoding="utf-8") as f:
            worker_results = json.load(f)

        result = process_round_results(
            worker_results=worker_results,
            failure_records=failure_records,
            round_num=args.round,
            index_file=args.index_file,
            result_dir=args.result_dir,
            mode=args.mode,
        )
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
