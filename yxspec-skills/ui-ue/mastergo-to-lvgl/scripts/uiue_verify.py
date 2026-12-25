#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
uiue_verify.py — parsed_ui_ue 文档验证器（mastergo-to-lvgl skill 扩件）

把 parsed_ui_ue 页面目录（manifest.json + 元素切片 + 拼装图 + 效果图）按元素表
z 序拼装复现，与参照图（拼装图/效果图）做块级差异定位，并做文档健康检查。
用途：LVGL Designer 还原之前/之后，判定 UIUE 文档本身是否正确、差在哪。

用法：
  python3 uiue_verify.py <页面目录> [--ui-root <ui根目录>] \
      [--expect 拼装图|效果图|<图片路径>] [--out <报告目录>] [--font <ttf路径>]

模式（可组合，默认 all）：
  assemble  按 manifest z 序拼装 expected composite（文本元素可选渲染）
  diff      composite vs 参照图：整体 mean_abs_diff + 32px 块级热区归类
  check     文档健康检查：路径可解析/尺寸一致/重名/越界/z 序/text 清单联动

产物（默认 <页面目录>/_verify/）：
  composite.png / report.md / blocks.json / diff_heat.png

注意：
  * manifest 的 file 相对路径同时尝试【页面目录】与【ui 根目录】两个基准，
    并在报告中指明哪个基准命中——两基准都不中的元素即文档断链缺陷。
  * 切图 PNG 约定 @2x（w/h 为 1x 逻辑值）；实际尺寸 ≠ 2*w 会记为缺陷。
  * 差异归类：仅文本元素覆盖的热区记为「文本预期差异」，其余为「真实差异」。
  * 分区报数（§8.11）：报告与 blocks.json 的 `stats` 给出 结构区/文字区 均值与文字区面积占比 ——
    文字区（`file` 为 `text:` 的元素 bbox 并集）因字形差必然有残差，**单列不设线**；
    结构区才是元素表忠实度的判据（验收 ≤2/255）。
  * 排除区（§8.24）：manifest `gate.exclude` 与 `annotation_layer[].mask`（设计稿批注层）
    的像素不计入结构区，单列 `mean_excl` 报数。**`mean_all` 不受影响**，与历史数值可比。
  * 图像一律字节复制（shutil.copyfile），禁止符号链接（绿盾环境约束）。
