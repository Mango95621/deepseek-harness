#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_doc_sync.py — UIUE 产物**文档层同步审计**（ui md / ue md / manifest / 总览 / 澄清 六方对齐）

数据面的一致性由 mg_final_audit.py 保证（对 MasterGo 现场真值）；
本脚本查的是**文档面**：各文档之间是否真的同步，而不是"看起来填了"。

检查项
------
【S1】ui/<域>/<屏>/<屏>.md  ↔  manifest.json
      行数、名称/类型/图片/坐标/尺寸/字体七列，逐行逐格比对
【S2】ue/<域>/<屏>.md      ↔  manifest.json
      §二 可见元素表同样逐行逐格比对（UE 侧 TEXT 图片列写 `—`，属既定差异，已归一）
【S3】文档互相链接可解析
      ui md 页头 → UE / 总览；ue md 页头 → UI / 总览；澄清页头 → UE / UI / 效果图
【S4】总览.md ↔ 实况
      域总表屏数 vs 实际目录数；逐屏索引行数 == 屏数；UI/UE 链接目标存在；索引集合 ↔ 实际集合 双向
【S5】澄清清单.md ↔ 实况
      条目数 == 澄清文件数；链接目标存在；集合双向
【S6】README.md 声明 ↔ 实况（屏数/域数）

用法
----
  python3 mg_doc_sync.py --root project/inputs/parsed_ui_ue [--out 报告.md]
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FONT_COLS = [(6, "fontSize"), (7, "fontWeight"), (8, "color"), (9, "fontFamily"),
             (10, "lineHeight"), (11, "letterSpacing"), (12, "textAlign")]
COORD_RE = re.compile(r"^\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$")
SIZE_RE = re.compile(r"^(\d+)\s*[x×]\s*(\d+)$")
LINK_RE = re.compile(r"\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)")  # 容许一层嵌套括号（屏名里有「（P档）」这类）
TYPE_RE = re.compile(r"^[A-Z_]{3,}$")


def norm(v):
    s = str(v).strip()
    if s.startswith("`") and s.endswith("`"):
        s = s[1:-1]
    return s


def cell_empty(s):
    return s.strip() in ("", "待确认", "—", "-")


def cell_font(s):
    return None if cell_empty(s) else s.strip()


def man_font(fo, key):
    v = (fo or {}).get(key)
    if v is None or v == "":
        return None
    return str(v)


def rows_of(path, header_first_cell):
    """取表格数据行（首格等于 header_first_cell 的表头之后的行）"""
    if not os.path.isfile(path):
        return None
    out, inb = [], False
    for ln in open(path, encoding="utf-8"):
        if not ln.startswith("|"):
            inb = False
            continue
        cells = ln.rstrip("\n").split("|")
        if not inb:
            if cells[1].strip() == header_first_cell:
                inb = True
            continue
        # ★ 合并行类型写作 `TYPE（N 片）`，故先剥掉片数后缀再判类型
        tcell = re.sub(r"（\d+ 片）$", "", cells[2].strip())
        if len(cells) >= 13 and TYPE_RE.match(tcell):
            out.append(cells)
    return out


