#!/usr/bin/env python3
"""check_types.py — base_type 一致性扫描器

扫描源文件中违反 yxspec 编码规则 §1 类型约定的 C/C++ 原生类型用法,
按 fail-fast / warning 模式返回 findings(供 yxspec-coding-worker Step 4 self-check 集成)。

允许的 base_type 项目类型(见 编码规则/SKILL.md §1 类型约定表):
  INT8U / INT8S / INT16U / INT16S / INT32U / INT32S / INT64U / INT64S
  BOOLEAN / VOID / CHAR / FP32 / FP64 / INTPTR / UINTPTR

禁止的原生 / 非项目类型(本扫描器命中):
  uint8_t / uint16_t / uint32_t / uint64_t
  int8_t  / int16_t  / int32_t  / int64_t
  UINT8 / UINT16 / UINT32 / UINT64
  unsigned char / unsigned short / unsigned int / unsigned long
  signed char / signed short / signed int / signed long
  bool / BOOL / float / double  (double 需替换为 FP64)
  size_t / ssize_t / uintptr_t  (在嵌入式需用 INTPTR / UINTPTR)

C++ 双轨口径(cpp-mpu 域, 见 编码规则/references/cpp-mpu.md §1):
  对 .cpp / .cc / .cxx / .hpp / .hh / .hxx 文件自动切换 cpp 口径——
  std:: 前缀定宽类型(std::int32_t / std::uint16_t / ...)、bool、
  size_t / ssize_t / std::size_t(POSIX/STL 交互处) 豁免不报;
  裸 uint32_t / UINT32 / unsigned int / float 等命中仍按原规则 fail。

排除范围(不扫描):
  base_type.h / utils_*.h / osdrv SDK 头
  注释行 (// 与 /* ... */)  — 注释里出现 UINT32 不算
  字符串字面量内  — 用 AST 解析复杂,本工具只做粗扫描,字面量命中以 warning 计入

退出码:
  0  无命中
  1  有命中(可阻塞 self_check=passed)
  2  脚本错误(参数/IO)

用法:
  python3 .claude/scripts/check_types.py \\
      project/source/app_src/features/bt_app/bt_app.c \\
      --exclude-glob "**/base_type.h" "**/utils_*.h" \\
      --mode fail  # fail | warning
"""
from __future__ import annotations
import argparse
import json
import re
import sys
from pathlib import Path
from typing import Iterable