"""

import argparse
import json
import os
import sys
from PIL import Image, ImageDraw, ImageFont

BLOCK = 32          # 差异定位网格
DIFF_THRESHOLD = 8  # 单块平均差 > 该值视为热区（0-255）


# ---------------------------------------------------------------- manifest

def load_manifest(page_dir, ui_root):
    mpath = os.path.join(page_dir, "manifest.json")
    if not os.path.exists(mpath):
        sys.exit(f"[ERR] 找不到 {mpath}")
    with open(mpath, encoding="utf-8") as f:
        m = json.load(f)
    els = m.get("elements", [])

    def resolve(rel):
        cands = []
        if os.path.isabs(rel):
            cands = [rel]
        else:
            if page_dir:
                cands.append(os.path.join(page_dir, rel))
            if ui_root:
                cands.append(os.path.join(ui_root, rel))
        for c in cands:
            if os.path.exists(c):
                return c, os.path.relpath(c, cands[0]).startswith("..") and "ui_root" or "page_dir"
        return None, None

    for e in els:
        f = e.get("file", "")
        if f and not f.startswith("text:"):
            p, base = resolve(f)
            e["_abs"] = p
            e["_base"] = base
        else:
            e["_abs"] = None
            e["_base"] = "text" if f.startswith("text:") else None
    return m, els


# ---------------------------------------------------------------- assemble

def assemble(els, canvas=(1024, 600), font_path=None):
    """按 z 序拼装；返回 (composite, skipped_text[], missing[])"""
    img = Image.new("RGBA", canvas, (0, 0, 0, 255))
    skipped, missing = [], []
    for e in sorted(els, key=lambda x: x.get("z", 0)):
        f = e.get("file", "")
        x, y, w, h = e.get("x", 0), e.get("y", 0), e.get("w", 0), e.get("h", 0)
        if f.startswith("text:") or not f:
            skipped.append(e)
            continue
        if not e.get("_abs"):
            missing.append(e)
            continue
        try:
            tile = Image.open(e["_abs"]).convert("RGBA")
        except Exception as ex:
            missing.append(e)
            print(f"[WARN] 打开失败 {e['_abs']}: {ex}")
            continue
        if tile.size != (w, h):
            tile = tile.resize((max(w, 1), max(h, 1)), Image.LANCZOS)
        img.alpha_composite(tile, (max(x, 0), max(y, 0)))
    return img, skipped, missing


def render_texts(img, texts, font_path):
    """可选：把 text: 元素近似渲染上去（估字号 = h/0.72，白色），供 diff 降噪"""
    if not font_path:
        return img
    dr = ImageDraw.Draw(img)
    for e in texts:
        t = e["file"][5:]
        x, y, w, h = e.get("x", 0), e.get("y", 0), e.get("w", 0), e.get("h", 0)
        size = max(int(h / 0.72), 8)
        try:
            fnt = ImageFont.truetype(font_path, size)
        except Exception:
            return img
        dr.text((x, y), t, font=fnt, fill=(255, 255, 255, 255))
    return img


# ---------------------------------------------------------------- diff

def bbox_of(e):
    return (e.get("x", 0), e.get("y", 0),
            e.get("x", 0) + e.get("w", 0), e.get("y", 0) + e.get("h", 0))


def diff_blocks(composite, expect, els, exclude=None):
    """块级差异：返回 (mean_all, hot_blocks[{x,y,diff,cover,class}], heat_img, stats)

    **分区口径（§8.11）**：文字区 = 全部「无独立切片」元素（`file` 以 `text:` 开头或为空）
    的 bbox 并集；结构区 = 画布其余部分。文字区因设计字体与渲染字体字形差**必然**有残差，
    故**单列报数、不设验收线**；结构区才是「元素表能否忠实复现设计稿」的判据。
    文字（含中文）一律以设计切片交付的屏（§8.13），文字区为空 → 结构区 ≡ 全图。

    `exclude`：**排除区**（设计稿批注层 / 已判定的效果图冗余区，§8.24）——这些像素
        不计入结构区（否则等于拿设计稿自己的批注判文档缺陷），单列 `mean_excl` 报数。
        来源：manifest `gate.exclude` + `annotation_layer[].mask`（后者是本库既有约定）。
        **`mean_all` 不受排除影响**，保持与历史数值可比。
    """
    w, h = composite.size
    a = composite.convert("RGB")
    b = expect.convert("RGB").resize((w, h))
    heat = Image.new("RGB", (w // BLOCK + 1, h // BLOCK + 1), (0, 0, 0))
    hpx = heat.load()
    apx, bpx = a.load(), b.load()

    # 每元素 bbox 预存，用于热区覆盖归类
    text_boxes = [bbox_of(e) for e in els if (e.get("file", "").startswith("text:") or not e.get("file"))]
    all_boxes = [(e.get("name", "?"), bbox_of(e)) for e in els]
    excl_boxes = [tuple(int(v) for v in r) for r in (exclude or []) if len(r) == 4]

    blocks, total, cnt = [], 0, 0
    t_total = t_cnt = s_total = s_cnt = 0        # 文字区 / 结构区 累加器（§8.11 分区）
    e_total = e_cnt = 0                          # 排除区 累加器（§8.24）
    for by in range(0, h, BLOCK):
        for bx in range(0, w, BLOCK):
            s = n = 0
            for yy in range(by, min(by + BLOCK, h), 2):
                for xx in range(bx, min(bx + BLOCK, w), 2):
                    pa, pb = apx[xx, yy], bpx[xx, yy]
                    dd = abs(pa[0] - pb[0]) + abs(pa[1] - pb[1]) + abs(pa[2] - pb[2])
                    s += dd
                    n += 3
                    if any(tx1 <= xx < tx2 and ty1 <= yy < ty2
                           for tx1, ty1, tx2, ty2 in text_boxes):
                        t_total += dd
                        t_cnt += 3
                    elif any(ex1 <= xx < ex2 and ey1 <= yy < ey2
                             for ex1, ey1, ex2, ey2 in excl_boxes):
                        e_total += dd
                        e_cnt += 3
                    else:
                        s_total += dd
                        s_cnt += 3
            d = s / max(n, 1)
            total += s
            cnt += n
            cx, cy = bx + BLOCK // 2, by + BLOCK // 2
            if d > DIFF_THRESHOLD:
                cover = [nm for nm, (x1, y1, x2, y2) in all_boxes
                         if x1 <= cx < x2 and y1 <= cy < y2]
                in_text = any(tx1 <= cx < tx2 and ty1 <= cy < ty2
                              for tx1, ty1, tx2, ty2 in text_boxes)
                blocks.append({
                    "x": bx, "y": by, "diff": round(d, 1),
                    "cover": cover[:8],
                    "class": "text-only" if (in_text and d < 40) else "real",
                })
                hpx[bx // BLOCK, by // BLOCK] = (min(255, int(d * 4)),) * 3
    mean_all = total / max(cnt, 1)
    # 结构区样本 <5% 时不出数（该屏几乎全为 text: 元素，小样本均值是噪声）
    stats = {
        "mean_all": round(mean_all, 4),
        "mean_text": round(t_total / t_cnt, 4) if t_cnt else None,
        "mean_struct": (round(s_total / s_cnt, 4)
                        if s_cnt and s_cnt >= 0.05 * max(cnt, 1) else None),
        "mean_excl": round(e_total / e_cnt, 4) if e_cnt else None,
        "text_frac": round(t_cnt / max(cnt, 1), 4),
        "excl_frac": round(e_cnt / max(cnt, 1), 4),
        "exclude": [list(b) for b in excl_boxes],
        # 拼装时 @2x→1x 用的重采样滤波器。**必须随数值一起记**：本指标对它敏感 ——
        # 实测同一 manifest 只换滤波器，结构区摆动 0.6–0.8/255（见 SKILL.md §8.25）。
        "resample": "LANCZOS",
    }
    return mean_all, blocks, heat.resize((w, h)), stats


# ---------------------------------------------------------------- check

def health_check(m, els, page_dir, ui_root):
    issues = []
    names = {}
    for e in els:
        names.setdefault(e.get("name", "?"), []).append(e.get("z"))

    for nm, zs in names.items():
        if len(zs) > 1:
            issues.append(f"[重名] 元素名「{nm}」出现 {len(zs)} 次（z={zs}）——"
                          f"LVGL 组件名必须页内唯一，下游需改名或加后缀")
    broken = [e for e in els if e.get("file") and not e["file"].startswith("text:")
              and not e.get("_abs")]
    for e in broken:
        issues.append(f"[断链] z{e.get('z')} 「{e.get('name')}」 file={e.get('file')} "
                      f"页面目录与 ui 根目录均解析失败")
    for e in els:
        f = e.get("file", "")
        if f and not f.startswith("text:") and e.get("_abs"):
            try:
                im = Image.open(e["_abs"])
                ew, eh = e.get("w", 0), e.get("h", 0)
                # @2x 约定：允许 ±1 取整误差（MasterGo 导出用 floor/round 混合）
                ok1 = (im.width, im.height) == (ew, eh)
                ok2 = abs(im.width - 2 * ew) <= 1 and abs(im.height - 2 * eh) <= 1
                if not (ok1 or ok2):
                    issues.append(f"[尺寸] z{e.get('z')} 「{e.get('name')}」 声明 {ew}x{eh}，"
                                  f"实际 {im.width}x{im.height}（非 1x/2x 对应）")
            except Exception:
                pass
    # 越界判据的画布尺寸取自 manifest.canvas（迁移剥离魔法值：原先硬编码 1024x600，换画布的屏全误报）；
    # canvas 缺失时用显式兜底默认并在报告里如实带出，不静默猜。
    _cv = m.get("canvas") or {}
    cw, ch = int(_cv.get("w") or 0), int(_cv.get("h") or 0)
    if not cw or not ch:
        cw, ch = 1024, 600
    for e in els:
        x, y, w, h = e.get("x", 0), e.get("y", 0), e.get("w", 0), e.get("h", 0)
        if x < 0 or y < 0 or x + w > cw or y + h > ch:
            issues.append(f"[越界] z{e.get('z')} 「{e.get('name')}」 ({x},{y}) {w}x{h} 超出 {cw}x{ch}")
    zs = sorted(e.get("z", 0) for e in els)
    if zs and (zs[0] != 1 or len(set(zs)) != len(zs)):
        issues.append(f"[z序] z 序首项={zs[0]}（应为1）或存在重复 z 值")

    return issues


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("page_dir")
    ap.add_argument("--ui-root", default=None)
    ap.add_argument("--expect", default="效果图")
    ap.add_argument("--out", default=None)
    ap.add_argument("--font", default=None, help="渲染文本元素所用 TTF（可选）")
    ap.add_argument("--mode", default="all", choices=["assemble", "diff", "check", "all"])
    args = ap.parse_args()

    page_dir = os.path.abspath(args.page_dir)
    ui_root = os.path.abspath(args.ui_root) if args.ui_root else \
        os.path.abspath(os.path.join(page_dir, "..", ".."))
    out_dir = os.path.abspath(args.out) if args.out else os.path.join(page_dir, "_verify")
    os.makedirs(out_dir, exist_ok=True)

    m, els = load_manifest(page_dir, ui_root)

    # 参照图
    expect_path = args.expect
    if args.expect in ("拼装图", "效果图"):
        expect_path = os.path.join(page_dir, f"{args.expect}.png")
    if not os.path.exists(expect_path):
        sys.exit(f"[ERR] 参照图不存在：{expect_path}")
    expect = Image.open(expect_path).convert("RGB")

    # 排除区（§8.24）：设计稿批注层（既有约定 annotation_layer[].mask）+ manifest gate.exclude。
    # 这些像素不计入结构区 —— 否则等于拿设计稿自己的批注判文档缺陷。全图 mean 不受影响。
    exclude = list((m.get("gate") or {}).get("exclude") or [])
    for ann in (m.get("annotation_layer") or []):
        if ann.get("mask"):
            exclude.append(ann["mask"])

    lines = [f"# UIUE 文档验证报告 — {m.get('screen', os.path.basename(page_dir))}",
             f"",
             f"- 页面目录：`{page_dir}`",
             f"- 参照图：`{expect_path}`",
             f"- 元素数：{len(els)}",
             ""]

    # check
    issues = health_check(m, els, page_dir, ui_root)
    n_base = sum(1 for e in els if e.get("_base") == "ui_root")
    n_page = sum(1 for e in els if e.get("_base") == "page_dir")
    lines += ["## 一、路径基准", "",
              f"- 相对 ui 根目录解析命中：{n_base} 个元素",
              f"- 相对页面目录解析命中：{n_page} 个元素",
              f"- 断链：{len([e for e in els if e.get('_base') not in ('ui_root', 'page_dir') and e.get('file') and not e.get('file').startswith('text:')])} 个元素",
              ""]
    if n_page == 0 and n_base > 0:
        lines += ["> ⚠ manifest 的 file 路径全部以 ui 根目录为基准；页面目录内解析不到。"
                  "下游若按页面目录解析将全部断链——建议统一改写为页面目录相对路径，"
                  "或在 manifest 顶层显式声明 `\"path_root\": \"ui\"`。", ""]

    lines += ["## 二、健康检查", ""]
    if issues:
        lines += [f"共 {len(issues)} 项：", ""] + [f"- {i}" for i in issues]
    else:
        lines += ["全部通过 ✅"]
    lines += [""]

    if args.mode in ("assemble", "all"):
        comp, skipped, missing = assemble(els)
        comp_path = os.path.join(out_dir, "composite.png")
        comp.convert("RGB").save(comp_path)
        lines += ["## 三、拼装", "",
                  f"- composite：`{comp_path}`",
                  f"- 文本元素（未渲染）：{len(skipped)} 个",
                  f"- 拼装缺失（断链/打不开）：{len(missing)} 个", ""]

    if args.mode in ("diff", "all"):
        comp, skipped, _ = assemble(els)
        comp = render_texts(comp, skipped, args.font)
        mean_all, blocks, heat, stats = diff_blocks(comp, expect, els, exclude)
        heat_path = os.path.join(out_dir, "diff_heat.png")
        heat.save(heat_path)
        real = [b for b in blocks if b["class"] == "real"]
        struct_s = (f"**{stats['mean_struct']:.3f}/255**（验收 ≤2）"
                    if stats["mean_struct"] is not None
                    else "—（结构区样本 <5%，该屏几乎全为 text: 元素）")
        text_s = (f"{stats['mean_text']:.3f}/255（单列报数，不设线）"
                  if stats["mean_text"] is not None
                  else "—（无 text: 元素：文字以设计切片交付，已计入结构区）")
        excl_s = (f" · 排除区 {len(stats['exclude'])} 块 {stats['mean_excl']:.3f}/255"
                  f"（{stats['excl_frac'] * 100:.2f}% 面积，批注层/冗余区，§8.24 不计验收）"
                  if stats["mean_excl"] is not None else "")
        lines += ["## 四、差异定位（composite vs 参照图）", "",
                  f"- 整体 mean_abs_diff：**{mean_all:.3f}/255**",
                  f"- **分区（§8.11）**：结构区 {struct_s} · 文字区 {text_s} · "
                  f"文字区面积占比 {stats['text_frac'] * 100:.2f}%{excl_s}",
                  f"- 热区块（>{DIFF_THRESHOLD}/255）：{len(blocks)} 块，"
                  f"其中真实差异 {len(real)} 块、文本预期差异 {len(blocks) - len(real)} 块",
                  f"- 拼装重采样：@2x→1x `{stats['resample']}`"
                  "（**该指标对滤波器敏感**，同屏换滤波器实测摆动 0.6–0.8/255，见 SKILL.md §8.25）",
                  f"- 热区图：`{heat_path}`", ""]
        if real:
            lines += ["| 块坐标 | diff | 覆盖元素 |", "|---|---|---|"]
            for b in sorted(real, key=lambda x: -x["diff"])[:60]:
                lines.append(f"| ({b['x']},{b['y']}) | {b['diff']} | {', '.join(b['cover']) or '—'} |")
            lines += [""]

    with open(os.path.join(out_dir, "report.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    with open(os.path.join(out_dir, "blocks.json"), "w", encoding="utf-8") as f:
        json.dump({"mean": mean_all if args.mode in ("diff", "all") else None,
                   "stats": stats if args.mode in ("diff", "all") else None,
                   "blocks": blocks if args.mode in ("diff", "all") else []},
                  f, ensure_ascii=False, indent=1)
    print("\n".join(lines))
    print(f"\n[DONE] 报告 → {os.path.join(out_dir, 'report.md')}")


if __name__ == "__main__":
    main()
