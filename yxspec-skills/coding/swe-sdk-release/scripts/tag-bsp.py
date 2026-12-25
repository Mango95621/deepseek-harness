#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — swe-sdk-release bsp-tag 步（Gate Check 六项 + 事实收敛 + tag 注释 + SDK 打 tag 推送）。

源 skills/coding/swe-sdk-release/SKILL.md 的收编：
  0. IO 前提（模板 / SDK 子模块目录 / chip_version.h 缺失 = rc 2 环境问题）
  1. Gate Check 六项（源「Gate Check」）逐项判定，失败项进 issues（rc=1），不带病打 tag：
       1 子模块存在且是 git 仓库    `git -C <sdk> rev-parse --is-inside-work-tree`
       2 子模块工作区 clean         `git -C <sdk> status --porcelain` 为空
       3 主仓分支合规               `develop/platform/<p>` 或（allow_customer_branch）`develop/customer/<p>/<n>`
       4 SDK 指针与宏干净           工作区根对 sdk_pointer 干净 + main_repo 对 chip_version 干净
       5 --bsp-version 合法         形如 A.BC（A 数字、BC 两位数字）；空/非法 → 提示在 cell config 填值
       6 目标 tag 尚不存在          `git -C <sdk> tag -l <tag>` 为空（已存在 = 漂移，停步人工诊断）
  2. 事实收敛（源 Step 1）：`version_state.py reconcile`（宏为准，刷新 state.current）+ 宏 CHIP_VERSION 旧值
     + SDK HEAD 旧 SHA（plat_var_version_old / sdk_sha 供 tag 注释与下游取数，一次落盘不重算）
  3. tag 注释（源 Step 2）：`--message` 非空则原样用；否则按模板渲染（区间 = 上一 BSP tag..HEAD，源规则；
     无上一 BSP tag 时退化为最近 --log-limit 条，避免全量输出）。变更清单与注释中间稿落 runtime_dir（仓库内）
  4. 打 annotated tag + push（源 Step 3）：push 失败 → `git tag -d` 撤本地 tag 后 rc=1（远端/本地都不留半成品）

退出码：0 tag 已推送（凭据落盘）；1 gate 失败或 push 失败（已回滚）；2 IO / 解析错误。
输出协议：stdout JSON（{"ok": bool, "gate": {...}, "facts": {...}, "counts": {...}, "issues": [...]}）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 本 cell 的 ops 副本目录（scripts/run.py → scripts/ops；与 core/scripts/ops 同源）
OPS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "ops")

BSP_VERSION_RE = re.compile(r"^\d+\.\d{2}$")                      # 源 Gate 5：A.BC
PLATFORM_BRANCH_RE = re.compile(r"^develop/platform/(?P<platform>[^/]+)$")            # 源 Gate 3
CUSTOMER_BRANCH_RE = re.compile(r"^develop/customer/(?P<platform>[^/]+)/[^/]+$")      # 源 Gate 3（兼容分支布局）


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


