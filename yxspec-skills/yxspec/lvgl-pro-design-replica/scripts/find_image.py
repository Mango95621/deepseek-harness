"""Find where a slice (a UI image) sits in a design render or a simulator capture.

Use it when the element table has no position for an image in some state (e.g. the bike
photo moves down when an island appears: 181 -> 236 or 258), when a slice carries a
transparent margin (the element table says x 564 but the image must go to 557), or to
check a capture: the found offset should equal the XML position.

Compares only the slice's (almost) opaque pixels with the render, so the background under
the transparent parts does not matter.

  python find_image.py ui/images/qt_bike.png 效果图.png --x 540,600 --y 150,300
  python find_image.py "设计稿/图片/qt_x.png" 效果图.png --half      # @2x slice: downscale first

Output: best offset x,y with the mean error (0 = pixel exact; < 3 = same image), and the
next candidates. Keep the search window small (the search is brute force).
"""
import argparse
import sys

import numpy as np
from PIL import Image


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("slice")
    ap.add_argument("render")
    ap.add_argument("--x", default="0,9999", help="search range of the left edge, e.g. 540,600")
    ap.add_argument("--y", default="0,9999", help="search range of the top edge")
    ap.add_argument("--half", action="store_true", help="the slice is @2x: LANCZOS to half size first")
    ap.add_argument("--alpha", type=float, default=0.9, help="slice pixels with alpha above this are compared")
    args = ap.parse_args()

    im = Image.open(args.slice).convert("RGBA")
    if args.half:
        im = im.resize((im.width // 2, im.height // 2), Image.LANCZOS)
    s = np.array(im).astype(float)
    mask = s[..., 3] / 255.0 > args.alpha
    if not mask.any():
        raise SystemExit("the slice has no opaque pixels; lower --alpha")
    ref = s[..., :3][mask]
    r = np.array(Image.open(args.render).convert("RGB")).astype(float)
    h, w = s.shape[:2]
    x0, x1 = (int(v) for v in args.x.split(","))
    y0, y1 = (int(v) for v in args.y.split(","))
    x1, y1 = min(x1, r.shape[1] - w), min(y1, r.shape[0] - h)
    res = []
    for y in range(max(0, y0), y1 + 1):
        for x in range(max(0, x0), x1 + 1):
            e = np.abs(r[y:y + h, x:x + w][mask] - ref).mean()
            res.append((e, x, y))
    if not res:
        raise SystemExit("empty search window")
    res.sort()
    e, x, y = res[0]
    print(f"{args.slice}: {w}x{h}, best x={x} y={y}  mean error {e:.2f}")
    for e, x, y in res[1:4]:
        print(f"    next: x={x} y={y}  mean error {e:.2f}")


if __name__ == "__main__":
    main()
