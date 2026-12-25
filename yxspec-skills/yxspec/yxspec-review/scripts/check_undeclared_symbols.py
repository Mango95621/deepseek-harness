#!/usr/bin/env python3
"""check_undeclared_symbols.py — 外部符号权威性扫描器

扫描本模块源文件(.c / .h)对外引用的所有"外部函数/枚举/宏"符号,
对照 plan frontmatter 的 upstream_apis[] + repo_interfaces_file 列出 .h 文件做存在性验证。
不在白名单 / 标准库 / 工具库 / 宏 → findings(供 yxspec-coding-worker Step 4 self-check 集成)。

工作流:
1. 用正则提取本模块源文件中的"调用"形式:foo( / enum CONST_NAME / SOME_MACRO( / struct bar
2. 对每个提取到的 symbol,在 repo_interfaces_file.json 列出的 .h 路径集合中 grep 验证
3. 不在 upstream_apis[] 也未在 .h 中匹配 → findings(疑为臆造)
4. 通过过滤:utils_* / LOG* / RTN_OK / INT*U / BOOLEAN / VOID / NULL / TRUE / FALSE / MODULE_DECLARE
5. 通过过滤:C 标准库(<string.h> / <stdio.h> 等)符号
6. 通过过滤:本模块自身定义(在源文件中能找到 { signature } 或 enum { ... CONST_NAME ... })

退出码:
  0  无 findings
  1  有 findings(可阻塞 self_check=passed)
  2  脚本错误

用法:
  python3 check_undeclared_symbols.py \\    # 宿主路径 .claude/scripts/（铺设后）或包内 ops/ 均可
      --source-files project/source/app_src/features/bt_app/bt_app.c \\
      --repo-interfaces project/tasks/coding-plan/repo-interfaces-mod-008.json \\
      --upstream-apis <plan frontmatter upstream_apis[] 的 function 名列表>
      # 默认 mode=fail，命中即 exit 1，无需显式 --mode
"""
from __future__ import annotations
import argparse
import json
import re
import sys
from pathlib import Path
from typing import Iterable

# 允许通过的"系统符号"白名单(不查 upstream_apis / .h)
# 按类别分组(每类单独加新条目时不影响其他类),迭代时按需补登
SYSTEM_WHITELIST = {
    # C 标准库
    'cstd_io':      {'printf', 'sprintf', 'snprintf', 'fprintf', 'vprintf', 'vsprintf', 'vsnprintf'},
    'cstd_string':  {'strlen', 'strcmp', 'strncmp', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strchr', 'strstr',
                     'memset', 'memcpy', 'memcmp', 'memmove'},
    'cstd_mem':     {'malloc', 'free', 'calloc', 'realloc'},
    'cstd_conv':    {'atoi', 'atol', 'strtol', 'strtoul', 'abs', 'labs'},
    'cstd_null':    {'NULL', 'TRUE', 'FALSE', 'EOF'},
    # utils 工具库(按子模块)
    'utils_mem':     {'utils_mem_memset', 'utils_mem_memcpy', 'utils_mem_memcmp', 'utils_mem_memmove'},
    'utils_str':     {'utils_str_strlen', 'utils_str_strcmp', 'utils_str_strncmp', 'utils_str_strcpy',
                         'utils_str_strncpy', 'utils_str_strcat', 'utils_str_strchr', 'utils_str_strstr'},
    'utils_crypto':  {'utils_md5_*', 'utils_aes_*', 'utils_sha256_*', 'utils_base64_*'},
    'utils_stream':  {'utils_stream_*'},
    # 日志宏
    'log_macro':        {'LOG_DEBUG', 'LOG_INFO', 'LOG_WARN', 'LOG_ERROR'},
    # 项目基础类型(同时由 check_types 强约束)
    'base_type':          {'INT8U', 'INT8S', 'INT16U', 'INT16S', 'INT32U', 'INT32S', 'INT64U', 'INT64S',
                         'UINT8', 'UINT16', 'UINT32', 'UINT64',
                         'BOOLEAN', 'VOID', 'CHAR', 'FP32', 'FP64', 'INTPTR', 'UINTPTR'},
    # 返回码
    'rtn_code':         {'RTN_OK', 'RTN_ERR', 'RTN_FAIL'},
    # 装配宏(base_module.h)
    'module_macro':     {'MODULE_DECLARE', 'MODULE_CREATE', 'MODULE_REGISTER', 'MODULE_FUNC_REGISTER'},
    # 通用 OS
    'os_macro':         {'OS_ASSERT', 'RETURN_VOID'},
    # C 关键字(避免误报,不应出现在调用中但被正则误抓)
    'c_keyword':        {'extern', 'static', 'const', 'volatile', 'register', 'inline', 'sizeof',
                         'return', 'if', 'for', 'while', 'switch', 'do', 'else', 'case', 'break',
                         'continue', 'goto', 'default', 'defined'},
    # POSIX socket / 网络字节序 / fd_set 宏 / strerror(lwip/POSIX 系统 API)
    'posix_socket':     {'socket', 'connect', 'close', 'select', 'recv', 'send', 'recvfrom', 'sendto',
                         'bind', 'listen', 'accept', 'shutdown', 'setsockopt', 'getsockopt', 'ioctl', 'fcntl',
                         'htons', 'htonl', 'ntohs', 'ntohl',
                         'inet_addr', 'inet_ntoa', 'inet_pton', 'inet_aton', 'strerror',
                         'FD_SET', 'FD_ZERO', 'FD_CLR', 'FD_ISSET', 'FD_INIT'},
    # POSIX 文件 IO
    'posix_fs':         {'fopen', 'fclose', 'fread', 'fwrite', 'fseek', 'feof', 'ftell', 'fflush',
                         'open', 'read', 'write', 'lseek', 'unlink', 'remove', 'stat'},
    # filesys 文件 IO 封装(common/filesys/filesys_if.h)
    'fs':            {'fopen_m', 'fclose_m', 'fread_m', 'fwrite_m', 'fseek_m'},
    # 项目公共宏(common/system, common/timer, common/base_type, debug)
    'project_macro':    {'UNUSED', 'LOG_INFO_HEX', 'LOG_DEBUG_HEX', 'LOG_WARN_HEX', 'LOG_ERROR_HEX',
                         'OS_RESET_ERRID', 'PERIOD_MILTICK', 'PERIOD_SECOND', 'PERIOD_MINUTE',
                         'SECOND', 'MINUTE'},
}
# 展开供白名单查找
_FLAT_WHITELIST = {s for cat in SYSTEM_WHITELIST.values() for s in cat}
# 前缀白名单:符号以这些前缀开头即放行(工具库子模块 / lwip SDK,符号在其头文件集中可信)
SYSTEM_PREFIX_WHITELIST = {
    'utils_mem_', 'utils_str_', 'utils_list_', 'utils_rbuf_', 'utils_crc_',
    'utils_md5_', 'utils_aes_', 'utils_sha256_', 'utils_base64_',
    'utils_stream_', 'lwip_', 'LWIP_',
    # 项目核心基础设施 API(符号在 common/core / common/timer / al/api / common/system 头文件集中可信)
    'core_', 'timer_', 'ia_sys_', 'sys_',
    # DSC 数据共享中心(common/dsc/dsc_if.h,模块 API 速查 §D 已文档化:publish/subscribe + lock/unlock)
    'dsc_',
}
# 注释 / 字符串字面量内的命中不算
_COMMENT_OR_STRING_RE = re.compile(r'^\s*(//|/\*|\*)|^\s*\*|".*"\s*$')
# 提取"调用形式" symbol:foo( / SOME_MACRO( / 结构体定义形式暂不查
_CALL_RE = re.compile(r'\b([A-Za-z_][A-Za-z_0-9]{2,})\s*\(')


