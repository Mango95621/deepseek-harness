#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ink_diff.py —— 「效果图 − 底图」差分：判「是否渲染」的唯一可信手段（源 §8.28 机械化）

    D   = np.abs(效果图 - bg).max(axis=2)   # 逐像素最示例项目道差
    ink = (D[y:y+h, x:x+w] > 40).sum()      # 该元素声明框内的墨迹像素数
    ink == 0 → 该元素未渲染，**不要建**

**为什么不能用模板匹配判"在不在"**：稀疏图标（亮笔画 + 大片透明）会把候选匹配到别处的亮像素上。
模板匹配**只在①类尺寸缺陷上可信**，且必须先「合成到底图」再**只在墨迹区**比误差。
**位置类判断一律优先用已验证的同源屏先例值。**

**可靠性边界**：⚠ **必须逐屏跑，不能跨屏推断**——同一元素在某屏渲染、在另一屏可能根本没有。

与「设计稿重复层」的分工：重复层是"表里有两份、效果图上两份都看得见"（取一份）；
本脚本查的是"表里有、效果图上什么都没画"（**直接不建**）。

用法:
  python3 ink_diff.py --page <屏目录> --bg <真·底图.png> [--threshold 40] [--json]

`--bg` 必须是**真实背景层**（基线真实整屏背景，或金标准切图包里的真实背景层），
不是效果图整屏裁切——后者会让每个元素的 ink 都非 0，判据整体失效。

stdout：逐元素 ink 表 + 末行 JSON。rc=0 完成（未渲染清单是**发现不是判负**）；
rc=2 屏目录/底图不可读或尺寸与效果图不一致。
依赖：numpy + Pillow。
"""

from __future__ import annotations

import argparse
import json
import os
import sys

import numpy as np
from PIL import Image

EXIT_OK, EXIT_INPUT = 0, 2


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--page", required=True, help="屏目录（含 manifest.json 与 效果图.png）")
    ap.add_argument("--bg", required=True, help="真·底图 PNG（与效果图同尺寸）")
    ap.add_argument("--expect", default="效果图", help="效果图文件名（默认 效果图.png）")
    ap.add_argument("--threshold", type=int, default=40, help="墨迹判据的逐像素最示例项目道差阈值（默认 40）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    page = os.path.abspath(a.page)
    man_p = os.path.join(page, "manifest.json")
    if not os.path.isfile(man_p):
        print(json.dumps({"ok": False, "error": f"manifest_not_found: {man_p}"}, ensure_ascii=False))
        return EXIT_INPUT
    shot_p = os.path.join(page, a.expect if a.expect.endswith(".png") else f"{a.expect}.png")
    if not os.path.isfile(shot_p) or not os.path.isfile(a.bg):
        print(json.dumps({"ok": False, "error": f"image_not_found: {shot_p} | {a.bg}"}, ensure_ascii=False))
        return EXIT_INPUT

    m = json.load(open(man_p, encoding="utf-8"))
    shot = np.asarray(Image.open(shot_p).convert("RGB")).astype(int)
    bg = np.asarray(Image.open(a.bg).convert("RGB")).astype(int)
    if shot.shape != bg.shape:
        print(json.dumps({"ok": False,
                          "error": f"size_mismatch: 效果图 {shot.shape[1]}x{shot.shape[0]} "
                                   f"vs 底图 {bg.shape[1]}x{bg.shape[0]}"}, ensure_ascii=False))
        return EXIT_INPUT

    D = np.abs(shot - bg).max(axis=2)
    H, W = D.shape
    rows, unrendered = [], []
    for e in sorted(m.get("elements", []), key=lambda x: float(x.get("z", 0))):
        x, y = int(e.get("x", 0)), int(e.get("y", 0))
        w, h = int(e.get("w", 0)), int(e.get("h", 0))
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(W, x + w), min(H, y + h)
        if x1 <= x0 or y1 <= y0:
            ink, maxd = 0, 0
        else:
            sub = D[y0:y1, x0:x1]
            ink = int((sub > a.threshold).sum())
            maxd = int(sub.max()) if sub.size else 0
        rec = {"z": e.get("z"), "name": e.get("name"), "ink": ink, "max_diff": maxd,
               "box": [x, y, w, h]}
        rows.append(rec)
        if ink == 0:
            unrendered.append(rec)

    if not a.json:
        print(f"元素 {len(rows)}；未渲染（ink==0）{len(unrendered)}")
        for r in unrendered:
            print(f"  ✗ z{r['z']} {r['name']}  box={r['box']}  max_diff={r['max_diff']}"
                  f"（差分最大差 {r['max_diff']}、无一像素 >{a.threshold}）")
    print(json.dumps({"ok": True, "page": page, "bg": a.bg, "threshold": a.threshold,
                      "element_count": len(rows), "unrendered_count": len(unrendered),
                      "unrendered": unrendered, "elements": rows,
                      "note": "unrendered 的元素**不要建**（效果图上没画）；本判据必须逐屏跑，不能跨屏推断"},
                     ensure_ascii=False))
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
