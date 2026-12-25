#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cross_track_gate.py —— SWE.1 双轨归属终验（V2.19，仅 stdlib，只读）。

对两轨 SRS（mcu / mpu）做跨轨一致性检查，固化 v1 手工修正中发现的缺陷类别：
  X1 [FAIL] 越侧标记缺裁决指向：标题含「[跨轨归属 X 轨承载，本轨无需实现]」的 SWR，
      约束条件须含「【跨轨裁决】本条职责归X轨 SW-SRS-…-x-SWR-<ID>」；<ID> 必须在 X 轨 SRS 存在，
      且 X 轨该条未被标记为越侧（裁决 owner 自身不得也是越侧）。
  X2 [FAIL] 标记轨别与裁决指向轨别失配（标题写 X 轨、指向写 Y 轨；或自指本轨）。
  X3 [FAIL] 「无需实现]」标记格式不识别（既非跨轨 / 项目级商业指标 / PRD 不符）。
  X4 [INFO] 项目级商业指标 / PRD 不符标记计数（无 owner 要求，仅统计）。
  W1 [WARN] 双轨共同认领：同一 PRD-ID 被两轨「未标记」SWR 同时追溯，需人工确认是否为
      「双轨分工」（两侧各写本侧段，约束条件写明分工）。
  W2 [WARN] 裁决指向写「待对侧派生」：对侧尚未派生，补齐后复跑。

用法：
  python3 cross_track_gate.py --srs-mcu <sw-srs-…-mcu.md> --srs-mpu <sw-srs-…-mpu.md> [--out <json>]
rc=0 无 FAIL；rc=1 存在 FAIL。stdout 为 JSON（stats / fail / warn）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HEAD_RE = re.compile(r"^#### SW-SRS-\S*?-(mcu|mpu)-(SWR-(?:FUN|IF)-\d{4})：(.*)$")
REQ_RE = re.compile(r"REQ-[A-Z]-\d+")
OWNER_RE = re.compile(r"【跨轨裁决】本条职责归(MCU|MPU)轨 SW-SRS-\S*?-(mcu|mpu)-(SWR-(?:FUN|IF)-\d{4})")
TITLE_CROSS_RE = re.compile(r"\[跨轨归属 (MCU|MPU) 轨承载，本轨无需实现\]")
NOT_IMPL = "无需实现]"
MARK_COMMERCIAL = "项目级商业指标"
MARK_PRDMIS = "PRD描述与实际需求不符"
PENDING = "待对侧派生"


def parse_srs(path: Path) -> dict:
    lines = path.read_text(encoding="utf-8").split("\n")
    out: dict = {}
    i = 0
    while i < len(lines):
        m = HEAD_RE.match(lines[i])
        if not m:
            i += 1
            continue
        sid, title = m.group(2), m.group(3)
        j = i + 1
        while j < len(lines) and not lines[j].startswith("#### ") and not lines[j].startswith("## "):
            j += 1
        block = lines[i:j]
        cons = next((x for x in block if x.startswith("- **约束条件**:")), "")
        trace = next((x for x in block if x.startswith("- **上层追溯**:")), "")
        out[sid] = {"title": title, "constraint": cons, "reqs": sorted(set(REQ_RE.findall(trace)))}
        i = j
    return out


def check(srs: dict) -> dict:
    fail: list = []
    warn: list = []
    stats = {t: {"swr": len(d), "marked": 0, "cross": 0, "commercial": 0, "prd_mismatch": 0}
             for t, d in srs.items()}

    for t, d in srs.items():
        for sid, e in d.items():
            if NOT_IMPL not in e["title"]:
                continue
            stats[t]["marked"] += 1
            if MARK_COMMERCIAL in e["title"]:
                stats[t]["commercial"] += 1
                continue
            if MARK_PRDMIS in e["title"]:
                stats[t]["prd_mismatch"] += 1
                continue
            mt = TITLE_CROSS_RE.search(e["title"])
            if not mt:
                fail.append({"rule": "X3", "track": t, "swr": sid,
                             "detail": "「无需实现]」标记无法识别（须为跨轨 / 项目级商业指标 / PRD 不符之一）"})
                continue
            stats[t]["cross"] += 1
            owner_track = mt.group(1).lower()
            if owner_track == t:
                fail.append({"rule": "X2", "track": t, "swr": sid, "detail": "跨轨标记指向本轨自身"})
                continue
            mc = OWNER_RE.search(e["constraint"])
            if not mc:
                if PENDING in e["constraint"]:
                    warn.append({"rule": "W2", "track": t, "swr": sid,
                                 "detail": f"裁决指向待对侧（{owner_track}）派生"})
                else:
                    fail.append({"rule": "X1", "track": t, "swr": sid,
                                 "detail": "缺【跨轨裁决】指向（应为「本条职责归X轨 SW-SRS-…-x-SWR-<ID>」）"})
                continue
            label, ref_track, ref_id = mc.group(1).lower(), mc.group(2), mc.group(3)
            if label != owner_track or ref_track != owner_track:
                fail.append({"rule": "X2", "track": t, "swr": sid,
                             "detail": f"标题标记归{owner_track}轨，但约束条件指向{label}/{ref_track}轨"})
                continue
            owner = srs.get(owner_track, {}).get(ref_id)
            if owner is None:
                fail.append({"rule": "X1", "track": t, "swr": sid,
                             "detail": f"裁决指向 {owner_track}轨 {ref_id} 在对侧 SRS 中不存在"})
            elif NOT_IMPL in owner["title"]:
                fail.append({"rule": "X1", "track": t, "swr": sid,
                             "detail": f"裁决指向 {owner_track}轨 {ref_id} 本身被标记为越侧（owner 不得也是越侧）"})

    claims: dict = {}
    for t, d in srs.items():
        for sid, e in d.items():
            if NOT_IMPL in e["title"]:
                continue
            for r in e["reqs"]:
                claims.setdefault(r, {}).setdefault(t, []).append(sid)
    dups = {r: v for r, v in claims.items() if len(v) >= 2}
    dup_reqs = [{"req": r, "claims": {t: sorted(ids)[:8] for t, ids in dups[r].items()}} for r in sorted(dups)]
    if dups:
        warn.append({"rule": "W1", "dup_req_count": len(dups),
                     "detail": f"两轨未标记 SWR 同时追溯同一 PRD-ID（共 {len(dups)} 个），逐条明细见 dup_reqs；"
                               "请确认为双轨分工（约束条件写明「双轨分工」）或补越侧标记"})

    return {"ok": not fail, "stats": stats, "dup_req_count": len(dups), "fail": fail, "warn": warn,
            "dup_reqs": dup_reqs}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="cross_track_gate", description=__doc__)
    ap.add_argument("--srs-mcu", required=True)
    ap.add_argument("--srs-mpu", required=True)
    ap.add_argument("--out", default=None)
    a = ap.parse_args(argv)
    srs = {"mcu": parse_srs(Path(a.srs_mcu)), "mpu": parse_srs(Path(a.srs_mpu))}
    res = check(srs)
    text = json.dumps(res, ensure_ascii=False, indent=2)
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(text, encoding="utf-8")
    print(text)
    if res["fail"]:
        print(f"[cross-track] FAIL {len(res['fail'])} 项（详见 fail 列表）", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
