#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_build.py — 从 mg_pull.js 拉取的 DSL+SVG 构建每屏元素模型（通用版）

用法:
  python mg_build.py --frame <frames/<frameId>> --sections <frames/<frameId>/sections.json>
         [--origin X,Y] [--canvas W,H] [--out <屏输出目录>] [--screen-frames <screen_frames.json>]

输入（mg_pull.js 产物）:
  <frame>/sections.json     section 清单（含绝对坐标 x/y/width/height）
  <frame>/<i>_dsl.json      section i 的 DSL（节点树 + styles）
  <frame>/<i>_svg.json      section i 的 SVG map（{key: markup}）

输出:
  <out>/elements.json       元素模型 {origin, canvasW, canvasH, bg, elements[]}
  <out>/manifest.json       屏信息 {frame_id, name, sections, element_count, ...}

通用遍历规则（对齐 mastergo 提取踩坑沉淀）:
  - TEXT 节点 → 文本元素（text/textStyle/textColor/fontSize/fontWeight/letterSpacing）
  - svgShortKey 节点 → svg 元素（op:svg, key 引用 svg map）
  - fill 含 image-resource / paint url → raster 元素（cover）
  - 纯色 fill / _color → color 元素
  - 跳过: 1×1 退化占位、无可见内容节点
  坐标零臆造：全部来自 DSL layoutStyle relative + section 绝对坐标；无 fill 的 GROUP 只作坐标容器。
