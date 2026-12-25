#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把重复素材并成「不同图形簇」，并列出每簇被哪些页的哪个组件引用。

与 `asset_dedup_scan.py` 的差别：scan 报**成对**重复，本脚本做**传递闭包**——
A≡B、B≡C 时并成一个 3 件簇（scan 会报 3 对）。下游 `asset_dedup_usage.py` /
`asset_dedup_plan.py` 消费本脚本的 JSON。

**保留件（keep）由引用数自动派生**，不写死：契约 §3.1「留被引用次数多的那一份」
（实测：被 3 页 7 个组件引用的留，只被 1 页 3 个引用的删 → 只需改 3 个组件）。
引用数相同时优先选**无 `_vN` 后缀**者（副本通常带后缀），再按字典序。

判据（阈值）见契约 §1.2；退化件按契约 §2.2 单独列出、不自动成簇。

用法:
  python3 asset_dedup_cluster.py --assets <工程>/assets \
      --plans "<暂存>/*/plan_*.json" --out <tmp>/_clusters.json
"""

import argparse
import glob
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_metrics import (INK_MIN, IOU_MIN, MD_MAX, compare_pair,  # noqa: E402
                           degenerate_reason, load_assets)

try:
    from PIL import Image  # noqa: F401
except ImportError:
    pass


def collect_refs(patterns):
    """扫各页 plan，收集 asset -> [(page, component_name), ...]。

    plan 格式见 SKILL.md §8：数组，元素含 {"op":"add","asset":...,"name":...}。
    """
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
            for pref in ("plan_",):
                if page.startswith(pref):
                    page = page[len(pref):]
            for suf in (".build.json", ".json"):
                if page.endswith(suf):
                    page = page[:-len(suf)]
                    break
            for op in plan:
                if isinstance(op, dict) and op.get("op") == "add" and op.get("asset"):
                    refs.setdefault(op["asset"], []).append((page, op.get("name", "")))
    return refs


def pick_keep(members, refs):
    """保留件 = 引用数最多者；并列时优先无 _vN 后缀，再按字典序。"""
    def key(name):
        base = os.path.splitext(name)[0]
        has_v = 1 if base.rsplit("_", 1)[-1].startswith("v") and base.rsplit("_", 1)[-1][1:].isdigit() else 0
        return (-len(refs.get(name, [])), has_v, name)
    return sorted(members, key=key)[0]


def main():
    ap = argparse.ArgumentParser(
        description="重复素材成簇 + 引用表（传递闭包；keep 由引用数派生）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__.split("用法:")[-1].strip())
    ap.add_argument("--assets", required=True, help="素材库目录")
    ap.add_argument("--plans", action="append", default=[],
                    help="页面 plan 的 glob（可重复；如 '<暂存>/*/plan_*.json'）")
    ap.add_argument("--out", help="簇 + 引用表 JSON 输出路径")
    ap.add_argument("--md-max", type=float, default=MD_MAX, help="均差上限（默认 %.1f）" % MD_MAX)
    ap.add_argument("--iou-min", type=float, default=IOU_MIN, help="IoU 下限（默认 %.2f）" % IOU_MIN)
    ap.add_argument("--ink-min", type=int, default=INK_MIN, help="掩码交集下限 px")
    args = ap.parse_args()

    if not os.path.isdir(args.assets):
        sys.stderr.write("素材目录不存在: %s\n" % args.assets)
        return 2

    assets = load_assets(args.assets)
    by_name = {a.name: a for a in assets}
    refs = collect_refs(args.plans) if args.plans else {}

    # ── 并查集：同尺寸组内两两判同一 ─────────────────────────────────
    parent = {a.name: a.name for a in assets}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(x, y):
        rx, ry = find(x), find(y)
        if rx != ry:
            parent[ry] = rx

    by_size = {}
    for a in assets:
        by_size.setdefault(a.size, []).append(a)

    # 退化件按**件**登记，不按对 —— 退化件两两之间本就没法判（契约 §2.4），
    # 逐对登记只会产生 O(n^2) 噪声（实测 19 个同尺寸 mask-empty 图标即产出数百行）。
    degenerate_assets = {}
    for a in assets:
        why = degenerate_reason(a)
        if why:
            degenerate_assets[a.name] = why

    for size, grp in sorted(by_size.items()):
        if len(grp) < 2:
            continue
        for i in range(len(grp)):
            for j in range(i + 1, len(grp)):
                a, b = grp[i], grp[j]
                if a.md5 == b.md5:                     # 逐字节相同：无条件合并
                    union(a.name, b.name)
                    continue
                # 退化件不参与自动成簇（契约 §2.2/§2.4）——
                # 保守处置：宁可漏合，不可按不可信判据错合。
                # （md5 分支在其之前，故「逐字节相同的退化件」仍会被正确合并。）
                if a.name in degenerate_assets or b.name in degenerate_assets:
                    continue
                if compare_pair(a, b, iou_min=args.iou_min, md_max=args.md_max,
                                ink_min=args.ink_min):
                    union(a.name, b.name)

    groups = {}
    for a in assets:
        groups.setdefault(find(a.name), []).append(a.name)

    clusters = []
    for root, members in sorted(groups.items()):
        if len(members) < 2:
            continue
        members = sorted(members)
        keep = pick_keep(members, refs)
        clusters.append({
            "members": members,
            "keep": keep,
            "drop": [m for m in members if m != keep],
            "sizes": sorted({"%dx%d" % by_name[m].size for m in members}),
            "refs": {m: refs.get(m, []) for m in members},
            "ref_count": {m: len(refs.get(m, [])) for m in members},
        })
    clusters.sort(key=lambda c: -sum(c["ref_count"].values()))

    print("发现 %d 个「同一图形但多份文件」的簇\n" % len(clusters))
    total_drop = 0
    for c in clusters:
        print("簇（%s）：%s" % ("/".join(c["sizes"]), "  |  ".join(c["members"])))
        for m in c["members"]:
            tag = "  ←保留" if m == c["keep"] else ""
            use = c["refs"][m]
            shown = ", ".join("%s:%s" % (p, n) for p, n in use[:6])
            if len(use) > 6:
                shown += " …共%d处" % len(use)
            print("    %-34s 被 %2d 处引用%s%s" % (
                m, len(use), ("：" + shown) if shown else "（无人引用）", tag))
        total_drop += len(c["drop"])
        print()

    print("合计 %d 个簇，可删 %d 件；需改指向 %d 处（由 asset_dedup_plan.py 生成清单）"
          % (len(clusters), total_drop,
             sum(c["ref_count"][d] for c in clusters for d in c["drop"])))

    if degenerate_assets:
        buckets = {}
        for name, why in degenerate_assets.items():
            buckets.setdefault(why.split("(")[0], []).append(name)
        print("\n⚠ 退化件 %d/%d 件已排除自动成簇（掩码判据对其不可信，契约 §2.2/§2.4）："
              % (len(degenerate_assets), len(assets)))
        for kind in sorted(buckets):
            names = sorted(buckets[kind])
            print("    %-14s %2d 件  %s" % (kind, len(names), ", ".join(names[:10])
                                          + ("…" if len(names) > 10 else "")))
        print("    → 须按元素表**声明尺寸 1:1 映射**由人裁决；逐字节相同者仍已被 md5 分支合并。")

    if args.out:
        outdir = os.path.dirname(os.path.abspath(args.out))
        if outdir and not os.path.isdir(outdir):
            os.makedirs(outdir)
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump({
                "assets_dir": os.path.abspath(args.assets),
                "asset_count": len(assets),
                "clusters": clusters,
                "degenerate_assets": degenerate_assets,
                "thresholds": {"md_max": args.md_max, "iou_min": args.iou_min,
                               "ink_min": args.ink_min},
            }, fh, ensure_ascii=False, indent=1)
        print("\n写出: %s" % args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
