#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — swe-sdk-release macro-sync 步（回灌 CHIP_VERSION 宏 + 两仓提交推送 + 分级回滚）。

源 skills/coding/swe-sdk-release/SKILL.md 的收编：
  0. 读上游凭据 bsp_tag_record（bsp_version/platform/tag 唯一取数点；缺失 = rc 2 顺序/环境问题）
  1. 宏回灌（源 Step 4）：`version_state.py read-macros` 取旧值 → `write-macro --key CHIP_VERSION`（只替换
     双引号内的值、保留注释与换行风格）→ `read-macros` 回读校验；旧值即回滚还原点
  2. 提交 1（源 Step 5 前半）：main_repo（= 源 `cd project/source/app_src`）逐文件 `git add <chip_version>`
     → `git commit`（提交消息取 cell config，`{bsp_version}` 由凭据填入；逐文件 add，禁 `git add .` 夹带）
  3. 提交 2（源 Step 5 后半）：工作区根逐文件 `git add <sdk_pointer> <main_repo>`
     （SDK 子模块指针 + app_src 指针：源 `git add project/source/sdk`，布局决定一个提交跨不了两个 git 仓）
  4. 推送（源 Step 5 末）：各自 `git push <remote> HEAD`——先 app_src 再根仓（与 swe-release 同序）
  失败分级回滚（源「错误处理」表）：commit 失败 → 还原宏并回退已建 commit，终止；push 失败 → `reset --soft`
  保留源码改动（不污染远端/不改写历史），终止；**已推送的仓不回滚**。
  幂等：宏已是目标值且两仓无 staged 变更 → 不写、不提交、不推送，rc=0（重入续跑安全）。

退出码：0 宏已回灌且两仓提交/推送完成（或幂等无需动作）；1 提交/推送失败（已按上表回滚）；2 IO / 解析错误。
输出协议：stdout JSON（{"ok": bool, "facts": {...}, "counts": {...}, "issues": [...]}）。
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

OPS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "ops")


