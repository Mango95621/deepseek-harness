#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scan_arch.py — SW-ARCH 映射契约校验 + 门控校验 + 契约注册表

子命令概览（`--help` 查看完整参数）：
  parse-baseline-modules, coverage-gap, mapping-build-skeleton, mapping-validate,
  mapping-crosscheck, api-id-plan, api-id-validate, list-modules, extract-common,
  layout-check, gate-check, assemble-plan, freeze-interfaces, task

退出码：0=成功 1=门控未通过 2=解析失败 3=文件缺失 4/5=映射违规 7=布局违规

历史说明：原 snapshot 子命令已于 2026-07 删除（孤儿产物：下游 plan 不读、registry 已承载
所有机器契约、swe-mod-develop-guid 已改用 registry + SW-IF INDEX）。相关实现函数
render_snapshot_md / build_snapshot_json 已随之移除，避免历史代码残留误用。
"""

import argparse
import bisect
import hashlib
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
from helpers.atomic_write import atomic_write_text  # noqa: E402
from helpers.exit_codes import ExitCode  # noqa: E402
from helpers.module_id import is_module_id  # noqa: E402

VALID_INTERFACE_ACTIONS = {"retain", "evolve", "new"}

# G4 占位符检测 — 否定上下文：含"无/没有/不存在 + 占位符关键词"的行不计入
_NEGATION_CONTEXT_RE = re.compile(
    r'(?:无|没有|不存在|不含|未发现|零|no|none)\s*'
    r'(?:TBD|TODO|待补充|待确认|占位符|未完成|placeholder)',
    re.IGNORECASE
)

# impl 判定复核配置（C2 分流 + 成本控制）。所有阈值集中于此，主逻辑查表，新增类型不改主函数。
IMPL_REVIEW_CONFIG = {
    "batch_limit": 50,              # AI 复核批大小上限
    "token_cap": 50000,             # AI 复核 token 上限
    "type_review_map": {            # SWR 类型 → 是否触发 AI 必审（C2 分流）
        "IF": True,
        "SAF": True,
        "FUN": False,
        "PERF": False,
        "RES": False,
    },
    "protocol_module_types": ("protocol", "mixed"),  # 模块类型 → AI 必审（协议字段复杂）
    "threshold_review": None,       # 低置信 partial 强制复核阈值；None=校准阶段定，不写死
}

# C 控制关键字黑名单——函数定义正则可能误捕（如 `else if (` 把 if 当作前缀 word 之后的捕获），过滤掉
_C_FN_KEYWORDS = frozenset({
    "if", "else", "for", "while", "switch", "return", "do", "case", "default",
    "break", "continue", "goto", "sizeof", "void", "int", "char", "short",
    "long", "unsigned", "signed", "static", "const",
})


if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


DEFAULT_TASK_FILE = 'project/tasks/task_sw_arch.md'


def _now() -> str:
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _session_id_from(ts: str) -> str:
    return 'S' + ts.replace('-', '').replace(':', '').replace(' ', '-')


def _duration(t_start: str, t_end: str) -> str:
    a = datetime.strptime(t_start, '%Y-%m-%d %H:%M:%S')
    b = datetime.strptime(t_end, '%Y-%m-%d %H:%M:%S')
    s = int((b - a).total_seconds())
    h, m, sec = s // 3600, s % 3600 // 60, s % 60
    out = f'{h}h {m}m {sec}s'
    if out.startswith('0h '):
        out = out[3:]
    if out.startswith('0m '):
        out = out[3:]
    return out or '0s'


def _emit_task(obj: dict, as_json: bool = False, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=(2 if as_json else None), default=str))
    return rc


TASK_HEADER_TEMPLATE = '''# {stage_title} — 阶段任务

**阶段**：{stage_desc}
**编排命令**：`/{command}`
**创建时间**：{created_at}

---

## 会话日志（每次命令调用各占一行；按时间倒序，最新在上）

| session_id | started_at | finished_at | duration | code_baseline | module_scope | result | notes |
|------------|------------|-------------|----------|---------------|--------------|--------|-------|

---

## 规划节点（每个 batch 一行，记录批次规划耗时）

| session_id | batch_id | modules | slot_count | model_mix | planned_at | confirmed_at | plan_duration | notes |
|------------|----------|---------|-----------|-----------|------------|--------------|---------------|-------|

---

## 任务表

<!-- TASK_ROWS_START -->
| id | name | type | module | action | verify | done | started_at | finished_at | duration | model | notes |
|----|------|------|--------|--------|--------|------|------------|-------------|----------|-------|-------|
<!-- TASK_ROWS_END -->

---

## 规划 vs 实际（每个 session 关闭时追加一行）

| session_id | planned_modules | done_modules | skipped_modules | failed_modules | total_duration | notes |
|------------|-----------------|--------------|-----------------|----------------|----------------|-------|
'''


# ---------- 通用 capability 启发式枚举 ----------
# 每类用 (中文标签, 关键词集合, API 前缀集合) 启发式匹配
CAPABILITY_RULES = [
    ("link_lifecycle",
     ["链路管理", "多链路", "链路注册", "install_clt", "link_id", "生命周期",
      "link_cycle", "link_man", "connect 流程", "重连"],
     ["link_"]),
    ("messaging_primitives",
     ["CONNECT", "PUBLISH", "SUBSCRIBE", "PINGREQ", "CONNACK", "publish",
      "subscribe", "订阅", "主题", "Topic"],
     ["msg_", "client_"]),
    ("protocol_codec",
     ["编解码", "编码", "解码", "组装", "协议数据包", "报文", "payload", "透传",
      "协议解析", "协议帧", "Payload", "TLV", "组包"],
     ["proto_", "_asm_", "_pack_", "_parse_", "_unpack"]),
    ("pp_storage",
     ["PP 参数", "PP参数", "参数注册", "参数管理", "storemgr", "PP ID", "参数读写"],
     ["param_", "store_"]),
    ("recsave",
     ["RECSAVE", "补传队列", "盲区存储", "离线缓存", "记录式文件"],
     ["record_", "cache_"]),
    ("timer",
     ["软件定时器", "定时器服务", "周期", "timer", "install 定时器"],
     ["timer_"]),
    ("logging",
     ["日志", "debug", "LOG", "脱敏"],
     ["log_", "debug_"]),
    ("sys_info",
     ["系统信息", "NTP", "校时", "系统时间", "IMEI", "ICCID", "固件版本", "系统服务",
      "系统信息查询", "RTC", "firmware", "runtime"],
     ["sys_", "time_"]),
    ("gps",
     ["GNSS", "GPS", "定位", "NMEA", "WGS84", "GCJ02", "经纬度"],
     ["gps_", "gnss_"]),
    ("gsm",
     ["4G", "GSM", "SIM", "网络注册", "GPRS", "modem", "PDP", "NAD", "网络恢复",
      "信号"],
     ["gsm_", "gprs_", "net_"]),
    ("bms",
     ["BMS", "电池", "充放电", "一线通", "SIF"],
     ["bms_", "battery_"]),
    ("vehicle_state",
     ["车辆控制", "控车", "VCS", "蓝牙", "报警", "alarm", "里程", "odometer",
      "ACC", "车辆状态"],
     ["vehicle_", "alarm_", "odometer_"]),
]


# ---------- 正则 ----------
# spec 段 token：字母数字+连字符；非贪婪以便后接 -SWR/-IF/-MOD
_SPEC_TOK = r'[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*?'
# 支持两种表格格式：
# 新格式（6列）：| MOD-xxx | name | parent | baseline_action | duty | parent_req |
# 基线格式（5列）：| 模块ID | 模块名称 | baseline_status | 职责 | 父需求ID |
MOD_ROW_RE = re.compile(
    r'^\|\s*(?:\*\*)?(?:SW-ARCH-' + _SPEC_TOK + r'-)?(MOD-\d{3})(?:\*\*)?'
    r'\s*\|\s*(?:\*\*)?([^\|]+?)(?:\*\*)?'  # name
    r'\s*\|\s*([^\|]+?)'                    # col3: parent or baseline_action
    r'\s*\|\s*([^\|]+?)'                    # col4: baseline_action or duty
    r'\s*\|\s*([^\|]+?)'                    # col5: duty or parent_req
    r'(?:\s*\|\s*([^\|]*?))?'               # col6: parent_req（可选第6列）
    r'\s*\|'
    , re.MULTILINE)

DEP_ROW_RE = re.compile(
    # §7.3: | 调用方 | 被调用方 | 接口类型 | 依赖说明 |
    r'^\|\s*(?:SW-ARCH-' + _SPEC_TOK + r'-)?(MOD-\d{3})\s+([^\|]+?)\s*\|\s*(?:SW-ARCH-' + _SPEC_TOK + r'-)?(MOD-\d{3})\s+([^\|]+?)\s*\|'
    r'\s*([^\|]+?)\s*\|\s*([^\|]+?)\s*\|',
    re.MULTILINE)

IF_INDEX_ROW_RE = re.compile(
    # 支持 C25 新增行的粗体 **...** 与 deprecated 删除线 ~~...~~ 包裹
    r'^\|\s*(?:\*\*)?(?:SW-IF-' + _SPEC_TOK + r'-IF-)?API(\d{3,4})(?:\*\*)?\s*\|'
    r'\s*(?:\*\*)?(?:~~)?([A-Za-z_][A-Za-z0-9_]*)(?:~~)?(?:\*\*)?\s*\|'
    r'\s*[^\|]+?\s*\|'
    r'\s*(?:\*\*)?(MOD-\d{3})(?:\*\*)?\s*\|',
    re.MULTILINE)


LAYER_BY_RANGE = [
    (1, 26, "APP"),
    (27, 36, "SRV"),
    (37, 57, "HAL_DRV"),
    (58, 58, "BSP"),
]


def _build_layer_from_assembly(arch_text):
    """从 §5.1.3 装配序解析模块实际归属 layer（按 REG 宏调用归类）。

    返回 {module_name: 'APP' | 'SRV'}（FUNC 等价 SRV，与 reg_macro 切换逻辑一致：
    layer != 'APP' → MODULE_FUNC_REGISTER）。

    优先级高于 LAYER_BY_RANGE：当模块表头把模块按 MOD-ID 范围归类为 APP，
    但装配序显示该模块装配在 FUNC 层装配入口时，
    本函数返回 SRV 与代码现状一致；parse_modules 用本结果覆盖 mod_layer() 兜底。
    """
    layer_map = {}
    try:
        asm = parse_assembly_sequence(arch_text)
    except Exception:
        return layer_map
    for name in asm.get("fw_main", {}).get("order", []):
        layer_map[name] = "SRV"
    for name in asm.get("app_main", {}).get("order", []):
        layer_map[name] = "APP"
    return layer_map


def mod_layer(mod_id):
    """按 MOD-NNN 编号推断层级；非标准编号返回空串。"""
    try:
        n = int(mod_id.split('-')[1])
    except (IndexError, ValueError):
        return ""
    for lo, hi, layer in LAYER_BY_RANGE:
        if lo <= n <= hi:
            return layer
    return "UNKNOWN"


# ---------- 解析 ----------

def _clean_md_cell(value):
    return (value or "").strip().strip('*').strip('`').strip()


def _split_md_row(line):
    stripped = line.strip()
    if not stripped.startswith('|') or not stripped.endswith('|'):
        return []
    cells = [_clean_md_cell(c) for c in stripped.strip('|').split('|')]
    if cells and all(set(c.replace(' ', '')) <= {'-'} for c in cells if c):
        return []
    return cells


def _read_json_file(path):
    if not path:
        return None
    p = Path(path)
    if not p.exists():
        return None
    with p.open(encoding='utf-8') as f:
        return json.load(f)


def _extract_semantic_block(text, block_name):
    pat = re.compile(
        rf'<!--\s*yxspec:block:{re.escape(block_name)}\s*-->(.*?)'
        rf'<!--\s*yxspec:endblock:{re.escape(block_name)}\s*-->',
        re.IGNORECASE | re.DOTALL,
    )
    m = pat.search(text or "")
    return m.group(1) if m else ""


def _extract_table_after_marker(text, table_name):
    pat = re.compile(
        rf'<!--\s*yxspec:table:{re.escape(table_name)}\s*-->(.*?)(?=<!--\s*yxspec:(?:table:|endblock:)|\Z)',
        re.IGNORECASE | re.DOTALL,
    )
    m = pat.search(text or "")
    return m.group(1) if m else ""


def _parse_markdown_table_rows(table_text):
    rows = []
    headers = None
    for raw in (table_text or "").splitlines():
        cells = _split_md_row(raw)
        if not cells:
            continue
        if all(re.fullmatch(r':?-{3,}:?', c.strip()) for c in cells):
            continue
        if headers is None:
            headers = [c.strip().lower() for c in cells]
            continue
        if len(cells) < len(headers):
            cells += [""] * (len(headers) - len(cells))
        rows.append(dict(zip(headers, cells)))
    return rows


def _with_reverse_deps(deps):
    rev = {}
    for caller, items in deps.items():
        for it in items:
            rev.setdefault(it["callee_id"], []).append({
                "caller_id": caller,
                "kind": it.get("kind", ""),
            })
    return deps, rev


def _contract_modules(contract):
    mods = {}
    if not isinstance(contract, dict):
        return mods
    for item in contract.get("modules", []) or []:
        mid = item.get("module_id") or item.get("id")
        if not mid:
            continue
        action = item.get("module_action") or item.get("baseline_action") or item.get("action") or ""
        derived = item.get("primary_swrs") or []
        if isinstance(derived, str):
            parent_req = derived or "无"
        else:
            parent_req = ", ".join(derived) or "无"
        mods[mid] = {
            "id": mid,
            "name": item.get("module_name") or item.get("name") or "",
            "parent": item.get("parent_module") or item.get("parent") or "无",
            "baseline_action": action,
            "duty": item.get("responsibility") or item.get("one_liner") or item.get("action_reason") or "",
            "parent_req": parent_req,
            "layer": item.get("layer") or mod_layer(mid),
        }
    return mods


def _contract_deps(contract):
    deps = {}
    if not isinstance(contract, dict):
        return deps, {}
    cmc = contract.get("cross_module_contract") or {}
    for item in cmc.get("dependencies", []) or []:
        caller = item.get("caller_module") or item.get("caller") or item.get("caller_id")
        callee = item.get("callee_module") or item.get("callee") or item.get("callee_id")
        if not caller or not callee:
            continue
        deps.setdefault(caller.strip(), []).append({
            "callee_id": callee.strip(),
            "callee_name": item.get("callee_name") or "",
            "kind": item.get("type") or item.get("kind") or "API",
            "note": item.get("reason") or item.get("note") or "",
            "derived_from": item.get("derived_from") or [],
        })
    return _with_reverse_deps(deps)


def _semantic_modules(arch_text):
    block = _extract_semantic_block(arch_text, "module_catalog")
    if not block:
        return {}
    table = _extract_table_after_marker(block, "module_catalog") or block
    mods = {}
    for row in _parse_markdown_table_rows(table):
        mid_raw = row.get("module_id") or row.get("模块id") or ""
        mid_m = re.search(r'(MOD-\d{3})', mid_raw)
        if not mid_m:
            continue
        mid = mid_m.group(1)
        if mid in mods:
            continue
        parent = row.get("parent") or row.get("parent_module") or row.get("父模块") or ""
        if not parent or parent in ("—", "-", "–", "无"):
            parent = None
        mods[mid] = {
            "id": mid,
            "name": row.get("module_name") or row.get("模块名称") or row.get("模块名") or "",
            "parent": parent,
            "baseline_action": row.get("module_action") or row.get("baseline_action") or "",
            "duty": row.get("responsibility") or row.get("职责") or "",
            "parent_req": row.get("父需求 id") or row.get("derived_from") or row.get("parent_req") or "",
            "layer": row.get("layer") or row.get("层级") or mod_layer(mid),
        }
    return mods


def _semantic_deps(arch_text):
    block = _extract_semantic_block(arch_text, "cross_module_contract")
    if not block:
        return {}, {}
    table = _extract_table_after_marker(block, "dependencies") or block

    def _col(row, *substrs):
        """按列名子串前缀匹配取值，避免对完整列名（如「调用方模块」vs「调用方」）硬编码。"""
        for key, val in row.items():
            kl = (key or "").strip().lower()
            for s in substrs:
                if s in kl:
                    v = (val or "").strip()
                    if v:
                        return v
        return ""

    deps = {}
    for row in _parse_markdown_table_rows(table):
        caller = _col(row, "caller", "调用方")
        callee = _col(row, "callee", "被调用方")
        if not caller or not callee:
            continue
        caller_m = re.search(r'MOD-\d{3}', caller)
        callee_m = re.search(r'MOD-\d{3}', callee)
        if not caller_m or not callee_m:
            continue
        deps.setdefault(caller_m.group(0), []).append({
            "callee_id": callee_m.group(0),
            "callee_name": "",
            "kind": _col(row, "type", "接口类型", "类型") or "API",
            "note": _col(row, "reason", "依赖说明", "说明"),
            "derived_from": _col(row, "derived_from"),
        })
    return _with_reverse_deps(deps)


def _table_deps_by_headers(arch_text):
    deps = {}
    lines = (arch_text or "").splitlines()
    i = 0
    while i < len(lines):
        cells = _split_md_row(lines[i])
        header_l = [c.lower() for c in cells]
        if cells and (
            any(h in ("调用方模块id", "调用方", "caller_module", "caller") for h in header_l)
            and any(h in ("被调用方模块id", "被调用方", "callee_module", "callee") for h in header_l)
        ):
            headers = header_l
            j = i + 1
            if j < len(lines) and not _split_md_row(lines[j]):
                j += 1
            while j < len(lines):
                row_cells = _split_md_row(lines[j])
                if not row_cells:
                    break
                if len(row_cells) < len(headers):
                    row_cells += [""] * (len(headers) - len(row_cells))
                row = dict(zip(headers, row_cells))
                caller = row.get("调用方模块id") or row.get("调用方") or row.get("caller_module") or row.get("caller")
                callee = row.get("被调用方模块id") or row.get("被调用方") or row.get("callee_module") or row.get("callee")
                caller_m = re.search(r'MOD-\d{3}', caller or "")
                callee_m = re.search(r'MOD-\d{3}', callee or "")
                if caller_m and callee_m:
                    deps.setdefault(caller_m.group(0), []).append({
                        "callee_id": callee_m.group(0),
                        "callee_name": "",
                        "kind": row.get("接口类型") or row.get("type") or row.get("kind") or "API",
                        "note": row.get("依赖说明") or row.get("reason") or row.get("note") or "",
                    })
                j += 1
            i = j
        else:
            i += 1
    return _with_reverse_deps(deps)


def parse_modules_semantic(arch_text, contract=None):
    mods = _contract_modules(contract)
    if mods:
        return mods, "contract"
    mods = _semantic_modules(arch_text)
    if mods:
        return mods, "semantic_block"
    mods, _ = _parse_baseline_modules_semantic(arch_text)
    if mods:
        return mods, "table_headers"
    return {}, "none"


def parse_deps_semantic(arch_text, contract=None):
    deps, rev = _contract_deps(contract)
    if deps:
        return deps, rev, "contract"
    deps, rev = _semantic_deps(arch_text)
    if deps:
        return deps, rev, "semantic_block"
    deps, rev = _table_deps_by_headers(arch_text)
    if deps:
        return deps, rev, "table_headers"
    return {}, {}, "none"


def parse_modules(arch_text):
    """从模块表抽取每个 MOD 的 (id, name, parent, baseline_action, duty).

    优先从 module_catalog 语义块解析；缺失才回退章节号 §6 边界。
    使用表头驱动解析，不依赖列位置硬编码。
    """
    sem_mods = _semantic_modules(arch_text)
    if sem_mods:
        asm_layers = _build_layer_from_assembly(arch_text)
        for mid, mod in sem_mods.items():
            name = mod.get("name") or ""
            mod["layer"] = asm_layers.get(name) or mod.get("layer") or mod_layer(mid)
        return sem_mods

    m_start = re.search(r'^##\s+6\.\s', arch_text, re.MULTILINE)
    m_end = re.search(r'^##\s+7\.\s', arch_text, re.MULTILINE)
    if not m_start or not m_end:
        raise ValueError("SW-ARCH 找不到 §6 或 §7 边界")
    section = arch_text[m_start.start():m_end.start()]

    asm_layers = _build_layer_from_assembly(arch_text)

    # 表头字段别名（与 _semantic_modules 一致）
    _MID_KEYS = ('模块id', 'module_id')
    _NAME_KEYS = ('模块名', 'module_name', '模块名称')
    _ACTION_KEYS = ('module_action', 'baseline_action', '动作')
    _PARENT_KEYS = ('parent_module', 'parent', '父模块')
    _DUTY_KEYS = ('职责', 'responsibility', 'duty')
    _PREQ_KEYS = ('父需求 id', 'derived_from', 'parent_req')
    _LAYER_KEYS = ('层级', 'layer', '架构层级')

    def _cell(row, keys):
        for k in keys:
            v = row.get(k, '').strip()
            if v:
                return v
        return ''

    mods = {}
    for table_info in _iter_markdown_tables(section):
        dict_rows = _parse_markdown_table_rows(table_info['text'])
        if not dict_rows:
            continue
        # 跳过非模块表（如 §6.5 统计表）：首行必须含模块 ID 列
        sample = dict_rows[0]
        if not _cell(sample, _MID_KEYS):
            continue

        for row in dict_rows:
            mid_raw = _cell(row, _MID_KEYS)
            if not mid_raw:
                continue
            mid_m = re.search(r'(MOD-\d{3})', mid_raw)
            if not mid_m:
                continue
            mid = mid_m.group(1)
            name = _cell(row, _NAME_KEYS)
            if not name or name in ('模块名称', 'Module Name'):
                continue
            action = _cell(row, _ACTION_KEYS)
            parent = _cell(row, _PARENT_KEYS)
            if parent in ("—", "-", "–", "无", ""):
                parent = None
            duty = _cell(row, _DUTY_KEYS)
            preq = _cell(row, _PREQ_KEYS)
            layer_raw = _cell(row, _LAYER_KEYS)

            if mid in mods:
                continue
            layer = asm_layers.get(name) or layer_raw or mod_layer(mid)
            mods[mid] = {
                "id": mid,
                "name": name,
                "parent": parent,
                "baseline_action": action,
                "duty": duty,
                "parent_req": preq,
                "layer": layer,
            }
    return mods


def parse_deps(arch_text):
    """抽取依赖对：返回 {caller: [{callee_id, callee_name, kind, note}]}.

    本函数是 cmd_list_modules 的 fallback（主路径为 parse_deps_semantic）。
    优先复用 _semantic_deps 的语义提取（cross_module_contract block 内
    table:dependencies，表头驱动；block 作用域避免误捕获 mermaid/例外表）；
    语义结果为空才回退 §7.3 章节号边界（旧模板兼容）。
    """
    # 优先：复用 _semantic_deps（单一真相源；与主路径 parse_deps_semantic 同源）
    deps, rev_deps = _semantic_deps(arch_text)
    if deps:
        return deps, rev_deps

    # fallback：§7.3 章节号边界（语义块缺失时；旧模板兼容）
    m_start = re.search(r'^###\s+7\.3\s', arch_text, re.MULTILINE)
    if not m_start:
        return {}, {}
    m_end = re.search(r'^###\s+7\.[4-9]\s', arch_text[m_start.end():], re.MULTILINE)
    end = m_start.end() + (m_end.start() if m_end else len(arch_text) - m_start.end())
    section = arch_text[m_start.start():end]

    deps = {}
    for m in DEP_ROW_RE.finditer(section):
        caller_id, caller_n, callee_id, callee_n, kind, note = m.groups()
        deps.setdefault(caller_id.strip(), []).append({
            "callee_id": callee_id.strip(),
            "callee_name": callee_n.strip(),
            "kind": kind.strip(),
            "note": note.strip(),
        })
    return _with_reverse_deps(deps)


def parse_if_index(if_index_text):
    """统计每模块在 SW-IF INDEX §1.2 接口动作表中的 API 数量与前缀集合。

    兼容两种 INDEX 格式：旧式 `API###` 数字 ID 列（IF_INDEX_ROW_RE）与
    现行模板的函数名优先列（_parse_api_table_rows）。两者结果按模块合并去重。
    """
    per_mod = {}

    def _add(mid, fn):
        mid = (mid or "").strip()
        if not mid or not fn:
            return
        entry = per_mod.setdefault(mid, {"count": 0, "prefixes": set(), "apis": []})
        if fn in entry["apis"]:
            return
        entry["count"] += 1
        entry["apis"].append(fn)
        pfx_m = re.match(r'([a-z][a-z0-9]*_[a-z0-9]+_)', fn)
        if pfx_m:
            entry["prefixes"].add(pfx_m.group(1))

    # 旧式数字 ID 行
    for m in IF_INDEX_ROW_RE.finditer(if_index_text):
        _api_num, fn, mid = m.groups()
        _add(mid, fn)
    # 现行函数名优先行（INDEX 无 if_dir 上下文，source 占位即可）
    try:
        for row in _parse_api_table_rows(if_index_text, "sw-if-index"):
            _add(row.get("module_id"), row.get("function"))
    except Exception:
        pass

    for mid in per_mod:
        per_mod[mid]["prefixes"] = sorted(per_mod[mid]["prefixes"])
    return per_mod


# ---------- CLI ----------

# SWR 跳过清单标记（标题尾部出现这些关键词时 skipped=true，不得作为父需求）
SKIP_TITLE_MARKERS = ["(无需实现)", "（无需实现）", "无需实现]", "(已废弃)", "（已废弃）",
                      "软件不实现]", "(本项目不实现)", "(skip)", "(skipped)"]

# 匹配 SW-SRS 中 SWR 标题行：#### SW-SRS-<spec>-SWR-FUN-0001：xxx
SRS_HEADING_RE = re.compile(
    r'^####\s+SW-SRS-' + _SPEC_TOK + r'-(SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4})\s*[：:]\s*(.+)$',
    re.MULTILINE)

# 匹配 SW-SRS §4/§5 功能域标题：## 4.1 TSP 平台通信通道（FC-01）
SRS_DOMAIN_RE = re.compile(r'^##\s+[45]\.\d+\s+(.+)$')
# 提取功能域编号 FC-xx
FC_ID_RE = re.compile(r'(FC-\d+)')

# 匹配 §6.1~§6.4 表格父需求列里的范围记法 SWR-FUN-0033~0050（违规）
RANGE_NOTATION_RE = re.compile(r'SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4}\s*[~～-]\s*\d{4}')

# 匹配单个 SWR ID
SWR_ID_RE = re.compile(r'SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4}')

# SWR 类型排序权重（FUN<SAF<PERF<RES<IF）；模块级常量，供判定矩阵派生 business 集合
CAT_ORDER = {"FUN": 0, "SAF": 1, "PERF": 2, "RES": 3, "IF": 4}
# 业务/质量类需求（非纯接口契约）；从 CAT_ORDER 派生，避免硬编码前缀集合
BUSINESS_SWR_CATS = frozenset(c for c in CAT_ORDER if c != "IF")

# §6.x 子节标题（兼容新旧模板：旧"### 6.1 APP层模块" / 新"### 6.1 APP 应用层（16 个）"）
SECTION_6X_RE = re.compile(r'^###\s+6\.([1-4])\s+([A-Z/]+)', re.MULTILINE)


def _expand_swr_range(text):
    """把含范围记法的字符串展开为 SWR ID 列表（保序去重）。"""
    out = []
    for m in re.finditer(
            r'SWR-(FUN|SAF|PERF|RES|IF)-(\d{4})\s*[~～-]\s*(\d{4})', text):
        cat, a, b = m.group(1), int(m.group(2)), int(m.group(3))
        for i in range(a, b + 1):
            out.append(f'SWR-{cat}-{i:04d}')
    for m in re.finditer(
            r'SWR-(FUN|SAF|PERF|RES|IF)-(\d{4})(?!\s*[~～-]\s*\d)', text):
        out.append(f'SWR-{m.group(1)}-{m.group(2)}')
    seen, res = set(), []
    for s in out:
        if s not in seen:
            seen.add(s)
            res.append(s)
    return res


def _parse_arch_section_6x(arch_text):
    """返回 {section_label: [{mod_id, parent_req_raw, swr_ids, line, truncated}, ...]}.

    section_label 形如 '6.1 APP'；表头驱动定位父需求列，兼容新模板（首列 MOD-xxx）。
    truncated=True 表示 §6 行因 primary SWR>10 被截断显示（含"共 N 条"），swr_ids 仅为前缀子集。"""
    result = {}
    # 截 §6 ~ §7
    m_start = re.search(r'^##\s+6\.\s', arch_text, re.MULTILINE)
    m_end = re.search(r'^##\s+7\.\s', arch_text, re.MULTILINE)
    if not m_start or not m_end:
        return result
    section = arch_text[m_start.start():m_end.start()]

    # 找各 §6.x 子节起止
    headings = list(SECTION_6X_RE.finditer(section))
    for i, h in enumerate(headings):
        sub_idx = h.group(1)
        layer = h.group(2)
        label = f"6.{sub_idx} {layer}"
        s = h.end()
        e = headings[i + 1].start() if i + 1 < len(headings) else len(section)
        sub = section[s:e]
        rows = []
        preq_idx = None
        for line in sub.split('\n'):
            line_s = line.strip()
            if not line_s.startswith('|'):
                continue
            cells = [c.strip() for c in line_s.split('|')]
            if len(cells) < 3:
                continue
            # 跳过分隔符行
            if all(re.fullmatch(r':?-{2,}:?', c) for c in cells if c):
                continue
            # 表头行：定位父需求列（兼容中英文别名）
            if preq_idx is None and any(
                ('父需求' in c) or ('parent_req' in c.lower()) or ('derived_from' in c.lower())
                for c in cells
            ):
                for ci, c in enumerate(cells):
                    if ('父需求' in c) or ('parent_req' in c.lower()) or ('derived_from' in c.lower()):
                        preq_idx = ci
                        break
                continue
            # 数据行：首列 cells[1] 含 MOD-xxx（新模板）；旧模板 SW-ARCH-MOD-xxx 也命中
            first_cell = cells[1] if len(cells) > 1 else ''
            mod_match = re.search(r'(MOD-\d{3})', first_cell)
            if not mod_match:
                continue
            mod_id = mod_match.group(1)
            parent_req = cells[preq_idx] if (preq_idx is not None and preq_idx < len(cells)) else cells[-2]
            truncated = bool(re.search(r'\(共\s*\d+\s*条\)', parent_req))
            ids = set(_expand_swr_range(parent_req))
            rows.append({
                "mod_id": mod_id,
                "parent_req_raw": parent_req,
                "swr_ids": ids,
                "truncated": truncated,
                "line": line_s,
            })
        if rows:
            result[label] = rows
    return result


def allocate_next_mod_id(used_ids):
    used = {int(mid.split('-')[1]) for mid in used_ids if re.match(r'^MOD-\d{3}$', str(mid))}
    n = 1
    while n in used:
        n += 1
    return f'MOD-{n:03d}'


def _load_json_payload(path):
    if not path:
        return {}
    return json.loads(Path(path).read_text(encoding='utf-8'))


def _json_modules(payload):
    return payload.get('modules', payload) if isinstance(payload, dict) else {}


def _load_json_modules(path):
    return _json_modules(_load_json_payload(path))


def _load_existing_module_catalog(path):
    if not path:
        return {}
    p = Path(path)
    if not p.exists():
        return {}
    try:
        payload = json.loads(p.read_text(encoding='utf-8'))
    except Exception:
        return {}
    catalog = payload.get('module_catalog', {})
    return catalog if isinstance(catalog, dict) else {}


def _reserved_mod_ids_from_payloads(baseline_payload, existing_catalog):
    baseline_modules = _json_modules(baseline_payload)
    reserved = set(baseline_modules.keys())
    for key in ('referenced_mod_ids', 'reserved_mod_ids'):
        values = baseline_payload.get(key, []) if isinstance(baseline_payload, dict) else []
        if isinstance(values, list):
            reserved.update(v for v in values if re.match(r'^MOD-\d{3}$', str(v)))
    if isinstance(existing_catalog, dict):
        reserved.update(mid for mid in existing_catalog.keys() if re.match(r'^MOD-\d{3}$', str(mid)))
        for entry in existing_catalog.values():
            if isinstance(entry, dict) and re.match(r'^MOD-\d{3}$', str(entry.get('id', ''))):
                reserved.add(entry['id'])
    return reserved


def build_module_catalog(baseline_payload, code_inventory_payload, existing_catalog=None):
    baseline_modules = _json_modules(baseline_payload)
    code_inventory = _json_modules(code_inventory_payload)
    catalog = {
        mid: dict(entry)
        for mid, entry in (existing_catalog or {}).items()
        if re.match(r'^MOD-\d{3}$', str(mid)) and isinstance(entry, dict)
    }
    used_ids = _reserved_mod_ids_from_payloads(baseline_payload, catalog)
    existing_code_types = {'independent', 'submodule', 'common_srv'}

    for mid in sorted(baseline_modules.keys(), key=lambda x: int(x.split('-')[1])):
        mod = baseline_modules[mid]
        inv = code_inventory.get(mid, {})
        code_type = inv.get('type')
        code_identity = inv.get('code_identity')
        meaningful_code_identity = (
            code_identity if code_identity in {'existing_mod', 'reserved_macro_only', 'internal_component'}
            else None
        )
        parent_module = mod.get('parent') or inv.get('parent_module')
        entry = {
            'id': mid,
            'name': mod.get('name', ''),
            'layer': mod.get('layer', mod_layer(mid)),
            'parent_module': parent_module,
            'module_action': 'retain',
            'id_source': 'baseline',
            'code_status': meaningful_code_identity or (
                'existing_mod' if code_type in existing_code_types else (code_type or 'unknown')
            ),
            'source_dir': inv.get('dir'),
            'duty': mod.get('duty', ''),
        }
        if code_identity:
            entry['code_identity'] = code_identity
            entry['identity_evidence'] = inv.get('identity_evidence', {})
        # ISSUE-15：基线 MODULE_ID 注册宏随 catalog 登记（parse-baseline-modules 提取），
        # coding-plan probe 优先消费此值，宏名漂移在架构阶段即暴露
        if mod.get('module_id_macro'):
            entry['module_id_macro'] = mod['module_id_macro']
        if entry['parent_module'] in ('—', '-', '–', ''):
            entry['parent_module'] = None
        catalog[mid] = entry
        used_ids.add(mid)

    candidates = [
        item for key, item in sorted(code_inventory.items())
        if str(key).startswith('CANDIDATE:') and item.get('type') == 'candidate_new_module'
    ]
    for cand in candidates:
        mid = allocate_next_mod_id(used_ids)
        used_ids.add(mid)
        catalog[mid] = {
            'id': mid,
            'name': cand.get('name', ''),
            'layer': cand.get('layer', 'APP'),
            'parent_module': cand.get('parent_module'),
            'module_action': 'new',
            'new_type': cand.get('new_type', 'split_from_parent'),
            'id_source': 'allocated_gap',
            'code_status': 'internal_component',
            'capability': cand.get('capability'),
            'reuse_source': cand.get('reuse_source', []),
            'evidence': cand.get('evidence', []),
            'duty': cand.get('duty', ''),
        }
    return catalog


def cmd_mapping_build_skeleton(args):
    srs_path = Path(args.srs)
    out_path = Path(args.out)
    if not srs_path.exists():
        print(f"FATAL: SW-SRS not found: {srs_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    if out_path.exists() and not args.force:
        print(f"FATAL: {out_path} 已存在，--force 覆盖", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    srs_text = srs_path.read_text(encoding='utf-8')
    swrs = {}
    for m in SRS_HEADING_RE.finditer(srs_text):
        sid, title = m.group(1), m.group(2).strip()
        if sid in swrs:
            continue
        skipped = any(marker in title for marker in SKIP_TITLE_MARKERS)
        swrs[sid] = {
            "title": title,
            "primary": None,
            "secondary": [],
            "skipped": skipped,
            "rationale": "",
        }

    # 排序输出（FUN < SAF < PERF < RES < IF，组内按数字）
    cat_order = CAT_ORDER

    def sort_key(sid):
        cat = sid.split('-')[1]
        num = int(sid.split('-')[2])
        return (cat_order.get(cat, 9), num)

    ordered = {sid: swrs[sid] for sid in sorted(swrs.keys(), key=sort_key)}

    payload = {
        "_meta": {
            "schema": "yxspec.swe-arch.mod-swr-mapping/v1",
            "source_srs": str(srs_path),
            "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "total_swr": len(ordered),
            "skipped_count": sum(1 for v in ordered.values() if v["skipped"]),
            "rules": [
                "primary 必须形如 MOD-NNN；每个 SWR 只能有一个 primary（单父原则）",
                "skipped=true 的 SWR primary 必须保持 null（跳过清单不得分配模块）",
                "secondary 可填 0~N 个 MOD-NNN，仅作辅助引用，不会被 SW-ARCH §6.x 写入",
                "Step 3 用户确认后此文件视为冻结契约，Step 6.2 写 §6.x 时倒查 primary",
                "module_catalog 内置模块身份目录；不生成独立 module-registry.json",
                "new 表示原代码无独立 MOD 身份；evolve 表示已有独立 MOD 承接新需求",
                "primary 为 null 是预期行为，请 LLM 逐条根据 SWR 语义和模块职责手动分配",
            ],
        },
        "modules": ordered,
    }
    baseline_payload = _load_json_payload(getattr(args, 'baseline_modules_json', None))
    code_inventory_payload = _load_json_payload(getattr(args, 'code_inventory_json', None))
    # --force 表示全覆盖重建：不继承旧 catalog，避免 build_module_catalog 把旧 CANDIDATE
    # 与新分配的 CANDIDATE 同时写入导致同名模块重复（如 MOD-004/MOD-016 均为 tsp_mqtt）。
    existing_catalog = None if args.force else _load_existing_module_catalog(out_path)
    if baseline_payload or code_inventory_payload or existing_catalog:
        payload['module_catalog'] = build_module_catalog(
            baseline_payload, code_inventory_payload, existing_catalog)
        payload['_meta']['reserved_mod_ids'] = _sort_mod_ids(
            _reserved_mod_ids_from_payloads(baseline_payload, existing_catalog))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, json.dumps(payload, ensure_ascii=False, indent=2))
    print(f"✓ mapping skeleton generated: {out_path}")
    print(f"  total_swr: {len(ordered)}; skipped: {payload['_meta']['skipped_count']}")
    print("  下一步：在 framework-preview 用户确认前，由 LLM 逐条填 primary")
    return ExitCode.SUCCESS


def cmd_describe(args):
    """只读描述 JSON 产物结构：top-level key / 类型 / 计数 / 截断样例。

    通用 schema 速查，消除编排器为探明 JSON 结构而临时写 _tmp probe 脚本的需求。
    对任意 JSON 有效（不绑字段名、不假设 schema），全程只读、不改盘。
    """
    p = Path(args.json)
    if not p.exists():
        print("FATAL: %s 不存在" % p, file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:
        print("FATAL: 解析失败 %s: %s" % (p, e), file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    def type_name(v):
        if isinstance(v, bool):
            return "bool=%s" % v
        if isinstance(v, dict):
            return "dict(%d)" % len(v)
        if isinstance(v, list):
            return "list(%d)" % len(v)
        if isinstance(v, str):
            return "str(len=%d)" % len(v)
        if isinstance(v, (int, float)):
            return "%s=%s" % (type(v).__name__, v)
        if v is None:
            return "null"
        return type(v).__name__

    def sample_str(v, limit=80):
        s = json.dumps(v, ensure_ascii=False)
        return s if len(s) <= limit else s[:limit] + "…"

    print("describe: %s" % p)
    if isinstance(data, dict):
        for k in sorted(data.keys()):
            v = data[k]
            line = "  %-28s %s" % (k, type_name(v))
            if isinstance(v, dict):
                fk = next(iter(v), None)
                if fk is not None:
                    line += "  样例[%s]=%s" % (fk, sample_str(v[fk]))
            elif isinstance(v, list) and v:
                line += "  样例[0]=%s" % sample_str(v[0])
            elif not isinstance(v, (dict, list)):
                line += "  = %s" % sample_str(v)
            print(line)
    elif isinstance(data, list):
        print("  list(%d)" % len(data))
        if data:
            print("  样例[0]=%s" % sample_str(data[0]))
    else:
        print("  标量: %s" % sample_str(data))
    return ExitCode.SUCCESS


# === analyze-impl-status 私有辅助函数 ===

CHINESE_CHAR_RE = re.compile(r'[一-鿿]+')
ALPHANUM_RE = re.compile(r'[a-zA-Z0-9_]+')

# 需从标题中去除的弱语义中文词（提升 token 质量）
_WEAK_CN_WORDS = {'的', '与', '和', '及', '或', '等', '支持', '进行', '实现', '使用',
                  '通过', '提供', '用于', '处理', '完成', '功能', '相关', '包含', '包括'}


def _load_tech_terms(terms_file=None):
    """加载中英技术术语对照表。优先用传入路径，否则用框架默认。"""
    import yaml as _yaml
    if terms_file:
        p = Path(terms_file)
    else:
        p = Path(__file__).resolve().parent.parent.parent / 'templates' / 'rules' / 'swe-arch' / 'tech_terms_cn_en.yaml'
    if not p.exists():
        return {}
    with open(p, encoding='utf-8') as f:
        raw = _yaml.safe_load(f) or {}
    return {str(k).strip(): [str(w).strip().lower() for w in (v or [])] for k, v in raw.items()}


def _tokenize_title(title, terms):
    """将 SWR 标题拆分为有效 token 列表。

    - 英文/数字/下划线块 → 单 token (转小写)
    - 中文 → 对照表 key 子串匹配提取有效词，过滤弱语义虚词
    - 剩余无效 token 不计入，避免噪音稀释覆盖率
    """
    tokens = []
    pos = 0
    while pos < len(title):
        m_en = ALPHANUM_RE.match(title, pos)
        if m_en:
            tokens.append(m_en.group().lower())
            pos = m_en.end()
            continue
        m_cn = CHINESE_CHAR_RE.match(title, pos)
        if m_cn:
            chunk = m_cn.group()
            # 用对照表 key 在 chunk 中做子串匹配
            matched_positions = set()
            for kw in sorted(terms.keys(), key=lambda x: -len(x)):  # 长词优先
                if kw in chunk and kw not in _WEAK_CN_WORDS:
                    start = chunk.find(kw)
                    end = start + len(kw)
                    # 检查是否与已有匹配重叠
                    if not any(s < end and e > start for s, e in matched_positions):
                        tokens.append(kw)
                        matched_positions.add((start, end))
            pos = m_cn.end()
        else:
            pos += 1
    return tokens


def _collect_code_symbols(src_dir, exclude_dirs=None):
    """递归遍历源码目录，提取 {函数名, typedef struct 名, #define 名} 的 lower 集合。

    exclude_dirs: set of Path, 排除的子目录（用于跳过子模块目录）。
    """
    symbols = set()
    _excl_resolved = {Path(p).resolve() for p in (exclude_dirs or set())}
    if not src_dir or not os.path.isdir(src_dir):
        return symbols
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if Path(root, d).resolve() not in _excl_resolved]
        for f in files:
            if not f.endswith(('.c', '.h')):
                continue
            fpath = os.path.join(root, f)
            try:
                with open(fpath, encoding='utf-8', errors='ignore') as fh:
                    content = fh.read()
            except Exception:
                continue
            for m in re.finditer(r'(?:\w+\s+\*?\s*)+(\w+)\s*\(', content, re.ASCII):
                name = m.group(1).lower()
                if name not in _C_FN_KEYWORDS:
                    symbols.add(name)
            for m in re.finditer(r'typedef\s+struct\s*(?:\w+\s*)?\{[^}]*\}\s*(\w+)\s*;', content, re.DOTALL | re.ASCII):
                symbols.add(m.group(1).lower())
            for m in re.finditer(r'#define\s+(\w+)', content, re.ASCII):
                symbols.add(m.group(1).lower())
    return symbols


def _scan_module_symbols(src_dir, exclude_dirs=None):
    """扫描模块源码目录，返回带位置的符号索引（function/typedef/define）。

    复用 _collect_code_symbols 的遍历与子模块排除模式，但保留 file/line/kind 供
    impl-worker 精判定位。日志串等弱证据由调用方按需追加（weak=True）。
    """
    index = []
    _excl_resolved = {Path(p).resolve() for p in (exclude_dirs or set())}
    if not src_dir or not os.path.isdir(src_dir):
        return index
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if Path(root, d).resolve() not in _excl_resolved]
        for f in files:
            if not f.endswith(('.c', '.h')):
                continue
            fpath = os.path.join(root, f).replace("\\", "/")
            try:
                with open(fpath, encoding='utf-8', errors='ignore') as fh:
                    content = fh.read()
            except Exception:
                continue
            for m in re.finditer(r'(?:\w+\s+\*?\s*)+(\w+)\s*\(', content, re.ASCII):
                name = m.group(1)
                if name.lower() in _C_FN_KEYWORDS:
                    continue
                index.append({"name": name, "kind": "function", "file": fpath,
                              "line": content.count("\n", 0, m.start()) + 1, "weak": False})
            for m in re.finditer(r'typedef\s+struct\s*(?:\w+\s*)?\{[^}]*\}\s*(\w+)\s*;',
                                 content, re.DOTALL | re.ASCII):
                index.append({"name": m.group(1), "kind": "typedef", "file": fpath,
                              "line": content.count("\n", 0, m.start()) + 1, "weak": False})
            for m in re.finditer(r'#define\s+(\w+)', content, re.ASCII):
                index.append({"name": m.group(1), "kind": "define", "file": fpath,
                              "line": content.count("\n", 0, m.start()) + 1, "weak": False})
    return index


def _select_candidates_by_tokens(symbol_index, tokens):
    """从带位置符号索引中，选出名字含任一 token 的候选（大小写无关）。

    symbol_index: [{name, kind, file, line, weak}]（_scan_module_symbols 产出）。
    tokens: [str]（SWR 标题 token，lower）。weak 标记原样保留（日志串等弱证据）。
    """
    if not tokens:
        return []
    out = []
    for sym in symbol_index:
        name_lower = sym['name'].lower()
        if any(tok and tok in name_lower for tok in tokens):
            out.append(sym)
    return out


def _get_module_src_dir(mod_id, catalog, code_inventory, _visited=None):
    """获取模块的源码目录。

    优先读 code_inventory[].dir，split_from_parent 模块继承父模块目录。
    零硬编码——不从模块名推导目录。_visited 防止 split_from_parent 循环引用无限递归。
    """
    if _visited is None:
        _visited = set()
    if mod_id in _visited:
        return None  # 循环保护（split_from_parent 互指）
    _visited.add(mod_id)
    entry = code_inventory.get(mod_id, {})
    cat_entry = catalog.get(mod_id, {})
    d = entry.get('dir') or cat_entry.get('source_dir')
    if d:
        return d
    parent = cat_entry.get('parent_module')
    if parent and cat_entry.get('new_type') == 'split_from_parent':
        return _get_module_src_dir(parent, catalog, code_inventory, _visited)
    return None


def _swr_cat(swr_id):
    """从 SWR-ID 提取类型（FUN/SAF/PERF/RES/IF）。复用既有 SWR_ID_RE。"""
    m = SWR_ID_RE.search(swr_id or "")
    if not m:
        return None
    # SWR-FUN-0001 → 取中段类型
    return swr_id.split("-")[1]


def _needs_ai_review(swr_type, impl_status, confidence=None, module_type=None, config=None):
    """C2 分流：是否需要 AI 复核（配置驱动，IMPL_REVIEW_CONFIG）。

    判定顺序：
      1. 模块类型属 protocol_module_types（protocol/mixed）→ 必审（协议字段复杂）
      2. SWR 类型在 type_review_map 命中（IF/SAF）→ 必审
      3. threshold_review 非 None 且 impl_status=partial 且 confidence<阈值 → 强制审
      4. 其余（含 new、未知类型）→ 不审
    新增类型/阈值只改 IMPL_REVIEW_CONFIG，不改本函数。
    """
    cfg = config or IMPL_REVIEW_CONFIG
    if module_type and module_type in cfg.get("protocol_module_types", ()):
        return True
    if cfg.get("type_review_map", {}).get(swr_type, False):
        return True
    threshold = cfg.get("threshold_review")
    if (threshold is not None and impl_status == "partial"
            and confidence is not None and confidence < threshold):
        return True
    return False


def _srs_fingerprint(srs_text):
    """SRS 锚点文本的稳定指纹（sha256 前 12 位），用于检测 SRS 变更。"""
    return hashlib.sha256((srs_text or "").encode('utf-8')).hexdigest()[:12]


def _is_impl_stale(stored_version, current_fingerprint):
    """判定 impl 判定是否过期（SRS 锚点变更）。

    stored_version 为空/None（首次判定，无历史可比）→ 未过期。
    current_fingerprint 为空（SRS 文本缺失，无据判定）→ 未过期。
    否则 stored_version != current_fingerprint → 过期（须转 partial 重判）。
    """
    if not stored_version or not current_fingerprint:
        return False
    return stored_version != current_fingerprint


def auto_module_action(catalog_entry, business, iface, no_baseline=False):
    """单一分层判定矩阵 → retain / evolve / new / None。

    layer 取既有 layer 字段（离散值 APP/SRV/HAL_DRV/BSP/UNKNOWN），不做前缀判断。
    business / iface = 该模块承载的业务类 / 接口类 primary SWR 计数。
    返回 None 表示层级未知，调用方须报错而非静默。
    no_baseline=True：无基线项目（catalog 全体无 baseline 身份/源码命中）——「无身份」
    模块无基线可沿用，一律判 new（含无 primary 的支撑模块，绿地合法全新）。
    """
    layer = str(catalog_entry.get("layer", "")).upper()
    if not layer or layer == "UNKNOWN":
        return None
    has_swr = (business + iface) > 0
    has_identity = (
        catalog_entry.get("id_source") == "baseline"
        or catalog_entry.get("code_status") == "existing_mod"
        or catalog_entry.get("code_identity") == "existing_mod"
    )
    if not has_identity:
        if no_baseline:
            return "new"
        return "new" if has_swr else "retain"
    if not has_swr:
        return "retain"
    if layer == "APP":
        return "evolve"
    # 非 APP 层：按架构映射 B 节规则，evolve 例外须「显式 primary_allowed=true
    # 且 rationale 非空」。空 rationale 的授权视为不成立，保持 retain。
    grant = catalog_entry.get("primary_allowed") is True
    rationale = (
        catalog_entry.get("primary_allowed_rationale")
        or catalog_entry.get("primary_allowed_reason")
        or ""
    ).strip()
    return "evolve" if (grant and rationale) else "retain"


def _cross_check_derived_docs(mapping):
    """验证衍生文档的关键数值与 mapping 源数据一致。

    只检查可精确对账的数值维度（计数、分布、文件存在性）。
    不检查文档正文中的文字描述（LLM 撰写，无法自动对账）。
    返回 issue 字符串列表，空列表表示一致。
    """
    issues = []

    # 1. framework-preview.md — 模块总数一致性
    preview_path = Path('project/inputs/extracted/swe-arch/sw-arch-framework-preview.md')
    if preview_path.exists():
        preview = preview_path.read_text(encoding='utf-8')
        catalog = mapping.get('module_catalog', {})
        m_total = re.search(r'(?:共|合计)\s*(\d+)\s*(?:个)?模块', preview)
        if m_total:
            preview_total = int(m_total.group(1))
            actual_total = len(catalog)
            if preview_total != actual_total:
                issues.append(
                    f"framework-preview 模块总数 {preview_total} ≠ mapping {actual_total}"
                )
    else:
        issues.append('sw-arch-framework-preview.md 缺失，请生成')

    # 2. mapping-review.md — 存在性检查
    review_path = Path('project/inputs/extracted/swe-arch/sw-arch-mapping-review.md')
    if not review_path.exists():
        issues.append('sw-arch-mapping-review.md 缺失，请重新生成')

    # 3. baseline-summary.md — 可选产物，不强制存在性检查
    # 依据架构基线约定「sw-arch-baseline-summary.md 为 LLM 可选手写（code-inventory 不自动生成；
    # 漂移裁决需语义判断）」，该文件非必生产物。历史遗留的强制存在性检查会与命令文档"可选"语义
    # 冲突，在文件未手写时产生假阳性 warning（污染 review swe_arch / mapping-validate 输出），
    # 故移除。若 LLM 手写了该文件，其与 mapping 的漂移需语义判断，无法在此自动对账。

    return issues


def cmd_mapping_validate(args):
    mp_path = Path(args.mapping)
    if not mp_path.exists():
        print(f"FATAL: mapping not found: {mp_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    payload = json.loads(mp_path.read_text(encoding='utf-8'))
    mods = payload.get("modules", {})
    catalog = payload.get("module_catalog", {})
    errors = []
    from collections import defaultdict
    if not isinstance(catalog, dict) or not catalog:
        errors.append("module_catalog 缺失或为空；必须内嵌冻结模块身份目录")
    primary_counter = {}  # primary 应当是字符串，每个 SWR 单父
    for sid, entry in mods.items():
        # 字段齐全
        for f in ("title", "primary", "secondary", "skipped"):
            if f not in entry:
                errors.append(f"{sid}: 缺字段 {f}")
        if entry.get("skipped") and entry.get("primary") is not None:
            errors.append(f"{sid}: skipped=true 但 primary={entry['primary']} 不为 null")
        prim = entry.get("primary")
        if prim is not None:
            if not re.match(r'^MOD-\d{3}$', prim):
                errors.append(f"{sid}: primary='{prim}' 格式错误，应为 MOD-NNN")
            elif catalog and prim not in catalog:
                errors.append(f"{sid}: primary='{prim}' 未出现在 module_catalog")
            elif catalog:
                primary_entry = catalog.get(prim, {})
                layer = str(primary_entry.get('layer', '')).upper()
                primary_allowed = primary_entry.get('primary_allowed') is True
                if layer and layer != 'APP' and not primary_allowed:
                    errors.append(
                        f"{sid}: {prim} 非 APP 层模块作为 primary 必须显式 primary_allowed=true"
                        f"（请确认该模块是「功能能力型」→设 primary_allowed=true + primary_allowed_rationale"
                        f"注明 SRV-primary-exception；或「业务编排型」→ primary 上移到 APP 层模块）")
            primary_counter.setdefault(sid, prim)
        sec = entry.get("secondary") or []
        if not isinstance(sec, list):
            errors.append(f"{sid}: secondary 必须为列表")
        else:
            for s in sec:
                if not re.match(r'^MOD-\d{3}$', s):
                    errors.append(f"{sid}: secondary 项 '{s}' 格式错误，应为 MOD-NNN")
                elif catalog and s not in catalog:
                    errors.append(f"{sid}: secondary='{s}' 未出现在 module_catalog")

    valid_catalog_actions = {'retain', 'new', 'evolve', 'reuse', 'deprecated', 'remove'}
    for mid, entry in catalog.items():
        if not re.match(r'^MOD-\d{3}$', mid):
            errors.append(f"module_catalog: key '{mid}' 格式错误，应为 MOD-NNN")
            continue
        if entry.get('id') and entry.get('id') != mid:
            errors.append(f"module_catalog.{mid}: id 字段与 key 不一致")
        action = entry.get('module_action')
        if action not in valid_catalog_actions:
            errors.append(f"module_catalog.{mid}: module_action 非法: {action}")
        code_status = entry.get('code_status')
        code_identity = entry.get('code_identity')
        has_existing_identity = code_status == 'existing_mod' or code_identity == 'existing_mod'
        has_baseline_identity = entry.get('id_source') == 'baseline'
        if action == 'new' and has_existing_identity:
            errors.append(f"module_catalog.{mid}: new 不能对应 existing_mod")
        if action == 'evolve' and not (has_existing_identity or has_baseline_identity):
            errors.append(f"module_catalog.{mid}: evolve 必须复用已有 MOD 身份")
        # baseline 模块无代码实现时不得标记为 new —— 应为 retain（引用基线不动）或确认模块真不存在
        if action == 'new' and has_baseline_identity and not has_existing_identity:
            errors.append(
                f"module_catalog.{mid}: baseline 模块标记为 new 但代码未找到 —— "
                f"应为 retain（沿用基线）或确认模块身份真实不存在"
            )
        if entry.get('new_type') == 'split_from_parent':
            if not entry.get('parent_module'):
                errors.append(f"module_catalog.{mid}: split_from_parent 缺 parent_module")
            if not entry.get('reuse_source'):
                errors.append(f"module_catalog.{mid}: split_from_parent 缺 reuse_source")
    # --- 质量决策 + new 模块职责 机械门禁（opt-in，对应 CHG-20260710-001 B2）---
    # 仅 schema 完整性校验（字段齐全 + answer∈{是,否}），不校验 design 内容、不设业务阈值，
    # 落实架构质量决策 7.3「答否也必须显式写，是可追溯决策非沉默缺失」。
    # new 模块无基线兜底 → catalog.duty 为唯一源，必查；evolve/retain 可由基线 duty 兜底，
    # 此处不查（gen_sw_arch 渲染层 ⚠ 暴露），避免 mapping-validate 强行加载 baseline。
    if getattr(args, "require_arch_complete", False):
        QD_DIMS = ("C1", "C2", "C3", "C4", "C5")
        for mid, entry in catalog.items():
            action = entry.get('module_action')
            if action in ('new', 'evolve'):
                qd = entry.get('quality_decisions')
                if not isinstance(qd, dict) or not qd:
                    errors.append(f"module_catalog.{mid}: {action} 模块缺 quality_decisions（new/evolve 必填，见 swe-arch 任务 7.3；canonical 样例见 rules/freeze/preview-format.md §模块质量决策初判表）")
                else:
                    for dim in QD_DIMS:
                        d = qd.get(dim)
                        if not isinstance(d, dict) or not d.get('answer'):
                            errors.append(f"module_catalog.{mid}: quality_decisions.{dim} 缺失或无 answer（C1~C5 必齐全，键名须为裸编号 C1~C5；样例见 rules/freeze/preview-format.md）")
                        elif str(d.get('answer')).strip() not in ('是', '否'):
                            errors.append(f"module_catalog.{mid}: quality_decisions.{dim}.answer 非法 '{d.get('answer')}'（须 是|否）")
            if action == 'new' and not (entry.get('duty') or '').strip():
                errors.append(f"module_catalog.{mid}: new 模块缺 duty 职责描述（new 无基线兜底，catalog.duty 为唯一源）")

    # --- dsc_items[].type 格式校验（ISSUE-11：C 标识符强约束，拦中文描述名污染下游 classify）---
    cmc = payload.get("cross_module_contract")
    if isinstance(cmc, dict):
        for d in cmc.get("dsc_items", []) or []:
            t = d.get("type")
            if t is not None and not re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', str(t)):
                errors.append(
                    f"cross_module_contract.dsc_items[{d.get('name', '?')}]: type='{t}' 非法"
                    f"（须 C 标识符 ^[A-Za-z_][A-Za-z0-9_]*$；中文/自然语言描述放 desc，"
                    f"见 rules/contract/contract-schema.md）")

    # 单父原则：mapping 结构上一个 SWR 一条记录已天然单父，无须再统计
    # 额外报告未分配 primary 的 active SWR
    unassigned = [sid for sid, e in mods.items()
                  if not e.get("skipped") and e.get("primary") is None]

    # 模块负载检查：单模块承载较多 primary SWR 时告警提示
    # 架构层面不强制拆分，实现层面建议用多个 .c 文件组织
    from collections import Counter
    prim_counts = Counter(
        e.get('primary') for e in mods.values()
        if e.get('primary') and not e.get('skipped')
    )
    load_warnings = []
    for mid, cnt in prim_counts.most_common():
        if cnt > 20:
            load_warnings.append(
                f"{mid}: 承载 {cnt} 条 primary SWR，实现时建议拆分为多个 .c 文件以控制单文件规模")

    # --- MOD-ID 插空检查 ---
    used_nums = {int(mid.split('-')[1]) for mid in catalog.keys() if re.match(r'^MOD-\d{3}$', mid)}
    new_mods = [(mid, entry) for mid, entry in catalog.items()
                if entry.get('module_action') == 'new' and re.match(r'^MOD-\d{3}$', mid)]
    if new_mods and used_nums:
        holes = sorted(set(range(1, max(used_nums) + len(new_mods) + 1)) - used_nums)
        for mid, entry in new_mods:
            mod_num = int(mid.split('-')[1])
            if holes and mod_num > holes[0]:
                load_warnings.append(
                    f"{mid}: 编号 {mid} 跳过了可用空洞 {holes[:5]}, "
                    f"建议改为 MOD-{holes[0]:03d}（最低可用空洞）"
                )

    # --- module_id_macro 漂移软校验（ISSUE-15：宏名尾部词与模块名 token 不一致 → warning）---
    # 宏名常含历史命名（core_msg→CORE、system→SYS），不一致不判 error，
    # 但提示人工确认，防漂移下沉到 coding-plan 各自挂账（catalog 登记即权威，
    # coding-plan probe 优先消费 module_id_macro，漂移在架构阶段即暴露）
    for mid, entry in catalog.items():
        macro = entry.get('module_id_macro')
        name = (entry.get('name') or '').strip()
        if not macro or not name:
            continue
        tail = macro.rsplit('_', 1)[-1].upper()
        name_tokens = {t.upper() for t in re.split(r'[_\-]+', name) if t}
        # 尾部 token 含多词缩写时（如 EBIKE_LINK vs eb_link）按整体比较后放宽到子串包含
        if tail not in name_tokens and tail not in name.upper().replace('-', '_'):
            load_warnings.append(
                f"module_catalog.{mid}: 模块名 '{name}' 与注册宏 '{macro}' 尾部词不一致"
                f"（历史命名漂移常见，如 core_msg→CORE / system→SYS）；"
                f"宏名为 MODULE_CREATE 实测提取值即权威，如需覆盖语义请在条目备注")

    # --- impl_status 复核 ---
    has_impl_status = any('impl_status' in e for e in mods.values())
    if has_impl_status:
        from collections import defaultdict
        mod_impl = defaultdict(lambda: {'existing': 0, 'partial': 0, 'new': 0, 'total': 0})
        for sid, entry in mods.items():
            p = entry.get('primary')
            st = entry.get('impl_status', 'unknown')
            if p and st in ('existing', 'partial', 'new'):
                mod_impl[p][st] += 1
                mod_impl[p]['total'] += 1

        for mid, counts in mod_impl.items():
            if counts['total'] == 0:
                continue
            cat_entry = catalog.get(mid, {})
            action = cat_entry.get('module_action', '')
            if counts['existing'] == counts['total'] and counts['total'] > 0:
                if action != 'retain':
                    load_warnings.append(
                        f"{mid}: {counts['total']} 条 SWR 全部已有实现, "
                        f"建议 module_action 从 {action} 改为 retain"
                        f"（仅供参考，module_action 以分层判定矩阵为准）"
                    )
            if counts['new'] > 0 and action == 'retain':
                load_warnings.append(
                    f"{mid}: impl_status 估计有 {counts['new']} 条未实现 SWR 但 action=retain"
                    f"（impl_status 基于关键词匹配，仅供参考；module_action 以分层判定矩阵为准）"
                )

        # --- 模块匹配置信度 ---
        if has_impl_status:
            th_conf = getattr(args, 'threshold_confidence', 0.3)
            for mid, counts in mod_impl.items():
                if counts['total'] == 0:
                    continue
                coverages = []
                for sid, entry in mods.items():
                    if entry.get('primary') == mid and entry.get('impl_total', 0) > 0:
                        coverages.append(entry.get('impl_matched', 0) / entry['impl_total'])
                if not coverages:
                    continue
                confidence = sum(coverages) / len(coverages)
                if confidence < th_conf:
                    load_warnings.append(
                        f"{mid}: 匹配置信度 {confidence:.1%}（<{th_conf:.0%}），"
                        f"建议人工审查 impl_status 标记是否准确"
                    )

    # --- --require-impl-status hard gate（ARCH-IMPL-VALIDATE / 任务 6 调用）---
    if getattr(args, "require_impl_status", False):
        missing_impl = [sid for sid, e in mods.items()
                        if not e.get("skipped")
                        and ("impl_status" not in e
                             # 扩展：needs_ai_review=true 的 SWR 必须有 worker 输出的 impl_confidence，
                             # 否则视为缺 impl_status（analyze-impl-status 不写 impl_confidence）
                             or (e.get("needs_ai_review") and "impl_confidence" not in e))]
        if missing_impl:
            sample = ", ".join(missing_impl[:5])
            more = f" 等 {len(missing_impl)} 条" if len(missing_impl) > 5 else ""
            errors.append(
                f"--require-impl-status: {len(missing_impl)} 条非 skipped SWR 缺 impl_status"
                f"（含 needs_ai_review=true 但缺 impl_confidence 字段，未走 ARCH-IMPL / 任务 5 精判）"
                f"（示例: {sample}{more}）。须回 ARCH-IMPL / 任务 5 派发 yxspec-swe-arch-impl"
            )

    # === module_action 分层自动判定 / 回填 / 校验 ===
    biz_cnt = defaultdict(int)
    iface_cnt = defaultdict(int)
    for sid, e in mods.items():
        p = e.get("primary")
        if not p or e.get("skipped"):
            continue
        cat = _swr_cat(sid)
        if cat == "IF":
            iface_cnt[p] += 1
        else:
            biz_cnt[p] += 1

    action_fixed = []
    do_fix = getattr(args, "fix", False)
    no_baseline = not any(
        (e.get("id_source") == "baseline")
        or (e.get("code_status") == "existing_mod")
        or (e.get("code_identity") == "existing_mod")
        for e in catalog.values()
    )
    for mid, cat_entry in catalog.items():
        expected = auto_module_action(cat_entry, biz_cnt[mid], iface_cnt[mid], no_baseline=no_baseline)
        if expected is None:
            errors.append(
                f"module_catalog.{mid}: 层级未知（layer={cat_entry.get('layer')}），"
                f"无法判定 module_action，请补全 layer 字段"
            )
            continue
        actual = cat_entry.get("module_action")
        if actual != expected:
            if do_fix:
                cat_entry["module_action"] = expected
                action_fixed.append(f"{mid}: {actual} → {expected}")
            else:
                errors.append(
                    f"module_catalog.{mid}: module_action={actual} 与分层判定矩阵不符，"
                    f"应为 {expected}（layer={cat_entry.get('layer')}, "
                    f"business={biz_cnt[mid]}, iface={iface_cnt[mid]}）。"
                    f"可用 mapping-validate --fix 自动回填"
                )
        # SRV 层承载业务 primary：非阻断告警（B 节规则 1/2：业务需求宜落 APP）
        if str(cat_entry.get("layer", "")).upper() == "SRV" and biz_cnt[mid] > 0:
            load_warnings.append(
                f"{mid}({cat_entry.get('name', '')}): SRV 层承载 {biz_cnt[mid]} 条业务 primary，"
                f"按 B 节规则业务需求宜落 APP 层，请人工确认 primary_allowed 理由"
            )

    if do_fix and action_fixed:
        atomic_write_text(
            mp_path, json.dumps(payload, ensure_ascii=False, indent=2)
        )

    # 输出统一为单 JSON 文档（--pretty 时缩进），人类可读摘要并入 summary 字段，
    # 不打印 ✓/✗ 正文前导行——管道 `| python -m json.tool` / json.load 直接可用（ISSUE-01）
    # SI-23 分类计数挪入 summary.by_type：违规清单跨 200+ SWR 可达数十行，
    # 控制器 json.load 后读 summary.violations / summary.by_type 即可拿到总数与分类计数
    _type_pats = (
        ('primary_allowed', '非 APP 层模块作为 primary'),
        ('quality_decisions', 'quality_decisions'),
        ('module_action', 'module_action'),
        ('impl_status', '--require-impl-status'),
        ('field_missing', '缺字段'),
        ('format', '格式错误'),
    )

    def _etype(e):
        for t, pat in _type_pats:
            if pat in e:
                return t
        return 'other'
    result = {
        "command": "mapping-validate",
        "ok": not errors,
        "mapping": str(mp_path),
        "summary": {
            "violations": len(errors),
            "by_type": dict(Counter(_etype(e) for e in errors)),
        },
        "total_swr": len(mods),
        "primary_assigned": sum(1 for e in mods.values() if e.get('primary')),
        "skipped": sum(1 for e in mods.values() if e.get('skipped')),
        "unassigned_active": len(unassigned),
    }
    if unassigned:
        result["unassigned_sample"] = unassigned[:10]
    if do_fix and action_fixed:
        result["module_action_fixed"] = action_fixed
    if load_warnings:
        result["load_warnings"] = load_warnings
    if errors:
        result["errors"] = errors
    else:
        # C2: 衍生文档一致性交叉检查（仅当无错误时运行，非阻断警告）
        cross_issues = _cross_check_derived_docs(payload)
        if cross_issues:
            result["cross_issues"] = cross_issues
    print(json.dumps(result, ensure_ascii=False,
                     indent=2 if getattr(args, "pretty", False) else None))
    if errors:
        # 优先返回 IMPL_STATUS_MISSING（更具体的语义）；其他错误回退 INVALID_ARGS
        if any("--require-impl-status" in e for e in errors):
            return ExitCode.IMPL_STATUS_MISSING
        return ExitCode.INVALID_ARGS
    return ExitCode.SUCCESS


def aggregate_impl_load(modules):
    """SWR 级 impl_status 按 primary 模块聚合负载（纯函数）。

    Args:
        modules: mod-swr-mapping['modules']（SWR_ID -> {primary, impl_status, ...}）。
        兼容传入整个 mapping 对象（含 'modules' 键），内部自动取 ['modules']，
        避免调用方误传整个文件对象导致返回空。

    Returns:
        {mod_id: {'total', 'existing', 'partial', 'new'}}。
        impl_status 缺失或取值非 existing/partial → 归入 new（保守，按待执行处理），
        故「待执行需求数 = total - existing = partial + new」。
    """
    # 兼容两种入参：整个 mapping（含 'modules' 键）或 modules 字典本身
    # SWR 字典键为 SWR-FUN/IF-XXX，不会出现 'modules' 键，故仅凭 'modules' 键即可区分
    if isinstance(modules, dict) and isinstance(modules.get('modules'), dict):
        modules = modules['modules']
    load = {}
    for entry in modules.values():
        if not isinstance(entry, dict):
            continue
        primary = entry.get('primary')
        if not primary:
            continue
        slot = load.setdefault(primary, {'total': 0, 'existing': 0, 'partial': 0, 'new': 0})
        slot['total'] += 1
        status = entry.get('impl_status', 'new')
        if status == 'existing':
            slot['existing'] += 1
        elif status == 'partial':
            slot['partial'] += 1
        else:
            slot['new'] += 1
    return load


def cmd_analyze_impl_status(args):
    """analyze-impl-status: SWR 标题 → 源码符号匹配 → impl_status 标记"""
    mp_path = Path(args.mapping)
    ci_path = Path(args.code_inventory)
    if not mp_path.exists():
        print(f"FATAL: mapping not found: {mp_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    if not ci_path.exists():
        print(f"FATAL: code-inventory not found: {ci_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    payload = json.loads(mp_path.read_text(encoding='utf-8'))
    code_inv = json.loads(ci_path.read_text(encoding='utf-8'))
    swr_items = payload.get('modules', {})
    catalog = payload.get('module_catalog', {})

    terms = _load_tech_terms(getattr(args, 'terms_file', None))
    th_existing = getattr(args, 'threshold_existing', 0.8)
    th_partial = getattr(args, 'threshold_partial', 0.4)

    # 构建模块符号索引
    # 优先复用 impl-recall 落盘的符号缓存（同批源码树已扫描一次，避免二次 os.walk）；
    # 缓存条目为带位置索引，此处派生为 lower 名称集合，与 _collect_code_symbols 输出同构
    # （同一组正则 + _C_FN_KEYWORDS 排除 + .lower() 归一）。
    mod_symbols = {}
    symbols_json = getattr(args, 'symbols_json', None)
    if symbols_json and Path(symbols_json).exists():
        try:
            cached = json.loads(Path(symbols_json).read_text(encoding='utf-8'))
            for mod_id, idx in cached.items():
                mod_symbols[mod_id] = {s.get('name', '').lower() for s in idx}
            print(f"analyze-impl-status: 复用符号缓存 {symbols_json}"
                  f"（{len(mod_symbols)} 模块），跳过源码重扫")
        except (json.JSONDecodeError, OSError) as e:
            print(f"analyze-impl-status: 符号缓存解析失败({e})，回退全量扫描", file=sys.stderr)
            mod_symbols = {}
    if not mod_symbols:
        for mod_id, cat_entry in catalog.items():
            src_dir = _get_module_src_dir(mod_id, catalog, code_inv)
            if not src_dir:
                continue
            inv_entry = code_inv.get(mod_id, {})
            exclude = set()
            for sub_id, sub_info in inv_entry.get('submodules', {}).items():
                sd = sub_info.get('dir')
                if sd:
                    exclude.add(Path(sd).resolve())
            mod_symbols[mod_id] = _collect_code_symbols(src_dir, exclude)

    # 逐 SWR 分析
    stats = {'existing': 0, 'partial': 0, 'new': 0}
    for swr_id, entry in swr_items.items():
        primary = entry.get('primary')
        if not primary or primary not in mod_symbols:
            entry['impl_status'] = 'unknown'
            entry['needs_ai_review'] = _needs_ai_review(_swr_cat(swr_id), 'unknown', None)
            continue

        symbols = mod_symbols[primary]
        tokens = _tokenize_title(entry.get('title', ''), terms)
        if not tokens:
            entry['impl_status'] = 'new'
            entry['impl_matched'] = 0
            entry['impl_total'] = 0
            entry['needs_ai_review'] = _needs_ai_review(_swr_cat(swr_id), 'new', None)
            stats['new'] += 1
            continue

        matched = 0
        for tok in tokens:
            cands = [tok]
            if any('一' <= c <= '鿿' for c in tok):
                cands = [w for w in terms.get(tok, [])]
                cands.append(tok)
            if any(any(c in sym for sym in symbols) for c in cands):
                matched += 1

        entry['impl_matched'] = matched
        entry['impl_total'] = len(tokens)
        coverage = matched / len(tokens)
        if coverage >= th_existing:
            entry['impl_status'] = 'existing'
            stats['existing'] += 1
        elif coverage >= th_partial:
            entry['impl_status'] = 'partial'
            stats['partial'] += 1
        else:
            entry['impl_status'] = 'new'
            stats['new'] += 1
        entry['needs_ai_review'] = _needs_ai_review(
            _swr_cat(swr_id), entry['impl_status'], coverage)

    atomic_write_text(mp_path, json.dumps(payload, ensure_ascii=False, indent=2))
    print(f"analyze-impl-status: {len(swr_items)} SWRs analyzed")
    print(f"  existing: {stats['existing']}  partial: {stats['partial']}  new: {stats['new']}")
    return ExitCode.SUCCESS


def cmd_impl_recall(args):
    """impl-recall: 对每条 SWR 在其 primary 模块召回候选实现符号（确定性，零幻觉）。

    召回 function/typedef/define 三类符号，按 SWR 标题 token 匹配，排除子模块目录。
    输出 swr-impl-candidates.json 供 impl-worker LLM 精判。
    """
    mp_path = Path(args.mapping)
    ci_path = Path(args.code_inventory)
    if not mp_path.exists():
        print(f"FATAL: mapping not found: {mp_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    if not ci_path.exists():
        print(f"FATAL: code-inventory not found: {ci_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    payload = json.loads(mp_path.read_text(encoding='utf-8'))
    code_inv = json.loads(ci_path.read_text(encoding='utf-8'))
    swr_items = payload.get('modules', {})
    catalog = payload.get('module_catalog', {})
    terms = _load_tech_terms(getattr(args, 'terms_file', None))

    # 预扫描每个模块的符号索引（含子模块排除），避免重复扫描
    mod_index = {}
    for mod_id in catalog:
        src_dir = _get_module_src_dir(mod_id, catalog, code_inv)
        if not src_dir:
            continue
        exclude = set()
        for sub_info in (code_inv.get(mod_id, {}).get('submodules') or {}).values():
            sd = sub_info.get('dir')
            if sd:
                exclude.add(Path(sd).resolve())
        mod_index[mod_id] = _scan_module_symbols(src_dir, exclude)

    # 持久化符号索引缓存供 analyze-impl-status 复用（同批源码树仅扫描一次，消除二次 os.walk）
    symbols_out = getattr(args, 'symbols_out', None)
    if symbols_out:
        sp = Path(symbols_out)
        sp.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(sp, json.dumps(mod_index, ensure_ascii=False, indent=2))

    out = {}
    for swr_id, entry in swr_items.items():
        primary = entry.get('primary')
        title = entry.get('title', '')
        if not primary or primary not in mod_index:
            out[swr_id] = {"primary": primary, "title": title,
                           "candidate_symbols": [], "candidate_count": 0}
            continue
        tokens = _tokenize_title(title, terms)
        candidates = _select_candidates_by_tokens(mod_index[primary], tokens)
        out[swr_id] = {
            "primary": primary,
            "title": title,
            "tokens": tokens,
            "candidate_symbols": [{"name": c["name"], "kind": c["kind"],
                                   "file": c["file"], "line": c["line"]} for c in candidates],
            "candidate_count": len(candidates),
        }

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, json.dumps(out, ensure_ascii=False, indent=2))
    with_cand = sum(1 for v in out.values() if v["candidate_count"] > 0)
    print(f"impl-recall: {len(swr_items)} SWRs analyzed, {with_cand} with candidates")
    return ExitCode.SUCCESS


def cmd_mapping_crosscheck(args):
    mp_path = Path(args.mapping)
    arch_path = Path(args.arch)
    out_path = Path(args.out)
    if not mp_path.exists():
        print(f"FATAL: mapping not found: {mp_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    if not arch_path.exists():
        print(f"FATAL: SW-ARCH not found: {arch_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    payload = json.loads(mp_path.read_text(encoding='utf-8'))
    mods_swr = payload.get("modules", {})
    arch_text = arch_path.read_text(encoding='utf-8')

    # 倒查：mod_id -> {primary_swrs: set, secondary_swrs: set}
    rev = {}
    skipped_set = set()
    for sid, e in mods_swr.items():
        if e.get("skipped"):
            skipped_set.add(sid)
        prim = e.get("primary")
        if prim:
            rev.setdefault(prim, {"primary": set(), "secondary": set()})
            rev[prim]["primary"].add(sid)
        for s in e.get("secondary") or []:
            rev.setdefault(s, {"primary": set(), "secondary": set()})
            rev[s]["secondary"].add(sid)

    # 解析 SW-ARCH §6.x 模块表
    sections = _parse_arch_section_6x(arch_text)
    if not sections:
        print("FATAL: SW-ARCH §6 模块表解析失败", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    swr_titles = {sid: e["title"] for sid, e in mods_swr.items()}

    violations = {"C25_mismatch": [], "C26_range": [], "C27_skipped": []}
    crosscheck_lines = [
        f"# SW-ARCH §6 父需求 ID 对账文件",
        "",
        f"> 由 `scan_arch.py mapping-crosscheck` 生成于 "
        f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        "> 用途：人工/LLM 1 秒发现「模块职责 vs SWR 标题」语义错配。",
        "",
        "## 0. 检查项",
        "- C25 §6.x 行的 SWR 集合 == mapping primary 倒查的该模块 SWR 集合",
        "- C26 禁用范围记法（必须逐个枚举 SWR ID）",
        "- C27 skipped=true 的 SWR 不得作为父需求出现",
        "",
    ]

    for label, rows in sections.items():
        crosscheck_lines.append(f"## {label}")
        crosscheck_lines.append("")
        for row in rows:
            mod_id = row["mod_id"]
            arch_set = row["swr_ids"]
            crosscheck_lines.append(f"### {mod_id}")
            crosscheck_lines.append("")

            # C26 范围记法
            range_hits = RANGE_NOTATION_RE.findall(row["parent_req_raw"])
            if range_hits:
                violations["C26_range"].append({
                    "module": mod_id,
                    "section": label,
                    "raw": row["parent_req_raw"],
                    "ranges": range_hits,
                })

            # C27 skipped SWR
            sk_hits = sorted(arch_set & skipped_set)
            if sk_hits:
                violations["C27_skipped"].append({
                    "module": mod_id,
                    "section": label,
                    "skipped_swr": sk_hits,
                })

            # C25 与 mapping primary 倒查比对
            mapping_set = rev.get(mod_id, {}).get("primary", set())
            extra_in_arch = arch_set - mapping_set  # §6.x 多出的（真错配）
            missing_in_arch = mapping_set - arch_set  # mapping 应当出现但 §6 缺失的
            truncated = row.get("truncated", False)  # §6 行 primary>10 截断显示
            if extra_in_arch:
                violations["C25_mismatch"].append({
                    "module": mod_id,
                    "section": label,
                    "extra_in_arch": sorted(extra_in_arch),
                    "missing_in_arch": sorted(missing_in_arch),
                    "note": "§6 行存在 mapping primary 之外的 SWR（真错配）",
                })
            elif missing_in_arch and not truncated:
                violations["C25_mismatch"].append({
                    "module": mod_id,
                    "section": label,
                    "extra_in_arch": [],
                    "missing_in_arch": sorted(missing_in_arch),
                    "note": "mapping primary 在 §6 行缺失（非截断）",
                })

            # 列出 §6.x 中出现的每个 SWR + 标题（用于人工查错配）
            if arch_set:
                crosscheck_lines.append("| SWR | 标题 | mapping primary | 评估 |")
                crosscheck_lines.append("|-----|------|----------------|------|")
                for sid in sorted(arch_set):
                    title = swr_titles.get(sid, "[未在 SW-SRS 中找到]")
                    prim = mods_swr.get(sid, {}).get("primary", "—") or "—"
                    eval_note = []
                    if sid in skipped_set:
                        eval_note.append("⚠ skipped=true")
                    if prim != mod_id and prim != "—":
                        eval_note.append(f"⚠ primary={prim} 与本行不符")
                    elif prim == "—":
                        eval_note.append("⚠ mapping 中未分配 primary")
                    else:
                        eval_note.append("✓")
                    crosscheck_lines.append(
                        f"| {sid} | {title} | {prim} | {' / '.join(eval_note)} |")
            else:
                crosscheck_lines.append("- （父需求 ID 列为空）")
            crosscheck_lines.append("")

    crosscheck_lines.append("---")
    crosscheck_lines.append("")
    crosscheck_lines.append("## 1. 违规汇总")
    crosscheck_lines.append("")
    total_v = sum(len(v) for v in violations.values())
    crosscheck_lines.append(f"- C25 mismatch: {len(violations['C25_mismatch'])} 例")
    crosscheck_lines.append(f"- C26 range  : {len(violations['C26_range'])} 例")
    crosscheck_lines.append(f"- C27 skipped: {len(violations['C27_skipped'])} 例")
    crosscheck_lines.append(f"- 合计       : {total_v} 例")
    crosscheck_lines.append("")
    if violations["C25_mismatch"]:
        crosscheck_lines.append("### C25 mismatch 详情")
        crosscheck_lines.append("")
        for v in violations["C25_mismatch"]:
            crosscheck_lines.append(f"- **{v['module']}** ({v['section']})")
            if v["extra_in_arch"]:
                crosscheck_lines.append(
                    f"  - SW-ARCH 多出（mapping primary 不指向本模块）: "
                    f"{', '.join(v['extra_in_arch'])}")
            if v["missing_in_arch"]:
                crosscheck_lines.append(
                    f"  - mapping 应出现但 SW-ARCH 缺失: "
                    f"{', '.join(v['missing_in_arch'])}")
        crosscheck_lines.append("")
    if violations["C26_range"]:
        crosscheck_lines.append("### C26 range 详情")
        crosscheck_lines.append("")
        for v in violations["C26_range"]:
            crosscheck_lines.append(
                f"- **{v['module']}** ({v['section']}) raw=`{v['raw']}` "
                f"ranges={v['ranges']}")
        crosscheck_lines.append("")
    if violations["C27_skipped"]:
        crosscheck_lines.append("### C27 skipped 详情")
        crosscheck_lines.append("")
        for v in violations["C27_skipped"]:
            crosscheck_lines.append(
                f"- **{v['module']}** ({v['section']}) skipped_swr="
                f"{', '.join(v['skipped_swr'])}")
        crosscheck_lines.append("")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, "\n".join(crosscheck_lines) + "\n")

    print(f"crosscheck written: {out_path}")
    print(f"  C25 mismatch: {len(violations['C25_mismatch'])}")
    print(f"  C26 range   : {len(violations['C26_range'])}")
    print(f"  C27 skipped : {len(violations['C27_skipped'])}")
    if total_v > 0:
        print("✗ FAIL — 详见 crosscheck 文件「违规汇总」节")
        return ExitCode.INVALID_ARGS
    print("✓ PASS")
    return ExitCode.SUCCESS


def cmd_quality_decisions_table(args):
    """从 mod-swr-mapping.json 的 module_catalog[*].quality_decisions 渲染模块质量决策表（markdown）。

    单源渲染：JSON 是 quality_decisions 的唯一事实源（质量决策 7.3 写入）。
    SW-ARCH.md 的「模块质量决策清单」由 gen_sw_arch 同源渲染；本子命令供 preview
    冻结评审表（swe-arch-freeze）以同构格式取用，消除
    「LLM 既写 JSON 又手写 preview 表」的双写漂移（R3 根因）。
    单元格逻辑与 gen_sw_arch._qd_cell 保持 1:1（答「是」+design → 「是：design」，否则 answer 或「-」）。
    """
    mp = Path(args.mapping)
    if not mp.exists():
        print(f"✗ mapping not found: {mp}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    payload = _load_mapping(mp)
    catalog = payload.get("module_catalog") or {}
    NL = "\n"
    DIMS = [("C1", "C1 共享数据"), ("C2", "C2 事件即时性"), ("C3", "C3 外部依赖失效"),
            ("C4", "C4 资源生命周期"), ("C5", "C5 协议数据来源")]

    def cell(qd, key):
        d = (qd or {}).get(key) or {}
        ans = (d.get("answer") or "").strip()
        design = (d.get("design") or "").strip()
        if ans == "是" and design:
            return "是：" + design.replace("|", "/").replace(NL, " ")
        return ans or "-"

    lines = ["| 模块 | MOD-ID | " + " | ".join(h for _, h in DIMS) + " |",
             "|------|--------|" + "|".join(["------------"] * len(DIMS)) + "|"]
    missing = 0       # 仅 new/evolve 计缺失（ISSUE-05：retain 本无决策要求，计入即误报）
    exempt_rows = 0   # retain/reuse/deprecated/remove 无 QD 数据的行
    for mid, info in sorted(catalog.items()):
        action = info.get("module_action")
        qd = info.get("quality_decisions") or {}
        if action in ("new", "evolve"):
            if not qd:
                missing += 1
            lines.append("| %s | %s | %s |" % (
                info.get("name", "-"), mid, " | ".join(cell(qd, k) for k, _ in DIMS)))
        elif not qd:
            # 非决策义务模块且未填：无基线演进无决策要求，渲染「不适用」而非 "-"
            exempt_rows += 1
            lines.append("| %s | %s | %s |" % (
                info.get("name", "-"), mid, " | ".join(["不适用"] * len(DIMS))))
        else:
            # 非决策义务模块但显式填写了 QD：照常渲染（保留信息，不判缺失）
            lines.append("| %s | %s | %s |" % (
                info.get("name", "-"), mid, " | ".join(cell(qd, k) for k, _ in DIMS)))
    if missing:
        lines.append("")
        lines.append("> ⚠ %d 个 new/evolve 模块 quality_decisions 缺失（JSON 单源未写入，见 swe-arch 任务 7.3；"
                     "mapping-validate --require-arch-complete 可硬校验）" % missing)
    if exempt_rows:
        lines.append("")
        lines.append("> 注：%d 个 retain/reuse/deprecated/remove 模块无质量决策要求（无基线演进），"
                     "单元格标「不适用」。" % exempt_rows)
    print(NL.join(lines))
    return ExitCode.SUCCESS


# ---- 架构层序 + 模块负载阈值（单源；preview/IF-INDEX 渲染器与 preview-format.md 同源）----
# 层序：与 gen_sw_arch LAYERS 顺序一致（APP→SRV→HAL_DRV→BSP，HAL/DRV 兜底）。
# 如需新增层级，改此处一处，mapping-preview-render / if_index_aggregate 同步生效。
ARCH_LAYER_ORDER = ["APP", "SRV", "HAL_DRV", "BSP", "HAL", "DRV"]
ARCH_LAYER_NAME = {"APP": "APP 应用层", "SRV": "SRV 服务层",
                   "HAL_DRV": "HAL/DRV 硬件抽象/驱动层", "BSP": "BSP 板级支持包",
                   "HAL": "HAL 硬件抽象层", "DRV": "DRV 驱动层"}
# 模块负载状态阈值（待执行需求数）；N≤LOAD_TH_M < M ≤LOAD_TH_H < H；U=模块间极差>LOAD_TH_U_SPREAD
LOAD_TH_M = 10            # 待执行 ≤10 → N
LOAD_TH_H = 20            # 待执行 >20 → H（建议拆 .c）
LOAD_TH_U_SPREAD = 15     # 模块间 max−min >15 → U


def cmd_mapping_preview_render(args):
    """从 mod-swr-mapping.json 渲染架构预览的机械部分：模块清单表 + 负载分布（N/M/H/U）。

    单源渲染：module_catalog + modules(impl_status) 是唯一事实源。机械列（模块ID/名/层级/
    module_action/承载需求数/已实现/待执行/负载/职责）全部从 JSON 派生，与 gen_sw_arch §6
    同源（aggregate_impl_load），消除「LLM 既写 JSON 又手写 preview 表」的双写漂移。
    语义列 source_of_truth / parent_link 在 catalog 中不存（§A.1/§C.5 概念），留 <!-- AI -->
    占位由冻结点 AI 填，不臆造。负载阈值 N/M/H/U 见 swe-arch-freeze/references/preview-format.md。
    """
    mp = Path(args.mapping)
    if not mp.exists():
        print(f"✗ mapping not found: {mp}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    payload = _load_mapping(mp)
    catalog = payload.get("module_catalog") or {}
    modules = payload.get("modules") or {}
    impl_load = aggregate_impl_load(payload)
    NL = "\n"

    def pend_of(mid):
        ld = impl_load.get(mid) or {"existing": 0, "partial": 0, "new": 0, "total": 0}
        return ld["partial"] + ld["new"], ld.get("existing", 0), ld.get("total", 0)

    def load_of(pend):
        return "H" if pend > LOAD_TH_H else ("M" if pend > LOAD_TH_M else "N")

    pendings = {mid: pend_of(mid)[0] for mid in catalog}
    pmax = max(pendings.values()) if pendings else 0
    pmin = min(pendings.values()) if pendings else 0
    u_flag = (pmax - pmin) > LOAD_TH_U_SPREAD

    lines = ["## 模块清单表（机械渲染，与 SW-ARCH §6 同源）", "",
             "| 模块ID | 模块名 | 层级 | module_action | 承载需求数 | 已实现 | 待执行 | 负载 | source_of_truth | parent_link | 职责 |",
             "|--------|--------|------|---------------|-----------|--------|--------|------|-----------------|-------------|------|"]
    for layer in ARCH_LAYER_ORDER:
        mods = sorted([(mid, info) for mid, info in catalog.items() if (info or {}).get("layer") == layer])
        for mid, info in mods:
            pend, exist, total = pend_of(mid)
            duty = (info.get("duty") or "").replace(NL, " ").replace("|", "/")[:80]
            if not duty.strip():
                duty = "⚠ 缺职责描述"
            pm = info.get("parent_module")
            plink = "<!-- AI: 父链路管理模块 -->"
            if pm:
                plink = "<!-- AI: parent_module=%s -->" % pm
            lines.append("| %s | %s | %s | **%s** | %d | %d | %d | %s | <!-- AI --> | %s | %s |" % (
                mid, info.get("name", "-"), layer, info.get("module_action", "-"),
                total, exist, pend, load_of(pend), plink, duty))
    lines += ["", "> source_of_truth / parent_link 为语义列（catalog 不存），由冻结点 AI 填；其余列机械派生。",
              "", "## 负载分布建议（机械）", ""]
    h_mods = sorted([(mid, pendings[mid]) for mid in catalog if pendings[mid] > LOAD_TH_H], key=lambda x: -x[1])
    if h_mods:
        lines.append("**H（待执行 >20，建议拆 .c）：**")
        nm = lambda mid: (catalog.get(mid) or {}).get("name", mid)
        for mid, pn in h_mods:
            lines.append("- `%s` 待执行 %d 条 → <!-- AI: 拆分方案，如 %s_core.c + %s_xxx.c -->" % (mid, pn, nm(mid), nm(mid)))
    if u_flag:
        lines.append("")
        lines.append("**U（模块间待执行极差 >%d，max=%d/min=%d）：** <!-- AI: 点名两端模块 -->" % (LOAD_TH_U_SPREAD, pmax, pmin))
    if not h_mods and not u_flag:
        lines.append("> 无 H/U 模块，负载分布正常。")
    print(NL.join(lines))
    return ExitCode.SUCCESS


def cmd_mapping_review_render(args):
    """按 primary 模块分组渲染 SWR 映射审核清单（仅 SWR-ID + 标题，防膨胀）。

    单源渲染：modules(primary/title/skipped) + module_catalog 是唯一事实源。freeze §2 要求
    「每条 SWR 仅列 ID + 标题，不展开 rationale」→ 100% 机械可渲染，消除 AI 逐组手写。
    POLICY-CHECK-FAIL 标注仍由 mapping-validate 判定（本命令不重实现映射策略，避免与校验器漂移）。
    """
    mp = Path(args.mapping)
    if not mp.exists():
        print(f"✗ mapping not found: {mp}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    payload = _load_mapping(mp)
    catalog = payload.get("module_catalog") or {}
    modules = payload.get("modules") or {}
    NL = "\n"

    swr_by_p, skipped, no_primary = {}, 0, 0
    for sid, raw in sorted(modules.items()):
        info = raw or {}
        if info.get("skipped"):
            skipped += 1
            continue
        p = info.get("primary")
        if not p:
            no_primary += 1
            continue
        swr_by_p.setdefault(p, []).append((sid, info.get("title", "")))

    lines = ["## SWR 映射审核清单（机械渲染，按 primary 分组）", ""]
    for mid in sorted(swr_by_p.keys()):
        info = catalog.get(mid) or {}
        action = info.get("module_action", "-")
        is_new = "是" if action in ("new", "evolve") else "否"
        swrs = swr_by_p[mid]
        lines.append("### %s %s（层级 %s / module_action %s / 是否新增 %s / 需求数 %d）" % (
            mid, info.get("name", "-"), info.get("layer", "-"), action, is_new, len(swrs)))
        lines += ["", "| SWR-ID | 标题 |", "|--------|------|"]
        for sid, title in swrs:
            lines.append("| %s | %s |" % (sid, (title or "").replace("|", "/").replace(NL, " ")))
        lines.append("")
    if skipped:
        lines.append("> 跳过(skipped) SWR %d 条（未列入分组）。" % skipped)
    if no_primary:
        lines.append("> ⚠ %d 条 SWR 无 primary 归属（mapping-validate 应已告警）。" % no_primary)
    print(NL.join(lines))
    return ExitCode.SUCCESS


def cmd_mapping_divergence(args):
    """mapping-divergence: AI 映射完成后的事后机械交叉核验（审计打标，不进 AI 输入）。

    复用 analyze-impl-status 的 token→符号匹配逻辑，对每条 SWR 独立计算「符号覆盖最高的模块」，
    与 AI 填的 primary 比较：top-1 模块 ≠ primary 且 top-1 覆盖 > 0 → 打 MAPPING-DIVERGENCE。
    纯审计用途（供冻结点人工重点审），**不预填、不修改 mapping**，满足 mapping SKILL
    「禁止 ID 字符串匹配预计算」红线（结果只在 AI 完成后用于打标）。
    与已有 mapping-crosscheck（SW-ARCH §6 对账）语义不同，故名 mapping-divergence。
    """
    mp = Path(args.mapping)
    if not mp.exists():
        print(f"✗ mapping not found: {mp}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    payload = _load_mapping(mp)
    catalog = payload.get("module_catalog") or {}
    modules = payload.get("modules") or {}
    ci_path = Path(args.code_inventory)
    code_inv = json.loads(ci_path.read_text(encoding="utf-8")) if ci_path.exists() else {}
    terms = _load_tech_terms(getattr(args, "terms_file", None))
    NL = "\n"

    # 模块符号集合：优先复用 impl-recall 落盘缓存，否则按 code-inventory 扫描
    mod_symbols = {}
    symbols_json = getattr(args, "symbols_json", None)
    if symbols_json and Path(symbols_json).exists():
        try:
            cached = json.loads(Path(symbols_json).read_text(encoding="utf-8"))
            for mid, idx in cached.items():
                mod_symbols[mid] = {s.get("name", "").lower() for s in idx}
        except (json.JSONDecodeError, OSError):
            mod_symbols = {}
    if not mod_symbols:
        for mid in catalog:
            src_dir = _get_module_src_dir(mid, catalog, code_inv)
            if not src_dir:
                continue
            exclude = set()
            for sub_info in (code_inv.get(mid, {}).get("submodules") or {}).values():
                sd = sub_info.get("dir")
                if sd:
                    exclude.add(Path(sd).resolve())
            mod_symbols[mid] = _collect_code_symbols(src_dir, exclude)

    def coverage_for(tokens, syms):
        if not tokens or not syms:
            return 0.0
        matched = 0
        for tok in tokens:
            cands = [tok]
            if any("一" <= c <= "鿿" for c in tok):
                cands = [w for w in terms.get(tok, [])]
                cands.append(tok)
            if any(any(c in sym for sym in syms) for c in cands):
                matched += 1
        return matched / len(tokens)

    divergences = []
    checked = 0
    for sid, raw in sorted(modules.items()):
        info = raw or {}
        primary = info.get("primary")
        title = info.get("title", "")
        if not primary:
            continue
        tokens = _tokenize_title(title, terms)
        if not tokens:
            continue
        checked += 1
        best_mid, best_cov = None, 0.0
        for mid, syms in mod_symbols.items():
            cov = coverage_for(tokens, syms)
            if cov > best_cov:
                best_mid, best_cov = mid, cov
        if best_mid and best_mid != primary and best_cov > 0:
            pri_cov = coverage_for(tokens, mod_symbols.get(primary, set()))
            # 仅当机械 top-1 覆盖严格高于 AI primary 才打标（剔除等覆盖平局——父/子模块
            # split_from_parent 场景符号高度重叠，平局属预期，非真分歧）
            if best_cov > pri_cov:
                divergences.append((sid, title, primary, best_mid, round(best_cov, 2), round(pri_cov, 2)))

    lines = ["## mapping-divergence 事后交叉核验（机械审计，非预填）", "",
             "> AI 映射完成后由脚本独立计算符号覆盖最高模块；与 AI primary 不一致且覆盖>0 的条目供冻结点人工重点审。不修改 mapping。", ""]
    if not divergences:
        lines.append("> 已核 %d 条 SWR，无符号覆盖层面的 primary 分歧。" % checked)
    else:
        lines.append("已核 %d 条，发现 %d 条符号覆盖层面与 AI primary 分歧：" % (checked, len(divergences)))
        lines += ["", "| SWR-ID | 标题 | AI primary | 机械 top-1 | top-1 覆盖 | primary 覆盖 |",
                  "|--------|------|-----------|------------|------------|--------------|"]
        for sid, title, primary, best_mid, bc, pc in divergences:
            lines.append("| %s | %s | %s | **%s** | %.2f | %.2f |" % (
                sid, title.replace("|", "/").replace(NL, " ")[:40], primary, best_mid, bc, pc))
        lines.append("")
        lines.append("> 冻结点：对上述条目核对 primary 归属（机械 top-1 仅为符号层面提示，协议内聚/跨模块语义仍以人工判断为准）。")
    print(NL.join(lines))
    return ExitCode.SUCCESS


def _extract_md_section(text, section_num):
    """提取 markdown 「## {N}. ...」到下一个同级 「## 」 之间的文本。"""
    lines = text.splitlines()
    start = None
    for i, ln in enumerate(lines):
        if re.match(r"^##\s*%d[\.\s、]" % section_num, ln):
            start = i
            break
    if start is None:
        return ""
    out = []
    for ln in lines[start + 1:]:
        if re.match(r"^##\s*\d", ln):
            break
        out.append(ln)
    return "\n".join(out).strip()


def cmd_contract_evidence_prescan(args):
    """contract-evidence-prescan: 机械预抽跨模块契约证据，重叠进冻结等待窗。

    确定性抽取①基线 SW-ARCH §7（依赖）/§8（交互表）文本；②catalog 各模块 *_if.h/_api.h
    公开 API 原型（file:line）；③message_bus/DSC 订阅发布证据 grep。输出带 mapping sha256
    指纹，供 swe-arch-contract §1 优先消费（指纹失配则增量重抽），把 contract 阶段本要
    做的确定性 grep 提前到冻结等待空转窗，证据 file:line 同时降低 AI 幻觉。纯机械、不替 AI 判定。
    """
    import hashlib
    mp = Path(args.mapping)
    if not mp.exists():
        print(f"✗ mapping not found: {mp}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    payload = _load_mapping(mp)
    catalog = payload.get("module_catalog") or {}
    ci_path = Path(args.code_inventory)
    code_inv = json.loads(ci_path.read_text(encoding="utf-8")) if ci_path.exists() else {}
    fingerprint = hashlib.sha256(mp.read_bytes()).hexdigest()[:16]

    # ① 基线 §7/§8
    baseline_sections = {}
    bl = Path(args.baseline_sw_arch) if getattr(args, "baseline_sw_arch", None) else None
    if bl and bl.exists():
        btext = bl.read_text(encoding="utf-8", errors="ignore")
        for sec, key in ((7, "dependencies_s7"), (8, "interaction_s8")):
            baseline_sections[key] = _extract_md_section(btext, sec)

    # ② 模块公开 API
    module_apis = {}
    for mid in catalog:
        src_dir = _get_module_src_dir(mid, catalog, code_inv)
        if not src_dir:
            continue
        hdrs, apis = _public_api_evidence(src_dir)
        if hdrs or apis:
            module_apis[mid] = {"headers": hdrs, "api_count": len(apis),
                                "apis": [{"name": a["name"], "signature": a.get("signature", ""),
                                          "source": a.get("source", "")} for a in apis]}

    # ③ message_bus / DSC 证据（轻量 grep，封顶）
    msg_evidence = []
    sr = Path(args.src_root) if getattr(args, "src_root", None) else None
    if sr and sr.is_dir():
        pat = re.compile(r"\b(msg_bus_\w+|dsc_\w+)\s*\(")
        for path in sorted(sr.rglob("*.[ch]")):
            if "/.git/" in str(path).replace("\\", "/"):
                continue
            try:
                txt = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for m in pat.finditer(txt):
                ln = txt.count("\n", 0, m.start()) + 1
                msg_evidence.append({"file": str(path).replace("\\", "/").split("/app_src/")[-1],
                                     "line": ln, "symbol": m.group(1)})
                if len(msg_evidence) >= 300:
                    break
            if len(msg_evidence) >= 300:
                break

    out = {
        "schema": "yxspec.swe-arch.contract_evidence/v1",
        "mapping_fingerprint": fingerprint,
        "baseline_sections": baseline_sections,
        "module_apis": module_apis,
        "message_bus_evidence_count": len(msg_evidence),
        "message_bus_evidence": msg_evidence,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, json.dumps(out, ensure_ascii=False, indent=2))
    print("contract-evidence-prescan: %s（指纹 %s，%d 模块 API，%d msg 证据，基线 §7=%d §8=%d 字节）" % (
        args.out, fingerprint, len(module_apis), len(msg_evidence),
        len(baseline_sections.get("dependencies_s7", "")), len(baseline_sections.get("interaction_s8", ""))))
    return ExitCode.SUCCESS


def _load_mapping(path):
    data = _read_json_file(path)
    if not isinstance(data, dict):
        return {}
    return data


def _primary_swrs_by_module(mapping):
    out = {}
    for swr_id, item in (mapping.get("modules") or {}).items():
        if item.get("skipped"):
            continue
        primary = item.get("primary")
        if primary:
            out.setdefault(primary, []).append(swr_id)
    return out


def _extract_public_api_prototypes(header_path):
    text = Path(header_path).read_text(encoding='utf-8', errors='ignore')
    apis = []
    pattern = re.compile(
        r'^\s*([A-Za-z_][\w\s\*]*?\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*;)',
        re.MULTILINE,
    )
    line_starts = [0]
    for match in re.finditer(r'\n', text):
        line_starts.append(match.end())
    for match in pattern.finditer(text):
        signature = " ".join(match.group(1).split()).rstrip(';')
        name = match.group(2)
        line = bisect.bisect_right(line_starts, match.start())
        source = str(Path(header_path)).replace('\\', '/')
        apis.append({
            "name": name,
            "signature": signature,
            "source": f"{source}:{line}",
        })
    return apis


def _public_api_evidence(source_path):
    source_headers = []
    existing_public_apis = []
    if not source_path:
        return source_headers, existing_public_apis
    root = Path(source_path)
    if not root.exists():
        return source_headers, existing_public_apis
    headers = []
    if root.is_file() and root.name.endswith(("_if.h", "_api.h")):
        headers = [root]
    elif root.is_dir():
        for pattern in ("*_if.h", "*_api.h"):
            headers.extend(root.rglob(pattern))
    for header in sorted({p.resolve(): p for p in headers}.values(), key=lambda p: str(p)):
        rel = str(header).replace('\\', '/')
        source_headers.append(rel)
        existing_public_apis.extend(_extract_public_api_prototypes(header))
    return source_headers, existing_public_apis


_PROTO_DECL_RE = re.compile(
    r'^\s*([A-Za-z_][\w\s\*]*?\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*;)',
    re.MULTILINE,
)


def _build_symbol_header_index(app_src_dir):
    """扫描 app_src 下所有 .h，建立 {函数名: 声明文件相对路径} 索引。

    用于 interface_contract 的 header_path 实测回填：函数实际声明在哪个头文件，
    而非 IF-MOD 声明的模块主 IF 头。同一符号首次命中（声明通常唯一）为准；
    C 关键字（if/return/...）过滤。
    """
    root = Path(app_src_dir) if app_src_dir else None
    if not root or not root.is_dir():
        return {}
    index = {}
    for header in sorted(root.rglob("*.h")):
        try:
            text = header.read_text(encoding='utf-8', errors='ignore')
        except OSError:
            continue
        for m in _PROTO_DECL_RE.finditer(text):
            name = m.group(2)
            if name in _C_FN_KEYWORDS:
                continue
            index.setdefault(name, header.relative_to(root).as_posix())
    return index


def _contract_module_entries(mods, mapping):
    catalog = mapping.get("module_catalog") or {}
    swrs_by_mod = _primary_swrs_by_module(mapping)
    entries = []
    for mid in sorted(mods):
        mod = mods[mid]
        cat = catalog.get(mid, {})
        primary_swrs = swrs_by_mod.get(mid, [])
        evidence_refs = []
        if primary_swrs:
            evidence_refs.extend(primary_swrs)
        if cat.get("source_dir"):
            evidence_refs.append(cat["source_dir"])
        source_headers, existing_public_apis = _public_api_evidence(cat.get("source_dir"))
        reuse_source = cat.get("reuse_source") or []
        action = cat.get("module_action") or mod.get("baseline_action") or ""
        evidence_status = "strong" if (source_headers or existing_public_apis or reuse_source) else "weak"
        entries.append({
            "module_id": mid,
            "module_name": mod.get("name") or cat.get("name") or "",
            "layer": mod.get("layer") or cat.get("layer") or mod_layer(mid),
            "module_action": action,
            "parent_module": cat.get("parent_module") or mod.get("parent"),
            "responsibility": mod.get("duty") or "",
            "source_path": cat.get("source_dir"),
            "baseline_if_ref": cat.get("baseline_if_ref"),
            "source_headers": source_headers,
            "existing_public_apis": existing_public_apis,
            "reuse_source": reuse_source,
            "interface_evidence_status": evidence_status,
            "primary_swrs": primary_swrs,
            "secondary_refs": [],
            "protocol_refs": [],
            "dependency_refs": [],
            "dsc_refs": [],
            "interface_impact_hint": "generate_if_mod" if action in ("evolve", "new") else "baseline_reference",
            "action_reason": cat.get("rationale") or cat.get("primary_allowed_reason") or mod.get("duty") or "",
            "evidence_refs": evidence_refs,
            "derived_from": primary_swrs,
        })
    return entries


def _contract_dependency_entries(deps):
    out = []
    for caller, items in sorted(deps.items()):
        for item in items:
            derived = item.get("derived_from") or []
            if isinstance(derived, str):
                derived = [derived] if derived else []
            out.append({
                "caller_module": caller,
                "callee_module": item.get("callee_id"),
                "type": item.get("kind") or "API",
                "reason": item.get("note") or "",
                "derived_from": derived or [caller, item.get("callee_id")],
            })
    return out


def _parse_dsc_contract_from_arch(arch_text):
    block = _extract_semantic_block(arch_text, "cross_module_contract")
    table = _extract_table_after_marker(block, "dsc") if block else ""
    rows = _parse_markdown_table_rows(table)
    out = []
    for row in rows:
        share = row.get("dsc 数据项") or row.get("share_data") or row.get("data_item")
        if not share:
            continue
        writer_raw = row.get("写方模块") or row.get("publisher") or row.get("writer") or ""
        readers_raw = row.get("读方模块") or row.get("subscribers") or row.get("readers") or ""
        writer_modules = re.findall(r'MOD-\d{3}', writer_raw)
        reader_modules = re.findall(r'MOD-\d{3}', readers_raw)
        out.append({
            "share_data": share,
            "share_data_type": row.get("类型") or row.get("type") or "",
            "publisher_modules": writer_modules,
            "subscriber_modules": reader_modules,
            "sync": row.get("同步机制") or row.get("sync") or "",
            "description": row.get("说明") or row.get("description") or "",
            "derived_from": row.get("derived_from") or "SW-ARCH",
        })
    return out


def _parse_message_bus_from_arch(arch_text):
    """从 SW-ARCH cross_module_contract 块的 yxspec:table:message_bus 锚点提取消息总线契约。

    SW-ARCH 当前未生成该语义表时返回 []（诚实空，不报错）；
    message_bus 表的设计补充属于上游 SWE.2 缺口，详见 task_sw_arch_if.md。
    """
    block = _extract_semantic_block(arch_text, "cross_module_contract")
    table = _extract_table_after_marker(block, "message_bus") if block else ""
    rows = _parse_markdown_table_rows(table)
    out = []
    for row in rows:
        msg = (row.get("消息 id") or row.get("消息id") or row.get("message_id")
               or row.get("msg_id") or row.get("消息"))
        if not msg or msg == '-':
            continue
        pub_raw = row.get("发布方模块") or row.get("发布方") or row.get("publisher") or ""
        sub_raw = row.get("订阅方模块") or row.get("订阅方") or row.get("subscribers") or ""
        pub_mods = re.findall(r'MOD-\d{3}', pub_raw)
        sub_mods = re.findall(r'MOD-\d{3}', sub_raw)
        if not pub_mods and not sub_mods:
            continue  # 占位行：无有效发布方/订阅方
        out.append({
            "message_id": msg,
            "publisher_modules": pub_mods,
            "subscriber_modules": sub_mods,
            "payload_type": row.get("payload 结构体") or row.get("payload") or row.get("载荷") or "",
            "description": row.get("说明") or row.get("description") or "",
            "derived_from": row.get("derived_from") or "SW-ARCH",
        })
    return out


def _arch_modules_index(path):
    if not path:
        return {}
    data = _read_json_file(path)
    if not isinstance(data, dict):
        return {}
    out = {}
    for item in data.get("modules") or []:
        mid = item.get("module_id")
        if mid:
            out[mid] = item
    return out


def _module_catalog_from_contract(contract, arch_modules=None):
    arch_modules = arch_modules or {}
    out = {}
    if not isinstance(contract, dict):
        return out
    for item in contract.get("modules") or []:
        mid = item.get("module_id")
        if not mid:
            continue
        arch_item = arch_modules.get(mid) or {}
        out[mid] = {
            "module_id": mid,
            "module_name": item.get("module_name") or item.get("name") or arch_item.get("module_name") or "",
            "module_action": item.get("module_action") or "",
            "module_type": item.get("module_type") or item.get("type") or arch_item.get("module_type") or "",
            "layer": item.get("layer") or "",
            "parent_module": item.get("parent_module") or "",
            "responsibility": item.get("responsibility") or "",
            "source_path": item.get("source_path") or "",
            "arch_anchor": arch_item.get("arch_anchor") or "",
            "arch_anchor_line": arch_item.get("arch_anchor_line") or 0,
            "assembly_hint": arch_item.get("assembly_hint") or {},
            "primary_swrs": item.get("primary_swrs") or [],
            "dependency_refs": item.get("dependency_refs") or [],
            "derived_from": item.get("derived_from") or item.get("primary_swrs") or [],
            "quality_decisions": item.get("quality_decisions") or {},
        }
    return out


def _swr_ownership_from_mapping(mapping):
    out = {}
    for swr_id, item in (mapping.get("modules") or {}).items():
        out[swr_id] = {
            "title": item.get("title") or "",
            "primary_module": item.get("primary"),
            "secondary_modules": item.get("secondary") or [],
            "skipped": bool(item.get("skipped")),
            "derived_from": item.get("derived_from") or swr_id,
            "impl_status": item.get("impl_status") or "",
        }
    return out


def _swr_impl_for_module(registry, module_id):
    """从 registry.swr_ownership 提取该模块 primary SWR 的 impl_status 映射。

    供 _build_params_from_registry 写入 params.json 的 swr_impl，使下游 plan-worker
    能感知每条 SWR 的实现状态（existing 复用候选 / partial+new 待编码）。
    """
    out = {}
    for swr_id, owner in (registry.get("swr_ownership") or {}).items():
        if owner.get("primary_module") == module_id:
            out[swr_id] = owner.get("impl_status", "")
    return out


def _split_module_names(raw):
    return [x for x in re.findall(r'\b[A-Za-z_][A-Za-z0-9_]*\b', raw or "")
            if not re.match(r'MOD|APP|FUNC|REG|CREATE', x)]


def parse_assembly_sequence_flexible(arch_text):
    assembly = parse_assembly_sequence(arch_text)
    if assembly.get("app_main", {}).get("order") or assembly.get("fw_main", {}).get("order"):
        return assembly

    out = {
        "app_main": {"file": "", "function": "", "order": []},
        "fw_main": {"file": "", "function": "", "order": []},
    }
    func_match = re.search(
        r'FUNC\s+装配序列\s*[（(]([^）)]+)[）)]\s*[:：]\s*\n(.+?)(?=APP\s+装配序列|^#{1,6}\s|\Z)',
        arch_text, re.DOTALL | re.MULTILINE)
    app_match = re.search(
        r'APP\s+装配序列\s*[（(]([^）)]+)[）)]\s*[:：]\s*\n(.+?)(?=FUNC\s+装配序列|^#{1,6}\s|\Z)',
        arch_text, re.DOTALL | re.MULTILINE)

    def fill(match, key):
        if not match:
            return
        loc = match.group(1).strip()
        if '::' in loc:
            file_path, func = loc.split('::', 1)
            out[key]["file"] = file_path.strip()
            out[key]["function"] = func.strip()
        seq = match.group(2)
        ordered = [m.group(1) for m in re.finditer(r'#\d+\s+([A-Za-z_][A-Za-z0-9_]*)', seq)]
        out[key]["order"] = ordered or _split_module_names(seq)

    fill(func_match, "fw_main")
    fill(app_match, "app_main")
    return out


def _parse_if_mod_details(if_dir):
    details = {}
    root = Path(if_dir)
    if not root.exists():
        return details
    for path in _collect_if_mod_files(root):
        text = path.read_text(encoding='utf-8', errors='replace')
        module_id = _module_from_if_mod(path, text)
        if not module_id:
            continue
        header_match = re.search(r'\*\*头文件[：:]\*\*\s*`?([^`\n]+?)`?\s*$', text, re.MULTILINE)
        header_path = header_match.group(1).strip() if header_match else ""
        prototypes = {}
        for proto in re.finditer(
            r'```c\s*\n\s*([^;\n]+?\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]+?\);)\s*\n```',
            text, re.DOTALL):
            prototypes[proto.group(2)] = " ".join(proto.group(1).split())
        api_rows = _parse_api_table_rows(text, str(path).replace('\\', '/'), module_id)
        for row in api_rows:
            fn = row["function"]
            details.setdefault(module_id, {})[fn] = {
                "api_id": row["api_id"],
                "function": fn,
                "header_path": header_path,
                "signature": prototypes.get(fn, ""),
                "source": row["source"],
                "line": row["line"],
            }
    return details


def _api_quality(function, signature, dependency_callers):
    name_status = "placeholder_like" if re.search(r'_api(?:_\d+)?$', function or "") else "stable"
    signature_status = "generic_request_status" if re.search(r'const\s+void\s*\*\s*request', signature or "") else "specific"
    call_permission = "allowed"
    if name_status == "placeholder_like" or signature_status == "generic_request_status":
        call_permission = "needs_review" if dependency_callers else "provider_only"
    return {
        "name_status": name_status,
        "signature_status": signature_status,
        "call_permission": call_permission,
    }


def _build_interface_contract(if_index, if_dir, dependencies, app_src_dir=None):
    details = _parse_if_mod_details(if_dir)
    index_rows, _ = _load_all_api_rows(if_index, None)
    symbol_headers = _build_symbol_header_index(app_src_dir)
    callers_by_provider = {}
    for dep in dependencies:
        caller = dep.get("caller_module") or dep.get("caller") or ""
        callee = dep.get("callee_module") or dep.get("callee") or ""
        if caller and callee:
            callers_by_provider.setdefault(callee, set()).add(caller)

    out = {}
    for row in index_rows:
        mid = row.get("module_id")
        if not mid:
            continue
        fn = row.get("function") or ""
        detail = (details.get(mid) or {}).get(fn, {})
        signature = detail.get("signature") or ""
        callers = sorted(callers_by_provider.get(mid, set()))
        # header_path 实测回填：函数符号在 app_src 有声明 → 取真实声明头(verified)；
        # 否则回退 IF-MOD 模块主 IF 头(planned，多为 new 模块未生成 API)。
        if fn and fn in symbol_headers:
            header_path = symbol_headers[fn]
            header_source = "verified"
        else:
            header_path = detail.get("header_path") or ""
            header_source = "planned"
        out.setdefault(mid, []).append({
            "api_id": row.get("api_id"),
            "provider_module": mid,
            "function": fn,
            "interface_action": row.get("interface_action") or "",
            "signature": signature,
            "header_path": header_path,
            "header_path_source": header_source,
            "callers": callers,
            "derived_from": [],
            "quality": _api_quality(fn, signature, callers),
        })

    # retain 模块 caller 回填：SW-ARCH 依赖表已声明 caller→callee，
    # 但 callee 为 retain 模块时 IF-INDEX 无 API 行，导致 caller 信息被丢弃。
    # 此处将 retain 模块作为授权占位条目加入，call_permission=allowed，
    # 具体 API 签名由 probe_interfaces 在 W4 阶段填充。
    for callee, caller_set in callers_by_provider.items():
        if callee in out:
            continue
        out.setdefault(callee, []).append({
            "api_id": "",
            "provider_module": callee,
            "function": "",
            "interface_action": "retain",
            "signature": "",
            "header_path": "",
            "header_path_source": "planned",
            "callers": sorted(caller_set),
            "derived_from": ["sw-arch-dependency-table"],
            "quality": {"name_status": "stable", "signature_status": "specific", "call_permission": "allowed"},
        })
    return out


def _interface_contract_validation(interface_contract):
    """校验 interface_contract：非 retain provider 条目 function 必填；
    统计 header_path_source 语义覆盖（verified/planned）。

    返回 (errors, semantic)。errors 非空表示存在必填字段缺失（阻断 registry 写）；
    semantic 为信息性统计，供人工核对 planned（多见于 new 模块未生成 API）。
    """
    errors = []
    verified = planned = 0
    planned_functions = []
    for mid, entries in (interface_contract or {}).items():
        for e in entries:
            if e.get("header_path_source", "planned") == "verified":
                verified += 1
            else:
                planned += 1
                if e.get("function"):
                    planned_functions.append(f"{mid}/{e['function']}")
            if not e.get("function") and e.get("interface_action") != "retain":
                errors.append({
                    "type": "interface_contract_empty_function",
                    "message": f"{mid}: interface_action={e.get('interface_action') or '空'} 的 provider 条目 function 为空",
                })
    semantic = {"verified": verified, "planned": planned,
                "planned_functions": planned_functions[:20]}
    return errors, semantic


def _shared_type_contract_from_markdown(path):
    if not path or not Path(path).exists():
        return []
    text = Path(path).read_text(encoding='utf-8', errors='replace')
    out = []
    for line in text.splitlines():
        if not line.strip().startswith('|') or '|' not in line:
            continue
        cells = [c.strip().strip('`') for c in line.strip().strip('|').split('|')]
        if len(cells) >= 3 and cells[0] and cells[0] not in ('类型名', '名称'):
            if re.search(r'\b(enum|struct|typedef||)\b', line):
                out.append({
                    "name": cells[0],
                    "definition": cells[1] if len(cells) > 1 else "",
                    "defined_in": cells[2] if len(cells) > 2 else "",
                    "raw": line.strip(),
                })
    return out


def _shared_type_contract_from_classify(classify_path):
    """从 sw-shared-types-classify.json（结构化单源）构建 shared_type_contract。

    优先于 _shared_type_contract_from_markdown：classify JSON 是 shared-types-classify
    的原生输出（含 name/kind/definition_status/definition_at/ref_modules 等），直接消费
    避免对 sw-shared-types.md 做 token 正则再解析（旧正则对 `xxx_t` 类无词边界，命中 0 行
    导致契约断供）。条目结构由 assemble_plan 透传 + plan_io 键存在性检查消费，字段扩展安全。

    Returns:
        list[dict]；classify 不存在/坏则返回 []（由调用侧决定是否回退 md）。
    """
    if not classify_path or not Path(classify_path).exists():
        return []
    classify = _read_json_file(classify_path)
    if not isinstance(classify, dict):
        return []
    out = []
    for section in ("new_definitions", "existing_shared_types"):
        for item in classify.get(section, []) or []:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            entry = {
                "name": item.get("name"),
                "kind": item.get("kind") or "",
                "definition_status": item.get("definition_status") or (
                    "existing" if section == "existing_shared_types" else "new"),
                "defined_in": item.get("definition_at") or "",
                "ref_modules": item.get("ref_modules") or [],
                "origin": item.get("origin") or "",
            }
            # DSC 数据块 / message payload 的可选字段，按存在透传（DSC block 有
            # type_name/publisher/subscriber；message_payload 有 message_id；new 有 suggested_header）
            for opt in ("type_name", "publisher_modules", "subscriber_modules",
                        "suggested_header", "description", "message_id", "derived_from"):
                val = item.get(opt)
                if val:
                    entry[opt] = val
            out.append(entry)
    return out


def _registry_validation(contract, mapping):
    errors = []
    contract_ids = {m.get("module_id") for m in (contract.get("modules") or []) if m.get("module_id")}
    mapping_ids = set((mapping.get("module_catalog") or {}).keys())
    if contract_ids != mapping_ids:
        errors.append({
            "type": "module_set_mismatch",
            "message": "contract.modules 与 mapping.module_catalog 模块集合不一致",
            "missing_in_mapping": sorted(contract_ids - mapping_ids),
            "extra_in_mapping": sorted(mapping_ids - contract_ids),
        })
    if not (contract.get("freeze") or {}).get("confirmed"):
        errors.append({"type": "contract_not_confirmed", "message": "sw-arch-if-contract.freeze.confirmed 必须为 true"})
    return {
        "status": "pass" if not errors else "fail",
        "errors": errors,
    }


UI_BUSINESS_CONTRACT_SCHEMA = "yxspec.ui-business-contract/v1"
_UI_ENDPOINT_KINDS = {"hmi_message", "ipc_publish", "ipc_subscribe", "public_api", "internal_state"}
_UI_ENDPOINT_STATUSES = {"existing_retain", "implementation_only", "unresolved", "designed_new", "pending_source"}
_UI_BINDING_KINDS = {"command_feedback", "state_only", "local"}
_UI_BINDING_ENDPOINT_FIELDS = (
    "request_endpoint", "command_endpoint", "feedback_endpoint",
    "display_endpoint", "state_endpoint",
)


def _ui_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _ui_relpath(path, workspace_root):
    try:
        return Path(os.path.relpath(str(path), str(workspace_root))).as_posix()
    except ValueError:
        return Path(path).as_posix()


def _ui_source_path(rel_path, source_root, workspace_root):
    raw = re.sub(r":\d[\d,\-]*\s*$", "", str(rel_path or "")).strip()
    if not raw:
        return None
    candidate = Path(raw)
    if candidate.is_absolute():
        return candidate
    posix = candidate.as_posix()
    root = str(source_root or "").strip("/")
    base = Path(workspace_root)
    if root and (posix == root or posix.startswith(root + "/")):
        return base / posix
    return base / root / posix if root else base / posix


def _ui_module_refs(endpoint):
    out = set()
    for side in ("provider", "consumer"):
        obj = endpoint.get(side) or {}
        if isinstance(obj, dict):
            if obj.get("module_id"):
                out.add(obj["module_id"])
            for key in ("co_provider_module_id", "co_consumer_module_id"):
                if obj.get(key):
                    out.add(obj[key])
    for key in ("co_provider_module_id", "co_consumer_module_id"):
        if endpoint.get(key):
            out.add(endpoint[key])
    return out


def _ui_binding_module_refs(binding, endpoint_by_id):
    out = set()
    for field in _UI_BINDING_ENDPOINT_FIELDS:
        ep = endpoint_by_id.get(binding.get(field))
        if ep:
            out.update(_ui_module_refs(ep))
    return out


def _ui_validate_contract(contract, module_ids, if_index_text, workspace_root,
                          public_api_counts=None, contract_path=None):
    """校验 UI 业务契约并计算模块消费资格。

    只登记非 public 消息/IPC 回调语义；public API 白名单计数由 IF-INDEX 动作行独立对账，
    UI 端点不得出现 api_id 或进入 IF-INDEX 动作表。
    """
    errors = []
    source_root = contract.get("source_root") or ""
    contract_modules = [m for m in (contract.get("modules") or []) if isinstance(m, dict)]
    contract_module_ids = {m.get("module_id") for m in contract_modules if m.get("module_id")}
    endpoints = [e for e in (contract.get("endpoints") or []) if isinstance(e, dict)]
    bindings = [b for b in (contract.get("bindings") or []) if isinstance(b, dict)]
    endpoint_by_id = {}
    binding_by_id = {}
    endpoint_modules = {}
    text_cache = {}

    def _err(etype, message, modules=None, endpoint=None, binding=None):
        item = {"type": etype, "message": message}
        if modules:
            item["modules"] = sorted(set(modules))
        if endpoint:
            item["endpoint"] = endpoint
        if binding:
            item["binding"] = binding
        errors.append(item)

    def _read(path):
        key = str(path)
        if key not in text_cache:
            try:
                text_cache[key] = Path(path).read_text(encoding="utf-8", errors="replace")
            except OSError:
                text_cache[key] = None
        return text_cache[key]

    def _check_tokens(path, tokens, modules, etype, endpoint_id, label):
        text = _read(path)
        if text is None:
            _err("ui_endpoint_source_missing", f"{endpoint_id}: {label} 文件不存在 {path}",
                 modules=modules, endpoint=endpoint_id)
            return False
        missing = [t for t in tokens if t and t not in text]
        if missing:
            _err(etype, f"{endpoint_id}: {label} 中缺少符号 {missing}",
                 modules=modules, endpoint=endpoint_id)
            return False
        return True

    # 契约身份与模块集合
    if not source_root:
        _err("ui_contract_source_root_missing", "source_root 缺失", modules=contract_module_ids or module_ids)
    if not endpoints:
        _err("ui_contract_endpoints_empty", "endpoints 为空", modules=contract_module_ids or module_ids)
    if not bindings:
        _err("ui_contract_bindings_empty", "bindings 为空", modules=contract_module_ids or module_ids)
    for mid in sorted(contract_module_ids):
        if mid not in module_ids:
            _err("ui_contract_module_unknown", f"契约模块 {mid} 不在 registry.module_catalog",
                 modules=[mid])
    for module in contract_modules:
        mid = module.get("module_id")
        if mid and mid in module_ids and module.get("public_api_impact") not in (None, "none"):
            _err("ui_contract_public_api_impact", f"{mid} 声明 public_api_impact={module.get('public_api_impact')}；"
                 "UI 业务契约不得增加 public API", modules=[mid])

    scope = contract.get("scope") or {}
    if scope.get("public_api_impact") not in (None, "none"):
        _err("ui_contract_public_api_scope", "scope.public_api_impact 必须为 none",
             modules=contract_module_ids or module_ids)
    public_api_counts = public_api_counts or {}
    if_index_rows = public_api_counts.get("if_index_action_rows")
    allowed_apis = public_api_counts.get("allowed_apis")
    if if_index_rows is not None and allowed_apis is not None and if_index_rows != allowed_apis:
        _err("ui_public_api_count_mismatch",
             f"public API 白名单 {allowed_apis} != IF-INDEX 动作行 {if_index_rows}；"
             "内部消息不得进入 public API 计数",
             modules=contract_module_ids or module_ids)
    declared_changed = scope.get("changed_interface_count")
    match = re.search(r"本次变更接口数\s*\|\s*(\d+)", if_index_text or "")
    if match and declared_changed is not None and int(declared_changed) != int(match.group(1)):
        _err("ui_public_api_count_mismatch",
             f"契约 changed_interface_count={declared_changed} != IF-INDEX {match.group(1)}",
             modules=contract_module_ids or module_ids)

    # 端点身份、来源与 public API 边界
    for idx, ep in enumerate(endpoints):
        eid = ep.get("id") or f"<endpoint#{idx}>"
        if not ep.get("id"):
            _err("ui_endpoint_id_missing", f"endpoints[{idx}] 缺 id", modules=contract_module_ids or module_ids)
        elif eid in endpoint_by_id:
            _err("ui_endpoint_id_duplicate", f"端点 id 重复: {eid}",
                 modules=_ui_module_refs(ep), endpoint=eid)
        endpoint_by_id[eid] = ep
        kind = ep.get("kind")
        status = ep.get("status")
        mods = _ui_module_refs(ep)
        if kind not in _UI_ENDPOINT_KINDS:
            _err("ui_endpoint_kind_invalid", f"{eid}: kind={kind} 不受支持",
                 modules=mods, endpoint=eid)
        if status not in _UI_ENDPOINT_STATUSES:
            _err("ui_endpoint_status_invalid", f"{eid}: status={status} 不受支持",
                 modules=mods, endpoint=eid)
        for mid in sorted(mods):
            if mid not in module_ids:
                _err("ui_endpoint_module_unknown", f"{eid}: 模块 {mid} 不在 registry.module_catalog",
                     modules=[mid], endpoint=eid)
        if ep.get("api_id") and kind != "public_api":
            _err("ui_endpoint_api_id_forbidden", f"{eid}: 非 public_api 端点不得声明 api_id",
                 modules=mods, endpoint=eid)
        api_id = ep.get("api_id")
        if api_id and re.search(rf"\b{re.escape(str(api_id))}\b", if_index_text or "") is None:
            _err("ui_endpoint_api_id_unresolved", f"{eid}: api_id {api_id} 不在 IF-INDEX",
                 modules=mods, endpoint=eid)
        pending = status in ("designed_new", "pending_source")
        if kind == "hmi_message":
            msg = ep.get("message") or {}
            if not msg:
                _err("ui_endpoint_message_missing", f"{eid}: 缺 message 定义",
                     modules=mods, endpoint=eid)
                continue
            defined_in = msg.get("defined_in")
            path = _ui_source_path(defined_in, source_root, workspace_root)
            if not defined_in or path is None or not Path(path).is_file():
                if not pending:
                    _err("ui_endpoint_source_missing", f"{eid}: message.defined_in 不存在 {defined_in}",
                         modules=mods, endpoint=eid)
                continue
            tokens = []
            name_constant = str(msg.get("name_constant") or "").split("::")[-1]
            payload_type = str(msg.get("payload_type") or "").split("::")[-1]
            tokens.append(name_constant)
            tokens.append(payload_type)
            if msg.get("payload_field"):
                tokens.append(msg["payload_field"])
            tokens.extend([str(a) for a in (msg.get("accessors") or []) if a])
            _check_tokens(path, tokens, mods, "ui_endpoint_source_token_missing", eid, "message")
        elif kind in ("ipc_publish", "ipc_subscribe"):
            iface = ep.get("interface") or {}
            name = str(iface.get("name") or "").split("::")[-1]
            defined_in = iface.get("defined_in")
            path = _ui_source_path(defined_in, source_root, workspace_root)
            if not name or not defined_in or path is None or not Path(path).is_file():
                if not pending:
                    _err("ui_endpoint_interface_missing", f"{eid}: interface 定义或头文件缺失",
                         modules=mods, endpoint=eid)
                continue
            _check_tokens(path, [name], mods, "ui_endpoint_interface_token_missing", eid, "interface")
            for key in ("registration", "subscription"):
                ref = iface.get(key)
                if ref:
                    ref_path = _ui_source_path(ref, source_root, workspace_root)
                    if ref_path is None or not Path(ref_path).is_file():
                        if not pending:
                            _err("ui_endpoint_registration_missing",
                                 f"{eid}: interface.{key} 文件不存在 {ref}",
                                 modules=mods, endpoint=eid)
            handler = iface.get("handler")
            handler_path = _ui_source_path(iface.get("handler_defined_in"), source_root, workspace_root)
            if handler and handler_path and Path(handler_path).is_file():
                _check_tokens(handler_path, [handler], mods,
                              "ui_endpoint_handler_missing", eid, "handler")
            elif handler and not pending:
                _err("ui_endpoint_handler_missing", f"{eid}: handler 定义位置不存在",
                     modules=mods, endpoint=eid)

    # 绑定引用与请求/反馈闭环
    for idx, binding in enumerate(bindings):
        bid = binding.get("id") or f"<binding#{idx}>"
        if not binding.get("id"):
            _err("ui_binding_id_missing", f"bindings[{idx}] 缺 id",
                 modules=contract_module_ids or module_ids)
        elif bid in binding_by_id:
            _err("ui_binding_id_duplicate", f"绑定 id 重复: {bid}",
                 modules=_ui_binding_module_refs(binding, endpoint_by_id), binding=bid)
        binding_by_id[bid] = binding
        kind = binding.get("kind")
        binding_mods = _ui_binding_module_refs(binding, endpoint_by_id)
        if kind not in _UI_BINDING_KINDS:
            _err("ui_binding_kind_invalid", f"{bid}: kind={kind} 不受支持",
                 modules=binding_mods or contract_module_ids or module_ids, binding=bid)
        for field in _UI_BINDING_ENDPOINT_FIELDS:
            ref = binding.get(field)
            if ref and ref not in endpoint_by_id:
                _err("ui_binding_endpoint_unresolved", f"{bid}: {field}={ref} 无法解析",
                     modules=binding_mods or contract_module_ids or module_ids, binding=bid)
        if kind == "command_feedback":
            for required in ("request_endpoint", "command_endpoint", "feedback_endpoint",
                             "display_endpoint"):
                if not binding.get(required):
                    _err("ui_binding_chain_incomplete", f"{bid}: command_feedback 缺 {required}",
                         modules=binding_mods or contract_module_ids or module_ids, binding=bid)
            fb = endpoint_by_id.get(binding.get("feedback_endpoint"))
            if not fb:
                _err("ui_binding_missing_feedback", f"{bid}: 反馈端点不存在或未声明",
                     modules=binding_mods or contract_module_ids or module_ids, binding=bid)
            else:
                cs = fb.get("confirmation_semantics") or {}
                if cs.get("is_confirmation_source") is not True:
                    _err("ui_binding_feedback_not_confirmation",
                         f"{bid}: 反馈端点 {fb.get('id')} 未声明 is_confirmation_source=true",
                         modules=_ui_module_refs(fb) | binding_mods, binding=bid)
        for field in _UI_BINDING_ENDPOINT_FIELDS:
            ref = binding.get(field)
            ep = endpoint_by_id.get(ref)
            if ep and ep.get("status") in ("unresolved", "implementation_only"):
                _err("ui_binding_endpoint_not_bindable",
                     f"{bid}: {field}={ref} 状态为 {ep.get('status')}，不能进入验收绑定",
                     modules=_ui_module_refs(ep) | binding_mods, binding=bid)

    # 契约文档回链
    contract_filename = Path(contract_path).name if contract_path else ""
    owner_if_mod = contract.get("owner_if_mod")
    index_document = contract.get("index_document")
    for doc_key, doc_path in (("owner_if_mod", owner_if_mod), ("index_document", index_document)):
        path = _ui_source_path(doc_path, "", workspace_root)
        if not doc_path or path is None or not Path(path).is_file():
            _err(f"ui_contract_{doc_key}_missing", f"{doc_key} 不存在: {doc_path}",
                 modules=contract_module_ids or module_ids)
            continue
        if contract_filename and contract_filename not in (_read(path) or ""):
            _err(f"ui_contract_{doc_key}_backlink_missing",
                 f"{doc_key} 未引用 {contract_filename}",
                 modules=contract_module_ids or module_ids)

    # 模块消费资格
    blocked = {}
    for err in errors:
        targets = err.get("modules") or sorted(contract_module_ids) or sorted(module_ids)
        for mid in targets:
            blocked.setdefault(mid, []).append(f"{err['type']}: {err['message']}")
    eligibility = {}
    for module in contract_modules:
        mid = module.get("module_id")
        if not mid:
            continue
        mod_endpoints = sorted(eid for eid, ep in endpoint_by_id.items()
                               if mid in _ui_module_refs(ep))
        mod_bindings = sorted(bid for bid, b in binding_by_id.items()
                              if mid in _ui_binding_module_refs(b, endpoint_by_id))
        pending_eps = sorted(eid for eid in mod_endpoints
                             if (endpoint_by_id[eid].get("status") in ("designed_new", "pending_source")))
        reasons = blocked.get(mid, [])
        eligibility[mid] = {
            "status": "blocked" if reasons else "eligible",
            "role": module.get("role") or "",
            "public_api_impact": module.get("public_api_impact") or "none",
            "bindings": mod_bindings,
            "endpoints": mod_endpoints,
            "pending_source_endpoints": pending_eps,
            "block_reasons": reasons,
        }
    all_blocked = bool(eligibility) and all(v["status"] == "blocked" for v in eligibility.values())
    status = "pass" if not errors else "fail"
    semantic = {
        "contract_modules": len(contract_module_ids),
        "endpoints": len(endpoints),
        "bindings": len(bindings),
        "endpoint_status": {
            s: sorted(e.get("id") for e in endpoints if e.get("status") == s)
            for s in sorted({e.get("status") for e in endpoints if e.get("status")})
        },
        "pending_source_endpoints": sorted(
            e.get("id") for e in endpoints
            if e.get("status") in ("designed_new", "pending_source")),
        "public_api_whitelist": allowed_apis,
        "if_index_action_rows": if_index_rows,
        "contract_changed_interface_count": declared_changed,
    }
    return {
        "status": status,
        "errors": errors,
        "semantic": semantic,
        "module_eligibility": eligibility,
        "module_eligibility_status": ("blocked" if all_blocked else
                                      ("partial" if any(v["status"] == "blocked"
                                                        for v in eligibility.values())
                                       else "eligible")),
    }


def _ui_contract_ref(contract_path, contract, ui_result, workspace_root):
    path = Path(contract_path)
    return {
        "path": _ui_relpath(path, workspace_root),
        "schema": contract.get("schema") or "",
        "sha256": _ui_sha256(path),
        "spec_id": contract.get("spec_id") or "",
        "status": contract.get("status") or "",
        "frozen": (contract.get("status") in ("frozen", "approved")),
        "source_root": contract.get("source_root") or "",
        "owner_if_mod": contract.get("owner_if_mod") or "",
        "validation_status": ui_result.get("status") or "fail",
        "module_eligibility_status": ui_result.get("module_eligibility_status") or "blocked",
        "checked_at": _now(),
        "endpoint_count": len(contract.get("endpoints") or []),
        "binding_count": len(contract.get("bindings") or []),
    }


def _count_if_index_action_rows(if_index_text):
    return len(re.findall(
        r"^\|\s*\S+\s*\|\s*(?:[A-Z]+-)?MOD-\d+\s*\|\s*(retain|evolve|new)\s*\|",
        if_index_text or "", re.M))


def cmd_contract_registry_build(args):
    arch_path = Path(args.sw_arch)
    mapping_path = Path(args.mapping)
    contract_path = Path(args.arch_if_contract)
    if_index_path = Path(args.if_index)
    if_dir = Path(args.if_dir)
    out_path = Path(args.out)
    for pth, label in ((arch_path, "SW-ARCH"), (mapping_path, "mapping"),
                       (contract_path, "arch-if-contract"), (if_index_path, "IF-INDEX")):
        if not pth.exists():
            print(json.dumps({"ok": False, "error": f"{label} not found: {pth}"}, ensure_ascii=False))
            return ExitCode.FILE_NOT_FOUND
    if not if_dir.exists():
        print(json.dumps({"ok": False, "error": f"IF dir not found: {if_dir}"}, ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND

    try:
        arch_text = arch_path.read_text(encoding='utf-8')
        mapping = _load_mapping(mapping_path)
        contract = _read_json_file(contract_path) or {}
    except (FileNotFoundError, ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        print(json.dumps({"ok": False, "error": f"contract_registry_build load error: {exc}"},
                         ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND
    validation = _registry_validation(contract or {}, mapping)
    arch_modules = _arch_modules_index(args.arch_modules_json)

    workspace_root = Path(getattr(args, "workspace_root", ".") or ".").resolve()
    ui_contract_path = getattr(args, "ui_business_contract", None)
    ui_contract = None
    if ui_contract_path:
        ui_path = Path(ui_contract_path)
        if not ui_path.is_file():
            print(json.dumps({"ok": False, "error": f"UI business contract not found: {ui_path}"},
                             ensure_ascii=False))
            return ExitCode.FILE_NOT_FOUND
        ui_contract = _read_json_file(ui_path)
        if not isinstance(ui_contract, dict):
            print(json.dumps({"ok": False, "error": f"UI business contract JSON invalid: {ui_path}"},
                             ensure_ascii=False))
            return ExitCode.INVALID_ARGS
        if ui_contract.get("schema") != UI_BUSINESS_CONTRACT_SCHEMA:
            print(json.dumps({"ok": False, "error": f"UI business contract schema must be "
                                                     f"{UI_BUSINESS_CONTRACT_SCHEMA}"},
                             ensure_ascii=False))
            return ExitCode.INVALID_ARGS

    # shared_type_contract 单源选择：优先 classify JSON（结构化单源，避免 md 再解析正则断供），
    # 未提供或读取失败时回退 sw-shared-types.md 解析（兼容存量调用）。
    classify_arg = getattr(args, "shared_types_classify", None)
    shared_type_contract = _shared_type_contract_from_classify(classify_arg) \
        if classify_arg else []
    shared_type_source = "classify" if shared_type_contract else ("md" if args.shared_types else "none")
    if not shared_type_contract:
        shared_type_contract = _shared_type_contract_from_markdown(args.shared_types)

    deps = (contract.get("cross_module_contract") or {}).get("dependencies") or []
    interface_contract = _build_interface_contract(
        str(if_index_path), str(if_dir), deps,
        app_src_dir=args.app_src_dir,
    )
    # interface_contract 语义校验：header_path_source 覆盖统计 + 非 retain provider 必填
    ic_errors, semantic = _interface_contract_validation(interface_contract)
    validation["errors"].extend(ic_errors)
    validation["semantic"] = semantic
    validation["status"] = "pass" if not validation["errors"] else "fail"

    # module_catalog：以 contract 为骨架，合并 mapping.json 的 quality_decisions（SSOT）。
    # sw-arch-if-contract.json 不承载 quality_decisions（它在 swe-arch 任务 7.3 写入 mapping），
    # registry 作为消费方契约（coding-plan params.quality_decisions 读 registry.module_catalog）
    # 必须在此合并，否则 mapping→contract→registry→coding-plan 管道断在 contract→registry 跳（R3）。
    module_catalog = _module_catalog_from_contract(contract or {}, arch_modules)
    map_cat = mapping.get("module_catalog") or {} if isinstance(mapping, dict) else {}
    # SWR→模块 归属索引（mapping.modules[*].primary_module 反查），供下面 primary_swrs 兜底；
    # 与 registry["swr_ownership"] 同源，故只算一次后复用。
    swr_ownership = _swr_ownership_from_mapping(
        mapping if isinstance(mapping, dict) else {})
    _swrs_by_module = {}
    for _sid, _o in swr_ownership.items():
        _pm = _o.get("primary_module")
        if _pm:
            _swrs_by_module.setdefault(_pm, []).append(_sid)
    _qd_merged = 0
    for mid, entry in module_catalog.items():
        map_entry = map_cat.get(mid) or {}
        if not entry.get("quality_decisions") and map_entry.get("quality_decisions"):
            entry["quality_decisions"] = map_entry["quality_decisions"]
            _qd_merged += 1
        # responsibility 兜底：contract 无则取 mapping.duty（new 模块职责经此流入 coding-plan 上下文）
        if not entry.get("responsibility") and map_entry.get("duty"):
            entry["responsibility"] = map_entry["duty"]
        # primary_swrs 兜底：contract 不承载 primary_swrs（SWR→模块映射住在 mapping.modules[*].primary），
        # 不从 mapping 反查回填的话，下游 params 的 primary_swrs 恒空 →
        # plan-dispatch assemble-plan 的 swr_coverage 门 skipped(plan_swrs_empty) 且 module 身份丢失。
        if not entry.get("primary_swrs"):
            _swrs = sorted(_swrs_by_module.get(mid) or [])
            if _swrs:
                entry["primary_swrs"] = _swrs

    ui_result = None
    ui_ref = None
    if ui_contract is not None:
        idx_text = if_index_path.read_text(encoding="utf-8", errors="replace")
        allowed_count = 0
        for entries in interface_contract.values():
            for entry in entries:
                if entry.get("function") and (entry.get("quality") or {}).get("call_permission") == "allowed":
                    allowed_count += 1
        ui_result = _ui_validate_contract(
            ui_contract, set(module_catalog), idx_text, workspace_root,
            public_api_counts={
                "if_index_action_rows": _count_if_index_action_rows(idx_text),
                "allowed_apis": allowed_count,
            },
            contract_path=str(Path(ui_contract_path)),
        )
        ui_ref = _ui_contract_ref(str(Path(ui_contract_path)), ui_contract, ui_result, workspace_root)
        for mid, eligibility in ui_result["module_eligibility"].items():
            if mid in module_catalog:
                module_catalog[mid]["ui_consumption_eligibility"] = eligibility
        validation["ui_business_contract"] = {
            "status": ui_result["status"],
            "contract": ui_ref["path"],
            "errors": ui_result["errors"],
            "semantic": ui_result["semantic"],
            "module_eligibility_status": ui_result["module_eligibility_status"],
        }
    else:
        validation["ui_business_contract"] = {
            "status": "not_configured",
            "contract": None,
            "errors": [],
            "semantic": {},
            "module_eligibility_status": "not_configured",
        }

    registry = {
        "schema": "yxspec.sw-contract-registry/v1",
        "spec_id": args.spec_id,
        "generated_at": _now(),
        "source_stage": ["swe-arch", "swe-arch-if"],
        "sources": {
            "sw_arch": str(arch_path),
            "mapping": str(mapping_path),
            "arch_if_contract": str(contract_path),
            "if_index": str(if_index_path),
            "if_dir": str(if_dir),
            "shared_types": args.shared_types or "",
            "shared_types_classify": getattr(args, "shared_types_classify", "") or "",
            "shared_type_source": shared_type_source,
            "ui_business_contract": str(ui_contract_path or ""),
        },
        "ui_business_contract_ref": ui_ref,
        "validation": validation,
        "module_catalog": module_catalog,
        "swr_ownership": swr_ownership,
        "assembly_contract": parse_assembly_sequence_flexible(arch_text),
        "dependency_contract": deps,
        "dsc_contract": _parse_dsc_contract_from_arch(arch_text),
        "msgbus_contract": _parse_message_bus_from_arch(arch_text),
        "interface_contract": interface_contract,
        "shared_type_contract": shared_type_contract,
        "known_overrides": contract.get("known_overrides") or [],
    }

    payload = {
        "ok": validation["status"] == "pass",
        "validation": validation,
        "ui_validation_status": (ui_result or {}).get("status") or "not_configured",
        "out": str(out_path),
    }
    if validation["status"] != "pass":
        print(json.dumps(payload, ensure_ascii=False, indent=2 if args.pretty else None))
        return ExitCode.INVALID_ARGS
    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, json.dumps(registry, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(payload, ensure_ascii=False, indent=2 if args.pretty else None))
    return ExitCode.SUCCESS


def _find_ifmod_file(swif_dir, module_id):
    """在 swif_dir 中按模块号大小写不敏感查找 IF-MOD 文件（兼容两种命名约定）。

    命名约定与 freeze_interfaces.py run() 的兜底查找双源同步：
      旧/数字:  sw-if-{spec}-if-mod-{num}.md        (if-mod-004.md)
      新/kebab: sw-if-{spec}-if-mod-mod-{num}.md     (if-mod-mod-004.md)
    命中返回 Path，否则 None。
    ISSUE-13：`<nnn>` 语义统一为模块编号三位数字（规范名 = if-mod-004.md）；
    双 mod 段名命中时打印 ⚠ 告警（兼容历史文件不阻断，新产物须规范命名）。
    """
    sd = Path(swif_dir)
    if not sd.is_dir():
        return None
    num = re.sub(r'\D', '', module_id or '')
    if not num:
        return None
    pat = re.compile(rf'(?i)sw-if-.*-if-mod-?(?:mod-)?0*{int(num)}\.md$')
    for cand in sorted(sd.iterdir()):
        if cand.is_file() and pat.search(cand.name):
            if re.search(r'-if-mod-mod-\d', cand.name, re.IGNORECASE):
                print(f"⚠ IF-MOD-NAME-IRREGULAR: {cand.name}（双 mod 段历史命名；"
                      f"规范名 = sw-if-<spec>-if-mod-<nnn>.md，nnn=三位模块编号，"
                      f"请 git mv 规范化后重建 INDEX/registry）", file=sys.stderr)
            return cand
    return None


def cmd_registry_consistency_check(args):
    """校验 sw-contract-registry 与派生缓存 .arch_modules.json 的模块集合一致性。

    module_set 不一致 → status=fail 阻断（退出码 5）。
    baseline_action 不一致 → warning（不阻断，常源于 SW-ARCH 渲染与冻结 mapping 的口径差异）。
    .arch_modules.json 缺失 → 跳过（不阻断）。
    """
    registry = _read_json_file(args.registry)
    if not registry:
        print(json.dumps(
            {"status": "fail", "error": f"registry not readable: {args.registry}"},
            ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND

    catalog = registry.get("module_catalog") or {}
    if isinstance(catalog, list):
        reg_mods = {m.get("module_id"): (m.get("module_action") or m.get("baseline_action"))
                    for m in catalog if m.get("module_id")}
    else:
        reg_mods = {mid: (m.get("module_action") or m.get("baseline_action"))
                    for mid, m in catalog.items() if isinstance(m, dict)}

    checks = []
    conflicts = []

    arch_modules_path = getattr(args, "arch_modules", None)
    if not arch_modules_path or not Path(arch_modules_path).exists():
        checks.append({"name": "module_set", "status": "skipped",
                       "reason": f"arch_modules not found: {arch_modules_path}"})
        checks.append({"name": "baseline_action", "status": "skipped"})
        print(json.dumps({"status": "pass", "checks": checks, "conflicts": conflicts},
                         ensure_ascii=False, indent=2 if args.pretty else None))
        return ExitCode.SUCCESS

    arch_data = _read_json_file(arch_modules_path) or {}
    arch_list = arch_data.get("modules") or []
    arch_mods = {m.get("module_id"): (m.get("module_action") or m.get("baseline_action"))
                 for m in arch_list if m.get("module_id")}

    reg_ids = set(reg_mods.keys())
    arch_ids = set(arch_mods.keys())
    # .arch_modules.json 是 plan 范围（new+evolve）子集，registry 是全量模块目录。
    # 真冲突仅看 missing_in_registry（arch 有 registry 无）；registry 多出的 retain 模块属正常范围过滤。
    missing_in_registry = sorted(arch_ids - reg_ids)
    registry_only = sorted(reg_ids - arch_ids)
    if not missing_in_registry:
        checks.append({"name": "module_set", "status": "pass",
                       "arch_count": len(arch_ids),
                       "registry_only_count": len(registry_only)})
    else:
        checks.append({"name": "module_set", "status": "fail",
                       "missing_in_registry": missing_in_registry})
        conflicts.append({"type": "module_set_mismatch",
                          "missing_in_registry": missing_in_registry,
                          "note": "plan 范围内模块未在 registry，疑似 SW-ARCH 与 registry 漂移，请重跑 swe-arch-if 接口设计流程"})

    action_diffs = []
    for mid in sorted(reg_ids & arch_ids):
        reg_act = reg_mods.get(mid)
        arch_act = arch_mods.get(mid)
        if reg_act and arch_act and reg_act != arch_act:
            action_diffs.append({"module_id": mid, "registry": reg_act, "arch_modules": arch_act})
    if action_diffs:
        checks.append({"name": "baseline_action", "status": "warn", "diffs": action_diffs})
    else:
        checks.append({"name": "baseline_action", "status": "pass"})

    # 第三检查 ifmod_coverage：registry 含非 retain 接口增量的模块必须有对应 IF-MOD 文件。
    # 与 freeze-interfaces 宽容分流配套——执行器放行「delta=none 合法缺失」，门禁拦截
    # 「有接口增量但 IF-MOD 真丢」的真上游缺口（重跑 swe-arch-if 可修复，建议有效）。
    # 判定键为 interface_action 非 retain 且函数名/api_id 非空，天然排除空函数名幽灵条目。
    swif_dir = getattr(args, "swif_dir", None)
    if not swif_dir:
        # 未显式传 --swif-dir 时用项目约定默认路径（CLAUDE.md 目录约定 project/specs/sw-arch/sw-if），
        # 使 plan/do 全入口（含旧命令）自动享受 ifmod_coverage 门禁——C1 宽容分流与 C2 门禁绑定生效，
        # 避免「执行器放行但门禁漏拦」的不对称。约定路径不存在则 skipped（容错自定义路径项目）。
        default_swif = Path("project/specs/sw-arch/sw-if")
        swif_dir = str(default_swif) if default_swif.is_dir() else None
    if not swif_dir:
        checks.append({"name": "ifmod_coverage", "status": "skipped",
                       "reason": "SW-IF 目录不可用（未传 --swif-dir 且约定路径 "
                                 "project/specs/sw-arch/sw-if 不存在）"})
    else:
        ic = registry.get("interface_contract") or {}
        need = []
        for mid, entries in ic.items():
            if not isinstance(entries, list):
                continue
            has_new = any(
                (e.get("interface_action") not in (None, "", "retain"))
                and (e.get("function") or e.get("api_id"))
                for e in entries if isinstance(e, dict))
            if has_new:
                need.append(mid)
        missing = sorted(mid for mid in need if not _find_ifmod_file(swif_dir, mid))
        if missing:
            checks.append({"name": "ifmod_coverage", "status": "fail", "missing": missing})
            conflicts.append({
                "type": "ifmod_missing_for_new_api", "modules": missing,
                "note": "含非 retain 接口增量的模块缺 IF-MOD——真上游缺口，"
                        "重跑 swe-arch-if 接口设计流程（阶段2 ifmod）补齐"})
        else:
            checks.append({"name": "ifmod_coverage", "status": "pass",
                           "required": len(need)})

    fail_names = {"module_set", "ifmod_coverage"}
    status = "fail" if any(c.get("name") in fail_names and c.get("status") == "fail" for c in checks) else "pass"
    result = {"status": status, "checks": checks, "conflicts": conflicts}
    print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
    return ExitCode.INVALID_ARGS if status == "fail" else ExitCode.SUCCESS


def _collect_module_ids(payload):
    """从 contract/modules/mapping 任一形态抽取 module_id 集合。"""
    if not isinstance(payload, dict):
        return set()
    mods = payload.get("modules")
    if isinstance(mods, list):
        return {m.get("module_id") for m in mods if m.get("module_id")}
    catalog = payload.get("module_catalog")
    if isinstance(catalog, list):
        return {m.get("module_id") for m in catalog if m.get("module_id")}
    if isinstance(catalog, dict):
        return {mid for mid in catalog.keys() if mid}
    return set()


def cmd_arch_if_consistency_check(args):
    """校验 swe-arch 阶段产出的三份 JSON 机器契约一致性。

    校验项：
      1. sw-arch-if-contract.json / sw-arch-modules.json / mod-swr-mapping.json
         三方 module_id 集合一致
      2. sw-arch-if-contract.json 的 freeze.confirmed == True

    任一不通过 → 退出码 5（module_set 不一致）或 3（freeze 未确认）。
    """
    checks = []
    conflicts = []

    contract = _read_json_file(args.contract)
    if not contract:
        print(json.dumps(
            {"status": "fail", "error": f"contract not readable: {args.contract}"},
            ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND

    contract_ids = _collect_module_ids(contract)
    if not contract_ids:
        checks.append({"name": "contract_modules", "status": "fail",
                       "reason": "contract.modules or contract.module_catalog 缺失或为空"})
        conflicts.append({"type": "contract_empty",
                           "note": "sw-arch-if-contract.json 不含有效 modules 字段"})
        result = {"status": "fail", "checks": checks, "conflicts": conflicts}
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
        return ExitCode.INVALID_ARGS

    freeze = contract.get("freeze") or {}
    if freeze.get("confirmed") is True:
        checks.append({"name": "freeze_confirmed", "status": "pass",
                       "confirmed_at": freeze.get("confirmed_at")})
    else:
        checks.append({"name": "freeze_confirmed", "status": "fail",
                       "reason": "contract.freeze.confirmed != True"})
        conflicts.append({"type": "freeze_unconfirmed",
                           "note": "请先在 swe-arch 冻结点（任务 8）完成用户确认"})

    module_ids_by_source = {"contract": contract_ids}
    for label, path in (("modules", args.modules),
                        ("mapping", args.mapping)):
        if not path:
            checks.append({"name": f"module_set_{label}", "status": "skipped",
                           "reason": f"--{label} 未提供"})
            continue
        payload = _read_json_file(path)
        if not payload:
            checks.append({"name": f"module_set_{label}", "status": "fail",
                           "reason": f"file not readable: {path}"})
            conflicts.append({"type": "missing_payload", "source": label, "path": path})
            continue
        ids = _collect_module_ids(payload)
        module_ids_by_source[label] = ids
        diff_missing = sorted(contract_ids - ids)
        diff_extra = sorted(ids - contract_ids)
        if not diff_missing and not diff_extra:
            checks.append({"name": f"module_set_{label}", "status": "pass",
                           "count": len(ids)})
        else:
            checks.append({"name": f"module_set_{label}", "status": "fail",
                           "missing_in_source": diff_missing,
                           "extra_in_source": diff_extra})
            conflicts.append({"type": "module_set_mismatch", "source": label,
                               "missing": diff_missing, "extra": diff_extra})

    module_set_fail = any(
        c.get("name", "").startswith("module_set_") and c.get("status") == "fail"
        for c in checks)
    freeze_fail = any(c.get("name") == "freeze_confirmed" and c.get("status") == "fail"
                      for c in checks)
    payload_fail = any(c.get("name") == "contract_modules" and c.get("status") == "fail"
                       for c in checks)

    if payload_fail:
        status = "fail"
        rc = ExitCode.INVALID_ARGS
    elif module_set_fail:
        status = "fail"
        rc = ExitCode.INVALID_ARGS
    elif freeze_fail:
        status = "fail"
        rc = ExitCode.INVALID_ARGS
    else:
        status = "pass"
        rc = ExitCode.SUCCESS

    result = {"status": status, "checks": checks, "conflicts": conflicts,
              "modules_count": len(contract_ids)}
    print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
    return rc


def _registry_require_pass(registry):
    validation = registry.get("validation") or {}
    if validation.get("status") not in ("pass", "pass_with_override"):
        raise ValueError("contract registry validation status must be pass or pass_with_override")


def _slice_apis_for_module(registry, module_id):
    out = []
    ic = registry.get("interface_contract") or []
    if isinstance(ic, dict):
        # legacy format: {provider: [api_dict, ...]}
        for provider, apis in ic.items():
            for api in apis or []:
                quality = api.get("quality") or {}
                if quality.get("call_permission") != "allowed":
                    continue
                callers = api.get("callers") or []
                if provider == module_id or module_id in callers:
                    out.append(api)
    elif isinstance(ic, list):
        # new format: [{module_id, api_name, quality, callers, ...}, ...]
        for api in ic:
            quality = api.get("quality") or {}
            if quality.get("call_permission") != "allowed":
                continue
            provider = api.get("module_id") or ""
            callers = api.get("callers") or []
            if provider == module_id or module_id in callers:
                out.append(api)
    return out


def _slice_dsc_for_module(registry, module_id):
    out = []
    for item in registry.get("dsc_contract") or []:
        pubs = item.get("publisher_modules") or []
        subs = item.get("subscriber_modules") or []
        if module_id in pubs or module_id in subs:
            out.append(item)
    return out


def _slice_msgbus_for_module(registry, module_id):
    out = []
    for item in registry.get("msgbus_contract") or []:
        pubs = item.get("publisher_modules") or []
        subs = item.get("subscriber_modules") or []
        if module_id in pubs or module_id in subs:
            out.append(item)
    return out


def _slice_dependencies_for_module(registry, module_id):
    out = []
    for item in registry.get("dependency_contract") or []:
        caller = item.get("caller_module") or item.get("caller") or ""
        callee = item.get("callee_module") or item.get("callee") or ""
        if caller == module_id or callee == module_id:
            out.append(item)
    return out


def _coimpl_swrs_for_module(registry, module_id):
    """收集 module_id 作为 secondary（协同实现）参与的 SWR。

    权威源为 registry.swr_ownership：以 swr_id 为键、值为含 primary_module /
    secondary_modules 的 dict（由 _swr_ownership_from_mapping 统一构建）。
    """
    out = []
    for swr_id, item in (registry.get("swr_ownership") or {}).items():
        if not isinstance(item, dict):
            continue
        if item.get("primary_module") == module_id:
            continue
        if module_id in (item.get("secondary_modules") or []):
            out.append({
                "id": swr_id,
                "primary_mod": item.get("primary_module") or "",
                "title": item.get("title") or "",
            })
    return out


def _probe_baseline_module_id_macro(source_root, module, parent_dir_chain):
    """evolve 模块：probe 基线 MODULE_CREATE 真实宏名；失败返回 None。

    修正 guess_module_id_macro 的机械派生漂移：evolve 模块基线宏名常含历史命名
    （如 eb_link 基线 EBIKE_LINK，guess(name_upper) 产 EB_LINK 漂移；storemgr 基线
    STORE_MGR、core_msg 基线 CORE、system 基线 SYS 同理）。漂移宏名会流到
    id_contract/assembly_hint，do 阶段 freeze-interfaces 用错误宏落 MODULE_CREATE
    覆盖基线编译期固化标识（不可逆）。

    复用 probe_module_state.probe（与同包门禁脚本同目录 import），grep 本模块
    .c 的 MODULE_CREATE 第二参数拿真实宏。new 模块无基线，不应调本函数（保留 guess）。
    """
    import sys as _sys
    _here = str(Path(__file__).resolve().parent)
    if _here not in _sys.path:
        _sys.path.insert(0, _here)
    try:
        from probe_module_state import probe
    except Exception:
        return None
    src = Path(source_root)
    if not src.exists():
        return None
    try:
        result = probe(
            src,
            module.get("module_name") or "",
            module.get("module_id") or "",
            "APP" if module.get("layer") == "APP" else "FUNC",
            parent_dir_chain or None,  # 目录名链（如 tsp），非模块 ID（probe fail-fast 要求）
            extract_baseline_symbols=True,
        )
    except Exception:
        return None
    decls = ((result.get("baseline_symbols") or {}).get("module_decl")) or []
    for d in decls:
        macro = d.get("create_module_id_macro")
        if macro:
            return macro
    return None


def _module_assembly_hint(registry, module):
    layer = module.get("layer") or ""
    name = module.get("module_name") or ""
    assembly = registry.get("assembly_contract") or {}
    key = "app_main" if layer == "APP" else "fw_main"
    order = (assembly.get(key) or {}).get("order") or []
    predecessors = []
    if name in order:
        predecessors = order[:order.index(name)]
    return {
        "layer": layer,
        "reg_macro": "MODULE_REGISTER" if layer == "APP" else "MODULE_FUNC_REGISTER",
        "module_id_macro": guess_module_id_macro(name, "APP" if layer == "APP" else "FUNC"),
        "predecessors_required": predecessors,
    }


def _resolve_parent_dir_chain(catalog, module_id, max_depth=8):
    """沿 parent_module（模块 ID）递归上溯父链，返回【目录名链】字符串（远→近）。

    用途：catalog.parent_module 存的是模块 ID（追溯语义，如 MOD-001），不能直接当
    目录名拼路径。本函数解析 ID→module_name，拼出供 probe 用的父目录链：
      MOD-004（parent=MOD-001 tsp）→ "tsp"
      MOD-016（parent=MOD-004 tsp_mqtt → MOD-001 tsp）→ "tsp/tsp_mqtt"

    返回（chain_str, error）：
      - 正常：(目录名链 str 或 None（无父），None)
      - 异常：(None, 错误描述) —— 父 ID 找不到 module、或链超 max_depth/成环

    目录链顺序：从最顶层父到直接父（远→近），与文件系统路径方向一致。
    """
    if not isinstance(catalog, dict):
        return None, None
    near_to_far = []          # 近→近...远（遍历自然顺序）
    visited = {module_id}    # 环路守卫：已访问的 module_id 集合（含起点）
    cur_parent = catalog.get(module_id, {}).get('parent_module') if module_id in catalog else None
    # 无父归一化：parent_module 非模块 ID 形态（None / "" / 中文"无" / "-"等任意非 MOD-NNN）
    # 一律视为无父，返回 (None, None)——用 is_module_id 格式判定，无需维护「无父标记」字面列表。
    # 仅当 parent_module 是 MOD-NNN 形态却在 catalog 找不到时才报错。
    if not is_module_id(cur_parent):
        return None, None
    depth = 0
    while cur_parent:
        if depth >= max_depth:
            return None, f"parent chain exceeds max_depth {max_depth} (possible cycle or runaway)"
        if cur_parent in visited:
            return None, f"parent chain cycle detected at {cur_parent}"
        visited.add(cur_parent)
        parent_mod = catalog.get(cur_parent)
        if not isinstance(parent_mod, dict):
            return None, f"parent module_id '{cur_parent}' not found in catalog"
        parent_name = parent_mod.get('module_name')
        if not parent_name:
            return None, f"parent module_id '{cur_parent}' has no module_name"
        near_to_far.append(parent_name)
        nxt = parent_mod.get('parent_module')
        cur_parent = nxt if is_module_id(nxt) else None   # 链中非 ID → 终止
        depth += 1
    if not near_to_far:
        return None, None
    far_to_near = list(reversed(near_to_far))   # 远→近，与路径方向一致
    return "/".join(far_to_near), None


def _build_params_from_registry(registry, module_id, args):
    _registry_require_pass(registry)
    catalog = registry.get("module_catalog") or {}
    # module_catalog may be a list; convert to dict keyed by module_id
    if isinstance(catalog, list):
        catalog = {m["module_id"]: m for m in catalog if "module_id" in m}
    if module_id not in catalog:
        raise KeyError(f"module not found in registry: {module_id}")
    module = catalog[module_id]
    primary_swrs = module.get("primary_swrs") or []

    # 从 --arch-modules 提取 upstream_modules_hint 注入 params（probe 自动推导用）
    upstream_hint = []
    arch_modules_path = getattr(args, 'arch_modules', None)
    if arch_modules_path:
        try:
            arch_modules_data = json.loads(Path(arch_modules_path).read_text(encoding='utf-8'))
            for m in (arch_modules_data.get('modules') or []):
                if m.get('module_id') == module_id:
                    upstream_hint = list(m.get('upstream_modules_hint') or [])
                    break
        except Exception:
            pass
    # parent_dir_chain：把 parent_module（模块 ID，追溯用）解析为父目录名链（拼路径用）。
    # 解析失败（父 ID 找不到 module / 链成环 / 超深度）→ 显式报错，避免下游拼错路径。
    parent_dir_chain, chain_err = _resolve_parent_dir_chain(catalog, module_id)
    if chain_err:
        raise KeyError(f"module {module_id} parent_dir_chain resolve failed: {chain_err}")
    params = {
        "schema": "yxspec.coding-plan.params/v1",
        "spec_id": registry.get("spec_id"),
        "module_id": module_id,
        "module_name": module.get("module_name") or "",
        "baseline_action": module.get("module_action") or "",
        "module_type": module.get("module_type") or "plain_logic",
        "layer": module.get("layer") or "",
        "parent_module": module.get("parent_module") or None,
        "parent_dir_chain": parent_dir_chain,
        "source_path": module.get("source_path") or "",
        "upstream_modules_hint": upstream_hint,  # probe_interfaces 自动推导用
        "arch_file": args.arch_file,
        "arch_anchor_line": module.get("arch_anchor_line") or 0,
        "arch_anchor_content": module.get("responsibility") or "",
        "srs_file": args.srs_file,
        "if_file": args.if_file,
        "project_path": args.project_path,
        # 产出路径基于 --out-dir 推导（out-dir=.spawn，父目录=plan_dir）；
        # 不硬编码 project/tasks/coding-plan/（批次化后扁平路径已废弃）。
        "repo_interfaces_out": f"{Path(args.out_dir).parent.as_posix()}/repo-interfaces-mod-{module_id.split('-')[1]}.json",
        "swrs_primary_ids": list(primary_swrs),  # force array per §A.1 schema (was CSV string)
        "swrs_coimpl": _coimpl_swrs_for_module(registry, module_id),
        "swr_impl": _swr_impl_for_module(registry, module_id),
        "assembly_hint": _module_assembly_hint(registry, module),
        "dependency_contract": _slice_dependencies_for_module(registry, module_id),
        "cross_module_api_contract": _slice_apis_for_module(registry, module_id),
        "msgbus_contract": _slice_msgbus_for_module(registry, module_id),
        "dsc_contract": _slice_dsc_for_module(registry, module_id),
        "quality_decisions": module.get("quality_decisions") or {},
        "shared_type_contract": registry.get("shared_type_contract") or [],
        "id_contract": [{
            "module_id": module_id,
            "module_id_macro": module.get("module_id_macro") or guess_module_id_macro(
                module.get("module_name") or "",
                "APP" if module.get("layer") == "APP" else "FUNC"),
        }],
        "known_overrides": registry.get("known_overrides") or [],
        "contract_registry": args.registry,
    }
    # protocol_doc_candidates：从 .arch_common.json 的 protocol_doc_anchors
    # 提取本模块的协议文档关键词，解析为实际文件路径，供 W3 协议抽取
    arch_common_file = getattr(args, 'arch_common', None)
    if arch_common_file:
        try:
            arch_common = json.loads(Path(arch_common_file).read_text(encoding='utf-8'))
            anchors = arch_common.get("protocol_doc_anchors") or []
            doc_keywords = None
            for a in anchors:
                if a.get("module_id") == module_id:
                    doc_keywords = a.get("doc_keywords") or []
                    break
            if doc_keywords:
                # 解析为搜索词：分割 SLASH + 提取中文复合词的英文前缀
                search_terms = []
                for kw in doc_keywords:
                    for part in kw.split('/'):
                        part = part.strip()
                        if len(part) >= 2:
                            search_terms.append(part.lower())
                    # 从 "MQTT协议" 中额外提取 "MQTT"
                    prefix_m = re.match(r'([A-Z]{2,})', kw)
                    if prefix_m:
                        search_terms.append(prefix_m.group(1).lower())
                search_terms = list(set(search_terms))
                # 扫描 project/inputs/ 下含 协议/protocol 的 .md 文件，匹配内容
                inputs_dir = Path('project/inputs')
                resolved = []
                if inputs_dir.exists():
                    for md_file in inputs_dir.rglob('*.md'):
                        path_str = str(md_file).lower()
                        if '协议' not in path_str and 'protocol' not in path_str:
                            continue
                        try:
                            head = md_file.read_text(encoding='utf-8', errors='replace')[:2048]
                            if any(t in head.lower() for t in search_terms):
                                resolved.append(str(md_file))
                        except Exception:
                            pass
                params["protocol_doc_candidates"] = resolved if resolved else doc_keywords
        except Exception:
            pass
    if "protocol_doc_candidates" not in params:
        params["protocol_doc_candidates"] = []
    # evolve 模块：probe 基线 MODULE_CREATE 真实宏名，覆盖 assembly_hint / id_contract
    # 的 guess 值（根因：guess_module_id_macro 从 module_name 大写化派生，evolve 基线
    # 宏名常含历史命名如 EBIKE_LINK vs eb_link，guess 必然漂移）。new 模块无基线保留 guess。
    if (module.get("module_action") or "") in ("evolve", "evolve_from_drift"):
        probed_macro = _probe_baseline_module_id_macro(
            args.project_path, module, parent_dir_chain)
        if probed_macro:
            params["assembly_hint"]["module_id_macro"] = probed_macro
            params["id_contract"][0]["module_id_macro"] = probed_macro
    return params


def cmd_contract_slice(args):
    registry_path = Path(args.registry)
    if not registry_path.exists():
        print(json.dumps({"ok": False, "error": f"registry not found: {registry_path}"}, ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND
    try:
        registry = json.loads(registry_path.read_text(encoding='utf-8'))
        params = _build_params_from_registry(registry, args.module_id, args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2 if args.pretty else None))
        return ExitCode.FILE_NOT_FOUND
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{args.module_id}.params.json"
    atomic_write_text(out_path, json.dumps(params, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"ok": True, "out": str(out_path), "module_id": args.module_id},
                     ensure_ascii=False, indent=2 if args.pretty else None))
    return ExitCode.SUCCESS


def cmd_arch_if_contract_build(args):
    arch_path = Path(args.sw_arch)
    mapping_path = Path(args.mapping)
    preview_path = Path(args.framework_preview)
    out_path = Path(args.out)
    if not arch_path.exists():
        print(f"FATAL: SW-ARCH not found: {arch_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    if not mapping_path.exists():
        print(f"FATAL: mapping not found: {mapping_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    mapping = _load_mapping(mapping_path)
    preview_text = preview_path.read_text(encoding='utf-8') if preview_path.exists() else ""
    upstream_contract = _read_json_file(args.base_contract) if args.base_contract else None

    # Read module entries directly from mapping catalog (no Markdown parsing)
    module_entries = []
    for mid, mod in sorted(mapping.get('module_catalog', {}).items()):
        primary_swrs = [
            sid for sid, info in mapping.get('modules', {}).items()
            if info.get('primary') == mid
        ]
        entry = {
            "module_id": mid,
            "module_name": mod.get('name', ''),
            "layer": mod.get('layer', ''),
            "module_action": mod.get('module_action', 'retain'),
            "primary_swrs": primary_swrs,
            "swr_count": len(primary_swrs),  # derived: primary swrs count (catalog 无 swr_count 字段，防恒 0 缺陷)
            "source_dir": mod.get('source_dir'),
            "parent_module": mod.get('parent_module'),
        }
        if mod.get('duty'):
            entry['duty'] = mod['duty'][:200]
        if mod.get('primary_allowed'):
            entry['primary_allowed'] = True
            entry['primary_allowed_rationale'] = mod.get('primary_allowed_rationale', '')
        if mod.get('quality_decisions'):
            entry['quality_decisions'] = mod['quality_decisions']
        module_entries.append(entry)

    # Read cross-module contract directly from mapping JSON
    contract_data = mapping.get('cross_module_contract', {})
    json_deps = contract_data.get('dependencies', [])
    deps_for_contract = [
        {"caller": d["caller"], "callee": d["callee"], "type": d["type"], "description": d.get("desc", "")}
        for d in json_deps
    ]

    confirmed = _contract_confirmed(upstream_contract, preview_text)
    contract = {
        "schema": "yxspec.sw_arch_if_contract/v1",
        "spec_id": args.spec_id,
        "generated_at": _now(),
        "freeze": {
            "confirmed": confirmed,
            "confirmed_at": args.confirmed_at or "",
            "confirmed_scope": [
                "module_catalog",
                "module_action",
                "swr_primary_mapping",
                "cross_module_contract",
            ],
        },
        "sources": {
            "sw_arch": str(arch_path),
            "mapping": str(mapping_path),
            "framework_preview": str(preview_path),
            "module_source": "mod-swr-mapping.json (direct JSON)",
            "dependency_source": "mod-swr-mapping.json.cross_module_contract (direct JSON)",
        },
        "modules": module_entries,
        "cross_module_contract": {
            "dependencies": deps_for_contract,
            "message_bus": contract_data.get('message_bus', []) or _parse_message_bus_from_arch(arch_path.read_text(encoding='utf-8')),
            "dsc": contract_data.get('dsc_items', []),
        },
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, json.dumps(contract, ensure_ascii=False, indent=2) + "\n")
    result = {
        "ok": True,
        "out": str(out_path),
        "modules": len(contract["modules"]),
        "dependencies": len(contract["cross_module_contract"]["dependencies"]),
        "confirmed": confirmed,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
    return ExitCode.SUCCESS


# ============================================================================
# API ID 校验共用基础
# ============================================================================

API_ID_RE = re.compile(r'(?i)(?:SW-IF-' + _SPEC_TOK + r'-IF-)?API(\d{3,4})')
# 兼容 canonical 小写（sw-if-...-if-mod-004.md）与 legacy 大写（SW-IF-...-IF-MOD004.md）
IF_MOD_FILE_RE = re.compile(r'(?i)SW-IF-.*-IF-(MOD-?\d{3})\.md$')
IF_MOD_HEADER_RE = re.compile(r'\*\*模块ID[：:]\*\*\s*(MOD-?\d{3})')


def _json_payload(payload, pretty=False):
    print(json.dumps(payload, ensure_ascii=False, indent=2 if pretty else None))


def _quality_error(err_type, path, message, severity='P0', **extra):
    item = {'type': err_type, 'path': path, 'message': message, 'severity': severity}
    item.update(extra)
    return item


def _quality_status(errors):
    return 'fail' if errors else 'pass'


def _quality_rc(errors):
    return ExitCode.INVALID_ARGS if errors else ExitCode.SUCCESS


def _normal_mod_id(value):
    if not value:
        return ''
    m = re.search(r'MOD-?(\d{3})', str(value))
    return f"MOD-{m.group(1)}" if m else str(value).strip()


def _api_id(value):
    return f"API{int(value):03d}"


def _api_num(value):
    if isinstance(value, int):
        return value
    m = API_ID_RE.search(str(value))
    if not m:
        raise ValueError(f"invalid API id: {value}")
    return int(m.group(1))


def _parse_api_table_rows(text, source, default_module=None):
    rows = []
    headers = None
    for line_no, line in enumerate(text.splitlines(), start=1):
        stripped = line.strip()
        if not stripped.startswith('|'):
            headers = None  # 表格边界：非表格行重置表头上下文，避免上一表格表头(如接口列表)延续到下一表格(如参数说明表)造成误识别
            continue
        cells = [c.strip().strip('*').strip('`') for c in stripped.strip('|').split('|')]
        if len(cells) < 2 or all(re.fullmatch(r':?-{3,}:?', c.strip()) for c in cells):
            continue
        lowered = [c.lower() for c in cells]
        if any(c in ("接口id", "api id", "api_id", "接口名称", "接口名称（函数名）", "function") for c in lowered):
            headers = lowered
            continue
        if 'API' not in stripped and not headers:
            continue
        id_match = API_ID_RE.search(cells[0])
        if id_match:
            api_id = _api_id(id_match.group(1))
            api_num = int(id_match.group(1))
            fn = cells[1].strip()  # 保留 ~（析构前缀）
        elif headers and ("接口名称（函数名）" in headers or "接口名称" in headers or "function" in headers):
            row = dict(zip(headers, cells))
            fn = (row.get("接口名称（函数名）") or row.get("接口名称") or row.get("function") or "").strip()  # 保留 ~（析构前缀）
            if not re.fullmatch(r'~?[A-Za-z_][A-Za-z0-9_]*(?:::[~]?[A-Za-z_][A-Za-z0-9_]*)*', fn or "") or fn.endswith(('_t', '_e')):
                continue  # 收 snake_case(C 轨 /plt_) 与 C++ 名(PascalCase / A::B)；排除 C 类型后缀 _t/_e
            api_id = fn
            api_num = None
        else:
            continue
        # module_id 提取：INDEX §1.2 表（[接口名称|所属模块|action|...], cells[1] 严格 MOD-NNN）
        # 优先用 cells[1] 严格匹配；仅当无权威归属（default_module 为空，如 INDEX 旧格式
        # 数字 ID 行）才 fallback 到 cells[2:] 启发式。IF-MOD 表（cells[1] 是接口描述文本）
        # 的归属权威单源是文件头/文件名（default_module），cells 里的 MOD 编号可能是
        # derived_from 的 co-impl primary 引用，扫出来会覆盖正确归属（P0 错配）。
        module_id = default_module
        m1 = re.fullmatch(r'MOD-\d{3}', cells[1].strip()) if len(cells) >= 2 else None
        if m1:
            module_id = _normal_mod_id(m1.group(0))
        elif not module_id:
            for cell in cells[2:]:
                mod_match = re.search(r'MOD-?\d{3}', cell)
                if mod_match:
                    module_id = _normal_mod_id(mod_match.group(0))
                    break
        interface_action = ""
        if headers and len(headers) == len(cells):
            row = dict(zip(headers, cells))
            interface_action = (
                row.get("interface_action")
                or row.get("接口动作")
                or row.get("接口决策")
                or ""
            ).strip().lower()
        rows.append({
            'api_id': api_id,
            'api_num': api_num,
            'function': fn,
            'module_id': module_id,
            'interface_action': interface_action,
            'source': source,
            'line': line_no,
            'raw': line,
        })
    return rows


def _module_from_if_mod(path, text):
    m = IF_MOD_HEADER_RE.search(text)
    if m:
        return _normal_mod_id(m.group(1))
    fm = IF_MOD_FILE_RE.search(Path(path).name)
    if fm:
        return _normal_mod_id(fm.group(1))
    return None


def _norm_path_text(path):
    return str(Path(path)).replace('\\', '/')


def _is_new_sw_if_path(path):
    # 兼容 canonical 小写 project/specs/sw-arch/sw-if 与 legacy 大写 SW-ARCH/SW-IF；
    # 并支持双轨：project/specs/sw-arch/{mpu,mcu}/sw-if（MCU/MPU 分轨产出）。
    text = _norm_path_text(path).rstrip('/').lower()
    needles = ('project/specs/sw-arch/sw-if', 'project/specs/sw-arch/mpu/sw-if', 'project/specs/sw-arch/mcu/sw-if')
    for needle in needles:
        if text == needle or f'/{needle}/' in f'/{text}/' or text.startswith(needle + '/'):
            return True
    return False


def _layout_error(code, path, detail):
    return _quality_error(code, path, detail, 'P0')


def _validate_sw_if_layout_path(path, kind):
    if not path:
        raise ValueError(f'{kind} is required')
    text = _norm_path_text(path)
    if not _is_new_sw_if_path(text):
        raise ValueError(f'invalid_sw_if_layout: {kind} must be under project/specs/sw-arch/sw-if: {text}')


def _collect_if_mod_files(if_dir):
    root = Path(if_dir)
    if not root.exists():
        return []
    # 双 glob：canonical 小写 + legacy 大写；按文件名去重（大小写不敏感文件系统兜底）
    seen = {}
    for pat in ('sw-if-*-if-mod*.md', 'SW-IF-*-IF-MOD*.md'):
        for p in root.glob(pat):
            if p.is_file():
                seen[str(p).lower()] = p
    return sorted(seen.values(), key=lambda x: str(x))


def _load_all_api_rows(if_index=None, if_dir=None):
    index_rows = []
    mod_rows = []
    if if_index:
        text = Path(if_index).read_text(encoding='utf-8', errors='ignore')
        index_rows = _parse_api_table_rows(text, str(Path(if_index)).replace('\\', '/'))
    if if_dir:
        for path in _collect_if_mod_files(if_dir):
            text = path.read_text(encoding='utf-8', errors='ignore')
            module_id = _module_from_if_mod(path, text)
            mod_rows.extend(_parse_api_table_rows(text, str(path).replace('\\', '/'), module_id))
    return index_rows, mod_rows


def _parse_function_signatures(text):
    signatures = {}
    pattern = re.compile(
        r'^\s*([A-Za-z_][\w\s\*]*?\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*;)',
        re.MULTILINE,
    )
    for match in pattern.finditer(text or ""):
        signatures[match.group(2)] = " ".join(match.group(1).split())
    return signatures


def _load_if_mod_signatures(if_dir):
    out = {}
    for path in _collect_if_mod_files(if_dir):
        text = path.read_text(encoding='utf-8', errors='ignore')
        module_id = _module_from_if_mod(path, text)
        for function, signature in _parse_function_signatures(text).items():
            out[(module_id, function)] = {
                'signature': signature,
                'source': str(path).replace('\\', '/'),
            }
    return out


def _load_allocation_ranges(path):
    if not path:
        return {}
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    ranges = {}
    for item in data.get('modules', []) or []:
        mid = _normal_mod_id(item.get('module_id'))
        if not mid:
            continue
        ranges[mid] = (_api_num(item.get('id_range_start')), _api_num(item.get('id_range_end')))
    return ranges


def _detect_sw_if_plan_path(if_index):
    if not if_index:
        return None
    path = Path(if_index).resolve()
    for parent in [path.parent, *path.parents]:
        if parent.name.lower() == "project":
            candidate = parent / "inputs" / "extracted" / "swe-arch" / "sw-if-plan.json"
            return candidate if candidate.exists() else None
    return None


def _load_sw_if_plan_actions(path):
    if not path:
        return {}
    data = _read_json_file(path)
    if not data:
        return {}
    actions = {}
    modules = data.get("modules") or data.get("interface_plan") or []
    for mod in modules:
        module_id = _normal_mod_id(mod.get("module_id") or "")
        for item in mod.get("public_api_decisions") or []:
            api_name = item.get("api_name") or item.get("name") or ""
            decision = (item.get("decision") or "").strip().lower()
            if module_id and api_name:
                actions[(module_id, api_name)] = {
                    "interface_action": decision,
                    "source": str(path).replace('\\', '/'),
                }
    return actions


def _sw_if_plan_quality_result(plan):
    errors = []
    warnings = []
    modules = plan.get("modules") or plan.get("interface_plan") or []
    total_swrs = 0
    total_new_decisions = 0

    for mod in modules:
        module_id = mod.get("module_id") or ""
        primary_swrs = mod.get("primary_swrs") or []
        public_decisions = mod.get("public_api_decisions") or []
        legacy_decisions = mod.get("interface_decisions") or []
        decisions = public_decisions or legacy_decisions
        total_swrs += len(primary_swrs)
        new_decisions = [d for d in decisions if d.get("decision") == "new"]
        total_new_decisions += len(new_decisions)

        # ISSUE-12：shared_type_candidates[].type_name 须为 C 标识符——拦中文/括号注记
        # 长暂定名流入 classify 成为超长类型名（连锁 validate missing）
        for c in mod.get("shared_type_candidates") or []:
            tn = c.get("type_name")
            if tn and not re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', str(tn)):
                errors.append(_quality_error(
                    "shared_type_candidate_type_name", module_id,
                    f"type_name='{tn}' 非 C 标识符（^[A-Za-z_][A-Za-z0-9_]*$）；"
                    f"解释性内容放 category/derived_from（见 rules/plan-schema.md）",
                    "P1",
                    module_id=module_id,
                ))

        if mod.get("public_api_delta") == "generated_from_primary_swrs":
            errors.append(_quality_error(
                "generated_from_primary_swrs", module_id,
                "sw-if-plan 不允许按 primary SWR 生成 public API",
                "P0",
                module_id=module_id,
            ))
        if legacy_decisions and not public_decisions:
            errors.append(_quality_error(
                "legacy_interface_decisions", module_id,
                "sw-if-plan 必须使用 public_api_decisions[]，不得继续使用 interface_decisions[] 作为正式输入",
                "P0",
                module_id=module_id,
            ))
        for item in decisions:
            decision = item.get("decision")
            api_name = item.get("api_name") or ""
            if decision not in VALID_INTERFACE_ACTIONS:
                errors.append(_quality_error(
                    "invalid_interface_action", module_id,
                    "public_api_decisions[].decision 只允许 retain / evolve / new",
                    "P0",
                    module_id=module_id,
                    function=api_name,
                    actual=decision,
                    allowed=sorted(VALID_INTERFACE_ACTIONS),
                ))
            if re.search(r'_api(?:_\d+)?$', api_name):
                errors.append(_quality_error(
                    "placeholder_api_name", module_id,
                    "public API 规划不允许使用 *_api / *_api_N 占位式函数名",
                    "P0",
                    module_id=module_id,
                    function=api_name,
                ))
            if api_name.endswith(('_t', '_e', '_E')):
                errors.append(_quality_error(
                    "type_name_in_public_api_decisions", module_id,
                    "public_api_decisions 中不允许出现类型名（以 _t/_e/_E 结尾），请移入 shared_type_candidates",
                    "P0",
                    module_id=module_id,
                    function=api_name,
                ))
            if decision == "new" and not item.get("no_existing_api_reason"):
                errors.append(_quality_error(
                    "new_api_missing_no_existing_api_reason", module_id,
                    "新增 public API 必须说明既有 API 不足原因",
                    "P0",
                    module_id=module_id,
                    function=api_name,
                ))

    ratio = (total_new_decisions / total_swrs) if total_swrs else 0
    if total_swrs and ratio > 0.7 and not plan.get("semantic_merge_summary"):
        errors.append(_quality_error(
            "suspicious_one_swr_one_api_ratio", "sw-if-plan",
            "new public API 决策数量与 primary SWR 数量比例过高，疑似一需一接口（只统计 decision=new）",
            "P0",
            primary_swrs_count=total_swrs,
            new_api_decisions_count=total_new_decisions,
            ratio=round(ratio, 3),
        ))

    return {
        "ok": not errors,
        "status": _quality_status(errors),
        "module_count": len(modules),
        "primary_swrs_count": total_swrs,
        "new_api_decisions_count": total_new_decisions,
        "errors": errors,
        "warnings": warnings,
    }


def cmd_sw_if_plan_validate(args):
    try:
        plan = _read_json_file(args.plan)
        payload = _sw_if_plan_quality_result(plan)
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        _json_payload({'ok': False, 'status': 'error', 'errors': [_quality_error('load_error', args.plan, str(exc), 'P0')]}, args.pretty)
        return ExitCode.FILE_NOT_FOUND
    _json_payload(payload, args.pretty)
    return _quality_rc(payload['errors'])


# ============================================================
# shared-types-classify : 按"源码是否已定义"对共享类型分类
# 目标：识别源码中【未定义、需新增】的公共定义（IF 签名类型 + DSC 数据块 + message_bus）
# ============================================================

def _load_app_src_headers(src_root):
    """加载业务层全部 .h 文件文本（排除 SDK toolchain），返回 {path: text}。"""
    if not src_root or not Path(src_root).exists():
        return {}
    headers = {}
    for root, _dirs, files in os.walk(src_root):
        norm = root.replace('\\', '/')
        if '/sdk/' in norm + '/' and '/toolchain/' in norm:
            continue
        for f in files:
            if f.endswith('.h'):
                p = os.path.join(root, f)
                try:
                    with open(p, encoding='utf-8', errors='ignore') as fh:
                        headers[p.replace('\\', '/')] = fh.read()
                except Exception:
                    pass
    return headers


_DEF_BASE_TYPES = {
    'void', 'char', 'int', 'long', 'short', 'float', 'double', 'unsigned', 'signed',
    'INT8U', 'INT16U', 'INT32U', 'INT8S', 'INT16S', 'INT32S', 'BOOLEAN', 'VOID',
    'CHAR', 'BYTE', 'WORD', 'DWORD', 'UINT8', 'UINT16', 'UINT32', 'size_t', 'bool',
}


def _find_type_definition(type_name, headers):
    """在头文件集合中查找类型定义。返回 (file:line) 或 None。
    type_name 标准化：去 struct/enum/union 前缀与 *、空格，让 contract 写
    "struct bms_info_t" / 源码 typedef "bms_info_t" 时均能匹配。
    """
    bare = type_name.replace('*', '').strip()
    for kw in ('struct ', 'enum ', 'union '):
        if bare.startswith(kw):
            bare = bare[len(kw):].strip()
            break
    if bare in _DEF_BASE_TYPES:
        return 'platform_base_type'
    # MPU 轨 C++：限定名（A::B）取末段匹配定义；C++ class 定义（非前向声明）与 IPC 接口宏亦计为已定义
    base = bare.split('::')[-1]
    pats = [
        re.compile(r'}\s*' + re.escape(base) + r'\s*;'),
        re.compile(r'typedef[\s\S]{0,240}?\b' + re.escape(base) + r'\s*;'),
        re.compile(r'\benum\s+(?:class\s+)?' + re.escape(base) + r'\b'),
        re.compile(r'\bstruct\s+' + re.escape(base) + r'\b\s*(?::[^{;]*)?\{'),
        re.compile(r'\bclass\s+' + re.escape(base) + r'\b\s*(?::[^{;]*)?\{'),
        re.compile(r'INTERFACE_BEGIN\s*\(\s*' + re.escape(base) + r'\s*\)'),
        re.compile(r'#\s*define\s+' + re.escape(base) + r'\b'),
    ]
    for path, text in headers.items():
        for pat in pats:
            m = pat.search(text)
            if m:
                line = text.count('\n', 0, m.start()) + 1
                return f"{path}:{line}"
    return None


def _collect_plan_candidates(plan):
    """从 sw-if-plan.json 汇总候选类型：{type_name: {cat, mods:set, from:set}}。"""
    cands = {}
    for m in plan.get('modules', []) or []:
        mid = m.get('module_id')
        for c in m.get('shared_type_candidates', []) or []:
            tn = c.get('type_name')
            if not tn:
                continue
            ent = cands.setdefault(tn, {'category': c.get('category', ''), 'mods': set(), 'from': set()})
            ent['mods'].add(mid)
            df = c.get('derived_from')
            if df:
                # derived_from 可为数组（多 SWR 来源），逐项入 set，避免 unhashable list
                for item in (df if isinstance(df, list) else [df]):
                    ent['from'].add(str(item))
    return cands


_IFMOD_PRIMITIVES = {"void", "bool", "int", "char", "unsigned", "long", "short", "double", "float",
                     "const", "static", "struct", "enum", "class", "NULL", "nullptr", "true", "false",
                     "size_t", "ssize_t", "string", "vector", "array", "map", "function", "shared_ptr",
                     "unique_ptr", "pair", "optional"}
_IFMOD_TOKEN = re.compile(r"[A-Za-z_]\w*(?:::\w+)*")


def _collect_ifmod_signature_types(if_dir):
    """从 SW-IF-MOD 文档的参数表（类型列）与返回值表抽取签名类型候选，与 plan 候选合并登记。
    保守过滤：保留大写开头、以 _t 结尾或限定名（含 ::）的标识符；丢弃 std:: 与基础类型。"""
    cands = {}
    if not if_dir or not os.path.isdir(if_dir):
        return cands
    for p in sorted(Path(if_dir).glob("sw-if-*-if-mod-*.md")):
        m = re.search(r"if-mod-(\d{3})\.md$", p.name)
        mid = "MOD-%s" % m.group(1) if m else ""
        in_ret = False
        for ln in p.read_text(encoding="utf-8").splitlines():
            if ln.startswith("| 返回值 | 含义") or ln.startswith("| 返回值 |"):
                in_ret = True
                continue
            if not ln.startswith("|"):
                in_ret = False
                continue
            cells = [c.strip() for c in ln.strip().strip("|").split("|")]
            if in_ret:
                type_cell = cells[0] if cells else ""
            elif len(cells) >= 3 and cells[2] in ("IN", "OUT", "IN/OUT", "INOUT"):
                type_cell = cells[1]
            else:
                continue
            for tok in _IFMOD_TOKEN.findall(type_cell.replace("`", "")):
                if tok.startswith("std::"):
                    continue
                base = tok.split("::")[-1]
                if base in _IFMOD_PRIMITIVES or re.match(r"^(u?int)\d+_t$", base):
                    continue
                if not (base[:1].isupper() or base.endswith("_t") or "::" in tok):
                    continue
                ent = cands.setdefault(tok, {"category": "", "mods": set(), "from": set()})
                ent["mods"].add(mid)
                ent["from"].add(p.name)
    return cands


def _classify_exempt(tn):
    """C8 共享类型登记豁免（2026-10-10 裁定，与 MPU 规则 11 一致）：
    - LVGL 外部类型（lv_*）与返回码宏（RTN_*）不纳入本仓登记；
    - 枚举成员（VIEW_BASE_STA_*）、哨兵（State_END）、裸别名（Ptr、MenuItem）与嵌套别名（*::Ptr）
      不是独立类型，所属类型登记即覆盖其使用。"""
    if tn.startswith(('lv_', 'RTN_')):
        return 'external_or_macro'
    if tn.startswith('VIEW_BASE_STA_'):
        return 'enum_member'
    if tn in ('State_END', 'Ptr', 'MenuItem'):
        return 'sentinel_or_bare_alias'
    if tn.endswith('::Ptr'):
        return 'nested_alias'
    return None


def cmd_shared_types_classify(args):
    try:
        plan = _read_json_file(args.plan)
        contract = _read_json_file(args.contract) if args.contract else {}
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        _json_payload({'ok': False, 'status': 'error',
                       'errors': [_quality_error('load_error', str(args.plan), str(exc), 'P0')]},
                      args.pretty)
        return ExitCode.FILE_NOT_FOUND
    if not plan:
        print(json.dumps({"ok": False, "error": f"plan not found: {args.plan}"}, ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND
    # ISSUE-20：--contract 参数结构友好校验——contract 须为 sw-arch-if-contract
    # （modules 为 list + schema 以 yxspec 开头 + 含 freeze 键）；误传 mod-swr-mapping.json
    # （modules 为 SWR dict）时此前 AttributeError 裸崩溃，现在给出可读报错
    if contract and not (
        isinstance(contract, dict)
        and isinstance(contract.get('modules'), list)
        and str(contract.get('schema', '')).startswith('yxspec')
        and 'freeze' in contract
    ):
        print(json.dumps({
            "ok": False,
            "error": (f"contract file is not a sw-arch-if-contract "
                      f"(schema={contract.get('schema') if isinstance(contract, dict) else type(contract).__name__}; "
                      f"--contract 应传 sw-arch-if-contract.json，勿传 mod-swr-mapping.json)"),
        }, ensure_ascii=False))
        return ExitCode.FILE_NOT_FOUND
    headers = _load_app_src_headers(args.src_root)
    cmc = (contract or {}).get('cross_module_contract', {}) if isinstance(contract, dict) else {}
    if not isinstance(cmc, dict):
        cmc = {}

    # 模块身份→(source_dir, module_name) 映射（contract.modules），供 DSC 新类型数据驱动推导
    # 建议定义头文件 <source_dir>/<module_name>_if.h；contract 未提供 modules 时退化为空（占位文案兜底）。
    mod_src = {}
    for m in ((contract or {}).get('modules', []) if isinstance(contract, dict) else []):
        mid = m.get('module_id')
        if mid and m.get('source_dir'):
            mod_src[mid] = (m.get('source_dir'), m.get('module_name') or '')

    def _suggest_dsc_header(publishers):
        # 取首个有 source_dir 的发布方推导建议头文件（启发式，开发者可调）
        for mid in publishers or []:
            src = mod_src.get(mid)
            if src and src[0] and src[1]:
                return "%s/%s_if.h" % (src[0], src[1])
        return ""

    new_defs, existing_defs = [], []

    # ---- 来源①：IF 签名 / sw-if-plan 候选类型 ----
    cands = _collect_plan_candidates(plan)
    for tn, info in _collect_ifmod_signature_types(getattr(args, "if_dir", None)).items():
        cands.setdefault(tn, info)  # plan 候选优先；IF-MOD 签名类型补齐未登记项
    for tn, info in sorted(cands.items()):
        if _classify_exempt(tn):
            continue  # C8 豁免项，见 _classify_exempt
        loc = _find_type_definition(tn, headers)
        rec = {
            "name": tn,
            "kind": info['category'],
            "origin": "if_signature",
            "ref_modules": sorted(info['mods']),
            "derived_from": sorted(info['from']),
        }
        if loc is None:
            rec["definition_status"] = "new"
            rec["suggested_header"] = ""
            new_defs.append(rec)
        elif loc == 'platform_base_type':
            continue  # 平台基础类型，不纳入共享类型索引
        else:
            rec["definition_status"] = "existing"
            rec["definition_at"] = loc
            existing_defs.append(rec)

    # ---- 来源②：DSC 共享数据块 ----
    # 兼容两种契约 schema：旧 {share_data, share_data_type, publisher_modules, subscriber_modules}
    # 与冻结契约 {name, type, writer, readers}。分类维度为「背后承载类型是否已定义」。
    for d in cmc.get('dsc', []) or []:
        data_item = d.get('share_data') or d.get('name')
        if not data_item:
            continue
        type_name = d.get('share_data_type') or d.get('type') or ''
        # ISSUE-11 兜底：type 非 C 标识符（如中文描述）不入共享类型索引——上游
        # mapping-validate 已强校验，此处防旧数据/绕过路径再污染 md 对比
        if type_name and not re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', str(type_name)):
            print(f"⚠ DSC-TYPE-IRREGULAR: {data_item} type='{type_name}' 非 C 标识符，"
                  f"跳过该条 dsc_table 提取（先修 mapping dsc_items[].type）", file=sys.stderr)
            continue
        publishers = d.get('publisher_modules')
        if publishers is None:
            w = d.get('writer')
            publishers = [w] if isinstance(w, str) else (w or [])
        subscribers = d.get('subscriber_modules')
        if subscribers is None:
            subscribers = d.get('readers') or []
        # 按背后类型判定定义状态；类型缺失时退化为按数据项名判定
        probe = type_name or data_item
        loc = _find_type_definition(probe, headers)
        mods = sorted(set(publishers + subscribers))
        rec = {
            "name": data_item,
            "type_name": type_name,
            "kind": "dsc_block(" + (type_name or '结构体') + ")",
            "origin": "dsc_table",
            "ref_modules": mods,
            "publisher_modules": publishers,
            "subscriber_modules": subscribers,
            "description": d.get('description') or d.get('desc') or '',
        }
        if loc and loc != 'platform_base_type':
            rec["definition_status"] = "existing"
            rec["definition_at"] = loc
            existing_defs.append(rec)
        else:
            rec["definition_status"] = "new"
            rec["suggested_header"] = _suggest_dsc_header(publishers)
            new_defs.append(rec)
    # ---- 来源③：message_bus（SW-ARCH 无表则记上游缺口）----
    mb = cmc.get('message_bus', []) or []
    upstream_gaps = []
    if not mb:
        upstream_gaps.append({
            "item": "message_bus",
            "status": "upstream_missing",
            "reason": "SW-ARCH 未生成 yxspec:table:message_bus 语义表；消息总线公共定义需上游 SWE.2（软件架构设计）阶段补充。",
        })
    else:
        undeclared_payload_ids = []  # payload 未声明的消息（payload='-'或空），聚合记入 upstream_gaps
        for m in mb:
            payload = (m.get('payload_type') or '').strip()
            if not payload or payload == '-':
                # 无 payload 结构体的消息不产生待定义类型，但「未声明」与「真无 payload」语义须区分：
                # 聚合记入 upstream_gaps 供上游确认（R5），不再静默 continue 吞掉。
                mid = m.get('message_id') or m.get('id') or '?'
                undeclared_payload_ids.append(mid)
                continue
            name = payload
            loc = _find_type_definition(name, headers)
            rec = {
                "name": name,
                "kind": "message_payload",
                "origin": "message_bus_table",
                "message_id": m.get('message_id'),
                "ref_modules": sorted(set(m.get('publisher_modules', []) + m.get('subscriber_modules', []))),
            }
            if loc and loc != 'platform_base_type':
                rec["definition_status"] = "existing"
                rec["definition_at"] = loc
                existing_defs.append(rec)
            else:
                rec["definition_status"] = "new"
                new_defs.append(rec)
        # message_bus 表存在但有 payload 未声明消息 → 单条聚合缺口（item 须 identifier-safe token，
        # MSG-ID 只进 reason 文本，规避 _validate_shared_types_three_zones 的 `[a-zA-Z_]\w*` 对账正则）
        if undeclared_payload_ids:
            upstream_gaps.append({
                "item": "message_bus_payload",
                "status": "payload_undeclared",
                "reason": "以下消息未声明 payload 结构体，需上游确认「真无 payload」或回填类型：" + ", ".join(undeclared_payload_ids),
            })

    result = {
        "schema": "yxspec.sw-shared-types-classify/v1",
        "spec_id": args.spec_id,
        "generated_at": _now(),
        "sources": {
            "plan": str(args.plan),
            "contract": str(args.contract) if args.contract else "",
            "src_root": str(args.src_root),
            "headers_scanned": len(headers),
        },
        "summary": {
            "new_count": len(new_defs),
            "existing_count": len(existing_defs),
            "upstream_gap_count": len(upstream_gaps),
        },
        "new_definitions": new_defs,
        "existing_shared_types": existing_defs,
        "upstream_gaps": upstream_gaps,
    }
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(Path(args.out), json.dumps(result, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({"ok": True, "out": str(args.out), "summary": result["summary"]},
                         ensure_ascii=False, indent=2 if args.pretty else None))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
    return ExitCode.SUCCESS


# 平台基础类型（不应纳入 sw-shared-types 索引）
PLATFORM_BASE_TYPES = frozenset({
    "INT8U", "INT16U", "INT32U", "INT8S", "INT16S", "INT32S",
    "UINT8", "UINT16", "UINT32",
    "BOOLEAN", "VOID", "FLOAT", "DOUBLE",
})


def _validate_shared_types_three_zones(md_path: Path, classify_path: Path):
    """共享类型三区一致性核心校验（helper）。

    三项校验：
      1. md 含 classify 没有的类型 → spurious_types_in_md（手工臆造）
      2. classify 含 md 没有的类型 → missing_types_in_md（渲染遗漏）
      3. md 含平台基础类型 → platform_types_in_md（不应纳入共享类型索引）

    Returns:
        (status, payload) 其中 status ∈ {"pass", "fail", "error"}
    """
    if not classify_path.exists():
        return "error", {"error": f"classify JSON 不存在: {classify_path}"}
    if not md_path.exists():
        return "error", {"error": f"sw-shared-types.md 不存在: {md_path}"}

    classify = json.loads(classify_path.read_text(encoding="utf-8"))
    md_text = md_path.read_text(encoding="utf-8")

    md_types = set()
    for line in md_text.splitlines():
        if line.strip().startswith('|'):
            # 字符集须覆盖 type name 的合法特殊字符：/ 与空格(多宏并列) . (枚举命名空间) () (宏参数列表) , - 。
            # 早期版本仅 [a-zA-Z0-9_/ ]，导致含 () 或 . 的 name（如 "BMS alarm bit macros (...)" / "VCS.ANTITHEFT_CTL_E"）
            # 在特殊字符处截断、无法到达闭合反引号，被误报 missing_types_in_md（GATE-SHARED-TYPES 误报修复）。
            # MPU 轨 C++ 限定名（如 McuCanData::CanFrame）含 ':'，须纳入字符集，否则渲染正确也误报遗漏
            # 仅取首列（类型名列）：defined_in 等列含 `path/file.h:行号`，不是类型名，不计入
            first_cell = line.strip().strip("|").split("|")[0]
            md_types.update(re.findall(r"`([a-zA-Z_][a-zA-Z0-9_/ .(),\-:]*)`", first_cell))

    classify_types = set()
    for item in classify.get("new_definitions", []):
        if isinstance(item, dict):
            _t = item.get("type_name") or item.get("name")
            if _t:
                classify_types.add(_t)
    for item in classify.get("existing_shared_types", []):
        if isinstance(item, dict):
            _t = item.get("type_name") or item.get("name")
            if _t:
                classify_types.add(_t)
    for item in classify.get("upstream_gaps", []):
        if isinstance(item, dict) and "item" in item:
            classify_types.add(item["item"])

    violations = []
    spurious = md_types - classify_types
    if spurious:
        violations.append({
            "type": "spurious_types_in_md",
            "types": sorted(spurious),
            "fix": "删除 md 中的手工臆造类型，全部类型必须来自 classify JSON",
        })
    missing = classify_types - md_types
    if missing:
        violations.append({
            "type": "missing_types_in_md",
            "types": sorted(missing),
            "fix": "重跑 sw-shared-types.md 三区渲染",
        })
    leaked = md_types & PLATFORM_BASE_TYPES
    if leaked:
        violations.append({
            "type": "platform_types_in_md",
            "types": sorted(leaked),
            "fix": "平台基础类型不应纳入 sw-shared-types 索引",
        })

    status = "pass" if not violations else "fail"
    return status, {
        "violations": violations,
        "summary": {
            "md_types": len(md_types),
            "classify_types": len(classify_types),
            "violations_count": len(violations),
        },
    }


def cmd_shared_types_validate(args):
    """校验 sw-shared-types.md 与 classify JSON 一致。"""
    md_path = Path(args.sw_shared_types)
    classify_path = Path(args.sw_shared_types_classify)

    status, payload = _validate_shared_types_three_zones(md_path, classify_path)

    if status == "error":
        out = {
            "schema": "yxspec.shared-types-validate/v1",
            "ok": False,
            "status": "error",
            "error": payload["error"],
        }
        print(json.dumps(out, ensure_ascii=False, indent=2 if args.pretty else None))
        return ExitCode.FILE_NOT_FOUND

    out = {
        "schema": "yxspec.shared-types-validate/v1",
        "ok": status == "pass",
        "status": status,
        "violations": payload["violations"],
        "summary": payload["summary"],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2 if args.pretty else None))
    return ExitCode.SUCCESS if status == "pass" else ExitCode.INVALID_ARGS


def _parse_modules_arg(args):
    values = []
    if getattr(args, 'modules', None):
        values.extend(x.strip() for x in args.modules.split(',') if x.strip())
    if getattr(args, 'modules_json', None):
        data = json.loads(Path(args.modules_json).read_text(encoding='utf-8'))
        for item in data.get('modules', []) or []:
            mid = item.get('module_id') or item.get('id')
            name = item.get('module_name') or item.get('name') or ''
            if mid:
                values.append(f"{mid}:{name}" if name else mid)
    modules = []
    for raw in values:
        if ':' in raw:
            mid, name = raw.split(':', 1)
        else:
            mid, name = raw, ''
        mid = _normal_mod_id(mid)
        if mid:
            modules.append({'module_id': mid, 'module_name': name.strip()})
    seen = set()
    uniq = []
    for item in sorted(modules, key=lambda x: x['module_id']):
        if item['module_id'] not in seen:
            uniq.append(item)
            seen.add(item['module_id'])
    return uniq


def _api_id_plan_result(args):
    _validate_sw_if_layout_path(args.if_index, 'if_index')
    warnings = []
    if not Path(args.if_index).exists():
        rows = []
        warnings.append('if_index_not_found_first_generation')
    else:
        rows, _ = _load_all_api_rows(args.if_index, None)
    used = {row['api_num'] for row in rows}
    max_existing = max(used) if used else 0
    start = args.start if args.start is not None else max_existing + 1
    while start in used:
        start += 1
    modules = _parse_modules_arg(args)
    planned = []
    cursor = start
    for item in modules:
        planned.append({
            'module_id': item['module_id'],
            'module_name': item.get('module_name', ''),
            'id_range_start': _api_id(cursor),
            'id_range_end': _api_id(cursor + args.block_size - 1),
        })
        cursor += args.block_size
    return {
        'ok': True,
        'status': 'pass',
        'max_existing_api': _api_id(max_existing) if max_existing else None,
        'start': _api_id(start),
        'block_size': args.block_size,
        'modules': planned,
        'warnings': warnings,
    }


def cmd_api_id_plan(args):
    try:
        payload = _api_id_plan_result(args)
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        _json_payload({'ok': False, 'status': 'error', 'errors': [_quality_error('load_error', 'api-id-plan', str(exc), 'P0')]}, args.pretty)
        return ExitCode.FILE_NOT_FOUND
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(out, json.dumps(payload, ensure_ascii=False, indent=2))
    _json_payload(payload, args.pretty)
    return ExitCode.SUCCESS


def _api_id_validate_result(args):
    _validate_sw_if_layout_path(args.if_index, 'if_index')
    _validate_sw_if_layout_path(args.if_dir, 'if_dir')
    index_rows, mod_rows = _load_all_api_rows(args.if_index, args.if_dir)
    signatures = _load_if_mod_signatures(args.if_dir)
    errors = []
    warnings = []

    # MPU(C++)轨：重复判定按 (module_id, api_id) 分组——不同模块的同名函数（如各进程 Init/DoWork）
    # 不是重复；仅同一模块内同一 api_id/函数名出现多次才是真重复。
    by_index_id = {}
    for row in index_rows:
        by_index_id.setdefault((row.get('module_id'), row['api_id']), []).append(row)
    for key, rows in sorted(by_index_id.items(), key=lambda kv: str(kv[0])):
        if len(rows) > 1:
            _mid, api_id = key
            errors.append(_quality_error(
                'duplicate_api_id', api_id,
                'SW-IF INDEX 中 API ID 重复（同模块内）',
                rows=[{'source': r['source'], 'line': r['line'], 'module_id': r.get('module_id'), 'function': r.get('function')} for r in rows],
            ))

    by_mod_key = {(row.get('module_id'), row['api_id'], row['function']) for row in mod_rows if row.get('module_id')}
    index_keys = {(row.get('module_id'), row['api_id'], row['function']) for row in index_rows if row.get('module_id')}
    for key in sorted(by_mod_key - index_keys):
        module_id, api_id, fn = key
        warnings.append(_quality_error('if_mod_api_missing_from_index', api_id, 'IF-MOD API 未在 INDEX 中找到', 'P1', module_id=module_id, function=fn))
    for key in sorted(index_keys - by_mod_key):
        module_id, api_id, fn = key
        if module_id in {row.get('module_id') for row in mod_rows}:
            errors.append(_quality_error('index_api_missing_from_if_mod', api_id, 'INDEX API 未在对应 IF-MOD 中找到', 'P0', module_id=module_id, function=fn))

    plan_path = getattr(args, 'sw_if_plan', None) or _detect_sw_if_plan_path(args.if_index)
    plan_actions = _load_sw_if_plan_actions(plan_path)
    mod_action_by_key = {(row.get('module_id'), row['function']): row for row in mod_rows}
    for row in index_rows + mod_rows:
        action = (row.get('interface_action') or '').strip().lower()
        if action and action not in VALID_INTERFACE_ACTIONS:
            errors.append(_quality_error(
                'invalid_interface_action',
                row.get('api_id') or row.get('source'),
                '接口级状态只允许 retain / evolve / new',
                'P0',
                module_id=row.get('module_id'),
                function=row.get('function'),
                actual=action,
                allowed=sorted(VALID_INTERFACE_ACTIONS),
                source=row.get('source'),
                line=row.get('line'),
            ))
    for row in index_rows:
        key = (row.get('module_id'), row.get('function'))
        index_action = (row.get('interface_action') or '').strip().lower()
        mod_action = ((mod_action_by_key.get(key) or {}).get('interface_action') or '').strip().lower()
        plan_action = ((plan_actions.get(key) or {}).get('interface_action') or '').strip().lower()
        observed = {
            name: action for name, action in (
                ('SW-IF-INDEX', index_action),
                ('IF-MOD', mod_action),
                ('sw-if-plan', plan_action),
            ) if action
        }
        if len(set(observed.values())) > 1:
            errors.append(_quality_error(
                'interface_action_mismatch',
                row.get('api_id') or row.get('source'),
                '同一 API 的接口级状态在 SW-IF-INDEX / IF-MOD / sw-if-plan 中不一致',
                'P0',
                module_id=row.get('module_id'),
                function=row.get('function'),
                actions=observed,
                source=row.get('source'),
                line=row.get('line'),
            ))

    for row in mod_rows:
        fn = row.get('function') or ''
        if re.search(r'_api(?:_\d+)?$', fn):
            errors.append(_quality_error(
                'placeholder_api_name', row['api_id'],
                '正式 SW-IF 不允许使用 *_api / *_api_N 占位式函数名',
                'P0',
                module_id=row.get('module_id'),
                function=fn,
                source=row.get('source'),
                line=row.get('line'),
            ))
        sig = (signatures.get((row.get('module_id'), fn)) or {}).get('signature', '')
        if re.search(r'const\s+void\s*\*\s*request', sig):
            errors.append(_quality_error(
                'generic_request_signature', row['api_id'],
                '正式 SW-IF 不允许使用 const void *request 泛型请求参数',
                'P0',
                module_id=row.get('module_id'),
                function=fn,
                signature=sig,
                source=(signatures.get((row.get('module_id'), fn)) or {}).get('source') or row.get('source'),
                line=row.get('line'),
            ))

    ranges = _load_allocation_ranges(getattr(args, 'allocation_json', None))
    if ranges:
        for row in mod_rows:
            if row.get('api_num') is None:
                continue
            module_id = row.get('module_id')
            if module_id not in ranges:
                warnings.append(_quality_error('missing_api_allocation', row['api_id'], '模块缺少 API 分配范围', 'P1', module_id=module_id))
                continue
            lo, hi = ranges[module_id]
            if not (lo <= row['api_num'] <= hi):
                errors.append(_quality_error(
                    'api_id_out_of_range', row['api_id'],
                    'API ID 超出 orchestrator 分配范围',
                    module_id=module_id,
                    expected=f"{_api_id(lo)}~{_api_id(hi)}",
                    actual=row['api_id'],
                    source=row['source'],
                    line=row['line'],
                ))

    return {
        'ok': not errors,
        'status': _quality_status(errors),
        'index_api_count': len(index_rows),
        'if_mod_api_count': len(mod_rows),
        'errors': errors,
        'warnings': warnings,
    }


def cmd_api_id_validate(args):
    try:
        payload = _api_id_validate_result(args)
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        _json_payload({'ok': False, 'status': 'error', 'errors': [_quality_error('load_error', 'api-id-validate', str(exc), 'P0')]}, args.pretty)
        return ExitCode.FILE_NOT_FOUND
    _json_payload(payload, args.pretty)
    return _quality_rc(payload['errors'])


def cmd_layout_check(args):
    root = Path(args.root)
    spec = args.spec
    phase = args.phase

    # canonical 小写布局优先；legacy 大写布局作为过渡兼容
    arch_dir = root / 'project' / 'specs' / 'sw-arch'
    if_dir = arch_dir / 'sw-if'
    legacy_arch_dir = root / 'project' / 'specs' / 'SW-ARCH'
    legacy_if_dir = legacy_arch_dir / 'SW-IF'
    extracted_arch_dir = root / 'project' / 'inputs' / 'extracted' / 'swe-arch'

    errors = []
    required = []

    def require_any(code, detail, *candidates):
        resolved = None
        for candidate in candidates:
            if candidate.exists():
                resolved = candidate
                break
        expected = candidates[0]
        required.append(_norm_path_text(resolved or expected))
        if resolved is None:
            errors.append(_layout_error(code, _norm_path_text(expected), detail))

    if phase in ('post-arch', 'full'):
        require_any(
            'missing_sw_arch_file',
            'swe-arch 完成后必须存在 SW-ARCH 主文档',
            arch_dir / f'sw-arch-{spec}.md',                  # 单份（向后兼容）
            arch_dir / 'mcu' / f'sw-arch-{spec}-mcu.md',      # 双轨 MCU（M33）
            arch_dir / 'mpu' / f'sw-arch-{spec}-mpu.md',      # 双轨 MPU（M33）
            legacy_arch_dir / f'SW-ARCH-{spec}.md',
        )
        require_any(
            'missing_arch_mapping',
            'swe-arch 完成后必须存在冻结的 mod-swr-mapping.json',
            extracted_arch_dir / 'mod-swr-mapping.json',
            extracted_arch_dir / 'mcu' / 'mod-swr-mapping.json',   # 双轨（M33）
            extracted_arch_dir / 'mpu' / 'mod-swr-mapping.json',
        )
        require_any(
            'missing_arch_framework_preview',
            'swe-arch 完成后必须存在架构框架预览',
            extracted_arch_dir / 'sw-arch-framework-preview.md',
            extracted_arch_dir / 'mcu' / 'sw-arch-framework-preview.md',  # 双轨（M33）
            extracted_arch_dir / 'mpu' / 'sw-arch-framework-preview.md',
        )

    if phase in ('post-if', 'full'):
        require_any(
            'missing_shared_types',
            'swe-arch-if 完成后必须存在 sw-shared-types.md',
            arch_dir / 'sw-shared-types.md',
            arch_dir / 'mpu' / 'sw-shared-types.md',   # 双轨（M33）
            arch_dir / 'mcu' / 'sw-shared-types.md',
            legacy_arch_dir / 'SW-SHARED-TYPES.md',
        )
        require_any(
            'missing_if_index',
            'swe-arch-if 完成后必须存在 SW-IF INDEX',
            if_dir / f'sw-if-{spec}-index.md',
            arch_dir / 'mpu' / 'sw-if' / f'sw-if-{spec}-index.md',   # 双轨（M33）
            arch_dir / 'mcu' / 'sw-if' / f'sw-if-{spec}-index.md',
            legacy_if_dir / f'SW-IF-{spec}-INDEX.md',
        )
        # 双轨：IF-MOD 可能落在 sw-if / mpu/sw-if / mcu/sw-if 任一
        _if_dirs = [if_dir, arch_dir / 'mpu' / 'sw-if', arch_dir / 'mcu' / 'sw-if']
        if_mod_files = [p for d in _if_dirs for p in d.glob(f'sw-if-{spec}-if-mod-*.md')]
        legacy_if_mod_files = list(legacy_if_dir.glob(f'SW-IF-{spec}-IF-MOD*.md'))
        _if_mod_glob = next((d for d in _if_dirs if any(d.glob(f'sw-if-{spec}-if-mod-*.md'))), if_dir)
        required.append(_norm_path_text(if_mod_files[0] if if_mod_files else _if_mod_glob / f'sw-if-{spec}-if-mod-*.md'))
        if not if_mod_files and not legacy_if_mod_files and not args.allow_no_if_mod:
            errors.append(_layout_error(
                'missing_if_mod_files',
                _norm_path_text(_if_mod_glob / f'sw-if-{spec}-if-mod-*.md'),
                'swe-arch-if 完成后至少应存在一个 IF-MOD 文档；若无 evolve/new 模块，请传 --allow-no-if-mod 并在任务记录中说明 retain-only',
            ))

    if phase == 'full':
        # snapshot.md / snapshot.json 已从 swe-arch-if 中移除（孤儿产物，零消费）
        # 故 full 阶段不再要求 snapshot 存在；layout-check 仅校验主架构文档与 IF 产物齐套
        pass

    # pre 阶段只做布局污染检查；post 阶段在此基础上增加阶段产物齐套检查。
    all_legacy_paths = set()
    for pat in (f'SW-IF-{spec}*.md', f'sw-if-{spec}*.md'):
        all_legacy_paths.update((root / 'project' / 'specs').glob(pat))
    legacy_top_dir = root / 'project' / 'specs' / 'SW-IF'
    legacy_lower_dir = root / 'project' / 'specs' / 'sw-if'
    for path in sorted(all_legacy_paths):
        errors.append(_layout_error('legacy_sw_if_file', _norm_path_text(path), '禁止旧顶层 SW-IF 文件'))
    if legacy_top_dir.exists() and any(legacy_top_dir.glob('*.md')):
        errors.append(_layout_error('legacy_sw_if_dir', _norm_path_text(legacy_top_dir), '禁止旧 project/specs/SW-IF 目录继续承载文档'))
    if legacy_lower_dir.exists() and any(legacy_lower_dir.glob('*.md')):
        errors.append(_layout_error('legacy_sw_if_dir', _norm_path_text(legacy_lower_dir), '禁止旧 project/specs/sw-if 目录继续承载文档'))

    payload = {
        'ok': not errors,
        'status': 'pass' if not errors else 'fail',
        'phase': phase,
        'spec': spec,
        'root': _norm_path_text(root),
        'required': required,
        'errors': errors,
    }
    _json_payload(payload, args.pretty)
    return ExitCode.SUCCESS if not errors else ExitCode.BASELINE_FROZEN_VIOLATION


# ============================================================================
# list-modules + extract-common：ARCH 驱动编码 plan 的两条事实抽取入口
# ============================================================================

# §14 反向追溯矩阵行：| SW-SRS-yyyy-nnn-SWR-XXX-NNNN | 标题 | MOD-NNN xxx, ... | 实现 (xxx) | ...
SECTION14_HEADING_RE = re.compile(r'^##\s+14\.\s', re.MULTILINE)
SECTION15_HEADING_RE = re.compile(r'^##\s+15\.\s', re.MULTILINE)


def parse_section14_reverse(arch_text):
    """§14 反向追溯矩阵 → {swr_id: {primary_mod, secondary_mods[], title}}。

    primary_mod 来源「实现方式」列里 `实现 (xxx)` 的模块名 → 反查模块清单换 MOD-ID；
    secondary_mods = 「实现模块」列内全部 MOD-NNN 减去 primary。
    """
    m_start = SECTION14_HEADING_RE.search(arch_text)
    if not m_start:
        return {}
    tail = arch_text[m_start.end():]
    m_end = SECTION15_HEADING_RE.search(tail)
    end = m_start.end() + (m_end.start() if m_end else len(tail))
    section = arch_text[m_start.start():end]

    out = {}
    for line in section.split('\n'):
        line_s = line.strip()
        if not line_s.startswith('|'):
            continue
        if 'SWR-' not in line_s:
            continue
        cells = [c.strip() for c in line_s.split('|')]
        if len(cells) < 5:
            continue
        # cells: ['', SW-SRS-...-SWR-XXX-NNNN, 标题, MOD-NNN xxx, 实现方式, 验证方法, 状态, '']
        m_id = re.search(r'(SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4})', cells[1])
        if not m_id:
            continue
        swr_id = m_id.group(1)
        title = cells[2]
        modules_cell = cells[3]
        impl_cell = cells[4]

        # 「实现模块」列：MOD-NNN name, MOD-NNN name, ... 或仅 MOD-NNN, MOD-NNN
        # name 可选：name 缺失时返回 (ID, '')，仍可参与 secondary 收集
        mod_pairs = re.findall(
            r'(MOD-\d{3})(?:\s+([A-Za-z_][\w]*))?(?=[\s,，]|$)',
            modules_cell)
        if not mod_pairs:
            # 兜底：只抓 MOD-ID
            mod_pairs = [(m, '') for m in re.findall(r'MOD-\d{3}', modules_cell)]

        # 「实现方式」列：实现 (xxxxx)
        primary_match = re.search(r'实现\s*[（(]([^）)]+)[）)]', impl_cell)
        primary_mod_name = primary_match.group(1).strip() if primary_match else None

        primary_mod_id = None
        if primary_mod_name:
            for mid, mname in mod_pairs:
                if mname == primary_mod_name:
                    primary_mod_id = mid
                    break
            # 名字未对上时 fallback 取第一个
            if not primary_mod_id and mod_pairs:
                primary_mod_id = mod_pairs[0][0]

        secondary = [mid for mid, _ in mod_pairs if mid != primary_mod_id]
        out[swr_id] = {
            "primary_mod": primary_mod_id,
            "secondary_mods": secondary,
            "title": title,
        }
    return out


def parse_assembly_sequence(arch_text):
    """§5.1.3 装配序列 → {app_main: {file, function, order[]}, fw_main: {...}}.

    解析代码块（```fence 内）形如：
      FUNC 层装配序列:
        #1 core_msg      → #2 comm_uart   → ...
      APP 装配序列（app/app_main.c::load_app_modules）:
        #1 storemgr      → #2 bms         → ...
    """
    out = {
        "app_main": {"file": "", "function": "", "order": []},
        "fw_main": {"file": "", "function": "", "order": []},
    }
    m_start = re.search(r'^####\s+5\.1\.3\s', arch_text, re.MULTILINE)
    if not m_start:
        return out
    tail = arch_text[m_start.end():]
    m_end = re.search(r'^####\s+5\.1\.[4-9]\s', tail, re.MULTILINE)
    end_idx = m_start.end() + (m_end.start() if m_end else len(tail))
    section = arch_text[m_start.start():end_idx]

    # FUNC 段：从 "FUNC 装配序列" 到 "APP 装配序列" 之前或 ``` 之前
    m_func = re.search(
        r'FUNC\s+装配序列\s*[（(]([^）)]+)[）)]\s*[:：]\s*\n(.+?)(?=APP\s+装配序列|^```|\Z)',
        section, re.DOTALL | re.MULTILINE)
    if m_func:
        loc = m_func.group(1).strip()
        if '::' in loc:
            file_path, func = loc.split('::', 1)
            out["fw_main"]["file"] = file_path.strip()
            out["fw_main"]["function"] = func.strip()
        for mn in re.finditer(r'#\d+\s+(\w+)', m_func.group(2)):
            out["fw_main"]["order"].append(mn.group(1))

    # APP 段：从 "APP 装配序列" 到 ``` 之前或下一段标题之前
    m_app = re.search(
        r'APP\s+装配序列\s*[（(]([^）)]+)[）)]\s*[:：]\s*\n(.+?)(?=^```|^\*\*顺序约束|^###|\Z)',
        section, re.DOTALL | re.MULTILINE)
    if m_app:
        loc = m_app.group(1).strip()
        if '::' in loc:
            file_path, func = loc.split('::', 1)
            out["app_main"]["file"] = file_path.strip()
            out["app_main"]["function"] = func.strip()
        for mn in re.finditer(r'#\d+\s+(\w+)', m_app.group(2)):
            out["app_main"]["order"].append(mn.group(1))

    return out


def parse_pp_recsave_summary(arch_text):
    """§5.3.3 当前项目 PP/RECSAVE 新增清单 → [{owner_module, pp_count, recsave_count, ...}]."""
    m_start = re.search(r'^####\s+5\.3\.3\s', arch_text, re.MULTILINE)
    if not m_start:
        return []
    tail = arch_text[m_start.end():]
    m_end = re.search(r'^####\s+5\.3\.[4-9]\s', tail, re.MULTILINE)
    end = m_start.end() + (m_end.start() if m_end else len(tail))
    section = arch_text[m_start.start():end]

    out = []
    for line in section.split('\n'):
        line_s = line.strip()
        if not line_s.startswith('|') or 'MOD-' not in line_s:
            continue
        cells = [c.strip() for c in line_s.split('|')]
        if len(cells) < 5:
            continue
        # | 调用模块 | 新增 PP 参数 | 新增 RECSAVE | 影响的存储模块 |
        m_mod = re.match(r'MOD-(\d{3})\s*[（(]?([^)）]*)[）)]?', cells[1])
        if not m_mod:
            continue
        owner_module = f'MOD-{m_mod.group(1)}'
        owner_name = (m_mod.group(2) or '').strip()
        pp_text = cells[2]
        recsave_text = cells[3]

        def _first_int(s):
            m = re.search(r'(\d+)', s or '')
            return int(m.group(1)) if m else 0

        pp_count = _first_int(pp_text)
        # "0" / "无" / "—" 视为零
        if re.fullmatch(r'\s*(0|无|—|-)\s*', pp_text or ''):
            pp_count = 0
        recsave_count = _first_int(recsave_text)
        if re.fullmatch(r'\s*(0|无|—|-)\s*', recsave_text or ''):
            recsave_count = 0
        out.append({
            "owner_module": owner_module,
            "owner_name": owner_name,
            "pp_count": pp_count,
            "pp_hint": pp_text,
            "recsave_count": recsave_count,
            "recsave_hint": recsave_text,
        })
    return out


def infer_module_type(mod, proto_anchor_keywords=None, protocol_signal=False):
    """推断 module_type（protocol / mixed / pp_user / plain_logic）。

    协议交互判定有两个独立来源，任一命中即至少为 mixed：
      1. proto_anchor_keywords：由 _harvest_proto_keywords 从 duty + SWR 标题
         提取的命令码/协议 token（0x.. / A/B/C 码型），不依赖硬编码关键词表。
      2. protocol_signal：来自 module_catalog 的 quality_decisions.C5.answer=是
         （字段全取自协议原文），由 LLM 在映射阶段提取，比 duty 文本正则更可靠——
         可命中 duty 文本中不含命令码 token 但确属协议处理的模块。

    进一步区分 protocol 与 mixed 交给 plan-worker W3 语义判定（module_type
    仅作提示，不是终判）。

    proto_anchor_keywords: 来自 parse_protocol_doc_anchors_in_section6()
        的 doc_keywords 列表；非空即表示该模块存在协议命令码/协议 token。
    protocol_signal: 来自 _protocol_signal_from_catalog()，True 表示 catalog
        已声明该模块处理协议字段。
    """
    duty = mod.get("duty") or ""

    # 协议信号（命令码 token 或 catalog 结构化声明）→ 存在协议交互
    if proto_anchor_keywords or protocol_signal:
        return "mixed"

    # PP/RECSAVE 参数管理模块
    if 'PP' in duty and ('参数' in duty or 'RECSAVE' in duty):
        return "pp_user"

    return "plain_logic"


def _protocol_signal_from_catalog(catalog):
    """从 module_catalog 提取每模块的协议信号（quality_decisions.C5.answer == 是）。

    C5=是 表示「模块字段全取自协议原文」，是判定协议模块的精确信号（取值 是/否，
    与 gen_sw_arch 一致）。返回 {module_id: bool}。
    """
    out = {}
    for mid, entry in (catalog or {}).items():
        if not isinstance(entry, dict):
            continue
        c5 = (entry.get("quality_decisions") or {}).get("C5") or {}
        out[mid] = c5.get("answer") == "是"
    return out


def find_arch_anchor_line(arch_text, module_id):
    """模块清单表格中首次出现该模块的行号（1-based）。

    优先在 module_catalog 语义块内定位（非章节号/非魔法字符串耦合）；
    语义块缺失时退回全文扫描表格行。
    """
    lines = arch_text.split('\n')
    start_re = re.compile(r'<!--\s*yxspec:block:module_catalog\s*-->', re.IGNORECASE)
    end_re = re.compile(r'<!--\s*yxspec:endblock:module_catalog\s*-->', re.IGNORECASE)
    in_block = False
    block_seen = False
    for i, line in enumerate(lines, 1):
        if start_re.search(line):
            in_block = True
            block_seen = True
            continue
        if end_re.search(line):
            in_block = False
            continue
        if in_block and module_id in line and '|' in line:
            return i
    if block_seen:
        return 0
    # 语义块缺失：退回全文表格行扫描（不强制魔法字符串）
    for i, line in enumerate(lines, 1):
        if module_id in line and '|' in line:
            return i
    return 0


def guess_module_id_macro(mod_name, layer):
    """按命名约定推断 module_id 宏名。"""
    name_upper = (mod_name or "").upper()
    if layer == "APP":
        return f"APP_MODULE_ID_{name_upper}"
    return f"FUNC_MODULE_ID_{name_upper}"


def _harvest_proto_keywords(text):
    """从 duty 或 SWR 标题抽命令码、协议 token、包/帧关键词。"""
    keywords = []
    for m in re.finditer(r'\b[A-Z][A-Z0-9_]{1,}(?:/[A-Z0-9_]+)+\b', text):
        keywords.append(m.group(0))
    for m in re.finditer(r'0x[0-9A-Fa-f]{2,4}', text):
        keywords.append(m.group(0))
    for m in re.finditer(r'([A-Z]{2,}[一-鿿]*(?:协议|报文|[包帧]))', text):
        kw = m.group(1).strip()
        if 2 <= len(kw) <= 30:
            keywords.append(kw)
    return keywords


def parse_protocol_doc_anchors_in_section6(arch_text, mods, swr_titles_by_mod=None):
    """模块 duty 字段 + SWR 标题兜底，grep 协议文档线索。

    duty 单行只能反映模块"职责一句话"，常因措辞抽象漏掉协议关键词。
    增加 SWR 标题兜底后，只要任一关联 SWR 标题命中命令码、协议 token、
    包/帧等线索，本模块即被纳入 protocol_doc_anchors，下游 spawn 参数
    组装时据此匹配协议原文候选。

    swr_titles_by_mod: {module_id: [swr_title, ...]}，缺失时降级为仅扫 duty。
    """
    out = []
    swr_titles_by_mod = swr_titles_by_mod or {}
    for mid, mod in mods.items():
        duty = mod.get("duty") or ""
        keywords = _harvest_proto_keywords(duty)
        title_blob = " ".join(swr_titles_by_mod.get(mid) or [])
        if title_blob:
            keywords.extend(_harvest_proto_keywords(title_blob))
        if keywords:
            seen, dedup = set(), []
            for k in keywords:
                if k not in seen:
                    seen.add(k)
                    dedup.append(k)
            out.append({
                "module_id": mid,
                "module_name": mod.get("name"),
                "doc_keywords": dedup[:15],
            })
    return out


def _emit_json(result, args):
    output = json.dumps(result, ensure_ascii=False,
                        indent=2 if args.pretty else None)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(Path(args.out), output)
        if getattr(args, 'pretty', False):
            return output
    print(output)
    return output


def _spec_id_from_arch(arch_file, override=None):
    """spec_id 优先取 override，否则从 SW-ARCH-{spec}.md 文件名提取。"""
    if override:
        return override
    m = re.search(r'(?i)sw-arch-(.+)\.md$', Path(arch_file).name)
    return m.group(1) if m else ""


def cmd_list_modules(args):
    arch_path = Path(args.arch_file)
    if not arch_path.exists():
        print(f"FATAL: SW-ARCH not found: {arch_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    arch_text = arch_path.read_text(encoding='utf-8')

    try:
        mods = parse_modules(arch_text)
        deps, rev_deps, _dep_src = parse_deps_semantic(arch_text)
        if not deps:
            # 兜底：语义块缺失时退回旧章节解析（不作为主路径）
            deps, rev_deps = parse_deps(arch_text)
        assembly = parse_assembly_sequence_flexible(arch_text)
        section14 = parse_section14_reverse(arch_text) if args.include_section14_coimpl else {}
    except Exception as e:
        print(f"FATAL: parse error: {e}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    targets = None
    if args.module_action and args.module_action.lower() != 'all':
        targets = set(args.module_action.split(','))

    # 协议锚点 → module_type 回灌：duty 关键词匹配不够可靠，
    # 复用 protocol_doc_anchors 的结构化信号（SWR 标题中的命令码/协议 token）
    proto_anchors = parse_protocol_doc_anchors_in_section6(arch_text, mods)
    proto_kw_map = {a["module_id"]: a.get("doc_keywords", []) for a in proto_anchors}

    # module_catalog 结构化协议信号（quality_decisions.C5.answer=是）：命令码 token 正则
    # 漏判协议模块时的可靠补充。
    catalog_signal_map = _protocol_signal_from_catalog(
        (_read_json_file(args.mapping) or {}).get("module_catalog")
    )

    out_modules = []
    spec_id = _spec_id_from_arch(args.arch_file, args.spec)
    for mid, mod in mods.items():
        action = mod["baseline_action"]
        if targets and action not in targets:
            continue

        layer = mod["layer"]
        primary_swrs = _expand_swr_range(mod.get("parent_req") or "")

        # co-impl：§14 把本模块列入 secondary 但 primary 不是本模块
        coimpl = []
        for sid, info in section14.items():
            if sid in primary_swrs:
                continue
            if mid in (info.get("secondary_mods") or []):
                coimpl.append({
                    "id": sid,
                    "primary_mod": info.get("primary_mod"),
                    "title": info.get("title"),
                })

        upstream_mods = sorted({
            mods[d["callee_id"]]["name"]
            for d in deps.get(mid, [])
            if d.get("callee_id") in mods
        })
        downstream_callers = sorted({
            mods[d["caller_id"]]["name"]
            for d in rev_deps.get(mid, [])
            if d.get("caller_id") in mods
        })

        arch_anchor = f"sw-arch-{spec_id}.md module_catalog:{mid}"
        anchor_line = find_arch_anchor_line(arch_text, mid)

        macro_layer = "APP" if layer == "APP" else "FUNC"
        macro_name = guess_module_id_macro(mod["name"], macro_layer)

        # 装配前置：取装配序列中排在本模块之前的同序列模块（真正的装配序前置语义，
        # 区别于 upstream_modules_hint 的依赖图上游）。新模块未入装配序时为空。
        asm_key = "app_main" if layer == "APP" else "fw_main"
        asm_order = (assembly.get(asm_key) or {}).get("order") or []
        mod_name = mod["name"]
        if mod_name in asm_order:
            assembly_predecessors = asm_order[:asm_order.index(mod_name)]
        else:
            assembly_predecessors = []

        out_modules.append({
            "module_id": mid,
            "module_name": mod["name"],
            "module_action": action,
            "module_type": infer_module_type(
                mod,
                proto_anchor_keywords=proto_kw_map.get(mid),
                protocol_signal=catalog_signal_map.get(mid, False),
            ),
            "layer": layer,
            "parent_module": mod.get("parent"),
            "arch_anchor": arch_anchor,
            "arch_anchor_line": anchor_line,
            "responsibility_oneliner": mod["duty"],
            "swrs_primary": [{"id": s} for s in primary_swrs],
            "swrs_coimpl": coimpl,
            "upstream_modules_hint": upstream_mods,
            "downstream_callers_hint": downstream_callers,
            "assembly_hint": {
                "layer": layer,
                "reg_macro": "MODULE_REGISTER" if layer == "APP" else "MODULE_FUNC_REGISTER",
                "module_id_macro": macro_name,
                "predecessors_required": assembly_predecessors,
            },
        })

    result = {
        "spec_id": spec_id,
        "arch_file": str(arch_path),
        "module_count": len(out_modules),
        "modules": out_modules,
    }
    _emit_json(result, args)
    if args.out and not args.pretty:
        print(f"✓ list-modules: {len(out_modules)} modules → {args.out}")
    return ExitCode.SUCCESS


def cmd_extract_common(args):
    arch_path = Path(args.arch_file)
    if not arch_path.exists():
        print(f"FATAL: SW-ARCH not found: {arch_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    arch_text = arch_path.read_text(encoding='utf-8')

    try:
        mods = parse_modules(arch_text)
        assembly = parse_assembly_sequence(arch_text)
        pp_summary = parse_pp_recsave_summary(arch_text)
        proto_anchors = parse_protocol_doc_anchors_in_section6(
            arch_text, mods)
    except Exception as e:
        print(f"FATAL: parse error: {e}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    def _line_of(pattern):
        for i, line in enumerate(arch_text.split('\n'), 1):
            if re.match(pattern, line):
                return i
        return 0

    section_anchors = {
        "section_5_1_line": _line_of(r'###\s+5\.1\s'),
        "section_5_1_3_line": _line_of(r'####\s+5\.1\.3\s'),
        "section_5_3_line": _line_of(r'###\s+5\.3\s'),
        "section_5_3_3_line": _line_of(r'####\s+5\.3\.3\s'),
        "section_6_line": _line_of(r'##\s+6\.\s'),
        "section_6_1_line": _line_of(r'###\s+6\.1\s'),
        "section_7_3_line": _line_of(r'###\s+7\.3\s'),
        "section_9_5_line": _line_of(r'###\s+9\.5\s'),
        "section_14_line": _line_of(r'##\s+14\.\s'),
    }

    module_id_additions = []
    for mid, mod in mods.items():
        if mod["baseline_action"] not in ("new", "evolve"):
            continue
        macro_layer = "APP" if mod["layer"] == "APP" else "FUNC"
        macro = guess_module_id_macro(mod["name"], macro_layer)
        target_file = ("app_src/app/app_module_id_def.h" if mod["layer"] == "APP"
                       else "app_src/common/module_id_def.h")
        module_id_additions.append({
            "module_id": mid,
            "module_name": mod["name"],
            "layer": mod["layer"],
            "macro_name_guess": macro,
            "target_file": target_file,
            "baseline_action": mod["baseline_action"],
        })

    # 拆分 pp_additions_summary 与 recsave_additions_summary
    pp_additions_summary = [
        {k: v for k, v in item.items()
         if k in ("owner_module", "owner_name", "pp_count", "pp_hint")}
        for item in pp_summary if item.get("pp_count", 0) > 0
    ]
    recsave_additions_summary = [
        {k: v for k, v in item.items()
         if k in ("owner_module", "owner_name", "recsave_count", "recsave_hint")}
        for item in pp_summary if item.get("recsave_count", 0) > 0
    ]

    result = {
        "spec_id": _spec_id_from_arch(args.arch_file, args.spec),
        "arch_file": str(arch_path),
        "section_anchors": section_anchors,
        "assembly_sequence": assembly,
        "module_id_additions": module_id_additions,
        "pp_additions_summary": pp_additions_summary,
        "recsave_additions_summary": recsave_additions_summary,
        "baseline_extensions_candidates": [],
        "protocol_doc_anchors": proto_anchors,
    }
    _emit_json(result, args)
    if args.out and not args.pretty:
        print(f"✓ extract-common: {len(module_id_additions)} module_id_additions, "
              f"{len(pp_additions_summary)} pp, {len(recsave_additions_summary)} recsave, "
              f"{len(proto_anchors)} protocol_anchors → {args.out}")
    return ExitCode.SUCCESS


def cmd_assemble_plan(args):
    """转发到 assemble_plan 模块（完全治本：worker 决策 JSON → 合规 plan）。"""
    import importlib.util
    mod_path = Path(__file__).resolve().parent / 'assemble_plan.py'
    spec = importlib.util.spec_from_file_location('assemble_plan', mod_path)
    ap_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ap_mod)
    rc, result = ap_mod.run(
        args.decision_file, args.params_file, args.source_root,
        args.srs_file, args.out_file, pretty=args.pretty)
    print(json.dumps(result, ensure_ascii=False,
                     indent=2 if args.pretty else None))
    return rc


def cmd_freeze_interfaces(args):
    """转发到 freeze_interfaces 模块（接口冻结：SW-IF → 可编译 stub 骨架）。"""
    import importlib.util
    mod_path = Path(__file__).resolve().parent / 'freeze_interfaces.py'
    spec = importlib.util.spec_from_file_location('freeze_interfaces', mod_path)
    fz_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fz_mod)
    # 复用 freeze_interfaces 的 modules 解析（支持 --modules-json / --module）
    modules = fz_mod._load_modules_arg(args)
    # shared_types_file 解析：优先 --shared-types；否则取 swif-dir 同级 sw-shared-types.md
    shared_types_file = getattr(args, 'shared_types', None)
    if not shared_types_file:
        cand = Path(args.swif_dir).resolve().parent / 'sw-shared-types.md'
        if cand.is_file():
            shared_types_file = str(cand)
    rc, result = fz_mod.run(
        args.swif_dir, args.source_root, modules,
        dry_run=args.dry_run, pretty=args.pretty,
        shared_types_file=shared_types_file,
        integrate=not getattr(args, 'no_integrate', False),
        plan_dir=getattr(args, 'plan_dir', 'project/tasks/coding-plan'))
    print(json.dumps(result, ensure_ascii=False,
                     indent=2 if args.pretty else None))
    return rc


# ============================================================================
# parse-baseline-modules
# ============================================================================

MOD_ID_TOKEN_RE = re.compile(r'\bMOD-\d{3}\b')
MOD_ID_RANGE_RE = re.compile(
    r'\bMOD-(\d{3})\s*(?:~|～|-)\s*(?:MOD-)?(\d{3})\b'
)
MODULE_TABLE_ACTIONS = {'retain', 'evolve', 'new', 'deprecated', 'reuse', 'remove'}
MODULE_TABLE_HEADING_TERMS = ('模块', 'module')
MODULE_CATALOG_HEADING_TERMS = (
    '模块清单', '模块列表', '模块表', 'module list', 'module catalog', 'module table',
    'software module list', 'software module catalog',
)
MODULE_NON_CATALOG_HEADING_TERMS = (
    'allocation', 'status', 'reserved', 'reservation', '分配', '预留', '占用',
)
REFERENCE_HEADING_TERMS = ('依赖', 'dependency', '追溯', 'trace', '装配', 'assembly')
REFERENCE_EXCLUDED_HEADING_TERMS = ('sw-ddd', 'detail design', 'detailed design', '详细设计')


def _sort_mod_ids(ids):
    def key(mid):
        m = re.search(r'(\d+)$', mid)
        return int(m.group(1)) if m else mid
    return sorted(set(ids), key=key)


def _is_heading(line):
    m = re.match(r'^(#{1,6})\s+(.+?)\s*$', line.strip())
    if not m:
        return None
    return len(m.group(1)), m.group(2).strip()


def _has_any_term(text, terms):
    t = (text or '').lower()
    return any(term.lower() in t for term in terms)


def _is_separator_row(cells):
    if not cells:
        return False
    for c in cells:
        compact = (c or '').replace(' ', '').replace(':', '')
        if not compact or set(compact) - {'-', '='}:
            return False
    return True


def _iter_markdown_tables(text):
    lines = text.splitlines()
    current_heading = ''
    current_heading_level = 0
    i = 0
    while i < len(lines):
        heading = _is_heading(lines[i])
        if heading:
            current_heading_level, current_heading = heading
            i += 1
            continue

        if not lines[i].strip().startswith('|'):
            i += 1
            continue

        start = i
        table_lines = []
        while i < len(lines) and lines[i].strip().startswith('|'):
            table_lines.append(lines[i])
            i += 1

        parsed_rows = [_split_md_row(line) for line in table_lines]
        parsed_rows = [row for row in parsed_rows if row]
        if not parsed_rows:
            continue
        header = parsed_rows[0]
        rows = [row for row in parsed_rows[1:] if not _is_separator_row(row)]
        yield {
            'start_line': start,
            'end_line': i,
            'heading': current_heading,
            'heading_level': current_heading_level,
            'header': header,
            'rows': rows,
            'text': '\n'.join(table_lines),
        }


def _module_id_column(header):
    for idx, cell in enumerate(header):
        h = (cell or '').strip().lower().replace(' ', '').replace('_', '').replace('-', '')
        if h in ('模块id', 'moduleid', 'modid', 'mod'):
            return idx
        if ('模块' in h and 'id' in h) or ('module' in h and 'id' in h):
            return idx
    return None


def _find_header_index(header, predicates):
    for idx, cell in enumerate(header):
        h = (cell or '').strip().lower()
        if any(pred(h) for pred in predicates):
            return idx
    return None


def _header_has_module_name(header):
    return _find_header_index(header, [
        lambda h: '名称' in h,
        lambda h: 'name' in h,
    ]) is not None


def _header_has_module_catalog_fields(header):
    return _find_header_index(header, [
        lambda h: 'baseline' in h,
        lambda h: 'action' in h,
        lambda h: '职责' in h,
        lambda h: 'duty' in h,
        lambda h: 'responsibil' in h,
    ]) is not None


def _is_module_catalog_table(table):
    if _has_any_term(table.get('heading'), REFERENCE_HEADING_TERMS):
        return False
    if _has_any_term(table.get('heading'), MODULE_NON_CATALOG_HEADING_TERMS):
        return False

    mod_col = _module_id_column(table['header'])
    heading = table.get('heading')
    has_catalog_heading = _has_any_term(heading, MODULE_CATALOG_HEADING_TERMS)
    has_catalog_header = (
        _header_has_module_name(table['header'])
        and _header_has_module_catalog_fields(table['header'])
    )

    if mod_col is None:
        return False
    return has_catalog_heading or has_catalog_header


def _extract_mod_ids_with_ranges(text):
    ids = set(MOD_ID_TOKEN_RE.findall(text or ''))
    for m in MOD_ID_RANGE_RE.finditer(text or ''):
        start = int(m.group(1))
        end = int(m.group(2))
        if start > end:
            continue
        for n in range(start, end + 1):
            ids.add(f'MOD-{n:03d}')
    return ids


def _is_legacy_module_table(table):
    if _has_any_term(table.get('heading'), REFERENCE_HEADING_TERMS):
        return False
    if _has_any_term(table.get('heading'), MODULE_CATALOG_HEADING_TERMS):
        return True
    return (
        _module_id_column(table['header']) is not None
        and _header_has_module_name(table['header'])
        and _header_has_module_catalog_fields(table['header'])
    )


def _layer_from_heading(heading):
    text = (heading or '').lower()
    tokens = {tok for tok in re.split(r'[^a-z0-9]+', text) if tok}
    if 'app' in tokens:
        return 'APP'
    if 'srv' in tokens or 'func' in tokens:
        return 'SRV'
    if 'hal' in tokens or 'drv' in tokens or 'driver' in tokens:
        return 'HAL_DRV'
    if 'bsp' in tokens:
        return 'BSP'
    if '应用' in (heading or ''):
        return 'APP'
    if '服务' in (heading or '') or '功能' in (heading or ''):
        return 'SRV'
    if '驱动' in (heading or ''):
        return 'HAL_DRV'
    return 'UNKNOWN'


def _parse_baseline_modules_semantic(arch_text):
    """Extract module catalog rows from semantically identified module tables."""
    asm_layers = _build_layer_from_assembly(arch_text)
    mods = {}
    module_table_ranges = []

    for table in _iter_markdown_tables(arch_text):
        if not _is_module_catalog_table(table):
            continue

        module_table_ranges.append((table['start_line'], table['end_line']))
        header = table['header']
        mod_idx = _module_id_column(header)
        if mod_idx is None:
            mod_idx = 0
        name_idx = _find_header_index(header, [
            lambda h: '名称' in h,
            lambda h: 'name' in h,
        ])
        parent_idx = _find_header_index(header, [
            lambda h: '父模块' in h,
            lambda h: 'parent' in h and 'requirement' not in h and 'req' not in h,
        ])
        action_idx = _find_header_index(header, [
            lambda h: 'baseline' in h,
            lambda h: 'status' in h,
            lambda h: 'action' in h,
            lambda h: '状态' in h,
        ])
        duty_idx = _find_header_index(header, [
            lambda h: '职责' in h,
            lambda h: 'duty' in h,
            lambda h: 'responsibil' in h,
        ])
        parent_req_idx = _find_header_index(header, [
            lambda h: '父需求' in h,
            lambda h: 'parent requirement' in h,
            lambda h: 'parent_req' in h,
            lambda h: 'derived_from' in h,
        ])

        for cells in table['rows']:
            if mod_idx >= len(cells):
                continue
            mid_m = MOD_ID_TOKEN_RE.search(cells[mod_idx])
            if not mid_m:
                continue
            mid = mid_m.group(0)
            if mid in mods:
                continue

            def cell(idx, default=''):
                return cells[idx].strip() if idx is not None and idx < len(cells) else default

            name = cell(name_idx)
            if not name and mod_idx == 0 and len(cells) > 1:
                name = cells[1].strip()
            if not name:
                name = mid

            col3 = cells[2].strip() if len(cells) > 2 else ''
            parent = cell(parent_idx, None)
            action = cell(action_idx)
            duty = cell(duty_idx)
            preq = cell(parent_req_idx)

            if not action:
                action = col3 if col3 in MODULE_TABLE_ACTIONS else ''
            if parent is None and len(cells) >= 6 and col3 not in MODULE_TABLE_ACTIONS:
                parent = col3
            if parent in ('—', '-', '–', ''):
                parent = None
            if not duty:
                if col3 in MODULE_TABLE_ACTIONS and len(cells) > 3:
                    duty = cells[3].strip()
                elif len(cells) > 4:
                    duty = cells[4].strip()
            if not preq:
                if col3 in MODULE_TABLE_ACTIONS and len(cells) > 4:
                    preq = cells[4].strip()
                elif len(cells) > 5:
                    preq = cells[5].strip()

            layer = asm_layers.get(name) or _layer_from_heading(table.get('heading'))
            mods[mid] = {
                'id': mid,
                'name': name,
                'parent': parent,
                'baseline_action': action,
                'duty': duty,
                'parent_req': preq,
                'layer': layer,
            }

    return mods, module_table_ranges


def _line_in_ranges(line_no, ranges):
    return any(start <= line_no < end for start, end in ranges)


def _extract_referenced_mod_ids(arch_text, module_table_ranges):
    """Find MOD-ID references in dependency/trace/assembly-like content outside module tables."""
    refs = set()
    lines = arch_text.splitlines()
    active_ref_level = None
    excluded_level = None

    for line_no, line in enumerate(lines):
        heading = _is_heading(line)
        if heading:
            level, title = heading
            if excluded_level is not None and level <= excluded_level:
                excluded_level = None
            if active_ref_level is not None and level <= active_ref_level:
                active_ref_level = None
            if _has_any_term(title, REFERENCE_EXCLUDED_HEADING_TERMS):
                excluded_level = level
                active_ref_level = None
            elif excluded_level is None and _has_any_term(title, REFERENCE_HEADING_TERMS):
                active_ref_level = level

        if (active_ref_level is not None and excluded_level is None
                and not _line_in_ranges(line_no, module_table_ranges)):
            refs.update(_extract_mod_ids_with_ranges(line))

    for table in _iter_markdown_tables(arch_text):
        if _line_in_ranges(table['start_line'], module_table_ranges):
            continue
        semantic_text = table.get('heading', '') + ' ' + ' '.join(table.get('header') or [])
        if (_has_any_term(semantic_text, REFERENCE_HEADING_TERMS)
                and not _has_any_term(semantic_text, REFERENCE_EXCLUDED_HEADING_TERMS)):
            for row in table['rows']:
                refs.update(_extract_mod_ids_with_ranges(' | '.join(row)))

    return _sort_mod_ids(refs)


def cmd_parse_baseline_modules(args):
    """从基线文档语义模块表提取模块清单，输出 JSON。

    仅使用语义标题 / 表头识别模块表，供 Step 5.2 框架预览读取基线 MOD ID。

    退出码：
      0 - 解析成功
      2 - 解析失败（语义模块表缺失或表格格式错误）
      3 - 基线文档文件不存在
    """
    baseline_doc = Path(args.baseline_doc)
    if not baseline_doc.exists():
        return _emit_task({
            'ok': False,
            'error': 'baseline_doc_not_found',
            'path': str(baseline_doc)
        }, args.json or args.pretty, rc=3)

    text = baseline_doc.read_text(encoding='utf-8', errors='ignore')

    mods, module_table_ranges = _parse_baseline_modules_semantic(text)

    if not mods:
        return _emit_task({
            'ok': False,
            'error': 'no_modules_found',
            'hint': '未找到任何语义模块表行（表头含 MOD-ID / 模块ID / Module ID）'
        }, args.json or args.pretty, rc=2)

    referenced_mod_ids = _extract_referenced_mod_ids(text, module_table_ranges)
    reserved_mod_ids = _sort_mod_ids([*mods.keys(), *referenced_mod_ids])
    missing_from_module_table = _sort_mod_ids(
        mid for mid in referenced_mod_ids if mid not in mods
    )

    # ISSUE-15：提取 MODULE_ID 注册宏映射（MODULE_CREATE 第二参数的真实宏名，如
    # core_msg → FUNC_MODULE_ID_CORE / system → FUNC_MODULE_ID_SYS）。
    # 宏名与模块名常有历史漂移，guess(大写化) 不可靠；catalog 登记真实宏后，
    # coding-plan probe 优先消费此值，漂移在架构阶段即暴露而非下沉到编码。
    src_root = Path(args.source_root) if getattr(args, 'source_root', '') else Path('project/source/app_src')
    if src_root.exists():
        for mid, mod in mods.items():
            macro = _probe_baseline_module_id_macro(
                src_root,
                {'module_name': mod.get('name'), 'module_id': mid,
                 'layer': mod.get('layer')},
                None)
            mod['module_id_macro'] = macro  # 提取不到置 null（new 模块无基线宏）

    result = {
        'ok': not missing_from_module_table,
        'source': str(baseline_doc),
        'extracted_at': _now(),
        'total_modules': len(mods),
        'modules': mods,
        'referenced_mod_ids': referenced_mod_ids,
        'reserved_mod_ids': reserved_mod_ids,
        'missing_from_module_table': missing_from_module_table,
    }
    if missing_from_module_table:
        result['error'] = 'referenced_mod_ids_missing_from_module_table'

    # 写出 JSON
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(
            out_path,
            json.dumps(result, ensure_ascii=False,
                      indent=(2 if args.pretty else None))
        )

    return _emit_task(result, args.json or args.pretty,
                      rc=1 if missing_from_module_table else 0)


INTERNAL_CAP_CONST_RE = re.compile(
    r'\b(?:LINK_TYPE|PROTOCOL_TYPE|PROTO_TYPE|TRANSPORT_TYPE|CHANNEL_TYPE|'
    r'CLIENT_TYPE|SERVICE_TYPE|SESSION_TYPE)_([A-Z][A-Z0-9]{2,})\b'
)
INTERNAL_CAP_FAMILY_RE = re.compile(
    r'\b[A-Za-z][A-Za-z0-9]*_(?:link|proto|protocol|client|transport)_'
    r'([a-z][a-z0-9]{2,})_[A-Za-z0-9_]*\s*\('
)
INTERNAL_CAP_VERB_RE = re.compile(
    r'\b([a-z][a-z0-9]{2,})_'
    r'(?:connect|disconnect|publish|subscribe|pack|unpack|encode|decode|'
    r'login|logout|send|recv|receive)\s*\('
)
GENERIC_NAME_PREFIX_STOPWORDS = {
    'ia', 'app', 'srv', 'mod', 'core', 'comm', 'link', 'proto', 'protocol'
}

MODULE_ID_DEFINE_RE = re.compile(
    r'^\s*#\s*define\s+((?:APP_MODULE_ID|FUNC_MODULE_ID)_[A-Z][A-Z0-9_]*)'
    r'(?:\s+([^\s/]+))?',
    re.MULTILINE,
)
MODULE_CREATE_RE = re.compile(
    r'\bMODULE_CREATE\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*'
    r'((?:APP_MODULE_ID|FUNC_MODULE_ID)_[A-Z][A-Z0-9_]*)',
    re.MULTILINE,
)
MODULE_DECLARE_RE = re.compile(
    r'\bMODULE_DECLARE\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)',
    re.MULTILINE,
)
REGISTER_MODULE_RE = re.compile(
    r'\b(REG_([A-Z0-9_]+)_MODULE)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)',
    re.MULTILINE,
)
MODULE_MACRO_PREFIX_RE = re.compile(r'^(?:APP_MODULE_ID|FUNC_MODULE_ID)_')


def _safe_rel_path(path, root):
    try:
        return str(path.relative_to(root)).replace('\\', '/')
    except ValueError:
        return str(path).replace('\\', '/')


def _identity_key(value):
    value = MODULE_MACRO_PREFIX_RE.sub('', str(value or ''))
    value = re.sub(r'[^A-Za-z0-9]+', '_', value).strip('_')
    return value.lower()


def _identity_evidence(path, line, **extra):
    out = {'file': path, 'line': line}
    out.update(extra)
    return out


def _blank_preserve_newlines(text):
    return ''.join('\n' if ch == '\n' else ' ' for ch in text)


def _strip_c_comments(text):
    text = re.sub(r'/\*.*?\*/', lambda m: _blank_preserve_newlines(m.group(0)),
                  text, flags=re.DOTALL)
    text = re.sub(r'//[^\n\r]*', lambda m: ' ' * len(m.group(0)), text)
    return text


def _strip_if_zero_blocks(text):
    out = []
    stack = []
    for line in text.splitlines(keepends=True):
        stripped = line.lstrip()
        starts_if_zero = re.match(r'#\s*if\s+0\b', stripped)
        starts_if = re.match(r'#\s*if\b', stripped)
        starts_else = re.match(r'#\s*else\b', stripped)
        starts_elif = re.match(r'#\s*elif\s+([0-9]+)\b', stripped)
        ends_if = re.match(r'#\s*endif\b', stripped)

        disabled = any(frame['disabled'] for frame in stack)
        if starts_if_zero:
            parent_disabled = disabled
            stack.append({'if0': True, 'disabled': True, 'parent_disabled': parent_disabled})
            out.append(_blank_preserve_newlines(line))
            continue
        if starts_if:
            parent_disabled = disabled
            stack.append({'if0': False, 'disabled': parent_disabled, 'parent_disabled': parent_disabled})
            out.append(_blank_preserve_newlines(line))
            continue
        if starts_else or starts_elif:
            if stack:
                frame = stack[-1]
                if frame['if0']:
                    if starts_else:
                        frame['disabled'] = frame['parent_disabled'] or frame.get('branch_taken', False)
                        frame['branch_taken'] = True
                    else:
                        truthy = int(starts_elif.group(1)) != 0
                        frame['disabled'] = frame['parent_disabled'] or frame.get('branch_taken', False) or not truthy
                        if truthy:
                            frame['branch_taken'] = True
                else:
                    frame['disabled'] = True
            out.append(_blank_preserve_newlines(line))
            continue
        if ends_if:
            if stack:
                stack.pop()
            out.append(_blank_preserve_newlines(line))
            continue

        if disabled:
            out.append(_blank_preserve_newlines(line))
            continue
        out.append(line)
    return ''.join(out)


def _clean_source_for_identity_scan(text):
    return _strip_if_zero_blocks(_strip_c_comments(text))


def _line_for_pos(text, pos):
    return text.count('\n', 0, pos) + 1


def _module_macro_kind(macro):
    if str(macro).startswith('APP_MODULE_ID_'):
        return 'APP'
    if str(macro).startswith('FUNC_MODULE_ID_'):
        return 'FUNC'
    return None


def _preferred_identity_kind(layer):
    if layer == 'APP':
        return 'APP'
    if layer in {'SRV', 'HAL_DRV', 'BSP'}:
        return 'FUNC'
    return None


def _scan_source_module_identity(source_root, root):
    facts = {
        'macros_by_full': {},
        'macros_by_name': {},
        'creates_by_symbol': {},
        'declares_by_symbol': {},
        'registrations_by_symbol': {},
    }
    source_root = Path(source_root)
    root = Path(root)
    if not source_root.is_dir():
        return facts

    for path in sorted(source_root.rglob('*')):
        if path.suffix.lower() not in {'.c', '.h'}:
            continue
        if path.name == 'base_module.h':
            continue
        rel = _safe_rel_path(path, root)
        text = _clean_source_for_identity_scan(path.read_text(encoding='utf-8', errors='ignore'))

        for m in MODULE_ID_DEFINE_RE.finditer(text):
            macro, value = m.groups()
            evidence = _identity_evidence(
                rel, _line_for_pos(text, m.start()), name=macro, value=value or '',
                kind=_module_macro_kind(macro)
            )
            facts['macros_by_full'].setdefault(macro, evidence)
            facts['macros_by_name'].setdefault(_identity_key(macro), []).append(evidence)

        for m in MODULE_CREATE_RE.finditer(text):
            symbol, macro = m.groups()
            facts['creates_by_symbol'].setdefault(symbol, []).append(_identity_evidence(
                rel, _line_for_pos(text, m.start()), symbol=symbol, module_id_macro=macro,
                kind=_module_macro_kind(macro), dir=str(Path(rel).parent).replace('\\', '/')
            ))
        for m in MODULE_DECLARE_RE.finditer(text):
            symbol = m.group(1)
            facts['declares_by_symbol'].setdefault(symbol, []).append(_identity_evidence(
                rel, _line_for_pos(text, m.start()), symbol=symbol
            ))
        for m in REGISTER_MODULE_RE.finditer(text):
            macro, kind, symbol = m.groups()
            facts['registrations_by_symbol'].setdefault(symbol, []).append(_identity_evidence(
                rel, _line_for_pos(text, m.start()), symbol=symbol, macro=macro, kind=kind,
                layer='APP' if kind == 'APP' else ('FUNC' if kind == 'FUNC' else kind)
            ))
    return facts


def _prefer_by_kind(items, preferred_kind):
    if not items:
        return None
    if preferred_kind:
        for item in items:
            if item.get('kind') == preferred_kind:
                return item
    return items[0] if len(items) == 1 else None


def _identity_for_module(name, layer, facts):
    key = _identity_key(name)
    preferred_kind = _preferred_identity_kind(layer)
    create = _prefer_by_kind(facts['creates_by_symbol'].get(name, []), preferred_kind)
    declare = _prefer_by_kind(facts['declares_by_symbol'].get(name, []), preferred_kind)
    registration = _prefer_by_kind(facts['registrations_by_symbol'].get(name, []), preferred_kind)
    macro = _prefer_by_kind(facts['macros_by_name'].get(key, []), preferred_kind)

    if create and not macro:
        macro = facts['macros_by_full'].get(create.get('module_id_macro'))

    full_evidence = {
        'module_id_macro': macro,
        'create_module': create,
        'declare_module': declare,
        'registration': registration,
    }
    if registration and create and registration.get('symbol') == create.get('symbol'):
        code_identity = 'existing_mod'
        evidence = full_evidence
    elif (create or declare) and not registration:
        code_identity = 'internal_component'
        evidence = full_evidence
    elif macro and not create and not declare and not registration:
        code_identity = 'reserved_macro_only'
        evidence = full_evidence
    else:
        code_identity = 'none'
        evidence = {}
    return code_identity, evidence


def _path_is_under(child, parent):
    child_p = str(Path(child)).replace('\\', '/').strip('/')
    parent_p = str(Path(parent)).replace('\\', '/').strip('/')
    return child_p != parent_p and child_p.startswith(parent_p.rstrip('/') + '/')


def _count_source_files(root, rel_dir):
    path = Path(root) / rel_dir
    if not path.is_dir():
        return 0
    return sum(1 for _ in path.rglob('*.c')) + sum(1 for _ in path.rglob('*.h'))


def _apply_create_module_paths(inventory, baseline_modules, identity_facts, root):
    matched = {}
    for mid, mod_info in baseline_modules.items():
        name = mod_info.get('name', '')
        layer = mod_info.get('layer', '')
        create = _prefer_by_kind(
            identity_facts.get('creates_by_symbol', {}).get(name, []),
            _preferred_identity_kind(layer),
        )
        if not create or not create.get('dir'):
            continue
        rel_dir = str(create['dir']).replace('\\', '/')
        matched[mid] = rel_dir
        inventory[mid] = {
            'type': 'independent',
            'dir': rel_dir,
            'files': _count_source_files(root, rel_dir),
            'submodules': {},
        }

    for mid, rel_dir in matched.items():
        parent_mid = None
        parent_dir = None
        for candidate_mid, candidate_dir in matched.items():
            if candidate_mid == mid:
                continue
            if _path_is_under(rel_dir, candidate_dir):
                if parent_dir is None or len(candidate_dir) > len(parent_dir):
                    parent_mid = candidate_mid
                    parent_dir = candidate_dir
        if parent_mid:
            inventory[mid]['type'] = 'submodule'
            inventory[mid]['parent_module'] = parent_mid
            inventory[mid].pop('submodules', None)
            inventory[parent_mid].setdefault('submodules', {})[mid] = {
                'dir': rel_dir,
                'files': inventory[mid]['files'],
            }


def _normal_parent_ref(value):
    if not value:
        return ''
    mid = re.search(r'MOD-\d{3}', str(value))
    return mid.group(0) if mid else str(value).strip()


def _existing_module_has_capability(baseline_modules, capability):
    cap = capability.lower()
    for mod in baseline_modules.values():
        if mod.get('layer') not in {'APP', 'SRV'}:
            continue
        name = (mod.get('name') or '').lower()
        parts = set(name.split('_'))
        if name == cap or cap in parts:
            return True
    return False


def _candidate_prefix_for_parent(parent_mid, parent_name, baseline_modules, inventory):
    """Infer a naming family from existing child modules under the same parent.

    Example: if siblings share a non-generic prefix, a new capability reuses
    that prefix. If no sibling naming family exists, fall back to the parent name.
    """
    prefixes = []
    for mid, mod in baseline_modules.items():
        if mid == parent_mid:
            continue
        name = mod.get('name') or ''
        parent = _normal_parent_ref(mod.get('parent'))
        inv_parent = _normal_parent_ref((inventory.get(mid) or {}).get('parent_module'))
        if parent not in {parent_mid, parent_name} and inv_parent != parent_mid:
            continue
        if '_' not in name:
            continue
        prefix, suffix = name.split('_', 1)
        prefix = prefix.lower()
        suffix = suffix.lower()
        if suffix not in {'protocol', 'proto', 'codec', 'client', 'transport'}:
            continue
        if prefix and prefix not in GENERIC_NAME_PREFIX_STOPWORDS:
            prefixes.append(prefix)
    if prefixes:
        return sorted(prefixes, key=lambda x: (-prefixes.count(x), x))[0]
    return (parent_name or 'mod').lower()


def _extract_internal_capabilities(text):
    const_hits = {m.group(1).lower() for m in INTERNAL_CAP_CONST_RE.finditer(text)}
    family_hits = {m.group(1).lower() for m in INTERNAL_CAP_FAMILY_RE.finditer(text)}
    verb_hits = {m.group(1).lower() for m in INTERNAL_CAP_VERB_RE.finditer(text)}
    out = {}
    for cap in sorted(const_hits | family_hits | verb_hits):
        evidence = []
        if cap in const_hits:
            evidence.extend(sorted({m.group(0) for m in INTERNAL_CAP_CONST_RE.finditer(text)
                                    if m.group(1).lower() == cap}))
        if cap in family_hits:
            evidence.extend(sorted({m.group(0).split('(')[0] for m in INTERNAL_CAP_FAMILY_RE.finditer(text)
                                    if m.group(1).lower() == cap}))
        if cap in verb_hits:
            evidence.extend(sorted({m.group(0).split('(')[0] for m in INTERNAL_CAP_VERB_RE.finditer(text)
                                    if m.group(1).lower() == cap}))
        # Promote only named interface/protocol-like capabilities. Ordinary lifecycle
        # Generic link lifecycle helpers are reusable internals, not MOD candidates.
        if cap in const_hits and (cap in family_hits or cap in verb_hits):
            out[cap] = evidence[:8]
    return out


def _add_internal_split_candidates(inventory, baseline_modules, root):
    root = Path(root)
    for parent_mid, parent_info in list(inventory.items()):
        if not re.match(r'^MOD-\d{3}$', parent_mid):
            continue
        if parent_info.get('type') not in {'independent', 'common_srv'}:
            continue
        parent_dir = parent_info.get('dir')
        if not parent_dir:
            continue
        parent_abs = root / parent_dir
        if not parent_abs.is_dir():
            continue

        parent_mod = baseline_modules.get(parent_mid, {})
        parent_name = parent_mod.get('name') or Path(parent_dir).name
        prefix = _candidate_prefix_for_parent(parent_mid, parent_name, baseline_modules, inventory)
        stem_groups = {}
        for path in sorted(parent_abs.glob('*.[ch]')):
            if path.stem == parent_name or path.name.endswith('_if.h'):
                continue
            stem_groups.setdefault(path.stem, []).append(path)

        for stem, paths in stem_groups.items():
            combined = ''
            for path in paths:
                combined += '\n' + path.read_text(encoding='utf-8', errors='ignore')
            if re.search(r'\b(?:MODULE_CREATE|REG_[A-Z0-9_]*_MODULE)\s*\(', combined):
                continue
            for capability, evidence in _extract_internal_capabilities(combined).items():
                if _existing_module_has_capability(baseline_modules, capability):
                    continue
                candidate_name = f'{prefix}_{capability}'
                key = f'CANDIDATE:{candidate_name}'
                if key in inventory:
                    continue
                rel_paths = [str(path.relative_to(root)).replace('\\', '/') for path in paths]
                inventory[key] = {
                    'type': 'candidate_new_module',
                    'name': candidate_name,
                    'layer': parent_mod.get('layer') or 'APP',
                    'module_action': 'new',
                    'new_type': 'split_from_parent',
                    'parent_module': parent_mid,
                    'parent_name': parent_name,
                    'capability': capability,
                    'duty': f"{capability} 能力子模块（split_from_parent from {parent_name}，复用 {', '.join(p.split('/')[-1] for p in rel_paths[:2])}）",
                    'reuse_source': rel_paths,
                    'evidence': evidence,
                }


# ============================================================================
# coverage-gap — 基线模块 ↔ 新 SW-SRS 覆盖/缺口预计算
# ============================================================================

def _parse_srs_domains(srs_text):
    """解析 SW-SRS，返回 {swr_id: {title, domain}} 和按功能域分组的未覆盖列表。

    功能域来源：§4/§5 的 ## 4.x / ## 5.x 二级标题（含 FC-xx 标签）。
    """
    swrs = {}
    current_domain = None
    for line in srs_text.split('\n'):
        dm = SRS_DOMAIN_RE.match(line)
        if dm:
            label = dm.group(1).strip()
            fc = FC_ID_RE.search(label)
            current_domain = fc.group(1) if fc else label
            continue
        sm = SRS_HEADING_RE.match(line)
        if sm:
            swr_id = sm.group(1)
            title = sm.group(2).strip()
            swrs[swr_id] = {'title': title, 'domain': current_domain or 'unknown'}
    return swrs


def cmd_code_inventory(args):
    """扫描代码基线生成结构化模块清单 JSON。

    两阶段策略：
      Phase 1: 扫描 features/ + common/，递归采集所有目录到统一 dir_map
      Phase 2: 用基线模块名逐条匹配 dir_map，对未匹配模块尝试子目录二次匹配

    输出 {MOD-ID: {type, dir, files, parent_module?}} 供 module_action 判定。
    type: independent | submodule | common_srv | sdk_drv | none
    """
    import json as _json

    features_dir = Path(args.features_dir) if args.features_dir else None
    common_dir = Path(args.common_dir) if args.common_dir else None
    root = Path(args.root) if args.root else Path('.')
    source_root = None
    for candidate in (features_dir, common_dir):
        if candidate and candidate.is_dir() and candidate.name in {'features', 'common'}:
            source_root = candidate.parent
            break

    # ── 加载基线模块 → name→MID 映射 ──
    baseline_modules = {}
    if args.baseline_modules_json:
        with open(args.baseline_modules_json, encoding='utf-8') as f:
            raw = _json.load(f)
        baseline_modules = raw.get('modules', raw)  # 兼容 {ok, modules} 包装
    name_to_mid = {m['name']: mid for mid, m in baseline_modules.items()}
    identity_facts = (
        _scan_source_module_identity(source_root, root)
        if source_root and source_root.is_dir() else None
    )

    # ── Phase 1: 全量扫描目录 ──
    # dir_map: {dirname: {path, files, parent_dirname?}}
    dir_map = {}

    def _scan_dir(base, parent_name=None):
        if not base or not base.is_dir():
            return
        for entry in sorted(base.iterdir()):
            if not entry.is_dir() or entry.name.startswith('.'):
                continue
            fcount = sum(1 for _ in entry.rglob('*.c')) + sum(1 for _ in entry.rglob('*.h'))
            rel = _safe_rel_path(entry, root)
            dir_map[entry.name] = {
                'path': rel, 'files': fcount, 'parent': parent_name,
            }
            # 递归扫描一级子目录
            for sub in sorted(entry.iterdir()):
                if sub.is_dir() and not sub.name.startswith('.'):
                    scount = sum(1 for _ in sub.rglob('*.c')) + sum(1 for _ in sub.rglob('*.h'))
                    dir_map[sub.name] = {
                        'path': _safe_rel_path(sub, root), 'files': scount,
                        'parent': entry.name,
                    }

    _scan_dir(features_dir)
    _scan_dir(common_dir)

    # ── Phase 2: 匹配模块名→目录 ──
    # 优先使用 MODULE_CREATE(symbol, ...) 的真实源码位置；无身份证据时回退目录名匹配。
    inventory = {}
    if identity_facts:
        _apply_create_module_paths(inventory, baseline_modules, identity_facts, root)

    for mid, mod_info in baseline_modules.items():
        if mid in inventory:
            continue
        name = mod_info['name']
        layer = mod_info.get('layer', '')

        # 策略1: 精确匹配
        if name in dir_map:
            entry = dir_map[name]
            pname = entry.get('parent')
            if pname:
                inventory[mid] = {
                    'type': 'submodule', 'dir': entry['path'],
                    'files': entry['files'], 'parent_module': None,
                    'parent_dir': pname,
                }
            else:
                inventory[mid] = {
                    'type': 'independent', 'dir': entry['path'],
                    'files': entry['files'], 'submodules': {},
                }
            continue

        if layer in ('HAL_DRV', 'BSP'):
            inventory[mid] = {'type': 'sdk_drv', 'dir': None, 'files': 0}
        else:
            inventory[mid] = {'type': 'none', 'dir': None, 'files': 0}

    # ── Phase 3: 补充 features/ 中有代码但基线无的目录（unmatched） ──
    matched_dirs = set()
    for info in inventory.values():
        if info.get('dir'):
            matched_dirs.add(str(Path(info['dir'])).replace('\\', '/'))
    for dname, dentry in dir_map.items():
        dpath = str(Path(dentry['path'])).replace('\\', '/')
        if dpath in matched_dirs or dname in name_to_mid:
            continue
        if dentry.get('parent'):
            continue  # 子目录，已被父模块覆盖
        # 未匹配的 feature 目录
        inventory[f'UNMATCHED:{dname}'] = {
            'type': 'unmatched_feature',
            'dir': dentry['path'], 'files': dentry['files'],
        }

    # ── Phase 4: 补充 parent_module 反向引用 ──
    for mid, info in inventory.items():
        if info.get('parent_dir') and not info.get('parent_module'):
            pdir = info['parent_dir']
            for pmid, pinfo in inventory.items():
                if pinfo.get('dir') and Path(pinfo['dir']).name == pdir:
                    info['parent_module'] = pmid
                    pinfo.setdefault('submodules', {})[mid] = {
                        'dir': info['dir'], 'files': info['files'],
                    }
                    break

    # cleanup internal field
    for info in inventory.values():
        info.pop('parent_dir', None)

    # ── Phase 5: 扫描源码中的模块身份（注册 + CREATE/DECLARE + 预留宏） ──
    if source_root and source_root.is_dir():
        identity_facts = _scan_source_module_identity(source_root, root)
        for mid, mod_info in baseline_modules.items():
            info = inventory.setdefault(mid, {'type': 'none', 'dir': None, 'files': 0})
            code_identity, evidence = _identity_for_module(
                mod_info.get('name', ''), mod_info.get('layer', ''), identity_facts
            )
            info['code_identity'] = code_identity
            info['identity_evidence'] = evidence

    # ── Phase 6: 识别父模块根目录中的内部能力，生成“新增子模块候选” ──
    # 仅输出候选，不直接改变已有 MOD；后续 mapping/module_catalog 决定是否采纳。
    _add_internal_split_candidates(inventory, baseline_modules, root)

    if args.out:
        atomic_write_text(
            Path(args.out), _json.dumps(inventory, ensure_ascii=False, indent=2))
        print(f'code-inventory: {len(inventory)} entries -> {args.out}')
    elif args.pretty:
        print(_json.dumps(inventory, ensure_ascii=False, indent=2))
    else:
        print(_json.dumps(inventory, ensure_ascii=False))
    return ExitCode.SUCCESS


def cmd_coverage_gap(args):
    """[DEPRECATED] 基线模块 ↔ 新 SW-SRS 覆盖/缺口预计算。

    ⚠️  已废弃（2026-06-03）：

    设计缺陷：
    1. 纯 ID 字符串匹配无法处理跨版本需求变更
    2. 假设 ID 相同 = 需求相同（实际可能 ID 复用）
    3. 产生的统计数据（coverage_pct）不被后续流程实质使用
    4. 引入不必要的复杂度

    替代方案：
    - 删除此步骤，直接使用 LLM 基于语义映射 SWR → 模块
    - 使用 parse_modules() 提取基线模块清单（复用现有函数）
    - 使用 _parse_srs_domains() 提取 SW-SRS 结构化信息

    详见：project/analysis/coverage-gap-fundamental-redesign.md

    ---

    原算法（已废弃）：
    1. 解析新 SW-SRS → 全部 SWR ID 集合 + 功能域归属
    2. 解析基线 SW-ARCH §6 → 每个模块的 parent_req（展开范围记法）
    3. 逐模块计算 covered / dropped / coverage_pct
    4. 汇总 uncovered SWR → 按功能域分组 → 建议 new 模块候选
    5. 自动建议 module_action（retain / evolve / review）

    suggested_action 仅为 LLM 参考建议，最终 module_action 由 LLM 确认后写入 mapping。
    """

    print("⚠️  WARNING: coverage-gap 命令已废弃（2026-06-03）")
    print("   原因：纯 ID 匹配无法处理语义，产生的统计数据不可靠")
    print("   替代：直接使用 LLM 语义映射 SWR → 模块")
    print("   详见：project/analysis/coverage-gap-fundamental-redesign.md")
    print()
    print("   继续执行（仅供调试）...")
    print()
    srs_path = Path(args.srs)
    baseline_arch_path = Path(args.baseline_arch)
    out_path = Path(args.out)

    if not srs_path.exists():
        print(f"FATAL: SW-SRS not found: {srs_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    if not baseline_arch_path.exists():
        print(f"FATAL: baseline SW-ARCH not found: {baseline_arch_path}", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND

    srs_text = srs_path.read_text(encoding='utf-8')
    baseline_text = baseline_arch_path.read_text(encoding='utf-8')

    # 1. 解析 SW-SRS
    srs_swrs = _parse_srs_domains(srs_text)
    all_swr_ids = set(srs_swrs.keys())

    # 2. 解析基线 SW-ARCH §6 — 基线表格格式与 MOD_ROW_RE 列布局不同，
    #    基线列：| MOD-ID | name | baseline_status | duty | parent_req |
    #    使用独立的正则匹配基线表格行
    m_start = re.search(r'^##\s+6\.\s', baseline_text, re.MULTILINE)
    m_end = re.search(r'^##\s+7\.\s', baseline_text, re.MULTILINE)
    if not m_start or not m_end:
        print("FATAL: baseline SW-ARCH §6/§7 边界缺失", file=sys.stderr)
        return ExitCode.FILE_NOT_FOUND
    section = baseline_text[m_start.start():m_end.start()]

    # 基线模块表格行：| MOD-ID | name | baseline_status | duty | parent_req |
    BASELINE_MOD_RE = re.compile(
        r'^\|\s*(?:SW-ARCH-' + _SPEC_TOK + r'-)?(MOD-\d{3})\s*\|'
        r'\s*([A-Za-z_][\w]*)\s*\|'
        r'\s*([a-z_]+)\s*\|'           # baseline_status
        r'\s*([^\|]+?)\s*\|'           # duty
        r'\s*([^\|]*?)\s*\|',          # parent_req（可空）
        re.MULTILINE)

    # 层归属：从最近的 §6.x 子标题推断
    SECTION_6X_RE_BASELINE = re.compile(r'^###\s+6\.([1-4])\s+(.+?)层', re.MULTILINE)
    layer_map = {}  # module_name → layer
    current_layer = None
    for line in section.split('\n'):
        sm = SECTION_6X_RE_BASELINE.match(line)
        if sm:
            layer_label = sm.group(2).strip()
            if 'APP' in layer_label:
                current_layer = 'APP'
            elif 'SRV' in layer_label:
                current_layer = 'SRV'
            elif 'HAL' in layer_label or 'DRV' in layer_label:
                current_layer = 'HAL_DRV'
            elif 'BSP' in layer_label:
                current_layer = 'BSP'
        bm = BASELINE_MOD_RE.match(line)
        if bm and current_layer:
            mid, name, _, _, _ = bm.groups()
            layer_map[name.strip()] = current_layer

    baseline_mods = {}
    for m in BASELINE_MOD_RE.finditer(section):
        mid, name, status, duty, preq = m.groups()
        mid = mid.strip()
        name = name.strip()
        layer = layer_map.get(name) or mod_layer(mid)
        baseline_mods[mid] = {
            'id': mid,
            'name': name,
            'baseline_status': status.strip(),
            'duty': duty.strip(),
            'parent_req': preq.strip(),
            'layer': layer,
        }

    # 3. 逐模块计算覆盖
    results = []
    covered_overall = set()

    for mid in sorted(baseline_mods.keys(), key=lambda x: int(x.split('-')[1])):
        mod = baseline_mods[mid]
        req_text = mod.get('parent_req', '') or ''
        baseline_reqs = set(_expand_swr_range(req_text)) if req_text.strip() else set()
        covered = baseline_reqs & all_swr_ids
        dropped = baseline_reqs - all_swr_ids
        coverage_pct = round(len(covered) / len(baseline_reqs) * 100, 1) if baseline_reqs else None

        covered_overall |= covered

        # 建议 module_action
        if coverage_pct is None:
            suggested = 'retain'
        elif coverage_pct >= 80 and len(dropped) <= 2:
            suggested = 'retain'
        elif coverage_pct >= 40:
            suggested = 'evolve'
        elif baseline_reqs:
            suggested = 'review'
        else:
            suggested = 'retain'

        results.append({
            'module_id': mid,
            'module_name': mod['name'],
            'layer': mod['layer'],
            'baseline_status': mod['baseline_status'],
            'duty': mod['duty'],
            'baseline_parent_req_count': len(baseline_reqs),
            'covered_count': len(covered),
            'dropped_count': len(dropped),
            'coverage_pct': coverage_pct,
            'suggested_action': suggested,
            'dropped_swrs': sorted(dropped)[:20],
            'covered_swrs': sorted(covered)[:50],
        })

    # 4. 未覆盖 SWR — 按功能域分组
    uncovered = all_swr_ids - covered_overall
    by_domain = {}
    for swr_id in sorted(uncovered):
        info = srs_swrs[swr_id]
        domain = info['domain']
        by_domain.setdefault(domain, []).append({
            'id': swr_id, 'title': info['title'],
        })

    # 5. new 模块候选（≥3 条同域未覆盖 SWR）
    new_candidates = []
    for domain, swrs in sorted(by_domain.items(), key=lambda x: -len(x[1])):
        if len(swrs) >= 3:
            new_candidates.append({
                'domain': domain,
                'swr_count': len(swrs),
                'swrs': [s['id'] for s in swrs],
                'titles': [s['title'][:80] for s in swrs[:10]],
            })

    payload = {
        '_meta': {
            'schema': 'yxspec.swe-arch.coverage-gap/v1',
            'source_srs': str(srs_path),
            'source_baseline_arch': str(baseline_arch_path),
            'generated_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        },
        'summary': {
            'total_swr': len(all_swr_ids),
            'covered_by_baseline': len(covered_overall),
            'uncovered': len(uncovered),
            'baseline_modules_total': len(baseline_mods),
            'baseline_modules_with_parent_reqs': sum(1 for m in results if m['baseline_parent_req_count'] > 0),
            'suggested_retain': sum(1 for m in results if m['suggested_action'] == 'retain'),
            'suggested_evolve': sum(1 for m in results if m['suggested_action'] == 'evolve'),
            'suggested_review': sum(1 for m in results if m['suggested_action'] == 'review'),
        },
        'baseline_modules': results,
        'uncovered_swrs_by_domain': {k: v for k, v in by_domain.items()},
        'new_module_candidates': new_candidates,
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, json.dumps(payload, ensure_ascii=False, indent=2))

    s = payload['summary']
    print(f"✓ coverage-gap generated: {out_path}")
    print(f"  total_swr={s['total_swr']}  covered={s['covered_by_baseline']}  "
          f"uncovered={s['uncovered']}")
    print(f"  baseline modules: {s['baseline_modules_total']}  "
          f"(with parent_reqs: {s['baseline_modules_with_parent_reqs']})")
    print(f"  suggested: retain={s['suggested_retain']}  "
          f"evolve={s['suggested_evolve']}  review={s['suggested_review']}")
    print(f"  new_module_candidates: {len(new_candidates)}")
    for nc in new_candidates:
        print(f"    {nc['domain']}: {nc['swr_count']} SWRs")
    return ExitCode.SUCCESS


# ============================================================================
# gate-check — quality gate aggregation
# ============================================================================

VALID_MODULE_ACTIONS = {"retain", "new", "evolve", "reuse", "deprecated", "remove"}


def _fail(r, msg):
    r['pass'] = False
    r['msg'] = msg


def _count_placeholders(text: str):
    """统计占位符数量，返回 (count, detail_list)。

    排除否定上下文中的误报。否定上下文示例（不计入）:
      "无 TBD/TODO/AI_FILL 占位符"
      "不存在待补充项"
      "no TBD placeholders"

    ISSUE-07：注释型 AI 占位纳入扫描——`<!-- AI:XXX ... -->`（模板 AI 填写锚，
    如 IF-INDEX §1.3 的 AI:TOPOLOGY）与 `<!-- 待填` 残留即 fail，防产物章节
    整段缺失仍放行。
    """
    placeholder_re = re.compile(r'\b(TBD|TODO|待补充|待确认|AI_FILL)\b', re.IGNORECASE)
    ai_comment_re = re.compile(r'<!--\s*(AI:|待填)')
    matches = []
    for i, line in enumerate(text.split('\n'), 1):
        if _NEGATION_CONTEXT_RE.search(line):
            continue
        for m in placeholder_re.findall(line):
            matches.append(f"L{i}: {m}")
        for m in ai_comment_re.findall(line):
            matches.append(f"L{i}: <!--{m}")
    return len(matches), matches


def _has_semantic_table(arch_text, block_name, table_name=None):
    block = _extract_semantic_block(arch_text, block_name)
    if not block:
        return False
    if not table_name:
        return True
    return bool(_extract_table_after_marker(block, table_name))


def _contract_confirmed(contract, preview_text):
    """检查冻结点是否已确认。三层回退，优先级递减。

    修复: 原正则 r'确认|approve|confirmed|...' 中的 "确认" 太宽松，
    会匹配 "确认设计原则"。现要求必须出现 "冻结点/冻结/freeze" 上下文。
    """
    # 优先级1: sw-arch-if-contract.json 的 freeze.confirmed
    if isinstance(contract, dict):
        freeze = contract.get("freeze") or {}
        if freeze.get("confirmed") is True:
            return True
        status = str(freeze.get("status") or freeze.get("freeze_status") or "").lower()
        if status in ("confirmed", "approved"):
            return True

    # 优先级2: 预览文本中的机器可读冻结声明
    if re.search(r'freeze_status:\s*confirmed', preview_text or "", re.IGNORECASE):
        return True

    # 优先级3: 预览文本中的显式冻结点确认声明
    # 必须出现 "冻结点/冻结/freeze" 上下文，防止 "确认设计原则" 误匹配
    return bool(re.search(
        r'冻结点.*(?:确认|通过|OK)|'
        r'冻结.*(?:确认|完成|通过)|'
        r'freeze\s*(?:point|status)?\s*(?:confirmed|approved|done)',
        preview_text or "", re.IGNORECASE
    ))


def _resolve_srs_glob(pattern):
    """解析 SW-SRS glob（ISSUE-10 双探测）：glob 无命中时按 SI-19 裸名
    `project/specs/sw-srs/{spec_id}.md` 再探（spec_id 读 project/config/yxspec.json）。

    返回 (files, probed_paths)；probed_paths 供失败时错误信息列出全部探测路径。
    """
    files = sorted(Path('.').glob(pattern)) if pattern else []
    probed = [pattern] if pattern else []
    if files:
        return files, probed
    try:
        cfg = json.loads(Path('project/config/yxspec.json').read_text(encoding='utf-8'))
        spec_id = (cfg.get('spec_id') or '').strip()
    except Exception:  # noqa: BLE001 — 配置缺失/不可解析时无裸名可探
        spec_id = ''
    if spec_id:
        bare = Path('project/specs/sw-srs') / f"{spec_id}.md"
        probed.append(str(bare))
        if bare.is_file():
            return [bare], probed
    return [], probed


def cmd_gate_check(args):
    """SWE.2/SWE.3 quality gate checks."""
    results = {}
    rc = 0
    contract = None
    contract_source = "none"
    try:
        contract = _read_json_file(getattr(args, "arch_if_contract", None))
        if contract:
            contract_source = "contract"
    except Exception as e:
        contract_source = f"invalid:{e}"

    # G1: 上游产物存在（SW-SRS 双探测：glob → SI-19 裸名回退，ISSUE-10）
    try:
        sw_srs_files, srs_probed = _resolve_srs_glob(args.sw_srs)
        review_files = sorted(Path('.').glob(args.swe_review))
    except Exception:
        sw_srs_files, srs_probed, review_files = [], [args.sw_srs], []
    results['G1'] = {'pass': bool(sw_srs_files) and bool(review_files),
                     'srs_count': len(sw_srs_files), 'review_count': len(review_files),
                     'msg': f"SW-SRS: {len(sw_srs_files)}, REVIEW: {len(review_files)}"}
    if not sw_srs_files:
        results['G1']['srs_probed'] = srs_probed
        results['G1']['errors'] = [
            f"SW-SRS 探测路径均无命中: {', '.join(srs_probed)}"
            "（glob 与 SI-19 裸名 specs/sw-srs/{spec_id}.md 均未找到；检查 project/config/yxspec.json spec_id）"]
    if contract:
        results['G1']['contract'] = 'present'
    if not results['G1']['pass']: rc = 1

    # G2: 模块ID全局唯一 + module_action合法
    r2 = {'pass': True, 'errors': [], 'module_count': 0}
    try:
        ap = Path(args.sw_arch)
        if ap.exists():
            mods, mod_source = parse_modules_semantic(ap.read_text(encoding='utf-8'), contract)
            seen = set()
            for mid, mod in mods.items():
                if mid in seen: r2['errors'].append(f"模块ID重复: {mid}")
                seen.add(mid)
                if mod.get('baseline_action', '') not in VALID_MODULE_ACTIONS:
                    r2['errors'].append(f"{mid} module_action 非法: {mod['baseline_action']}")
            if not mods:
                r2['errors'].append("未解析到模块清单：缺少 contract 或语义模块表")
            r2['module_count'] = len(mods)
            r2['module_source'] = mod_source
            r2['pass'] = len(r2['errors']) == 0
            r2['msg'] = f"共 {len(mods)} 个模块, {len(r2['errors'])} 个错误"
        else: _fail(r2, f"SW-ARCH 文件不存在: {args.sw_arch}")
    except Exception as e: _fail(r2, str(e))
    results['G2'] = r2
    if not r2['pass']: rc = 1

    # IG8 (附加到 G2): IF-MOD frontmatter generated_by 溯源标记存在性
    if_dir = getattr(args, 'if_dir', None) or getattr(args, 'if_d', None)
    if if_dir:
        ifp = Path(if_dir)
        if ifp.exists():
            for if_mod in sorted(ifp.glob('sw-if-*-if-mod-*.md')):
                try:
                    head = if_mod.read_text(encoding='utf-8')[:2000]  # 窗口扩至 2000 覆盖长模块描述(原 500 截断致 generated_by 挤出窗口误报 IG8)
                    if 'generated_by' not in head and 'generated_by:' not in head:
                        r2.setdefault('warnings', []).append(
                            f"IG8: {if_mod.name} 缺少 generated_by 溯源标记"
                        )
                except Exception:
                    pass

    # G3: API ID全局唯一 + 连续
    r3 = {'pass': True, 'errors': [], 'api_count': 0}
    try:
        ip = Path(args.if_index)
        if ip.exists():
            api_ids = [int(m.group(1)) for m in IF_INDEX_ROW_RE.finditer(ip.read_text(encoding='utf-8'))]
            if api_ids:
                dupes = sorted(set(n for n in api_ids if api_ids.count(n) > 1))
                if dupes: r3['errors'].append(f"API ID 重复: {dupes}")
                srt = sorted(api_ids)
                gaps = [f"{srt[i]}→{srt[i+1]} (间隔 {srt[i+1]-srt[i]})" for i in range(len(srt)-1) if srt[i+1]-srt[i] > 1]
                r3.update({'pass': not dupes, 'api_count': len(api_ids), 'min': srt[0], 'max': srt[-1],
                           'gaps': gaps, 'msg': f"共 {len(api_ids)} 个 API, {len(gaps)} 个间隔"})
            else: r3['msg'] = '无 API ID'
        else: _fail(r3, f"IF-INDEX 文件不存在: {args.if_index}")
    except Exception as e: _fail(r3, str(e))
    results['G3'] = r3
    if not r3['pass']: rc = 1

    # G4: 占位符残留检测（排除否定上下文误报: "无 TBD/TODO" 等）
    # ISSUE-07：扫描面扩至 IF-INDEX（AI:TOPOLOGY 等注释型占位残留于 INDEX 时也须拦截）
    r4 = {'pass': True, 'errors': [], 'placeholder_count': 0}
    try:
        for _target in ('sw_arch', 'if_index'):
            _path = Path(getattr(args, _target, None) or '')
            if not _path.exists():
                if _target == 'sw_arch':
                    _fail(r4, f"SW-ARCH 文件不存在: {args.sw_arch}")
                continue
            text = _path.read_text(encoding='utf-8')
            n, detail = _count_placeholders(text)
            r4['placeholder_count'] += n
            if n:
                r4['errors'].append(
                    f"{_path.name}: 发现 {n} 个占位符: {'; '.join(detail[:5])}"
                    f"{'...' if len(detail) > 5 else ''}"
                )
        r4['pass'] = r4['pass'] and r4['placeholder_count'] == 0
        r4['msg'] = f"{r4['placeholder_count']} 个占位符残留" if r4['placeholder_count'] else "无占位符残留"
    except Exception as e: _fail(r4, str(e))
    results['G4'] = r4
    if not r4['pass']: rc = 1

    # G5: SWE.2/SWE.3 语义契约完整性
    r5 = {'pass': True, 'errors': [], 'warnings': [], 'framework_preview': 'missing'}
    try:
        ap = Path(args.sw_arch)
        if ap.exists():
            text = ap.read_text(encoding='utf-8')
            fwp = Path(args.framework_preview)
            r5['framework_preview'] = 'present' if fwp.exists() else 'missing'
            preview_text = ""
            if fwp.exists():
                preview_text = fwp.read_text(encoding='utf-8')
            else: r5['errors'].append('framework-preview 文件不存在')
            if not _contract_confirmed(contract, preview_text):
                r5['errors'].append('架构预览/contract 未确认冻结')

            if contract:
                r5['contract_source'] = "contract"
                mods = _contract_modules(contract)
                # G5 parent_req 回填：contract.modules[] 不写 primary_swrs（SWR→模块映射住在 mod-swr-mapping.json），
                # 由 --mapping 回填，避免 evolve/new 模块被全量误判「缺少 primary SWR」（缺字段是上游契约缺口，非本步产物缺陷）
                if mods and getattr(args, "mapping", None):
                    try:
                        swrs_by_mod = _primary_swrs_by_module(_read_json_file(args.mapping) or {})
                    except Exception:
                        swrs_by_mod = {}
                    for _mid, _mod in mods.items():
                        if str(_mod.get("parent_req") or "").strip() in ("", "无", "-", "—"):
                            _swrs = swrs_by_mod.get(_mid) or []
                            if _swrs:
                                _mod["parent_req"] = ", ".join(_swrs)
                if not mods:
                    r5['errors'].append('contract 缺少 module_catalog/modules')
                evolve_new_missing = [
                    mid for mid, mod in mods.items()
                    if (
                        mod.get("baseline_action") in ("evolve", "new")
                        and str(mod.get("parent_req") or "").strip() in ("", "无", "-", "—")
                    )
                ]
                if evolve_new_missing:
                    r5['errors'].append(f"evolve/new 模块缺少 primary SWR: {', '.join(evolve_new_missing)}")
                cmc = contract.get("cross_module_contract") or {}
                if not isinstance(cmc, dict) or not cmc:
                    r5['errors'].append('contract 缺少 cross_module_contract')
                if isinstance(cmc, dict):
                    if not cmc.get("message_bus"):
                        r5['warnings'].append('contract.cross_module_contract.message_bus 为空：SW-ARCH 缺 yxspec:table:message_bus 语义表（见 UF-20260604-003），跨模块消息公共定义无法识别')
                    if not cmc.get("dsc"):
                        r5['warnings'].append('contract.cross_module_contract.dsc 为空：SW-ARCH 缺 yxspec:table:dsc 语义表或提取失败')
            else:
                has_mod_block = _has_semantic_table(text, "module_catalog")
                has_contract_block = _has_semantic_table(text, "cross_module_contract")
                if not _has_semantic_table(text, "cross_module_contract", "message_bus"):
                    r5['warnings'].append('SW-ARCH 缺 yxspec:table:message_bus 语义表（见 UF-20260604-003）：跨模块消息公共定义无法被下游识别')
                if not _has_semantic_table(text, "cross_module_contract", "dsc"):
                    r5['warnings'].append('SW-ARCH 缺 yxspec:table:dsc 语义表：跨模块共享数据块无法被下游识别')
                fallback_mods, fallback_mod_source = parse_modules_semantic(text)
                fallback_deps, _, fallback_dep_source = parse_deps_semantic(text)
                has_mod_table = bool(fallback_mods)
                has_dep_table = bool(fallback_deps)
                if has_mod_block or has_contract_block:
                    r5['contract_source'] = "semantic_block"
                elif has_mod_table or has_dep_table:
                    r5['contract_source'] = "table_headers"
                else:
                    r5['contract_source'] = "none"
                r5['module_source'] = fallback_mod_source
                r5['dep_source'] = fallback_dep_source
                if not (has_mod_block or has_mod_table) and not re.search(r'features|业务归属|APP层模块', text, re.IGNORECASE):
                    r5['errors'].append('缺少 module_catalog 语义块或 L1 业务归属信息')
                if not (has_contract_block or has_dep_table) and not re.search(r'接口契约|跨模块契约|Cross[- ]Module Contract', text, re.IGNORECASE):
                    r5['errors'].append('缺少 cross_module_contract 语义块或 L2 契约信息')
            r5['pass'] = len(r5['errors']) == 0
            r5['msg'] = f"IA 合规: {len(r5['errors'])} 缺失"
        else: _fail(r5, f"SW-ARCH 文件不存在: {args.sw_arch}")
    except Exception as e: _fail(r5, str(e))
    results['G5'] = r5
    if not r5['pass']: rc = 1

    # G6: sw-shared-types 三区与 classify JSON 一致（可选，按 --include-shared-types 启用）
    if getattr(args, "include_shared_types", False):
        r6 = {'pass': True, 'errors': []}
        try:
            md_p = Path(args.sw_shared_types)
            cf_p = Path(args.sw_shared_types_classify)
            status, payload = _validate_shared_types_three_zones(md_p, cf_p)
            if status == "error":
                r6['pass'] = False
                r6['errors'].append(payload["error"])
                r6['msg'] = payload["error"]
            else:
                if payload["violations"]:
                    r6['pass'] = False
                    for v in payload["violations"]:
                        r6['errors'].append(f"{v['type']}: {', '.join(v['types'])}")
                r6['msg'] = (
                    f"md_types={payload['summary']['md_types']}, "
                    f"classify_types={payload['summary']['classify_types']}, "
                    f"violations={payload['summary']['violations_count']}"
                )
        except Exception as e:
            _fail(r6, str(e))
        results['G6'] = r6
        if not r6['pass']: rc = 1

    print(json.dumps(results, ensure_ascii=False, indent=2 if args.pretty else None))
    return rc


# ============================================================================
# task 子命令 — 阶段任务文件管理
# ============================================================================

def cmd_task_session_open(args):
    p = Path(args.file or DEFAULT_TASK_FILE)
    started_at = _now()
    session_id = args.session_id or _session_id_from(started_at)
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(p, TASK_HEADER_TEMPLATE.format(
            stage_title=args.title or 'SW-ARCH 阶段任务',
            stage_desc=args.stage or 'SWE.2/SWE.3 软件架构 + 接口规范',
            command=args.command or 'swe-arch',
            created_at=started_at,
        ))
    text = p.read_text(encoding='utf-8')
    # ISSUE-24：会话中断残留 running 检测——同文件存在无 finished_at 的旧会话
    # （running 行）时自动补 session-close --result interrupted（duration 按
    # now-started 计算），再开新会话；自动补收动作写入 notes，防 integrity-check
    # 才暴露被迫手工补收
    stale_closed = []
    stale_re = re.compile(
        r'^(\| )(S\d{8}-\d{6} \| )([0-9\- :]+?)( \| )— \| — \|([^|]*)\|([^|]*)\| running \|([^|]*)\|',
        re.MULTILINE,
    )
    for m in list(stale_re.finditer(text)):
        if m.group(2).strip() == session_id:  # 同 id 重开视为幂等覆盖，跳过
            continue
        s_started = m.group(3)
        duration = _duration(s_started, started_at)
        new_row = (f'{m.group(1)}{m.group(2)}{s_started}{m.group(4)}{started_at} | {duration} |'
                   f'{m.group(5)}|{m.group(6)}| interrupted |'
                   f'{m.group(7)} [auto-closed by session-open {session_id}: stale running 残留自动收口] |')
        text = text[:m.start()] + new_row + text[m.end():]
        stale_closed.append({'session_id': m.group(2).strip().rstrip(' |'),
                             'closed_as': 'interrupted', 'duration': duration})
    row = (f'| {session_id} | {started_at} | — | — | '
           f'{args.code_baseline or "filesystem"} | '
           f'{args.module_scope or "all"} | running | session 启动；待 Gate Check |\n')
    header_re = re.compile(r'(\| session_id .*?\n\|[-\| ]+\|\n)', re.DOTALL)
    new_text, n = header_re.subn(r'\1' + row, text, count=1)
    if n == 0:
        return _emit_task({'ok': False, 'error': 'session_row_insert_failed'}, args.json, rc=3)
    atomic_write_text(p, new_text)
    payload = {'ok': True, 'session_id': session_id, 'started_at': started_at, 'file': str(p)}
    if stale_closed:
        payload['stale_sessions_auto_closed'] = stale_closed
    return _emit_task(payload, args.json)


def cmd_task_session_close(args):
    p = Path(args.file or DEFAULT_TASK_FILE)
    if not p.exists():
        return _emit_task({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    finished_at = _now()
    text = p.read_text(encoding='utf-8')
    sid = re.escape(args.session_id)
    row_re = re.compile(
        r'^(\| ' + sid + r' \| )([0-9\- :]+?)( \| )— \| — \|([^|]*)\|([^|]*)\| running \|([^|]*)\|',
        re.MULTILINE,
    )
    m = row_re.search(text)
    if not m:
        return _emit_task({'ok': False, 'error': 'session_row_not_found'}, args.json, rc=2)
    started_at = m.group(2)
    duration = _duration(started_at, finished_at)
    new_row = (f'{m.group(1)}{started_at}{m.group(3)}{finished_at} | {duration} |'
               f'{m.group(4)}|{m.group(5)}| {args.result} |{m.group(6)}|')
    new_text = text[:m.start()] + new_row + text[m.end():]
    summary = (f'| {args.session_id} | {args.planned or "—"} | {args.done or "—"} | '
               f'{args.skipped or "—"} | {args.failed or "—"} | {duration} | '
               f'{args.notes or ""} |\n')
    summary_re = re.compile(r'(## 规划 vs 实际.*?\|[-\| ]+\|\n)', re.DOTALL)
    new_text, _ = summary_re.subn(r'\1' + summary, new_text, count=1)
    atomic_write_text(p, new_text)
    return _emit_task({'ok': True, 'session_id': args.session_id, 'finished_at': finished_at, 'duration': duration, 'result': args.result}, args.json)


def cmd_task_row_add(args):
    p = Path(args.file or DEFAULT_TASK_FILE)
    if not p.exists():
        return _emit_task({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    started_at = args.started_at or '—'
    row = (f'| {args.id} | {args.name} | {args.type} | {args.module or "—"} | '
           f'{args.action or ""} | {args.verify or ""} | false | {started_at} | '
           f'— | — | {args.model or "—"} | {args.notes or ""} |\n')
    marker_re = re.compile(r'(<!-- TASK_ROWS_START -->\n)(.*?)(<!-- TASK_ROWS_END -->)', re.DOTALL)
    m = marker_re.search(text)
    if not m:
        return _emit_task({'ok': False, 'error': 'task_rows_markers_not_found'}, args.json, rc=2)
    new_text = text[:m.end(1)] + m.group(2) + row + text[m.start(3):]
    atomic_write_text(p, new_text)
    return _emit_task({'ok': True, 'id': args.id}, args.json)


def cmd_task_row_update(args):
    p = Path(args.file or DEFAULT_TASK_FILE)
    if not p.exists():
        return _emit_task({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    rid = re.escape(args.id)
    row_re = re.compile(r'^\| ' + rid + r' \|.*?\|\n', re.MULTILINE)
    m = row_re.search(text)
    if not m:
        return _emit_task({'ok': False, 'error': f'task_row_not_found: {args.id}'}, args.json, rc=2)
    row = m.group(0)
    cols = [c.strip() for c in row.strip().strip('|').split('|')]
    if len(cols) < 12:
        return _emit_task({'ok': False, 'error': 'malformed_row'}, args.json, rc=2)
    finished_at = args.finished_at or _now()
    if args.status == 'done':
        cols[6] = 'true'
        if cols[7] in ('—', '', '-'):
            cols[7] = finished_at
        cols[8] = finished_at
        try:
            cols[9] = _duration(cols[7], finished_at) if cols[7] != '—' else '—'
        except ValueError:
            cols[9] = '—'
    elif args.status == 'in_progress':
        cols[6] = 'false'
        cols[7] = args.started_at or _now()
    elif args.status in ('skipped', 'failed'):
        cols[6] = 'false'
        cols[8] = finished_at
        if cols[7] not in ('—', '') and cols[7]:
            cols[9] = _duration(cols[7], finished_at)
        cols[11] = f'{cols[11]} [{args.status}]' if cols[11] else args.status
    if args.notes:
        cols[11] = args.notes
    new_row = '| ' + ' | '.join(cols) + ' |\n'
    new_text = text[:m.start()] + new_row + text[m.end():]
    atomic_write_text(p, new_text)
    return _emit_task({'ok': True, 'id': args.id, 'status': args.status}, args.json)


def cmd_task_plan_record(args):
    p = Path(args.file or DEFAULT_TASK_FILE)
    if not p.exists():
        return _emit_task({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    planned_at = args.planned_at or _now()
    row = (f'| {args.session_id} | {args.batch_id} | {args.modules} | '
           f'{args.slot_count} | {args.model_mix} | {planned_at} | '
           f'{args.confirmed_at or "—"} | {args.plan_duration or "—"} | '
           f'{args.notes or ""} |\n')
    plan_header_re = re.compile(r'(## 规划节点.*?\|[-\| ]+\|\n)', re.DOTALL)
    new_text, n = plan_header_re.subn(r'\1' + row, text, count=1)
    if n == 0:
        return _emit_task({'ok': False, 'error': 'plan_table_not_found'}, args.json, rc=2)
    atomic_write_text(p, new_text)
    return _emit_task({'ok': True, 'batch_id': args.batch_id}, args.json)


def cmd_task_integrity_check(args):
    p = Path(args.file or DEFAULT_TASK_FILE)
    if not p.exists():
        return _emit_task({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    failures = []
    for table in ('## 会话日志', '## 规划节点', '## 任务表', '## 规划 vs 实际'):
        if table not in text:
            failures.append(f'missing_table:{table}')
    if re.search(r'^\| S\d{8}-\d{6} \|.*\| running \|', text, re.MULTILINE):
        failures.append('open_session_running')
    for row in re.findall(r'^\| [^|]+ \|[^\n]*\| true \|[^\n]*$', text, re.MULTILINE):
        cols = [c.strip() for c in row.strip().strip('|').split('|')]
        if len(cols) >= 10 and any(cols[i] in ('', '—', '-') for i in (7, 8, 9)):
            failures.append(f'done_row_missing_time:{cols[0]}')
    return _emit_task({'ok': not failures, 'failures': failures}, args.json, rc=0 if not failures else 1)


def add_task_subcommands(sub):
    task = sub.add_parser('task').add_subparsers(dest='task_cmd', required=True)

    so = task.add_parser('session-open')
    so.add_argument('--file', default=DEFAULT_TASK_FILE)
    so.add_argument('--stage')
    so.add_argument('--title')
    so.add_argument('--command')
    so.add_argument('--code-baseline')
    so.add_argument('--module-scope')
    so.add_argument('--session-id')
    so.add_argument('--json', action='store_true')
    so.set_defaults(func=cmd_task_session_open)

    sc = task.add_parser('session-close')
    sc.add_argument('--file', default=DEFAULT_TASK_FILE)
    sc.add_argument('--session-id', required=True)
    sc.add_argument('--result', required=True)
    sc.add_argument('--planned')
    sc.add_argument('--done')
    sc.add_argument('--skipped')
    sc.add_argument('--failed')
    sc.add_argument('--notes')
    sc.add_argument('--json', action='store_true')
    sc.set_defaults(func=cmd_task_session_close)

    ra = task.add_parser('row-add')
    ra.add_argument('--file', default=DEFAULT_TASK_FILE)
    ra.add_argument('--id', required=True)
    ra.add_argument('--name', required=True)
    ra.add_argument('--type', required=True)
    ra.add_argument('--module')
    ra.add_argument('--action')
    ra.add_argument('--verify')
    ra.add_argument('--model')
    ra.add_argument('--notes')
    ra.add_argument('--started-at')
    ra.add_argument('--json', action='store_true')
    ra.set_defaults(func=cmd_task_row_add)

    ru = task.add_parser('row-update')
    ru.add_argument('--file', default=DEFAULT_TASK_FILE)
    ru.add_argument('--id', required=True)
    ru.add_argument('--status', choices=['done', 'in_progress', 'skipped', 'failed'])
    ru.add_argument('--started-at')
    ru.add_argument('--finished-at')
    ru.add_argument('--notes')
    ru.add_argument('--json', action='store_true')
    ru.set_defaults(func=cmd_task_row_update)

    pr = task.add_parser('plan-record')
    pr.add_argument('--file', default=DEFAULT_TASK_FILE)
    pr.add_argument('--session-id', required=True)
    pr.add_argument('--batch-id', required=True)
    pr.add_argument('--modules', required=True)
    pr.add_argument('--slot-count', required=True)
    pr.add_argument('--model-mix', required=True)
    pr.add_argument('--planned-at')
    pr.add_argument('--confirmed-at')
    pr.add_argument('--plan-duration')
    pr.add_argument('--notes')
    pr.add_argument('--json', action='store_true')
    pr.set_defaults(func=cmd_task_plan_record)

    ic = task.add_parser('integrity-check')
    ic.add_argument('--file', default=DEFAULT_TASK_FILE)
    ic.add_argument('--json', action='store_true')
    ic.set_defaults(func=cmd_task_integrity_check)


def main():
    p = argparse.ArgumentParser(description="SW-ARCH 映射契约校验 + 门控校验")
    sub = p.add_subparsers(dest="cmd", required=True)
    add_task_subcommands(sub)

    # parse-baseline-modules: 从基线文档 §6 提取模块清单
    pbm = sub.add_parser(
        "parse-baseline-modules",
        help="从基线 SW-ARCH 文档 §6 表格提取模块清单，输出 JSON"
    )
    pbm.add_argument("--baseline-doc", required=True,
                     help="基线文档路径（如 sw-arch-baseline-doc.md）")
    pbm.add_argument("--source-root", default="project/source/app_src",
                     help="应用源码根（提取 MODULE_CREATE 真实宏名写入 module_id_macro；目录不存在时跳过提取）")
    pbm.add_argument("--out", help="输出 JSON 路径")
    pbm.add_argument("--json", action="store_true")
    pbm.add_argument("--pretty", action="store_true")
    pbm.set_defaults(func=cmd_parse_baseline_modules)

    # code-inventory: 扫描代码基线生成结构化模块清单
    ci = sub.add_parser(
        "code-inventory",
        help="扫描 features/ + common/ 代码基线，生成结构化模块清单 JSON（独立模块/子模块/SRV驱动/SDK驱动）"
    )
    ci.add_argument("--features-dir", help="features/ 源码目录路径")
    ci.add_argument("--common-dir", help="common/ 源码目录路径")
    ci.add_argument("--baseline-modules-json", help="基线模块 JSON（parse-baseline-modules 产出）")
    ci.add_argument("--root", default=".", help="仓库根目录（用于相对路径）")
    ci.add_argument("--out", help="输出 JSON 路径")
    ci.add_argument("--pretty", action="store_true", help="JSON 缩进")
    ci.set_defaults(func=cmd_code_inventory)

    # coverage-gap: 基线模块 ↔ 新 SW-SRS 覆盖/缺口预计算
    cg = sub.add_parser(
        "coverage-gap",
        help="计算基线模块对新 SW-SRS 的覆盖率和缺口，自动建议 retain/evolve/review"
    )
    cg.add_argument("--srs", required=True, help="新 SW-SRS 文件路径")
    cg.add_argument("--baseline-arch", required=True, help="基线 SW-ARCH 文件路径")
    cg.add_argument("--out", required=True, help="输出 coverage-gap JSON 路径")
    cg.add_argument("--pretty", action="store_true", help="JSON 缩进")
    cg.set_defaults(func=cmd_coverage_gap)

    mb = sub.add_parser("mapping-build-skeleton",
                        help="从 SW-SRS 生成 mod-swr-mapping.json 骨架")
    mb.add_argument("--srs", required=True, help="SW-SRS-{spec}.md 路径")
    mb.add_argument("--out", required=True, help="输出 mod-swr-mapping.json 路径")
    mb.add_argument("--baseline-modules-json", help="parse-baseline-modules 输出，用于内嵌 module_catalog")
    mb.add_argument("--code-inventory-json", help="code-inventory 输出，用于内嵌 module_catalog")
    mb.add_argument("--force", action="store_true", help="覆盖已存在文件")
    mb.set_defaults(func=cmd_mapping_build_skeleton)

    ds = sub.add_parser("describe",
                        help="只读描述 JSON 产物结构（top-level key/类型/计数/样例），通用 schema 速查")
    ds.add_argument("--json", required=True, help="待描述的 JSON 文件路径")
    ds.set_defaults(func=cmd_describe)

    mv = sub.add_parser("mapping-validate",
                        help="校验 mod-swr-mapping.json 自洽性（单父 / skipped / 字段）")
    mv.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    mv.add_argument("--threshold-confidence", type=float, default=0.3,
                    help="模块匹配置信度阈值（低于此值 WARNING），默认 0.3")
    mv.add_argument("--fix", action="store_true",
                    help="按分层矩阵自动回填 module_action（不一致项就地修正并落盘）")
    mv.add_argument("--require-impl-status", action="store_true",
                    help="mod-swr-mapping.json 存在但非 skipped SWR 缺 impl_status 字段时，"
                         "返回 ExitCode.IMPL_STATUS_MISSING(=5)（swe-arch ARCH-IMPL-VALIDATE / 任务 6 hard gate）")
    mv.add_argument("--require-arch-complete", action="store_true",
                    help="机械门禁：new/evolve 模块缺 quality_decisions(C1~C5 齐全+answer∈{是,否}) "
                         "或 new 模块缺 duty 时，返回 rc=1 阻断（仅 schema 完整性，不设业务阈值；"
                         "swe-arch 任务 7.3 后 / swe-arch-freeze §0 前置调用）")
    mv.add_argument("--pretty", action="store_true", help="JSON 缩进")
    mv.set_defaults(func=cmd_mapping_validate)

    mc = sub.add_parser("mapping-crosscheck",
                        help="反向校验 SW-ARCH §6.x 父需求列与 mapping 一致")
    mc.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    mc.add_argument("--arch", required=True, help="SW-ARCH-{spec}.md 路径")
    mc.add_argument("--out", required=True,
                    help="输出 mod-swr-titles-crosscheck.md 路径")
    mc.add_argument("--pretty", action="store_true", help="JSON 缩进")
    mc.set_defaults(func=cmd_mapping_crosscheck)

    ai = sub.add_parser("analyze-impl-status",
                        help="SWR 标题→源码符号匹配→标记 impl_status")
    ai.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    ai.add_argument("--code-inventory", required=True, help="code-module-inventory.json 路径")
    ai.add_argument("--terms-file", default=None, help="自定义术语对照表 (默认框架内置)")
    ai.add_argument("--threshold-existing", type=float, default=0.8)
    ai.add_argument("--threshold-partial", type=float, default=0.4)
    ai.add_argument("--symbols-json", default=None,
                    help="impl-recall --symbols-out 落盘的符号索引缓存；存在则复用，跳过源码二次扫描")
    ai.set_defaults(func=cmd_analyze_impl_status)

    rc = sub.add_parser("impl-recall",
                        help="SWR 标题→源码符号召回→候选列表（供 impl-worker 精判）")
    rc.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    rc.add_argument("--code-inventory", required=True, help="code-module-inventory.json 路径")
    rc.add_argument("--terms-file", default=None, help="自定义术语对照表 (默认框架内置)")
    rc.add_argument("--out", required=True, help="输出 swr-impl-candidates.json 路径")
    rc.add_argument("--symbols-out", default=None,
                    help="可选：落盘模块符号索引缓存，供 analyze-impl-status --symbols-json 复用")
    rc.set_defaults(func=cmd_impl_recall)

    qdt = sub.add_parser(
        "quality-decisions-table",
        help="从 mapping.module_catalog[*].quality_decisions 渲染模块质量决策表（JSON 单源，供 preview 取用）")
    qdt.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    qdt.set_defaults(func=cmd_quality_decisions_table)

    mpr = sub.add_parser(
        "mapping-preview-render",
        help="从 mapping 渲染架构预览机械部分（模块清单表 + 负载 N/M/H/U），消除 preview 表双写漂移")
    mpr.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    mpr.set_defaults(func=cmd_mapping_preview_render)

    mrr = sub.add_parser(
        "mapping-review-render",
        help="按 primary 分组渲染 SWR 映射审核清单（仅 ID+标题），消除 AI 逐组手写")
    mrr.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    mrr.set_defaults(func=cmd_mapping_review_render)

    mdv = sub.add_parser(
        "mapping-divergence",
        help="AI 映射完成后事后机械交叉核验（符号覆盖 top-1 vs AI primary），审计打标非预填")
    mdv.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    mdv.add_argument("--code-inventory", required=True, help="code-module-inventory.json 路径")
    mdv.add_argument("--terms-file", default=None, help="自定义术语对照表 (默认框架内置)")
    mdv.add_argument("--symbols-json", default=None,
                     help="impl-recall --symbols-out 落盘的符号索引缓存，存在则复用避免重扫")
    mdv.set_defaults(func=cmd_mapping_divergence)

    cep = sub.add_parser(
        "contract-evidence-prescan",
        help="机械预抽跨模块契约证据(基线§7/§8+模块 API+message_bus),带 mapping 指纹,供 contract 阶段消费")
    cep.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    cep.add_argument("--baseline-sw-arch", default=None, help="基线 SW-ARCH md（抽取 §7/§8）")
    cep.add_argument("--code-inventory", required=True, help="code-module-inventory.json 路径")
    cep.add_argument("--src-root", default=None, help="app_src 根目录（抽 message_bus 证据）")
    cep.add_argument("--out", required=True, help="输出 contract-evidence-cache.json")
    cep.set_defaults(func=cmd_contract_evidence_prescan)

    aic = sub.add_parser(
        "arch-if-contract-build",
        help="从 SW-ARCH + mapping + framework-preview 生成 sw-arch-if-contract.json")
    aic.add_argument("--sw-arch", required=True, help="SW-ARCH 文档路径")
    aic.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    aic.add_argument("--framework-preview", required=True, help="sw-arch-framework-preview.md 路径")
    aic.add_argument("--out", required=True, help="输出 sw-arch-if-contract.json 路径")
    aic.add_argument("--spec-id", required=True, help="项目 spec_id")
    aic.add_argument("--confirmed-at", default="", help="冻结确认时间 YYYY-MM-DD HH:mm:ss")
    aic.add_argument("--base-contract", default=None, help="已有 contract，可作为合并/覆盖输入")
    aic.add_argument("--pretty", action="store_true", help="JSON 缩进")
    aic.set_defaults(func=cmd_arch_if_contract_build)

    cr = sub.add_parser(
        "contract-registry-build",
        help="从 SW-ARCH + mapping + IF 契约生成 SWE.4 机器契约注册表")
    cr.add_argument("--sw-arch", required=True, help="SW-ARCH 文档路径")
    cr.add_argument("--mapping", required=True, help="mod-swr-mapping.json 路径")
    cr.add_argument("--arch-if-contract", required=True, help="sw-arch-if-contract.json 路径")
    cr.add_argument("--arch-modules-json", default=None,
                    help="sw-arch-modules.json，可选；用于补充 module_type/arch_anchor/assembly_hint")
    cr.add_argument("--if-index", required=True, help="SW-IF INDEX 路径")
    cr.add_argument("--if-dir", required=True, help="SW-IF-MOD 文件所在目录")
    cr.add_argument("--app-src-dir", required=True,
                    help="app_src 根目录；对 interface_contract 的每个 function "
                         "在仓库实测声明头回填 header_path(verified)，未命中标 planned")
    cr.add_argument("--shared-types", default=None, help="sw-shared-types.md 路径")
    cr.add_argument("--shared-types-classify", default=None,
                    help="sw-shared-types-classify.json 路径；提供时 shared_type_contract "
                         "直接消费 classify JSON（结构化单源，推荐），优先于 --shared-types 的 md 再解析")
    cr.add_argument("--ui-business-contract", default=None,
                    help="sw-ui-business-contract-*.json；提供时登记 ui_business_contract_ref "
                         "并写入模块 ui_consumption_eligibility（不进入 public API 白名单）")
    cr.add_argument("--workspace-root", default=".",
                    help="workspace 根（解析契约内 source_root/defined_in 相对路径；默认当前目录）")
    cr.add_argument("--out", required=True, help="输出 sw-contract-registry-{spec}.json 路径")
    cr.add_argument("--spec-id", required=True, help="项目 spec_id")
    cr.add_argument("--pretty", action="store_true", help="JSON 缩进")
    cr.set_defaults(func=cmd_contract_registry_build)

    rcc = sub.add_parser(
        "registry-consistency-check",
        help="校验 registry 与 .arch_modules.json 模块集合一致性（消费端权威源闸门）")
    rcc.add_argument("--registry", required=True, help="sw-contract-registry-{spec}.json 路径")
    rcc.add_argument("--arch-modules", default=None, help=".arch_modules.json 路径（缺失则跳过）")
    rcc.add_argument("--swif-dir", default=None,
                     help="SW-IF 目录；提供时启用 ifmod_coverage 检查"
                          "（registry 含非 retain API 的模块必须存在 IF-MOD，否则 fail）")
    rcc.add_argument("--pretty", action="store_true", help="JSON 缩进")
    rcc.set_defaults(func=cmd_registry_consistency_check)

    aic2 = sub.add_parser(
        "arch-if-consistency-check",
        help="校验 swe-arch 三方契约 JSON 一致性（contract/mapping/modules + freeze.confirmed）")
    aic2.add_argument("--contract", required=True,
                       help="sw-arch-if-contract.json 路径")
    aic2.add_argument("--modules", default=None,
                       help="sw-arch-modules.json 路径（可选）")
    aic2.add_argument("--mapping", default=None,
                       help="mod-swr-mapping.json 路径（可选）")
    aic2.add_argument("--pretty", action="store_true", help="JSON 缩进")
    aic2.set_defaults(func=cmd_arch_if_consistency_check)

    cs = sub.add_parser(
        "contract-slice",
        help="从 SW 契约注册表生成单模块 coding-plan params.json")
    cs.add_argument("--registry", required=True, help="sw-contract-registry-{spec}.json 路径")
    cs.add_argument("--module-id", "--module", dest="module_id", required=True, help="目标模块 MOD-NNN")
    cs.add_argument("--arch-file", required=True, help="SW-ARCH 主文档路径")
    cs.add_argument("--srs-file", required=True, help="SW-SRS 主文档路径")
    cs.add_argument("--if-file", required=True, help="SW-IF INDEX 路径")
    cs.add_argument("--project-path", default="project/source/app_src")
    cs.add_argument("--arch-common", default=None, help=".arch_common.json 路径（提供 protocol_doc_anchors）")
    cs.add_argument("--arch-modules", default=None, help=".arch_modules.json 路径（提取 upstream_modules_hint 注入 params）")
    cs.add_argument("--out-dir", default="project/tasks/coding-plan/.spawn")
    cs.add_argument("--pretty", action="store_true", help="JSON 缩进")
    cs.set_defaults(func=cmd_contract_slice)

    q_plan = sub.add_parser(
        "api-id-plan",
        help="为待生成 IF-MOD 模块分配不冲突的 API ID 区间")
    q_plan.add_argument("--if-index", required=True, help="SW-IF INDEX 路径，用于扫描已占用 API ID")
    q_plan.add_argument("--modules", default="", help="待分配模块列表，格式 MOD-004:transport_client,MOD-015:indicator")
    q_plan.add_argument("--modules-json", default=None, help="list-modules 风格 JSON，可选")
    q_plan.add_argument("--start", type=int, default=None, help="显式起始 API 编号；缺省为 max(existing)+1")
    q_plan.add_argument("--block-size", type=int, default=100, help="每模块预留 API ID 数量，默认 100")
    q_plan.add_argument("--out", default=None, help="写出 allocation JSON 路径")
    q_plan.add_argument("--pretty", action="store_true", help="JSON 缩进")
    q_plan.set_defaults(func=cmd_api_id_plan)

    q_api = sub.add_parser(
        "api-id-validate",
        help="校验 SW-IF INDEX 与 IF-MOD 中 API ID 唯一性、范围和一致性")
    q_api.add_argument("--if-index", required=True, help="SW-IF INDEX 路径")
    q_api.add_argument("--if-dir", required=True, help="SW-IF-MOD 文件所在目录")
    q_api.add_argument("--allocation-json", default=None, help="api-id-plan 输出 JSON，可选")
    q_api.add_argument("--sw-if-plan", default=None, help="sw-if-plan.json 路径，可选；缺省按项目布局自动探测")
    q_api.add_argument("--pretty", action="store_true", help="JSON 缩进")
    q_api.set_defaults(func=cmd_api_id_validate)

    q_if_plan = sub.add_parser(
        "sw-if-plan-validate",
        help="校验 sw-if-plan.json 是否按 public API 规划，阻断一需一接口和占位 API")
    q_if_plan.add_argument("--plan", required=True, help="sw-if-plan.json 路径")
    q_if_plan.add_argument("--pretty", action="store_true", help="JSON 缩进")
    q_if_plan.set_defaults(func=cmd_sw_if_plan_validate)

    stc = sub.add_parser(
        "shared-types-classify",
        help="按源码是否已定义对共享类型分类，识别需新增的公共定义（IF类型+DSC+message_bus）")
    stc.add_argument("--plan", required=True, help="sw-if-plan.json 路径")
    stc.add_argument("--contract", default=None, help="sw-arch-if-contract.json 路径（提供 dsc/message_bus）")
    stc.add_argument("--src-root", default="project/source/app_src", help="业务源码根目录")
    stc.add_argument("--if-dir", default=None,
                     help="SW-IF 文档目录；提供时把 IF-MOD 参数表与返回值表中的签名类型并入登记候选（plan 候选优先）")
    stc.add_argument("--out", default=None, help="输出 classify JSON 路径；缺省 stdout")
    stc.add_argument("--spec-id", default=None, help="spec_id")
    stc.add_argument("--pretty", action="store_true", help="JSON 缩进")
    stc.set_defaults(func=cmd_shared_types_classify)

    stv = sub.add_parser(
        "shared-types-validate",
        help="校验 sw-shared-types.md 与 classify JSON 一致（防 jinja2 渲染错误）")
    stv.add_argument("--sw-shared-types", required=True, help="sw-shared-types.md 路径")
    stv.add_argument("--sw-shared-types-classify", required=True, help="classify JSON 路径")
    stv.add_argument("--pretty", action="store_true", help="JSON 缩进")
    stv.set_defaults(func=cmd_shared_types_validate)

    lm = sub.add_parser(
        "list-modules",
        help="列出 SW-ARCH 模块清单")
    lm.add_argument("arch_file", help="SW-ARCH-{spec}.md 路径")
    lm.add_argument("--module-action", default="new,evolve",
                    help="过滤 module_action（逗号分隔，默认 new,evolve）")
    lm.add_argument("--include-section14-coimpl", action="store_true",
                    help="包含 §14 反向追溯 co-impl 模块")
    lm.add_argument("--out", default=None, help="输出 JSON 路径；缺省 stdout")
    lm.add_argument("--pretty", action="store_true", help="JSON 缩进")
    lm.add_argument("--spec", default=None, help="spec_id（缺省从 arch_file 文件名提取）")
    lm.add_argument("--mapping", required=True,
                    help="mod-swr-mapping.json 路径；用 module_catalog 的 "
                         "quality_decisions.C5.answer=是 协议信号校正 module_type，命中 duty 正则漏判的协议模块")
    lm.set_defaults(func=cmd_list_modules)

    ec = sub.add_parser(
        "extract-common",
        help="抽取跨模块公共事实（装配序 / PP/RECSAVE / module_id 宏 / 协议锚点）")
    ec.add_argument("arch_file", help="SW-ARCH-{spec}.md 路径")
    ec.add_argument("--out", default=None, help="输出 JSON 路径；缺省 stdout")
    ec.add_argument("--pretty", action="store_true", help="JSON 缩进")
    ec.add_argument("--spec", default=None, help="spec_id（缺省从 arch_file 文件名提取）")
    ec.set_defaults(func=cmd_extract_common)

    lc = sub.add_parser('layout-check', help='校验 SW-ARCH/SW-IF 新布局并拒绝旧 SW-IF 路径')
    lc.add_argument('--spec', required=True, help='项目 spec id')
    lc.add_argument('--root', default='.', help='仓库根目录，测试可传临时目录')
    lc.add_argument('--phase', choices=['pre', 'post-arch', 'post-if', 'full'], default='full',
                    help='检查阶段：pre 仅查旧布局污染；post-arch 查 SW-ARCH 产物；post-if 查 IF 产物；full 查全量架构包')
    lc.add_argument('--allow-no-if-mod', action='store_true',
                    help='post-if/full 阶段允许无 IF-MOD 文件；仅适用于无 evolve/new 模块的 retain-only 场景')
    lc.add_argument('--strict', action='store_true', help='严格模式；当前始终启用旧路径拒绝')
    lc.add_argument('--pretty', action='store_true', help='JSON 缩进')
    lc.set_defaults(func=cmd_layout_check)

    ap = sub.add_parser(
        "assemble-plan",
        help="从 worker 决策 JSON 机械组装合规 coding-plan-MOD*.md（完全治本：worker 不碰 yaml）")
    ap.add_argument("--decision-file", required=True, help="worker 决策 JSON")
    ap.add_argument("--params-file", required=True, help="{module_id}.params.json")
    ap.add_argument("--source-root", default="project/source/app_src")
    ap.add_argument("--srs-file", default=None)
    ap.add_argument("--out", dest="out_file", default=None)
    ap.add_argument("--pretty", action="store_true")
    ap.set_defaults(func=cmd_assemble_plan)

    fz = sub.add_parser(
        "freeze-interfaces",
        help="接口冻结：从 SW-IF 生成可编译 stub 骨架（new 全量 + 全局集成 / evolve 信息性补缺）")
    fz.add_argument("--swif-dir", default="project/specs/SW-ARCH/SW-IF")
    fz.add_argument("--source-root", default="project/source/app_src")
    fz.add_argument("--spec-id", default=None)
    fz.add_argument("--modules-json",
                    help="[{file,action}] 或 list-modules 风格 JSON")
    fz.add_argument("--module", help="单 SW-IF 文件名（与 --action 配合）")
    fz.add_argument("--action", choices=["new", "evolve"], default="new")
    fz.add_argument("--registry",
                    help="[废弃] 旧 SW-CONTRACT-REGISTRY YAML；现已由 sw-shared-types.md 替代，保留仅向后兼容")
    fz.add_argument("--shared-types", dest="shared_types",
                    help="sw-shared-types.md 路径；缺省时取 --swif-dir 同级 sw-shared-types.md")
    fz.add_argument("--dry-run", action="store_true")
    fz.add_argument("--no-integrate", action="store_true",
                    help="不做 new 模块全局集成（module_id 宏 / 装配序），仅生成 .h/.c 骨架")
    fz.add_argument("--plan-dir", default="project/tasks/coding-plan",
                    help="编码计划目录，供 delta=none 的 new 模块骨架自举解析 source_files")
    fz.add_argument("--pretty", action="store_true")
    fz.set_defaults(func=cmd_freeze_interfaces)

    gc = sub.add_parser('gate-check', help='SWE.2/SWE.3 quality gate checks')
    gc.add_argument('--sw-srs', required=True, help='SW-SRS 文件 glob 模式，如 project/specs/sw-srs/*.md')
    gc.add_argument('--swe-review', required=True, help='SWE.1 审查报告 glob 模式，如 project/specs/sw-srs/review-swe_analysis-*.md')
    gc.add_argument('--sw-arch', required=True, help='SW-ARCH 文件路径')
    gc.add_argument('--if-dir', required=True, help='SW-IF 文档目录')
    gc.add_argument('--if-index', required=True, help='SW-IF INDEX 文件路径')
    gc.add_argument('--framework-preview', required=True, help='framework-preview 文件路径')
    gc.add_argument('--mapping', required=True, help='mod-swr-mapping.json 路径')
    gc.add_argument('--arch-if-contract', default=None,
                    help='sw-arch-if-contract.json 路径；优先作为 SWE.2/SWE.3 衔接契约')
    gc.add_argument('--include-shared-types', action='store_true',
                    help='启用 G6：sw-shared-types 三区一致性校验')
    gc.add_argument('--sw-shared-types', default=None,
                    help='G6 所需：sw-shared-types.md 路径')
    gc.add_argument('--sw-shared-types-classify', default=None,
                    help='G6 所需：classify JSON 路径')
    gc.add_argument('--pretty', action='store_true', help='JSON 格式化缩进')
    gc.set_defaults(func=cmd_gate_check)

    args = p.parse_args()
    return args.func(args)


if __name__ == '__main__':
    sys.exit(main())
