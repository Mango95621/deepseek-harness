#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""组装验收：按 manifest 坐标合成期望图，与官方 组装渲染.png 做像素差比对。

用法:
  python verify_render.py --src <切图目录> --staging <stage_mastergo_assets 输出目录> \
      [--official <组装渲染.png 路径>] [--threshold 2.0]

stdout 末行输出 JSON: {mean_abs_diff, pass, composite, official}
pass 判据：mean_abs_diff <= threshold（255 满量纲；实测正常 < 2.0）。
"""
import argparse, json, os

from PIL import Image, ImageChops


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--staging", required=True)
    ap.add_argument("--official")
    ap.add_argument("--threshold", type=float, default=2.0)
    args = ap.parse_args()

    with open(os.path.join(args.src, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    xy = {e["z"]: (int(e["x"]), int(e["y"])) for e in manifest["elements"]}
    w = int(manifest["canvas"]["w"])
    h = int(manifest["canvas"]["h"])

    with open(os.path.join(args.staging, "import_list.json"), encoding="utf-8") as f:
        layers = json.load(f)

    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 255))
    for layer in sorted(layers, key=lambda l: l["z"]):
        im = Image.open(layer["path"]).convert("RGBA")
        x, y = xy[layer["z"]]
        canvas.alpha_composite(im, (x, y))
    expected = canvas.convert("RGB")
    composite_path = os.path.join(args.staging, "expected_composite.png")
    expected.save(composite_path)

    official_path = args.official or os.path.join(args.src, "组装渲染.png")
    official = Image.open(official_path).convert("RGB")
    if official.size != expected.size:
        official = official.resize(expected.size)

    diff = ImageChops.difference(expected, official)
    hist = diff.histogram()
    total = expected.size[0] * expected.size[1] * 3
    mean = sum(i * (hist[i] + hist[256 + i] + hist[512 + i]) for i in range(256)) / total
    print(json.dumps({"mean_abs_diff": round(mean, 3), "pass": mean <= args.threshold,
                      "composite": composite_path, "official": official_path,
                      "note": "mean<=threshold 视为坐标/素材还原正确"},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()
