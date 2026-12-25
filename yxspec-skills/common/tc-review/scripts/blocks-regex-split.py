#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""regex-split 策略（provides: tc_blocks_dir）—— TC 块索引 + 幂等预检。

迁移自 skills/common/tc-review SKILL.md 阶段 0（幂等预检）+ 阶段 1（解析测试用例 → 建立 TC 块索引）。
只读用例文件；按 TC 块头正则切块，逐条记录编号/标题/行号/Meta 字段/验证语句/判定准则 + already_scored。

rc 语义：0=索引落盘；1=输入根不存在（fail loud）；3=扫到文件但零 TC 块（格式不符，停步上报）。
自包含仅 stdlib；路径参数 required=True；UTF-8 输出；--json 吐计数（metrics 台账数据源）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")


def _read_text(path: Path) -> str:
    """UTF-8 读取（吃掉宿主侧 BOM；不可解码字节替换，不因单文件脏字节中断整批）。"""
    return path.read_text(encoding="utf-8-sig", errors="replace")


def _split_blocks(text: str, header: re.Pattern) -> list[dict]:
    lines = text.splitlines()
    heads: list[tuple[int, re.Match]] = []
    for i, line in enumerate(lines):
        m = header.match(line)
        if m:
            heads.append((i, m))
    blocks: list[dict] = []
    for idx, (i, m) in enumerate(heads):
        end = heads[idx + 1][0] - 1 if idx + 1 < len(heads) else len(lines) - 1
        tc_id = m.group(1).strip()
        title = lines[i][m.end():].strip(" \t-—:")
        body = "\n".join(lines[i:end + 1])
        blocks.append({
            "tc_id": tc_id,
            "title": title,
            "line_start": i + 1,
            "line_end": end + 1,
            "chars": len(body),
            "text_sha256": hashlib.sha256(body.encode("utf-8")).hexdigest()[:16],
            "_body": body,
        })
    return blocks


def _extract_meta(body: str) -> dict:
    """块内 Meta 字段：Markdown 表行（| k | v |）+ 粗体键行（**k**：v）。"""
    meta: dict[str, str] = {}
    for raw in body.splitlines():
        line = raw.strip()
        if line.startswith("|") and line.endswith("|") and line.count("|") >= 3:
            cells = [c.strip() for c in line.strip("|").split("|")]
            if len(cells) >= 2 and cells[0] and not set(cells[0]) <= set("-: "):
                meta.setdefault(cells[0], cells[1])
            continue
        m = re.match(r"^\*\*(.+?)\*\*\s*[：:]\s*(.+)$", line)
        if m and m.group(1).strip():
            meta.setdefault(m.group(1).strip(), m.group(2).strip())
    return meta


def _extract_section(body: str, keywords: list[str], max_chars: int) -> str:
    """抓取含关键字的段：命中行起收集到下一个标题行（# 开头或 ** 开头）为止。"""
    lines = body.splitlines()
    out: list[str] = []
    active = False
    for raw in lines:
        line = raw.strip()
        is_heading = line.startswith("#") or (line.startswith("**") and line.endswith("**"))
        if is_heading:
            active = any(k and k in line for k in keywords)
            if active:
                continue
        elif active:
            if line.startswith("|"):
                continue
            if line:
                out.append(line)
        if sum(len(x) + 1 for x in out) > max_chars:
            break
    return " ".join(out)[:max_chars]


def _type_of(rel_posix: str, type_dirs: dict[str, str]) -> tuple[str, bool]:
    parts = rel_posix.split("/")
    for seg in parts[:-1]:
        key = seg.strip().lower()
        if key in type_dirs:
            return type_dirs[key], True
    return "FUNC", False  # 判不出类型 → 按 FUNC 全集判（宁严勿漏）+ type_confirmed=false


def _iter_files(root: Path, extensions: list[str], exclude_dirs: set[str]):
    """递归取候选用例文件：扩展名命中且路径段不含 exclude_dirs（本命令自己的报告目录不参与扫描）。"""
    for p in sorted(root.rglob("*")):
        if not p.is_file() or p.suffix.lower().lstrip(".") not in extensions:
            continue
        rel_parts = p.relative_to(root).parts[:-1]
        if any(part in exclude_dirs for part in rel_parts):
            continue
        yield p


