#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uiue-fact-extract 策略（uiue-link 步 ①，确定性脚本）— UE 树 → 交互事实 UXF + 交互单元 UXU。

分母：parsed_ui_ue/ue/**.md 的「用户操作 / 事件 / 可交互元素 / 显示条件 / 界面跳转 /
设计稿未覆盖逻辑 / 大仓级备注」逐行成事实（界面分区、静态图层等非交互行不进）；跨屏同一交互
按签名聚为 UXU（状态栏主页键、同一模式按钮在 N 帧重复 → 1 个 UXU）。归域 = UXU 所含帧经
屏域映射（uiue_screen_map 单源）命中的、且存在于本轨 config 的功能域。

as-built 证据：uiue-tree.json（代码走查快照：控件 / 跳转边 / 回调名）按设计帧号挂到产物
asbuilt 段，供挂接 worker 与编码参考——**非需求权威**，与 UE 冲突时以 UE + PRD 为准。

输出协议：stdout JSON；rc 0 = 产出（含 0 事实降级）；1 = 有 UXU 未归域（屏域映射缺口，需补映射）；
2 = 输入缺失。产物同输入同字节（无时间戳）。
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))

import swr_io  # noqa: E402
import uiue_link  # noqa: E402
import uiue_screen_map  # noqa: E402

DEFAULT_TREE = Path("project/inputs/raw/06_ui_ue界面树/uiue-tree.json")


def main() -> int:
    ap = argparse.ArgumentParser(description="UE 树 → 交互事实 + 交互单元（uiue-link 步 ①）")
    ap.add_argument("--config", required=True, help="本轨 swe-swr-config.yaml（取功能域清单）")
    ap.add_argument("--out", required=True, help="uiue_facts.json 输出路径")
    ap.add_argument("--parsed-root", default=None,
                    help="UI/UE 双树根（默认探测 project/inputs/parsed_ui_ue → project/specs/parsed_ui_ue）")
    ap.add_argument("--tree", default=str(DEFAULT_TREE), help="as-built 界面树 uiue-tree.json（可缺）")
    a = ap.parse_args()

    root = Path(a.parsed_root) if a.parsed_root else next(
        (p for p in (Path("project/inputs/parsed_ui_ue"), Path("project/specs/parsed_ui_ue")) if p.is_dir()),
        Path("project/inputs/parsed_ui_ue"))
    try:
        cfg = swr_io.load_yaml_subset(Path(a.config))
    except (OSError, ValueError) as e:
        print(json.dumps({"ok": False, "error": f"config_load_failed: {e}"}, ensure_ascii=False))
        return 2
    dom_names = [d.get("name") for d in cfg.get("domains") or []]
    try:
        screen_map, map_src = uiue_screen_map.load_domains()
    except ValueError as e:
        print(json.dumps({"ok": False, "error": f"screen_map: {e}"}, ensure_ascii=False))
        return 2
    track_map = {k: v for k, v in screen_map.items() if k in dom_names}

    facts = uiue_link.extract_facts(root)
    units = uiue_link.cluster_units(facts, track_map, uiue_screen_map.frame_domains)
    asbuilt = uiue_link.load_asbuilt(Path(a.tree))
    unassigned = [u["id"] for u in units if not u["domains"]]

    out = {
        "schema": "uiue-facts/v1",
        "parsed_root": root.as_posix(),
        "screen_map_source": str(map_src),
        "asbuilt_source": a.tree if asbuilt else None,
        "stats": {
            "facts": len(facts),
            "units": len(units),
            "facts_by_kind": dict(Counter(f["kind"] for f in facts)),
            "units_by_kind": dict(Counter(u["kind"] for u in units)),
            "units_by_domain": dict(Counter(d for u in units for d in u["domains"])),
            "pending_units": sum(1 for u in units if u["pending"]),
            "unassigned_units": len(unassigned),
            "asbuilt_frames": len(asbuilt),
        },
        "units": units,
        "facts": facts,
        "asbuilt": asbuilt,
    }
    p = Path(a.out)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"ok": not unassigned, "out": p.as_posix(), **out["stats"],
                      "unassigned_sample": unassigned[:10]}, ensure_ascii=False, indent=2))
    return 1 if unassigned else 0


if __name__ == "__main__":
    sys.exit(main())