def is_comment_or_string(line: str) -> bool:
    return bool(_COMMENT_OR_STRING_RE.search(line))


def extract_called_symbols(source_text: str) -> set[str]:
    """从源文件提取所有 'xxx(' 形式的符号(粗扫描)

    过滤规则：
    - 整行注释 (`//` `/*` `*` 开头)
    - 行内字符串字面量内的"xxx("(如 `LOG_INFO("foo(%d)", ...)` 中的 `foo(` 是字符串内容,不是调用)
    - 长度 ≤ 4 的 token(协议字段描述 ACC(1) GPS(1) CellID(4) 之类,或局部变量,不是函数调用)
    """
    symbols: set[str] = set()
    for line in source_text.splitlines():
        if is_comment_or_string(line):
            continue
        # 剥离行内字符串字面量("..." 与 '...'),避免误抓字符串里的 "func(" 形式
        stripped = re.sub(r'"(?:\\.|[^"\\])*"', '""', line)
        stripped = re.sub(r"'(?:\\.|[^'\\])*'", "''", stripped)
        for m in _CALL_RE.finditer(stripped):
            sym = m.group(1)
            # 长度 ≤ 4 的 token(全大写或全小写)一般是字段描述/局部变量,不是函数调用
            if len(sym) <= 4:
                continue
            # 排除字段调用: .sym( / ->sym( (结构体函数指针字段,本模块自有,非外部函数引用)
            pre = stripped[:m.start(1)].rstrip()
            if pre.endswith('.') or pre.endswith('->'):
                continue
            symbols.add(sym)
    return symbols


def extract_defined_symbols(source_text: str) -> set[str]:
    """提取本模块源文件中定义/声明的符号(函数定义名 / #define 宏 / typedef 名)。

    用于放行本模块自身调用——脚本 docstring 声称过滤"本模块自身定义"但历史实现遗漏,
    导致本模块 static 函数 / 宏 / enum 常量被误报为 undeclared。本函数补齐该过滤。
    宁可宽松(多放行本模块真实定义),少误报。
    """
    defined: set[str] = set()
    # 函数定义体: name(...) {  (单行签名;多行签名由 #define / 头文件声明兜底)
    for m in re.finditer(r'\b([A-Za-z_][A-Za-z_0-9]{2,})\s*\([^;{}]*\)\s*\{', source_text):
        defined.add(m.group(1))
    # #define NAME  (对象式 / 函数式宏名)
    for m in re.finditer(r'#define\s+([A-Za-z_][A-Za-z_0-9]{2,})', source_text):
        defined.add(m.group(1))
    # typedef ... NAME;  (typedef 类型别名)
    for m in re.finditer(r'typedef\s+[^;{}]+\b([A-Za-z_][A-Za-z_0-9]{2,})\s*;', source_text):
        defined.add(m.group(1))
    # 函数指针变量声明: static VOID (*name)(...) = NULL;（本模块自有回调变量,调用处 name(...) 不算外部引用）
    for m in re.finditer(r'\(\s*\*\s*([A-Za-z_][A-Za-z_0-9]{2,})\s*\)\s*\(', source_text):
        defined.add(m.group(1))
    return defined


