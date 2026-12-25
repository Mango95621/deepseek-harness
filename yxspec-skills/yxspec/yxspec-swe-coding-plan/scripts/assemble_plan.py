#!/usr/bin/env python3
"""assemble_plan.py — 从 worker 决策 JSON 组装合规的 coding-plan-MOD*.md。

完全治本架构核心：worker 只输出语义决策 JSON（不碰 yaml），本脚本把决策 +
三个现成数据源（framework-preview 契约切片 / probe baseline_frozen / srs_lookup）
机械组装成 100% 合规的 plan 文件。task_id 编号、type、msg/dsc/upstream
角色匹配、baseline_frozen dict 格式全部由脚本保证，格式错误物理上不可能发生。

数据流：
  framework-preview → {mid}.params.json （契约切片 + 元数据；源自 SW-ARCH/SW-IF markdown）
  worker            → {mid}.decision.json（business_tasks/protocol/coimpl/unresolved）
  assemble_plan     → coding-plan-{mid}.md（机械组装，validate-tasks 恒过）

契约数据源：
  - msgbus/dsc → SW-ARCH §3.2（关键模块调用链）/ §3.3（DSC 读写方汇总表）
  - API        → SW-IF INDEX §1.2（本次变更接口表）
  - 共享类型   → sw-shared-types.md

被 scan_arch.py 的 assemble-plan 子命令调用，也可独立 CLI 运行。
"""

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path

try:
    import yaml
except ImportError:
    print("ERROR: PyYAML required", file=sys.stderr)
    sys.exit(2)  # FILE_NOT_FOUND（helpers.exit_codes 尚未 import，用字面值）


class _NoAliasDumper(yaml.Dumper):
    """plan frontmatter 序列化禁用锚点/别名（`&id001` / `*id001`）。

    PyYAML 默认对**同一对象的多处引用**发锚点：本文件 `sync_dsc` 段把
    `params.dsc_contract[].subscriber_modules` 的**同一个 list 实例**同时挂在
    `dsc_publishes[].subscribers` 与（原样透传的）`dsc_contract[].subscriber_modules`
    上，于是 dump 出 `&id001`/`*id001`。而 review pack 自带的 `fm_yaml.py` 按设计
    不支持锚点（其自述如此），读 plan 即报「序列项缩进过深」→ review 侧整步 block。
    产出侧禁用锚点是对齐两侧契约的最小改法（PyYAML 读入两种形式皆可，不影响其他消费方）。
    """

    def ignore_aliases(self, data):
        return True


_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
from helpers.atomic_write import atomic_write_text  # noqa: E402
from helpers.exit_codes import ExitCode  # noqa: E402


# ---------- 决策 JSON schema 校验 ----------

def validate_decision(decision):
    """校验 worker 决策 JSON 结构。返回 errors 列表（空=通过）。"""
    errors = []
    if not isinstance(decision, dict):
        return ["decision 根必须是 object"]

    if not decision.get('module_id'):
        errors.append("缺 module_id")

    ba = decision.get('baseline_action_actual')
    if ba not in ('new', 'evolve', 'evolve_from_drift'):
        errors.append(f"baseline_action_actual 非法: {ba!r}（应 new/evolve/evolve_from_drift）")

    if not isinstance(decision.get('protocol_related'), bool):
        errors.append("protocol_related 必须是 bool")

    bts = decision.get('business_tasks')
    if not isinstance(bts, list) or not bts:
        errors.append("business_tasks 必须是非空数组")
    else:
        for i, bt in enumerate(bts):
            p = f"business_tasks[{i}]"
            if not isinstance(bt, dict):
                errors.append(f"{p} 必须是 object")
                continue
            if not isinstance(bt.get('description'), str) or not bt['description'].strip():
                errors.append(f"{p}.description 必须是非空字符串")
            dc = bt.get('done_check')
            if not isinstance(dc, list) or not dc or not all(isinstance(x, str) for x in dc):
                errors.append(f"{p}.done_check 必须是非空字符串数组")
            if not isinstance(bt.get('swr_ids', []), list):
                errors.append(f"{p}.swr_ids 必须是数组")
            if not isinstance(bt.get('target_files', []), list):
                errors.append(f"{p}.target_files 必须是数组")
            da = bt.get('done_assert')
            if da is not None and not (isinstance(da, list) and all(isinstance(x, str) for x in da)):
                errors.append(f"{p}.done_assert 必须是字符串数组或省略")
            # baseline_op 是自由提示字段（plan_io 不校验枚举），仅要求字符串
            bop = bt.get('baseline_op')
            if bop is not None and not isinstance(bop, str):
                errors.append(f"{p}.baseline_op 必须是字符串")

    for i, u in enumerate(decision.get('unresolved') or []):
        if not isinstance(u, dict):
            errors.append(f"unresolved[{i}] 必须是 object")
            continue
        sev = u.get('severity', '')
        if not (sev in ('blocking', 'advisory') or str(sev).startswith('blocking_for_TASK')):
            errors.append(f"unresolved[{i}].severity 非法: {sev!r}")

    return errors


# ---------- 数据源加载 ----------

