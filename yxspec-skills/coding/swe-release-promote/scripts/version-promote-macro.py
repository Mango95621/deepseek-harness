#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — swe-release-promote promote-macro 步（收敛 + Gate Check 四项 + 阶段门控 + promote + 写宏）。

源 SKILL.md Step 1~Step 4 的收编（源命令块 = `version_state.py reconcile` / `gate-scan` / `promote --to` /
`write-macro`，cwd=app_src、路径指向旧包 `.agents/skills/yxspec-swe-release/scripts/`——新架构下改为同 cell
`scripts/ops/version_state.py`，workspace 根由 `--state` 所在根派生后经 `YXSPEC_PROJECT_ROOT` 显式传入）：

  0. 读 state 现值（保留 bsp_synced——该 gate 的置位方 = /yxspec-swe-sdk-release，不在本命令内，见 strategy.md）
  1. 调同 cell `scripts/ops/version_state.py gate-scan` 刷新 UT/IT/static 结论；`reconcile` 收敛宏 ↔ state（宏为准）
  2. Gate Check 四项（源 Step 1）：app_ver_str 可 parse / gates.bsp_synced==true（**目标 stage ≥ rc 时要求**，
     alpha→beta 免；`/yxspec-swe-release` 则无条件要求）/ 分支不在保护列表 / 工作区 clean
  3. promote 计算（源 Step 3）：`version_state.py promote --to <to>`——**非法后继（同级/回退/跳级）由 rc=1 机械拒绝**
  4. 阶段门控（源 Step 2 表 + 源错误处理表）：按目标 stage 分级
       --to beta    无门控（早期内部过渡，自由过渡）
       --to rc      gates.ut_passed==true && it_passed==true && static_clean==true && critical_defect_count==0
       --to release 同 rc 全部条件 + 必须显式 --confirm（对外正式版，人工最终把关）
  5. write-macro（源 Step 4 前半）：写前留还原点（bump_record.from）+ 写后 read-macros 回读校验
  6. 落 promote_record（源 Step 7 `state-append-history` 的字段来源一次算完；下游三处直接取用不重算）

rc 语义：0 全通过（宏已更新）；1 门控/合法性不通过（`issues` 逐项列出，用户可读的拒绝详情）；2 IO/解析错误。
stdout JSON：{"ok","promote":{...},"gate":{...},"facts":{...},"issues":[...]}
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

# 源状态机：alpha → beta → rc → release（单向不可逆）
STAGE_ORDER = ["alpha", "beta", "rc", "release"]
STAGE_CN = {"alpha": "内测", "beta": "公测", "rc": "候选", "release": "正式"}


