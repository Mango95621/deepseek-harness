#!/usr/bin/env python3
# strategies/answer/collect/run.py
"""collect 策略（provides: answer）—— Matrix 作答导入 + 48h 超时退避判定 + 固化 -answered.md。

旧 phase-5 STOP 后半（停等闸）、phase-6 import-answer（格式校验/未作答检查）、超时检测与退避合并。
rc 语义：
  0 = 已固化 -answered.md（mode=answered 显式作答导入 / mode=backoff 48h 超时退避继续）
  2 = 输入缺失或作答格式不合法（退回用户补答，不得臆造）
  3 = answers_none（无作答且未超时——设计内停步，等用户作答后 --goto answer-import 重入）
魔法值 48h 不在本文件：--stale-hours 由调用方从 strategy.yaml config 传（显式默认 + 注释在 config）。
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime
from pathlib import Path

_HERE = Path(__file__).resolve().parent
# 包内落点 scripts/<cap>-<impl>/run.py ↔ <技能根>/templates/<cap>-<impl>/（打包后模板在 templates/ 类型根）
_ASSETS = _HERE.parent.parent / "templates" / _HERE.name
if not _ASSETS.is_dir():          # 源码树直跑回退：<cell>/scripts ↔ <cell>/templates
    _ASSETS = _HERE.parent / "templates"
sys.path.insert(0, str(_HERE))    # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import now, emit  # noqa: E402

# Matrix 条目头：### CLQ-SYS-0001 · 标题（id 捕获）；作答行：**回答：** <值>
_CLQ_HEAD_RE = re.compile(r"(?m)^### (CLQ-SYS-\d+)\s*·\s*(.+)$")
_ANSWER_RE = re.compile(r"\*\*回答[：:]\*\*[ \t]*([^\n]*)")
_ANSWERED_BY_RE = re.compile(r"(?m)^\*\*全局回答人[：:]\*\*[ \t]*(\S+)")
_ANSWERED_AT_RE = re.compile(r"(?m)^\*\*全局回答日期[：:]\*\*[ \t]*(\S+)")
_P0_RE = re.compile(r"\[(SYS\.2-P0)\]")


def _parse_generated_at(text: str) -> datetime | None:
    m = re.search(r"(?m)^generated_at:\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})", text)
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1).replace("T", " "), "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None


def _collect(matrix_path: Path) -> dict:
    """解析 Matrix：逐条 {clq_id, title, answer, phase_label}。"""
    text = matrix_path.read_text(encoding="utf-8", errors="replace")
    heads = list(_CLQ_HEAD_RE.finditer(text))
    items = []
    for i, h in enumerate(heads):
        seg = text[h.end(): heads[i + 1].start() if i + 1 < len(heads) else len(text)]
        am = _ANSWER_RE.search(seg)
        ans = (am.group(1).strip() if am else "")
        # 未修改的占位回答（___ / 空）视为未作答
        if ans.strip("_—- ") == "":
            ans = ""
        lm = re.search(r"\[(SYS\.2-P\d|SYS\.3-P\d|IFACE-P\d)\]", seg)
        items.append({
            "clq_id": h.group(1), "title": h.group(2).strip(),
            "answer": ans, "phase_label": lm.group(1) if lm else "",
        })
    return {"text": text, "items": items}


def run(matrix_dir: str, stale_hours: int, json_out: bool) -> int:
    d = Path(matrix_dir)
    if not d.is_dir():
        return emit({"ok": False, "error": f"matrix_dir_missing: {d}"}, json_out, rc=2)
    candidates = [f for f in sorted(d.glob("clq-sys-matrix-*.md")) if "-answered" not in f.name]
    if not candidates:
        answered = [f for f in sorted(d.glob("clq-sys-matrix-*-answered.md"))]
        if answered:
            return emit({"ok": True, "mode": "already_fixed",
                         "answered_matrix": str(answered[-1]),
                         "hint": "-answered.md 已在，直接 --goto prd-writeback"}, json_out)
        return emit({"ok": False, "error": f"matrix_missing: 无 clq-sys-matrix-*.md（先跑 matrix-gen）"},
                    json_out, rc=2)
    src = candidates[-1]
    parsed = _collect(src)
    items = parsed["items"]
    if not items:
        return emit({"ok": False, "error": f"matrix_unparsable: {src}"}, json_out, rc=2)

    answered = [it for it in items if it["answer"]]
    open_items = [it for it in items if not it["answer"]]
    gen_at = _parse_generated_at(parsed["text"])
    hours_stale = None
    if gen_at is not None:
        hours_stale = (datetime.now() - gen_at).total_seconds() / 3600.0

    fmt_errors = []
    global_by = _ANSWERED_BY_RE.search(parsed["text"])
    global_at = _ANSWERED_AT_RE.search(parsed["text"])
    for it in answered:
        if not it["answer"]:
            fmt_errors.append({"clq_id": it["clq_id"], "reason": "empty_answer"})
    if fmt_errors:
        return emit({"ok": False, "stop": "answer_format_invalid", "errors": fmt_errors[:10],
                     "hint": "退回用户补答（回答字段为空），不得臆造答案"}, json_out, rc=2)

    # 半停止闸：无作答且未超时 → 设计内停步（展示三阶段分工，等作答后 --goto answer-import 重入）
    if not answered and not (hours_stale is not None and hours_stale > stale_hours):
        return emit({
            "ok": False, "stop": "answers_none",
            "matrix": str(src), "total_clq": len(items),
            "blocking_p0": sum(1 for it in items if it["phase_label"] == "SYS.2-P0"),
            "hours_since_generated": round(hours_stale, 1) if hours_stale is not None else None,
            "stale_hours": stale_hours,
            "hint": "Matrix 未作答：向用户复述路径与三阶段分工，等作答后 --goto answer-import 重入",
        }, json_out, rc=3)

    backoff = bool(open_items) and hours_stale is not None and hours_stale > stale_hours
    by = (global_by.group(1) if global_by else "") or ("BACKOFF-48h" if backoff else "unknown")
    at = (global_at.group(1) if global_at else "") or now()

    # 固化 -answered.md：原件全文 + 头部固化块 + 尾部 pending 明细（超时退避时）
    out_path = d / (src.stem + "-answered.md")
    head_tpl = (_ASSETS / "answered-header.md.tpl").read_text(encoding="utf-8")
    head = (head_tpl
            .replace("{{matrix_id}}", src.stem)
            .replace("{{answered_at}}", at)
            .replace("{{source_matrix}}", str(src))
            .replace("{{answered}}", str(len(answered)))
            .replace("{{open}}", str(len(open_items)))
            .replace("{{pending}}", str(len(open_items) if backoff else 0)))
    tail = ""
    if backoff:
        rows = "\n".join(
            f"| {it['clq_id']} | {it['phase_label'] or '-'} | [CLQ-PENDING] | {it['title']} |"
            for it in open_items)
        tail = ("\n\n## 附录：48h 超时退避清单（[CLQ-PENDING]）\n\n"
                f"> generated_at 距今 {hours_stale:.1f}h > {stale_hours}h——按退避规则继续："
                "涉及值标记 [CLQ-PENDING]，下游质量门降级 YELLOW；answer 到达后重跑本步批量替换。\n\n"
                "| CLQ | 阶段标签 | 状态 | 标题 |\n|---|---|---|---|\n" + rows + "\n")
    out_path.write_text(head + "\n" + parsed["text"] + tail, encoding="utf-8")

    return emit({
        "ok": True,
        "mode": "backoff" if backoff else "answered",
        "source_matrix": str(src),
        "answered_matrix": str(out_path),
        "answered_count": len(answered),
        "open_count": len(open_items),
        "pending_backoff": len(open_items) if backoff else 0,
        "hours_since_generated": round(hours_stale, 1) if hours_stale is not None else None,
        "answered_by": by, "answered_at": at,
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="collect")
    p.add_argument("--matrix-dir", required=True, help="Matrix 目录（= artifact.matrix_dir）")
    p.add_argument("--stale-hours", type=int, required=True,
                   help="48h 超时阈值（小时；从 cell config 传，旧文语义 48）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.matrix_dir, args.stale_hours, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
