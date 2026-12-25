#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pc-build 入口判定（旧 gate_coding_verify.py --flow verify-pc --gate run 的继承位）。

检查项（确定性，机械判定）：
  1. 批次定位（scripts/ops/coding_batch.py current-batch；无批次 → BLOCK）
  2. $BDIR/verify-pc/g1_keywords.txt 存在（上一步 pc-plan 产物；缺失 → BLOCK，提示先完成 pc-plan）

目录强隔离（铁律）：只读/只写 $BDIR/verify-pc/；$BDIR/verify/（嵌入式专属）严禁读写。

输出协议：stdout JSON（{"ok": bool, "batch_dir": ..., "pc_dir": ..., "stats": {...}, "issues": [...]}）；
退出码：0 = PASS；2 = BLOCK（前置产物缺失，停步——沿旧编排 rc=2 语义）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

_ASSETS_OPS = Path(__file__).resolve().parent / "ops"   # 仓内/打包同构：ops/ 与 run.py 同级
sys.path.insert(0, str(_ASSETS_OPS))
import coding_batch  # noqa: E402


def check_gate(root: str, gate: str) -> dict:
    result: dict = {"ok": True, "stats": {}, "issues": []}

    batch = coding_batch.current_batch(Path(root))
    if not batch:
        result["ok"] = False
        result["issues"].append("无编码批次目录（先执行 /yxspec:swe-coding-do 生成 coding-YYYYMMDD-NNN/）")
        return result
    bdir = os.path.join("project", "tasks", f"coding-{batch}")
    pcdir = os.path.join(bdir, "verify-pc")   # PC verify 目录族（唯一写入区）
    result["batch_dir"] = bdir
    result["pc_dir"] = pcdir
    result["stats"]["batch"] = batch

    if gate == "run":
        # pc-build 入口：plan 阶段产物 g1_keywords.txt 存在
        target = os.path.join(pcdir, "g1_keywords.txt")
        hint = "先完成 pc-plan 步生成 G1 启动组关键词"
    elif gate == "report":
        # report-restore 入口：run 阶段产物 run_state.json 存在（fix-loop 必产）
        target = os.path.join(pcdir, ".spawn", "run_state.json")
        hint = "先完成 pc-run-verify / fix-loop 步产出 run_state.json"
    else:
        result["ok"] = False
        result["issues"].append(f"未知 gate: {gate}")
        return result

    if not Path(target).is_file():
        result["ok"] = False
        result["issues"].append(f"前置产物缺失：无 {target}（{hint}）")
        return result
    result["stats"]["gate"] = gate
    result["stats"]["target"] = target
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description="verify-pc 步进入口判定（旧 gate_coding_verify 继承位）")
    ap.add_argument("--gate", required=True, choices=["run", "report"], help="入口阶段")
    ap.add_argument("--root", default=".", help="仓库根（批次扫描起点）")
    ap.add_argument("--json", action="store_true", help="输出 JSON 计数（恒 JSON，占位对齐）")
    args = ap.parse_args()

    result = check_gate(args.root, args.gate)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    sys.exit(main())
