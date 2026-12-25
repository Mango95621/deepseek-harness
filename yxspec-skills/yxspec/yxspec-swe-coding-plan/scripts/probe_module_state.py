#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_module_state.py — 模块代码现状探针

纯 grep / glob 包装，不调 LLM。给定模块名，探查工程源码当前现状（目录是否
存在 / 已有文件清单 / 是否已注册装配 / 是否已分配 module_id 宏）。供 plan-worker
W1 步骤消费。

CLI:
  probe_module_state.py --module-name <name>
                        [--module-id MOD-XXX]
                        [--layer APP|FUNC]
                        [--source-root project/source/app_src]
                        [--extract-baseline-symbols]   # evolve 模块基线符号抽取
                        [--out <path>] [--pretty]

输出 JSON：
  {
    "module_name": "led_indicator",
    "module_id": "MOD-015" | null,
    "layer_guess": "APP",
    "module_dir_path": "project/source/app_src/features/led_indicator",
    "module_dir_exists": false,
    "existing_files": [],
    "if_header_exists": false,
    "module_md_exists": false,
    "assembly_registered_app": true,
    "assembly_registered_func": false,
    "assembly_include_remaining": true,
    "module_id_assigned": true,
    "module_id_macro": "APP_MODULE_ID_LED_INDICATOR",
    "module_id_macro_location": "app_src/app/app_module_id_def.h:32",
    "baseline_drift_hint": "...",
    "baseline_symbols": {                          # 仅 --extract-baseline-symbols 且模块存在时
      "public_apis":    [{"name","signature","file","line"}, ...],
      "public_structs": [{"name","fields":[...],"file","line"}, ...],
      "public_enums":   [{"name","values":[...],"file","line"}, ...],
      "module_decl":    [{"create_module_id_macro","init_fn","start_fn","uninit_fn","file","line"}, ...]
    }
  }

退出码：
  0 - 成功（含模块不存在场景）
  3 - source-root 不存在或参数错