def collect(root: Path, out: Path, header_re: str, extensions: list[str],
            type_dirs: dict[str, str], markers: list[str], criteria_kw: list[str],
            verification_kw: list[str], trace_kw: list[str], max_chars: int,
            exclude_dirs: set[str]) -> dict:
    header = re.compile(header_re)
    files = list(_iter_files(root, extensions, exclude_dirs))
    index_files: list[dict] = []
    skipped_files: list[dict] = []
    tc_total = 0
    scored_total = 0
    for src in files:
        rel = src.relative_to(root).as_posix()
        text = _read_text(src)
        raw_blocks = _split_blocks(text, header)
        if not raw_blocks:
            # 零 TC 块的文件不是测试用例文件（汇总台账 / 报告 / 说明文档等）——登记后跳过；
            # 全部如此 → main() 以 rc=3 停步上报（不空转到判定步）。
            skipped_files.append({"source_file": (root / rel).as_posix(), "reason": "no_tc_block"})
            continue
        blocks: list[dict] = []
        for b in raw_blocks:
            body = b.pop("_body")
            already = any(k and k in body for k in markers)
            b["already_scored"] = already
            b["meta"] = _extract_meta(body)
            b["verification"] = _extract_section(body, verification_kw, max_chars)
            b["criteria"] = _extract_section(body, criteria_kw, max_chars)
            b["trace_hints"] = {k: v for k, v in b["meta"].items()
                                if any(kw and kw in k for kw in trace_kw)}
            blocks.append(b)
            scored_total += 1 if already else 0
        tc_type, confirmed = _type_of(rel, type_dirs)
        payload = {
            "source_file": (root / rel).as_posix(),
            "source_rel": rel,
            "tc_type": tc_type,
            "type_confirmed": confirmed,
            "tc_count": len(blocks),
            "blocks": blocks,
        }
        dst = out / Path(rel).parent / (src.stem + "_blocks.json")
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tc_total += len(blocks)
        index_files.append({
            "source_file": payload["source_file"],
            "source_rel": rel,
            "blocks_file": dst.as_posix(),
            "tc_type": tc_type,
            "type_confirmed": confirmed,
            "tc_count": len(blocks),
            "already_scored_count": sum(1 for b in blocks if b["already_scored"]),
        })
    index = {
        "root": root.as_posix(),
        "header_re": header_re,
        "file_count": len(index_files),
        "tc_count": tc_total,
        "already_scored_count": scored_total,
        "skipped_count": len(skipped_files),
        "skipped_files": skipped_files,
        "files": index_files,
    }
    (out / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=2),
                                    encoding="utf-8")
    return index


def _csv(s: str) -> list[str]:
    return [x.strip() for x in (s or "").split(",") if x.strip()]


def _pairs(s: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for item in _csv(s):
        k, _, v = item.partition("=")
        if k.strip():
            out[k.strip().lower()] = (v.strip() or k.strip().upper())
    return out


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="block-index")
    p.add_argument("--root", required=True, help="测试用例文件根（func/ nfr/ if/ 三分类）")
    p.add_argument("--out", required=True, help="块索引输出目录（<stem>_blocks.json + index.json）")
    p.add_argument("--header-re", required=True, help="TC 块头正则（源阶段 1 唯一权威）")
    p.add_argument("--extensions", default="md", help="扫描扩展名（逗号分隔）")
    p.add_argument("--type-dirs", default="func=FUNC,nfr=NFR,if=IF", help="路径段→用例类型映射")
    p.add_argument("--score-markers", default="", help="已评分标注关键字（逗号分隔）")
    p.add_argument("--criteria-keywords", default="", help="判定准则段关键字")
    p.add_argument("--verification-keywords", default="", help="验证语句段关键字")
    p.add_argument("--trace-keywords", default="", help="追溯字段关键字")
    p.add_argument("--excerpt-max-chars", type=int, default=1200, help="段摘录上限字符数")
    p.add_argument("--exclude-dirs", default="", help="扫描时跳过的目录名（逗号分隔，如本命令的报告目录）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    root = Path(args.root)
    if not root.is_dir():
        print(json.dumps({"ok": False, "error": f"root not found: {args.root}"}, ensure_ascii=False))
        return 1
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    index = collect(root, out, args.header_re, _csv(args.extensions), _pairs(args.type_dirs),
                    _csv(args.score_markers), _csv(args.criteria_keywords),
                    _csv(args.verification_keywords), _csv(args.trace_keywords),
                    args.excerpt_max_chars, set(_csv(args.exclude_dirs)))
    counts = {k: index[k] for k in ("file_count", "tc_count", "already_scored_count")}
    counts["skipped_count"] = index["skipped_count"]
    if index["tc_count"] == 0:
        print(json.dumps({"ok": False, "error": "NO_TC_BLOCK_FOUND（用例文件格式不符，停步上报）",
                          **counts}, ensure_ascii=False, indent=2))
        return 3
    print(json.dumps({"ok": True, "out": out.as_posix(), **counts}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
