#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""map 策略（provides: tc_source_map / tc_missing_sources）—— 原始文档源索引。

迁移自 skills/common/tc-review SKILL.md 阶段 2（建立原始文档源索引）：
遍历 raw/ 生成「章节标题 ↔ 行号」地图（快速定位），并登记 clq_index 引用但 raw/ 查无此文档的清单
（=「完全无源」来源，对应维 G5 / no_source）。只读；clq 缺失降级自足（clq_present=false），不报错。

rc 语义：0=产物落盘；1=raw 根不存在；3=raw 下零文档（无可溯源权威源，停步上报）。
自包含仅 stdlib；路径参数 required=True；UTF-8 输出；--json 吐计数（metrics 台账数据源）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

_FALLBACK_SOURCE_FIELDS = ("source_path", "path", "file", "doc")


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8-sig", errors="replace")


def build_map(raw: Path, extensions: list[str], max_level: int) -> tuple[str, int, int]:
    lines_out: list[str] = []
    doc_count = 0
    heading_count = 0
    files = sorted(p for p in raw.rglob("*")
                   if p.is_file() and p.suffix.lower().lstrip(".") in extensions)
    head_re = re.compile(r"^(#{1,%d})\s+(.*)$" % max(1, max_level))
    for src in files:
        doc_count += 1
        rel = src.relative_to(raw).as_posix()
        lines_out.append(f"## {rel}")
        for i, line in enumerate(_read_text(src).splitlines(), start=1):
            m = head_re.match(line.strip())
            if m:
                heading_count += 1
                lines_out.append(f"{rel} 行{i}: {m.group(2).strip()}")
        lines_out.append("")
    return "\n".join(lines_out).rstrip("\n") + "\n", doc_count, heading_count


def load_clq(clq_path: Path, source_field: str) -> tuple[list[dict], bool]:
    """读澄清索引条目；缺失/不可解析 → ([], False) 自足降级（不报错）。"""
    if not clq_path.exists():
        return [], False
    try:
        data = json.loads(clq_path.read_text(encoding="utf-8-sig", errors="replace"))
    except (ValueError, OSError):
        return [], False
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        entries = [v for v in data.values() if isinstance(v, list)]
        entries = entries[0] if entries else []
    else:
        entries = []
    out = []
    for e in entries:
        if not isinstance(e, dict):
            continue
        ref = ""
        for key in (source_field, *_FALLBACK_SOURCE_FIELDS):
            if e.get(key):
                ref = str(e[key])
                break
        if ref:
            out.append({"source_path": ref, "status": e.get("status"), "entry": e})
    return out, True


def find_missing(raw: Path, entries: list[dict], status_field: str) -> list[dict]:
    names = {p.name for p in raw.rglob("*") if p.is_file()}
    missing: list[dict] = []
    for e in entries:
        ref = e["source_path"]
        cand = raw / ref.replace("\\", "/")
        base = Path(ref.replace("\\", "/")).name
        if cand.exists() or base in names:
            continue
        missing.append({
            "source_path": ref,
            status_field: e.get("status"),
            "reason": "not_found",
            "note": "被引用但 raw/ 查无此文档（完全无源来源；是否 G5 由逐条判定按证据裁定）",
        })
    return missing


def _csv(s: str) -> list[str]:
    return [x.strip() for x in (s or "").split(",") if x.strip()]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="raw-index")
    p.add_argument("--raw", required=True, help="原始文档库根（raw/）")
    p.add_argument("--clq", required=True, help="澄清索引 clq_index.json（可缺，缺失降级）")
    p.add_argument("--out-map", required=True, help="源地图输出文件")
    p.add_argument("--out-missing", required=True, help="缺失文档清单输出文件")
    p.add_argument("--extensions", default="md", help="索引扩展名（逗号分隔）")
    p.add_argument("--heading-max-level", type=int, default=6, help="收录标题层级上限")
    p.add_argument("--clq-source-field", default="source_path", help="clq 条目的来源路径字段名")
    p.add_argument("--clq-status-field", default="status", help="clq 条目的状态字段名")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    raw = Path(args.raw)
    if not raw.is_dir():
        print(json.dumps({"ok": False, "error": f"raw not found: {args.raw}"}, ensure_ascii=False))
        return 1
    text, doc_count, heading_count = build_map(raw, _csv(args.extensions), args.heading_max_level)
    if doc_count == 0:
        print(json.dumps({"ok": False, "error": "NO_RAW_DOC（原始文档库为空，无权威源可溯源，停步上报）",
                          "doc_count": 0}, ensure_ascii=False, indent=2))
        return 3
    entries, clq_present = load_clq(Path(args.clq), args.clq_source_field)
    missing = find_missing(raw, entries, args.clq_status_field) if clq_present else []
    out_map = Path(args.out_map)
    out_map.parent.mkdir(parents=True, exist_ok=True)
    out_map.write_text(text, encoding="utf-8")
    out_missing = Path(args.out_missing)
    out_missing.parent.mkdir(parents=True, exist_ok=True)
    out_missing.write_text(json.dumps({
        "clq_index": Path(args.clq).as_posix(),
        "clq_present": clq_present,
        "clq_entry_count": len(entries),
        "missing_count": len(missing),
        "missing": missing,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"ok": True, "doc_count": doc_count, "heading_count": heading_count,
                      "missing_count": len(missing), "clq_present": clq_present,
                      "map": out_map.as_posix(), "missing": out_missing.as_posix()},
                     ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
