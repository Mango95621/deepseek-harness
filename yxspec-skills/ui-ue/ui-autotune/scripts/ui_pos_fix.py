#!/usr/bin/env python3
"""ui_pos_fix.py — 修复补丁生成 + 门控应用（ui-autotune 引擎 第4步）

输入：spec.json + deviations.json + fix-map YAML → 输出 edit-list 补丁。
门控：默认 --dry-run 只出补丁（不碰文件）；--apply 才真正改文件（配合 loop 重编译重验证）。

fix-map 格式（fixmap.yaml）：
  elements:
    <element_id>:
      file: <相对工程根 .c 路径>
      macro: [<X宏>, <Y宏>]      # set_pos 坐标宏形式
    <element_id>:
      file: <路径>
      mode: align                  # lv_obj_align(..., LV_ALIGN_*, <x_off>, <y_off>) 形式
      pattern: "<regex，2 个捕获组 = (x_off, y_off)>"

修复算法：dx = 实际质心 - 期望质心；要移动到期望 → 新值 = 旧值 - dx（Y 轴同理 -dy）。
前提假设：坐标宏/align 偏移是元素位置的直接成因（loop 重验证兜底非收敛）。

用法：
  ui_pos_fix.py --spec spec.json --deviations deviations.json --fixmap fixmap.yaml --root <工程根>
  ui_pos_fix.py ... --apply --out patch.md      # 门控应用（改文件）
  ui_pos_fix.py ... --out patch.md              # dry-run 出补丁
"""
import argparse
import json
import os
import re
import sys

import yaml


# ---------- fix-map 加载 ----------

