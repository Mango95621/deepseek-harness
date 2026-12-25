#!/usr/bin/env python3
"""ui_pos_detect.py — UI 位置检测器（ui-autotune 引擎 第2步）

输入：截图（PPM/PNG）+ spec.json → 输出 detected.json（每元素实际位置 + found）。
检测方法（spec.elements[].detect.method）：
  bright_region — 在期望坐标±window 搜索窗内找亮区连通域（文本/图标），取最接近期望的域
                  （背景过亮时自动反相找暗域，兼容浅色底）
  color_mask    — 搜索窗内匹配目标 RGB（容差）→ 色块质心（如红色聚焦框/绿色就绪灯）
  lvgl_dump     — 从 sim 日志的 [DUMP] 行解析 LVGL 真实对象坐标（校准通道，需 --dump <log>）

模式：
  --discover  全屏亮区扫描 → 候选元素位置 JSON（从截图反向提取位置信息，供 spec 首稿）
  --dump <log> 用 LVGL dump 做检测（像素与 dump 混合校准）

用法：
  ui_pos_detect.py --shot sim_selfcheck.ppm --spec spec.json --out detected.json
  ui_pos_detect.py --discover sim_selfcheck.ppm --out candidates.json [--top 30]
  ui_pos_detect.py --shot shot.ppm --spec spec.json --dump sim.log --out detected.json

detected.json：
  {"screen":..., "shot":..., "detected":[
    {"id":..., "actual":{"x":..,"y":..,"w":..,"h":..}, "found":true,
     "method":..., "conf":0.9},
    {"id":..., "actual":null, "found":false, "reason":"no_blob"}
  ]}
"""
import argparse
import json
import os
import re
import sys

# PIL 仅像素通道（--shot / --discover）需要；--dump（LVGL 权威坐标）不依赖。
# 懒加载：WSL 等无 PIL 环境也能跑 LVGL 通道，只有真用像素时缺 PIL 才报清晰错误。
_IMG = None


def _load_image(path):
    global _IMG
    if _IMG is None:
        try:
            from PIL import Image as _img
            _IMG = _img
        except ImportError:
            raise SystemExit(
                f"像素通道需要 Pillow，但当前 Python 未安装（{sys.executable}）。"
                f"LVGL 通道（--dump）不需要 Pillow。安装：pip install Pillow")
    return _IMG.open(path).convert("RGB")


# ---------- 连通域 ----------

def dilate(mask, w, h, passes=2):
    """8 邻域膨胀 passes 次：桥接文本字形笔画间隙（"3.2" 等字符合并为单块）。"""
    out = [row[:] for row in mask]
    for _ in range(passes):
        cur = [row[:] for row in out]
        for y in range(h):
            for x in range(w):
                if cur[y][x]:
                    continue
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < w and 0 <= ny < h and cur[ny][nx]:
                            out[y][x] = True
                            break
                    if out[y][x]:
                        break
    return out


def blobs_from_mask(mask, w, h):
    """二值 mask（二维 bool 列表）→ 连通域列表 [(area, x0, y0, x1, y1), ...]（8 邻域）。"""
    visited = [[False] * w for _ in range(h)]
    blobs = []
    for y in range(h):
        row = mask[y]
        vrow = visited[y]
        for x in range(w):
            if row[x] and not vrow[x]:
                # BFS
                stack = [(x, y)]
                vrow[x] = True
                minx = maxx = x
                miny = maxy = y
                cnt = 0
                while stack:
                    cx, cy = stack.pop()
                    cnt += 1
                    if cx < minx: minx = cx
                    if cx > maxx: maxx = cx
                    if cy < miny: miny = cy
                    if cy > maxy: maxy = cy
                    for dy in (-1, 0, 1):
                        for dx in (-1, 0, 1):
                            if dx == 0 and dy == 0:
                                continue
                            nx, ny = cx + dx, cy + dy
                            if 0 <= nx < w and 0 <= ny < h and mask[ny][nx] and not visited[ny][nx]:
                                visited[ny][nx] = True
                                stack.append((nx, ny))
                blobs.append((cnt, minx, miny, maxx, maxy))
    return blobs


def pick_blob(blobs, ex_c, ey_c, min_area=6):
    """选质心最接近期望中心的 blob；area<min_area 视为噪声过滤。"""
    best, bestd = None, None
    for area, x0, y0, x1, y1 in blobs:
        if area < min_area:
            continue
        c = ((x0 + x1) / 2.0, (y0 + y1) / 2.0)
        d = (c[0] - ex_c) ** 2 + (c[1] - ey_c) ** 2
        if bestd is None or d < bestd:
            best, bestd = (area, x0, y0, x1, y1), d
    return best