"""

import argparse
import json
import re
import sys
from pathlib import Path

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
from helpers.module_id import is_module_id  # noqa: E402

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


# al/c：HAL 驱动实现目录（ia_* 模块的 .c 在 al/c/<短名>/，头文件在 al/api/）
# 2026-10-10：MCU（c-mcu 域）模块位于 source/{app|dal|hal}/<module>/，与 C 工程 features/ 并列探测
CANDIDATE_DIRS = ["features", "common", "app", "al/api", "al/c", "osdrv", "source/app", "source/dal", "source/hal"]


def _short_name(name):
    """去 ia_ / app_ /  前缀返回短名；无前缀返回原名。"""
    for prefix in ("ia_", "app_", ""):
        if name.startswith(prefix):
            short = name[len(prefix):]
            if short:
                return short
    return name


def _iter_child_dirs(parent):
    """枚举 parent 下一级子目录（仅目录，按名称字典序保证稳定顺序）。

    用于无 parent_module（父目录链缺失）时，在 source_root/<sub>/ 下通用寻找
    二级嵌套模块目录，覆盖任意父目录族，数据驱动而非字面绑定。
    """
    try:
        return sorted(p for p in parent.iterdir() if p.is_dir())
    except (OSError, PermissionError):
        return []


def _find_module_dir(source_root, module_name, parent_module=None):
    """返回首个命中的模块目录绝对路径或 None。"""
    short = _short_name(module_name)
    # 优先按 parent_module 拼路径（如 features/tsp/tl_mqtt/）
    if parent_module:
        for sub in CANDIDATE_DIRS:
            p = source_root / sub / parent_module / module_name
            if p.is_dir():
                return p
            # 短名兜底：features/tsp/ebike/（基线 module_name=eb_link）
            if short != module_name:
                p_short = source_root / sub / parent_module / short
                if p_short.is_dir():
                    return p_short
    for sub in CANDIDATE_DIRS:
        # 平铺：source_root/<sub>/<module_name>/
        p = source_root / sub / module_name
        if p.is_dir():
            return p
        # 二级通用：无 parent_module 时，枚举 <sub>/ 下子目录寻找嵌套模块（覆盖任意父目录族）
        for child in _iter_child_dirs(source_root / sub):
            if (child / module_name).is_dir():
                return child / module_name
        # 短名兜底（如 sensor_hit → sensor_hit / net → net）
        if short != module_name:
            p_short = source_root / sub / short
            if p_short.is_dir():
                return p_short
            for child in _iter_child_dirs(source_root / sub):
                if (child / short).is_dir():
                    return child / short

    # 内容探测兜底：常规路径全 miss 时，找含 {module_name}.c/.h 或 {short}.c/.h 的目录
    # 解决 module_name 与目录名不一致的特例（如 ota_link 实现在 features/tsp/ota/）
    content_hit = _find_dir_by_content(source_root, module_name, short)
    if content_hit:
        return content_hit
    return None


def _find_dir_by_content(source_root, module_name, short):
    """在 CANDIDATE_DIRS 各父目录下递归找含 {name}.c/.h 的目录（返回首个命中）。"""
    targets = set()
    for nm in (module_name, short):
        if nm:
            targets.add(f'{nm}.c')
            targets.add(f'{nm}.h')
    if not targets:
        return None
    for sub in CANDIDATE_DIRS:
        base = source_root / sub
        if not base.is_dir():
            continue
        # 递归找精确文件名，限制相对深度 ≤3（features/<parent>/<dir>/<file>）
        for target in targets:
            for f in base.rglob(target):
                try:
                    rel_depth = len(f.relative_to(base).parts)
                except ValueError:
                    continue
                if rel_depth <= 3:
                    return f.parent
    return None


def _module_src_glob(mod_dir, pattern):
    """模块源文件枚举：平铺布局（C 工程）直接取 mod_dir 下文件；c-mcu 布局（MCU）源文件位于 mod_dir/c/、mod_dir/h/。
    2026-10-10 补充 c/、h/ 子目录，平铺布局行为不变。"""
    out = list(mod_dir.glob(pattern))
    for sub in ("c", "h"):
        d = mod_dir / sub
        if d.is_dir():
            out.extend(d.glob(pattern))
    return sorted(set(out))


def _list_existing_files(mod_dir):
    if not mod_dir or not mod_dir.is_dir():
        return []
    files = []
    for pat in ("*.h", "*.c", "*_if.h", "MODULE.md"):
        files.extend(_module_src_glob(mod_dir, pat))
    # 去重并相对化为 POSIX 路径
    seen, out = set(), []
    for f in files:
        rel = f.as_posix()
        if rel in seen:
            continue
        seen.add(rel)
        out.append(rel)
    return sorted(out)


def _grep_in_file(file_path, pattern):
    """返回 [(line_no, line_text)]，无命中返回 []."""
    p = Path(file_path)
    if not p.exists():
        return []
    hits = []
    try:
        with p.open('r', encoding='utf-8', errors='ignore') as fh:
            for i, line in enumerate(fh, 1):
                if re.search(pattern, line):
                    hits.append((i, line.rstrip('\n')))
    except Exception:
        return []
    return hits


# ---------- 基线符号抽取（仅 evolve 模块，扫本模块 .h / .c）----------

# 函数声明：返回类型 + 函数名 + 括号 + ;（与 probe_interfaces.py 对齐）
_FUNC_DECL_RE = re.compile(
    r'^\s*'
    r'(?!\s*typedef\b)'
    r'(?:static\s+|extern\s+|inline\s+|__inline\s+|virtual\s+)*'
    r'(?:const\s+|volatile\s+|unsigned\s+|signed\s+)*'
    r'(?:struct\s+\w+\s*\*?|union\s+\w+\s*\*?|enum\s+\w+\s*\*?|\w+)'
    r'(?:\s+\**\s*|\*\s*)'
    r'(?P<name>[A-Za-z_]\w*)'
    r'\s*\((?P<args>[^;{]*)\)\s*;',
    re.MULTILINE,
)

# typedef struct ... { ... } NAME;
_STRUCT_TYPEDEF_RE = re.compile(
    r'typedef\s+struct\b[^{]*\{(?P<body>[^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*(?P<name>[A-Za-z_]\w*)\s*;',
    re.DOTALL,
)

# typedef enum ... { ... } NAME;
_ENUM_TYPEDEF_RE = re.compile(
    r'typedef\s+enum\b[^{]*\{(?P<body>[^{}]*)\}\s*(?P<name>[A-Za-z_]\w*)\s*;',
    re.DOTALL,
)

# MODULE_CREATE(name, id_macro, version, init, start, uninit)
_MODULE_CREATE_RE = re.compile(
    r'MODULE_CREATE\s*\(\s*'
    r'(?P<mod_name>\w+)\s*,\s*'
    r'(?P<id_macro>\w+)\s*,\s*'
    r'(?P<version>[^,]+),\s*'
    r'(?P<init_fn>\w+)\s*,\s*'
    r'(?P<start_fn>\w+)\s*,\s*'
    r'(?P<uninit_fn>\w+)\s*\)'
)

# 字段名：剥掉行尾分号/注释/数组下标后取最后一个标识符
_FIELD_NAME_RE = re.compile(r'(?P<name>[A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*;')

# 枚举值：行首标识符（剥掉 = 表达式 / 行尾逗号 / 注释）
_ENUM_VAL_RE = re.compile(r'^\s*(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*(?:=|,|\s*$)', re.MULTILINE)

# C 关键字 / 常见类型 — 避免函数声明误匹配（与 probe_interfaces.py 对齐）
_C_FN_KEYWORDS = frozenset({
    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'return',
    'sizeof', 'typedef', 'struct', 'union', 'enum',
})


def _strip_c_comments(text):
    """移除 // 和 /* */ 注释，避免正则吃到注释里的伪声明。"""
    text = re.sub(r'/\*.*?\*/', '', text, flags=re.DOTALL)
    text = re.sub(r'//[^\n]*', '', text)
    return text


