"""Compute lv_label position / size / font size / letter spacing from a design's text ink box.

LVGL's tiny_ttf (stb_truetype) lays text out differently from the design tool, so
guessing label coordinates costs a build-and-capture round per try. This script models
the LVGL layout of a TTF font (checked against the simulator: Latin and digits match
exactly, CJK within 1px) so the first build already lands on the design.

Measure the design ink box first (ink_boxes.py DESIGN.png x0,y0,x1,y1 [--split 4]),
then:

  # which font size / letter spacing fits this text? (prints the best candidates)
  python label_fit.py --font ui/fonts/simhei.ttf --text "单次里程" --box 41,214,118,232

  # label coordinates for a chosen size, left aligned (default)
  python label_fit.py --font ui/fonts/simhei.ttf --text "km" --box 213,216,237,230 --size 22 --ls 2

  # centered / right aligned label of a fixed width (data labels whose text changes)
  python label_fit.py --font ... --text "110" --box 289,181,518,286 --size 156 --ls 9 --align center --width 300
  python label_fit.py --font ... --text "3.2" --box 136,383,177,407 --size 36 --ls -4 --align right --width 64

  # coordinates inside a container at (100,376) (children use parent-relative coords)
  ... --origin 100,376

Output: the lv_label attributes to paste (x, y, width, height, align, letter space),
the predicted ink box and its delta to the design box.

Model (LVGL 9 lv_tiny_ttf.c + lv_draw_label.c):
  scale = size / unitsPerEm
  line_height = int(scale * (ascender - descender + lineGap))          (hhea table)
  base_line   = int(scale * (lineGap - descender))
  baseline y  = label.y + line_height - base_line; glyph bitmaps sit 1px higher
  advance     = int(scale * advanceWidth + 0.5) per glyph, + letter_space between glyphs
Known calibration: simhei 20px CJK renders 1px higher than the model (applied
automatically, printed as a note). Verify a new font once against a capture.
"""
import argparse
import os
import re
import struct
import sys

from PIL import Image, ImageDraw, ImageFont
import numpy as np

CJK = re.compile(r"[　-鿿＀-￯]")


def ttf_metrics(path):
    """unitsPerEm, ascender, descender, lineGap from the head / hhea tables (font 0 of a .ttc)."""
    with open(path, "rb") as f:
        data = f.read()
    off = 0
    if data[:4] == b"ttcf":
        off = struct.unpack(">I", data[12:16])[0]
    num = struct.unpack(">H", data[off + 4:off + 6])[0]
    tables = {}
    for i in range(num):
        rec = off + 12 + 16 * i
        tag = data[rec:rec + 4].decode("latin-1")
        tables[tag] = struct.unpack(">I", data[rec + 8:rec + 12])[0]
    upem = struct.unpack(">H", data[tables["head"] + 18:tables["head"] + 20])[0]
    asc, desc, gap = struct.unpack(">hhh", data[tables["hhea"] + 4:tables["hhea"] + 10])
    return upem, asc, desc, gap


class LvFont:
    def __init__(self, path, size):
        self.path, self.size = path, size
        self.upem, self.asc, self.desc, self.gap = ttf_metrics(path)
        s = size / self.upem
        self.line_height = int(s * (self.asc - self.desc + self.gap))
        self.base_line = int(s * (self.gap - self.desc))
        self.baseline = self.line_height - self.base_line
        self.font = ImageFont.truetype(path, size)
        self._unit_font = ImageFont.truetype(path, self.upem)   # advances in font units
        self.scale = s

    def adv(self, ch):
        return int(self.scale * self._unit_font.getlength(ch) + 0.5)

    def advance(self, text, ls=0):
        w = sum(self.adv(c) for c in text)
        return w + ls * (len(text) - 1) if text else 0

    def ink(self, text, ls=0, thr=100):
        """Ink box relative to the label's top-left corner (left aligned, one line)."""
        W = int(self.size * 1.3 * len(text) + abs(ls) * len(text) + 40)
        H = self.size * 2 + 40
        im = Image.new("L", (W, H), 0)
        d = ImageDraw.Draw(im)
        x = 10
        for ch in text:
            d.text((x, 10 + self.baseline - 1), ch, font=self.font, fill=255, anchor="ls")
            x += self.adv(ch) + ls
        a = np.array(im)
        ys, xs = np.nonzero(a > thr)
        if not len(xs):
            return None
        box = [int(xs.min()) - 10, int(ys.min()) - 10, int(xs.max()) - 10, int(ys.max()) - 10]
        if self.size == 20 and CJK.search(text) and "simhei" in os.path.basename(self.path).lower():
            box[1] -= 1   # calibration: simhei 20px CJK tops are 1px higher in the simulator
        return tuple(box)


