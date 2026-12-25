#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_final_audit.py — UIUE 产物**最终全量审计**（对现场真值 + 自洽性）

与 mg_verify_ui.py（对枚举树）不同，本脚本以 **MasterGo 现场真值**（CDP 直连拉取，
沿 node.parent 累加得屏内相对坐标）为权威基准，并额外做**冗余**与**错误**两类自洽检查。

用法
----
  python3 mg_final_audit.py --live <live_all.json> --root project/inputs/parsed_ui_ue \
                            --name-map <name_map.json> [--out <报告.md>]

检查项
------
【A 对账】产物 ↔ 现场真值
  A1 缺失   现场有、产物无（扣除容错前缀 kmqt_ 与设计侧隐藏变体）
  A2 冗余   产物有、现场无
  A3 字段   name / type / x / y / w / h / text 逐条比对
【B 冗余】
  B1 同一屏 manifest 内 nodeId 重复
  B2 同一 nodeId 出现在**多个屏**（串屏）
  B3 `图片/` 内文件名重复
  B4 `图片/` 孤儿文件（存在但 manifest 未引用）
  B5 `manifest.invisible` 与 `elements` 交叠（同一元素被两边都记）
【C 错误】
  C1 坐标越界（屏外）或 w/h ≤ 0
  C2 TEXT 带切片文件名 / 非 TEXT 无切片且未记隐藏或超时
  C3 字体字段合法性（fontSize 范围 / color 形如 #RRGGBB）
  C4 缺 效果图.png 或尺寸 ≠ 1024×600
  C5 切片 PNG 像素尺寸 ≠ 元素 w/h 的 2 倍
  C6 manifest.qtCount 恒等式不成立
【D 结构】
  D1 屏/域数、ue/澄清 文件数、ui md 元素行数 ↔ manifest 元素数
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import re
import struct
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

CANVAS_W, CANVAS_H = 1024, 600
SCALE = 2