def _load_probe_cache(cache_path, module_id, module_name, parent_dir_chain=None):
    """读取 worker 预跑的 probe_state 缓存；命中返回 dict，否则 None。

    命中条件：文件存在 + JSON 合法 + module_id/module_name/parent_dir_chain 三匹配。
    parent_dir_chain 纳入校验：probe 输入的父目录链变了（如从模块 ID 修正为目录名），
    旧缓存自动失效重跑，避免复用过期的 module_dir_path（与 probe 入口 fail-fast 闭环）。
    任何异常（文件缺失、JSON 损坏）均返回 None，由调用方 fallback 重跑。
    """
    try:
        if not cache_path.exists():
            return None
        data = json.loads(cache_path.read_text(encoding='utf-8'))
    except Exception:
        return None
    if (data.get('module_id') == module_id
            and data.get('module_name') == module_name
            and data.get('parent_module') == parent_dir_chain):
        return data
    return None


def _run_probe(source_root, module_name, module_id, parent_dir_chain, layer, cache_dir=None):
    """跑 probe_module_state 拿 current_state + baseline_symbols。

    优先复用 worker 预跑的 probe_state_{module_id}.json 缓存；缓存缺失或不匹配
    则重跑。

    parent_dir_chain：父目录名链（远→近，如 'tsp' 或 'tsp/tsp_mqtt'），供 probe
    拼模块路径。来自 params.parent_dir_chain（由 scan_arch 把 parent_module 的
    模块 ID 解析为目录名链）；存量 params 无此字段时由调用方回退为 None。
    """
    # 缓存命中前提：worker(plan-worker W1.1) 与本调用 source_root 同源（plan 阶段成立）。
    if cache_dir is not None:
        cached = _load_probe_cache(Path(cache_dir) / f'probe_state_{module_id}.json',
                                   module_id, module_name, parent_dir_chain)
        if cached is not None:
            sys.stderr.write(f"[metrics] probe {module_id} cache-hit\n")
            return cached
    cmd = [sys.executable, str(_SCRIPT_DIR / 'probe_module_state.py'),
           '--module-name', module_name, '--module-id', module_id,
           '--source-root', source_root, '--extract-baseline-symbols']
    if parent_dir_chain:
        cmd += ['--parent-module', parent_dir_chain]
    if layer in ('APP', 'FUNC'):
        cmd += ['--layer', layer]
    _t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120,
                       encoding='utf-8', errors='replace')
    sys.stderr.write(f"[metrics] probe {module_id} took {int((time.time() - _t0) * 1000)}ms\n")
    if r.returncode != 0:
        raise RuntimeError(f"probe failed rc={r.returncode}: {r.stderr[:200]}")
    return json.loads(r.stdout)


def _run_srs_lookup(srs_file, swr_ids, out_path):
    """跑 srs_lookup 拿 swrs primary summary。swr_ids 为逗号分隔字符串。"""
    if not swr_ids:
        return {'swrs': [], 'not_found': []}
    cmd = [sys.executable, str(_SCRIPT_DIR / 'srs_lookup.py'),
           '--srs-file', srs_file, '--swr-ids', swr_ids,
           '--window-lines', '20', '--out', str(out_path), '--pretty']
    _t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120,
                       encoding='utf-8', errors='replace')
    sys.stderr.write(f"[metrics] srs {Path(out_path).stem} took {int((time.time() - _t0) * 1000)}ms\n")
    if r.returncode != 0:
        raise RuntimeError(f"srs_lookup failed rc={r.returncode}: {r.stderr[:200]}")
    return json.loads(Path(out_path).read_text(encoding='utf-8'))


# ---------- 机械组装 ----------

# ---------- SW-ARCH / SW-IF markdown 表解析 ----------

def _split_md_table_rows(text):
    """从 markdown 文本提取 <heading, rows> 列表。表头分隔行 `|---|` 作为切分标志。
    每段返回 (section_heading, [col_names], [row_dicts])。"""
    # 按表头分隔行切：|---|...|---|
    segments = re.split(r'(\n\|[-\s|]+\|\n)', text)
    results = []
    for i in range(1, len(segments), 2):
        header_line = segments[i-1].rstrip('\n')
        sep_line = segments[i]
        body_text = segments[i+1] if i+1 < len(segments) else ''

        # 取最后一个 #-heading 作为段标题
        head_match = list(re.finditer(r'^#{2,4}\s+(.+)$', header_line, re.MULTILINE))
        heading = head_match[-1].group(1).strip() if head_match else ''

        # 取 header_line 中最后一组 `|col|col|` 行作为表头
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