"""
import argparse, io, json, os, re, sys

def clean(s):
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s or "unnamed")).strip() or "unnamed"

def safe_id(s):
    # Windows 安全目录名（MasterGo 节点 id 含冒号，如 501:04690 → 501_04690），与 mg_pull.js safeId 对齐
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s or "")).strip() or "frame"

# ---------- 样式解析（DSL styles 段） ----------
def resolve_styles(dsl):
    fonts, paints = {}, {}
    for k, v in (dsl.get("styles") or {}).items():
        val = (v or {}).get("value")
        if not val: continue
        if k.startswith("font_"): fonts[k] = val
        elif k.startswith("paint_"): paints[k] = val if isinstance(val, list) else [val]
    return fonts, paints

def font_to_text(f, fonts):
    if not f: return ""
    st = fonts.get(f) or {}
    parts = []
    if st.get("size"): parts.append(f"字号 {st['size']}px")
    ls = st.get("letterSpacing")
    if ls not in (None, 0, "0", "auto", "normal"):
        m = re.search(r'-?\d+(\.\d+)?', str(ls))
        if m: parts.append(f"字距 {m.group(0)}px")
    w = st.get("weight")
    if w and str(w) not in ("400", "Regular", "normal", "None"): parts.append(f"字重 {w}")
    if st.get("family") and st["family"] not in ("HarmonyOS Sans SC", "Microsoft YaHei"): parts.append(f"字体 {st['family']}")
    return "，".join(parts)

def paint_to_color(paint_ref, paints):
    for p in (paint_ref if isinstance(paint_ref, list) else [paint_ref]):
        pv = paints.get(p) or []
        for item in (pv if isinstance(pv, list) else [pv]):
            if not item: continue
            if isinstance(item, str): return "color", item
            t = item.get("type")
            if t == "solid" and item.get("color"): return "color", item["color"]
            if t == "url" and item.get("ref"): return "url", item["ref"]
    return None, None

def gradient_css(node, paints):
    """提取节点的 CSS 渐变背景（linear/radial-gradient 字符串，逗号合成 background 层）。"""
    gs = []
    fill = node.get("fill")
    if isinstance(fill, str) and fill in paints:
        pv = paints[fill]
        for g in (pv if isinstance(pv, list) else [pv]):
            if isinstance(g, str) and "gradient" in g:
                gs.append(g)
    elif isinstance(fill, str) and "gradient" in fill:
        gs.append(fill)
    elif isinstance(node.get("_color"), str) and "gradient" in str(node["_color"]):
        gs.append(node["_color"])
    if not gs: return None
    # CSS 渐变不允许 NaN（真实 MCP 径向渐变常带 NaN 停靠）→ 归一为 0
    return ", ".join(re.sub(r"NaN", "0", g) for g in gs)

def find_mask(node, ox=0, oy=0):
    """检查 node 的【直接子节点】是否有掩码 → (maskType, maskKey, 相对偏移, w, h)。
    maskType: 'svg'（svgShortKey 形状掩码）| 'rect'（LAYER/RECTANGLE 矩形掩码，无 SVG 按矩形裁剪）。
    只匹配直接子 = 掩码作用域是「含 mask 的兄弟组」，不向上吞并大容器（如 bottom 栏的 mask 在孙级，应递归拆子）。"""
    for c in (node.get("children") or []):
        if c.get("mask"):
            ls = c.get("layoutStyle") or {}
            w, h = ls.get("width") or 0, ls.get("height") or 0
            ox2, oy2 = ls.get("relativeX") or 0, ls.get("relativeY") or 0
            if c.get("svgShortKey"):
                return ("svg", c["svgShortKey"], ox2, oy2, w, h)
            if c.get("type") in ("LAYER", "RECTANGLE", "FRAME"):
                return ("rect", None, ox2, oy2, w, h)
    return None

def masked_draws(node, paints, fonts, acc, path, is_root=True, skip_mask=True):
    """收集掩码容器内非 mask 子树的绘制指令（svg/color/gradient/raster/text），供 MASKED 元素用。"""
    if skip_mask and node.get("mask"): return
    ls = node.get("layoutStyle") or {}
    rx, ry = ls.get("relativeX") or 0, ls.get("relativeY") or 0
    w, h = ls.get("width") or 0, ls.get("height") or 0
    nx, ny = (0, 0) if is_root else (path[-1][0] + rx, path[-1][1] + ry)
    mypath = [(0, 0)] if is_root else path + [(nx, ny)]
    if node.get("svgShortKey"):
        acc.append({"op": "svg", "key": node["svgShortKey"], "ox": nx, "oy": ny, "w": w, "h": h})
        return
    if node.get("type") == "TEXT":
        txts = node.get("text") or []
        fnt = txts[0].get("font") if txts else None
        fst = fonts.get(fnt) or {}
        col = None
        if node.get("fill"):
            kind, val = paint_to_color(node.get("fill"), paints)
            if kind == "color": col = val
        if col is None: col = node.get("_color")
        wgt = fst.get("weight")
        acc.append({"op": "text", "text": txts[0].get("text", "") if txts else "",
                    "fontSize": fst.get("size") or 14,
                    "fontWeight": int(wgt) if str(wgt).isdigit() else 400,
                    "color": col or "#FFFFFF", "ox": nx, "oy": ny, "w": w, "h": h})
        return
    fill_val = node.get("_color")
    paint_kind = paint_val = None
    if not fill_val and node.get("fill"):
        paint_kind, paint_val = paint_to_color(node.get("fill"), paints)
    if fill_val and isinstance(fill_val, str) and "image-resource" in fill_val:
        m = re.search(r'https://image-resource\.mastergo\.com/[^\s\'"]+', fill_val)
        if m:
            acc.append({"op": "raster", "url": m.group(0), "ox": nx, "oy": ny, "w": w, "h": h, "cover": True})
            return
    if paint_kind == "url" and paint_val:
        acc.append({"op": "raster", "url": paint_val, "ox": nx, "oy": ny, "w": w, "h": h, "cover": True})
        return
    grad = gradient_css(node, paints)
    if grad:
        acc.append({"op": "gradient", "css": grad, "ox": nx, "oy": ny, "w": w, "h": h})
        return
    if paint_kind == "color" or (fill_val and isinstance(fill_val, str) and (fill_val.startswith("#") or fill_val.startswith("rgb"))):
        col = paint_val if paint_kind == "color" else fill_val
        if col and "gradient" not in str(col):
            acc.append({"op": "color", "color": col, "ox": nx, "oy": ny, "w": w, "h": h})
            return
    for c in (node.get("children") or []):
        masked_draws(c, paints, fonts, acc, mypath, False, skip_mask)

def resolve_text_color(node, paints):
    f = node.get("fill")
    if not f: return node.get("_color") or None
    kind, val = paint_to_color(f, paints)
    if kind == "color": return val
    return node.get("_color") or None

# ---------- 节点坐标 ----------
class Builder:
    def __init__(self, origin, canvas_w, canvas_h, bg="#0E0B0A"):
        self.origin = origin
        self.canvas_w, self.canvas_h = canvas_w, canvas_h
        self.bg = bg
        self.elements = []

    def add_el(self, name, typ, section_id, absx, absy, w, h, draw, text=None,
               textstyle=None, textcolor=None, note=None, **extra):
        x = round(absx - self.origin[0], 1)
        y = round(absy - self.origin[1], 1)
        el = {"name": name, "type": typ, "x": x, "y": y, "w": round(w, 1), "h": round(h, 1),
              "draw": draw, "text": text, "textStyle": textstyle, "textColor": textcolor,
              "note": note or name}
        el.update(extra)
        self.elements.append(el)
        return el

    def node_draws(self, node, paints, acc, path, is_root=True):
        """收集节点子树的可绘制指令（svg/raster/color），不产生元素（供嵌套容器用）。"""
        ls = node.get("layoutStyle") or {}
        rx, ry = ls.get("relativeX") or 0, ls.get("relativeY") or 0
        w, h = ls.get("width") or 0, ls.get("height") or 0
        nx, ny = (0, 0) if is_root else (path[-1][0] + rx, path[-1][1] + ry)
        mypath = [(0, 0)] if is_root else path + [(nx, ny)]
        fill_val = node.get("_color")
        paint_kind = paint_val = None
        if not fill_val and node.get("fill"):
            paint_kind, paint_val = paint_to_color(node.get("fill"), paints)
        if node.get("svgShortKey"):
            acc.append({"op": "svg", "key": node["svgShortKey"],
                        "name": node.get("svgName") or node.get("name"),
                        "ox": nx, "oy": ny, "w": w, "h": h})
            return
        if fill_val and isinstance(fill_val, str) and "image-resource" in fill_val:
            m = re.search(r'https://image-resource\.mastergo\.com/[^\s\'"]+', fill_val)
            if m:
                acc.append({"op": "raster", "url": m.group(0), "ox": nx, "oy": ny, "w": w, "h": h, "cover": True})
                return
        if paint_kind == "url" and paint_val:
            acc.append({"op": "raster", "url": paint_val, "ox": nx, "oy": ny, "w": w, "h": h, "cover": True})
            return
        if paint_kind == "color" or (fill_val and isinstance(fill_val, str) and (fill_val.startswith("#") or fill_val.startswith("rgb"))):
            col = paint_val if paint_kind == "color" else fill_val
            if col and "gradient" not in str(col):
                acc.append({"op": "color", "color": col, "ox": nx, "oy": ny, "w": w, "h": h})
                return
        for c in (node.get("children") or []):
            self.node_draws(c, paints, acc, mypath, is_root=False)

    def walk(self, node, paints, fonts, section_abs, path, is_root=True, svg_map=None):
        """遍历节点树：TEXT/svg/color/raster 各产出一个元素；GROUP/INSTANCE 作为容器。"""
        # mask 节点只作掩码用，永不单独成元素（避免灰色掩码形状盖屏）
        if node.get("mask"): return
        ls = node.get("layoutStyle") or {}
        rx, ry = ls.get("relativeX") or 0, ls.get("relativeY") or 0
        w, h = ls.get("width") or 0, ls.get("height") or 0
        # 坐标零臆造：root 也累加 layoutStyle.relative（root=相对 section 原点；子=相对父节点）
        ax, ay = section_abs[0] + (rx if is_root else 0), section_abs[1] + (ry if is_root else 0)
        if not is_root:
            ax, ay = path[-1][0] + rx, path[-1][1] + ry
        mypath = [(ax, ay)] if is_root else path + [(ax, ay)]
        name = node.get("name") or ""
        ntype = node.get("type") or ""

        # 掩码容器：直接子节点含 mask（svg 形状 / LAYER 矩形）→ 折叠为 MASKED 元素（内容按掩码裁剪）
        if ntype in ("GROUP", "FRAME", "INSTANCE") and node.get("children"):
            mk = find_mask(node)
            if mk:
                mtype, mkey, mox, moy, mw, mh = mk
                acc = []
                masked_draws(node, paints, fonts, acc, [], True)
                self.add_el(clean(name)[:24], "MASKED", node.get("sectionId") or "",
                            ax, ay, w, h, acc, note=f"掩码{mkey or mtype}",
                            maskKey=mkey, maskType=mtype,
                            maskPos=[round(mox, 1), round(moy, 1), round(mw, 1), round(mh, 1)])
                return

        # 跳过退化占位（1×1）与无可见内容
        if w and h and w < 2 and h < 2:
            for c in (node.get("children") or []):
                self.walk(c, paints, fonts, section_abs, mypath, False, svg_map)
            return

        fill_val = node.get("_color")
        paint_kind = paint_val = None
        if not fill_val and node.get("fill"):
            paint_kind, paint_val = paint_to_color(node.get("fill"), paints)

        # TEXT
        if ntype == "TEXT":
            txts = node.get("text") or []
            t = txts[0].get("text", "") if txts else ""
            fnt = txts[0].get("font") if txts else None
            col = resolve_text_color(node, paints) or node.get("_color")
            ts = font_to_text(fnt, paints)
            if col: ts = (ts + "，颜色 " + col) if ts else f"颜色 {col}"
            fst = paints.get(fnt) or {}
            el = self.add_el(clean(name)[:24], "TEXT", node.get("sectionId") or "", ax, ay, w, h, [],
                             text=t[:80], textstyle=ts, textcolor=col, note=t[:80])
            el["fontSize"] = fst.get("size") or 20
            wgt = fst.get("weight")
            el["fontWeight"] = int(wgt) if str(wgt).isdigit() else 400
            el["textAlign"] = node.get("textAlign") or "left"
            lsval = fst.get("letterSpacing")
            el["letterSpacing"] = None
            if lsval not in (None, 0, "0", "auto", "normal"):
                m = re.search(r'-?\d+(\.\d+)?', str(lsval))
                if m: el["letterSpacing"] = float(m.group(0))
            return

        # 可绘制节点（svg / raster / color）
        draw = []
        if node.get("svgShortKey"):
            draw = [{"op": "svg", "key": node["svgShortKey"],
                     "name": node.get("svgName") or name, "ox": 0, "oy": 0, "w": w, "h": h}]
            self.add_el(clean(name)[:24], ntype or "SVG", node.get("sectionId") or "",
                        ax, ay, w, h, draw, note=f"SVG:{node.get('svgName') or name}")
            return
        if fill_val and isinstance(fill_val, str) and "image-resource" in fill_val:
            m = re.search(r'https://image-resource\.mastergo\.com/[^\s\'"]+', fill_val)
            if m:
                self.add_el(clean(name)[:24], "RASTER", node.get("sectionId") or "",
                            ax, ay, w, h, [{"op": "raster", "url": m.group(0), "ox": 0, "oy": 0, "w": w, "h": h, "cover": True}],
                            note="图片资源(cover)")
                return
        if paint_kind == "url" and paint_val:
            self.add_el(clean(name)[:24], "RASTER", node.get("sectionId") or "",
                        ax, ay, w, h, [{"op": "raster", "url": paint_val, "ox": 0, "oy": 0, "w": w, "h": h, "cover": True}],
                        note="图片(渐变/外部)")
            return
        # 渐变填充（bg 渐变背景等，真实 MCP 高频）：产出 gradient draw op，mg_render/mg_export 渲染
        grad = gradient_css(node, paints)
        if grad:
            self.add_el(clean(name)[:24], "LAYER", node.get("sectionId") or "",
                        ax, ay, w, h, [{"op": "gradient", "css": grad, "ox": 0, "oy": 0, "w": w, "h": h}],
                        note="渐变背景")
            return
        if paint_kind == "color" or (fill_val and isinstance(fill_val, str) and (fill_val.startswith("#") or fill_val.startswith("rgb"))):
            col = paint_val if paint_kind == "color" else fill_val
            if col and "gradient" not in str(col):
                self.add_el(clean(name)[:24], "LAYER", node.get("sectionId") or "",
                            ax, ay, w, h, [{"op": "color", "color": col, "ox": 0, "oy": 0, "w": w, "h": h}],
                            note=col)
                return

        # 容器：继续子树
        for c in (node.get("children") or []):
            self.walk(c, paints, fonts, section_abs, mypath, False, svg_map)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--frame", required=True, help="帧目录（mg_pull frames/<id>）")
    ap.add_argument("--out", required=True, help="屏输出目录")
    ap.add_argument("--origin", default=None, help="屏原点 X,Y（缺省从 screen_frames 或 sections 推导）")
    ap.add_argument("--canvas", default="1024,600", help="画布 W,H")
    ap.add_argument("--screen-frames", default=None, help="screen_frames.json（含帧坐标）")
    args = ap.parse_args()

    frame_dir = args.frame
    out_dir = args.out
    os.makedirs(out_dir, exist_ok=True)

    # sections 清单
    sec_path = os.path.join(frame_dir, "sections.json")
    if not os.path.exists(sec_path):
        print(f"[mg_build] 缺 {sec_path}"); sys.exit(1)
    sections = json.load(io.open(sec_path, encoding="utf-8"))
    secs = sections.get("sections") or sections.get("result", {}).get("sections") or []
    if not secs:
        print("[mg_build] sections 为空"); sys.exit(1)

    # 屏原点 + frameId/屏名溯源（--screen-frames 支持原始 id 与 Windows 安全目录名双向匹配）
    origin = None
    fid_real = None
    fname = None
    cw, ch = (float(x) for x in args.canvas.split(","))
    if args.origin:
        ox, oy = args.origin.split(",")
        origin = (float(ox), float(oy))
    if args.screen_frames and os.path.exists(args.screen_frames):
        sf = json.load(io.open(args.screen_frames, encoding="utf-8"))
        fdir_name = os.path.basename(os.path.normpath(frame_dir))
        for f in (sf.get("frames") or []):
            if str(f.get("id")) == fdir_name or safe_id(f.get("id")) == fdir_name:
                fid_real = str(f.get("id"))
                fname = str(f.get("name")) or None
                if origin is None and f.get("x") is not None:
                    origin = (float(f["x"]), float(f["y"]))
                break
    if origin is None:
        # 坐标零臆造：优先用「与画布同尺寸」的 section（帧背景容器）作屏原点，
        # 抗画布外/出血 section（负 x 装饰）污染 min；无同尺寸 section（弹窗类子屏）回退全部 sections 最小坐标
        frame_sec = next((s for s in secs
                          if abs((s.get("width") or 0) - cw) < 1 and abs((s.get("height") or 0) - ch) < 1), None)
        if frame_sec is not None:
            origin = (frame_sec.get("x") or 0, frame_sec.get("y") or 0)
        else:
            origin = (min(s.get("x") or 0 for s in secs), min(s.get("y") or 0 for s in secs))

    b = Builder(origin, cw, ch)
    sec_by_id = {str(s.get("id")): s for s in secs}
    sec_index = {}
    for i, s in enumerate(secs):
        sec_index.setdefault(str(s.get("id")), i)

    processed = 0
    for i, s in enumerate(secs):
        dsl_path = os.path.join(frame_dir, f"{i}_dsl.json")
        if not os.path.exists(dsl_path): continue
        dsl = json.load(io.open(dsl_path, encoding="utf-8"))
        dsl = dsl.get("dsl") if isinstance(dsl, dict) and "dsl" in dsl else dsl
        fonts, paints = resolve_styles(dsl)
        sabs = (s.get("x") or 0, s.get("y") or 0)
        for node in (dsl.get("nodes") or []):
            # 注入 sectionId 供元素溯源
            def tag(n, sid):
                n["sectionId"] = sid
                for c in (n.get("children") or []): tag(c, sid)
            tag(node, str(s.get("id")))
            b.walk(node, paints, fonts, sabs, [], True)
            processed += 1

    # 输出
    elements = b.elements
    # 画布外出血/重叠元素排除（对齐基准：原点在画布外 = 非屏内容，避免黑块覆盖屏幕）
    def on_canvas(e):
        x, y = e.get("x") or 0, e.get("y") or 0
        return -1 <= x < cw and -1 <= y < ch
    elements = [e for e in elements if on_canvas(e)]
    # 注：全画布 bg 候选全部保留（含隐藏变体），由 mg_render 锚点法（--real-render）选活跃 bg；
    #     无真实渲染时 mg_render 兜底取第一个
    out_model = {"origin": origin, "canvasW": cw, "canvasH": ch, "bg": b.bg, "elements": elements}
    json.dump(out_model, io.open(os.path.join(out_dir, "elements.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    manifest = {
        "frame_id": fid_real or os.path.basename(os.path.normpath(frame_dir)),
        "screen": fname,
        "origin": list(origin), "canvas": [cw, ch],
        "sections_processed": processed,
        "element_count": len(elements),
        "by_type": {},
    }
    for e in elements:
        manifest["by_type"][e["type"]] = manifest["by_type"].get(e["type"], 0) + 1
    json.dump(manifest, io.open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    print(f"[mg_build] {manifest['frame_id']}: sections={processed} elements={len(elements)} origin={origin}")
    for t, n in manifest["by_type"].items():
        print(f"    {t}: {n}")
    sys.exit(0)

if __name__ == "__main__":
    main()
