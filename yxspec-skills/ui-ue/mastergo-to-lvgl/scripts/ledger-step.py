#!/usr/bin/env python3
# core/strategies/ledger/step/run.py
"""record —— step 指标台账（Node Metrics 层）。

本步 post 判定通过后，把结构化指标追加到 <trace_root>/<stage>/metrics.jsonl（一行一 JSON）。
数字一律来自本步各 run.py 的 --json 输出（机械值），不从记忆手编；decision/signal 是 agent
判断，依据写进 summary/note。自包含仅 stdlib；路径参数 required=True（零 DEFAULT_ 字面）。
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path

SIGNALS = ("none", "high_io", "cpu_bound", "high_duplication", "retry_heavy",
           "copyback_overhead", "low_balance", "other")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ledger-step-record")
    p.add_argument("--trace-root", required=True, help="台账根（project/traceability）")
    p.add_argument("--stage", required=True)
    p.add_argument("--node", required=True, help="本步节点名")
    p.add_argument("--action", required=True, help="策略/动作标识（<capability>/<impl>）")
    p.add_argument("--summary", required=True, help="一句话 + 关键计数")
    p.add_argument("--decision", default="", help="选型/关键参数（有真实选择才写）")
    p.add_argument("--decision-reason", default="", help="选型理由")
    p.add_argument("--in", dest="input_count", type=int, default=0, help="输入规模（文件/份/条）")
    p.add_argument("--out", dest="output_count", type=int, default=0, help="产出规模")
    p.add_argument("--skipped", type=int, default=0)
    p.add_argument("--retry", type=int, default=0)
    p.add_argument("--error", type=int, default=0)
    p.add_argument("--signal", default="none", choices=list(SIGNALS),
                   help="优化旗标：读 IO 占大头→high_io；哈希/CPU 长→cpu_bound；重试多→retry_heavy；"
                        "回写副本占比高→copyback_overhead；负载失衡→low_balance；拿不准→none")
    p.add_argument("--note", default="", help="异常/优化线索补充")
    args = p.parse_args(argv)

    d = Path(args.trace_root) / args.stage
    rid_file = d / ".run_id"
    try:
        # utf-8-sig：.run_id 由命令起始段的 shell 写入，宿主侧可能落成「UTF-8 + BOM」；utf-8-sig
        # 读时透明吃掉文件头 BOM（无 BOM 时与 utf-8 完全同义），否则 BOM 会混进每条 metrics 的 run 值。
        run = rid_file.read_text(encoding="utf-8-sig").strip() or "unknown"
    except OSError:
        run = "unknown"

    rec: dict = {
        "ts": datetime.datetime.now().isoformat(timespec="seconds"),
        "run": run, "node": args.node, "action": args.action,
        "event_summary": args.summary,
        "input_count": args.input_count, "output_count": args.output_count,
        "skipped": args.skipped, "retry": args.retry, "error": args.error,
        "optimization_signal": args.signal,
    }
    if args.decision:
        rec["decision"] = args.decision
    if args.decision_reason:
        rec["decision_reason"] = args.decision_reason
    if args.note:
        rec["note"] = args.note

    d.mkdir(parents=True, exist_ok=True)
    with open(d / "metrics.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(f"metrics 已记录：{args.node}（run={run}）-> {d / 'metrics.jsonl'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
