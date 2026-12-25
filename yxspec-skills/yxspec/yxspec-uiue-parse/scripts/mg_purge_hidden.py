#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_purge_hidden.py — 存量清理：把 MasterGo 里已隐藏、但旧导出仍拉下来的元素从 parsed_ui_ue/ui 产物中剔除

背景：旧版 mg_exportapi.js 不看 node.visible，隐藏图层照常导出（案例 qt_home_btn_v+_2）。
新版导出已在枚举阶段按 visible===false（含祖先隐藏）剔除，并在 elements.json 写 `skippedHidden[]`。
本脚本用「隐藏名单」对**已有产物**做一次性回收，免得为清几个元素整轮重导。

隐藏名单来源（二选一，可同时给）：
  --export <dir>        新版 mg_exportapi.js（可 --enum-only）的输出目录，读各屏 elements(.enum).json 的 skippedHidden[]
  --hidden-list <json>  [{"nodeId": "...", "name": "..."}, ...]（手工/其它来源）

对每个产物屏（<root>/ui/**/manifest.json）按 **nodeId** 匹配 manifest.elements，命中则：
  1. 从 manifest.elements 删除，并把条目记入 manifest.skippedHidden（带 purged=true）
  2. 删 `图片/<file>` 切片，并从 `图片/.export.json` 去掉该 file 条目
  3. 从同目录 `<屏>.md` 元素表删除该元素所在行（行首 `| <name> |`）
  4. 不改 qtCount（其语义=qt_ 节点总数；隐藏元素若按新口径本就不计，则 qtCount 自减 1，见下）
qtCount：旧产物 qtCount 含该元素，新口径不含 → 命中 N 个则 qtCount -= N（不低于 0）。
ue/、澄清/ 里对该元素的引用**只报告不改**（语义文档需人工/澄清流程判定，避免误删）。

默认 dry-run，只打印清单；加 --apply 才落盘。
用法：
  python3 mg_purge_hidden.py --root project/inputs/parsed_ui_ue --export <dir> [--hidden-list x.json] [--apply]
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def dump(p, o):
    with open(p, "w", encoding="utf-8") as f:
        json.dump(o, f, ensure_ascii=False, indent=1)


def hidden_from_export(d):
    out = {}
    for p in glob.glob(os.path.join(d, "*", "elements*.json")):
        try:
            for it in (load(p).get("skippedHidden") or []):
                out[str(it.get("nodeId"))] = it
        except (OSError, ValueError):
            print(f"[warn] 读不了 {p}")
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True, help="parsed_ui_ue 根目录")
    ap.add_argument("--export", default="")
    ap.add_argument("--hidden-list", default="")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()

    hidden = {}
    if a.export:
        hidden.update(hidden_from_export(a.export))
    if a.hidden_list:
        for it in load(a.hidden_list):
            hidden[str(it["nodeId"])] = it
    if not hidden:
        print("隐藏名单为空：未给 --export/--hidden-list，或导出里 skippedHidden 全空。无需清理。")
        return 0
    print(f"隐藏名单 {len(hidden)} 个 nodeId；模式={'APPLY' if a.apply else 'DRY-RUN'}")

    hit_total = 0
    names = set()
    for mp in sorted(glob.glob(os.path.join(a.root, "ui", "**", "manifest.json"), recursive=True)):
        man = load(mp)
        els = man.get("elements") or []
        hit = [e for e in els if str(e.get("nodeId")) in hidden]
        if not hit:
            continue
        sdir = os.path.dirname(mp)
        deliv = os.path.basename(sdir)
        rel = os.path.relpath(sdir, a.root)
        print(f"- {rel}: 命中 {len(hit)} → " + ", ".join(f"`{e.get('name')}`" for e in hit))
        hit_total += len(hit)
        names |= {e.get("name") for e in hit}
        if not a.apply:
            continue

        files = {e.get("file") for e in hit if e.get("file")}
        man["elements"] = [e for e in els if str(e.get("nodeId")) not in hidden]
        sk = man.get("skippedHidden") or []
        have = {str(x.get("nodeId")) for x in sk}
        for e in hit:
            if str(e.get("nodeId")) not in have:
                sk.append({"name": e.get("name"), "type": e.get("type"), "nodeId": e.get("nodeId"),
                           "via": "purged-from-legacy-export", "purged": True})
        man["skippedHidden"] = sk
        if man.get("qtCount") is not None:
            man["qtCount"] = max(0, int(man["qtCount"]) - len(hit))
        dump(mp, man)

        imgdir = os.path.join(sdir, "图片")
        for fn in files:
            fp = os.path.join(imgdir, fn)
            if os.path.isfile(fp):
                os.remove(fp)
        ej = os.path.join(imgdir, ".export.json")
        if os.path.isfile(ej):
            arr = load(ej)
            dump(ej, [x for x in arr if x.get("file") not in files])

        md = os.path.join(sdir, deliv + ".md")
        if os.path.isfile(md):
            with open(md, encoding="utf-8") as f:
                lines = f.read().split("\n")
            drop = tuple(f"| {e.get('name')} |" for e in hit)
            kept = [ln for ln in lines if not ln.startswith(drop)]
            with open(md, "w", encoding="utf-8", newline="\n") as f:
                f.write("\n".join(kept))

    print(f"\n合计命中 {hit_total} 个元素条目（跨屏）。" + ("已落盘。" if a.apply else "（dry-run，未改动；加 --apply 落盘）"))

    # 只报告：ue / 澄清 里的引用
    refs = {}
    for sub in ("ue", "澄清"):
        for p in glob.glob(os.path.join(a.root, sub, "**", "*.md"), recursive=True):
            try:
                t = open(p, encoding="utf-8").read()
            except OSError:
                continue
            for n in names:
                if n and n in t:
                    refs.setdefault(n, []).append(os.path.relpath(p, a.root))
    if refs:
        print("\n以下 ue/澄清 文档仍引用这些元素（只报告，需人工/澄清流程判定，本脚本不改）：")
        for n, ps in refs.items():
            print(f"  `{n}`：{len(ps)} 份，如 {ps[0]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
