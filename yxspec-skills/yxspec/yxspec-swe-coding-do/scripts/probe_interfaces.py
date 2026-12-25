#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_interfaces.py — 工程接口现场抽取工具

从 plan-worker 提供的 upstream 模块名列表出发，按命名约定解析为 .h 文件路径，
Read 工程中真实存在的 .h，用正则抽取函数声明 + 宏定义，输出结构化 JSON。

设计原则：
  - 纯事实抽取，不做对账判断（对账留给 plan-worker）
  - 不展开 #include 套娃（避免 declared_symbols 膨胀）
  - 仅扫函数 + 宏（不扫 struct/enum/typedef，worker Read .h 时自然可见）
  - baseline_action=new 时直接输出空 declared_symbols

CLI:
  probe_interfaces.py
    [--params-file <path>]                  自动从 params.json 读取 module-id/name/baseline/upstream
    [--upstream-modules-hint <m1,m2,m3>]     上游模块名（逗号分隔；--params-file 缺 upstream 时 fallback）
    [--module-name <name>]                  本模块名（--params-file 缺则 fallback）
    [--module-id <MOD-XXX>]                 模块 ID（--params-file 缺则 fallback）
    [--source-root project/source/app_src]
    [--baseline-action new|evolve|retain]   （--params-file 缺则 fallback）
    [--out <path>]                          缺省时按 §4 slug 派生 lowercase `repo-interfaces-mod-{nnn}.json`
    [--summary]

退出码：
  0 — 正常输出
  3 — 参数错误 / source-root 不存在