def _parse_msgbus_dsc_from_arch(arch_file, module_id):
    """从 SW-ARCH markdown §7.5（消息总线契约表）/ §7.4（DSC 读写方）解析契约。
    返回 (msg_pub, msg_sub, dsc_pub, dsc_sub)。"""
    msg_pub, msg_sub, dsc_pub, dsc_sub = [], [], [], []
    # 第二阶段回退：§3.2 依赖表启发式（上游 params 无 msgbus 数据时的兼容）
    msg_pub_deps, msg_sub_deps = [], []
    if not arch_file:
        return msg_pub, msg_sub, dsc_pub, dsc_sub
    try:
        text = Path(arch_file).read_text(encoding='utf-8', errors='replace')
    except Exception:
        return msg_pub, msg_sub, dsc_pub, dsc_sub

    for heading, col_names, rows in _split_md_table_rows(text):
        h_lower = heading.lower()

        # §7.5 消息总线契约表：消息 ID | 发布方模块 | 订阅方模块 | payload 结构体 | 说明
        if any(kw in h_lower for kw in ('消息总线契约', '消息总线', 'message bus')):
            for row in rows:
                msg_id = row.get('消息 id', row.get('消息ID', row.get('消息', '')))
                pub_raw = row.get('发布方模块', '')
                sub_raw = row.get('订阅方模块', '')
                payload = row.get('payload 结构体', row.get('payload', ''))
                desc = row.get('说明', row.get('description', ''))
                pub_mods = re.findall(r'MOD-\d{3}', pub_raw)
                sub_mods = re.findall(r'MOD-\d{3}', sub_raw)
                if not pub_mods and not sub_mods:
                    continue
                if module_id in pub_mods:
                    msg_pub.append({
                        'message_id': msg_id,
                        'mid': module_id,
                        'sid': ','.join(sub_mods),
                        'receivers': sub_mods,
                        'lparam_schema': payload,
                        'description': desc,
                        'source': 'sw-arch-msgbus'})
                if module_id in sub_mods:
                    msg_sub.append({
                        'message_id': msg_id,
                        'mid': ','.join(pub_mods),
                        'sid': module_id,
                        'sender_module': ','.join(pub_mods),
                        'lparam_schema': payload,
                        'description': desc,
                        'source': 'sw-arch-msgbus'})

        # §3.2 关键模块调用链（兼容回退：仅在 msg_pub/msg_sub 为空时生效）
        if any(kw in h_lower for kw in ('关键模块调用链', 'key module call chain', '3.2')):
            for row in rows:
                caller = row.get('调用方模块id', row.get('调用方模块ID', ''))
                callee = row.get('被调用方模块id', row.get('被调用方模块ID', ''))
                if_type = row.get('接口类型', '')
                desc = row.get('依赖说明', '')
                if caller == module_id:
                    msg_pub_deps.append({
                        'mid': caller, 'sid': callee,
                        'receivers': [callee],
                        'lparam_schema': if_type,
                        'description': desc,
                        'source': 'sw-arch-deps'})
                if callee == module_id:
                    msg_sub_deps.append({
                        'mid': caller, 'sid': callee,
                        'sender_module': caller,
                        'lparam_schema': if_type,
                        'description': desc,
                        'source': 'sw-arch-deps'})

        # §3.3 DSC 读写方汇总：DSC 数据项 | 类型 | 写方模块 | 读方模块 | 同步机制 | 说明
        if any(kw in h_lower for kw in ('dsc 读写方', 'dsc reader-writer', '3.3')):
            for row in rows:
                item = row.get('dsc 数据项', row.get('DSC 数据项', ''))
                dtype = row.get('类型', '')
                writer = row.get('写方模块', '')
                readers_raw = row.get('读方模块', '')
                sync = row.get('同步机制', '')
                readers = [r.strip() for r in re.split(r'[,;、]', readers_raw) if r.strip()]
                if writer == module_id:
                    dsc_pub.append({
                        'mod_id': module_id,
                        'share_data': item,
                        'share_data_type': dtype,
                        'subscribers': readers,
                        'sync': sync,
                        'source': 'sw-arch-dsc'})
                if module_id in readers:
                    dsc_sub.append({
                        'publisher_module': writer,
                        'mode': 'ro',
                        'share_data': item,
                        'share_data_type': dtype,
                        'sync': sync,
                        'source': 'sw-arch-dsc'})

    # 优先使用 §7.5 消息总线表解析结果；为空时回退到 §3.2 依赖表启发式
    if not msg_pub:
        msg_pub = msg_pub_deps
    if not msg_sub:
        msg_sub = msg_sub_deps

    return msg_pub, msg_sub, dsc_pub, dsc_sub


def _parse_api_from_if_index(if_file, module_id):
    """从 SW-IF INDEX §1.2（接口动作表）解析 API 契约。
    返回 [api_entry, ...]。"""
    apis = []
    if not if_file:
        return apis
    try:
        text = Path(if_file).read_text(encoding='utf-8', errors='replace')
    except Exception:
        return apis

    for heading, col_names, rows in _split_md_table_rows(text):
        h_lower = heading.lower()
        # §1.2 接口动作表：接口ID | 接口名称 | 接口描述 | 所属模块 | interface_action | 架构层级 | derived_from
        if any(kw in h_lower for kw in ('接口动作表', 'interface action table', '本次变更接口表', 'changed interface table', '1.2')):
            for row in rows:
                mod = row.get('所属模块', '')
                if mod != module_id:
                    continue
                action = row.get('interface_action') or row.get('接口动作') or row.get('接口决策') or row.get('module_action', '')
                entry = {
                    'if_id': row.get('接口id', row.get('接口ID', '')),
                    'function': row.get('接口名称', ''),
                    'description': row.get('接口描述', ''),
                    'provider': mod,
                    'interface_action': action,
                    'header': '',  # 需要 MOD 文档补充
                    'signature': '',  # 需要 MOD 文档补充
                    'source': 'sw-if-index',
                    'role': 'provider',
                }
                if action == 'new':
                    entry['contract_status'] = 'designed_new'
                    entry['implementation_status'] = 'pending_source'
                    entry['verified'] = 'design_contract_pending_source'
                else:
                    entry['verified'] = True
                apis.append(entry)

    return apis


# ---------- 契约字段组装 ----------

