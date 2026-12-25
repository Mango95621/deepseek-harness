#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_index_rebuild.py — 改名后收尾：修内层 md 名、删空域目录、按实况重生成索引文档

mg_rename_apply.py 之后必须跑本步，否则会留下：
  · `ui/<域>/<新名>/<旧名>.md`（目录改了、内层 md 没改）
  · 搬空后的空域目录（如 `ui/04/`）
  · 总览.md / README.md 仍是旧名与旧域号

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
    for sub in ("ui", "ue"):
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
    # `_` 前缀目录是公共件目录（ue/_公共）或源脚本遗留的 ui/_common，不是大仓，不计屏
    screens = []   # (域, 交付名)
    stray = []
    for dom in sorted(os.listdir(os.path.join(root, "ui"))):
        d1 = os.path.join(root, "ui", dom)
        if not os.path.isdir(d1):
            continue
        if dom.startswith("_"):
            stray.append(f"ui/{dom}")
            continue
        for deliv in sorted(os.listdir(d1)):
            if os.path.isdir(os.path.join(d1, deliv)):
                screens.append((dom, deliv))
    if stray:
        print(f"   ⚠ 契约禁止的目录（源脚本遗留，未计屏）：{stray}")

    # 组件切片帧（并入宿主屏 ue，无独立 ue）与同构别名：读分类清单，缺失 = 无登记
    trace = os.path.join(root, "..", "..", "traceability", "uiue-parse")

    def _load(fn):
        try:
            return json.load(open(os.path.join(trace, fn), encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    frag_host = {}
    for x in _load("ue-fragments.json").get("fragments", []):
        if x.get("host"):
            frag_host[tuple(x["screen"].split("/", 1))] = tuple(x["host"].split("/", 1))
    alias_of = {}
    for g in _load("ue-aliases.json").get("aliases", []):
        c = tuple(g["canonical"].split("/", 1))
        for m in g.get("members", []):
            alias_of[tuple(m.split("/", 1))] = c

    ue_screens = [s for s in screens if s not in frag_host]
    bydom = collections.Counter(d for d, _ in screens)
    nm = {}
    for nmp in (os.path.join(trace, "corpus", "_meta", "name_map.json"),
                os.path.join(os.path.dirname(root), "extracted", "uiue", "name_map.json")):
        if os.path.isfile(nmp):
            for x in json.load(open(nmp, encoding="utf-8"))["screens"]:
                nm.setdefault(x["deliverable"], x)
            break
    pub_ue = os.path.isfile(os.path.join(root, "ue", "_公共", "状态栏.md"))
    print(f"[index] 实况：{len(screens)} 帧（UE {len(ue_screens)} 份，组件切片帧 {len(frag_host)}，同构别名 {len(alias_of)}）/ {len(bydom)} 域 {dict(bydom)}")

    # ---------- ④ 总览.md ----------
    L = [f"# UIUE 分屏总览（{len(screens)} 帧 · UE {len(ue_screens)} 份 · {len(bydom)} 域）",
         "> 结构识别：`qa_` 容器(域) / `qb_` 单屏 / `qt_` 元素（前缀驱动）；"
         "命名 = `<域NN>-<屏NN><名>`，**名取 `qb_` 层名、号取本屏紧邻备注**（无备注则按域内出现序）。"
         "**无 `ui/_common/`**（共用元素机制已取消）。"]
    if pub_ue:
        L.append("> 公共件：[状态栏](./ue/_公共/状态栏.md)（逐屏 ue §二 只折叠一行）。")
    if frag_host:
        L.append(f"> 组件切片帧（0 元素，{len(frag_host)} 个）不单独出 ue，并入宿主屏 ue §二「叠加部件」。")
    L += ["", "## 域总表", "", "| 域 | 帧数 | UE 份数 | UI | UE |", "| --- | --- | --- | --- | --- |"]
    for dom in sorted(bydom):
        n_ue = sum(1 for d, s in ue_screens if d == dom)
        L.append(f"| {dom} | {bydom[dom]} | {n_ue} | [ui](./ui/{dom}) | [ue](./ue/{dom}) |")
    L += ["", "## 逐屏索引", "", "| 交付名 | 域 | UI | UE | 备注 |", "| --- | --- | --- | --- | --- |"]
    for dom, deliv in sorted(screens):
        note = ""
        x = nm.get(deliv)
        if x and x.get("anno"):
            note = x["anno"].replace("|", "/")
        if (dom, deliv) in frag_host:
            h = frag_host[(dom, deliv)]
            ue_cell = f"部件→[{h[1]}](./ue/{h[0]}/{h[1]}.md)"
            note = ("组件切片（0 元素），并入宿主屏 ue §二；" + note).rstrip("；")
        else:
            ue_cell = f"[UE](./ue/{dom}/{deliv}.md)"
            if (dom, deliv) in alias_of:
                c = alias_of[(dom, deliv)]
                note = (note + "；" if note else "") + f"同构→[{c[1]}](./ue/{c[0]}/{c[1]}.md)"
        L.append(f"| {deliv} | {dom} | [UI](./ui/{dom}/{deliv}/{deliv}.md) | {ue_cell} | {note} |")
    L.append("")
    if a.apply:
        open(os.path.join(root, "总览.md"), "w", encoding="utf-8").write("\n".join(L) + "\n")
    print(f"[index] 总览.md 重生成（{len(screens)} 行）")

    # ---------- ⑤ README 计数 ----------
    rp = os.path.join(root, "README.md")
    if os.path.isfile(rp):
        import re
        t = open(rp, encoding="utf-8").read()
        t2 = re.sub(r"- \d+ 域 / \d+ (?:屏|帧)[^\n]*",
                    f"- {len(bydom)} 域 / {len(screens)} 帧（UE {len(ue_screens)} 份；组件切片帧 {len(frag_host)}，同构别名 {len(alias_of)}）",
                    t, count=1)
        if t2 != t and a.apply:
            open(rp, "w", encoding="utf-8").write(t2)
        print(f"[index] README 计数{'已更新' if t2 != t else '无需改'}")
    print(f"[index] mode={'APPLY' if a.apply else 'DRY-RUN'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
