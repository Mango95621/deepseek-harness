#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""spawn-it-workers 批次队列生成（旧单体 Step 3 队列语义 + Step 5 排序/独占槽规则收编）。

plan 子命令：解析已确认分组提案 → L1→L2→L3 排序（下层先跑，避免上层依赖未知失败）→
接口数 ≥ solo_interface_min 的分组独占槽位（batch_size 内单独成批）→ 逐批 ≤ batch_size 分组 →
落 task_sw_it.json（幂等 carry：已有行保留 status/test_count/it_start/it_done_at/duration，
done 分组重入不重置——续传语义，旧文 Step 3 断点续传收编为队列幂等）。
meta 块从 .it-sandbox-meta.json 逐字带上（含 pick_log → cherry_pick_log）。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS；1 = FAIL（提案缺失 / 零分组 / brief 缺失）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_ROW_RE = re.compile(r"^\|(.+)\|\s*$")
_ID_RE = re.compile(r"^(L[123])-(\d+)$")


def _parse_proposal(path: Path) -> tuple[list[dict], list[str]]:
    issues: list[str] = []
    groups: list[dict] = []
    if not path.exists():
        return groups, [f"分组提案缺失: {path}（先完成 grouping 步并确认）"]
    for line in path.read_text(encoding="utf-8").splitlines():
        m = _ROW_RE.match(line)
        if not m:
            continue
        cells = [c.strip() for c in m.group(1).split("|")]
        if not cells or not _ID_RE.match(cells[0]):
            continue
        groups.append({
            "group_id": cells[0], "level": cells[1], "group_name": cells[2],
            "participating_modules": [x.strip() for x in cells[3].split(",") if x.strip()],
            "covered_interfaces": [x.strip() for x in cells[4].split(",") if x.strip()],
            "reason": cells[5] if len(cells) > 5 else "",
        })
    if not groups:
        issues.append("提案表零分组行")
    return groups, issues


def _batches(groups: list[dict], levels: list[str], batch_size: int, solo_min: int) -> list[list[str]]:
    """L1→L2→L3 排序 + 独占槽位（接口数 ≥ solo_min 单独成批）+ 逐批 ≤ batch_size。"""
    ordered: list[dict] = []
    for lv in levels:
        ordered.extend([g for g in groups if g["level"] == lv])
    solo_ids = {g["group_id"] for g in ordered if len(g["covered_interfaces"]) >= solo_min}
    batches: list[list[str]] = []
    current: list[str] = []
    for g in ordered:
        if g["group_id"] in solo_ids:      # 独占分组单独成批（保持层级序位置）
            if current:
                batches.append(current)
                current = []
            batches.append([g["group_id"]])
        else:
            current.append(g["group_id"])
            if len(current) >= batch_size:
                batches.append(current)
                current = []
    if current:
        batches.append(current)
    return batches


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-integration-verify 批次队列生成（旧 Step 3/5）")
    ap.add_argument("cmd", choices=["plan"], help="子命令（当前仅 plan）")
    ap.add_argument("--proposal", required=True, help="it-grouping-proposal.md 路径")
    ap.add_argument("--meta-json", required=True, help=".it-sandbox-meta.json 路径")
    ap.add_argument("--brief-dir", required=True, help="brief 所在目录")
    ap.add_argument("--brief-prefix", required=True, help="brief 文件名前缀")
    ap.add_argument("--out", required=True, help="task_sw_it.json 输出路径")
    ap.add_argument("--levels", required=True, help="层级序，逗号分隔（L1,L2,L3）")
    ap.add_argument("--batch-size", type=int, required=True, help="每批分组数上限")
    ap.add_argument("--solo-interface-min", type=int, required=True, help="独占槽位接口数下限")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    issues: list[str] = []
    groups, issues = _parse_proposal(Path(args.proposal))
    levels = [lv.strip() for lv in args.levels.split(",") if lv.strip()]

    brief_dir = Path(args.brief_dir)
    for g in groups:
        if not (brief_dir / f"{args.brief_prefix}-{g['group_id']}.md").exists():
            issues.append(f"分组 {g['group_id']} 的 brief 缺失（先完成 brief-pack 步）")

    batches = _batches(groups, levels, args.batch_size, args.solo_interface_min)

    # 幂等 carry：已有队列行保留执行状态（续传语义）
    out = Path(args.out)
    prev: dict = {}
    if out.exists():
        try:
            prev = json.loads(out.read_text(encoding="utf-8"))
        except ValueError:
            issues.append(f"既有队列解析失败（将整档重建）: {out}")
    prev_rows = {r.get("group_id"): r for r in (prev.get("groups") or []) if isinstance(r, dict)}

    meta: dict = {}
    meta_p = Path(args.meta_json)
    if meta_p.exists():
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
        except ValueError as e:
            issues.append(f"沙盒元信息解析失败: {e}")
    else:
        issues.append(f"沙盒元信息缺失: {meta_p}（先完成 sandbox-prepare 步）")

    rows: list[dict] = []
    for g in groups:
        old = prev_rows.get(g["group_id"], {})
        rows.append({
            "group_id": g["group_id"], "group_name": g["group_name"], "level": g["level"],
            "participating_modules": g["participating_modules"],
            "covered_interfaces": g["covered_interfaces"],
            "status": old.get("status", "pending"),
            "test_count": old.get("test_count", 0),
            "it_start": old.get("it_start", ""),
            "it_done_at": old.get("it_done_at", ""),
            "duration": old.get("duration", ""),
            "self_check": old.get("self_check", ""),
            "notes": old.get("notes", ""),
        })
    carried = sum(1 for r in rows if r["group_id"] in prev_rows)

    queue = {
        "meta": {
            "source_branch": meta.get("source_branch", ""),
            "sandbox_commit": meta.get("sandbox_commit", ""),
            "pending_source_branches": [],
        },
        "cherry_pick_log": [
            {"commit": e.get("commit", ""), "module": "", "strategy": e.get("strategy", ""),
             "pick_time": "", "subject": e.get("subject", "")}
            for e in (meta.get("pick_log") or [])],
        "batches": batches,
        "groups": rows,
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(queue, ensure_ascii=False, indent=2), encoding="utf-8")

    stats = {"queue": str(out), "group_total": len(rows), "batch_total": len(batches),
             "solo_groups": sum(1 for b in batches if len(b) == 1),
             "carried_rows": carried,
             "pending": sum(1 for r in rows if r["status"] == "pending"),
             "done": sum(1 for r in rows if r["status"] == "done"),
             "failed": sum(1 for r in rows if r["status"] == "failed")}
    print(json.dumps({"ok": not issues, "stats": stats, "issues": issues},
                     ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main())
