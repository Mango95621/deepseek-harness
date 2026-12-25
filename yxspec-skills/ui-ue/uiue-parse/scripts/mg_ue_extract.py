#!/usr/bin/env python3
"""mg_ue_extract v11(全量重写定稿):MasterGo UE 注释提取。

数字图例 ↔ 注释段落 三级关联:
  ① 递归累加父链偏移 → 全部文本层的域级绝对坐标
  ② 同行(|Δy|<=60)+ 水平最近贪心:数字圆点 ↔ 注释段落(跨画板)
  ③ 配对数字 → 最近元素(<=900px)→ 元素级 UE;未配对注释 → 屏级
"""
import argparse
import datetime
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mg_client import MagicMcp  # noqa: E402

ELEM_TH = 900


def get_text(n):
    t = n.get("text")
    if not t:
        return None
    if isinstance(t, list):
        return "".join(x.get("text", "") for x in t if isinstance(x, dict))
    if isinstance(t, dict):
        return t.get("text", "")
    return str(t)


def extract_domain(tree_json, screens_by_name):
    boards, marks = [], []
    num_marks, note_raw = [], []

    def walk(node, ox, oy, cur_board=""):
        name = node.get("name", "")
        ls = node.get("layoutStyle", {}) or {}
        ax = ox + (ls.get("relativeX") or 0)
        ay = oy + (ls.get("relativeY") or 0)
        if name.startswith("qb_") and node.get("type") in ("FRAME", "SECTION", "GROUP", "COMPONENT"):
            boards.append({"name": name, "x": ax, "y": ay,
                           "w": ls.get("width", 0) or 0, "h": ls.get("height", 0) or 0})
            cur_board = name
        t = get_text(node)
        if t and t.strip():
            ts = t.strip()
            if name.startswith("注释文字"):
                m = re.match(r"^\s*(?:入口)?(\d+)[::..、]?", ts)
                note_raw.append({"text": ts, "x": ax, "y": ay, "board": cur_board,
                                 "num": int(m.group(1)) if m else None})
            elif ts.isdigit() and len(ts) <= 3:
                num_marks.append({"num": int(ts), "x": ax, "y": ay, "board": cur_board})
            else:
                marks.append({"layerName": name[:40], "text": ts[:60],
                              "x": ax, "y": ay, "board": cur_board})
        for c in node.get("children", []) or []:
            walk(c, ax, ay, cur_board)

    for r in tree_json.get("dsl", {}).get("nodes", []):
        walk(r, 0, 0, "")

    # 数字无画板归属:点到矩形距离归最近画板(备用)
    for nm in num_marks:
        if nm["board"]:
            continue
        best, bd = "", None
        for b in boards:
            dx = max(b["x"] - nm["x"], 0, nm["x"] - (b["x"] + b["w"]))
            dy = max(b["y"] - nm["y"], 0, nm["y"] - (b["y"] + b["h"]))
            dist = (dx * dx + dy * dy) ** 0.5
            if bd is None or dist < bd:
                best, bd = b["name"], dist
        nm["board"] = best

    # 配对:同行(|Δy|<=60)+ 水平最近贪心(跨画板)
    used_n, used_t = set(), set()
    pair_of_num = {}
    pairs = []
    for i, nm in enumerate(num_marks):
        for j, nt in enumerate(note_raw):
            if j in used_t:
                continue
            dy = abs(nm["y"] - nt["y"])
            dx = abs(nm["x"] - nt["x"])
            if dy <= 60 and dx <= 4000:
                pairs.append((dx + dy, i, j))
    pairs.sort()
    for dist, i, j in pairs:
        if i in used_n or j in used_t:
            continue
        used_n.add(i); used_t.add(j)
        pair_of_num[i] = j

    # 挂载:配对数字 → 最近元素
    element_notes, screen_notes = {}, {}
    dbg = {"ok": 0, "far": 0, "no_els": 0}
    for i, nm in enumerate(num_marks):
        j = pair_of_num.get(i)
        if j is None:
            continue
        els = screens_by_name.get(nm["board"], [])
        best, bed = None, None
        for e in els:
            ex, ey = e["rect"][0] + e["rect"][2] / 2, e["rect"][1] + e["rect"][3] / 2
            dist = ((nm["x"] - ex) ** 2 + (nm["y"] - ey) ** 2) ** 0.5
            if bed is None or dist < bed:
                best, bed = e, dist
        if best is None:
            dbg["no_els"] += 1
            screen_notes.setdefault(nm["board"], []).append(note_raw[j]["text"])
        elif bed <= ELEM_TH:
            element_notes.setdefault(nm["board"], {"elementNotes": []})["elementNotes"].append(
                {"element": best["name"], "eid": best["eid"], "num": nm["num"],
                 "note": note_raw[j]["text"], "dist": round(bed)})
            dbg["ok"] += 1
        else:
            dbg["far"] += 1
            screen_notes.setdefault(nm["board"], []).append(note_raw[j]["text"])
    for j, nt in enumerate(note_raw):
        if j not in used_t:
            screen_notes.setdefault(nt["board"], []).append(
                {"text": nt["text"], "x": nt["x"], "y": nt["y"], "num": nt["num"]})
    # 配对成功的也补坐标(供元素级关联)
    for i, nm in enumerate(num_marks):
        j = pair_of_num.get(i)
        if j is not None:
            note_raw[j]["x_pair"] = nm["x"]; note_raw[j]["y_pair"] = nm["y"]
    orphan = sum(1 for i in range(len(num_marks)) if i not in used_n)
    print("  [挂载]", json.dumps(dbg, ensure_ascii=False))
    return boards, element_notes, screen_notes, marks, orphan




