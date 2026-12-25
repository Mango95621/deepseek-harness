#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_fix_coords.py — 以 MasterGo 现场真值回填 UI/UE 文档坐标（不触碰 澄清/ 与 ue 语义列）

背景
----
V4.4.x 导出链把元素坐标写成了**叶子相对其直接父级**的 x/y，未沿祖先链累加 →
凡嵌在容器/组件里的元素（实测 4916/5383 ≈ 91%）坐标系统性偏小。
现场复验（CDP 直连 MasterGo，沿 node.parent 累加）证明**枚举树是对的、产物是错的**。

本脚本以现场真值（live_all.json）为权威、枚举树（prefix_tree.json）为兜底，
只做**确定性坐标回填**：
  1. manifest.json 的 elements[].x/y
  2. ui/<域>/<屏>/<屏>.md 表格「坐标」列
  3. ue/<域>/<屏>.md 表格「坐标」列（§一 分区表 / §二 可见元素表）
不新增/删除元素行，不改语义列、不动 澄清/。

用法
----
  python3 mg_fix_coords.py --live <live_all.json> --tree <prefix_tree.json> \
                           --root project/inputs/parsed_ui_ue [--apply]
  缺 --apply 时只报告不落盘。
"""
import argparse
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

COORD_RE = re.compile(r"^\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$")


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def build_live(live):
    """nodeId -> (屏内相对 x, y)"""
    m = {}
    for s in live["screens"]:
        for e in s["elements"]:
            m[str(e["nodeId"])] = (int(e["x"]), int(e["y"]))
    return m


def build_tree(tree):
    """nodeId -> (屏内相对 x, y)  树存的是页面绝对，减屏原点得屏内相对"""
    m = {}
    for d in tree["domains"]:
        for s in d.get("screens") or []:
            sx, sy = s.get("x") or 0, s.get("y") or 0
            for e in s.get("elements") or []:
                m[str(e["nodeId"])] = (int(e["x"]) - sx, int(e["y"]) - sy)
    return m


def fix_md(path, ordered, truth, stats, tag, apply):
    """按行序把表格里的坐标单元替换成真值。ordered = [(name, nodeId)] 与表行同序。"""
    if not os.path.isfile(path):
        return
    lines = open(path, encoding="utf-8").read().split("\n")
    ri = 0
    changed = 0
    out = []
    for ln in lines:
        if not ln.startswith("|") or ln.startswith("| ---") or ln.startswith("| 元素") \
           or ln.startswith("| 名称") or ln.startswith("| 分区") or ln.startswith("| 状态"):
            out.append(ln)
            continue
        cells = ln.split("|")
        # 找坐标单元（形如 (12,34)）
        ci = None
        for i, c in enumerate(cells):
            if COORD_RE.match(c.strip()):
                ci = i
                break
        if ci is None or ri >= len(ordered):
            out.append(ln)
            continue
        nm, nid = ordered[ri]
        # 校验该行确实是这个元素（名或图名一致），不一致就不动
        rowtxt = "|".join(cells)
        if nm and nm not in rowtxt:
            out.append(ln)
            continue
        ri += 1
        t = truth.get(nid)
        if not t:
            out.append(ln)
            continue
        old = COORD_RE.match(cells[ci].strip())
        if (int(old.group(1)), int(old.group(2))) == t:
            out.append(ln)
            continue
        cells[ci] = f" ({t[0]},{t[1]}) "
        out.append("|".join(cells))
        changed += 1
    if changed and apply:
        open(path, "w", encoding="utf-8").write("\n".join(out))
    stats[tag] = stats.get(tag, 0) + changed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", required=True)
    ap.add_argument("--tree", required=True)
    ap.add_argument("--root", required=True)
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()

    lmap = build_live(load(a.live))
    tmap = build_tree(load(a.tree))
    truth = dict(tmap)
    truth.update(lmap)   # 现场优先

    stats = {}
    flat = 0
    mism = 0
    ui_root = os.path.join(a.root, "ui")
    for dp, dn, fn in os.walk(ui_root):
        if "manifest.json" not in fn:
            continue
        mp = os.path.join(dp, "manifest.json")
        man = load(mp)
        els = man.get("elements") or []
        if not els:
            continue
        rel = os.path.relpath(dp, a.root).replace("\\", "/")
        ordered = []
        dirty = False
        for e in els:
            nid = str(e.get("nodeId"))
            t = truth.get(nid)
            if t:
                ordered.append((e.get("name") or "", nid))
                if (int(e.get("x") or 0), int(e.get("y") or 0)) != t:
                    if a.apply:
                        e["x"], e["y"] = t
                    dirty = True
                    flat += 1
            else:
                ordered.append((e.get("name") or "", nid))
                mism += 1
        if a.apply and dirty:
            with open(mp, "w", encoding="utf-8") as f:
                json.dump(man, f, ensure_ascii=False, indent=1)
        # ui md：<屏>/<屏>.md
        screen_md = os.path.join(dp, os.path.basename(dp) + ".md")
        fix_md(screen_md, ordered, truth, stats, "ui_md", a.apply)
        # ue md：<root>/ue/<域>/<屏>.md
        dom = rel.split("/")[1] if len(rel.split("/")) > 1 else ""
        ue_md = os.path.join(a.root, "ue", dom, os.path.basename(dp) + ".md")
        fix_md(ue_md, ordered, truth, stats, "ue_md", a.apply)

    print(f"[mg_fix_coords] mode={'APPLY' if a.apply else 'DRY-RUN'}")
    print(f"[mg_fix_coords] manifest 坐标待修条数 = {flat}")
    print(f"[mg_fix_coords] 真值缺失（无 live 也无 tree）元素 = {mism}")
    for k, v in sorted(stats.items()):
        print(f"[mg_fix_coords] {k} 坐标单元修正 = {v}")


if __name__ == "__main__":
    main()
