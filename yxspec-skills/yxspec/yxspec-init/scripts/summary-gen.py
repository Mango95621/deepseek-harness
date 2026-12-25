#!/usr/bin/env python3
# strategies/summary/gen/run.py
"""gen 策略（provides: summary）—— 从模板生成 parse-summary.md（行为）。

策略 cell 自包含：本文件就是该能力实现（取代 summary-gen cell 的 run.py）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

# M19 self-vendor：策略 cell 自包含，从本 cell 的 assets/ 加载算法 helper（非 share/）。
_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import now, emit  # noqa: E402
import manifest_io  # noqa: E402


def _load_project_config(config_path: str | Path | None = None) -> dict:
    """读 project/config/yxspec.json（纯函数，内联以自包含；不再依赖 shared_ops）。"""
    p = Path(config_path or "project/config/yxspec.json")
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def run(args) -> int:
    mf = Path(args.manifest)
    if not mf.exists():
        return emit({"ok": False, "error": "manifest_missing"}, args.json, rc=2)
    data = manifest_io.load_manifest(mf)
    amb_path = Path(args.amb)
    amb_data = json.loads(amb_path.read_text(encoding="utf-8")) if amb_path.exists() else {"items": []}
    bucket_plan_path = Path(args.bucket_plan)
    bp = json.loads(bucket_plan_path.read_text(encoding="utf-8")) if bucket_plan_path.exists() else {"summary": {}, "buckets": []}

    out = Path(args.out)
    ts = now()
    mode = "FULL"
    project_name = args.project_name or (_load_project_config().get("product_scope") or {}).get("product") or "（未指定）"
    author = args.author or "yxspec-init pipeline"

    lines = []
    lines.append("# 解析摘要 — parse-summary")
    lines.append("")
    lines.append(f"**文档编号：** parse-summary-{ts.replace('-', '').replace(':', '').replace(' ', '-')}")
    lines.append("**类型：** parse_summary")
    lines.append(f"**日期：** {ts}")
    lines.append(f"**项目名称：** {project_name}")
    lines.append(f"**作者：** {author}")
    lines.append("")
    lines.append("---")
    lines.append("")
    lines.append("## 运行模式")
    lines.append("")
    lines.append(f"- **模式**：{mode}")
    lines.append(f"- **首次全量运行时间**：{args.first_full or ts}")
    lines.append(f"- **最近一次运行时间**：{ts}")
    lines.append("")
    lines.append("---")
    lines.append("")
    lines.append("## 文件映射表")
    lines.append("")
    lines.append("> 每条记录对应一个 raw/ 输入文件及其解析状态。增量模式下用于 SHA-256 比对检测变更。")
    lines.append("")
    lines.append("| 原始文件路径 | SHA-256 | 文件类型 | 大小(KB) | 解析状态 | 解析时间 | 解析产物路径 |")
    lines.append("|---|---|---|---|---|---|---|")
    for e in data["entries"]:
        size_kb = f"{e['size'] / 1024:.1f}"
        ext = e["ext"].lstrip(".")
        parsed_rel = e["path"]
        if e["kind"] == "convert":
            parsed_rel = re.sub(r"\.(xlsx|xls|docx|doc|pdf|pptx|ppt)$", ".md", e["path"], flags=re.IGNORECASE)
        status = "success" if e["kind"] != "unknown" else "skipped"
        lines.append(f"| {e['path']} | {e['sha256']} | {ext} | {size_kb} | {status} | {ts} | {parsed_rel} |")
    lines.append("")
    lines.append("---")
    lines.append("")

    bs = bp.get("summary", {})
    lines.append("## 桶并发统计")
    lines.append("")
    lines.append("| 指标 | 值 |")
    lines.append("|---|---|")
    lines.append(f"| 总桶数 | {bs.get('total_buckets', 0)} |")
    lines.append(f"| native 桶 | {bs.get('native_buckets', 0)} |")
    lines.append(f"| convert 桶 | {bs.get('convert_buckets', 0)} |")
    lines.append(f"| attachment 桶 | {bs.get('attachment_buckets', 0)} |")
    lines.append(f"| worker 派发桶 | {bs.get('worker_buckets', 0)} |")
    lines.append("")
    lines.append("---")
    lines.append("")

    lines.append("## 统计概览")
    lines.append("")
    lines.append("| 指标 | 数量 |")
    lines.append("|---|---|")
    lines.append(f"| raw/ 中扫描到的文件总数 | {data['entry_count']} |")
    lines.append(f"| native（直接复制）| {data['kinds']['native']} |")
    lines.append(f"| convert（需转换）| {data['kinds']['convert']} |")
    lines.append(f"| attachment（附件）| {data['kinds']['attachment']} |")
    lines.append(f"| audio（音频资源）| {data['kinds'].get('audio', 0)} |")
    lines.append(f"| unknown（未识别格式）| {data['kinds']['unknown']} |")
    lines.append(f"| 识别到的歧义项数量 | {len(amb_data.get('items', []))} |")
    lines.append("")
    lines.append("---")
    lines.append("")

    lines.append("## 识别到的项目信息")
    lines.append("")
    lines.append(f"- **项目名称**：{project_name}")
    lines.append("- **车辆平台**：(由 sys-elicitation 阶段填充)")
    lines.append("- **ASIL 目标等级**：(待识别)")
    lines.append(f"- **客户**：{_load_project_config().get('customer') or '（待确认）'}")
    lines.append("")
    lines.append("---")
    lines.append("")

    lines.append("## 模糊/缺失项")
    lines.append("")
    items = amb_data.get("items", [])
    if not items:
        lines.append("_无歧义项。_")
    else:
        for amb in items:
            lines.append(f"### {amb['global_id']}")
            lines.append("")
            lines.append(f"- **来源**：{amb['source_path']}" + (f" ({amb['line_hint']})" if amb["line_hint"] else ""))
            lines.append(f"- **类别**：{amb['category']}")
            lines.append(f"- **描述**：{amb['description']}")
            if amb.get("impact"):
                lines.append(f"- **影响**：{amb['impact']}")
            if amb.get("suggested_question"):
                lines.append(f"- **建议澄清问题**：{amb['suggested_question']}")
            lines.append("")
    lines.append("---")
    lines.append("")

    lines.append("## 建议下一步")
    lines.append("")
    next_action = "proceed_to_clarify" if items else "proceed_to_sys_elicitation"
    lines.append(f"- **推荐行动**：{next_action}")
    lines.append(f'- **需要澄清**：{"true" if items else "false"}')
    if items:
        amb_ids = ", ".join(a["global_id"] for a in items[:10]) + ("..." if len(items) > 10 else "")
        lines.append(f"- **澄清项列表**：{amb_ids}")
    lines.append("")

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines), encoding="utf-8")
    return emit({"ok": True, "summary": str(out), "mode": mode, "amb_count": len(items)}, args.json)


def build_parser():
    p = argparse.ArgumentParser(prog="gen")
    p.add_argument("--manifest", required=True, help="= artifact.manifest")
    p.add_argument("--amb", required=True, help="= artifact.amb_index")
    p.add_argument("--bucket-plan", required=True, help="= artifact.bucket_plan")
    p.add_argument("--out", required=True, help="= artifact.parse_summary")
    p.add_argument("--project-name")
    p.add_argument("--author")
    p.add_argument("--first-full")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
