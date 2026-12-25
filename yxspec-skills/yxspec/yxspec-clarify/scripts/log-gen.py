#!/usr/bin/env python3
# strategies/log/gen/run.py
"""gen 策略（provides: log）—— 从 clq_index.json 生成 clarify-log.md（最终澄清日志）。

旧 scan_clarify.py 的 gen-log 子命令迁移：session_id 段退役（run 标识归 core ledger trace）、
路由建议退役（归 command-flow/advise）、产物固定路径幂等覆盖（落点归 project/traceability/<stage>/，
文件名去日期化——上游 source 的日期戳是为旧多文件语义服务，固定名才是幂等单源）。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import now, emit  # noqa: E402
import clq_io  # noqa: E402
import priority_rules  # noqa: E402


def _load_project_name(config_path: str | None) -> str:
    p = Path(config_path or "project/config/yxspec.json")
    if not p.exists():
        return "（未指定）"
    try:
        return (json.loads(p.read_text(encoding="utf-8")).get("product_scope") or {}).get("product") or "（未指定）"
    except (OSError, json.JSONDecodeError):
        return "（未指定）"


def run(clq: str, out: str, project_name: str | None, author: str | None,
        project_config: str | None, json_out: bool) -> int:
    p = Path(clq)
    if not p.exists():
        return emit({"ok": False, "error": f"clq_index_missing: {p}"}, json_out, rc=2)
    items = clq_io.load_clq_index(p)
    if not items:
        return emit({"ok": False, "error": "clq_index_empty"}, json_out, rc=3)
    summary = priority_rules.summarize_severity(items)
    answered = [i for i in items if i["status"] == "answered"]
    default_accepted = [i for i in items
                        if i["status"] == "answered"
                        and i.get("answer_confidence") == "default_accepted"]
    explicit_answered = [i for i in items
                         if i["status"] == "answered"
                         and i.get("answer_confidence") != "default_accepted"]
    deferred = [i for i in items if i["status"] == "deferred"]
    skipped = [i for i in items if i["status"] == "skipped"]
    open_blocking = [i for i in items
                     if i["severity"] == "blocking" and i["status"] == "open"]
    ts = now()

    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    lines = []
    lines.append("# 澄清日志 — clarify-log")
    lines.append("")
    lines.append("**类型：** clarify_log")
    lines.append(f"**日期：** {ts}")
    lines.append(f"**项目名称：** {project_name or _load_project_name(project_config)}")
    lines.append(f"**作者：** {author or 'yxspec-clarify pipeline'}")
    lines.append("")
    lines.append("---")
    lines.append("")
    lines.append("## 会话状态")
    lines.append("")
    lines.append("| 指标 | 值 |")
    lines.append("|---|---|")
    lines.append(f"| 总 CLQ 数 | {len(items)} |")
    lines.append(f"| 显式回答 | {len(explicit_answered)} |")
    lines.append(f"| 接受默认推荐 | {len(default_accepted)} |")
    lines.append(f"| 已跳过（skip） | {len(skipped)} |")
    lines.append(f"| 已推迟（deferred） | {len(deferred)} |")
    lines.append(f"| 仍未处理（open） | {len(items) - len(answered) - len(deferred) - len(skipped)} |")
    lines.append(f"| blocking 未处理 | {len(open_blocking)} |")
    can_advance = (len(open_blocking) == 0)   # 柔性推进：blocking 全部非 open 即可推进
    lines.append(f"| 可继续推进 | {'true' if can_advance else 'false（建议补答 blocking 项）'} |")
    lines.append("")
    lines.append("---")
    lines.append("")
    lines.append("## 阻塞项汇总")
    lines.append("")
    lines.append(f"- **blocking 总数**：{summary['blocking']}")
    lines.append(f"- **blocking 已处理**：{summary['blocking'] - len(open_blocking)}")
    lines.append(f"- **blocking 未处理**：{len(open_blocking)}")
    if open_blocking:
        lines.append("- **未处理 ID 列表**（前 50 条）：")
        for c in open_blocking[:50]:
            lines.append(f"  - {c['clq_id']} ({c['bucket_id']}) {c['suggested_question'][:80]}")
    lines.append("")
    lines.append("---")
    lines.append("")
    lines.append("## 澄清问题明细（按 CLQ-ID 升序）")
    lines.append("")
    for c in sorted(items, key=lambda x: x["clq_id"]):
        lines.append(f"### {c['clq_id']}")
        lines.append("")
        lines.append(f"- **优先级**：{c['severity']}")
        lines.append(f"- **类别**：{c['clq_category']}")
        lines.append(f"- **问题描述**：{c['description']}")
        lines.append(f"- **问题背景**：追溯 {c['derived_from']} / {c['local_id']}")
        lines.append(f"- **来源文件**：{c['source_path']}")
        lines.append(f"- **来源位置**：{c['line_hint']}")
        lines.append(f"- **提问对象**：{c['audience']}")
        lines.append(f"- **状态**：{c['status']}")
        lines.append(f"- **问题**：{c['suggested_question'] or '(待补)'}")
        if c.get("default"):
            lines.append(f"- **默认推荐**：{c['default']}")
        if c["status"] == "answered":
            lines.append(f"- **回答内容**：{c['answer']}")
            lines.append(f"- **回答日期**：{c['answered_at']}")
            lines.append(f"- **回答人**：{c['answered_by']}")
            lines.append(f"- **答案置信度**：{c.get('answer_confidence') or '-'}")
        if c.get("impact"):
            lines.append(f"- **影响描述**：{c['impact']}")
        lines.append("")

    out_path.write_text("\n".join(lines), encoding="utf-8")
    return emit({
        "ok": True,
        "clarify_log": str(out_path),
        "summary": {
            "total": len(items),
            "explicit_answered": len(explicit_answered),
            "default_accepted": len(default_accepted),
            "skipped": len(skipped),
            "deferred": len(deferred),
            "remaining_blocking_open": len(open_blocking),
            "can_advance": can_advance,
        },
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="gen")
    p.add_argument("--clq", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--project-name", default=None)
    p.add_argument("--author", default=None)
    p.add_argument("--project-config", default=None,
                   help="yxspec.json 路径（--project-name 缺省时读 product_scope.product）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.clq, args.out, args.project_name, args.author,
               args.project_config, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
