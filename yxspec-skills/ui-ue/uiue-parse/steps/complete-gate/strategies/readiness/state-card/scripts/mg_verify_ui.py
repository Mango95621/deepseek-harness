#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_verify_ui.py — UI 产物 ↔ MasterGo 元素树 确定性复验（A4复核 / 复验闭环）

用途
----
把「本轮 MasterGo 枚举出来的元素树」（prefix_tree.json，唯一拉取事实源）与
「已落盘的 UI 产物」（ui/<域>/<屏>/manifest.json + 图片/ + 效果图.png）做**逐元素差集**，
确定性地判出三类问题 —— 缺失 / 冗余 / 信息错：

  ① missing     树里有、产物没有            → 漏收（元素被吞）
  ② redundant   产物有、树里没有            → 多收（臆造/串屏/重复收录）
  ③ info        两侧都有但字段不符          → 信息错（类型/坐标/尺寸/文本）
  ④ file        图片文件对不上（缺文件 / TEXT 却带文件 / 文件未被引用）
  ⑤ font        TEXT 行字体 7 字段缺失       → D16 待澄清量（非硬错，单独计数）
  ⑥ artifacts   效果图.png / 目录结构缺失

匹配口径
--------
不以屏名匹配（屏名可能重名/加 _N 后缀），而以**元素 nodeId** 为公共键：
  元素 nodeId 形如 `<屏内中间层>/<叶子>`（**首段不是屏 nodeId**，是屏与元素之间的中间层），
  两侧（元素树 / 产物 manifest）由同一套枚举+导出链路写出，**同一元素的 nodeId 字符串完全一致**。
故：以元素树建立全局 `nodeId -> (屏, 域, 元素)` 索引，再用产物 manifest 的元素 nodeId 反查，
即可同时判出「归属哪一屏」「是否在树中」「字段是否相符」。

坐标口径
--------
元素树 x/y 为**页面绝对坐标**；产物 manifest 为**屏内相对坐标**（rebuild 已减屏原点）。
本脚本用 `树绝对 − 屏绝对原点` 还原相对坐标后再比，容忍 ±1px 取整。

退出码
------
0 = 无 ①②③④⑥ 类问题（⑤ font 仅计数，不判 fail）；1 = 存在硬问题。
用法
----
  python3 mg_verify_ui.py --tree <prefix_tree.json> --root project/inputs/parsed_ui_ue \
                          [--out-uiue-dir <中间产物目录，写 report] [--md <report.md>] [--json <report.json>]
