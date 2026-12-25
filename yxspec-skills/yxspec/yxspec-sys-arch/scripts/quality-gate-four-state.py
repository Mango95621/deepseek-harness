#!/usr/bin/env python3
# strategies/quality-gate/four-state/run.py
"""four-state 策略（provides: quality-gate）—— 质量门四态判定 + 复核报告落盘。

独立复核由 assets/verify.py 完成（AQ 确定性子集，与 Worker 自检同一份 SYS-AQ 规则单源）；
本 run.py 承载四态判定（旧 Step 7 merge/verify 收编）：

  --mode verify  调 assets/verify.py 机械复核 → 按 config 阈值映射四态并落复核报告。
rc 语义（verify）：0=GREEN（全过，收口）；2=YELLOW（警告放行，报告含警告清单）；
1=RED（blocking 违例 / advisory 超阈 → --goto arch-spawn 回退重派）；4=escalated（重派超限，
停步人工）；3=产物缺失/不可解析（停步上报）。
自包含仅 stdlib（assets 同目录 import 先例：init strategies/merge/amb）。
"""
from __future__ import annotations

import argparse
import json
import sys
import yaml
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

import aq_verify  # noqa: E402  （scripts/aq_verify.py：AQ 确定性子集检查，本 cell 自包含）


def _read(p: str) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _worker_rating(arch_text: str) -> str:
    """抄录 Worker 附录质量门报告的自检评级（对照用，不作裁决）。
    兼容两种写法：行首 `综合评级: xxx` 与表格行 `| **综合评级** | **xxx** |`（模板产出实况）。"""
    import re
    m = (re.search(r"(?m)^\s*(?:综合评级|overall|status)\s*[:：]\s*(\S+)", arch_text)
         or re.search(r"(?m)^\|\s*\**(?:综合评级|overall|status)[^|]*\|\s*\**([A-Za-z_]+)", arch_text))
    return (m.group(1) if m else "unparsable")


def run_verify(spec_config: str, arch_doc_dir: str, aq_rules: str, binding: str,
               sys_req_dir: str, clq_dir: str, qa_out: str,
               red_block_max: int, yellow_warn_max: int,
               attempt: int, retry_limit: int) -> tuple[dict, int]:
    result: dict = {"ok": True, "stats": {}, "issues": []}
    spec_id = yaml.safe_load(_read(spec_config)).get("spec_id", "unknown")
    # 复核报告统一 `.md` 后缀（文档契约 `sys-arch-qa-{spec_id}.md`；幂等 glob 同口径）
    qa_out = qa_out if qa_out.endswith(".md") else qa_out + ".md"
    doc = None
    for cand in (Path(arch_doc_dir) / f"sys-arch-{spec_id}.md",):
        if cand.exists():
            doc = cand
            break
    if doc is None:
        hits = [f for f in sorted(Path(arch_doc_dir).glob("sys-arch-*.md")) if ".bak" not in f.name]
        doc = hits[-1] if hits else None
    if doc is None:
        return {"ok": False, "error": f"arch_doc_missing: {arch_doc_dir}/sys-arch-{spec_id}.md",
                "issues": ["架构产物缺失——arch-spawn 未完成，不得复核"]}, 3

    arch_text = _read(str(doc))
    worker_rating = _worker_rating(arch_text)
    if worker_rating.upper().find("ESCALATED") >= 0:
        result["stats"]["worker_rating"] = worker_rating
        result["ok"] = False
        result["stop"] = "escalated"
        result["issues"].append("Worker 自检上报 escalated——停步输出人工介入点")
        return result, 4

    # AQ 确定性子集独立复核（与 Worker 自检同一份规则；机械可判定项）
    checks = aq_verify.run_checks(str(doc), arch_text, aq_rules=aq_rules,
                                  binding=binding, sys_req_dir=sys_req_dir,
                                  clq_dir=clq_dir)
    blocking_fail = [c["id"] for c in checks if c["severity"] == "blocking" and not c["pass"]]
    warnings = [c["id"] for c in checks if c["severity"] == "advisory" and not c["pass"]]

    result["stats"].update({
        "spec_id": spec_id, "arch_doc": doc.name,
        "worker_rating": worker_rating,
        "independent": {"blocking_fail": blocking_fail, "warnings": warnings,
                        "checks_total": len(checks),
                        "checks_pass": sum(1 for c in checks if c["pass"])},
        "attempt": attempt,
    })

    # 四态映射（阈值从 config 显式传入；RED > red_block_max 条 blocking 违例）
    if len(blocking_fail) > red_block_max or len(warnings) > yellow_warn_max:
        if attempt >= retry_limit:
            result["ok"] = False
            result["stop"] = "retry_exhausted"
            result["issues"].append(
                f"独立复核 RED（blocking={blocking_fail} warnings={warnings}）且回退已达上限"
                f"（{retry_limit} 轮）——标记 escalated，停步人工")
            _write_qa(qa_out, spec_id, doc, worker_rating, checks, blocking_fail,
                      warnings, "escalated", result["issues"])
            return result, 4
        result["ok"] = False
        result["stop"] = "red_retry"
        result["issues"].append(
            f"独立复核 RED：blocking 违例 {blocking_fail}；advisory 超阈 {warnings}"
            f"——--goto arch-spawn 回退重派（attempt {attempt + 1}/{retry_limit}）")
        _write_qa(qa_out, spec_id, doc, worker_rating, checks, blocking_fail,
                  warnings, "RED", result["issues"])
        return result, 1

    verdict = "GREEN" if not warnings else "YELLOW"
    _write_qa(qa_out, spec_id, doc, worker_rating, checks, blocking_fail,
              warnings, verdict, [])
    result["stats"]["verdict"] = verdict
    result["stats"]["qa_report"] = qa_out
    if warnings:
        result["issues"].append(f"YELLOW 放行：advisory 警告 {warnings}（已记录复核报告）")
    return result, (2 if warnings else 0)


