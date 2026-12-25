#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — swe-sdk-release state-writeback 步（版本账本回写 + 发布摘要事实）。

源 skills/coding/swe-sdk-release/SKILL.md 的收编：
  0. 读上游两份凭据（bsp_tag_record / main_sync_record；缺失 = rc 2 顺序问题）
  1. 收敛（源 Step 6 第一行）：`version_state.py reconcile`（宏为准，刷新 current.app_ver_str/
     plat_var_version/plat_firmware_version/parsed/git）
  2. 置位（源 Step 6 第三段「手动编辑 state.current.sdk 字段…并置 gates.bsp_synced = true」的确定性等价）：
     current.sdk = {platform, bsp_tag, submodule_sha, plat_var_version_from/to, synced_at}；gates.bsp_synced = true
  3. history 追加（源 Step 6 第二行的 state-append-history，5 个 field 逐字沿用）：
     event=bsp_sync + tag/platform/plat_var_version_from/plat_var_version_to/sdk_submodule_sha
  4. 回读验证（post 判据的机械可判版）：gates.bsp_synced 为 true、current.sdk.bsp_tag == tag、
     current.plat_var_version == bsp_version；任一不符 rc=1（如实上报，不合成成功）
  5. 发布摘要（源 Step 7 固定结构）作为 facts.summary 输出（展示跟着产生它信息的步走，不立摘要步；
     源末尾「建议下一步」行属路由话语，已移出正文 → command-flow.yaml 出边）

退出码：0 账本已回写且回读验证通过；1 回读验证失败；2 IO / 解析错误（写失败不回滚已推送的 tag/commit）。
输出协议：stdout JSON（{"ok": bool, "facts": {"summary": [...]}, "counts": {...}, "issues": [...]}）。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

OPS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "ops")


