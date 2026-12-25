#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ledger/command run.py —— 命令启动引导：确保 project/product/product.yaml 存在（幂等）。

自包含（stdlib + PyYAML）：策略运行件随本 cell 走，渲染时 vendor 到 stage 命令目录 _core_vendor/，
渲染产物零 core 运行时依赖。已存在不覆盖；缺失则写默认骨架（spec_id=spec-pending，
真实值由 product/config 提供）。
"""
from __future__ import annotations

import json
import yaml
import os
import sys
from pathlib import Path

CONFIG_REL = "project/product/product.yaml"
DEFAULTS = {
    "schema": "yxspec-product/v2",
    "spec_id": "spec-pending",
    "naming_version": "lowercase-paths/v1",
    "product_scope": {"product": ""},
    "overrides": {},
}


def find_repo_root(start: str | Path | None = None) -> Path:
    """从 start 向上查找工作区根（含 project/ 的目录）。找不到回退 cwd。"""
    cur = Path(start or os.getcwd()).resolve()
    for cand in (cur, *cur.parents):
        if (cand / "project").is_dir():
            return cand
    return cur


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8", errors="replace")
    p = find_repo_root() / CONFIG_REL
    if p.exists():
        print(f"config 已存在（不覆盖）: {p.as_posix()}")
        return 0
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(yaml.safe_dump(DEFAULTS, allow_unicode=True, sort_keys=False) + "\n", encoding="utf-8")
    print(f"config 已创建: {p.as_posix()}（spec_id={DEFAULTS['spec_id']}，真实值由 product/config 提供）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
