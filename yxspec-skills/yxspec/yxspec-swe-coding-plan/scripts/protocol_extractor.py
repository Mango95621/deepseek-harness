#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""protocol_extractor.py — 协议原文事实抽取工具

从协议文档（.md）抽取四类事实供 plan-worker W3 步骤使用：
  - topics: 命中的 Topic 字符串
  - cmds: 表格行内的 CMD / TAG（0x... 格式）
  - field_table_anchors: 字段表/帧格式/报文格式章节标题与行号
  - codec_notes: CRC/XOR/校验/大小端等编解码关键说明

CLI:
  protocol_extractor.py --doc-file <path>
                        [--module-keywords <kw1,kw2>]
                        [--out <path>] [--pretty]

`--module-keywords` 可选：当提供时，章节标题/原文行包含任一关键词的项优先；
未命中过滤的项仍纳入但标 `relevance=low`，供下游决定是否消费。

输出 JSON 示例（精简）：
  {
    "doc_file": "...",
    "doc_md5": "...",
    "topics": [{"value":"TL_A/GPS","line":312,"context":"..."}],
    "cmds": [{"value":"0x01","line":456,"name":"GPS 定位包",
              "context_line":"| 0x01 | GPS 定位包 | ... |"}],
    "field_table_anchors": [
      {"title":"§3.1.1 GPS 定位包字段表","line":312,"level":3,
       "next_section_line":350,"relevance":"high"}
    ],
    "codec_notes": [{"keyword":"CRC","line":480,"context":"CRC-16/CCITT..."}]
  }

退出码：
  0 - 成功
  2 - 文档解析失败（极少见）
  3 - 输入文件不存在 / 参数错
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


# Topic：TL_A/GPS / TL_S/CMD / 含可能含 % 或 $（如 TL_A/SET_GETINFO/$KEY/$IMEI）
# 但 plain Topic 形式保守取 TL_[AS]/[A-Z_]+ 主干（不含路径变量）
TOPIC_RE = re.compile(r'TL_[AS]/[A-Z][A-Z0-9_]*(?:/[\w$%]+)?')

# 表格 CMD 行：| 0x01 | xxx | ... |
CMD_TABLE_ROW_RE = re.compile(
    r'^\|\s*(?:\*\*)?(0x[0-9A-Fa-f]{2,4})(?:\*\*)?\s*\|\s*([^\|]+?)\s*\|',
    re.MULTILINE)

# ISSUE-21：markdown 变体表格——`:+` 对齐分隔行（| ::--- | :---: |）也算表格上下文；
# HTML <table> 基础结构（<tr><td>0x01</td><td>name</td>...）单行/跨行形态
CMD_HTML_ROW_RE = re.compile(
    r'<tr[^>]*>\s*(?:<t[dh][^>]*>\s*)*(?:\*\*)?(0x[0-9A-Fa-f]{2,4})(?:\*\*)?'
    r'(?:\s*</t[dh]>)\s*<t[dh][^>]*>\s*([^<]{1,80}?)\s*</t[dh]>',
    re.IGNORECASE)
TABLE_SEP_ALIGN_RE = re.compile(r'^\|[\s:|-]{3,}\|?\s*$', re.MULTILINE)

# 字段表 / 帧结构 / 报文格式 / Topic 章节标题
ANCHOR_HEADING_RE = re.compile(
    r'^(#{1,6})\s+(.+?(?:字段表|字段说明|帧结构|帧格式|报文格式|报文结构'
    r'|Topic|TL_[AS]/|0x[0-9A-Fa-f]{2,4}).+?)$',
    re.MULTILINE)

# 编解码关键词
CODEC_KEYWORDS = [
    # 英文 / 通用术语
    'CRC', 'XOR', 'checksum', 'Checksum', 'BCD',
    'Intel_LSB', 'Big-Endian', 'Little-Endian',
    'MD5', 'SHA', 'AES', 'DES', 'HMAC',
    # 中文术语
    '大端', '小端', '字节序',
    '校验和', '和校验', '异或', '累加和', '校验码',
    '加密', '解密', '鉴权', '签名',
    '加密算法', '数据加密', '完整性校验',
]


