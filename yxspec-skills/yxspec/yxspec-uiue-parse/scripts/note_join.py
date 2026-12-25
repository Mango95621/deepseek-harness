#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""note_join.py — 备注-图例三源融合：元素级 _note / 屏级 _note / 图例编号注释 → 每屏 note_join.json。

融合口径（用户 2026-10-01 指定：与图例注释相对应，互补缺，一条不漏）：
  A. 元素级 _note（hostLevel=element）：hostNodeId 末段 = 宿主元素 nodeId → 挂到元素行。
  B. 屏级 _note（hostLevel=screen）：hostNodeId = 屏 nodeId → 挂到屏头。
  C. 域级 _note（hostLevel=domain）：全局，落总说明。
  D. 图例编号注释（文本含【…】或"注释NN/注NN"）：除挂 A/B 外，再做**几何关联**——
     备注框与元素框相交或中心距 ≤ --near-px 时关联到该元素（图例简略、_note 简略时互相补全）。
  E. 兜底：宿主不在 manifest 元素集的备注全部进 unmatched（不丢，交 UE 步人工归位）。

用法：python3 note_join.py --tree <prefix_tree.json> --ui-root <parsed_ui_ue/ui> \
        --name-map <name_map.json> [--near-px 200] [--out-name note_join.json] [--json]
