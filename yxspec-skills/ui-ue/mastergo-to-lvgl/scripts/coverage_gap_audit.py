#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gap_audit.py —— 排除「全屏级底图元素」后重算覆盖缺口 = 真实漏元素清单

全屏 bg 元素会把所有内容"吞"进自己的 bbox，使覆盖率审计恒为 0。本脚本剔除
**真·全屏级元素**（宽高均 ≥ 画布，源 §8.26 口径——不是「面积占比 > 60%」，否则
1024x406 的场景底图会被误排除）后重算，暴露未被任何具体元素表示的内容区。

用法：python3 gap_audit.py <页面目录> [...] [--lum-bg 45] [--min-blob 60] [--json]
参数（亮度阈值/最小连通域面积）经命令行传入，config 显式默认；本脚本零业务路径默认值。
末行输出 JSON 摘要（run.py 抄计数）。
"""
import json, os, sys
import numpy as np
from PIL import Image

LUM_BG = 45
MIN_BLOB = 60


def blobs(mask, min_area=MIN_BLOB):
    h, w = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    out = []
    ys, xs = np.nonzero(mask)
    for y0, x0 in zip(ys, xs):
        if seen[y0, x0]:
            continue
        stack = [(y0, x0)]
        seen[y0, x0] = True
        pts = []
        while stack:
            y, x = stack.pop()
            pts.append((y, x))
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                ny, nx = y + dy, x + dx
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    stack.append((ny, nx))
        if len(pts) >= min_area:
            pa = np.array(pts)
            out.append((len(pts), int(pa[:, 1].min()), int(pa[:, 0].min()),
                        int(pa[:, 1].max()), int(pa[:, 0].max())))
    out.sort(reverse=True)
    return out


def audit(page):
    eff = np.asarray(Image.open(os.path.join(page, "效果图.png")).convert("RGB")).astype(int)
    lum = eff.mean(axis=2)
    H, W = lum.shape
    content = lum >= LUM_BG
    m = json.load(open(os.path.join(page, "manifest.json"), encoding="utf-8"))
    full, spec = [], []
    for e in m["elements"]:
        # 全屏级元素 = 宽高均 ≥ 画布（源 §8.26 口径）
        (full if (int(e.get("w", 0)) >= W and int(e.get("h", 0)) >= H) else spec).append(e)
    cover = np.zeros(lum.shape, dtype=bool)
    for e in spec:
        x0 = max(0, int(e["x"])); y0 = max(0, int(e["y"]))
        x1 = min(W, int(e["x"]) + int(e["w"])); y1 = min(H, int(e["y"]) + int(e["h"]))
        if x1 > x0 and y1 > y0:
            cover[y0:y1, x0:x1] = True
    gap = content & ~cover
    print(f"\n═══════ {os.path.basename(page)} ═══════")
    print(f"元素 {len(m['elements'])}（全屏级 {len(full)} / 具体 {len(spec)}）；"
          f"有内容 {content.sum()}；**未被具体元素覆盖 {gap.sum()} ({100.0*gap.sum()/max(1,content.sum()):.2f}%)**")
    bs = blobs(gap, min_area=MIN_BLOB)
    print(f"缺口连通域（≥{MIN_BLOB}px）: {len(bs)} 个")
    for area, x0, y0, x1, y1 in bs[:25]:
        print(f"  area={area:6d}  bbox=({x0:4d},{y0:3d})-({x1:4d},{y1:3d})  {x1-x0+1}x{y1-y0+1}")
    return {"page": os.path.basename(page.rstrip("/\\")),
            "element_count": len(m["elements"]), "full_count": len(full), "spec_count": len(spec),
            "content_px": int(content.sum()), "gap_px": int(gap.sum()),
            "gap_pct": round(100.0 * gap.sum() / max(1, content.sum()), 2),
            "gap_blobs": len(bs), "gap_boxes": [[a, x0, y0, x1, y1] for a, x0, y0, x1, y1 in bs[:25]]}


if __name__ == "__main__":
    argv = [a for a in sys.argv[1:]]
    pages, opt = [], {}
    i = 0
    while i < len(argv):
        if argv[i] in ("--lum-bg", "--min-blob"):
            if i + 1 >= len(argv):
                print(f"[ERR] {argv[i]} 缺参数值"); sys.exit(2)
            opt[argv[i]] = argv[i + 1]; i += 2
        elif argv[i] == "--json":
            i += 1
        else:
            pages.append(argv[i]); i += 1
    if "--lum-bg" in opt: LUM_BG = int(opt["--lum-bg"])
    if "--min-blob" in opt: MIN_BLOB = int(opt["--min-blob"])
    if not pages:
        print("[ERR] 至少一个页面目录"); sys.exit(2)
    results, failed = [], 0
    for p in pages:
        try:
            results.append(audit(p))
        except Exception as ex:
            failed += 1
            results.append({"page": os.path.basename(p.rstrip("/\\")), "error": f"{type(ex).__name__}: {ex}"})
            print(f"[ERR] {p}: {type(ex).__name__}: {ex}")
    print(json.dumps({"total": len(pages), "failed": failed, "results": results}, ensure_ascii=False))
    sys.exit(1 if failed else 0)