# ---------- 检测方法 ----------

def detect_mask(img, ex_c, ey_c, window, maskfn, expected_area):
    """在期望中心 ± window 的搜索窗内做 maskfn(px) → 选最接近的 blob。"""
    w, h = img.size
    x0 = max(0, int(ex_c) - window)
    x1 = min(w - 1, int(ex_c) + window)
    y0 = max(0, int(ey_c) - window)
    y1 = min(h - 1, int(ey_c) + window)
    if x1 <= x0 or y1 <= y0:
        return None, "window_empty", 0.0

    box_w, box_h = x1 - x0 + 1, y1 - y0 + 1
    px = img.load()
    mask = [[False] * box_w for _ in range(box_h)]
    hit = 0
    for yy in range(box_h):
        row = mask[yy]
        for xx in range(box_w):
            r, g, b = px[x0 + xx, y0 + yy]
            if maskfn(r, g, b):
                row[xx] = True
                hit += 1
    total = box_w * box_h
    frac = hit / total if total else 0.0

    # 反相逻辑：搜索窗 >60% 命中视为"底色本身满足"，改找反色（浅底上找深色文本）
    invert = frac > 0.60
    if invert:
        for yy in range(box_h):
            row = mask[yy]
            for xx in range(box_w):
                row[xx] = not row[xx]

    # 膨胀合并字形笔画，使文本标签检测为单块
    mask = dilate(mask, box_w, box_h)

    blobs = blobs_from_mask(mask, box_w, box_h)
    blob = pick_blob(blobs, ex_c - x0, ey_c - y0)
    if blob is None:
        return None, "no_blob", max(frac, 1.0 - frac)
    area, bx0, by0, bx1, by1 = blob
    ax, ay = bx0 + x0, by0 + y0          # 绝对坐标
    aw, ah = bx1 - bx0 + 1, by1 - by0 + 1
    conf = 0.6 + 0.4 * min(1.0, area / max(expected_area * 0.2, 240))
    return {"x": ax, "y": ay, "w": aw, "h": ah}, None, round(conf, 2)


def detect_element(img, el, geometry):
    det = el.get("detect", {})
    method = det.get("method", "bright_region")
    exp = el["expected"]
    ew, eh = exp.get("w", 40), exp.get("h", 30)
    ex_c, ey_c = exp["x"] + ew / 2.0, exp["y"] + eh / 2.0
    expected_area = max(ew * eh, 240)
    window = int(det.get("window", 40))

    if method == "color_mask":
        rgb = det.get("rgb", [255, 255, 255])
        tol = int(det.get("tol", 40))
        return detect_mask(img, ex_c, ey_c, window,
                           lambda r, g, b: (abs(r - rgb[0]) <= tol and
                                            abs(g - rgb[1]) <= tol and
                                            abs(b - rgb[2]) <= tol),
                           expected_area)
    # bright_region（默认）
    thresh = int(det.get("thresh", 150))
    return detect_mask(img, ex_c, ey_c, window,
                       lambda r, g, b: (r > thresh and g > thresh and b > thresh),
                       expected_area)


# ---------- --discover：全屏亮区扫描 ----------

def discover(img, top):
    w, h = img.size
    px = img.load()
    thresh = 150
    mask = [[False] * w for _ in range(h)]
    for yy in range(h):
        row = mask[yy]
        for xx in range(w):
            r, g, b = px[xx, yy]
            row[xx] = r > thresh and g > thresh and b > thresh
    blobs = blobs_from_mask(mask, w, h)
    blobs.sort(reverse=True)
    cands = []
    for area, x0, y0, x1, y1 in blobs[:top]:
        if area < 12:
            break
        cands.append({
            "center": {"x": round((x0 + x1) / 2), "y": round((y0 + y1) / 2)},
            "bbox": {"x": x0, "y": y0, "w": x1 - x0 + 1, "h": y1 - y0 + 1},
            "area": area,
        })
    return cands


# ---------- --dump：LVGL 校准通道 ----------

DUMP_RE = re.compile(
    r"\[DUMP\]\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)"
    r"(?:\s+src=\"([^\"]*)\")?"
    r"(?:\s+text=\"([^\"]*)\")?"
)