def git(args: list[str], cwd: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git"] + args, cwd=cwd, capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def run_vstate(subcmd: list[str], workspace_root: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["YXSPEC_PROJECT_ROOT"] = os.path.abspath(workspace_root)
    return subprocess.run([sys.executable, os.path.join(OPS_DIR, "version_state.py")] + subcmd,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", env=env)


def write_text(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fp:
        fp.write(text if text.endswith("\n") else text + "\n")


def read_macro(workspace_root: str, key: str) -> tuple[str | None, str]:
    res = run_vstate(["read-macros"], workspace_root)
    if res.returncode != 0:
        return None, f"version_state.py read-macros 失败: {(res.stderr or res.stdout).strip()[:200]}"
    try:
        return json.loads(res.stdout).get(key, ""), ""
    except json.JSONDecodeError as e:
        return None, f"read-macros 输出不可解析: {e}"


def write_macro(workspace_root: str, key: str, value: str) -> str:
    res = run_vstate(["write-macro", "--key", key, "--value", value], workspace_root)
    return "" if res.returncode == 0 else f"version_state.py write-macro 失败: {(res.stderr or res.stdout).strip()[:200]}"


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-sdk-release macro-sync：回灌 CHIP_VERSION + 两仓提交推送")
    ap.add_argument("--workspace-root", required=True, help="工作区根（单仓基线）")
    ap.add_argument("--main-repo", required=True, help="源「主仓」= 宏文件所在仓（相对工作区根）")
    ap.add_argument("--chip-version", required=True, help="相对 --main-repo 的宏文件路径")
    ap.add_argument("--sdk-pointer", required=True, help="相对工作区根的 SDK 子模块指针路径")
    ap.add_argument("--record", required=True, help="上游 bsp-tag 凭据路径（相对工作区根）")
    ap.add_argument("--remote", default="origin", help="push 远端名")
    ap.add_argument("--commit-message", required=True, help="提交消息模板（{bsp_version} 由凭据填入）")
    ap.add_argument("--out", required=True, help="提交/推送凭据输出路径")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON（默认即 JSON）")
    args = ap.parse_args()

    ws = os.path.abspath(args.workspace_root)
    main_repo = os.path.join(ws, args.main_repo)
    chip_ver = os.path.join(main_repo, args.chip_version)
    record_path = os.path.join(ws, args.record)

    result: dict = {"ok": False, "facts": {}, "counts": {}, "issues": []}
    issues: list[str] = result["issues"]

    def emit(rc: int) -> int:
        result["counts"] = {"commits": int(bool(result["facts"].get("app_commit")))
                                    + int(bool(result["facts"].get("root_commit"))),
                            "issues": len(issues)}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return rc

    def fail(message: str, rc: int) -> int:
        issues.append(message)
        return emit(rc)

    # ── 0. 上游凭据（源 Step 5 的版本号唯一来源）────────────────────────────────────
    if not os.path.isfile(record_path):
        return fail(f"上游 bsp-tag 凭据缺失: {args.record}（先完成 bsp-tag 步——顺序不可倒）", 2)
    try:
        with open(record_path, "r", encoding="utf-8") as fp:
            record = json.load(fp)
    except (json.JSONDecodeError, OSError) as e:
        return fail(f"bsp-tag 凭据不可解析: {e}", 2)
    ver = str(record.get("bsp_version") or "").strip()
    tag = str(record.get("tag") or "").strip()
    platform = str(record.get("platform") or "").strip()
    if not ver or not tag:
        return fail(f"bsp-tag 凭据缺 bsp_version/tag: {record_path}", 2)
    result["facts"].update({"platform": platform, "tag": tag, "bsp_version": ver})
    if not os.path.isfile(chip_ver):
        return fail(f"CHIP_VERSION 宏文件不存在: {os.path.join(args.main_repo, args.chip_version)}（rc=2 环境问题）", 2)

    # ── 1. 宏回灌（源 Step 4；旧值 = 回滚还原点）────────────────────────────────────
    macro_from, err = read_macro(ws, "CHIP_VERSION")
    if err:
        return fail(err, 2)
    result["facts"]["macro_from"] = macro_from
    result["facts"]["macro_to"] = ver
    if macro_from == ver:
        result["facts"]["macro_written"] = False    # 幂等：已是目标值，write-macro 自身也不重写
    else:
        err = write_macro(ws, "CHIP_VERSION", ver)
        if err:
            return fail(err, 2)
        back, err = read_macro(ws, "CHIP_VERSION")
        if err:
            return fail(err, 2)
        if back != ver:
            write_macro(ws, "CHIP_VERSION", macro_from)     # 回读不符 → 还原宏并停步
            return fail(f"宏回读校验失败（写入 {ver!r} 回读 {back!r}）——已还原为 {macro_from!r}，停步", 2)
        result["facts"]["macro_written"] = True

    message = args.commit_message.replace("{bsp_version}", ver)
    result["facts"]["commit_message"] = message
    res = git(["branch", "--show-current"], main_repo)
    result["facts"]["branch"] = res.stdout.strip()

    # ── 2. 提交 1：main_repo 的 chip_version.h（源 Step 5 逐文件 add）─────────────────
    res = git(["add", "--", args.chip_version], main_repo)
    if res.returncode != 0:
        return fail(f"git add {args.chip_version} 失败: {(res.stderr or res.stdout).strip()[:200]}", 2)
    staged = git(["diff", "--cached", "--quiet", "--", args.chip_version], main_repo).returncode != 0
    app_commit = ""
    if staged:
        res = git(["commit", "-m", message], main_repo)
        if res.returncode != 0:
            write_macro(ws, "CHIP_VERSION", macro_from)     # 源「Step 5 主仓 commit 失败 → 还原 chip_version.h」
            return fail(f"main_repo commit 失败（宏已还原为 {macro_from!r}）: "
                        f"{(res.stderr or res.stdout).strip()[:200]}", 1)
        app_commit = git(["rev-parse", "HEAD"], main_repo).stdout.strip()

    # ── 3. 提交 2：工作区根的 SDK 指针 + app_src 指针（源 `git add project/source/sdk`）──
    res = git(["add", "--", args.sdk_pointer, args.main_repo], ws)
    if res.returncode != 0:
        if app_commit:
            git(["reset", "--soft", "HEAD~1"], main_repo)
        return fail(f"git add {args.sdk_pointer} {args.main_repo} 失败: {(res.stderr or res.stdout).strip()[:200]}", 2)
    staged = git(["diff", "--cached", "--quiet", "--", args.sdk_pointer, args.main_repo], ws).returncode != 0
    root_commit = ""
    if staged:
        res = git(["commit", "-m", message], ws)
        if res.returncode != 0:
            # 源「Step 5 主仓 commit 失败 → 还原 chip_version.h，终止」：回退本次已建 commit 并还原宏
            if app_commit:
                git(["reset", "--soft", "HEAD~1"], main_repo)
            write_macro(ws, "CHIP_VERSION", macro_from)
            return fail(f"工作区根 commit 失败（已回退到同步前状态：宏还原 {macro_from!r}、未推送）: "
                        f"{(res.stderr or res.stdout).strip()[:200]}", 1)
        root_commit = git(["rev-parse", "HEAD"], ws).stdout.strip()

    result["facts"]["app_commit"] = app_commit
    result["facts"]["root_commit"] = root_commit

    # ── 4. 推送（源 Step 5 末：各自远端；先 app_src 再根仓）─────────────────────────
    app_pushed = root_pushed = False
    if app_commit:
        res = git(["push", args.remote, "HEAD"], main_repo)
        if res.returncode != 0:
            git(["reset", "--soft", "HEAD~1"], main_repo)       # 源：保留源码改动，不污染远端历史
            result["facts"]["app_pushed"] = False
            return fail(f"main_repo push 失败（已 reset --soft 回退 commit，宏改动保留在工作区）："
                        f"{(res.stderr or res.stdout).strip()[:200]}；检查网络后手动 push", 1)
        app_pushed = True
    if root_commit:
        res = git(["push", args.remote, "HEAD"], ws)
        if res.returncode != 0:
            git(["reset", "--soft", "HEAD~1"], ws)
            result["facts"]["app_pushed"] = app_pushed
            result["facts"]["root_pushed"] = False
            return fail(f"工作区根 push 失败（已 reset --soft 回退 commit，指针改动保留在工作区；"
                        f"app_src 已推送不回滚）: {(res.stderr or res.stdout).strip()[:200]}；检查网络后手动 push", 1)
        root_pushed = True
    result["facts"]["app_pushed"] = app_pushed
    result["facts"]["root_pushed"] = root_pushed

    out_record = {
        "platform": platform, "tag": tag, "bsp_version": ver,
        "macro_from": macro_from, "macro_to": ver,
        "app_commit": app_commit, "root_commit": root_commit,
        "app_pushed": app_pushed, "root_pushed": root_pushed,
        "branch": result["facts"]["branch"], "commit_message": message,
        "idempotent_noop": not (macro_from != ver or app_commit or root_commit),
    }
    write_text(args.out, json.dumps(out_record, ensure_ascii=False, indent=2))
    result["facts"]["record"] = args.out
    result["ok"] = True
    return emit(0)


if __name__ == "__main__":
    sys.exit(main())