def _md5(text):
    return hashlib.md5(text.encode('utf-8')).hexdigest()[:12]


def _line_no(text, offset):
    return text.count('\n', 0, offset) + 1


def _line_text_at(text, line_no):
    lines = text.split('\n')
    if 1 <= line_no <= len(lines):
        return lines[line_no - 1]
    return ""


def _is_relevant(text_or_title, keywords):
    if not keywords:
        return "high"  # 无关键词时全部视为 high
    lower = text_or_title.lower()
    return "high" if any(kw.lower() in lower for kw in keywords) else "low"


def extract(doc_text, keywords):
    topics_out = []
    seen_topics = set()
    for m in TOPIC_RE.finditer(doc_text):
        value = m.group(0)
        # 去掉末尾路径变量部分（如 /$KEY/$IMEI），保留主 topic
        topic_main = re.sub(r'(/\$\w+)+$', '', value)
        if topic_main in seen_topics:
            continue
        seen_topics.add(topic_main)
        ln = _line_no(doc_text, m.start())
        topics_out.append({
            "value": topic_main,
            "line": ln,
            "context": _line_text_at(doc_text, ln)[:140],
            "relevance": _is_relevant(topic_main, keywords),
        })

    cmds_out = []
    seen_cmds = set()
    for m in CMD_TABLE_ROW_RE.finditer(doc_text):
        cmd_value = m.group(1).lower()
        cmd_name = m.group(2).strip()
        key = (cmd_value, cmd_name)
        if key in seen_cmds:
            continue
        seen_cmds.add(key)
        ln = _line_no(doc_text, m.start())
        line_text = _line_text_at(doc_text, ln)
        cmds_out.append({
            "value": m.group(1),
            "name": cmd_name[:60],
            "line": ln,
            "context_line": line_text[:160],
            "relevance": _is_relevant(line_text, keywords),
        })
    # ISSUE-21：HTML <table> 形态 CMD 行补充
    for m in CMD_HTML_ROW_RE.finditer(doc_text):
        cmd_value = m.group(1).lower()
        cmd_name = re.sub(r'<[^>]+>', '', m.group(2)).strip()
        key = (cmd_value, cmd_name)
        if key in seen_cmds:
            continue
        seen_cmds.add(key)
        ln = _line_no(doc_text, m.start())
        cmds_out.append({
            "value": m.group(1),
            "name": cmd_name[:60],
            "line": ln,
            "context_line": "HTML table row",
            "relevance": _is_relevant(cmd_name, keywords),
        })

    anchors_out = []
    # 提前抽全部一级章节起始行用于估算 next_section_line
    all_headings = [(m.start(), len(m.group(1)), m.group(2).strip())
                    for m in re.finditer(r'^(#{1,6})\s+(.+)$',
                                          doc_text, re.MULTILINE)]
    for m in ANCHOR_HEADING_RE.finditer(doc_text):
        level = len(m.group(1))
        title = m.group(2).strip()
        ln = _line_no(doc_text, m.start())
        # 下一同级或更高级标题的行号
        next_line = len(doc_text.split('\n')) + 1
        for h_start, h_level, _ in all_headings:
            h_ln = _line_no(doc_text, h_start)
            if h_ln > ln and h_level <= level:
                next_line = h_ln
                break
        anchors_out.append({
            "title": title,
            "line": ln,
            "level": level,
            "next_section_line": next_line,
            "relevance": _is_relevant(title, keywords),
        })

    codec_out = []
    seen_codec = set()
    for kw in CODEC_KEYWORDS:
        # ASCII 关键词加 \b 边界（避免 CRC 匹配 CRCC）；中文关键词直接 substring 搜
        if kw.isascii():
            pattern = rf'\b{re.escape(kw)}\b'
        else:
            pattern = re.escape(kw)
        for m in re.finditer(pattern, doc_text):
            ln = _line_no(doc_text, m.start())
            sig = (kw, ln)
            if sig in seen_codec:
                continue
            seen_codec.add(sig)
            line_text = _line_text_at(doc_text, ln)
            if len(line_text.strip()) < 4:
                continue
            codec_out.append({
                "keyword": kw,
                "line": ln,
                "context": line_text[:140].strip(),
                "relevance": _is_relevant(line_text, keywords),
            })
            if len(codec_out) > 60:
                break

    # 排序：高相关在前；并截断每类上限避免噪声
    def _sort_key(it):
        return (0 if it.get("relevance") == "high" else 1, it.get("line", 0))

    topics_out.sort(key=_sort_key)
    cmds_out.sort(key=_sort_key)
    anchors_out.sort(key=_sort_key)
    codec_out.sort(key=_sort_key)

    result = {
        "topics": topics_out[:80],
        "cmds": cmds_out[:200],
        "field_table_anchors": anchors_out[:150],
        "codec_notes": codec_out[:60],
    }
    # ISSUE-21：表格变体疑似告警——cmds/anchors 全空但文档明显含表格（≥3 个 | 行
    # 或 HTML table）时提示 worker 存在变体表格未被机械识别，需按 M-X3 手工 grep 固化
    if not cmds_out and not anchors_out:
        pipe_lines = sum(1 for l in doc_text.split('\n') if l.lstrip().startswith('|'))
        if pipe_lines >= 3 or '<table' in doc_text.lower():
            result["table_variant_suspected"] = {
                "pipe_table_lines": pipe_lines,
                "html_table": '<table' in doc_text.lower(),
                "note": "文档含表格但 cmds/field_table_anchors 均空——疑似 markdown 变体"
                        "表格/非 0x CMD 形态（如 URL API/十进制 CMD），worker 须按 M-X3 "
                        "手工 grep 固化锚点，勿视作文档无表格",
            }
    return result


