#!/usr/bin/env python3
# strategies/apply/back/run.py
"""back 策略（provides: apply）—— 已答 CLQ 写回 parsed/ 副本 Clarification Notes 段。

旧 scan_clarify.py 的 apply-back 子命令迁移。只动 Notes 段 AMB 行，答案完整不截断。
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import clq_io  # noqa: E402


def run(clq: str, parsed: str, json_out: bool) -> int:
    p = Path(clq)
    if not p.exists():
        return emit({"ok": False, "error": f"clq_index_missing: {p}"}, json_out, rc=2)
    items = clq_io.load_clq_index(p)
    parsed_root = Path(parsed)
    if not parsed_root.is_dir():
        return emit({"ok": False, "error": f"parsed_root_not_found: {parsed_root}"}, json_out, rc=2)

    answered = [it for it in items if it["status"] == "answered"]
    by_file: dict[str, list] = {}
    for it in answered:
        by_file.setdefault(it["source_path"], []).append(it)

    touched, skipped = [], []
    for rel_path, clqs in sorted(by_file.items()):
        target = parsed_root / rel_path
        if not target.exists():
            # .xlsx → .md 转换场景：副本后缀已是 .md
            candidate = target.with_suffix(".md")
            if candidate.exists():
                target = candidate
            else:
                skipped.append({"path": rel_path, "reason": "parsed_missing"})
                continue
        if target.suffix.lower() != ".md":
            skipped.append({"path": rel_path, "reason": "not_md"})
            continue
        text = target.read_text(encoding="utf-8")
        original = text
        for c in clqs:
            # Clarification Notes 段里匹配 "- AMB-NNN [..." 的行，替换为 CLARIFIED
            amb_id = c["derived_from"]
            pattern = re.compile(
                r"(^-\s*" + re.escape(amb_id) + r"\s*\[[^\]]*\][^\n]*)",
                re.MULTILINE,
            )
            meta = (f"  (severity={c.get('severity', '')}, "
                    f"by={c.get('answered_by', '')}, at={c.get('answered_at', '')})")
            ans_lines = [ln.rstrip() for ln in (c.get("answer") or "").strip().split("\n")]
            while ans_lines and not ans_lines[-1].strip():
                ans_lines.pop()
            first = ans_lines[0] if ans_lines else ""
            replacement = f"- [CLARIFIED: {c['clq_id']} | {amb_id}] {first}{meta}"
            for cont in ans_lines[1:]:
                replacement += f"\n  {cont}" if cont.strip() else "\n"
            text = pattern.sub(lambda _m, r=replacement: r, text)
        if text != original:
            target.write_text(text, encoding="utf-8")
            touched.append({"path": str(target), "clq_count": len(clqs)})
        else:
            skipped.append({"path": rel_path, "reason": "no_match"})
    return emit({
        "ok": True,
        "files_touched": len(touched),
        "files_skipped": len(skipped),
        "touched": touched[:10],
        "skipped": skipped[:5],
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="back")
    p.add_argument("--clq", required=True)
    p.add_argument("--parsed", required=True)
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.clq, args.parsed, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
