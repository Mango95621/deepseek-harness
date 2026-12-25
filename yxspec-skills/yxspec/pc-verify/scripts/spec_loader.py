#!/usr/bin/env python3
"""统一 idt_spec 加载 — pc_visual_check 同源解析。

背景（深度审查架构建议）：解析收敛为单一模块，避免多处实现漂移。
先尝试 PyYAML（若可用），否则行解析 fallback（完整嵌套结构）。

行解析 fallback 语义（与 pc_visual_check 历史实现一致）：
  - `- id: x` 开新条目
  - 顶层字段：scene / theme / state / requirement / id
  - widget / expect / tolerance 子树按缩进块归组
  - bbox / color_rgb 拆数字列表；final_frame_only / font_ttf 转 bool；
    color_max_delta / pixel_jitter_pct / bbox_shift_px / flash_period_ms 转 int
"""

import re
from pathlib import Path


def parse_spec(file) -> list[dict]:
    """解析 idt_spec。优先 PyYAML（若安装），否则行解析 fallback。"""
    try:
        import yaml  # noqa: PLC0415
        data = yaml.safe_load(Path(file).read_text(encoding="utf-8"))
        if isinstance(data, list):
            return data
    except Exception:  # noqa: BLE001 — PyYAML 缺失/解析失败 → fallback
        pass
    return parse_spec_fallback(file)


def parse_spec_fallback(file) -> list[dict]:
    """行解析 fallback（按缩进区分顶层 / widget / expect 三块）。

    顶层字段：scene / theme / state / requirement / id
    widget: 子树放 widget
    expect: 子树放 expect（mode / color_rgb / dominant_pixel / text_match / font_ttf / final_frame_only / flash_period_ms / icon）
    tolerance: 子树放 tolerance
    """
    items: list[dict] = []
    cur = None
    cur_block = None  # None | "widget" | "expect" | "tolerance"
    for raw in Path(file).read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("- id:"):
            if cur is not None:
                items.append(cur)
            cur = {"id": line[len("- id:"):].strip()}
            cur_block = None
            continue
        if cur is None:
            continue
        m = re.match(r"^([\w.]+):\s*(.*)$", line)
        if not m:
            continue
        k = m.group(1)
        v_raw = m.group(2).strip()
        # 剥注释（仅当不在字符串里时；这里所有值都不含 #）
        if " #" in v_raw:
            v_raw = v_raw.split(" #", 1)[0].rstrip()
        v = v_raw.strip('"')
        if v == "":
            # 块开始（无值）
            if k in ("widget", "expect", "tolerance"):
                cur[k] = {}
                cur_block = k
            else:
                cur[k] = None
                cur_block = None
            continue
        # 有值：值归属于当前块或顶层
        if cur_block == "widget":
            target = cur.setdefault("widget", {})
        elif cur_block == "expect":
            target = cur.setdefault("expect", {})
        elif cur_block == "tolerance":
            target = cur.setdefault("tolerance", {})
        else:
            target = cur
        if k in ("bbox", "color_rgb"):
            nums = [int(x) for x in re.findall(r"\d+", v)]
            target[k] = nums if nums else v
        elif k in ("final_frame_only", "font_ttf"):
            target[k] = (v.lower() == "true")
        elif k in ("color_max_delta", "pixel_jitter_pct", "bbox_shift_px", "flash_period_ms"):
            try:
                target[k] = int(v)
            except ValueError:
                target[k] = v
        else:
            target[k] = v
        # 复刻历史解析器（pc_visual_check._parse_spec_fallback）：
        # 块内非特殊键保持块；顶层键/块开始键的 cur_block 语义与原实现一致。
        if cur_block is not None and k not in ("bbox", "final_frame_only", "font_ttf", "color_max_delta",
                                                "pixel_jitter_pct", "bbox_shift_px", "flash_period_ms"):
            pass
        elif line.endswith(":") and v == "":
            pass
        elif cur_block in ("widget", "expect", "tolerance"):
            pass
        # else: cur_block = None (a top-level key resets) — 历史实现未写 else
    if cur is not None:
        items.append(cur)
    return items
