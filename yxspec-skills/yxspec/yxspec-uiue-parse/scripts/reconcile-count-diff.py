#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — count-diff（uiue-parse A4 复核：导出元素数 vs 元素树节点数差集）

源：SKILL.md §2 A4 行与 A4 复核段（「每屏导出数 vs MCP 节点数差集，**任何差集≠0 即硬拦**（缺失/冗余，
禁降级成「补拉/待确认」带缺放行，除非登记 UF/out_of_scope 且证据可追溯）；缺口>50% 另判 isUnit
折叠过重 → 逐屏待确认清单，不静默」）、§1 守门行（`mg_checkcomplete.py` / `mg_recheck.py`）、
node-flow §三 A4复核、§七 完成定义第 2 项、§5 故障行（空屏/元素缺失/屏外多余）。

    python3 run.py --export <export 根> --prefix-tree <prefix_tree.json> --name-report <name_report.json> \
        --report <export-reconcile.json> --gap-ratio 0.5 --json

差集基准取 `name_report.json` 的 `baseline`（每屏元素树节点数，A3.5 落账）；导出侧取每屏
`elements.json` 的元素数。三件事按序做：① 逐屏差集；② 守门脚本 `mg_checkcomplete.py`（元素>0 /
元素==PNG / 引用可解析）与 `mg_recheck.py`（屏外多余 / 缺失）；③ 汇总裁决。

rc=0 → 差集全 0 且守门脚本通过（放行语料步）；
rc=2 → 输入缺失/不可解析（导出根或基准缺失）；
rc=3 → 差集 ≠ 0 或守门脚本失败（**硬拦**，缺口屏与条数随报告落盘）。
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
EXIT_BLOCK = 3


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def run_tool(tool: Path, args: list[str]) -> tuple[int, str]:
    if not tool.is_file():
        return 127, f"缺件 {tool}"
    try:
        r = subprocess.run([sys.executable, str(tool)] + args, capture_output=True, text=True,
                           timeout=1800)
    except (OSError, subprocess.SubprocessError) as e:
        return 127, f"{type(e).__name__}: {e}"
    return r.returncode, ((r.stdout or "") + (r.stderr or "")).strip()