def load_fixmap(path):
    if not os.path.isfile(path):
        print(f"[fix] fix-map 不存在: {path}（跳过全部修复）", file=sys.stderr)
        return {}
    with open(path, encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    return data.get("elements", {}) or {}


# ---------- 单元素修复 ----------

def build_macro_edits(src, macro_name, delta, label):
    """#define NAME <val> → new = val - delta。返回 (old_line, new_line) 或 None。"""
    m = re.search(r"^#define\s+" + re.escape(macro_name) + r"\s+(-?\d+)\b.*$",
                  src, re.M)
    if not m:
        return None, f"macro {macro_name} 未找到或非数字"
    old_val = int(m.group(1))
    new_val = old_val - delta
    if new_val == old_val:
        return None, None  # 无需改动
    old_line = m.group(0).rstrip()
    new_line = re.sub(r"-?\d+\b", str(new_val), old_line, count=1)
    return (old_line, new_line), None


def build_align_edits(src, pattern, dx, dy, label):
    """regex 2 捕获组 (x_off, y_off) → 新值 = 旧值 - delta。"""
    rx = re.compile(pattern)
    hits = list(rx.finditer(src))
    if not hits:
        return None, f"align pattern 未匹配: {pattern}"
    if len(hits) > 1:
        return None, f"align pattern 匹配 {len(hits)} 处（需唯一）"
    m = hits[0]
    x_off, y_off = int(m.group(1)), int(m.group(2))
    nx, ny = x_off - dx, y_off - dy
    if nx == x_off and ny == y_off:
        return None, None
    old_line = m.group(0)
    new_line = re.sub(
        r"(-?\d+)\s*,\s*(-?\d+)",
        lambda mm: f"{nx}, {ny}",
        old_line, count=1)
    return (old_line, new_line), None


# ---------- main ----------

def main():
    ap = argparse.ArgumentParser(description="ui-autotune 修复补丁生成器")
    ap.add_argument("--spec", metavar="FILE", required=True)
    ap.add_argument("--deviations", metavar="FILE", required=True)
    ap.add_argument("--fixmap", metavar="FILE", required=True)
    ap.add_argument("--root", default=".", help="工程根（fix-map 相对路径基准）")
    ap.add_argument("--apply", action="store_true", help="门控：真正改文件（默认 dry-run）")
    ap.add_argument("--out", metavar="FILE", help="补丁 md 输出")
    args = ap.parse_args()

    with open(args.spec, encoding="utf-8") as f:
        spec = json.load(f)
    with open(args.deviations, encoding="utf-8") as f:
        dev = json.load(f)
    fixmap = load_fixmap(args.fixmap)

    edits = []          # [{file, line, old, new, element, dx, dy}]
    skipped = []
    for d in dev["deviations"]:
        if d["verdict"] != "SHIFTED":
            continue
        eid = d["id"]
        fx = fixmap.get(eid)
        if not fx:
            skipped.append(f"{eid}: fix-map 无该元素（跳过）")
            continue
        fpath = fx["file"]
        if fpath.startswith("/"):
            abspath = fpath
        else:
            abspath = os.path.normpath(os.path.join(args.root, fpath))
        if not os.path.isfile(abspath):
            skipped.append(f"{eid}: 文件不存在 {abspath}")
            continue
        with open(abspath, encoding="utf-8") as f:
            src = f.read()

        dx = int(round(d["dx"] or 0))
        dy = int(round(d["dy"] or 0))
        if "macro" in fx:
            names = fx["macro"]
            deltas = [dx, dy]
            for axis, (name, delta) in enumerate(zip(names, deltas)):
                if delta == 0:
                    continue
                edit, err = build_macro_edits(src, name, delta, eid)
                if edit is None:
                    if err:
                        skipped.append(f"{eid}: {err}")
                    continue
                old_line, new_line = edit
                edits.append({"file": abspath, "element": eid,
                              "old": old_line, "new": new_line, "dx": dx, "dy": dy})
        elif fx.get("mode") == "align":
            edit, err = build_align_edits(src, fx["pattern"], dx, dy, eid)
            if edit is None:
                if err:
                    skipped.append(f"{eid}: {err}")
                continue
            old_line, new_line = edit
            edits.append({"file": abspath, "element": eid,
                          "old": old_line, "new": new_line, "dx": dx, "dy": dy})
        else:
            skipped.append(f"{eid}: fix-map 需含 macro 或 mode:align")

    # ---- 补丁 md ----
    lines = ["# ui-autotune 修复补丁（--apply 才生效）", ""]
    if edits:
        for e in edits:
            rel = os.path.relpath(e["file"], args.root)
            lines.append(f"## {e['element']} ({rel})  dx={e['dx']:+.0f} dy={e['dy']:+.0f}")
            lines.append(f"- 旧: `{e['old']}`")
            lines.append(f"- 新: `{e['new']}`")
            lines.append("")
    else:
        lines.append("（无 SHIFTED 且 fix-map 有对应项的编辑）")
    if skipped:
        lines.append("## 跳过")
        for s in skipped:
            lines.append(f"- {s}")
    lines.append("")
    patch = "\n".join(lines)

    # ---- 应用或 dry-run ----
    if args.apply and edits:
        # 按文件分组，一次读改写
        by_file = {}
        for e in edits:
            by_file.setdefault(e["file"], []).append(e)
        for fpath, elist in by_file.items():
            with open(fpath, encoding="utf-8") as f:
                src = f.read()
            for e in elist:
                if e["old"] not in src:
                    print(f"[fix] 警告: 未找到旧行（可能已被改） {e['element']}", file=sys.stderr)
                    continue
                src = src.replace(e["old"], e["new"], 1)
            with open(fpath, "w", encoding="utf-8") as f:
                f.write(src)
            print(f"[fix] applied {len(elist)} 处 → {os.path.relpath(fpath, args.root)}")
    elif edits:
        print(f"[fix] dry-run：{len(edits)} 处编辑待应用（加 --apply 生效）")

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(patch)
        print(f"补丁已写 {args.out}")
    else:
        print(patch)

    print(f"RESULT edits={len(edits)} skipped={len(skipped)}", file=sys.stderr)


if __name__ == "__main__":
    main()
