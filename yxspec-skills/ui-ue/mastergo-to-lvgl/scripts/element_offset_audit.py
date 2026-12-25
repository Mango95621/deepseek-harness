#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""locate.py —— 逐元素模板匹配定位（FFT/SSD 加速版）

用真实 MasterGo 切片在效果图邻域搜索最佳落点，校准声明坐标并给出匹配分。
score = mean_{alpha>128} Σ_ch (c − e_shift)²   （用 FFT 相关一次性算全图）

用法：python3 locate.py <页面目录> [...] [--search N] [--tol N] [--fix]
"""
import json, os, sys
import numpy as np
from PIL import Image

SEARCH = 72
TOL = 8


def corr_valid(I, t):
    """valid 互相关：out[a,b] = Σ I[a+i, b+j]·t[i,j]"""
    H, W = I.shape
    h, w = t.shape
    sh, sw = H + h - 1, W + w - 1
    F = np.fft.rfft2(I, (sh, sw))
    T = np.fft.rfft2(t[::-1, ::-1], (sh, sw))
    return np.fft.irfft2(F * T, (sh, sw))[h - 1:, w - 1:]


def best_offset(eff, e2, c_rgb, mask, anchor, search):
    """在 anchor±search 内找 SSD 最小落点，返回 (dx, dy, score, n)"""
    h, w = mask.shape
    H, W = eff.shape[:2]
    cm = (c_rgb * mask[..., None]).sum(axis=2)          # (h,w)
    c2 = float((c_rgb ** 2 * mask[..., None]).sum())
    mf = mask.astype(np.float32)
    n = float(mask.sum())
    A = corr_valid(eff.sum(axis=2), cm)                  # Σ c·e
    B = corr_valid(e2, mf)                               # Σ e²
    S = c2 - 2 * A + B
    # 有效窗口
    y0 = max(0, anchor[1] - search); y1 = min(H - h, anchor[1] + search)
    x0 = max(0, anchor[0] - search); x1 = min(W - w, anchor[0] + search)
    if y1 < y0 or x1 < x0:
        return 0, 0, 1e9, 0
    sub = S[y0:y1 + 1, x0:x1 + 1]
    iy, ix = np.unravel_index(int(np.argmin(sub)), sub.shape)
    best = float(sub[iy, ix]) / max(1.0, n)
    return (x0 + ix) - anchor[0], (y0 + iy) - anchor[1], best, int(n)


def main(page, search=SEARCH, tol=TOL, fix=False):
    m = json.load(open(os.path.join(page, "manifest.json"), encoding="utf-8"))
    ui_root = os.path.abspath(os.path.join(page, "..", ".."))
    eim = np.asarray(Image.open(os.path.join(page, "效果图.png")).convert("RGB")).astype(np.float32)
    e2 = (eim ** 2).sum(axis=2)
    print(f"\n═══ {os.path.basename(page)} ═══")
    fixed, bad, ok, skipped = [], [], 0, []
    for e in m["elements"]:
        f = str(e.get("file", ""))
        if f.startswith("text:"):
            continue
        p = os.path.join(ui_root, f)
        if not os.path.exists(p):
            p = os.path.join(page, f)
        if not os.path.exists(p):
            continue
        im = Image.open(p).convert("RGBA")
        fw, fh = im.size
        x, y, w, h = (int(e[k]) for k in ("x", "y", "w", "h"))
        if abs(fw - 2 * w) <= 2 and abs(fh - 2 * h) <= 2:
            size, anchor = (w, h), (x, y)
        else:
            size = (max(1, round(fw / 2)), max(1, round(fh / 2)))
            anchor = (x + w // 2 - size[0] // 2, y + h // 2 - size[1] // 2)
        sm = im.resize(size, Image.LANCZOS)
        mask = np.asarray(sm.split()[3]) > 128
        if mask.sum() < 24:
            skipped.append((e.get("z"), e.get("name"), size, int(mask.sum())))
            continue
        rgb = np.asarray(sm.convert("RGB")).astype(np.float32)
        dx, dy, sc, n = best_offset(eim, e2, rgb, mask, anchor, search)
        az = max(0.0, best_offset(eim, e2, rgb, mask, anchor, 0)[2])
        sc = max(0.0, sc)
        imp = az ** .5 - sc ** .5
        if max(abs(dx), abs(dy)) > tol and imp > 5:
            fixed.append((e.get("z"), e.get("name"), anchor, (int(dx), int(dy)), round(az ** .5, 1), round(sc ** .5, 1)))
        else:
            ok += 1
        if az ** .5 > 60:
            bad.append((e.get("z"), e.get("name"), round(az ** .5, 1), round(sc ** .5, 1)))
    print(f"  定位一致(≤{tol}px): {ok}  需修正: {len(fixed)}  匹配差(RMSE>60): {len(bad)}  切片近乎全透明: {len(skipped)}")
    if skipped:
        print("  ── 切片近乎全透明（引用疑似指向遮罩层而非可视层）──")
        for z, nm, sz, npx in skipped:
            print(f"   z{z} {str(nm)[:26]:26s} 1x {sz} 不透明像素仅 {npx}")
    print("  ── 需修正坐标 ──")
    for z, nm, a, d, s0, s1 in fixed:
        print(f"   z{z} {str(nm)[:26]:26s} {a} → +{d}  RMSE {s0}→{s1}")
    print("  ── 匹配差（切片非本屏/被遮挡/非替换型）──")
    for z, nm, s0, s1 in sorted(bad, key=lambda r: -r[2])[:16]:
        print(f"   z{z} {str(nm)[:26]:26s} RMSE {s0} → 最佳 {s1}")


if __name__ == "__main__":
    args = sys.argv[1:]
    sp = 72; tl = 8; pages = []
    i = 0
    while i < len(args):
        if args[i] == "--search":
            sp = int(args[i + 1]); i += 2
        elif args[i] == "--tol":
            tl = int(args[i + 1]); i += 2
        else:
            pages.append(args[i]); i += 1
    for p in pages:
        main(p, sp, tl)
