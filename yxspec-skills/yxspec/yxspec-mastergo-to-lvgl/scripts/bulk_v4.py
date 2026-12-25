#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""bulk_v4.py —— 无逐屏配置的 v4 批量重建（06~17 域 57 屏）

相对 00 域用的 _tmp_v4build.py（配置驱动）的区别：**零人工配置**，全部自动：
  1. 剔除退化元素（w/h ≤ 0）
  2. 剔除同 z 完全重复层（bbox 相同的复制粘贴层，保留首个）
  3. 剔除同名族的多份副本（同 name 且 bbox IoU ≥ 0.85 的，保留面积最大者）
  4. 坐标自动校正：切片模板匹配（±48px，步长 4），仅采纳 RMSE 降到 ≤5 且改善 >5 的
  5. 覆盖缺口补全（排除真·全屏层后的 blob → decor_gapN）
  6. 名称 ASCII 安全化 + 页内唯一化
  7. 素材逐元素自本屏效果图裁切（亮度→alpha），页内自包含；path_root=page
用法：python3 bulk_v4.py <屏目录> [--no-locate] [--limit N]
"""
import json, os, re, shutil, sys
import numpy as np
from PIL import Image

LUM_BG, MIN_BLOB = 45, 60
SEARCH, STEP, TOL, GAIN_MAX = 48, 4, 8, 5.0


# ── 模板匹配定位（FFT/SSD）─────────────────────────────────
def corr_valid(I, t):
    H, W = I.shape; h, w = t.shape
    sh, sw = H + h - 1, W + w - 1
    F = np.fft.rfft2(I, (sh, sw)); T = np.fft.rfft2(t[::-1, ::-1], (sh, sw))
    return np.fft.irfft2(F * T, (sh, sw))[h - 1:, w - 1:]


def best_offset(eff, e2, rgb, mask, anchor, search):
    h, w = mask.shape; H, W = eff.shape[:2]
    cm = (rgb * mask[..., None]).sum(axis=2)
    c2 = float((rgb ** 2 * mask[..., None]).sum()); n = float(mask.sum())
    S = c2 - 2 * corr_valid(eff.sum(axis=2), cm) + corr_valid(e2, mask.astype(np.float32))
    y0 = max(0, anchor[1] - search); y1 = min(H - h, anchor[1] + search)
    x0 = max(0, anchor[0] - search); x1 = min(W - w, anchor[0] + search)
    if y1 < y0 or x1 < x0:
        return 0, 0, 1e9
    sub = S[y0:y1 + 1, x0:x1 + 1]
    iy, ix = np.unravel_index(int(np.argmin(sub)), sub.shape)
    return (x0 + ix) - anchor[0], (y0 + iy) - anchor[1], max(0.0, float(sub[iy, ix]) / max(1.0, n))


def blobs(mask, min_area=MIN_BLOB):
    h, w = mask.shape; seen = np.zeros_like(mask, dtype=bool); out = []
    for y0, x0 in zip(*np.nonzero(mask)):
        if seen[y0, x0]: continue
        st = [(y0, x0)]; seen[y0, x0] = True; pts = []
        while st:
            y, x = st.pop(); pts.append((y, x))
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                ny, nx = y + dy, x + dx
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True; st.append((ny, nx))
        if len(pts) >= min_area:
            a = np.array(pts)
            out.append((len(pts), int(a[:, 1].min()), int(a[:, 0].min()),
                        int(a[:, 1].max()), int(a[:, 0].max())))
    out.sort(reverse=True); return out


def crop_rgba(eff, x, y, w, h, opaque=False):
    c = eff.crop((x, y, x + w, y + h)).convert("RGBA")
    if opaque: return c
    px = c.load()
    for xx in range(c.width):
        for yy in range(c.height):
            r, g, b, _ = px[xx, yy]; lum = (r + g + b) // 3
            px[xx, yy] = (r, g, b, 0 if lum < LUM_BG else min(255, int((lum - LUM_BG) * 2.2)))
    return c


def iou(a, b):
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0: return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)


def base_of(n):
    from v4_lib import base_of as f
    return f(n)


def dyn_of(n):
    from v4_lib import dyn_of as f
    return f(n)


def build(page, locate=True, limit=0):
    P = os.path.abspath(page)
    m = json.load(open(f"{P}/manifest.json", encoding="utf-8"))
    if m.get("path_root") == "page" or m.get("v4_note"):
        return f"跳过（已 v4）"
    shutil.copyfile(f"{P}/manifest.json", f"{P}/manifest.v3.bak")
    eff = Image.open(f"{P}/效果图.png").convert("RGB")
    W, H = eff.size
    eim = np.asarray(eff).astype(np.float32); e2 = (eim ** 2).sum(axis=2)
    els = sorted(m["elements"], key=lambda e: float(e.get("z", 0)))

    # ① 退化 + ② 同 z 同位重复
    keep, dropped = [], []
    seen_key = set()
    for e in els:
        x, y, w, h = (int(e.get(k, 0)) for k in ("x", "y", "w", "h"))
        if w <= 0 or h <= 0:
            dropped.append((e.get("z"), e.get("name"), "退化 bbox")); continue
        key = (e.get("z"), x, y, w, h)
        if key in seen_key:
            dropped.append((e.get("z"), e.get("name"), "同 z 同位重复")); continue
        seen_key.add(key)
        e = dict(e); e["x"], e["y"] = x, y
        keep.append(e)

    # ③ 同名族同位副本（保留面积最大）
    byname = {}
    for e in keep:
        byname.setdefault(re.sub(r"_\d+$", "", str(e.get("name", ""))), []).append(e)
    drop_ids = set()
    for nm, grp in byname.items():
        if len(grp) < 2: continue
        grp = sorted(grp, key=lambda e: -int(e["w"]) * int(e["h"]))
        for i in range(1, len(grp)):
            a = (grp[0]["x"], grp[0]["y"], grp[0]["x"] + grp[0]["w"], grp[0]["y"] + grp[0]["h"])
            b = (grp[i]["x"], grp[i]["y"], grp[i]["x"] + grp[i]["w"], grp[i]["y"] + grp[i]["h"])
            if iou(a, b) >= 0.85:
                drop_ids.add(id(grp[i])); dropped.append((grp[i].get("z"), grp[i].get("name"), "同名族同位副本"))
    keep = [e for e in keep if id(e) not in drop_ids]

    # ④ 坐标自动校正
    fixes = 0
    if locate:
        pats = re.compile(r"icon_|ico_")
        for e in keep:
            f = str(e.get("file", ""))
            if f.startswith("text:"): continue
            p = f if os.path.isabs(f) else os.path.join(os.path.dirname(os.path.dirname(P)), f)
            if not os.path.exists(p): p = os.path.join(P, f)
            if not os.path.exists(p): continue
            im = Image.open(p).convert("RGBA"); fw, fh = im.size
            w, h = int(e["w"]), int(e["h"])
            if abs(fw - 2 * w) <= 2 and abs(fh - 2 * h) <= 2:
                size, anchor = (w, h), (int(e["x"]), int(e["y"]))
            else:
                size = (max(1, round(fw / 2)), max(1, round(fh / 2)))
                anchor = (int(e["x"]) + w // 2 - size[0] // 2, int(e["y"]) + h // 2 - size[1] // 2)
            sm = im.resize(size, Image.LANCZOS)
            mask = np.asarray(sm.split()[3]) > 128
            if mask.sum() < 24: continue
            rgb = np.asarray(sm.convert("RGB")).astype(np.float32)
            dx, dy, sc = best_offset(eim, e2, rgb, mask, anchor, SEARCH)
            base = max(0.0, best_offset(eim, e2, rgb, mask, anchor, 0)[2])
            if sc <= GAIN_MAX and base - sc > 5 and max(abs(dx), abs(dy)) > TOL:
                e["x"], e["y"] = anchor[0] + dx, anchor[1] + dy
                e["_size"] = size
                fixes += 1

    # ⑤ 覆盖缺口补全
    lum = np.asarray(eff).astype(int).mean(axis=2)
    cover = np.zeros(lum.shape, dtype=bool)
    for e in keep:
        if int(e["w"]) >= W and int(e["h"]) >= H: continue
        x0, y0 = max(0, int(e["x"])), max(0, int(e["y"]))
        x1, y1 = min(W, int(e["x"]) + int(e["w"])), min(H, int(e["y"]) + int(e["h"]))
        if x1 > x0 and y1 > y0: cover[y0:y1, x0:x1] = True
    gaps = blobs((lum >= LUM_BG) & ~cover, min_area=MIN_BLOB)   # 显式传 MIN_BLOB（def 默认值在定义期绑定，改全局无效）
    add = [{"name": f"decor_gap{i}", "x": x0, "y": y0, "w": x1 - x0 + 1, "h": y1 - y0 + 1,
            "sem": f"装饰件（覆盖缺口补全，{area}px）"} for i, (area, x0, y0, x1, y1) in enumerate(gaps, 1)]

    # ⑥ 名称 ASCII 安全化 + 唯一化
    out, used = [], {}
    for e in keep + add:
        nm = re.sub(r"[^0-9A-Za-z_]", "_", str(e.get("name", "el")))
        nm = re.sub(r"_+", "_", nm).strip("_") or "el"
        n = used.get(nm, 0) + 1; used[nm] = n
        if n > 1: nm = f"{nm}_{n}"
        out.append({"name": nm, "x": int(e["x"]), "y": int(e["y"]), "w": int(e["w"]), "h": int(e["h"]),
                    "sem": e.get("sem") or e.get("type", ""), "src_slice": e.get("file")})
    if limit: out = out[:limit]

    # ⑦ 裁切素材
    adir = f"{P}/assets"; os.makedirs(adir, exist_ok=True)
    for f in os.listdir(adir):
        if f.endswith(".png"): os.remove(os.path.join(adir, f))
    base_done = False
    for i, e in enumerate(out, 1):
        e["z"] = i
        fn = f"z{i:03d}_{e['name']}"
        opaque = (e["w"] >= W and e["h"] >= H) and not base_done
        base_done = base_done or opaque
        crop_rgba(eff, e["x"], e["y"], e["w"], e["h"], opaque=opaque).save(f"{adir}/{fn}.png")
        e["type"] = "IMAGE"; e["file"] = f"assets/{fn}.png"
        e["base"] = base_of(e["name"]); e["dyn"] = dyn_of(e["name"])
        e["sem"] = ("整屏底图（不透明）" if opaque else
                    ("TEXT（原文本元素，验证页作贴图）" if str(e.get("src_slice", "")).startswith("text:") else e["sem"]))
    m["elements"] = out
    m["path_root"] = "page"; m["exportScale"] = 1
    m["v4_note"] = ("v4 批量重建（bulk_v4，无逐屏配置）：剔除退化/同 z 同位/同名族同位副本；"
                    "坐标经切片模板匹配自动校正（仅采纳 RMSE≤5 的强匹配）；按覆盖缺口补全装饰件；"
                    "素材逐元素自本屏效果图裁切（亮度→alpha），页内自包含；path_root=page。"
                    "⚠ 素材源于效果图，拼装 diff 不构成独立验证（§8.11）。")
    json.dump(m, open(f"{P}/manifest.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return (f"{len(els)} → {len(out)} 元素（剔 {len(dropped)}："
            + "/".join(sorted({d[2] for d in dropped})) + f"；坐标校正 {fixes}；补缺口 {len(gaps)}）")


if __name__ == "__main__":
    # 参数全部经命令行传入（本脚本零业务路径默认值）：位置参数 = 屏目录；亦可用 `--page <屏目录>`（可重复）。
    # 源实测常量（SEARCH/STEP/TOL/GAIN_MAX/MIN_BLOB/LUM_BG）保留为**显式默认**，由 config 覆盖——
    # 不再做「模块常量 = 唯一取值处」的魔法值（迁移坑清单 #2）。
    argv = [a for a in sys.argv[1:]]
    loc, lim, pages, opt = True, 0, [], {}
    _VALUED = ("--limit", "--search-px", "--step-px", "--tol-px", "--gain-max",
               "--min-blob", "--lum-bg")
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--no-locate":
            loc = False; i += 1
        elif a in _VALUED:
            if i + 1 >= len(argv):
                print(f"[ERR] {a} 缺参数值"); sys.exit(2)
            opt[a] = argv[i + 1]; i += 2
        elif a == "--page":
            if i + 1 >= len(argv):
                print("[ERR] --page 缺参数值"); sys.exit(2)
            pages.append(argv[i + 1]); i += 2
        else:
            pages.append(a); i += 1
    if "--limit" in opt: lim = int(opt["--limit"])
    if "--search-px" in opt: SEARCH = int(opt["--search-px"])
    if "--step-px" in opt: STEP = int(opt["--step-px"])
    if "--tol-px" in opt: TOL = int(opt["--tol-px"])
    if "--gain-max" in opt: GAIN_MAX = float(opt["--gain-max"])
    if "--min-blob" in opt: MIN_BLOB = int(opt["--min-blob"])
    if "--lum-bg" in opt: LUM_BG = int(opt["--lum-bg"])

    results, failed = [], 0
    for p in pages:
        nm = os.path.basename(os.path.normpath(p))
        try:
            summary = build(p, loc, lim)
            results.append({"page": nm, "ok": True, "skipped": "跳过" in summary, "summary": summary})
            print(f"{nm:<34} {summary}")
        except Exception as ex:
            failed += 1
            results.append({"page": nm, "ok": False, "error": f"{type(ex).__name__}: {ex}"})
            print(f"{nm:<34} ✗ {type(ex).__name__}: {ex}")
    # 机读摘要（run.py 抄计数进台账；results 顺序与入参一致）
    print(json.dumps({"total": len(pages), "ok": len(pages) - failed, "failed": failed,
                      "skipped": sum(1 for r in results if r.get("skipped")),
                      "locate": loc, "results": results}, ensure_ascii=False))
    sys.exit(1 if failed else 0)