def main():
    p = argparse.ArgumentParser(description="协议原文事实抽取工具")
    p.add_argument("--doc-file", required=True, help="协议原文 .md 路径")
    p.add_argument("--module-keywords", default=None,
                   help="模块职责相关关键词（逗号分隔），用于命中过滤")
    p.add_argument("--extract-all", action="store_true",
                   help="提取所有内容（不按 keywords 过滤），用于预处理缓存")
    p.add_argument("--out", default=None, help="输出 JSON 路径；缺省 stdout")
    p.add_argument("--pretty", action="store_true", help="JSON 缩进")
    args = p.parse_args()

    doc_path = Path(args.doc_file)
    if not doc_path.exists():
        print(f"FATAL: doc file not found: {doc_path}", file=sys.stderr)
        return 3

    try:
        doc_text = doc_path.read_text(encoding='utf-8')
    except Exception as e:
        print(f"FATAL: read error: {e}", file=sys.stderr)
        return 3

    keywords = []
    if args.module_keywords and not args.extract_all:
        keywords = [k.strip() for k in args.module_keywords.split(',') if k.strip()]
    # 如果 --extract-all，keywords 保持为空，所有项都标记为 relevance=high

    facts = extract(doc_text, keywords)

    result = {
        "doc_file": str(doc_path),
        "doc_md5": _md5(doc_text),
        "module_keywords": keywords,
        "extract_all": args.extract_all,
        **facts,
    }

    output = json.dumps(result, ensure_ascii=False,
                       indent=2 if args.pretty else None)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(output, encoding='utf-8')
        print(f"✓ protocol_extractor: topics={len(facts['topics'])} "
              f"cmds={len(facts['cmds'])} anchors={len(facts['field_table_anchors'])} "
              f"codec={len(facts['codec_notes'])} → {args.out}")
    else:
        print(output)
    return 0


if __name__ == '__main__':
    sys.exit(main())