"""

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


# ---------- 接口抽取正则 ----------

# 函数声明：返回类型 + 函数名 + 括号 + ;
_FUNC_DECL_RE = re.compile(
    r'^\s*'
    r'(?!\s*typedef\b)'
    r'(?:static\s+|extern\s+|inline\s+|__inline\s+)*'
    r'(?:const\s+|volatile\s+|unsigned\s+|signed\s+)*'
    r'(?:struct\s+\w+\s*\*?|union\s+\w+\s*\*?|enum\s+\w+\s*\*?|\w+)'
    r'(?:\s+\**\s*|\*\s*)'
    r'(?P<name>[A-Za-z_]\w*)'
    r'\s*\([^;{]*\)\s*;',
    re.MULTILINE,
)

# 宏定义：#define NAME
_MACRO_DEF_RE = re.compile(
    r'^\s*#\s*define\s+(?P<name>[A-Z_][A-Z0-9_]{1,})\b',
    re.MULTILINE,
)

# C 关键字 / 常见类型，用于排除函数声明误匹配
_C_KEYWORDS = frozenset({
    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
    'break', 'continue', 'return', 'goto', 'sizeof', 'typedef',
    'struct', 'union', 'enum', 'static', 'extern', 'const', 'volatile',
    'inline', '__inline', 'register', 'auto', 'void', 'char', 'short',
    'int', 'long', 'float', 'double', 'signed', 'unsigned',
    'INT8U', 'INT8S', 'INT16U', 'INT16S', 'INT32U', 'INT32S',
    'UINT8', 'UINT16', 'UINT32', 'UINT64', 'BOOL', 'BOOLEAN',
})


# ---------- 模块名 → 头文件候选 ----------

def _candidate_headers_for_module(name, source_root):
    """按命名约定枚举该模块对外接口头文件候选路径（按优先级）。

    映射规则：
      命名兼容：name 可能带也可能不带  前缀；目录命名约定
      pe_io → common/pe_io/pe_io_if.h（目录去  前缀，文件保留 ）
      gsm   → common/gsm/gsm_if.h
      gnss     → features/gnss/gnss_if.h（目录裸名，文件带  前缀）
      tl_mqtt  → features/tsp/tl_mqtt/tl_mqtt.h（TSP 子族）
    ISSUE-16 补充三类真实布局：
      目录短名族：net → features/net/net_if.h（目录去  后短于模块名）
      父目录族：  comm_uart → features/comm/uart/comm_uart_if.h（features/<parent>/<name>/）
      文件名不带模块名：parser → common/parser/parser_if.h（common/*/<short>_if.h）
    """
    cand_paths = []
    short = name[3:] if name.startswith("") else name

    # 完整名（含  前缀）作为目录尝试
    cand_paths.extend([
        f"common/{name}/{name}_if.h",
        f"common/{name}/{name}_if.h",
        f"features/{name}/{name}_if.h",
        f"features/{name}/{name}_if.h",
        f"features/tsp/{name}/{name}_if.h",
        f"features/tsp/{name}/{name}_if.h",
    ])

    # 去  前缀后的目录名尝试（基线模块约定）
    if name.startswith(""):
        cand_paths.extend([
            f"common/{short}/{name}_if.h",
            f"common/{short}/{short}_if.h",
            f"common/{short}/{name}_if.h",
            f"features/{short}/{name}_if.h",
            f"features/{short}/{short}_if.h",
            f"features/{short}/{short}_if.h",
            f"al/api/{name}.h",
            f"al/api/ia_{short}.h",
        ])
    else:
        # 反向：模块名不带 ，文件可能带  前缀
        cand_paths.extend([
            f"common/{name}/{name}_if.h",
            f"features/{name}/{name}_if.h",
            f"al/api/ia_{name}.h",
        ])

    # ISSUE-16：父目录族/目录别名（features/<一层任意>/<name|short>/xxx_if.h；
    # common/<一层任意>/<name|short>_if.h）。* 限一层目录，scandir 枚举避免全树 glob
    for base in ("features", "common"):
        base_dir = source_root / base
        if not base_dir.is_dir():
            continue
        try:
            subdirs = [e.name for e in os.scandir(base_dir) if e.is_dir()]
        except OSError:
            continue
        for sub in subdirs:
            cand_paths.extend([
                f"{base}/{sub}/{name}/{name}_if.h",
                f"{base}/{sub}/{name}/{name}_if.h",
                f"{base}/{sub}/{short}/{short}_if.h",
                f"{base}/{sub}/{name}_if.h",
                f"{base}/{sub}/{short}_if.h",
                f"{base}/{sub}/{short}/{short}_if.h",
            ])

    # AL 命名约定：ia_nad 类
    if name.startswith("ia_"):
        cand_paths.append(f"al/api/{name}.h")

    # 兜底
    cand_paths.extend([
        f"al/api/{name}.h",
        f"features/tsp/{name}.h",
        f"{name}.h",
    ])

    candidates = []
    seen = set()
    for rel in cand_paths:
        if rel in seen:
            continue
        seen.add(rel)
        abs_p = source_root / rel
        candidates.append((rel, abs_p, abs_p.exists()))
    return candidates


def _include_backtrace_header(name, source_root, max_depth=4):
    """ISSUE-16 兜底：候选全 miss 时，受限 grep `#include.*<name>` 反查真实头路径。

    只扫 *.c/*.h（depth ≤ max_depth），命中形如 `#include "features/comm/uart/comm_uart_if.h"`
    或 `#include "../../xxx_if.h"` 的行时，取 include 目标文件名含 name/short 的
    绝对化路径返回 (rel_path, None)；无命中返回 (None, None)。
    """
    hits = []
    name_l = name.lower()
    short = name_l[3:] if name_l.startswith("") else name_l
    base_depth = len(source_root.parts)
    for root, _dirs, files in os.walk(source_root):
        depth = len(Path(root).parts) - base_depth
        if depth > max_depth:
            _dirs[:] = []
            continue
        norm = root.replace("\\", "/")
        if "/sdk/" in norm + "/":
            continue
        for f in files:
            if not (f.endswith(".c") or f.endswith(".h")):
                continue
            p = Path(root) / f
            try:
                text = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for m in re.finditer(r'#\s*include\s+[<"]([^">]+)[">]', text):
                inc = m.group(1)
                stem = Path(inc).stem.lower()
                if name_l in stem or (short and short in stem and stem.endswith("_if")):
                    hits.append((inc, norm, stem))
    if not hits:
        return None
    # include 路径转 source_root 相对路径：优先按 include 字面相对路径探测
    for inc, _root, _stem in hits:
        cand = source_root / inc
        if cand.is_file():
            return inc
    # 相对引用（../..）无法直接定位时，按文件名在 source_root 内一层 glob 找
    stems = {Path(h[0]).name for h in hits}
    for base in ("features", "common", "al"):
        for pattern_dir, _dirs, files in os.walk(source_root / base):
            for f in files:
                if f in stems:
                    return str(Path(pattern_dir).relative_to(source_root)).replace("\\", "/") + "/" + f
    return None


def resolve_headers_from_modules(upstream_modules, source_root):
    """逐模块解析为首个命中的 _if.h 路径。

    返回：
      resolved: [{"module": name, "header": <rel_path>, "resolved_by"?: "include-backtrace"}]
      missing:  [{"module": name, "candidates_tried": [<rel>, ...]}]
    """
    resolved = []
    missing = []
    for name in upstream_modules:
        candidates = _candidate_headers_for_module(name, source_root)
        hit = next((rel for rel, _, exists in candidates if exists), None)
        if hit:
            resolved.append({"module": name, "header": hit})
            continue
        # ISSUE-16 兜底：受限 grep #include 反查真实头路径
        bt = _include_backtrace_header(name, source_root)
        if bt:
            resolved.append({"module": name, "header": bt, "resolved_by": "include-backtrace"})
        else:
            missing.append({
                "module": name,
                "candidates_tried": [rel for rel, _, _ in candidates],
            })
    return resolved, missing


# ---------- 头文件 → 符号抽取 ----------

def _join_continuation_lines(text):
    """把以 \\ 结尾的行与下一行合并；圆括号未闭合的跨行声明也合并为单行。"""
    out_lines = []
    buf = ''
    depth = 0
    for line in text.split('\n'):
        if buf or depth > 0:
            buf += ' ' + line.strip()
        else:
            buf = line
        if buf.rstrip().endswith('\\'):
            buf = buf.rstrip()[:-1]
            continue
        if '{' not in buf:
            depth = buf.count('(') - buf.count(')')
        else:
            depth = 0
        if depth <= 0:
            out_lines.append(buf)
            buf = ''
            depth = 0
    if buf:
        out_lines.append(buf)
    return '\n'.join(out_lines)


def _locate_line_in_original(text, symbol_name):
    pat = re.compile(r'\b' + re.escape(symbol_name) + r'\s*\(')
    m = pat.search(text)
    return text[:m.start()].count('\n') + 1 if m else 0


def extract_symbols_from_header(header_rel, source_root):
    """对单个 .h 文件抽函数声明 + 宏定义。返回 (symbols, error)."""
    abs_path = source_root / header_rel
    if not abs_path.exists():
        return [], f'header_not_found: {abs_path}'
    try:
        text = abs_path.read_text(encoding='utf-8', errors='ignore')
    except OSError as e:
        return [], f'read_failed: {abs_path} ({e})'

    text_no_line_cmt = re.sub(r'//[^\n]*', '', text)
    text_no_cmt = re.sub(r'/\*.*?\*/', '', text_no_line_cmt, flags=re.DOTALL)
    text_joined = _join_continuation_lines(text_no_cmt)

    symbols = []
    seen = set()

    for m in _FUNC_DECL_RE.finditer(text_joined):
        name = m.group('name')
        if name in _C_KEYWORDS or name in seen:
            continue
        line_no = _locate_line_in_original(text, name)
        seen.add(name)
        symbols.append({
            'name': name,
            'kind': 'function',
            'file': str(header_rel).replace('\\', '/'),
            'line': line_no,
            'visibility': 'public',
        })

    for m in _MACRO_DEF_RE.finditer(text_no_cmt):
        name = m.group('name')
        if name in seen:
            continue
        line_no = text_no_cmt[:m.start()].count('\n') + 1
        seen.add(name)
        symbols.append({
            'name': name,
            'kind': 'macro',
            'file': str(header_rel).replace('\\', '/'),
            'line': line_no,
            'visibility': 'public',
        })

    return symbols, None


