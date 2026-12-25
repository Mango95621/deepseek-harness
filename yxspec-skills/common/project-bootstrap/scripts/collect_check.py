#!/usr/bin/env python3
"""code-to-srs worker 收口校验（mailbox 双关 + watchdog）。

对齐 yxspec swe-coding-plan 的 collect_check 语义，controller 在滑窗收口时逐组调用：

  collect_check.py --check watchdog --group-id G03 --spawn-dir .spawn [--timeout 1800]
      rc=0 在时限内 | rc=1 超时（强制 failed 释放 in_flight）
  collect_check.py --check decision --group-id G03 --spawn-dir .spawn
      rc=0 通过（stdout 一行 JSON 摘要） | rc=1 decision 未落盘 | rc=2 schema 不合
  collect_check.py --check fragment --group-id G03 --spawn-dir .spawn
      rc=0 通过（含 FUN/IF 两分节标记） | rc=1 片段缺失 | rc=3 分节标记不全
  collect_check.py --check params --params-file .spawn/G03.params.json
      rc=0 通过 | rc=4 必填字段缺失（stdout 列出缺失项）
  collect_check.py --check boundary --swrs-file doc/srs/sw-srs.md \
      [--scope business] [--out-report .spawn/boundary_report.json]
      rc=0 正常输出分类报告（A~E drop/to_tbd 候选 + F merge_hint + KEEP 计数）；
      规则单点权威 references/boundary_rules.json（报告型检查，不阻断，merge 后复跑候选应归零）

stdout 恒为一行 JSON（供 controller 机械消费）；人读诊断走 stderr。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

DECISION_FIELDS = ("group_id", "status", "fun_count", "if_count", "fragment_file")
PARAMS_FIELDS = ("group_id", "group_name", "spec_id", "fun_section", "if_section",
                 "temp_id_prefix")
BOUNDARY_RULES = Path(__file__).resolve().parent.parent / "references" / "boundary_rules.json"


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
         "fun_count": dec.get("fun_count", 0), "if_count": dec.get("if_count", 0),
         "tbd_count": len(dec.get("tbd") or [])})
    return 0


def check_fragment(spawn_dir: Path, group_id: str) -> int:
    ff = spawn_dir / f"{group_id}.fragment.md"
    if not ff.is_file():
        out({"ok": False, "error": "fragment_missing", "group_id": group_id})
        return 1
    text = ff.read_text(encoding="utf-8")
    need = (f"<!-- FRAGMENT:FUN:{group_id} -->", f"<!-- /FRAGMENT:FUN:{group_id} -->",
            f"<!-- FRAGMENT:IF:{group_id} -->", f"<!-- /FRAGMENT:IF:{group_id} -->")
    missing = [m for m in need if m not in text]
    if missing:
        out({"ok": False, "error": "fragment_markers_incomplete", "missing": missing})
        return 3
    fun_block = text.split(f"<!-- FRAGMENT:FUN:{group_id} -->", 1)[1] \
                   .split(f"<!-- /FRAGMENT:FUN:{group_id} -->", 1)[0]
    if_block = text.split(f"<!-- FRAGMENT:IF:{group_id} -->", 1)[1] \
                  .split(f"<!-- /FRAGMENT:IF:{group_id} -->", 1)[0]
    fun_n = fun_block.count("#### ")
    if_n = if_block.count("#### ")
    if fun_n == 0 and if_n == 0:
        out({"ok": False, "error": "fragment_empty", "group_id": group_id})
        return 3  # 结构性空片段：decision 计数可虚报，此关兜底
    out({"ok": True, "group_id": group_id, "fun_headings": fun_n,
         "if_headings": if_n, "bytes": len(text.encode("utf-8"))})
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
    if not isinstance(p.get("processes"), list) or not p["processes"]:
        missing.append("processes(non-empty list)")
    if missing:
        out({"ok": False, "error": "params_missing_fields", "missing": missing})
        return 4
    mods = sum(len(proc.get("modules", [])) for proc in p["processes"])
    out({"ok": True, "group_id": p["group_id"], "processes": len(p["processes"]),
         "modules": mods})
    return 0


def check_boundary(swrs_file: Path, scope: str, out_report: Path | None) -> int:
    """L3 边界校验：按 boundary_rules.json 对成品分类出 drop/to_tbd/merge_hint 候选。

    judge_order 实现（编号与 boundary_rules.json 一致）：
      1 模块 ∈ keep_whitelist → KEEP（最高优先，电源控制类豁免）
      2 模块 ∈ A.modules → drop(A)
      3 标题命中 A.title_patterns → drop(A)（patterns 措辞保持特定性，
        见 boundary_rules.json title_patterns_guard，防误裁业务条目）
      4/5/6 模块 ∈ B/C/D.modules → drop
      7 标题命中 E.title_patterns → to_tbd(E)
      8 IF 按模块聚合 > F.merge_threshold → merge_hint(F)
      9 其余 → KEEP
    """
    if not swrs_file.is_file():
        out({"ok": False, "error": "swrs_file_not_found", "path": str(swrs_file)})
        return 5
    if not BOUNDARY_RULES.is_file():
        out({"ok": False, "error": "boundary_rules_not_found", "path": str(BOUNDARY_RULES),
             "hint": "规则文件随 skill 分发；其它项目使用前需按机制画像适配"})
        return 5
    try:
        rules = json.loads(BOUNDARY_RULES.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        out({"ok": False, "error": "boundary_rules_invalid_json", "detail": str(exc)})
        return 5
    if scope not in rules["scopes"]:
        out({"ok": False, "error": "unknown_scope", "scope": scope})
        return 5
    active = set(rules["scopes"][scope]["apply_classes"])

    text = swrs_file.read_text(encoding="utf-8")
    sections = list(re.finditer(r"^## (4|5)\.(\d+) (.+)$", text, re.M))
    a = rules["classes"]["A_platform_mechanism"]
    mods_a = set(a["modules"])
    pats_a = [re.escape(p) for p in a["title_patterns"]]
    pat_e = [re.escape(p) for p in rules["classes"]["E_skeleton_stub"]["title_patterns"]]
    thr_f = rules["classes"]["F_internal_iface_detail"]["merge_threshold"]
    keep_wl = set(rules["keep_whitelist"])
    mod_sets = {
        "B_internal_middleware": set(rules["classes"]["B_internal_middleware"]["modules"]),
        "C_fs_log_facility": set(rules["classes"]["C_fs_log_facility"]["modules"]),
        "D_test_debug": set(rules["classes"]["D_test_debug"]["modules"]),
    }

    verdicts, if_by_mod = [], {}
    for em in re.finditer(r"^#### (\S+-SWR-(FUN|IF)-\d{4})：(.+)$", text, re.M):
        eid, cat, title = em.group(1), em.group(2), em.group(3).strip()
        seg = text[em.end(): em.end() + 4500].split("\n#### ")[0]
        tm = re.search(r"- \*\*实现追溯\*\*: (.+)", seg)
        mod = ""
        mm = re.search(r"MODULE_ID_\w+", tm.group(1)) if tm else None
        if mm:
            mod = mm.group(0)
        cls = "KEEP"
        if "A" in active and mod in keep_wl:
            cls = "KEEP"  # 规则 1：白名单优先（任何后续规则不再触发）
        elif "A" in active and mod in mods_a:
            cls = "A_platform_mechanism/drop"  # 规则 2
        elif "A" in active and any(re.search(p, title) for p in pats_a):
            cls = "A_platform_mechanism/drop"  # 规则 3
        else:
            for k, ms in mod_sets.items():
                if k[0] in active and mod in ms:
                    cls = f"{k}/drop"  # 规则 4/5/6
                    break
        if cls == "KEEP" and "E" in active and any(re.search(p, title) for p in pat_e):
            cls = "E_skeleton_stub/to_tbd"  # 规则 7
        if cat == "IF":
            if_by_mod.setdefault(mod or "(无模块)", []).append(eid)
        verdicts.append({"id": eid, "cat": cat, "title": title[:48], "mod": mod,
                         "class": cls})

    # 规则 8：F 密度提示（同模块 IF 超阈值且非 keep_whitelist——同构性由人工复核判定）
    f_hints = [{"mod": m, "if_count": len(ids), "ids": ids}
               for m, ids in if_by_mod.items()
               if len(ids) > thr_f and m not in keep_wl] if "F" in active else []

    cnt: dict = {}
    for v in verdicts:
        cnt[v["class"]] = cnt.get(v["class"], 0) + 1
    drops = sum(n for k, n in cnt.items() if k.endswith("/drop"))
    tbd = sum(n for k, n in cnt.items() if k.endswith("/to_tbd"))
    keeps = cnt.get("KEEP", 0)
    report = {"scope": scope, "total": len(verdicts), "counts": cnt,
              "drop_total": drops, "to_tbd_total": tbd, "keep_total": keeps,
              "merge_hints": f_hints,
              "detail_drop_or_tbd": [v for v in verdicts if v["class"] != "KEEP"]}
    if out_report:
        out_report.write_text(json.dumps(report, ensure_ascii=False, indent=1),
                              encoding="utf-8")
    out({"ok": True, "scope": scope, "total": len(verdicts), "drop_total": drops,
         "to_tbd_total": tbd, "keep_total": keeps, "merge_hint_mods": len(f_hints),
         "report": str(out_report) if out_report else None})
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="code-to-srs worker collect checks")
    ap.add_argument("--check", required=True,
                    choices=("watchdog", "decision", "fragment", "params", "boundary"))
    ap.add_argument("--group-id")
    ap.add_argument("--spawn-dir", type=Path)
    ap.add_argument("--params-file", type=Path)
    ap.add_argument("--swrs-file", type=Path, help="boundary 检查的 SRS 成品/片段文件")
    ap.add_argument("--scope", default="business",
                    choices=("business", "business+platform", "full"))
    ap.add_argument("--out-report", type=Path, help="boundary 明细报告落盘路径")
    ap.add_argument("--timeout", type=int, default=1800,
                    help="watchdog 时限（秒），缺省 1800")
    args = ap.parse_args()

    if args.check == "params":
        if not args.params_file:
            out({"ok": False, "error": "--params-file required"})
            return 2
        return check_params(args.params_file)

    if args.check == "boundary":
        if not args.swrs_file:
            out({"ok": False, "error": "--swrs-file required"})
            return 2
        return check_boundary(args.swrs_file, args.scope, args.out_report)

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
