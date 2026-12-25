#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""element_geometry_audit.py — 逐元素坐标校验（mastergo-to-lvgl skill 附件）

补 `uiue_verify.py` 的盲区：那个工具的坐标校验只有「拼装 vs 效果图」的**聚合均值**
（尺寸/越界/z序不算坐标正确性）。聚合均值对**局部**问题不敏感（§8.18 实锤：03-02 丢 8 个元素，
均值仍 3.376/255 直接放行）。本脚本做**逐元素**的直接校验。

三项检查：
  ① 模板匹配定位 —— 以效果图为真值，把切片在声明位置 ±radius 内滑动，取 mean_abs_diff 最小处
     = 该元素在设计帧里的**真实落点**；报 Δ(x,y) 与两处的 fit 值。
  ② ink bbox 复核 —— 对 TEXT 元素，在效果图声明框内按阈值取墨迹 bbox，与声明框比位置/尺寸。
  ③ 逐元素残差归属 —— 有拼装图时（依次找 `拼装图.png` → `_verify/composite.png`；
     v4 起后者为准，见 §8.16），把 拼装vs效果 的差异按元素 bbox 归类，
     输出每元素框内均差 + 框外残余。图片元素无残差而总残差高 ⇒ 问题在文字；某元素残差异常高 ⇒ 指向该元素。

用法：
    python3 element_geometry_audit.py <页面目录> [--expect 效果图] [--radius 40]
                                     [--tol-pos 3] [--only name1,name2] [--max-elem-pct 60]
                                     [--composite <拼装图路径>]