def header_cols(path, header_first_cell):
    """表头列数（同种文档必须一致；两套结构会让下游解析分裂）"""
    if not os.path.isfile(path):
        return None
    for ln in open(path, encoding="utf-8"):
        if ln.startswith("|"):
            c = [x.strip() for x in ln.split("|")]
            if len(c) > 1 and c[1] == header_first_cell:
                return len(c) - 2
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    R = collections.defaultdict(list)
    stat = collections.Counter()

    ui_root = os.path.join(a.root, "ui")
    ue_root = os.path.join(a.root, "ue")
    cl_root = os.path.join(a.root, "澄清")

    screens = []   # (dom, deliv, sdir)
    for dom in sorted(os.listdir(ui_root)):
        d1 = os.path.join(ui_root, dom)
        if not os.path.isdir(d1):
            continue
        for deliv in sorted(os.listdir(d1)):
            if os.path.isdir(os.path.join(d1, deliv)):
                screens.append((dom, deliv, os.path.join(d1, deliv)))

    for dom, deliv, sdir in screens:
        rel = f"ui/{dom}/{deliv}"
        mp = os.path.join(sdir, "manifest.json")
        ui_md = os.path.join(sdir, deliv + ".md")
        ue_md = os.path.join(ue_root, dom, deliv + ".md")
        cl_md = os.path.join(cl_root, dom, deliv + "-澄清.md")
        if not os.path.isfile(mp):
            R["S1"].append(f"{rel} 缺 manifest.json")
            continue
        man = json.load(open(mp, encoding="utf-8"))
        els = man.get("elements") or []

        # ---- S7 表结构一致性（两套列数会让下游解析分裂）----
        hc_ui = header_cols(ui_md, "名称")
        if hc_ui is not None and hc_ui != 13:
            R["S7"].append(f"{rel}/{deliv}.md ui 表列数 {hc_ui} ≠ 标准 13")
        hc_ue = header_cols(ue_md, "元素")
        if hc_ue is not None and hc_ue != 14:
            R["S7"].append(f"ue/{dom}/{deliv}.md §二 表列数 {hc_ue} ≠ 标准 14")

        # ---- S1 ui md ----
        rws = rows_of(ui_md, "名称")
        if rws is None:
            R["S1"].append(f"{rel} 缺 {deliv}.md")
        else:
            if len(rws) != len(els):
                R["S1"].append(f"{rel} ui md 数据行 {len(rws)} ≠ manifest 元素 {len(els)}")
            for i, (row, e) in enumerate(zip(rws, els)):
                tag = f"{rel} 第{i+1}行 `{e.get('name')}`"
                if row[1].strip() != str(e.get("name")):
                    R["S1"].append(f"{tag} 名称不符：md={row[1].strip()!r} manifest={e.get('name')!r}")
                if row[2].strip() != str(e.get("type")):
                    R["S1"].append(f"{tag} 类型不符：md={row[2].strip()} manifest={e.get('type')}")
                img = norm(row[3]).replace("图片/", "")
                exp = str(e.get("file") or "")
                if exp and img != exp:
                    R["S1"].append(f"{tag} 图片不符：md={img} manifest={exp}")
                elif not exp and str(e.get("type")) != "TEXT" and img:
                    R["S1"].append(f"{tag} 非 TEXT 但 md 写了图片：{img}")
                m = COORD_RE.match(row[4].strip())
                if not m or (int(m.group(1)), int(m.group(2))) != (int(e["x"]), int(e["y"])):
                    R["S1"].append(f"{tag} 坐标不符：md={row[4].strip()} manifest=({e['x']},{e['y']})")
                m2 = SIZE_RE.match(row[5].strip())
                if not m2 or (int(m2.group(1)), int(m2.group(2))) != (int(e["w"]), int(e["h"])):
                    R["S1"].append(f"{tag} 尺寸不符：md={row[5].strip()} manifest={e['w']}x{e['h']}")
                fo = e.get("font") or {}
                for idx, key in FONT_COLS:
                    if key == "fontSize" and fo.get("bitmapGlyph"):
                        continue
                    got, want = cell_font(row[idx]), man_font(fo, key)
                    if want is not None and got != want:
                        R["S1"].append(f"{tag} {key} 不符：md={got!r} manifest={want!r}")

        # ---- S2 ue md ----
        # ★ V4.4.11：ue §二 是**语义单元**（同名多片合并为一行），manifest 是**逐片** ——
        #   故按「元素名」分组比对，而非逐行一一对应。每组取首片代表坐标/尺寸/字体。
        gmap = collections.OrderedDict()
        for e in els:
            gmap.setdefault(str(e.get("name")), []).append(e)
        urws = rows_of(ue_md, "元素")
        if urws is None:
            R["S2"].append(f"ue/{dom}/{deliv}.md 缺失或缺 §二 表")
        else:
            ue_names = [r[1].strip() for r in urws]
            if collections.Counter(ue_names) != collections.Counter(list(gmap)):
                only_ue = set(ue_names) - set(gmap)
                only_man = set(gmap) - set(ue_names)
                if only_ue:
                    R["S2"].append(f"ue/{dom}/{deliv}.md §二 有多余元素名：{sorted(only_ue)[:5]}")
                if only_man:
                    R["S2"].append(f"ue/{dom}/{deliv}.md §二 缺元素名：{sorted(only_man)[:5]}")
            pair = [(r, gmap.get(r[1].strip(), [None])[0]) for r in urws]
            for i, (row, e) in enumerate(pair):
                if e is None:
                    continue
                tag = f"ue/{dom}/{deliv}.md 第{i+1}行 `{e.get('name')}`"
                if row[1].strip() != str(e.get("name")):
                    R["S2"].append(f"{tag} 名称不符：ue={row[1].strip()!r} manifest={e.get('name')!r}")
                # ★ 合并行形态：类型写 `TYPE（N 片）`、图片写 `**N 片**（见 UI 文档）` / `N 片（TEXT 不导图）`
                t_ue = re.sub(r"（\d+ 片）$", "", row[2].strip())
                if t_ue != str(e.get("type")):
                    R["S2"].append(f"{tag} 类型不符：ue={row[2].strip()} manifest={e.get('type')}")
                img = norm(row[3])
                if re.match(r"^(\*\*)?\d+ 片", img) or "见 UI 文档" in img:
                    pass          # 合并行：图片列标片数，逐片清单在 ui md
                else:
                    exp = str(e.get("file") or "")
                    if exp:
                        if img != exp:
                            R["S2"].append(f"{tag} 图片不符：ue={img} manifest={exp}")
                    else:
                        if img not in ("—", "-", ""):
                            R["S2"].append(f"{tag} 无切片但 ue 写了图片：{img}")
                m = COORD_RE.match(row[4].strip())
                if not m or (int(m.group(1)), int(m.group(2))) != (int(e["x"]), int(e["y"])):
                    R["S2"].append(f"{tag} 坐标不符：ue={row[4].strip()} manifest=({e['x']},{e['y']})")
                m2 = SIZE_RE.match(row[5].strip())
                if not m2 or (int(m2.group(1)), int(m2.group(2))) != (int(e["w"]), int(e["h"])):
                    R["S2"].append(f"{tag} 尺寸不符：ue={row[5].strip()} manifest={e['w']}x{e['h']}")
                fo = e.get("font") or {}
                for idx, key in FONT_COLS:
                    if key == "fontSize" and fo.get("bitmapGlyph"):
                        continue
                    got, want = cell_font(row[idx]), man_font(fo, key)
                    if want is not None and got != want:
                        R["S2"].append(f"{tag} {key} 不符：ue={got!r} manifest={want!r}")

        # ---- S3 链接 ----
        def links(p):
            if not os.path.isfile(p):
                return []
            return LINK_RE.findall(open(p, encoding="utf-8").read())

        base_ui = os.path.dirname(ui_md)
        for tgt in links(ui_md):
            if tgt.startswith("http"):
                continue
            if not os.path.exists(os.path.normpath(os.path.join(base_ui, tgt))):
                R["S3"].append(f"{rel}/{deliv}.md 链接失效：{tgt}")
        base_ue = os.path.dirname(ue_md)
        for tgt in links(ue_md):
            if tgt.startswith("http"):
                continue
            if not os.path.exists(os.path.normpath(os.path.join(base_ue, tgt))):
                R["S3"].append(f"ue/{dom}/{deliv}.md 链接失效：{tgt}")
        if os.path.isfile(cl_md):
            base_cl = os.path.dirname(cl_md)
            for tgt in links(cl_md):
                if tgt.startswith("http"):
                    continue
                if not os.path.exists(os.path.normpath(os.path.join(base_cl, tgt))):
                    R["S3"].append(f"澄清/{dom}/{deliv}-澄清.md 链接失效：{tgt}")
        else:
            R["S5"].append(f"澄清/{dom}/{deliv}-澄清.md 缺失")

    # ---- S4 总览 ----
    ov = os.path.join(a.root, "总览.md")
    if not os.path.isfile(ov):
        R["S4"].append("缺 总览.md")
    else:
        txt = open(ov, encoding="utf-8").read()
        # 域总表：| 域 | 屏数 | ... |
        dt = re.findall(r"^\|\s*(\d{2})\s*\|\s*(\d+)\s*\|", txt, re.M)
        real = collections.Counter(d for d, _, _ in screens)
        for dom, n in dt:
            if int(n) != real.get(dom, 0):
                R["S4"].append(f"总览 域总表 域{dom} 屏数={n} ≠ 实际 {real.get(dom, 0)}")
        # 逐屏索引（★ 不假定交付名格式：裸名 / `NN-NN名` 都要认。
        #   原按 `^\|\s*\d{2}-\d{2}` 匹配，改裸名后整表漏读，实测误报 11 条）
        srows, _inb = [], False
        for ln in txt.split("\n"):
            if not ln.startswith("|"):
                _inb = False
                continue
            cells = [c.strip() for c in ln.split("|")]
            if not _inb:
                if len(cells) > 1 and cells[1] == "交付名":
                    _inb = True
                continue
            if len(cells) > 4 and set(cells[1]) - set("-: "):
                srows.append(ln)
        if len(srows) != len(screens):
            R["S4"].append(f"总览 逐屏索引 {len(srows)} 行 ≠ 实际屏 {len(screens)}")
        idx_names = set()
        for ln in srows:
            cells = [c.strip() for c in ln.split("|")]
            idx_names.add(cells[1])
        real_names = {d for _, d, _ in screens}
        for x in sorted(real_names - idx_names)[:10]:
            R["S4"].append(f"总览 缺行（有产物无索引）：{x}")
        for x in sorted(idx_names - real_names)[:10]:
            R["S4"].append(f"总览 幽灵行（有索引无产物）：{x}")
        base_ov = os.path.dirname(ov)
        for tgt in LINK_RE.findall(txt):
            if tgt.startswith("http"):
                continue
            if not os.path.exists(os.path.normpath(os.path.join(base_ov, tgt))):
                R["S4"].append(f"总览 链接失效：{tgt}")

    # ---- S5 澄清清单 ----
    ci = os.path.join(a.root, "澄清清单.md")
    cl_files = set()
    for dp, dn, fn in os.walk(cl_root):
        for f in fn:
            if f.endswith(".md"):
                cl_files.add(os.path.relpath(os.path.join(dp, f), cl_root).replace("\\", "/"))
    if not os.path.isfile(ci):
        R["S5"].append("缺 澄清清单.md")
    else:
        txt = open(ci, encoding="utf-8").read()
        lst = [t for t in LINK_RE.findall(txt) if t.startswith("./澄清/")]
        if len(lst) != len(cl_files):
            R["S5"].append(f"澄清清单 条目 {len(lst)} ≠ 实际澄清文件 {len(cl_files)}")
        base_ci = os.path.dirname(ci)
        for t in lst:
            if not os.path.exists(os.path.normpath(os.path.join(base_ci, t))):
                R["S5"].append(f"澄清清单 链接失效：{t}")
        listed = {t[len("./澄清/"):] for t in lst}
        for x in sorted(cl_files - listed)[:10]:
            R["S5"].append(f"澄清清单 缺条目：{x}")

    # ---- S6 README ----
    rp = os.path.join(a.root, "README.md")
    if os.path.isfile(rp):
        txt = open(rp, encoding="utf-8").read()
        m = re.search(r"(\d+)\s*域\s*/\s*(\d+)\s*屏", txt)
        if m:
            if int(m.group(1)) != len({d for d, _, _ in screens}) or int(m.group(2)) != len(screens):
                R["S6"].append(f"README 声明 {m.group(1)} 域 / {m.group(2)} 屏 ≠ 实际 "
                               f"{len({d for d, _, _ in screens})} 域 / {len(screens)} 屏")

    order = ["S1", "S2", "S7", "S3", "S4", "S5", "S6"]
    nm = {"S1": "ui md ↔ manifest", "S2": "ue md ↔ manifest", "S7": "表结构一致(13/14列)",
          "S3": "文档互链可解析", "S4": "总览 ↔ 实况", "S5": "澄清清单 ↔ 实况", "S6": "README 声明 ↔ 实况"}
    print(f"[结构] 屏 {len(screens)}  域 {len({d for d, _, _ in screens})}  澄清文件 {len(cl_files)}")
    print()
    print("【文档同步审计】")
    tot = 0
    for k in order:
        n = len(R[k])
        tot += n
        print(f"  {'OK  ' if n == 0 else 'FAIL'} {k} {nm[k]:22s} = {n}")
    print(f"  ---- 合计 = {tot}")
    print()
    for k in order:
        if not R[k]:
            continue
        print(f"--- {k} {nm[k]}（{len(R[k])}）---")
        for x in R[k][:25]:
            print("   ", x)
        if len(R[k]) > 25:
            print(f"    …另有 {len(R[k])-25} 条")
        print()
    if a.out:
        L = ["# UIUE 文档层同步审计报告", "",
             f"- 屏 **{len(screens)}** / 域 **{len({d for d, _, _ in screens})}** / 澄清文件 **{len(cl_files)}**",
             f"- **问题合计 {tot}**", "", "| 检查 | 条数 | 说明 |", "|---|---|---|"]
        for k in order:
            L.append(f"| {k} | {len(R[k])} | {nm[k]} |")
        L.append("")
        for k in order:
            if not R[k]:
                continue
            L.append(f"## {k} {nm[k]}（{len(R[k])}）")
            L.append("")
            for x in R[k][:400]:
                L.append(f"- {x}")
            L.append("")
        open(a.out, "w", encoding="utf-8").write("\n".join(L) + "\n")
        print("报告已写", a.out)
    return 1 if tot else 0


if __name__ == "__main__":
    sys.exit(main())
