"""clq_render — CLQ 答题模板/全局索引的 Markdown 渲染（gen 与 batch 两策略共用，随各自 assets 自包含 vendored）。

渲染规则与旧 scan_clarify.py 的 _render_* 系列对齐；回收指引改指 v5 clarify 命令的步进器重入口径。
"""
from __future__ import annotations

import re
from pathlib import Path

from yxspec_common import now


def extract_default(question: str) -> str:
    """从 suggested_question 末尾解析『默认推荐: ...』段，返回默认值字符串。"""
    if not question:
        return ""
    m = re.search(r"[—\-]\s*默认推荐\s*[:：]\s*(.+?)(?:\n|$)", question)
    if m:
        return m.group(1).strip()
    m = re.search(r"默认推荐\s*[:：]\s*(.+?)(?:\n|$)", question)
    if m:
        return m.group(1).strip()
    return ""


# 模板占位前缀：`- **answer** (留空=接受默认, skip=跳过, deferred=推迟): <答案>`。
# 用户在冒号后填写时捕获组仍带占位前缀；只有「占位串（含冒号）后无任何内容」才是未填，
# 其余情况应剥掉前缀保留真实答案（上游 SI-01：原 startswith 判断会把已填答案整体清空）。
# 中英文括号均容错（防用户复制改写为全角括号后前缀不被剥离）。
PLACEHOLDER_RE = re.compile(r"^[（(]留空=接受默认[^）)]*[）)][:：]\s*")


def strip_placeholder(answer: str) -> str:
    """占位过滤三分支：整条即占位串 → 未填（返回空）；带占位前缀 → 剥前缀取真值；其余原样。"""
    if answer and PLACEHOLDER_RE.fullmatch(answer):
        return ""
    if answer:
        return PLACEHOLDER_RE.sub("", answer).strip()
    return ""


# 模板行 `- **answer** (留空=接受默认, skip=跳过, deferred=推迟): x` 含父注提示，
# 解析时先跳过可选的 (…) 父注（中英文括号均容错）再取冒号后的答案文本，
# 防止父注被误捕获并判为未填；strip_placeholder 仍作残留前缀的兜底剥离。
_ANSWER_LINE_RE = re.compile(
    r"(?:^|\n)[ \t]*-[ \t]*\*\*answer\*\*[ \t]*(?:[（(][^）)\n]*[）)])?[ \t]*[:：]?[ \t]*([^\n]*)"
)


def batch_has_answer(path: Path) -> bool:
    """批次文件是否已含用户填写痕迹（非占位的非空 answer 行）。"""
    if not path.exists():
        return False
    text = path.read_text(encoding="utf-8")
    for m in _ANSWER_LINE_RE.finditer(text):
        if strip_placeholder(m.group(1).strip()):
            return True
    return False


def render_clq_block(c: dict) -> str:
    default = c.get("default") or "(暂无推荐)"
    status = c.get("status", "open")
    answer = c.get("answer", "")
    confidence = c.get("answer_confidence", "")
    answered_by = c.get("answered_by", "")

    def _bullets(ans_line: str, conf_line: str) -> str:
        return (
            f"- **来源**：`{c['source_path']}` ({c['line_hint']})\n"
            f"- **追溯**：{c['derived_from']} / {c['local_id']}\n"
            f"- **描述**：{c['description']}\n"
            f"- **影响**：{c['impact']}\n"
            f"- **提问对象**：{c['audience']}\n"
            f"- **问题**：{c['suggested_question'] or '(待补)'}\n"
            f"- **default**: {default}\n"
            f"{ans_line}\n{conf_line}"
        )

    title = f"## {c['clq_id']}  [{c['severity']}]  [{c['category']}]"
    if status == "answered":
        marker = "✅ 已回答"
        if confidence == "default_accepted":
            marker += "（接受默认）"
        elif confidence == "batch_code_wins":
            marker += "（编排器批量应答 — 以代码为准）"
        return (f"{title}  {marker}\n\n"
                + _bullets(f"- **answer** (留空=接受默认, skip=跳过, deferred=推迟): {answer}",
                           f"- **confidence**: {confidence}\n- **answered_by**: {answered_by}"))
    if status in ("skipped", "deferred"):
        marker = "⏭ 已跳过" if status == "skipped" else "⏸ 推迟"
        return (f"{title}  {marker}\n\n"
                + _bullets(f"- **answer** (留空=接受默认, skip=跳过, deferred=推迟): {status}",
                           "- **confidence**: \n"))
    return (f"{title}\n\n"
            + _bullets("- **answer** (留空=接受默认, skip=跳过, deferred=推迟): ",
                       "- **confidence**: \n"))


def render_batch(tpl: str, bucket_id: str, clqs: list[dict]) -> str:
    by_sev = {"blocking": [], "important": [], "minor": []}
    for c in sorted(clqs, key=lambda x: x["clq_id"]):
        by_sev.setdefault(c["severity"], []).append(c)

    def _render_section(clq_list):
        if not clq_list:
            return "_本段无条目。_\n"
        return "\n".join(render_clq_block(c) for c in clq_list)

    return tpl.format(
        bucket_id=bucket_id,
        clq_count=len(clqs),
        blocking_count=len(by_sev["blocking"]),
        important_count=len(by_sev["important"]),
        minor_count=len(by_sev["minor"]),
        generated_at=now(),
        blocking_blocks=_render_section(by_sev["blocking"]),
        important_blocks=_render_section(by_sev["important"]),
        minor_blocks=_render_section(by_sev["minor"]),
    )


