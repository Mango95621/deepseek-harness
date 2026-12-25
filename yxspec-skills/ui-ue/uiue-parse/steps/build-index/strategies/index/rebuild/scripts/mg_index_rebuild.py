#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_index_rebuild.py — 改名后收尾：修内层 md 名、删空域目录、按实况重生成索引文档

mg_rename_apply.py 之后必须跑本步，否则会留下：
  · `ui/<域>/<新名>/<旧名>.md`（目录改了、内层 md 没改）
  · 搬空后的空域目录（如 `ui/04/`）
  · 总览.md / 澄清清单.md / README.md 仍是旧名与旧域号

索引文档一律**按实况重生成**（不靠文本替换），避免残留。

用法
----
  python3 mg_index_rebuild.py --root project/inputs/parsed_ui_ue [--apply]
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    root = a.root

    # ---------- ① 修内层 md 名 ----------
    fixed = []
    for dom in sorted(os.listdir(os.path.join(root, "ui"))):
        d1 = os.path.join(root, "ui", dom)
        if not os.path.isdir(d1):
            continue
        for deliv in sorted(os.listdir(d1)):
            sd = os.path.join(d1, deliv)
            if not os.path.isdir(sd):
                continue
            want = deliv + ".md"
            mds = [f for f in os.listdir(sd) if f.endswith(".md")]
            if want in mds:
                continue
            if len(mds) == 1:
                fixed.append((os.path.join(sd, mds[0]), os.path.join(sd, want)))
            else:
                print(f"   ⚠ {dom}/{deliv} 内层 md 异常：{mds}")
    for src, dst in fixed:
        if a.apply:
            os.rename(src, dst)
    print(f"[index] 内层 md 改名 {len(fixed)}")

    # ---------- ② 删空域目录 ----------
    removed = []
    for sub in ("ui", "ue", "澄清"):
        base = os.path.join(root, sub)
        if not os.path.isdir(base):
            continue
        for dom in sorted(os.listdir(base)):
            d = os.path.join(base, dom)
            if os.path.isdir(d) and not os.listdir(d):
                removed.append(d)
                if a.apply:
                    os.rmdir(d)
    print(f"[index] 空域目录删除 {len(removed)}：{[os.path.relpath(x, root) for x in removed]}")

    # ---------- ③ 扫实况 ----------
    screens = []   # (域, 交付名)
    for dom in sorted(os.listdir(os.path.join(root, "ui"))):
        d1 = os.path.join(root, "ui", dom)
        if not os.path.isdir(d1):
            continue
        for deliv in sorted(os.listdir(d1)):
            if os.path.isdir(os.path.join(d1, deliv)):
                screens.append((dom, deliv))
    bydom = collections.Counter(d for d, _ in screens)
    nm = {}
    nmp = os.path.join(os.path.dirname(root), "extracted", "uiue", "name_map.json")
    if os.path.isfile(nmp):
        for x in json.load(open(nmp, encoding="utf-8"))["screens"]:
            nm[x["deliverable"]] = x
    print(f"[index] 实况：{len(screens)} 屏 / {len(bydom)} 域 {dict(bydom)}")

    # ---------- ④ 总览.md ----------
    L = [f"# UIUE 分屏总览（{len(screens)} 屏 · {len(bydom)} 域）",
         "> 结构识别：`qa_` 容器(域) / `qb_` 单屏 / `qt_` 元素（前缀驱动）；"
         "命名 = `<域NN>-<屏NN><名>`，**名取 `qb_` 层名、号取本屏紧邻备注**（无备注则按域内出现序）。"
         "**无 `ui/_common/`**（共用元素机制已取消）。", "",
         "## 域总表", "", "| 域 | 屏数 | UI | UE |", "| --- | --- | --- | --- |"]
    for dom in sorted(bydom):
        L.append(f"| {dom} | {bydom[dom]} | [ui](./ui/{dom}) | [ue](./ue/{dom}) |")
    L += ["", "## 逐屏索引", "", "| 交付名 | 域 | UI | UE | 备注 |", "| --- | --- | --- | --- | --- |"]
    for dom, deliv in sorted(screens):
        note = ""
        x = nm.get(deliv)
        if x and x.get("anno"):
            note = x["anno"].replace("|", "/")
        L.append(f"| {deliv} | {dom} | [UI](./ui/{dom}/{deliv}/{deliv}.md) | [UE](./ue/{dom}/{deliv}.md) | {note} |")
    L.append("")
    if a.apply:
        open(os.path.join(root, "总览.md"), "w", encoding="utf-8").write("\n".join(L) + "\n")
    print(f"[index] 总览.md 重生成（{len(screens)} 行）")

    # ---------- ⑤ 澄清清单.md ----------
    C = [f"# UIUE 澄清清单 · 索引（每屏一份澄清在 澄清/<域>/<屏>-澄清.md）",
         f"> 共 {len(screens)} 屏。回填逐屏销账。", ""]
    miss = []
    for dom, deliv in sorted(screens):
        rel = f"./澄清/{dom}/{deliv}-澄清.md"
        if not os.path.isfile(os.path.join(root, "澄清", dom, deliv + "-澄清.md")):
            miss.append(deliv)
        C.append(f"- [{deliv}]({rel})")
    C.append("")
    if a.apply:
        open(os.path.join(root, "澄清清单.md"), "w", encoding="utf-8").write("\n".join(C) + "\n")
    print(f"[index] 澄清清单.md 重生成（{len(screens)} 条，缺澄清 {len(miss)}：{miss[:5]}）")

    # ---------- ⑥ README 计数 ----------
    rp = os.path.join(root, "README.md")
    if os.path.isfile(rp):
        import re
        t = open(rp, encoding="utf-8").read()
        t2 = re.sub(r"- \d+ 域 / \d+ 屏", f"- {len(bydom)} 域 / {len(screens)} 屏", t, count=1)
        if t2 != t and a.apply:
            open(rp, "w", encoding="utf-8").write(t2)
        print(f"[index] README 计数{'已更新' if t2 != t else '无需改'}")
    print(f"[index] mode={'APPLY' if a.apply else 'DRY-RUN'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