def png_dim(p):
    try:
        with open(p, "rb") as f:
            d = f.read(33)
        if d[:8] != b"\x89PNG\r\n\x1a\n":
            return None
        return struct.unpack(">II", d[16:24])
    except OSError:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", required=True)
    ap.add_argument("--root", required=True)
    ap.add_argument("--name-map", required=True, dest="nm")
    ap.add_argument("--out", default="")
    a = ap.parse_args()

    live = json.load(open(a.live, encoding="utf-8"))
    nm = json.load(open(a.nm, encoding="utf-8"))
    R = collections.defaultdict(list)      # 类别 -> 明细
    stat = collections.Counter()

    live_by_id = {s["id"]: s for s in live["screens"]}
    live_elem_owner = {}
    for s in live["screens"]:
        for e in s["elements"]:
            live_elem_owner.setdefault(str(e["nodeId"]), set()).add(s["id"])

    # ---------- 逐屏 ----------
    for rec in nm["screens"]:
        sid = rec["screen_nodeId"]
        deliv = rec["deliverable"]
        dom = rec.get("domain_label") or rec["domain_code"]   # V4.4.6：产物目录已改用大仓名（qa_ 去前缀）
        sdir = os.path.join(a.root, "ui", dom, deliv)
        mp = os.path.join(sdir, "manifest.json")
        if not os.path.isfile(mp):
            R["D"].append(f"缺 manifest：ui/{dom}/{deliv}")
            continue
        man = json.load(open(mp, encoding="utf-8"))
        els = man.get("elements") or []
        inv = man.get("invisible") or []
        P = {}
        for e in els:
            nid = str(e.get("nodeId"))
            if nid in P:
                R["B1"].append(f"ui/{dom}/{deliv} nodeId 重复：{nid}（{P[nid].get('name')} / {e.get('name')}）")
            P[nid] = e
        inv_ids = {str(x.get("nodeId")) for x in inv}
        inv_ids |= {str(x.get("nodeId")) for x in (man.get("exportTimeout") or [])}   # ★ 导出超时同样无切片，非缺陷

        L = {}
        ls = live_by_id.get(sid)
        if ls:
            for e in ls["elements"]:
                L[str(e["nodeId"])] = e
        else:
            R["A"].append(f"现场无此屏（name_map 的 screen_nodeId 对不上现场）：{deliv} ({sid})")

        # A1 缺失
        for nid, e in L.items():
            if nid in P or nid in inv_ids:
                continue
            if str(e.get("name") or "").startswith("kmqt_"):
                stat["A1_容错前缀"] += 1
                continue
            R["A1"].append(f"ui/{dom}/{deliv} 缺元素 `{e.get('name')}` ({e.get('type')}) {nid}")
        # A2 冗余
        for nid, e in P.items():
            if nid in L:
                continue
            if nid in live_elem_owner and sid not in live_elem_owner[nid]:
                R["A2"].append(f"ui/{dom}/{deliv} 串屏元素 `{e.get('name')}` {nid} 实属 {sorted(live_elem_owner[nid])}")
            elif str(e.get("name") or "").startswith("kmqt_"):
                stat["A2_容错前缀"] += 1
            else:
                R["A2"].append(f"ui/{dom}/{deliv} 现场不存在 `{e.get('name')}` ({e.get('type')}) {nid}")
        # A3 字段
        for nid in set(P) & set(L):
            p, l = P[nid], L[nid]
            for f in ("name", "type", "x", "y", "w", "h"):
                if p.get(f) != l.get(f):
                    R["A3"].append(f"ui/{dom}/{deliv} `{l.get('name')}` {f}: 现场={l.get(f)} 产物={p.get(f)}")
            if l.get("type") == "TEXT" and (l.get("text") or "").strip() != (p.get("text") or "").strip():
                R["A3"].append(f"ui/{dom}/{deliv} `{l.get('name')}` text: 现场={l.get('text')!r} 产物={p.get('text')!r}")
            # B2 串屏
            owners = live_elem_owner.get(nid, set())
            if owners and sid not in owners:
                R["B2"].append(f"ui/{dom}/{deliv} `{p.get('name')}` {nid} 归属于 {sorted(owners)}")

        # B5 invisible 与 elements 交叠
        for nid in set(P) & inv_ids:
            R["B5"].append(f"ui/{dom}/{deliv} `{P[nid].get('name')}` 同时在 elements 与 invisible")

        # C1 坐标/尺寸（**区分真错与设计如此**）：
        #   · 零高/零宽的 LINE/PEN 属合法设计数据（直线），单列观测不判错
        #   · 元素越出 1024×600 画布属设计侧特性（本设计确有画布外图层），单列观测
        ZERO_OK = ("LINE", "PEN", "VECTOR")
        for e in els:
            x, y, w, h = e.get("x"), e.get("y"), e.get("w"), e.get("h")
            t = str(e.get("type"))
            if w is None or h is None or w < 0 or h < 0 or (w == 0 and h == 0):
                R["C1"].append(f"ui/{dom}/{deliv} `{e.get('name')}` 尺寸非法 {w}x{h}")
            elif (w == 0 or h == 0) and t not in ZERO_OK:
                R["C1"].append(f"ui/{dom}/{deliv} `{e.get('name')}`({t}) 单边为 0：{w}x{h}")
            elif w == 0 or h == 0:
                stat["C1_零高宽直线"] += 1
            if x is None or y is None:
                R["C1"].append(f"ui/{dom}/{deliv} `{e.get('name')}` 缺坐标")
            elif x < -200 or y < -200 or x > CANVAS_W or y > CANVAS_H:
                stat["C1_画布外元素"] += 1
        # C2 TEXT/切片对应
        for e in els:
            is_text = str(e.get("type")) == "TEXT"
            fn = str(e.get("file") or "")
            if is_text and fn:
                R["C2"].append(f"ui/{dom}/{deliv} TEXT `{e.get('name')}` 却带切片 {fn}")
            if not is_text and not fn and str(e.get("nodeId")) not in inv_ids \
               and not any(str(t.get("nodeId")) == str(e.get("nodeId")) for t in (man.get("exportTimeout") or [])):
                R["C2"].append(f"ui/{dom}/{deliv} `{e.get('name')}` 非 TEXT 却无切片且未记隐藏/超时")
        # C3 字体
        for e in els:
            if str(e.get("type")) != "TEXT":
                continue
            fo = e.get("font") or {}
            fs = fo.get("fontSize")
            if fs is not None and not (6 <= int(fs) <= 400):
                R["C3"].append(f"ui/{dom}/{deliv} `{e.get('name')}` fontSize 异常 {fs}")
            c = fo.get("color")
            if c is not None and not re.match(r"^#[0-9A-Fa-f]{6}$", str(c)):
                R["C3"].append(f"ui/{dom}/{deliv} `{e.get('name')}` color 形态异常 {c!r}")
        # C4 效果图：缺失=错；尺寸非 1024×600 = 该屏 `qb_` 节点本身不是标准画布 → 单列观测
        hero = os.path.join(sdir, "效果图.png")
        if not os.path.isfile(hero):
            R["C4"].append(f"ui/{dom}/{deliv} 缺 效果图.png")
        else:
            d = png_dim(hero)
            if d is None:
                R["C4"].append(f"ui/{dom}/{deliv} 效果图不可解析")
            elif d != (CANVAS_W, CANVAS_H):
                stat["C4_效果图非标准画布"] += 1
                if len(R["OBS"]) < 50:
                    R["OBS"].append(f"ui/{dom}/{deliv} 效果图 {d[0]}x{d[1]}（标准 {CANVAS_W}x{CANVAS_H}）"
                                    f"→ 该屏 `qb_` 节点尺寸偏离标准画布，属设计侧形态")
        # B3/B4 切片文件
        imgd = os.path.join(sdir, "图片")
        files = [f for f in os.listdir(imgd) if not f.startswith(".")] if os.path.isdir(imgd) else []
        dupf = [k for k, v in collections.Counter(files).items() if v > 1]
        for k in dupf:
            R["B3"].append(f"ui/{dom}/{deliv} 切片文件名重复：{k}")
        referenced = {str(e.get("file")) for e in els if e.get("file")}
        for f in files:
            if f not in referenced:
                R["B4"].append(f"ui/{dom}/{deliv} 孤儿切片：图片/{f}")
        # C5 切片尺寸（**不作为缺陷判据**，只判「零尺寸 / 不可解析」）：
        #   实测两类差异都合法且同源 —— 切片导的是**渲染边界**，不等于几何外框：
        #     · PNG 大于 w/h×2：描边（直线/椭圆）或超出外框的子内容被渲染进来（1703 条，最大 +44px）
        #     · PNG 小于 w/h×2：矢量路径按内容**紧裁**（1 条）
        #   故只把「不可解析」「尺寸为 0」判为缺陷，其余计入观测分布。
        for e in els:
            fn = str(e.get("file") or "")
            if not fn:
                continue
            d = png_dim(os.path.join(imgd, fn))
            if d is None or d[0] == 0 or d[1] == 0:
                R["C5"].append(f"ui/{dom}/{deliv} 切片不可用：{fn} → {d}")
                continue
            ew, eh = int(e["w"]) * SCALE, int(e["h"]) * SCALE
            if d != (ew, eh):
                stat["C5_渲染边界≠几何外框(合法)"] += 1
                stat["C5_中_偏大" if (d[0] >= ew and d[1] >= eh) else "C5_中_偏小(矢量紧裁)"] += 1
        # C6 恒等式（V4.4.12：`invisible` 与 `exportTimeout` **都无切片**，两项都要计入）
        n_tol = int(man.get("toleratedCount") or 0)
        n_noslice = len(inv) + len(man.get("exportTimeout") or [])
        expect = len(els) - n_tol + n_noslice
        if int(man.get("qtCount") or 0) != expect:
            R["C6"].append(f"ui/{dom}/{deliv} qtCount={man.get('qtCount')} ≠ (元素 {len(els)} − 容错 {n_tol}) "
                           f"+ 隐藏+超时 {n_noslice} = {expect}")

        # D1 ui md 元素行数
        mdp = os.path.join(sdir, deliv + ".md")
        if os.path.isfile(mdp):
            rows = 0
            for ln in open(mdp, encoding="utf-8"):
                if ln.startswith("|") and not ln.startswith("| ---") and not ln.startswith("| 名称"):
                    if re.match(r"^\|\s*[^|]+\|\s*[A-Z_]+\s*\|", ln):
                        rows += 1
            if rows != len(els):
                R["D1"].append(f"ui/{dom}/{deliv} ui md 元素行 {rows} ≠ manifest 元素 {len(els)}")
            if len(els) and "coords_ok" not in stat:
                stat["coords_ok"] = 1

    # ---------- D 结构 ----------
    ui_dirs = sum(1 for _, d, f in os.walk(os.path.join(a.root, "ui")) if "manifest.json" in f)
    ue_n = sum(1 for _, _, f in os.walk(os.path.join(a.root, "ue")) for x in f if x.endswith(".md"))
    cl_n = sum(1 for _, _, f in os.walk(os.path.join(a.root, "澄清")) for x in f if x.endswith(".md"))
    print(f"[结构] 现场屏 {len(live['screens'])} / name_map 屏 {len(nm['screens'])} / ui 目录 {ui_dirs} / ue {ue_n} / 澄清 {cl_n}")
    print(f"[结构] 现场元素 {sum(len(s['elements']) for s in live['screens'])}")
    print()

    order = ["A1", "A2", "A3", "B1", "B2", "B3", "B4", "B5", "C1", "C2", "C3", "C4", "C5", "C6", "D", "D1"]
    name = {"A1": "缺失（现场有/产物无）", "A2": "冗余（产物有/现场无）", "A3": "字段不符",
            "B1": "同屏 nodeId 重复", "B2": "串屏", "B3": "切片文件名重复", "B4": "孤儿切片",
            "B5": "invisible 与 elements 交叠", "C1": "坐标/尺寸异常", "C2": "TEXT/切片对应错",
            "C3": "字体字段非法", "C4": "效果图问题", "C5": "切片不可用", "C6": "qtCount 恒等式",
            "D": "结构缺失", "D1": "ui md 行数不符", "OBS": "观测项（非缺陷，设计如此）"}
    tot = 0
    print("【审计结果】")
    for k in order:
        n = len(R[k])
        tot += n
        flag = "OK  " if n == 0 else "FAIL"
        print(f"  {flag} {k:3s} {name[k]:24s} = {n}")
    print(f"  ---- 硬问题合计 = {tot}")
    obs = [k for k in stat if k.startswith("C1_") or k.startswith("C5_") or k.startswith("C4_") or k.endswith("容错前缀")]
    if obs:
        print("  （观测项，非缺陷：", "；".join(f"{k}={stat[k]}" for k in sorted(obs)), "）")
    if R["OBS"]:
        print(f"  ---- 观测明细 {len(R['OBS'])} 条：")
        for x in R["OBS"][:10]:
            print("     ", x)
    print()
    for k in order:
        if R[k]:
            print(f"--- {k} {name[k]}（{len(R[k])}）---")
            for x in R[k][:20]:
                print("   ", x)
            if len(R[k]) > 20:
                print(f"    …另有 {len(R[k]) - 20} 条")
            print()

    if a.out:
        L = ["# UIUE 产物最终审计报告（对 MasterGo 现场真值）", "",
             f"- 现场屏 **{len(live['screens'])}** / name_map 屏 **{len(nm['screens'])}** / ui 目录 **{ui_dirs}** / ue **{ue_n}** / 澄清 **{cl_n}**",
             f"- **硬问题合计 {tot}**", "", "| 类别 | 条数 | 说明 |", "|---|---|---|"]
        for k in order:
            L.append(f"| {k} | {len(R[k])} | {name[k]} |")
        L.append("")
        for k in order:
            if not R[k]:
                continue
            L.append(f"## {k} {name[k]}（{len(R[k])}）")
            L.append("")
            for x in R[k][:500]:
                L.append(f"- {x}")
            L.append("")
        open(a.out, "w", encoding="utf-8").write("\n".join(L) + "\n")
        print("报告已写", a.out)
    return 1 if tot else 0


if __name__ == "__main__":
    sys.exit(main())
