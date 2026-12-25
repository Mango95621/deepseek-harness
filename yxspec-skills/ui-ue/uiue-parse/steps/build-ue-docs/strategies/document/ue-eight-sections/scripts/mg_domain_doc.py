#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_domain_doc.py — 生成大仓级文档 `ue/<大仓>/_大仓说明.md`

背景（V4.4.7）：大仓（`qa_`）**直接下一层**除小仓（`qb_`）外，还挂着
「**小仓↔小仓的跳转关系**」与「**场景/口径说明**」两类备注文本框。
它们**不属于任何单个小仓**，此前只被重复塞进同大仓每一屏的 manifest，**没有归宿**。
现按用户裁决：
  · 大仓级内容 → `ue/<大仓>/_大仓说明.md`（**只存一份**）
  · 各屏 manifest.remarks → **只留屏级 + 元素级**，去掉大仓级

原则：**原文照录，不做语义编造**。
  · 机器能确定的：`【NN-NN】屏名` 引用 → 解析为**当前小仓名**（该编号与屏级备注文本一致者对得上）
  · 机器不能确定的（`是`/`否`/`等待超过10s后` 这类流程节点属哪条边）→ 保持原文，交 AI/澄清判定

用法
----
  python3 mg_domain_doc.py --tree <prefix_tree.json> --name-map <name_map.json> \
        --root project/inputs/parsed_ui_ue [--apply]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ANNO_RE = re.compile(r"【\s*(\d{1,2})\s*[-－]\s*(\d{1,2})\s*】")
# 纯屏标签（）——是屏的标签而非跳转条件，不进「该段备注」
ANNO_LABEL_RE = re.compile(r"^【\s*\d{1,2}\s*[-－]\s*\d{1,2}\s*】")