# 已知的"裸宏调用语句"，需要从函数声明候选区中剥离（不然 MODULE_DECLARE(bms);
# 会被 _FUNC_DECL_RE 误识为返回类型 DECLARE_MODUL + 函数名 E）。
_KNOWN_MACRO_STMTS = (
    'MODULE_DECLARE', 'MODULE_CREATE',
    'MODULE_REGISTER', 'MODULE_FUNC_REGISTER',
    'LOG_INFO', 'LOG_WARN', 'LOG_ERROR', 'LOG_DEBUG',
    'FUNC_ENTER', 'FUNC_EXIT',
)


def _strip_known_macro_stmts(text):
    """剥掉 _KNOWN_MACRO_STMTS 列出的裸宏调用整段（含分号），减少函数声明误判。"""
    for macro in _KNOWN_MACRO_STMTS:
        text = re.sub(
            rf'\b{re.escape(macro)}\s*\([^;]*\)\s*;?',
            '',
            text,
            flags=re.DOTALL,
        )
    return text


def _extract_struct_fields(body):
    """从 struct body 提取字段名清单（顺序保留、去重）。"""
    fields, seen = [], set()
    body = _strip_c_comments(body)
    for line in body.split(';'):
        line = line.strip()
        if not line:
            continue
        # 取最后一个标识符（处理 `INT8U volt[16]` / `bms_data_t* data` 等）
        last = None
        for m in re.finditer(r'(?P<name>[A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*$', line):
            last = m.group('name')
        if last and last not in seen:
            seen.add(last)
            fields.append(last)
    return fields


def _extract_enum_values(body):
    """从 enum body 提取枚举值名清单（顺序保留、去重）。"""
    vals, seen = [], set()
    body = _strip_c_comments(body)
    for line in body.split(','):
        line = line.strip()
        if not line:
            continue
        # 剥掉 = 表达式部分
        name_part = line.split('=', 1)[0].strip()
        if name_part and re.match(r'^[A-Za-z_]\w*$', name_part):
            if name_part not in seen:
                seen.add(name_part)
                vals.append(name_part)
    return vals