def run_vstate(subcmd: list[str], workspace_root: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["YXSPEC_PROJECT_ROOT"] = os.path.abspath(workspace_root)
    return subprocess.run([sys.executable, os.path.join(OPS_DIR, "version_state.py")] + subcmd,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", env=env)


def load_json(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fp:
        return json.load(fp)


def save_state(path: str, state: dict) -> None:
    """按 version_state.py save_state 的格式写回（indent=2 / ensure_ascii=False / 末尾换行），避免无谓 diff。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fp:
        fp.write(json.dumps(state, ensure_ascii=False, indent=2) + "\n")


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-sdk-release state-writeback：版本账本回写 + 摘要事实")
    ap.add_argument("--workspace-root", required=True, help="工作区根（单仓基线）")
    ap.add_argument("--state", required=True, help="版本账本路径（相对工作区根）")
    ap.add_argument("--sdk-submodule", required=True, help="SDK 子模块路径（current.sdk 取数）")
    ap.add_argument("--bsp-tag-record", required=True, help="上游 bsp-tag 凭据（相对工作区根）")
    ap.add_argument("--main-sync-record", required=True, help="上游 macro-sync 凭据（相对工作区根）")
    ap.add_argument("--event", required=True, help="history 事件名（源 Step 6：bsp_sync）")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON（默认即 JSON）")
    args = ap.parse_args()

    ws = os.path.abspath(args.workspace_root)
    state_path = os.path.join(ws, args.state)
    tag_record_path = os.path.join(ws, args.bsp_tag_record)
    sync_record_path = os.path.join(ws, args.main_sync_record)

    result: dict = {"ok": False, "facts": {}, "counts": {}, "issues": []}
    issues: list[str] = result["issues"]

    def emit(rc: int) -> int:
        result["counts"] = {"summary_lines": len(result["facts"].get("summary") or []), "issues": len(issues)}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return rc

    def fail(message: str, rc: int) -> int:
        issues.append(message)
        return emit(rc)

    # ── 0. 上游凭据 ───────────────────────────────────────────────────────────────
    for path, label in ((tag_record_path, "bsp-tag"), (sync_record_path, "macro-sync")):
        if not os.path.isfile(path):
            return fail(f"上游 {label} 凭据缺失: {path}（先完成 {label} 步——顺序不可倒）", 2)
    try:
        tag_record, sync_record = load_json(tag_record_path), load_json(sync_record_path)
    except (json.JSONDecodeError, OSError) as e:
        return fail(f"上游凭据不可解析: {e}", 2)
    platform = str(tag_record.get("platform") or "").strip()
    tag = str(tag_record.get("tag") or "").strip()
    ver = str(tag_record.get("bsp_version") or "").strip()
    ver_from = str(sync_record.get("macro_from") or tag_record.get("plat_var_version_old") or "")
    sdk_sha = str(tag_record.get("sdk_sha") or "").strip()
    if not (platform and tag and ver):
        return fail("bsp-tag 凭据缺 platform/tag/bsp_version，无法回写账本", 2)
    result["facts"].update({"platform": platform, "tag": tag, "bsp_version": ver,
                            "plat_var_version_from": ver_from, "sdk_sha": sdk_sha})

    # ── 1. 收敛（源 Step 6 第一行：reconcile，宏为准）──────────────────────────────
    res = run_vstate(["reconcile"], ws)
    if res.returncode != 0:
        return fail(f"version_state.py reconcile 失败: {(res.stderr or res.stdout).strip()[:200]}", 2)

    # ── 2. 置位 current.sdk 与 gates.bsp_synced（源 Step 6 第三段）─────────────────
    if not os.path.isfile(state_path):
        return fail(f"版本账本不存在（reconcile 未落盘）: {args.state}", 2)
    try:
        state = load_json(state_path)
    except (json.JSONDecodeError, OSError) as e:
        return fail(f"版本账本不可解析: {e}", 2)
    now = _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    state.setdefault("current", {})["sdk"] = {
        "platform": platform, "bsp_tag": tag, "submodule_sha": sdk_sha,
        "plat_var_version_from": ver_from, "plat_var_version_to": ver, "synced_at": now,
    }
    gates = state.setdefault("gates", {})
    gates["bsp_synced"] = True
    save_state(state_path, state)

    # ── 3. history 追加（源 Step 6 第二行：state-append-history，5 个 field 逐字沿用）──
    res = run_vstate([
        "state-append-history", "--event", args.event,
        "--field", f'tag="{tag}"',
        "--field", f'platform="{platform}"',
        "--field", f'plat_var_version_from="{ver_from}"',
        "--field", f'plat_var_version_to="{ver}"',
        "--field", f'sdk_submodule_sha="{sdk_sha}"',
    ], ws)
    if res.returncode != 0:
        return fail(f"state-append-history 失败（账本 current.sdk/gates 已写入，可重跑本步补记）: "
                    f"{(res.stderr or res.stdout).strip()[:200]}", 2)

    # ── 4. 回读验证（post 判据的机械可判版）─────────────────────────────────────────
    try:
        back = load_json(state_path)
    except (json.JSONDecodeError, OSError) as e:
        return fail(f"账本回读失败: {e}", 2)
    cur = back.get("current") or {}
    sdk_block = cur.get("sdk") or {}
    checks = {
        "bsp_synced_true": (back.get("gates") or {}).get("bsp_synced") is True,
        "current_sdk_tag": sdk_block.get("bsp_tag") == tag,
        "current_plat_var_version": cur.get("plat_var_version") == ver,
    }
    result["facts"]["checks"] = checks
    if not all(checks.values()):
        return fail(f"账本回读验证失败: {checks}（写失败不回滚已推送的 tag/commit，可重跑本步）", 1)

    # ── 5. 发布摘要（源 Step 7 固定结构；源末尾「建议下一步」行属路由话语，已移出正文）──
    result["facts"]["summary"] = [
        "BSP 发布完成：",
        f"  platform: {platform}",
        f"  tag: {tag}  (已 push)",
        f"  SDK 子模块 SHA: {sdk_sha}",
        f"  主仓 CHIP_VERSION: {ver_from} → {ver}",
        f"  主仓提交: {sync_record.get('app_commit') or '(无)'} / 根仓提交: {sync_record.get('root_commit') or '(无)'}",
        f"  state: {args.state}（event: {args.event}）",
        "  gates.bsp_synced = true",
    ]
    result["ok"] = True
    return emit(0)


if __name__ == "__main__":
    sys.exit(main())
