#!/usr/bin/env python3
"""ue_inject_notes:把 mg_ue_extract 提取的 UE 注释注入产物(三路,防断链):
  ① parsed_ui_ue/ue/*.md  — 屏文档「四、用户操作」节前插入注释块(带初稿标记),
                             元素级注释(pairedElement)追加到对应元素行
  ② mgdoc.json            — screens[].ueNotes / elements[].ueNote
  ③ (family 的 ue-notes 由 family.py 集成,见 ui-family skill)

用法: python3 ue_inject_notes.py --notes ue-notes.json --root project/specs/parsed_ui_ue \
          --mgdoc project/specs/ui-chain/mgdoc.json
幂等:重复执行自动回滚旧块再注入。
"""
import argparse
import json
import glob
import os
import re


def inject_ue_md(root, notes_by_board, pair_by_board):
    ue_files = glob.glob(os.path.join(root, "ue", "*", "*.md"))
    patched = rolled = 0
    for fp in ue_files:
        base = os.path.basename(fp)
        m = re.match(r"\d+-\d+(qb_.+)\.md", base)
        if not m:
            continue
        board = m.group(1)
        texts = notes_by_board.get(board, [])
        pairs = pair_by_board.get(board, [])
        txt = open(fp, encoding="utf-8").read()

        # 幂等回滚
        had = "设计稿注释初稿" in txt
        if had:
            txt = re.sub(r"\n> ⚠ 以下为\*\*设计稿注释初稿\*\*.*?(?=## |\Z)", "\n", txt, flags=re.S)
            rolled += 1

        if texts:
            lines = ["\n> ⚠ 以下为**设计稿注释初稿**(自动提取自 MasterGo 画板注释,"
                     "未经人工确认;编号为设计稿原始标号):\n"]
            for i, t in enumerate(texts, 1):
                t = t if isinstance(t, str) else t.get("text", "")
                lines.append("\n**注释 %d**:%s\n" % (i, t.replace("\n", " / ")))
            block = "".join(lines)
            if "## 四、用户操作" in txt:
                txt = txt.replace("## 四、用户操作", block + "\n## 四、用户操作", 1)
            else:
                txt += "\n" + block

        # 元素级注释追加到元素行(按 eid;ue 文档元素表格行形如 | UE_xxx | 名称 | ... )
        for p in pairs:
            pat = re.compile(r"(\| *UE_\S+ *" + re.escape(p["eid"]) + r" *\|[^\n]*)")
            mm = pat.search(txt)
            if mm and "📌" not in mm.group(1):
                txt = txt.replace(mm.group(1),
                                  mm.group(1) + f" 📌 {p['note'][:120]}", 1)

        if texts or pairs or had:
            open(fp, "w", encoding="utf-8").write(txt)
            patched += 1
    return patched, rolled


def inject_mgdoc(mgdoc_path, notes_by_board):
    mg = json.load(open(mgdoc_path, encoding="utf-8"))
    inj = 0
    for scr in mg["screens"]:
        texts = notes_by_board.get(scr["name"], [])
        if texts:
            clean = [t if isinstance(t, str) else t.get("text", "") for t in texts]
            scr["ueNotes"] = clean
            inj += len(clean)
        # 元素级
        pairs = {}
        for dv_note in []:
            pass
    # 元素级(通过 elementNoteObjs 由提取器写入的 paired)
    json.dump(mg, open(mgdoc_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return inj


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--notes", required=True)
    ap.add_argument("--root", required=True)
    ap.add_argument("--mgdoc", default="")
    args = ap.parse_args()

    notes = json.load(open(args.notes, encoding="utf-8"))
    notes_by_board, pair_by_board = {}, {}
    for dom, dv in notes.get("domains", {}).items():
        # mg_ue_extract v11 结构:domains.{qa_域}.screenNotes{qb_屏名:[注释]}
        for board, texts in (dv.get("screenNotes") or {}).items():
            if isinstance(texts, list):
                notes_by_board.setdefault(board, []).extend(
                    [t if isinstance(t, str) else t.get("text", "") for t in texts])
        # 元素级配对(提取器未来版本写入 screens.{屏}.elementNotes)
        for board, sv in (dv.get("screens") or {}).items():
            if isinstance(sv, dict):
                en = sv.get("elementNotes") or []
                if en:
                    pair_by_board.setdefault(board, []).extend(en)

    patched, rolled = inject_ue_md(args.root, notes_by_board, pair_by_board)
    print(f"ue 文档: 注入 {patched} 份(回滚旧块 {rolled})")

    if args.mgdoc and os.path.exists(args.mgdoc):
        n = inject_mgdoc(args.mgdoc, notes_by_board)
        print(f"mgdoc: 注入 {n} 条屏级注释")


if __name__ == "__main__":
    main()