# 2026-10-10：c-mcu 布局下，头文件无声明的全局（非 static）函数定义（如 main / SystemClock_Config）计入 public_apis
_C_FN_DEF_RE = re.compile(
    r'^(?P<ret>[A-Za-z_][\w \t\*]*?)\s+\**(?P<name>[A-Za-z_]\w*)\s*\((?P<args>[^;{}()]*)\)\s*\{',
    re.MULTILINE)


def _extract_baseline_symbols(mod_dir, source_root, module_name=None):
    """扫本模块目录下的 .h / .c，抽公开符号清单。

    .h（特别是 *_if.h）：public_apis / public_structs / public_enums
    .c：MODULE_CREATE 调用 → module_decl

    HAL 驱动"头实分离"布局：实现在 al/c/<短名>/，公开头在 al/api/<module_name>.h。
    当 mod_dir 位于 al/c/ 下时，额外纳入 al/api/ 对应头文件扫描。
    """
    result = {
        'public_apis': [],
        'public_structs': [],
        'public_enums': [],
        'module_decl': [],
    }
    if not mod_dir or not mod_dir.is_dir():
        return result

    # 优先扫 *_if.h；再扫普通 .h
    h_files_if = _module_src_glob(mod_dir, '*_if.h')
    h_files_other = [f for f in _module_src_glob(mod_dir, '*.h') if f not in h_files_if]
    h_files = h_files_if + h_files_other

    # HAL 驱动头实分离：mod_dir 在 al/c/ 下时，补扫 al/api/<module_name>.h 与短名头
    try:
        in_al_c = source_root and 'al/c' in mod_dir.relative_to(source_root).as_posix()
    except (ValueError, AttributeError):
        in_al_c = 'al/c/' in mod_dir.as_posix()
    if in_al_c and source_root and module_name:
        api_dir = Path(source_root) / 'al' / 'api'
        short = _short_name(module_name)
        for cand in (module_name, short, f'ia_{short}'):
            api_h = api_dir / f'{cand}.h'
            if api_h.is_file() and api_h not in h_files:
                h_files.insert(0, api_h)  # 公开头优先扫

    seen_api, seen_struct, seen_enum = set(), set(), set()

    for hf in h_files:
        try:
            raw = hf.read_text(encoding='utf-8', errors='ignore')
        except Exception:
            continue
        text = _strip_c_comments(raw)
        text_for_func = _strip_known_macro_stmts(text)
        rel = hf.as_posix()

        # public_apis（用剥宏后的 text_for_func 避免 MODULE_DECLARE 误判）
        for m in _FUNC_DECL_RE.finditer(text_for_func):
            name = m.group('name')
            if name in _C_FN_KEYWORDS:
                continue
            if name in seen_api:
                continue
            seen_api.add(name)
            # 行号定位（按 m.start() 在原文 raw 中重定位首个匹配）
            line_no = _find_line_no(raw, name)
            # signature 取整段（压缩多空白为单空格）
            sig = re.sub(r'\s+', ' ', m.group(0).rstrip(';').strip())
            result['public_apis'].append({
                'name': name,
                'signature': sig,
                'file': rel,
                'line': line_no,
            })

        # public_structs（typedef struct ... { ... } NAME;）
        for m in _STRUCT_TYPEDEF_RE.finditer(text):
            name = m.group('name')
            if name in seen_struct:
                continue
            seen_struct.add(name)
            fields = _extract_struct_fields(m.group('body'))
            line_no = _find_line_no(raw, name)
            result['public_structs'].append({
                'name': name,
                'fields': fields,
                'file': rel,
                'line': line_no,
            })

        # public_enums（typedef enum ... { ... } NAME;）
        for m in _ENUM_TYPEDEF_RE.finditer(text):
            name = m.group('name')
            if name in seen_enum:
                continue
            seen_enum.add(name)
            values = _extract_enum_values(m.group('body'))
            line_no = _find_line_no(raw, name)
            result['public_enums'].append({
                'name': name,
                'values': values,
                'file': rel,
                'line': line_no,
            })

    # c-mcu 布局（source/ 下）：全局（非 static）函数定义计入 public_apis；C 工程 平铺布局不触发
    try:
        _is_c_mcu = bool(source_root) and mod_dir.relative_to(source_root).as_posix().startswith('source/')
    except ValueError:
        _is_c_mcu = False
    if _is_c_mcu:
        for cf in _module_src_glob(mod_dir, '*.c'):
            try:
                raw_c = cf.read_text(encoding='utf-8', errors='ignore')
            except Exception:
                continue
            text_c = _strip_c_comments(raw_c)
            for m in _C_FN_DEF_RE.finditer(text_c):
                name = m.group('name')
                if 'static' in m.group('ret') or name in _C_FN_KEYWORDS or name in seen_api:
                    continue
                seen_api.add(name)
                sig = re.sub(r'\s+', ' ', (m.group('ret') + ' ' + name + '(' + m.group('args') + ')').strip())
                result['public_apis'].append({
                    'name': name,
                    'signature': sig,
                    'file': cf.as_posix(),
                    'line': _find_line_no(raw_c, name),
                })

    # .c 文件扫 MODULE_CREATE 调用
    seen_decl = set()
    for cf in _module_src_glob(mod_dir, '*.c'):
        try:
            raw = cf.read_text(encoding='utf-8', errors='ignore')
        except Exception:
            continue
        text = _strip_c_comments(raw)
        rel = cf.as_posix()
        for m in _MODULE_CREATE_RE.finditer(text):
            key = (m.group('mod_name'), m.group('id_macro'))
            if key in seen_decl:
                continue
            seen_decl.add(key)
            line_no = _find_line_no(raw, 'MODULE_CREATE')
            result['module_decl'].append({
                'create_module_id_macro': m.group('id_macro'),
                'init_fn': m.group('init_fn'),
                'start_fn': m.group('start_fn'),
                'uninit_fn': m.group('uninit_fn'),
                'file': rel,
                'line': line_no,
            })

    return result