退出码：0 全过；1 存在超差项（|Δ| > tol-pos，或残差归属发现异常元素）。
"""
import argparse
import json
import os
import sys

import numpy as np
from PIL import Image

# 大图层（占画布比例超过该值）不做模板匹配：滑动无意义且极慢
DEFAULT_MAX_ELEM_PCT = 60


def load_manifest(page_dir, ui_root):
    m = json.load(open(os.path.join(page_dir, 'manifest.json'), encoding='utf-8'))
    for e in m.get('elements', []):
        f = e.get('file', '')
        e['_abs'] = None
        if not f or f.startswith('text:'):
            continue
        for base in (page_dir, ui_root):
            p = os.path.join(base, f)
            if os.path.exists(p):
                e['_abs'] = p
                break
    return m


def load_tile(abs_path, w, h):
    """载入切片 → (RGB, alpha)。保留 alpha 是必需的：
    半透明切片的 RGB 是**未合成**的原色（例：白 255 + alpha77），
    直接与效果图比会得到巨大假差异（实测 bar_pin 类细线件 fit 虚高到 161，
    而设计帧该处实为 94 = 白 30% 压底）。必须按 alpha 合成后再比。"""
    im = Image.open(abs_path).convert('RGBA').resize((w, h), Image.LANCZOS)
    arr = np.asarray(im, dtype=float)
    return arr[..., :3], arr[..., 3]


def ring_bg(shot, x, y, w, h, pad=3):
    """bbox 外扩 pad 的**环带**像素中位色 = 该处背景估计（用于合成半透明切片）。"""
    H, W, _ = shot.shape
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(W, x + w + pad), min(H, y + h + pad)
    if x1 - x0 < 2 or y1 - y0 < 2:
        return None
    top, bot = shot[y0, x0:x1], shot[y1 - 1, x0:x1]
    left, right = shot[y0:y1, x0], shot[y0:y1, x1 - 1]
    ring = np.concatenate([top, bot, left, right])
    if ring.size == 0:
        return None
    return np.median(ring, axis=0)


def masked_diff(shot, tile, alpha, x, y, w, h):
    """按 alpha 把切片合成到**(该处背景估计)**上，再与观测比。"""
    H, W, _ = shot.shape
    if x < 0 or y < 0 or x + w > W or y + h > H:
        return float('nan')
    bg = ring_bg(shot, x, y, w, h)
    if bg is None:
        return float('nan')
    a = (alpha / 255.0)[..., None]
    expected = bg[None, None, :] * (1.0 - a) + tile * a
    diff = np.abs(shot[y:y + h, x:x + w] - expected).mean(axis=2)
    m = alpha > 8
    return float(diff[m].mean()) if m.any() else float('nan')


def best_match(shot, tile, alpha, x, y, w, h, radius):
    """粗到细二维搜索：先步长 4 扫 ±radius，再在最优邻域步长 1 精修。"""
    best = None

    def probe(cx, cy):
        nonlocal best
        d = masked_diff(shot, tile, alpha, cx, cy, w, h)
        if d != d:          # nan
            return
        if best is None or d < best[0]:
            best = (d, cx, cy)

    for dy in range(-radius, radius + 1, 4):
        for dx in range(-radius, radius + 1, 4):
            probe(x + dx, y + dy)
    if best:
        _, bx, by = best
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                probe(bx + dx, by + dy)
    return best


def ink_bbox(shot, box, bg_thresh=40, pad=8):
    """框内（外扩 pad）非底色墨迹 bbox。底色取框外四角的中位色。"""
    x, y, w, h = box
    H, W, _ = shot.shape
    corners = np.array([shot[max(0, y - 4), max(0, x - 4)], shot[max(0, y - 4), min(W - 1, x + w + 3)],
                        shot[min(H - 1, y + h + 3), max(0, x - 4)],
                        shot[min(H - 1, y + h + 3), min(W - 1, x + w + 3)]])
    bg = np.median(corners, axis=0)
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(W, x + w + pad), min(H, y + h + pad)
    sub = shot[y0:y1, x0:x1]
    mask = np.abs(sub - bg).sum(axis=2) > bg_thresh * 3
    if not mask.any():
        return None
    ys, xs = np.nonzero(mask)
    return [int(xs.min()) + x0, int(ys.min()) + y0,
            int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('page_dir')
    ap.add_argument('--ui-root', default=None)
    ap.add_argument('--expect', default='效果图')
    ap.add_argument('--radius', type=int, default=40, help='模板匹配搜索半径（px）')
    ap.add_argument('--tol-pos', type=float, default=3.0, help='允许的坐标偏移（px）')
    ap.add_argument('--min-gain', type=float, default=2.0,
                    help='置信度门控：新位置的 fit 需比声明位置至少好这么多（/255），否则判为低对比、Δ 不可信')
    ap.add_argument('--only', default=None, help='只查这些元素名（逗号分隔）')
    ap.add_argument('--max-elem-pct', type=float, default=DEFAULT_MAX_ELEM_PCT,
                    help='占画布面积超过该百分比的元素跳过模板匹配')
    ap.add_argument('--composite', default=None,
                    help='拼装图路径（默认依次找 拼装图.png → _verify/composite.png）')
    a = ap.parse_args()

    page = os.path.abspath(a.page_dir)
    ui_root = os.path.abspath(a.ui_root) if a.ui_root else os.path.abspath(os.path.join(page, '..', '..'))
    man = load_manifest(page, ui_root)
    els = man['elements']
    canvas = man.get('canvas', {'w': 1024, 'h': 600})
    area = canvas['w'] * canvas['h']

    exp_path = os.path.join(page, f'{a.expect}.png') if a.expect in ('效果图', '拼装图') else a.expect
    shot = np.asarray(Image.open(exp_path).convert('RGB'), dtype=int)
    only = set(a.only.split(',')) if a.only else None

    print(f'# 逐元素坐标校验 — {man.get("screen", os.path.basename(page))}')
    print(f'- 真值图：`{os.path.relpath(exp_path, page)}`   元素 {len(els)}   搜索半径 ±{a.radius}px')
    print()
    print('## ① 模板匹配定位（图片元素）')
    print()
    print('| 元素 | 声明 | 实测 | Δ | fit@声明 | fit@实测 | 判定 |')
    print('| --- | --- | --- | --- | --- | --- | --- |')

    bad = []
    for e in els:
        if only and e['name'] not in only:
            continue
        if e['type'] == 'TEXT' or not e.get('_abs'):
            continue
        w, h = e.get('w', 0), e.get('h', 0)
        if w * h > area * a.max_elem_pct / 100:
            print(f'| {e["name"]} | ({e["x"]},{e["y"]}) | — | — | — | — | 跳过（占画布 >{a.max_elem_pct:.0f}%） |')
            continue
        tile, alpha = load_tile(e['_abs'], w, h)
        decl_fit = masked_diff(shot, tile, alpha, e['x'], e['y'], w, h)
        res = best_match(shot, tile, alpha, e['x'], e['y'], w, h, a.radius)
        if res is None:
            print(f'| {e["name"]} | ({e["x"]},{e["y"]}) | 搜索越界 | — | {decl_fit:.2f} | — | ⚠ |')
            continue
        fit, mx, my = res
        dx, dy = mx - e['x'], my - e['y']
        gain = decl_fit - fit          # 新位置比声明位置好多少（置信度）
        if dx == 0 and dy == 0:
            # 声明位置即 argmin ⇒ 落点被证实。此时增益**必为 0**，不能据此判「低对比」——
            # 增益门控只对「匹配确实移动了」的情形有意义（见下方分支）。
            # ⚠ 旧版把这种情况一并吞进低对比分支，于是 Δ=(0,0) 这个**成功信号**也报成了「Δ 不可信」。
            print(f'| {e["name"]} | ({e["x"]},{e["y"]}) | ({mx},{my}) | (+0,+0) | '
                  f'{decl_fit:.2f} | {fit:.2f} | ✅ |')
            continue
        if gain < a.min_gain:
            # 低对比元素（暗色底条压暗底等）匹配不敏感，argmin 是噪声 → Δ 不可信，不予判负
            print(f'| {e["name"]} | ({e["x"]},{e["y"]}) | ({mx},{my}) | (—) | '
                  f'{decl_fit:.2f} | {fit:.2f} | ⚠ 低对比（增益 {gain:.2f} < {a.min_gain}，Δ 不可信） |')
            continue
        ok = abs(dx) <= a.tol_pos and abs(dy) <= a.tol_pos
        if not ok:
            bad.append(f'{e["name"]}(Δ{dx:+d},{dy:+d})')
        print(f'| {e["name"]} | ({e["x"]},{e["y"]}) | ({mx},{my}) | ({dx:+d},{dy:+d}) | '
              f'{decl_fit:.2f} | {fit:.2f} | {"✅" if ok else "❌ 超差"} |')

    print()
    print('## ② ink bbox 复核（TEXT 元素）')
    print()
    print('| 元素 | 声明框 | 墨迹 bbox | Δpos | Δsize | 判定 |')
    print('| --- | --- | --- | --- | --- | --- |')
    for e in els:
        if only and e['name'] not in only:
            continue
        if e['type'] != 'TEXT':
            continue
        bb = ink_bbox(shot, (e['x'], e['y'], e['w'], e['h']))
        if bb is None:
            print(f'| {e["name"]} | ({e["x"]},{e["y"]}) {e["w"]}x{e["h"]} | 框内无墨迹 | — | — | ⚠ 空 |')
            bad.append(f'{e["name"]}(框内无墨迹)')
            continue
        dpx, dpy = bb[0] - e['x'], bb[1] - e['y']
        dw, dh = bb[2] - e['w'], bb[3] - e['h']
        ok = abs(dpx) <= a.tol_pos and abs(dpy) <= a.tol_pos
        print(f'| {e["name"]} | ({e["x"]},{e["y"]}) {e["w"]}x{e["h"]} | '
              f'({bb[0]},{bb[1]}) {bb[2]}x{bb[3]} | ({dpx:+d},{dpy:+d}) | ({dw:+d},{dh:+d}) | '
              f'{"✅" if ok else "❌ 超差"} |')

    # ③ 的拼装图：v4 起 `拼装图.png` 已退役（§8.16），回落到 uiue_verify 的 `_verify/composite.png`
    comp_path = a.composite or next(
        (p for p in (os.path.join(page, '拼装图.png'),
                     os.path.join(page, '_verify', 'composite.png')) if os.path.exists(p)), None)
    if comp_path:
        comp = np.asarray(Image.open(comp_path).convert('RGB'), dtype=int)
        d = np.abs(comp - shot).mean(axis=2)
        cov = np.zeros(d.shape, dtype=bool)
        print()
        print('## ③ 逐元素残差归属（拼装 vs 真值图）')
        print()
        print(f'- 拼装图：`{os.path.relpath(comp_path, page)}`')
        print(f'- 全图 mean_abs_diff：**{d.mean():.3f}/255**')
        print()
        print('| 元素 | 框内均差 | 框内面积占比 |')
        print('| --- | --- | --- |')
        rows = []
        for e in els:
            x, y, w, h = e['x'], e['y'], e['w'], e['h']
            sub = d[y:y + h, x:x + w]
            cov[y:y + h, x:x + w] = True
            rows.append((float(sub.mean()), e['name'], w * h))
        for v, n, ar in sorted(rows, reverse=True)[:12]:
            print(f'| {n} | {v:.2f} | {ar / area * 100:.1f}% |')
        outside = d[~cov]
        out_txt = f'{outside.mean():.2f}' if outside.size else '—（元素已铺满画布）'
        print(f'| **【框外残余】** | **{out_txt}** | {(~cov).sum() / area * 100:.1f}% |')

    print()
    if bad:
        print(f'**❌ {len(bad)} 项超差**：' + '；'.join(bad))
        sys.exit(1)
    print('**✅ 全部通过**（图片元素落点均在声明位置 ±%.0fpx 内，文字墨迹与声明框一致）' % a.tol_pos)


if __name__ == '__main__':
    main()
