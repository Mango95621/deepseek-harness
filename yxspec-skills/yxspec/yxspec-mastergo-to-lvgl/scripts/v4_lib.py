#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v4_lib.py —— 00 域菜单族/ D 档屏 的 manifest v4 重建（配置驱动）

每屏处理链：
  1. 读 v3 清单（真实 MasterGo 节点几何 + 语义名）
  2. 剔除混入元素（drop_z）
  3. 采纳定位器给出的坐标修正（fix_z）
  4. 补齐「排除全屏底图后的覆盖缺口」（自动 blob → decor_* 元素）
  5. 补齐人工指定的漏元素（add）
  6. 语义重命名 + 页内唯一化（rename_z + 自动后缀）
  7. 逐元素自本屏效果图裁切（亮度→alpha）→ assets/zNNN_<语义>.png   [页内自包含]
  8. 挂 base / dyn 锚点；z 连续重排；path_root=page
  9. 备份 v3 → manifest.v3.bak；写回 manifest.json v4
"""
import json, os, re, shutil, sys
import numpy as np
from PIL import Image

UI = os.environ.get("MG_PARSE_UI_DIR", "")  # 作业树 ui-v4/<域> 目录经 env 提供（由 run.py --ui-dir 注入），基线不内置机器路径
if not UI:
    raise SystemExit("v4_lib: 环境变量 MG_PARSE_UI_DIR 未设置（ui-v4 作业树的 <域> 目录）")
LUM_BG, MIN_BLOB = 45, 60

BASE_MAP = [
    ("icon_gps|ico_gps", "status/status_gps.png"),
    ("icon_phone|ico_phone", "status/status_phone.png"),
    ("icon_bt|ico_bt", "status/status_bt_on.png"),
    ("icon_5g|4g|icon_signal|信号", "status/status_4g_0..4.png"),
    ("icon_wifi|wifi", "status/status_wifi_0..4.png"),
    ("icon_left|turn_left|左转", "status/turn_left.png"),
    ("icon_right|turn_right|右转", "status/turn_right.png"),
    ("icon_light|近光", "status/headlights_near.png"),
    ("autolight|自动灯", "status/headlights_auto.png"),
    ("icon_abs|abs", "status/abs.png"),
    ("icon_tc|\\btc\\b", "status/tcs.png"),
    ("icon_ready|ready", "status/ready.png"),
    ("icon_tire|胎压|tire", "bg/tire_pressure.png + 各轮胎 label"),
    ("seat heat|hot_cushion|座椅", "status/hot_cushion_1..5.png"),
    ("handleheat|手把", "status/handlebar_1..5.png"),
    ("icon_seatbox|中箱", "status/middle_box.png"),
    ("positionlight|示廓", "status/position_light.png"),
    ("far light|远光", "status/headlights_far.png"),
    ("fault|故障", "status/fault_alarm.png"),
    ("side stand|边撑", "status/side_support.png"),
    ("cruise|定速", "status/cruise_control.png"),
    ("icon_record|dvr|记录仪", "status/dvr_light.png"),
    ("驾驶模式|driving_mode|NORMAL", "status/driving_mode_{mode}.png"),
    ("档位|gear", "status/gear_p.png / gear_p.c（D 挡换 gear_d）"),
    ("dial_ring|椭圆形|circle|表盘环", "bg/bg_gear_{mode}.png(400x400@312,100)"),
    ("dial_bar|编组 4备份|menu_panel", "home/left_bg_{mode}.png + motor_power_* / battery_life_*"),
    ("矩形 1298|battery_bar_bg|电量条底", "home/battery_bar_bg_{mode}.png"),
    ("矩形 1299|battery_bar_fill|电量条填充", "home/battery_bar_{left,middle,right}_{mode}.png"),
    ("1194|island_music|island_warn|小心|碰撞|veh", "dynamic_island/*.png (mn_dynamic_island.c)"),
    ("微信图片|vehicle|车图", "home/vehicle_*.png（车身示意）"),
    ("charge|充电", "home/rechargeable_light.png"),
    ("lowelectricity|低电量", "home/low_battery.png"),
    ("20_30|20:30|时间", "digitalclock / label HS30"),
    ("Trip|ODO|km|000|行驶时间|单次里程|平均速度", "cmn_bottom_status_bar.c / menu_management label"),
    ("3\\.2|50|KW|PWR|%|110|km/h", "label HS40/HS28（读数/数值）"),
]
DYN_MAP = [
    ("icon_|ico_|灯|指示", "状态点亮：条件满足显示"),
    ("trip|odo|000|3\\.2|50|110|km|读数|里程|速度|时间", "动态：数值刷新"),
    ("电量|battery|fill|soc", "动态：随 SOC 伸缩/变色（≤20% 红，≤10% 闪烁）"),
    ("dial_ring|椭圆形|表盘", "静态；实机入场旋转一次（lv_arc_gear）"),
    ("island|小心|碰撞|音乐|来电", "动态：浮层按条件出现/消失"),
    ("P|档", "动态：挡位相关"),
]


def base_of(n):
    for pat, b in BASE_MAP:
        if re.search(pat, n, re.I):
            return b
    return "—(待补)"


def dyn_of(n):
    for pat, d in DYN_MAP:
        if re.search(pat, n, re.I):
            return d
    return "静态装饰"


def blobs(mask, min_area=MIN_BLOB):
    h, w = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    out = []
    for y0, x0 in zip(*np.nonzero(mask)):
        if seen[y0, x0]:
            continue
        st = [(y0, x0)]; seen[y0, x0] = True; pts = []
        while st:
            y, x = st.pop(); pts.append((y, x))
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                ny, nx = y + dy, x + dx
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True; st.append((ny, nx))
        if len(pts) >= min_area:
            a = np.array(pts)
            out.append((len(pts), int(a[:, 1].min()), int(a[:, 0].min()),
                        int(a[:, 1].max()), int(a[:, 0].max())))
    out.sort(reverse=True)
    return out


def crop_rgba(eff, x, y, w, h, opaque=False):
    c = eff.crop((x, y, x + w, y + h)).convert("RGBA")
    if opaque:
        return c
    px = c.load()
    for xx in range(c.width):
        for yy in range(c.height):
            r, g, b, _ = px[xx, yy]
            lum = (r + g + b) // 3
            px[xx, yy] = (r, g, b, 0 if lum < LUM_BG else min(255, int((lum - LUM_BG) * 2.2)))
    return c


def build(screen, cfg):
    P = os.path.join(UI, screen)
    m = json.load(open(f"{P}/manifest.json", encoding="utf-8"))
    if m.get("path_root") == "page" or m.get("v4_note"):
        raise SystemExit(f"✗ {screen} 已是 v4（path_root=page/v4_note 存在）——拒绝二次变换。"
                         f"如需重做，先从 git 还原 v3 原文。")
    shutil.copyfile(f"{P}/manifest.json", f"{P}/manifest.v3.bak")
    eff = Image.open(f"{P}/效果图.png").convert("RGB")
    W, H = eff.size
    els = sorted(m["elements"], key=lambda e: float(e.get("z", 0)))

    keep = []
    dropped = []
    for e in els:
        z = e.get("z")
        key = str(z)
        if z in cfg.get("drop_z", []) or key in cfg.get("drop_z", []):
            dropped.append((z, e.get("name")))
            continue
        x, y, w, h = (int(e.get(k, 0)) for k in ("x", "y", "w", "h"))
        if w <= 0 or h <= 0:
            dropped.append((z, e.get("name")))
            continue
        dx, dy = cfg.get("fix_z", {}).get(z, (0, 0))
        e = dict(e); e["x"], e["y"] = x + dx, y + dy
        keep.append(e)

    # ── 覆盖缺口补全（排除全屏级元素）──────────────────────────
    lum = np.asarray(eff).astype(int).mean(axis=2)
    cover = np.zeros(lum.shape, dtype=bool)
    for e in keep:
        if int(e["w"]) >= W and int(e["h"]) >= H:   # 仅真·全屏层排除
            continue
        x0, y0 = max(0, int(e["x"])), max(0, int(e["y"]))
        x1, y1 = min(W, int(e["x"]) + int(e["w"])), min(H, int(e["y"]) + int(e["h"]))
        if x1 > x0 and y1 > y0:
            cover[y0:y1, x0:x1] = True
    gaps = blobs((lum >= LUM_BG) & ~cover)
    add = [dict(a) for a in cfg.get("add", [])]
    for i, (area, x0, y0, x1, y1) in enumerate(gaps, 1):
        add.append({"name": f"decor_gap{i}", "type": "DECOR", "x": x0, "y": y0,
                    "w": x1 - x0 + 1, "h": y1 - y0 + 1, "sem": f"装饰件（覆盖缺口补全，{area}px）"})

    # ── 合成新元素表 ────────────────────────────────────────
    out, used = [], {}
    ren = cfg.get("rename_z", {})
    for e in keep + add:
        z = e.get("z")
        nm = ren.get(z, e.get("name")) if z is not None else e.get("name")
        nm = cfg.get("rename_name", {}).get(str(e.get("name")), nm)
        nm = re.sub(r"[^0-9A-Za-z_一-鿿]", "_", str(nm))
        nm = re.sub(r"_+", "_", nm).strip("_") or "el"
        n = used.get(nm, 0) + 1
        used[nm] = n
        if n > 1:
            nm = f"{nm}_{n}"
        out.append({"name": nm, "x": int(e["x"]), "y": int(e["y"]),
                    "w": int(e["w"]), "h": int(e["h"]),
                    "sem": e.get("sem") or e.get("type", ""),
                    "orig": e.get("name"), "src_slice": e.get("file")})

    # ── 裁切素材 ───────────────────────────────────────────
    adir = f"{P}/assets"
    os.makedirs(adir, exist_ok=True)
    for f in os.listdir(adir):
        if f.endswith(".png"):
            os.remove(os.path.join(adir, f))
    base_done = False
    for i, e in enumerate(out, 1):
        e["z"] = i
        fn = f"z{i:03d}_{e['name']}"
        is_full = int(e["w"]) >= W and int(e["h"]) >= H
        # 画布底 = z 序中第一个真·全屏层（不透明）；其余全屏层走亮度→alpha，保留遮罩语义
        opaque = is_full and not base_done
        base_done = base_done or opaque
        crop_rgba(eff, e["x"], e["y"], e["w"], e["h"], opaque=opaque).save(f"{adir}/{fn}.png")
        e["type"] = "IMAGE"
        e["file"] = f"assets/{fn}.png"
        e["base"] = base_of(e["name"] + " " + str(e["orig"]))
        e["dyn"] = dyn_of(e["name"] + " " + str(e["orig"]))
        e["sem"] = ("整屏底图（不透明）" if opaque else
                    ("TEXT（原文本元素，验证页作贴图）" if str(e.get("src_slice", "")).startswith("text:") else e["sem"]))
        e.pop("orig", None)

    m["elements"] = out
    m["path_root"] = "page"
    m["exportScale"] = 1
    m["v4_note"] = ("v4：元素结构沿用 v3 真实 MasterGo 节点（名称/坐标/z），坐标经「切片模板匹配定位器」校准；"
                    "剔除混入元素；按「排除全屏底图的覆盖缺口」补全装饰件；素材逐元素自本屏效果图裁切（亮度→alpha），"
                    "页内自包含；base 列挂基线 rodata/代码锚点。"
                    "⚠ 素材源于效果图，拼装 diff 不构成独立验证（skill §8.11）；独立证据见 verify_note。")
    json.dump(m, open(f"{P}/manifest.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"{screen}: v3 {len(els)} → v4 {len(out)}（剔 {len(dropped)}，补 gap {len(gaps)} + 手工 {len(cfg.get('add', []))}）")
    if dropped:
        print("   剔除：" + "、".join(f"z{z}:{n}" for z, n in dropped))
    for area, x0, y0, x1, y1 in gaps:
        print(f"   补 gap ({x0},{y0}) {x1-x0+1}x{y1-y0+1} area={area}")


if __name__ == "__main__":
    print("本模块由 _tmp_build_all.py 调用，不单独运行")
