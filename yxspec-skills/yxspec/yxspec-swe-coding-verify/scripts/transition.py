#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""transition.py — 编排器侧模块状态原子转移

操作顺序：
  1. 取时间戳（除非 --no-time-stamp）
  2. （可选）--enable-review-gate → coding_review.check_tbd_residue 扫残留
  3. plan_io.write_index_row 写状态 + 时间字段 + extra fields
  4. （可选）--commit-files → submodule-aware-commit
  5. （可选）--mark-* → pipeline_state.mark_*
  6. 输出 JSON {status, ...}

注意：
  - coding_review 中的真实函数名是 check_tbd_residue（plan 模板误写 scan_residue）。
  - pipeline_state.py 是 argparse subcommand 风格，统一用 subprocess wrapper 调用。
  - plan_io.write_index_row / read_index 已作为 Python 函数暴露，直接 import 调用。

退出码：
  0 - 操作成功（含 review failed 自动转写 failed 也算成功）
  1 - index 写入异常或致命错误
"""

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass


# 公共脚本搜索路径：.../.claude/skills/coding-state-transition/scripts/transition.py
# parents[0]=scripts, [1]=coding-state-transition, [2]=skills, [3]=.claude → 加 /scripts
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts"))
from plan_io import write_index_row, read_index, write_task_status, INDEX_STATUS_VALUES  # type: ignore  # noqa: E402
from coding_review import check_tbd_residue, check_orphan_functions  # type: ignore  # noqa: E402
from helpers.subprocess import run_python_subprocess  # type: ignore  # noqa: E402

import yaml  # noqa: E402  # 解析 --from-result 的 coding-result YAML frontmatter

# pipeline_state.py 是 argparse subcommand 风格，用 subprocess 调用。
# 包内自包含（LD-037）：与本脚本同目录 vendored；旧值 `.claude/scripts/pipeline_state.py`
# 依赖工作区根 .claude/scripts/ 铺设（host_supply=off 后该目录不存在 → mark-success 静默失败）。
_PIPELINE_STATE = str(Path(__file__).resolve().parent / "pipeline_state.py")
# submodule-aware-commit：优先包内 vendored 副本，缺失回退宿主技能库按名加载
_SUBMODULE_COMMIT = next(
    (str(c) for c in (Path(__file__).resolve().parent / "submodule_commit.py",
                      Path(".claude/skills/submodule-aware-commit/scripts/submodule_commit.py"))
     if c.is_file()),
    ".claude/skills/submodule-aware-commit/scripts/submodule_commit.py")


def _run_pipeline_state(subcommand: str, args: list) -> dict:
    """统一 subprocess 调 pipeline_state.py 的 cmd_* 子命令，解析 JSON 输出。"""
    proc = run_python_subprocess([_PIPELINE_STATE, subcommand, *args], timeout=30)
    try:
        return json.loads(proc.stdout) if proc.stdout else {"exit_code": proc.rc}
    except json.JSONDecodeError:
        return {"exit_code": proc.rc, "stdout": proc.stdout, "stderr": proc.stderr}


def mark_success(module: str, sha: str, submodule_sha: str = "", files: str = "") -> dict:
    """Wrapper: pipeline_state.py mark-success."""
    args = ["--module", module, "--sha", sha, "--json"]
    if submodule_sha:
        args.extend(["--submodule-sha", submodule_sha])
    if files:
        args.extend(["--files", files])
    return _run_pipeline_state("mark-success", args)


def mark_verified(module: str) -> dict:
    """Wrapper: pipeline_state.py mark-verified."""
    return _run_pipeline_state("mark-verified", ["--module", module])


def mark_review_failed(module: str, summary: str) -> dict:
    """Wrapper: pipeline_state.py mark-review-failed."""
    return _run_pipeline_state(
        "mark-review-failed",
        ["--module", module, "--summary", summary, "--json"],
    )


def mark_review_cleared(module: str) -> dict:
    """Wrapper: pipeline_state.py mark-review-cleared."""
    return _run_pipeline_state(
        "mark-review-cleared",
        ["--module", module, "--json"],
    )


def get_timestamp() -> str:
    """统一时间格式：YYYY-MM-DD HH:MM:SS（项目约定）。"""
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def derive_time_field_name(target_status: str):
    """根据目标状态决定写哪个时间字段（None 表示不写）。"""
    return {
        # plan_start 不由 status 自动派生；编排器若需打"开始 plan"时间戳，
        # 请直接 transition --extra-field plan_start=$T_now。
        "planned": "plan_done_at",
        "coding": "coding_start",
        "done": "coding_done_at",
        "partial_done": "coding_done_at",
        "failed": "coding_done_at",
        "verified": "verify_done_at",
        "verify_stuck": "verify_done_at",
        "blocked": None,
        "review_failed": None,
        "review_cleared": None,
    }.get(target_status)


def _parse_gitmodules_paths(repo_root: Path) -> list:
    """读 .gitmodules 的 path 条目，长度降序（与 submodule_commit.py 同逻辑）。

    用于把子模块相对路径归一到主仓相对——调用方常传 features/...（plan
    frontmatter 坐标系），而 transition.py 工作目录是主仓 root，需补子模块前缀。
    """
    gm = Path(repo_root) / ".gitmodules"
    if not gm.exists():
        return []
    txt = gm.read_text(encoding="utf-8", errors="replace")
    paths = [m.group(1).strip() for m in
             re.finditer(r"^\s*path\s*=\s*(.+?)\s*$", txt, flags=re.MULTILINE)]
    paths.sort(key=len, reverse=True)  # 长前缀优先（project/source/app_src 优先于 project/source）
    return paths


def normalize_repo_paths(files: list, repo_root: Path) -> tuple:
    """把任意坐标系（主仓相对/子模块相对/绝对）路径归一到主仓相对。

    解析顺序：原样 → 逐个 .gitmodules submodule 前缀补全 → 绝对路径相对化。
    返回 (resolved, missing)。missing 非空时由调用方决策 fail-closed
    （全部缺失 = 调用方路径 bug，禁止静默通过 review-gate）。

    背景：source_files 存在三种坐标系——plan frontmatter 用子模块相对（features/...），
    coding-result 用主仓相对（project/source/app_src/features/...），build_result 用
    绝对路径。本函数统一到主仓相对，供 review-gate / commit 消费。
    """
    repo_root = Path(repo_root).resolve()
    sub_roots = _parse_gitmodules_paths(repo_root)
    resolved, missing = [], []
    for f in files:
        f = f.strip().replace("\\", "/")
        if not f:
            continue
        # 绝对路径 → 相对化
        if os.path.isabs(f):
            try:
                f = str(Path(f).resolve().relative_to(repo_root)).replace("\\", "/")
            except ValueError:
                missing.append(f)
                continue
        # 原样命中 → 直接用；否则逐个 submodule 前缀补全
        candidates = [f] + [f"{sr}/{f}" for sr in sub_roots]
        hit = next((c for c in candidates if (repo_root / c).exists()), None)
        (resolved if hit else missing).append(hit or f)
    return resolved, missing


def commit_via_submodule_aware(files: list, prefix: str, message_body: str) -> dict:
    """Invoke submodule_commit.py（包内 vendored 优先，宿主 submodule-aware-commit 兜底）."""
    proc = run_python_subprocess([
        _SUBMODULE_COMMIT,
        "--files", ",".join(files),
        "--prefix", prefix,
        "--message-body", message_body,
        "--json",
    ], timeout=60)
    if proc.rc == 0 and proc.stdout:
        try:
            return json.loads(proc.stdout)
        except json.JSONDecodeError:
            pass
    return {
        "status": "fail",
        "stderr": proc.stderr,
        "stdout": proc.stdout,
        "exit_code": proc.rc,
    }


def main():
    parser = argparse.ArgumentParser(description="Atomic module state transition")
    parser.add_argument("--module", required=True, help="MOD-ID or COMMON")
    parser.add_argument(
        "--to",
        required=True,
        choices=sorted(INDEX_STATUS_VALUES),
        # 状态体系：planned → coding → partial_done → done | done_with_blocked_tasks | failed | blocked | verified | verify_stuck
    )
    parser.add_argument(
        "--extra-field", action="append", default=[],
        help="key=value, can repeat",
    )
    parser.add_argument("--commit-files", help="comma-separated file list")
    parser.add_argument(
        "--commit-prefix", default="Added",
        choices=["Added", "Fixed", "Doc", "Remove", "Revert"],
    )
    parser.add_argument("--commit-message-body", default="")
    parser.add_argument("--enable-review-gate", action="store_true")
    parser.add_argument("--source-files", default="",
                        help="comma-separated source files (for review-gate)")
    parser.add_argument("--review-search-root", default="",
                        help="orphan 门调用者搜索根（工程 source 根）；为空则跳过反死代码门")
    parser.add_argument("--since-commit", default="",
                        help="review-gate diff-only 模式（仅扫此 commit 之后新增的 + 行，避免 baseline TBD 误伤）")
    parser.add_argument("--reuse-exempt-symbols", default="",
                        help="逗号分隔的已验证复用出口函数名（existing 复用），豁免反死代码门")
    parser.add_argument("--mark-success", dest="mark_success", action="store_true")
    parser.add_argument("--mark-verified", dest="mark_verified", action="store_true")
    parser.add_argument("--mark-review-failed", dest="mark_review_failed", action="store_true")
    parser.add_argument("--mark-review-cleared", dest="mark_review_cleared", action="store_true")
    parser.add_argument("--no-time-stamp", action="store_true")
    parser.add_argument(
        "--index-file", default="",
        help="留空则动态 resolve 当前批次 INDEX（F' §4.3；显式指定优先）",
    )
    # transition 收口时从 result 文件批量标 task status done（替代编排器手工循环）
    parser.add_argument(
        "--from-result", default="",
        help="coding-result-MOD-XXX.md 路径；自动读 completed_tasks[] 批量 plan_io.write-task-status done；需同时传 --plan-file",
    )
    parser.add_argument(
        "--plan-file", default="",
        help="plan frontmatter 文件路径（--from-result 配套使用）",
    )
    parser.add_argument(
        "--source-root", default="",
        help="源码根目录；--from-result 批量标 done 时校验 task.done_assert 符号已落地（防假完成，退出码 13）。"
             "缺省取 INDEX frontmatter project_path（多工程仓按轨： project/source/<track>/app），"
             "读不到回退 project/source/app_src",
    )
    args = parser.parse_args()
    if not args.index_file:
        from pipeline_state import resolve_index_file  # type: ignore
        args.index_file = str(resolve_index_file(Path.cwd().resolve()))
    if not args.source_root:
        try:
            args.source_root = str((read_index(args.index_file) or {}).get("project_path") or "")
        except Exception:
            args.source_root = ""
        args.source_root = args.source_root or "project/source/app_src"

    output = {"module": args.module, "to": args.to}

    # Step 1: timestamp
    ts = None if args.no_time_stamp else get_timestamp()
    output["timestamp"] = ts

    # Step 2: review-gate（可选）
    review_status = None
    if args.enable_review_gate and args.source_files:
        raw_list = [s for s in args.source_files.split(",") if s.strip()]
        # 路径归一化（plan frontmatter 子模块相对 / result 主仓相对 / 绝对 → 统一主仓相对）
        source_list, path_missing = normalize_repo_paths(raw_list, Path.cwd())
        if raw_list and not source_list:
            # 全部路径无法解析 = 调用方 bug，禁止静默通过质量门（fail-closed）
            output["status"] = "error"
            output["error"] = ("review-gate source_files 全部无法解析（路径坐标系错配）"
                               f": {path_missing}")
            print(json.dumps(output, indent=2, ensure_ascii=False))
            sys.exit(2)
        if path_missing:
            output["review_skipped_files"] = path_missing  # 部分缺失显式可见
        residue = check_tbd_residue(
            source_list,
            since_commit=args.since_commit.strip() or None,
        )
        output["review_scanned_files"] = getattr(check_tbd_residue, "last_scanned", None)
        # 反死代码门：仅当提供 search-root 时启用
        orphans = []
        if args.review_search_root.strip():
            exempt = {s.strip() for s in args.reuse_exempt_symbols.split(",") if s.strip()}
            root_resolved, _ = normalize_repo_paths([args.review_search_root.strip()], Path.cwd())
            if root_resolved:
                orphans = check_orphan_functions(
                    source_list, root_resolved[0],
                    reuse_exempt_symbols=exempt)
            else:
                output["review_search_root_unresolved"] = args.review_search_root.strip()
        if residue or orphans:
            review_status = "failed"
            parts = []
            if residue:
                first = residue[0]
                parts.append(
                    f"{len(residue)} TBD/TODO/FIXME, "
                    f"first at {first.get('file', '?')}:{first.get('line', '?')}")
                output["review_residue"] = residue
            if orphans:
                parts.append(
                    f"{len(orphans)} orphan fn ("
                    + ",".join(o.get("symbol", "?") for o in orphans[:3])
                    + ")")
                output["review_orphans"] = orphans
            output["review_failed_summary"] = ("review_failed: " + "; ".join(parts))[:200]
        else:
            review_status = "cleared"
        # check_tbd_residue / check_orphan_functions 抛异常（OSError/代码 bug）时不吞：
        # 直接传播 → Step 3 write 未执行 → 进程非零退出 → 编排器 fail-closed

    # review failed 时强制 to=failed（仅当原 to 是 done/partial_done）
    effective_to = args.to
    if review_status == "failed" and args.to in ("done", "partial_done"):
        effective_to = "failed"
        output["forced_to_failed_by_review"] = True

    if (args.mark_success and args.enable_review_gate
            and review_status == "failed"):
        output["status"] = "fail"
        output["error"] = (
            "mark-success 与 review-gate 互斥：review 失败时禁止同时 mark-success。"
            "请二选一：(1) 先清掉源码 TBD/orphan 再 mark-success；"
            "(2) 改用 --mark-review-failed。"
        )
        output["review_failed_summary"] = output.get("review_failed_summary", "review_failed")
        print(json.dumps(output, indent=2, ensure_ascii=False))
        sys.exit(2)

    # Step 2.5: --from-result 批量标 plan tasks[] done
    if args.from_result:
        if not args.plan_file:
            output["from_result_error"] = "--from-result 必须配合 --plan-file 使用"
            output["status"] = "fail"
            print(json.dumps(output, indent=2, ensure_ascii=False))
            sys.exit(1)
        try:
            with open(args.from_result, encoding="utf-8") as fh:
                fm_text = fh.read()
            # YAML frontmatter 解析（"---" 包夹）
            if fm_text.startswith("---"):
                fm_text = fm_text.split("---", 2)[1]
            fm = yaml.safe_load(fm_text) or {}
            completed = fm.get("completed_tasks") or []
            task_blocked = fm.get("task_blocked_unresolved") or []
            blocked_ids = {t.get("task_id") for t in task_blocked if t.get("task_id")}
            bulk_log = []
            for tid in completed:
                # 已被 result 标 blocked 的 task 不强制改 done（保留 blocked 状态供 done_with_blocked_tasks 区分）
                if tid in blocked_ids:
                    continue
                try:
                    write_task_status(args.plan_file, tid, "done",
                                      source_root=args.source_root)
                    bulk_log.append({"task": tid, "status": "done"})
                except Exception as exc:
                    bulk_log.append({"task": tid, "status": "error", "error": str(exc)})
            output["from_result_bulk"] = bulk_log
        except Exception as exc:
            output["from_result_error"] = str(exc)
            output["status"] = "fail"
            print(json.dumps(output, indent=2, ensure_ascii=False))
            sys.exit(1)

    # Step 3: write-index-row
    fields = {"status": effective_to}
    time_field = derive_time_field_name(effective_to)
    if ts and time_field:
        fields[time_field] = ts
    for ef in args.extra_field:
        if "=" in ef:
            k, v = ef.split("=", 1)
            # rstrip CR/LF：Windows 编排器命令替换 $(...) 可能带尾部 \r，避免污染 INDEX
            fields[k.strip()] = v.rstrip("\r\n") if isinstance(v, str) else v

    try:
        write_index_row(args.index_file, args.module, fields)
        output["index_write"] = "ok"
    except Exception as e:
        output["index_write"] = "fail"
        output["index_error"] = str(e)
        output["status"] = "fail"
        print(json.dumps(output, indent=2, ensure_ascii=False))
        sys.exit(1)

    # Step 4: git commit (--commit-files 时)
    if args.commit_files:
        raw_files = [f.strip() for f in args.commit_files.split(",") if f.strip()]
        files, commit_missing = normalize_repo_paths(raw_files, Path.cwd())
        if commit_missing:
            output.setdefault("commit_warnings", []).append(
                {"type": "path_unresolved", "files": commit_missing})
        commit_result = commit_via_submodule_aware(
            files, args.commit_prefix, args.commit_message_body,
        )
        output["commit"] = commit_result

    # Step 5: mark-*
    commit_block = output.get("commit") or {}
    commit_status = commit_block.get("status") if isinstance(commit_block, dict) else ""
    # submodule_commit 返回：ok / nothing_to_commit（无变更，非失败）/ partial / blocked / failed
    commit_failed = commit_status in ("failed", "blocked", "partial")
    commit_noop = commit_status == "nothing_to_commit"
    # commit 失败 → 跳过 mark-success（无可靠 sha，且避免 last_success_sha 记到提交前 HEAD）
    if args.mark_success and args.commit_files and commit_failed:
        output["mark"] = "skipped_commit_failed"
    elif args.mark_success and args.commit_files and commit_noop:
        output["mark"] = "skipped_nothing_to_commit"
    elif args.mark_success:
        main_sha = commit_block.get("main_sha", "") if isinstance(commit_block, dict) else ""
        sub_shas = commit_block.get("submodule_shas", {}) if isinstance(commit_block, dict) else {}
        sub_sha = ""
        if isinstance(sub_shas, dict) and sub_shas:
            sub_sha = next(iter(sub_shas.values()), "")
        mark_success(
            module=args.module,
            sha=main_sha or sub_sha,  # 主仓无 commit（业务源在子模块内提交）时 fallback 到子模块 sha，避免 None 触发 subprocess TypeError
            submodule_sha=sub_sha,
            files=args.commit_files or "",
        )
        output["mark"] = "success"
    elif args.mark_verified:
        mark_verified(module=args.module)
        output["mark"] = "verified"
    elif args.mark_review_failed:
        summary = output.get("review_failed_summary", "review_failed")
        mark_review_failed(module=args.module, summary=summary)
        output["mark"] = "review_failed"
    elif args.mark_review_cleared:
        mark_review_cleared(module=args.module)
        output["mark"] = "review_cleared"

    # review_status == failed 但调用方未显式 --mark-review-failed → 自动补一次
    if review_status == "failed" and not args.mark_review_failed:
        summary = output.get("review_failed_summary", "review_failed")
        mark_review_failed(module=args.module, summary=summary)
        output["auto_marked_review_failed"] = True

    # commit 失败 → 顶层降级 partial（index 已写 / review 已过，仅 commit 待补）；nothing_to_commit 属正常
    if args.commit_files and commit_failed:
        output["status"] = "partial"
    else:
        output["status"] = "ok"
    print(json.dumps(output, indent=2, ensure_ascii=False))
    sys.exit(0)


if __name__ == "__main__":
    main()
