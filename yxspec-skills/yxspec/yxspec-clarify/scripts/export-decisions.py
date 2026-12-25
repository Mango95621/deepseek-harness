#!/usr/bin/env python3
# strategies/export/decisions/run.py
"""decisions 策略（provides: export）—— 已答 CLQ 导出 answered-decisions.md（下游单一事实源）。

旧 scan_clarify.py 的 export-decisions 子命令迁移（B2：主动注入源，区别于副本尾部被动读取）。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import clq_io  # noqa: E402


def _render_item(it: dict) -> str:
    ans_lines = [ln.rstrip() for ln in (it.get("answer") or "").strip().split("\n")]
    ans_lines = [ln for ln in ans_lines if ln.strip()]
    ans_block = ans_lines[0] if ans_lines else "(无答案文本)"
    for cont in ans_lines[1:]:
        ans_block += f"\n    {cont}"
    return "\n".join([
        f"- **[{it.get('clq_id', '')} | {it.get('derived_from', '')}]** "
        f"`{it.get('severity', '')}` · {it.get('category', '')} · 位置: {it.get('line_hint', '') or '—'}",
        f"  - 歧义: {it.get('description', '')}",
        f"  - 决策: {ans_block}",
        f"  - 回答: {it.get('answered_by', '')} @ {it.get('answered_at', '')} "
        f"(confidence={it.get('answer_confidence', '')})",
    ])


def run(clq: str, out: str, json_out: bool) -> int:
    p = Path(clq)
    if not p.exists():
        return emit({"ok": False, "error": f"clq_index_missing: {p}"}, json_out, rc=2)
    items = clq_io.load_clq_index(p)
    answered = [it for it in items if it.get("status") == "answered"]
    blocking = [it for it in answered if it.get("severity") == "blocking"]
    others = [it for it in answered if it.get("severity") != "blocking"]

    out_lines = [
        "# 澄清决策（answered-decisions）",
        "",
        f"> 由 yxspec-clarify 命令 clq-export 步自动生成。共 {len(answered)} 条已澄清决策"
        f"（blocking {len(blocking)} / 其它 {len(others)}）。",
        "> **下游消费规则**：本文件为澄清答案的单一事实源，优先级高于原始文档。"
        "PRD/SYS-REQ/SW-SRS 生成时，凡与本文件决策冲突的原始描述，以本文件为准并标注 `[CLQ-xxxx]`。",
        "",
        "---",
        "",
    ]

    if blocking:
        out_lines += ["## 一、硬决策（blocking，必须遵循）", ""]
        for it in blocking:
            out_lines.append(_render_item(it))
            out_lines.append("")
        out_lines += ["---", ""]

    by_file: dict[str, list] = {}
    for it in others:
        by_file.setdefault(it.get("source_path", "(未知来源)"), []).append(it)
    out_lines += ["## 二、按来源文档归组", ""]
    for rel_path, clqs in sorted(by_file.items()):
        out_lines += [f"### `{rel_path}`", ""]
        for it in clqs:
            out_lines.append(_render_item(it))
            out_lines.append("")

    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(out_lines), encoding="utf-8")
    return emit({
        "ok": True,
        "out": str(out_path),
        "answered_count": len(answered),
        "blocking_count": len(blocking),
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="decisions")
    p.add_argument("--clq", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.clq, args.out, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
