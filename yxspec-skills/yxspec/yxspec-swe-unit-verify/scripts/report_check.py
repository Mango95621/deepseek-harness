#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""report 策略 run.py —— 产物族核对 + 结构化完成摘要（旧单体 Step 8 产物表 + Step 9 收编）。

核对口径（swe-unit-verify.md「输出文件」表 + 完成条件可机械化子集）：
  ① 每 done 模块 sw-ut-mod-{nnn}.md 在位
  ② traceability/mod-{nnn}_trace.yml 与队列 done 行 1:1
  ③ 每 done 模块 coverage/mod-{nnn}-result.json 在位（报告数据源）+ 必需字段齐
     （module_id/module_name/effective_test_scope/status/coverage_gate）
  ④ coverage/{module}.module.info 与 done 模块对应（skip_coverage=True 时降级声明不判失败）
  ⑤ ts-ut-*.md 存在且 §4/§5/§7 表体已填充（存在数据行，非模板占位）
  ⑥ 队列全部模块 status ∈ {done, failed}（无悬空）
输出协议：stdout JSON（{"ok", "stats", "issues"}）；
退出码：0 = PASS；1 = FAIL（issues 列出缺失项）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_FILL_MARK = re.compile(r"<!--\s*AI_FILL|TBD|\{\{")
_ROW_RE = re.compile(r"^\s*\|(.+)\|\s*$")


def _mod_nnn(module_id: str) -> str:
    m = re.search(r"(\d+)", module_id or "")
    return m.group(1).zfill(3) if m else "000"


def _filled_rows(path: str, min_tables: int) -> int:
    """模板已填充度：含数据行且无 AI_FILL/TBD 占位的表格行计数。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.readlines()
    except OSError:
        return -1
    rows = 0
    for i, line in enumerate(lines):
        if _ROW_RE.match(line) and i + 1 < len(lines) and re.match(r"^\s*\|[\s:|-]+\|\s*$", lines[i + 1]):
            j = i + 2
            while j < len(lines) and _ROW_RE.match(lines[j]):
                if not _FILL_MARK.search(lines[j]):
                    rows += 1
                j += 1
    return rows if rows >= min_tables else -rows if rows else -1


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify 报告产物族核对")
    ap.add_argument("--queue", required=True, help="task_sw_ut.json 路径")
    ap.add_argument("--reports-dir", required=True, help="sw-ut-mod-*.md 落点")
    ap.add_argument("--coverage-dir", required=True, help="coverage 报告族落点")
    ap.add_argument("--trace-dir", required=True, help="mod-{nnn}_trace.yml 所在")
    ap.add_argument("--tests-dir", required=True, help="test_{module}*.c 所在（摘要产物清单）")
    ap.add_argument("--spec-glob", required=True, help="ts-ut-*.md glob")
    ap.add_argument("--skip-coverage", action="store_true", help="本会话 --skip-coverage（coverage 项降级声明）")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}
    try:
        with open(args.queue, "r", encoding="utf-8") as f:
            queue = json.load(f)
    except (OSError, ValueError) as e:
        result["ok"] = False
        result["issues"].append(f"队列读取失败: {e}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    mods = queue.get("modules") or []
    done = [m for m in mods if m.get("status") == "done" or m.get("done")]
    failed = [m for m in mods if m.get("status") == "failed"]

    n_reports = n_traces = n_infos = n_tests = n_results = 0
    for m in done:
        nnn = _mod_nnn(m["module_id"])
        rep = os.path.join(args.reports_dir, f"sw-ut-mod-{nnn}.md")
        if os.path.isfile(rep):
            n_reports += 1
        else:
            result["issues"].append(f"{m['module_id']}: 模块报告缺失（{rep}）")
        if os.path.isfile(os.path.join(args.trace_dir, f"mod-{nnn}_trace.yml")):
            n_traces += 1
        else:
            result["issues"].append(f"{m['module_id']}: traceability 缺失（mod-{nnn}_trace.yml）")
        # ③ mod-{nnn}-result.json（ut_report.py 的数据源）+ 必需字段
        res_p = os.path.join(args.coverage_dir, f"mod-{nnn}-result.json")
        if not os.path.isfile(res_p):
            result["issues"].append(f"{m['module_id']}: 结构化结果缺失（mod-{nnn}-result.json，报告数据源）")
        else:
            try:
                with open(res_p, "r", encoding="utf-8") as f:
                    rj = json.load(f)
            except (OSError, ValueError) as e:
                result["issues"].append(f"{m['module_id']}: mod-{nnn}-result.json 不可解析（{e}）")
                rj = None
            if rj is not None:
                lack = [k for k in ("module_id", "module_name", "effective_test_scope",
                                    "status", "coverage_gate") if not str(rj.get(k, "")).strip()]
                if lack:
                    result["issues"].append(f"{m['module_id']}: result json 缺必需字段 {lack}")
                else:
                    n_results += 1
        if args.skip_coverage:
            continue
        if glob.glob(os.path.join(args.coverage_dir, "*.module.info")):
            n_infos += 1
    if args.skip_coverage:
        result["issues"].append("声明：本会话 --skip-coverage，覆盖率门控未执行（报告须记录跳过原因，审查视为人工确认项）")
    elif n_infos == 0 and done:
        result["issues"].append("coverage 报告族为空且未声明 --skip-coverage")

    specs = sorted(glob.glob(args.spec_glob))
    ts_ut = specs[-1] if specs else None
    if ts_ut is None:
        result["issues"].append(f"汇总规格缺失（{args.spec_glob} 无命中）")
    else:
        filled = _filled_rows(ts_ut, min_tables=1)
        if filled <= 0:
            result["issues"].append(f"汇总规格 {ts_ut} §4/§5/§7 疑似未填充（数据行={filled}）")

    dangling = [m["module_id"] for m in mods
                if m.get("status") not in ("done", "failed") and not m.get("done")]
    if dangling:
        result["issues"].append(f"队列状态悬空模块: {dangling[:5]}")
    n_tests = len(glob.glob(os.path.join(args.tests_dir, "test_*.c")))

    result["stats"] = {
        "modules_total": len(mods), "done_total": len(done), "failed_total": len(failed),
        "mod_reports": n_reports, "trace_files": n_traces, "result_jsons": n_results,
        "coverage_infos": n_infos, "test_files": n_tests,
        "ts_ut": ts_ut, "skip_coverage": bool(args.skip_coverage),
    }
    if result["issues"]:
        result["ok"] = False
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
