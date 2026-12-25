#!/usr/bin/env python3
# core/strategies/ledger/report/run.py
"""report —— 命令收口报告：汇总 trace.jsonl（Run Ledger：每步时间线）+ metrics.jsonl（Node Metrics）
→ run-report.md（人读的执行遥测报告：每步耗时/规模/跳过/信号、最慢节点、优化候选）。

取**最近一次 run**（最后一个 run_start 之后的事件）；数据缺一块不报错，报告里如实标注。
自包含仅 stdlib；路径参数 required=True。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    for i, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            print(f"[report] 跳过坏行 {path.name}:{i}", file=sys.stderr)
    return rows


def _fmt_ms(ms) -> str:
    if ms is None:
        return "-"
    return f"{ms/1000:.1f}s" if ms >= 1000 else f"{ms}ms"


def _signal_sections(lines: list[str], m_items: list[tuple]) -> None:
    """优化候选 + 决策留痕两节（两条渲染路径共用；metrics 有则展示）。"""
    cand = [(n, m) for n, m in m_items if m.get("optimization_signal") not in (None, "none", "-")]
    if cand:
        lines.append("")
        lines.append("**优化候选**（signal ≠ none）：")
        for n, m in cand:
            why = m.get("note") or m.get("decision_reason") or ""
            lines.append(f"- `{n}`：{m.get('optimization_signal')}"
                         + (f"（{why}）" if why else ""))
    dec = [(n, m) for n, m in m_items if m.get("decision")]
    if dec:
        lines.append("")
        lines.append("**决策留痕**：")
        for n, m in dec:
            lines.append(f"- `{n}`：{m['decision']}" + (f" —— {m['decision_reason']}" if m.get("decision_reason") else ""))


def _metrics_only(stage: str, run_id: str, m_by_node: dict) -> str:
    """metrics-only 降级报告：执行模式未产步进遥测（trace.jsonl 无 step 事件）时按各步指标出内容汇总。

    自足降级（策略间零依赖准则）：本策略不假设任何其他策略会写 trace——缺了照样出报告，
    开始/耗时列标不适用，其余列全量保留。
    """
    lines = [f"# run-report — {stage} / {run_id}", ""]
    lines.append("（本执行模式未产生步进遥测（trace.jsonl 无 step 事件）——按各步指标台账（metrics.jsonl）汇总；开始/耗时列不适用）")
    lines.append("")
    lines.append("| node | in | out | skip | retry | err | signal | 摘要 |")
    lines.append("|---|---:|---:|---:|---:|---:|---|---|")
    for node, m in m_by_node.items():
        lines.append(
            f"| {node} | {m.get('input_count', '-')} | {m.get('output_count', '-')} "
            f"| {m.get('skipped', '-')} | {m.get('retry', '-')} | {m.get('error', '-')} "
            f"| {m.get('optimization_signal', '-')} | {m.get('event_summary', '-')} |")
    _signal_sections(lines, list(m_by_node.items()))
    lines.append("")
    lines.append("（原始数据：metrics.jsonl；命令级人工决策见 master.md）")
    return "\n".join(lines) + "\n"


def build_report(trace: list[dict], metrics: list[dict]) -> str:
    # 最近一次 run：最后一个 run_start 及其后事件
    start_idx = max((i for i, r in enumerate(trace) if r.get("event") == "run_start"),
                    default=-1)
    attempt = trace[start_idx:] if start_idx >= 0 else []
    if not attempt:
        # 无步进遥测（执行模式不产 trace）：有指标即出 metrics-only 降级报告，不假设生产者存在
        if metrics:
            run_id = next((m.get("run") for m in reversed(metrics) if m.get("run")), "unknown")
            rows = [m for m in metrics if m.get("run") == run_id] if run_id != "unknown" else metrics
            return _metrics_only("?", run_id, {m.get("node", "?"): m for m in rows})
        return "# run-report\n\n（无 run_start 记录——尚未跑过或 trace.jsonl 缺失）\n"
    run_id = attempt[0].get("run", "unknown")
    run_stage = attempt[0].get("stage", "?")

    steps: dict[str, dict] = {}
    for r in attempt:
        ev, node = r.get("event"), r.get("node")
        if ev == "step_open":
            steps[node] = {"seq": r.get("seq"), "node": node, "skill": r.get("skill", ""),
                           "open_ts": r.get("ts"), "close_ts": None, "duration_ms": None}
        elif ev == "step_close" and node in steps:
            steps[node]["close_ts"] = r.get("ts")
            steps[node]["duration_ms"] = r.get("duration_ms")
    run_end = next((r for r in reversed(attempt) if r.get("event") == "run_end"), None)

    # metrics：同 run 同 node 取最后一行
    m_by_node = {m.get("node"): m for m in metrics if m.get("run") == run_id}

    # 有 run_start 但无 step 事件（执行模式不产步进遥测）：同样走 metrics-only 降级
    if not steps:
        if m_by_node:
            return _metrics_only(run_stage, run_id, m_by_node)
        return f"# run-report — {run_stage} / {run_id}\n\n（run 已启动但无 step 事件与指标记录）\n"

    lines = [f"# run-report — {run_stage} / {run_id}", ""]
    lines.append(f"- 开始：{attempt[0].get('ts')}　结束：{run_end.get('ts') if run_end else '（未收口）'}"
                 f"　总耗时：{_fmt_ms(run_end.get('total_ms')) if run_end else '-'}"
                 f"　状态：{run_end.get('status', 'running?') if run_end else '未完成'}")
    lines.append("")
    lines.append("| seq | node | 开始 | 耗时 | 耗时/输入 | in | out | skip | retry | err | signal | 摘要 |")
    lines.append("|---|---|---|---|---|---:|---:|---:|---:|---:|---|---|")
    for node in sorted(steps, key=lambda n: steps[n]["seq"] if steps[n]["seq"] is not None else 999):
        s, m = steps[node], m_by_node.get(node, {})
        per = "-"
        if s["duration_ms"] is not None and m.get("input_count"):
            per = f"{s['duration_ms']/m['input_count']:.0f}ms"
        t0 = (s["open_ts"] or "").split("T")[-1][:8]
        lines.append(
            f"| {s['seq']} | {node} | {t0} | {_fmt_ms(s['duration_ms'])} | {per} "
            f"| {m.get('input_count', '-')} | {m.get('output_count', '-')} "
            f"| {m.get('skipped', '-')} | {m.get('retry', '-')} | {m.get('error', '-')} "
            f"| {m.get('optimization_signal', '-')} | {m.get('event_summary', '-')} |")

    closed = [(n, s["duration_ms"]) for n, s in steps.items() if s["duration_ms"] is not None]
    if closed:
        slow = max(closed, key=lambda x: x[1])
        lines.append("")
        lines.append(f"**最慢节点**：{slow[0]}（{_fmt_ms(slow[1])}）——下一步优化从这里挑。")
    _signal_sections(lines, list(m_by_node.items()))
    lines.append("")
    lines.append(f"（原始数据：trace.jsonl / metrics.jsonl；命令级人工决策见 master.md）")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ledger-report")
    p.add_argument("--trace", required=True, help="trace.jsonl（inject 步进遥测）")
    p.add_argument("--metrics", required=True, help="metrics.jsonl（各步结构化指标）")
    p.add_argument("--out", required=True, help="run-report.md 输出路径")
    args = p.parse_args(argv)

    report = build_report(_read_jsonl(Path(args.trace)), _read_jsonl(Path(args.metrics)))
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(report, encoding="utf-8")
    print(f"run-report 已生成：{out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