# ---------- 主流程 ----------

def probe(args):
    source_root = Path(args.source_root)
    if not source_root.exists():
        print(f'FATAL: source-root not found: {source_root}', file=sys.stderr)
        return 3

    # --params-file 自动推导 module-id/name/baseline/upstream
    params_data = {}
    if getattr(args, 'params_file', None):
        params_path = Path(args.params_file)
        if not params_path.exists():
            print(f'FATAL: params-file not found: {params_path}', file=sys.stderr)
            return 3
        try:
            params_data = json.loads(params_path.read_text(encoding='utf-8'))
        except Exception as e:
            print(f'FATAL: params-file parse failed: {e}', file=sys.stderr)
            return 3

    # 缺省时按 §4 slug 派生 lowercase 输出路径
    out_path = Path(args.out) if args.out else None
    module_id = (args.module_id
                 or params_data.get('module_id')
                 or 'UNKNOWN')
    module_name = (args.module_name
                   or params_data.get('module_name')
                   or 'unknown')
    # argparse default='new' 永远 truthy，必须显式 None 才 fallback
    _ba_arg = args.baseline_action if getattr(args, 'baseline_action', None) != 'new' else None
    baseline_action = (_ba_arg
                       or params_data.get('baseline_action')
                       or 'new')

    if out_path is None:
        # 从 params.json 读 repo_interfaces_out（rule 与 tool 解耦）
        # 仅当 params_data 也缺失时才回退到 §4 slug 默认值（避免规则与工具双向耦合）
        repo_hint = params_data.get('repo_interfaces_out') if params_data else None
        if repo_hint:
            out_path = Path(repo_hint)
        else:
            # §4 slug 兜底：`repo-interfaces-mod-{nnn}.json`
            nnn = module_id.split('-')[1] if '-' in module_id else module_id
            out_path = Path(f'project/tasks/coding-plan/repo-interfaces-mod-{nnn}.json')

    if module_id == 'UNKNOWN':
        print('FATAL: --module-id 未提供且 --params-file 无 module_id 字段', file=sys.stderr)
        return 3

    # baseline_action=new → 输出空 JSON 直接退出（new 模块工程接口尚未存在；
    # 但 upstream_modules 仍可正常解析。本模块自身的 _if.h 由 plan-worker
    # 在 Step 3-2-X TBD 硬门中按 source_files 自查，不归本脚本职责）
    if baseline_action == 'new':
        # 即便 new 模块也需要返回 upstream 接口白名单 — 业务编码必然要调上游 API
        # 仅在 upstream_modules 全空时才返回真正的空 JSON
        pass

    upstream = []
    # upstream 推导优先级 CLI flag → params.json
    if args.upstream_modules_hint:
        upstream = [m.strip() for m in args.upstream_modules_hint.split(',') if m.strip()]
    elif params_data.get('upstream_modules_hint'):
        upstream = list(params_data['upstream_modules_hint'])

    # W4a 回退：plan-worker 从 SW-ARCH 语义提取的额外模块名
    if getattr(args, 'extra_modules', None):
        extra = [m.strip() for m in args.extra_modules.split(',') if m.strip()]
        seen = set(upstream)
        for m in extra:
            if m not in seen:
                upstream.append(m)
                seen.add(m)

    if not upstream:
        short0 = module_name[3:] if module_name.startswith('') else module_name
        _sr0 = Path(args.source_root) if getattr(args, 'source_root', None) else Path('project/source/app_src')
        _df0 = any(_sr0.glob(f'*/{module_name}/')) or any(_sr0.glob(f'*/{short0}/'))
        result = {
            'module_id': module_id,
            'module_name': module_name,
            'if_plan_action': baseline_action,
            'baseline_action': 'evolve' if _df0 else 'new',
            'probed_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            'declared_symbols': [],
            'missing_headers': [],
            'note': 'upstream_modules_hint 为空：本模块无外部 API 依赖（或调用方未传）',
        }
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2),
                            encoding='utf-8')
        if args.summary:
            print(f'[probe] {module_id} ({module_name}) upstream=[] → empty JSON written')
        return 0

    # 1. 模块名 → 头文件路径
    resolved, missing_mods = resolve_headers_from_modules(upstream, source_root)

    # 2. 逐头文件抽符号
    all_symbols = []
    scanned_count = 0
    missing_headers = []
    for entry in resolved:
        syms, err = extract_symbols_from_header(entry['header'], source_root)
        if err:
            missing_headers.append({'path': entry['header'], 'error': err,
                                    'module': entry['module']})
            continue
        scanned_count += 1
        # 标注每个符号属于哪个上游模块
        for s in syms:
            s['upstream_module'] = entry['module']
        all_symbols.extend(syms)

    # 3. 整合 missing_modules
    for mm in missing_mods:
        missing_headers.append({
            'module': mm['module'],
            'error': 'header_not_found: 候选路径全部缺失',
            'candidates_tried': mm['candidates_tried'][:6],
        })

    # 4. 去重（同名优先保留 function，再 macro；同名同 kind 保留首次出现）
    dedup = {}
    for s in all_symbols:
        key = (s['name'], s['kind'])
        if key not in dedup:
            dedup[key] = s
    declared_symbols = sorted(dedup.values(),
                              key=lambda x: (x.get('upstream_module', ''),
                                             x['name'], x['kind']))

    # 5. 写 JSON
    # ISSUE-25 字段消歧：if_plan_action = IF-MOD plan 侧口径（CLI/params 传入的
    # baseline_action，MOD-008 场景为 new）；baseline_action = 模块目录实测口径
    # （= probe_module_state 语义：源码树存在本模块目录 → evolve/retain，否则 new），
    # 两字段并存，消费方按语义各取所需，不再同名异源
    short = module_name[3:] if module_name.startswith('') else module_name
    _src_root = Path(args.source_root) if getattr(args, 'source_root', None) else Path('project/source/app_src')
    dir_found = any(_src_root.glob(f'*/{module_name}/')) or any(_src_root.glob(f'*/{short}/'))
    result = {
        'module_id': module_id,
        'module_name': module_name,
        'if_plan_action': baseline_action,
        'baseline_action': 'evolve' if dir_found else 'new',
        'probed_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'upstream_modules': upstream,
        'resolved_headers': [e['header'] for e in resolved],
        'declared_symbols': declared_symbols,
        'missing_headers': missing_headers,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2),
                        encoding='utf-8')

    missing_count = len(missing_headers)
    if args.summary:
        msg = (f'[probe] {module_id} ({module_name}) baseline={baseline_action} '
               f'modules={len(upstream)} resolved={len(resolved)} '
               f'symbols={len(declared_symbols)} → {out_path}')
        if missing_count:
            msg += f' (missing: {missing_count})'
        print(msg)
    else:
        print(json.dumps({
            'ok': True,
            'out': str(out_path),
            'module_id': module_id,
            'baseline': baseline_action,
            'upstream_modules_total': len(upstream),
            'resolved_count': len(resolved),
            'headers_scanned_count': scanned_count,
            'headers_missing_count': missing_count,
            'missing_modules': [m.get('module') for m in missing_headers
                                if 'candidates_tried' in m],
            'symbol_count': len(declared_symbols),
        }, ensure_ascii=False))
    return 0


