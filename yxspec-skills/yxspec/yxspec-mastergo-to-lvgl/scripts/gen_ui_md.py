#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen_ui_md.py — 由 manifest.json 机读生成 UI 元素表 markdown（mastergo-to-lvgl §8.8 步骤 4）

用法:
  python3 gen_ui_md.py <页面目录> [--out <md 路径>]

约定（与 §8.8 v4 规范一致）:
  * manifest 顶层：screen / source / path_root / canvas / exportScale / variant /
    overlay_note / v4_note / groups / elements
  * groups（可选）：[{"title": "一、xxx", "note": "…", "names": ["bg", …]}]；
    未声明时全部元素归入单节「元素清单」。
  * 元素字段：name / type / file / x / y / w / h / z / sem / base / dyn / src_layer
    （文本类元素另带 text 字段 → 汇入「文本内容清单」）
  * 表格一律由 manifest 派生，禁止在 md 里手改数值。

验证记录节读取 <页面目录>/_verify/blocks.json 的 mean 值自动填写。
"""
import argparse
import json
import os
import sys

COLS = ["名称", "设计图层", "图片", "基线资源", "坐标", "尺寸", "z", "语义 / 动态性"]


def cell(s):
    return str(s).replace("|", "\\|").replace("\n", " ").strip()


def render(m, page_dir):
    els = m.get("elements", [])
    by_name = {e["name"]: e for e in els}
    name = m.get("screen", os.path.basename(page_dir))
    domain = os.path.basename(os.path.dirname(page_dir))
    L = [f"# 【{name}】", ""]
    L += [f"> **关联 UE**：[{name}](../../../ue/{domain}/{name}.md)　"
          f"**总览**：[总览](../../../总览.md)<br>",
          f"> **关联 manifest**：[manifest.json](./manifest.json)"
          f"（机读权威，{len(els)} 元素，`path_root: {m.get('path_root', '?')}`，"
          f"`exportScale: {m.get('exportScale', '?')}`）", ""]

    if m.get("v4_note"):
        L += [f"> **v4（2026-09-10 验证闭环 · 设计分组重建）**{m['v4_note']}", ""]
    if m.get("designer_page"):
        L += [f"> **Designer 实机页**：`{m['designer_page']}`（{len(els)} 组件，即本表渲染）。", ""]

    if m.get("variant"):
        L += ["## 屏型与配色基准（重要）", "", f"- {m['variant']}", ""]

    canvas = m.get("canvas", {})
    L += ["## 元素清单（v4 · 设计分组，z 序 = 设计图层序）", "",
          f"> `图片` 列 = `assets/design/z*.png`（设计切片，{canvas.get('w', '?')}×{canvas.get('h', '?')} 画布，"
          f"1x 尺寸见「尺寸」列）；",
          "> `基线资源` 列 = 基线 rodata 实机素材与代码锚点（编码按此列实现，渲染按本表逐层还原）。", ""]

    groups = m.get("groups")
    if not groups:
        groups = [{"title": "元素清单", "names": [e["name"] for e in els]}]
    for g in groups:
        L += [f"## {g['title']}", ""]
        if g.get("note"):
            L += [f"> {g['note']}", ""]
        L += ["| " + " | ".join(COLS) + " |", "| " + " | ".join(["---"] * len(COLS)) + " |"]
        for nm in g["names"]:
            e = by_name.get(nm)
            if not e:
                sys.exit(f"[ERR] groups 引用了不存在的元素名：{nm}")
            sem = e.get("sem", "")
            dyn = e.get("dyn", "")
            L.append("| " + " | ".join([
                cell(e["name"]), cell(e.get("src_layer", "—")),
                f"`{os.path.basename(e.get('file', '—'))}`", cell(e.get("base", "—")),
                f"({e.get('x')},{e.get('y')})", f"{e.get('w')}x{e.get('h')}", str(e.get("z")),
                cell(f"{sem}；{dyn}" if dyn else sem),
            ]) + " |")
        L += [""]

    # 文本内容清单（仅当 manifest 带 text 字段）
    txt = [e for e in els if e.get("text")]
    if txt:
        L += ["## 文本内容清单（编码用 · 机读自 manifest `text` 字段）", "",
              "> 本表元素在渲染还原时用设计切片图片件；**编码时按 `基线资源` 列的控件实现**，"
              "文本内容以此表为准。", "",
              "| 元素 | 文本内容 | 控件 | 坐标 | 尺寸 | z |", "|---|---|---|---|---|---|"]
        for e in sorted(txt, key=lambda x: x["z"]):
            ctl = "label" if "label" in e.get("base", "") else e.get("type", "")
            L.append(f"| {cell(e['name'])} | {cell(e['text'])} | {ctl} | "
                     f"({e['x']},{e['y']}) | {e['w']}x{e['h']} | {e['z']} |")
        L += [""]

    if m.get("note"):
        L += ["## 与基线实现的差异注记", "", m["note"], ""]

    if m.get("overlay_note"):
        L += ["## 浮层与隐藏元素", "", f"> {m['overlay_note']}", ""]

    L += ["## 素材说明", "",
          "- `assets/design/z*.png`：**设计切片**（自 `效果图.png` 逐像素裁切，按设计稿原生分组）。",
          "  文字/图形切片经「亮度→alpha」透明化（白 RGB + 由亮度反推 alpha），"
          "合成回 #181818 底可复原设计像素（实测往返 max ≤1/255）；",
          "  圆环切片为基线 rodata 交付件 `home/power_off_circle.png` 的字节复制"
          "（经实测与设计环带同源，环带 mean 0.012 / max 1，且环内部 alpha 全 0 = 设计分层真值）。",
          "- `base` 列（= `基线资源`）才是编码交付物；设计切片仅用于本表渲染还原与实机对照。", ""]

    # 验证记录（§8.11）：manifest 的 verify 块优先；无则回退到拼装 mean 简表
    bj = os.path.join(page_dir, "_verify", "blocks.json")
    mean = None
    if os.path.exists(bj):
        with open(bj, encoding="utf-8") as f:
            mean = json.load(f).get("mean")
    mean_s = f"{mean:.3f}" if isinstance(mean, (int, float)) else "—"
    v = m.get("verify")
    L += [f"## 验证记录（{v.get('date', '2026-09-10') if v else '2026-09-10'}）", ""]
    if v:
        if v.get("tool"):
            L += [f"> 工具：{v['tool']}", ""]
        if v.get("independence"):
            L += [f"> **验证独立性（§8.11）**：{v['independence']}", ""]
        if v.get("zones"):
            L += ["### 分区报数", "", "| 分区 | mean_abs_diff | 验收线 |", "| --- | --- | --- |"]
            for z in v["zones"]:
                L.append(f"| {cell(z['name'])} | **{z['mean']:.3f}/255** | {cell(z.get('gate', '—'))} |")
            L += [""]
        if v.get("acceptance"):
            L += [f"> 验收：{v['acceptance']}", ""]
        if v.get("layers"):
            L += ["### 逐层验证（每层的独立来源）", "",
                  "| 层 | 独立来源 | 与该层真值差（/255） |", "| --- | --- | --- |"]
            for l in v["layers"]:
                L.append(f"| {cell(l['name'])} | {cell(l['source'])} | {cell(l['diff'])} |")
            L += [""]
        if v.get("rounds"):
            L += ["### 轮次", "", "| 轮次 | 动作 | 结果 |", "| --- | --- | --- |"]
            for r in v["rounds"]:
                L.append(f"| {cell(r['n'])} | {cell(r['action'])} | {cell(r['result'])} |")
            L += [""]
        if v.get("conclusion"):
            L += [f"**结论**：{v['conclusion']}", ""]
        if v.get("designer_note"):
            L += ["### Designer 实机对照说明", "", f"> {v['designer_note']}", ""]
    d = m.get("designer")
    if d:
        L += ["### Designer 实机对照三件套（§8.14-2）", "",
              f"> 页面：`{d.get('page', m.get('designer_page', '—'))}`", "",
              "| 证据 | 结果 |", "| --- | --- |",
              f"| ① 建页 | {cell(d.get('build', '—'))} |",
              f"| ② 读回核对 | {cell(d.get('readback', '—'))} |",
              f"| ③ 当前页缩略图目检 | {cell(d.get('thumbnail', '—'))} |", ""]
    # ⚠ 验证结论不得由 UI md 断言（禁自证）：健康检查/门控的 PASS 与否唯一源是 doc-audit/doc-gate 步
    #   的 _verify/ 报告与 gate.json；此处只报事实计数 + 指向报告，不写 ✅/「0 热区块」。
    L += ["| 门控 | 工具 | 结果 |", "| --- | --- | --- |",
          f"| 文档健康检查（路径/重名/尺寸/越界/z序） | `uiue_verify.py check` | "
          f"{len(els)} 元素；结论见 `_verify/` 报告（本表不断言 PASS，§8.11 禁自证） |",
          f"| 拼装复现 vs 效果图 | `uiue_verify.py` | "
          f"mean_abs_diff **{mean_s}/255**（热区块归属见 `_verify/report.md`） |",
          ""]
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("page_dir")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    page_dir = os.path.abspath(a.page_dir)
    with open(os.path.join(page_dir, "manifest.json"), encoding="utf-8") as f:
        m = json.load(f)
    out = a.out or os.path.join(page_dir, f"{m.get('screen', os.path.basename(page_dir))}.md")
    with open(out, "w", encoding="utf-8") as f:
        f.write(render(m, page_dir))
    print(f"[OK] {out}")


if __name__ == "__main__":
    main()
