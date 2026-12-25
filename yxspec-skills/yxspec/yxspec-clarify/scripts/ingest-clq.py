#!/usr/bin/env python3
# strategies/ingest/clq/run.py
"""clq 策略（provides: ingest）—— amb_index.json → clq_index.json（编号 + 继承 + 规则打标）。

旧 scan_clarify.py 的 ingest + priority 两子命令合一：priority 只更新同文件字段（无独立产物），
随编号一次成序。策略 cell 自包含，纯行为函数（--amb/--out 由 strategy.md 传入，零默认值）。
规则来源链（上游 source 语义）：--config → product.yaml clq_priority_rules →
assets/partition-fallback.json → 框架内置语义默认（见 priority_rules 模块头）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import clq_io  # noqa: E402
import priority_rules  # noqa: E402


def run(amb: str, out: str, configs: list[str] | None, json_out: bool) -> int:
    # 规则来源链：--config（可多传）→ product.yaml clq_priority_rules → assets/partition-fallback.json → 框架内置语义默认
    priority_rules.configure(configs)
    amb_path = Path(amb)
    if not amb_path.exists():
        return emit({"ok": False, "error": f"amb_index_missing: {amb_path}"}, json_out, rc=2)
    amb_data = json.loads(amb_path.read_text(encoding="utf-8"))
    amb_items = amb_data.get("items", [])
    if not amb_items:
        return emit({"ok": False, "error": "no_amb_items"}, json_out, rc=3)

    out_path = Path(out)
    # 加载既有 clq_index 做继承（按 derived_from=AMB-NNN 建索引）；不存在 = 首轮全新编号
    old_by_amb: dict = {}
    max_clq_seq = 0
    if out_path.exists():
        try:
            for it in clq_io.load_clq_index(out_path):
                amb_id = it.get("derived_from")
                if amb_id:
                    old_by_amb[amb_id] = it
                m = re.match(r"CLQ-(\d+)", it.get("clq_id", ""))
                if m:
                    max_clq_seq = max(max_clq_seq, int(m.group(1)))
        except Exception:
            old_by_amb = {}
            max_clq_seq = 0

    items = []
    inherited = 0
    new_allocated = 0
    for a in amb_items:
        amb_id = a["global_id"]
        old = old_by_amb.get(amb_id)
        if old is not None:
            # 继承：保留 clq_id/severity/audience/clq_category/status/answer 等，刷新 AMB 侧字段
            merged = dict(old)
            merged.update({
                "derived_from": amb_id,
                "bucket_id": a["bucket_id"],
                "local_id": a.get("local_id", merged.get("local_id", "")),
                "source_path": a["source_path"],
                "line_hint": a.get("line_hint", merged.get("line_hint", "")),
                "category": a["category"],
                "description": a["description"],
                "impact": a.get("impact", merged.get("impact", "")),
                "suggested_question": a.get("suggested_question", merged.get("suggested_question", "")),
            })
            items.append(merged)
            inherited += 1
        else:
            max_clq_seq += 1
            items.append({
                "clq_id": f"CLQ-{max_clq_seq:04d}",
                "derived_from": amb_id,
                "bucket_id": a["bucket_id"],
                "local_id": a.get("local_id", ""),
                "source_path": a["source_path"],
                "line_hint": a.get("line_hint", ""),
                "category": a["category"],
                "description": a["description"],
                "impact": a.get("impact", ""),
                "suggested_question": a.get("suggested_question", ""),
                "default": "",
                "severity": None,
                "audience": None,
                "clq_category": None,
                "status": "open",
                "answer": "",
                "answer_confidence": "",
                "answered_at": "",
                "answered_by": "",
            })
            new_allocated += 1

    # 规则打标（旧 priority 子命令）：全量重打（规则升级时重跑即刷新；severity 不进继承白名单）
    for it in items:
        it["severity"] = priority_rules.infer_severity(it)
        it["audience"] = priority_rules.infer_audience(it)
        it["clq_category"] = priority_rules.infer_category(it)

    clq_io.save_clq_index(items, out_path)
    return emit({
        "ok": True,
        "clq_index": str(out_path),
        "clq_count": len(items),
        "inherited": inherited,
        "new_allocated": new_allocated,
        "severity": priority_rules.summarize_severity(items),
        "source_amb": str(amb_path),
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="clq")
    p.add_argument("--amb", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--config", action="append", default=None,
                   help="规则来源覆盖（可多传，按序取首个含规则键的层；缺省走 yxspec.json → assets/partition-fallback.json）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.amb, args.out, args.config, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
