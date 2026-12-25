#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""brief_io — 提案解析 + brief 幂等检查（brief-pack 步策略运行件，仅 stdlib）。

list 子命令：从 it-grouping-proposal.md 提案表解析分组行（机械解析，表是唯一分组事实源）；
check 子命令：幂等检查——brief 已在位且提案行未变（sha 短指纹一致）→ 跳过重写。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；退出码 0/1。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_ROW_RE = re.compile(r"^\|(.+)\|\s*$")
_ID_RE = re.compile(r"L[123]-\d{3}")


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
        if not cells or not _ID_RE.search(cells[0]):
            continue
        if len(cells) < 6:
            issues.append(f"提案行列数不足（{len(cells)}/6）: {cells[0]}")
            continue
        groups.append({
            "group_id": cells[0], "level": cells[1], "group_name": cells[2],
            "participating_modules": cells[3], "covered_interfaces": cells[4], "reason": cells[5],
        })
    if not groups:
        issues.append("提案表零分组行——grouping 步确认后才有 brief 可写")
    return groups, issues


def _fingerprint(row: dict) -> str:
    blob = "|".join(row[k] for k in ("group_id", "level", "group_name",
                                     "participating_modules", "covered_interfaces"))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:12]


def main() -> int:
    ap = argparse.ArgumentParser(description="brief-pack 提案解析与幂等检查（旧 Step 4）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list", help="解析提案表分组行")
    p_list.add_argument("--proposal", required=True, help="it-grouping-proposal.md 路径")
    p_list.add_argument("--out", required=True, help="分组清单 JSON 输出（含行指纹）")
    p_list.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")

    p_check = sub.add_parser("check", help="幂等检查：brief 在位且行指纹一致 → skip")
    p_check.add_argument("--proposal", required=True)
    p_check.add_argument("--brief-dir", required=True, help="brief 所在目录")
    p_check.add_argument("--prefix", required=True, help="brief 文件名前缀")
    p_check.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")

    args = ap.parse_args()
    issues: list[str] = []
    groups, issues = _parse_proposal(Path(args.proposal))
    issues = issues or []

    if args.cmd == "list":
        for g in groups:
            g["fingerprint"] = _fingerprint(g)
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(
            {"groups": groups, "issues": issues}, ensure_ascii=False, indent=2), encoding="utf-8")
        stats = {"group_total": len(groups),
                 "by_level": {lv: sum(1 for g in groups if g["level"] == lv)
                              for lv in sorted({g["level"] for g in groups})},
                 "out": args.out}
    else:
        bdir = Path(args.brief_dir)
        fresh, stale = [], []
        for g in groups:
            brief = bdir / f"{args.prefix}-{g['group_id']}.md"
            fp = _fingerprint(g)
            if brief.exists() and fp in brief.read_text(encoding="utf-8"):
                fresh.append(g["group_id"])
            else:
                stale.append(g["group_id"])
        stats = {"total": len(groups), "skip": len(fresh), "to_write": len(stale),
                 "skip_groups": fresh[:10], "to_write_groups": stale[:10]}

    print(json.dumps({"ok": not issues, "stats": stats, "issues": issues},
                     ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main())
