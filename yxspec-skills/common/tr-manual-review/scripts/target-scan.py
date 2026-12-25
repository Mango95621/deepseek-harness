#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# strategies/target/scan/run.py
"""scan 策略（provides: scope）—— 审查对象定位 + 机械预扫（旧 Step 1 + Step 2）。

定位候选 TR 文件（显式 --target ∪ --target-glob）→ 逐文件五项确定性机械预扫：
  ① 模糊词扫描（--fuzzy-words，判定权威 = CHK-TRC-013）
  ② 章节完整性（--section-range）+ TR-ID 编号连续性（同前缀分组内跳号）
  ③ 量化覆盖率初算（验证点含数字 TR / testable 总数，仅预警不阻塞）
  ④ TR-STATUS：non-testable 行是否带替代验证
→ 落盘审查范围清单 scope.json（mode/mode_suggested + candidates/targets/not_covered + 预扫命中）。

范围与模式确认是**语义纪律**（源 CHECKPOINT 0/1）：不带 --confirm-scope 时 scope_confirmed=false
（该轮只产出候选与建议），用户确认后带 --confirm-scope（可附 --target 收窄范围）重跑，覆盖同一产物。

rc 语义：0=ok；2=未找到任何候选 TR 文件（列出候选请用户重选）；3=显式 --target 文件不存在。
自包含仅 stdlib；路径/阈值参数 required=True 零 DEFAULT；UTF-8 输出；--json 吐计数。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

TRID_RE = re.compile(r"^TR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+")
SEC_RE = re.compile(r"^#{2,3}\s*(\d+)\s*[.、:：]?\s*\S")


def emit(obj: dict, as_json: bool, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2 if as_json else None, default=str))
    return rc


def split_row(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def parse_tr_rows(text: str, section: str = "4") -> list[dict]:
    """解析**§<section> 内**含 TR-ID 列的 markdown 表数据行：{_line, _header, _cells}。

    只认 `## <section>` 及其子节（`### x.y`）下的表——否则 §6 TR→TC 追溯矩阵（表头同样含 TR-ID）
    会被误当 TR 行（实测：会把 testable 总数与量化覆盖率一起算错）。引擎侧口径同源（要求 TR-ID + PRD-ID 列，
    此处再加章节限定，对 IF/NFR 等无 PRD-ID 列结构同样安全）。
    """
    lines = text.split("\n")
    rows: list[dict] = []
    cur = ""
    i = 0
    while i < len(lines):
        m = re.match(r"^##\s*(\d+)", lines[i])
        if m:
            cur = m.group(1)
        if not lines[i].strip().startswith("|"):
            i += 1
            continue
        block: list[tuple[int, str]] = []
        blk_sec = cur
        while i < len(lines) and lines[i].strip().startswith("|"):
            block.append((i + 1, lines[i]))
            i += 1
        if section and blk_sec != section:
            continue
        header, hdr_at = None, None
        for j, (_, raw) in enumerate(block):
            cells = split_row(raw)
            if any("tr-id" in c.lower() for c in cells):
                header, hdr_at = cells, j
                break
        if header is None:
            continue
        for ln, raw in block[hdr_at + 1:]:
            cells = split_row(raw)
            if not cells or not TRID_RE.match(cells[0]):
                continue
            rows.append({"_line": ln, "_header": header, "_cells": cells})
    return rows


def cell(rec: dict, *names: str) -> str:
    for n in names:
        for k, h in enumerate(rec["_header"]):
            if h and n.lower() in h.lower() and k < len(rec["_cells"]):
                return rec["_cells"][k]
    return ""


def group_prefix(tr_id: str) -> str:
    m = re.match(r"(.*?)(\d+)$", tr_id)
    return m.group(1) if m else tr_id


def scan_file(path: Path, id_prefix: str, sections: list[int], fuzzy: list[str]) -> dict:
    text = path.read_text(encoding="utf-8", errors="replace")
    rows = parse_tr_rows(text)

    seen: set[str] = set()
    tr_ids: list[str] = []
    for r in rows:
        tid = cell(r, "TR-ID") or r["_cells"][0]
        if tid not in seen:
            seen.add(tid)
            tr_ids.append(tid)

    testable = [r for r in rows
                if "non-testable" not in cell(r, "TR-STATUS").lower()]
    n_testable = len(testable)

    fuzzy_hits = []
    for r in rows:
        tid = cell(r, "TR-ID") or r["_cells"][0]
        for w in fuzzy:
            cols = [h for k, h in enumerate(r["_header"])
                    if k < len(r["_cells"]) and w in r["_cells"][k]]
            if cols:
                fuzzy_hits.append({"tr_id": tid, "line": r["_line"], "word": w,
                                   "columns": cols})
                break

    hit_sections = {int(m.group(1)) for m in
                    (SEC_RE.match(ln) for ln in text.split("\n")) if m}
    sections_missing = [s for s in sections if s not in hit_sections]

    groups: dict[str, list[int]] = {}
    for tid in tr_ids:
        m = re.match(r"(.*?)(\d+)$", tid)
        if m:
            groups.setdefault(m.group(1), []).append(int(m.group(2)))
    id_gaps = []
    for pre, nums in groups.items():
        for a, b in zip(nums, nums[1:]):
            if b != a + 1:
                id_gaps.append({"prefix": pre, "from": a, "to": b})

    quant = [r for r in testable
             if re.search(r"\d", cell(r, "验证点", "期望结果", "量化指标"))]
    quant_pct = round(len(quant) * 100.0 / n_testable, 1) if n_testable else None

    nt_rows = [r for r in rows if "non-testable" in cell(r, "TR-STATUS").lower()]
    nt_missing_alt = [{"tr_id": cell(r, "TR-ID") or r["_cells"][0], "line": r["_line"]}
                      for r in nt_rows
                      if not re.search(r"替代|验证|审查", " ".join(r["_cells"][1:]))]

    off_prefix = [{"tr_id": tid, "line": r["_line"]}
                  for r in rows
                  for tid in [cell(r, "TR-ID") or r["_cells"][0]]
                  if id_prefix and not tid.startswith(id_prefix)]

    return {
        "path": path.as_posix(),
        "tr_count": len(tr_ids),
        "testable_count": n_testable,
        "tr_ids_head": tr_ids[:5],
        "sections_present": sorted(hit_sections),
        "sections_missing": sections_missing,
        "id_gaps": id_gaps[:20],
        "off_prefix_ids": off_prefix[:20],
        "fuzzy_hits": fuzzy_hits[:50],
        "quant_coverage_pct": quant_pct,
        "nontestable_count": len(nt_rows),
        "nontestable_missing_alt": nt_missing_alt,
        "has_tr_table": bool(rows),
    }


def run(targets: list[str], target_glob: str, out: str, id_prefix: str,
        section_range: str, fuzzy_words: str, mode: str | None,
        confirm_scope: bool, mode_a_max: int, mode_b_max: int,
        mode_c_min: int, quant_warn_pct: float, json_out: bool) -> int:
    explicit = [Path(t) for t in targets]
    missing = [str(p) for p in explicit if not p.is_file()]
    if missing:
        return emit({"ok": False, "error": "target_not_found", "missing": missing},
                    json_out, rc=3)

    candidates: list[Path] = []
    for p in sorted(Path().glob(target_glob)):
        if p.is_file():
            candidates.append(p)
    for p in explicit:
        if p not in candidates:
            candidates.append(p)
    if not candidates:
        return emit({"ok": False, "error": "no_candidate_tr_files",
                     "target_glob": target_glob,
                     "hint": "告知「未找到 {路径}」并列出候选请用户重选；"
                             "用户坚持 → 以用户提供的 TR 文本片段为对象手工写 scope.json"},
                    json_out, rc=2)

    if section_range.count("-") == 1:
        a, b = section_range.split("-")
        sections = list(range(int(a), int(b) + 1))
    else:
        sections = [int(x) for x in section_range.split(",") if x.strip()]
    fuzzy = [w.strip() for w in fuzzy_words.split(",") if w.strip()]

    scanned = {p: scan_file(p, id_prefix, sections, fuzzy) for p in candidates}
    chosen = explicit if explicit else candidates
    files = [scanned[p] for p in chosen]
    all_files = [{"path": p.as_posix(), "tr_count": scanned[p]["tr_count"]}
                 for p in candidates if p not in chosen]
    tr_total = sum(f["tr_count"] for f in files)

    if len(candidates) > 1 or tr_total >= mode_c_min:
        suggested = "C"
    elif tr_total >= mode_a_max:
        suggested = "B"
    else:
        suggested = "A"

    quant_warn = sorted({
        f["path"] for f in files
        if f["quant_coverage_pct"] is not None and f["quant_coverage_pct"] < quant_warn_pct})

    scope = {
        "ok": True,
        "scope_version": "1.0",
        "mode": mode,
        "mode_suggested": suggested,
        "mode_basis": {"files": len(files), "tr_total": tr_total,
                       "mode_a_max": mode_a_max, "mode_b_max": mode_b_max,
                       "mode_c_min": mode_c_min},
        "scope_confirmed": bool(confirm_scope),
        "workspace_cwd": str(Path.cwd().as_posix()),
        "target_glob": target_glob,
        "targets": files,
        "not_covered": all_files,
        "totals": {
            "files": len(files),
            "tr_total": tr_total,
            "testable_total": sum(f["testable_count"] for f in files),
            "fuzzy_hit_total": sum(len(f["fuzzy_hits"]) for f in files),
            "sections_missing_total": sum(len(f["sections_missing"]) for f in files),
            "id_gap_total": sum(len(f["id_gaps"]) for f in files),
            "off_prefix_total": sum(len(f["off_prefix_ids"]) for f in files),
            "nontestable_missing_alt_total": sum(
                len(f["nontestable_missing_alt"]) for f in files),
            "quant_warn_files": quant_warn,
        },
        "framework_note": ("" if all(f["has_tr_table"] for f in files) else
                           "候选文件中存在无 TR 表结构的文件——审查框架面向测试需求（TR），"
                           "确认对象是否为 TR 产物；用户确认继续则按 8 维近似套用并在报告注明"),
    }
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(scope, ensure_ascii=False, indent=2), encoding="utf-8")
    return emit({
        "ok": True, "scope": str(out_path.as_posix()), "mode": mode,
        "mode_suggested": suggested, "scope_confirmed": bool(confirm_scope),
        "file_count": len(files), "tr_total": tr_total,
        "fuzzy_hit_total": scope["totals"]["fuzzy_hit_total"],
        "not_covered_count": len(all_files),
        "quant_warn_files": len(quant_warn),
    }, json_out)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="target-scan")
    p.add_argument("--target", action="append", default=[],
                   help="用户确认纳入审查的文件（可重复）；缺省=glob 全部候选")
    p.add_argument("--target-glob", required=True, help="候选 TR 文件 glob（config.target_glob）")
    p.add_argument("--out", required=True, help="审查范围清单 scope.json 落点")
    p.add_argument("--id-prefix", required=True, help="TR-ID 前缀（config.checklist_id_prefix）")
    p.add_argument("--section-range", required=True, help="章节完整性范围（config.section_range）")
    p.add_argument("--fuzzy-words", required=True, help="模糊词表，逗号分隔（config.fuzzy_words）")
    p.add_argument("--mode", choices=["A", "B", "C"], default=None,
                   help="用户确认的审查模式；缺省=仅给规模建议（mode_suggested）")
    p.add_argument("--confirm-scope", action="store_true",
                   help="用户已确认审查范围与模式（源 CHECKPOINT 0/1）")
    p.add_argument("--mode-a-max", required=True, type=int)
    p.add_argument("--mode-b-max", required=True, type=int)
    p.add_argument("--mode-c-min", required=True, type=int)
    p.add_argument("--quant-warn-pct", required=True, type=float)
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return run(a.target, a.target_glob, a.out, a.id_prefix, a.section_range,
               a.fuzzy_words, a.mode, a.confirm_scope, a.mode_a_max,
               a.mode_b_max, a.mode_c_min, a.quant_warn_pct, a.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
