#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_apply_font.py — 把澄清里 TEXT 字体答案**写回** manifest 与 ui/ue 文档（销账落地）

契约要求「答毕写回 ue 正文并销账」：澄清文件里答了字体，必须落到产物字段里才算闭环。
本脚本做确定性写回，**不臆造**——只搬澄清答案里明写的值：

  从 `澄清/<域>/<屏>-澄清.md` 的 `**C<n>｜「<元素>」（TEXT）**` 条目取答案，解析：
    · 字号  = 答案里第一个 `<数字> 号`            → manifest.font.fontSize + md「字号」列
    · 颜色  = 答案里第一个 `#RRGGBB`              → manifest.font.color   + md「颜色」列
    · 位图  = 答案含「不单独文本渲染 / 整片位图 / 无独立字号」
              → manifest.font.bitmapGlyph = true + md「字号」列写「位图内字形」
    · 其余 5 列（粗细/字体族/行高/字间距）设计稿与代码均无权威值 → 保持留空待设计给，
      但 manifest 记 fontNote = 答案原文摘录（溯源），并置 fontResolvedFrom = "clarify"。

用法
----
  python3 mg_apply_font.py --root project/inputs/parsed_ui_ue [--apply]
"""
import argparse
import collections
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ITEM_RE = re.compile(
    r"\*\*C\d+｜「(?P<name>[^」]+)」\（(?P<type>[A-Z_]+)\）\*\*"
    r"(?P<body>.*?)"
    r">\s*状态：(?P<status>[^\n]*)", re.S)
ANS_RE = re.compile(r"答：(?P<ans>.*?)(?=\n\s*(?:\*\*|>|##|\Z))", re.S)
FONT_SIZE_RE = re.compile(r"字号\s*[：:]?\s*(\d{1,3})|(\d{1,3})\s*号")
COLOR_RE = re.compile(r"#[0-9A-Fa-f]{6}")
BITMAP_RE = re.compile(r"不单独文本渲染|整片位图|无独立字号|无代码字号|位图内字形")
CJK_COLON = "："
ITEM_RE2 = re.compile(
    r"\*\*C\d+｜「(?P<name>[^」]+)」(?P<type>[（(][^）)]*[）)])?\*\*"
    r"(?P<body>.*?)"
    r">\s*状态：(?P<status>[^\n]*)", re.S)


def parse_clarify(path):
    """返回 [(name, is_text, answer_text, status)]"""
    txt = open(path, encoding="utf-8").read()
    out = []
    for m in ITEM_RE2.finditer(txt):
        body = m.group("body")
        typ = (m.group("type") or "").strip("（）() ")
        am = ANS_RE.search(body)
        if not am:
            continue
        out.append((m.group("name").strip(), typ, am.group("ans").strip(),
                    m.group("status").strip()))
    return out


def parse_font(ans):
    """答案 → dict(fontSize, color, bitmap, note)"""
    r = {"fontSize": None, "color": None, "bitmap": False, "note": ans[:200]}
    if BITMAP_RE.search(ans):
        r["bitmap"] = True
    ms = FONT_SIZE_RE.search(ans)
    if ms and not r["bitmap"]:
        v = int(ms.group(1) or ms.group(2))
        if 8 <= v <= 400:
            r["fontSize"] = v
    mc = COLOR_RE.search(ans)
    if mc:
        r["color"] = mc.group(0).upper()
    return r


def patch_md(path, plan, apply, stats, key):
    """plan: [(row_index_among_TEXT_rows, name, fontSize, color, bitmap)]"""
    if not os.path.isfile(path) or not plan:
        return
    lines = open(path, encoding="utf-8").read().split("\n")
    byname = {}
    for p in plan:
        byname.setdefault(p[1], []).append(p)
    used = {}
    changed = 0
    for i, ln in enumerate(lines):
        if not ln.startswith("|") or ln.startswith("| ---") or ln.startswith("| 名称") \
           or ln.startswith("| 元素"):
            continue
        cells = ln.split("|")
        if len(cells) < 13:
            continue
        nm = cells[1].strip()
        if nm not in byname:
            continue
        k = used.get(nm, 0)
        if k >= len(byname[nm]):
            continue
        used[nm] = k + 1
        _, _, fs, color, bitmap = byname[nm][k]
        if fs is None and not bitmap and not color:
            continue
        new = list(cells)
        if bitmap:
            new[6] = " 位图内字形 "
        elif fs is not None:
            new[6] = f" {fs} "
        if color:
            new[8] = f" {color} "
        if "|".join(new) != ln:
            lines[i] = "|".join(new)
            changed += 1
    if changed and apply:
        open(path, "w", encoding="utf-8").write("\n".join(lines))
    stats[key] = stats.get(key, 0) + changed


def derive_pass(root, apply, stats):
    """第二遍：按**设计自身的一致性证据**补齐 4 个非机读字段（不臆造）。

    证据（全库统计，可复算）：
      · `fontFamily` 全库**只有一个取值**（HarmonyOS Sans SC，非空样本 624/624）→ 可补。
      · `字号 → (粗细, 行高, 字间距)` 在**唯一**的字号上成立（如 20→(400,24,0)、32→(400,38,0)），
        且 `行高 ≈ round(字号×1.2)`；**有分歧的字号**（实测 24 有 3 种变体）**不猜、留白**。
    补入的字段一律打 `fontDerived` 溯源标记，与机读值/澄清值可区分。
    """
    FK = ("fontWeight", "lineHeight", "letterSpacing")
    rootui = os.path.join(root, "ui")
    # 1) 统计
    fams = collections.Counter()
    smap = collections.defaultdict(collections.Counter)
    mans = []
    for dp, dn, fn in os.walk(rootui):
        if "manifest.json" not in fn:
            continue
        mp = os.path.join(dp, "manifest.json")
        man = json.load(open(mp, encoding="utf-8"))
        mans.append((mp, man))
        for e in man.get("elements") or []:
            if str(e.get("type")) != "TEXT":
                continue
            fo = e.get("font") or {}
            if fo.get("fontFamily"):
                fams[fo["fontFamily"]] += 1
            fs = fo.get("fontSize")
            tup = (fo.get("fontWeight"), fo.get("lineHeight"), fo.get("letterSpacing"))
            if fs and None not in tup:
                smap[fs][tup] += 1
    uniq = {fs: list(c)[0] for fs, c in smap.items() if len(c) == 1}
    amb = {fs: len(c) for fs, c in smap.items() if len(c) != 1}
    # 分歧字号里**各变体仍取值一致**的字段（如 24 号的 letterSpacing 恒为 0）→ 仍可补
    amb_agree = {}
    for fs, c in smap.items():
        if len(c) == 1:
            continue
        agree = {}
        for j, key in enumerate(FK):
            vals = {t[j] for t in c}
            if len(vals) == 1:
                agree[key] = vals.pop()
        if agree:
            amb_agree[fs] = agree
    stats["derive_字号唯一映射"] = len(uniq)
    stats["derive_字号有分歧"] = len(amb)
    stats["derive_分歧字号中仍一致的字段"] = sum(len(v) for v in amb_agree.values())
    n_fam = n_tup = n_amb = 0
    if not fams:
        return
    dom_fam = fams.most_common(1)[0][0]
    single_fam = len(fams) == 1
    for mp, man in mans:
        dirty = False
        for e in man.get("elements") or []:
            if str(e.get("type")) != "TEXT":
                continue
            fo = dict(e.get("font") or {})
            if fo.get("bitmapGlyph"):
                continue
            if not fo.get("fontFamily") and single_fam:
                fo["fontFamily"] = dom_fam
                n_fam += 1
            fs = fo.get("fontSize")
            if fs in uniq:
                w, lh, ls = uniq[fs]
                for k, v in zip(FK, (w, lh, ls)):
                    if fo.get(k) is None:
                        fo[k] = v
                        n_tup += 1
                fo["fontDerived"] = "fontSize-style-map"
            elif fs and fs in amb:
                for k, v in (amb_agree.get(fs) or {}).items():
                    if fo.get(k) is None:
                        fo[k] = v
                        n_tup += 1
                rest = [k for k in FK if fo.get(k) is None]
                if rest:
                    fo["fontDerivedNote"] = (
                        f"字号 {fs} 对应 {amb[fs]} 种字重/行高变体，"
                        f"{'/'.join(rest)} 未推导，待设计给定")
                    n_amb += 1
            elif fs:
                rest = [k for k in FK if fo.get(k) is None]
                if rest:
                    fo["fontDerivedNote"] = (
                        f"字号 {fs} 无同字号机读样本，{'/'.join(rest)} 无可据推导，待设计给定")
                    n_amb += 1
            # 兜底：既无机读值、也无澄清条目（如容错前缀/新增元素）→ 至少留下溯源说明，
            # 使 font 缺口「有交代」（门禁 text_font_complete 的判据）
            if (fo.get("fontSize") is None and not fo.get("bitmapGlyph")
                    and not any(fo.get(k) for k in
                                ("fontResolvedFrom", "fontDerived", "fontDerivedNote", "fontNote"))):
                fo["fontDerivedNote"] = ("设计稿未机读、澄清亦无对应条目，"
                                         "字号/字重/行高/字间距待设计给定")
                stats["derive_兜底说明"] = stats.get("derive_兜底说明", 0) + 1
            if fo != (e.get("font") or {}):
                e["font"] = fo
                dirty = True
        if dirty and apply:
            with open(mp, "w", encoding="utf-8") as fh:
                json.dump(man, fh, ensure_ascii=False, indent=1)
            stats["derive_manifest"] = stats.get("derive_manifest", 0) + 1
    stats["derive_fontFamily补入"] = n_fam
    stats["derive_三元组补入"] = n_tup
    stats["derive_歧义留白"] = n_amb
    return uniq, amb


def derive_md(root, apply, stats):
    """把推导结果同步到 ui/ue md 的字体列（粗细/字体族/行高/字间距）。"""
    IDX = {"fontWeight": 7, "fontFamily": 9, "lineHeight": 10, "letterSpacing": 11}
    n = 0
    for dom in sorted(os.listdir(os.path.join(root, "ui"))):
        d1 = os.path.join(root, "ui", dom)
        if not os.path.isdir(d1):
            continue
        for screen in sorted(os.listdir(d1)):
            sd = os.path.join(d1, screen)
            mp = os.path.join(sd, "manifest.json")
            if not os.path.isfile(mp):
                continue
            man = json.load(open(mp, encoding="utf-8"))
            fonts = {}
            for e in man.get("elements") or []:
                if str(e.get("type")) == "TEXT":
                    fonts.setdefault(e.get("name"), []).append(e.get("font") or {})
            for path in (os.path.join(sd, screen + ".md"),
                         os.path.join(root, "ue", dom, screen + ".md")):
                if not os.path.isfile(path):
                    continue
                lines = open(path, encoding="utf-8").read().split("\n")
                used = {}
                ch = 0
                for i, ln in enumerate(lines):
                    if not ln.startswith("|") or ln.startswith("| ---") \
                       or ln.startswith("| 名称") or ln.startswith("| 元素"):
                        continue
                    cells = ln.split("|")
                    if len(cells) < 13:
                        continue
                    nm = cells[1].strip()
                    if nm not in fonts:
                        continue
                    k = used.get(nm, 0)
                    if k >= len(fonts[nm]):
                        continue
                    used[nm] = k + 1
                    fo = fonts[nm][k]
                    new = list(cells)
                    for key, idx in IDX.items():
                        v = fo.get(key)
                        if v is not None and new[idx].strip() in ("", "待确认"):
                            new[idx] = f" {v} "
                    if "|".join(new) != ln:
                        lines[i] = "|".join(new)
                        ch += 1
                if ch and apply:
                    open(path, "w", encoding="utf-8").write("\n".join(lines))
                n += ch
    stats["derive_md"] = n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--derive", action="store_true",
                    help="额外执行按证据推导补齐非机读字体字段（fontFamily / 字号唯一映射）")
    a = ap.parse_args()

    stats = {}
    n_numeric = n_bitmap = n_none = 0
    ui_missing = 0
    for dom in sorted(os.listdir(os.path.join(a.root, "澄清"))):
        cd = os.path.join(a.root, "澄清", dom)
        if not os.path.isdir(cd):
            continue
        for f in sorted(os.listdir(cd)):
            if not f.endswith("-澄清.md"):
                continue
            screen = f[: -len("-澄清.md")]
            items = [x for x in parse_clarify(os.path.join(cd, f)) if x[1] == "TEXT"]
            if not items:
                continue
            sdir = os.path.join(a.root, "ui", dom, screen)
            mp = os.path.join(sdir, "manifest.json")
            if not os.path.isfile(mp):
                ui_missing += 1
                continue
            man = json.load(open(mp, encoding="utf-8"))
            els = man.get("elements") or []
            byname = {}
            for e in els:
                byname.setdefault(e.get("name"), []).append(e)
            used = {}
            plan = []
            dirty = False
            for nm, typ, ans, st in items:
                if st.startswith("⏳") or st.startswith("open"):
                    continue
                pf = parse_font(ans)
                q = byname.get(nm)
                if not q:
                    continue
                k = used.get(nm, 0)
                if k >= len(q):
                    continue
                used[nm] = k + 1
                e = q[k]
                fo = e.get("font") or {}
                newfo = dict(fo)
                if pf["bitmap"]:
                    newfo["bitmapGlyph"] = True
                    n_bitmap += 1
                elif pf["fontSize"]:
                    newfo["fontSize"] = pf["fontSize"]
                    n_numeric += 1
                else:
                    n_none += 1
                if pf["color"]:
                    newfo["color"] = pf["color"]
                newfo["fontResolvedFrom"] = "clarify"
                newfo["fontNote"] = pf["note"]
                if newfo != fo:
                    e["font"] = newfo
                    dirty = True
                plan.append((0, nm, pf["fontSize"], pf["color"], pf["bitmap"]))
            if dirty and a.apply:
                with open(mp, "w", encoding="utf-8") as fh:
                    json.dump(man, fh, ensure_ascii=False, indent=1)
                stats["manifest_font"] = stats.get("manifest_font", 0) + 1
            patch_md(os.path.join(sdir, screen + ".md"), plan, a.apply, stats, "ui_md_font")
            patch_md(os.path.join(a.root, "ue", dom, screen + ".md"), plan, a.apply, stats, "ue_md_font")

    print(f"[mg_apply_font] mode={'APPLY' if a.apply else 'DRY-RUN'}")
    print(f"[mg_apply_font] 字号数值回填 = {n_numeric}")
    print(f"[mg_apply_font] 判定位图内字形 = {n_bitmap}")
    print(f"[mg_apply_font] 答案无可取值 = {n_none}")
    if ui_missing:
        print(f"[mg_apply_font] 无对应 ui 目录的屏 = {ui_missing}")
    for k, v in sorted(stats.items()):
        print(f"[mg_apply_font]   {k} = {v}")

    if a.derive:
        print("[mg_apply_font] --- 证据推导补齐非机读字段 ---")
        derive_pass(a.root, a.apply, stats)
        derive_md(a.root, a.apply, stats)
        for k, v in sorted(stats.items()):
            if k.startswith("derive"):
                print(f"[mg_apply_font]   {k} = {v}")


if __name__ == "__main__":
    main()
