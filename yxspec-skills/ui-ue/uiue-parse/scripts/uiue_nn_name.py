#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uiue_nn_name.py — 屏/域识别 + NN-NN 命名（契约 一·A · V4.4.x 前缀驱动，重建版）

输入：--tree prefix_tree.json（A3 枚举产物） --out <语料根> [--near-px 200]
输出：<out>/_meta/name_map.json（原始 id/名 → 域号/屏号/交付名，可溯可回）

命名规则（尽量按既定 name_map.json 的既有语义实现）：
  1. 交付名 = `<域NN>-<屏NN><名>`；**名优先取备注**（`【NN-NN】屏名` 里的屏名），
     无备注名回退 `qb_` 前缀后名称。
  2. 域号/屏号取**该屏周围紧邻标注**；无紧邻标注 → 按出现顺序自动编号。
  3. 重名加 `_2/_3` 后缀，不丢屏。
  4. 备注候选**限定本域**并**就近贪心消费**（一条备注只给一个屏）。
  5. 容错笔误前缀：wb_ → 屏、kmqt_ → 元素。

⚠ 说明：V4.4 原实现在一次 teamai 同步中被整层覆盖，本文件为**重建版**。
   对 88 屏的复现率见 `--compare` 输出（未复原的回退启发式在 README 中列明）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ANNO_RE = re.compile(r"^\s*【\s*(\d{1,2})\s*[-－]\s*(\d{1,2})\s*】\s*(.*)$")
TOL_SCREEN = ("wb_",)
TOL_ELEM = ("kmqt_",)
NUM_LEAD_RE = re.compile(r"^\s*(\d{1,3})")


def clean(s: str) -> str:
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s or "")).strip()


def strip_qa_prefix(name: str) -> str:
    s = str(name or "")
    return s[3:] if s.startswith("qa_") else s


def strip_screen_prefix(name: str) -> str:
    s = str(name or "")
    for p in ("qb_",) + TOL_SCREEN:
        if s.startswith(p):
            return s[len(p):]
    return s


def is_screen_name(name: str) -> bool:
    s = str(name or "")
    return s.startswith("qb_") or any(s.startswith(p) for p in TOL_SCREEN)


def box(a):
    return (a.get("x", 0), a.get("y", 0), a.get("w", 0), a.get("h", 0))


