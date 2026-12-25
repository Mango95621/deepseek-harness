#!/usr/bin/env python3
"""swr-srs-to-prd worker 收口校验（mailbox 双关 + watchdog + 层级泄漏）。

对齐 code-to-srs 的 collect_check 语义，controller 在滑窗收口时逐组调用：

  collect_check.py --check watchdog --group-id P03 --spawn-dir .spawn [--timeout 1800]
      rc=0 在时限内 | rc=1 超时（强制 failed 释放 in_flight）
  collect_check.py --check decision --group-id P03 --spawn-dir .spawn
      rc=0 通过（stdout 一行 JSON 摘要） | rc=1 decision 未落盘 | rc=2 schema 不合
  collect_check.py --check fragment --group-id P03 --spawn-dir .spawn
      rc=0 通过（含 F/NFR 两分节标记，F 块非空） | rc=1 片段缺失 | rc=3 标记不全/结构性空
  collect_check.py --check params --params-file .spawn/P03.params.json
      rc=0 通过 | rc=4 必填字段缺失（stdout 列出缺失项）
  collect_check.py --check leak --prd-file doc/prd/prd-project-2026.md \
      [--out-report .spawn/leak_report.json]
      rc=0 正常输出层级泄漏报告（REQ-F 行描述列命中 boundary_rules.json leak_patterns
      的候选清单）；报告型检查不阻断，修正后复跑候选应归零

stdout 恒为一行 JSON（供 controller 机械消费）；人读诊断走 stderr。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

DECISION_FIELDS = ("group_id", "status", "f_count", "nfr_count", "fragment_file")
PARAMS_FIELDS = ("group_id", "group_name", "spec_id", "fc_list", "srs_sections",
                 "temp_id_prefix")
BOUNDARY_RULES = Path(__file__).resolve().parent.parent / "references" / "boundary_rules.json"
ROW_RE = re.compile(r"^\|\s*(?:D\d+-PRD-|REQ-)[A-Z]")
# F 类 9 列表：| REQ-ID | 名称 | 描述 | 优先级 | 触发条件 | 预期输出 | 验收准则 | 通道 | 来源 |
DESC_COL_INDEX = 3  # 按竖线切分后：['', ' REQ-ID ', ' 名称 ', ' 描述 ', ...]


def out(obj: dict) -> None:
    print(json.dumps(obj, ensure_ascii=False))


def check_watchdog(spawn_dir: Path, group_id: str, timeout: int) -> int:
    tl = spawn_dir / "worker_timeouts.jsonl"
    if not tl.is_file():
        out({"ok": False, "error": "worker_timeouts.jsonl_missing"})
        return 1
    start_ts = None
    for line in tl.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if rec.get("group_id") == group_id and rec.get("start_ts"):
            start_ts = int(rec["start_ts"])  # 取最后一条打点
    if start_ts is None:
        out({"ok": False, "error": "start_ts_not_found", "group_id": group_id})
        return 1
    elapsed = int(time.time()) - start_ts
    if elapsed > timeout:
        out({"ok": False, "error": "watchdog_timeout", "group_id": group_id,
             "elapsed_s": elapsed, "timeout_s": timeout})
        return 1
    out({"ok": True, "group_id": group_id, "elapsed_s": elapsed, "timeout_s": timeout})
    return 0


def check_decision(spawn_dir: Path, group_id: str) -> int:
    df = spawn_dir / f"{group_id}.decision.json"
    if not df.is_file():
        out({"ok": False, "error": "decision_file_not_landed", "group_id": group_id})
        return 1
    try:
        dec = json.loads(df.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        out({"ok": False, "error": "decision_schema_invalid", "detail": str(exc)})
        return 2
    missing = [f for f in DECISION_FIELDS if f not in dec]
    if missing or dec.get("group_id") != group_id:
        out({"ok": False, "error": "decision_schema_invalid",
             "missing": missing, "group_id_mismatch": dec.get("group_id")})
        return 2
    if dec.get("status") not in ("done", "failed", "blocked"):
        out({"ok": False, "error": "decision_schema_invalid",
             "bad_status": dec.get("status")})
        return 2
    out({"ok": True, "group_id": group_id, "status": dec["status"],
         "f_count": dec.get("f_count", 0), "nfr_count": dec.get("nfr_count", 0),
         "oi_count": len(dec.get("oi") or []),
         "tbd_count": len(dec.get("tbd") or [])})
    return 0


def check_fragment(spawn_dir: Path, group_id: str) -> int:
    ff = spawn_dir / f"{group_id}.fragment.md"
    if not ff.is_file():
        out({"ok": False, "error": "fragment_missing", "group_id": group_id})
        return 1
    text = ff.read_text(encoding="utf-8")
    need = (f"<!-- FRAGMENT:F:{group_id} -->", f"<!-- /FRAGMENT:F:{group_id} -->",
            f"<!-- FRAGMENT:NFR:{group_id} -->", f"<!-- /FRAGMENT:NFR:{group_id} -->")
    missing = [m for m in need if m not in text]
    if missing:
        out({"ok": False, "error": "fragment_markers_incomplete", "missing": missing})
        return 3
    f_block = text.split(f"<!-- FRAGMENT:F:{group_id} -->", 1)[1] \
                 .split(f"<!-- /FRAGMENT:F:{group_id} -->", 1)[0]
    nfr_block = text.split(f"<!-- FRAGMENT:NFR:{group_id} -->", 1)[1] \
                    .split(f"<!-- /FRAGMENT:NFR:{group_id} -->", 1)[0]
    f_rows = sum(1 for ln in f_block.splitlines() if ROW_RE.match(ln))
    nfr_rows = sum(1 for ln in nfr_block.splitlines() if ROW_RE.match(ln))
    if f_rows == 0 and "3.2.[FC-" not in f_block:
        out({"ok": False, "error": "fragment_empty", "group_id": group_id})
        return 3  # 结构性空片段：decision 计数可虚报，此关兜底
    if nfr_rows == 0 and "NFR-EMPTY" not in nfr_block:
        out({"ok": False, "error": "nfr_block_empty_without_marker",
             "hint": "NFR 块空时须写 <!-- NFR-EMPTY: {TYPE} 类无源 --> 说明行"})
        return 3
    out({"ok": True, "group_id": group_id, "f_rows": f_rows, "nfr_rows": nfr_rows,
         "bytes": len(text.encode("utf-8"))})
    return 0


def check_params(params_file: Path) -> int:
    if not params_file.is_file():
        out({"ok": False, "error": "params_file_not_found",
             "path": str(params_file)})
        return 4
    try:
        p = json.loads(params_file.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        out({"ok": False, "error": "params_invalid_json", "detail": str(exc)})
        return 4
    missing = [f for f in PARAMS_FIELDS if f not in p]
    if not isinstance(p.get("fc_list"), list) or not p["fc_list"]:
        missing.append("fc_list(non-empty list)")
    if not isinstance(p.get("srs_sections"), list) or not p["srs_sections"]:
        missing.append("srs_sections(non-empty list)")
    if missing:
        out({"ok": False, "error": "params_missing_fields", "missing": missing})
        return 4
    out({"ok": True, "group_id": p["group_id"], "fc_list": len(p["fc_list"]),
         "srs_sections": len(p["srs_sections"])})
    return 0


def check_leak(prd_file: Path, out_report: Path | None) -> int:
    """L3 层级泄漏校验：REQ-F 行（temp/正式 ID 皆可）描述列命中 leak_patterns。"""
    if not prd_file.is_file():
        out({"ok": False, "error": "prd_file_not_found", "path": str(prd_file)})
        return 5
    if not BOUNDARY_RULES.is_file():
        out({"ok": False, "error": "boundary_rules_not_found",
             "path": str(BOUNDARY_RULES),
             "hint": "规则文件随 skill 分发；其它项目使用前需按机制画像适配"})
        return 5
    try:
        rules = json.loads(BOUNDARY_RULES.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        out({"ok": False, "error": "boundary_rules_invalid_json", "detail": str(exc)})
        return 5
    pats = [re.compile(p) for p in rules["leak_patterns"]["patterns"]]

    findings = []
    for ln_no, line in enumerate(
            prd_file.read_text(encoding="utf-8").splitlines(), start=1):
        if not ROW_RE.match(line) or "-F-" not in line[:24]:
            continue  # 只查 F 类行
        cells = line.split("|")
        if len(cells) <= DESC_COL_INDEX:
            continue
        desc = cells[DESC_COL_INDEX]
        hits = sorted({p.pattern for p in pats if p.search(desc)})
        if hits:
            findings.append({"line": ln_no, "req_id": cells[1].strip()[:24],
                             "desc": desc.strip()[:60], "hit_patterns": hits})

    report = {"file": str(prd_file), "rows_scanned_kind": "REQ-F",
              "candidates": findings, "candidate_total": len(findings),
              "note": "报告型检查：候选由 controller 逐条复核改写（描述列→产品语义/"
                      "移验收准则列），修正后复跑应归零"}
    if out_report:
        out_report.parent.mkdir(parents=True, exist_ok=True)
        out_report.write_text(json.dumps(report, ensure_ascii=False, indent=1),
                              encoding="utf-8")
    out({"ok": True, "candidate_total": len(findings),
         "report": str(out_report) if out_report else None})
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="swr-srs-to-prd worker collect checks")
    ap.add_argument("--check", required=True,
                    choices=("watchdog", "decision", "fragment", "params", "leak"))
    ap.add_argument("--group-id")
    ap.add_argument("--spawn-dir", type=Path)
    ap.add_argument("--params-file", type=Path)
    ap.add_argument("--prd-file", type=Path, help="leak 检查的 PRD 成品/中间态文件")
    ap.add_argument("--out-report", type=Path, help="leak 明细报告落盘路径")
    ap.add_argument("--timeout", type=int, default=1800,
                    help="watchdog 时限（秒），缺省 1800")
    args = ap.parse_args()

    if args.check == "params":
        if not args.params_file:
            out({"ok": False, "error": "--params-file required"})
            return 2
        return check_params(args.params_file)

    if args.check == "leak":
        if not args.prd_file:
            out({"ok": False, "error": "--prd-file required"})
            return 2
        return check_leak(args.prd_file, args.out_report)

    if not (args.group_id and args.spawn_dir):
        out({"ok": False, "error": "--group-id and --spawn-dir required"})
        return 2
    if args.check == "watchdog":
        return check_watchdog(args.spawn_dir, args.group_id, args.timeout)
    if args.check == "decision":
        return check_decision(args.spawn_dir, args.group_id)
    return check_fragment(args.spawn_dir, args.group_id)


if __name__ == "__main__":
    sys.exit(main())
