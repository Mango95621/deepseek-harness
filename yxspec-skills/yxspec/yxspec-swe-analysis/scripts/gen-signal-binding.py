#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen-signal-binding 策略（可选前置，verify 步消费）— 产出/刷新「信号 ↔ 需求」绑定表。

移植自旧仓 swe-analysis pipeline.py 的 gen-signal-binding 子命令（V2.17 闭环 2）。
绑定表是 V39「信号反向覆盖」校验的**分母载体**：

  - 分母来自 project/specs/protocols/*.json 中**本侧接收**的信号（CAN 用
    source/target + node 表判定，其余总线解析 direction 目的端；判定逻辑单源在
    随包 signal_index.py）。
  - 每个信号最终要么被 ≥1 条 SWR 的「触发源」字段消费，要么由人显式写
    unused_reason —— V39 据此拦截「触发方式没做」（信号无人消费 → 下游函数无人调用）。

绑定表含**人工决策**（unused_reason），故落在 project/config/ 而非 extracted/
——后者是派生工作目录，会被重生成与清理，人工输入放那里会丢。

幂等：重跑保留人工填写的 unused_reason 与既有 consumers，只增删信号集合。

输出协议：stdout JSON（UTF-8）；退出码 0 = 产出成功；1 = protocols 目录无可用索引。
本 cell 零非 stdlib 依赖（signal_index 随 scripts/ 同目录平铺导入）。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import signal_index  # noqa: E402  (sibling vendored module)

DEFAULT_BINDING_PATH = Path("project/config/signal-binding.json")


def main() -> int:
    ap = argparse.ArgumentParser(
        description="swe-analysis gen-signal-binding（V39 分母载体；幂等保留 unused_reason）")
    ap.add_argument("--protocols-dir", default=None,
                    help="协议 JSON 目录（默认 project/specs/protocols）")
    ap.add_argument("--buses", default=None,
                    help="纳入覆盖率的总线，逗号分隔；默认 CAN")
    ap.add_argument("--out", default=None,
                    help="绑定表输出路径（默认 project/config/signal-binding.json）")
    args = ap.parse_args()

    idx = signal_index.load_index(Path(args.protocols_dir) if args.protocols_dir else None)
    if not idx:
        print(json.dumps({"ok": False, "error": "protocols 目录无可用协议 JSON: "
                          f"{args.protocols_dir or signal_index.DEFAULT_PROTOCOLS_DIR}"},
                         ensure_ascii=False, indent=2))
        return 1
    buses = ([b.strip().upper() for b in args.buses.split(",") if b.strip()]
             if args.buses else ["CAN"])
    tokens: list[str] = []
    for b in buses:
        if b not in idx:
            print(json.dumps({"ok": False, "error": f"未知总线 {b}（可用：{sorted(idx)}）"},
                             ensure_ascii=False, indent=2))
            return 1
        tokens.extend(idx[b]["rx_tokens"])
    tokens = sorted(dict.fromkeys(tokens))

    out_path = Path(args.out) if args.out else DEFAULT_BINDING_PATH
    prev = {}
    if out_path.exists():
        try:
            prev = (json.loads(out_path.read_text(encoding="utf-8")).get("signals") or {})
        except (OSError, json.JSONDecodeError):
            prev = {}
    signals: dict = {}
    for t in tokens:
        old = prev.get(t) or {}
        signals[t] = {"consumers": old.get("consumers") or [],
                      "unused_reason": old.get("unused_reason")}
    removed = sorted(set(prev) - set(signals))
    added = sorted(set(signals) - set(prev))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({
        "schema": "signal-binding/v1",
        "scope_buses": buses,
        "protocols": {b: idx[b]["doc"] for b in buses},
        "signal_count": len(signals),
        "_howto": "每个信号要么被 ≥1 条 SWR「触发源」字段引用，要么在此填 "
                  "unused_reason（软件不使用的理由）；V39 据此校验。",
        "signals": signals,
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    resolved = sum(1 for v in signals.values()
                   if v["consumers"] or v["unused_reason"])
    print(json.dumps({"ok": True, "out": str(out_path), "buses": buses,
                      "signal_count": len(signals), "added": len(added),
                      "removed": len(removed),
                      "already_resolved": resolved,
                      "pending": len(signals) - resolved,
                      "sample": tokens[:5]}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
