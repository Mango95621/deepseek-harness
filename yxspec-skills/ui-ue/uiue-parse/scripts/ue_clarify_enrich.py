#!/usr/bin/env python3
"""ue_clarify_enrich:按代码逆向参考(project/design/uiue-reverse)充实 parsed_ui_ue 澄清面。

对齐参考版口径:代码事实只作**候选/依据**,不替人工答;真缺口登记开放项。
范围 = **MasterGo 现有 qa_ 大仓**(设计范围),不登记设计稿外的功能页。
维度登记(按模板 §四 扩号规则):
  D21 设计新增范围   —— 设计稿有屏、整机代码无对应页面(交付范围/优先级裁决)
  D22 设计注释缺失   —— 本屏设计稿旁无注释,交互/动态语义待设计补注

用法: python3 ue_clarify_enrich.py --root project/specs/parsed_ui_ue \
          --reverse project/design/uiue-reverse \
          --notes project/specs/ui-chain/ue-notes.json
幂等:候选行/条目按标记去重,重复执行不叠加。
"""
import argparse
import glob
import json
import os
import re

# ---------- 设计大仓(域NN) ↔ 代码页 映射(人工策展,依据 page-map.json 域归属) ----------

DOMAIN_PAGES = {
    "00": ["radio", "radiofavorite"],
    "01": ["usbaudio", "usbaudiolist", "btmusic"],
    "02": ["video", "videolist"],
    "03": ["picture", "picturemenu"],
    "04": ["vinsetting", "factorycfg", "acselfcheck", "faultcode"],
    "05": ["manual", "manualdir"],
    "06": ["setting"],
    "07": ["btphone", "btphonecall"],
    "08": ["home", "main", "virtualpage"],
    "09": ["ac"],
}
# 设计范围 = MasterGo 现有 qa_ 大仓;代码页仅作对齐候选,不登记设计稿外的功能页
# (用户口径:工业设计部只设计了这些 qa 界面,只澄清这些,不做新增)

# 屏级匹配规则(域NN, 屏名正则, 代码页列表) —— 具体规则在前;"*" 为任意域通配
SCREEN_RULES = [
    ("00", r"喜欢列表", ["radiofavorite"]),
    ("00", r"收音机", ["radio"]),
    ("01", r"USB音乐-列表|USB音乐-列表搜索", ["usbaudiolist"]),
    ("01", r"USB音乐", ["usbaudio"]),
    ("01", r"蓝牙音乐", ["btmusic"]),
    ("02", r"视频-列表", ["videolist"]),
    ("02", r"视频", ["video"]),
    ("03", r"^图片$|pic", ["picture", "picturemenu"]),
    ("04", r"VIN", ["vinsetting"]),
    ("04", r"出厂配置", ["factorycfg"]),
    ("04", r"空调自检", ["acselfcheck"]),
    ("04", r"空调故障", ["faultcode"]),
    ("05", r"用户手册-目录", ["manualdir"]),
    ("05", r"用户手册-搜索", ["manual"]),
    ("06", r"设置", ["setting"]),
    ("07", r"拨号|来电|通话中|三方", ["btphonecall", "btphone"]),
    ("07", r"蓝牙电话", ["btphone"]),
    ("08", r"虚拟开关", ["virtualpage"]),
    ("09", r"空调", ["ac"]),
    ("*", r"^home", ["home", "main"]),
    ("*", r"^USB音乐", ["usbaudio"]),
    ("*", r"^蓝牙音乐", ["btmusic"]),
    ("*", r"^收音机", ["radio"]),
]