def place(f, text, ls, box, align, width):
    """Label x, y, width for the text's ink to land on the design ink box."""
    ink = f.ink(text, ls)
    adv = f.advance(text, ls)
    X0, Y0, X1, Y1 = box
    y = Y0 - ink[1]
    if align == "left":
        w = width or adv + 4
        x = X0 - ink[0]
        start = x
    elif align == "right":
        w = width or adv + 4
        x = X1 - ink[2] - (w - adv)
        start = x + w - adv
    else:
        w = width or adv + 8
        cx = (X0 + X1) / 2
        start = round(cx - (ink[0] + ink[2]) / 2)
        x = start - (w - adv) // 2
    pred = (start + ink[0], y + ink[1], start + ink[2], y + ink[3])
    return x, y, w, pred


def fmt_label(text, x, y, w, h, align, ls):
    a = f' style_text_align="{align}"' if align != "left" else ""
    l = f' style_text_letter_space="{ls}"' if ls else ""
    return f'<lv_label x="{x}" y="{y}" width="{w}" height="{h}" text="{text}"{a}{l}>'


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--font", required=True, help="TTF used by the tiny_ttf font (e.g. ui/fonts/simhei.ttf)")
    ap.add_argument("--text", required=True)
    ap.add_argument("--box", required=True, help="design ink box x0,y0,x1,y1 (inclusive, screen coords)")
    ap.add_argument("--size", type=int, help="font size; omit to get suggestions")
    ap.add_argument("--ls", type=int, default=0, help="letter spacing (style_text_letter_space)")
    ap.add_argument("--align", choices=["left", "center", "right"], default="left")
    ap.add_argument("--width", type=int, help="label width (needed for center/right data labels)")
    ap.add_argument("--origin", default="0,0", help="parent container screen position, e.g. 30,158")
    ap.add_argument("--max-ls", type=int, default=3,
                    help="largest |letter spacing| to suggest (bigger looks spaced out)")
    args = ap.parse_args()

    box = tuple(int(v) for v in args.box.split(","))
    ox, oy = (int(v) for v in args.origin.split(","))
    W, H = box[2] - box[0] + 1, box[3] - box[1] + 1
    n = len(args.text) - 1

    if args.size is None:
        lo, hi = max(6, int(H * 0.6)), int(H * 2.2) + 4
        cands = []
        for s in range(lo, hi + 1):
            f = LvFont(args.font, s)
            ink = f.ink(args.text)
            if not ink:
                continue
            h, w = ink[3] - ink[1] + 1, ink[2] - ink[0] + 1
            ls_exact = round((W - w) / n) if n else 0
            ls = max(-args.max_ls, min(args.max_ls, ls_exact))
            cands.append((abs(h - H), abs(w + ls * n - W), s, h, w, ls, ls_exact))
        cands.sort()
        print(f"design ink {W}x{H}. Best sizes (height first, then width with |ls| <= {args.max_ls}):")
        for dh, dw, s, h, w, ls, lse in cands[:4]:
            note = f" (exact width needs ls {lse})" if lse != ls else ""
            print(f"  size {s:3d}: ink {w}x{h} -> with ls {ls:+d} width {w + ls * n}{note}")
        print("Then rerun with --size N [--ls L] [--align ...] to get the coordinates.")
        return

    f = LvFont(args.font, args.size)
    x, y, w, pred = place(f, args.text, args.ls, box, args.align, args.width)
    h = f.line_height
    delta = tuple(pred[i] - box[i] for i in range(4))
    print(f"font {os.path.basename(args.font)} {args.size}px: line height {h}, text advance {f.advance(args.text, args.ls)}")
    if args.size == 20 and CJK.search(args.text) and "simhei" in args.font.lower():
        print("note: simhei 20px CJK calibration applied (ink 1px higher than the plain model)")
    print(f"label (screen) x={x} y={y} width={w} height={h}")
    if (ox, oy) != (0, 0):
        print(f"label (inside parent at {ox},{oy}) x={x - ox} y={y - oy}")
    print(f"predicted ink {pred}  design {box}  delta {delta}")
    print(fmt_label(args.text, x - ox, y - oy, w, h, args.align, args.ls))
    if args.width and args.width < f.advance(args.text, args.ls):
        print("WARNING: width is smaller than the text: the label would wrap or clip", file=sys.stderr)


if __name__ == "__main__":
    main()
