#!/usr/bin/env python3
"""ue_font_backfill:把导出 elements.json 的字体 7 字段回灌 parsed_ui_ue manifest/ui 文档。

门禁 text_font_complete 判据:TEXT 缺字段须带溯源标记(fontNote 等)。
本脚本:manifest.font ← export.font(真值),缺口写 fontNote「设计稿导出缺 …,待设计给定(D16)」;
ui 文档 TEXT 行的说明列附字体摘要。幂等。
"""
import argparse
import glob
import json
import os
import re

FONT_KEYS = ["fontSize", "fontWeight", "color", "fontFamily", "lineHeight",
             "letterSpacing", "textAlign"]


def build_delivery_map(tree_path):
    """交付名 NN-MMqb_X ↔ 屏 nodeId(导出目录名)——按 prefix_tree 域序/域内序。
    与 corpus 编号同源(含嵌套组件屏;嵌套无独立导出目录,由调用侧跳过)。"""
    tree = json.load(open(tree_path, encoding="utf-8"))
    m = {}
    for nn, dom in enumerate(tree.get("domains", [])):
        for mm, scr in enumerate(dom.get("screens", [])):
            m["%02d-%02d" % (nn, mm)] = scr.get("nodeId", "")
    return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--export", required=True)
    ap.add_argument("--tree", required=True)
    args = ap.parse_args()

    dmap = build_delivery_map(args.tree)
    patched = els = 0
    for man_fp in sorted(glob.glob(os.path.join(args.root, "ui", "*", "*", "manifest.json"))):
        scr_dir = os.path.dirname(man_fp)
        delivery = os.path.basename(scr_dir)
        m = re.match(r"^(\d+-\d+)qb_", delivery)
        if not m:
            continue
        sid = dmap.get(m.group(1))
        if not sid:
            continue  # 嵌套组件屏(已过滤,无独立导出)
        exp_fp = os.path.join(args.export, sid.replace(":", "_").replace("/", "_"), "elements.json")
        if not os.path.exists(exp_fp):
            continue
        exp = json.load(open(exp_fp, encoding="utf-8"))
        exp_els = exp.get("elements") if isinstance(exp, dict) else exp
        if not isinstance(exp_els, list):
            continue
        font_by_name = {}
        for e in exp_els:
            if not isinstance(e, dict):
                continue
            if e.get("font"):
                font_by_name[e.get("name")] = e["font"]

        man = json.load(open(man_fp, encoding="utf-8"))
        changed = False
        for e in man.get("elements") or []:
            if str(e.get("type")) != "TEXT":
                continue
            fo = font_by_name.get(e.get("name"))
            if not fo:
                fo = {k: None for k in FONT_KEYS}
                fo["fontMissing"] = FONT_KEYS
            miss = fo.get("fontMissing") or [k for k in FONT_KEYS
                                             if fo.get(k) in (None, "", "待确认")]
            clean = {k: fo.get(k) for k in FONT_KEYS}
            if miss:
                clean["fontNote"] = "设计稿导出缺 %s,待设计给定(D16)" % ",".join(miss)
            e["font"] = clean
            els += 1
            changed = True
        if changed:
            json.dump(man, open(man_fp, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
            patched += 1

            # ui 文档 TEXT 行说明列附字体摘要
            doc = os.path.join(scr_dir, delivery + ".md")
            if os.path.exists(doc):
                txt = open(doc, encoding="utf-8").read()
                for e in man["elements"]:
                    if str(e.get("type")) != "TEXT":
                        continue
                    fo = e["font"]
                    seg = "字号%s" % fo.get("fontSize", "?")
                    if fo.get("color"):
                        seg += " 色%s" % fo["color"]
                    if fo.get("fontFamily"):
                        seg += " " + fo["fontFamily"]
                    if fo.get("fontNote"):
                        seg += "(%s)" % fo["fontNote"]
                    pat = re.compile(r"(\| " + re.escape(e["name"]) + r" \| TEXT \|[^|]+\|[^|]+\|[^|]+\|)([^|\n]*)\|")
                    txt = pat.sub(lambda mm: mm.group(1) + " " + seg + " |" if not mm.group(2).strip()
                                  else mm.group(0), txt, count=1)
                open(doc, "w", encoding="utf-8").write(txt)
    print("字体回灌: %d 屏 / %d TEXT 元素" % (patched, els))


if __name__ == "__main__":
    main()
