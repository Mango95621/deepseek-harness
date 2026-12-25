#!/usr/bin/env python3
"""ui-family:mgdoc + asset-map → 双证据聚类 → 分族报告 + families.json + 族规格 XML。

用法: python3 family.py --mgdoc DIR/mgdoc.json --asset-map DIR/asset-map.json \
          --out DIR [--threshold 0.6] [--domain-name X]
"""
import argparse
import datetime
import json
import os
import re
import xml.sax.saxutils as sx

POS_TOL = 0.08  # 中心点匹配容差(屏宽归一)


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_inputs(mgdoc_path, amap_path):
    mgdoc = json.load(open(mgdoc_path, encoding="utf-8"))
    amap = json.load(open(amap_path, encoding="utf-8"))
    return mgdoc, amap


def screen_feats(scr, amap):
    """屏 → 特征列表(key, cx, cy, area, el)。内容键:assetKey 优先,name 兜底。"""
    w = scr["canvas"]["width"] or 1
    h = scr["canvas"]["height"] or 1
    feats = []
    for el in scr["elements"]:
        x, y, ew, eh = el["rect"]
        if ew <= 0 or eh <= 0:
            continue
        # 全屏背景(面积≥95%)是画布底色,不参与结构底座计算,防稀释真实差异
        if (ew * eh) / (w * h) >= 0.95:
            continue
        keys = amap.get("element_map", {}).get(f"{scr['id']}|{el['eid']}", [])
        ckey = f"img:{keys[0]}" if keys else f"name:{el['name']}"
        feats.append({
            "key": ckey,
            "cx": (x + ew / 2) / w, "cy": (y + eh / 2) / h,
            "area": (ew * eh) / (w * h),
            "el": el,
        })
    return feats


def match_screens(fa, fb):
    """贪心匹配:同 key 且中心距≤POS_TOL。返回 (matched_pairs, unmatched_a, unmatched_b)。"""
    buckets = {}
    for f in fa:
        buckets.setdefault(f["key"], []).append(f)
    pairs, used_b = [], set()
    for g in fb:
        best = None
        for f in buckets.get(g["key"], []):
            if id(f) in used_b:
                continue
            d = ((f["cx"] - g["cx"]) ** 2 + (f["cy"] - g["cy"]) ** 2) ** 0.5
            if d <= POS_TOL and (best is None or d < best[0]):
                best = (d, f)
        if best:
            used_b.add(id(best[1]))
            pairs.append((best[1], g))
    ua = [f for f in fa if not any(f is p[0] for p in pairs)]
    ub = [f for f in fb if not any(f is p[1] for p in pairs)]
    return pairs, ua, ub


def pair_score(scr_a, fa, scr_b, fb):
    pairs, ua, ub = match_screens(fa, fb)
    denom = min(sum(f["area"] for f in fa), sum(f["area"] for f in fb)) or 1
    base = sum(min(a["area"], b["area"]) for a, b in pairs)
    return base / denom, pairs, ua, ub


def union_bbox(feats, scr):
    w, h = scr["canvas"]["width"], scr["canvas"]["height"]
    xs, ys, xe, ye = [], [], [], []
    for f in feats:
        x, y, ew, eh = f["el"]["rect"]
        xs.append(max(0, x)); ys.append(max(0, y))
        xe.append(min(w, x + ew)); ye.append(min(h, y + eh))
    if not xs:
        return None
    return [min(xs), min(ys), max(xe) - min(xs), max(ye) - min(ys)]


def state_name(scr_name, used, scr_id=""):
    s = re.sub(r"^qb_", "", scr_name)
    s = re.sub(r"^收音机[-—]?", "", s)
    s = re.sub(r"[^A-Za-z0-9_]+", "_", s).strip("_").lower()
    if not s:
        s = "s" + scr_id.replace(":", "_").lower()  # 中文清洗为空时用屏 id 兜底,保可追溯
    base, n = s, 2
    while s in used:
        s = f"{base}_{n}"
        n += 1
    used.add(s)
    return s


