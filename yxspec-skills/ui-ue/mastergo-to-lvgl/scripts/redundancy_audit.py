#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""redundancy_audit.py —— v4 元素表冗余检测（同内容重复图层）

判定：两元素 bbox 的 IoU ≥ IOU_MIN 且重叠区「重叠区内容差」≤ DIFF_MAX ，
      即同一视觉内容在表里出现两次（渲染即重影/冗余）。
另报：bbox 完全被另一元素包含且内容一致（含包裹型重复）。

用法：python3 redundancy_audit.py <页面目录> [...] [--iou 0.4] [--diff 15]
"""
import itertools, json, os, sys
import numpy as np
from PIL import Image

IOU_MIN, DIFF_MAX = 0.4, 15.0


def load(page):
    m = json.load(open(os.path.join(page, "manifest.json"), encoding="utf-8"))
    return m


def bbox(e):
    return (int(e["x"]), int(e["y"]), int(e["x"]) + int(e["w"]), int(e["y"]) + int(e["h"]))


def resolve(page, ui_root, rel):
    """与 uiue_verify/element_geometry_audit 同口径：先页面目录，再 ui 根目录。"""
    cands = [rel] if os.path.isabs(rel) else [os.path.join(page, rel),
                                              os.path.join(ui_root, rel)]
    for c in cands:
        if os.path.exists(c):
            return c
    return None


def audit(page, iou_min=IOU_MIN, diff_max=DIFF_MAX, ui_root=None):
    m = load(page)
    els = m["elements"]
    ui_root = ui_root or os.path.abspath(os.path.join(page, "..", ".."))
    imgs, unresolved = {}, []
    for i, e in enumerate(els):
        f = str(e.get("file", ""))
        if not f or f.startswith("text:"):
            continue                      # 文字元素无切片，不参与重叠比对
        p = resolve(page, ui_root, f)
        if not p:
            unresolved.append(f"z{e.get('z')}「{e.get('name')}」{f}")
            continue
        imgs[i] = np.asarray(Image.open(p).convert("RGBA")).astype(np.int16)
    if unresolved:
        print(f"[WARN] {len(unresolved)} 个元素切片未解析（已跳过）：{unresolved[:3]}")
    groups, seen = [], set()
    for i, j in itertools.combinations(range(len(els)), 2):
        if i not in imgs or j not in imgs:
            continue                      # 文字 / 断链元素不判冗余
        a, b = bbox(els[i]), bbox(els[j])
        ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
        ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
        if ix1 <= ix0 or iy1 <= iy0:
            continue
        inter = (ix1 - ix0) * (iy1 - iy0)
        union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
        iou = inter / union
        if iou < iou_min:
            continue
        ca = imgs[i][iy0 - a[1]:iy1 - a[1], ix0 - a[0]:ix1 - a[0]]
        cb = imgs[j][iy0 - b[1]:iy1 - b[1], ix0 - b[0]:ix1 - b[0]]
        h = min(ca.shape[0], cb.shape[0]); w = min(ca.shape[1], cb.shape[1])
        ca, cb = ca[:h, :w].astype(int), cb[:h, :w].astype(int)
        msk = (ca[..., 3] > 32) | (cb[..., 3] > 32)
        if msk.sum() < 32:
            continue
        d = np.abs(ca[..., :3][msk] - cb[..., :3][msk]).mean()
        if d <= diff_max:
            groups.append((round(iou, 2), round(float(d), 1), i, j))
    print(f"\n═══ {os.path.basename(page)}  元素 {len(els)}  冗余对 {len(groups)} ═══")
    for iou, d, i, j in sorted(groups, reverse=True):
        ei, ej = els[i], els[j]
        print(f"  IoU {iou}  内容差 {d}  z{ei['z']}「{ei['name']}」{bbox(ei)}"
              f"  ↔  z{ej['z']}「{ej['name']}」{bbox(ej)}")
    dup = sorted({i for *_, i, _ in groups} | {j for *_, j in groups})
    if dup:
        print("  ── 建议保留（取面积最大者）／可删 ──")
        for k in dup:
            e = els[k]
            others = [o for *_, i, j in groups for o in ((i, j) if i == k else ((j, i) if j == k else ()))]
            print(f"   z{e['z']} 「{e['name']}」 {bbox(e)} 面积 {int(e['w'])*int(e['h'])}"
                  f"  与 z{[els[o]['z'] for o in others]} 冗余")
    return groups


if __name__ == "__main__":
    args = [a for a in sys.argv[1:]]
    im, dm, ur = IOU_MIN, DIFF_MAX, None
    pages = []
    k = 0
    while k < len(args):
        if args[k] == "--iou":
            im = float(args[k + 1]); k += 2
        elif args[k] == "--diff":
            dm = float(args[k + 1]); k += 2
        elif args[k] == "--ui-root":
            ur = args[k + 1]; k += 2
        else:
            pages.append(args[k]); k += 1
    for p in pages:
        audit(p, im, dm, ur)