def run_git(args: list[str], cwd: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git"] + args, cwd=cwd, capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def run_vstate(subcmd: list[str], project_root: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    if project_root:
        env["YXSPEC_PROJECT_ROOT"] = os.path.abspath(project_root)
    return subprocess.run([sys.executable, os.path.join(OPS_DIR, "version_state.py")] + subcmd,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", env=env)


def _emit(result: dict) -> int:
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("ok") else 1


def _fail2(result: dict, message: str) -> int:
    result["issues"].append(message)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 2


def _derive_root(state_path: str) -> str:
    """由 state 账本路径派生主仓根（`<root>/project/releases/version-state.json` → `<root>`）。

    单仓基线、宿主 cwd 即仓根；但策略正文可能带 `cd <app_src>` 等前置改变 cwd，
    version_state.py 的 marker（`project/source/app_src/config/app_version.h`）判定因此**不依赖 cwd**：
    从 state 路径向上找到含 `project/` 的那一级作根，显式经 `YXSPEC_PROJECT_ROOT` 传入，不猜、不向上乱找。
    """
    cur = os.path.dirname(os.path.abspath(state_path))
    for _ in range(8):
        if os.path.isdir(os.path.join(cur, "project")):
            return cur
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(state_path))))


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-release-promote 收敛 + Gate Check 四项 + 阶段门控 + promote + 写宏")
    ap.add_argument("--app-src", required=True, help="app_src 子模块（分支/工作区判定根）")
    ap.add_argument("--app-ver-if", required=True, help="APP_VERSION 宏文件")
    ap.add_argument("--state", required=True, help="state 账本路径（取其所在根定位 workspace）")
    ap.add_argument("--to", required=True, choices=STAGE_ORDER, help="目标 stage")
    ap.add_argument("--confirm", action="store_true", help="rc→release 必填（对外正式版人工把关）")
    ap.add_argument("--protected", default="main,master", help="不允许发版的分支（逗号分隔）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    root = _derive_root(args.state)
    to_stage = args.to
    result: dict = {"ok": False, "promote": {}, "gate": {}, "facts": {}, "issues": []}
    issues: list[str] = result["issues"]

    # 0. 读 state 现值：bsp_synced 的置位方不在本命令内，gate-scan 不会刷新它，须显式保留
    try:
        with open(args.state, "r", encoding="utf-8") as fp:
            prior_gates = (json.load(fp).get("gates") or {})
    except FileNotFoundError:
        prior_gates = {}
    except (json.JSONDecodeError, OSError) as e:
        return _fail2(result, f"state 账本不可读/不可解析（{args.state}）: {e}")
    bsp_synced = prior_gates.get("bsp_synced")

    # 1. 收敛：gate-scan（刷新 UT/IT/static）→ reconcile（宏为准，回写 current）
    for subcmd in (["gate-scan"], ["reconcile"]):
        res = run_vstate(subcmd, root)
        if res.returncode != 0:
            result["issues"].append(f"version_state.py {subcmd[0]} 失败: "
                                    f"{(res.stderr or res.stdout).strip()}")
            return _fail2(result, f"version_state.py {subcmd[0]} 失败")
        try:
            payload = json.loads(res.stdout)
        except json.JSONDecodeError as e:
            return _fail2(result, f"version_state.py {subcmd[0]} 输出不可解析: {e}")
        if subcmd[0] == "gate-scan":
            result["facts"]["gates"] = payload
        else:
            result["facts"]["current"] = payload.get("current", {})

    cur = result["facts"]["current"] or {}
    app_ver = cur.get("app_ver_str", "")

    # 2a. Gate Check 第 1 项：app_ver_str 合法可 parse
    res = run_vstate(["parse", app_ver], root)
    parse_ok = bool(app_ver) and res.returncode == 0
    parsed = {}
    if parse_ok:
        try:
            parsed = json.loads(res.stdout)
        except json.JSONDecodeError:
            parse_ok = False
    if not parse_ok:
        issues.append(f"APP_VERSION {app_ver!r} 不合法或不可 parse: {(res.stderr or res.stdout).strip()[:120]}")
    result["gate"]["app_ver_parse"] = parse_ok
    result["facts"]["parsed"] = parsed
    cur_stage = parsed.get("stage") or "release"

    # 2b. Gate Check 第 2 项：gates.bsp_synced == true（置位方 = /yxspec-swe-sdk-release；本命令不置位）
    #     **口径（单源见 strategy.md）：目标 stage ≥ rc 时要求**——beta→rc、rc→release 一律要求；
    #     alpha→beta 免（源状态机表：beta 是「无（自由过渡）」，早期内部过渡、BSP 尚未落定）。
    #     与之互补：/yxspec-swe-release（bump-macro）**无条件要求**该项、不分 stage。
    stage_needs_bsp = STAGE_ORDER.index(to_stage) >= STAGE_ORDER.index("rc")
    result["facts"]["bsp_synced"] = bsp_synced
    result["gate"]["bsp_synced"] = (bsp_synced is True) if stage_needs_bsp else True
    if stage_needs_bsp and bsp_synced is not True:
        issues.append(
            f"gates.bsp_synced = {bsp_synced!r}（需 true，目标 stage ≥ rc 时要求）——先执行 "
            f"/yxspec-swe-sdk-release：它给 SDK 子模块打 BSP tag、同步主仓 CHIP_VERSION 宏，并置 "
            f"{args.state} 的 gates.bsp_synced=true，完成后再回来做阶段过渡（--to {to_stage}）"
        )

    # 2c. Gate Check 第 3 项：当前分支不在保护列表
    res = run_git(["branch", "--show-current"], cwd=args.app_src)
    branch = res.stdout.strip()
    result["facts"]["branch"] = branch
    protected = [b.strip() for b in args.protected.split(",") if b.strip()]
    result["gate"]["branch_allowed"] = branch not in protected
    if branch in protected:
        issues.append(f"当前分支 {branch!r} 不允许做阶段过渡（保护分支: {protected}）")

    # 2d. Gate Check 第 4 项：工作区 clean
    res = run_git(["status", "--porcelain"], cwd=args.app_src)
    result["gate"]["workspace_clean"] = res.returncode == 0 and res.stdout.strip() == ""
    if not result["gate"]["workspace_clean"]:
        issues.append(f"app_src 工作区不 clean: {res.stdout.strip()[:200]}")

    # 环境前提：目标宏文件存在（缺失属 IO 问题，rc=2）
    if not os.path.isfile(args.app_ver_if):
        return _fail2(result, f"APP_VERSION 宏文件不存在: {args.app_ver_if}")
    result["gate"]["macro_file_exists"] = True

    # 3. 合法性 + promote 计算：非法后继（同级/回退/跳级）由 version_state.py promote rc=1 机械拒绝
    res = run_vstate(["promote", "--to", to_stage], root)
    if res.returncode != 0:
        result["gate"]["transition_legal"] = False
        issues.append(f"阶段过渡不合法（{cur_stage} → {to_stage}）: {(res.stderr or res.stdout).strip()[:160]}；"
                      f"只允许 alpha→beta→rc→release 的相邻后继；回退请用 `/yxspec-swe-release --bump upgrade` 起新 ver")
    else:
        result["gate"]["transition_legal"] = True
        try:
            result["promote"] = json.loads(res.stdout)
        except json.JSONDecodeError as e:
            return _fail2(result, f"version_state.py promote 输出不可解析: {e}")

    new_ver = result["promote"].get("to", "")
    new_parsed = dict(result["promote"].get("parsed", {}) or {})
    new_stage = new_parsed.get("stage") or to_stage
    new_parsed["stage"] = new_stage

    # 4. 阶段门控（源 Step 2 表；按目标 stage 分级——beta 无门控）
    gates = result["facts"]["gates"] or {}
    stage_gate: dict = {"to_stage": to_stage}
    if to_stage == "beta":
        stage_gate["required"] = []
    else:
        problems: list[str] = []
        if gates.get("ut_passed") is not True:
            problems.append(f"UT: {gates.get('_ut_verdict', gates.get('ut_passed'))}（需 100% pass）")
        if gates.get("it_passed") is not True:
            problems.append(f"IT: {gates.get('_it_verdict', gates.get('it_passed'))}（需 100% pass）")
        if gates.get("static_clean") is not True:
            problems.append(f"static: critical={gates.get('_static_critical', gates.get('static_clean'))}（需 0-critical）")
        crit = gates.get("critical_defect_count")
        if crit is None or (isinstance(crit, int) and crit > 0):
            problems.append(f"open critical defect: {crit}（需 0）")
        if to_stage == "release" and not args.confirm:
            problems.append("rc→release 需 --confirm 显式确认（对外正式版必须人工最终把关）")
        stage_gate["required"] = ["ut_passed", "it_passed", "static_clean", "critical_defect_count"]
        if to_stage == "release":
            stage_gate["required"].append("confirm")
        stage_gate["problems"] = problems
        stage_gate["passed"] = len(problems) == 0
        if problems:
            issues.append("阶段门控未通过（--to " + to_stage + "）：\n  - " + "\n  - ".join(problems) +
                          "\n请先修复，或运行 /yxspec-swe-coding-verify、/yxspec-swe-integration-verify、"
                          "/swe-static-verify 重生成报告")
    if to_stage == "beta":
        stage_gate["passed"] = True
        stage_gate["problems"] = []
    result["gate"]["stage_gate"] = stage_gate["passed"]
    result["facts"]["stage_gate"] = stage_gate

    # 任一 gate 不过 → 停步（不写宏、不落 promote 凭据）
    if not all(result["gate"].values()):
        result["ok"] = False
        return _emit(result)

    # 5. write-macro（写前留还原点 = promote.from；写后 read-macros 回读校验）
    res = run_vstate(["write-macro", "--key", "APP_VERSION", "--value", new_ver], root)
    if res.returncode != 0:
        return _fail2(result, f"write-macro 失败（APP_VERSION → {new_ver}）: {(res.stderr or res.stdout).strip()}")
    res = run_vstate(["read-macros"], root)
    if res.returncode != 0:
        return _fail2(result, f"read-macros 回读失败: {(res.stderr or res.stdout).strip()}")
    try:
        readback = json.loads(res.stdout)
    except json.JSONDecodeError as e:
        return _fail2(result, f"read-macros 输出不可解析: {e}")
    if readback.get("APP_VERSION") != new_ver:
        run_vstate(["write-macro", "--key", "APP_VERSION", "--value", result["promote"].get("from", "")], root)
        return _fail2(result, f"write-macro 回读不一致（期望 {new_ver!r}，实际 {readback.get('APP_VERSION')!r}）"
                              f"——已还原宏到 {result['promote'].get('from')!r}")
    result["gate"]["macro_written"] = True

    # 6. promote 凭据（下游三处直接取用，不重算）
    result["promote"]["kind"] = "promote"
    result["promote"]["parsed"] = new_parsed
    result["promote"]["from_stage"] = cur_stage
    result["promote"]["new_stage"] = new_stage
    result["promote"]["confirmed"] = bool(args.confirm)
    result["promote"]["current"] = {
        "app_ver_str": readback.get("APP_VERSION"),
        "plat_var_version": readback.get("CHIP_VERSION"),
        "plat_firmware_version": readback.get("FIRMWARE_VERSION"),
    }
    result["promote"]["branch"] = branch
    result["promote"]["bsp_synced"] = bsp_synced
    result["promote"]["gates"] = {
        "ut_passed": gates.get("ut_passed"),
        "it_passed": gates.get("it_passed"),
        "static_clean": gates.get("static_clean"),
        "critical_defect_count": gates.get("critical_defect_count"),
    }
    result["ok"] = True
    return _emit(result)


if __name__ == "__main__":
    sys.exit(main())
