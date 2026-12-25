#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""arch_consistency_gate.py —— SWE.2 双轨一致性门禁（V2.19，仅 stdlib，只读）。

把 v1 手工修正时逐项核对的规则固化为可执行门禁（任一 FAIL → rc=1，阻塞收口）：
  C1 SRS「无需实现]」标记 ⇔ 映射 skipped（标题标记的 SWR 必须跳过，跳过的必须有标题标记）
  C2 skipped ⇒ primary=null 且不出现在任何模块 primary_swrs
  C3 未跳过 SWR 必有 primary；契约 primary_swrs 与映射 primary 集合一致；swr_count == len
  C4 sw-arch-modules.json：模块集合 == 契约；swrs_primary == 展示规则(契约 primary)
     （≤10 全列，>10 列前 5 条）；module_count 一致
  C5 模块职责：映射 module_catalog.duty == 契约 duty == 架构文档模块表「职责」列
  C6 架构文档：模块表「父需求 ID」== 契约；「已实现」== 契约 primary 中 impl_status==existing 的条数，
     「待执行」== 其余（partial + new，与 gen_sw_arch.aggregate_impl_load 同口径）；>10 条模块的 §6 明细标题计数与条目一致；
     §9 追溯矩阵每条 SWR 的 MOD 列 == primary（skipped → None）
  C7 契约 freeze.confirmed == True（本门禁不改冻结，仅判定）

用法：
  python3 arch_consistency_gate.py --track mpu \
      --ex project/inputs/extracted/swe-arch/mpu \
      --srs project/specs/sw-srs/mpu/sw-srs-<spec_id>-mpu.md \
      --arch project/specs/sw-arch/mpu/sw-arch-<spec_id>-mpu.md [--out <json>]
rc=0 全部通过；rc=1 存在 FAIL（stdout 为 JSON）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SRS_HEAD_RE = re.compile(r"^#### SW-SRS-\S*?-(mcu|mpu)-(SWR-(?:FUN|IF)-\d{4})：(.*)$")
ARCH_MOD_ROW_RE = re.compile(r"^\| MOD-\d{3} \|")
ARCH_DETAIL_RE = re.compile(r"^#### (MOD-\d{3}) .+ 父需求明细（(\d+) 条）$")
ARCH_DETAIL_ITEM_RE = re.compile(r"^  - (SWR-(?:FUN|IF)-\d{4}):")
ARCH_TRACE_RE = re.compile(r"^\| (SWR-(?:FUN|IF)-\d{4}) \| (MOD-\d{3}|None) \|")
NOT_IMPL = "无需实现]"


def display_list(p: list) -> list:
    return p if len(p) <= 10 else p[:5]


