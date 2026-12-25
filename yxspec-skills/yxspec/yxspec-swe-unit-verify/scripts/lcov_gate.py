#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build-coverage-gate 策略 run.py —— lcov .info 解析 + 覆盖率门控裁决 + 修复轮次状态。

裁决口径（swe-unit-verify.md Step 7 判定规则逐字）：
  full：line >= line_threshold && branch >= branch_threshold → coverage=PASS
  changed-api-lite（lite_line_gate=0 时模块级 line/branch 为信息项不阻塞；增量证据由队列/报告承载）
  branch no data（BRDA 计数 0）：直线代码 N/A；有分支配置失败 → FAIL
  缺口解析：DA:<line>,0 → uncovered_line；FNDA:0,<func> → uncovered_function；BRDA:...,0 → uncovered_branch
  轮次状态：state 文件记录 compile/case/gap 三类已用轮次（≤ max_rounds）；耗尽 → status=blocked

lcov .info 是行式数据格式（SF:/DA:/FN:/FNDA:/BRDA:/LF:/LH:/BF:/BH: 行），非 YAML——手写行扫描。
输出协议：stdout JSON（{"ok", "stats", "issues"}）；
退出码：0 = PASS；1 = FAIL（未达标且轮次未耗尽——走缺口修复轮次）；2 = BLOCKED（轮次耗尽）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _parse_info(path: str) -> dict:
    """lcov tracefile 行式解析：行/分支/函数覆盖 + 未覆盖清单。"""
    lf = lh = bf = bh = 0
    uncovered_lines: list[tuple[str, int]] = []
    uncovered_funcs: list[tuple[str, str]] = []
    uncovered_branches: list[tuple[str, int]] = []
    cur_sf = ""
    fn_map: dict[str, str] = {}
    n_brda = 0
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if line.startswith("SF:"):
                    cur_sf = line[3:]
                elif line.startswith("FN:"):
                    parts = line[3:].split(",", 1)
                    if len(parts) == 2:
                        fn_map[parts[1].strip()] = parts[0].strip()
                elif line.startswith("FNDA:"):
                    parts = line[5:].split(",", 1)
                    if len(parts) == 2 and parts[0].strip() == "0":
                        uncovered_funcs.append((cur_sf, parts[1].strip()))
                elif line.startswith("DA:"):
                    parts = line[3:].split(",")
                    if len(parts) >= 2 and parts[1].strip() == "0":
                        uncovered_lines.append((cur_sf, int(parts[0])))
                elif line.startswith("BRDA:"):
                    n_brda += 1
                    parts = line[5:].split(",")
                    if len(parts) >= 4 and parts[3].strip() in ("0", "-"):
                        uncovered_branches.append((cur_sf, int(parts[1]) if parts[1].isdigit() else 0))
                elif line.startswith("LF:"):
                    lf = int(line[3:])
                elif line.startswith("LH:"):
                    lh = int(line[3:])
                elif line.startswith("BF:"):
                    bf = int(line[3:])
                elif line.startswith("BH:"):
                    bh = int(line[3:])
    except OSError:
        pass
    return {
        "lf": lf, "lh": lh, "bf": bf, "bh": bh,
        "line_pct": round(lh * 100.0 / lf, 1) if lf else 0.0,
        "branch_pct": round(bh * 100.0 / bf, 1) if bf else 0.0,
        "branch_no_data": bf == 0,
        "uncovered_lines": uncovered_lines,
        "uncovered_functions": uncovered_funcs,
        "uncovered_branches": uncovered_branches,
    }


def _rounds_state(state_p: str) -> dict:
    st = {"compile": 0, "case": 0, "gap": 0}
    if os.path.isfile(state_p):
        try:
            with open(state_p, "r", encoding="utf-8") as f:
                st.update({k: v for k, v in json.load(f).items() if k in st})
        except (OSError, ValueError):
            pass
    return st


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify 覆盖率门控裁决")
    ap.add_argument("--module", required=True, help="模块名（{module}.module.info 命名）")
    ap.add_argument("--info", required=True, help="{module}.module.info 路径")
    ap.add_argument("--line-threshold", required=True, type=int, help="full 行覆盖率门，单位为百分比")
    ap.add_argument("--branch-threshold", required=True, type=int, help="full 分支覆盖率门，单位为百分比")
    ap.add_argument("--lite-line-gate", required=True, type=int,
                    help="changed-api-lite 模块级硬门开关（0=信息项不阻塞）")
    ap.add_argument("--max-rounds", required=True, type=int, help="缺口修复最大轮次")
    ap.add_argument("--coverage-dir", required=True, help="coverage 产物目录（轮次状态/gap 报告落点）")
    ap.add_argument("--scope", default="full", help="full | changed-api-lite（队列行同步）")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}
    if not os.path.isfile(args.info):
        result["ok"] = False
        result["issues"].append(f"coverage info 缺失: {args.info}（先执行 lcov capture/extract）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    cov = _parse_info(args.info)
    state_p = os.path.join(args.coverage_dir, f"{args.module}.gate_state.json")
    rounds = _rounds_state(state_p)

    lite = args.scope == "changed-api-lite" and args.lite_line_gate == 0
    passed = True
    if lite:
        result["stats"]["module_gate"] = "info-only（changed-api-lite：模块级 line/branch 不阻塞）"
    else:
        if cov["line_pct"] < args.line_threshold:
            passed = False
            result["issues"].append(
                f"line coverage {cov['line_pct']}% < {args.line_threshold}%"
                f"（未覆盖行 {len(cov['uncovered_lines'])}）")
        if cov["branch_no_data"]:
            # 有 FN/DA 数据但无 BRDA → 直线代码；连 DA 都没有 → 采集失败
            if cov["lf"] == 0:
                passed = False
                result["issues"].append("branch no data 且无行数据——coverage 配置或采集失败")
            else:
                result["stats"]["branch_na"] = "纯直线代码 N/A"
        elif cov["branch_pct"] < args.branch_threshold:
            passed = False
            result["issues"].append(
                f"branch coverage {cov['branch_pct']}% < {args.branch_threshold}%"
                f"（未覆盖分支 {len(cov['uncovered_branches'])}）")

    if not passed:
        rounds["gap"] += 1
        os.makedirs(args.coverage_dir, exist_ok=True)
        with open(state_p, "w", encoding="utf-8") as f:
            json.dump(rounds, f, ensure_ascii=False, indent=2)
        if rounds["gap"] > args.max_rounds:
            result["stats"]["status"] = "blocked"
            result["issues"].append(
                f"缺口修复轮次耗尽（gap={rounds['gap']}/{args.max_rounds}）——status=failed/blocked，"
                "报告缺口与不可达分支分析后停步人工裁决")
            result["ok"] = False
            result["stats"].update(cov, )
            result["stats"]["rounds"] = rounds
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 2
        result["stats"]["status"] = "coverage_gap"
        result["stats"]["gap_hint"] = {
            "uncovered_lines": cov["uncovered_lines"][:10],
            "uncovered_functions": cov["uncovered_functions"][:10],
            "uncovered_branches": cov["uncovered_branches"][:10],
        }
    else:
        result["stats"]["status"] = "coverage_pass"

    result["stats"].update({
        "module": args.module,
        "line_pct": cov["line_pct"], "branch_pct": cov["branch_pct"],
        "functions_uncovered": len(cov["uncovered_functions"]),
        "rounds": rounds, "max_rounds": args.max_rounds, "scope": args.scope,
    })
    result["stats"].pop("gap_hint", None) if passed else None
    if result["issues"]:
        result["ok"] = False
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
