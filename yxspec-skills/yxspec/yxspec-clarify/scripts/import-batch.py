#!/usr/bin/env python3
# strategies/import/batch/run.py
"""batch 策略（provides: import）—— 解析 batches/ 已填答题模板，回填 clq_index.json + 刷新 clq-index.md。

旧 scan_clarify.py 的 import-answers 子命令迁移 + 半停止语义：无任何填写痕迹 → rc=3
（batches_no_answers，等用户填写——这是设计内停步，非故障）。
占位过滤/答案解析与 gen 实现同源（clq_render.strip_placeholder，"已填答案不被清空"）。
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
import clq_io  # noqa: E402
import priority_rules  # noqa: E402
import clq_render  # noqa: E402
from clq_render import strip_placeholder  # noqa: E402


def _parse_batch_answers(text: str):
    """yield (clq_id, answer, confidence) 三元组。"""
    block_re = re.compile(
        r"##\s+(CLQ-\d+)[^\n]*\n(.*?)(?=\n##\s+CLQ-|\Z)",
        re.DOTALL,
    )
    for m in block_re.finditer(text):
        clq_id = m.group(1)
        body = m.group(2)
        # 容错用户填写格式：`- **answer**: x` / `- **answer** : x` / `- **answer** x`
        # （冒号可选、中英文冒号、**answer** 与冒号间允许空格）；
        # 模板自带的 `(留空=接受默认…)` 父注先跳过再取答案文本（中英文括号均容错，
        # 与 clq_render._ANSWER_LINE_RE 同源；strip_placeholder 仍作残留前缀兜底）。
        ans_m = re.search(
            r"(?:^|\n)[ \t]*-[ \t]*\*\*answer\*\*[ \t]*(?:[（(][^）)\n]*[）)])?[ \t]*[:：]?[ \t]*([^\n]*)",
            body)
        # confidence 行后若直接跟分隔线/标题（块体延伸到下一个 CLQ 或文件尾时，末尾的 `---`
        # 会被 `[^\n]*` 当值收走），说明本行留空——显式排除这些非值形态。
        conf_m = re.search(r"(?:^|\n)[ \t]*-[ \t]*\*\*confidence\*\*[ \t]*:[ \t]*([^\n]*)", body)
        conf = conf_m.group(1).strip() if conf_m else ""
        if not conf or re.fullmatch(r"-{3,}", conf) or conf.startswith(("#", ">", "|", "`")):
            conf = ""
        answer = strip_placeholder(ans_m.group(1).strip() if ans_m else "")
        # 同 confidence 的分隔线防护：answer 行留空且后随 `---`/标题时不算填写痕迹
        if re.fullmatch(r"-{3,}", answer) or answer.startswith(("#", ">", "|", "`")):
            answer = ""
        yield clq_id, answer, conf


def run(clq: str, batch_dir: str, index_out: str, answered_by: str,
        inject_run: str, json_out: bool) -> int:
    p = Path(clq)
    if not p.exists():
        return emit({"ok": False, "error": f"clq_index_missing: {p}"}, json_out, rc=2)
    items = clq_io.load_clq_index(p)
    idx_map = {it["clq_id"]: it for it in items}

    bdir = Path(batch_dir)
    # canonical 小写去重（Windows 大小写不敏感文件系统兜底）
    _seen_batch: dict[str, Path] = {}
    for _bf in (bdir.glob("clq-batch-*.md") if bdir.is_dir() else []):
        _seen_batch[str(_bf).lower()] = _bf
    batch_files = sorted(_seen_batch.values(), key=lambda x: str(x))
    if not batch_files:
        return emit({"ok": False, "error": "batch_dir_empty",
                     "batch_dir": str(bdir)}, json_out, rc=3)

    default_accepted = 0
    explicit = 0
    skipped = 0
    deferred = 0
    errors = []

    for fp in batch_files:
        text = fp.read_text(encoding="utf-8")
        for clq_id, answer, confidence in _parse_batch_answers(text):
            if clq_id not in idx_map:
                errors.append({"file": str(fp), "clq_id": clq_id, "reason": "clq_not_in_index"})
                continue
            it = idx_map[clq_id]
            ans_clean = (answer or "").strip()
            low = ans_clean.lower()
            default_val = it.get("default", "")

            if low == "skip":
                it["status"] = "skipped"
                it["answer"] = ""
                it["answer_confidence"] = "skip"
                skipped += 1
            elif low == "deferred":
                it["status"] = "deferred"
                it["answer"] = ""
                deferred += 1
            elif ans_clean == "":
                # 留空 = 接受默认推荐（柔性模式）；无 default 又留空 → open（未处理）
                if default_val:
                    it["status"] = "answered"
                    it["answer"] = default_val
                    it["answer_confidence"] = "default_accepted"
                    it["answered_at"] = now()
                    it["answered_by"] = answered_by or "unknown"
                    default_accepted += 1
                else:
                    continue
            else:
                it["status"] = "answered"
                it["answer"] = ans_clean
                it["answer_confidence"] = (confidence or "").strip() or "medium"
                it["answered_at"] = now()
                it["answered_by"] = answered_by or "unknown"
                explicit += 1

    # 半停止闸（与旧命令人工判定对齐——「至少一个模板含非空 answer 行」）：显式填写/跳过/推迟
    # 才算用户填写痕迹；留空触发的 default_accepted 不算（否则刚生成的模板首轮即被空导入）
    if explicit + skipped + deferred == 0:
        return emit({
            "ok": False,
            "stop": "batches_no_answers",
            "batch_files": len(batch_files),
            "default_pending": default_accepted,
            "hint": "答题模板未填写：向用户复述分发物路径与 blocking 分布，等填写后 --goto clq-import 重入",
        }, json_out, rc=3)

    clq_io.save_clq_index(items, p)
    summary = priority_rules.summarize_severity(items)
    by_bucket = clq_io.group_by_bucket(items)
    index_content = clq_render.render_index(
        (_ASSETS / "clq-index.md.tpl").read_text(encoding="utf-8"),
        items, summary, by_bucket, [str(f) for f in batch_files],
        inject_run or "（由渲染层注入步进器路径）")
    index_path = Path(index_out)
    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_text(index_content, encoding="utf-8")

    remaining_blocking = [i for i in items
                          if i["severity"] == "blocking" and i["status"] == "open"]
    return emit({
        "ok": True,
        "explicit_count": explicit,
        "default_accepted_count": default_accepted,
        "skipped_count": skipped,
        "deferred_count": deferred,
        "remaining_blocking_open": len(remaining_blocking),
        "clq_index_md": str(index_path),
        "errors": errors[:10],
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="batch")
    p.add_argument("--clq", required=True)
    p.add_argument("--batch-dir", required=True)
    p.add_argument("--index-out", required=True)
    p.add_argument("--answered-by", default=None)
    p.add_argument("--inject-run", default=None,
                   help="步进器路径（写进索引回收指引；缺省写占位）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.clq, args.batch_dir, args.index_out, args.answered_by,
               args.inject_run, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
