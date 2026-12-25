#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""parse-prd 策略（implement: index）—— PRD 结构化解析 → prd_index.json（含新鲜度守卫）。

迁移自旧 pipeline.py 的 parse-prd 子命令（旧 Step 3）。新鲜度守卫 = 节点幂等的机械表达：
prd_index.json 已存在且其 ``prd_mtime`` == 当前 PRD mtime（gen-config 步顺产常态）→
``skipped: true`` 直接通过；仅 PRD 变更或索引缺失/损坏才重解析（部分重跑场景）。

行为：
  - 读 config（--config）取 prd_file，大小写/层级容错解析（swr_io.resolve_prd_path）
  - 新鲜度命中 → skipped: true，rc=0（抄既有索引的 pattern/计数）
  - 否则 prd_parser.parse_prd 落盘（entries/functional_domains/prd_id_pattern/prd_mtime）

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS（含 skipped）；1 = FAIL（PRD 缺失 / 0 条目 / 解析失败）。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS))

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis parse-prd（旧 parse-prd 子命令）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（= 本步 io.inputs.config）")
    ap.add_argument("--out", required=True, help="prd_index.json 输出路径（= io.outputs.prd_index）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": []}
    out = Path(args.out)
    try:
        cfg = swr_io.load_config(Path(args.config))
        prd_path = swr_io.resolve_prd_path(cfg)
    except (OSError, ValueError) as exc:
        result["issues"].append(f"config 装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    if not prd_path.exists():
        result["issues"].append(f"PRD 不存在: {prd_path}（config.prd_file 容错解析后仍缺失）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    # 新鲜度守卫：prd_mtime 命中即跳过（gen-config 顺产常态；节点幂等）
    if out.exists():
        try:
            existing = json.loads(out.read_text(encoding="utf-8"))
            cur_mtime = int(os.path.getmtime(prd_path))
            if existing.get("prd_mtime") == cur_mtime:
                result["ok"] = True
                result["stats"] = {
                    "out": str(out), "skipped": True,
                    "reason": f"prd_index.json prd_mtime == PRD mtime ({cur_mtime})",
                    "prd_id_pattern": existing.get("prd_id_pattern"),
                    "total_entries": existing.get("total_entries"),
                    "domain_count": len(existing.get("functional_domains") or []),
                }
                print(json.dumps(result, ensure_ascii=False, indent=2))
                return 0
        except (OSError, json.JSONDecodeError):
            pass  # 损坏/不可读 → 落到重解析

    prd_parser = _load("prd_parser")
    try:
        parsed = prd_parser.parse_prd(prd_path)
    except RuntimeError as exc:
        result["issues"].append(str(exc))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    out.parent.mkdir(parents=True, exist_ok=True)
    prd_parser.save(parsed, out)

    result["stats"] = {
        "out": str(out), "skipped": False,
        "prd_id_pattern": parsed["prd_id_pattern"],
        "total_entries": parsed["total_entries"],
        "domain_count": len(parsed["functional_domains"]),
    }
    if parsed["total_entries"] == 0:
        result["issues"].append(
            "parse-prd 0 entries — PRD 编号不在候选 pattern 中"
            "（编辑本策略 scripts/ops/prd_parser.py 的 ID_CANDIDATES 加入新 pattern）")
    result["ok"] = not result["issues"]
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
