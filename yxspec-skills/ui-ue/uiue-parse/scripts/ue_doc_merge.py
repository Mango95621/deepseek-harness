#!/usr/bin/env python3
"""ue_doc_merge:把 UE 注释合并进 parsed_ui_ue 文档树,并把 ue/ ui/ 目录
重组为「大仓(qa_)/小仓(qb_)」二级架构(对齐 parsed_ui_ue 参考架构):

  ① ue/NN/*.md → ue/qa_<大仓>/NN-NNqb_屏名.md(编号前缀保留防同名撞车)
  ② ui/NN/<屏>/ → ui/qa_<大仓>/<屏>/
  ③ 每小仓文档按注释语义初分填充:§三 显示条件 / §四 用户操作(全集原文照录)
     / §六 界面跳转 / §八 元素动态;已填节去掉 🟨;幂等可重跑
  ④ 每大仓生成 _大仓说明.md(小仓清单 + 统计 + 跳转关系汇总,原文照录不编造)
  ⑤ 全树 md 链接重写(ue/NN/ ui/NN/ → 大仓路径),总览.md 目录树同步

用法: python3 ue_doc_merge.py --root project/specs/parsed_ui_ue \
          --tree project/runtime/uiue-parse/corpus/prefix_tree.json \
          --notes project/specs/ui-chain/ue-notes.json
"""
import argparse
import glob
import json
import os
import re
import shutil


# ---------- 屏名/大仓解析 ----------

def load_domain_map(tree_path):
    """prefix_tree → {qb_屏名: [qa_域名,...]}(保持首现顺序)与 {域名: 屏元素数}"""
    tree = json.load(open(tree_path, encoding="utf-8"))
    scr2dom, dom_elems = {}, {}
    for dom in tree.get("domains", []):
        name = dom.get("name", "")
        elems = dom_elems.setdefault(name, 0)
        for scr in dom.get("screens", []):
            sn = scr.get("name", "")
            scr2dom.setdefault(sn, [])
            if name not in scr2dom[sn]:
                scr2dom[sn].append(name)
            dom_elems[name] += len(scr.get("elements", []))
    return scr2dom, dom_elems


def load_segment_dirmap(screens_path):
    """screens.json 连续同域段 → {编号NN: qa_域名}(编号目录归属的权威判定)"""
    screens = json.load(open(screens_path, encoding="utf-8"))["screens"]
    segs = []
    for i, s in enumerate(screens):
        if segs and segs[-1][1] == s["domain"]:
            segs[-1][3] += 1
        else:
            segs.append(["%02d" % len(segs), s["domain"], i, 1])
    return {seg[0]: "qa_" + seg[1] for seg in segs}


def parse_board(fname):
    """01-04qb_收音机-FM.md → qb_收音机-FM;不匹配返回 None"""
    m = re.match(r"^\d+-\d+(qb_.+?)(?:_注释)?\.md$", fname)
    return m.group(1) if m else None


# ---------- 注释分类(关键词初分,原文照录) ----------

RE_NAV = re.compile(r"入口|切换到|切换至|进入|返回|跳转|回到")
RE_OP = re.compile(r"单击|点击|长按|按下|拖动|滑动|旋转|拨|触摸|按键")
RE_DISP = re.compile(r"显示|隐藏|不显示|默认|高亮|置灰|变灰|点亮|熄灭|刷新")


def classify(txt):
    cats = []
    if RE_NAV.search(txt):
        cats.append("nav")
    if RE_OP.search(txt):
        cats.append("op")
    if RE_DISP.search(txt):
        cats.append("disp")
    return cats or ["dyn"]


# ---------- 小仓文档填充 ----------

