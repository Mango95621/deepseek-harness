#!/usr/bin/env python3
"""ui_pos_spec.py — UI 位置规格生成器（ui-autotune 引擎 第1步）

把 UE 界面位置笔记（positions/UE_*.md 表格）或手写 JSON 归一化为位置规格 spec.json。
可选 --scan-code：从 .c 坐标宏提取 fix-map 候选（输出候选供确认，不自动应用）。

用法：
  ui_pos_spec.py --positions-md UE_PASSWORD.md --out spec.json     # UE md 表 → spec
  ui_pos_spec.py --json in.json --out spec.json                    # 校验/规范化手写 spec
  ui_pos_spec.py --scan-code <file.c> --out fixmap.candidates.yaml # 从坐标宏提议 fix-map
  ui_pos_spec.py --validate spec.json                              # 仅校验

位置规格 schema（ui-autotune/spec@1）：
  {
    "schema": "ui-autotune/spec@1",
    "project": "<项目>", "screen": "<屏>",
    "geometry": {"w": 1024, "h": 600},
    "render": {"adapter_key": "<适配器屏 key>"},
    "fixmap": "<fix-map 相对路径，可选>",
    "elements": [
      {"id": "<元素id>", "label": "<中文名>", "kind": "text|image",
       "expected": {"x":..,"y":..,"w":..,"h":..},
       "detect": {"method":"bright_region|color_mask","window":..,"thresh":..,"rgb":[..],"tol":..},
       "optional": false}
    ]
  }
"""
import argparse
import json
import os
import re
import sys

SCHEMA = "ui-autotune/spec@1"

# ---------- positions md 解析 ----------

# 表格行：| 子控件 | 资源ID | 绝对(x,y) | 尺寸 |
ROW_RE = re.compile(r"^\s*\|(.+)\|\s*$")
POS_RE = re.compile(r"\((-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)\)")
SIZE_RE = re.compile(r"(\d+)\s*[x×X]\s*(\d+)")


def slug(s):
    """ASCII 化：去非 [A-Za-z0-9_] 字符；全中文则退回 el{n}。"""
    out = re.sub(r"[^A-Za-z0-9_]+", "_", s).strip("_").lower()
    if not out:
        return None
    # 纯数字/太短退 el 形式
    if len(out) < 2 or out.isdigit():
        return None
    return out


def parse_positions_md(path):
    """解析 UE positions md → elements 列表（尽力而为：解析不了的行跳过并打印警告）。"""
    if not os.path.isfile(path):
        raise SystemExit(f"positions-md 不存在: {path}")
    elements = []
    with open(path, encoding="utf-8") as f:
        lines = f.readlines()

    # 从头部注释抓屏幕尺寸
    w = h = None
    for line in lines[:20]:
        m = re.search(r"(\d+)\s*[x×X]\s*(\d+)", line)
        if m:
            w, h = int(m.group(1)), int(m.group(2))
            break

    for ln, line in enumerate(lines, 1):
        if not ROW_RE.match(line):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        # 表头 / 分隔行
        if len(cells) < 4 or cells[0].startswith("子控件") or cells[0].startswith("---"):
            continue
        name = cells[0]
        resid = cells[1] if len(cells) > 1 else ""
        posm = POS_RE.search(cells[2]) if len(cells) > 2 else None
        sizem = SIZE_RE.search(cells[3]) if len(cells) > 3 else None
        if not posm:
            print(f"  [skip] L{ln}: 无坐标 {line.strip()}", file=sys.stderr)
            continue
        ex = round(float(posm.group(1)))
        ey = round(float(posm.group(2)))
        ew = int(sizem.group(1)) if sizem else 60
        eh = int(sizem.group(2)) if sizem else 30
        kind = "image" if re.search(r"\.(png|jpe?g)", name + resid, re.I) else "text"
        elemid = slug(name) or slug(resid) or f"el{ln}"
        elements.append({
            "id": elemid, "label": name, "kind": kind,
            "expected": {"x": ex, "y": ey, "w": ew, "h": eh},
            "detect": {"method": "bright_region", "window": 40, "thresh": 150},
            "optional": False,
        })
    return elements, w, h


# ---------- spec 规范化 ----------