def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file-id", required=True)
    ap.add_argument("--tree", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--domains", default="")
    args = ap.parse_args()

    tree = json.load(open(args.tree, encoding="utf-8"))
    domains = tree["domains"]
    mgdoc_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), "mgdoc.json")
    screens_by_name = {}
    if os.path.exists(mgdoc_path):
        _mg = json.load(open(mgdoc_path, encoding="utf-8"))
        for s in _mg["screens"]:
            screens_by_name.setdefault(s["name"], []).append(
                {"eid": s["id"], "name": "?", "rect": [0, 0, 0, 0]} )  # 占位,下面用 element 结构修正
        screens_by_name = {}
        for s in _mg["screens"]:
            arr = screens_by_name.setdefault(s["name"], [])
            for e in s["elements"]:
                arr.append({"eid": e["eid"], "name": e["name"], "rect": e["rect"]})
    if args.domains:
        want = set(args.domains.split(","))
        domains = [x for x in domains if x["name"] in want]

    result = {"fileId": args.file_id, "extracted_at":
              datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
              "domains": {}}
    with MagicMcp(os.environ["MG_TOKEN"]) as mcp:
        for dom in domains:
            name, lid = dom["name"], dom["nodeId"]
            try:
                tree_json = mcp.get_dsl(args.file_id, lid)
            except Exception as e:  # noqa: BLE001
                print(f"  [{name}] 拉取失败: {str(e)[:120]}")
                continue
            boards, element_notes, screen_notes, marks, orphans = extract_domain(tree_json, screens_by_name)
            result["domains"][name] = {
                "boards": len(boards),
                "notesTotal": len(screen_notes and [t for v in screen_notes.values() for t in v]) +
                              sum(len(v["elementNotes"]) for v in element_notes.values()),
                "marksTotal": len(marks),
                "screens": {k: {"screenNotes": [], "elementNotes": v["elementNotes"]}
                            for k, v in element_notes.items()},
                "screenNotes": screen_notes,
                "elementMarks": [{"text": m["text"], "layerName": m["layerName"][:40]}
                                 for m in marks[:500]],
                "orphanNumMarks": orphans,
            }
            _n = sum(len(v) for v in screen_notes.values())
            print(f"  [{name}] 画板 {len(boards)} 注释 {_n} 元素标注 {len(marks)}")

    json.dump(result, open(args.out, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    tot = sum(v["notesTotal"] for v in result["domains"].values())
    print(f"UE 注释总计 {tot} 条 → {args.out}")


if __name__ == "__main__":
    main()