def fill_sections(txt, notes, board):
    """把注释按初分类别填入 §三/§四/§六/§八;返回新 txt(幂等:整节重置)"""
    entries = []
    for i, t in enumerate(notes, 1):
        t = (t if isinstance(t, str) else t.get("text", "")).strip()
        if t:
            entries.append({"no": i, "text": t, "cats": classify(t)})

    # 回滚 ue_inject_notes 注入的旧引用块(在「四、用户操作」节标题前)
    txt = re.sub(r"\n> ⚠ 以下为\*\*设计稿注释初稿\*\*.*?(?=## |\Z)", "\n", txt, flags=re.S)

    def section_span(t, key):
        m = re.search(r"## %s[^\n]*\n" % key, t)
        if not m:
            return None, None
        nxt = re.search(r"\n## ", t[m.end():])
        end = m.end() + nxt.start() if nxt else len(t)
        return m.end(), end

    def replace_section(t, key, new_body):
        """整节重置:标题(去 🟨)+ 新节体(旧的空表/旧填充一并替换)"""
        head_m = re.search(r"## %s[^\n]*\n" % key, t)
        if not head_m:
            return t
        _, end = section_span(t, key)
        head = re.sub(r" ?🟨", "", head_m.group(0))  # 已填,去掉待填标记
        return t[:head_m.start()] + head + new_body + t[end:]

    if not entries:
        body = ("\n> ℹ 设计稿该画板旁**未标注注释**;待澄清环节向设计确认。\n")
        txt = replace_section(txt, "四、用户操作", body)
        return txt

    mark = ("\n> ℹ 以下各条为**设计稿注释原文照录**(编号=画板图例数字),"
            "章节归类为关键词自动初分,语义终审留澄清环节。\n")
    lines = [mark, "\n| # | 注释原文(照录) | 初分 |", "| --- | --- | --- |"]
    for e in entries:
        cat = {"nav": "跳转", "op": "操作", "disp": "显示", "dyn": "动态"}[
            "nav" if "nav" in e["cats"] else ("op" if "op" in e["cats"] else
                                              ("disp" if "disp" in e["cats"] else "dyn"))]
        lines.append("| %d | %s | %s |" % (e["no"], e["text"].replace("|", "\\|").replace("\n", " "), cat))
    txt = replace_section(txt, "四、用户操作", "\n" + "\n".join(lines) + "\n")

    # §三 显示条件:显示类
    disp = [e for e in entries if "disp" in e["cats"]]
    if disp:
        lines = [mark, "\n| # | 注释原文(照录) |", "| --- | --- |"]
        for e in disp:
            lines.append("| %d | %s |" % (e["no"], e["text"].replace("|", "\\|").replace("\n", " ")))
        txt = replace_section(txt, "三、显示条件", "\n" + "\n".join(lines) + "\n")

    # §六 界面跳转:入口/切换类
    nav = [e for e in entries if "nav" in e["cats"]]
    if nav:
        lines = [mark, "\n| # | 触发/入口(照录) |", "| --- | --- |"]
        for e in nav:
            lines.append("| %d | %s |" % (e["no"], e["text"].replace("|", "\\|").replace("\n", " ")))
        txt = replace_section(txt, "六、界面跳转", "\n" + "\n".join(lines) + "\n")

    # §八 元素动态:复合类与未分类
    dyn = [e for e in entries if "dyn" in e["cats"] or
           ("op" in e["cats"] and "disp" in e["cats"])]
    if dyn:
        lines = [mark, "\n| # | 注释原文(照录) |", "| --- | --- |"]
        for e in dyn:
            lines.append("| %d | %s |" % (e["no"], e["text"].replace("|", "\\|").replace("\n", " ")))
        txt = replace_section(txt, "八、元素动态与状态说明", "\n" + "\n".join(lines) + "\n")
    return txt


# ---------- 大仓说明 ----------

