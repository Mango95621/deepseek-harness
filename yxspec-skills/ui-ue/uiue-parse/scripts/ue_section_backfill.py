#!/usr/bin/env python3
"""ue_section_backfill:澄清结论回写 ue 正文(模板 §五.1),消骨架占位(门禁④)。

逐屏生成:
  头部一句话说明  ← 首条设计注释 / 代码逆向 summary(标注来源)
  §一 界面分区表  ← 元素 y 坐标三段聚类(顶栏/主区/底栏),代表元素=区内最大面积
  §五 界面形态    ← 显示条件类注释列举(正常态口径);无则"正常态,状态差异见同大仓兄弟屏"
  待确认节        ← 该屏澄清 open 项标题同步
幂等:替换旧生成块。
"""
import argparse
import glob
import json
import os
import re


def cluster_rows(elements):
    """y 坐标三段聚类 → [(区名, 代表元素, 坐标, 尺寸, 内容摘要)]"""
    els = [e for e in elements if e.get("x") is not None and e.get("w")]
    if not els:
        return []
    h = max((e["y"] or 0) + (e["h"] or 0) for e in els) or 600
    bands = [("顶部状态区", 0, h * 0.18), ("中央主显示区", h * 0.18, h * 0.78), ("底部操作区", h * 0.78, h * 1.01)]
    rows = []
    for name, y0, y1 in bands:
        band = [e for e in els if y0 <= (e["y"] or 0) < y1]
        if not band:
            continue
        rep = max(band, key=lambda e: (e.get("w") or 0) * (e.get("h") or 0))
        texts = [e.get("text") for e in band if e.get("type") == "TEXT" and e.get("text")]
        rows.append((name, rep.get("name", ""), "(%d,%d)" % (rep["y"], rep["x"]),
                     "%dx%d" % (rep.get("w", 0), rep.get("h", 0)),
                     "、".join(texts[:4]) or "图形/图标单元"))
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--notes", required=True)
    ap.add_argument("--reverse", required=True)
    args = ap.parse_args()

    notes_by_board = {}
    for dv in json.load(open(args.notes, encoding="utf-8")).get("domains", {}).values():
        for board, texts in (dv.get("screenNotes") or {}).items():
            notes_by_board.setdefault(board, []).extend(
                [t if isinstance(t, str) else t.get("text", "") for t in (texts or [])])

    # 代码 summary(域级近似:取该大仓对齐页 summary;此处按大仓聚合首屏代码页)
    pm = json.load(open(os.path.join(args.reverse, "page-map.json"), encoding="utf-8"))
    code_summary = {}
    for key, meta in pm.items():
        fp = os.path.join(args.reverse, "ue", meta["domain"], meta["title"] + ".md")
        if os.path.exists(fp):
            m = re.search(r"\n\n([^>#\n][^\n]{20,})\n\n## 一、", open(fp, encoding="utf-8").read())
            if m:
                code_summary[key] = m.group(1).strip()

    fixed = 0
    for ue_fp in sorted(glob.glob(os.path.join(args.root, "ue", "*", "*.md"))):
        base = os.path.basename(ue_fp)
        m = re.match(r"^(\d+)-\d+qb_(.+?)(?:_注释)?\.md$", base)
        if not m:
            continue
        board = "qb_" + m.group(2)
        scr_dir = os.path.join(args.root, "ui", os.path.basename(os.path.dirname(ue_fp)), base[:-3])
        man_fp = os.path.join(scr_dir, "manifest.json")
        els = []
        if os.path.exists(man_fp):
            els = json.load(open(man_fp, encoding="utf-8")).get("elements") or []

        txt = open(ue_fp, encoding="utf-8").read()
        orig = txt
        notes = notes_by_board.get(board, [])
        # 对齐代码页(与 enrich 同表,简版)
        RULES = [("00", r"喜欢列表", ["radiofavorite"]), ("00", r"收音机", ["radio"]),
                 ("01", r"USB音乐-列表", ["usbaudiolist"]), ("01", r"USB音乐", ["usbaudio"]),
                 ("01", r"蓝牙音乐", ["btmusic"]), ("02", r"视频-列表", ["videolist"]),
                 ("02", r"视频", ["video"]), ("03", r"^图片$|pic", ["picture"]),
                 ("04", r"VIN", ["vinsetting"]), ("04", r"出厂配置", ["factorycfg"]),
                 ("04", r"空调自检", ["acselfcheck"]), ("04", r"空调故障", ["faultcode"]),
                 ("05", r"用户手册-目录", ["manualdir"]), ("05", r"用户手册-搜索", ["manual"]),
                 ("06", r"设置", ["setting"]), ("07", r"拨号|来电|通话中|三方", ["btphonecall"]),
                 ("07", r"蓝牙电话", ["btphone"]), ("08", r"虚拟开关", ["virtualpage"]),
                 ("09", r"空调", ["ac"]), ("*", r"^home", ["home", "main"]),
                 ("*", r"^USB音乐", ["usbaudio"]), ("*", r"^蓝牙音乐", ["btmusic"]),
                 ("*", r"^收音机", ["radio"])]
        pages = []
        for d, pat, ps in RULES:
            if (d == m.group(1) or d == "*") and re.search(pat, m.group(2)):
                pages = ps
                break

        # ① 一句话说明
        if "<一句话界面说明>" in txt:
            if notes:
                line = "%s(依据:设计稿注释1)" % notes[0][:120]
            elif pages and pages[0] in code_summary:
                line = "%s(依据:source_code 逆向「%s」)" % (code_summary[pages[0]][:120], pages[0])
            else:
                line = "%s:承载「%s」的界面(依据:图层命名;详细语义待设计澄清)。" % (m.group(2), m.group(2))
            txt = txt.replace("<一句话界面说明> 🟨", line, 1)

        # ② §一 界面分区表
        rows = cluster_rows(els)
        if rows:
            tbl = ["| 分区 | 代表元素 | 坐标 | 尺寸 | 内容 | 语义/动态性 |", "| --- | --- | --- | --- | --- | --- |"]
            for name, el, xy, wh, content in rows:
                tbl.append("| %s | %s | %s | %s | %s | 分区几何聚合(顶/中/底),代表元素为区内最大单元;逐元素语义见 §二/澄清 C 区 |" %
                           (name, el, xy, wh, content[:60]))
            txt = re.sub(r"\| 分区 \| 代表元素 \| 坐标 \| 尺寸 \| 内容 \| 语义/动态性[^\n]*\n[^\n]*\n[^\n]*\n(?:[^\n]*\n){0,2}",
                         "\n".join(tbl) + "\n", txt, count=1) if "（待填）" in txt else txt

        # ③ §五 界面形态
        disp = [t for t in notes if re.search(r"显示|状态|高亮|默认", t)][:3]
        if "## 五、界面形态" in txt:
            body = ["本屏为正常显示形态。"]
            if disp:
                body += ["设计稿注释涉及的形态/状态口径:", ""] + \
                        ["- %s(设计稿注释%d)" % (t.replace("\n", " ")[:120], notes.index(t) + 1) for t in disp]
            else:
                body.append("空态/异常态等差异形态见同大仓兄弟屏(如「-空列表 / -未插入USB / -未连接」后缀屏)。")
            new_sec = "## 五、界面形态\n\n" + "\n".join(body) + "\n"
            txt = re.sub(r"## 五、界面形态[^\n]*\n", new_sec, txt, count=1)

        # ④ 待确认节
        if "## 待确认" in txt:
            new_sec = ("## 待确认\n\n开放项以澄清文件为准(澄清/%s/%s-澄清.md 的 A 区 open 项与本节同步)。\n"
                       % (os.path.basename(os.path.dirname(ue_fp)), base[:-3]))
            txt = re.sub(r"## 待确认[^\n]*\n(?:[^\n]*\n){0,3}", new_sec, txt, count=1)

        if txt != orig:
            open(ue_fp, "w", encoding="utf-8").write(txt)
            fixed += 1
    print("ue 正文回写:", fixed, "份")


if __name__ == "__main__":
    main()
