#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 UI<->UE 资源命名对照表 markdown（组件名/素材名/坐标/尺寸/语义 + 动态接口建议）。

用法:
  python gen_mapping_table.py --src <切图目录> --staging <stage 输出目录> \
      --page <页面名> --out <对照表.md 路径> \
      [--desc-map desc.json] [--text-like "name1,name2,..."]
"""
import argparse, json, os

# 迁移剥离魔法值：源内置的 DEFAULT_TEXT_LIKE 是**某个产品的默认主页素材名清单**（产品专名）。
# 现默认空 = 不标注文本类素材；需要标注时由 run.py **从 project/product/product.yaml 的数据节直读**
# （键 `mastergo_text_like`，小体量数据表随产品走），或经 --text-like 显式传入。
DEFAULT_TEXT_LIKE = ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--staging", required=True)
    ap.add_argument("--page", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--desc-map", help="可选 JSON: {素材名: 中文语义}")
    ap.add_argument("--text-like", default=DEFAULT_TEXT_LIKE,
                    help="逗号分隔的文本类素材名（现贴图占位、后续换文本控件）")
    args = ap.parse_args()

    with open(os.path.join(args.src, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    xy = {e["z"]: (int(e["x"]), int(e["y"])) for e in manifest["elements"]}
    with open(os.path.join(args.staging, "import_list.json"), encoding="utf-8") as f:
        layers = json.load(f)
    descs = {}
    if args.desc_map:
        with open(args.desc_map, encoding="utf-8") as f:
            descs = json.load(f)
    text_like = {s.strip() for s in args.text_like.split(",") if s.strip()}

    lines = [
        f"# 资源命名对照表（{args.page}）", "",
        "UI 贴图与 UE 逻辑层的命名对齐基准。",
        "- **组件名**：Designer 中的组件标识，导出代码中的控件引用由它派生",
        "- **素材名**：资源库文件名，导出 C 代码中的图片资源标识由它派生（去 `.png` 后缀）",
        "- 标注【文本类】的元素当前用贴图占位；换文本控件时命名规则：`img_*` → `lbl_*`（label）/ `dclock_time`（时钟），素材名不变",
        "",
        "## 全部图层（按 z 序，低→高）", "",
        "| z | 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 说明 |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    n_txt = 0
    for l in sorted(layers, key=lambda x: x["z"]):
        n = l["name"]
        tag = ""
        if n in text_like:
            tag = "【文本类】"
            n_txt += 1
        if l.get("dup_of"):
            tag += f"（与 {l['dup_of']} 同图，共享素材）"
        d = descs.get(n, tag or "")
        if tag and d != tag:
            d = f"{d} {tag}"
        x, y = xy[l["z"]]
        lines.append(f"| {l['z']} | img_{n} | {n}.png | ({x},{y}) | {l['w']}×{l['h']} | {d} |")

    lines += [
        "",
        f"共 {len(layers)} 层，其中文本类贴图 {n_txt} 个。",
        "",
        "## 动态数据 ↔ 逻辑接口（UE 按此找控件）",
        "",
        "| UI 元素（组件名前缀） | 驱动数据 | 建议逻辑接口 |",
        "| --- | --- | --- |",
        "| 时钟组件（dclock_time） | 系统时间 | 文本控件后自动走时 |",
        "| battery_fill / text_soc | SOC 电量 | 填充宽度按百分比伸缩 |",
        "| text_range / text_trip_val / text_odo_val | 里程数据 | 数值刷新，异常显 `---` |",
        "| text_kw / text_pwr | 功率 kW / %PWR | 数值刷新（0.1kW，可负） |",
        "| gear_p | 挡位 P/D/R | 切字符/切图，D 挡切车速表盘页 |",
        "| ind_turn_left / ind_turn_right | 转向灯 | 点亮 + 500ms 闪烁 |",
        "| icon_gps / icon_phone / icon_bt | 连接状态 | 状态显隐 |",
        "| signal_bar_1..4 / net_4g / wifi_* | 网络信号 | 按档位显隐 |",
        "| seat_heat_lv + seat_heat_line1..3 | 座椅加热档位 | 按档位点亮 |",
    ]
    with open(args.out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print(f"written: {args.out} ({len(layers)} layers)")


if __name__ == "__main__":
    main()