def _build_contract_fields(params, module_id, arch_file=None, if_file=None, decision=None):
    """从 framework-preview markdown 数据源机械生成 msg/dsc/upstream 字段。

    数据源：
      - msgbus/dsc → SW-ARCH §3.2 / §3.3 markdown 表
      - API        → SW-IF INDEX §1.2 markdown 表
      - params 中的预解析字段优先（framework-preview 已解析），文件回退补充
      - decision.caller_apis_required[] 合并进 apis（W4-X1 caller-side 自补）
    """
    msg_pub, msg_sub, dsc_pub, dsc_sub, apis = [], [], [], [], []

    # 1) msgbus 契约：优先 params，文件解析补充
    # 字段名兼容：registry/params 切片用 message_id/publisher_modules/subscriber_modules/
    # payload_type（复数数组形态）；旧 schema 用 mid/sid/publisher/subscribers/lparam_typedef。
    # 两者取其一——缺 fallback 会使 msg_* 恒空，静默回退 SW-ARCH markdown 解析
    # （RUN-20260909-102225 warn：dsc_publishes/dsc_subscribes 全空）。
    for e in params.get('msgbus_contract') or []:
        lparam = e.get('lparam_typedef') or e.get('payload_type') or 'void'
        pubs = e.get('publisher_modules') or ([e['publisher']] if e.get('publisher') else [])
        subs = e.get('subscriber_modules') or (e.get('subscribers') or [])
        if module_id in pubs:
            msg_pub.append({'message_id': e.get('message_id') or e.get('mid'),
                            'mid': module_id, 'sid': ','.join(subs),
                            'receivers': subs,
                            'lparam_schema': lparam, 'description': e.get('description', ''),
                            'source': 'sw-arch-msgbus'})
        if module_id in subs:
            msg_sub.append({'message_id': e.get('message_id') or e.get('mid'),
                            'mid': ','.join(pubs), 'sid': module_id,
                            'sender_module': ','.join(pubs),
                            'lparam_schema': lparam, 'description': e.get('description', ''),
                            'source': 'sw-arch-msgbus'})
    if not msg_pub and not msg_sub and arch_file:
        mp, ms, _, _ = _parse_msgbus_dsc_from_arch(arch_file, module_id)
        if not msg_pub:
            msg_pub = mp
        if not msg_sub:
            msg_sub = ms

    # 2) DSC 契约：优先 params，文件解析补充（键名兼容同上：publisher_modules/
    # subscriber_modules 复数数组 vs 旧 publisher/subscribers 单值）
    for e in params.get('dsc_contract') or []:
        share = e.get('share_data_typedef') or e.get('share_data')
        dtype = e.get('share_data_type') or ''
        pubs = e.get('publisher_modules') or ([e['publisher']] if e.get('publisher') else [])
        subs = e.get('subscriber_modules') or (e.get('subscribers') or [])
        if module_id in pubs:
            dsc_pub.append({'mod_id': module_id, 'share_data': share,
                            'share_data_type': dtype,
                            'subscribers': subs, 'sync': e.get('sync', ''),
                            'source': 'sw-arch-dsc'})
        if module_id in subs:
            dsc_sub.append({'publisher_module': ','.join(pubs), 'mode': 'ro',
                            'share_data': share, 'share_data_type': dtype,
                            'sync': e.get('sync', ''), 'source': 'sw-arch-dsc'})
    if not dsc_pub and not dsc_sub and arch_file:
        _, _, dp, ds = _parse_msgbus_dsc_from_arch(arch_file, module_id)
        if not dsc_pub:
            dsc_pub = dp
        if not dsc_sub:
            dsc_sub = ds

    # 3) 跨模块 API 契约：优先 params，文件解析补充
    for e in params.get('cross_module_api_contract') or []:
        callers = e.get('callers') or []
        # 字段名兼容：SW-CONTRACT-REGISTRY / params 切片用 provider_module，
        # 旧 schema 用 provider；两者取其一（缺 fallback 会使 is_provider 恒 False，
        # provider 列恒 None，本模块 public API 全部漏出 upstream_apis）。
        provider = e.get('provider_module') or e.get('provider')
        is_provider = provider == module_id
        if module_id in callers or is_provider:
            # 跳过空占位 stub（retain 模块的 sw-arch-dependency-table 占位条目：
            # function/header_path 全空，写入只会污染 upstream_apis 白名单）
            if not (e.get('function') or '').strip() or not (e.get('header_path') or '').strip():
                continue
            # 字段名兼容：registry/params 切片把动作放顶层 interface_action；旧 schema
            # 嵌套 lifecycle.baseline_action。两者取其一——缺 fallback 会使 ba==new
            # 恒 False，新增契约被误标 verified:True（RUN-20260909-102225 warn）。
            lifecycle = e.get('lifecycle') or {}
            ba = (lifecycle.get('baseline_action') if isinstance(lifecycle, dict) else None) \
                or e.get('interface_action')
            entry = {'function': e.get('function'), 'provider': provider,
                     'header': e.get('header_path'), 'signature': e.get('signature'),
                     'source': 'sw-if-index',
                     'role': 'provider' if is_provider else 'consumer'}
            if ba == 'new':
                entry['contract_status'] = 'designed_new'
                entry['implementation_status'] = 'pending_source'
                entry['verified'] = 'design_contract_pending_source'
            else:
                entry['verified'] = True
            apis.append(entry)
    if not apis and if_file:
        apis = _parse_api_from_if_index(if_file, module_id)

    # === 合并 worker 的 caller_apis_required[]（W4-X1 自补） ===
    if decision:
        for caller_api in decision.get('caller_apis_required') or []:
            if not isinstance(caller_api, dict):
                continue
            fname = caller_api.get('function', '')
            if fname and any(a.get('function') == fname for a in apis):
                continue   # 防重复
            entry = dict(caller_api)
            entry.setdefault('quality', {})
            entry['quality']['source'] = 'probe_inferred'
            entry.setdefault('verified', False)
            entry.setdefault('role', 'caller')
            apis.append(entry)

    return msg_pub, msg_sub, dsc_pub, dsc_sub, apis