def _src_tail(src):
    """图片 src 的目录限定尾：取 /rodata/img/ 之后的相对路径。
    bg/tire_pressure.png 与 status/tire_pressure.png 同基名，靠目录区分；无该前缀退化为整串。"""
    m = re.search(r"(?:^|/)rodata/img/(.+)$", src)
    if m:
        return m.group(1)
    m = re.search(r"/img/(.+)$", src)
    if m:
        return m.group(1)
    return src


def _last_dump_section(lines):
    """多段 [DUMP] BEGIN..END 只取末段：island 屏注入会重复渲染、dump 步骤重试补投会多次打印，
    否则每对象累计 ×N → 假重影/假多实例。旧日志无 BEGIN/END 标记时退化为全量。"""
    begins = [i for i, l in enumerate(lines) if "[DUMP] BEGIN" in l]
    ends = [i for i, l in enumerate(lines) if "[DUMP] END" in l]
    if not begins or not ends:
        return lines
    lo, hi = begins[-1], ends[-1]
    if hi <= lo:
        return lines[lo + 1:]      # 末段未闭合（截断日志）：取 BEGIN 之后全部
    return lines[lo + 1:hi]


def _identity_match(el, obj):
    """spec 元素声明的身份（src 图片源 / text 文字）与 dump 对象是否一致。
    src：目录限定尾比对（_src_tail）——bg/ 与 status/ 同名资源不串扰；旧式仅写单基名（无目录）的
    spec 保留双向子串兼容。text 精确匹配。"""
    want_src = el.get("src")
    want_text = el.get("text")
    if want_src:
        obj_src = obj[5] or ""
        if not obj_src or obj_src == "<var>":
            return False
        if _src_tail(obj_src) == _src_tail(want_src):
            return True
        if "/" not in _src_tail(want_src):
            return want_src in obj_src or obj_src in want_src
        return False
    if want_text:
        obj_text = obj[6] or ""
        return obj_text == want_text
    return False


def detect_from_dump(log, spec):
    with open(log, encoding="utf-8", errors="replace") as f:
        raw_lines = f.readlines()
    objs = []
    for line in _last_dump_section(raw_lines):
        m = DUMP_RE.search(line)
        if not m:
            continue
        x, y, w, h = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))
        cls = m.group(5)
        src = m.group(6) or ""
        text = m.group(7) or ""
        objs.append((x, y, w, h, cls, src, text))
    if not objs:
        raise SystemExit(f"--dump 日志无 [DUMP] 行: {log}")

    results = []
    for el in spec["elements"]:
        exp = el["expected"]
        ew, eh = exp.get("w", 40), exp.get("h", 30)
        ex_c, ey_c = exp["x"] + ew / 2.0, exp["y"] + eh / 2.0
        radius = max(ew, eh) // 2 + 60
        # 优先按元素 kind 匹配类：text→label / image→image（避免就近匹配到背景/容器）。
        # 其他 kind（obj/ring 等）→ 无 class 偏好、按距离就近：否则 obj 类元素（如关机页
        # 圆环 class="obj"）会被误配到 image 背景图（pref image 优先命中 bg_gear_normal，
        # 而圆心距离 0 的真圆环反而被跳过 → 误判 SHIFTED）。
        _kind = el.get("kind", "text")
        pref_cls = "label" if _kind == "text" else ("image" if _kind == "image" else None)

        def nearest(candidates, r2):
            best, bestd = None, None
            for o in candidates:
                x, y, w, h = o[0], o[1], o[2], o[3]
                c = (x + w / 2.0, y + h / 2.0)
                d = (c[0] - ex_c) ** 2 + (c[1] - ey_c) ** 2
                if d <= r2 and (bestd is None or d < bestd):
                    best, bestd = o, d
            return best

        radius_sq = radius * radius

        # —— 身份优先（spec 声明 src/text）：先找「身份一致」的对象——
        # 身份是强证据，位置容差放大到 4×radius：图标移位也能抓住（SHIFTED 而非 MISSING）；
        # 若身份根本没渲染（哪怕期望位置有别的对象）→ MISSING，根治「张冠李戴」。
        if el.get("src") or el.get("text"):
            id_r2 = (radius * 4) ** 2
            id_cands = [o for o in objs if _identity_match(el, o)]
            best = nearest(id_cands, id_r2)
            if best is None:
                # 期望身份未渲染：记录槽位附近同类占位对象 near，供 diff 判
                # IDENTITY_MISMATCH（位置对但图/文错）还是 MISSING（真缺失/大背景容器）。
                near_o = (nearest([o for o in objs if o[4] == pref_cls], radius_sq)
                          or nearest(objs, radius_sq))
                near = None
                if near_o is not None:
                    near = {"x": near_o[0], "y": near_o[1], "w": near_o[2], "h": near_o[3],
                            "class": near_o[4], "src": near_o[5] or "", "text": near_o[6] or ""}
                results.append({"id": el["id"], "actual": None, "found": False,
                                "method": "lvgl_dump",
                                "reason": "no_obj_identity"
                                          "（期望 src/text 未渲染，或不在位置范围内）",
                                "near": near})
                continue
            x, y, w, h, cls, src, text = best
            results.append({"id": el["id"],
                            "actual": {"x": x, "y": y, "w": w, "h": h},
                            "found": True, "method": "lvgl_dump",
                            "class": cls, "src": src, "text": text,
                            "conf": 0.98})
            continue

        # —— 无身份：回退 位置就近 + class 偏好 ——
        in_radius = [o for o in objs if
                     ((o[0] + o[2] / 2.0) - ex_c) ** 2 + ((o[1] + o[3] / 2.0) - ey_c) ** 2 <= radius_sq]
        pref_only = (nearest([o for o in in_radius if o[4] == pref_cls], radius_sq)
                     if pref_cls else None)
        best = pref_only or nearest(in_radius, radius_sq)
        if best is None:
            results.append({"id": el["id"], "actual": None, "found": False,
                            "method": "lvgl_dump", "reason": "no_obj"})
        else:
            x, y, w, h, cls, src, text = best
            results.append({"id": el["id"],
                            "actual": {"x": x, "y": y, "w": w, "h": h},
                            "found": True, "method": "lvgl_dump",
                            "class": cls, "src": src, "text": text,
                            "conf": 0.95})

    # 屏级身份实例计数（image 对象真实文件 src，目录限定尾；供 ui_pos_diff 判重影 IDENTITY_DUP）
    src_counts = {}
    for o in objs:
        if o[4] == "image" and o[5] and o[5] != "<var>":
            t = _src_tail(o[5])
            src_counts[t] = src_counts.get(t, 0) + 1
    return results, src_counts


