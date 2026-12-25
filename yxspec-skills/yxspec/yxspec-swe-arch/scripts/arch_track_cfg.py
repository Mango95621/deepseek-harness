#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""arch_track_cfg.py — swe-arch 双轨项目数据读取（V2.20，单源）。

读 project/config/swe-arch-tracks.json 中本次承接轨（project/runtime/swe-arch/track_current，
或 --track）的配置，供各步 bash 序幕取用，skill 正文不再写死 MPU 路径：
  --field baseline_doc|src_root          → 单值
  --field features_dirs|common_dirs|...  → 每行一个
  --inventory-args                       → code-inventory 参数串（--features-dir/--common-dir/--sdk-dir/--sdk-module）
  --constraints                          → user_constraints JSON 数组（每条带来源前缀）
配置缺失 / 本轨未声明 → 回退旧行为：src_root=project/source/mpu/app、
features_dirs=[project/source/mpu/app/project/src/app]、baseline_doc 为空（交由步内两段解析）。
"""
from __future__ import annotations

import argparse
import json
import shlex
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

CFG = Path("project/config/swe-arch-tracks.json")
TRACK_FILE = Path("project/runtime/swe-arch/track_current")
FALLBACK = {
    "baseline_doc": "",
    "src_root": "project/source/mpu/app",
    "features_dirs": ["project/source/mpu/app/project/src/app"],
    "common_dirs": [], "sdk_dirs": [], "sdk_modules": [], "user_constraints": [],
}


def load(track: str | None) -> tuple[dict, str]:
    track = track or (TRACK_FILE.read_text(encoding="utf-8").strip() if TRACK_FILE.exists() else "")
    if CFG.exists():
        try:
            tracks = json.loads(CFG.read_text(encoding="utf-8")).get("tracks") or {}
        except (OSError, json.JSONDecodeError) as e:
            raise SystemExit(f"arch_track_cfg: {CFG} 非法 JSON: {e}")
        if track in tracks:
            return {**FALLBACK, **tracks[track]}, track
    return dict(FALLBACK), track


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-arch 双轨项目数据读取")
    ap.add_argument("--track", default=None)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--field")
    g.add_argument("--inventory-args", action="store_true")
    g.add_argument("--constraints", action="store_true")
    a = ap.parse_args()
    cfg, track = load(a.track)
    if a.field:
        v = cfg.get(a.field, "")
        print("\n".join(v) if isinstance(v, list) else v)
    elif a.inventory_args:
        parts = []
        for flag, key in (("--features-dir", "features_dirs"), ("--common-dir", "common_dirs"),
                          ("--sdk-dir", "sdk_dirs"), ("--sdk-module", "sdk_modules")):
            for v in cfg.get(key) or []:
                parts += [flag, v]
        print(" ".join(shlex.quote(p) for p in parts))
    else:
        src = f"project/config/swe-arch-tracks.json#{track or '(default)'}"
        print(json.dumps([f"[{src}] {c}" for c in cfg.get("user_constraints") or []],
                         ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