def gap_px(a, s) -> float:
    """两个矩形之间的边距（相交为 0）——用于「紧邻」判定。"""
    ax, ay, aw, ah = box(a)
    sx, sy, sw, sh = box(s)
    dx = max(0, max(sx - (ax + aw), ax - (sx + sw)))
    dy = max(0, max(sy - (ay + ah), ay - (sy + sh)))
    return (dx * dx + dy * dy) ** 0.5


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tree", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--near-px", type=float, default=200.0)
    ap.add_argument("--compare", default="", help="与既定 name_map.json 对比，报告复现率")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    tree = json.loads(Path(a.tree).read_text(encoding="utf-8"))
    annos = list(tree.get("annotations") or [])
    for x in annos:
        m = ANNO_RE.match(str(x.get("text") or ""))
        x["_m"] = (f"{int(m.group(1)):02d}", f"{int(m.group(2)):02d}", clean(m.group(3))) if m else None

    screens_out = []
    domain_order = 0
    for dom in tree.get("domains") or []:
        scr_list = dom.get("screens") or []
        if not scr_list:
            continue
        # 本域备注池：域级（host==域）+ 屏级（host 为本域某个屏）
        scr_names = {s.get("name") for s in scr_list}
        pool = [x for x in annos
                if x.get("hostNodeId") == dom.get("nodeId")
                or (x.get("hostLevel") == "screen" and x.get("host") in scr_names)]
        used = set()
        order_in_dom = 0
        for scr in scr_list:
            stripped = strip_screen_prefix(scr.get("name"))
            cands_all = [x for x in pool if x.get("nodeId") not in used]
            # ★「紧邻」判定：只有几何距离 ≤ near_px 的备注才可被采用（否则回退到域号/出现序）
            cands = [x for x in cands_all if gap_px(x, scr) <= a.near_px]
            # 匹配优先级（据既定 name_map.json 反推）：
            #   ① 备注名与屏名**精确相等** → ② 互为子串 → ③ 几何就近
            # ★ V4.4.4：取号**只用紧挨着本屏的那条备注**（不再按名字去域里另找同名的远备注——
            #   名既然已取 `qb_` 层名，备注的职责就只剩「给号」，就近才是它的号）。
            #   `anno` 字段仍记最近的**任意**备注原文（含不可解析的），供溯源。
            anno_text = str(min(cands, key=lambda x: gap_px(x, scr)).get("text") or "") if cands else ""
            m_cands = [x for x in cands if x.get("_m")]
            usable = min(m_cands, key=lambda x: gap_px(x, scr)) if m_cands else None

            # ★ V4.4.4：**名一律取 `qb_` 层名去前缀**，不再从备注文本猜名
            #   （设计侧已把 `qb_` 名改成有意义的名字）；备注**只用于取号**。
            tail = strip_screen_prefix(scr.get("name"))

            if usable is not None:
                dcode, scode, _anno_name = usable["_m"]
                dsrc = ssrc = "screen-annotation"
                used.add(usable["nodeId"])
                anno_text = str(usable.get("text") or "")
            else:
                # 回退：域号取本域任一 `【NN-` 备注；屏号按域内出现序
                dcode_set = [x["_m"][0] for x in pool if x.get("_m")]
                if dcode_set:
                    dcode = dcode_set[0]
                    dsrc = "domain-annotation"
                else:
                    dcode = f"{domain_order:02d}"
                    dsrc = "domain-order"
                scode = f"{order_in_dom:02d}"
                ssrc = "order"
            # （V4.4.4：tail 已在上面统一取 qb_ 层名，此处不再覆盖）
            screens_out.append({
                "domain_name": dom.get("name"), "domain_nodeId": dom.get("nodeId"),
                "domain_code": dcode, "domain_code_src": dsrc,
                "domain_label": strip_qa_prefix(dom.get("name")),   # V4.4.6：产物目录名 = qa_ 去前缀
                "screen_name": scr.get("name"), "screen_nodeId": scr.get("nodeId"),
                "screen_code": scode, "screen_code_src": ssrc,
                "elem_count": len(scr.get("elements") or []),
                "deliverable": tail,   # V4.4.5：交付名 = qb_ 层名去前缀（不再带 <域NN>-<屏NN>）
                "synthetic": False, "synthetic_note": "", "tolerated": False,
                "anno": anno_text,
            })
            order_in_dom += 1
        domain_order += 1

    # 重名加 _2/_3 —— **按域内**去重（V4.4.6：产物目录是 <大仓>/<小仓>，跨大仓可同名）
    seen = {}
    for r in screens_out:
        k = (r["domain_label"], r["deliverable"])
        if k in seen:
            seen[k] += 1
            r["deliverable"] = f"{r['deliverable']}_{seen[k]}"
        else:
            seen[k] = 1

    if a.compare:
        old = {x["screen_nodeId"]: x for x in
               json.loads(Path(a.compare).read_text(encoding="utf-8"))["screens"]}
        tot = ok = 0
        bad = []
        for r in screens_out:
            o = old.get(r["screen_nodeId"])
            if not o:
                continue
            tot += 1
            same = (r["deliverable"] == o["deliverable"]
                    and r["domain_code"] == o["domain_code"]
                    and r["screen_code"] == o["screen_code"])
            if same:
                ok += 1
            else:
                bad.append((r, o))
        print(f"[nn_name] 复现率 {ok}/{tot} = {ok / max(tot,1) * 100:.1f}%")
        for r, o in bad[:15]:
            print(f"   {r['domain_name']}/{r['screen_name']} 新 {r['deliverable']!r}"
                  f" (d={r['domain_code']}/{r['domain_code_src']}, s={r['screen_code']}/{r['screen_code_src']})"
                  f"  旧 {o['deliverable']!r} (d={o['domain_code']}/{o['domain_code_src']}, s={o['screen_code']}/{o['screen_code_src']})")

    if not a.dry_run:
        out = Path(a.out)
        (out / "_meta").mkdir(parents=True, exist_ok=True)
        (out / "_meta" / "name_map.json").write_text(json.dumps({
            "rule": "contract 一·A · V4.4.0 前缀驱动",
            "prefixes": {"domain": "qa_", "screen": "qb_", "element": "qt_"},
            "near_px": a.near_px,
            "skipped_unprefixed": [],
            "screens": screens_out,
        }, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"[nn_name] 域 {domain_order} / 屏 {len(screens_out)} → {out/'_meta'/'name_map.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
