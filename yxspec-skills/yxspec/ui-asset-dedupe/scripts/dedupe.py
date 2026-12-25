#!/usr/bin/env python3
"""ui-asset-dedupe:切图 → MD5 精确去重 + dHash 近似自动合并 → 素材库 + asset-map.json。

用法: python3 dedupe.py --mgdoc DIR/mgdoc.json --out DIR [--near-threshold 6]
"""
import argparse, datetime, hashlib, json, os, re, shutil


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def dhash(path, size=8):
    from PIL import Image
    img = Image.open(path).convert("L").resize((size + 1, size))
    bits, px = 0, list(img.getdata())
    w = size + 1
    for row in range(size):
        for col in range(size):
            bits = (bits << 1) | (1 if px[row * w + col] > px[row * w + col + 1] else 0)
    return bits


def hamming(a, b):
    return bin(a ^ b).count("1")


def sanitize(name):
    return re.sub(r"[^A-Za-z0-9_]", "_", name) or "asset"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mgdoc", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--near-threshold", type=int, default=6)
    ap.add_argument("--auto-threshold", type=int, default=4)
    args = ap.parse_args()

    mgdir = os.path.dirname(os.path.abspath(args.mgdoc))
    mgdoc = json.load(open(args.mgdoc, encoding="utf-8"))
    assets_dir = os.path.join(args.out, "assets")
    os.makedirs(assets_dir, exist_ok=True)

    items = {}
    for scr in mgdoc["screens"]:
        for el in scr["elements"]:
            for rel in el.get("assetFiles", []):
                origin = os.path.normpath(os.path.join(mgdir, rel))
                if not os.path.exists(origin):
                    continue
                items.setdefault(origin, {"refs": []})
                items[origin]["refs"].append({"screen": scr["id"],
                                              "element": el["eid"],
                                              "elementName": el["name"]})

    groups = {}
    for origin in items:
        h = hashlib.md5(open(origin, "rb").read()).hexdigest()
        items[origin]["md5"] = h
        groups.setdefault(h, []).append(origin)

    assets, discarded, used_names = [], [], set()
    for h, origins in groups.items():
        keep = sorted(origins)[0]
        base = sanitize(os.path.splitext(os.path.basename(keep))[0])
        key, n = base, 2
        while key in used_names:
            key = f"{base}_{n}"; n += 1
        used_names.add(key)
        ext = os.path.splitext(keep)[1].lower() or ".png"
        fname = f"{key}_{h[:8]}{ext}"
        shutil.copyfile(keep, os.path.join(assets_dir, fname))
        from PIL import Image
        with Image.open(keep) as im:
            w, hh = im.size
        assets.append({"key": key, "file": f"assets/{fname}", "md5": h,
                       "dhash": dhash(keep), "width": w, "height": hh,
                       "sources": items[keep]["refs"]})
        for dup in origins:
            items[dup]["assetKey"] = key
            if dup != keep:
                discarded.append({"origin": os.path.relpath(dup, mgdir),
                                  "reason": "exact_dup", "of": key})

    # dHash 近似:同尺寸 + 距离<=auto → 自动合并(保留一张,引用全部指向它);
    #            auto<距离<=near → near_review 人工确认
    near, auto_merged = [], []
    alias = {}
    rep = sorted(assets, key=lambda a: a["dhash"])
    for i in range(len(rep)):
        if rep[i]["key"] in alias:
            continue
        for j in range(i + 1, len(rep)):
            if rep[j]["key"] in alias:
                continue
            if (rep[i]["width"], rep[i]["height"]) != (rep[j]["width"], rep[j]["height"]):
                continue
            d = hamming(rep[i]["dhash"], rep[j]["dhash"])
            if d <= args.auto_threshold:
                alias[rep[j]["key"]] = rep[i]["key"]
                auto_merged.append({"merged": rep[j]["key"], "into": rep[i]["key"], "distance": d})
            elif d <= args.near_threshold:
                near.append({"a": rep[i]["key"], "b": rep[j]["key"], "distance": d, "verdict": None})

    if alias:
        by_key = {a["key"]: a for a in assets}
        for merged, into in alias.items():
            by_key[into]["sources"].extend(by_key[merged]["sources"])
            discarded.append({"origin": f"asset:{merged}", "reason": "auto_near_dup",
                              "of": into, "dhash_distance":
                              next(m["distance"] for m in auto_merged if m["merged"] == merged)})
        for merged in alias:
            try:
                os.remove(os.path.join(assets_dir,
                          os.path.basename(by_key[merged]["file"])))
            except OSError:
                pass
        assets[:] = [a for a in assets if a["key"] not in alias]

    element_map = {}
    for scr in mgdoc["screens"]:
        for el in scr["elements"]:
            keys = sorted({items[os.path.normpath(os.path.join(mgdir, rel))]["assetKey"]
                           for rel in el.get("assetFiles", [])
                           if os.path.normpath(os.path.join(mgdir, rel)) in items})
            keys = sorted({alias.get(k, k) for k in keys})
            if keys:
                element_map[f"{scr['id']}|{el['eid']}"] = keys

    amap = {"assetmap_version": "2.0", "generated_at": now(),
            "library": "assets/", "mgdoc": os.path.basename(args.mgdoc),
            "assets": assets, "discarded": discarded,
            "auto_merged": auto_merged, "near_review": near,
            "element_map": element_map}
    json.dump(amap, open(os.path.join(args.out, "asset-map.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    print(f"素材 {len(items)} → 唯一 {len(assets)} (精确 {len(discarded)} 中含自动合并 {len(auto_merged)}) | 近似待人工 {len(near)}")


if __name__ == "__main__":
    main()