def render_index(tpl: str, items, summary, by_bucket, batch_files, inject_run: str) -> str:
    answered = sum(1 for i in items if i["status"] == "answered")
    open_total = sum(1 for i in items if i["status"] == "open")
    skipped = sum(1 for i in items if i["status"] == "skipped")
    deferred = sum(1 for i in items if i["status"] == "deferred")
    open_blocking = sum(1 for i in items
                        if i["severity"] == "blocking" and i["status"] == "open")

    lines = []
    lines.append("")
    lines.append("## 总体统计")
    lines.append("")
    lines.append("| 指标 | 值 |")
    lines.append("|---|---|")
    lines.append(f"| 总 CLQ 条数 | {len(items)} |")
    lines.append(f"| blocking | {summary['blocking']} |")
    lines.append(f"| important | {summary['important']} |")
    lines.append(f"| minor | {summary['minor']} |")
    lines.append(f"| 覆盖桶数 | {len(by_bucket)} |")
    lines.append(f"| 答题批次文件数 | {len(batch_files)} |")
    lines.append("")
    lines.append("## 应答状态")
    lines.append("")
    lines.append("| 状态 | 数量 |")
    lines.append("|---|---|")
    lines.append(f"| ✅ 已回答 (answered) | {answered} |")
    lines.append(f"| ⬜ 待回答 (open) | {open_total} |")
    lines.append(f"| ⏭ 已跳过 (skipped) | {skipped} |")
    lines.append(f"| ⏸ 推迟 (deferred) | {deferred} |")
    lines.append(f"| ⚠ blocking 待回答 | {open_blocking} |")
    lines.append("")
    lines.append("## 按桶拆分（答题批次）")
    lines.append("")
    lines.append("> blocking/important/minor 列分子=待答(open)、分母=该 severity 总数；批次状态：✅ 已全部处理 / ◐ 部分待答 / ⬜ 全部待答")
    lines.append("")
    lines.append("| bucket_id | CLQ 总数 | 已答 | 待答 | blocking 待答 | important 待答 | minor 待答 | 批次状态 | 批次文件 |")
    lines.append("|---|---|---|---|---|---|---|---|---|")
    for bid in sorted(by_bucket):
        clqs = by_bucket[bid]
        total = len(clqs)
        b_total = sum(1 for c in clqs if c["severity"] == "blocking")
        i_total = sum(1 for c in clqs if c["severity"] == "important")
        m_total = sum(1 for c in clqs if c["severity"] == "minor")
        b_open = sum(1 for c in clqs if c["severity"] == "blocking" and c["status"] == "open")
        i_open = sum(1 for c in clqs if c["severity"] == "important" and c["status"] == "open")
        m_open = sum(1 for c in clqs if c["severity"] == "minor" and c["status"] == "open")
        bucket_answered = sum(1 for c in clqs if c["status"] == "answered")
        bucket_open = sum(1 for c in clqs if c["status"] == "open")
        if bucket_open == 0:
            badge = "✅"
        elif bucket_answered == 0:
            badge = "⬜"
        else:
            badge = "◐"
        fp = f"batches/clq-batch-{bid.lower()}.md"
        lines.append(
            f"| {bid} | {total} | {bucket_answered} | {bucket_open} | "
            f"{b_open}/{b_total} | {i_open}/{i_total} | {m_open}/{m_total} | "
            f"{badge} | [{fp}](./{fp}) |"
        )
    lines.append("")
    lines.append("## Blocking 项速览（仍待回答前 20 条）")
    lines.append("")
    lines.append("| CLQ-ID | bucket | 来源 | 问题摘要 |")
    lines.append("|---|---|---|---|")
    open_blocking_items = [c for c in items
                           if c["severity"] == "blocking" and c["status"] == "open"]
    if open_blocking_items:
        for c in open_blocking_items[:20]:
            desc = c["suggested_question"] or c["description"]
            desc = desc.replace("\n", " ").replace("|", "／")[:80]
            src = c["source_path"].split("/")[-1][:40]
            lines.append(f"| {c['clq_id']} | {c['bucket_id']} | {src} | {desc} |")
    else:
        lines.append("| _所有 blocking 项已处理_ | | | |")
    lines.append("")
    lines.append("## 使用说明")
    lines.append("")
    lines.append("1. 优先打开\"批次状态 ⬜ 或 ◐\"的桶（仍有 open 项需要决策）")
    lines.append("2. 已标 ✅ 的桶里 CLQ 会显示\"✅ 已回答（编排器批量应答 — 以代码为准）\"，无需重答")
    lines.append("3. open 项可三种填法：")
    lines.append("   - `answer:` 留空 → 自动接受 default 推荐值（confidence=default_accepted）")
    lines.append("   - `answer: <自定义文字>` → 覆盖默认")
    lines.append("   - `answer: skip` / `deferred` → 跳过 / 推迟")
    lines.append(f"4. 收齐后重入 clarify 命令回收段：`python3 {inject_run} --stage clarify --goto clq-import`")
    lines.append("")
    amb_count = len({i.get("derived_from") for i in items if i.get("derived_from")}) or len(items)
    return tpl.format(
        generated_at=now(),
        total=len(items),
        amb_count=amb_count,
        blocking=summary["blocking"],
        important=summary["important"],
        minor=summary["minor"],
        body="\n".join(lines),
    )