# ---------- task / swrs 组装 ----------

# evolve 固定 TASK：done_check 须显式引用 baseline_frozen 符号名（M-X10，plan_io 闸门7）
_EVOLVE_BASELINE_REF_TASK_IDS = ('TASK-001', 'TASK-002', 'TASK-evolve')


def _collect_baseline_symbol_names(baseline_symbols):
    """从 probe baseline_symbols dict 抽出符号名集合（与 plan_io._collect_baseline_symbols 同源）。"""
    names = set()
    if not isinstance(baseline_symbols, dict):
        return names
    for entry in baseline_symbols.get('public_apis') or []:
        if isinstance(entry, dict) and entry.get('name'):
            names.add(str(entry['name']))
    for entry in baseline_symbols.get('public_structs') or []:
        if isinstance(entry, dict) and entry.get('name'):
            names.add(str(entry['name']))
    for entry in baseline_symbols.get('public_enums') or []:
        if isinstance(entry, dict) and entry.get('name'):
            names.add(str(entry['name']))
    for entry in baseline_symbols.get('module_decl') or []:
        if isinstance(entry, dict):
            for key in ('create_module_id_macro', 'init_fn', 'start_fn', 'uninit_fn'):
                if isinstance(entry.get(key), str):
                    names.add(entry[key])
    return names


def _pick_baseline_ref_symbols(baseline_symbols, limit=3):
    """优选 public_apis，其次 structs/enums/module_decl，取前 limit 个用于 done_check 引用。"""
    ordered = []
    for entry in baseline_symbols.get('public_apis') or []:
        if isinstance(entry, dict) and entry.get('name'):
            ordered.append(str(entry['name']))
    for key in ('public_structs', 'public_enums'):
        for entry in baseline_symbols.get(key) or []:
            if isinstance(entry, dict) and entry.get('name'):
                ordered.append(str(entry['name']))
    for entry in baseline_symbols.get('module_decl') or []:
        if isinstance(entry, dict):
            for k in ('create_module_id_macro', 'init_fn'):
                if isinstance(entry.get(k), str):
                    ordered.append(entry[k])
    # 去重保序，过滤过短符号（与闸门7 的 len>=3 一致）
    seen, out = set(), []
    for s in ordered:
        if len(s) >= 3 and s not in seen:
            seen.add(s)
            out.append(s)
        if len(out) >= limit:
            break
    return out


def _build_tasks(business_tasks, baseline_action, baseline_symbols=None):
    """从 worker business_tasks 机械组装 tasks[]（自动编号）。

    evolve 模块安全网（根因①）：对 TASK-001/002/evolve，若 worker 的 done_check
    未命中任何 baseline_frozen 符号名，自动追加一条「保留基线接口」引用，确保 M-X10
    （plan_io 闸门7）恒过。仅在缺失时追加，worker 已写引用的任务零改动。
    """
    is_evolve = baseline_action in ('evolve', 'evolve_from_drift')
    default_op = 'modify' if is_evolve else 'add'
    bf_names = _collect_baseline_symbol_names(baseline_symbols) if is_evolve else set()
    ref_syms = _pick_baseline_ref_symbols(baseline_symbols or {}) if is_evolve and bf_names else []
    tasks = []
    for i, bt in enumerate(business_tasks, 1):
        biz_id = f'TASK-{i:03d}'
        done_check = list(bt.get('done_check') or [])
        # 安全网：evolve 固定 TASK 若 done_check 漏引用 baseline 符号则自动补一条
        if is_evolve and biz_id in _EVOLVE_BASELINE_REF_TASK_IDS and ref_syms:
            joined = ' '.join(str(x) for x in done_check if isinstance(x, str))
            if not any(sym in joined for sym in bf_names if len(sym) >= 3):
                done_check.append(
                    f"保留基线接口：{' / '.join(ref_syms)} 签名与字段顺序不变")
        biz = {
            'task_id': biz_id,
            'type': 'business',
            'baseline_op': bt.get('baseline_op') or default_op,
            'swr_ids': list(bt.get('swr_ids') or []),
            'target_files': list(bt.get('target_files') or []),
            'description': bt.get('description', ''),
            'done_check': done_check,
            'status': 'pending',
        }
        # blocked_by_unresolved 透传（worker 在 task 上标的 TASK 级阻塞）
        if bt.get('blocked_by_unresolved'):
            biz['blocked_by_unresolved'] = list(bt['blocked_by_unresolved'])
        # reuse_candidate 透传（plan 阶段把 existing SWR 标为复用候选；标注不减 task，
        # coding-worker 据此 probe 基线，命中才跳过编码，未命中照常编码——防脏数据漏功能）
        if bt.get('reuse_candidate'):
            biz['reuse_candidate'] = True
        # done_assert 透传（plan-worker 从 SW-IF/DDD 派生的符号清单；coding-worker 标 done
        # 前须落地，write-task-status --source-root 门禁 grep 兜底，缺失退出码 13）
        if bt.get('done_assert'):
            biz['done_assert'] = [str(x) for x in bt['done_assert']
                                  if isinstance(x, str) and x.strip()]
        tasks.append(biz)
    return tasks


