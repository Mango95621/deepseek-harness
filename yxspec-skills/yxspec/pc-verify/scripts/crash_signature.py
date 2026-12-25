#!/usr/bin/env python3
"""统一崩溃签名 — G1(pc_log_search) / S1(pc_run) / G2·G3(pc_smoke_run) 同源判定。

背景（深度审查 M8）：三个脚本各自维护崩溃模式清单与否定豁免，且不一致——
  - pc_log_search 用正则（\\bFATAL\\b 词界）+ _SOFT_PATTERNS（含 panic=0 豁免）
  - pc_run 用子串 CRASH_KEYWORDS + _SOFT_KEYWORDS 整词 + _NEGATION_HINTS（含 check passed）
  - pc_smoke_run 用 _FATAL_PATTERNS 正则子集（缺 abort/Assertion/double free）
同一条日志 G1 与 S1 判定可能不同。本模块收敛为一份清单 + 一个扫描函数。

判定语义（与注入测试验证过的行为对齐）：
  - 硬模式：字面唯一，正则 IGNORECASE 匹配即命中（Segmentation fault / SIGSEGV / …）
  - 软词（FATAL/panic/corruption）：必须整词匹配 + 否定上下文豁免（"no fatal error" /
    "panic handler" / "check passed" 等业务正常措辞不算崩溃）
  - 尾部长尾扫描由调用方传 tail_bytes（默认 256KB）
"""

import os
import re

# 硬崩溃模式：字面唯一，直接命中
HARD_PATTERNS = [
    r"Segmentation fault",
    r"SIGSEGV",
    r"SIGABRT",
    r"abort\(\)",
    r"Assertion .+ failed",
    r"Access violation",
    r"0xC0000005",
    r"0xC0000135",
    r"double free",
    r"stack smashing",
]

# 软词：业务日志可能误用的通用词，须整词 + 否定豁免
SOFT_WORDS = ("FATAL", "panic", "corruption")

# 否定上下文：命中行含这些片段判为业务正常措辞（合并三处清单取并集）
NEGATION_HINTS = (
    "no fatal", "not fatal", "non-fatal", "nonfatal", "any fatal error",
    "no panic", "don't panic", "dont panic", "panic handler", "panic=0",
    "check passed", "no corruption", "not corrupt",
)

DEFAULT_TAIL_BYTES = int(os.environ.get("VERIFY_CRASH_TAIL_BYTES", str(256 * 1024)))

_compiled_hard = [re.compile(p, re.IGNORECASE) for p in HARD_PATTERNS]


def _line_at(content, pos):
    """content 中 pos 所在的整行（否定上下文判定用）。"""
    start = content.rfind("\n", 0, pos) + 1
    end = content.find("\n", pos)
    if end == -1:
        end = len(content)
    return content[start:end]


def scan_crash(content, tail_bytes=DEFAULT_TAIL_BYTES):
    """扫描内容中的崩溃签名，返回命中列表 [{pattern, match, line_text, context}]。

    - 只扫尾部 tail_bytes（默认 256KB），与 S1 尾部扫描语义一致；
      传 0 表示扫全量。
    - 硬模式：正则 IGNORECASE 命中即计。
    - 软词：整词匹配 + 行级否定豁免（业务正常措辞不计崩溃）。
    """
    if not content:
        return []
    if tail_bytes and tail_bytes > 0 and len(content) > tail_bytes:
        start = len(content) - tail_bytes
        content = content[start:]
        nl = content.find("\n")
        if nl != -1:
            content = content[nl + 1:]  # 丢截断半行

    hits = []
    for pat in _compiled_hard:
        for m in pat.finditer(content):
            line = _line_at(content, m.start())
            hits.append({
                "pattern": pat.pattern,
                "match": m.group(0),
                "line_text": line.strip(),
                "context": content[max(0, m.start() - 40):min(len(content), m.end() + 40)].strip(),
            })
    for word in SOFT_WORDS:
        pat = re.compile(r"\b" + re.escape(word) + r"\b", re.IGNORECASE)
        for m in pat.finditer(content):
            line = _line_at(content, m.start())
            low = line.lower()
            if any(h in low for h in NEGATION_HINTS):
                continue
            hits.append({
                "pattern": word,
                "match": m.group(0),
                "line_text": line.strip(),
                "context": content[max(0, m.start() - 40):min(len(content), m.end() + 40)].strip(),
            })
    return hits