"""
import json
import os
import re
import sys
import argparse


def center(box):
    return (box["x"] + box["w"] / 2.0, box["y"] + box["h"] / 2.0)


def intersects(a, b):
    return not (a["x"] + a["w"] < b["x"] or b["x"] + b["w"] < a["x"]
                or a["y"] + a["h"] < b["y"] or b["y"] + b["h"] < a["y"])


def dist_centers(a, b):
    ax, ay = center(a)
    bx, by = center(b)
    return ((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5


LEGEND_PAT = re.compile(r"【[^】]*】|注释\s*\d+|注\s*\d+")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tree", required=True)
    ap.add_argument("--ui-root", required=True)
    ap.add_argument("--name-map", required=True)
    ap.add_argument("--near-px", type=int, default=200)
    ap.add_argument("--out-name", default="note_join.json")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    tree = json.load(open(a.tree, encoding="utf-8"))
    nm = json.load(open(a.name_map, encoding="utf-8"))
    ann = tree.get("annotations") or []

    # 域级备注（全局）
    domain_notes = [x for x in ann if x.get("hostLevel") == "domain"]

    # 屏 nodeId → 备注分桶
    by_screen, by_host = {}, {}
    legend_pool = []
    for x in ann:
        hl = x.get("hostLevel")
        hid = x.get("hostNodeId") or ""
        if hl == "element":
            by_host.setdefault(hid.split("/")[-1], []).append(x)
        elif hl == "screen":
            by_screen.setdefault(hid, []).append(x)
        # 图例编号类：无论层级，进几何关联池
        if LEGEND_PAT.search(x.get("text") or "") or LEGEND_PAT.search(x.get("name") or ""):
            legend_pool.append(x)

    stats = {"screens": 0, "element_notes_joined": 0, "screen_notes": 0,
             "legend_geos": 0, "unmatched": 0, "screens_without_notes": 0}
    detail = []
    for s in nm["screens"]:
        snid = s["screen_nodeId"]
        # 屏目录按现行命名（契约 §一·A：qa_<大仓>/<域NN>-<屏NN>qb_<名>）定位；兼容旧两种形态（数字域码目录 / 中文标签目录）
        label = s.get("domain_label") or str(s["domain_name"]).replace("qa_", "", 1)
        # 目录名按 uiue_rebuild.clean 同口径清洗（Windows 非法字符 → _，如「选择A/EBS型号」→「选择A_EBS型号」），原名与清洗名都试
        _cl = lambda x: re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(x or '')).strip()
        cands = []
        for _nm in (s['screen_name'], _cl(s['screen_name'])):
            cands += [os.path.join(a.ui_root, str(s["domain_name"]), f"{s['domain_code']}-{s['screen_code']}{_nm}"),
                      os.path.join(a.ui_root, str(s["domain_code"]), f"{s['domain_code']}-{s['screen_code']}{_nm}"),
                      os.path.join(a.ui_root, label, f"{label}-{s['screen_code']}{_nm}")]
        sdir = next((c for c in cands if os.path.exists(os.path.join(c, "manifest.json"))), None)
        if not sdir:
            stats.setdefault("screens_dir_missing", 0)
            stats["screens_dir_missing"] += 1
            continue
        mf = os.path.join(sdir, "manifest.json")
        m = json.load(open(mf, encoding="utf-8"))
        els = m.get("elements") or []
        by_node = {e.get("nodeId"): e for e in els if e.get("nodeId")}

        join = {"screen": s["deliverable"], "screen_nodeId": snid,
                "element_notes": {}, "screen_notes": [], "legend_hits": {}, "unmatched": []}
        # A. 元素级
        seen_host = set()
        for e in els:
            nid = e.get("nodeId") or ""
            hits = by_host.get(nid.split("/")[-1], []) + by_host.get(nid, [])
            if hits:
                # 组件母版上的批注会随每个实例重复命中（实测同屏同元素同一句挂 12 次、主页 39336 条 → 去重 520），按原文去重
                uniq = list(dict.fromkeys(h.get("text") for h in hits if h.get("text")))
                join["element_notes"][nid] = [
                    {"text": t, "legend": bool(LEGEND_PAT.search(t or ""))} for t in uniq]
                seen_host.update(h["nodeId"] for h in hits)
                stats["element_notes_joined"] += len(uniq)
        # B. 屏级
        join["screen_notes"] = [x.get("text") for x in by_screen.get(snid, [])]
        stats["screen_notes"] += len(join["screen_notes"])
        # D. 图例几何关联（本屏图例：nodeId 首段 = 屏 nodeId）
        scr_legends = [x for x in legend_pool if (x.get("nodeId") or "").split("/")[0] == snid]
        for lg in scr_legends:
            box = {"x": lg.get("x", 0), "y": lg.get("y", 0), "w": lg.get("w", 0), "h": lg.get("h", 0)}
            best, bd = None, None
            for e in els:
                if not (e.get("x") is not None):
                    continue
                eb = {"x": e["x"], "y": e["y"], "w": e.get("w", 0), "h": e.get("h", 0)}
                if intersects(box, eb):
                    d = dist_centers(box, eb)
                    if bd is None or d < bd:
                        best, bd = e.get("nodeId"), d
            if best is not None and bd <= a.near_px:
                join["legend_hits"].setdefault(best, []).append(
                    {"text": lg.get("text"), "legend_ref": lg.get("name")})
                stats["legend_geos"] += 1
        # E. 兜底：本屏元素的 note 中宿主不在 manifest 的（宿主为非 qt_ 元素/组件内部）
        scr_all = [x for x in ann if x.get("hostLevel") == "element"
                   and (x.get("hostNodeId") or "").split("/")[0] == snid]
        for x in scr_all:
            if x.get("nodeId") not in seen_host:
                host_tail = (x.get("hostNodeId") or "").split("/")[-1]
                join["unmatched"].append({"host": x.get("host"), "hostNodeId": x.get("hostNodeId"),
                                          "text": x.get("text")})
        stats["unmatched"] += len(join["unmatched"])
        if not (join["element_notes"] or join["screen_notes"] or join["unmatched"]):
            stats["screens_without_notes"] += 1
        outp = os.path.join(sdir, a.out_name)
        json.dump(join, open(outp, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        stats["screens"] += 1
        detail.append((s["deliverable"], len(join["element_notes"]), len(join["screen_notes"]),
                       len(join["legend_hits"]), len(join["unmatched"])))

    stats["domain_notes"] = len(domain_notes)
    if a.json:
        print(json.dumps({"stats": stats, "detail": detail[:12]}, ensure_ascii=False, indent=1))
    else:
        print("融合完成:", json.dumps(stats, ensure_ascii=False))
        for d in detail[:8]:
            print("  ", d)


if __name__ == "__main__":
    main()