"""
import argparse
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FONT_KEYS = ["fontSize", "fontWeight", "color", "fontFamily",
             "lineHeight", "letterSpacing", "textAlign"]
COORD_TOL = 1  # px


def load_json(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def build_elem_index(tree):
    """元素 nodeId -> (屏记录, 域记录, 元素记录)；并返回屏 nodeId -> (屏, 域)"""
    emap = {}
    smap = {}
    dup = []
    for d in tree.get("domains") or []:
        for s in d.get("screens") or []:
            smap[s.get("nodeId")] = (s, d)
            for e in s.get("elements") or []:
                nid = str(e.get("nodeId") or "")
                if nid in emap:
                    dup.append(nid)
                emap[nid] = (s, d, e)
    return emap, smap, dup


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tree", required=True, help="prefix_tree.json（A3 枚举产物）")
    ap.add_argument("--root", required=True, help="parsed_ui_ue 产物根")
    ap.add_argument("--export", default="", help="A4 导出根（读各屏 elements.json 的 invisible，"
                                                "用于把「设计稿隐藏变体」与真缺失区分开）")
    ap.add_argument("--md", default="", help="报告输出 .md 路径")
    ap.add_argument("--json", dest="js", default="", help="报告输出 .json 路径")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    tree = load_json(args.tree)
    emap, smap, dup = build_elem_index(tree)

    # 隐藏变体 / 容错前缀：两类**已知合理**的树元素，不算缺失
    invisible_ids = set()
    if args.export and os.path.isdir(args.export):
        for d in os.listdir(args.export):
            ep = os.path.join(args.export, d, "elements.json")
            if os.path.isfile(ep):
                try:
                    for it in (load_json(ep).get("invisible") or []):
                        invisible_ids.add(str(it.get("nodeId")))
                except Exception:
                    pass
    TOL_PREFIX = ("kmqt_", "wb_")

    # 收集产物侧：所有 manifest.json
    manifests = []
    ui_root = os.path.join(args.root, "ui")
    for dp, dn, fn in os.walk(ui_root):
        if "manifest.json" in fn:
            manifests.append(os.path.join(dp, "manifest.json"))

    problems = {
        "missing": [], "redundant": [], "info": [], "file": [],
        "font": [], "artifacts": [], "screen_unmatched": [],
        "invisible_expected": [], "tolerated": [], "empty_screen": [],
    }
    covered_tree_screens = set()   # 树屏 nodeId，已被产物覆盖
    tot_tree_elems = 0
    tot_prod_elems = 0
    n_text = 0
    empty_manifests = 0

    for mp in sorted(manifests):
        sdir = os.path.dirname(mp)
        rel_sdir = os.path.relpath(sdir, args.root).replace("\\", "/")
        try:
            man = load_json(mp)
        except Exception as ex:
            problems["info"].append(f"{rel_sdir} manifest 解析失败：{ex}")
            continue

        oe = {str(e.get("nodeId")): e for e in (man.get("elements") or [])}
        tot_prod_elems += len(oe)
        if not oe:
            empty_manifests += 1
            # 0 元素屏统一由「⑦ empty_screen」按屏 nodeId 报一次，此处不重复计为硬缺陷

        # 该 manifest 归属哪一树屏：取其元素 nodeId 的多数归属
        vote = {}
        for nid in oe:
            hit = emap.get(nid)
            if hit:
                vote[hit[0].get("nodeId")] = vote.get(hit[0].get("nodeId"), 0) + 1
        if not vote:
            if oe:
                problems["screen_unmatched"].append(
                    f"{rel_sdir} 共 {len(oe)} 个元素 nodeId 在元素树中全部找不到 → 整屏不匹配（疑似串屏/臆造/旧轮残留）")
            continue
        sowner = max(vote.items(), key=lambda kv: kv[1])[0]
        ts, td = smap[sowner]
        covered_tree_screens.add(sowner)
        te = {str(e.get("nodeId")): e for e in (ts.get("elements") or [])}
        tot_tree_elems += len(te)
        # 串屏检查：产物里出现了属于别的屏的元素
        for nid in oe:
            hit = emap.get(nid)
            if hit and hit[0].get("nodeId") != sowner:
                problems["redundant"].append(
                    f"{rel_sdir} 元素 `{oe[nid].get('name')}` nodeId={nid} 实属屏 `{hit[0].get('name')}`（域 {hit[1].get('name')}）→ 串屏")

        # ① 缺失（扣除「隐藏变体」与「容错前缀」两类已知合理项）
        for nid, e in te.items():
            if nid in oe:
                continue
            if nid in invisible_ids:
                problems["invisible_expected"].append(
                    f"{rel_sdir} `{e.get('name')}`（设计稿隐藏变体，无切片）")
            elif str(e.get("name") or "").startswith(TOL_PREFIX):
                problems["tolerated"].append(
                    f"{rel_sdir} `{e.get('name')}`（容错前缀元素）")
            else:
                problems["missing"].append(
                    f"{rel_sdir}（树屏 `{ts.get('name')}`）缺元素 `{e.get('name')}` ({e.get('type')}) nodeId={nid}")

        # ② 冗余（树里完全没有该 nodeId）
        for nid, e in oe.items():
            if nid not in emap:
                problems["redundant"].append(
                    f"{rel_sdir} 多元素 `{e.get('name')}` ({e.get('type')}) nodeId={nid}（树中不存在）")

        # ③ 信息错（类型/相对坐标/尺寸/文本）
        sx, sy = ts.get("x") or 0, ts.get("y") or 0
        for nid in set(te) & set(oe):
            t, o = te[nid], oe[nid]
            if str(t.get("type")) != str(o.get("type")):
                problems["info"].append(
                    f"{rel_sdir} `{t.get('name')}` 类型不符：树={t.get('type')} 产物={o.get('type')}")
            ex, ey = (t.get("x") or 0) - sx, (t.get("y") or 0) - sy
            for k, exp in (("x", ex), ("y", ey), ("w", t.get("w")), ("h", t.get("h"))):
                got = o.get(k)
                if got is None or abs(float(got) - float(exp or 0)) > COORD_TOL:
                    problems["info"].append(
                        f"{rel_sdir} `{t.get('name')}` {k} 不符：树={exp} 产物={got}")
            if str(t.get("type")) == "TEXT":
                n_text += 1
                tt = (t.get("text") or "").strip()
                ot = (o.get("text") or "").strip()
                if tt != ot:
                    problems["info"].append(
                        f"{rel_sdir} `{t.get('name')}` 文本不符：树={tt!r} 产物={ot!r}")
                fo = o.get("font") or {}
                if fo.get("bitmapGlyph"):
                    continue          # 已澄清：位图内字形，无独立字号（合理）
                fmiss = [k for k in FONT_KEYS if fo.get(k) in (None, "", "待确认")]
                if fmiss:
                    problems["font"].append(f"{rel_sdir} `{t.get('name')}` 缺字体字段 {fmiss}")

        # ④ 图片文件对账
        imgdir = os.path.join(sdir, "图片")
        on_disk = set(x for x in os.listdir(imgdir) if not x.startswith(".")) if os.path.isdir(imgdir) else set()
        referenced = set()
        for nid, o in oe.items():
            t = te.get(nid, {})
            is_text = str(o.get("type")) == "TEXT"
            fn = str(o.get("file") or "")
            if is_text:
                if fn:
                    problems["file"].append(
                        f"{rel_sdir} TEXT `{o.get('name')}` 不应带切片，却写 file={fn}")
                continue
            if not fn:
                problems["file"].append(f"{rel_sdir} `{o.get('name')}` 非 TEXT 却无切片文件名")
                continue
            referenced.add(fn)
            if fn not in on_disk:
                problems["file"].append(f"{rel_sdir} 切片文件缺失：图片/{fn}")
        for orphan in sorted(on_disk - referenced):
            problems["file"].append(f"{rel_sdir} 切片未被 manifest 引用（疑似孤儿）：图片/{orphan}")

        # ⑥ 效果图
        fx = os.path.join(sdir, "效果图.png")
        if not os.path.isfile(fx):
            problems["artifacts"].append(f"{rel_sdir} 缺 效果图.png")

        # manifest 自洽：qtCount 是**该屏 `qt_` 节点总数**（含隐藏变体），
        # 容错前缀元素（kmqt_ 等）不计入 qtCount（见 manifest.toleratedCount）。
        # 恒等式：qtCount = (已收元素数 − 容错元素数) + 隐藏变体数
        if man.get("qtCount") is not None:
            n_tol = int(man.get("toleratedCount") or 0)
            n_inv = len(man.get("invisible") or [])
            expect = len(oe) - n_tol + n_inv
            if int(man["qtCount"]) != expect:
                problems["info"].append(
                    f"{rel_sdir} manifest.qtCount={man['qtCount']} ≠ (元素 {len(oe)} − 容错 {n_tol}) "
                    f"+ 隐藏 {n_inv} = {expect}（恒等式不成立）")

    # ⑦ 树里有、产物整屏没有（0 元素屏单列，属设计侧缺口而非产物缺陷）
    for nid, (s, d) in sorted(smap.items()):
        if nid in covered_tree_screens:
            continue
        n_el = len(s.get("elements") or [])
        if n_el == 0:
            problems["empty_screen"].append(
                f"屏 `{s.get('name')}`（域 {d.get('name')}，nodeId={nid}）**无 `qt_` 元素** → "
                f"设计侧缺口：需补 `qt_` 前缀标注")
        else:
            problems["artifacts"].append(
                f"屏 `{s.get('name')}` nodeId={nid}（域 {d.get('name')}，{n_el} 元素）在产物中无对应 manifest → 整屏缺失")

    # ⑧ 树内 nodeId 重复（枚举侧重复收录，会污染逐屏归属）
    for nid in sorted(set(dup)):
        problems["redundant"].append(f"元素树内 nodeId 重复收录：{nid}（{dup.count(nid)} 次）")

    hard = sum(len(problems[k]) for k in ("missing", "redundant", "info", "file", "artifacts", "screen_unmatched"))

    if not args.quiet:
        print(f"[mg_verify_ui] 产物屏数={len(manifests)}（其中空 manifest {empty_manifests}）  树屏数={len(smap)}")
        print(f"[mg_verify_ui] 树元素合计={tot_tree_elems}  产物元素合计={tot_prod_elems}  TEXT={n_text}")
        for k in ("screen_unmatched", "missing", "redundant", "info", "file", "artifacts",
                  "invisible_expected", "tolerated", "empty_screen", "font"):
            print(f"[mg_verify_ui] {k:18s} = {len(problems[k])}")
        print(f"[mg_verify_ui] 硬问题合计 = {hard}")

    if args.md:
        L = ["# UI 产物 ↔ MasterGo 元素树 复验报告", ""]
        L.append(f"- 产物屏数 **{len(manifests)}**（空 manifest **{empty_manifests}**） / 元素树屏数 **{len(smap)}**")
        L.append(f"- 树元素合计 **{tot_tree_elems}** / 产物元素合计 **{tot_prod_elems}** / TEXT **{n_text}**")
        L.append(f"- **硬问题合计 {hard}**")
        L.append("")
        L.append("| 类别 | 条数 | 说明 |")
        L.append("|---|---|---|")
        desc = {
            "screen_unmatched": "产物有、树无的屏（串屏/臆造）",
            "missing": "树有、产物无（漏收）",
            "redundant": "产物有、树无（多收）",
            "info": "类型/坐标/尺寸/文本不符",
            "file": "切片文件对不上（缺文件/孤儿/TEXT 带图）",
            "font": "TEXT 字体字段缺失（非硬错，属待澄清）",
            "artifacts": "整屏缺失 / 缺效果图 / 空 manifest",
            "invisible_expected": "设计稿隐藏变体（无切片，合理，仅计数）",
            "tolerated": "容错前缀元素（kmqt_/wb_ 等设计侧笔误，另计）",
            "empty_screen": "无 qt_ 元素的屏（设计侧缺口，需补前缀）",
        }
        for k in ("screen_unmatched", "missing", "redundant", "info", "file", "artifacts",
                  "invisible_expected", "tolerated", "empty_screen", "font"):
            L.append(f"| {k} | {len(problems[k])} | {desc[k]} |")
        L.append("")
        for k in ("screen_unmatched", "missing", "redundant", "info", "file", "artifacts"):
            if not problems[k]:
                continue
            L.append(f"## {k}（{len(problems[k])}）")
            L.append("")
            for line in problems[k][:500]:
                L.append(f"- {line}")
            if len(problems[k]) > 500:
                L.append(f"- …（另有 {len(problems[k]) - 500} 条，见 JSON）")
            L.append("")
        with open(args.md, "w", encoding="utf-8") as f:
            f.write("\n".join(L) + "\n")

    if args.js:
        with open(args.js, "w", encoding="utf-8") as f:
            json.dump({"totals": {"product_screens": len(manifests), "empty_manifests": empty_manifests,
                                  "tree_screens": len(smap),
                                  "tree_elems": tot_tree_elems, "product_elems": tot_prod_elems,
                                  "text_elems": n_text, "hard_problems": hard},
                       "problems": problems}, f, ensure_ascii=False, indent=2)

    return 1 if hard else 0


if __name__ == "__main__":
    sys.exit(main())
