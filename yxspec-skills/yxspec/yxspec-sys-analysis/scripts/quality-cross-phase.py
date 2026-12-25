#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""quality-merge 跨 Phase 质量串联判定（旧 controller step-7 merge/verify 逻辑迁移）。

聚合两路质量事实（只读报告，不产内容）：
  - Phase 1：project/inputs/extracted/sys/quality-report-batch{n}.md 的 status（done / failed）
  - Phase 2：project/specs/sys/sys-req-{spec_id}.md 附录 A.3 质量门综合评级（GREEN/YELLOW/RED/escalated）

四态判定（escalated 沉 rc，机械可判）：
  rc=0  GREEN / YELLOW        → 放行，进命令收尾
  rc=2  RED（可回退）          → 输出根因路由表，主 agent 按 strategy.md 路由 --goto 修复重跑
  rc=1  escalated / 报告缺失   → 停步，输出人工介入点汇总

输出协议：stdout JSON（{"verdict", "worker_batches", "gate_rating", "issues", "routes"}）。
质量汇总报告落 quality-summary.md（人读 + 下游 cr-close 摘要引用）。
幂等：重复执行只重读重判，不改上游产物。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

VERDICT_RE = re.compile(r"(GREEN|YELLOW|RED|escalated)", re.IGNORECASE)
BATCH_RE = re.compile(r"quality-report-batch([^.]+)\.md$")
STATUS_RE = re.compile(r"^\s*(?:[-*]\s*)?(?:status|状态)\s*[:：]\s*(\w+)", re.MULTILINE)
FALLBACK_RE = re.compile(r"\[FALLBACK\]")


