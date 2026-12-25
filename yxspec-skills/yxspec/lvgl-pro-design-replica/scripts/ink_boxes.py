"""Ink bounding boxes (pixels that differ from the page background) and the
brightest ink color inside given regions of an image.

Use it to measure a design render (text/icon positions and colors to copy into
the XML) and, with --ref, to compare a simulator capture against the design
element by element: images and style-drawn shapes should match exactly, text
within a couple of pixels (fonts differ).

usage:
  python ink_boxes.py IMAGE x0,y0,x1,y1 [x0,y0,x1,y1 ...] [--ref REF_IMAGE] [--thr 40] [--bg X,Y] [--split GAP | --rows GAP]

  --ref    measure the same regions in REF_IMAGE too and print the delta (IMAGE - REF)
  --thr    channel difference to the background that counts as ink (default 40)
  --bg     pixel whose color is the background of each image (default 5,200)
  --split  list each group of ink separated by at least GAP empty columns (one line of
           text split into its parts, e.g. "Trip" / "000.0" / "km" in a status bar);
           use 1-3 for glyphs, 4-8 for words
  --rows   the same split top to bottom: each band of rows separated by at least GAP empty
           rows (a vertical stack, e.g. an island: icon / title / text / buttons / labels)

Tips: keep each region to one element (the region must not catch a neighbour's ink);
a peak color like #e8e8e8 / #a3a3a3 on a #181818 page is white at 90% / 60% opacity.
"""
import argparse
import sys

import numpy as np
from PIL import Image


def ink_mask(arr, box, thr, bg):
    x0, y0, x1, y1 = box
    reg = arr[y0:y1 + 1, x0:x1 + 1]
    return reg, np.abs(reg - bg).max(axis=2) > thr


def peak(reg, m):
    px = reg[m]
    return "#%02x%02x%02x" % tuple(px[px.sum(axis=1).argmax()])


def ink(arr, box, thr, bg):
    reg, m = ink_mask(arr, box, thr, bg)
    ys, xs = np.nonzero(m)
    if not len(xs):
        return None, None
    return (box[0] + int(xs.min()), box[1] + int(ys.min()), box[0] + int(xs.max()), box[1] + int(ys.max())), peak(reg, m)


def groups(arr, box, thr, bg, gap, rows=False):
    reg, m = ink_mask(arr, box, thr, bg)
    if rows:   # split top to bottom: work on the transposed mask, swap back at the end
        return [((b[1], b[0], b[3], b[2]), c) for b, c in
                groups_mask(reg.transpose(1, 0, 2), m.T, (box[1], box[0]), gap)]
    return groups_mask(reg, m, box, gap)


def groups_mask(reg, m, box, gap):
    cols = m.any(axis=0)
    runs, start, last = [], None, None
    for i, c in enumerate(cols):
        if c:
            if start is None:
                start = i
            last = i
        elif start is not None and i - last >= gap:
            runs.append((start, last))
            start = None
    if start is not None:
        runs.append((start, last))
    out = []
    for s, e in runs:
        sub = m[:, s:e + 1]
        ys = np.nonzero(sub.any(axis=1))[0]
        out.append(((box[0] + s, box[1] + int(ys.min()), box[0] + e, box[1] + int(ys.max())),
                    peak(reg[:, s:e + 1], sub)))
    return out


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("regions", nargs="+")
    ap.add_argument("--ref")
    ap.add_argument("--thr", type=int, default=40)
    ap.add_argument("--bg", default="5,200")
    ap.add_argument("--split", type=int, default=0)
    ap.add_argument("--rows", type=int, default=0)
    args = ap.parse_args()

    bx, by = (int(v) for v in args.bg.split(","))
    img = np.array(Image.open(args.image).convert("RGB")).astype(int)
    ref = np.array(Image.open(args.ref).convert("RGB")).astype(int) if args.ref else None

    for r in args.regions:
        box = tuple(int(v) for v in r.split(","))
        if args.split or args.rows:
            gap, rows = (args.rows, True) if args.rows else (args.split, False)
            print(f"{r}:")
            for b, color in groups(img, box, args.thr, img[by, bx], gap, rows):
                print(f"    ink {b} peak {color}")
            if ref is not None:
                print("  ref:")
                for b, color in groups(ref, box, args.thr, ref[by, bx], gap, rows):
                    print(f"    ink {b} peak {color}")
            continue
        b, color = ink(img, box, args.thr, img[by, bx])
        line = f"{r:22s} ink {b} peak {color}"
        if ref is not None:
            rb, rcolor = ink(ref, box, args.thr, ref[by, bx])
            delta = tuple(b[i] - rb[i] for i in range(4)) if b and rb else None
            line += f" | ref {rb} peak {rcolor} | delta {delta}"
        print(line)


if __name__ == "__main__":
    main()
