#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""重建素材库索引（每域开工前必跑）。

**为什么必须重建**：索引是**快照**，不随设计器素材更新自动刷新。照着过期索引判重会
**双向出错**（契约 §6）：

  ① 漏判复用 —— 实测漏判 22 件本来可复用的库内件（IoU 全 1.0、均差 0.00~5.00）；
  ② 错误定性 —— 把「已知图标族在本域未点亮」误判成「脏图层 → 删除」。

**`--out` 是必需参数，且不默认指向工程内索引路径** —— 防止误覆写历史归档。
要刷新工程内索引请显式指定。

用法:
  python3 asset_index_regen.py --assets <工程>/assets --out <tmp>/_lib_index.json
  python3 asset_index_regen.py --assets <工程>/assets --out <工程>/.staging/_lib_index.json

输出为 JSON 数组，每项 {file,name,w,h,md5,md5_px,alpha_max,ink,bytes}。
"""

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_metrics import degenerate_reason, load_assets  # noqa: E402


def main():
    ap = argparse.ArgumentParser(
        description="重建素材库索引（每域开工前必跑）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__.split("用法:")[-1].strip())
    ap.add_argument("--assets", required=True, help="素材库目录（Designer <工程>/assets）")
    ap.add_argument("--out", required=True,
                    help="输出 JSON 路径（**必需**，不默认覆写工程内索引）")
    ap.add_argument("--quiet", action="store_true", help="只报汇总，不列逐件明细")
    args = ap.parse_args()

    if not os.path.isdir(args.assets):
        sys.stderr.write("素材目录不存在: %s\n" % args.assets)
        return 2

    assets = load_assets(args.assets)
    out = []
    for a in assets:
        alpha_max = int(a.alpha.max()) if a.alpha is not None else -1
        out.append({
            "file": a.name, "name": os.path.splitext(a.name)[0],
            "w": a.w, "h": a.h,
            "md5": a.md5, "md5_px": a.md5_px,
            "alpha_max": alpha_max, "ink": a.ink, "bytes": a.bytes,
        })

    # 与既有索引对比（若 --out 已存在），报增量而不是静默覆盖
    diff_msg = ""
    if os.path.isfile(args.out):
        try:
            old = json.load(open(args.out, encoding="utf-8"))
            oldn = {e["file"] for e in old}
            newn = {e["file"] for e in out}
            diff_msg = "  新增 %d 件 / 移除 %d 件" % (
                len(newn - oldn), len(oldn - newn))
            if not args.quiet and (newn - oldn or oldn - newn):
                if newn - oldn:
                    print("  新增: %s" % sorted(newn - oldn))
                if oldn - newn:
                    print("  移除（已删/改名）: %s" % sorted(oldn - newn))
            print("索引重建：%d -> %d 件%s" % (len(old), len(out), diff_msg))
        except Exception as exc:  # noqa: BLE001
            print("索引重建：%d 件（旧索引不可读，未比对：%s）" % (len(out), exc))
    else:
        print("索引重建：%d 件（新建）" % len(out))

    outdir = os.path.dirname(os.path.abspath(args.out))
    if outdir and not os.path.isdir(outdir):
        os.makedirs(outdir)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print("写出: %s" % args.out)

    # 退化件普查（契约 §2.2）：这些件上掩码均差不可作判据，须改用尺寸保真 tiebreak。
    # 三种形态都要报 —— 漏报任何一类都会让去重静默放行一批假阳性。
    buckets = {}
    for a in assets:
        why = degenerate_reason(a)
        if why:
            buckets.setdefault(why.split("(")[0], []).append(a.name)
    if buckets:
        print("\n⚠ 退化件（掩码均差对其不可作判据，见契约 §2.2）：")
        for kind in sorted(buckets):
            names = sorted(buckets[kind])
            print("    %-14s %2d 件%s" % (
                kind, len(names),
                ("  " + ", ".join(names[:8]) + ("…" if len(names) > 8 else ""))
                if not args.quiet else ""))
        print("    → 这些件必须按元素表**声明尺寸 1:1 映射**裁决，不得靠掩码均差合并。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