def main():
    parser = argparse.ArgumentParser(
        description='Probe project interfaces from upstream module list')
    parser.add_argument('--params-file', default=None,
                        help='params.json 路径，自动推导 module-id/name/baseline/upstream')
    parser.add_argument('--upstream-modules-hint', default='',
                        help='上游模块名（逗号分隔，如 pe_io,gnss,timer）')
    parser.add_argument('--module-name', default=None,
                        help='本模块名（用于结果标识）')
    parser.add_argument('--module-id', '--module', dest='module_id', default=None,
                        help='本模块 ID（如 MOD-015）')
    parser.add_argument('--source-root', default='project/source/app_src',
                        help='工程源码根目录，默认 project/source/app_src')
    parser.add_argument('--baseline-action',
                        choices=['new', 'evolve', 'retain'],
                        default=None, help='baseline_action（None 时 fallback 到 params.json，再 fallback 到 new）')
    parser.add_argument('--out', default=None,
                        help='输出 JSON 路径（缺省按 §4 slug 派生 lowercase `repo-interfaces-mod-{nnn}.json`）')
    parser.add_argument('--summary', action='store_true',
                        help='输出单行摘要而非 JSON（便于批量调用）')
    parser.add_argument('--extra-modules', default='',
                        help='额外上游模块名（W4a SW-ARCH 语义提取，逗号分隔）')
    args = parser.parse_args()
    return probe(args)


if __name__ == '__main__':
    sys.exit(main() or 0)
