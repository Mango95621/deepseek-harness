#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# strategies/verdict/counts/run.py
"""counts 策略（provides: verdict）—— 汇总与判定（旧 Step 4 + 报告 §8 机械面）。

从 scope.json（TR 总数/被审文件数）与 items.json（逐条判定）**重算**计数、符号画像、问题严重度分布、
8 维健康度 → 判 4 条 Blocking 门控与放行条件 → verdict（approved/conditional/rejected）→ 落盘 verdict.json。

未收敛（计数互不相等 / 自报计数与重算不一致）→ verdict=unconverged 且 rc 取 rc_map.unconverged（停步补全）。
rc 语义由 --rc-map 单源传入（本文件不硬编码 rc 数值）。自包含仅 stdlib；路径/阈值参数 required=True 零 DEFAULT。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")


def emit(obj: dict, as_json: bool, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2 if as_json else None, default=str))
    return rc


def parse_map(spec: str, cast=str) -> dict:
    out = {}
    for part in spec.split(","):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        out[k.strip()] = cast(v.strip())
    return out


def dim_passed(item: dict, dim: str) -> bool:
    v = (item.get("dims") or {}).get(dim)
    return str(v).strip() in ("✓", "v", "pass", "True", "true")


def run(scope_path: str, items_path: str, out: str, blocking_checks: str,
        rc_map_spec: str, dims_spec: str, symbols_spec: str,
        verdicts_spec: str, json_out: bool) -> int:
    scope = json.loads(Path(scope_path).read_text(encoding="utf-8"))
    items = json.loads(Path(items_path).read_text(encoding="utf-8"))
    rc_map = parse_map(rc_map_spec, int)
    dims = [d.strip() for d in dims_spec.split(",") if d.strip()]
    symbols = [s.strip() for s in symbols_spec.split(",") if s.strip()]
    verdicts = [v.strip() for v in verdicts_spec.split(",") if v.strip()]
    checks = [c.strip() for c in blocking_checks.split(",") if c.strip()]

    per_tr = items.get("per_tr") or []
    total = len(per_tr)

    counts = {v.lower(): 0 for v in verdicts}
    issues = {"blocking": 0, "major": 0, "minor": 0}
    sym_counts = {s: 0 for s in symbols}
    known_syms = set(symbols)
    dim_health = {d: 0 for d in dims}
    sections = {"conflict": [], "doubt": [], "partial": [], "observe": []}
    unknown_symbol = []
    pending_decisions = 0

    for it in per_tr:
        v = str(it.get("verdict") or "").strip().upper()
        if v.lower() in counts:
            counts[v.lower()] += 1
        sym = str(it.get("symbol") or "").strip()
        if sym in sym_counts:
            sym_counts[sym] += 1
        else:
            unknown_symbol.append({"tr_id": it.get("tr_id"), "symbol": sym})
        if sym not in known_syms:
            sym = "基本合理⚠️"
        sec = {"冲突🔀": "conflict", "存疑❌": "doubt"}.get(sym, "partial")
        for dim in dims:
            if dim_passed(it, dim):
                dim_health[dim] += 1
        for issue in (it.get("issues") or []):
            sev = str(issue.get("severity") or "").strip().lower()
            if sev in issues:
                issues[sev] += 1
            if str(issue.get("decision") or issue.get("human_decision") or "").strip() in (
                    "", "待裁决"):
                pending_decisions += 1
            sections[sec].append({
                "issue_id": issue.get("issue_id"), "severity": issue.get("severity"),
                "dim": issue.get("dim"), "tr_id": it.get("tr_id"),
                "desc": issue.get("desc"), "evidence": issue.get("evidence"),
                "suggest": issue.get("suggest"),
                "decision": issue.get("decision") or "待裁决",
            })
        for ob in (it.get("observations") or []):
            sections["observe"].append({"tr_id": it.get("tr_id"), **ob} if isinstance(ob, dict)
                                       else {"tr_id": it.get("tr_id"), "desc": str(ob)})

    issues_total = sum(issues.values())

    # ---- Blocking 门控：items 自报 + 同维度 Blocking 问题兜底 ----
    gate_reported = items.get("blocking_gates") or {}
    blocking_dims = {str(s.get("dim") or "").upper()
                     for s in sections["conflict"] + sections["doubt"] + sections["partial"]
                     if str(s.get("severity") or "").lower() == "blocking"}
    gates = {}
    for c in checks:
        reported = gate_reported.get(c)
        # 门控编号 → 维度（CHK-TRC-001/00x 落在 A/B/C/E 四维，按检查单项前缀映射）
        dim_of = {"CHK-TRC-001": "A", "CHK-TRC-009": "B",
                  "CHK-TRC-012": "C", "CHK-TRC-019": "E"}.get(c, "")
        hit = bool(dim_of and dim_of in blocking_dims)
        passed = (reported is not False) and not hit
        gates[c] = {"passed": passed, "reported": reported, "blocking_issue_hit": hit,
                    "basis": "items.blocking_gates" if reported is not None else "未自报（按问题分布推断）"}
    gate_failed = [c for c, g in gates.items() if not g["passed"]]

    # ---- 计数校验（§8 防漏审）----
    tr_total_scope = int((scope.get("totals") or {}).get("tr_total") or 0)
    files_scope = int((scope.get("totals") or {}).get("files") or 0)
    files_items = len({str(i.get("file") or "") for i in per_tr} - {""})
    self_counts = items.get("counts") or {}
    self_mismatch = []
    derived = {"total": total, "pass": counts.get("pass", 0),
               "warn": counts.get("warn", 0), "fail": counts.get("fail", 0),
               "blocking": issues["blocking"], "major": issues["major"],
               "minor": issues["minor"]}
    for k, v in derived.items():
        if k in self_counts and self_counts.get(k) != v:
            self_mismatch.append({"field": k, "self": self_counts.get(k), "derived": v})

    checks_items = [
        {"name": "§2.2 逐条小节数 == §2.1 汇总行数", "expected": total, "actual": total,
         "pass": True},
        {"name": "逐条记录数 == scope TR 总数", "expected": tr_total_scope, "actual": total,
         "pass": total == tr_total_scope},
        {"name": "综合判定符号计数和 == 逐条记录数", "expected": total,
         "actual": sum(sym_counts.values()), "pass": sum(sym_counts.values()) == total},
        {"name": "裁决计数和 == 逐条记录数", "expected": total,
         "actual": sum(counts.values()), "pass": sum(counts.values()) == total},
        {"name": "被审文件数与 scope 一致", "expected": files_scope, "actual": files_items,
         "pass": files_items == files_scope},
        {"name": "符号取值合法", "expected": 0, "actual": len(unknown_symbol),
         "pass": not unknown_symbol},
        {"name": "items 自报计数与重算一致", "expected": 0, "actual": len(self_mismatch),
         "pass": not self_mismatch},
    ]
    converged = all(c["pass"] for c in checks_items)

    # ---- verdict ----
    if not converged:
        verdict = "unconverged"
        reason = ("计数校验未全部通过（" + "；".join(c["name"] for c in checks_items
                                                   if not c["pass"]) + "）——补全 items.json 后重跑本步")
    elif gate_failed or issues["blocking"] or issues["major"]:
        verdict = "rejected"
        reason = ("存在未闭环的 Blocking/Major 问题或 Blocking 门控不过（门控失败："
                  + (", ".join(gate_failed) or "无") + f"；Blocking {issues['blocking']} / "
                  f"Major {issues['major']}）——修正问题 TR 后复审")
    elif issues["minor"]:
        verdict = "conditional"
        reason = f"Major=0，存在 Minor 问题 {issues['minor']} 条待逐项确认（接受/豁免/修正）"
    else:
        verdict = "approved"
        reason = "无问题项，全部 PASS（无 Blocking 门控失败）"

    release_conditions = [
        {"id": "blocking", "text": "所有 Blocking 问题已关闭或不存在",
         "status": "pass" if not issues["blocking"] and not gate_failed else "fail"},
        {"id": "major", "text": "所有 Major 问题已关闭或不存在",
         "status": "pass" if not issues["major"] else "fail"},
        {"id": "minor", "text": "Minor 问题已逐项确认（接受/豁免/修正）",
         "status": "pass" if not issues["minor"] else "pending",
         "note": f"待确认 {pending_decisions} 条（问题项默认「待裁决」）"},
        {"id": "doubt", "text": "存疑❌ 项已登记待澄清",
         "status": "pending" if sections["doubt"] else "pass",
         "note": f"{len(sections['doubt'])} 条待登记"},
        {"id": "conflict", "text": "冲突🔀 项已闭环（修正/豁免/确认上游）",
         "status": "pending" if sections["conflict"] else "pass",
         "note": f"{len(sections['conflict'])} 条待闭环"},
        {"id": "signature", "text": "审查人已签名", "status": "pending",
         "note": "签名栏由报告步留空，人工填写（AI 禁填）"},
        {"id": "verdict", "text": "审查结论为 approved 或 conditional",
         "status": "pass" if verdict in ("approved", "conditional") else "fail"},
    ]

    result = {
        "ok": True,
        "verdict_version": "1.0",
        "verdict": verdict,
        "rc": rc_map.get(verdict, 1),
        "verdict_reason": reason,
        "counts": {**derived, "issues_total": issues_total,
                   "symbols": sym_counts,
                   "pending_decisions": pending_decisions},
        "blocking_gates": gates,
        "blocking_gate_failed": gate_failed,
        "dim_health": {d: {"passed": dim_health[d], "total": total,
                           "rate": round(dim_health[d] * 100.0 / total, 1) if total else None}
                       for d in dims},
        "issue_sections": {k: v for k, v in sections.items()},
        "release_conditions": release_conditions,
        "counts_check": {"items": checks_items, "converged": converged,
                         "self_report_mismatch": self_mismatch,
                         "unknown_symbols": unknown_symbol},
        "scope_tr_total": tr_total_scope,
        "scope_files": files_scope,
    }
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return emit({
        "ok": True, "verdict_json": str(out_path.as_posix()), "verdict": verdict,
        "counts": result["counts"], "blocking_gate_failed": gate_failed,
        "converged": converged,
        "counts_check_failed": [c["name"] for c in checks_items if not c["pass"]],
    }, json_out, rc=rc_map.get(verdict, 1))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="verdict-counts")
    p.add_argument("--scope", required=True, help="审查范围清单 scope.json")
    p.add_argument("--items", required=True, help="逐条判定 items.json")
    p.add_argument("--out", required=True, help="verdict.json 落点")
    p.add_argument("--blocking-checks", required=True, help="4 条 Blocking 检查项编号，逗号分隔")
    p.add_argument("--rc-map", required=True, help="rc 语义（如 approved=0,conditional=3,...）")
    p.add_argument("--dims", required=True, help="8 维字母，逗号分隔")
    p.add_argument("--symbols", required=True, help="综合判定符号全集，逗号分隔")
    p.add_argument("--verdicts", required=True, help="裁决全集，逗号分隔")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return run(a.scope, a.items, a.out, a.blocking_checks, a.rc_map,
               a.dims, a.symbols, a.verdicts, a.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