def load_reverse(reverse_dir):
    """代码逆向底座:page-map + 各页 ue 的概述段与 §四 导航事实"""
    pm = json.load(open(os.path.join(reverse_dir, "page-map.json"), encoding="utf-8"))
    facts = {}
    for key, meta in pm.items():
        fp = os.path.join(reverse_dir, "ue", meta["domain"], meta["title"] + ".md")
        if not os.path.exists(fp):
            continue
        txt = open(fp, encoding="utf-8").read()
        # 概述段:第一个非引用正文段(## 一、之前)
        m = re.search(r"\n\n([^>#\n][^\n]{20,})\n\n## 一、", txt)
        summary = m.group(1).strip() if m else ""
        # §四 导航表行
        nav = []
        m4 = re.search(r"## 四、导航[^\n]*\n(.*?)(?=\n## |\Z)", txt, re.S)
        if m4:
            for row in re.findall(r"^\| (`[^`]*`|[^|]+) \| ([^|]+) \|$", m4.group(1), re.M):
                call, ev = row[0].strip(), row[1].strip()
                if call.startswith("---") or call.startswith("跳转调用"):
                    continue
                nav.append("%s〔%s〕" % (call, ev))
        facts[key] = {"meta": meta, "summary": summary, "nav": nav[:8]}
    return pm, facts


def match_screen(dom_nn, screen_name):
    for dom, pat, pages in SCREEN_RULES:
        if (dom == dom_nn or dom == "*") and re.search(pat, screen_name):
            return pages
    return []


def cap(s, n=280):
    return s if len(s) <= n else s[:n - 1] + "…"


