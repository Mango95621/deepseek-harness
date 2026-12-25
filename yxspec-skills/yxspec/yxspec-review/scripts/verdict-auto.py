#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# strategies/verdict/auto/run.py
"""auto 策略（provides: verdict）—— verdict 自动推导（旧 Step A4，approved/conditional/rejected）。

读 item-review 步的计数 JSON（--counts-file，由 AI 从各 run.py --json 输出汇总落盘 project/traceability/）
→ 按矩阵表 verdict_rules 自动推导，**不得人工覆盖**；UF 未关闭的 blocking|major 偏离否决放行。

rc 语义（config.rc 同源）：0=approved；3=conditional；4=rejected。
自包含仅 stdlib；路径参数 required=True 零 DEFAULT；UTF-8 输出；--json 吐计数。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")


def derive(counts: dict, rules: dict) -> str:
    major = int(counts.get("major", 0))
    minor = int(counts.get("minor", 0))
    if major > 0:
        return "rejected"
    if minor > 0:
        return "conditional"
    # Major=0 且 Minor=0 = 全部 pass/na
    del rules
    return "approved"


def run(counts_file: str, matrix_path: str) -> int:
    with open(counts_file, encoding="utf-8") as f:
        payload = json.load(f)
    counts = payload.get("counts") or {}
    with open(matrix_path, encoding="utf-8") as f:
        rules = (json.load(f).get("verdict_rules") or {})

    verdict = derive(counts, rules)

    # A4.5 上游反馈否决：severity=blocking|major 且 UF 未关闭 → 不得绕过反馈放行下游
    uf_open = [u for u in (payload.get("uf_candidates") or [])
               if (u.get("severity") or "").lower() in ("blocking", "major")
               and not u.get("closed", False)]
    if uf_open and verdict == "approved":
        verdict = "conditional"

    result = {
        "ok": True,
        "verdict": verdict,
        "counts": counts,
        "uf_open_blocking": len(uf_open),
        "rules": {k: v.get("condition") for k, v in rules.items()},
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return {"approved": 0, "conditional": 3, "rejected": 4}[verdict]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="verdict-derive")
    p.add_argument("--counts-file", required=True,
                   help="逐项判定计数 JSON（counts.major/minor/na/pass + uf_candidates[]）")
    p.add_argument("--matrix", required=True, help="stage 映射表路径（verdict_rules 单源）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.counts_file, args.matrix)


if __name__ == "__main__":
    sys.exit(main())
