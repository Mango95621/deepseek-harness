#!/usr/bin/env python3
"""Verify defect-report AI enhancement anchors in generated reports."""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

REPORT_ANCHORS = (
    "def.summary.responsibility",
    "def.location.statement",
)
SUMMARY_ANCHORS = (
    "batch.common_observations",
    "batch.uncertainties",
    "batch.priority_order",
    "batch.non_def_cases",
    "batch.methodology",
)
IMMUTABLE_SUMMARY_HEADINGS = (
    "## 统计概览",
    "## 缺陷清单",
)
PLACEHOLDER_PATTERNS = (
    "AI 增强占位",
    "待补充",
)
DEFAULT_REPORT_PATTERNS = (
    "责任分类为 `",
    "按 `recommended_next_action` 执行",
    "必须基于 def-ctx",
)
EVIDENCE_REF_PATTERNS = (
    "def-ctx",
    "api_calls",
    "assertions",
    "§3",
    "§5",
    "execution_boundary",
    "classification_basis",
)

REPORT_REQUIRED_LINES = ("判定:", "证据:", "下一步:")
PROCESS_ARTIFACT_PATTERNS = (
    "enhancement*.json",
    "*enhance*.py",
    "*enhancement*.py",
    "temp*enhance*",
    "temp*enhancement*",
)

HEADING_BY_ANCHOR = {
    "def.summary.responsibility": ("### 责任归属特别说明（AI 增强占位）", "### 责任归属特别说明"),
    "def.location.statement": ("### 显著声明（AI 增强占位）", "### 显著声明"),
    "batch.common_observations": ("## 共性观察（待 AI 增强）", "## 共性观察"),
    "batch.uncertainties": ("## 关键不确定性（待 AI 增强）", "## 关键不确定性"),
    "batch.priority_order": ("## 建议优先处理顺序（待 AI 增强）", "## 建议优先处理顺序"),
    "batch.non_def_cases": ("## 未纳入本批 DEF 的非通过用例（待 AI 增强）", "## 未纳入本批 DEF 的非通过用例"),
    "batch.methodology": ("## 方法学说明（待 AI 增强）", "## 方法学说明"),
}


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="ignore")


def anchor_pattern(anchor_id: str) -> re.Pattern[str]:
    return re.compile(
        rf"<!--\s*enhance:begin\s+id={re.escape(anchor_id)}\b[^>]*-->(.*?)<!--\s*enhance:end\s+id={re.escape(anchor_id)}\s*-->",
        re.DOTALL,
    )


def verify_anchor(text: str, anchor_id: str, path: Path, errors: list[str], require_enhanced: bool = False) -> bool:
    matches = anchor_pattern(anchor_id).findall(text)
    if len(matches) != 1:
        errors.append(f"{path}: anchor {anchor_id} count={len(matches)}")
        return False
    body = matches[0].strip()
    if not body:
        errors.append(f"{path}: anchor {anchor_id} is empty")
        return False
    has_placeholder = any(token in body for token in PLACEHOLDER_PATTERNS)
    if require_enhanced and has_placeholder:
        errors.append(f"{path}: anchor {anchor_id} still contains placeholder text")
    if require_enhanced and anchor_id in REPORT_ANCHORS:
        missing = [line for line in REPORT_REQUIRED_LINES if line not in body]
        if missing:
            errors.append(f"{path}: anchor {anchor_id} missing required lines: {', '.join(missing)}")
        if any(pattern in body for pattern in DEFAULT_REPORT_PATTERNS):
            errors.append(f"{path}: anchor {anchor_id} still looks like generated default text")
        if not any(pattern in body for pattern in EVIDENCE_REF_PATTERNS):
            errors.append(f"{path}: anchor {anchor_id} missing concrete evidence references")
    return not has_placeholder


def verify_heading_state(text: str, anchor_id: str, path: Path, errors: list[str], enhanced: bool) -> None:
    pair = HEADING_BY_ANCHOR.get(anchor_id)
    if not pair:
        return
    placeholder_heading, enhanced_heading = pair
    if enhanced and placeholder_heading in text:
        errors.append(f"{path}: anchor {anchor_id} is enhanced but heading still says placeholder")
    if not enhanced and enhanced_heading in text and placeholder_heading not in text:
        errors.append(f"{path}: anchor {anchor_id} heading hides unenhanced placeholder state")


def verify_report(path: Path, errors: list[str], require_enhanced: bool = False) -> None:
    text = read_text(path)
    for anchor_id in REPORT_ANCHORS:
        enhanced = verify_anchor(text, anchor_id, path, errors, require_enhanced=require_enhanced)
        verify_heading_state(text, anchor_id, path, errors, enhanced)
    for required in ("## 基本信息", "## §1 缺陷摘要", "## §5 初步定位与修复建议", "## 追溯与反馈字段"):
        if required not in text:
            errors.append(f"{path}: missing required section {required}")


def verify_summary(path: Path, errors: list[str], require_enhanced: bool = False) -> None:
    text = read_text(path)
    for anchor_id in SUMMARY_ANCHORS:
        enhanced = verify_anchor(text, anchor_id, path, errors, require_enhanced=require_enhanced)
        verify_heading_state(text, anchor_id, path, errors, enhanced)
    for heading in IMMUTABLE_SUMMARY_HEADINGS:
        if heading not in text:
            errors.append(f"{path}: missing immutable heading {heading}")


def verify_no_process_artifacts(batch_dir: Path, errors: list[str]) -> None:
    leftovers: list[Path] = []
    for pattern in PROCESS_ARTIFACT_PATTERNS:
        leftovers.extend(path for path in batch_dir.rglob(pattern) if path.is_file())
    for path in sorted(set(leftovers)):
        errors.append(f"{path}: forbidden AI enhancement process artifact remains")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch-dir", required=True, help="defect-report batch directory")
    parser.add_argument("--require-enhanced", action="store_true", help="fail if placeholder text remains inside enhancement anchors")
    parser.add_argument("--forbid-process-artifacts", action="store_true", help="fail if enhancement JSON or private enhancement scripts remain in the batch directory")
    args = parser.parse_args()

    batch_dir = Path(args.batch_dir).resolve()
    errors: list[str] = []
    if not batch_dir.is_dir():
        raise SystemExit(f"batch dir not found: {batch_dir}")

    reports = sorted(set(batch_dir.glob("def-*/report.md")) | set(batch_dir.glob("DEF-*/report.md")))
    if not reports:
        errors.append(f"{batch_dir}: no def-*/report.md found")
    for report in reports:
        verify_report(report, errors, require_enhanced=args.require_enhanced)

    summaries = sorted(set(batch_dir.glob("defect-summary-*.md")) | set(batch_dir.glob("DEFECT-SUMMARY-*.md")))
    if not summaries:
        errors.append(f"{batch_dir}: no defect-summary-*.md found")
    for summary in summaries:
        verify_summary(summary, errors, require_enhanced=args.require_enhanced)

    if args.forbid_process_artifacts:
        verify_no_process_artifacts(batch_dir, errors)

    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(f"enhancement anchors ok: reports={len(reports)} summaries={len(summaries)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
