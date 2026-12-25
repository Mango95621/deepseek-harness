"""Put the captures of one simcap.ps1 run on one image, numbered, to check every step at once.

simcap.ps1 writes <prefix>_0.png (start), <prefix>_1.png (after key 1) ...; this makes
<prefix>_sheet.png with each capture scaled down and labelled with its step number and
key, so one Read of the sheet shows whether every key led to the expected state.

  python contact_sheet.py C:\\tmp\\cap\\run [--keys ENTER,DOWN,ESC] [--cols 4] [--scale 0.5]
"""
import argparse
import glob
import os
import re

from PIL import Image, ImageDraw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("prefix", help="the -OutPrefix given to simcap.ps1")
    ap.add_argument("--keys", default="", help="the -Keys given to simcap.ps1, to label the steps")
    ap.add_argument("--cols", type=int, default=4)
    ap.add_argument("--scale", type=float, default=0.5)
    args = ap.parse_args()

    files = []
    for f in glob.glob(args.prefix + "_*.png"):
        m = re.fullmatch(re.escape(os.path.basename(args.prefix)) + r"_(\d+)\.png", os.path.basename(f))
        if m:
            files.append((int(m.group(1)), f))
    files.sort()
    if not files:
        raise SystemExit(f"no captures {args.prefix}_<n>.png")
    keys = ["start"] + [k for k in args.keys.split(",") if k]

    first = Image.open(files[0][1])
    w, h = int(first.width * args.scale), int(first.height * args.scale)
    rows = (len(files) + args.cols - 1) // args.cols
    sheet = Image.new("RGB", (args.cols * w, rows * (h + 18)), (255, 0, 255))
    d = ImageDraw.Draw(sheet)
    for i, (n, f) in enumerate(files):
        x, y = (i % args.cols) * w, (i // args.cols) * (h + 18)
        sheet.paste(Image.open(f).convert("RGB").resize((w, h), Image.LANCZOS), (x, y + 18))
        label = f"{n}: {keys[n]}" if n < len(keys) else str(n)
        d.rectangle([x, y, x + w - 1, y + 17], fill=(0, 0, 0))
        d.text((x + 4, y + 3), label, fill=(255, 255, 0))
    out = args.prefix + "_sheet.png"
    sheet.save(out)
    print(out, f"{len(files)} captures")


if __name__ == "__main__":
    main()