def elem_count(p: Path) -> int | None:
    """每屏导出元素数：elements.json 的元素条数（列表或 {elements:[...]} 两种形态都认）。"""
    v = load_json(p)
    if v is None:
        return None
    if isinstance(v, list):
        return len(v)
    if isinstance(v, dict):
        els = v.get("elements")
        return len(els) if isinstance(els, list) else None
    return None


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A4 复核（差集硬门）")
    ap.add_argument("--export", required=True, help="导出根（每屏一个 <safe_id>/ 目录）")
    ap.add_argument("--prefix-tree", required=True, help="prefix_tree.json（元素树事实源）")
    ap.add_argument("--name-report", required=True, help="name_report.json（每屏节点数基准）")
    ap.add_argument("--report", required=True, help="差集报告输出")
    ap.add_argument("--gap-ratio", required=True, type=float, help="缺口比例阈值（源口径 0.5）")
    ap.add_argument("--screens", default="", help="screens.json：只复核其中列出的屏（范围收敛的运行用；缺省复核前缀树全部屏）")
    ap.add_argument("--waiver", default="", help="export-waiver.json：已登记 UF 豁免的导出失败/超时元素（须带证据）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    export = Path(a.export)
    tree = load_json(Path(a.prefix_tree))
    rep = load_json(Path(a.name_report))
    if not export.is_dir() or tree is None or not isinstance(rep, dict):
        print("[reconcile] 输入缺失：导出根不存在 / prefix_tree 或 name_report 不可解析", file=sys.stderr)
        return EXIT_INPUT
    baseline = rep.get("baseline") or {}
    baseline_by_id = rep.get("baseline_by_id") or {}
    scope = None
    if a.screens:
        sj = load_json(Path(a.screens))
        scope = {str(x.get("id", "")) for x in (sj or {}).get("screens", [])}

    # 交付名 → 屏 nodeId（基准按交付名键；导出目录按 nodeId 冒号转下划线）
    id_of = {}
    for s in (tree.get("domains") or []):
        for sc in (s.get("screens") or []):
            id_of[str(sc.get("nodeId", ""))] = str(sc.get("name", ""))

    rows, diff_screens, heavy = [], [], []
    total_base = total_exp = 0
    for sid, deliverable in sorted(id_of.items()):
        if scope is not None and sid not in scope:
            continue
        safe = sid.replace(":", "_")
        edir = export / safe
        if not edir.is_dir():
            rows.append({"screen": deliverable, "safe_id": safe, "baseline": baseline_by_id.get(sid, baseline.get(deliverable)),
                         "exported": None, "diff": None, "verdict": "missing_dir"})
            diff_screens.append(deliverable)
            continue
        n = elem_count(edir / "elements.json")
        b = baseline_by_id.get(sid, baseline.get(deliverable))
        base_i = int(b) if isinstance(b, int) else None
        if n is None:
            rows.append({"screen": deliverable, "safe_id": safe, "baseline": base_i, "exported": None,
                         "diff": None, "verdict": "no_elements_json"})
            diff_screens.append(deliverable)
            continue
        total_base += base_i or 0
        total_exp += n
        diff = (base_i - n) if base_i is not None else None
        ratio = (abs(diff) / base_i) if (base_i and diff is not None) else 0.0
        verdict = "ok" if diff == 0 else "diff"
        if diff:
            diff_screens.append(deliverable)
            if ratio > a.gap_ratio:
                heavy.append(deliverable)
                verdict = "diff_heavy"
        rows.append({"screen": deliverable, "safe_id": safe, "baseline": base_i, "exported": n,
                     "diff": diff, "ratio": round(ratio, 4), "verdict": verdict})

    here = Path(__file__).resolve().parent
    cc_rc, cc_out = run_tool(here / "mg_checkcomplete.py", ["--src", str(export)] + (["--waiver", a.waiver] if a.waiver else []))
    rc_rc, rc_out = run_tool(here / "mg_recheck.py", ["--src", str(export)] + (["--waiver", a.waiver] if a.waiver else []))

    ok = not diff_screens and cc_rc == 0 and rc_rc == 0
    payload = {
        "ok": ok, "rc": EXIT_OK if ok else EXIT_BLOCK,
        "counts": {"screens": len(rows), "diff_screens": len(diff_screens),
                   "heavy_gap_screens": len(heavy), "baseline_elements": total_base,
                   "exported_elements": total_exp},
        "gate": {"checkcomplete_rc": cc_rc, "recheck_rc": rc_rc,
                 "checkcomplete_tail": cc_out[-400:], "recheck_tail": rc_out[-400:]},
        "diff_screens": diff_screens,
        "needs_confirm": [{"screen": d, "reason": "gap_ratio>%s（isUnit 折叠过重，逐屏待确认）" % a.gap_ratio}
                          for d in heavy],
        "rows": rows,
        "checked_at": _now(),
    }
    rp = Path(a.report)
    try:
        rp.parent.mkdir(parents=True, exist_ok=True)
        rp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError as e:
        print(f"[reconcile] 报告落盘失败 {rp}: {e}", file=sys.stderr)

    if a.json:
        print(json.dumps({k: payload[k] for k in ("ok", "rc", "counts", "gate", "diff_screens",
                                                  "needs_confirm")}, ensure_ascii=False, indent=1))
    else:
        print(f"[reconcile] 屏 {len(rows)} / 差集屏 {len(diff_screens)} / 基准元素 {total_base} / "
              f"导出元素 {total_exp} / checkcomplete rc={cc_rc} / recheck rc={rc_rc}")
    if not ok:
        print(f"[reconcile] 硬拦：差集屏 {diff_screens[:5]}（共 {len(diff_screens)}）"
              f"{'；缺口>阈值需逐屏确认：' + str(heavy[:5]) if heavy else ''}"
              f"——重跑导出修复，或按源口径登记 UF/out_of_scope 并留证据，禁静默放行", file=sys.stderr)
        return EXIT_BLOCK
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