def _find_line_no(raw_text, token):
    """在原文中找 token 首次出现的行号（1-based）；未命中返回 0。"""
    idx = raw_text.find(token)
    if idx < 0:
        return 0
    return raw_text.count('\n', 0, idx) + 1


def _grep_first_in_dir(root, pattern, includes=('*.h', '*.c')):
    """在 root 下逐文件 grep（仅指定后缀），返回首个命中 (file_rel, line_no)."""
    if not root.is_dir():
        return None
    for pat in includes:
        for f in root.rglob(pat):
            try:
                with f.open('r', encoding='utf-8', errors='ignore') as fh:
                    for i, line in enumerate(fh, 1):
                        if re.search(pattern, line):
                            return (f.as_posix(), i)
            except Exception:
                continue
    return None


# 2026-10-10：MPU（cpp-mpu 域）模块源码目录取自 IF-MOD 头部「源码目录」映射（相对 source_root）；无映射文件时回落按名查找
MODULE_SOURCE_DIRS_FILE = 'project/inputs/extracted/swe-arch/mpu/module-source-dirs.json'


def _mapped_module_dir(source_root, module_id):
    if not module_id or not source_root:
        return None
    mp = Path(MODULE_SOURCE_DIRS_FILE)
    if not mp.is_file():
        return None
    try:
        mapping = json.loads(mp.read_text(encoding='utf-8'))
    except (ValueError, OSError):
        return None
    sub = mapping.get(module_id)
    if not sub:
        return None
    target = Path(source_root) / sub
    return target if target.is_dir() else None


