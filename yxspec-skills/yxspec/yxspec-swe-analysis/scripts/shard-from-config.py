#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""shard-plan 策略（implement: shard）—— 分片方案落盘 → shard_plan.json。

迁移自旧 pipeline.py 的 shard-from-config 子命令（旧 Step 4）。分片完全来自
config.domains[]（确定性可复现，编排器不做自动分片决策）；用户确认分片（旧 Step 5
Y/n/调整三分支）不立步——确认纪律进本步 principle（确认通过才 --next；调整 = 改
config.domains 后重跑本步），不建独立「确认步」（无落盘产物、无设计内分支）。

行为：读 config（域 ID 小写归一 + spec_id 宪法派生）→ {source, domains[], summary} 落盘。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS；1 = FAIL（config 装载失败 / 无 domains）。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS))

import swr_io  # noqa: E402  (vendored, sibling)


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis shard-plan（旧 shard-from-config）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（= 本步 io.inputs.config）")
    ap.add_argument("--out", required=True, help="shard_plan.json 输出路径（= io.outputs.shard_plan）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": []}
    try:
        cfg = swr_io.load_config(Path(args.config))
    except (OSError, ValueError) as exc:
        result["issues"].append(f"config 装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    domains = cfg.get("domains") or []
    if not domains:
        result["issues"].append("config 无 domains——无法生成分片方案（先修 gen-config 或手工精调 config）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    plan = {
        "source": "project_config",
        "spec_id": cfg["spec_id"],
        "domains": domains,
        "summary": {
            "domain_count": len(domains),
            "total_prd_ids": sum(len(d.get("prd_ids") or []) for d in domains),
        },
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
    result["ok"] = True
    result["stats"] = {"out": str(out), **plan["summary"]}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