def enrich_clarify(fp, code_pages, facts, has_notes, notes_count):
    """充实单屏澄清文件:B 区代码候选 + A 区缺口条目;幂等"""
    txt = open(fp, encoding="utf-8").read()
    orig = txt
    m = re.match(r"^(\d+)-\d+qb_(.+?)(?:_注释)?$", os.path.basename(fp)[:-len("-澄清.md")])
    dom_nn, screen_name = m.group(1), m.group(2)

    add_items = []
    if code_pages:
        # 已匹配代码页 → 撤销历史误判的 D21 条目(规则修正后重归对齐)
        txt = re.sub(r"\n\*\*Y\d+｜\[D21｜需求\]\*\* \*\*设计新增·代码未实现\*\*：[^\n]*\n　　答：[^\n]*\n　　> 状态：[^\n]*\n", "\n", txt)
        # B1/B2 代码候选
        for key in code_pages:
            if key not in facts:
                continue
            f = facts[key]
            tag = "（代码逆向·%s「%s」）" % (key, f["meta"]["title"])
            if tag not in txt:
                if f["summary"]:
                    txt = re.sub(r"(\*\*B1｜[^\n]*\n　　答：[^\n]*)",
                                 r"\1\n　　> 候选%s：%s —— 与产品口径核对后回填" % (tag, cap(f["summary"])), txt, count=1)
                if f["nav"]:
                    txt = re.sub(r"(\*\*B2｜[^\n]*\n　　答：[^\n]*)",
                                 r"\1\n　　> 候选%s：代码跳转事实——%s" % (tag, cap("；".join(f["nav"]))), txt, count=1)
    else:
        add_items.append(
            "**Y%d｜[D21｜需求]** **设计新增·代码未实现**：当前整机代码（uiue-reverse 31 页）无对应页面，"
            "本屏属设计新增范围 —— 请裁决交付批次与优先级。"
            % 999)
    if not has_notes:
        add_items.append(
            "**Y%d｜[D22｜工业设计]** **设计注释缺失**：本屏设计稿画板旁无注释（图例未配对或未标注），"
            "交互与动态语义待设计侧补注。"
            % 999)

    # A 区追加(编号顺延,幂等按标题关键词)
    if add_items:
        finals = []
        for it in add_items:
            kw = it.split("**")[3][:14]  # 第 3 段 = 条目标题
            if kw and kw in txt:
                continue
            finals.append(it)
        if finals:
            nums = [int(x) for x in re.findall(r"\*\*Y(\d+)｜", txt)]
            n = max(nums) if nums else 0
            block = ""
            for it in finals:
                n += 1
                it = it.replace("**Y999｜", "**Y%d｜" % n)
                block += "\n" + it + "\n　　答：\n　　> 状态：open ｜ 依据： ｜ 负责人：\n"
            mA = re.search(r"## A\. 本屏开放项", txt)
            mB = re.search(r"\n## B\.", txt[mA.end():]) if mA else None
            if mA and mB:
                at = mA.end() + mB.start()
                txt = txt[:at] + "\n" + block + txt[at:]

    if txt != orig:
        open(fp, "w", encoding="utf-8").write(txt)
        return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--reverse", required=True)
    ap.add_argument("--notes", required=True)
    args = ap.parse_args()

    pm, facts = load_reverse(args.reverse)
    notes = json.load(open(args.notes, encoding="utf-8"))
    notes_by_board = {}
    for dv in notes.get("domains", {}).values():
        for board, texts in (dv.get("screenNotes") or {}).items():
            notes_by_board.setdefault(board, []).extend(texts or [])

    # 逐屏充实 + 统计
    enriched = d20 = d21 = d22 = 0
    screen_rows = []   # (父目录名, fname, code_keys, notes_n)
    matched_pages = set()
    for fp in sorted(glob.glob(os.path.join(args.root, "澄清", "*", "*-澄清.md"))):
        base = os.path.basename(fp)
        m = re.match(r"^(\d+)-\d+qb_(.+?)(?:_注释)?-澄清\.md$", base)
        if not m:
            continue
        dom_nn, board = m.group(1), "qb_" + m.group(2)
        keys = match_screen(dom_nn, m.group(2))
        matched_pages.update(keys)
        nt = len(notes_by_board.get(board, []))
        before = open(fp, encoding="utf-8").read()
        ok = enrich_clarify(fp, keys, facts, nt > 0, nt)
        after = open(fp, encoding="utf-8").read()
        if ok:
            enriched += 1
        if not keys:
            d21 += 1
        if nt == 0:
            d22 += 1
        screen_rows.append((os.path.basename(os.path.dirname(fp)), base, keys, nt))

    # 澄清清单.md 重建(参考版格式 + 维度登记)
    # 范围口径:只澄清 MasterGo 现有 qa_ 大仓(设计范围);代码页仅作对齐候选,
    # 不登记设计稿外的功能页(不做 D20 反向缺口)
    lines = ["# UIUE 澄清清单 · 索引（每屏一份澄清在 澄清/<qa大仓>/<屏>-澄清.md）",
             "> 共 %d 屏（= MasterGo 设计范围 10 大仓）。设计稿注释候选 + 代码逆向候选"
             "（project/design/uiue-reverse，应用源码反向产物，仅作对齐依据）"
             "合并逐屏销账；**代码事实仅作候选与依据，结论以人工回填为准**。" % len(screen_rows),
             "",
             "## 维度登记（本项目扩展，沿用模板 D 编号扩号规则）",
             "",
             "| D | 主题 | 说明 |",
             "| --- | --- | --- |",
             "| D21 | 设计新增·代码未实现 | 设计稿有屏、代码无对应页 —— 裁决交付范围与优先级 |",
             "| D22 | 设计注释缺失 | 画板旁无注释 —— 设计侧补注 |",
             "",
             "## 逐屏索引",
             ""]
    for parent, base, keys, nt in screen_rows:
        cand = ("代码对齐:" + "+".join(keys)) if keys else "设计新增(D21)"
        note = "注释%d" % nt if nt else "无注释(D22)"
        lines.append("- [%s](./澄清/%s/%s) ｜ %s ｜ %s" % (base[:-len("-澄清.md")], parent, base, cand, note))
    open(os.path.join(args.root, "澄清清单.md"), "w", encoding="utf-8").write("\n".join(lines) + "\n")

    print("澄清充实: 更新 %d 份 / %d 屏;D21 设计新增 %d 屏,D22 无注释 %d 屏(范围=设计 qa 大仓,不登记设计外功能页)"
          % (enriched, len(screen_rows), d21, d22))
    out = {"enriched": enriched, "screens": len(screen_rows), "d21": d21, "d22": d22,
           "scope": "mastergo qa domains only"}
    json.dump(out, open(os.path.join(args.root, "澄清", "clarify-enrich-report.json"), "w",
                        encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