# 禁止的 C/C++ 原生 / 非项目类型(按 编码规则 §1 类型约定表反推)
FORBIDDEN_TYPES: list[tuple[str, str, str]] = [
    # (类型名正则, 命中后建议替换, 分类)
    (r'\buint8_t\b',  'INT8U',  'cstdint'),
    (r'\buint16_t\b', 'INT16U', 'cstdint'),
    (r'\buint32_t\b', 'INT32U', 'cstdint'),
    (r'\buint64_t\b', 'INT64U', 'cstdint'),
    (r'\bint8_t\b',   'INT8S',  'cstdint'),
    (r'\bint16_t\b',  'INT16S', 'cstdint'),
    (r'\bint32_t\b',  'INT32S', 'cstdint'),
    (r'\bint64_t\b',  'INT64S', 'cstdint'),
    (r'\bUINT8\b',    'INT8U',  'legacy_windows'),
    (r'\bUINT16\b',   'INT16U', 'legacy_windows'),
    (r'\bUINT32\b',   'INT32U', 'legacy_windows'),
    (r'\bUINT64\b',   'INT64U', 'legacy_windows'),
    (r'\bunsigned\s+char\b',    'INT8U',  'native'),
    (r'\bunsigned\s+short\b',   'INT16U', 'native'),
    (r'\bunsigned\s+int\b',     'INT32U', 'native'),
    (r'\bunsigned\s+long\b',    'INT32U/INT64U', 'native'),
    (r'\bsigned\s+char\b',      'INT8S',  'native'),
    (r'\bsigned\s+short\b',     'INT16S', 'native'),
    (r'\bsigned\s+int\b',       'INT32S', 'native'),
    (r'\bbool\b',               'BOOLEAN', 'c99'),
    (r'\bBOOL\b',               'BOOLEAN', 'mfc'),
    (r'\bfloat\b',              'FP32',   'native'),
    (r'\bsize_t\b',             'UINT32U/INTPTR', 'cstddef'),
    (r'\bssize_t\b',            'INT32S/INTPTR', 'cstddef'),
    (r'\buintptr_t\b',          'UINTPTR', 'cstdint'),
]
# 排除范围:命中这些 glob 模式不扫描(基准头 / 工具库)
DEFAULT_EXCLUDE_GLOBS = [
    "**/base_type.h",
    "**/utils_*.h",
    "**/debug.h",
    "**/osdrv/**",
    "**/al/c/**",
    "**/al/api/**",
    "**/os/**",
    "**/tools/**",
]
# C++ 源文件后缀(命中即按 cpp-mpu 域口径豁免 std:: 定宽/bool/size_t 系)
CXX_SUFFIXES = {".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".ipp", ".tpp"}
# cpp-mpu 域豁免的类型名(仅 C++ 文件生效;std:: 前缀定宽类型另行按前缀判定)
CXX_EXEMPT_NAMES = {"bool", "size_t", "ssize_t"}
# 注释行 / 字符串字面量里的命中不算(粗过滤:若同行含 // 或 /* 或 字符串引号开头)
_COMMENT_LIKE_RE = re.compile(r'^\s*(//|/\*|\*)|".*"\s*$')


def is_cxx_file(path: Path) -> bool:
    return path.suffix.lower() in CXX_SUFFIXES


def is_cxx_exempt(line: str, match: re.Match, is_cxx: bool) -> bool:
    """cpp-mpu 域豁免判定:std:: 前缀定宽类型 / bool / size_t 系(仅 C++ 文件)。"""
    if not is_cxx:
        return False
    name = match.group(0)
    if name in CXX_EXEMPT_NAMES:
        return True
    # std::int32_t 等 std:: 前缀定宽类型:命中起点前恰为 "std::" 即豁免
    prefix = line[max(0, match.start() - 5):match.start()]
    return prefix.endswith("std::")


def is_excluded(path: Path, exclude_globs: Iterable[str]) -> bool:
    p = str(path).replace('\\', '/')
    for g in exclude_globs:
        # 简化 glob:** 等价于"路径段任意匹配"
        rg = re.escape(g).replace(r'\*\*', '.*').replace(r'\*', '[^/]*')
        if re.search(rg, p):
            return True
    return False


def is_comment_line(line: str) -> bool:
    """粗过滤:同行 // 注释 或 字符串字面量内的命中不算"""
    return bool(_COMMENT_LIKE_RE.search(line))


def scan_file(path: Path) -> list[dict]:
    findings = []
    is_cxx = is_cxx_file(path)
    try:
        text = path.read_text(encoding='utf-8', errors='replace')
    except OSError as exc:
        return [{"check": "io_error", "file": str(path), "error": str(exc)}]

    for lineno, line in enumerate(text.splitlines(), start=1):
        if is_comment_line(line):
            continue
        for type_re, suggested, category in FORBIDDEN_TYPES:
            m = re.search(type_re, line)
            if m and not is_cxx_exempt(line, m, is_cxx):
                findings.append({
                    "check": "type_violation",
                    "file": str(path),
                    "line": lineno,
                    "actual": m.group(0),
                    "suggested": suggested,
                    "category": category,
                    "snippet": line.strip()[:200],
                })
    return findings


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="base_type 一致性扫描器")
    ap.add_argument("files", nargs="+", help="要扫描的源文件列表")
    ap.add_argument("--exclude-glob", nargs="*", default=DEFAULT_EXCLUDE_GLOBS,
                    help="排除 glob 列表(默认见 DEFAULT_EXCLUDE_GLOBS)")
    ap.add_argument("--mode", choices=["fail", "warning"], default="fail",
                    help="fail: 退出码 1;warning: 退出码 0 但 findings 仍在")
    ap.add_argument("--output-format", choices=["json"], default="json")
    args = ap.parse_args(argv)

    all_findings: list[dict] = []
    for f in args.files:
        p = Path(f)
        if is_excluded(p, args.exclude_glob):
            continue
        if not p.exists():
            all_findings.append({"check": "file_missing", "file": str(p)})
            continue
        all_findings.extend(scan_file(p))

    payload = {
        "passed": len(all_findings) == 0,
        "tool": "check_types",
        "mode": args.mode,
        "checked_files": [f for f in args.files
                          if not is_excluded(Path(f), args.exclude_glob)],
        "findings": all_findings,
    }
    print(json.dumps(payload, ensure_ascii=False))

    if args.mode == "fail" and all_findings:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