def cluster(screens, feats, threshold):
    """分域聚类:同域内两两建边(图连通分量);跨域永不建边。"""
    n = len(screens)
    adj = {i: set() for i in range(n)}
    edges = {}
    for i in range(n):
        for j in range(i + 1, n):
            if screens[i].get("domain") != screens[j].get("domain"):
                continue  # 跨域硬边界
            score, pairs, ua, ub = pair_score(
                screens[i], feats[i], screens[j], feats[j])
            if score >= threshold:
                adj[i].add(j); adj[j].add(i)
                edges[(i, j)] = score
    comps, seen = [], set()
    for i in range(n):
        if i in seen:
            continue
        stack, comp = [i], []
        seen.add(i)
        while stack:
            c = stack.pop()
            comp.append(c)
            for nb in adj[c]:
                if nb not in seen:
                    seen.add(nb)
                    stack.append(nb)
        comps.append(sorted(comp))
    return comps, edges


def render_compare(comp_screens, mgdir, out_png):
    """并排缩略对比图(AI 多模态预审/人工看图用):效果图不存在时用元素示意。"""
    from PIL import Image, ImageDraw
    thumbs = []
    tw, th = 320, 188
    for scr in comp_screens:
        img = Image.new("RGB", (tw, th), "#202836")
        d = ImageDraw.Draw(img)
        w, h = scr["canvas"]["width"] or 1024, scr["canvas"]["height"] or 600
        for el in scr["elements"]:
            x, y, ew, eh = el["rect"]
            files = el.get("assetFiles") or []
            drawn = False
            for rel in files:
                p = os.path.join(mgdir, rel)
                if os.path.exists(p):
                    try:
                        with Image.open(p) as im:
                            img.paste(im.resize((max(1, int(ew * tw / w)),
                                                 max(1, int(eh * th / h)))),
                                      (int(x * tw / w), int(y * th / h)))
                        drawn = True
                        break
                    except Exception:  # noqa: BLE001
                        pass
            if not drawn:
                d.rectangle([x * tw / w, y * th / h,
                             (x + ew) * tw / w, (y + eh) * th / h],
                            outline="#5B8DD9", width=1)
        d.text((4, 2), scr["name"][:28], fill="#FFD866")
        thumbs.append(img)
    cols = min(len(thumbs), 4)
    rows = (len(thumbs) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * tw, rows * (th + 18)), "#12161F")
    for i, t in enumerate(thumbs):
        sheet.paste(t, ((i % cols) * tw, (i // cols) * (th + 18) + 18))
    sheet.save(out_png)


def write_family_xml(fam, screens, path):
    e = sx.escape
    lines = [f'<?xml version="1.0" encoding="UTF-8"?>',
             f'<!-- 族规格:由 ui-family 生成,人工定案后生效;状态表另交 swe-analysis -->',
             f'<ui-family id="{e(fam["id"])}" name="{e(fam["name"])}" '
             f'screens="{len(fam["screens"])}" base-ratio="{fam["base_ratio"]:.2f}" '
             f'generated-at="{now()}">',
             f'  <!-- 公共底座内容键:{e(", ".join(fam["base_keys"][:12]))} -->',
             f'  <base keys="{e(" ".join(fam["base_keys"][:24]))}"/>']
    for v in fam["variants"]:
        lines.append(f'  <variant state="{e(v["state"])}" screen="{e(v["screen"])}" '
                     f'name="{e(v["name"])}">')
        if v["bbox"]:
            lines.append(f'    <!-- 变化区(像素): x={v["bbox"][0]} y={v["bbox"][1]} '
                         f'w={v["bbox"][2]} h={v["bbox"][3]} -->')
        for c in v["changes"]:
            lines.append(f'    <change target="{e(c["eid"])}" element="{e(c["name"])}" '
                         f'op="{e(c["op"])}" note="{e(c["note"])}"/>')
        lines.append('  </variant>')
    lines.append('  <!-- nav:族间导航;设计稿无跳转数据,由人工/澄清补充 -->')
    lines.append('  <nav/>')
    lines.append('</ui-family>')
    open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mgdoc", required=True)
    ap.add_argument("--asset-map", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--threshold", type=float, default=0.6)
    ap.add_argument("--domain-name", default="")
    args = ap.parse_args()

    mgdir = os.path.dirname(os.path.abspath(args.mgdoc))
    mgdoc, amap = load_inputs(args.mgdoc, args.asset_map)
    screens = mgdoc["screens"]
    feats = [screen_feats(s, amap) for s in screens]

    comps, edges = cluster(screens, feats, args.threshold)
    comps.sort(key=len, reverse=True)

    os.makedirs(os.path.join(args.out, "family-compare"), exist_ok=True)
    os.makedirs(os.path.join(args.out, "xml"), exist_ok=True)

    families, report = [], []
    report += ["# ui-family 分族建议报告", "",
               f"- 时间: {now()}  阈值: {args.threshold}  屏数: {len(screens)}",
               f"- 域: {args.domain_name or mgdoc.get('domain', '')}", ""]
    used_states = set()
    for fi, comp in enumerate(comps, 1):
        fid = f"F{fi:03d}"
        members = [screens[i] for i in comp]
        # 底座占比:成员两两均值
        scores = []
        for a in range(len(comp)):
            for b in range(a + 1, len(comp)):
                s, _, _, _ = pair_score(members[a], feats[comp[a]],
                                        members[b], feats[comp[b]])
                scores.append(s)
        base_ratio = sum(scores) / len(scores) if scores else 1.0
        # 公共底座键:所有屏都出现的键
        key_sets = [set(f["key"] for f in feats[i]) for i in comp]
        base_keys = sorted(set.intersection(*key_sets)) if key_sets else []
        # 每屏状态差与变化区
        ref = comp[0]
        variants = []
        for idx in comp:
            scr = screens[idx]
            score, pairs, ua, ub = pair_score(
                screens[ref], feats[ref], scr, feats[idx])
            changes = []
            for f in ub:
                changes.append({"eid": f["el"]["eid"], "name": f["el"]["name"],
                                "op": "diff",
                                "note": f"与基准 {screens[ref]['name']} 不匹配"})
            # 同位同名元素的内容差(文本/素材)——族内状态的真正载体
            ref_els = {f["el"]["name"]: f["el"] for f in (p[0] for p in pairs)}
            for f in (p[1] for p in pairs):
                ra = ref_els.get(f["el"]["name"])
                if not ra:
                    continue
                if (ra.get("text") or "") != (f["el"].get("text") or ""):
                    changes.append({"eid": f["el"]["eid"], "name": f["el"]["name"],
                                    "op": "text",
                                    "note": f"{ra.get('text') or '∅'} → {f['el'].get('text') or '∅'}"})
                if sorted(ra.get("assetFiles", [])) != sorted(f["el"].get("assetFiles", [])):
                    changes.append({"eid": f["el"]["eid"], "name": f["el"]["name"],
                                    "op": "asset", "note": "素材引用不同"})
            variants.append({
                "state": state_name(scr["name"], used_states, scr["id"]),
                "screen": scr["id"], "name": scr["name"],
                "bbox": union_bbox(ub, scr), "changes": changes,
            })
        fam = {"id": fid, "name": members[0]["name"], "base_ratio": base_ratio,
               "base_keys": base_keys, "screens": [m["id"] for m in members],
               "variants": variants}
        families.append(fam)
        # 对比图 + 报告
        cmp_png = os.path.join(args.out, "family-compare", f"{fid}.png")
        render_compare(members, mgdir, cmp_png)
        report += [f"## {fid} · {fam['name']}(建议族,待定案)",
                   f"- 成员 {len(members)} 屏,底座占比 {base_ratio:.0%}:",
                   f"  {', '.join(m['name'] for m in members)}",
                   f"- 公共底座 {len(base_keys)} 项;变化区与状态表见 xml/ui-family-{fid}.xml",
                   f"- 对比图: {cmp_png}", ""]

    json.dump({"domain": args.domain_name or mgdoc.get("domain", ""),
               "generated_at": now(), "threshold": args.threshold,
               "families": families},
              open(os.path.join(args.out, "families.json"), "w",
                   encoding="utf-8"), ensure_ascii=False, indent=1)
    for fam in families:
        write_family_xml(fam, screens,
                         os.path.join(args.out, "xml",
                                      f"ui-family-{fam['id']}.xml"))
    open(os.path.join(args.out, "family-report.md"), "w",
         encoding="utf-8").write("\n".join(report) + "\n")
    print(f"分族 {len(families)} 族: " +
          ", ".join(f"{f['id']}({len(f['screens'])}屏/{f['base_ratio']:.0%})"
                    for f in families))
    print(f"报告: {os.path.join(args.out, 'family-report.md')}")


if __name__ == "__main__":
    main()