def build_domain_doc(dom, files, notes_by_board, dom_elems, orphan_count):
    files = [f for f in files
             if not os.path.basename(f).startswith("_")]  # 排除大仓说明自身
    total_notes = sum(len(notes_by_board.get(parse_board(os.path.basename(f)) or "", []))
                      for f in files)
    lines = ["# _大仓说明 · %s" % dom, "",
             "> 大仓:`%s` ｜ 小仓 **%d** 个 ｜ 设计稿注释 **%d** 条 ｜ 数字图例未配对 %s 条"
             % (dom, len(files), total_notes, orphan_count), "",
             "> 原则:**注释原文照录,不做语义编造**;流程分支与条件归属需 AI/澄清判定。",
             "", "## 一、本大仓小仓", "",
             "| 小仓文档 | 注释数 |", "| --- | --- |"]
    for f in sorted(files):
        b = parse_board(os.path.basename(f)) or ""
        lines.append("| [%s](%s) | %d |" % (os.path.basename(f), os.path.basename(f),
                                            len(notes_by_board.get(b, []))))
    lines += ["", "## 二、跳转关系汇总(由注释「入口/切换到」句自动初提)", ""]
    nav_rows = []
    for f in sorted(files):
        b = parse_board(os.path.basename(f)) or ""
        for i, t in enumerate(notes_by_board.get(b, []), 1):
            t = t if isinstance(t, str) else t.get("text", "")
            if RE_NAV.search(t):
                nav_rows.append("| %s | %d | %s |" % (os.path.basename(f), i,
                                                      t.replace("|", "\\|").replace("\n", " ")))
    if nav_rows:
        lines += ["| 源小仓 | # | 注释原文(照录) |", "| --- | --- | --- |"] + nav_rows
    else:
        lines.append("(本大仓注释中未检出跳转语句)")
    lines += ["", "## 三、溯源", "",
              "- 注释来源:MasterGo 画板旁注释文本(层名「注释文字*」)与数字图例配对,"
              "提取器 `mg_ue_extract.py`;注入 `ue_inject_notes.py`;合并本脚本 `ue_doc_merge.py`。",
              "- 元素总数(树内):%d。" % dom_elems.get(dom, 0)]
    return "\n".join(lines) + "\n"


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--tree", required=True)
    ap.add_argument("--notes", required=True)
    ap.add_argument("--screens", default="",
                    help="screens.json 路径;提供时编号目录→大仓用连续段权威映射")
    args = ap.parse_args()
    root = args.root

    scr2dom, dom_elems = load_domain_map(args.tree)
    notes = json.load(open(args.notes, encoding="utf-8"))
    notes_by_board = {}
    for dv in notes.get("domains", {}).values():
        for board, texts in (dv.get("screenNotes") or {}).items():
            notes_by_board.setdefault(board, []).extend(texts)
    orphans = {}
    for dn, dv in notes.get("domains", {}).items():
        on = dv.get("orphanNumMarks") or 0
        orphans[dn] = len(on) if isinstance(on, (list, dict)) else on

    # 1) 收集 ue 文件,按屏名定大仓(多域时取目录内多数投票,平票取首现)
    ue_files = sorted(glob.glob(os.path.join(root, "ue", "*", "*.md")))
    plan = []  # (src, dom, board)
    votes = {}
    for fp in ue_files:
        board = parse_board(os.path.basename(fp))
        doms = scr2dom.get(board, [])
        cur = os.path.basename(os.path.dirname(fp))
        votes.setdefault((cur, doms[0] if doms else "_unfiled"), 0)
        for d in doms:
            votes[(cur, d)] = votes.get((cur, d), 0) + 1
    dir_dom = {}
    seg_map = (load_segment_dirmap(args.screens)
               if args.screens and os.path.exists(args.screens) else {})
    for cur in {c for c, _ in votes}:
        if re.match(r"^\d+$", cur) and cur in seg_map:
            dir_dom[cur] = seg_map[cur]  # 权威:编号段映射
        else:
            best = max([(v, d) for (c, d), v in votes.items() if c == cur],
                       default=None)
            dir_dom[cur] = best[1] if best else "_unfiled"
    for fp in ue_files:
        board = parse_board(os.path.basename(fp))
        doms = scr2dom.get(board, [])
        cur = os.path.basename(os.path.dirname(fp))
        dom = dir_dom[cur] if board is None else (dir_dom[cur] if cur in
                                                  (scr2dom.get(board) or [None]) or not doms
                                                  else dir_dom[cur])
        plan.append((fp, dom, board))

    # 2) 建大仓目录,搬移 ue 与 ui(仅当存在编号目录时;已是大仓结构则跳过)
    moved = 0
    link_map = []  # (旧rel, 新dom)
    if any(re.match(r"^\d+$", c) for c in dir_dom):
        for fp, dom, board in plan:
            new_dir = os.path.join(root, "ue", dom)
            os.makedirs(new_dir, exist_ok=True)
            dst = os.path.join(new_dir, os.path.basename(fp))
            if os.path.abspath(fp) != os.path.abspath(dst):
                shutil.move(fp, dst)
                moved += 1
            link_map.append((os.path.basename(fp), dom, board))
        for d in glob.glob(os.path.join(root, "ue", "[0-9]*")):
            if not os.listdir(d):
                os.rmdir(d)

        ui_moved = 0
        for sub in glob.glob(os.path.join(root, "ui", "[0-9]*", "*")):
            cur = os.path.basename(os.path.dirname(sub))
            dom = dir_dom.get(cur, "_unfiled")
            board = os.path.basename(sub)
            bname = re.match(r"^\d+-\d+(qb_.+?)(?:_注释)?$", board)
            if bname and scr2dom.get(bname.group(1)):
                dom = scr2dom[bname.group(1)][0] if len(scr2dom[bname.group(1)]) == 1 else dom
            new_dir = os.path.join(root, "ui", dom)
            os.makedirs(new_dir, exist_ok=True)
            dst = os.path.join(new_dir, board)
            if os.path.abspath(sub) != os.path.abspath(dst):
                shutil.move(sub, dst)
                ui_moved += 1
        for d in glob.glob(os.path.join(root, "ui", "[0-9]*")):
            if not os.listdir(d):
                os.rmdir(d)
    else:
        ui_moved = 0
        for fp in ue_files:
            link_map.append((os.path.basename(fp),
                             os.path.basename(os.path.dirname(fp)),
                             parse_board(os.path.basename(fp))))

    # 3) 注释填充 + 链接重写(全树 md)
    dom_files = {}
    for fname, dom, board in link_map:
        dom_files.setdefault(dom, []).append(
            os.path.join(root, "ue", dom, fname))
    rewritten = filled = 0
    for md in glob.glob(os.path.join(root, "**", "*.md"), recursive=True):
        rel = os.path.relpath(md, root)
        txt = open(md, encoding="utf-8").read()
        orig = txt
        # ue/NN/<file> 或 ue/NN/ 形式 → 大仓
        for fname, dom, board in link_map:
            stem = fname[:-3] if fname.endswith(".md") else fname
            for pat, rep in ((r"ue/\d+/%s" % re.escape(fname), "ue/%s/%s" % (dom, fname)),
                             (r"ui/\d+/%s" % re.escape(stem), "ui/%s/%s" % (dom, stem))):
                txt = re.sub(pat, rep, txt)
        # 域编号目录整体引用(如目录树列表)
        txt = re.sub(r"(ue|ui)/(\d+)(?=[/\s)`])",
                     lambda m: "%s/%s" % (m.group(1), dir_dom.get(m.group(2), m.group(2))), txt)
        # 小仓填充
        base = os.path.basename(md)
        board = parse_board(base)
        if board and rel.startswith("ue" + os.sep):
            bname = os.path.basename(md)
            fp = md
            for f2, dom2, b2 in link_map:
                if f2 == bname:
                    fp = os.path.join(root, "ue", dom2, bname)
                    break
            if os.path.exists(fp):
                notes_list = notes_by_board.get(board, [])
                new_txt = fill_sections(open(fp, encoding="utf-8").read(), notes_list, board)
                if new_txt != open(fp, encoding="utf-8").read():
                    open(fp, "w", encoding="utf-8").write(new_txt)
                    filled += 1
        if txt != orig:
            open(md, "w", encoding="utf-8").write(txt)
            rewritten += 1

    # 4) 大仓说明
    made = 0
    for dom, files in sorted(dom_files.items()):
        if dom == "_unfiled" or not files:
            continue
        doc = build_domain_doc(dom, files, notes_by_board, dom_elems,
                               orphans.get(dom, 0))
        open(os.path.join(root, "ue", dom, "_大仓说明.md"), "w",
             encoding="utf-8").write(doc)
        made += 1

    print("大仓目录重组: ue 移动 %d 份, ui 移动 %d 个;大仓说明 %d 份;注释填充 %d 份;链接重写 %d 份"
          % (moved, ui_moved, made, filled, rewritten))
    print("目录→大仓判定:", json.dumps(dir_dom, ensure_ascii=False))


if __name__ == "__main__":
    main()
