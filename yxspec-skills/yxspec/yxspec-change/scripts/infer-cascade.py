#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""stage-infer 策略 run.py —— §C source-category → stage 映射 + §D 级联硬规则推导。

读 diff-scan 的 diff-report.json，逐差异文件：
  1. 按 raw 基线命中路径 / 文件名关键词判定源类别（stage-map.json categories，数据驱动零内嵌）
  2. 取入口 stage + 级联链（null=不级联；specs_stub=false 仅记 §4 不建 stub——决策 D5）
  3. 汇总受影响阶段集 affected_stages[]（specs-owning，保序去重）

仅 stdlib；路径全走参数（零 DEFAULT）；UTF-8 输出；--json 吐计数。
退出码：0=全部文件有源类别且阶段集非空（或全为 non-spec，显式记 §4）；1=有文件无法判源类别。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def classify(baseline: str, name: str, cats: list[dict]) -> tuple[dict | None, str]:
    """返回 (类别, 命中说明)。baseline=raw 基线相对路径（新增源为空）。"""
    base_norm = baseline.replace("\\", "/")
    for c in cats:
        for kw in c.get("path_keywords", []):
            if kw and kw in base_norm:
                return c, f"基线路径命中「{kw}」"
    for c in cats:
        for kw in c.get("name_keywords", []):
            if kw and kw in name:
                return c, f"文件名命中「{kw}」"
    return None, ""


def resolve_ref(stage_map: dict, val):
    """级联链引用名（cascade_full_v 等）解析为实际列表。"""
    if isinstance(val, list):
        return list(val)
    if isinstance(val, str) and val in stage_map:
        return list(stage_map[val])
    return []


def main() -> int:
    ap = argparse.ArgumentParser(description="change stage-infer：§C/§D 受影响阶段推导")
    ap.add_argument("--diff-report", required=True, help="diff-scan 产物 diff-report.json")
    ap.add_argument("--raw-root", required=True, help="raw 基线根目录（相对路径基准）")
    ap.add_argument("--stage-map", required=True, help="stage-map.json 规则文件")
    ap.add_argument("--out", required=True, help="impact.json 输出路径")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    report = json.loads(Path(args.diff_report).read_text(encoding="utf-8-sig"))
    stage_map = json.loads(Path(args.stage_map).read_text(encoding="utf-8-sig"))
    cats = stage_map.get("categories", [])
    specs_owning = list(stage_map.get("specs_owning_stages", []))

    files: list[dict] = []
    stages: list[str] = []
    section4_only: list[str] = []
    unmatched: list[str] = []
    for f in report.get("files", []):
        name = Path(f.get("input", "")).name
        baseline = f.get("raw_baseline", "")
        base_rel = baseline
        if baseline and baseline.startswith(args.raw_root):
            base_rel = baseline[len(args.raw_root):].lstrip("/\\")
        cat, why = classify(base_rel, name, cats)
        if cat is None:
            unmatched.append(name)
            continue
        entry = cat.get("entry")
        chain = resolve_ref(stage_map, cat.get("cascade")) if entry else []
        reason = cat.get("cascade_reason", "")
        if isinstance(reason, str) and reason in stage_map:
            reason = str(stage_map[reason])
        entry_row = {
            "input": f.get("input"), "category": cat.get("id"), "category_label": cat.get("label"),
            "matched": why, "entry": entry, "cascade": chain,
            "cascade_reason": reason if chain else "",
            "note": cat.get("note", ""), "specs_stub": bool(cat.get("specs_stub")),
        }
        files.append(entry_row)
        if entry and cat.get("specs_stub"):
            for st in [entry, *chain]:
                if st in specs_owning and st not in stages:
                    stages.append(st)
        else:
            section4_only.append(f.get("input"))

    impact = {
        "schema": "yxspec.change-impact/v1",
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "cr_dir": report.get("cr_dir", ""),
        "affected_stages": stages,
        "files": files,
        "section4_only": section4_only,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(impact, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    issues: list[str] = []
    if unmatched:
        issues.append(f"{len(unmatched)} 个文件无法判源类别（需人工归类后重跑）: {unmatched}")
    if not stages and not section4_only:
        issues.append("受影响阶段集为空且无 §4 登记项")
    payload = {
        "ok": not issues,
        "stats": {"files": len(files), "affected_stages": stages,
                  "section4_only": len(section4_only), "impact": str(out)},
        "issues": issues,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 1 if issues else 0


if __name__ == "__main__":
    sys.exit(main())