def read_status(path: str) -> str:
    """从 quality-report-batch{n}.md 提取 status（frontmatter 或 `status:`/`状态:` 行）。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read(8192)
    except OSError:
        return "unreadable"
    m = STATUS_RE.search(text)
    if m:
        return m.group(1).lower()
    if re.search(r"^status:\s*done\s*$", text, re.MULTILINE | re.IGNORECASE):
        return "done"
    return "unknown"


def read_gate_rating(sys_req_file: str) -> str:
    """从 sys-req 附录 A.3 提取综合评级：解析 G1~G17 门表逐行判定列
    （RED 门>0 → red；否则含 YELLOW → yellow；否则 green）。

    旧实现取全文最后一个裁决词（VERDICT_RE.findall(...)[-1]），易被评级依据 prose
    （如「无 blocking 项为 RED」）误读为 red——本实现只认门表行
    `| G{n} [名称] | ... | VERDICT |` 的判定列（门号独占首格或与名称同格均可，
    `\b` 前缀匹配；`| G17a |` 等子项行因 7 与 a 间无词边界不命中），prose 不参与。
    """
    try:
        with open(sys_req_file, "r", encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return "missing"
    gate_verdicts: list[str] = []
    for m in re.finditer(r"^\|\s*G(\d+)\b", text, re.MULTILINE):
        nl = text.find("\n", m.start())
        line = text[m.start():nl if nl != -1 else len(text)]
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        v = (cells[-1] if cells else "").upper()
        if v in ("GREEN", "YELLOW", "RED"):
            gate_verdicts.append(v)
    if any(v == "RED" for v in gate_verdicts):
        return "red"
    if any(v == "YELLOW" for v in gate_verdicts):
        return "yellow"
    if gate_verdicts:
        return "green"
    # 兜底：综合评级 / final_rating 行（completed → green，completed_with_warnings → yellow，blocked → red）
    m = re.search(r"(?:综合评级|final_rating)\s*[:：]\s*(completed_with_warnings|completed|blocked)",
                  text, re.IGNORECASE)
    if m:
        r = m.group(1).lower()
        return {"completed": "green", "completed_with_warnings": "yellow", "blocked": "red"}.get(r, "unknown")
    return "unknown"


def main() -> int:
    ap = argparse.ArgumentParser(description="sys-analysis 跨 Phase 质量串联判定")
    ap.add_argument("--extract-dir", required=True, help="quality-report-batch*.md 所在目录")
    ap.add_argument("--specs-dir", required=True, help="sys 产物目录（sys-req-*.md）")
    ap.add_argument("--out", required=True, help="quality-summary.md 输出路径")
    ap.add_argument("--red-fallback-limit", required=True, type=int, help="RED 回退修复轮上限")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    issues: list[str] = []
    routes: list[dict] = []

    # ── Phase 1 worker 批次质量 ──────────────────────────────
    reports = sorted(glob.glob(os.path.join(args.extract_dir, "quality-report-batch*.md")))
    batches = []
    for rp in reports:
        bid = BATCH_RE.search(os.path.basename(rp))
        batches.append({
            "batch_id": bid.group(1) if bid else os.path.basename(rp),
            "report": os.path.basename(rp),
            "status": read_status(rp),
        })
    failed = [b for b in batches if b["status"] not in ("done",)]
    if failed:
        issues.append("worker batch 未全部 done: " + ", ".join(f"{b['batch_id']}={b['status']}" for b in failed))

    # ── Phase 2 finalizer 质量门 ─────────────────────────────
    sys_reqs = [p for p in glob.glob(os.path.join(args.specs_dir, "sys-req-*.md")) if ".bak" not in p]
    if not sys_reqs:
        gate_rating = "missing"
        issues.append("sys-req-*.md 不存在（Phase 2 finalizer 未完成装配）")
    else:
        gate_rating = read_gate_rating(sorted(sys_reqs)[-1])

    # [FALLBACK] 降级记录读 extract_dir 侧留痕（finalizer 派发时落 *FALLBACK* 标记文件）
    fallbacks = [os.path.basename(p) for p in glob.glob(os.path.join(args.extract_dir, "*FALLBACK*"))]

    # ── 四态判定 ─────────────────────────────────────────────
    if gate_rating == "escalated" or any(b["status"] == "escalated" for b in batches):
        verdict = "escalated"
    elif gate_rating in ("missing", "unknown") or not batches:
        verdict = "escalated"
        issues.append("质量报告不完整或不可解析——缺失输入、坏报告不得合成成功")
    elif gate_rating == "red" or failed:
        verdict = "red"
    else:
        verdict = "green" if gate_rating == "green" else "yellow"

    # ── RED 根因路由表（--goto 设计内回退） ──────────────────
    if verdict == "red":
        if failed:
            routes.append({
                "root_cause": "worker batch failed",
                "target": "worker-spawn",
                "action": "删除对应 sys-extract-batch{id}-checked.md + quality-report-batch{id}.md 后重跑 worker-spawn",
            })
        if gate_rating == "red":
            g_issues = re.findall(r"\[G\d+[^\]]*\]", open(sorted(sys_reqs)[-1], encoding="utf-8").read()) \
                if sys_reqs else []
            routes.append({
                "root_cause": "A.3 质量门 RED（blocking 门失败：编号连续/覆盖率/颗粒度/PRD-ID/锚定率/格式净化）",
                "target": "finalizer-merge",
                "action": "删 sys-req-*.md 后 --goto finalizer-merge 重跑 4d（或按 G 项根因删 sys-partition-*.yaml 重跑 4b 起）；"
                          f"回退轮数 ≤ {args.red_fallback_limit}",
                "blocking_gates_found": sorted(set(g_issues))[:20],
            })

    # ── 汇总报告 ─────────────────────────────────────────────
    os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
    from datetime import datetime
    lines = [
        "# SYS.2 跨 Phase 质量汇总",
        "",
        f"- 判定时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 综合判定：**{verdict.upper()}**",
        f"- Phase 1 worker batches：{len(batches)} 个（done={len(batches) - len(failed)}，failed={len(failed)}）",
        f"- Phase 2 质量门评级：{gate_rating.upper() if gate_rating else '—'}",
        f"- [FALLBACK] 降级章节：{len(fallbacks)} 个",
        "",
    ]
    if issues:
        lines += ["## 问题清单", ""] + [f"- {i}" for i in issues] + [""]
    if routes:
        lines += ["## RED 根因路由（--goto 回退）", "",
                  "| 根因 | 目标步 | 动作 |", "|---|---|---|"]
        for r in routes:
            lines.append(f"| {r['root_cause']} | {r['target']} | {r['action']} |")
        lines.append("")
    with open(args.out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

    result = {
        "verdict": verdict,
        "worker_batches": batches,
        "gate_rating": gate_rating,
        "fallbacks": fallbacks,
        "issues": issues,
        "routes": routes,
        "summary": args.out,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if verdict == "escalated":
        return 1
    if verdict == "red":
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