def load_repo_interfaces(repo_interfaces_file: str) -> tuple[set[str], list[str]]:
    """加载 repo_interfaces_*.json,返回 (declared_symbols, header_paths)"""
    p = Path(repo_interfaces_file)
    if not p.exists():
        return set(), []
    try:
        data = json.loads(p.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return set(), []
    declared: set[str] = set()
    headers: list[str] = []
    for sym in data.get('declared_symbols', []) or []:
        if isinstance(sym, dict):
            name = sym.get('name')
            if name:
                declared.add(name)
        elif isinstance(sym, str):
            declared.add(sym)
    for h in (data.get('resolved_headers') or data.get('headers') or []):
        if isinstance(h, str):
            headers.append(h)
    return declared, headers


def grep_symbol_in_headers(symbol: str, headers: list[str], source_root: str) -> str | None:
    """在 headers 列表的 .h 文件中 grep symbol,返回首个命中 (file:line) 或 None"""
    for h in headers:
        p = Path(source_root) / h if source_root else Path(h)
        if not p.exists():
            continue
        try:
            text = p.read_text(encoding='utf-8', errors='replace')
        except OSError:
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            if re.search(r'\b' + re.escape(symbol) + r'\b', line):
                return f"{h}:{lineno}"
    return None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="外部符号权威性扫描器")
    ap.add_argument("--source-files", nargs="+", required=True)
    ap.add_argument("--repo-interfaces", default=None,
                    help="repo-interfaces-mod-NNN.json 路径(可选)")
    ap.add_argument("--upstream-apis", nargs="*", default=[],
                    help="plan frontmatter upstream_apis[] 的 api 名列表(可选)")
    ap.add_argument("--source-root", default="project/source/app_src",
                    help="header 相对根,默认 project/source/app_src")
    ap.add_argument("--mode", choices=["fail", "warning"], default="fail")
    args = ap.parse_args(argv)

    # 1. 加载 whitelist
    upstream_set: set[str] = set()
    for a in args.upstream_apis or []:
        if isinstance(a, dict):
            fn = a.get('function') or a.get('name')
            if fn:
                upstream_set.add(fn)
        elif isinstance(a, str):
            upstream_set.add(a)
    repo_declared, repo_headers = (set(), [])
    if args.repo_interfaces:
        repo_declared, repo_headers = load_repo_interfaces(args.repo_interfaces)
    # 合并白名单
    allowed = _FLAT_WHITELIST | upstream_set | repo_declared

    # 2. 提取本模块调用符号 + 本模块自身定义符号(自身定义加入 allowed 放行)
    all_symbols: set[str] = set()
    module_defined: set[str] = set()
    for sf in args.source_files:
        p = Path(sf)
        if not p.exists():
            continue
        try:
            text = p.read_text(encoding='utf-8', errors='replace')
        except OSError:
            continue
        all_symbols |= extract_called_symbols(text)
        module_defined |= extract_defined_symbols(text)
    allowed |= module_defined

    # 3. 过滤:allowed 中直接放行
    findings: list[dict] = []
    for sym in sorted(all_symbols):
        if sym in allowed:
            continue
        # 前缀白名单(utils_* / lwip_* 等工具库/SDK 前缀)
        if any(sym.startswith(pfx) for pfx in SYSTEM_PREFIX_WHITELIST):
            continue
        # 在 repo headers 中 grep 验证
        evidence = grep_symbol_in_headers(sym, repo_headers, args.source_root)
        if evidence:
            continue  # .h 里有定义,通过
        # 未在白名单 + 未在 .h 命中 → findings
        findings.append({
            "check": "undeclared_symbol",
            "symbol": sym,
            "evidence": "no_match_in_upstream_apis_no_match_in_repo_headers",
            "suggestion": (
                f"在 upstream_apis[] 添加 / 或在 repo_interfaces_*.json 补登 / "
                f"或确认它属于 SYSTEM_WHITELIST / C 标准库"
            ),
        })

    payload = {
        "passed": len(findings) == 0,
        "tool": "check_undeclared_symbols",
        "mode": args.mode,
        "checked_files": args.source_files,
        "extracted_symbols_count": len(all_symbols),
        "allowed_via_upstream": len(upstream_set),
        "allowed_via_repo_declared": len(repo_declared),
        "findings": findings,
    }
    print(json.dumps(payload, ensure_ascii=False))

    if args.mode == "fail" and findings:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
