#!/usr/bin/env python3
"""postfix_semantic_names.py — 近似入库后的语义名后置处理(可重放)。

1) 中文名 ASCII 化(如 qt_矩形 → qt_ac_rect_pop);
2) 收音机状态图 _vN → _on/_off(FM 态屏(00-04..09)版本=on,AM 态屏(00-10..12)版本=off)。
每次全域重入库后执行;同时同步各域映射表与全局 ingest-manifest。
"""
import glob
import json
import os
import shutil

IMG = os.environ.get("UIUE_IMG_DIR", "project/inputs/parsed_ui_ue/ui/images")
MANIFEST = os.environ.get("UIUE_MANIFEST", "project/inputs/parsed_ui_ue/ui/ingest-manifest.json")
MAPDIR = "project/runtime/uiue-parse/lvgl-pro"

RENAMES = [
    ("qt_矩形", "qt_ac_rect_pop"),
    ("qt_radio_FM_btn", "qt_radio_FM_btn_on"),
    ("qt_radio_FM_btn_v2", "qt_radio_FM_btn_off"),
    ("qt_radio_AM_btn", "qt_radio_AM_btn_off"),
    ("qt_radio_AM_btn_v2", "qt_radio_AM_btn_on"),
    ("qt_radio_btn_collect", "qt_radio_btn_collect_on"),
    ("qt_radio_btn_collect_v2", "qt_radio_btn_collect_off"),
]

for old, new in RENAMES:
    src = os.path.join(IMG, old + ".png")
    dst = os.path.join(IMG, new + ".png")
    if os.path.exists(src) and not os.path.exists(dst):
        shutil.move(src, dst)
        print("改名:", old, "->", new)

# 映射表与 manifest 同步
for mf in glob.glob(os.path.join(MAPDIR, "*_map.json")):
    d = json.load(open(mf, encoding="utf-8"))
    changed = False
    for k, v in d["mapping"].items():
        for old, new in RENAMES:
            if v == old:
                d["mapping"][k] = new
                changed = True
    for k, v in list(d["clusters"].items()):
        base = os.path.basename(v)[:-4]
        for old, new in RENAMES:
            if base == old:
                d["clusters"][k] = v.replace(old + ".png", new + ".png")
                changed = True
    if changed:
        json.dump(d, open(mf, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        print("映射表同步:", os.path.basename(mf))

if os.path.exists(MANIFEST):
    m = json.load(open(MANIFEST, encoding="utf-8"))
    for old, new in RENAMES:
        if old in m and new not in m:
            m[new] = m[old]
            m[new]["kept"] = new
    json.dump(m, open(MANIFEST, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("done")
