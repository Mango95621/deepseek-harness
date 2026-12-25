# -*- coding: utf-8 -*-
"""mg_remove_annotations.py — 从效果图移除 组件NN 黄色标注圈（扩散式 inpainting）
用法: python mg_remove_annotations.py <screens_dir> <anno.json>  # anno.json: {safeid: [[x,y],...]}
"""
import json, os, io, sys
import numpy as np
from PIL import Image
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

def inpaint(arr, mask, max_iter=120):
    H, W, _ = arr.shape
    work = arr.astype(np.int32)
    m = mask.copy()
    for _ in range(max_iter):
        if not m.any(): break
        ys, xs = np.where(m)
        changed = 0
        for y, x in zip(ys, xs):
            nbs = []
            for dy, dx in ((1,0),(-1,0),(0,1),(0,-1),(1,1),(1,-1),(-1,1),(-1,-1)):
                ny, nx = y+dy, x+dx
                if 0 <= ny < H and 0 <= nx < W and not m[ny, nx]:
                    nbs.append(work[ny, nx])
            if nbs:
                work[y, x] = np.mean(nbs, axis=0).astype(np.int32)
                m[y, x] = False
                changed += 1
        if not changed:
            for y, x in zip(*np.where(m)):
                work[y, x] = np.median(work[~m].reshape(-1, 3), axis=0).astype(np.int32)
            break
    return work.astype(np.uint8)

def process(png, boxes):
    im = Image.open(png).convert('RGB')
    arr = np.array(im)
    H, W, _ = arr.shape
    r, g, b = arr[:, :, 0].astype(int), arr[:, :, 1].astype(int), arr[:, :, 2].astype(int)
    mask = np.zeros((H, W), dtype=bool)
    import scipy.ndimage as ndi
    for (bx, by) in boxes:
        x0, x1 = max(0, bx), min(W, bx + 64)
        y0, y1 = max(0, by), min(H, by + 64)
        warm = (r[y0:y1, x0:x1] > 130) & (r[y0:y1, x0:x1] - b[y0:y1, x0:x1] > 40) & (g[y0:y1, x0:x1] - b[y0:y1, x0:x1] > 10)
        m = np.zeros((H, W), dtype=bool)
        m[y0:y1, x0:x1] = warm
        m = ndi.binary_dilation(m, iterations=3)
        m = ndi.binary_fill_holes(m)
        mask |= m
    if not mask.any(): return False
    Image.fromarray(inpaint(arr, mask)).save(png)
    return True

def main():
    root = sys.argv[1]
    anno_file = sys.argv[2]
    anno = json.load(open(anno_file, encoding='utf-8'))
    done = 0
    for safe, boxes in anno.items():
        png = os.path.join(root, safe, '效果图.png')
        if os.path.exists(png) and process(png, boxes):
            done += 1
    print(f'[mg_remove_annotations] 清理 {done} 屏效果图标注')

if __name__ == '__main__':
    main()