# ---------- main ----------

def main():
    ap = argparse.ArgumentParser(description="ui-autotune 位置检测器")
    ap.add_argument("--shot", metavar="FILE", help="截图（PPM/PNG）")
    ap.add_argument("--spec", metavar="FILE", help="位置规格 spec.json（discover 模式不需要）")
    ap.add_argument("--out", metavar="FILE", help="输出 detected.json（缺省 stdout）")
    ap.add_argument("--discover", metavar="FILE", help="全屏亮区扫描（位置反向提取）")
    ap.add_argument("--top", type=int, default=30, help="discover 最多候选数")
    ap.add_argument("--dump", metavar="LOG", help="用 LVGL [DUMP] 日志做检测")
    args = ap.parse_args()

    spec = None
    if args.spec:
        with open(args.spec, encoding="utf-8") as f:
            spec = json.load(f)

    if args.dump:
        assert spec is not None, "--dump 需要 --spec"
        results, src_counts = detect_from_dump(args.dump, spec)
        out = {"screen": spec.get("screen", ""), "method": "lvgl_dump",
               "detected": results,
               "identity": {"src_counts": src_counts}}
    elif args.discover:
        img = _load_image(args.discover)
        cands = discover(img, args.top)
        out = {"shot": args.discover, "discovered": cands,
               "note": "从截图反向提取的候选位置（供 spec 首稿/比对，非最终坐标）"}
    else:
        if not args.shot:
            ap.error("需提供 --shot 或 --discover 或 --dump")
        if spec is None:
            ap.error("检测模式需 --spec")
        img = _load_image(args.shot)
        gw, gh = img.size
        geo = spec.get("geometry", {})
        results = []
        for el in spec["elements"]:
            actual, reason, conf = detect_element(img, el, geo)
            if actual is None:
                results.append({"id": el["id"], "actual": None, "found": False,
                                "method": el.get("detect", {}).get("method", "bright_region"),
                                "reason": reason})
            else:
                results.append({"id": el["id"], "actual": actual, "found": True,
                                "method": el.get("detect", {}).get("method", "bright_region"),
                                "conf": conf})
        out = {"screen": spec.get("screen", ""), "shot": args.shot,
               "geometry": {"w": gw, "h": gh}, "detected": results}

    text = json.dumps(out, ensure_ascii=False, indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        print(f"detected 已写 {args.out}")
    else:
        print(text)


if __name__ == "__main__":
    main()
