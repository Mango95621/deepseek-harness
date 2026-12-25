#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
⚠⚠ 本脚本的输出**只是候选，不是判定结论**。禁止直接据此合并素材。 ⚠⚠

理由（契约 §2.2，实测）：跨尺寸比对是**退化度量**。把两件归一到同一尺寸后比较时，
**单色 / 宽度 < 3px / 无内部结构**的素材会退化成 `md = 0.00 / IoU = 1.00` ——
因为 1px 白条缩放到 `1×N` 后都是同一条白线。

实测反证：4 个源切片 × 4 个库内信号条 = **16 种组合逐个实测，全部 md=0.00 / IoU=1.00**，
且每种组合的掩码像素数恰好等于库素材自身的 ink。历史上据此结论施工过一次，
差点把**四格信号条全画成最短一格，信号强度显示全错**。

正解：按元素表**声明尺寸 1:1 映射**（声明 1×20 → sig_bar_4，1×15 → sig_bar_3…），
即叠加**尺寸保真 tiebreak**。

因此本脚本只用来**找候选**：先人工/尺寸规则裁决，再走 `asset_dedup_scan.py`
的同尺寸判据确证。真·跨尺寸重复（如 `dm_ring_2_22x22` vs `_v2` 对应关系）也应
**先归一到同尺寸再判**，而不是直接采信本脚本输出。

用法:
  python3 asset_dedup_cross.py --assets <工程>/assets
  python3 asset_dedup_cross.py --assets <工程>/assets --md-max 2.0   # 收紧候选面
"""

import argparse
import itertools
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_metrics import (INK_MIN_CROSS, MD_MAX_CROSS, compare_cross,  # noqa: E402
                           degenerate_reason, load_assets)


def main():
    ap = argparse.ArgumentParser(
        description="跨尺寸素材**候选**检测（⚠ 输出仅候选，不可判等价）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__.split("用法:")[-1].strip())
    ap.add_argument("--assets", required=True, help="素材库目录")
    ap.add_argument("--md-max", type=float, default=MD_MAX_CROSS,
                    help="归一后交集内三通道平均均差上限（默认 %.1f）" % MD_MAX_CROSS)
    ap.add_argument("--iou-min", type=float, default=0.90, help="归一后 alpha IoU 下限（默认 0.90）")
    ap.add_argument("--ink-min", type=int, default=INK_MIN_CROSS,
                    help="掩码交集绝对下限 px（候选检测偏召回，默认 %d，比同尺寸判定的 20 宽松）" % INK_MIN_CROSS)
    ap.add_argument("--json", help="把候选写成 JSON")
    args = ap.parse_args()

    if not os.path.isdir(args.assets):
        sys.stderr.write("素材目录不存在: %s\n" % args.assets)
        return 2

    assets = load_assets(args.assets)
    cands, deg = [], []
    for a, b in itertools.combinations(assets, 2):
        r = compare_cross(a, b, iou_min=args.iou_min, md_max=args.md_max,
                          ink_min=args.ink_min)
        if not r:
            continue
        rec = {"a": a.name, "b": b.name, **r}
        why = degenerate_reason(a) or degenerate_reason(b)
        if why:
            rec["degenerate_reason"] = why
            deg.append(rec)
        else:
            cands.append(rec)

    print("⚠ 以下均为**候选**，判等价请走 asset_dedup_scan.py 的同尺寸判据（契约 §2.2）\n")
    print("跨尺寸候选（非退化件）：%d 对" % len(cands))
    for r in sorted(cands, key=lambda x: x["md"]):
        print("    %-30s %-12s == %-30s %-12s  md=%s iou=%s" % (
            r["a"], "%dx%d" % tuple(r["size_a"]), r["b"],
            "%dx%d" % tuple(r["size_b"]), r["md"], r["iou"]))

    if deg:
        print("\n⚠ 退化件候选：%d 对 —— **一律不可采信**，改用尺寸保真 tiebreak" % len(deg))
        for r in sorted(deg, key=lambda x: x["md"]):
            print("    %-30s %-12s == %-30s %-12s  md=%s iou=%s   退化原因: %s" % (
                r["a"], "%dx%d" % tuple(r["size_a"]), r["b"],
                "%dx%d" % tuple(r["size_b"]), r["md"], r["iou"],
                r.get("degenerate_reason", "")))

    if args.json:
        outdir = os.path.dirname(os.path.abspath(args.json))
        if outdir and not os.path.isdir(outdir):
            os.makedirs(outdir)
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump({"candidates": cands, "degenerate_candidates": deg,
                       "note": "仅候选，不可判等价；判据见 references/asset-dedup.md §2.2"},
                      fh, ensure_ascii=False, indent=1)
        print("\n写出: %s" % args.json)
    return 0


if __name__ == "__main__":
    sys.exit(main())