def render_message(template: str, values: dict) -> str:
    text = template
    for key, value in values.items():
        text = text.replace("{{" + key + "}}", value)
    return text


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-sdk-release bsp-tag：Gate Check 六项 + 打 BSP tag 推送")
    ap.add_argument("--workspace-root", required=True, help="工作区根（单仓基线，宿主 cwd）")
    ap.add_argument("--sdk-submodule", required=True, help="SDK 子模块路径（源 Gate 1）")
    ap.add_argument("--main-repo", required=True, help="源「主仓」：分支判定 + chip_version.h 所在仓（相对工作区根）")
    ap.add_argument("--chip-version", required=True, help="相对 --main-repo 的宏文件路径")
    ap.add_argument("--sdk-pointer", required=True, help="相对工作区根的 SDK 子模块指针路径（源 Gate 4）")
    ap.add_argument("--state", required=True, help="state 账本路径（相对工作区根）")
    ap.add_argument("--runtime-dir", required=True, help="临时件目录（相对工作区根；禁 /tmp）")
    ap.add_argument("--template", required=True, help="tag 注释模板（cell templates/bsp_tag_message.md）")
    ap.add_argument("--bsp-version", required=True, help="目标版本号 A.BC（源 --bsp-version，人工指定不自动递增）")
    ap.add_argument("--platform", default="", help="平台名（空 = 从分支推断）")
    ap.add_argument("--message", default="", help="tag 注释主体（空 = 按模板自动生成）")
    ap.add_argument("--remote", default="origin", help="push 目标远端")
    ap.add_argument("--allow-customer-branch", default="true", help="true = 允许 develop/customer/<platform>/<name>；false = 严格 platform-only")
    ap.add_argument("--log-limit", type=int, default=50, help="无上一个 BSP tag 时的 git log 条数上限")
    ap.add_argument("--out", required=True, help="tag 凭据输出路径")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON（默认即 JSON）")
    args = ap.parse_args()

    ws = os.path.abspath(args.workspace_root)
    sdk = os.path.join(ws, args.sdk_submodule)
    main_repo = os.path.join(ws, args.main_repo)
    chip_ver = os.path.join(main_repo, args.chip_version)
    rt = os.path.join(ws, args.runtime_dir)
    allow_customer = str(args.allow_customer_branch).strip().lower() in ("1", "true", "yes", "y")

    result: dict = {"ok": False, "gate": {}, "facts": {}, "counts": {}, "issues": []}
    issues: list[str] = result["issues"]

    def emit(rc: int) -> int:
        result["counts"] = {
            "gate_checks": len(result["gate"]),
            "gate_passed": sum(1 for v in result["gate"].values() if v),
            "issues": len(issues),
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return rc

    # ── 0. IO 前提（rc=2：环境/配置问题，不是业务判定）───────────────────────────────
    if not os.path.isfile(args.template):
        return emit_fail(result, issues, f"tag 注释模板不存在: {args.template}", 2, emit)
    if not os.path.isdir(sdk):
        return emit_fail(result, issues, f"SDK 子模块不存在: {args.sdk_submodule}（rc=2 环境问题）", 2, emit)
    if not os.path.isfile(chip_ver):
        return emit_fail(result, issues,
                         f"CHIP_VERSION 宏文件不存在: {os.path.join(args.main_repo, args.chip_version)}（rc=2 环境问题）",
                         2, emit)

    # ── Gate 5：版本号格式（先判，避免非法 tag 名进入后续判定）──────────────────────
    ver = (args.bsp_version or "").strip()
    result["gate"]["bsp_version_valid"] = bool(BSP_VERSION_RE.match(ver))
    if not result["gate"]["bsp_version_valid"]:
        issues.append(
            f"--bsp-version 未配置或格式非法: {args.bsp_version!r}（须形如 A.BC：A 为数字、BC 为两位数字）。"
            f"版本号由工程师人工决定、本命令不自动递增——在 bsp-tag cell 的 strategy.yaml 把 bsp_version 填成目标值后重跑本步"
        )

    # ── Gate 1：SDK 子模块是 git 仓库 ──────────────────────────────────────────────
    res = git(["rev-parse", "--is-inside-work-tree"], sdk)
    result["gate"]["sdk_is_git"] = res.returncode == 0 and res.stdout.strip() == "true"
    if not result["gate"]["sdk_is_git"]:
        issues.append(f"SDK 子模块不是 git 仓库: {args.sdk_submodule}")

    # ── Gate 2：SDK 子模块工作区 clean ─────────────────────────────────────────────
    res = git(["status", "--porcelain"], sdk)
    result["gate"]["sdk_clean"] = res.returncode == 0 and res.stdout.strip() == ""
    if not result["gate"]["sdk_clean"]:
        issues.append(f"SDK 子模块工作区不 clean（先在子模块内提交/回退改动再来打 tag）: {res.stdout.strip()[:200]}")

    # ── Gate 3：主仓分支合规 + platform 解析 ───────────────────────────────────────
    res = git(["branch", "--show-current"], main_repo)
    branch = res.stdout.strip()
    result["facts"]["branch"] = branch
    matched = PLATFORM_BRANCH_RE.match(branch) or (CUSTOMER_BRANCH_RE.match(branch) if allow_customer else None)
    branch_platform = matched.group("platform") if matched else ""
    cfg_platform = (args.platform or "").strip()
    platform = cfg_platform or branch_platform
    result["gate"]["branch_allowed"] = bool(matched) and not (cfg_platform and cfg_platform != branch_platform)
    if not result["gate"]["branch_allowed"]:
        issues.append(
            f"主仓分支 {branch!r} 不允许 SDK/BSP 发布（须 develop/platform/<platform>"
            + ("或 develop/customer/<platform>/<name>" if allow_customer
               else "；严格 platform-only：allow_customer_branch=false")
            + (f"，且与 --platform {cfg_platform!r} 一致" if cfg_platform else "")
            + "）")
    result["facts"]["platform"] = platform

    # ── Gate 4：SDK 指针与宏干净（两仓各查一段：源 Gate 4「指针与 chip_version.h 干净」）──
    res_ptr = git(["status", "--porcelain", "--", args.sdk_pointer], ws)
    res_macro = git(["status", "--porcelain", "--", args.chip_version], main_repo)
    ptr_clean = res_ptr.returncode == 0 and res_ptr.stdout.strip() == ""
    macro_clean = res_macro.returncode == 0 and res_macro.stdout.strip() == ""
    result["gate"]["workspace_clean"] = ptr_clean and macro_clean
    if not result["gate"]["workspace_clean"]:
        dirty = (res_ptr.stdout + res_macro.stdout).strip().replace("\n", " ")
        issues.append(f"工作区不干净（SDK 指针 {args.sdk_pointer} / 宏 {args.chip_version}）: {dirty[:200]}")

    # ── Gate 6：目标 tag 尚不存在 ─────────────────────────────────────────────────
    tag = f"bsp/{platform}/v{ver}" if (platform and result["gate"]["bsp_version_valid"]) else ""
    result["facts"]["tag"] = tag
    result["gate"]["tag_absent"] = False
    if tag:
        res = git(["tag", "-l", tag], sdk)
        exists = tag in res.stdout.split()
        result["gate"]["tag_absent"] = not exists
        if exists:
            issues.append(
                f"目标 tag 已存在: {tag}——上次发布可能已落。版本号 parse 状态与 git tag 漂移："
                f"用 `git tag -l` 对照 {args.state} 的 history 人工诊断后再来（不静默续、不覆盖）")

    result["ok"] = all(result["gate"].values()) and bool(result["gate"])
    if not result["ok"]:
        return emit(1)

    # ── 事实收敛（源 Step 1：reconcile + 旧值）────────────────────────────────────
    res = run_vstate(["reconcile"], ws)
    if res.returncode != 0:
        return emit_fail(result, issues, f"version_state.py reconcile 失败: {(res.stderr or res.stdout).strip()[:200]}", 2, emit)
    res = run_vstate(["read-macros"], ws)
    if res.returncode != 0:
        return emit_fail(result, issues, f"version_state.py read-macros 失败: {(res.stderr or res.stdout).strip()[:200]}", 2, emit)
    try:
        macros = json.loads(res.stdout)
    except json.JSONDecodeError as e:
        return emit_fail(result, issues, f"read-macros 输出不可解析: {e}", 2, emit)
    plat_old = macros.get("CHIP_VERSION", "")
    result["facts"]["plat_var_version_old"] = plat_old

    res = git(["rev-parse", "HEAD"], sdk)
    sdk_sha = res.stdout.strip()
    result["facts"]["sdk_sha"] = sdk_sha
    if res.returncode != 0 or not sdk_sha:
        return emit_fail(result, issues, "读 SDK 子模块 HEAD 失败（子模块可能无提交）", 2, emit)

    # ── tag 注释（源 Step 2）──────────────────────────────────────────────────────
    os.makedirs(rt, exist_ok=True)
    res = git(["tag", "-l", f"bsp/{platform}/v*", "--sort=-v:refname"], sdk)
    last_tag = next((t for t in res.stdout.split() if t), "")
    log_range = [f"{last_tag}..HEAD"] if last_tag else [f"-{args.log_limit}"]
    res = git(["log"] + log_range + ["--format=- %s (%h)"], sdk)
    changes = res.stdout.strip()
    changes_file = os.path.join(rt, "bsp-changes.txt")
    write_text(changes_file, changes)
    result["facts"]["changes_file"] = os.path.join(args.runtime_dir, "bsp-changes.txt")
    result["facts"]["last_bsp_tag"] = last_tag
    result["counts"]["changes_lines"] = len([ln for ln in changes.splitlines() if ln.strip()])

    if args.message.strip():
        message = args.message.strip()
    else:
        with open(args.template, "r", encoding="utf-8") as fp:
            template = fp.read()
        message = render_message(template, {
            "PLATFORM": platform, "BSP_VERSION": ver, "CHANGES": changes or "(无区间提交)",
            "SDK_SHA": sdk_sha, "OLD_VERSION": plat_old,
        })
    message_file = os.path.join(rt, "bsp-tag-message.txt")
    write_text(message_file, message)
    result["facts"]["message_file"] = os.path.join(args.runtime_dir, "bsp-tag-message.txt")

    # ── 打 annotated tag + push（源 Step 3；push 失败撤本地 tag）────────────────────
    res = git(["tag", "-a", tag, "-F", message_file], sdk)
    if res.returncode != 0:
        return emit_fail(result, issues, f"tag 创建失败: {(res.stderr or res.stdout).strip()[:200]}", 1, emit)
    res = git(["push", args.remote, tag], sdk)
    if res.returncode != 0:
        git(["tag", "-d", tag], sdk)     # 源：push 失败立即 git tag -d，回退到 tag 创建前
        result["facts"]["pushed"] = False
        return emit_fail(result, issues,
                         f"SDK 子模块 push 失败（已撤本地 tag {tag}，远端未变更）: {(res.stderr or res.stdout).strip()[:200]}",
                         1, emit)
    result["facts"]["pushed"] = True

    # ── 凭据落盘（下游 macro-sync / state-writeback 取数，不重算）────────────────────
    record = {
        "platform": platform, "bsp_version": ver, "tag": tag, "sdk_sha": sdk_sha,
        "sdk_sha_old": sdk_sha, "plat_var_version_old": plat_old, "pushed": True,
        "branch": branch, "remote": args.remote,
        "message_file": result["facts"]["message_file"], "changes_file": result["facts"]["changes_file"],
        "last_bsp_tag": last_tag, "changes_lines": result["counts"]["changes_lines"],
    }
    write_text(args.out, json.dumps(record, ensure_ascii=False, indent=2))
    result["facts"]["record"] = args.out
    result["ok"] = True
    return emit(0)


def emit_fail(result: dict, issues: list[str], message: str, rc: int, emit) -> int:
    issues.append(message)
    return emit(rc)


if __name__ == "__main__":
    sys.exit(main())
