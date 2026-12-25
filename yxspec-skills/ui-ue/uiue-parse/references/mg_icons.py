#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_icons.py — 从 elements.json 的 SVG 元素生成 图标明细/（PNG）+ 图标明细.md（对齐 mastergo-提取-按大屏）

用法:
  python mg_icons.py --elements <屏目录/elements.json> --out <屏目录>

输入:
  elements.json   mg_build.py 产物（draw 含 svg op 的元素 = 图标部件）
  <屏目录>/图片/.export.json   mg_export.js 导出清单（idx → 图片/z###.png）

输出:
  <out>/图标明细/###_<元素名>.png   每个 SVG 图标的 PNG（复用 图片/ 渲染结果，复制重命名）
  <out>/图标明细.md                 图标清单 + 部件明细表
"""
import argparse, io, json, os, re, shutil, sys

def clean(s):
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s or "unnamed")).strip() or "unnamed"

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--elements", required=True)
    ap.add_argument("--screen", required=True, help="屏名（如 00-00首页）")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)

    model = json.load(io.open(args.elements, encoding="utf-8"))
    els = model.get("elements") or []

    # 图片导出清单：idx → 图片文件名
    img_by_idx = {}
    exp_path = os.path.join(args.out, "图片", ".export.json")
    if os.path.exists(exp_path):
        for it in json.load(io.open(exp_path, encoding="utf-8")):
            idx = it.get("idx")
            if idx is not None: img_by_idx[int(idx)] = it.get("file")

    # 收集 SVG 图标元素（draw 含 svg op）；排除 GROUP/INSTANCE 型复合图（蒙版组/组 类，规则=最小元素）
    COMPOSITE_TYPES = {"GROUP", "INSTANCE", "MASKED"}
    icons = []
    used_names = {}
    # API 导出格式（uiue_export_api 导出，元素无 draw）：只算"小图标"（≤150px，且名字含 icon 类或为复合图标组）
    api_mode = not any((e.get("draw") or []) for e in els)
    for i, e in enumerate(els):
        if api_mode:
            # 优先用 elements 的 idx（与 .export.json 原始 idx 对齐）；缺失则按位置
            lookup = e.get("idx") if e.get("idx") is not None else i
            src = img_by_idx.get(lookup)
            if not src: continue
            nm = e.get("name") or ""
            w, h = (e.get("w") or 0), (e.get("h") or 0)
            if w >= 1000 and h >= 580: continue  # 全屏 bg 排除
            if w > 150 or h > 150: continue       # 大元素排除（表盘/蒙版组/组类）
            # 文字（type=TEXT）不算图标
            if e.get("type") == "TEXT": continue
            base = clean(nm)
            used_names[base] = used_names.get(base, 0) + 1
            if used_names[base] > 1:
                base = f"{base}_{used_names[base]}"
            icons.append({
                "idx": i, "name": nm, "type": e.get("type"),
                "x": e.get("x") or 0, "y": e.get("y") or 0, "w": w, "h": h,
                "svgName": nm, "src": os.path.join(args.out, "图片", src), "base": base,
            })
            continue
        is_svg = any(op.get("op") == "svg" for op in (e.get("draw") or []))
        if not is_svg: continue
        if e.get("type") in COMPOSITE_TYPES: continue  # 复合图不进图标明细
        src = img_by_idx.get(e.get("idx") if e.get("idx") is not None else i)
        if not src: continue
        base = clean(e.get("name"))
        used_names[base] = used_names.get(base, 0) + 1
        if used_names[base] > 1:
            base = f"{base}_{used_names[base]}"
        icons.append({
            "idx": i, "name": e.get("name"), "type": e.get("type"),
            "x": e.get("x") or 0, "y": e.get("y") or 0, "w": e.get("w") or 0, "h": e.get("h") or 0,
            "svgName": (e.get("note") or "").replace("SVG:", "") or e.get("name"),
            "src": os.path.join(args.out, "图片", src), "base": base,
        })

    # 复制 PNG 到 图标明细/（先清空，防新旧混叠/编号碰撞）
    ico_dir = os.path.join(args.out, "图标明细")
    if os.path.isdir(ico_dir):
        shutil.rmtree(ico_dir, ignore_errors=True)
    os.makedirs(ico_dir, exist_ok=True)
    files = []
    for n, ic in enumerate(icons):
        fname = f"{n:03d}_{ic['base']}.png"
        shutil.copyfile(ic["src"], os.path.join(ico_dir, fname))
        ic["file"] = fname
        files.append(fname)

    # 图标明细.md
    lines = []
    lines.append(f"# {args.screen} · 小图标内部明细\n")
    lines.append(f"> 主 `{clean(args.screen)}.md` 只列整体单元。本文件为 MCP SVG 图标部件拆分"
                 f"（复用 `图片/` 逐元素渲染）。")
    lines.append(f"\n## 本屏小图标清单（{len(icons)} 个）\n")
    lines.append("| 图标 | 位置 | 尺寸 | 类型 | 内部部件数 |")
    lines.append("| --- | --- | --- | --- | --- |")
    for ic in icons:
        wh = f"{round(ic['w'],1)}x{round(ic['h'],1)}"
        lines.append(f"| {ic['name']} | ({round(ic['x'],1)},{round(ic['y'],1)}) | {wh} | {ic['type']} | 1 |")
    lines.append("\n## 部件明细\n")
    for ic in icons:
        lines.append(f"### {ic['name']}（({round(ic['x'],1)},{round(ic['y'],1)}) {round(ic['w'],1)}x{round(ic['h'],1)}）\n")
        lines.append("| 部件 | 类型 | 相对坐标 | 尺寸 | 文件 |")
        lines.append("| --- | --- | --- | --- | --- |")
        lines.append(f"| {ic['svgName']} | {ic['type']} | (0,0) | {round(ic['w'],1)}x{round(ic['h'],1)} | `图标明细/{ic['file']}` |\n")
    ico_doc = os.path.join(args.out, "图标明细.md")
    io.open(ico_doc, "w", encoding="utf-8").write("\n".join(lines))
    print(f"[mg_icons] {args.screen}: {len(icons)} 图标 -> {ico_dir} + {ico_doc}")
    sys.exit(0)

if __name__ == "__main__":
    main()