def strip_qb(n: str) -> str:
    for p in ("qb_", "wb_"):
        if str(n).startswith(p):
            return str(n)[len(p):]
    return str(n)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tree", required=True)
    ap.add_argument("--name-map", required=True, dest="nm")
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()

    tree = json.load(open(a.tree, encoding="utf-8"))
    nm = json.load(open(a.nm, encoding="utf-8"))
    # anno_map 兼容两种形态：dict{annotations:[...]}（旧契约）与 list[...]（当前导出器）
    if isinstance(tree, dict):
        annos = tree.get("annotations") or []
        domains = tree.get("domains") or []
    else:
        annos = tree
        domains = []
    # domains 空时从 name_map 重建（board→域、screen 清单）
    if not domains and isinstance(nm, dict):
        from collections import OrderedDict
        dg = OrderedDict()
        for r in nm.get("screens") or []:
            dg.setdefault(r.get("domain_label", ""), []).append(r)
        domains = [{"name": f"qa_{dl}", "nodeId": None, "screens": [
            {"name": r.get("screen_name", ""), "nodeId": r.get("screen_nodeId")} for r in scs
        ]} for dl, scs in dg.items()]

    # 屏 nodeId -> (大仓名, 小仓交付名)
    scr_of = {}
    dom_label = {}
    for d in domains:
        dl = str(d.get("name", ""))[3:] if str(d.get("name", "")).startswith("qa_") else str(d.get("name", ""))
        dom_label[d.get("nodeId")] = dl
        for s in d.get("screens") or []:
            scr_of[s.get("nodeId")] = (d.get("name"), dl, s)
    deliv_of = {}
    for r in nm["screens"]:
        deliv_of[r["screen_nodeId"]] = r["deliverable"]

    # 屏级备注文本 → 该屏 nodeId（用于把大仓备注里的 `【NN-NN】屏名` 解析成当前小仓名）
    # ★ 关键：`【NN-NN】屏名` 这些文本挂在**大仓级**（屏级很少），故真正的桥是
    #   每屏的 `name_map.anno`（= 该屏最近的那条备注原文）。
    anno2screen = {}
    for x in annos:
        # 兼容 list 形态字段（annoText/screenId）与旧 dict 形态（text/hostNodeId）
        text = str(x.get("annoText") if x.get("annoText") is not None else x.get("text") or "").strip()
        host = x.get("screenId") or x.get("hostNodeId")
        if x.get("hostLevel", "screen") == "screen" and text:
            anno2screen.setdefault(text, host)
    # name_map.anno → 交付名；再建 `【NN-NN】` 码 → 交付名（歧义时记多个）
    anno2deliv, code2deliv = {}, {}
    for r in nm["screens"]:
        at = str(r.get("anno") or "").strip()
        if at:
            anno2deliv[(r["domain_label"], at)] = r["deliverable"]   # ★ 同样按大仓限定（同名备注跨大仓会重）
            m = ANNO_RE.match(at)
            if m:
                # ★ 按**大仓限定**：`【NN-NN】` 是设计侧全局编号，跨大仓会重号（实测 `【02-02】`
                #   在「关机流程」和「充电流程」各有一个），故键带上大仓名
                code2deliv.setdefault((r["domain_label"], f"【{int(m.group(1)):02d}-{int(m.group(2)):02d}】"), []).append(r["deliverable"])

    # 大仓级备注按大仓归集
    per_dom = {}
    for x in annos:
        if x.get("hostLevel") != "domain":
            continue
        per_dom.setdefault(x.get("hostNodeId"), []).append(x)

    # ★ 跳转流程推导（几何，非猜测）：设计把大仓级备注按**流程图**摆位 ——
    #   列 = 场景/分支；列内按 y 排序后，两个屏之间夹着的那段备注 = 该步的**条件/说明**。
    #   故「源屏→目标屏」由几何确定（可信）；备注是"跳转条件"还是"元素说明"属语义，**照录原文不编造**。
    COL_TOL = 700.0        # 列聚类容差（屏宽 1024，同列备注横向偏移不超过约 700 即可归同列）

    def derive_flow(screens, rows):
        """返回 [(源小仓, 目标小仓, [备注原文...]), ...]"""
        items = [{"y": s.get("y", 0), "x": s.get("x", 0), "kind": "scr", "s": s} for s in screens]
        items += [{"y": r.get("y", 0), "x": r.get("x", 0), "kind": "note", "t": str(r.get("text") or "")} for r in rows]
        if not items:
            return []
        # 列聚类：按屏的 x 中心分组
        cols = []
        for s in sorted(screens, key=lambda s: s.get("x", 0)):
            cx = s.get("x", 0) + s.get("w", 0) / 2
            for c in cols:
                if abs(c["cx"] - cx) <= COL_TOL:
                    c["screens"].append(s)
                    c["cx"] = sum(q.get("x", 0) + q.get("w", 0) / 2 for q in c["screens"]) / len(c["screens"])
                    break
            else:
                cols.append({"cx": cx, "screens": [s]})
        out = []
        for c in cols:
            sx = [q.get("x", 0) + q.get("w", 0) / 2 for q in c["screens"]]
            lo, hi = min(sx) - COL_TOL, max(sx) + COL_TOL
            seq = [q for q in items if lo <= q.get("x", 0) + (q.get("w", 0) / 2 if q["kind"] == "scr" else 0) <= hi]
            seq.sort(key=lambda q: q["y"])
            prev = None
            seg = []
            for q in seq:
                if q["kind"] == "scr":
                    if prev is not None and seg:
                        out.append((prev, q["s"], list(seg)))
                    prev = q["s"]
                    seg = []
                else:
                    # `【NN-NN】屏名` 是**屏标签**（贴在屏上方），不是跳转条件 → 不进段
                    if prev is not None and not ANNO_LABEL_RE.match(str(q["t"]).strip()):
                        seg.append(q["t"])
            # 末屏之后的备注：留作该屏的尾部说明（无目标屏）→ 不产生边
        return out

    ROOT = a.root
    written = 0
    flow_written = 0
    stripped = 0
    for dom_node, dl in sorted(dom_label.items(), key=lambda kv: kv[1]):
        rows = per_dom.get(dom_node) or []
        if not rows:
            continue
        screens = [s for s in (next((d for d in tree["domains"] if d.get("nodeId") == dom_node), {}) or {}).get("screens") or []]
        L = [f"# _大仓说明 · {dl}", "",
             f"> 大仓：`{next((d['name'] for d in tree['domains'] if d.get('nodeId') == dom_node), '')}`"
             f"（`{dom_node}`）｜ 小仓 **{len(screens)}** 个 ｜ 大仓级备注 **{len(rows)}** 条",
             "> 来源：MasterGo 大仓**直接下一层**的非 `qt_` TEXT（备注文本框）。",
             "> 用途：**跳转关系**供各小仓 UE `§六 界面跳转` 引用；**场景/口径**为本大仓通用说明。",
             "> ⚠ **原文照录，未做语义编造**：`【NN-NN】` 屏引用已解析为当前小仓名；",
             "> 流程分支（`是`/`否`/`等待超过10s后` 之类属哪条边）需 AI/澄清判定。", "",
             "## 一、本大仓小仓", "", "| 小仓 | 节点 id | 元素数 |", "|---|---|---|"]
        for s in screens:
            L.append(f"| {deliv_of.get(s.get('nodeId'), strip_qb(s.get('name')))} | `{s.get('nodeId')}` | {len(s.get('elements') or [])} |")
        L += ["", "## 二、大仓级备注（原文照录 · 按出现序）", "",
              "| # | 备注原文 | 屏引用 `【NN-NN】` | 解析到的当前小仓 |", "|---|---|---|---|"]
        for i, x in enumerate(rows, 1):
            txt = str(x.get("text") or "").replace("\n", "<br>").replace("|", "/")
            refs = ANNO_RE.findall(str(x.get("text") or ""))
            ref_txt = "、".join(f"【{int(m[0]):02d}-{int(m[1]):02d}】" for m in refs) or "—"
            tgts = []
            txt_raw = str(x.get("text") or "")
            for m in ANNO_RE.finditer(txt_raw):
                code = f"【{int(m.group(1)):02d}-{int(m.group(2)):02d}】"
                # ① 整条文本（码+名）与某屏 anno 完全一致 → 精确；② 退到按码匹配（可能歧义）
                full = txt_raw[m.start():]
                hit = None
                for (adl, at), dv in anno2deliv.items():
                    if adl == dl and at.startswith(code) and full.startswith(at):
                        hit = dv
                        break
                if not hit:
                    cands = code2deliv.get((dl, code)) or []
                    hit = cands[0] if len(cands) == 1 else (cands[0] if cands else None)
                    if len(cands) > 1:
                        hit = "、".join(cands)
                if hit:
                    tgts.append(hit)
            tgt = "、".join(dict.fromkeys([t for t in tgts if t])) or "—"
            L.append(f"| {i} | {txt} | {ref_txt} | {tgt} |")
        # ---- §三 跳转流程（几何推导）----
        flow = derive_flow(screens, rows)
        L += ["", "## 三、跳转流程（由**几何布局**推导：列＝场景/分支，列内两屏之间夹着的备注＝该步条件）", "",
              "> 「源屏→目标屏」由几何**确定**（可信）；备注属「跳转条件」还是「元素说明」属语义，",
              "> **照录原文，不编造**，需 AI/澄清判定。以下各条已同步写入**源屏 UE 的 §六 界面跳转**。", ""]
        if flow:
            L += ["| 源小仓 | 目标小仓 | 该段备注（原文） |", "|---|---|---|"]
            for src, dst, seg in flow:
                na = deliv_of.get(src.get("nodeId"), strip_qb(src.get("name")))
                nb = deliv_of.get(dst.get("nodeId"), strip_qb(dst.get("name")))
                lab = "<br>".join(s.replace("|", "/") for s in seg)
                L.append(f"| {na} | {nb} | {lab} |")
        else:
            L.append("（本大仓未推导出屏间跳转）")

        # ---- 写入各**源屏**的 UE §六 界面跳转 ----
        for src, dst, seg in flow:
            na = deliv_of.get(src.get("nodeId"))
            nb = deliv_of.get(dst.get("nodeId"))
            if not na or not nb:
                continue
            up = os.path.join(ROOT, "ue", dl, na + ".md")
            if not os.path.isfile(up):
                continue
            txt = open(up, encoding="utf-8").read()
            add_rows = []
            for s0 in seg:
                cond = s0.replace("\n", " ").replace("|", "/").strip()
                if not cond:
                    continue
                if f"| {nb} |" in txt and cond in txt:
                    continue        # 已有等价行，不重复
                # ★ 必须标来源：几何只确定「这段备注夹在这两屏之间」，
                #   它是否为**跳转条件**（而非元素/行为说明）属语义，未经确认不得冒充结论。
                add_rows.append(f"| {nb} | {cond}　`⟨大仓流程·待判定⟩` |")
            if not add_rows:
                continue
            lines = txt.split("\n")
            hi = None
            for i, ln in enumerate(lines):
                if ln.startswith("|") and ln.split("|")[1].strip() == "去向":
                    hi = i
                    break
            if hi is None:
                continue
            j = hi + 2
            while j < len(lines) and lines[j].startswith("|"):
                j += 1
            lines[j:j] = add_rows + [
                "",
                f"> ⚠ 上表末 {len(add_rows)} 行由**大仓流程几何推导**自动写入（源：`../_大仓说明.md` §三）。",
                "> 「条件」列为备注**原文** —— 几何只确定「这段备注夹在这两屏之间」，",
                "> 它是否为**跳转条件**（而非元素/行为说明）属语义，**未经确认勿当结论**。",
            ]
            if a.apply:
                open(up, "w", encoding="utf-8").write("\n".join(lines))
            flow_written += len(add_rows)

        L += ["", "## 四、溯源", "",
              f"- 全部来自 `{dom_node}` 的**直接下一层**备注文本框（非 `qt_` 前缀的 TEXT）",
              "- `【NN-NN】` 为设计侧旧编号，已按「与屏级 `name_map.anno` 文本一致」对应当前小仓",
              "- 跳转流程由**几何布局**推导（列＝场景/分支；列内两屏之间的备注＝该步条件）",
              "- 本文件为**大仓级唯一存放处**；各小仓 `manifest.json` 的 `remarks` 只含**屏级 + 元素级**", ""]

        out = os.path.join(a.root, "ue", dl, "_大仓说明.md")
        if a.apply:
            os.makedirs(os.path.dirname(out), exist_ok=True)
            open(out, "w", encoding="utf-8").write("\n".join(L) + "\n")
        # ★ 各屏 manifest：去掉**大仓级** remarks（只留屏级 + 元素级），并留大仓文档指针
        for s in screens:
            dv = deliv_of.get(s.get("nodeId"))
            if not dv:
                continue
            mp = os.path.join(a.root, "ui", dl, dv, "manifest.json")
            if not os.path.isfile(mp):
                continue
            man = json.load(open(mp, encoding="utf-8"))
            rm = man.get("remarks") or []
            keep = [x for x in rm if x.get("hostLevel") != "domain"]
            changed = len(keep) != len(rm)
            ptr = f"../../ue/{dl}/_大仓说明.md"
            if changed or man.get("domainDoc") != ptr:
                man["remarks"] = keep
                man["domainDoc"] = ptr      # 大仓级内容见此处（唯一存放）
                if a.apply:
                    with open(mp, "w", encoding="utf-8") as f:
                        json.dump(man, f, ensure_ascii=False, indent=1)
                stripped += 1
        written += 1
        print(f"  {'写出' if a.apply else '[预演]'} ue/{dl}/_大仓说明.md  （{len(rows)} 条 / {len(screens)} 小仓）")
    print(f"[domain_doc] mode={'APPLY' if a.apply else 'DRY-RUN'}  大仓文档 {written} 份；manifest 去大仓级备注 {stripped} 份；UE §六 写入跳转行 {flow_written} 条")
    return 0


if __name__ == "__main__":
    sys.exit(main())