def _build_swrs(srs_result, swrs_coimpl):
    """组装 swrs[]：primary 来自 srs_lookup，co-impl 来自 worker 决策。"""
    swrs = []
    for s in srs_result.get('swrs') or []:
        entry = {
            'id': s.get('id'),
            'summary': s.get('summary') or s.get('title') or '',
            'srs_anchor': s.get('srs_anchor'),
            'derived_from': s.get('derived_from'),
            'role': 'primary',
        }
        # 保留 srs_lookup 已提取的标记字段。window_text 不内联进 plan frontmatter
        # （派生数据分层：window_text 占 plan 主体约 78%），由 extract-context-pack 从
        # project/traceability/spawn/srs_lookup_{module_id}.json 按 SWR id 拼回 context_pack.swrs[]
        for opt_field in ('tbd_flags', 'status', 'section_lines'):
            val = s.get(opt_field)
            if val is not None:
                entry[opt_field] = val
        swrs.append(entry)
    for c in swrs_coimpl or []:
        if not isinstance(c, dict):
            continue
        swrs.append({
            'id': c.get('id'),
            'summary': c.get('summary') or '',
            'role': 'co-impl',
            'primary_mod': c.get('primary_mod'),
        })
    return swrs


def _baseline_action_actual(arch_action, probe_state, worker_value):
    """W1 真值表：arch × module_dir_exists 校准。worker_value 优先（已读现状）。"""
    if worker_value in ('new', 'evolve', 'evolve_from_drift'):
        return worker_value
    exists = bool(probe_state.get('module_dir_exists'))
    if arch_action == 'evolve':
        return 'evolve' if exists else 'new'
    # arch=new 但目录已存在 → 反向漂移
    return 'evolve_from_drift' if exists else 'new'


