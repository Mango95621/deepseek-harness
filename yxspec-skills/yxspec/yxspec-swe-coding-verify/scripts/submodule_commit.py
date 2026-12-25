#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""submodule_commit.py — 按 .gitmodules 自动分组提交

把一批文件按 .gitmodules 中的 submodule path 分组提交：落在 submodule 内的
文件在子模块内 add+commit；落在主仓的文件直接在主仓 add+commit。
一次调用最多产生 1 笔主仓 commit + N 笔 submodule commit（N = 涉及的
submodule 数）。

主仓 commit 只包含主仓自有文件，不 add 任何子模块指针。子模块指针的
更新遵循 CLAUDE.md「子模块指针更新策略」，由发布流程
（swe-release / swe-sdk-release）按需处理，不在本脚本职责内。

退出码：
  0 - 全部分组成功提交
  1 - 部分分组成功 / 全部 nothing_to_commit
  2 - 致命错误（非 git 仓库、参数错、不可恢复的 git 故障）

详见同目录 ../SKILL.md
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
from pathlib import Path

# Windows 兜底：强制 stdout 走 UTF-8
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

# ---------- helpers 包定位（ISS-023）----------
# 背景：独立形态（teamai: skills/submodule-aware-commit/scripts/）下 parents[3] 不存在，
# 原固定写法 sys.path.insert(0, parents[3]/"scripts") 会 ModuleNotFoundError。
# 策略：同包优先、共享兜底——依次探测以下候选父目录（其下须有 helpers/subprocess.py）：
#   (a) 脚本同目录的 helpers/        → <script_dir>/helpers
#       （兼容 helpers 落在技能根目录的形态 → <script_dir.parent>/helpers）
#   (b) 脚本目录同级的 scripts/      → <script_dir.parent>/scripts/helpers
#   (c) 共享兜底                     → <parents[3]>/scripts/helpers
# 命中即把该父目录插入 sys.path；全不命中则抛出带显式路径清单的 ImportError（不静默降级）。
_here = Path(__file__).resolve()
_script_dir = _here.parent
_parents = _here.parents
_helpers_candidates = []
for _cand in (
    _script_dir,
    _script_dir.parent,
    _script_dir.parent / "scripts",
) + ((_parents[3] / "scripts",) if len(_parents) > 3 else ()):
    if _cand not in _helpers_candidates:
        _helpers_candidates.append(_cand)

_helpers_parent = None
for _cand in _helpers_candidates:
    if (_cand / "helpers" / "subprocess.py").is_file():
        _helpers_parent = _cand
        break

if _helpers_parent is None:
    raise ImportError(
        "[submodule_commit] 未找到 helpers 包（ISS-023）。已尝试以下路径：\n"
        + "\n".join(f"  - {_c / 'helpers' / 'subprocess.py'}" for _c in _helpers_candidates)
        + "\n请确认 helpers/ 随脚本一同分发，或处于框架仓完整安装形态。"
    )

sys.path.insert(0, str(_helpers_parent))
from helpers.subprocess import run_with_timeout  # type: ignore  # noqa: E402


# ---------- git-ai 锁规避 ----------

