#!/usr/bin/env python3
# strategies/template/gen/run.py
"""gen 策略（provides: template）—— 从 clq_index.json 生成桶级答题模板 + 全局索引（LLM-free 直出）。

旧 scan_clarify.py 的 gen-template 子命令迁移 + 填写保护（含非空 answer 的批次不覆盖重生成）。
模板版式从本 cell assets/ 读（clq-batch.md.tpl / clq-index.md.tpl），渲染函数在 scripts/clq_render.py。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
# 包内落点 scripts/<cap>-<impl>/run.py ↔ <技能根>/templates/<cap>-<impl>/（打包后模板在 templates/ 类型根）
_ASSETS = _HERE.parent.parent / "templates" / _HERE.name
if not _ASSETS.is_dir():          # 源码树直跑回退：<cell>/scripts ↔ <cell>/templates
    _ASSETS = _HERE.parent / "templates"
sys.path.insert(0, str(_HERE))    # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import clq_io  # noqa: E402
import priority_rules  # noqa: E402
import clq_render  # noqa: E402


def run(clq: str, batch_dir: str, index_out: str, inject_run: str, json_out: bool) -> int:
    p = Path(clq)
    if not p.exists():
        return emit({"ok": False, "error": f"clq_index_missing: {p}"}, json_out, rc=2)
    items = clq_io.load_clq_index(p)
    if not items:
        return emit({"ok": False, "error": "clq_index_empty"}, json_out, rc=3)
    bdir = Path(batch_dir)
    bdir.mkdir(parents=True, exist_ok=True)
    by_bucket = clq_io.group_by_bucket(items)

    batch_tpl = (_ASSETS / "clq-batch.md.tpl").read_text(encoding="utf-8")
    index_tpl = (_ASSETS / "clq-index.md.tpl").read_text(encoding="utf-8")

    # default 回写每条 item（供 import 留空=接受默认逻辑使用）
    for c in items:
        c["default"] = clq_render.extract_default(c.get("suggested_question", ""))

    batch_files = []
    protected = 0
    for bucket_id in sorted(by_bucket):
        clqs = by_bucket[bucket_id]
        fp = bdir / f"clq-batch-{bucket_id.lower()}.md"
        if clq_render.batch_has_answer(fp):
            protected += 1          # 已含用户填写 → 不覆盖（数据安全；幂等重入保护）
        else:
            fp.write_text(clq_render.render_batch(batch_tpl, bucket_id, clqs), encoding="utf-8")
        batch_files.append(str(fp))

    clq_io.save_clq_index(items, p)   # 回存含 default 的 clq_index

    summary = priority_rules.summarize_severity(items)
    index_content = clq_render.render_index(
        index_tpl, items, summary, by_bucket, batch_files,
        inject_run or "（由渲染层注入步进器路径）")
    index_path = Path(index_out)
    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_text(index_content, encoding="utf-8")
    return emit({
        "ok": True,
        "clq_index_md": str(index_path),
        "batch_count": len(batch_files),
        "batch_dir": str(bdir),
        "protected_batches": protected,
        "summary": summary,
        "default_available": sum(1 for i in items if i.get("default")),
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="gen")
    p.add_argument("--clq", required=True)
    p.add_argument("--batch-dir", required=True)
    p.add_argument("--index-out", required=True)
    p.add_argument("--inject-run", default=None,
                   help="步进器路径（写进索引/批次尾部的回收指引；缺省写占位）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.clq, args.batch_dir, args.index_out, args.inject_run, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