def assemble(decision, params, probe_result, srs_result, now):
    """组装完整 frontmatter dict。"""
    mid = decision['module_id']
    probe_state = probe_result.get('current_state') or probe_result
    baseline_symbols = probe_result.get('baseline_symbols') or {}

    ba_actual = _baseline_action_actual(
        params.get('baseline_action'), probe_state,
        decision.get('baseline_action_actual'))

    arch_file = params.get('arch_file')
    if_file = params.get('if_file')
    msg_pub, msg_sub, dsc_pub, dsc_sub, apis = _build_contract_fields(
        params, mid, arch_file=arch_file, if_file=if_file, decision=decision)
    tasks = _build_tasks(decision['business_tasks'], ba_actual, baseline_symbols)
    swrs = _build_swrs(srs_result, decision.get('swrs_coimpl'))

    fm = {
        'schema': 'coding-plan/v2',
        'spec_id': params.get('spec_id'),
        'module_id': mid,
        'module_name': params.get('module_name'),
        'module_type': params.get('module_type'),
        'layer': params.get('layer'),
        'parent_module': params.get('parent_module'),
        'baseline_action_arch': params.get('baseline_action'),
        'baseline_action_actual': ba_actual,
        'arch_file': params.get('arch_file'),
        'arch_anchor_line': params.get('arch_anchor_line'),
        'arch_anchor': f"sw-arch-{params.get('spec_id')}.md §6 {mid}",
        'srs_file': params.get('srs_file'),
        'if_file': params.get('if_file'),
        'contract_view_file': params.get('contract_view_file'),
        'project_path': params.get('project_path'),
        'repo_interfaces_file': params.get('repo_interfaces_out'),
        'common_deps': [s.strip() for s in (params.get('common_task_refs') or '').split(',') if s.strip()],
        'created': now,
        'module_dir': probe_state.get('module_dir_path'),
    }

    # baseline_frozen：probe 输出恒等拷贝（仅 evolve）
    if ba_actual in ('evolve', 'evolve_from_drift') and baseline_symbols:
        fm['baseline_frozen'] = {
            'public_apis': baseline_symbols.get('public_apis') or [],
            'public_structs': baseline_symbols.get('public_structs') or [],
            'public_enums': baseline_symbols.get('public_enums') or [],
            'module_decl': baseline_symbols.get('module_decl') or [],
        }

    # 契约字段（仅非空才写，保持简洁）
    if msg_pub:
        fm['msg_publishes'] = msg_pub
    if msg_sub:
        fm['msg_subscribes'] = msg_sub
    if dsc_pub:
        fm['dsc_publishes'] = dsc_pub
    if dsc_sub:
        fm['dsc_subscribes'] = dsc_sub
    if apis:
        fm['upstream_apis'] = apis
    elif decision and decision.get('upstream_apis_exempt') is True:
        # worker W4-X3 判定本模块无跨模块业务 API（caller 无条目 + declared_symbols 空，
        # 仅调 al/api/core/common/dsc/utils 基础设施）→ 显式豁免 plan_io 闸门 11
        # （validate_upstream_apis 读 upstream_apis_exempt: true 放行）。
        # 典型场景：container/provider 模块、plain_logic 纯逻辑模块、SW-IF 切片空的 evolve 模块。
        fm['upstream_apis_exempt'] = True
        reason = (decision.get('upstream_apis_exempt_reason')
                  or 'worker 判定无跨模块业务 API（仅基础设施调用）')
        note_line = f'upstream_apis_exempt: {reason}'
        existing = fm.get('notes')
        fm['notes'] = (f'{existing} | {note_line}' if existing else note_line)

    # === 透传 params 契约切片到 plan frontmatter ===
    # do 阶段 worker 通过 context_pack 引用消费，无需再读 project/traceability/spawn/params.json
    # 命令文档完成条件 §4 业务事实要求 plan 必须含这些字段
    for slice_field in (
        'cross_module_api_contract',   # 与 upstream_apis 互补：原始切片含 quality 字段
        'msgbus_contract',
        'dsc_contract',
        'id_contract',
        'shared_type_contract',
        'pin_mapping',
        'assembly',
    ):
        v = params.get(slice_field)
        if v:                            # 仅非空才写，保持简洁
            fm[slice_field] = v

    # pp_additions / recsave_additions：worker W5A 场景二声明的持久化配置扩展（decision 权威，
    # 非 params 切片）——透传到 plan frontmatter 供 do 阶段 coding-worker 消费落码
    for add_field in ('pp_additions', 'recsave_additions'):
        v = decision.get(add_field)
        if v:
            fm[add_field] = v

    # 协议字段（worker 判定）
    fm['protocol_related'] = bool(decision.get('protocol_related'))
    if decision.get('protocol_related'):
        docs = decision.get('protocol_docs') or []
        # Fallback: worker 未产出 protocol_docs 时，用 params 中已解析的协议文档路径
        if not docs:
            candidates = params.get('protocol_doc_candidates')
            if isinstance(candidates, list) and candidates:
                paths = [p for p in candidates if isinstance(p, str) and '.md' in p]
                if paths:
                    docs = [{'path': p, 'sections': [], 'topics': []} for p in paths]
        fm['protocol_docs'] = docs
        if decision.get('protocol_topics'):
            fm['protocol_topics'] = decision['protocol_topics']
        if decision.get('protocol_cmds'):
            fm['protocol_cmds'] = decision['protocol_cmds']
        if decision.get('protocol_field_anchors'):
            fm['protocol_field_anchors'] = decision['protocol_field_anchors']

    fm['swrs'] = swrs
    fm['unresolved'] = decision.get('unresolved') or []
    fm['resolution'] = []
    fm['tasks'] = tasks

    # source_files 兜底聚合：若上游未写入,自动从 tasks[].target_files 聚合去重
    # 满足 plan_io.extract-context-pack 必填校验,避免 do 阶段再跑 backfill 脚本
    if not fm.get('source_files'):
        seen = set()
        agg = []
        for t in tasks:
            for tf in (t.get('target_files') or []):
                if isinstance(tf, str) and tf and tf not in seen:
                    seen.add(tf)
                    agg.append(tf)
        if agg:
            fm['source_files'] = agg

    # 计数
    biz_count = len(decision['business_tasks'])
    fm['swr_count'] = len(swrs)
    fm['api_count'] = len(apis)
    fm['msg_count'] = len(msg_pub) + len(msg_sub)
    fm['task_count'] = len(tasks)
    fm['warnings'] = []

    return fm


def render_markdown(fm):
    """把 frontmatter dict 渲染为 --- 分隔的 markdown（markdown 生态标准）。

    §4 协议：plan frontmatter 必须用 --- 分隔。
    任何 ```yaml 代码块 格式视为违规。
    """
    mid = fm['module_id']
    name = fm.get('module_name', '')
    yaml_text = yaml.dump(fm, Dumper=_NoAliasDumper, allow_unicode=True,
                          default_flow_style=False, sort_keys=False, width=200)
    return (f"---\n{yaml_text}---\n\n"
            f"# 编码计划 — {mid} {name}\n\n"
            f"> 本文件由 scan_arch.py assemble-plan 从 worker 决策 JSON 机械组装；"
            f"机械字段（baseline_frozen/msg/dsc/upstream/swrs/task编号）由脚本保证格式正确。\n")


# ---------- CLI ----------

def _run_validation(plan_file):
    """对组装后的 plan 文件运行 validate-tasks 全部闸门。
    返回 (rc, validation_result_dict)。rc=0 表示全部通过。
    内嵌调用消除编排器侧独立 plan_io.py validate-tasks 子进程开销。
    """
    import importlib.util
    pio_path = Path(__file__).resolve().parent / 'plan_io.py'
    spec = importlib.util.spec_from_file_location('plan_io', pio_path)
    pio = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pio)

    _, plan_data, _, _ = pio._load_plan(plan_file)
    if plan_data is None:
        return ExitCode.INVALID_ARGS, {'validation': 'failed',
                                       'error': 'plan file has no YAML frontmatter',
                                       'gates': {}}

    gates = [
        ('swr_coverage',       pio.validate_swr_coverage,       True),
        ('baseline_frozen',    pio.validate_baseline_frozen,    False),
        ('baseline_drift',     pio.validate_baseline_drift,     False),
        ('followup_blocklist', pio.validate_followup_blocklist, False),
        ('integration_task',   pio.validate_integration_task,   False),
        ('upstream_apis',      pio.validate_upstream_apis,      False),
    ]

    results = {}
    rc = ExitCode.SUCCESS
    for gate_name, gate_fn, needs_file in gates:
        try:
            r = gate_fn(plan_file, plan_data) if needs_file else gate_fn(plan_data)
            results[gate_name] = r
            status = r.get('status', '')
            if status in ('violation', 'gap'):
                rc = max(rc, ExitCode.SWR_COVERAGE_GAP if status == 'gap' else ExitCode.INVALID_ARGS)
        except Exception as e:
            results[gate_name] = {'status': 'error', 'error': str(e)}
            rc = max(rc, ExitCode.INVALID_ARGS)
            continue

    return rc, {'validation': 'ok' if rc == ExitCode.SUCCESS else 'failed', 'gates': results}