def display_cell(p: list) -> str:
    if not p:
        return "-"
    if len(p) <= 10:
        return ", ".join(p)
    return ", ".join(p[:5]) + " ...(共 %d 条)" % len(p)


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def parse_srs_marks(path: Path) -> set:
    marked = set()
    for line in path.read_text(encoding="utf-8").split("\n"):
        m = SRS_HEAD_RE.match(line)
        if m and NOT_IMPL in m.group(3):
            marked.add(m.group(2))
    return marked


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="arch_consistency_gate", description=__doc__)
    ap.add_argument("--track", required=True, choices=["mcu", "mpu"])
    ap.add_argument("--ex", required=True, help="inputs/extracted/swe-arch/<track>")
    ap.add_argument("--srs", required=True, help="sw-srs-<spec_id>-<track>.md")
    ap.add_argument("--arch", required=True, help="sw-arch-<spec_id>-<track>.md")
    ap.add_argument("--out", default=None)
    a = ap.parse_args(argv)

    ex = Path(a.ex)
    mapping = load_json(ex / "mod-swr-mapping.json")
    contract = load_json(ex / "sw-arch-if-contract.json")
    amods = load_json(ex / "sw-arch-modules.json")
    arch = Path(a.arch).read_text(encoding="utf-8").split("\n")
    fail: list = []
    checks: dict = {}

    mods = mapping["modules"]
    cmods = {m["module_id"]: m for m in contract["modules"]}
    cprim = {mid: list(m.get("primary_swrs") or []) for mid, m in cmods.items()}

    # C1 标记 ⇔ skipped
    marked = parse_srs_marks(Path(a.srs))
    skipped = {k for k, v in mods.items() if v.get("skipped")}
    for sid in sorted(marked - skipped):
        fail.append({"rule": "C1", "swr": sid, "detail": "SRS 标记无需实现，但映射未 skipped"})
    for sid in sorted(skipped - marked):
        fail.append({"rule": "C1", "swr": sid, "detail": "映射 skipped，但 SRS 标题无「无需实现]」标记"})
    checks["C1_marks_eq_skipped"] = len(marked & skipped)

    # C2 skipped ⇒ primary None 且不在契约
    all_contract_swrs = {s for p in cprim.values() for s in p}
    for sid in sorted(skipped):
        if mods[sid].get("primary") is not None:
            fail.append({"rule": "C2", "swr": sid, "detail": "skipped 但 primary 非空"})
        if sid in all_contract_swrs:
            fail.append({"rule": "C2", "swr": sid, "detail": "skipped 的 SWR 仍出现在契约 primary_swrs"})
    checks["C2_skipped_clean"] = len(skipped)

    # C3 未跳过必有 primary；契约 == 映射；swr_count
    for sid, e in mods.items():
        if not e.get("skipped") and not e.get("primary"):
            fail.append({"rule": "C3", "swr": sid, "detail": "未跳过 SWR 缺 primary"})
    pmap: dict = {}
    for sid, e in mods.items():
        if e.get("primary") and not e.get("skipped"):
            pmap.setdefault(e["primary"], set()).add(sid)
    for mid, m in cmods.items():
        if set(cprim[mid]) != pmap.get(mid, set()):
            fail.append({"rule": "C3", "module": mid, "detail": "契约 primary_swrs 与映射 primary 不一致"})
        if m.get("swr_count") != len(cprim[mid]):
            fail.append({"rule": "C3", "module": mid, "detail": f"swr_count={m.get('swr_count')} != {len(cprim[mid])}"})
    checks["C3_contract_eq_mapping_modules"] = len(cmods)

    # C4 sw-arch-modules
    amod = {m["module_id"]: m for m in amods["modules"]}
    if set(amod) != set(cmods):
        fail.append({"rule": "C4", "detail": f"模块集合不一致 sw-arch-modules-only={sorted(set(amod)-set(cmods))} contract-only={sorted(set(cmods)-set(amod))}"})
    if amods.get("module_count") != len(amods["modules"]):
        fail.append({"rule": "C4", "detail": "sw-arch-modules module_count 与 modules 长度不一致"})
    for mid, m in amod.items():
        if mid not in cprim:
            continue
        have = [x["id"] for x in m.get("swrs_primary", [])]
        if have != display_list(cprim[mid]):
            fail.append({"rule": "C4", "module": mid,
                         "detail": f"swrs_primary={len(have)} 条 != 展示规则结果 {len(display_list(cprim[mid]))} 条"})
    checks["C4_modules_display_rule"] = len(amod)

    # C5 职责三方一致
    for mid, c in cmods.items():
        cat = (mapping.get("module_catalog") or {}).get(mid, {})
        if cat.get("duty") is not None and cat.get("duty") != c.get("duty"):
            fail.append({"rule": "C5", "module": mid, "detail": "映射 module_catalog.duty != 契约 duty"})
    checks["C5_duty_triplet"] = len(cmods)

    # C6 架构文档
    existing_set = {s for s, e in mods.items() if e.get("impl_status", "new") == "existing"}
    rows: dict = {}
    for line in arch:
        if ARCH_MOD_ROW_RE.match(line) and line.count("|") == 10:
            cells = [c.strip() for c in line.split("|")]
            rows[cells[1]] = cells
    for mid, c in cmods.items():
        row = rows.get(mid)
        if row is None:
            fail.append({"rule": "C6", "module": mid, "detail": "架构模块表缺行"})
            continue
        if row[5] != display_cell(cprim[mid]):
            fail.append({"rule": "C6", "module": mid, "detail": "模块表「父需求 ID」与展示规则不一致"})
        n_exist = sum(1 for s in cprim[mid] if s in existing_set)
        if row[6] != str(n_exist):
            fail.append({"rule": "C6", "module": mid, "detail": f"模块表「已实现」={row[6]} != existing {n_exist}"})
        if row[7] != str(len(cprim[mid]) - n_exist):
            fail.append({"rule": "C6", "module": mid,
                         "detail": f"模块表「待执行」={row[7]} != partial+new {len(cprim[mid]) - n_exist}"})
        if row[8] != c.get("duty"):
            fail.append({"rule": "C6", "module": mid, "detail": "模块表「职责」与契约 duty 不一致"})
    checks["C6_arch_module_rows"] = len(rows)

    cur = None
    detail_mids: set = set()

    def flush(state):
        if state is None:
            return
        detail_mids.add(state["mid"])
        p = cprim.get(state["mid"], [])
        if state["n"] != len(p) or set(state["ids"]) != set(p):
            fail.append({"rule": "C6", "module": state["mid"],
                         "detail": f"§6 明细标题 {state['n']} 条 / 条目 {len(state['ids'])} 条 与契约 {len(p)} 条不一致"})

    for line in arch:
        m = ARCH_DETAIL_RE.match(line)
        if m:
            flush(cur)
            cur = {"mid": m.group(1), "n": int(m.group(2)), "ids": []}
            continue
        if cur is not None:
            bm = ARCH_DETAIL_ITEM_RE.match(line)
            if bm:
                cur["ids"].append(bm.group(1))
            elif line.startswith("#") or line.startswith("---"):
                flush(cur)
                cur = None
    flush(cur)
    for mid, p in cprim.items():
        if len(p) > 10 and mid not in detail_mids:
            fail.append({"rule": "C6", "module": mid,
                         "detail": f"父需求 {len(p)} 条（>10）缺 §6 明细章节"})
    checks["C6_detail_sections"] = len(detail_mids)

    trace: dict = {}
    for line in arch:
        tm = ARCH_TRACE_RE.match(line)
        if tm:
            trace.setdefault(tm.group(1), []).append(tm.group(2))
    for sid, e in mods.items():
        expect = "None" if e.get("skipped") else (e.get("primary") or "None")
        got = trace.get(sid)
        if not got:
            fail.append({"rule": "C6", "swr": sid, "detail": "§9 追溯矩阵缺行"})
        elif got[0] != expect:
            fail.append({"rule": "C6", "swr": sid, "detail": f"§9 MOD 列={got[0]} != 期望 {expect}"})
    checks["C6_trace_rows"] = len(trace)

    # C7 冻结标记
    fz = contract.get("freeze") or {}
    if fz.get("confirmed") is not True:
        fail.append({"rule": "C7", "detail": "契约 freeze.confirmed != True"})
    if not contract.get("cross_module_contract"):
        fail.append({"rule": "C7", "detail": "契约 cross_module_contract 缺失"})

    result = {"ok": not fail, "track": a.track, "checks": checks, "fail": fail}
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(text, encoding="utf-8")
    print(text)
    if fail:
        print(f"[arch-consistency:{a.track}] FAIL {len(fail)} 项", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
