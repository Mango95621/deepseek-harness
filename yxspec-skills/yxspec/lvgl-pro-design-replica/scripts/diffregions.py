#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""diffregions.py —— 两图差异区域报告(Linux 版,替代 S9 diffregions.ps1)

用法:
  python3 diffregions.py 基准.png 对比.png [--tol 8] [--grid 16] [--out 差异可视化.png]

输出:整图 0 差异 / 或差异 bbox、显著差异像素数与占比、按网格定位差异热点(行列)。
规则(S9 同):容差 --tol 屏蔽底色级别微差;显著像素 = 灰度差 > tol。
"""

import argparse
from pathlib import Path

from PIL import Image, ImageChops


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('base')
    ap.add_argument('comp')
    ap.add_argument('--tol', type=int, default=8)
    ap.add_argument('--grid', type=int, default=16, help='热点网格数(每边)')
    ap.add_argument('--out', default='', help='差异可视化输出路径(红框标 bbox)')
    args = ap.parse_args()

    a = Image.open(args.base).convert('RGB')
    b = Image.open(args.comp).convert('RGB')
    if a.size != b.size:
        b = b.resize(a.size, Image.LANCZOS)   # 窗口被 WM 缩放时对账(±1px 插值噪声)
        print(f'⚠ 对比图 {b.size}→{a.size} 已缩放适配(结果含插值噪声,热点定位 ±2px)')
    diff = ImageChops.difference(a, b).convert('L')
    w, h = diff.size
    px = diff.load()
    bbox, count = None, 0
    hot = {}
    for y in range(h):
        for x in range(w):
            if px[x, y] > args.tol:
                count += 1
                if bbox is None:
                    bbox = [x, y, x, y]
                else:
                    bbox[0] = min(bbox[0], x); bbox[1] = min(bbox[1], y)
                    bbox[2] = max(bbox[2], x); bbox[3] = max(bbox[3], y)
                key = (x * args.grid // w, y * args.grid // h)
                hot[key] = hot.get(key, 0) + 1
    if bbox is None:
        print('no differences')
        return
    print(f'差异 bbox: {tuple(bbox)}  显著像素 {count} ({count * 100.0 / (w * h):.2f}%)  容差 {args.tol}')
    top = sorted(hot.items(), key=lambda kv: -kv[1])[:5]
    for (gx, gy), c in top:
        print(f'  热点网格 ({gx},{gy})/({args.grid}x{args.grid}) 区域≈'
              f'({gx * w // args.grid},{gy * h // args.grid})~({(gx + 1) * w // args.grid},{(gy + 1) * h // args.grid}) 差异 {c}px')
    if args.out:
        vis = b.copy()
        from PIL import ImageDraw
        ImageDraw.Draw(vis).rectangle(bbox, outline=(255, 0, 0), width=3)
        vis.save(args.out)
        print(f'可视化 → {args.out}')


if __name__ == '__main__':
    main()
