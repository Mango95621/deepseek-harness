#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""srs_lookup.py — SW-SRS 批量倒查工具

给定 SWR-ID 列表，从 SW-SRS-*.md 抽取每条 SWR 的标题行号 / 摘要 /
derived_from / 窗口文本 / status / tbd 标记，供 plan-worker W2 步骤消费。

CLI:
  srs_lookup.py --srs-file <path> --swr-ids <id1,id2,...>
                [--window-lines 20]
                [--out <path>] [--pretty]

输出 JSON 结构：
  {
    "srs_file": "...",
    "swrs": [
      {
        "id": "SWR-FUN-0100",
        "srs_anchor": "SW-SRS-2026-001.md:L2313",
        "title": "绿色LED（GPS状态指示）",
        "summary": "（功能描述首句去格式）",
        "derived_from": "PRD §3.2.11 F-110001",
        "status": null,
        "tbd_flags": ["TBD-UNRESOLVED 待 SWE.2 阶段细化（响应延迟）", ...],
        "window_text": "（heading 上下 ±N 行原文片段）",
        "section_lines": [2313, 2331]    // [start, end_exclusive]
      }
    ],
    "not_found": ["SWR-FUN-9999"]
  }

退出码：
  0 - 成功
  2 - SW-SRS 解析失败 / 无 SWR 标题
  3 - 输入文件不存在 / 参数错