def probe(source_root, module_name, module_id=None, layer_hint=None,
          parent_module=None, extract_baseline_symbols=False):
    """主探针逻辑。返回结果 dict。"""
    # fail-fast：parent_module 必须是目录名语义（如 tsp），不得是模块 ID（MOD-NNN）。
    # ID 是追溯语义，由 params.parent_dir_chain（目录名链）承载拼路径职责；若此处收到
    # ID，说明上游消费端未做 ID→name 解析即透传，静默拼出 features/MOD-001/... 错路径。
    # 显式失败优于错误产出。
    if is_module_id(parent_module):
        raise SystemExit(
            f"FATAL: --parent-module 收到模块 ID '{parent_module}'（应为目录名）。"
            "目录路径推断用的是父模块的 module_name（如 tsp），不是追溯用的 module_id。"
            "上游 params 应提供 parent_dir_chain（目录名链）；请检查 scan_arch._build_params_from_registry"
            "是否已解析父链，或直接传父模块目录名。"
        )
    # code-layer 归一化：SW-ARCH 逻辑层 APP/SRV/HAL/DRV/BSP 中，仅 APP 是独立 code-layer，
    # 其余（SRV/HAL/DRV/BSP）在工程代码层均映射为 FUNC（common/ 目录 + MODULE_FUNC_REGISTER）。
    # 入口统一归一化，使所有调用方可直接透传 params.layer（架构层原值）而无需各自映射；
    # 与 assembly 侧一致（reg_macro = MODULE_REGISTER if layer=="APP" else MODULE_FUNC_REGISTER）。
    if layer_hint not in (None, "APP"):
        layer_hint = "FUNC"
    name_upper = module_name.upper()
    result = {
        "module_name": module_name,
        "module_id": module_id,
        "parent_module": parent_module,
        "layer_guess": layer_hint,
        "module_dir_path": None,
        "module_dir_exists": False,
        "existing_files": [],
        "if_header_exists": False,
        "module_md_exists": False,
        "assembly_registered_app": False,
        "assembly_registered_app_location": None,
        "assembly_registered_func": False,
        "assembly_registered_func_location": None,
        "assembly_include_remaining": False,
        "assembly_include_location": None,
        "module_id_assigned": False,
        "module_id_macro": None,
        "module_id_macro_location": None,
        "baseline_drift_hint": "",
    }

    # 1. 模块目录
    mod_dir = _mapped_module_dir(source_root, module_id) or _find_module_dir(source_root, module_name, parent_module)
    if mod_dir:
        result["module_dir_path"] = mod_dir.as_posix()
        result["module_dir_exists"] = True
        files = _list_existing_files(mod_dir)
        result["existing_files"] = files
        result["if_header_exists"] = any(
            re.search(rf'(^|/){re.escape(module_name)}_if\.h$|'
                     rf'(^|/){re.escape(module_name)}_if\.h$', f)
            for f in files
        )
        result["module_md_exists"] = any(f.endswith('/MODULE.md') for f in files)
    else:
        # 推断可能的目录路径（给 W1 plan-worker 用）
        layer_for_path = layer_hint or "APP"
        sub = "features" if layer_for_path == "APP" else "common"
        if parent_module:
            target = source_root / sub / parent_module / module_name
        else:
            target = source_root / sub / module_name
        result["module_dir_path"] = target.as_posix() + " (待新建)"

    # 2. APP 装配
    app_main = source_root / "app" / "app_main.c"
    hits_app = _grep_in_file(app_main, rf'MODULE_REGISTER\s*\(\s*{re.escape(module_name)}\s*\)')
    if hits_app:
        result["assembly_registered_app"] = True
        result["assembly_registered_app_location"] = f"{app_main.as_posix()}:{hits_app[0][0]}"

    # 3. FUNC 装配
    fw_main = source_root / "common" / "fw" / "fw_main.c"
    hits_func = _grep_in_file(fw_main, rf'MODULE_FUNC_REGISTER\s*\(\s*{re.escape(module_name)}\s*\)')
    if hits_func:
        result["assembly_registered_func"] = True
        result["assembly_registered_func_location"] = f"{fw_main.as_posix()}:{hits_func[0][0]}"

    # 4. include 残留（装配清单引入的头文件是否还在）
    if result["assembly_registered_app"] or result["assembly_registered_func"]:
        for entry_file in (app_main, fw_main):
            hits_inc = _grep_in_file(entry_file,
                                     rf'#include\s+"{re.escape(module_name)}\.h"')
            if hits_inc:
                result["assembly_include_remaining"] = True
                result["assembly_include_location"] = (
                    f"{entry_file.as_posix()}:{hits_inc[0][0]}")
                break

    # 5. module_id 宏（APP / FUNC 两层）
    macro_app = f"APP_MODULE_ID_{name_upper}"
    macro_func = f"FUNC_MODULE_ID_{name_upper}"

    id_def_app = source_root / "app" / "app_module_id_def.h"
    hits_id_app = _grep_in_file(id_def_app, rf'\b{re.escape(macro_app)}\b')
    if hits_id_app:
        result["module_id_assigned"] = True
        result["module_id_macro"] = macro_app
        result["module_id_macro_location"] = f"{id_def_app.as_posix()}:{hits_id_app[0][0]}"
    else:
        id_def_func = source_root / "common" / "module_id_def.h"
        hits_id_func = _grep_in_file(id_def_func, rf'\b{re.escape(macro_func)}\b')
        if hits_id_func:
            result["module_id_assigned"] = True
            result["module_id_macro"] = macro_func
            result["module_id_macro_location"] = f"{id_def_func.as_posix()}:{hits_id_func[0][0]}"

    # 6. layer 推断（综合现场探针）
    if not result["layer_guess"]:
        if result["assembly_registered_app"] or result["module_id_macro"] == macro_app:
            result["layer_guess"] = "APP"
        elif result["assembly_registered_func"] or result["module_id_macro"] == macro_func:
            result["layer_guess"] = "FUNC"
        elif mod_dir and 'features' in mod_dir.as_posix():
            result["layer_guess"] = "APP"
        elif mod_dir and ('common' in mod_dir.as_posix() or 'al/' in mod_dir.as_posix()):
            result["layer_guess"] = "FUNC"

    # 7. baseline_drift_hint
    drifts = []
    if not result["module_dir_exists"] and (
            result["assembly_registered_app"] or result["assembly_registered_func"]):
        drifts.append("模块目录不存在但装配仍在 → 编译期会失败")
    if not result["module_dir_exists"] and result["assembly_include_remaining"]:
        drifts.append("include 头文件残留 → 必须新建 .h 或清理 include")
    if (result["assembly_registered_app"] or result["assembly_registered_func"]) \
            and not result["module_id_assigned"]:
        drifts.append("装配存在但 module_id 宏未分配 → MODULE_CREATE 宏调用会编译失败")
    result["baseline_drift_hint"] = "; ".join(drifts)

    # 8. baseline_symbols（仅 --extract-baseline-symbols 且模块目录存在时填充）
    if extract_baseline_symbols and mod_dir and mod_dir.is_dir():
        result["baseline_symbols"] = _extract_baseline_symbols(mod_dir, source_root, module_name)

    return result


