#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""库内重复素材检测（契约 §1）。

  A) 逐字节完全相同（文件 md5）—— 命中即判同一，不设阈值
  B) 同尺寸且视觉同一 —— IoU(alpha) > --iou-min 且 交集 >= 50%较小者 且
     交集内【三通道平均】RGB 均差 < --md-max

**阈值默认 2.0，不是 3.0。** 契约 §2.1：2~3 这一段正是「同一份设计、不同主题色」的区间，
定成 3.0 会吃掉主题色差（实测 `dm_bg_1024x406` vs `dm_bg_ecod_1024x406` 均差 2.97，
误并后 `dm_eco_d` 从 +4.43 退化到 +5.28）。

退化件（单色 / 宽度 <3px / 无内部结构）：掩码均差**不可作判据**，契约 §2.2。
本脚本会把 B 组里标记为退化件的对单独列出，提示改用尺寸保真 tiebreak。

用法:
  python3 asset_dedup_scan.py --assets <工程>/assets
  python3 asset_dedup_scan.py --assets <工程>/assets --md-max 3.0   # 复核历史阈值行为
  python3 asset_dedup_scan.py --assets <工程>/assets --json <out>.json
"""

import argparse
import itertools
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_metrics import (INK_MIN, IOU_MIN, MD_MAX, compare_pair,  # noqa: E402
                           degenerate_reason, load_assets)


def main():
    ap = argparse.ArgumentParser(
        description="库内重复素材检测（md5 + 同尺寸像素近似）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__.split("用法:")[-1].strip())
    ap.add_argument("--assets", required=True, help="素材库目录")
    ap.add_argument("--md-max", type=float, default=MD_MAX,
                    help="交集内三通道平均 RGB 均差上限（默认 %.1f；**不要调到 3.0**，见契约 §2.1）" % MD_MAX)
    ap.add_argument("--iou-min", type=float, default=IOU_MIN, help="alpha IoU 下限（默认 %.2f）" % IOU_MIN)
    ap.add_argument("--ink-min", type=int, default=INK_MIN, help="掩码交集绝对下限 px（默认 %d）" % INK_MIN)
    ap.add_argument("--json", help="同时把结果写成 JSON（供 asset_dedup_cluster.py 消费）")
    args = ap.parse_args()

    if not os.path.isdir(args.assets):
        sys.stderr.write("素材目录不存在: %s\n" % args.assets)
        return 2

    assets = load_assets(args.assets)
    print("库内共 %d 件\n" % len(assets))

    # ── A) 逐字节相同 ────────────────────────────────────────────────
    by_md5 = {}
    for a in assets:
        by_md5.setdefault(a.md5, []).append(a.name)
    md_dups = [sorted(v) for v in by_md5.values() if len(v) > 1]
    print("=== A) 逐字节完全相同：%d 组 ===" % len(md_dups))
    for grp in md_dups:
        print("    %s" % "  ==  ".join(grp))

    # ── B) 同尺寸像素近似 ────────────────────────────────────────────
    by_size = {}
    for a in assets:
        by_size.setdefault(a.size, []).append(a)
    hits, degenerate_hits = [], []
    for size, grp in sorted(by_size.items()):
        if len(grp) < 2:
            continue
        for a, b in itertools.combinations(grp, 2):
            r = compare_pair(a, b, iou_min=args.iou_min, md_max=args.md_max,
                             ink_min=args.ink_min)
            if not r:
                continue
            rec = {"a": a.name, "b": b.name, "size": list(size), **r}
            why = degenerate_reason(a) or degenerate_reason(b)
            if why:
                rec["degenerate_reason"] = why
                degenerate_hits.append(rec)
            else:
                hits.append(rec)

    print("\n=== B) 同尺寸且视觉同一（IoU>%.2f 且 均差<%.1f）：%d 对 ===" % (
        args.iou_min, args.md_max, len(hits)))
    for r in sorted(hits, key=lambda x: x["md"]):
        print("    %-34s == %-34s  md=%s  iou=%s  size=%dx%d" % (
            r["a"], r["b"], r["md"], r["iou"], r["size"][0], r["size"][1]))

    if degenerate_hits:
        print("\n⚠ 其中 %d 对涉及**退化件**：掩码均差不可作判据，"
              "须改用尺寸保真 tiebreak（契约 §2.2）" % len(degenerate_hits))
        for r in sorted(degenerate_hits, key=lambda x: x["md"]):
            print("    %-34s == %-34s  md=%s  iou=%s   退化原因: %s" % (
                r["a"], r["b"], r["md"], r["iou"], r["degenerate_reason"]))

    if args.json:
        payload = {
            "assets_dir": os.path.abspath(args.assets),
            "asset_count": len(assets),
            "md_max": args.md_max, "iou_min": args.iou_min, "ink_min": args.ink_min,
            "byte_identical": md_dups,
            "visual_same": hits,
            "degenerate_pairs": degenerate_hits,
        }
        outdir = os.path.dirname(os.path.abspath(args.json))
        if outdir and not os.path.isdir(outdir):
            os.makedirs(outdir)
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=1)
        print("\n写出: %s" % args.json)
    return 0


if __name__ == "__main__":
    sys.exit(main())
