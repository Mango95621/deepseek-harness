#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""variants_link.py — 把变体状态图（mg_export_variants.js 产物）链回各屏 manifest（2026-10-27 新增）

输入：<root>/variants/variants.json（集合 → 状态 → 文件）、<root>/ui/*/*/manifest.json
动作：对带 `variant` 的元素追加 `variant.images = {状态取值: "variants/<集合>/<状态>.png"}`（相对 <root>），
      `variant.images_missing = [取值…]`（设计稿引用了、但集合里没有对应状态节点的取值，如复制组件后没改名）。
      只改 manifest 的 variant 子字段，不动 ue/ 和其它字段；幂等。
用法：python3 variants_link.py [--root project/inputs/parsed_ui_ue]
退出码：0 完成 / 2 缺 variants.json
"""
import argparse
import glob
import json
import os
import sys


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    a = ap.parse_args()
    vp = os.path.join(a.root, "variants", "variants.json")
    if not os.path.exists(vp):
        print("缺 " + vp)
        sys.exit(2)
    idx = json.load(open(vp, encoding="utf-8"))["sets"]
    linked = missing = screens = 0
    for mp in sorted(glob.glob(os.path.join(a.root, "ui", "*", "*", "manifest.json"))):
        m = json.load(open(mp, encoding="utf-8"))
        changed = False
        for e in m.get("elements", []):
            v = e.get("variant")
            if not v:
                continue
            rec = idx.get(v.get("set"))
            if not rec:
                continue
            states = {s["value"]: s["file"] for s in rec["states"] if s.get("file")}
            imgs, miss = {}, []
            for val in (v.get("all") or []):
                if val in states:
                    imgs[val] = "variants/" + states[val]
                else:
                    miss.append(val)
            v["images"] = imgs
            v["images_missing"] = miss
            linked += len(imgs)
            missing += len(miss)
            changed = True
        if changed:
            json.dump(m, open(mp, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
            screens += 1
    print(f"已链接 {screens} 个屏的 manifest；状态图引用 {linked} 条；设计稿引用但集合里没有节点的取值 {missing} 条")


if __name__ == "__main__":
    main()