"""

import argparse
import json
import re
import sys
from pathlib import Path

def configure_stdio(stdout=None, stderr=None):
    """强制标准输出/错误使用 UTF-8，避免 Windows GBK 控制台输出 Unicode 失败。"""
    stdout = stdout if stdout is not None else sys.stdout
    stderr = stderr if stderr is not None else sys.stderr
    for stream in (stdout, stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


configure_stdio()


# 标题：#### SW-SRS-<spec>-SWR-FUN-0100：绿色LED（GPS状态指示）
# <spec> 兼容 legacy 数字段（2026-001）与新 spec_id（tlc25-2026）
SRS_HEADING_RE = re.compile(
    # 2026-10-10：兼容软件级隐性需求文档的 `#### IMP-<track>-SWR-...` 标题（完整 ID 原样返回，与 owned 台账口径一致）
    r'^####\s+(?:SW-SRS-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*?-|(?=IMP-))((?:IMP-[A-Za-z0-9]+-)?SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4})'
    r'\s*[：:]\s*(.+)$',
    re.MULTILINE)

# `- **功能描述**: ...`
FIELD_LINE_RE = re.compile(r'^\s*-\s*\*\*([^*]+)\*\*\s*[:：]\s*(.+)$')

# `[TBD-UNRESOLVED — 待 ... 阶段细化]` / `[TBD]` / `?`
TBD_FLAG_RE = re.compile(r'\[TBD[^]]*\]|\?{2,}', re.IGNORECASE)


def _build_index(text):
    """{swr_id: (line_no, title, heading_match_end_offset)}."""
    out = {}
    for m in SRS_HEADING_RE.finditer(text):
        swr_id = m.group(1)
        title = m.group(2).strip()
        if swr_id in out:
            continue  # 首次出现为准
        line_no = text.count('\n', 0, m.start()) + 1
        out[swr_id] = {
            "line_no": line_no,
            "title": title,
            "match_start": m.start(),
            "match_end": m.end(),
        }
    return out


def _next_heading_pos(text, start_offset):
    """从 start_offset 开始找下一个 SWR 标题或一级章节标题；返回 (offset, 'swr'|'section'|'eof')."""
    next_swr = SRS_HEADING_RE.search(text, start_offset)
    next_section = re.search(r'^##\s+\d+', text[start_offset:], re.MULTILINE)
    next_swr_pos = next_swr.start() if next_swr else len(text)
    next_section_pos = (start_offset + next_section.start()) if next_section else len(text)
    if next_swr_pos < next_section_pos:
        return next_swr_pos, 'swr'
    if next_section_pos < len(text):
        return next_section_pos, 'section'
    return len(text), 'eof'


def _parse_fields_in_section(section_text):
    """抽 `- **字段名**: 内容` 属性映射（字段名归一化为简体中文小写键）。"""
    fields = {}
    for line in section_text.split('\n'):
        m = FIELD_LINE_RE.match(line)
        if not m:
            continue
        key = m.group(1).strip()
        val = m.group(2).strip()
        if key in fields:
            continue
        fields[key] = val
    return fields


def _extract_summary(fields):
    """优先取「功能描述」首句；缺失则取「处理规则」首句。"""
    for key in ('功能描述', '处理规则', 'Functional Description'):
        if key in fields:
            text = fields[key]
            # 取首句（。/句号/换行/. 截断），最多 200 字符
            m = re.match(r'^(.+?)(?:[。\n]|$)', text)
            sentence = (m.group(1) if m else text).strip()
            return sentence[:200]
    return ""


def _extract_derived_from(fields):
    """从「上层追溯」或「需求来源」抽简短引用串（如 'PRD §3.2.11 F-110001'）。"""
    for key in ('上层追溯', '需求来源'):
        if key not in fields:
            continue
        raw = fields[key]
        # 抓首个 markdown link 的 text 部分：[F-110001 ...](...)
        m = re.search(r'\[([^\]]+)\]\([^)]+\)', raw)
        if m:
            inner = m.group(1).strip()
            # 截到首个 [ 或长度上限
            return inner[:120]
        # 兜底取首段（用 ；分隔）
        first = raw.split('；')[0].split(';')[0]
        return first[:120]
    return None


def _extract_tbd_flags(section_text):
    """grep 全部 [TBD*] 标记与上下文短语。"""
    flags = []
    for m in TBD_FLAG_RE.finditer(section_text):
        # 取命中前后 30 字符作为上下文
        s = max(0, m.start() - 30)
        e = min(len(section_text), m.end() + 30)
        ctx = section_text[s:e].replace('\n', ' ').strip()
        flags.append(ctx)
    return flags[:8]  # 上限 8 条避免噪声


def _extract_status(fields):
    """SW-SRS 单条目内未直接列 status；返回 None。
    全局 status 通常在 SW-ARCH §14 表（由 scan_arch.py 处理）。
    """
    return fields.get('状态') or fields.get('Status') or None


def _build_window(lines, heading_line_no, window_lines, prev_heading_line=1, section_end_line=None):
    """标题锚定窗口（ISSUE-22 防错位）：首行恒为本 SWR 标题行，向下取至段落尾
    或 window_lines 行；不取标题上方上下文（上方行是错位来源，且首行必须可锚定
    判定）——禁止跨节串位抓相邻 SWR 正文冒充本条 window_text。"""
    h = heading_line_no - 1  # 0-based
    body_end = min(len(lines), (section_end_line or len(lines)), h + 1 + window_lines)
    if body_end <= h:
        return ""
    return '\n'.join(lines[h:body_end])


def lookup(srs_text, srs_filename, swr_ids, window_lines=20):
    import bisect
    index = _build_index(srs_text)
    if not index:
        return None  # 调用方判定为解析失败
    _heading_lines = sorted(e["line_no"] for e in index.values())
    _lines = srs_text.split('\n')
    swrs = []
    not_found = []
    for sid in swr_ids:
        entry = index.get(sid)
        if not entry:
            # ISSUE-22：找不到标题锚点 → 该条目记 anchor_miss，窗口置空（不抓错文本冒充）
            not_found.append(sid)
            swrs.append({
                "id": sid, "srs_anchor": "", "title": "", "summary": "",
                "derived_from": "", "status": "", "tbd_flags": [],
                "window_text": "", "anchor_miss": True, "section_lines": [0, 0],
            })
            continue
        # 截当前 SWR 段落
        end_pos, _ = _next_heading_pos(srs_text, entry["match_end"])
        section_text = srs_text[entry["match_start"]:end_pos]
        fields = _parse_fields_in_section(section_text)
        section_end_line = srs_text.count('\n', 0, end_pos) + 1
        i = bisect.bisect_left(_heading_lines, entry["line_no"])
        prev_line = _heading_lines[i - 1] if i > 0 else 1
        window = _build_window(_lines, entry["line_no"], window_lines,
                               prev_heading_line=prev_line,
                               section_end_line=section_end_line)
        swrs.append({
            "id": sid,
            "srs_anchor": f"{srs_filename}:L{entry['line_no']}",
            "title": entry["title"],
            "summary": _extract_summary(fields),
            "derived_from": _extract_derived_from(fields),
            "status": _extract_status(fields),
            "tbd_flags": _extract_tbd_flags(section_text),
            "window_text": window,
            "anchor_miss": not window,
            "section_lines": [entry["line_no"], section_end_line],
        })
    return swrs, not_found


def main():
    p = argparse.ArgumentParser(description="SW-SRS 批量 SWR 倒查工具")
    p.add_argument("--srs-file", required=True, help="SW-SRS-*.md 路径")
    p.add_argument("--swr-ids", required=True,
                   help="逗号分隔的 SWR-ID 列表（如 SWR-FUN-0100,SWR-FUN-0101）")
    p.add_argument("--window-lines", type=int, default=20,
                   help="锚点上下窗口行数（默认 20）")
    p.add_argument("--out", default=None, help="输出 JSON 路径；缺省 stdout")
    p.add_argument("--pretty", action="store_true", help="JSON 缩进")
    args = p.parse_args()

    srs_path = Path(args.srs_file)
    if not srs_path.exists():
        print(f"FATAL: SW-SRS not found: {srs_path}", file=sys.stderr)
        return 3

    swr_ids = [s.strip() for s in re.split(r'[,，;；]', args.swr_ids) if s.strip()]
    if not swr_ids:
        print("FATAL: --swr-ids is empty", file=sys.stderr)
        return 3

    srs_text = srs_path.read_text(encoding='utf-8')
    srs_filename = srs_path.name

    result_tuple = lookup(srs_text, srs_filename, swr_ids, args.window_lines)
    if result_tuple is None:
        print("FATAL: SW-SRS 解析失败：未发现任何 #### SW-SRS-... 标题",
              file=sys.stderr)
        return 2
    swrs, not_found = result_tuple

    result = {
        "srs_file": str(srs_path),
        "swr_count": len(swrs),
        "swrs": swrs,
        "not_found": not_found,
    }

    output = json.dumps(result, ensure_ascii=False,
                       indent=2 if args.pretty else None)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(output, encoding='utf-8')
        print(f"✓ srs_lookup: {len(swrs)} found, {len(not_found)} not_found → {args.out}")
    else:
        print(output)
    return 0


if __name__ == '__main__':
    sys.exit(main())
