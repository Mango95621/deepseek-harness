#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""freeze_interfaces.py — 接口冻结（contract-first / stub-first）。

do 阶段 MOD 并发编码前，把对外接口声明 + 共享类型从 SW-IF 冻结成可编译骨架：
  - new 模块：全量生成 <module>_if.h（include guard + 类型定义 + 函数声明）
             + <module>.c（每个 API 一个带 INTERFACE-FREEZE 标记的 stub）
  - evolve 模块：probe baseline 现有对外符号，仅补 SW-IF 声明但 baseline 完全缺失的项；
             命名以 baseline 实际为准（防 drift），drift 项只 warning 不自动改名

IF-MOD 合法缺失（delta=none）分流：上游 swe-arch-if 按 public_api_delta 决定是否
生成 IF-MOD 文档——「无接口增量即不生成」是正确设计（避免 AI 填空文档幻觉签名）。
本消费端据此分流，不再把「无 IF-MOD」一律判 error：
  - evolve + 无 IF-MOD → delta=none，签名权威=baseline 头，freeze 无事可做（evolve_noop）
  - new + 无 IF-MOD    → 纯消息/无 public API 模块，自举最小骨架（freeze_skeleton_module）
真错误（含接口增量但 IF-MOD 真丢）由上游门禁 scan_arch.py registry-consistency-check
#ifmod_coverage 拦截，本脚本只负责优雅降级。

