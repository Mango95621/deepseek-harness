#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_doc_normalize.py — 文档结构归一（消除同种文档多套表结构）

问题：ui md 应为 13 列（名称/类型/图片/坐标/尺寸 + 字体 7 列 + 说明），
      ue md §二 应为 14 列（元素/类型/图片资源名/坐标/尺寸 + 字体 7 列 + 语义/动态性）。
      实测 86 屏合规，**2 屏**因"无 TEXT 元素"被写成 6 列 / 7 列 —— 同种文档两套结构。

处置：把不合规的那些补成标准列（空列留空），不改任何已有数值。

用法
----
  python3 mg_doc_normalize.py --root project/inputs/parsed_ui_ue [--apply]
"""
from __future__ import annotations

import argparse
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

UI_HEAD = ["名称", "类型", "图片", "坐标", "尺寸", "字号", "粗细", "颜色",
           "字体族", "行高", "字间距", "对齐", "说明"]
UE_HEAD = ["元素", "类型", "图片资源名", "坐标", "尺寸", "字号", "粗细", "颜色",
           "字体族", "行高", "字间距", "对齐", "语义", "动态性"]


def norm_table(path, first_cell, want, apply, stats, key):
    if not os.path.isfile(path):
        return
    lines = open(path, encoding="utf-8").read().split("\n")
    hi = None
    for i, ln in enumerate(lines):
        if ln.startswith("|"):
            c = [x.strip() for x in ln.split("|")]
            if len(c) > 1 and c[1] == first_cell:
                hi = i
                break
    if hi is None:
        return
    have = len(lines[hi].split("|")) - 2
    nwant = len(want)
    if have == nwant:
        return
    # 表头
    lines[hi] = "| " + " | ".join(want) + " |"
    lines[hi + 1] = "| " + " | ".join(["---"] * nwant) + " |"
    n_fix = 0
    j = hi + 2
    while j < len(lines) and lines[j].startswith("|"):
        cells = [x.strip() for x in lines[j].split("|")[1:-1]]
        if len(cells) < nwant:
            cells = cells + [""] * (nwant - len(cells))
        elif len(cells) > nwant:
            cells = cells[:nwant]
        lines[j] = "| " + " | ".join(cells) + " |"
        n_fix += 1
        j += 1
    if apply:
        open(path, "w", encoding="utf-8").write("\n".join(lines))
    stats[key] = stats.get(key, 0) + 1
    print(f"  归一 {os.path.relpath(path)}: {have} 列 → {want} 列（{n_fix} 行）")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    stats = {}
    ui_root = os.path.join(a.root, "ui")
    ue_root = os.path.join(a.root, "ue")
    for dom in sorted(os.listdir(ui_root)):
        d1 = os.path.join(ui_root, dom)
        if not os.path.isdir(d1):
            continue
        for deliv in sorted(os.listdir(d1)):
            if not os.path.isdir(os.path.join(d1, deliv)):
                continue
            norm_table(os.path.join(d1, deliv, deliv + ".md"), "名称", UI_HEAD, a.apply, stats, "ui")
            norm_table(os.path.join(ue_root, dom, deliv + ".md"), "元素", UE_HEAD, a.apply, stats, "ue")
    print(f"[归一] mode={'APPLY' if a.apply else 'DRY-RUN'}  ui md 归一 {stats.get('ui',0)} 个，ue md 归一 {stats.get('ue',0)} 个")


if __name__ == "__main__":
    main()
