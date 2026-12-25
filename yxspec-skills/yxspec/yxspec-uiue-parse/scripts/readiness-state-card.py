#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — state-card（uiue-parse A8 完成门禁：确定性置位 uiue_complete）

源：SKILL.md §2 A8（「node-flow §七 1–7 全过 + 契约①–④机检全绿 → 跑
`mg_uiue_complete.py`（workspace 根目录）写 `project/inputs/extracted/uiue/.uiue_state.json`；脚本
rc=0 且 `uiue_complete=true` 落盘；否则本轮未完成，补齐整轮重跑，不放行下游」）、§0.8（完整性 ≠ 自证：
禁止 AI/人工「感觉齐了」置位）、§4（SWE.1 Gate 读卡：false 阻断 / 缺失 WARN 降级）、§1 复验行、
node-flow §七（完成定义 1–8 + 反自证规则 + 唯一置位路径）、output-contract §四（置位条件）。

    python3 run.py --root <parsed_ui_ue> --state-out <.uiue_state.json> --tree <prefix_tree.json> \
        --export <export 根> --verify-md <uiue-verify.md> --verify-json <uiue-verify.json> --json

三步：① 复验 `mg_verify_ui.py`（产物 ↔ 本轮枚举树差集，报告落 --verify-md/--verify-json）；
② 置位 `mg_uiue_complete.py`（唯一置位路径；本脚本**不**自行拼状态卡）；
③ 读回状态卡核对 true/false 与非空 checks。

rc=0 → `uiue_complete=true`（非空 checks 佐证）——放行由人工裁决；
rc=2 → 输入不可用（产物根/枚举树缺失，或置位工具缺件）；
rc=3 → `uiue_complete=false`：本轮未完成（未过项随状态卡与 stdout 列出），补齐后整轮重跑，禁部分放行。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_INPUT = 2
EXIT_INCOMPLETE = 3


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def run_tool(cmd: list[str]) -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    except (OSError, subprocess.SubprocessError) as e:
        return 127, f"{type(e).__name__}: {e}"
    return r.returncode, ((r.stdout or "") + (r.stderr or "")).strip()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A8 完成门禁置位")
    ap.add_argument("--root", required=True, help="产物唯一根 parsed_ui_ue")
    ap.add_argument("--state-out", required=True, help="状态卡输出 .uiue_state.json")
    ap.add_argument("--tree", required=True, help="prefix_tree.json（复验基准）")
    ap.add_argument("--export", required=True, help="导出根（读各屏 elements.json 的 invisible 等）")
    ap.add_argument("--verify-md", required=True, help="复验报告 .md 输出")
    ap.add_argument("--verify-json", required=True, help="复验报告 .json 输出")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    root = Path(a.root)
    tree = Path(a.tree)
    exp = Path(a.export)
    if not root.is_dir():
        print(f"[complete] 产物根不存在: {root}", file=sys.stderr)
        return EXIT_INPUT
    if not tree.is_file():
        print(f"[complete] 枚举树缺失: {tree}（先跑 scan-screens）", file=sys.stderr)
        return EXIT_INPUT

    here = Path(__file__).resolve().parent
    verify_tool = here / "mg_verify_ui.py"
    complete_tool = here / "mg_uiue_complete.py"
    for t in (verify_tool, complete_tool):
        if not t.is_file():
            print(f"[complete] 缺件 {t}", file=sys.stderr)
            return EXIT_INPUT

    # ① 复验（产物 ↔ 本轮枚举树；--export 供读隐藏变体留痕）
    vcmd = [sys.executable, str(verify_tool), "--tree", str(tree), "--root", str(root),
            "--export", str(exp), "--md", a.verify_md, "--json", a.verify_json]
    vrc, vout = run_tool(vcmd)
    print(vout[-1200:] if vout else "")

    # ② 置位（唯一置位路径：状态卡由该脚本写，本驱动不代笔）
    ccmd = [sys.executable, str(complete_tool), "--root", str(root), "--state-out", a.state_out]
    crc, cout = run_tool(ccmd)
    print(cout[-2000:] if cout else "")

    # ③ 读回核对
    card = {}
    try:
        card = json.loads(Path(a.state_out).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        card = {}
    complete = bool(card.get("uiue_complete")) and bool(card.get("checks"))
    checks = card.get("checks") or {}
    failed = [k for k, v in checks.items()
              if not (v is True or (isinstance(v, dict) and v.get("ok") in (True, "pass", "ok", "green")))] if checks else []

    rc = EXIT_OK if (crc == 0 and complete) else EXIT_INCOMPLETE
    if crc not in (0, 1) and not card:
        rc = EXIT_INPUT
    payload = {
        "ok": rc == EXIT_OK, "rc": rc,
        "uiue_complete": complete,
        "counts": {"checks": len(checks), "failed_checks": len(failed),
                   "verify_rc": vrc, "complete_rc": crc, "has_checks": int(bool(checks))},
        "failed_checks": failed,
        "state_card": str(a.state_out),
        "verify_report": a.verify_md,
        "checked_at": _now(),
    }
    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        print(f"[complete] uiue_complete={complete} / checks={len(checks)} / verify rc={vrc} / "
              f"complete rc={crc}")
    if rc != EXIT_OK:
        print(f"[complete] 本轮未完成：uiue_complete={card.get('uiue_complete')!r}，未过项 "
              f"{failed or '见状态卡 checks'}——补齐后整轮重跑，禁止部分放行、禁止手写状态卡",
              file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main())