def _find_gitai_pid():
    """查 git-ai bg run 进程 PID，跨平台兜底（Windows 无 pgrep）。"""
    if shutil.which("pgrep"):
        try:
            r = subprocess.run(
                ["pgrep", "-f", "git-ai bg run"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3,
            )
            if r.returncode == 0:
                first = r.stdout.strip().splitlines()
                if first:
                    return int(first[0])
        except (subprocess.TimeoutExpired, ValueError):
            pass
    # Windows / pgrep 不可用 → 跳过（不报错，相当于无 git-ai 锁场景）
    return None


def _stop_gitai(pid):
    if pid is None:
        return
    try:
        os.kill(pid, signal.SIGSTOP)
    except (ProcessLookupError, PermissionError, AttributeError, OSError):
        pass


def _cont_gitai(pid):
    if pid is None:
        return
    try:
        os.kill(pid, signal.SIGCONT)
    except (ProcessLookupError, PermissionError, AttributeError, OSError):
        pass


def _wait_index_lock(repo_root, timeout_s=5):
    """等待 .git/index.lock 释放；超时返回 False（不强删，交由调用方显式报告）。"""
    lock = Path(repo_root) / ".git" / "index.lock"
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if not lock.exists():
            return True
        time.sleep(0.2)
    return not lock.exists()


# ---------- .gitmodules 解析 ----------

def parse_gitmodules(repo_root):
    """解析 .gitmodules，返回 [submodule_path]（按路径长度降序，最长前缀优先）。"""
    gm = Path(repo_root) / ".gitmodules"
    if not gm.exists():
        return []
    paths = []
    txt = gm.read_text(encoding="utf-8", errors="replace")
    for m in re.finditer(r"^\s*path\s*=\s*(.+?)\s*$", txt, flags=re.MULTILINE):
        paths.append(m.group(1).strip())
    # 长度降序，保证 project/source/app_src 优先于 project/source 匹配
    paths.sort(key=len, reverse=True)
    return paths


# ---------- 文件分组 ----------

def group_files(files, submodule_paths, repo_root):
    """按 submodule path 把文件分到对应组；未匹配的归 main。

    返回 dict: {"main": [...], submodule_path: [...]}
    路径以 repo_root 为根；如果传入的路径是绝对路径，会被相对化。
    """
    groups = {"main": []}
    missing = []
    repo_root_p = Path(repo_root).resolve()

    for f in files:
        f = f.strip()
        if not f:
            continue
        # 绝对路径 → 相对化
        if os.path.isabs(f):
            try:
                rel = str(Path(f).resolve().relative_to(repo_root_p))
            except ValueError:
                missing.append(f)
                continue
            f = rel
        # POSIX 化（保证前缀匹配跨平台一致）
        f_posix = f.replace("\\", "/")
        abs_p = repo_root_p / f_posix
        if not abs_p.exists():
            missing.append(f_posix)
            continue
        # 找最长前缀匹配的 submodule
        matched = None
        for sp in submodule_paths:
            sp_norm = sp.rstrip("/")
            if f_posix == sp_norm or f_posix.startswith(sp_norm + "/"):
                matched = sp_norm
                break
        if matched:
            groups.setdefault(matched, []).append(f_posix)
        else:
            groups["main"].append(f_posix)

    return groups, missing


# ---------- git 操作 ----------

def _run(cmd, cwd=None):
    """跑命令，返回 (rc, stdout, stderr)。"""
    r = run_with_timeout(cmd, timeout=30, cwd=cwd)
    return r.rc, r.stdout, r.stderr


def is_git_repo(path):
    p = Path(path) / ".git"
    return p.exists()  # 文件或目录都算（submodule 的 .git 是文件）


def has_staged_changes(cwd):
    rc, _, _ = _run(["git", "diff", "--cached", "--quiet"], cwd=cwd)
    # git diff --cached --quiet 退出码：0 无 staged，1 有 staged
    return rc == 1


def git_add(files, cwd, dry_run=False):
    if not files:
        return True
    cmd = ["git", "add", "--"] + files
    if dry_run:
        return True
    rc, _, err = _run(cmd, cwd=cwd)
    if rc != 0:
        sys.stderr.write(f"[submodule_commit] git add 失败 cwd={cwd}: {err}\n")
        return False
    return True


def git_commit(message, cwd, dry_run=False):
    if dry_run:
        return ("dryrun", True)
    rc, _, err = _run(["git", "commit", "-m", message], cwd=cwd)
    if rc != 0:
        sys.stderr.write(f"[submodule_commit] git commit 失败 cwd={cwd}: {err}\n")
        return (None, False)
    rc2, out, _ = _run(["git", "rev-parse", "HEAD"], cwd=cwd)
    if rc2 != 0:
        return (None, False)
    return (out.strip()[:10], True)


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser(
        description="按 .gitmodules 自动分组提交文件（详见 ../SKILL.md）"
    )
    ap.add_argument("--files", required=True, help="逗号分隔的文件路径列表（相对 repo_root）")
    ap.add_argument("--prefix", required=True,
                    choices=["Added", "Fixed", "Doc", "Remove", "Revert"],
                    help="提交前缀（CLAUDE.md §自动提交规则）")
    ap.add_argument("--message-body", required=True, help="提交消息主体（≤40 字摘要）")
    ap.add_argument("--dry-run", action="store_true", help="不实际执行 git，仅打印计划")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON")
    ap.add_argument("--repo-root", default=".", help="主仓 git 根（默认当前目录）")
    args = ap.parse_args()

    repo_root = str(Path(args.repo_root).resolve())

    summary = {
        "status": "ok",
        "main_sha": None,
        "submodule_shas": {},
        "files_committed": 0,
        "groups": [],
        "blockers": [],
    }

    # 校验 repo 根
    if not is_git_repo(repo_root):
        summary["status"] = "failed"
        summary["blockers"].append({"type": "not_a_git_repo", "path": repo_root})
        _emit(summary, args.json)
        sys.exit(2)

    # 文件解析与分组
    files = [f.strip() for f in args.files.split(",") if f.strip()]
    if not files:
        summary["status"] = "failed"
        summary["blockers"].append({"type": "empty_files_arg"})
        _emit(summary, args.json)
        sys.exit(2)

    sub_paths = parse_gitmodules(repo_root)
    groups, missing = group_files(files, sub_paths, repo_root)
    for m in missing:
        summary["blockers"].append({"type": "file_not_found", "path": m})

    commit_message = f"{args.prefix}: {args.message_body}"

    # git-ai 锁规避
    gitai_pid = None if args.dry_run else _find_gitai_pid()
    _stop_gitai(gitai_pid)
    try:
        if not args.dry_run and not _wait_index_lock(repo_root):
            summary["blockers"].append({
                "type": "index_lock_timeout",
                "path": str(Path(repo_root) / ".git" / "index.lock"),
            })
            summary["status"] = "blocked"
            _emit(summary, args.json)
            return

        any_group_committed = False

        # 1. 先处理 submodule 组（按 path 字典序，行为可重复）
        for sub_path in sorted(g for g in groups if g != "main"):
            sub_files = groups[sub_path]
            if not sub_files:
                continue
            sub_abs = str(Path(repo_root) / sub_path)
            if not is_git_repo(sub_abs):
                summary["blockers"].append({
                    "type": "submodule_not_initialized",
                    "path": sub_path,
                })
                summary["groups"].append({
                    "target": f"submodule:{sub_path}",
                    "files": sub_files,
                    "sha": None,
                    "skipped_reason": "submodule_not_initialized",
                })
                continue
            # submodule 内的相对路径
            sub_rel = [str(Path(f).relative_to(sub_path)).replace("\\", "/")
                       for f in sub_files]
            if not git_add(sub_rel, cwd=sub_abs, dry_run=args.dry_run):
                summary["blockers"].append({
                    "type": "git_add_failed",
                    "target": f"submodule:{sub_path}",
                })
                continue
            if not args.dry_run and not has_staged_changes(sub_abs):
                summary["groups"].append({
                    "target": f"submodule:{sub_path}",
                    "files": sub_files,
                    "sha": None,
                    "skipped_reason": "nothing_to_commit",
                })
                continue
            sha, ok = git_commit(commit_message, cwd=sub_abs, dry_run=args.dry_run)
            if not ok:
                summary["blockers"].append({
                    "type": "git_commit_failed",
                    "target": f"submodule:{sub_path}",
                })
                continue
            summary["submodule_shas"][sub_path] = sha
            summary["groups"].append({
                "target": f"submodule:{sub_path}",
                "files": sub_files,
                "sha": sha,
                "commit_message": commit_message,
            })
            summary["files_committed"] += len(sub_files)
            any_group_committed = True

        # 2. 主仓组：只提交主仓自有文件，不触碰子模块指针
        main_files = groups.get("main", [])
        main_add_targets = list(main_files)
        if main_add_targets:
            if not git_add(main_add_targets, cwd=repo_root, dry_run=args.dry_run):
                summary["blockers"].append({
                    "type": "git_add_failed",
                    "target": "main",
                })
            else:
                if not args.dry_run and not has_staged_changes(repo_root):
                    summary["groups"].append({
                        "target": "main",
                        "files": main_files,
                        "sha": None,
                        "skipped_reason": "nothing_to_commit",
                    })
                else:
                    sha, ok = git_commit(commit_message, cwd=repo_root, dry_run=args.dry_run)
                    if not ok:
                        summary["blockers"].append({
                            "type": "git_commit_failed",
                            "target": "main",
                        })
                    else:
                        summary["main_sha"] = sha
                        summary["groups"].append({
                            "target": "main",
                            "files": main_files,
                            "sha": sha,
                            "commit_message": commit_message,
                        })
                        summary["files_committed"] += len(main_files)
                        any_group_committed = True

        # 3. 状态收敛
        has_blockers = bool(summary["blockers"])
        if not any_group_committed and not summary["main_sha"]:
            # 全部跳过 / 全部失败
            if summary["blockers"]:
                summary["status"] = "failed"
            else:
                summary["status"] = "nothing_to_commit"
        elif has_blockers:
            summary["status"] = "partial"
        else:
            summary["status"] = "ok"

    finally:
        _cont_gitai(gitai_pid)

    _emit(summary, args.json)
    if summary["status"] == "ok":
        sys.exit(0)
    if summary["status"] in ("partial", "nothing_to_commit"):
        sys.exit(1)
    sys.exit(2)


def _emit(summary, json_mode):
    if json_mode:
        json.dump(summary, sys.stdout, ensure_ascii=False, indent=2)
        sys.stdout.write("\n")
        return
    # 人读模式
    print(f"status: {summary['status']}")
    print(f"main_sha: {summary['main_sha'] or '-'}")
    print(f"files_committed: {summary['files_committed']}")
    if summary["submodule_shas"]:
        print("submodule_shas:")
        for p, s in summary["submodule_shas"].items():
            print(f"  - {p}: {s or '-'}")
    if summary["groups"]:
        print("groups:")
        for g in summary["groups"]:
            tag = g.get("skipped_reason") or g.get("sha") or "-"
            print(f"  - {g['target']}: {tag} ({len(g['files'])} files)")
    if summary["blockers"]:
        print("blockers:")
        for b in summary["blockers"]:
            print(f"  - {b}")


if __name__ == "__main__":
    main()