数据源：SW-IF markdown（无机读伴生，直接正则解析）：
  - 「头文件：」行 → header_path → include guard 名
  - 「## 数据类型定义」/「## 类型定义」段下所有 ```c fence → 整块拷入 .h
  - 每个「**函数原型：**」锚点后首个 ```c fence 代码行 → 函数声明
  - 每个 API「**返回值：**」表的失败行（-1 等）→ stub return 值

stub 防「假完成」三重防护：INTERFACE-FREEZE STUB 注释标记 + LOG_ERROR 日志 + 错误返回码。
MOD coding-worker 编码时检测 INTERFACE-FREEZE STUB 标记，整体替换 stub 函数体为真实实现。

被 scan_arch.py 的 freeze-interfaces 子命令调用，也可独立 CLI 运行。
"""

import argparse
import json
import re
import sys
from pathlib import Path

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

STUB_MARK = 'INTERFACE-FREEZE STUB'


_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
from helpers.atomic_write import atomic_write_text  # noqa: E402
from helpers.exit_codes import ExitCode  # noqa: E402


# ---------- SW-IF markdown 解析 ----------

def _read_meta(text):
    """从 SW-IF MOD markdown 提取 module_name / header_path。

    策略（按优先级）：
    1. 从 YAML frontmatter 解析（如果存在）→ 最可靠
    2. 从 §1 模块标识 表格解析 → 当前 SW-IF MOD 模板格式
    3. fallback: 旧格式粗体文本（**模块名称：** / **头文件：**）
    4. 全部失败 → 返回 (None, None)，由调用方报 ERROR

    表格格式示例（§1 模块标识）:
        | 模块名 | tsp_mqtt |
        | 头文件 | features/tsp/tsp_mqtt/tsp_mqtt_if.h |
    """
    name = None
    header = None

    # 策略 1: YAML frontmatter（--- ... ---）
    fm = _parse_yaml_frontmatter(text)
    if fm:
        name = fm.get('module_name') or fm.get('name')
        header = fm.get('header_path') or fm.get('header')
        if name and header:
            return name, header

    # 策略 2: §1 模块标识 表格
    sec1 = _extract_section(text, r'^##\s+§1\s+模块标识')
    if sec1:
        name = _parse_table_field(sec1, '模块名')
        header = _parse_table_field(sec1, '头文件')

    # 策略 3: fallback 旧格式粗体文本（向后兼容旧模板）
    if not name:
        m = re.search(r'\*\*模块名称[：:]\*\*\s*`?\s*([^\s*`"]+)', text)
        if m:
            name = m.group(1).strip().strip('`"').strip()
    if not header:
        m = re.search(r'\*\*头文件[：:]\*\*\s*`?\s*([^\s*`"（(]+)', text)
        if m:
            header = m.group(1).strip().strip('`"').strip()

    return name, header


def _header_path_has_redundant_prefix(header_path, source_root):
    """header_path 不得是 source_root 下的完整路径（应相对 source_root）。

    ANOMALY-1/2 根因：SW-IF if-mod 头文件声明写成完整路径
    (project/source/app_src/features/...) 时，freeze 的 Path(source_root)/header_path
    会拼成双前缀。此处 fail-fast 拦截，要求上游声明相对 source_root (features/...)。
    判定基于 source_root 参数（通用，不硬编码目录字面量）。
    """
    def _norm(s):
        s = str(s).replace("\\", "/").strip().lstrip("/")
        while s.startswith("./"):
            s = s[2:]
        return s
    h = _norm(header_path)
    s = _norm(source_root)
    if not s:
        return False
    return h.startswith(s + "/")


def _parse_yaml_frontmatter(text):
    """解析 markdown 文件开头的 YAML frontmatter (--- ... ---)。

    返回 dict，解析失败或不存在返回 None。
    主路径走 PyYAML（支持嵌套结构 / 多行值 / 列表）；若 pyyaml 不可用则回退到
    自研正则（仅简单 key: value）。
    """
    if not text:
        return None
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---':
        return None
    end_idx = None
    for i in range(1, min(len(lines), 200)):
        if lines[i].strip() == '---':
            end_idx = i
            break
    if end_idx is None:
        return None
    block = "\n".join(lines[1:end_idx])
    try:
        import yaml  # type: ignore
        data = yaml.safe_load(block)
        if isinstance(data, dict):
            return data
    except ImportError:
        pass
    except Exception:
        pass
    # Fallback：自研正则（仅简单 key: value）。
    result = {}
    for line in block.splitlines():
        m = re.match(r'^(\w[\w_-]*)\s*:\s*(.+)$', line.strip())
        if m:
            key = m.group(1)
            val = m.group(2).strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
                val = val[1:-1]
            result[key] = val
    return result if result else None


def _extract_section(text, heading_pattern):
    """从 markdown 文本中提取指定标题下的内容段。

    从匹配 heading_pattern 的标题行开始，到下一个同层级或更高级别标题
    （## 或 # 或 ---）为止。不包含标题行本身。
    返回该段所有行的字符串；未匹配返回 None。
    """
    lines = text.splitlines()
    start = None
    heading_level = None
    for i, ln in enumerate(lines):
        m = re.match(heading_pattern, ln)
        if m:
            start = i
            hdr = re.match(r'^(#+)\s', ln)
            heading_level = len(hdr.group(1)) if hdr else 2
            break
    if start is None:
        return None

    content_lines = []
    for i in range(start + 1, len(lines)):
        ln = lines[i]
        # --- 分隔符结束段
        if ln.strip() == '---':
            break
        # 同层级或更高级标题结束段
        hdr = re.match(r'^(#+)\s', ln)
        if hdr and len(hdr.group(1)) <= heading_level:
            break
        content_lines.append(ln)

    return '\n'.join(content_lines) if content_lines else None


def _parse_table_field(section_text, field_name):
    """从 markdown 表格中提取指定字段的值。

    表格格式:
        | 字段 | 值 |
        |------|-----|
        | 模块名 | tsp_mqtt |
        | 头文件 | `features/tsp/tsp_mqtt/tsp_mqtt_if.h` |

    匹配第一列与 field_name 匹配的行（兼容「模块名」「模块名称」等变体），
    返回第二列的值（自动剥离 ` 反引号包裹）。
    未匹配返回 None。
    """
    if not section_text:
        return None
    field_lower = field_name.lower().strip()
    for line in section_text.splitlines():
        # 跳过表头分隔行（|---|---|）
        if re.match(r'^\|[\s\-:|]+\|$', line.strip()):
            continue
        cells = [c.strip() for c in line.strip().strip('|').split('|')]
        if len(cells) >= 2 and cells[0]:
            # 第一列匹配（双向包含，兼容变体）
            candidate = cells[0].lower()
            if field_lower in candidate or candidate in field_lower:
                val = cells[1].strip().strip('`').strip()
                return val if val else None
    return None


def _extract_type_blocks(text):
    """抽全文所有 ```c fence 中的类型定义（typedef/#define），去重。

    SW-IF 类型定义分布不固定，且常与函数声明混在同一 fence（如 MOD-004 API695 块
    里 enum tl_tsp_link_state_t 后紧跟 tl_tsp_get_link_state 声明）。
    故逐 fence 提取「类型定义片段」（typedef ...; / 独立 #define），
    裸函数声明行交由 _parse_apis 处理，不在此重复。
    """
    blocks = []
    seen = set()
    for body in _iter_c_fences(text):
        for frag in _extract_typedef_fragments(body):
            key = re.sub(r'\s+', ' ', frag.strip())
            if key and key not in seen:
                seen.add(key)
                blocks.append(frag)
    return blocks


def _extract_typedef_fragments(body):
    """从一个 ```c 块里提取类型定义片段（typedef 块 + 关联 #define）。

    - typedef enum/struct/union { ... } name;  → 整段（含前置 #define 常量）
    - typedef <type> (*name)(...);              → 单行函数指针 typedef
    - 独立 #define CONST value                  → 单行宏（常量，类型相关）
    裸函数声明行（int foo(void);）不提取。
    """
    frags = []
    lines = body.splitlines()
    i = 0
    pending_defines = []
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        # 独立 #define（类型/常量）
        if re.match(r'#define\s+\w+', stripped):
            pending_defines.append(line)
            i += 1
            continue
        # 多行 typedef（enum/struct/union）
        if re.match(r'typedef\s+(enum|struct|union)\b', stripped) and '{' in body[body.find(stripped):]:
            depth = 0
            buf = []
            started = False
            j = i
            while j < len(lines):
                buf.append(lines[j])
                depth += lines[j].count('{') - lines[j].count('}')
                if '{' in lines[j]:
                    started = True
                if started and depth == 0 and ';' in lines[j]:
                    break
                j += 1
            frag = '\n'.join(pending_defines + buf)
            frags.append(frag)
            pending_defines = []
            i = j + 1
            continue
        # 单行 typedef（函数指针 / 简单别名）
        if re.match(r'typedef\b.*;', stripped):
            frag = '\n'.join(pending_defines + [line])
            frags.append(frag)
            pending_defines = []
            i += 1
            continue
        # 非 typedef、非 #define 行：清空 pending（避免把函数原型前的 #define 误关联）
        if stripped and not stripped.startswith('/*') and not stripped.startswith('*'):
            pending_defines = []
        i += 1
    return frags


def _iter_c_fences(segment):
    """返回 segment 中所有 ```c ... ``` 块的代码体（list[str]）。
    宽松匹配：```后可跟 c / 尾随空格。"""
    blocks = []
    for m in re.finditer(r'```[ \t]*c[^\n]*\n(.*?)```', segment, re.DOTALL):
        body = m.group(1).rstrip('\n')
        if body.strip():
            blocks.append(body)
    return blocks


def _parse_apis(text):
    """解析每个 API 定义块：返回 [{signature, fail_ret, is_void}]。

    锚点：'### ...' 标题。
    策略 1: 直接从 ### 块中取首个 ```c fence 的函数声明（当前 SW-IF MOD 格式）。
    策略 2: fallback '**函数原型：**' 标记后 ```c 块（旧格式兼容）。

    以 ```c 块存在与否过滤非 API 的 ### 标题。
    """
    apis = []
    # 按任意 ### 标题切分（### 后须紧跟空白，避免误切 #### 等更深标题）
    parts = re.split(r'^###\s+', text, flags=re.MULTILINE)
    # parts[0] 是首个 ### 标题前的内容，跳过
    for body in parts[1:]:
        # 策略 1: 直接提取首个 ```c fence（当前 SW-IF MOD 实际格式）
        cm = re.search(r'```[ \t]*c[^\n]*\n(.*?)```', body, re.DOTALL)
        if not cm:
            # 策略 2: fallback 旧格式 **函数原型：** 标记 + ```c
            cm = re.search(r'\*\*函数原型：\*\*\s*```[ \t]*c[^\n]*\n(.*?)```',
                           body, re.DOTALL)
        if not cm:
            continue
        sig_block = cm.group(1).strip()
        # 函数声明（自动跳过 doxygen 注释 / typedef / 宏等非函数声明行）
        sig = _normalize_signature(sig_block)
        if not sig:
            continue
        is_void = bool(re.match(r'^\s*void\s+\w+\s*\(', sig))
        fail_ret = _extract_fail_return(body, is_void)
        apis.append({'signature': sig, 'fail_ret': fail_ret, 'is_void': is_void})
    return apis


def _normalize_signature(block):
    """从函数原型块提取真正的函数声明行（剥离混入的 typedef/enum/struct 定义）。

    SW-IF 个别 API 块把类型定义与函数声明放同一 ```c（如 MOD-004 API695：
    enum tl_tsp_link_state_t 定义后紧跟 tl_tsp_get_link_state 声明）。
    需跳过 typedef 块，只取裸函数声明行。支持 C 跨行函数签名（参数换行，
    如 MOD-016 tailing_http 的 tailing_http_request 多行原型）。
    """
    lines = block.splitlines()
    # 逐行找「函数声明行」：含 ident( 且不在 typedef/struct 块内、不以 }/#开头
    depth = 0
    i = 0
    n = len(lines)
    while i < n:
        s = lines[i].strip()
        depth += s.count('{') - s.count('}')
        if not s or s.startswith('//') or s.startswith('/*') or s.startswith('*'):
            i += 1
            continue
        # 在 typedef 块内（depth>0）或块结束行（} name;）跳过
        if depth > 0 or s.startswith('}') or s.startswith('#'):
            i += 1
            continue
        if s.startswith('typedef'):
            i += 1
            continue
        # 候选函数声明：含 ident( ，且形如 [ret] name(args)
        # 若含 ( 但括号未闭合，前瞻合并后续行（支持 C 跨行签名）
        if '(' in s and s.count('(') > s.count(')'):
            j = i
            merged = s
            while merged.count('(') > merged.count(')') and j + 1 < n:
                nxt = lines[j + 1].strip()
                # 遇空行/注释/typedef/新块/新声明开头即停，防止误吞下一声明
                if (not nxt
                        or nxt.startswith(('//', '/*', '*', 'typedef', '#', '}'))
                        or '{' in nxt):
                    break
                merged = merged + ' ' + nxt
                j += 1
            s = merged
            i = j  # 跳过已吸收的行（循环末尾 i+=1）
        m = re.match(r'([A-Za-z_][\w\s\*]*\b\w+\s*\([^;{]*\))\s*;?', s)
        if m and '(' in m.group(1):
            return re.sub(r'\s+', ' ', m.group(1).strip())
        i += 1
    return None


def _extract_fail_return(body, is_void):
    """从「返回值：」表抽失败返回字面量。默认 -1。"""
    if is_void:
        return None
    # 找返回值表里非 0/非 E_OK 的行首字面（如 -1）
    rm = re.search(r'\*\*返回值：\*\*(.*?)(?=\*\*|\Z)', body, re.DOTALL)
    seg = rm.group(1) if rm else body
    # 表行：| -1 (E_NOT_OK) | ... |
    for m in re.finditer(r'\|\s*(-?\w+)\s*(?:\([^)]*\))?\s*\|', seg):
        val = m.group(1).strip()
        if val in ('0', 'E_OK', 'ERRCODE_OK'):
            continue
        if re.match(r'-?\d+$', val) or val.isupper():
            return val
    return '-1'


def _guard_name(header_path):
    """features/tl_ble/tl_ble_if.h → TL_BLE_IF_H。"""
    base = Path(header_path).name
    return re.sub(r'[^A-Za-z0-9]', '_', base).upper()


def _func_name(signature):
    """从签名抽函数名。"""
    m = re.search(r'(\w+)\s*\(', signature)
    return m.group(1) if m else None


def _defined_type_names(type_blocks):
    """从类型块抽本文件定义的类型名集合（} name; / typedef ... name;）。"""
    names = set()
    for blk in type_blocks:
        # } name;  （enum/struct/union）
        for m in re.finditer(r'\}\s*(\w+)\s*;', blk):
            names.add(m.group(1))
        # typedef xxx (*name)(...);  函数指针
        for m in re.finditer(r'typedef\s+.*\(\s*\*\s*(\w+)\s*\)', blk):
            names.add(m.group(1))
        # typedef base name;  简单别名
        for m in re.finditer(r'typedef\s+[\w\s\*]+?\b(\w+)\s*;', blk):
            names.add(m.group(1))
    return names


def _referenced_types(signatures, type_blocks):
    """从函数签名 + 类型块体里抽所有 *_t / *_E 类型引用（排除标准 C 类型）。"""
    # base_type.h / stdint 标准类型白名单：不视为跨模块依赖
    std_types = {
        'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
        'int8_t', 'int16_t', 'int32_t', 'int64_t',
        'size_t', 'ssize_t', 'wchar_t', 'time_t', 'bool_t',
        'intptr_t', 'uintptr_t', 'ptrdiff_t',
    }
    refs = set()
    pat = re.compile(r'\b([a-z]\w*_t|[A-Z]\w*_E)\b')
    for s in signatures:
        refs.update(pat.findall(s))
    for blk in type_blocks:
        refs.update(pat.findall(blk))
    return refs - std_types


def _parse_shared_types_tables(text):
    """从 sw-shared-types.md 文本中解析所有 markdown 表，返回 (heading, col_names, rows) 列表。"""
    results = []
    # 按表头分隔行切分：|---|...|---|
    segments = re.split(r'(\n\|[-\s|]+\|\n)', text)
    for i in range(1, len(segments), 2):
        header_line = segments[i-1].rstrip('\n')
        body_text = segments[i+1] if i+1 < len(segments) else ''

        # 取最后一个 #-heading 作为段标题
        head_match = list(re.finditer(r'^#{2,4}\s+(.+)$', header_line, re.MULTILINE))
        heading = head_match[-1].group(1).strip() if head_match else ''

        # 取 header_line 中最后一组 |col|col| 行作为表头
        lines = header_line.split('\n')
        col_names = []
        for ln in reversed(lines):
            if re.match(r'^\|[\s\S]+\|$', ln.strip()):
                col_names = [c.strip() for c in ln.strip().strip('|').split('|')]
                break

        if not col_names:
            continue

        rows = []
        for ln in body_text.strip().split('\n'):
            ln = ln.strip()
            if not ln.startswith('|') or not ln.endswith('|'):
                continue
            vals = [c.strip() for c in ln.strip('|').split('|')]
            if len(vals) == len(col_names):
                rows.append(dict(zip(col_names, vals)))
        if rows:
            results.append((heading, col_names, rows))
    return results


def _build_type_index(shared_types_file):
    """从 sw-shared-types.md 解析类型索引：返回 {typedef: defined_in}。

    数据源从 SW-CONTRACT-REGISTRY YAML 迁移到 sw-shared-types.md markdown。
    解析 §1（共享类型索引）/ §1.1（枚举）/ §1.2（结构体）/ §1.3（typedef 别名）
    表格中的「类型名→定义位置」映射。
    """
    if not shared_types_file or not Path(shared_types_file).is_file():
        return {}
    try:
        text = Path(shared_types_file).read_text(encoding='utf-8', errors='replace')
    except Exception:
        return {}
    idx = {}
    for heading, col_names, rows in _parse_shared_types_tables(text):
        # 找名称列和定义位置列
        name_col = None
        for cn in col_names:
            cn_lower = cn.lower()
            if any(kw in cn_lower for kw in ('类型名', '枚举名', '结构体名',
                                               'typedef 名', '回调类型名', '宏名',
                                               'typedef', 'type', 'name', 'macro')):
                name_col = cn
                break
        pos_col = None
        for cn in col_names:
            cn_lower = cn.lower()
            if any(kw in cn_lower for kw in ('定义位置', 'defined_in', 'location', '定义位置', 'file')):
                pos_col = cn
                break
        if not name_col or not pos_col:
            continue
        for row in rows:
            name = row.get(name_col, '').strip()
            pos = row.get(pos_col, '').strip()
            if name and pos and name not in ('<!-- AI_FILL -->', ''):
                # pos 可能是 "文件:行号" → 取文件部分
                file_part = pos.split(':')[0].strip()
                if file_part and file_part not in ('<!-- AI_FILL -->', ''):
                    idx[name] = file_part
    return idx


# ---------- 骨架生成 ----------

def _lifecycle_fns(module_name):
    """new 模块生命周期函数名约定（与 MODULE_CREATE 一致）。"""
    return (f'{module_name}_init', f'{module_name}_start', f'{module_name}_uninit')


def _gen_header(module_name, header_path, type_blocks, signatures, extra_includes,
                module_decl=None):
    guard = _guard_name(header_path)
    lines = [
        '/**',
        f' * @file {Path(header_path).name}',
        f' * @brief {module_name} 对外接口定义（INTERFACE-FREEZE 自动生成骨架）。',
        ' * @note  本文件由 freeze_interfaces.py 从 SW-IF 冻结生成；',
        ' *        函数声明 + 共享类型为契约骨架，实现见对应 .c（stub 待 MOD 编码填充）。',
        ' */',
        f'#ifndef {guard}',
        f'#define {guard}',
        '',
        '#include "base_type.h"',
        '#include "base_module.h"',
    ]
    # 由宏名前缀推断层：APP_MODULE_ID_* → app_module_id_def.h；其他（如 FUNC_MODULE_ID_*）→ module_id_def.h（common/）
    if module_decl and module_decl.get('module_id_macro'):
        macro = module_decl['module_id_macro']
        kind = 'APP' if macro.startswith('APP_') else 'FUNC'
        id_header = Path(_MODULE_ID_FILES[kind]).name
        lines.append(f'#include "{id_header}"')
    for inc in extra_includes:
        lines.append(f'#include "{inc}"')
    lines.append('')
    for blk in type_blocks:
        lines.append(blk)
        lines.append('')
    for sig in signatures:
        lines.append(f'{sig};')
    # new 可装配模块：声明模块对象（供 app_main.c/fw_main.c 的 REG_*_MODULE 引用）
    if module_decl:
        lines += ['', f'MODULE_DECLARE({module_name});']
    lines += ['', f'#endif /* {guard} */', '']
    return '\n'.join(lines)


def _gen_source(module_name, header_path, apis, module_decl=None):
    inc = Path(header_path).name
    lines = [
        '/**',
        f' * @file {Path(header_path).stem.replace("_if", "")}.c',
        f' * @brief {module_name} 实现（INTERFACE-FREEZE stub 骨架）。',
        f' * @note  本文件由 freeze_interfaces.py 冻结生成，所有函数体为 {STUB_MARK}；',
        ' *        MOD coding-worker 编码时整体替换 stub 函数体为真实实现。',
        ' */',
        f'#include "{inc}"',
        '#include "debug.h"',
        '',
    ]
    api_fns = {_func_name(a['signature']) for a in apis}
    # new 可装配模块：补生命周期 stub（init/start/uninit），它们是模块启动入口，
    # stub 返回成功码（RTN_OK/0）以保证框架装配/启动链路可冒烟通过。
    # 注意：base_module_t 中 init/start 为 INT32S(*)(VOID)，uninit 为 VOID(*)(VOID)。
    if module_decl:
        init_fn, start_fn, uninit_fn = _lifecycle_fns(module_name)
        for fn in (init_fn, start_fn, uninit_fn):
            if fn in api_fns:
                continue  # SW-IF 已含同名 API，避免重复定义
            is_uninit = (fn == uninit_fn)
            ret_type = 'VOID' if is_uninit else 'INT32S'
            lines.append(f'{ret_type} {fn}(VOID)')
            lines.append('{')
            lines.append(f'    /* {STUB_MARK}: {fn} 待 MOD 编码实现（生命周期入口）*/')
            lines.append(f'    LOG_INFO("[STUB] %s", __func__);')
            if not is_uninit:
                lines.append('    return RTN_OK;')
            lines.append('}')
            lines.append('')
    for a in apis:
        sig = a['signature']
        fn = _func_name(sig)
        lines.append(f'{sig}')
        lines.append('{')
        lines.append(f'    /* {STUB_MARK}: {fn} 待 MOD 编码实现 */')
        lines.append(f'    LOG_ERROR("[STUB] %s not implemented", __func__);')
        if not a['is_void']:
            lines.append(f'    return {a["fail_ret"]};')
        lines.append('}')
        lines.append('')
    # new 可装配模块：定义模块对象（MODULE_CREATE 展开 {name}_module）
    if module_decl:
        init_fn, start_fn, uninit_fn = _lifecycle_fns(module_name)
        macro = module_decl.get('module_id_macro', '0')
        lines.append(
            f'MODULE_CREATE({module_name}, {macro}, 0x010000, '
            f'{init_fn}, {start_fn}, {uninit_fn});')
        lines.append('')
    return '\n'.join(lines)


# ---------- evolve baseline 探测 ----------

def _grep_assembly_order(source_root, rel_file, macro):
    """grep app_main.c / fw_main.c 的 REG_*_MODULE(name) 顺序，返回 name 列表。
    （移植自原 COMMON 阶段装配序协调逻辑）

    判定在**代码**上做（`_code_lines` 剥注释）：旧写法只跳过以 `*` / `//` 开头的行，
    单行 `/* MODULE_FUNC_REGISTER(x); */` 会被当成「已注册」→ `status='exists'`、静默 no-op、
    rc=0，而装配里其实没有它（客户仓真实踩过；幂等守卫也因此被绕过）。
    """
    f = Path(source_root) / rel_file
    if not f.is_file():
        return []
    order = []
    pat = re.compile(r'\b' + re.escape(macro) + r'\s*\(\s*(\w+)\s*\)')
    lines = f.read_text(encoding='utf-8', errors='replace').splitlines()
    for line in _code_lines(lines):
        m = pat.search(line)
        if m:
            order.append(m.group(1))
    return order


def _baseline_symbols(source_root, header_path):
    """读 baseline 头文件，返回已声明的函数名集合（drift 防护用）。"""
    f = Path(source_root) / header_path
    if not f.is_file():
        return None  # 头文件不存在 → 视为缺失
    text = f.read_text(encoding='utf-8', errors='replace')
    funcs = set()
    for m in re.finditer(r'\b(\w+)\s*\([^;{]*\)\s*;', text):
        funcs.add(m.group(1))
    return funcs


def _drift_candidate(swif_name, baseline_funcs):
    """判断 SW-IF 函数名是否在 baseline 有「去/加  前缀」的近名（疑似 drift）。
    返回匹配的 baseline 名，无则 None。"""
    if swif_name in baseline_funcs:
        return swif_name
    # 去  前缀：bms_get_info → bms_get_info
    if swif_name.startswith(''):
        alt = swif_name[3:]
        if alt in baseline_funcs:
            return alt
    # 加  前缀：bms_get_info → bms_get_info
    alt = '' + swif_name
    if alt in baseline_funcs:
        return alt
    return None


# ---------- new 模块全局集成（module_id 宏 / 装配序 / MODULE_CREATE）----------
# 职责自 COMMON 阶段迁入：仅对 new 模块写全局共享文件，evolve/AL 完全不碰。

_MODULE_ID_FILES = {
    'APP': 'app/app_module_id_def.h',
    'FUNC': 'common/module_id_def.h',
}
# offset 占位/保留区：APP 层 100（test）、FUNC 层 0x60（altest）等，分配时跳过
_OFFSET_RESERVED = {'APP': {100}, 'FUNC': {0x60, 0x80}}


def _layer_kind(layer):
    """APP → 'APP'；SRV/HAL_DRV/FUNC → 'FUNC'（决定写哪个 module_id_def.h）。"""
    return 'APP' if layer == 'APP' else 'FUNC'


def _grep_existing_macros(source_root):
    """grep 两个 module_id_def.h，返回已存在宏名集合。"""
    existing = set()
    for rel in _MODULE_ID_FILES.values():
        f = Path(source_root) / rel
        if not f.is_file():
            continue
        for line in f.read_text(encoding='utf-8', errors='replace').splitlines():
            m = re.match(r'\s*#define\s+((?:APP|FUNC)_MODULE_ID_\w+)', line)
            if m:
                existing.add(m.group(1))
    return existing


def _existing_offsets(source_root, kind):
    """解析某层 module_id_def.h 已用 offset。
    APP: `APP_MODULE_ID_BASE + N` 的 N 集合；FUNC: 十六进制直值集合。
    返回 set[int]（排除保留位）。"""
    f = Path(source_root) / _MODULE_ID_FILES[kind]
    used = set()
    if not f.is_file():
        return used
    text = f.read_text(encoding='utf-8', errors='replace')
    if kind == 'APP':
        for m in re.finditer(r'APP_MODULE_ID_BASE\s*\+\s*(\d+)', text):
            used.add(int(m.group(1)))
    else:
        for m in re.finditer(r'#define\s+FUNC_MODULE_ID_\w+\s+(0x[0-9A-Fa-f]+|\d+)', text):
            used.add(int(m.group(1), 0))
    return used


def _next_offset(used, kind):
    """append 语义：取已用最大值（排除保留位）+1。"""
    pool = {n for n in used if n not in _OFFSET_RESERVED.get(kind, set())}
    base = max(pool) if pool else 0
    nxt = base + 1
    while nxt in used or nxt in _OFFSET_RESERVED.get(kind, set()):
        nxt += 1
    return nxt


def _offset_literal(kind, offset):
    """APP → 'APP_MODULE_ID_BASE + N'；FUNC → '0xNN'。"""
    if kind == 'APP':
        return f'APP_MODULE_ID_BASE + {offset}'
    return f'0x{offset:02X}'


def _append_before_endif(text, new_lines):
    """在最后一个 #endif 之前插入 new_lines（list[str]）。返回新文本。"""
    lines = text.splitlines()
    # 找最后一个 #endif
    idx = None
    for i in range(len(lines) - 1, -1, -1):
        if lines[i].lstrip().startswith('#endif'):
            idx = i
            break
    block = [''] + new_lines
    if idx is None:
        return text.rstrip('\n') + '\n' + '\n'.join(new_lines) + '\n'
    lines[idx:idx] = block
    return '\n'.join(lines) + ('\n' if text.endswith('\n') else '')


def _append_module_id_macro(source_root, kind, macro_name, module_name, dry_run,
                            alloc_state=None):
    """append 单个 module_id 宏到对应头文件。返回 (status, literal)。
    已存在 → ('exists', None)。alloc_state 跨模块累积已分配 offset/宏名，
    保证单次 run 内多个 new 模块不撞 offset（dry-run 与实写一致、不依赖文件读回）。"""
    existing = _grep_existing_macros(source_root)
    appended = (alloc_state or {}).get('appended_macros', set())
    if macro_name in existing or macro_name in appended:
        return 'exists', None
    used = _existing_offsets(source_root, kind) | (alloc_state or {}).get(kind, set())
    offset = _next_offset(used, kind)
    literal = _offset_literal(kind, offset)
    f = Path(source_root) / _MODULE_ID_FILES[kind]
    if not f.is_file():
        return 'error_no_file', None
    line = f'#define {macro_name} ({literal})           /**< {module_name}模块 */'
    if not dry_run:
        text = f.read_text(encoding='utf-8', errors='replace')
        _write_preserving_eol(f, _append_before_endif(text, [line]))
    if alloc_state is not None:
        alloc_state.setdefault(kind, set()).add(offset)
        alloc_state.setdefault('appended_macros', set()).add(macro_name)
    return 'appended', literal


def _code_lines(lines):
    """取出每行的**代码**部分（剥注释，含跨行块注释；字符串字面量跳过），行号一一对应。

    锚点判定必须在代码上做：注释里出现的 `MODULE_FUNC_REGISTER(x)`、`return`、花括号都不是锚点。
    客户仓真实踩过「注释掉的 REG 被当锚点 → 插到 return 之后成死代码」「注释掉的 REG 被当成
    已注册 → 静默 no-op、rc=0，装配里其实没有它」。
    """
    out = []
    in_block = False
    for ln in lines:
        buf = []
        i, n = 0, len(ln)
        while i < n:
            if in_block:
                j = ln.find('*/', i)
                if j < 0:
                    break
                in_block = False
                i = j + 2
                continue
            ch = ln[i]
            if ch == '/' and ln.startswith('/*', i):
                in_block = True
                i += 2
                continue
            if ch == '/' and ln.startswith('//', i):
                break
            if ch in '"\'':
                quote = ch
                buf.append(ch)
                i += 1
                while i < n:
                    if ln[i] == '\\':
                        buf.append(ln[i:i + 2])
                        i += 2
                        continue
                    buf.append(ln[i])
                    i += 1
                    if buf[-1] == quote:
                        break
                continue
            buf.append(ch)
            i += 1
        out.append(''.join(buf))
    return out


def _depths(code):
    """返回 (花括号深度, 预处理器嵌套深度)：均为「处理行 i **之前**」的深度。

    预处理指令行本身不计花括号（`#if defined(A) && (B)` 这类行没有语句级花括号）；
    `#if/#ifdef/#ifndef` 进一层、`#endif` 出一层。
    """
    depth = pp = 0
    depth_at, pp_at = [], []
    for ln in code:
        depth_at.append(depth)
        pp_at.append(pp)
        s = ln.lstrip()
        if s.startswith('#'):
            kw = s[1:].lstrip().split(None, 1)
            kw = kw[0] if kw else ''
            if kw in ('if', 'ifdef', 'ifndef'):
                pp += 1
            elif kw == 'endif':
                pp = max(0, pp - 1)
            continue
        depth += ln.count('{') - ln.count('}')
    return depth_at, pp_at


def _assembly_func_range(text, func_name):
    """返回装配函数体的 (start_line_idx, close_brace_idx)；找不到返回 (None,None,lines)。

    锚点只在**代码**上认（注释剥除，花括号也不计注释里的），且要求是**定义**：
    末尾带 `;`/`,` 的原型声明或调用点不算——否则 [start, close) 可能跨到别的函数，
    REG 锚点会被取到隔壁函数里去。
    """
    lines = text.splitlines()
    code = _code_lines(lines)
    start = None
    for i, ln in enumerate(code):
        if func_name not in ln or '(' not in ln:
            continue
        s = ln.strip()
        if s.startswith('#') or s.endswith((';', ',')):
            continue                       # 预处理/原型声明/调用点 → 不是定义的起点
        start = i
        break
    if start is None:
        return None, None, lines
    depth = 0
    started = False
    for j in range(start, len(code)):
        depth += code[j].count('{') - code[j].count('}')
        if '{' in code[j]:
            started = True
        if started and depth == 0:
            return start, j, lines
    return start, None, lines


def _reg_insert_index(lines, start, close, reg_macro):
    """选 REG 行的插入点（限定在装配函数体 [start, close) 内），**一切判定在代码上**。

    优先级（宁可插进既有 REG 组，也不要写到 unreachable 位置）：
      ① 最后一个既有 `<reg_macro>(` 调用之后——既有注册就在那里、必然可达，
         且保持 REG 组连续（装配顺序语义：append 末尾天然满足 predecessors）；
      ② 末个**顶层** `return` 语句之前——函数里没有现成 REG 时，至少别落在 return 之后；
      ③ 闭括号前——兜底。

    前置契约：`start` = 装配函数**签名/声明行**（函数体语句位于 depth_at[start]+1 层），
    即 `_assembly_func_range` / `_assembly_func_range_by_macro` 的返回值口径。

    三条硬约束（对应客户仓真实踩过的四类坑，见 docs/faults/swe-coding-do/）：
      - **注释不算锚点**（`/* MODULE_FUNC_REGISTER(x); */` 曾被当锚点 → 插到 return 之后成死代码）；
      - **只认函数体顶层**：花括号深度必须 == 函数体深度——嵌套 `if`/`for` 里的 `return`
        不是函数收尾，落到那里会变成「只在某条路径上注册」且缩进错位；
      - **预处理器嵌套与函数体一致**：`#ifdef` 里的 REG 会让注册退化成条件注册。
    """
    code = _code_lines(lines)
    depth_at, pp_at = _depths(code)
    body_depth = depth_at[start] + 1 if start < len(depth_at) else 1
    body_pp = pp_at[start] if start < len(pp_at) else 0

    def _at_body(i):
        return depth_at[i] == body_depth and pp_at[i] == body_pp

    reg_pat = re.compile(r'\b' + re.escape(reg_macro) + r'\s*\(')
    last_reg = None
    for i in range(start, close):
        if _at_body(i) and reg_pat.search(code[i]):
            last_reg = i
    last_ret = None
    for i in range(start, close):
        if _at_body(i) and re.match(r'\s*return\b', code[i]):
            last_ret = i
    if last_reg is not None:
        ins = last_reg + 1
        # 硬后置不变式：既有 REG 组若本身落在 return 之后（作者写的死代码），
        # 不许跟着它一起沉下去——退到「最后一个顶层 return 之前」
        if last_ret is not None and ins > last_ret:
            return last_ret
        return ins
    return last_ret if last_ret is not None else close


def _write_preserving_eol(path, text):
    """写回时保留目标文件**原有行尾**（文件不存在则按 LF）。

    为什么必须做：读取走默认文本模式（CRLF 已在内存里被翻译成 LF），而
    `atomic_write_text` 用 `newline=''` **不做任何翻译**——两者叠加，写回会把整份
    CRLF 文件的每一行都变成 LF。在基线/客户共享仓里表现为**全文件被改写**
    （实测 common/fw/fw_main.c 292 insertions/288 deletions 的假 diff）。

    混行尾取**多数票**：读侧（universal newlines）已经把「哪几行本来是 CRLF」丢了，
    逐行保持做不到；而布尔嗅探（有 CRLF 就整份按 CRLF 写）会把「偏 LF + 一处杂散 CRLF」
    的文件整体翻成 CRLF——同样是成片假 diff。并列时按 LF（= 新文件默认）。
    """
    try:
        data = Path(path).read_bytes()
    except OSError:
        data = b''
    crlf = data.count(b'\r\n')
    lf = data.count(b'\n') - crlf
    if crlf > lf:
        text = text.replace('\r\n', '\n').replace('\n', '\r\n')
    atomic_write_text(path, text)


def _ensure_include(lines, include_path):
    """在装配文件最后一个 #include 后插入 #include "include_path"（若不存在）。
    include_path 可为 basename 或相对 -I base 的子路径（如 tsp/tailing/tl_tsp_if.h）。
    去重按 basename 匹配（同名头不重复注入）。返回 changed: bool。就地修改 lines。"""
    inc_line = f'#include "{include_path}"'
    target_base = Path(include_path).name
    # 已存在（容忍引号/尖括号差异 + 路径差异，按 basename 匹配）
    for ln in lines:
        m = re.match(r'\s*#include\s+["<]([^">]+)[">]', ln)
        if m and Path(m.group(1)).name == target_base:
            return False
    # 找最后一个 #include 行
    last_inc = None
    for i, ln in enumerate(lines):
        if re.match(r'\s*#include\s+["<]', ln):
            last_inc = i
    if last_inc is None:
        return False  # 无 include 区，保守不插
    lines.insert(last_inc + 1, inc_line)
    return True


def _assembly_func_range_by_macro(text, reg_macro):
    """函数名漂移回退：按 reg_macro 调用定位装配函数体。

    SW-ARCH/registry 声明的装配函数名（如 load_func_modules）在代码中可能已被
    重命名（如 fw_load_func_modules），_assembly_func_range 按名查找会 miss。
    本函数改为按 reg_macro(...) 调用所在的最外层（file-scope depth==1）函数体定位，
    返回 (start, close, lines)；找不到含 reg_macro( 的函数体返回 (None, None, lines)。
    """
    lines = text.splitlines()
    code = _code_lines(lines)          # 判定一律在代码上：注释里的调用与花括号都不算
    # 实际宏调用：REG_MACRO(  标识符  )，要求括号内非空标识符
    pat = re.compile(r'\b' + re.escape(reg_macro) + r'\s*\(\s*[A-Za-z_]\w*\s*\)')

    reg_lines = [i for i, ln in enumerate(code) if pat.search(ln)]
    if not reg_lines:
        return None, None, lines
    first_reg = reg_lines[0]
    # 逐行累计花括号深度：depth_at[i] = 处理行 i 之前的深度
    depth = 0
    depth_at = []
    for ln in code:
        depth_at.append(depth)
        depth += ln.count('{') - ln.count('}')
    # 回溯函数签名起点：首个 reg 行之前、最后一个 depth==0 且含 '(' 的非预处理行
    start = first_reg
    for j in range(first_reg, -1, -1):
        if depth_at[j] == 0 and '(' in code[j] and not code[j].strip().startswith('#'):
            start = j
            break
    # 配对函数闭括号：从 first_reg 向后找首个使处理后深度归 0 的行（函数体的 }）
    close = None
    for k in range(max(start, first_reg), len(code)):
        after = depth_at[k] + code[k].count('{') - code[k].count('}')
        if after == 0:
            close = k
            break
    if close is None:
        return None, None, lines
    return start, close, lines


def _register_assembly(source_root, rel_file, func_name, reg_macro, module_name,
                       predecessors, dry_run, header_name=None):
    """在装配函数末尾 } 前 append REG_*_MODULE(name)，并在文件 include 区
    注入 #include "{header_name}"（MODULE_DECLARE 所在头，否则 name##_module 未声明）。
    返回 dict{status, warnings}。已注册 → status='exists'。"""
    f = Path(source_root) / rel_file
    warnings = []
    if not f.is_file():
        return {'status': 'error_no_file', 'warnings': warnings}
    text = f.read_text(encoding='utf-8', errors='replace')
    # 现有注册顺序
    order = _grep_assembly_order(source_root, rel_file, reg_macro)
    already = module_name in order
    # predecessors 校验：要求的前置须已在序列中（append 末尾天然满足）
    missing_pred = [p for p in (predecessors or []) if p not in order]
    if missing_pred and not already:
        warnings.append(
            f'{module_name} 装配前置未全部就位（append 末尾仍执行）：{missing_pred}')
    lines = text.splitlines()
    inc_changed = False
    if header_name:
        inc_changed = _ensure_include(lines, header_name)
    if already:
        # REG 已存在，但 include 可能仍缺（幂等补 include）
        if inc_changed and not dry_run:
            _write_preserving_eol(f, '\n'.join(lines) + ('\n' if text.endswith('\n') else ''))
        return {'status': 'exists', 'warnings': warnings,
                'include_added': inc_changed}
    body_text = '\n'.join(lines)
    start, close, lines2 = _assembly_func_range(body_text, func_name)
    if close is None:
        # 回退：函数名漂移（SW-ARCH↔代码不一致）时，按 reg_macro 调用定位实际装配函数体
        start, close, lines2 = _assembly_func_range_by_macro(body_text, reg_macro)
        if close is not None:
            warnings.append(
                f'装配函数名 {func_name} 未在 {rel_file} 找到，已回退按 {reg_macro} 调用'
                f'定位实际函数体（代码装配函数可能已重命名，属 SW-ARCH↔代码漂移，建议上游同步函数名）')
    if close is None:
        return {'status': 'error_no_func', 'warnings':
                warnings + [f'装配函数 {func_name} 未在 {rel_file} 找到']}
    indent = '    '
    reg_line = f'{indent}{reg_macro}({module_name});'
    _ins = _reg_insert_index(lines2, start, close, reg_macro)
    lines2[_ins:_ins] = [reg_line]
    if not dry_run:
        _write_preserving_eol(f, '\n'.join(lines2) + ('\n' if text.endswith('\n') else ''))
    return {'status': 'registered', 'warnings': warnings,
            'include_added': inc_changed}


def integrate_new_module(result, source_root, module_name, header_path,
                         assembly_hint, dry_run, alloc_state=None):
    """new 模块全局集成：module_id 宏 + 装配序注册。MODULE_CREATE/MODULE_DECLARE
    与生命周期 stub 在 _gen_source/_gen_header 阶段已写入。幂等。"""
    ah = assembly_hint or {}
    macro = ah.get('module_id_macro')
    layer = ah.get('layer')
    reg_macro = ah.get('reg_macro')
    preds = ah.get('predecessors_required') or []
    integ = {'module_id_macro': None, 'assembly': None}

    if not macro or not layer:
        result['warnings'].append(
            f'{module_name} assembly_hint 缺 module_id_macro/layer，跳过全局集成')
        result['integration'] = integ
        return

    kind = _layer_kind(layer)
    st, lit = _append_module_id_macro(source_root, kind, macro, module_name, dry_run,
                                      alloc_state=alloc_state)
    integ['module_id_macro'] = {'macro': macro, 'kind': kind, 'status': st,
                                'literal': lit}

    # 装配序：APP → app/app_main.c::load_app_modules；FUNC → common/fw/fw_main.c::load_func_modules
    if kind == 'APP':
        rel_file, func_name = 'app/app_main.c', 'load_app_modules'
        reg_macro = reg_macro or 'MODULE_REGISTER'
    else:
        rel_file, func_name = 'common/fw/fw_main.c', 'load_func_modules'
        reg_macro = reg_macro or 'MODULE_FUNC_REGISTER'
    # include 路径：剥离 header_path 第一级顶级目录（features/common/al，均在 build -I base），
    # 用相对路径（如 tsp/tailing/tl_tsp_if.h），避免依赖深层子目录单独进 -I 列表。
    hp_parts = Path(header_path).parts
    include_rel = '/'.join(hp_parts[1:]) if len(hp_parts) > 1 else Path(header_path).name
    asm = _register_assembly(source_root, rel_file, func_name, reg_macro,
                             module_name, preds, dry_run,
                             header_name=include_rel)
    integ['assembly'] = {'file': rel_file, 'reg_macro': reg_macro, **asm}
    result['warnings'].extend(asm.get('warnings', []))
    result['integration'] = integ


# ---------- 主流程 ----------

def freeze_module(swif_file, source_root, module_action, dry_run, type_index=None,
                  assembly_hint=None, module_name_hint=None, integrate=True,
                  alloc_state=None, force=False):
    """冻结单模块。返回结果 dict。"""
    type_index = type_index or {}
    text = Path(swif_file).read_text(encoding='utf-8', errors='replace')
    module_name, header_path = _read_meta(text)
    if not module_name or not header_path:
        # module_name 缺失 → 真 error（无法推导任何模块符号）
        if not module_name:
            return {'status': 'error',
                    'reason': ('无法从 SW-IF 提取 module_name。'
                               '请确认 **模块名称[：:]** 行或 §1 模块标识表格存在。'),
                    'file': str(swif_file)}
        # header 缺失（module_name 已提取）→ 「无 _if.h，模块框架注册」型
        # （public_api_delta=none，无对外 public API 头）→ freeze 无 stub 可生成，
        # 判 noop 交 MOD worker，避免为无 _if.h 模块误建头文件骨架。
        return {'module': module_name,
                'action': module_action,
                'status': 'evolve_noop',
                'reason': 'no_public_api_header',
                'note': ('IF-MOD 声明「无 _if.h，模块框架注册」（public_api_delta=none）；'
                         '无对外 public API 头，freeze 无 stub 可生成，交 MOD worker'),
                'file': str(swif_file)}

    # A-1/A-2 fail-fast: header_path 不得含 source_root 冗余前缀（防双前缀路径）
    if _header_path_has_redundant_prefix(header_path, source_root):
        return {
            'status': 'error',
            'reason': (
                f'header_path 含 source_root 冗余前缀：{header_path} '
                f'(source_root={source_root})。应声明相对 source_root 的路径 '
                f'(如 features/<module>/<module>_if.h)，请修正 SW-IF if-mod §1 头文件声明。'
            ),
            'module': module_name,
            'file': str(swif_file),
        }

    type_blocks = _extract_type_blocks(text)
    apis = _parse_apis(text)
    if not apis:
        return {'status': 'skipped', 'reason': 'no API prototypes parsed',
                'module': module_name, 'file': str(swif_file)}

    signatures = [a['signature'] for a in apis]
    func_names = [_func_name(s) for s in signatures]

    h_path = Path(source_root) / header_path
    c_path = h_path.with_name(h_path.stem.replace('_if', '') + '.c')

    result = {'module': module_name, 'action': module_action,
              'header': str(h_path).replace('\\', '/'),
              'source': str(c_path).replace('\\', '/'),
              'api_count': len(apis), 'warnings': []}

    # 跨模块类型依赖：本文件未定义的引用类型 → 查 sw-shared-types defined_in 生成 include
    defined_here = _defined_type_names(type_blocks)
    referenced = _referenced_types(signatures, type_blocks)
    external = sorted(t for t in referenced if t not in defined_here)
    extra_includes = []
    unresolved_types = []
    for t in external:
        di = type_index.get(t)
        if di and di != header_path:
            inc = Path(di).name
            if inc not in extra_includes:
                extra_includes.append(inc)
        elif not di:
            unresolved_types.append(t)
    if unresolved_types:
        result['warnings'].append(
            f'引用类型未在 sw-shared-types 找到 defined_in，无法自动 include：'
            f'{unresolved_types}（SW-IF/ST 缺口，交 MOD worker 处理）')
    result['extra_includes'] = extra_includes
    result['unresolved_types'] = unresolved_types

    if module_action == 'new':
        # A-23 幂等保护：.c 已存在视为 worker 已编码介入 → 跳过（防覆盖真实实现）；
        # --force 显式强制覆盖（开发期 if-mod 修正后重生成 stub 场景）。
        # STUB_MARK 只写 .c，故判 .c 存在性；.h 跟随 .c 决策。
        if not force and c_path.is_file():
            result['status'] = 'skipped_coded'
            result['reason'] = (
                f'{c_path} 已存在（worker 已编码介入），freeze 跳过防覆盖；'
                f'如需重生成 stub，删除该 .c 或用 --force。'
            )
            return result
        # new 可装配模块：assembly_hint 提供 module_id_macro → 生成含 MODULE_CREATE
        # 的完整骨架并落地全局集成（module_id 宏 + 装配序）。
        ah = assembly_hint or {}
        decl = None
        if integrate and ah.get('module_id_macro'):
            decl = {'module_id_macro': ah.get('module_id_macro')}
        # 全量生成（目录可能不存在）
        header_txt = _gen_header(module_name, header_path, type_blocks,
                                 signatures, extra_includes, module_decl=decl)
        source_txt = _gen_source(module_name, header_path, apis, module_decl=decl)
        result['status'] = 'generated_full'
        result['type_block_count'] = len(type_blocks)
        if not dry_run:
            h_path.parent.mkdir(parents=True, exist_ok=True)
            _h_written = False
            try:
                # 保 EOL：_if.h 可能已存在（如删 .c 强制重生成时），不得把它的 CRLF 翻成 LF
                _write_preserving_eol(h_path, header_txt)
                _h_written = True
                atomic_write_text(c_path, source_txt)
                # MODULE_DECLARE 双写到 <module>.h（兼容既有项目范式）：
                # freeze 设计：_if.h 放接口契约 + MODULE_DECLARE；
                # 既有项目范式：<module>.h 放 MODULE_DECLARE（bms/tsp/its 等老模块 .h 已有）。
                # 双写兼容：(a) .h 已存在 → 跳过（不破坏既有内容）；
                #           (b) .h 不存在 → 创建并写最小骨架（MODULE_DECLARE + base_module.h）。
                # app_main.c 装配时 include _if.h（freeze 默认注入），<module>.h 由 worker/既有范式接管。
                # extern 重复声明 C 合法,两处同时 include 不冲突。
                if decl:
                    module_h_path = h_path.with_name(h_path.stem.replace('_if', '') + '.h')
                    if not module_h_path.is_file():
                        mod_guard = _guard_name(str(module_h_path))
                        module_h_txt = (
                            '/**\n'
                            f' * @file {module_h_path.name}\n'
                            f' * @brief {module_name} 模块对象声明（INTERFACE-FREEZE 自动生成）。\n'
                            ' * @note  本文件由 freeze_interfaces.py 配套 _if.h 自动创建，\n'
                            ' *        用于兼容既有项目"<module>.h 装 MODULE_DECLARE"的范式。\n'
                            ' *        既有 bms/tsp/its 等模块的 .h 不受影响（已存在则跳过）。\n'
                            ' */\n'
                            f'#ifndef {mod_guard}\n'
                            f'#define {mod_guard}\n'
                            '\n'
                            '#include "base_module.h"\n'
                            '\n'
                            f'MODULE_DECLARE({module_name});\n'
                            '\n'
                            f'#endif /* {mod_guard} */\n'
                        )
                        atomic_write_text(module_h_path, module_h_txt)
                        result['module_h_created'] = str(module_h_path).replace('\\', '/')
            except Exception as write_err:
                if _h_written and h_path.is_file():
                    try:
                        h_path.unlink()
                    except OSError:
                        pass
                result['status'] = 'write_failed'
                result['reason'] = f'paired write failed ({write_err}), rolled back .h; retry freeze or check disk/permissions.'
                result['warnings'].append(result['reason'])
                return result
        # 全局集成：module_id 宏 append + 装配序注册（幂等）
        if integrate:
            integrate_new_module(result, source_root, module_name, header_path,
                                 ah, dry_run, alloc_state=alloc_state)
    else:
        # evolve：仅补 baseline 完全缺失的对外声明，drift 只 warning
        baseline_funcs = _baseline_symbols(source_root, header_path)
        if baseline_funcs is None:
            result['warnings'].append(
                f'baseline header {header_path} 不存在；evolve 模块跳过全量生成，'
                f'交由 MOD worker 处理（避免误建）')
            result['status'] = 'skipped_evolve_no_baseline'
        else:
            missing = [a for a, fn in zip(apis, func_names)
                       if fn not in baseline_funcs]
            present = [fn for fn in func_names if fn in baseline_funcs]
            result['status'] = 'evolve_noop' if not missing else 'evolve_append'
            result['baseline_present'] = len(present)
            result['missing_count'] = len(missing)
            # drift 检测：SW-IF 名 vs baseline 名（去/加  前缀启发式匹配）
            suspected_drift = {}   # swif_name -> baseline_name
            genuinely_new = []
            for a in missing:
                fn = _func_name(a['signature'])
                cand = _drift_candidate(fn, baseline_funcs)
                if cand:
                    suspected_drift[fn] = cand
                else:
                    genuinely_new.append(fn)
            result['missing_funcs'] = genuinely_new
            result['suspected_drift'] = suspected_drift
            if suspected_drift:
                result['warnings'].append(
                    f'疑似命名 drift（SW-IF 名 vs baseline 名不一致，非真缺失）：'
                    f'{suspected_drift}。freeze 不改 baseline，建议走 upstream-feedback '
                    f'对齐 SW-IF/ST 与 baseline 命名')
            if genuinely_new:
                result['warnings'].append(
                    f'evolve 真新增对外声明（baseline 无同名/近名）：{genuinely_new}，'
                    f'交 MOD coding-worker 在自身 plan 内补，freeze 不改 baseline 头')

    return result


def _skeleton_paths_from_plan(plan_dir, module_id, module_name):
    """从 coding-plan-mod-{nnn}.md frontmatter 的 source_files 解析骨架三文件路径。

    上游 swe-arch-if 按 public_api_delta 决定是否生成 IF-MOD；delta=none 的 new 模块
    无 IF-MOD 但仍需脚手架（module_id 宏 / 装配序 / MODULE_CREATE）。骨架文件路径权威
    = 编码计划 frontmatter（与 freeze skill 头部声明「编码执行直接输入是编码计划 frontmatter」
    自洽），不按命名约定机械推导——实测模块名前缀不统一（如 led_indicator_if.h 带  前缀、
    模块名 led_indicator），猜名字会生成孤儿文件。

    返回 dict：{header, source, module_h, used_fallback}。
      header   : 相对 source_root 的 _if.h 路径
      source   : 相对 source_root 的 .c 路径
      module_h : 相对 source_root 的非 _if 的 .h 路径（无则 None）
    plan 缺失或无 _if.h 条目 → 回退约定 features/{module_name}/{module_name}_if.h 并标 used_fallback。
    """
    num = re.sub(r'\D', '', module_id or '')
    used_fallback = False
    plan_path = Path(plan_dir) / f'coding-plan-mod-{num.lower()}.md'
    srcs = []
    if plan_path.is_file():
        # 直接 split + yaml.safe_load 解析 frontmatter——不复用 _parse_yaml_frontmatter
        # （后者带 200 行扫描上限，专为小 SW-IF frontmatter 设计；coding-plan frontmatter
        # 可达数百行含 SWR 摘录，会触发上限误判 frontmatter 不闭合）。
        text = plan_path.read_text(encoding='utf-8', errors='replace')
        if text.startswith('---'):  # 前置校验：确认是 frontmatter 而非 body 里的水平线
            parts = text.split('---', 2)
            if len(parts) >= 3:
                try:
                    import yaml  # type: ignore
                    fm = yaml.safe_load(parts[1])
                    if isinstance(fm, dict):
                        raw = fm.get('source_files') or []
                        if isinstance(raw, list):
                            srcs = [str(s).strip().strip('"\'') for s in raw if s]
                except Exception:
                    pass

    def _pick(suffix_pred, prefer=None):
        if prefer:
            for s in srcs:
                if s == prefer or s.endswith(prefer):
                    return s
        for s in srcs:
            if suffix_pred(s):
                return s
        return None

    header = _pick(lambda s: s.endswith('_if.h'))
    source = _pick(lambda s: s.endswith('.c'), prefer=f'{module_name}.c')
    module_h = _pick(lambda s: s.endswith('.h') and not s.endswith('_if.h'),
                     prefer=f'{module_name}.h')

    if not header:
        header = f'features/{module_name}/{module_name}_if.h'
        source = source or f'features/{module_name}/{module_name}.c'
        used_fallback = True
    if not source:
        # plan 有 _if.h 但无 .c：从 header 路径派生同名 .c（去 _if 后缀）
        head_dir, head_file = header.rsplit('/', 1) if '/' in header else ('', header)
        source = f'{head_dir}/{head_file.replace("_if.h", ".c")}'.lstrip('/')
        used_fallback = True
    return {'header': header, 'source': source,
            'module_h': module_h, 'used_fallback': used_fallback}


def freeze_skeleton_module(m, source_root, plan_dir, dry_run,
                           alloc_state=None, integrate=True, force=False):
    """delta=none 的 new 模块骨架自举（无 IF-MOD 合法缺失分支）。

    与 freeze_module 的 new 路径共用 _gen_header/_gen_source/integrate_new_module，
    区别：无类型块/无 API 声明（apis/signatures 传空）→ 天然生成仅含
    MODULE_DECLARE 的 _if.h + 仅含生命周期 stub + MODULE_CREATE 的 .c。
    路径权威从 plan frontmatter 解析（见 _skeleton_paths_from_plan）。
    防护与 freeze_module 一致：A-23 .c 已存在跳过、原子成对写+回滚（.h/.c 对称回滚，优于
    freeze_module 仅回滚 .h 的既有实现）、module_h 双写。

    注：module_h 路径取自 plan source_files（plan 权威），与 freeze_module 的
    `h_path.stem.replace('_if','') + '.h'` 机械派生有意不同——plan-based 更符合
    「 前缀仅用于 _if.h、模块主头无前缀」的项目约定。
    """
    module_name = m.get('module_name_hint')
    module_id = m.get('module_id', '')
    result = {'module': module_name or module_id, 'module_id': module_id,
              'action': 'new', 'warnings': []}
    if not module_name:
        # 唯一保留的真 error：模块名缺失无法推导任何路径与符号
        result['status'] = 'error'
        result['reason'] = ('new 模块骨架自举缺少 module_name_hint（assembly_hint/plan 未提供），'
                            '无法推导模块名与脚手架符号')
        return result

    paths = _skeleton_paths_from_plan(plan_dir, module_id, module_name)
    if paths['used_fallback']:
        plan_num = re.sub(r'\D', '', module_id)
        result['warnings'].append(
            f'未从 coding-plan-mod-{plan_num}.md 解析到 source_files，'
            f'回退约定路径 {paths["header"]}（建议核对 plan frontmatter）')
    header_path = paths['header']
    h_path = Path(source_root) / header_path
    c_path = Path(source_root) / paths['source']

    ah = m.get('assembly_hint') or {}
    decl = {'module_id_macro': ah.get('module_id_macro')} if integrate and ah.get('module_id_macro') else None

    # A-23 幂等：.c 已存在视为 worker 已编码介入 → 跳过（防覆盖真实实现）
    if not force and c_path.is_file():
        result.update({
            'status': 'skipped_coded',
            'header': str(h_path).replace('\\', '/'),
            'source': str(c_path).replace('\\', '/'),
            'reason': f'{c_path} 已存在（worker 已编码介入），freeze 跳过防覆盖'})
        return result

    header_txt = _gen_header(module_name, header_path, type_blocks=[],
                             signatures=[], extra_includes=[], module_decl=decl)
    source_txt = _gen_source(module_name, header_path, apis=[], module_decl=decl)

    result.update({
        'header': str(h_path).replace('\\', '/'),
        'source': str(c_path).replace('\\', '/'),
        'api_count': 0, 'type_block_count': 0,
        'extra_includes': [], 'unresolved_types': []})
    if not dry_run:
        h_path.parent.mkdir(parents=True, exist_ok=True)
        _h_written = False
        _c_written = False
        try:
            _write_preserving_eol(h_path, header_txt)   # 同上：已存在的 _if.h 不得被翻行尾
            _h_written = True
            atomic_write_text(c_path, source_txt)
            _c_written = True
            # module_h 双写兼容（既有项目「<module>.h 装 MODULE_DECLARE」范式）
            module_h_rel = paths.get('module_h')
            if decl and module_h_rel:
                module_h_path = Path(source_root) / module_h_rel
                if not module_h_path.is_file():
                    mod_guard = _guard_name(str(module_h_path))
                    module_h_txt = (
                        '/**\n'
                        f' * @file {module_h_path.name}\n'
                        f' * @brief {module_name} 模块对象声明（INTERFACE-FREEZE 自动生成）。\n'
                        ' */\n'
                        f'#ifndef {mod_guard}\n#define {mod_guard}\n\n'
                        '#include "base_module.h"\n\n'
                        f'MODULE_DECLARE({module_name});\n\n'
                        f'#endif /* {mod_guard} */\n')
                    atomic_write_text(module_h_path, module_h_txt)
                    result['module_h_created'] = str(module_h_path).replace('\\', '/')
        except Exception as write_err:
            # 对称回滚：.h 与 .c 都本次新建时一并删除，防 .c 孤儿（引用已被回滚的 _if.h）
            # force=True 时 .c 可能是基线既有文件，不删（避免误删非本次产物）
            if _h_written and h_path.is_file():
                try:
                    h_path.unlink()
                except OSError:
                    pass
            if _c_written and not force and c_path.is_file():
                try:
                    c_path.unlink()
                except OSError:
                    pass
            result['status'] = 'write_failed'
            result['reason'] = f'paired write failed ({write_err}), rolled back .h/.c'
            result['warnings'].append(result['reason'])
            return result

    result['status'] = 'generated_skeleton'
    # 全局集成：module_id 宏 append + 装配序注册（幂等）
    if integrate:
        integrate_new_module(result, source_root, module_name, header_path,
                             ah, dry_run, alloc_state=alloc_state)
    return result


def _find_type_def_in_swif(swif_dir, type_name):
    """扫所有 SW-IF 的 ```c fence，找定义 type_name 的片段。
    返回 (kind, fragment)：
      kind='alias' fragment='typedef BASE type_name;'（含 BASE 供就位校验）
      kind='struct' fragment=完整 typedef enum/struct/union {...} type_name;
      None 表示 SW-IF 无可提取定义。"""
    sd = Path(swif_dir)
    if not sd.is_dir():
        return None
    alias_re = re.compile(
        r'typedef\s+([A-Za-z_]\w*)\s+' + re.escape(type_name) + r'\s*;')
    _seen_swif = {}
    for _pat in ('sw-if-*-if-mod*.md', 'SW-IF-*-IF-MOD*.md'):
        for _p in sd.glob(_pat):
            _seen_swif[str(_p).lower()] = _p
    for swif in sorted(_seen_swif.values(), key=lambda x: str(x)):
        text = swif.read_text(encoding='utf-8', errors='replace')
        for body in _iter_c_fences(text):
            # 别名形态：typedef BASE type_name;
            am = alias_re.search(body)
            if am:
                return ('alias', am.group(0), am.group(1))
            # 完整结构形态：从 _extract_typedef_fragments 取含 } type_name; 的块
            for frag in _extract_typedef_fragments(body):
                if re.search(r'\}\s*' + re.escape(type_name) + r'\s*;', frag):
                    return ('struct', frag, None)
    return None


def _baseline_has_type(target_text, type_name):
    """target 头文本里是否已定义 type_name（typedef 别名 / } name; / 函数指针）。"""
    if re.search(r'typedef\b[^;{]*\b' + re.escape(type_name) + r'\s*;', target_text):
        return True
    if re.search(r'\}\s*' + re.escape(type_name) + r'\s*;', target_text):
        return True
    return False


def materialize_evolve_types(source_root, shared_types_file, swif_dir, dry_run):
    """把 sw-shared-types 声明、但 baseline 缺失的 evolve 共享类型从 SW-IF 冻结到其 defined_in 头。

    数据源从 SW-CONTRACT-REGISTRY YAML 迁移到 sw-shared-types.md markdown。
    contract-first 延伸：evolve 模块新增的对外共享类型也是契约，需在 new 模块 stub
    编译前 materialize，否则依赖它的 new 模块无法编译。幂等 + 不猜测：
      - baseline 已有该 typedef → skip（不覆盖 evolve worker 的真实定义）
      - SW-IF 有别名/完整结构定义 → append 到 defined_in 头（带 INTERFACE-FREEZE TYPE 标记）
      - 别名形态须基础类型在目标头就位才写
      - SW-IF 无定义（上游契约缺口）→ warning，不写、不猜字段
    返回 {materialized:[...], skipped_exists:[...], warnings:[...]}。"""
    out = {'materialized': [], 'skipped_exists': [], 'skipped_new_owner': [],
           'warnings': []}
    if not shared_types_file or not Path(shared_types_file).is_file():
        return out

    # 从 sw-shared-types.md 解析类型列表（§1 共享类型索引 + §1.1/§1.2/§1.3 子表）
    type_entries = _build_type_index(shared_types_file)
    if type_entries:
        types = list(type_entries.items())
    else:
        # 回退到完整解析（含说明/类别等附加字段）
        try:
            text = Path(shared_types_file).read_text(encoding='utf-8', errors='replace')
        except Exception as e:
            out['warnings'].append(f'sw-shared-types 读取失败，跳过类型冻结：{e}')
            return out
        types = []  # 构建 (typedef_name, defined_in) 列表
        for heading, col_names, rows in _parse_shared_types_tables(text):
            # 跳过非类型相关段（§2 宏/常量，§3 回调，变更历史等）
            if any(kw in heading.lower() for kw in ('变更历史', 'change history')):
                continue
            # 定位名称列和定义位置列
            name_col = next((cn for cn in col_names
                             if any(kw in cn.lower() for kw in
                                    ('类型名', '枚举名', '结构体名', 'typedef 名',
                                     '回调类型名', '宏名', 'typedef', 'type', 'name', 'macro'))), None)
            pos_col = next((cn for cn in col_names
                            if any(kw in cn.lower() for kw in
                                   ('定义位置', 'defined_in', 'location', 'file'))), None)
            if not name_col or not pos_col:
                continue
            for row in rows:
                name = row.get(name_col, '').strip()
                di = row.get(pos_col, '').strip()
                if name and di and not name.startswith('<!--') and not di.startswith('<!--'):
                    file_part = di.split(':')[0].strip()
                    if file_part:
                        types.append((name, file_part))

    for name, di in types:
        if not name or not di:
            continue
        target = Path(source_root) / di
        if not target.is_file():
            # defined_in 头不存在：通常是 new 模块自己的类型（由 freeze 全量生成创建），
            # 非 evolve 共享类型缺口，降为 info 不计入 unresolved。
            out['skipped_new_owner'].append({'type': name, 'defined_in': di})
            continue
        ttext = target.read_text(encoding='utf-8', errors='replace')
        # 幂等：baseline 已有 → skip
        if _baseline_has_type(ttext, name):
            out['skipped_exists'].append(name)
            continue
        found = _find_type_def_in_swif(swif_dir, name)
        if not found:
            # 退化合成：SW-IF 无 fence 定义时，尝试别名到 baseline 已有的同语义基础类型
            # （去  前缀）。仅当该 base 在目标头确实存在才写——不猜字段，只重命名。
            base_guess = name[3:] if name.startswith('') else None
            if base_guess and _baseline_has_type(ttext, base_guess):
                frag = f'typedef {base_guess} {name};'
                block = [f'/* INTERFACE-FREEZE TYPE materialize: {name}'
                         f'（evolve 契约别名→baseline {base_guess}，owner 编码时可整体替换）*/',
                         frag]
                if not dry_run:
                    _write_preserving_eol(target, _append_before_endif(ttext, block))
                out['materialized'].append(
                    {'type': name, 'kind': 'alias_synth', 'target': di,
                     'base': base_guess})
                continue
            out['warnings'].append(
                f'{name}: SW-IF 无可提取定义（上游契约缺口），freeze 不猜字段；'
                f'交 owner MOD worker 在 {di} 定义后 new 模块再编译')
            continue
        kind, frag = found[0], found[1]
        if kind == 'alias':
            base = found[2]
            if not _baseline_has_type(ttext, base) and not re.search(
                    r'\b' + re.escape(base) + r'\b', ttext):
                out['warnings'].append(
                    f'{name}: 别名基础类型 {base} 未在 {di} 就位，跳过冻结（交 MOD worker）')
                continue
        # append（#endif 前），带标记
        block = [f'/* INTERFACE-FREEZE TYPE materialize: {name}'
                 f'（evolve 共享类型契约，owner 编码时可整体替换）*/', frag]
        if not dry_run:
            _write_preserving_eol(target, _append_before_endif(ttext, block))
        out['materialized'].append({'type': name, 'kind': kind, 'target': di})
    return out


_UF_WARNING_RE = re.compile(
    r'^(?P<type>\w+):\s*'
    r'(?P<reason>.*?)'
    r'(?:在\s+(?P<defined_in>\S+)\s+定义后|未在\s+(?P<defined_in_alt>\S+)\s+就位)'
)


def _build_uf_candidates(type_materialize):
    """从 materialize_evolve_types.warnings 派生 upstream-feedback 候选。

    每条 warning 字符串解析为 {type, reason, defined_in, source_hint} 结构化条目，
    供 do 阶段在最终报告主动展示给用户，引导走 /yxspec:feedback create。
    解析失败的 warning 保留为 {reason_raw}，避免信息丢失。
    """
    candidates = []
    for w in type_materialize.get('warnings', []):
        if not isinstance(w, str):
            continue
        m = _UF_WARNING_RE.search(w)
        if m:
            candidates.append({
                'type': m.group('type'),
                'reason': m.group('reason').strip().rstrip('，,'),
                'defined_in': m.group('defined_in') or m.group('defined_in_alt') or '',
                'source_hint': 'sw-shared-types',
                'severity': 'blocking',
            })
        else:
            candidates.append({
                'reason_raw': w,
                'source_hint': 'sw-shared-types',
                'severity': 'advisory',
            })
    return candidates


def run(swif_dir, source_root, modules, dry_run=False, pretty=False,
        shared_types_file=None, integrate=True, force=False,
        plan_dir='project/tasks/coding-plan'):
    """主入口。modules: [{file, action, assembly_hint?, module_name_hint?}]。返回 (rc, result)。

    shared_types_file: sw-shared-types.md 路径（替代已删除的 SW-CONTRACT-REGISTRY YAML）。
    plan_dir: 编码计划目录，供 delta=none 的 new 模块骨架自举解析 source_files
              （上游按 public_api_delta 决定生成 IF-MOD；delta=none 的模块无 IF-MOD 属合法缺失）。
    """
    sd = Path(swif_dir)
    if not sd.is_dir():
        return ExitCode.FILE_NOT_FOUND, {'error': f'swif-dir not found: {swif_dir}'}

    type_index = _build_type_index(shared_types_file)

    # 跨模块 offset 累积分配状态（保证多个 new 模块不撞 module_id offset）
    alloc_state = {'APP': set(), 'FUNC': set(), 'appended_macros': set()}

    # 先冻结 evolve 共享类型（new 模块 stub 编译依赖），再处理模块
    type_materialize = {'materialized': [], 'skipped_exists': [], 'warnings': []}
    if integrate:
        type_materialize = materialize_evolve_types(
            source_root, shared_types_file, swif_dir, dry_run)

    results = []
    for m in modules:
        f = sd / m['file'] if not Path(m['file']).is_absolute() else Path(m['file'])
        if not f.is_file():
            # canonical 小写未命中时，在同目录按模块号大小写不敏感兜底匹配 SW-IF mod 文件
            num = re.sub(r'\D', '', m.get('module_id', '') or f.name)
            alt = None
            if num and sd.is_dir():
                # 兼容两种 SW-IF if-mod 命名约定：
                #   旧/数字: sw-if-{spec}-if-mod-{num}.md        (if-mod-004.md)
                #   新/kebab: sw-if-{spec}-if-mod-mod-{num}.md   (if-mod-mod-004.md, swe-arch-if 既定约定)
                pat = re.compile(rf'(?i)sw-if-.*-if-mod-?(?:mod-)?0*{int(num)}\.md$')
                for cand in sorted(sd.iterdir()):
                    if cand.is_file() and pat.search(cand.name):
                        alt = cand
                        break
            if alt is not None:
                f = alt
            else:
                # IF-MOD 合法缺失分流（上游 swe-arch-if 按 public_api_delta 决定生成）：
                #   evolve + 无 IF-MOD → delta=none，签名权威=baseline 头，freeze 无事可做 → noop
                #   new + 无 IF-MOD    → 纯消息/无 public API 模块，自举最小骨架（宏/装配/MODULE_CREATE）
                # 真错误（含接口增量但 IF-MOD 真丢）由上游门禁 registry-consistency-check#ifmod_coverage 拦截。
                action = (m.get('action') or 'evolve').strip().lower()
                if action == 'new':
                    results.append(freeze_skeleton_module(
                        m, source_root, plan_dir, dry_run,
                        alloc_state=alloc_state, integrate=integrate, force=force))
                else:
                    results.append({
                        'module': m.get('module_name_hint') or m.get('module_id', ''),
                        'module_id': m.get('module_id', ''),
                        'action': action, 'status': 'evolve_noop',
                        'reason': 'no_ifmod_delta_none',
                        'note': ('IF-MOD 缺失=上游判定 public_api_delta=none（合法）；'
                                 'evolve 签名权威=baseline 头，freeze 无事可做'),
                        'file': str(f)})
                continue
        results.append(freeze_module(
            f, source_root, m['action'], dry_run,
            type_index=type_index,
            assembly_hint=m.get('assembly_hint'),
            module_name_hint=m.get('module_name_hint'),
            integrate=integrate,
            alloc_state=alloc_state,
            force=force))

    def _count_integ(key, status):
        c = 0
        for r in results:
            ig = r.get('integration') or {}
            sub = ig.get(key) or {}
            if sub.get('status') == status:
                c += 1
        return c

    def _count_integ_in(key, statuses):
        return sum(1 for r in results
                   if ((r.get('integration') or {}).get(key) or {}).get('status') in statuses)

    summary = {
        'total': len(results),
        'generated_full': sum(1 for r in results if r.get('status') == 'generated_full'),
        'generated_skeleton': sum(1 for r in results if r.get('status') == 'generated_skeleton'),
        'evolve_noop': sum(1 for r in results if r.get('status') == 'evolve_noop'),
        'evolve_noop_no_ifmod': sum(
            1 for r in results
            if r.get('status') == 'evolve_noop' and r.get('reason') == 'no_ifmod_delta_none'),
        'evolve_append': sum(1 for r in results if r.get('status') == 'evolve_append'),
        'skipped': sum(1 for r in results if str(r.get('status', '')).startswith('skipped')),
        'write_failures': sum(1 for r in results if r.get('status') == 'write_failed'),
        'errors': sum(1 for r in results if r.get('status') == 'error'),
        'module_id_appended': _count_integ('module_id_macro', 'appended'),
        'module_id_exists': _count_integ('module_id_macro', 'exists'),
        'assembly_registered': _count_integ('assembly', 'registered'),
        'assembly_exists': _count_integ('assembly', 'exists'),
        # 装配注册**失败**（锚点找不到/文件不在）：模块的 REG_*_MODULE 没落进装配函数，
        # 固件不会装配它。旧版只把原因塞进 warnings[] 而汇总里连计数都没有 → 读汇总
        # 的人看不到、rc 也是 0（静默产出错误装配）。
        'assembly_failed': _count_integ_in('assembly', ('error_no_func', 'error_no_file')),
        'evolve_types_materialized': len(type_materialize.get('materialized', [])),
        'evolve_types_skipped_exists': len(type_materialize.get('skipped_exists', [])),
        'evolve_types_unresolved': len(type_materialize.get('warnings', [])),
        'shared_types_indexed': len(type_index),
        'dry_run': dry_run,
    }
    if summary['assembly_failed']:
        # 响亮但**不阻断**（与本模块既有分流纪律一致：正文规定 errors/unresolved 只展示、
        # 交 MOD worker / upstream-feedback，不停步）。去向见 results[].integration.assembly。
        print(f"✘ 装配注册失败 {summary['assembly_failed']} 个模块（assembly_failed）——"
              f"REG_*_MODULE 未落进装配函数，固件不会装配这些模块；"
              f"逐条原因见 results[].integration.assembly.status / warnings。",
              file=sys.stderr)
    uf_candidates = _build_uf_candidates(type_materialize)
    return ExitCode.SUCCESS, {'summary': summary, 'results': results,
                               'type_materialize': type_materialize,
                               'uf_candidates': uf_candidates}


def _load_modules_arg(args):
    """解析 --modules-json 或 --module/--action。

    list-modules 风格条目透传 module_name / assembly_hint（new 模块全局集成所需：
    module_id_macro / layer / reg_macro / predecessors_required）。
    """
    if args.modules_json:
        data = json.loads(Path(args.modules_json).read_text(encoding='utf-8'))
        # 接受 [{file,action}] 或 list-modules 风格 [{module_id,baseline_action,...}]
        mods = []
        for d in data if isinstance(data, list) else data.get('modules', []):
            if 'file' in d and 'action' in d:
                mods.append(d)
            else:
                mid = d.get('module_id', '')
                num = re.sub(r'\D', '', mid)
                mods.append({
                    'file': f'sw-if-{args.spec_id}-if-mod-{num}.md',
                    'action': d.get('baseline_action')
                              or d.get('module_action', 'evolve'),
                    'source_baseline_action': d.get('baseline_action')
                              or d.get('module_action', 'evolve'),
                    'module_id': mid,
                    'module_name_hint': d.get('module_name'),
                    'assembly_hint': d.get('assembly_hint') or {},
                })
        return mods
    return [{'file': args.module, 'action': args.action}]


def main():
    p = argparse.ArgumentParser(description='接口冻结：SW-IF → 可编译骨架（stub-first）')
    p.add_argument('--swif-dir', default='project/specs/SW-ARCH/SW-IF')
    p.add_argument('--source-root', default='project/source/app_src')
    p.add_argument('--spec-id', default='2026-001')
    p.add_argument('--modules-json',
                   help='[{file,action}] 或 list-modules 风格 JSON')
    p.add_argument('--module', help='单文件名（与 --action 配合）')
    p.add_argument('--action', choices=['new', 'evolve'], default='new')
    p.add_argument('--shared-types',
                   help='sw-shared-types.md 路径，解析跨模块类型 defined_in 自动 include'
                        '（替代已删除的 SW-CONTRACT-REGISTRY YAML）')
    p.add_argument('--registry',
                   help='[已废弃] 请改用 --shared-types。'
                        'SW-CONTRACT-REGISTRY YAML 数据源已不再生成')
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--no-integrate', action='store_true',
                   help='不做 new 模块全局集成（module_id 宏 / 装配序），仅生成 .h/.c 骨架')
    p.add_argument('--pretty', action='store_true')
    p.add_argument('--force', action='store_true',
                   help='强制覆盖已存在的 new 模块 .c（默认 .c 已存在则 skip，防覆盖 worker 实现）')
    p.add_argument('--plan-dir', default='project/tasks/coding-plan',
                   help='编码计划目录，供 delta=none 的 new 模块骨架自举解析 source_files')
    args = p.parse_args()

    # --registry 已废弃：优先使用 --shared-types，若仅传 --registry 给出警告并继续
    shared_types = args.shared_types or args.registry
    if args.registry and not args.shared_types:
        print("WARNING: --registry 已废弃，数据源 SW-CONTRACT-REGISTRY YAML 不再生成。"
              "请改用 --shared-types sw-shared-types.md", file=sys.stderr)

    modules = _load_modules_arg(args)
    rc, result = run(args.swif_dir, args.source_root, modules,
                     dry_run=args.dry_run, pretty=args.pretty,
                     shared_types_file=shared_types,
                     integrate=not args.no_integrate,
                     force=args.force,
                     plan_dir=args.plan_dir)
    # 拦截 SW-IF 标记 evolve 但 modules.json 要求按 new 处理的冲突:
    # worker 走 stub-first 会覆盖既有实现。仅在 --modules-json 显式注入
    # 且每条 module_id 已有 source_baseline_action 时生效;
    # --module 单文件路径保持向后兼容(仍以 args.action 为准)。
    if args.modules_json and not args.dry_run and not args.no_integrate:
        conflicts = [
            m for m in modules
            if m.get('action') == 'new'
            and m.get('source_baseline_action') == 'evolve'
        ]
        if conflicts:
            ids = ', '.join(m.get('file', '?') for m in conflicts)
            print(
                f"FATAL: SW-IF 标记 evolve 但 modules.json 要求按 new 处理的模块: {ids}。"
                f"此类模块若走 stub-first 会覆盖既有实现。\n"
                f"处理方式: 把 modules.json 中对应模块的 action 改为 evolve，"
                f"或先确认 SW-IF 文档已标注 evolve 标记。",
                file=sys.stderr,
            )
            print(json.dumps(
                {'ok': False, 'error': 'action_conflict', 'conflicts': conflicts},
                ensure_ascii=False, indent=2 if args.pretty else None))
            sys.exit(ExitCode.INVALID_ARGS)

    print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
    sys.exit(rc)


if __name__ == '__main__':
    main()
