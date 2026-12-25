#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_fix_residue.py — 补齐 UI 产物的三类残留（留痕，不臆造）

1. **隐藏变体留痕**：导出侧判为 `invisible`（导出抛 `transparent or invisible`）的 `qt_` 节点
   目前在产物中**完全消失**，与契约「带 `qt_` 前缀者一律保留入产物」冲突。
   → 写进 `manifest.json` 的 `invisible` 数组（含屏内相对坐标，取自枚举树）
     + 在 ui md 说明块补一行汇总（不逐条占表行，避免与 ue §二 可见元素语义冲突）。

2. **容错前缀元素**：`kmqt_`（用户裁决保留的笔误）等被导出链的 `/^qt_/` 漏掉 →
   按 `qt_` 同等待遇补入 manifest 与 ui/ue 文档表行。

3. **空屏留痕**：`qtCount == 0` 的屏（其子层全部无前缀 → 按规则丢弃）在 md 补一行说明，
   标为设计侧缺口，不再是无解释的空目录。

用法
----
  python3 mg_fix_residue.py --tree <prefix_tree.json> --name-map <name_map.json> \
        --export <export 根> --root <parsed_ui_ue> [--apply]
"""
import argparse
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

MARK_INV = "<!-- uiue:invisible-residue -->"
MARK_EMPTY = "<!-- uiue:empty-screen -->"
MARK_TOL = "<!-- uiue:tolerated-prefix -->"
TOL_PREFIX = ("kmqt_", "wb_")


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def dump(p, o):
    with open(p, "w", encoding="utf-8") as f:
        json.dump(o, f, ensure_ascii=False, indent=1)


def tree_index(tree):
    """screenNodeId -> (域, 屏, {elemNodeId: elem, name: [...]})"""
    out = {}
    for d in tree["domains"]:
        for s in d.get("screens") or []:
            els = s.get("elements") or []
            out[s["nodeId"]] = {
                "domain": d, "screen": s,
                "by_id": {str(e["nodeId"]): e for e in els},
            }
    return out


def replace_marked(path, marker, payload, apply, stats, key):
    """把 md 里带 marker 的段落替换为 payload（多行字符串，不含 marker 行）。"""
    if not os.path.isfile(path):
        return
    txt = open(path, encoding="utf-8").read()
    block = marker + "\n" + payload.rstrip() + "\n"
    if marker in txt:
        # 已有 → 替换到下一个空行或下一个标题
        pat = re.compile(re.escape(marker) + r".*?(?=\n\n|\n#|\Z)", re.S)
        new = pat.sub(block.rstrip("\n"), txt, count=1)
        if new != txt:
            if apply:
                open(path, "w", encoding="utf-8").write(new)
            stats[key] = stats.get(key, 0) + 1
        return
    # 插入到说明块之后（第一个空行处）
    lines = txt.split("\n")
    ins = 0
    for i, ln in enumerate(lines):
        if ln.startswith(">"):
            ins = i + 1
    lines.insert(ins, "\n" + block.rstrip("\n"))
    if apply:
        open(path, "w", encoding="utf-8").write("\n".join(lines))
    stats[key] = stats.get(key, 0) + 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tree", required=True)
    ap.add_argument("--name-map", required=True, dest="nm")
    ap.add_argument("--export", required=True)
    ap.add_argument("--root", required=True)
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()

    T = tree_index(load(a.tree))
    NM = {s["screen_nodeId"]: s for s in load(a.nm)["screens"]}
    stats = {}
    inv_total = 0
    tol_total = 0
    empty_total = 0

    # ---------- 1 & 3：隐藏变体 + 空屏 ----------
    for snid, rec in NM.items():
        dirname = snid.replace(":", "_")
        ep = os.path.join(a.export, dirname, "elements.json")
        if not os.path.isfile(ep):
            continue
        ex = load(ep)
        deliv = rec["deliverable"]
        sdir = os.path.join(a.root, "ui", rec["domain_code"], deliv)
        mp = os.path.join(sdir, "manifest.json")
        md = os.path.join(sdir, deliv + ".md")
        umd = os.path.join(a.root, "ue", rec["domain_code"], deliv + ".md")
        ti = T.get(snid) or {}
        sx, sy = (ti.get("screen") or {}).get("x") or 0, (ti.get("screen") or {}).get("y") or 0
        by_id = ti.get("by_id") or {}

        man = load(mp) if os.path.isfile(mp) else None

        # --- 0 对账：qtCount 以**导出侧**为唯一权威；容错前缀元素另计 ---
        if man is not None:
            ex_ids = set(str(x.get("nodeId")) for x in (ex.get("elements") or []))
            ex_ids |= set(str(x.get("nodeId")) for x in (ex.get("invisible") or []))
            tol_ids = [str(e.get("nodeId")) for e in (man.get("elements") or [])
                       if str(e.get("nodeId")) not in ex_ids]
            want_q = int(ex.get("qtCount") or 0)
            if (man.get("qtCount") != want_q
                    or int(man.get("toleratedCount") or 0) != len(tol_ids)):
                man["qtCount"] = want_q
                man["toleratedCount"] = len(tol_ids)
                man["tolerated"] = tol_ids
                if a.apply:
                    dump(mp, man)
                stats["manifest_reconcile"] = stats.get("manifest_reconcile", 0) + 1

        # --- 0b 隐藏图层留痕透传（2026-10-28）：导出侧按 isVisible=false 剔除、未拉的元素，只记 name/nodeId/via，不计入 qtCount ---
        sk = ex.get("skippedHidden")
        if man is not None and sk is not None and man.get("skippedHidden") != sk:
            man["skippedHidden"] = sk
            if a.apply:
                dump(mp, man)
            stats["manifest_skipped_hidden"] = stats.get("manifest_skipped_hidden", 0) + 1

        # --- 1 隐藏变体 ---
        inv = ex.get("invisible") or []
        if inv:
            arr = []
            for it in inv:
                e = by_id.get(str(it["nodeId"]))
                r = {"name": it.get("name"), "type": it.get("type"), "nodeId": it["nodeId"],
                     "invisible": True, "file": None}
                if e:
                    r.update({"x": int(e["x"]) - int(sx), "y": int(e["y"]) - int(sy),
                              "w": int(e["w"]), "h": int(e["h"])})
                arr.append(r)
            if os.path.isfile(mp):
                man = load(mp)
                if man.get("invisible") != arr:
                    man["invisible"] = arr
                    if a.apply:
                        dump(mp, man)
                    stats["manifest_invisible"] = stats.get("manifest_invisible", 0) + 1
            names = ", ".join(f"`{r['name']}`" for r in arr[:8])
            more = f" 等 {len(arr)} 个" if len(arr) > 8 else ""
            payload = (f"> **隐藏变体 {len(arr)} 个**（设计稿隐藏态；导出抛 "
                       f"`transparent or invisible`，无切片、不进表行）：{names}{more}\n"
                       f"> 明细见 `manifest.json` 的 `invisible` 数组（含屏内相对坐标）。")
            replace_marked(md, MARK_INV, payload, a.apply, stats, "ui_md_invisible")
            inv_total += len(arr)

        # --- 3 空屏 ---
        if int(ex.get("qtCount") or 0) == 0:
            payload = (f"> **本屏无 `qt_` 元素**（`qtCount = 0`；其 {ex.get('unprefixedCount')} 个子层均无前缀，"
                       f"依规则丢弃）。属**设计侧缺口**：该屏需要补 `qt_` 前缀标注才能进入产物。")
            replace_marked(md, MARK_EMPTY, payload, a.apply, stats, "ui_md_empty")
            if os.path.isfile(umd):
                replace_marked(umd, MARK_EMPTY, payload, a.apply, stats, "ue_md_empty")
            empty_total += 1

    # ---------- 2 容错前缀元素 ----------
    for snid, ti in T.items():
        rec = NM.get(snid)
        if not rec:
            continue
        tol = [e for e in (ti["screen"].get("elements") or [])
               if str(e["name"]).startswith(TOL_PREFIX)]
        if not tol:
            continue
        deliv = rec["deliverable"]
        sdir = os.path.join(a.root, "ui", rec["domain_code"], deliv)
        mp = os.path.join(sdir, "manifest.json")
        if not os.path.isfile(mp):
            continue
        man = load(mp)
        have = {str(e.get("nodeId")) for e in man.get("elements") or []}
        sx, sy = ti["screen"].get("x") or 0, ti["screen"].get("y") or 0
        added = []
        for e in tol:
            if str(e["nodeId"]) in have:
                continue
            r = {"name": e["name"], "type": e["type"], "x": int(e["x"]) - int(sx),
                 "y": int(e["y"]) - int(sy), "w": int(e["w"]), "h": int(e["h"]),
                 "z": 0, "nodeId": e["nodeId"], "file": "" if e["type"] == "TEXT" else None,
                 "toleratedPrefix": True}
            if e["type"] == "TEXT":
                r["text"] = e.get("text") or ""
                r["font"] = e.get("font") or {}
            man.setdefault("elements", []).append(r)
            added.append(r)
        if added:
            # qtCount 的语义 = 该屏 **`qt_` 前缀节点总数**（导出侧口径），
            # 容错前缀元素（kmqt_ 等）**不属于** qt_，故不改 qtCount，另立 toleratedCount
            man["toleratedCount"] = len(added)
            man["tolerated"] = [r["nodeId"] for r in added]
            if a.apply:
                dump(mp, man)
            stats["manifest_tolerated"] = stats.get("manifest_tolerated", 0) + len(added)
            tol_total += len(added)
            payload = (f"> **容错前缀元素 {len(added)} 个**（设计侧笔误前缀，如 `kmqt_`，"
                       f"按 `qt_` 同等待遇保留）：" + ", ".join(f"`{r['name']}`" for r in added))
            replace_marked(os.path.join(sdir, deliv + ".md"), MARK_TOL, payload, a.apply, stats, "ui_md_tol")
            replace_marked(os.path.join(a.root, "ue", rec["domain_code"], deliv + ".md"),
                           MARK_TOL, payload, a.apply, stats, "ue_md_tol")

    print(f"[mg_fix_residue] mode={'APPLY' if a.apply else 'DRY-RUN'}")
    print(f"[mg_fix_residue] 隐藏变体留痕条数 = {inv_total}")
    print(f"[mg_fix_residue] 容错前缀补入元素 = {tol_total}")
    print(f"[mg_fix_residue] 空屏留痕屏数 = {empty_total}")
    for k, v in sorted(stats.items()):
        print(f"[mg_fix_residue]   {k} = {v}")


if __name__ == "__main__":
    main()