def run(decision_file, params_file, source_root, srs_file, out_file,
        now=None, pretty=False):
    """主入口。返回 (rc, result_dict)。"""
    import datetime

    dp = Path(decision_file)
    pp = Path(params_file)
    if not dp.is_file():
        return ExitCode.FILE_NOT_FOUND, {'error': f'decision-file not found: {decision_file}'}
    if not pp.is_file():
        return ExitCode.FILE_NOT_FOUND, {'error': f'params-file not found: {params_file}'}

    try:
        decision = json.loads(dp.read_text(encoding='utf-8'))
    except json.JSONDecodeError as e:
        return ExitCode.TASK_TYPE_MISMATCH, {'error': f'decision JSON parse error: {e}'}

    errors = validate_decision(decision)
    if errors:
        return ExitCode.TASK_TYPE_MISMATCH, {'error': 'decision schema invalid', 'violations': errors}

    params = json.loads(pp.read_text(encoding='utf-8'))
    mid = decision['module_id']

    # 跑 probe（current_state + baseline_frozen）
    # probe 拼路径用父【目录名链】（parent_dir_chain，已把 parent_module 的模块 ID 解析为目录名）；
    # 存量 params.json 无此字段时回退 None（不回退 parent_module——那是模块 ID，probe 会 fail-fast 拒绝）。
    parent_chain = params.get('parent_dir_chain')
    try:
        probe_result = _run_probe(
            source_root, params.get('module_name', ''), mid,
            parent_chain, params.get('layer'),
            cache_dir=pp.parent)
    except Exception as e:
        return ExitCode.FILE_NOT_FOUND, {'error': f'probe failed: {e}'}

    # 跑 srs_lookup（swrs primary）
    # swrs_primary_ids 已是 list（per §A.1 schema），转 CSV 给 srs_lookup.py CLI
    _swrs = params.get('swrs_primary_ids') or []
    swr_ids = ','.join(_swrs) if isinstance(_swrs, list) else _swrs
    srs_out = pp.parent / f'srs_lookup_{mid}.json'
    try:
        srs_result = _run_srs_lookup(srs_file or params.get('srs_file'),
                                     swr_ids, srs_out)
    except Exception as e:
        return ExitCode.FILE_NOT_FOUND, {'error': f'srs_lookup failed: {e}'}

    now = now or datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    fm = assemble(decision, params, probe_result, srs_result, now)
    md = render_markdown(fm)

    if not out_file:
        # run() 层防御：覆盖 scan_arch assemble-plan 子命令 + 独立 CLI 两入口。
        # params.output_file 字段已移除，不再回退；--out 必填。
        return ExitCode.INVALID_ARGS, {'error': 'assemble-plan --out 必填（plan 产出路径）；params.output_file 已移除'}
    out_path = Path(out_file)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(out_path, md)

    # 内嵌 validate（消除编排器侧独立 plan_io.py validate-tasks 子进程调用）
    val_rc, val_result = _run_validation(str(out_path))
    result = {
        'ok': True,
        'module_id': mid,
        'out_file': str(out_path).replace('\\', '/'),
        'baseline_action_actual': fm['baseline_action_actual'],
        'task_count': fm['task_count'],
        'business_task_count': len(decision['business_tasks']),
        'swr_count': fm['swr_count'],
        'api_count': fm['api_count'],
        'msg_count': fm['msg_count'],
        'baseline_frozen_present': 'baseline_frozen' in fm,
        'unresolved_count': len(fm['unresolved']),
        'validation': val_result,
    }
    if val_rc != ExitCode.SUCCESS:
        return val_rc, result
    return ExitCode.SUCCESS, result


def main():
    parser = argparse.ArgumentParser(
        description='从 worker 决策 JSON 组装合规 coding-plan-MOD*.md')
    parser.add_argument('--decision-file', required=True)
    parser.add_argument('--params-file', required=True)
    parser.add_argument('--source-root', default='project/source/app_src')
    parser.add_argument('--srs-file', default=None)
    parser.add_argument('--out', dest='out_file', required=True,
                        help='plan 产出路径（必填；不再回退 params.output_file——该字段已从 params 移除）')
    parser.add_argument('--pretty', action='store_true')
    args = parser.parse_args()

    rc, result = run(args.decision_file, args.params_file, args.source_root,
                     args.srs_file, args.out_file, pretty=args.pretty)
    print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
    sys.exit(rc)


if __name__ == '__main__':
    main()
