#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""列出每个重复素材被哪些页引用 —— 决定「删哪个、要不要改指向」。

**本脚本回答的是契约 §3.1 那一问：不是所有重复都能直接删，每一件都可能各有页面在用。**
实测一轮 9 个簇全部有页面在用，直接删会打空页面。

保留件（`keep`）来自 `asset_dedup_cluster.py` 的自动派生（引用数最多者），
本脚本只**呈现决策依据**并给出建议动作，不自行改写素材库。

⚠ 契约 §3.2：「改了指向」**≠**「查全了引用」。本脚本扫的是 plan 全集；
若你的 plan 集不全（例如只导出了"已知在用的页"），漏掉的引用者会在删文件后变成**空引用**
—— 实测漏过 `call_popup_2` 的 4 处，直到素材审计才暴露。
**删文件前请确认 `--plans` 覆盖全部页面。**

用法:
  python3 asset_dedup_usage.py --cluster <tmp>/_clusters.json
  python3 asset_dedup_usage.py --cluster <tmp>/_clusters.json --plans "<暂存>/*/plan_*.json"
"""

import argparse
import glob
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def rescan_refs(patterns):
    """重新扫 plan 收集 asset -> [(page, comp), ...]（plans 可能已更新）。"""
    refs = {}
    for pat in patterns:
        for p in sorted(glob.glob(pat, recursive=True)):
            if p.endswith(".orig.json"):
                continue
            try:
                plan = json.load(open(p, encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(plan, list):
                continue
            page = os.path.basename(p)
            if page.startswith("plan_"):
                page = page[len("plan_"):]
            for suf in (".build.json", ".json"):
                if page.endswith(suf):
                    page = page[:-len(suf)]
                    break
            for op in plan:
                if isinstance(op, dict) and op.get("op") == "add" and op.get("asset"):
                    refs.setdefault(op["asset"], []).append((page, op.get("name", "")))
    return refs


def main():
    ap = argparse.ArgumentParser(
        description="重复素材的页面引用表（决定删哪个、要不要改指向）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__.split("用法:")[-1].strip())
    ap.add_argument("--cluster", required=True, help="asset_dedup_cluster.py 的 JSON 输出")
    ap.add_argument("--plans", action="append", default=[],
                    help="重新扫 plan 的 glob（可重复；给出则以实时扫描为准，覆盖 JSON 内嵌引用表）")
    ap.add_argument("--json", help="把决策表写成 JSON")
    args = ap.parse_args()

    if not os.path.isfile(args.cluster):
        sys.stderr.write("簇文件不存在: %s\n" % args.cluster)
        return 2
    data = json.load(open(args.cluster, encoding="utf-8"))
    clusters = data.get("clusters") or []

    live = rescan_refs(args.plans) if args.plans else None
    if live is not None:
        print("（引用表按 --plans 实时重扫，未用 JSON 内嵌值）\n")

    decision = []
    print("%-12s %-34s %-46s | %-34s %s" % ("簇", "保留件", "用它的页", "待删件", "用它的页"))
    print("-" * 170)
    for idx, c in enumerate(clusters, 1):
        keep = c["keep"]
        for drop in c["drop"]:
            kref = (live.get(keep, []) if live is not None else c["refs"].get(keep, []))
            dref = (live.get(drop, []) if live is not None else c["refs"].get(drop, []))
            kpages = sorted({p for p, _ in kref})
            dpages = sorted({p for p, _ in dref})
            print("%-12s %-34s %-46s | %-34s %s" % (
                "#%d" % idx, keep, ",".join(kpages) or "(无人用)",
                drop, ",".join(dpages) or "(无人用)"))
            decision.append({
                "cluster": idx, "keep": keep, "drop": drop,
                "keep_refs": [[p, n] for p, n in kref],
                "drop_refs": [[p, n] for p, n in dref],
                "action": ("仅删文件" if not dref else "先改指向 %d 处，再删文件" % len(dref)),
            })

    print()
    need_rewire = [d for d in decision if d["drop_refs"]]
    orphan = [d for d in decision if not d["drop_refs"]]
    print("合计：待删 %d 件 —— 其中 %d 件有页面在用（**须先改指向**）、%d 件无人引用（可直接移备份）"
          % (len(decision), len(need_rewire), len(orphan)))
    print("⚠ 顺序铁律：先改指向、再删文件（契约 §3.1）。删前确认 --plans 覆盖全部页面（契约 §3.2）。")

    if orphan:
        print("\n无人引用的待删件（可直接 shutil.move 到 .staging/_deleted/）：")
        for d in orphan:
            print("    %s" % d["drop"])

    if args.json:
        outdir = os.path.dirname(os.path.abspath(args.json))
        if outdir and not os.path.isdir(outdir):
            os.makedirs(outdir)
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump({"decision": decision,
                       "need_rewire": len(need_rewire),
                       "orphan": len(orphan)}, fh, ensure_ascii=False, indent=1)
        print("\n写出: %s" % args.json)
    return 0


if __name__ == "__main__":
    sys.exit(main())