def normalize_spec(raw, geometry_default=None):
    """校验并补默认值。"""
    if not isinstance(raw, dict) or "elements" not in raw:
        raise SystemExit("spec 必须是含 elements 数组的 JSON 对象")
    if "geometry" not in raw:
        raw["geometry"] = geometry_default or {"w": 1024, "h": 600}
    for el in raw["elements"]:
        exp = el.setdefault("expected", {})
        exp.setdefault("w", 40)
        exp.setdefault("h", 30)
        det = el.setdefault("detect", {})
        det.setdefault("method", "bright_region")
        det.setdefault("window", 40)
        if det["method"] == "bright_region":
            det.setdefault("thresh", 150)
        elif det["method"] == "color_mask":
            det.setdefault("rgb", [255, 255, 255])
            det.setdefault("tol", 40)
        el.setdefault("optional", False)
        el.setdefault("label", el["id"])
        el.setdefault("kind", "text")
        el.setdefault("anchor", "top-left")   # 比较锚点：top-left=框左上角 / center=框质心
    raw["schema"] = SCHEMA
    return raw


# ---------- --scan-code：坐标宏提取（fix-map 候选） ----------

MACRO_RE = re.compile(r"^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+(-?\d+)", re.M)


def scan_code_macros(path):
    """提取 #define Xxx_X n / Xxx_Y n 对 → 候选 fix-map。"""
    with open(path, encoding="utf-8") as f:
        src = f.read()
    found = []
    for m in MACRO_RE.finditer(src):
        found.append((m.group(1), int(m.group(2)),
                      src.count("\n", 0, m.start()) + 1))
    # 按共享前缀分组 X/Y 对
    pairs = {}
    for name, val, lineno in found:
        for axis in ("_X", "_Y"):
            if name.endswith(axis):
                prefix = name[: -len(axis)]
                pairs.setdefault(prefix, {})[axis] = (name, val, lineno)
                break
    lines = ["# ui-autotune fix-map 候选（--scan-code 提取，供确认后整理进 fixmap.yaml）", ""]
    for prefix in sorted(pairs):
        p = pairs[prefix]
        if "_X" in p and "_Y" in p:
            xname, xval, xln = p["_X"]
            yname, yval, yln = p["_Y"]
            lines.append(f"# {prefix}: {xname}={xval} (L{xln}) / {yname}={yval} (L{yln})")
        else:
            for axis in ("_X", "_Y"):
                if axis in p:
                    n, v, ln = p[axis]
                    lines.append(f"# {prefix}{axis}: {n}={v} (L{ln})")
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description="ui-autotune 位置规格生成器")
    ap.add_argument("--positions-md", metavar="FILE", help="UE positions md 表格")
    ap.add_argument("--json", metavar="FILE", help="手写 spec JSON（校验/规范化）")
    ap.add_argument("--scan-code", metavar="FILE", help="从 .c 提取坐标宏 → fix-map 候选")
    ap.add_argument("--out", metavar="FILE", help="输出路径（缺省 stdout）")
    ap.add_argument("--validate", metavar="FILE", help="仅校验 spec")
    args = ap.parse_args()

    if args.validate:
        with open(args.validate, encoding="utf-8") as f:
            raw = json.load(f)
        normalize_spec(raw)
        print(f"OK: {args.validate} 合法 (schema={SCHEMA}, elements={len(raw['elements'])})")
        return

    if args.scan_code:
        text = scan_code_macros(args.scan_code)
        if args.out:
            with open(args.out, "w", encoding="utf-8") as f:
                f.write(text)
            print(f"fix-map 候选已写 {args.out}（{text.count(chr(10))} 行）")
        else:
            sys.stdout.write(text)
        return

    if args.positions_md:
        elements, w, h = parse_positions_md(args.positions_md)
        screen = os.path.splitext(os.path.basename(args.positions_md))[0]
        spec = {
            "schema": SCHEMA, "project": "", "screen": screen,
            "geometry": {"w": w or 1024, "h": h or 600},
            "render": {"adapter_key": screen}, "elements": elements,
        }
    elif args.json:
        with open(args.json, encoding="utf-8") as f:
            raw = json.load(f)
        spec = normalize_spec(raw)
    else:
        ap.error("需提供 --positions-md 或 --json 或 --scan-code 或 --validate")

    if args.positions_md:
        spec = normalize_spec(spec)
    out = json.dumps(spec, ensure_ascii=False, indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(out + "\n")
        print(f"spec 已写 {args.out}（elements={len(spec['elements'])}）")
    else:
        print(out)


if __name__ == "__main__":
    main()