def _write_qa(qa_out: str, spec_id: str, doc: Path, worker_rating: str, checks: list,
              blocking_fail: list, warnings: list, verdict: str, issues: list) -> None:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lines = [
        "---",
        f"spec_id: {spec_id}",
        f"generated_at: {now}",
        f"arch_doc: {doc.name}",
        f"worker_self_gate: {worker_rating}",
        f"independent_verdict: {verdict}",
        f"blocking_fail: {len(blocking_fail)}",
        f"warnings: {len(warnings)}",
        "---",
        "",
        f"# SYS.3 质量门独立复核报告 — sys-arch-qa-{spec_id}",
        "",
        f"> 复核对象: `{str(doc).replace(chr(92), chr(47))}`；规则单源与 Worker 自检同源（SYS-AQ-rules.yaml）。",
        f"> 四态判定: **{verdict}**" + ("——回退 arch-spawn 重派" if verdict == "RED" else
                                       "——停步人工介入" if verdict == "escalated" else "——放行收口"),
        "",
        "## 逐项复核",
        "",
        "| AQ 项 | 严重度 | 结果 | 说明 |",
        "|---|---|---|---|",
    ]
    for c in checks:
        lines.append(f"| {c['id']} | {c['severity']} | {'PASS' if c['pass'] else 'FAIL'} | {c['detail']} |")
    if blocking_fail:
        lines += ["", "## RED 项清单（retry_fix_context）", ""]
        lines += [f"- {c['id']}: {c['detail']}" for c in checks
                  if c["severity"] == "blocking" and not c["pass"]]
    if issues:
        lines += ["", "## 处置", ""] + [f"- {i}" for i in issues]
    lines.append("")
    Path(qa_out).write_text("\n".join(lines), encoding="utf-8")


def build_parser():
    ap = argparse.ArgumentParser(description="SYS.3 arch-verify：质量门四态独立复核")
    ap.add_argument("--mode", required=True, choices=["verify"])
    ap.add_argument("--spec-config", required=True, help="yxspec.json 路径（spec_id 来源）")
    ap.add_argument("--arch-doc-dir", required=True, help="架构产物目录（sys-arch-{spec_id}.md）")
    ap.add_argument("--aq-rules", required=True, help="SYS-AQ-rules.yaml 路径（与 arch-spawn 同源）")
    ap.add_argument("--binding", required=True, help="sys-baseline-binding.md 路径（AQ-00 数据源门）")
    ap.add_argument("--sys-req-dir", required=True, help="sys-req 所在目录（AQ-05/18 覆盖率比对）")
    ap.add_argument("--clq-dir", required=True, help="CLQ Matrix 目录（AQ-23 TBD 对应检查）")
    ap.add_argument("--out", required=True, help="复核报告输出路径（sys-arch-qa-{spec_id}.md）")
    ap.add_argument("--red-block-max", type=int, required=True,
                    help="blocking 违例 RED 阈值（超阈值即 RED）")
    ap.add_argument("--yellow-warn-max", type=int, required=True,
                    help="advisory 警告 YELLOW 阈值（超过按 RED 处置）")
    ap.add_argument("--attempt", type=int, required=True, help="本轮 attempt（RED 回退轮计数）")
    ap.add_argument("--retry-limit", type=int, required=True, help="回退重派上限")
    ap.add_argument("--json", action="store_true")
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    result, rc = run_verify(args.spec_config, args.arch_doc_dir, args.aq_rules,
                            args.binding, args.sys_req_dir, args.clq_dir, args.out,
                            args.red_block_max, args.yellow_warn_max,
                            args.attempt, args.retry_limit)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
