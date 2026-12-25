#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_md.py — 从 mg_build.py 的 elements.json + mg_export.js 的图片清单生成屏文档（对齐 mastergo-提取-按大屏）

用法:
  python mg_md.py --elements <屏目录/elements.json> --screen <屏名> --out <屏目录>

输出:
  <out>/<屏名>.md      界面元素表（| 名称 | 类型 | 图片 | 坐标 | 尺寸 | 说明 |，图片=图片/z###.png）
  <out>/manifest.json  frameId/screen/elements（MCP 版，含 sectionId/derived）
"""
import argparse, io, json, os, re, sys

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

    # 图片导出清单（mg_export.js 产物）：元素索引 → 图片文件
    export_path = os.path.join(args.out, "图片", ".export.json")
    img_map = {}
    if os.path.exists(export_path):
        for it in json.load(io.open(export_path, encoding="utf-8")):
            idx = it.get("idx")
            if idx is not None:
                img_map[int(idx)] = it.get("file")

    def img_ref(i):
        f = img_map.get(i)
        return f"`图片/{f}`" if f else "—"

    # manifest
    manifest = {
        "screen": f"【{args.screen}】",
        "frameId": model.get("origin", [0, 0]),
        "source": "MasterGo MCP (mg_pull/mg_build/mg_export)",
        "elements": [],
    }
    for i, e in enumerate(els, 1):
        manifest["elements"].append({
            "name": e.get("name"), "type": e.get("type"),
            "x": e.get("x"), "y": e.get("y"), "w": e.get("w"), "h": e.get("h"),
            "z": i, "hasChildren": bool(e.get("draw")), "isUnit": True,
            "text": e.get("text"), "note": e.get("note"),
        })
    json.dump(manifest, io.open(os.path.join(args.out, "manifest.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)

    # 屏文档（对齐基准：<屏名>.md）
    lines = []
    lines.append(f"# 【{args.screen}】\n")
    lines.append("> 元素图片由 **MasterGo API（mg.exportAsync 真实导出）** 生成。")
    lines.append("> 坐标/名称/尺寸 = MasterGo 文档真实节点；隐藏态已跳过")
    lines.append(f"> 画布 {model.get('canvasW')}×{model.get('canvasH')}；共 {len(els)} 个元素单元\n")
    lines.append("## 界面元素\n")
    lines.append("| # | 名称 | 类型 | 图片 | 坐标 | 尺寸 | 说明 |")
    lines.append("| --- | --- | --- | --- | --- | --- | --- |")
    for i, e in enumerate(els):
        txt = (e.get("note") or "").replace("|", "\\|")[:40]
        w = e.get("w") or 0; h = e.get("h") or 0
        wh = f"{round(w,1)}x{round(h,1)}" if w or h else "—"
        lines.append(f"| {i+1} | {e.get('name')} | {e.get('type')} | {img_ref(i)} | ({round(e.get('x') or 0,1)},{round(e.get('y') or 0,1)}) | {wh} | {txt} |")
    lines.append("\n## 渲染\n")
    lines.append("- 整屏效果图：`效果图.png`（mg_render 合成，含 SVG 矢量 + 渐变背景）")
    lines.append("- 逐元素 PNG：`图片/`（mg_export 按元素导出）")
    lines.append("- 图标部件明细：`图标明细.md`（mg_export 图标拆分，生成中）\n")
    doc_path = os.path.join(args.out, f"{clean(args.screen)}.md")
    io.open(doc_path, "w", encoding="utf-8").write("\n".join(lines))
    print(f"[mg_md] {args.screen}: {len(els)} 元素 -> {doc_path}")
    sys.exit(0)

if __name__ == "__main__":
    main()
