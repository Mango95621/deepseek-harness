#!/usr/bin/env python3
"""approx_ingest.py —— 切图近似去重入库(md5 噪声免疫版)。

教训(lessons.md 空调域):同名切图跨屏 md5 全不同但像素级相同(导出噪声 ≤8 灰度)。
本工具按「名字分组 → 组内像素近似聚类」入库:
  聚类判定:同尺寸 且 (灰度差>8 的像素占比 < 1%) → 同图
  每聚类入库一张:第 1 聚类用原名,第 2 聚类 `<名>_v2`,以此类推(真状态图语义由 XML 侧标注)
  不同尺寸的同名图按尺寸独立聚类(尺寸是元素表真值,不可能同图)
输出:入库清单 + JSON 映射表(屏/原名 → 入库名)供 XML 生成消费。

用法:
  python3 approx_ingest.py --uiue <parsed_ui_ue域目录> --out <工程ui/images目录> \
      [--map-out <映射.json>] [--gray-thr 8] [--ratio 0.01]
"""
import argparse
import hashlib
import json
import os
import re
from collections import defaultdict
from pathlib import Path

from PIL import Image

import sys
sys.path.insert(0, str(Path(__file__).parent))
from normalize_slices import ROW_RE  # 元素表行解析(真值尺寸)


def load_rgba(p):
    return Image.open(p).convert("RGBA")


def approx_equal(a_img, b_img, gray_thr=8, ratio=0.01):
    """同尺寸 + 差异像素(灰度差>thr,忽略全透明区)占比 < ratio → 同图"""
    if a_img.size != b_img.size:
        return False
    da, db = a_img.getdata(), b_img.getdata()
    n = len(da)
    if n == 0:
        return True
    diff = 0
    opaque = 0
    for (ra, ga, ba, aa), (rb, gb, bb, ab) in zip(da, db):
        if aa < 8 and ab < 8:
            continue
        opaque += 1
        if abs(ra - rb) > gray_thr or abs(ga - gb) > gray_thr or abs(ba - bb) > gray_thr or abs(aa - ab) > gray_thr:
            diff += 1
            if diff / max(opaque, 1) >= ratio:
                return False
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--uiue", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--map-out", default="")
    ap.add_argument("--gray-thr", type=int, default=8)
    ap.add_argument("--ratio", type=float, default=0.01)
    args = ap.parse_args()

    uiue = Path(args.uiue)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    # 收集:切图名 → [(屏, 路径, 真值尺寸)]
    items = defaultdict(list)
    for s in sorted(os.listdir(uiue)):
        img_dir = uiue / s / "图片"
        md = uiue / s / (s + ".md")
        if not img_dir.is_dir() or not md.exists():
            continue
        truth = {}
        for m in ROW_RE.finditer(md.read_text(encoding="utf-8")):
            truth[m.group(1).strip()] = (int(m.group(5)), int(m.group(6)))
        for f in sorted(os.listdir(img_dir)):
            if not f.endswith(".png"):
                continue
            name = f[:-4].replace(" ", "_")  # 铁律③:空格转下划线
            items[name].append((s, img_dir / f, truth.get(f[:-4])))

    # 跨域 manifest:同名(或近似)图的内容指纹登记,冲突时自动域后缀
    manifest_p = Path(args.out).parent / "ingest-manifest.json"
    manifest = json.load(open(manifest_p, encoding="utf-8")) if manifest_p.exists() else {}
    dom_sfx = re.sub(r"^qa_", "", uiue.name)

    # hashlib 快路径:同 md5 必同图
    md5_cache = {}
    clusters = {}   # 入库名 → 代表路径
    mapping = {}    # "屏/原名" → 入库名
    stats = {"files": 0, "kept": 0, "approx_merged": 0, "variants": 0}

    for name, occ in sorted(items.items()):
        groups = []  # [(代表img, 代表路径, [成员], 代表md5)]
        for scr, p, truth in occ:
            key = hashlib.md5(p.read_bytes()).hexdigest()
            placed = False
            for g in groups:
                if key == g[3]:
                    g[2].append((scr, p, truth))
                    placed = True
                    break
            if not placed:
                img = load_rgba(p)
                for g in groups:
                    if g[0].size == img.size and approx_equal(g[0], img, args.gray_thr, args.ratio):
                        g[2].append((scr, p, truth))
                        placed = True
                        break
                if not placed:
                    groups.append([img, p, [(scr, p, truth)], key])
        for gi, (img, rep, members, key) in enumerate(groups):
            out_name = name if gi == 0 else "%s_v%d" % (name, gi + 1)
            # 跨域冲突:同内容组已被其它域以不同名登记 → 复用该名;同名但内容不同 → 本域后缀名
            dig = hashlib.md5(rep.read_bytes()).hexdigest()
            ent = manifest.get(name)
            if gi == 0 and ent:
                if dig in ent.get("md5s", []) or ent.get("size") == list(img.size):
                    out_name = ent["kept"]  # 内容一致(或同尺寸近似已登记),复用登记名
                else:
                    out_name = "%s_%s" % (name, dom_sfx)
            elif gi > 0 and ent and ent.get("size") != list(img.size):
                out_name = "%s_%s_v%d" % (name, dom_sfx, gi + 1)
            dst = out / (out_name + ".png")
            if not dst.exists():
                # 倍率校正:与真值比对(沿用 normalize 语义)
                tw = th = None
                for scr, p, truth in members:
                    if truth and isinstance(truth, (tuple, list)) and len(truth) == 2:
                        tw, th = truth
                        break
                im = img
                if tw and th and im.size != (tw, th):
                    im = im.resize((tw, th), Image.LANCZOS)
                im.save(dst)
                if tw and th:
                    from PIL import Image as _I
                    if _I.open(dst).size != (tw, th):
                        raise AssertionError("尺寸校正失败: %s -> %s != 真值 %s" % (dst, _I.open(dst).size, (tw, th)))
                stats["kept"] += 1
            for scr, p, orig in members:
                mapping["%s/%s" % (scr, name)] = out_name
                me = manifest.setdefault(name, {"md5s": [], "size": list(img.size), "kept": out_name})
                if dig not in me["md5s"]:
                    me["md5s"].append(dig)
                stats["files"] += 1
            if gi > 0:
                stats["variants"] += 1
            clusters[out_name] = str(rep)
    # 近似合并计数(粗略):files - len(mapping 值去重)
    stats["approx_merged"] = stats["files"] - len(set(mapping.values()))
    print("入库 %d 张唯一(文件 %d,近似合并 %d,状态变体 %d)" %
          (stats["kept"], stats["files"], stats["approx_merged"], stats["variants"]))
    var_list = {k: v for k, v in mapping.items() if "_v" in v}
    if var_list:
        print("状态变体样例:", json.dumps(dict(list(var_list.items())[:8]), ensure_ascii=False))
    if args.map_out:
        json.dump({"mapping": mapping, "clusters": clusters}, open(args.map_out, "w",
                   encoding="utf-8"), ensure_ascii=False, indent=1)
        print("映射表:", args.map_out)
    json.dump(manifest, open(manifest_p, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
