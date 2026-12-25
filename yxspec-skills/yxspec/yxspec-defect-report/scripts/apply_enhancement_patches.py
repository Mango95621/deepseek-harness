#!/usr/bin/env python3
"""Apply AI enhancement patches for defect-report outputs.

The script is intentionally deterministic: AI writes a JSON patch file, this tool
applies only anchor-body replacements and heading state updates. It never rewrites
other report or summary content.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

REPORT_REQUIRED_LINES = ("判定:", "证据:", "下一步:")
REPORT_ANCHORS = ("def.summary.responsibility", "def.location.statement")
SUMMARY_ANCHORS = (
    "batch.common_observations",
    "batch.uncertainties",
    "batch.priority_order",
    "batch.non_def_cases",
    "batch.methodology",
)
ALLOWED_PATCH_KEYS = {"path", "anchor_id", "replacement", "evidence_refs"}
PLACEHOLDER_PATTERNS = ("AI 增强占位", "待补充")
ANCHOR_RE_TPL = r"(<!--\s*enhance:begin\s+id={anchor}\b[^>]*-->)(.*?)(<!--\s*enhance:end\s+id={anchor}\s*-->)"
HEADING_BY_ANCHOR = {
    "def.summary.responsibility": ("### 责任归属特别说明（AI 增强占位）", "### 责任归属特别说明"),
    "def.location.statement": ("### 显著声明（AI 增强占位）", "### 显著声明"),
    "batch.common_observations": ("## 共性观察（待 AI 增强）", "## 共性观察"),
    "batch.uncertainties": ("## 关键不确定性（待 AI 增强）", "## 关键不确定性"),
    "batch.priority_order": ("## 建议优先处理顺序（待 AI 增强）", "## 建议优先处理顺序"),
    "batch.non_def_cases": ("## 未纳入本批 DEF 的非通过用例（待 AI 增强）", "## 未纳入本批 DEF 的非通过用例"),
    "batch.methodology": ("## 方法学说明（待 AI 增强）", "## 方法学说明"),
}
IMMUTABLE_MARKERS = (
    "## 基本信息",
    "## 统计概览",
    "## 缺陷清单",
)


def load_patch_file(path: Path) -> list[dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or "patches" not in data:
        raise SystemExit("patch file must be an object with a patches array")
    patches = data.get("patches")
    if not isinstance(patches, list):
        raise SystemExit("patches must be an array")
    return patches


def validate_patch(patch: dict[str, Any], batch_dir: Path) -> tuple[Path, str, str]:
    if not isinstance(patch, dict):
        raise ValueError("patch entry must be an object")
    unknown = set(patch) - ALLOWED_PATCH_KEYS
    if unknown:
        raise ValueError(f"patch contains unknown keys: {', '.join(sorted(unknown))}")
    rel_path = str(patch.get("path") or "").strip()
    anchor_id = str(patch.get("anchor_id") or "").strip()
    replacement = str(patch.get("replacement") or "").strip()
    if not rel_path or not anchor_id or not replacement:
        raise ValueError("patch requires path, anchor_id and non-empty replacement")
    target = (batch_dir / rel_path).resolve()
    try:
        target.relative_to(batch_dir.resolve())
    except ValueError as exc:
        raise ValueError(f"patch path escapes batch_dir: {rel_path}") from exc
    if not target.is_file():
        raise ValueError(f"patch target not found: {rel_path}")
    if any(token in replacement for token in PLACEHOLDER_PATTERNS):
        raise ValueError(f"replacement still contains placeholder text: {rel_path} {anchor_id}")
    if "enhance:" in replacement:
        raise ValueError(f"replacement must not include enhancement anchor comments: {rel_path} {anchor_id}")
    if anchor_id.startswith("def."):
        missing = [line for line in REPORT_REQUIRED_LINES if line not in replacement]
        if missing:
            raise ValueError(f"report anchor missing required lines {missing}: {rel_path} {anchor_id}")
        refs = patch.get("evidence_refs") or []
        if not refs:
            raise ValueError(f"report patch must provide evidence_refs: {rel_path} {anchor_id}")
    return target, anchor_id, replacement


def validate_strict_coverage(validated: list[tuple[Path, str, str]], batch_dir: Path) -> list[str]:
    errors: list[str] = []
    coverage: dict[Path, set[str]] = {}
    for target, anchor_id, _replacement in validated:
        coverage.setdefault(target.resolve(), set()).add(anchor_id)

    for report in sorted(set(batch_dir.glob("def-*/report.md")) | set(batch_dir.glob("DEF-*/report.md"))):
        missing = set(REPORT_ANCHORS) - coverage.get(report.resolve(), set())
        if missing:
            errors.append(f"{report}: strict coverage missing {', '.join(sorted(missing))}")

    summaries = sorted(set(batch_dir.glob("defect-summary-*.md")) | set(batch_dir.glob("DEFECT-SUMMARY-*.md")))
    if not summaries:
        errors.append(f"{batch_dir}: strict coverage found no defect summary")
    for summary in summaries:
        missing = set(SUMMARY_ANCHORS) - coverage.get(summary.resolve(), set())
        if missing:
            errors.append(f"{summary}: strict coverage missing {', '.join(sorted(missing))}")
    return errors


def apply_patch(target: Path, anchor_id: str, replacement: str) -> None:
    text = target.read_text(encoding="utf-8")
    pattern = re.compile(ANCHOR_RE_TPL.format(anchor=re.escape(anchor_id)), re.DOTALL)
    if len(pattern.findall(text)) != 1:
        raise ValueError(f"anchor count is not 1: {target} {anchor_id}")
    before_markers = {marker: text.count(marker) for marker in IMMUTABLE_MARKERS}
    new_text = pattern.sub(lambda m: f"{m.group(1)}\n{replacement}\n{m.group(3)}", text)
    heading = HEADING_BY_ANCHOR.get(anchor_id)
    if heading:
        placeholder, enhanced = heading
        new_text = new_text.replace(placeholder, enhanced)
    after_markers = {marker: new_text.count(marker) for marker in IMMUTABLE_MARKERS}
    if before_markers != after_markers:
        raise ValueError(f"immutable marker count changed: {target} {anchor_id}")
    target.write_text(new_text, encoding="utf-8")


# ── Fix #1: AI增强判定回写 def-ctx.json ──────────────────────────────────
# 增强 patches apply 后，扫描每个 DEF report.md 的 §1 增强锚点，
# 解析"判定:"行提取 responsibility_class + confidence，若与 def-ctx.json
# 的机判值冲突且 confidence>=medium，回写覆盖，使下游 SQT-DR 生成时使用
# AI 纠正后的分类而非原始机判。

CLASSIFICATION_TOKENS = {"app_code", "test_case", "test_script", "test_env", "uncertain", "blocked_by_uf"}
ENHANCED_CLASS_RE = re.compile(r"判定:\s*(app_code|test_case|test_script|test_env|uncertain|blocked_by_uf)")
CONFIDENCE_RE = re.compile(r"confidence\s*=\s*(high|medium|low)", re.IGNORECASE)


def _parse_enhanced_classification(report_text: str) -> tuple[str | None, str | None]:
    """Extract classification and confidence from enhanced def.summary.responsibility anchor."""
    anchor_pattern = re.compile(
        r"<!--\s*enhance:begin\s+id=def\.summary\.responsibility\b[^>]*-->"
        r"(.*?)"
        r"<!--\s*enhance:end\s+id=def\.summary\.responsibility\s*-->",
        re.DOTALL,
    )
    m = anchor_pattern.search(report_text)
    if not m:
        return None, None
    block = m.group(1)
    class_m = ENHANCED_CLASS_RE.search(block)
    conf_m = CONFIDENCE_RE.search(block)
    classification = class_m.group(1) if class_m else None
    confidence = conf_m.group(1).lower() if conf_m else None
    return classification, confidence


def sync_def_ctx_from_enhancements(batch_dir: Path) -> int:
    """Read enhanced report.md files, write back classification changes to def-ctx.json."""
    ctx_path = batch_dir / "def-ctx.json"
    if not ctx_path.is_file():
        print(f"WARNING: def-ctx.json not found at {ctx_path}, skip sync", file=sys.stderr)
        return 0

    ctx = json.loads(ctx_path.read_text(encoding="utf-8"))
    defects = ctx.get("defects", [])
    defect_by_id: dict[str, dict] = {d["def_id"]: d for d in defects}

    updated = 0
    for report_path in sorted(set(batch_dir.glob("def-*/report.md")) | set(batch_dir.glob("DEF-*/report.md"))):
        def_id = report_path.parent.name.split("_")[0].lower()
        d = defect_by_id.get(def_id)
        if not d:
            continue

        report_text = report_path.read_text(encoding="utf-8", errors="ignore")
        enhanced_cls, enhanced_conf = _parse_enhanced_classification(report_text)
        if not enhanced_cls or not enhanced_conf:
            continue

        original_cls = d.get("responsibility_class", "uncertain")
        if enhanced_cls == original_cls:
            continue
        if enhanced_conf not in ("high", "medium"):
            continue

        old_cls = original_cls
        old_conf = d.get("responsibility_confidence", "low")
        d["responsibility_class"] = enhanced_cls
        d["responsibility_confidence"] = enhanced_conf
        d["responsibility_reason"] = (
            f"AI增强回写覆盖: 机判={old_cls}({old_conf}) → 增强判定={enhanced_cls}({enhanced_conf})；"
            f"增强原文见 {report_path.relative_to(batch_dir).as_posix()} §1 责任归属特别说明"
        )
        updated += 1
        print(f"SYNC: {def_id} {old_cls}({old_conf}) → {enhanced_cls}({enhanced_conf})")

    if updated:
        ctx_path.write_text(json.dumps(ctx, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"def-ctx.json updated: {updated} DEF(s) classification changed")
    else:
        print("def-ctx.json: no classification changes from AI enhancement")
    return updated


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch-dir", required=False, help="defect-report batch directory")
    parser.add_argument("--patch-file", help="JSON patch file generated by AI")
    parser.add_argument("--emit-template", action="store_true", help="print the bundled example patch JSON and exit")
    parser.add_argument("--strict-coverage", action="store_true", help="require this patch file to cover all DEF and summary anchors")
    parser.add_argument("--sync-def-ctx", action="store_true", help="after applying patches, sync AI-enhanced classification back to def-ctx.json")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if args.emit_template:
        # v5：cell 内 references/ 保持同名（源包内 references/ → cell references/，逐字同源）
        template = Path(__file__).resolve().parents[1] / "references" / "enhancement-patches.example.json"
        print(template.read_text(encoding="utf-8"))
        return 0
    if not args.batch_dir:
        raise SystemExit("--batch-dir is required unless --emit-template is set")
    batch_dir = Path(args.batch_dir).resolve()
    if not batch_dir.is_dir():
        raise SystemExit(f"batch dir not found: {batch_dir}")

    # --sync-def-ctx standalone: only need batch-dir, no patch-file needed
    if args.sync_def_ctx and not args.patch_file:
        updated = sync_def_ctx_from_enhancements(batch_dir)
        return 0 if updated >= 0 else 1

    if not args.patch_file:
        raise SystemExit("--patch-file is required unless --emit-template or --sync-def-ctx is set")
    patches = load_patch_file(Path(args.patch_file).resolve())
    validated: list[tuple[Path, str, str]] = []
    errors: list[str] = []
    for idx, patch in enumerate(patches, 1):
        try:
            validated.append(validate_patch(patch, batch_dir))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"patch[{idx}]: {exc}")
    if args.strict_coverage and not errors:
        errors.extend(validate_strict_coverage(validated, batch_dir))
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    if args.dry_run:
        print(f"dry-run ok: patches={len(validated)}")
        return 0
    for target, anchor_id, replacement in validated:
        apply_patch(target, anchor_id, replacement)
    print(f"applied enhancement patches: {len(validated)}")

    if args.sync_def_ctx:
        sync_def_ctx_from_enhancements(batch_dir)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