def main():
    p = argparse.ArgumentParser(description="模块代码现状探针")
    p.add_argument("--module-name", required=True, help="模块名（如 led_indicator）")
    p.add_argument("--module-id", default=None, help="模块 ID（如 MOD-015）")
    p.add_argument("--parent-module", default=None,
                   help="父模块名（如 tsp）；用于 tl_mqtt 这类子族模块的路径推断")
    p.add_argument("--layer", default=None,
                   help="层级提示（SW-ARCH 逻辑层 APP/SRV/HAL/DRV/BSP 均可）；内部归一化为 code-layer"
                        "（APP→APP，其余→FUNC），缺省现场推断。")
    p.add_argument("--source-root", default="project/source/app_src",
                   help="工程源码根目录（默认 project/source/app_src）")
    p.add_argument("--extract-baseline-symbols", action="store_true",
                   help="evolve 模块开关：扫本模块 .h/.c 抽公开符号（public_apis/structs/enums + module_decl）到 baseline_symbols 字段")
    p.add_argument("--out", default=None, help="输出 JSON 路径；缺省 stdout")
    p.add_argument("--pretty", action="store_true", help="JSON 缩进")
    args = p.parse_args()

    src_root = Path(args.source_root)
    if not src_root.exists():
        print(f"FATAL: source-root not found: {src_root}", file=sys.stderr)
        return 3

    result = probe(src_root, args.module_name, args.module_id, args.layer,
                  args.parent_module,
                  extract_baseline_symbols=args.extract_baseline_symbols)
    output = json.dumps(result, ensure_ascii=False,
                       indent=2 if args.pretty else None)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(output, encoding='utf-8')
        print(f"✓ probe_module_state: {args.module_name} → {args.out}")
    else:
        print(output)
    return 0


if __name__ == '__main__':
    sys.exit(main())
