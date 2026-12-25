#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_cleanannotations.py — 剔除效果图中的黄色标注圈（≤48px 黄色圆，设计注释）
保留真实黄色 UI（自检图标 48×48 等）。用连通域 + 局部底色填充。

用法:
  python mg_cleanannotations.py --src <uiue 或 screens 目录> [--max-size 1800]
"""
import argparse, json, os, sys
import numpy as np
from PIL import Image

def is_annotation(arr, labels, yellow, comp_id):
    """标注圈检测：黄/橙色圆（占比>0.5）且内含数字（白/暗像素 3%-45%）→ 标注圈。"""
    ys, xs = np.where(labels == comp_id)
    if len(xs) < 50: return False
    x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
    w, h = x1 - x0 + 1, y1 - y0 + 1
    if not (12 <= w <= 100 and 12 <= h <= 100): return False
    box = arr[y0:y1 + 1, x0:x1 + 1]
    R, G, B = box[:, :, 0].astype(int), box[:, :, 1].astype(int), box[:, :, 2].astype(int)
    by = (R > 180) & (G > 120) & (B < 120)
    total = max(1, w * h)
    yratio = int(by.sum()) / total
    white = int(((~by) & (R > 200) & (G > 200) & (B > 200)).sum()) / total
    dark = int(((~by) & (R < 100) & (G < 100) & (B < 100)).sum()) / total
    # 圆占比高 + 含数字（白/暗 3%-45%）
    return yratio > 0.5 and 0.03 < (white + dark) < 0.45

def dilate(mask, r):
    """膨胀黄色掩码 r 半径（吸收坐标偏移）。"""
    H, W = mask.shape
    out = np.zeros_like(mask)
    ys, xs = np.where(mask)
    for x, y in zip(xs, ys):
        x0, x1 = max(0, x - r), min(W, x + r + 1)
        y0, y1 = max(0, y - r), min(H, y + r + 1)
        out[y0:y1, x0:x1] = True
    return out

def clean_image(path, max_size=1800, real_arr=None):
    im = Image.open(path).convert('RGB')
    arr = np.array(im)
    H, W, _ = arr.shape
    # 黄色掩码
    r, g, b = arr[:, :, 0].astype(int), arr[:, :, 1].astype(int), arr[:, :, 2].astype(int)
    yellow = (r > 180) & (g > 120) & (b < 120)
    # 需填充的黄色像素
    fill_target = np.zeros((H, W), dtype=bool)
    if real_arr is not None:
        # 权威对照：基准黄膨胀 15px 吸收坐标偏移；我独有黄 = 标注圈
        rr, gg, bb = real_arr[:, :, 0].astype(int), real_arr[:, :, 1].astype(int), real_arr[:, :, 2].astype(int)
        real_yellow = (rr > 180) & (gg > 120) & (bb < 120)
        fill_target = yellow & ~dilate(real_yellow, 15)
    else:
        # 无基准：连通域尺寸（≤max_size）
        labels = np.zeros((H, W), dtype=int)
        sizes = {}
        cur = 0
        stack = []
        for y in range(H):
            for x in range(W):
                if not yellow[y, x] or labels[y, x]: continue
                cur += 1; size = 0; stack.append((x, y)); labels[y, x] = cur
                while stack:
                    cx, cy = stack.pop(); size += 1
                    for dx, dy in ((1,0),(-1,0),(0,1),(0,-1)):
                        nx, ny = cx+dx, cy+dy
                        if 0 <= nx < W and 0 <= ny < H and yellow[ny, nx] and not labels[ny, nx]:
                            labels[ny, nx] = cur; stack.append((nx, ny))
                sizes[cur] = size
        for cid, size in sizes.items():
            if size <= max_size:
                fill_target |= (labels == cid)
    # 填充：每个黄色连通域用「边界背景色」（组件边缘非黄像素中值）填充，而非局部中值（防白/亮污染）
    labels = np.zeros((H, W), dtype=int)
    cur = 0
    stack = []
    for y in range(H):
        for x in range(W):
            if not fill_target[y, x] or labels[y, x]: continue
            cur += 1; stack.append((x, y)); labels[y, x] = cur
            while stack:
                cx, cy = stack.pop()
                for dx, dy in ((1,0),(-1,0),(0,1),(0,-1)):
                    nx, ny = cx+dx, cy+dy
                    if 0 <= nx < W and 0 <= ny < H and fill_target[ny, nx] and not labels[ny, nx]:
                        labels[ny, nx] = cur; stack.append((nx, ny))
    fill_colors = {}
    for cid in range(1, cur + 1):
        ys, xs = np.where(labels == cid)
        if len(xs) == 0: continue
        x0, x1 = max(0, xs.min() - 3), min(W - 1, xs.max() + 3)
        y0, y1 = max(0, ys.min() - 3), min(H - 1, ys.max() + 3)
        box = arr[y0:y1 + 1, x0:x1 + 1]
        by = (box[:, :, 0].astype(int) > 180) & (box[:, :, 1].astype(int) > 120) & (box[:, :, 2].astype(int) < 120)
        # 边界非黄像素（组件外圈）
        edge = ~by
        if edge.any():
            fill_colors[cid] = np.median(box[edge], axis=0).astype(np.uint8)
        else:
            fill_colors[cid] = np.array([19, 16, 14], dtype=np.uint8)
    changed = 0
    ys, xs = np.where(fill_target)
    for x, y in zip(xs, ys):
        arr[y, x] = fill_colors[labels[y, x]]
        changed += 1
    if changed:
        Image.fromarray(arr).save(path)
    return changed

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--max-size', type=int, default=1800, help='连通域面积阈值(px), 默认1800≈48px圆')
    ap.add_argument('--real-base', default=None, help='基准真实渲染根目录(权威对照剔除标注圈)')
    ap.add_argument('--screen-frames', default=None, help='screen_frames.json(safeid→屏名)')
    args = ap.parse_args()
    # 基准真实渲染索引：屏名 → 真实渲染.png
    real_map = {}
    if args.real_base and os.path.isdir(args.real_base):
        for bs in os.listdir(args.real_base):
            bdir = os.path.join(args.real_base, bs)
            if not os.path.isdir(bdir): continue
            for s in os.listdir(bdir):
                rp = os.path.join(bdir, s, '真实渲染.png')
                if os.path.exists(rp): real_map[s] = rp
    # safeid → 屏名
    id2name = {}
    if args.screen_frames and os.path.exists(args.screen_frames):
        sf = json.load(open(args.screen_frames, encoding='utf-8'))
        for f in sf.get('frames') or []:
            id2name[str(f['id']).replace(':', '_')] = f.get('name')
    total = 0
    targets = []
    if os.path.isfile(args.src) and args.src.endswith('.png'):
        targets = [args.src]
    else:
        # 扁平结构（screens/<safeid>/效果图.png）与嵌套结构（uiue/大屏/屏/效果图.png）都处理
        for root, dirs, files in os.walk(args.src):
            if '效果图.png' in files:
                targets.append(os.path.join(root, '效果图.png'))
    for png in targets:
        real_arr = None
        if real_map:
            safe = os.path.basename(os.path.dirname(png))
            name = id2name.get(safe, safe)
            if name in real_map:
                real_arr = np.array(Image.open(real_map[name]).convert('RGB'))
        c = clean_image(png, args.max_size, real_arr)
        if c:
            total += 1
            print(f'  [o] {os.path.basename(os.path.dirname(png))}: 剔除 {c} 标注像素')
    print(f'[mg_cleanannotations] 处理 {total} 屏')
    sys.exit(0)

if __name__ == '__main__':
    main()
