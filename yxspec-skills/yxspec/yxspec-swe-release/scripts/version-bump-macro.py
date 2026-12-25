#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — swe-release bump-macro 步（收敛版本事实 + Gate Check 四项）。

源 SKILL.md phase-1（`version_state.py reconcile` + `gate-scan` 收敛后逐项判定）的收编：
  0. 读 state 现值（保留 bsp_synced——该 gate 的置位方不在本命令内，见 strategy.md）
  1. 调同 cell `scripts/ops/version_state.py gate-scan` 刷新 UT/IT/static 结论；reconcile 收敛宏 ↔ state
  2. 按源 Gate Check 四项逐项判定：
       1 parse 合法           `version_state.py parse <app_ver_str>` rc=0
       2 bsp_synced == true   state.gates.bsp_synced（**无条件要求**，缺失/false 即阻塞；
                              置位方 = /yxspec-swe-sdk-release，见 strategy.md）
       3 分支不在保护列表      `git -C <app_src> branch --show-current` ∉ --protected
       4 工作区 clean         `git -C <app_src> status --porcelain` 为空
     另查 APP_VERSION 宏文件存在性（缺失 = 环境问题，rc=2）
  全部通过 rc=0；任一失败 rc=1 且 issues 逐项列出；IO/解析错误 rc=2。

输出协议：stdout JSON（{"ok": bool, "gate": {逐项}, "facts": {branch/bsp_synced/current/gates/parsed}, "issues": [...]}）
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


def run_git(args: list[str], cwd: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git"] + args, cwd=cwd, capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def run_vstate(subcmd: list[str], project_root: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    if project_root:
        env["YXSPEC_PROJECT_ROOT"] = os.path.abspath(project_root)
    return subprocess.run([sys.executable, os.path.join(OPS_DIR, "version_state.py")] + subcmd,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", env=env)


def _fail(result: dict, message: str, rc: int) -> int:
    result["issues"].append(message)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-release 收敛 + Gate Check 四项")
    ap.add_argument("--app-src", required=True)
    ap.add_argument("--app-ver-if", required=True)
    ap.add_argument("--state", required=True, help="state 账本路径（取其所在根定位 workspace）")
    ap.add_argument("--protected", default="main,master", help="不允许发版的分支（逗号分隔）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    root = os.path.dirname(os.path.abspath(args.state))
    result: dict = {"ok": False, "gate": {}, "facts": {}, "issues": []}
    issues: list[str] = result["issues"]

    # 0. 读 state 现值：bsp_synced 的置位方不在本命令内，gate-scan 不会刷新它，须显式保留
    try:
        with open(args.state, "r", encoding="utf-8") as fp:
            prior_gates = (json.load(fp).get("gates") or {})
    except FileNotFoundError:
        prior_gates = {}
    except (json.JSONDecodeError, OSError) as e:
        return _fail(result, f"state 账本不可读/不可解析（{args.state}）: {e}", 2)
    bsp_synced = prior_gates.get("bsp_synced")

    # 1. 收敛：gate-scan（刷新 UT/IT/static）→ reconcile（宏为准，回写 current）
    for subcmd in (["gate-scan"], ["reconcile"]):
        res = run_vstate(subcmd, root)
        if res.returncode != 0:
            return _fail(result, f"version_state.py {subcmd[0]} 失败: "
                                f"{(res.stderr or res.stdout).strip()}", 2)
        try:
            payload = json.loads(res.stdout)
        except json.JSONDecodeError as e:
            return _fail(result, f"version_state.py {subcmd[0]} 输出不可解析: {e}", 2)
        if subcmd[0] == "gate-scan":
            result["facts"]["gates"] = payload
        else:
            result["facts"]["current"] = payload.get("current", {})

    # gate 1：app_ver_str 合法可 parse
    ver = (result["facts"]["current"] or {}).get("app_ver_str", "")
    res = run_vstate(["parse", ver], root)
    result["gate"]["app_ver_parse"] = bool(ver) and res.returncode == 0
    if not result["gate"]["app_ver_parse"]:
        issues.append(f"APP_VERSION {ver!r} 不合法或不可 parse: {(res.stderr or res.stdout).strip()[:120]}")
    else:
        try:
            result["facts"]["parsed"] = json.loads(res.stdout)
        except json.JSONDecodeError:
            result["facts"]["parsed"] = {}

    # gate 2：gates.bsp_synced == true（**无条件要求**——不分 stage、不看 SDK 子模块指针是否变化；
    #         本命令不置位，唯一置位方 /yxspec-swe-sdk-release）
    result["facts"]["bsp_synced"] = bsp_synced
    result["gate"]["bsp_synced"] = bsp_synced is True
    if bsp_synced is not True:
        issues.append(
            f"gates.bsp_synced = {bsp_synced!r}（需 true）——先执行 /yxspec-swe-sdk-release："
            f"它给 SDK 子模块打 BSP tag、同步主仓 CHIP_VERSION 宏，并置 {args.state} 的 "
            f"gates.bsp_synced=true，完成后再回来发版"
        )

    # gate 3：当前分支不在保护列表
    res = run_git(["branch", "--show-current"], cwd=args.app_src)
    branch = res.stdout.strip()
    result["facts"]["branch"] = branch
    protected = [b.strip() for b in args.protected.split(",") if b.strip()]
    result["gate"]["branch_allowed"] = branch not in protected
    if branch in protected:
        issues.append(f"当前分支 {branch!r} 不允许发版（保护分支: {protected}）")

    # gate 4：工作区 clean
    res = run_git(["status", "--porcelain"], cwd=args.app_src)
    result["gate"]["workspace_clean"] = res.returncode == 0 and res.stdout.strip() == ""
    if not result["gate"]["workspace_clean"]:
        issues.append(f"app_src 工作区不 clean: {res.stdout.strip()[:200]}")

    # 环境前提：bump 目标宏文件存在（缺失属 IO 问题，rc=2）
    if not os.path.isfile(args.app_ver_if):
        return _fail(result, f"APP_VERSION 宏文件不存在: {args.app_ver_if}", 2)
    result["gate"]["macro_file_exists"] = True

    result["ok"] = all(result["gate"].values())
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
