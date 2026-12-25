#!/usr/bin/env python3
# strategies/writeback/prd-index/run.py
"""prd-index 策略（provides: writeback）—— clq-index.md 生成（三阶段覆盖率 + 写回记录 + pending 清单）。

PRD 条目写回由模型执行（决策值对位写回属语义动作）；本 run.py 承载机械段：
从 -answered.md 现算三阶段覆盖率、核对已答条目在 PRD 中可定位（derived_from 追溯），
生成 clq-index.md 固定路径覆盖更新。
rc 语义：0=索引已生成；2=输入缺失/不可解析；3=writeback_unmatched（已答条目 PRD 定位不到——停步对账）。
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
# 包内落点 scripts/<cap>-<impl>/run.py ↔ <技能根>/templates/<cap>-<impl>/（打包后模板在 templates/ 类型根）
_ASSETS = _HERE.parent.parent / "templates" / _HERE.name
if not _ASSETS.is_dir():          # 源码树直跑回退：<cell>/scripts ↔ <cell>/templates
    _ASSETS = _HERE.parent / "templates"
sys.path.insert(0, str(_HERE))    # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import now, emit  # noqa: E402

_CLQ_HEAD_RE = re.compile(r"(?m)^### (CLQ-SYS-\d+)\s*·\s*(.+)$")
_ANSWER_RE = re.compile(r"\*\*回答[：:]\*\*[ \t]*([^\n]*)")
_LABEL_RE = re.compile(r"\[(SYS\.2-P\d|SYS\.3-P\d|IFACE-P\d)\]")
_SRC_RE = re.compile(r"(?m)^source_prd:\s*(.+)$")
_PEND_RE = re.compile(r"\[CLQ-PENDING\]")
# PRD 条目 id 形如 REQ-xxx / FR-xxx / NFR-xxx / EXT-xx-xxx（derived_from 引用的行内可定位字面）。
# 取值限定在「PRD 需求条目」前缀白名单内 + 词边界：宽口径 [A-Z]{2,5}-… 会把来源行里的
# 基线文档 ID（SW-ARCH-2026-001 / SW-IF-INDEX / SW-DDD-MOD001 / MOD-030）与产品型号片段
# （C25ZY-TL 里的 ZY-TL）一并当成 PRD 条目 ID → 已答条目被误报 writeback_unmatched（rc=3）。
# 白名单外的一律不计入 prd_ids：宁可让条目落「（PRD 级决策，无单条目锚点）」，
# 也不误判为 derived_from 悬空。
_PRD_ID_RE = re.compile(r"\b(?:REQ|NFR|FR|EXT)-[A-Z0-9]+(?:-[A-Z0-9]+)*\b")


def _parse_answered(text: str) -> list[dict]:
    heads = list(_CLQ_HEAD_RE.finditer(text))
    items = []
    for i, h in enumerate(heads):
        seg = text[h.end(): heads[i + 1].start() if i + 1 < len(heads) else len(text)]
        am = _ANSWER_RE.search(seg)
        ans = (am.group(1).strip() if am else "")
        if ans.strip("_—- ") == "":
            ans = ""
        lm = _LABEL_RE.search(seg)
        # derived_from：条目属性表「来源」行里的 PRD ID（粗体标记可选）
        sm = re.search(r"\*{0,2}来源\*{0,2}\s*\|?\s*\|?\s*\[?[^\n]*", seg)
        ids = _PRD_ID_RE.findall(sm.group(0)) if sm else []
        items.append({
            "clq_id": h.group(1), "title": h.group(2).strip(), "answer": ans,
            "phase_label": lm.group(1) if lm else "",
            "prd_ids": [p for p in ids if p != h.group(1)][:3],
            "pending": bool(_PEND_RE.search(seg)) and not ans,
        })
    return items


def _stage_of(label: str) -> str:
    return label.split("-")[0] if label else "SYS.2"


def run(matrix_dir: str, prd_dir: str, index_out: str, json_out: bool) -> int:
    d = Path(matrix_dir)
    if not d.is_dir():
        return emit({"ok": False, "error": f"matrix_dir_missing: {d}"}, json_out, rc=2)
    answered_files = sorted(d.glob("clq-sys-matrix-*-answered.md"))
    if not answered_files:
        return emit({"ok": False, "error": "answered_matrix_missing",
                     "hint": "先跑 answer-import 固化作答（--goto answer-import）"}, json_out, rc=2)
    src = answered_files[-1]
    text = src.read_text(encoding="utf-8", errors="replace")
    items = _parse_answered(text)
    if not items:
        return emit({"ok": False, "error": f"answered_matrix_unparsable: {src}"}, json_out, rc=2)

    # PRD 可定位性核对：已答条目须能在 prd-*.md 全文中命中其 derived_from PRD ID
    prd_root = Path(prd_dir)
    prd_text = ""
    if prd_root.is_dir():
        for f in sorted(prd_root.glob("prd-*.md")):
            prd_text += f.read_text(encoding="utf-8", errors="replace")
    unmatched = [it["clq_id"] for it in items
                 if it["answer"] and it["prd_ids"] and prd_text
                 and not any(pid in prd_text for pid in it["prd_ids"])]
    if unmatched:
        return emit({
            "ok": False, "stop": "writeback_unmatched", "unmatched": unmatched[:20],
            "hint": "已答条目 derived_from 在 PRD 中定位不到：对账 PRD 结构或条目引用后重跑本步",
        }, json_out, rc=3)

    # 三阶段覆盖率（事实现算）
    stages: dict[str, dict] = {}
    for it in items:
        st = _stage_of(it["phase_label"])
        s = stages.setdefault(st, {"total": 0, "answered": 0})
        s["total"] += 1
        if it["answer"]:
            s["answered"] += 1
    for st, s in stages.items():
        s["open"] = s["total"] - s["answered"]
        s["rate"] = f"{(s['answered'] / s['total'] * 100):.0f}%" if s["total"] else "—"

    rows = []
    for it in items:
        if it["answer"]:
            summary = it["answer"][:40] + ("…" if len(it["answer"]) > 40 else "")
            tgt = ", ".join(it["prd_ids"]) if it["prd_ids"] else "（PRD 级决策，无单条目锚点）"
            rows.append(f"| {it['clq_id']} | {summary} | {tgt} | written |")
    pending_rows = [f"| {it['clq_id']} | {it['phase_label'] or '-'} | {it['title']} |"
                    for it in items if it["pending"]]
    sm = _SRC_RE.search(text)
    tpl = (_ASSETS / "clq-index.md.tpl").read_text(encoding="utf-8")
    rep = {
        "{{matrix_id}}": src.stem.replace("-answered", ""),
        "{{generated_at}}": now(),
        "{{source_matrix}}": str(src),
        "{{total}}": str(len(items)),
        "{{answered}}": str(sum(1 for it in items if it["answer"])),
        "{{open}}": str(sum(1 for it in items if not it["answer"])),
        "{{pending}}": str(len(pending_rows)),
        "{{writeback_rows}}": "\n".join(rows) or "_（无已答条目）_",
        "{{pending_rows}}": "\n".join(pending_rows) or "_（无 pending 项）_",
    }
    for key, val in rep.items():
        tpl = tpl.replace(key, val)
    for st in ("SYS.2", "SYS.3", "IFACE"):
        s = stages.get(st, {"total": 0, "answered": 0, "open": 0, "rate": "—"})
        var = st.replace(".", "").lower()   # SYS.2 → sys2（模板占位小写）
        tpl = tpl.replace("{{%s_total}}" % var, str(s["total"]))
        tpl = tpl.replace("{{%s_answered}}" % var, str(s["answered"]))
        tpl = tpl.replace("{{%s_open}}" % var, str(s["open"]))
        tpl = tpl.replace("{{%s_rate}}" % var, str(s["rate"]))

    out_path = Path(index_out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(tpl, encoding="utf-8")
    return emit({
        "ok": True,
        "source_matrix": str(src),
        "clq_index_md": str(out_path),
        "total": len(items),
        "answered": sum(1 for it in items if it["answer"]),
        "pending": len(pending_rows),
        "coverage": {st: stages.get(st, {"total": 0, "answered": 0, "open": 0, "rate": "—"})
                     for st in ("SYS.2", "SYS.3", "IFACE")},
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="prd-index")
    p.add_argument("--matrix-dir", required=True, help="-answered.md 所在目录（= artifact.answered_matrix）")
    p.add_argument("--prd-dir", required=True, help="PRD 目录（= io.inputs.prd）")
    p.add_argument("--index-out", required=True, help="clq-index.md 输出路径（= artifact.clq_index_md）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.matrix_dir, args.prd_dir, args.index_out, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
