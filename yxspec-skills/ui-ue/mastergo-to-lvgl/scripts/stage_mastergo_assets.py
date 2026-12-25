#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MasterGo 切图暂存：@2x → 1x 缩放（走官方 resize-image.py）+ 像素哈希去重 + 导入清单。

用法:
  python stage_mastergo_assets.py --src <含 manifest.json 的切图目录> \
      --out <暂存输出目录> [--name-map names.json] [--resize-script resize-image.py]

输出:
  <out>/import_list.json  每层 {z,name,asset,path,w,h,dup_of}
  <out>/<asset>.png       1x 唯一素材（重复层不再单独出图）
stdout 末行输出 JSON 摘要。
"""
import argparse, hashlib, json, os, subprocess, sys, re, tempfile

# 已知页面语义命名表（z -> 资产名）；未知层回退为 zNN_<ascii安全名>
DEFAULT_NAMES = {
    1: "bg_red_glow", 2: "bg_main_mask", 3: "icon_phone", 4: "icon_bt",
    5: "signal_bar_4", 6: "signal_bar_3", 7: "signal_bar_2", 8: "signal_bar_1",
    9: "net_4g", 10: "wifi_dot", 11: "wifi_arc3", 12: "wifi_arc2", 13: "wifi_arc1",
    14: "ind_turn_left", 15: "ind_low_beam", 16: "ind_turn_right",
    17: "text_clock_2030", 18: "seat_heat_lv3",
    19: "seat_heat_base1", 20: "seat_heat_base2", 21: "seat_heat_base3",
    22: "seat_heat_line1", 23: "seat_heat_line2", 24: "seat_heat_line3",
    25: "icon_gps", 26: "bottom_frame_left", 27: "bottom_frame_right",
    28: "battery_track", 29: "battery_fill", 30: "text_range_000",
    31: "unit_km_range", 32: "text_soc_100", 33: "unit_percent",
    34: "title_trip", 35: "text_trip_val", 36: "unit_km_trip",
    37: "title_odo", 38: "unit_km_odo", 39: "text_odo_val",
    40: "handlebar_left", 41: "handlebar_right", 42: "unit_kw",
    43: "text_pwr_50", 44: "text_kw_3_2", 45: "unit_pct_pwr",
    46: "gauge_ring", 47: "gear_p",
}
# Designer 安装目录候选（跨平台：WSL 的 /mnt/<盘>/... 与 Windows 原生盘符并存）
_DESIGNER_ROOTS = (
    [f"/mnt/{d}/{sub}" for d in "fedgc"
     for sub in ("lvgl_designer", "lvgl_ui_designer")]
    + [r"C:\lvgl_designer", r"D:\lvgl_designer", r"E:\lvgl_designer", r"F:\lvgl_designer"]
)


def find_resize_script(explicit=None):
    """定位官方 resize-image.py。

    优先级：显式参数 → 环境变量 LVGL_RESIZE_SCRIPT → Claude Code skill 目录
    → ZCode skill 目录 → Designer 安装包内 ai-skill 目录（含 LVGL_DESIGNER_HOME 指定）。
    入库前必须用它缩放：MCP 层会校验尺寸精确匹配，自研缩放易产生差一像素的
    IMAGE_SIZE_MISMATCH。
    """
    rel = os.path.join("scripts", "resize-image.py")
    cands = []
    if explicit:
        cands.append(explicit)
    if os.environ.get("LVGL_RESIZE_SCRIPT"):
        cands.append(os.environ["LVGL_RESIZE_SCRIPT"])
    cands.append(os.path.expanduser(f"~/.claude/skills/beken-lvgl-ui-designer/{rel}"))
    cands.append(os.path.expanduser(f"~/.zcode/skills/beken-lvgl-ui-designer/{rel}"))
    homes = [os.environ["LVGL_DESIGNER_HOME"]] if os.environ.get("LVGL_DESIGNER_HOME") else []
    for root in homes + _DESIGNER_ROOTS:
        if not os.path.isdir(root):
            continue
        for name in sorted(os.listdir(root)):          # 形如 lvgl_ui_designer_2.0.5
            cands.append(os.path.join(root, name, "resources", "ai-skill",
                                      "beken-lvgl-ui-designer", rel))
    for c in cands:
        if c and os.path.isfile(c):
            return c
    raise SystemExit(
        "找不到官方 resize-image.py。请任选一种方式指定：\n"
        "  1) --resize-script <路径>\n"
        "  2) 环境变量 LVGL_RESIZE_SCRIPT=<路径>\n"
        "  3) 把 Designer 安装包的 resources/ai-skill/beken-lvgl-ui-designer\n"
        "     复制到 ~/.claude/skills/（见 SKILL.md §2.3）\n"
        "  4) 设 LVGL_DESIGNER_HOME 指向 Designer 安装目录\n"
        f"已尝试: {cands}")


FALLBACK_TRANS = [
    ("蒙版", "mask"), ("椭圆形", "ellipse"), ("路径", "path"), ("直线", "line"),
    ("组", "group"), ("矩形", "rect"), ("左", "left"), ("右", "right"),
    ("上", "top"), ("下", "bottom"), ("中", "mid"), ("图", "img"), ("标", "icon"),
]


def ascii_name(raw: str) -> str:
    """原始名 → C 安全素材名。"""
    s = raw
    for cn, en in FALLBACK_TRANS:
        s = s.replace(cn, en)
    s = re.sub(r"[^A-Za-z0-9_]", "_", s).strip("_").lower()
    return s or "img"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="含 manifest.json 的切图目录")
    ap.add_argument("--out", required=True, help="暂存输出目录")
    ap.add_argument("--name-map", help="可选 JSON: {\"z\": \"asset_name\"} 覆盖命名")
    ap.add_argument("--resize-script", default=None,
                    help="官方 resize-image.py 路径；默认按 find_resize_script() 自动探测")
    args = ap.parse_args()
    args.resize_script = find_resize_script(args.resize_script)

    from PIL import Image  # noqa: 延迟导入，缺 Pillow 时给出清晰报错

    manifest_path = os.path.join(args.src, "manifest.json")
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
    name_map = {}
    if args.name_map:
        with open(args.name_map, encoding="utf-8") as f:
            name_map = {int(k): v for k, v in json.load(f).items()}

    os.makedirs(args.out, exist_ok=True)
    used, results, seen_hash = set(), [], {}
    for el in sorted(manifest["elements"], key=lambda e: e["z"]):
        z = el["z"]
        name = name_map.get(z) or DEFAULT_NAMES.get(z) \
            or ascii_name(f"z{z:02d}_" + os.path.splitext(os.path.basename(el["file"]))[0])
        base, i = name, 2
        while name in used:
            name = f"{base}_{i}"
            i += 1
        used.add(name)

        src = os.path.join(args.src, el["file"])
        out = os.path.join(args.out, f"{name}.png")
        w, h = int(el["w"]), int(el["h"])
        if not (os.path.exists(out) and Image.open(out).size == (w, h)):
            cmd = [sys.executable, args.resize_script, "--input-path", src,
                   "--width", str(w), "--height", str(h), "--output-path", out]
            proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
            try:
                payload = json.loads(proc.stdout.strip().splitlines()[-1])
            except Exception:
                print(json.dumps({"error": "resize 脚本输出无法解析", "z": z,
                                  "stderr": proc.stderr[-400:]}, ensure_ascii=False))
                sys.exit(1)
            if not payload.get("ok"):
                print(json.dumps({"error": "resize 失败", "z": z, "detail": payload},
                                 ensure_ascii=False))
                sys.exit(1)

        # 像素级哈希去重（与文件名/压缩元数据无关）
        im = Image.open(out).convert("RGBA")
        digest = hashlib.md5(im.tobytes()).hexdigest()
        dup_of = seen_hash.get(digest)
        if dup_of is None:
            seen_hash[digest] = name
        results.append({"z": z, "name": name, "asset": f"{name}.png",
                        "path": out, "w": w, "h": h, "dup_of": dup_of})

    with open(os.path.join(args.out, "import_list.json"), "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=1)
    uniq = [r for r in results if not r["dup_of"]]
    dups = [(r["z"], r["name"], r["dup_of"]) for r in results if r["dup_of"]]
    print(json.dumps({"total": len(results), "unique": len(uniq),
                      "dedup": dups,
                      "assets": [r["name"] for r in uniq]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
