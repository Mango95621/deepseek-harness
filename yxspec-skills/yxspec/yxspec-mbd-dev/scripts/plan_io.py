#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan_io.py — 编码计划文件与总索引 frontmatter 读写工具

为 M2 状态迁移服务：状态权威住在 frontmatter YAML 数组里（plan 文件的
`tasks:` / 索引文件的 `modules:`），markdown 表与任务列表标题作为派生视图。

CLI:
  plan_io.py read-tasks <plan_file>
  plan_io.py write-task-status <plan_file> <task_id> <status>
             [--expect-type business]
             [--ts <YYYY-MM-DD HH:MM:SS>] [--field key=val ...]
  plan_io.py validate-tasks <plan_file>
  plan_io.py read-index <index_file>
  plan_io.py write-index-row <index_file> <module_id>
             [--field key=val ...]

向后兼容：若文件尚未含 frontmatter 数组（M2 前的旧格式），从 markdown 表
派生临时数组，并在首次写入时自动迁移到 frontmatter 形式。

退出码：见 :mod:`helpers.exit_codes` 统一字典（SUCCESS=0 / INVALID_ARGS=1 /
FILE_NOT_FOUND=2 / TASK_TYPE_MISMATCH=3 / TASKS_PENDING_ON_DONE=4 /
SWR_COVERAGE_GAP=6 / BASELINE_FROZEN_VIOLATION=7 / BASELINE_DRIFT_VIOLATION=8 /
FOLLOWUP_BLOCKLIST_VIOLATION=9 / INTEGRATION_TASK_MISSING=10）。

闸门总览：
- 退出码 3：write-task-status 必传 --expect-type，类型不一致拒写
- 退出码 4：write-index-row 写 status=done 前校验 plan tasks[] 全部 done
- 退出码 6：validate-tasks 校验业务 TASK 的 swr_ids 合并集合 ⊇ MDG.frontmatter.swrs[]
- 退出码 7：validate-tasks 校验 evolve 模块 baseline_frozen 存在且 TASK-001/002/evolve
            的 done_check 至少一条引用 baseline_frozen 中符号名（M-X10）
"""

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

try:
    import yaml
except ImportError:
    # ISSUE-19：附完整探测指引（msys2/WindowsApps stub 常无 pip，须换 conda 等带 PyYAML 解释器）
    print(
        json.dumps({'error': 'PyYAML not installed; pip install pyyaml',
                    'hint': '探测当前解释器: python3 -c "import yaml"；'
                            '无 pip 的解释器（msys2/WindowsApps stub）请改用已装 PyYAML 的'
                            '解释器（如 conda python）重跑本命令'},
                   ensure_ascii=False),
        file=sys.stderr,
    )
    sys.exit(2)  # FILE_NOT_FOUND（helpers.exit_codes 尚未 import，用字面值）

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
from helpers.atomic_write import atomic_write_text  # noqa: E402
from helpers.exit_codes import ExitCode  # noqa: E402
from helpers.file_lock import file_lock  # noqa: E402


# ---------- 计划文件常量 ----------

# 计划文件 frontmatter 优先 --- 分隔的 YAML 块（markdown 生态标准，§4 协议权威）
# assemble-plan 新产出一律用 --- 分隔
_PLAN_FM_DASHED = re.compile(r'^---\s*\n(.*?)\n---\s*$', re.DOTALL | re.MULTILINE)
_PLAN_FM_FENCED = re.compile(r'```yaml\s*\n(.*?)\n```', re.DOTALL)


def PLAN_YAML_BLOCK_RE(text):
    """优先匹配 --- 分隔的 frontmatter，fallback ```yaml``` 代码块。"""
    m = _PLAN_FM_DASHED.search(text)
    if m:
        return m
    return _PLAN_FM_FENCED.search(text)


def extract_frontmatter_yaml(text: str) -> dict | None:
    """从 plan/INDEX 文件的 markdown 文本中提取 frontmatter YAML。

    使用 PLAN_YAML_BLOCK_RE 优先匹配 --- 分隔的 YAML 块（markdown 标准，§4 协议），
    fallback ```yaml ... ``` 代码块。
    返回解析后的 dict；解析失败或不存在时返回 None。
    供 pipeline_state.py / calc_max_tasks.py 等复用，消除三处独立正则。
    """
    m = PLAN_YAML_BLOCK_RE(text)
    if not m:
        return None
    try:
        data = yaml.safe_load(m.group(1))
        return data if isinstance(data, dict) else None
    except yaml.YAMLError:
        return None

# 任务汇总表表头/分隔
SUMMARY_HEADER = '| 状态 | 任务ID | 任务名称 | SWR 数 | 类型 |'
SUMMARY_SEP = '|------|--------|----------|--------|------|'

# 任务列表标题（兼容三种格式）：
#   `### ⬜ TASK-NNN  <name>`           （仅 emoji）
#   `### ⬜ pending TASK-NNN  <name>`   （emoji + 状态词）
#   `### TASK-NNN  <name>`              （无状态前缀）
TASK_TITLE_RE = re.compile(
    r'^### (?:[⬜🔄✅❌]\s+)?(?:[A-Za-z]+\s+)?(TASK-[\w-]+)\s+(.+?)\s*$',
    re.MULTILINE,
)

# 旧表行：| ⬜ pending | TASK-001 | name | N | type |
SUMMARY_ROW_RE = re.compile(
    r'^\|\s*(?:[⬜🔄✅❌]\s*)?(\w+)?\s*\|\s*(TASK-[\w-]+)\s*\|\s*'
    r'([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\w+)\s*\|',
    re.MULTILINE,
)

STATUS_ICON = {
    'pending': '⬜',
    'planned': '📝',
    'coding': '🔄',
    'partial_done': '◐',
    'done': '✅',
    'failed': '❌',
    'blocked': '⛔',
    'skipped': '⏭️',
    'verified': '🏁',
}
VALID_TASK_STATUS = {'pending', 'coding', 'done', 'failed', 'blocked'}

# task type 与异常（退出码映射见 main）
VALID_TASK_TYPES = ('business',)

# coding-plan INDEX 行 status 合法值。
# done_with_blocked_tasks：worker self_check=passed 但有 task_blockers 跳过的 TASK
# 处于 blocked 状态——此时不应再走 status=done 闸门（tasks[] 含 blocked 不算 pending）。
INDEX_STATUS_VALUES = frozenset({
    'planned', 'coding', 'partial_done', 'done',
    'done_with_blocked_tasks', 'failed', 'blocked',
    'verified', 'verify_stuck', 'review_failed', 'review_cleared',
    'archived',  # v4.1 gap-B 软删除归档终态
})

# verified / verify_stuck 的合法前置状态集合：
# - done / done_with_blocked_tasks：正常验证通过路径
# - verified / verify_stuck：幂等重写（重跑 verify 不应被拦）
# - verify_stuck → verified：人工修复后重验的恢复路径
# write_index_row 闸门与 pipeline_state.cmd_mark_verified 共用，杜绝双写漂移。
VERIFIED_PREV_ALLOWED = frozenset({
    'done', 'done_with_blocked_tasks', 'verified', 'verify_stuck',
})

# archived 软删除终态的合法前置集合（v4.1 §6 M3）：
# 任意活跃态可归档（软删除语义，不同于 verified 窄前置）；archived→archived 幂等；
# 复活（archived→planned）由 reconcile-module-set A∩B 重新命中触发，write_index_row 放行。
ARCHIVED_PREV_ALLOWED = INDEX_STATUS_VALUES - {'archived'}

# unresolved severity 枚举（与 gate_check.scan_unresolved_blocking 严格匹配：
# 仅 severity==SEVERITY_BLOCKING 视为阻塞 gate；降级后的 blocking_for_TASK-XXX
# 与 advisory 由各自归属 TASK / 建议通道处理，不计入 plan 整体阻塞）。
# 注：'resolved' 是 status 字段判定（write_resolution 写入），非 severity 原始值；
# 派生语义见 read_resolution.unresolved_pending，本模块不另立常量。
SEVERITY_BLOCKING = 'blocking'


class TaskTypeMismatch(Exception):
    """write-task-status 的 --expect-type 与目标 task.type 不一致。退出码 3。"""


class TasksPendingOnDone(Exception):
    """write-index-row 写 status=done 时 plan tasks[] 仍有非 done 残留。退出码 4。"""


class InvalidIndexStatus(Exception):
    """write-index-row 收到非法 INDEX status 值（归入 ExitCode.INVALID_ARGS）。"""


class SWRCoverageGap(Exception):
    """validate-tasks 发现业务 TASK 漏 trace MDG.swrs[]。退出码 6。"""


class BaselineFrozenViolation(Exception):
    """validate-tasks 发现 evolve 模块 baseline_frozen 缺失或 TASK-001/002/evolve
    done_check 未引用基线符号。退出码 7（M-X10 闸门）。"""


class BaselineDriftViolation(Exception):
    """validate-tasks 发现反向 baseline_drift 配置错误：arch=new + dir 已存在
    但 baseline_action_actual != 'evolve_from_drift' 或 baseline_frozen 缺失或
    unresolved[] 没有对应的 blocking_for_TASK 阻断项。退出码 8。"""


class FollowupBlocklistViolation(Exception):
    """validate-tasks 发现 tasks[] 中 done_check / check_scope 字面命中
    follow-up TODO 兜底黑名单（如 TODO-FOLLOWUP- 前缀、占位常量、SC 豁免话术）。
    退出码 9。"""


class UpstreamApisMissing(Exception):
    """validate-tasks 发现 plan frontmatter 缺 upstream_apis 且无 upstream_apis_exempt:true 显式豁免。
    退出码 11。"""


class IntegrationTaskMissing(Exception):
    """validate-tasks 发现 APP 层模块有业务实现 task 但缺少集成装配 task
    （description 含「集成装配」哨兵）。退出码 10。
    防止 pub_*/handle_* 等业务函数因无运行期驱动源接入而成死代码。"""


class DoneAssertViolation(Exception):
    """write-task-status 写 status=done 时发现 task.done_assert 中有符号未落在
    target_files 源码里（coding-worker 假完成：标 done 但功能未落地）。退出码 13。

    done_assert 符号由 plan-worker 在拆 task 时定义（new task 据 SW-IF public API + SWR
    + 协议锚点；evolve 据 baseline_frozen），标 done 前以 word boundary 在 target_files
    检索；运行时正确性仍归 verify，本闸门只守"符号在不在"。"""


# ---------- 索引文件常量 ----------

# v2 schema：模块行表头列序（删除「MDG 文档」，新增「类型」/「blocking」/「common_deps」等）
INDEX_TABLE_COLS = [
    '模块ID', '模块名', '类型', 'baseline_action', 'arch_anchor',
    '计划文件', '任务数', 'blocking', 'advisory', '状态',
    'plan_start', 'plan_done_at', 'coding_start', 'coding_done_at',
    'verify_start', 'verify_done_at', '备注',
]
INDEX_COL_TO_KEY = {
    '模块ID': 'module_id',
    '模块名': 'module_name',
    '类型': 'type',
    'baseline_action': 'baseline_action',
    'arch_anchor': 'arch_anchor',
    '计划文件': 'plan_file',
    '任务数': 'task_count',
    'blocking': 'blocking_unresolved',
    'advisory': 'advisory_unresolved',
    '状态': 'status',
    'plan_start': 'plan_start',
    'plan_done_at': 'plan_done_at',
    'coding_start': 'coding_start',
    'coding_done_at': 'coding_done_at',
    'verify_start': 'verify_start',
    'verify_done_at': 'verify_done_at',
    '备注': 'notes',
}

# v2 schema 标识
INDEX_SCHEMA_V2 = 'coding-plan-index/v2'
PLAN_SCHEMA_V2 = 'coding-plan/v2'


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


# ---------- 字段别名 / 禁字段配置 ----------

_ALIAS_CONFIG_PATH = Path(__file__).parent / 'schemas' / 'plan_aliases.json'


def _load_alias_config():
    """从 schemas/plan_aliases.json 读字段别名与禁字段集合。

    配置文件缺失或解析失败时返回空配置（不阻断写操作，避免启动期依赖）。
    新增别名 / 禁字段只需追加配置文件，无需改 plan_io.py。
    """
    try:
        text = _ALIAS_CONFIG_PATH.read_text(encoding='utf-8')
        data = json.loads(text)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {'aliases': {}, 'forbidden_fields': []}
    return {
        'aliases': dict(data.get('aliases') or {}),
        'forbidden_fields': list(data.get('forbidden_fields') or []),
    }


def _enforce_no_alias_or_forbidden(fields, source='write'):
    """硬校验：fields 中不得包含 aliases 表的别名或禁字段集合中的字段。

    aliases 表登记的是 frontmatter 字段的非规范别名（如 common_task_refs），
    写入时直接抛 AliasFieldViolation 拒绝；禁字段（如 mdg_file）从未允许进入
    plan frontmatter，同样拒绝。
    """
    cfg = _load_alias_config()
    aliases = cfg['aliases']
    forbidden = set(cfg['forbidden_fields'])
    used_aliases = sorted(set(fields.keys()) & set(aliases.keys()))
    used_forbidden = sorted(set(fields.keys()) & forbidden)
    if used_aliases or used_forbidden:
        raise AliasFieldViolation(
            f'{source} rejected: forbidden_field_or_alias '
            f'aliases={used_aliases} forbidden={used_forbidden}. '
            f'请运行 migrate_plan_aliases.py 自动迁移，'
            f'或参见 schemas/plan_aliases.json 了解当前别名表。'
        )


class AliasFieldViolation(Exception):
    """字段别名或禁字段硬校验失败。"""


# ---------- 计划文件读写 ----------

def _load_plan(path):
    text = Path(path).read_text(encoding='utf-8')
    m = PLAN_YAML_BLOCK_RE(text)
    if not m:
        return text, None, None, None
    raw = m.group(1)
    data = yaml.safe_load(raw) or {}
    # m.start(1) / m.end(1) 是 yaml 块内部文本区间
    return text, data, m.start(1), m.end(1)


def _derive_tasks_from_markdown(text):
    """从老格式 markdown 任务汇总表派生最小 tasks 数组（迁移过渡用）。"""
    tasks = []
    for m in SUMMARY_ROW_RE.finditer(text):
        status, tid, name, swr_n, type_ = m.groups()
        status = (status or 'pending').strip()
        if status not in VALID_TASK_STATUS:
            status = 'pending'
        tasks.append({
            'task_id': tid,
            'name': name.strip(),
            'status': status,
            'type': type_.strip(),
            'swr_count': int(swr_n),
        })
    # 从任务列表标题段读 swr_ids（如果有同级 yaml 块）
    return tasks


def read_tasks(plan_file):
    text, data, _, _ = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan file has no ```yaml frontmatter block: {plan_file}')
    tasks = data.get('tasks')
    if isinstance(tasks, list) and tasks:
        return {'legacy': False, 'tasks': tasks}
    return {'legacy': True, 'tasks': _derive_tasks_from_markdown(text)}


def write_task_status(plan_file, task_id, status, ts=None, extra_fields=None,
                      expect_type=None, source_root=None):
    """更新单个 TASK 的状态。

    type 一致性闸门（expect_type）：
        非 None 时校验目标 task.type 必须等于 expect_type；不匹配抛
        TaskTypeMismatch（退出码 3）。coding-worker 调用时传 'business'。

    done_assert 落地闸门（source_root）：
        status='done' 且 source_root 非空时，校验 task.done_assert 中每个符号都已
        落在 task.target_files 源码里；有缺失抛 DoneAssertViolation（退出码 13）。
        source_root 为 app_src 绝对路径；不传则跳过（纯 plan 操作不卡）。
    """
    if status not in VALID_TASK_STATUS:
        raise ValueError(
            f'invalid status {status!r}; expected one of {sorted(VALID_TASK_STATUS)}'
        )
    if expect_type is not None and expect_type not in VALID_TASK_TYPES:
        raise ValueError(
            f'invalid --expect-type {expect_type!r}; expected one of {list(VALID_TASK_TYPES)}'
        )
    ts = ts or _now()

    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan file has no ```yaml frontmatter block: {plan_file}')

    if not isinstance(data.get('tasks'), list) or not data['tasks']:
        data['tasks'] = _derive_tasks_from_markdown(text)

    target = next((t for t in data['tasks'] if t.get('task_id') == task_id), None)
    if target is None:
        raise KeyError(f'task_id {task_id!r} not found in {plan_file}')

    # 闸门 1：type 一致性校验
    if expect_type is not None:
        actual_type = target.get('type', 'business')
        if actual_type != expect_type:
            raise TaskTypeMismatch(
                f'task_type_mismatch: task_id={task_id} actual={actual_type} '
                f'expected={expect_type}'
            )

    # 闸门 2：done_assert 符号落地校验（status=done 时防 coding-worker 假完成）
    if status == 'done' and source_root:
        missing = validate_done_assert(target, source_root)
        if missing:
            raise DoneAssertViolation(
                f'done_assert_violation: task_id={task_id} 符号未落在 '
                f"target_files={target.get('target_files') or []} 源码中: {missing}"
            )

    target['status'] = status
    if status == 'coding':
        target.setdefault('started_at', ts)
    elif status in ('done', 'failed'):
        target.setdefault('started_at', ts)
        target['finished_at'] = ts
    if extra_fields:
        target.update(extra_fields)

    data['last_updated'] = ts

    new_yaml = yaml.dump(
        data, allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)
    return target


def _refresh_plan_markdown(text, tasks):
    """重写任务汇总表表行 + 任务列表标题的状态图标。"""
    # 1) 任务汇总表
    pat = re.compile(
        re.escape(SUMMARY_HEADER) + r'\n' + re.escape(SUMMARY_SEP) + r'\n'
        + r'((?:\|.*\n)+)'
    )
    m = pat.search(text)
    if m:
        new_rows = []
        for t in tasks:
            status = t.get('status', 'pending')
            icon = STATUS_ICON.get(status, '⬜')
            tid = t.get('task_id', '')
            name = t.get('name', '')
            if isinstance(t.get('swr_ids'), list):
                swr_n = len(t['swr_ids'])
            else:
                swr_n = t.get('swr_count', 0)
            type_ = t.get('type', '')
            new_rows.append(
                f'| {icon} {status} | {tid} | {name} | {swr_n} | {type_} |'
            )
        text = text[:m.start(1)] + '\n'.join(new_rows) + '\n' + text[m.end(1):]

    # 2) 任务列表标题
    def _sub(m):
        tid = m.group(1)
        name = m.group(2)
        t = next((x for x in tasks if x.get('task_id') == tid), None)
        if t is None:
            return m.group(0)
        icon = STATUS_ICON.get(t.get('status', 'pending'), '⬜')
        return f'### {icon} {tid} {name}'

    text = TASK_TITLE_RE.sub(_sub, text)
    return text


# ---------- SWR 覆盖校验（闸门 4） ----------

def _read_plan_swr_set(plan_data):
    """从 plan frontmatter swrs[] 字段抽 SWR-ID 集合。

    返回 (ids, error_str_or_None)。error_str 非 None 表示无法采信（字段缺失等）。
    """
    if not isinstance(plan_data, dict):
        return set(), 'plan_data_not_mapping'
    swrs = plan_data.get('swrs')
    if not isinstance(swrs, list):
        return set(), None  # 字段缺失视为本模块无 SWR（不阻断）
    ids = set()
    for s in swrs:
        if isinstance(s, dict):
            # role=co-impl 的 SWR 由 swrs[].summary 承载局部职责，不要求 business_tasks 覆盖
            # 与 assemble_plan.py:619~626 的 primary 覆盖硬闸门检查对齐
            if s.get('role') == 'co-impl':
                continue
            if s.get('id'):
                ids.add(s['id'])
        elif isinstance(s, str):
            ids.add(s)
    return ids, None


def validate_swr_coverage(plan_file, plan_data):
    """校验业务 TASK 的 swr_ids 合并集合 ⊇ plan frontmatter swrs[] 自身 ID 集合。

    跳过条件（不阻断、视为通过）：
      - plan frontmatter 缺 swrs[] 字段（COMMON plan / 老 plan 兼容）
      - swrs[] 为空集（无可对账目标）

    返回 dict：{'covered_count', 'plan_total', 'gap_count', 'gap_ids', 'status'}
    status in {'ok','skipped','gap'}；status='gap' 时调用方应抛 SWRCoverageGap。
    """
    if not isinstance(plan_data, dict):
        return {'status': 'skipped', 'reason': 'no_plan_data'}

    plan_swrs, err = _read_plan_swr_set(plan_data)
    if err:
        return {'status': 'skipped', 'reason': err}
    if not plan_swrs:
        return {'status': 'skipped', 'reason': 'plan_swrs_empty', 'plan_total': 0}

    tasks = plan_data.get('tasks') or []
    biz_swr_union = set()
    for t in tasks:
        if not isinstance(t, dict):
            continue
        if t.get('type', 'business') != 'business':
            continue
        ids = t.get('swr_ids') or []
        if isinstance(ids, list):
            for sid in ids:
                if isinstance(sid, str):
                    biz_swr_union.add(sid)

    gap = sorted(plan_swrs - biz_swr_union)
    return {
        'status': 'gap' if gap else 'ok',
        'plan_total': len(plan_swrs),
        'covered_count': len(plan_swrs & biz_swr_union),
        'gap_count': len(gap),
        'gap_ids': gap,
    }


# ---------- evolve baseline_frozen 校验（闸门 7，M-X10）----------

# 演进固定三 TASK（W7.5 + W7.2 + W7.4 中的 TASK-001 / TASK-002 / TASK-evolve）
_EVOLVE_REQUIRED_TASK_IDS = ('TASK-001', 'TASK-002', 'TASK-evolve')


def _collect_baseline_symbols(plan_data):
    """从 plan frontmatter baseline_frozen 抽出全部符号名集合。

    返回 set（含 public_apis.name / public_structs.name / public_enums.name
    + 各 struct.fields[] / enums.values[] + module_decl 各字段值）。
    """
    bf = plan_data.get('baseline_frozen') if isinstance(plan_data, dict) else None
    if not isinstance(bf, dict):
        return set()
    names = set()

    for entry in bf.get('public_apis') or []:
        if isinstance(entry, dict) and entry.get('name'):
            names.add(str(entry['name']))

    for entry in bf.get('public_structs') or []:
        if not isinstance(entry, dict):
            continue
        if entry.get('name'):
            names.add(str(entry['name']))
        for f in entry.get('fields') or []:
            if isinstance(f, str):
                names.add(f)

    for entry in bf.get('public_enums') or []:
        if not isinstance(entry, dict):
            continue
        if entry.get('name'):
            names.add(str(entry['name']))
        for v in entry.get('values') or []:
            if isinstance(v, str):
                names.add(v)

    for entry in bf.get('module_decl') or []:
        if not isinstance(entry, dict):
            continue
        for key in ('create_module_id_macro', 'init_fn', 'start_fn', 'uninit_fn'):
            val = entry.get(key)
            if isinstance(val, str):
                names.add(val)

    return names


# 标识符合法性校验（抽符号时过滤模板占位/括号残片/噪声）
_IDENT_RE = re.compile(r'[A-Za-z_][A-Za-z_0-9]*')


def _collect_plan_declared_symbols(plan_data):
    """从 plan frontmatter 抽出全部"本计划声明/引用的符号名"集合（供 plan_lint R1 放行集复用）。

    在 _collect_baseline_symbols（baseline_frozen 全段：public_apis/structs/enums.name +
    structs.fields[] + enums.values[] + module_decl 四键）基础上，扩展 4 个顶层段的符号：
      - shared_type_contract[].name（DSC 共享类型/枚举/struct；name 可能 ' / ' 多符号合并，按分隔拆分）
      - pp_additions[].enum_name（PP 参数 ID 真符号承载）
      - cross_module_api_contract[].function（跨模块 API；空串跳过）
      - upstream_apis[].function（上游 API）

    设计选择（通用、零误报机械地板）：
      - shared_type_contract.name 多符号串按 \\s*/\\s* 拆分 + fullmatch 标识符校验（过滤括号/模板噪声）
      - pp_additions.pp_id_macro 不抽（MK_PP_ID(...) 编译期生成表达式，非可引用符号；且不带 /
        前缀，R1 external_prefixes 过滤天然不查）
      - 所有 token 经 _IDENT_RE.fullmatch 校验，含非标识符字符的残片自动丢弃
    """
    names = _collect_baseline_symbols(plan_data)
    if not isinstance(plan_data, dict):
        return names

    # id_contract[].module_id_macro（module ID 宏；new 模块无 baseline_frozen，宏在此登记）
    for entry in plan_data.get('id_contract') or []:
        if not isinstance(entry, dict):
            continue
        macro = entry.get('module_id_macro')
        if isinstance(macro, str) and _IDENT_RE.fullmatch(macro):
            names.add(macro)

    # shared_type_contract[].name（可能 ' / ' 多符号合并）
    for entry in plan_data.get('shared_type_contract') or []:
        if not isinstance(entry, dict):
            continue
        raw = entry.get('name')
        if not isinstance(raw, str):
            continue
        for token in re.split(r'\s*/\s*', raw):
            token = token.strip()
            if token and _IDENT_RE.fullmatch(token):
                names.add(token)

    # pp_additions[].enum_name（PP ID 真符号；pp_id_macro 不抽）
    for entry in plan_data.get('pp_additions') or []:
        if not isinstance(entry, dict):
            continue
        en = entry.get('enum_name')
        if isinstance(en, str) and _IDENT_RE.fullmatch(en):
            names.add(en)

    # cross_module_api_contract[].function（空串跳过）
    for entry in plan_data.get('cross_module_api_contract') or []:
        if not isinstance(entry, dict):
            continue
        fn = entry.get('function')
        if isinstance(fn, str):
            fn = fn.strip()
            if fn and _IDENT_RE.fullmatch(fn):
                names.add(fn)

    # upstream_apis[].function
    for entry in plan_data.get('upstream_apis') or []:
        if not isinstance(entry, dict):
            continue
        fn = entry.get('function')
        if isinstance(fn, str):
            fn = fn.strip()
            if fn and _IDENT_RE.fullmatch(fn):
                names.add(fn)

    return names


def validate_done_assert(task, source_root):
    """校验 task.done_assert 符号是否真落在 target_files 源码里。

    done_assert 列出本 task 必须落地到代码的符号（函数名 / 注册点 / 路由分支），由
    plan-worker 在拆 task 时定义（new task 据 SW-IF public API + SWR + 协议锚点；evolve
    据 baseline_frozen；coding-plan 升格为编码契约唯一承载体）。标 done 前逐符号在 target_files
    里以 word boundary 检索；任一符号在所有 target_files 都找不到即记为缺失——
    这是 do 阶段防"标 done 但功能未落地"的硬门禁（运行时正确性仍归 verify）。

    Args:
        task: plan frontmatter 的单个 task dict，含 done_assert[] 与 target_files[]。
        source_root: target_files 相对的源码根目录（app_src 绝对路径）；为 None 时
            跳过检索返回空（纯 plan 校验 / 无源码上下文的调用方不卡，向后兼容）。

    Returns:
        缺失符号名列表；空列表表示全部命中或无需校验。
    """
    if not source_root or not isinstance(task, dict):
        return []
    asserts = task.get('done_assert')
    if not isinstance(asserts, list) or not asserts:
        return []
    targets = task.get('target_files')
    if not isinstance(targets, list) or not targets:
        return []

    root = Path(source_root)
    contents = []
    for rel in targets:
        if not isinstance(rel, str) or not rel.strip():
            continue
        try:
            contents.append((root / rel.strip()).read_text(encoding='utf-8', errors='replace'))
        except OSError:
            contents.append(None)

    missing = []
    for sym in asserts:
        if not isinstance(sym, str) or not sym.strip():
            continue
        pat = re.compile(r'\b' + re.escape(sym.strip()) + r'\b')
        if not any(c is not None and pat.search(c) for c in contents):
            missing.append(sym.strip())
    return missing


def _is_evolve_plan(plan_data):
    """判断是否为 evolve 模块（含 evolve_from_drift；缺则回退看 _arch）。

    `evolve_from_drift` 是 baseline_drift 反向漂移场景（arch=new 但 dir 已存在）下
    plan-worker 强制设置的值，与 `evolve` 共享 baseline_frozen 填充与 M-X10 校验路径。
    """
    if not isinstance(plan_data, dict):
        return False
    actual = plan_data.get('baseline_action_actual')
    if actual:
        return str(actual).strip() in ('evolve', 'evolve_from_drift')
    arch = plan_data.get('baseline_action_arch')
    return str(arch or '').strip() == 'evolve'


def _baseline_drift_skip(plan_data):
    """baseline_drift 跳过 M-X10 场景：
      - 正向漂移：arch=evolve 但 actual=new（模块目录不存在）→ 跳过
      - 反向漂移：arch=new 且 actual=evolve_from_drift → **不跳过**（必须填 baseline_frozen）

    `current_state.module_dir_exists == false` 仅在 actual!=evolve_from_drift 时
    才视为漂移跳过；evolve_from_drift 场景下 dir 必定存在，应当填 baseline_frozen。
    """
    if not isinstance(plan_data, dict):
        return False
    actual = str(plan_data.get('baseline_action_actual') or '').strip()
    arch = str(plan_data.get('baseline_action_arch') or '').strip()
    # 反向漂移强制走完整 evolve 校验路径
    if actual == 'evolve_from_drift':
        return False
    if arch == 'evolve' and actual and actual not in ('evolve', 'evolve_from_drift'):
        return True
    cs = plan_data.get('current_state')
    if isinstance(cs, dict) and cs.get('module_dir_exists') is False:
        return True
    return False


def validate_baseline_drift(plan_data):
    """反向 baseline_drift 闸门：

    触发条件：baseline_action_arch=new 且 current_state.module_dir_exists=true
      → baseline_action_actual 必须为 'evolve_from_drift'
      → baseline_frozen 必须非空（与正常 evolve 同等要求）
      → unresolved[] 必须含一条 severity 形如 'blocking_for_TASK-002' 的项，且其
        topic 含 'baseline_drift' 字样

    返回 dict：{'status': 'ok'|'skipped'|'violation', 'reason', 'violations': [...]}
    status='violation' 时调用方应抛 BaselineDriftViolation（退出码 8）。
    """
    if not isinstance(plan_data, dict):
        return {'status': 'skipped', 'reason': 'plan_data_invalid'}

    arch = str(plan_data.get('baseline_action_arch') or '').strip()
    cs = plan_data.get('current_state')
    dir_exists = isinstance(cs, dict) and cs.get('module_dir_exists') is True
    if arch != 'new' or not dir_exists:
        return {'status': 'skipped', 'reason': 'no_reverse_drift_condition'}

    actual = str(plan_data.get('baseline_action_actual') or '').strip()
    violations = []

    if actual != 'evolve_from_drift':
        violations.append(
            f"baseline_action_actual={actual!r} 但触发反向 drift 条件 "
            f"(arch=new + module_dir_exists=true)；必须设为 'evolve_from_drift'"
        )

    bf = plan_data.get('baseline_frozen')
    if not isinstance(bf, dict) or not any(
            (bf.get(k) or []) for k in ('public_apis', 'public_structs',
                                         'public_enums', 'module_decl')):
        violations.append(
            'baseline_frozen 缺失或全部子字段为空；反向 drift 必须按 evolve 路径填充'
        )

    unresolved = plan_data.get('unresolved') or []
    drift_u_found = False
    for u in unresolved:
        if not isinstance(u, dict):
            continue
        topic = str(u.get('topic') or '')
        sev = str(u.get('severity') or '')
        if 'baseline_drift' in topic and sev.startswith('blocking_for_TASK'):
            drift_u_found = True
            break
    if not drift_u_found:
        violations.append(
            'unresolved[] 缺少 baseline_drift 阻断项 '
            "(topic 含 'baseline_drift' 且 severity 形如 'blocking_for_TASK-XXX')"
        )

    if violations:
        return {
            'status': 'violation',
            'reason': 'reverse_baseline_drift_misconfig',
            'violations': violations,
        }
    return {'status': 'ok'}


# ---------- follow-up TODO 兜底字面黑名单 ----------

# W7-X1 字面黑名单（参 plan-worker-mod-prompt.md §W6-X2 / §W7.5(W7-X1) / W7-X1）
# 任一命中即拒收（退出码 9）
_FOLLOWUP_BLOCKLIST_PATTERNS = (
    re.compile(r'TODO-FOLLOWUP-'),                                    # follow-up TODO 兜底
    re.compile(r'除\s*follow[-\s]?up\s*TODO\s*外'),                    # SC 豁免话术
    re.compile(r'除\s*[^零]*?\s*外其它零容忍'),                       # 通用豁免话术
    re.compile(r'占位\s*(?:常量|FALSE|TRUE|0|1\b)'),                   # 占位常量兜底
    re.compile(r'TODO-FOLLOWUP-\*\s*注释允许保留'),                   # 显式开后门
)


def validate_followup_blocklist(plan_data):
    """闸门 9：tasks[] 中 done_check 字面禁止 follow-up TODO 兜底。

    扫所有 TASK 的 done_check[] 字段；
    任一字符串命中黑名单 → 退出码 9。

    返回 dict：{'status': 'ok'|'skipped'|'violation', 'reason', 'violations': [...]}
    """
    if not isinstance(plan_data, dict):
        return {'status': 'skipped', 'reason': 'plan_data_invalid'}
    tasks = plan_data.get('tasks') or []
    if not isinstance(tasks, list) or not tasks:
        return {'status': 'skipped', 'reason': 'tasks_empty'}

    violations = []
    for t in tasks:
        if not isinstance(t, dict):
            continue
        tid = t.get('task_id', '?')
        field = 'done_check'
        items = t.get(field) or []
        if not isinstance(items, list):
            continue
        for idx, item in enumerate(items):
            if not isinstance(item, str):
                continue
            for pat in _FOLLOWUP_BLOCKLIST_PATTERNS:
                m = pat.search(item)
                if m:
                    snippet = item if len(item) <= 100 else item[:100] + '…'
                    violations.append(
                        f'{tid}.{field}[{idx}] 命中字面黑名单 {m.group(0)!r}：'
                        f'{snippet!r}（应通过 §W6-X2 升级为 blocking_for_TASK 走决议路径）'
                    )
                    break  # 单条 item 命中一次即记录，不再重复扫其他模式

    if violations:
        return {
            'status': 'violation',
            'reason': 'followup_blocklist_hit',
            'violations': violations,
        }
    return {'status': 'ok'}


_INTEGRATION_TASK_SENTINEL = '集成装配'


def validate_integration_task(plan_data):
    """闸门 10（集成装配任务）：

    APP 层模块的任务模型只拆"零件"（pub_*/handle_* 等叶子组包/解析函数），
    从不拆"装配"（把叶子接入 1s tick / topic dispatch 等运行期驱动源），
    导致编码后业务函数成死代码（PC 验证 R3 实证：mqtt_pub_gps/status 全工程
    零调用者，登录后从不主动上报；commit 41366d0 才补回 mqtt_report_tick_1s）。

    本闸门强制：layer==APP 且有真实业务（≥1 个 business task 带非空 swr_ids）的
    模块，tasks[] 必须含一个 description 含哨兵「集成装配」的 business task。

    哨兵「集成装配」刻意与既有 TASK-002「模块骨架与装配」的「骨架与装配」不碰撞，
    确保骨架 task 不会被误判为集成 task。

    返回 dict：{'status': 'ok'|'skipped'|'violation', 'reason', ...}
    status='violation' 时调用方应抛 IntegrationTaskMissing（退出码 10）。
    """
    if not isinstance(plan_data, dict):
        return {'status': 'skipped', 'reason': 'plan_data_invalid'}

    layer = str(plan_data.get('layer') or '').strip().upper()
    if layer != 'APP':
        return {'status': 'skipped', 'reason': 'not_app_layer'}

    tasks = plan_data.get('tasks') or []
    if not isinstance(tasks, list) or not tasks:
        return {'status': 'skipped', 'reason': 'tasks_empty'}

    business = [t for t in tasks
               if isinstance(t, dict) and t.get('type', 'business') == 'business']

    # 无真实业务行为（纯骨架/装配占位）→ 不强制集成装配
    has_behavior = any(
        isinstance(t.get('swr_ids'), list) and len(t['swr_ids']) > 0
        for t in business
    )
    if not has_behavior:
        return {'status': 'skipped', 'reason': 'no_business_behavior'}

    has_integration = any(
        isinstance(t.get('description'), str)
        and _INTEGRATION_TASK_SENTINEL in t['description']
        for t in business
    )
    if has_integration:
        return {'status': 'ok'}

    return {
        'status': 'violation',
        'reason': 'integration_task_missing',
        'layer': layer,
        'business_task_count': len(business),
        'hint': (
            f'APP 层模块有业务实现 task 但缺少集成装配 task：'
            f'必须新增一个 business task，description 含「{_INTEGRATION_TASK_SENTINEL}」，'
            f'负责把 pub_*/handle_* 等业务函数接入运行期驱动源'
            f'（周期上报→tick，订阅 topic→dispatch→handler，事件→上报调用点），'
            f'否则这些函数将成死代码（见 W7 M-X13）'
        ),
    }


def validate_upstream_apis(plan_data):
    """闸门 11（上游 API 白名单）：

    plan frontmatter 的 upstream_apis 是 do 阶段 worker spawn 的可信上游 API 白名单。
    若字段缺失或为 [],worker 落地时无 API 边界可守,易臆造未声明符号。

    本闸门强制：plan 必须在 upstream_apis[] 列实上游 API,或显式标注 upstream_apis_exempt:true
    并写明理由(SW-IF-MOD 切片无对外 API 场景)。

    返回 dict：{'status': 'ok'|'skipped'|'violation', 'reason', ...}
    status='violation' 时调用方应抛 UpstreamApisMissing（退出码 11）。
    """
    if not isinstance(plan_data, dict):
        return {'status': 'skipped', 'reason': 'plan_data_invalid'}

    apis = plan_data.get('upstream_apis')
    if isinstance(apis, list) and len(apis) > 0:
        return {'status': 'ok', 'count': len(apis)}

    # 缺失或空数组 → 检查显式豁免
    exempt = plan_data.get('upstream_apis_exempt')
    if exempt is True:
        return {'status': 'ok', 'exempt': True}

    return {
        'status': 'violation',
        'reason': 'upstream_apis_missing',
        'hint': (
            'plan frontmatter 缺 upstream_apis[] 或为空。'
            '必须满足其一：(a) 在 upstream_apis[] 列实上游 API '
            '（plan 阶段已 grep 校验 function/signature/header:line/verified 标记）；'
            '(b) 显式标注 upstream_apis_exempt: true 并在 notes 写明理由 '
            '（如 SW-IF-MOD 无对外 API,常见于 evolve 模块且 SW-IF 切片空）。'
            '否则 worker 无 API 边界可守,易臆造未声明符号。'
        ),
    }


def validate_task_status(plan_data):
    """闸门 12：tasks[].status 取值必须落在 VALID_TASK_STATUS 内（UF-20260911-041）。

    写路径 write_task_status 对非法状态是硬拒（ValueError），但**手改进文件**的同一取值
    此前无任何校验器覆盖 —— schema 外状态以 rc=0 / validation=ok 静默通过（实发一例：
    手写 `skipped`）。一旦落入，该模块既到不了 done、也到不了 done_with_blocked_tasks
    （两条 INDEX 终态闸门都不接受该值），且报错只说「有未完成任务」，无法定位。

    返回 dict：{'status': 'ok'|'skipped'|'violation', 'invalid_tasks': [...], ...}
    status='violation' 时调用方应抛 ValueError（退出码 INVALID_ARGS）。
    """
    if not isinstance(plan_data, dict):
        return {'status': 'skipped', 'reason': 'plan_data_invalid'}

    tasks = plan_data.get('tasks')
    if not isinstance(tasks, list) or not tasks:
        return {'status': 'skipped', 'reason': 'no_tasks'}

    invalid = []
    for t in tasks:
        if not isinstance(t, dict):
            continue
        st = t.get('status')
        if st not in VALID_TASK_STATUS:
            invalid.append({'task_id': t.get('task_id'), 'status': st})

    if not invalid:
        return {'status': 'ok', 'task_count': len(tasks)}

    return {
        'status': 'violation',
        'reason': 'task_status_out_of_schema',
        'invalid_tasks': invalid,
        'valid_values': sorted(VALID_TASK_STATUS),
        'guidance': (
            'plan schema 当前无一取值表达「经裁定作废/不实现」：请把这些任务**删除**'
            '（或改回合法状态），不要手写 schema 外状态 —— 写路径本就硬拒，两条 INDEX '
            '终态闸门亦不接受该值，会让模块卡死且无提示。'
        ),
    }


_TOP_KEY_RE = re.compile(r'^([a-z_][a-z0-9_]*):', re.M)


def _top_key_line_re(key):
    """匹配某个顶层键的**整行**（值内联在同行、或折成块，两种都算）。

    ⚠️ 不能写 `^key:\\s*$` —— 那**只匹配裸键行**，而 `yaml.dump` 写出的标量是
    **内联**的（`swr_count: 99`）。旧式 frontmatter 里 `in_model_suppressed` /
    `c_wrapper_routed` / `swr_count` 正是内联形态 ⇒ 键块查找全部落空 ⇒「就地替换」
    退化成**静默追加第二份同名键**：YAML 后者胜，取值看着是对的，文件里却留着过期
    旧值，且每跑一次多一份（2026-09-14 实测，一次调用即产生 3 个重复键）。
    只有块序列形态的 `swrs:` 是裸键行，是当时唯一真正就地替换成功的键。
    """
    return re.compile(r'^%s:[^\n]*$' % re.escape(key), re.M)


_TASKS_KEY_RE = _top_key_line_re('tasks')
_REMOVED_KEY_RE = _top_key_line_re('removed_tasks')
_TASK_COUNT_RE = _top_key_line_re('task_count')


def _task_by_id(tasks, tid):
    for t in tasks:
        if isinstance(t, dict) and str(t.get('task_id') or '') == tid:
            return t
    return {}


def _strip_top_block(block, key_re):
    """删掉 frontmatter 文本 block 中某个顶层键块（含其内容）。未命中则原样返回。"""
    m = key_re.search(block)
    if not m:
        return block
    tail = block[m.end():]
    nxt = _TOP_KEY_RE.search(tail)
    end = m.end() + (nxt.start() if nxt else len(tail))
    return block[:m.start()] + block[end:]


# remove-tasks --swrs-from 搬运的 SWR 集合键（重渲染件产出、现网可能没有）。
# 只搬这两类键，其余 frontmatter 字段不动。
SWR_SET_KEYS = ('swrs', 'mbd_model_swrs', 'c_wrapper_swrs',
                'in_model_suppressed', 'c_wrapper_routed', 'swr_count')


def _replace_top_block(block, key, value):
    """就地替换 frontmatter 文本 block 中某个顶层键块的内容。

    返回 (新 block, 是否命中)。命中时保留前后字节，**整块（键行 + 内容）一起换**；
    未命中时原样返回（调用方决定是否追加）。
    """
    m = _top_key_line_re(key).search(block)
    if not m:
        return block, False
    tail = block[m.end():]
    nxt = _TOP_KEY_RE.search(tail)
    end = m.end() + (nxt.start() if nxt else len(tail))
    return block[:m.start()] + _dump_yaml_fragment({key: value}) + block[end:], True


def _dump_yaml_fragment(mapping):
    """拼进 frontmatter 的 YAML 片段 dump（**只接受 mapping**）。

    为什么必须整块给 mapping、而不是 dump 出值再手工拼 `key:` 行 —— 后者有两个坑，
    2026-09-14 `remove-tasks --swrs-from` 实发过一次（见 UF-20260913-015）：

    1. **标量片段不能落在第 0 列**。`key:\\n29\\n` 不是合法 YAML：折行后的块映射值
       必须缩进，只有块序列允许与父键同缩进（`swrs:\\n- a` 合法，`swr_count:\\n35`
       不合法）。`swrs` / `mbd_model_swrs` / `c_wrapper_swrs` 是列表**恰好蒙对**，
       而 `in_model_suppressed` / `c_wrapper_routed` / `swr_count` 是标量 ⇒ 直接
       写坏 frontmatter。首版单测只覆盖了列表键，没挡住。
    2. **根节点为标量时 PyYAML 会补文档结束符 `...`**（`yaml.dump(29)` ==
       `'29\\n...\\n'`，根节点是 mapping 时不会），拼进去会把 YAML 文档就地截断。

    成对地给 `{key: value}`，两个坑一起消失，且键行与内容永远同源。
    """
    if not isinstance(mapping, dict):
        raise ValueError(
            '_dump_yaml_fragment 只接受 mapping（标量/序列直接 dump 出的片段拼不进 '
            'frontmatter，见本函数 docstring）')
    dumped = yaml.dump(mapping, allow_unicode=True, default_flow_style=False,
                       sort_keys=False, width=200)
    return dumped if not dumped or dumped.endswith('\n') else dumped + '\n'


def _splice_plan_text(text, ystart, yend, data, swr_keys=()):
    """就地重写 frontmatter 的 tasks 块、task_count 行与 removed_tasks 块。

    `swr_keys` 命名的顶层键（见 SWR_SET_KEYS）也一并就地重写（命中即替换内容，
    未命中则追加到 frontmatter 末尾）。其余 YAML 与正文**字节原样保留**
    （与 plan_merge._splice 同款手法）。

    写完**先回读校验再返回**（见 `_assert_splice_intact`）：拼接类改写一旦把
    frontmatter 写坏，调用方只会看到「文件变了、后续读不动」，定不到改坏的那一步。
    """
    block = text[ystart:yend]
    m = _TASKS_KEY_RE.search(block)
    if not m:
        raise ValueError('frontmatter 中未找到 tasks 块')
    tail = block[m.end():]
    nxt = _TOP_KEY_RE.search(tail)
    tasks_end = m.end() + (nxt.start() if nxt else len(tail))
    block = block[:m.start()] + _dump_yaml_fragment({'tasks': data['tasks']}) \
        + block[tasks_end:]

    block = _strip_top_block(block, _REMOVED_KEY_RE)
    if data.get('removed_tasks'):
        if not block.endswith('\n'):
            block += '\n'
        block += _dump_yaml_fragment({'removed_tasks': data['removed_tasks']})

    for key in swr_keys:
        if key not in data:
            continue
        block, hit = _replace_top_block(block, key, data[key])
        if not hit:
            if not block.endswith('\n'):
                block += '\n'
            block += _dump_yaml_fragment({key: data[key]})

    block = _TASK_COUNT_RE.sub('task_count: %d' % len(data['tasks']), block, count=1)
    new_text = text[:ystart] + block + text[yend:]
    _assert_splice_intact(new_text, data, swr_keys)
    return new_text


def _assert_splice_intact(new_text, data, swr_keys):
    """拼接结果回读校验：frontmatter 必须仍可解析，且关键取值逐一对得上。

    只查「改写是否自伤」，不重复 schema 校验（那归 validate-tasks）。不通过即
    ValueError —— 由调用方在**落盘前**抛出，坏文件永不落地。
    """
    def _fail(why):
        raise ValueError(
            'remove-tasks: 拼接后的 frontmatter 回读校验失败（%s）——已中止，'
            '文件未改动。这通常意味着 _splice_plan_text 的 YAML 片段被 '
            'PyYAML 写坏（如标量片段落在第 0 列、或补出文档结束符 ...）。' % why)

    m = PLAN_YAML_BLOCK_RE(new_text)
    if not m:
        _fail('frontmatter 定界符丢失')
    fm_text = m.group(1)
    try:
        back = yaml.safe_load(fm_text) or {}
    except yaml.YAMLError as e:
        _fail('不可解析：%s' % e)
    if not isinstance(back, dict):
        _fail('frontmatter 不再是 mapping')

    # 重复键：`yaml.safe_load` 对重复键**不报错**（后者胜），取值断言因此看不出问题，
    # 但文件里会留着过期旧值、且每跑一次多一份 ⇒ 这里按出现次数单独查。
    expect = {'tasks': 1, 'removed_tasks': 1 if data.get('removed_tasks') else 0}
    expect.update({k: 1 for k in swr_keys if k in data})
    for key, want in expect.items():
        seen = len(_top_key_line_re(key).findall(fm_text))
        if seen != want:
            _fail('顶层键 %r 在 frontmatter 中出现 %d 次（期望 %d 次）——'
                  '多半是键块查找落空后被当成「未命中」追加了第二份'
                  % (key, seen, want))

    if len(back.get('tasks') or []) != len(data['tasks']):
        _fail('tasks 条数不符：回读 %d，期望 %d'
              % (len(back.get('tasks') or []), len(data['tasks'])))
    for key in swr_keys:
        if key not in data:
            continue
        if back.get(key) != data[key]:
            _fail('顶层键 %r 取值不符：回读 %r，期望 %r'
                  % (key, back.get(key), data[key]))


def remove_tasks(plan_file, task_ids, reason, allow_done=False, ts=None, swrs_from=None):
    """定点移除 plan `tasks[]` 中的指定条目（UF-20260913-015）。

    设计约束（逐条对应该 UF 的 validation_command）：

    1. **定点**：只移除 `task_ids` 点名的条目；未点名者的取值逐字保留
       （status / started_at / finished_at / done_assert / swr_ids / … 全不动）。
    2. **代价为零**：默认**拒绝**移除 `status == 'done'` 的条目，需
       `allow_done=True` 显式放行——保护性默认，避免误删已完成记录。
    3. **可审计**：被移除的条目以 `{task_id, status_at_removal, reason,
       removed_at}` 追加进 frontmatter 顶层 `removed_tasks[]`，使「删除」本身
       可追溯，不退化为无声丢弃。
    4. **负向**：`task_ids` 为空 / 含重复项 / 含 plan 中不存在的 id ⇒ `ValueError`
       （由 `main()` 映射为 `ExitCode.INVALID_ARGS`），**不静默忽略**。

    返回 dict：ok / plan_file / removed / remaining / done_before / done_after
    """
    if not isinstance(task_ids, (list, tuple)) or not task_ids:
        raise ValueError('remove-tasks: --task-ids 不得为空')

    plan_file = Path(plan_file)
    with file_lock(plan_file):
        text, data, ystart, yend = _load_plan(plan_file)
        if not isinstance(data, dict):
            raise ValueError(f'frontmatter 不可解析: {plan_file}')

        tasks = data.get('tasks')
        if not isinstance(tasks, list):
            raise ValueError('remove-tasks: plan 无 tasks[] 列表')

        seen, dup = set(), []
        for i in task_ids:
            if i in seen:
                dup.append(i)
            seen.add(i)
        if dup:
            raise ValueError('remove-tasks: --task-ids 含重复项：%s'
                             % ', '.join(sorted(set(dup))))

        have = {str(t.get('task_id')) for t in tasks
                if isinstance(t, dict) and t.get('task_id')}
        missing = [i for i in task_ids if i not in have]
        if missing:
            raise ValueError('remove-tasks: 以下 task_id 不存在于 plan'
                             '（未做任何改动）：%s' % ', '.join(missing))

        if not allow_done:
            guarded = [i for i in task_ids
                       if str(_task_by_id(tasks, i).get('status')) == 'done']
            if guarded:
                raise ValueError(
                    'remove-tasks: 拒绝移除 status=done 的条目 %s（保护性默认：done '
                    '记录条数不得减少，见 UF-20260913-015 判据②）；确认合法请加 '
                    '--allow-done' % ', '.join(guarded))

        stamp = ts or datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        want = set(task_ids)
        keep, recs = [], []
        for t in tasks:
            tid = str(t.get('task_id')) if isinstance(t, dict) and t.get('task_id') else ''
            if tid in want:
                recs.append({
                    'task_id': tid,
                    'status_at_removal': t.get('status'),
                    'reason': reason,
                    'removed_at': stamp,
                })
            else:
                keep.append(t)

        hist = data.get('removed_tasks')
        data['tasks'] = keep
        data['task_count'] = len(keep)
        data['removed_tasks'] = (hist if isinstance(hist, list) else []) + recs

        # 移除任务会让 plan 的 SWR 覆盖出现缺口（被移除的任务正是那些 SWR 的承载者）。
        # 故须同时把 SWR 集合整体换成重渲染件的版本（M-X17/M-X18 判据的产物）。
        copied = []
        if swrs_from:
            _, src_fm, _, _ = _load_plan(swrs_from)
            if not isinstance(src_fm, dict):
                raise ValueError(f'--swrs-from 的 frontmatter 不可解析: {swrs_from}')
            for k in SWR_SET_KEYS:
                if k in src_fm:
                    data[k] = src_fm[k]
                    copied.append(k)
            if not copied:
                raise ValueError('--swrs-from 中未找到任何 SWR 集合键（%s）'
                                 % ', '.join(SWR_SET_KEYS))

        atomic_write_text(plan_file, _splice_plan_text(text, ystart, yend, data,
                                                       swr_keys=copied))

    done_before = sum(1 for t in tasks
                      if isinstance(t, dict) and t.get('status') == 'done')
    done_after = sum(1 for t in keep
                     if isinstance(t, dict) and t.get('status') == 'done')
    return {
        'ok': True,
        'plan_file': str(plan_file),
        'removed': recs,
        'remaining': len(keep),
        'done_before': done_before,
        'done_after': done_after,
        'swrs_from': str(swrs_from) if swrs_from else None,
        'swr_keys_copied': copied,
    }


def validate_baseline_frozen(plan_data):
    """evolve 模块 M-X10 闸门：
      1. frontmatter 必须含 baseline_frozen 段（baseline_drift 场景跳过）
      2. TASK-001 / TASK-002 / TASK-evolve 的 done_check 至少有一条命中 baseline_frozen 中某个符号名

    返回 dict：{'status': 'ok'|'skipped'|'violation', 'reason', 'violations': [...]}
    status='violation' 时调用方应抛 BaselineFrozenViolation。
    """
    if not _is_evolve_plan(plan_data):
        return {'status': 'skipped', 'reason': 'not_evolve'}
    if _baseline_drift_skip(plan_data):
        return {'status': 'skipped', 'reason': 'baseline_drift'}

    bf = plan_data.get('baseline_frozen')
    if not isinstance(bf, dict) or not any(
            (bf.get(k) or []) for k in ('public_apis', 'public_structs',
                                         'public_enums', 'module_decl')):
        return {
            'status': 'violation',
            'reason': 'baseline_frozen_missing_or_empty',
            'violations': ['frontmatter.baseline_frozen 缺失或全部子字段为空 '
                          '（evolve 模块必须由 W1 probe --extract-baseline-symbols 填充）'],
        }

    symbols = _collect_baseline_symbols(plan_data)
    if not symbols:
        return {
            'status': 'violation',
            'reason': 'baseline_symbols_empty',
            'violations': ['baseline_frozen 各子字段均无可引用符号名（抽取失败？）'],
        }

    tasks = plan_data.get('tasks') or []
    tasks_by_id = {}
    for t in tasks:
        if isinstance(t, dict) and t.get('task_id'):
            tasks_by_id[str(t['task_id'])] = t

    # 业务任务数：决定 TASK-002 是否强制存在（根因②：小 delta evolve 模块 1 个业务
    # 任务是诚实答案，不应为凑满 TASK-001/002 而造 filler 任务）
    business_count = sum(
        1 for t in tasks
        if isinstance(t, dict) and t.get('type', 'business') == 'business')

    violations = []
    checked_ids = []
    for req_id in _EVOLVE_REQUIRED_TASK_IDS:
        if req_id not in tasks_by_id:
            # TASK-evolve 在 simple/protocol 档位可能不存在 → 跳过
            if req_id == 'TASK-evolve':
                continue
            # TASK-002 仅当业务任务数 ≥ 2 时才强制存在；单业务任务 evolve 模块跳过
            if req_id == 'TASK-002' and business_count < 2:
                continue
            violations.append(f'{req_id}: 缺失（evolve 模块固定 TASK 必须存在）')
            continue
        checked_ids.append(req_id)

        dc = tasks_by_id[req_id].get('done_check') or []
        if not isinstance(dc, list):
            violations.append(f'{req_id}: done_check 必须为数组')
            continue

        joined = ' '.join(str(x) for x in dc if isinstance(x, str))
        # 命中检测：done_check 字符串包含 baseline_frozen 任一符号名
        hit = any(sym in joined for sym in symbols if len(sym) >= 3)
        if not hit:
            violations.append(
                f'{req_id}: done_check 未引用 baseline_frozen 中任何符号名 '
                f'（必须显式命名 public_apis/structs/enums/module_decl 中至少一个标识符）'
            )

    if violations:
        return {
            'status': 'violation',
            'reason': 'done_check_no_symbol_ref',
            'violations': violations,
            'checked_task_ids': checked_ids,
            'baseline_symbol_count': len(symbols),
        }
    return {
        'status': 'ok',
        'checked_task_ids': checked_ids,
        'baseline_symbol_count': len(symbols),
    }


# ---------- 索引文件读写 ----------

def _load_index(path):
    text = Path(path).read_text(encoding='utf-8')
    # 把开头到 "## 模块列表" 之前视为 header 区
    m = re.search(r'^## ', text, re.MULTILINE)
    header_text = text[:m.start()] if m else text
    yaml_text = _index_header_to_yaml(header_text)
    try:
        header_data = yaml.safe_load(yaml_text) or {}
    except yaml.YAMLError:
        header_data = {}
    return text, header_data


def _index_header_to_yaml(header_text):
    """剥掉 markdown 标题与注释行，保留可被 yaml.safe_load 的部分。"""
    out = []
    in_modules_block = False
    for line in header_text.split('\n'):
        s = line.strip()
        if not s:
            out.append(line)
            continue
        if s.startswith('#') and not in_modules_block:
            # markdown # 行
            continue
        if s.startswith('|'):
            continue
        out.append(line)
        if line.startswith('modules:'):
            in_modules_block = True
        elif line and not line.startswith(' ') and not line.startswith('-'):
            in_modules_block = False
    return '\n'.join(out)


def _derive_index_from_table(text):
    rows = []
    in_table = False
    for line in text.split('\n'):
        if line.startswith('| 模块ID'):
            in_table = True
            continue
        if in_table and line.startswith('|-'):
            continue
        if in_table:
            if not line.startswith('|'):
                in_table = False
                continue
            cells = [c.strip() for c in line.strip('|').split('|')]
            if len(cells) < len(INDEX_TABLE_COLS):
                continue
            row = {INDEX_COL_TO_KEY[k]: cells[i]
                   for i, k in enumerate(INDEX_TABLE_COLS)}
            rows.append(row)
    return rows


def read_index(index_file):
    text, header_data = _load_index(index_file)
    modules = header_data.get('modules')
    base = {
        'spec_id': header_data.get('spec_id'),
        'arch_file': header_data.get('arch_file'),
        'srs_file': header_data.get('srs_file'),
        'if_file': header_data.get('if_file'),
        'project_path': header_data.get('project_path'),
        # v4.1 §4.3/§7.3：批次定位 + CR 关联顶层字段（coding_batch.current-batch 反查依赖）
        'current_coding_batch': header_data.get('current_coding_batch'),
        'current_cr_id': header_data.get('current_cr_id'),
    }
    if isinstance(modules, list) and modules:
        return {'legacy': False, **base, 'modules': modules}
    return {'legacy': True, **base, 'modules': _derive_index_from_table(text)}


def write_index_row(index_file, module_id, fields):
    """更新单模块在索引中的字段。

    status=done 前置闸门（退出码 4）：
        fields 中 status=='done' 时，前置校验该模块对应 plan 文件 frontmatter
        `tasks[]` 必须全部 status='done'，否则抛 TasksPendingOnDone（退出码 4）。
        plan_file 路径从既有 module 字段或 fields 中取；都不存在时跳过校验
        （首次插入新模块同时写 status=done 的边界，由调用方保证合规）。
    """
    _enforce_no_alias_or_forbidden(fields, source='write_index_row')
    # 兜底防 CRLF 污染：所有 str 值去尾部 \r\n（Windows 编排器命令替换常见残留）
    fields = {k: (v.rstrip("\r\n") if isinstance(v, str) else v) for k, v in fields.items()}
    if 'status' in fields:
        st = fields.get('status')
        if st not in INDEX_STATUS_VALUES:
            raise InvalidIndexStatus(
                f'write_index_row rejected: invalid INDEX status {st!r}; '
                f'expected one of {sorted(INDEX_STATUS_VALUES)}'
            )
    with file_lock(index_file):
        text, header_data = _load_index(index_file)

        modules = header_data.get('modules')
        if not isinstance(modules, list) or not modules:
            modules = _derive_index_from_table(text)
        # 大小写不敏感匹配（防御 scan-pending 小写化 module_id 引发的 orphan 行污染）
        target = next((r for r in modules if (r.get('module_id') or '').upper() == (module_id or '').upper()), None)

        # 闸门 2：status=done 前置校验
        target_status = fields.get('status')
        if target_status == 'done':
            plan_file_path = None
            if target is not None:
                plan_file_path = target.get('plan_file')
            if not plan_file_path:
                plan_file_path = fields.get('plan_file')
            if plan_file_path and Path(plan_file_path).exists():
                try:
                    tasks_info = read_tasks(plan_file_path)
                except RuntimeError:
                    tasks_info = None
                if tasks_info and tasks_info.get('tasks'):
                    pending = [
                        t.get('task_id', '<no-id>')
                        for t in tasks_info['tasks']
                        if t.get('status') != 'done'
                    ]
                    if pending:
                        raise TasksPendingOnDone(
                            f'tasks_pending_on_done: module_id={module_id} '
                            f'plan_file={plan_file_path} pending=[{",".join(pending)}]'
                        )
        elif target_status == 'done_with_blocked_tasks':
            # 允许 tasks[] 含 blocked TASK（task_blockers 跳过），仅禁止 pending/coding/failed
            plan_file_path = None
            if target is not None:
                plan_file_path = target.get('plan_file')
            if not plan_file_path:
                plan_file_path = fields.get('plan_file')
            if plan_file_path and Path(plan_file_path).exists():
                try:
                    tasks_info = read_tasks(plan_file_path)
                except RuntimeError:
                    tasks_info = None
                if tasks_info and tasks_info.get('tasks'):
                    unfinished = [
                        t.get('task_id', '<no-id>')
                        for t in tasks_info['tasks']
                        if t.get('status') not in ('done', 'blocked')
                    ]
                    if unfinished:
                        raise TasksPendingOnDone(
                            f'tasks_pending_on_done_with_blocked: module_id={module_id} '
                            f'plan_file={plan_file_path} unfinished=[{",".join(unfinished)}]'
                        )
        elif target_status in ('verified', 'verify_stuck'):
            # verified/verify_stuck 是链路终态:要求模块已存在且前置状态合法
            # （done/done_with_blocked_tasks 正常路径 + verified/verify_stuck 幂等
            # + verify_stuck→verified 恢复),拒绝跳级与凭空写新模块。
            if target is None:
                raise InvalidIndexStatus(
                    f'write_index_row rejected: {target_status} 要求模块已存在且前置合法,'
                    f'但 INDEX 中无此模块'
                )
            prev = target.get('status')
            if prev not in VERIFIED_PREV_ALLOWED:
                raise InvalidIndexStatus(
                    f'write_index_row rejected: {target_status} 要求前置状态 ∈ '
                    f'{sorted(VERIFIED_PREV_ALLOWED)},实际为 {prev!r}'
                )

        # archived 终态校验（v4.1 §6 gap-B 软删除 + 复活规则）
        if target_status is not None and target is not None:
            prev_status = target.get('status')
            if prev_status == 'archived':
                # archived 粘滞：只允许 archived（幂等）或 planned（复活）；其他转移拒绝
                if target_status not in ('archived', 'planned'):
                    raise InvalidIndexStatus(
                        f'write_index_row rejected: archived 终态只允许 '
                        f'archived（幂等）或 planned（复活），实际 target={target_status!r}'
                    )
            elif target_status == 'archived':
                # 活跃态 → archived 归档：允许（ARCHIVED_PREV_ALLOWED 任意活跃态可归档）
                pass

        if target is None:
            target = {'module_id': module_id}
            modules.append(target)
        target.update(fields)
        header_data['modules'] = modules
        header_data['last_updated'] = _now()

        new_text = _render_index_text(text, header_data)
        Path(index_file).parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(index_file, new_text)

    return target


def _render_index_text(text, header_data):
    """从 (原文 text, header_data dict) 渲染完整 INDEX 文本。

    head（# 标题注释）+ main_yaml（顶层字段，不含 modules）+ modules_yaml + 模块表格。
    write_index_row（改 modules 行）与 set_index_field（改顶层字段）共用，保证写回格式一致。
    """
    modules = header_data.get('modules')
    if not isinstance(modules, list):
        modules = []
    head_kept = _extract_md_head(text)
    main_yaml = yaml.dump(
        {k: v for k, v in header_data.items() if k != 'modules'},
        allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    modules_yaml = yaml.dump(
        {'modules': modules},
        allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    derived_table = _render_index_table(modules)
    return (
        head_kept.rstrip('\n')
        + '\n\n' + main_yaml
        + '\n\n' + modules_yaml
        + '\n\n## 模块列表\n\n' + derived_table + '\n'
    )


def set_index_field(index_file, key, value):
    """写 INDEX frontmatter 顶层单字段（如 current_coding_batch / current_cr_id）。

    v4.1 §4.3/§7.3：批次定位（current_coding_batch）与 CR 关联（current_cr_id）住在 INDEX
    frontmatter 顶层，供 coding_batch.current-batch 等反查。本函数幂等可覆写（续传/重跑新批次
    时更新），不改 modules 行。prepare 作为批次唯一生产者调用；下游用 current-batch 反查 BDIR。
    """
    if key == 'modules':
        raise ValueError(
            "set_index_field refused: 'modules' 是保留字段，请用 write-index-row 改模块行"
        )
    with file_lock(index_file):
        text, header_data = _load_index(index_file)
        header_data[key] = value
        header_data['last_updated'] = _now()
        new_text = _render_index_text(text, header_data)
        Path(index_file).parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(index_file, new_text)
    return value


def _extract_md_head(text):
    lines = text.split('\n')
    head_lines = []
    for line in lines:
        s = line.strip()
        if line.startswith('## '):
            break
        if line.startswith('#') or s.startswith('#'):
            head_lines.append(line)
        elif not s:
            head_lines.append(line)
        else:
            # 进入正式 YAML 字段区
            break
    return '\n'.join(head_lines)


def _render_index_table(modules):
    rows = ['| ' + ' | '.join(INDEX_TABLE_COLS) + ' |',
            '|' + '|'.join(['------'] * len(INDEX_TABLE_COLS)) + '|']
    for m in modules:
        cells = []
        for k in INDEX_TABLE_COLS:
            v = m.get(INDEX_COL_TO_KEY[k], '-')
            cells.append(str(v) if v not in (None, '') else '-')
        rows.append('| ' + ' | '.join(cells) + ' |')
    return '\n'.join(rows)


# ---------- v2 新增：init-index / write-resolution / read-* ----------

def init_index(index_file, spec_id, arch_file, srs_file=None, if_file=None,
               project_path='project/source/app_src', modules=None):
    """首次创建 INDEX 文件（modules 占位）。

    若文件已存在则抛 FileExistsError（避免覆盖）。
    """
    p = Path(index_file)
    if p.exists():
        raise FileExistsError(f'index already exists: {index_file}')
    if modules:
        for m in modules:
            if isinstance(m, dict):
                _enforce_no_alias_or_forbidden(m, source='init_index')
    now = _now()
    header = {
        'schema': INDEX_SCHEMA_V2,
        'spec_id': spec_id,
        'arch_file': arch_file,
        'srs_file': srs_file,
        'if_file': if_file,
        'project_path': project_path,
        'created': now,
        'last_updated': now,
    }
    if modules is None:
        modules = []

    main_yaml = yaml.dump(
        {k: v for k, v in header.items() if k != 'modules'},
        allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    modules_yaml = yaml.dump(
        {'modules': modules},
        allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    derived_table = _render_index_table(modules)

    new_text = (
        '# 编码计划总索引（ARCH 驱动）\n'
        f'# schema: {INDEX_SCHEMA_V2}\n'
        '# 状态体系：planned → coding → partial_done → done '
        '| failed | blocked\n\n'
        + main_yaml + '\n\n'
        + modules_yaml + '\n\n'
        + '## 模块列表\n\n' + derived_table + '\n'
    )
    p.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(p, new_text)
    return header


def _sync_blocking_unresolved_to_index(plan_file, index_file, module_id):
    """按 plan frontmatter 当前状态重算 blocking_unresolved，回写 index.md 对应模块行。

    阻塞定义（与 read_resolution.unresolved_pending / gate_check.scan_unresolved_blocking
    一致）：severity == SEVERITY_BLOCKING ∧ status != 'resolved' ∧ id not in resolution[]。
    已降级的 blocking_for_TASK-XXX 与 advisory 不计入（按各自路径处理）。

    write_resolution / downgrade_unresolved 末尾条件性调用本函数，
    让 index.md 的 blocking_unresolved 字段与 plan 决议状态保持同步，避免
    do 阶段 gate check 按陈旧 index 数据误拦已决议模块。
    """
    _, data, _, _ = _load_plan(plan_file)
    if data is None:
        return
    unresolved = data.get('unresolved') or []
    resolution_ids = {r.get('id') for r in (data.get('resolution') or [])}
    blocking_count = sum(
        1 for u in unresolved
        if isinstance(u, dict)
        and u.get('severity') == SEVERITY_BLOCKING
        and u.get('status') != 'resolved'
        and u.get('id') not in resolution_ids
    )
    write_index_row(index_file, module_id, {
        'blocking_unresolved': blocking_count,
    })


def write_resolution(plan_file, unresolved_id, resolution_dict,
                     *, sync_index=False, index_file=None, module_id=None):
    """对 plan frontmatter unresolved[id=unresolved_id] 写决议。

    动作：
      1. 追加/更新 resolution[] 数组（按 unresolved_id 索引去重）
      2. 同步 unresolved[].status = 'resolved'，写 closed_at
         注意：保留原 severity 不变（blocking / blocking_for_TASK-XXX / advisory），
         让 do 阶段 task_blockers 派生（按 severity 形如 blocking_for_TASK-XXX 收集）
         能正常工作。已闭合判断由 read_resolution 通过 "resolution.id ∈ resolved_ids"
         兜底（见本文件 line 1599~）。

    可选 index 回写：sync_index=True 且 index_file 与 module_id 都
    提供时，plan 写盘后按"未决议 + severity==SEVERITY_BLOCKING"派生阻塞计数，
    回写 index.md 对应模块行的 blocking_unresolved 字段。默认 sync_index=False
    以保持既有调用方行为不变；resolution_dialog.apply_decision 默认开启回写。
    """
    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan has no ```yaml frontmatter: {plan_file}')

    unresolved = data.get('unresolved') or []
    target_u = next((u for u in unresolved if u.get('id') == unresolved_id), None)
    if target_u is None:
        raise KeyError(f'unresolved id not found: {unresolved_id}')

    now = _now()
    target_u['status'] = 'resolved'
    target_u['closed_at'] = now

    resolution = data.get('resolution') or []
    # 去重：同 id 已存在则更新
    target_r = next((r for r in resolution if r.get('id') == unresolved_id), None)
    if target_r is None:
        target_r = {'id': unresolved_id}
        resolution.append(target_r)
    target_r.update({
        'decision': resolution_dict.get('decision', ''),
        'decision_type': resolution_dict.get('decision_type', 'accept_default'),
        'decided_at': resolution_dict.get('decided_at') or now,
        'decided_by': resolution_dict.get('decided_by', 'user'),
        'action': resolution_dict.get('action', ''),
        'followup': resolution_dict.get('followup', ''),
        'followup_arch_update': bool(resolution_dict.get('followup_arch_update', False)),
    })

    data['unresolved'] = unresolved
    data['resolution'] = resolution
    data['last_updated'] = now

    new_yaml = yaml.dump(data, allow_unicode=True, sort_keys=False,
                          default_flow_style=False).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    if data.get('tasks'):
        new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)
    if sync_index and index_file and module_id:
        _sync_blocking_unresolved_to_index(plan_file, index_file, module_id)
    return {'resolution': target_r, 'unresolved': target_u}


# ---------- 决议自动注入 done_check ----------

# 匹配 TASK-001 / TASK-evolve / TASK-C001（提取业务 TASK ID）
_TASK_REF_RE = re.compile(r'TASK-(?:[A-Z]?\d+|evolve)')


def _extract_task_ids_from_text(text):
    """从 proposed_default / decision_text 文本中提取所有 TASK ID 引用，去重保序。"""
    if not isinstance(text, str) or not text:
        return []
    seen = set()
    out = []
    for m in _TASK_REF_RE.finditer(text):
        tid = m.group(0)
        if tid not in seen:
            seen.add(tid)
            out.append(tid)
    return out


def _truncate_decision_summary(text, max_chars=80):
    """决议文本截取首句作为 done_check 锚点。

    优先在 。/；/;/换行 处切；找不到则硬截断到 max_chars。
    """
    if not isinstance(text, str) or not text:
        return ''
    text = text.strip()
    for sep in ('。', '；', ';', '\n'):
        idx = text.find(sep)
        if 0 < idx <= max_chars:
            return text[:idx].strip()
    return text[:max_chars].strip()


def inject_done_check_for_resolution(plan_file, unresolved_id, decision_text):
    """决议（accept_default / custom）后把决议关键句注入对应 TASK 的 done_check。

    动作：
      1. 从 decision_text（accept_default 时为 proposed_default、custom 时为用户输入）
         提取所有引用的业务 TASK ID
      2. 对每个目标 TASK：
         - done_check[] 末尾追加 "[U-XXX 决议落地] {首句截取}"
      3. 不存在的 TASK ID 跳过；无任何 TASK ID 时整体返回 skipped

    Returns dict: {
      'injected': N,                    # 实际注入的业务 TASK 个数
      'targets': [TASK-IDs],            # 实际注入的业务 TASK ID 列表
      'attempted_targets': [TASK-IDs],  # 文本中提取的所有 TASK ID（含未命中）
      'skipped_reason': str | None,
    }
    """
    attempted = _extract_task_ids_from_text(decision_text)
    if not attempted:
        return {
            'injected': 0, 'targets': [], 'attempted_targets': [],
            'skipped_reason': 'no_task_id_in_decision_text',
        }

    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        return {
            'injected': 0, 'targets': [], 'attempted_targets': attempted,
            'skipped_reason': 'plan_no_yaml_frontmatter',
        }

    tasks = data.get('tasks')
    if not isinstance(tasks, list) or not tasks:
        return {
            'injected': 0, 'targets': [], 'attempted_targets': attempted,
            'skipped_reason': 'tasks_empty',
        }

    summary = _truncate_decision_summary(decision_text)
    biz_line = f'[{unresolved_id} 决议落地] {summary}' if summary else \
               f'[{unresolved_id} 决议落地] 按 resolution[].decision 字段执行'

    tasks_by_id = {}
    for t in tasks:
        if isinstance(t, dict) and t.get('task_id'):
            tasks_by_id[str(t['task_id'])] = t

    injected = []
    for tid in attempted:
        t = tasks_by_id.get(tid)
        if t is None:
            continue
        # 注入业务 TASK 的 done_check
        dc = t.get('done_check')
        if not isinstance(dc, list):
            dc = list(dc) if dc else []
            t['done_check'] = dc
        if biz_line not in dc:
            dc.append(biz_line)
        injected.append(tid)

    if not injected:
        return {
            'injected': 0, 'targets': [], 'attempted_targets': attempted,
            'skipped_reason': 'task_id_not_found_in_plan_tasks',
        }

    data['last_updated'] = _now()
    new_yaml = yaml.dump(
        data, allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)

    return {
        'injected': len(injected), 'targets': injected,
        'attempted_targets': attempted, 'skipped_reason': None,
    }


def downgrade_unresolved(plan_file, unresolved_id, new_severity,
                         affected_tasks=None,
                         *, sync_index=False, index_file=None, module_id=None):
    """把 plan frontmatter 中某 unresolved 的 severity 从 blocking 降级。

    支持降级：
      blocking → blocking_for_TASK-XXX

    若 affected_tasks 非空，同步给 plan tasks[] 中对应 TASK 追加
    blocked_by_unresolved: [unresolved_id]（去重）。

    可选 index 回写：sync_index=True 且 index_file 与 module_id 都
    提供时，plan 写盘后按"未决议 + severity==SEVERITY_BLOCKING"派生阻塞计数，
    回写 index.md 对应模块行的 blocking_unresolved 字段。降级后
    severity 变为 blocking_for_TASK-*，按统一阻塞定义不再计入
    blocking_unresolved。默认 sync_index=False 以保持既有调用方行为不变；
    resolution_dialog.apply_decision 默认开启回写。

    返回 dict：{'unresolved': <降级后项>, 'affected_tasks_updated': [...]}
    退出码语义：
      - 现 severity 不是 blocking → ValueError
      - new_severity 非 'blocking_for_TASK-XXX' 形式 → ValueError
      - unresolved_id 不存在 → KeyError
      - affected_tasks 中某 task_id 不在 plan.tasks[] → ValueError
    """
    if not re.match(r'^blocking_for_TASK-[\w-]+$', new_severity):
        raise ValueError(
            f'invalid new_severity {new_severity!r}; '
            "expected 'blocking_for_TASK-<task_id_suffix>'"
        )

    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan has no ```yaml frontmatter: {plan_file}')

    unresolved = data.get('unresolved') or []
    target_u = next((u for u in unresolved if u.get('id') == unresolved_id), None)
    if target_u is None:
        raise KeyError(f'unresolved id not found: {unresolved_id}')

    current_sev = target_u.get('severity', '')
    if current_sev != SEVERITY_BLOCKING:
        raise ValueError(
            f'cannot downgrade: current severity is {current_sev!r}, '
            f"only {SEVERITY_BLOCKING!r} is allowed to be downgraded"
        )

    target_u['severity'] = new_severity
    target_u['downgraded_at'] = _now()
    target_u['downgraded_from'] = current_sev

    affected_updated = []
    if affected_tasks:
        tasks = data.get('tasks') or []
        for task_id in affected_tasks:
            task = next((t for t in tasks if t.get('task_id') == task_id), None)
            if task is None:
                raise ValueError(
                    f'affected_task {task_id!r} not found in plan.tasks[]'
                )
            bbu = task.get('blocked_by_unresolved') or []
            if unresolved_id not in bbu:
                bbu.append(unresolved_id)
                task['blocked_by_unresolved'] = bbu
                affected_updated.append(task_id)

    data['unresolved'] = unresolved
    data['last_updated'] = _now()

    new_yaml = yaml.dump(data, allow_unicode=True, sort_keys=False,
                         default_flow_style=False).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    if data.get('tasks'):
        new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)
    if sync_index and index_file and module_id:
        _sync_blocking_unresolved_to_index(plan_file, index_file, module_id)
    return {
        'unresolved': target_u,
        'affected_tasks_updated': affected_updated,
    }


def _next_unresolved_id(unresolved_list):
    """根据现有 unresolved[].id 自动分配下一个 U-NNN 编号（NNN 从 001 起 zero-padded）。"""
    max_n = 0
    for u in unresolved_list:
        uid = u.get('id', '')
        m = re.match(r'^U-(\d{3,})$', uid)
        if m:
            max_n = max(max_n, int(m.group(1)))
    return f'U-{max_n + 1:03d}'


def append_unresolved(plan_file, unresolved_dict, auto_id=True):
    """追加一条 unresolved 到 plan frontmatter unresolved[] 末尾。

    Args:
      plan_file: plan markdown 路径
      unresolved_dict: 字段子集（id 可缺，auto_id=True 时自动分配）：
        - topic / severity / source_anchors / proposed_default / why（必填）
        - followup_arch_update（可选，默认 False）
        - msgbus_conflict_metadata（可选，msgbus 对账场景透传）
      auto_id: 缺 id 时自动分配 U-NNN

    Returns: {'unresolved': <新追加项>, 'plan_file': ...}

    Raises:
      KeyError: id 已存在（且 auto_id=False）
      RuntimeError: plan 无 yaml frontmatter
    """
    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan has no ```yaml frontmatter: {plan_file}')

    unresolved = data.get('unresolved') or []

    new_id = unresolved_dict.get('id')
    if not new_id:
        if not auto_id:
            raise ValueError('unresolved_dict missing "id" and auto_id=False')
        new_id = _next_unresolved_id(unresolved)
    else:
        if any(u.get('id') == new_id for u in unresolved):
            raise KeyError(f'unresolved id already exists: {new_id}')

    now = _now()
    new_entry = {
        'id': new_id,
        'topic': unresolved_dict.get('topic', ''),
        'why': unresolved_dict.get('why', ''),
        'severity': unresolved_dict.get('severity', 'advisory'),
        'source_anchors': unresolved_dict.get('source_anchors') or [],
        'proposed_default': unresolved_dict.get('proposed_default', ''),
        'followup_arch_update': bool(unresolved_dict.get('followup_arch_update', False)),
        'created_at': now,
    }
    # msgbus 对账场景透传 metadata（apply-decision 后自动修复字面用）
    meta = unresolved_dict.get('msgbus_conflict_metadata')
    if meta:
        new_entry['msgbus_conflict_metadata'] = meta

    unresolved.append(new_entry)
    data['unresolved'] = unresolved
    data['last_updated'] = now

    new_yaml = yaml.dump(data, allow_unicode=True, sort_keys=False,
                         default_flow_style=False).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    if data.get('tasks'):
        new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)
    return {'unresolved': new_entry, 'plan_file': plan_file}


def append_unresolved_batch(plan_file, unresolved_list, auto_id=True):
    """批量追加多条 unresolved 到 plan frontmatter unresolved[] 末尾。

    相比逐条调用 append_unresolved，本函数对同一 plan 文件只做 1 次 read + 1 次 write，
    消除 Windows 上反复 open/close 同一文件偶发触发的 Errno 22 (EINVAL) 故障，
    并减少 N 倍 yaml 解析/序列化开销。

    Args:
      plan_file: plan markdown 路径
      unresolved_list: List[dict]，每条结构与 append_unresolved 的 unresolved_dict 一致
      auto_id: 缺 id 时自动分配递增 U-NNN

    Returns: [{'unresolved': <新追加项>, 'plan_file': ...}, ...]，顺序与入参一致

    Raises:
      RuntimeError: plan 无 yaml frontmatter
      KeyError: 入参显式给定的 id 与现有冲突
      ValueError: auto_id=False 且某条缺 id
    """
    if not unresolved_list:
        return []
    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan has no ```yaml frontmatter: {plan_file}')

    unresolved = data.get('unresolved') or []
    now = _now()
    appended = []

    for u_in in unresolved_list:
        new_id = u_in.get('id')
        if not new_id:
            if not auto_id:
                raise ValueError('unresolved_dict missing "id" and auto_id=False')
            new_id = _next_unresolved_id(unresolved)
        else:
            if any(u.get('id') == new_id for u in unresolved):
                raise KeyError(f'unresolved id already exists: {new_id}')

        new_entry = {
            'id': new_id,
            'topic': u_in.get('topic', ''),
            'why': u_in.get('why', ''),
            'severity': u_in.get('severity', 'advisory'),
            'source_anchors': u_in.get('source_anchors') or [],
            'proposed_default': u_in.get('proposed_default', ''),
            'followup_arch_update': bool(u_in.get('followup_arch_update', False)),
            'created_at': now,
        }
        meta = u_in.get('msgbus_conflict_metadata')
        if meta:
            new_entry['msgbus_conflict_metadata'] = meta

        unresolved.append(new_entry)
        appended.append(new_entry)

    data['unresolved'] = unresolved
    data['last_updated'] = now

    new_yaml = yaml.dump(data, allow_unicode=True, sort_keys=False,
                         default_flow_style=False).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    if data.get('tasks'):
        new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)

    return [{'unresolved': e, 'plan_file': plan_file} for e in appended]


def update_msgbus_entry(plan_file, field_name, mid, sid, updates):
    """定位 plan frontmatter msg_subscribes/msg_publishes 中匹配 (mid, sid) 的条目，
    按 updates 字典更新（sid / lparam_schema / lparam_schema_ref 等）。

    field_name: 'msg_subscribes' | 'msg_publishes' | 'dsc_subscribes' | 'dsc_publishes'
    mid: 仅在 msg_* 时用；dsc_* 传 None
    sid: 仅在 msg_* 时用；dsc_* 传 publisher_module 短名

    Returns: {'matched': N, 'plan_file': ...}
    Raises: ValueError 若 field_name 不在合法集
    """
    valid_fields = ('msg_subscribes', 'msg_publishes', 'dsc_subscribes', 'dsc_publishes')
    if field_name not in valid_fields:
        raise ValueError(f'field_name must be one of {valid_fields}')

    text, data, y_start, y_end = _load_plan(plan_file)
    if data is None:
        raise RuntimeError(f'plan has no ```yaml frontmatter: {plan_file}')

    entries = data.get(field_name) or []
    matched = 0
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if field_name.startswith('msg_'):
            entry_mid = entry.get('mid', '')
            entry_sid_raw = entry.get('sid', '')
            # sid 可能是 list（旧 plan 未拆分）；逐条匹配
            sid_match = False
            if isinstance(entry_sid_raw, list):
                sid_match = sid in [str(s).strip() for s in entry_sid_raw]
            elif isinstance(entry_sid_raw, str):
                sid_match = entry_sid_raw.strip() == sid
            if entry_mid.strip() == mid and sid_match:
                for k, v in updates.items():
                    entry[k] = v
                matched += 1
        else:  # dsc_*
            if field_name == 'dsc_publishes':
                key_val = entry.get('mod_id') or entry.get('target') or ''
            else:
                key_val = entry.get('publisher_module', '')
            if str(key_val).strip().lower() == str(sid).strip().lower():
                for k, v in updates.items():
                    entry[k] = v
                matched += 1

    if matched == 0:
        return {'matched': 0, 'plan_file': plan_file}

    data[field_name] = entries
    data['last_updated'] = _now()

    new_yaml = yaml.dump(data, allow_unicode=True, sort_keys=False,
                         default_flow_style=False).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    if data.get('tasks'):
        new_text = _refresh_plan_markdown(new_text, data['tasks'])
    atomic_write_text(plan_file, new_text)
    return {'matched': matched, 'plan_file': plan_file}


def read_resolution(plan_file):
    """读 plan frontmatter：返回 {resolution[], unresolved_pending[]}。

    unresolved_pending = unresolved 中 severity 仍为 blocking / blocking_for_* / advisory
    的项（未在 resolution[] 闭合）。
    """
    _, data, _, _ = _load_plan(plan_file)
    if data is None:
        return {'resolution': [], 'unresolved_pending': []}
    unresolved = data.get('unresolved') or []
    resolution = data.get('resolution') or []
    resolved_ids = {r.get('id') for r in resolution}
    pending = []
    for u in unresolved:
        sev = u.get('severity', '')
        if sev == 'resolved':
            continue
        if u.get('id') in resolved_ids:
            continue
        pending.append(u)
    return {'resolution': resolution, 'unresolved_pending': pending}


# ---------- CLI ----------

def _parse_kv(items):
    out = {}
    for kv in items or []:
        if '=' not in kv:
            raise ValueError(f'invalid --field {kv!r}; expected key=value')
        k, v = kv.split('=', 1)
        out[k.strip()] = v.strip()
    return out


def cmd_read_tasks(args):
    print(json.dumps(read_tasks(args.plan_file),
                     ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_write_task_status(args):
    extra = _parse_kv(args.field)
    res = write_task_status(args.plan_file, args.task_id, args.status,
                            args.ts, extra, expect_type=args.expect_type,
                            source_root=args.source_root)
    print(json.dumps({'updated_task': res},
                     ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_validate_tasks(args):
    # 闸门 4：SWR 覆盖（基于 plan frontmatter 自身 swrs[]，不再读 MDG）
    _, plan_data, _, _ = _load_plan(args.plan_file)
    coverage = validate_swr_coverage(args.plan_file, plan_data)

    # 闸门 7：evolve 模块 baseline_frozen + M-X10 done_check 符号引用
    baseline_frozen_res = validate_baseline_frozen(plan_data)

    # 闸门 8：反向 baseline_drift（arch=new + dir 已存在）必须显式校准
    baseline_drift_res = validate_baseline_drift(plan_data)

    # 闸门 9：tasks[] 字面黑名单（follow-up TODO 兜底字面拒收）
    followup_res = validate_followup_blocklist(plan_data)

    # 闸门 10：APP 层集成装配 task 必备（防 pub_*/handle_* 死代码）
    integration_res = validate_integration_task(plan_data)

    # 闸门 11：upstream_apis 必填（可显式豁免）
    upstream_apis_res = validate_upstream_apis(plan_data)

    # 闸门 12：tasks[].status 取值必须在 schema 白名单内（UF-20260911-041）
    task_status_res = validate_task_status(plan_data)

    out = {
        'validation': 'ok',
        'swr_coverage': coverage,
        'baseline_frozen': baseline_frozen_res,
        'baseline_drift': baseline_drift_res,
        'followup_blocklist': followup_res,
        'integration_task': integration_res,
        'upstream_apis': upstream_apis_res,
        'task_status': task_status_res,
    }
    if coverage.get('status') == 'gap':
        # 覆盖率 gap → 退出码 6
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise SWRCoverageGap(
            f'swr_coverage_gap: plan_total={coverage["plan_total"]} '
            f'covered={coverage["covered_count"]} '
            f'gap_ids={coverage["gap_ids"]}'
        )
    if baseline_frozen_res.get('status') == 'violation':
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise BaselineFrozenViolation(
            f'baseline_frozen_violation: reason={baseline_frozen_res.get("reason")} '
            f'violations={baseline_frozen_res.get("violations")}'
        )
    if baseline_drift_res.get('status') == 'violation':
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise BaselineDriftViolation(
            f'baseline_drift_violation: reason={baseline_drift_res.get("reason")} '
            f'violations={baseline_drift_res.get("violations")}'
        )
    if followup_res.get('status') == 'violation':
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise FollowupBlocklistViolation(
            f'followup_blocklist_violation: reason={followup_res.get("reason")} '
            f'violations={followup_res.get("violations")}'
        )
    if integration_res.get('status') == 'violation':
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise IntegrationTaskMissing(
            f'integration_task_missing: layer={integration_res.get("layer")} '
            f'business_task_count={integration_res.get("business_task_count")} '
            f'hint={integration_res.get("hint")}'
        )
    if upstream_apis_res.get('status') == 'violation':
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise UpstreamApisMissing(
            f'upstream_apis_missing: reason={upstream_apis_res.get("reason")} '
            f'hint={upstream_apis_res.get("hint")}'
        )
    if task_status_res.get('status') == 'violation':
        print(json.dumps(out, ensure_ascii=False,
                         indent=(2 if args.pretty else None)),
              file=sys.stderr)
        raise ValueError(
            f'task_status_out_of_schema: '
            f'invalid_tasks={task_status_res.get("invalid_tasks")} '
            f'valid_values={task_status_res.get("valid_values")} '
            f'guidance={task_status_res.get("guidance")}'
        )
    print(json.dumps(out, ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_read_index(args):
    """读取 INDEX frontmatter，可选择性输出单个字段值（用于 do 阶段读取全局配置）。"""
    data = read_index(args.index_file)

    if hasattr(args, 'field') and args.field:
        # 单字段模式：仅输出字段值（纯文本，供 bash 变量赋值）
        value = data.get(args.field)
        if value is None:
            print(f"ERROR: field '{args.field}' not found in INDEX frontmatter", file=sys.stderr)
            sys.exit(ExitCode.INVALID_ARGS)
        print(value)
    else:
        # 完整模式：输出整个 INDEX frontmatter（JSON）
        print(json.dumps(data,
                         ensure_ascii=False,
                         indent=(2 if args.pretty else None)))


def read_index_module(index_file, module_id, field):
    """读 INDEX 中指定模块的单字段值（供 bash 变量赋值，如 plan_file）。

    大小写不敏感匹配 module_id（与 write_index_row L1149 一致）。
    模块或字段缺失抛 ValueError。
    """
    data = read_index(index_file)
    modules = data.get('modules') or []
    target = next(
        (r for r in modules
         if (r.get('module_id') or '').upper() == (module_id or '').upper()),
        None,
    )
    if target is None:
        raise ValueError(f'module {module_id!r} not found in INDEX')
    if field not in target:
        raise ValueError(f'field {field!r} not found in module {module_id!r}')
    return target[field]


def cmd_read_index_module(args):
    """读 INDEX 指定模块的单字段值（纯文本输出，供 bash 变量赋值）。"""
    try:
        value = read_index_module(args.index_file, args.module, args.field)
    except ValueError as e:
        print(f'ERROR: {e}', file=sys.stderr)
        sys.exit(ExitCode.INVALID_ARGS)
    print(value)


def cmd_write_index_row(args):
    fields = _parse_kv(args.field)
    res = write_index_row(args.index_file, args.module_id, fields)
    print(json.dumps({'updated_module': res},
                     ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_init_index(args):
    modules = []  # 模块占位由调用方稍后通过 write-index-row 写入
    header = init_index(
        args.index_file,
        spec_id=args.spec_id,
        arch_file=args.arch_file,
        srs_file=args.srs_file,
        if_file=args.if_file,
        project_path=args.project_path,
        modules=modules,
    )
    print(json.dumps({'ok': True, 'index_file': args.index_file,
                      'schema': header['schema']},
                     ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_set_index_field(args):
    fields = _parse_kv([args.field])
    if len(fields) != 1:
        print(json.dumps({'error': 'set-index-field 仅接受单个 --field key=value'}),
              file=sys.stderr)
        sys.exit(ExitCode.INVALID_ARGS)
    (key, value), = fields.items()
    set_index_field(args.index_file, key, value)
    print(json.dumps({'ok': True, 'index_file': args.index_file,
                      'key': key, 'value': value},
                     ensure_ascii=False, indent=(2 if args.pretty else None)))


def cmd_write_resolution(args):
    res_dict = _parse_kv(args.field)
    if 'decision' not in res_dict:
        print(json.dumps({'error': "missing --field decision=..."},
                         ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.INVALID_ARGS)
    if args.followup_arch_update:
        res_dict['followup_arch_update'] = True
    sync_index = bool(getattr(args, 'index_file', None)) and bool(
        getattr(args, 'index_module_id', None))
    out = write_resolution(
        args.plan_file, args.unresolved_id, res_dict,
        sync_index=sync_index,
        index_file=getattr(args, 'index_file', None),
        module_id=getattr(args, 'index_module_id', None),
    )
    print(json.dumps({'ok': True, **out}, ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_read_resolution(args):
    print(json.dumps(read_resolution(args.plan_file),
                     ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def cmd_downgrade_unresolved(args):
    affected = None
    if args.affected_tasks:
        affected = [t.strip() for t in args.affected_tasks.split(',') if t.strip()]
    sync_index = bool(getattr(args, 'index_file', None)) and bool(
        getattr(args, 'index_module_id', None))
    try:
        res = downgrade_unresolved(
            args.plan_file, args.unresolved_id, args.new_severity, affected,
            sync_index=sync_index,
            index_file=getattr(args, 'index_file', None),
            module_id=getattr(args, 'index_module_id', None),
        )
    except ValueError as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.INVALID_ARGS)
    print(json.dumps({'ok': True, **res}, ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def _enrich_swrs_window_text(swrs, plan_file, fm):
    """从 project/traceability/spawn/srs_lookup_{module_id}.json 按 SWR id 拼回 window_text。

    plan frontmatter 不内联 window_text（派生数据分层），由本函数按需注入 context_pack。
    srs_lookup 缺失 / id 未命中 / JSON 损坏时静默留空，worker 按 srs_anchor 现场 Read 兜底。
    """
    if not isinstance(swrs, list) or not swrs:
        return
    mid = fm.get('module_id')
    if not mid:
        return
    lookup_path = Path(plan_file).parent / '.spawn' / f'srs_lookup_{mid}.json'
    if not lookup_path.exists():
        return
    try:
        with open(lookup_path, 'r', encoding='utf-8') as f:
            lookup = json.load(f)
    except (json.JSONDecodeError, OSError):
        return
    wt_map = {}
    for s in lookup.get('swrs') or []:
        sid = s.get('id')
        wt = s.get('window_text')
        if sid and wt is not None:
            wt_map[sid] = wt
    for swr in swrs:
        if isinstance(swr, dict) and swr.get('id') in wt_map and 'window_text' not in swr:
            swr['window_text'] = wt_map[swr['id']]


def _load_plan_required_fields():
    """从 schemas/coding-plan.schema.json 读 plan frontmatter 必填字段集合。

    schema 缺失或解析失败时记录 stderr warning 并返回空集合（让单测/legacy
    场景不阻断，但运维能从 stderr 看到契约失效）。新增必填字段只需追加
    schema 的 required 数组，无需改 plan_io.py。
    """
    schema_path = Path(__file__).parent / 'schemas' / 'coding-plan.schema.json'
    try:
        data = json.loads(schema_path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        print(f'[plan_io] WARN: schema 缺失，跳过必填校验：{schema_path}',
              file=sys.stderr)
        return set()
    except (json.JSONDecodeError, OSError) as e:
        print(f'[plan_io] WARN: schema 解析失败，跳过必填校验：{e}',
              file=sys.stderr)
        return set()
    return set(data.get('required') or [])


def extract_context_pack(plan_file, fields=None):
    """从 plan frontmatter 提取指定字段到 context pack JSON

    Args:
        plan_file: plan 文件路径
        fields: 要提取的字段列表，默认提取所有常用字段

    Returns:
        dict: context pack 数据

    Raises:
        PlanFrontmatterIncomplete: plan frontmatter 缺少 schemas/coding-plan.schema.json
            的必填字段（do 阶段 spawn 前 fail fast，不让 worker 收到残缺 plan）。
    """
    plan_data = _load_plan(plan_file)
    # _load_plan 返回 (text, data, y_start, y_end) tuple；frontmatter 字典在 index 1
    fm = plan_data[1] if isinstance(plan_data, tuple) else (plan_data or {})
    if not isinstance(fm, dict):
        fm = {}

    required = _load_plan_required_fields()
    if required:
        missing = sorted(required - set(fm.keys()))
        if missing:
            # assembly 单独降级为非阻断：plan 生成器(swe-coding-plan)部分版本未写 assembly
            # （tooling 缺口，待 swe-coding-plan 适配 schema required），coding-worker 对
            # assembly 缺失有完整 fallback（module_id_macro 空→正则 fallback；init_split /
            # predecessors_required 空→对应硬门不检查）；evolve 模块 baseline 装配为权威。
            # backfill-plan-assembly 推导的 APP_MODULE_ID_<UPPER> 对 SRV 层/部分 APP 模块
            # baseline 不存在会误导 worker，故此处容忍缺失交 fallback，优于 backfill 错误值。
            # 其余必填字段仍 fail fast。
            hard_missing = [f for f in missing if f != 'assembly']
            if hard_missing:
                raise PlanFrontmatterIncomplete(
                    f'plan frontmatter 缺失必填字段 {hard_missing}（来源 schemas/coding-plan.schema.json）。'
                    f'请回到 plan 阶段补齐后再提取 context pack。'
                )

    # 默认字段列表
    if fields is None:
        fields = [
            'upstream_apis', 'swrs', 'protocol_docs', 'protocol_field_anchors',
            'unresolved', 'resolution', 'assembly', 'pin_mapping', 'pp_additions',
            'msg_subscribes', 'msg_publishes', 'dsc_subscribes', 'dsc_publishes',
            'repo_interfaces_file',
            # === 6 张契约切片 + recsave_additions ===
            'cross_module_api_contract',
            'msgbus_contract',
            'dsc_contract',
            'id_contract',
            'resource_contract',
            'shared_type_contract',
            'recsave_additions',
        ]

    context = {}
    for field in fields:
        if field in fm:
            context[field] = fm[field]

    # 派生数据分层：window_text 不内联进 plan，从 srs_lookup 按需拼回 context_pack.swrs[]
    _enrich_swrs_window_text(context.get('swrs'), plan_file, fm)

    return context


class PlanFrontmatterIncomplete(Exception):
    """plan frontmatter 缺失 schema 必填字段。"""


def cmd_extract_context_pack(args):
    """提取 context pack 并写入 JSON 文件"""
    fields = None
    if args.fields:
        fields = [f.strip() for f in args.fields.split(',') if f.strip()]

    try:
        context = extract_context_pack(args.plan_file, fields)

        # 写入输出文件
        with open(args.output, 'w', encoding='utf-8') as f:
            json.dump(context, f, ensure_ascii=False, indent=2)

        print(json.dumps({
            'ok': True,
            'output': args.output,
            'fields_extracted': list(context.keys()),
            'field_count': len(context)
        }, ensure_ascii=False, indent=(2 if args.pretty else None)))

    except Exception as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.INVALID_ARGS)


def cmd_backfill_plan_assembly(args):
    """从 plan frontmatter 模块名推导 assembly 字段并回写 plan。

    仅当 assembly 字段缺失或为空时 backfill（避免覆盖 plan 阶段已写的合法值）；
    source_files 字段不在 backfill 范围（plan 阶段必须强写，不引入 module_dir 命名约定的隐式依赖）。
    """
    text, data, y_start, y_end = _load_plan(args.plan_file)
    if data is None:
        print(json.dumps({
            'ok': False, 'plan_file': args.plan_file, 'module_id': '',
            'action': 'failed', 'reason': 'plan_frontmatter_missing',
        }, ensure_ascii=False, indent=(2 if args.pretty else None)))
        sys.exit(ExitCode.FILE_NOT_FOUND)

    module_id = data.get('module_id', '')
    module_name = data.get('module_name', '')
    if not module_id or not module_name:
        print(json.dumps({
            'ok': False, 'plan_file': args.plan_file, 'module_id': module_id,
            'action': 'failed', 'reason': 'missing_module_id_or_name',
        }, ensure_ascii=False, indent=(2 if args.pretty else None)))
        sys.exit(ExitCode.INVALID_ARGS)

    existing_assembly = data.get('assembly')
    if existing_assembly and (isinstance(existing_assembly, dict) and existing_assembly):
        print(json.dumps({
            'ok': True, 'plan_file': args.plan_file, 'module_id': module_id,
            'action': 'skip', 'reason': 'assembly 已存在，不覆盖',
        }, ensure_ascii=False, indent=(2 if args.pretty else None)))
        return

    # 从 module_name 推导 assembly（约定：create_module + reg_module + module_id_macro = APP_MODULE_ID_<MOD_UPPER>）
    module_id_macro = f"APP_MODULE_ID_{module_name.upper()}"
    data['assembly'] = {
        'create_module': {
            'name': module_name,
            'module_id_macro': module_id_macro,
        },
        'reg_module': {
            'name': module_name,
        },
    }
    data['last_updated'] = _now()

    new_yaml = yaml.dump(
        data, allow_unicode=True, sort_keys=False, default_flow_style=False,
    ).rstrip('\n')
    new_text = text[:y_start] + new_yaml + text[y_end:]
    if data.get('tasks'):
        new_text = _refresh_plan_markdown(new_text, data['tasks'])
    try:
        atomic_write_text(args.plan_file, new_text)
    except Exception as e:
        print(json.dumps({
            'ok': False, 'plan_file': args.plan_file, 'module_id': module_id,
            'action': 'failed', 'reason': f'write_failed: {e}',
        }, ensure_ascii=False, indent=(2 if args.pretty else None)))
        sys.exit(ExitCode.INVALID_ARGS)

    print(json.dumps({
        'ok': True, 'plan_file': args.plan_file, 'module_id': module_id,
        'action': 'backfilled', 'module_id_macro': module_id_macro,
        'source_files_backfilled': False,
        'note': 'source_files 未 backfill（plan 阶段必须强写，避免 module_dir 命名约定隐式依赖）',
    }, ensure_ascii=False, indent=(2 if args.pretty else None)))


def cmd_validate_params_ref(args):
    """校验 project/traceability/spawn/{module_id}.params.json 存在且 schema 合法。

    plan worker / coding worker 启动时必读 params_ref；缺失则 self_check: failed。
    """
    params_path = Path(args.params_file)
    out = {
        'schema': 'yxspec.validate-params-ref/v1',
        'ok': False,
        'params_file': str(params_path),
    }

    if not params_path.exists():
        out['reason'] = f'params_file 不存在: {params_path}'
        print(json.dumps(out, ensure_ascii=False, indent=(2 if args.pretty else None)))
        return ExitCode.FILE_NOT_FOUND

    try:
        params = json.loads(params_path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as e:
        out['reason'] = f'params_file JSON 解析失败: {e}'
        print(json.dumps(out, ensure_ascii=False, indent=(2 if args.pretty else None)))
        return ExitCode.FILE_NOT_FOUND

    required_fields = [
        'module_id', 'module_name', 'baseline_action', 'module_type',
        'layer', 'arch_file', 'srs_file', 'spec_id',
    ]
    # contract-slice 必产切片：consume 端 (assemble_plan / coding-worker)
    # 直接信任这些字段；缺失则下游静默丢失关键契约。
    required_slices = [
        'cross_module_api_contract',
        'msgbus_contract',
        'dsc_contract',
        'shared_type_contract',
        'id_contract',
    ]
    missing = [f for f in required_fields if f not in params]
    missing_slices = [f for f in required_slices if f not in params]
    if missing or missing_slices:
        out['reason'] = f'params_file 缺失必填字段: fields={missing} slices={missing_slices}'
        print(json.dumps(out, ensure_ascii=False, indent=(2 if args.pretty else None)))
        return ExitCode.BASELINE_FROZEN_VIOLATION

    out['ok'] = True
    out['module_id'] = params.get('module_id')
    print(json.dumps(out, ensure_ascii=False, indent=(2 if args.pretty else None)))
    return ExitCode.SUCCESS


def cmd_remove_tasks(args):
    tids = [t.strip() for t in (args.task_ids or '').split(',') if t.strip()]
    out = remove_tasks(args.plan_file, tids, args.reason,
                       allow_done=bool(args.allow_done), ts=args.ts,
                       swrs_from=getattr(args, 'swrs_from', None))
    print(json.dumps(out, ensure_ascii=False,
                     indent=(2 if args.pretty else None)))


def main():
    parser = argparse.ArgumentParser(description='Plan / Index frontmatter I/O')
    sub = parser.add_subparsers(dest='cmd', required=True)

    # 共享 --pretty 选项
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--pretty', action='store_true')

    p1 = sub.add_parser('read-tasks', parents=[common])
    p1.add_argument('plan_file')
    p1.set_defaults(func=cmd_read_tasks)

    p2 = sub.add_parser('write-task-status', parents=[common])
    p2.add_argument('plan_file')
    p2.add_argument('task_id')
    p2.add_argument('status', choices=sorted(VALID_TASK_STATUS))
    p2.add_argument('--ts')
    p2.add_argument('--field', action='append', help='extra k=v field on task')
    p2.add_argument(
        '--expect-type', choices=['business'],
        help='预期 task type；与目标 task.type 不一致则退出码 3',
    )
    p2.add_argument(
        '--source-root', default=None,
        help='源码根目录（app_src 路径）；status=done 时校验 task.done_assert 符号已落地，'
             '缺失则退出码 13。不传则跳过（纯 plan 操作不卡）',
    )
    p2.set_defaults(func=cmd_write_task_status)

    p3 = sub.add_parser('read-index', parents=[common])
    p3.add_argument('index_file')
    p3.add_argument('--field', default=None,
                    help='仅输出指定字段值（如 arch_file / srs_file），供 bash 变量赋值')
    p3.set_defaults(func=cmd_read_index)

    p3b = sub.add_parser('read-index-module', parents=[common],
                         help='读 INDEX 指定模块的单字段值（如 plan_file），供 bash 变量赋值')
    p3b.add_argument('index_file')
    p3b.add_argument('--module', required=True, help='模块 ID，如 MOD-003')
    p3b.add_argument('--field', required=True, help='字段名，如 plan_file')
    p3b.set_defaults(func=cmd_read_index_module)

    p4 = sub.add_parser('write-index-row', parents=[common])
    p4.add_argument('index_file')
    p4.add_argument('module_id')
    p4.add_argument('--field', action='append')
    p4.set_defaults(func=cmd_write_index_row)

    p5 = sub.add_parser('validate-tasks', parents=[common],
                        help='校验 plan tasks[] SWR 覆盖/baseline/集成装配等闸门')
    p5.add_argument('plan_file')
    p5.set_defaults(func=cmd_validate_tasks)

    p6 = sub.add_parser('init-index', parents=[common],
                        help='初始化 v2 schema 索引文件')
    p6.add_argument('index_file')
    p6.add_argument('--spec-id', required=True, help='如 2026-001')
    p6.add_argument('--arch-file', required=True, help='SW-ARCH-*.md 路径')
    p6.add_argument('--srs-file', default=None, help='SW-SRS-*.md 路径')
    p6.add_argument('--if-file', default=None, help='SW-IF-* 路径（可选）')
    p6.add_argument('--project-path', default='project/source/app_src')
    p6.set_defaults(func=cmd_init_index)

    p7 = sub.add_parser('set-index-field', parents=[common],
                        help='写 INDEX frontmatter 顶层单字段（如 current_coding_batch / current_cr_id）')
    p7.add_argument('index_file')
    p7.add_argument('--field', required=True,
                    help='key=value，如 current_coding_batch=20260729-001')
    p7.set_defaults(func=cmd_set_index_field)

    p8 = sub.add_parser('write-resolution', parents=[common],
                        help='对 plan unresolved 写决议 → 同步 resolution[] + 标 resolved')
    p8.add_argument('plan_file')
    p8.add_argument('unresolved_id', help='如 U-008')
    p8.add_argument('--field', action='append',
                    help='resolution 字段 k=v；decision 必填')
    p8.add_argument('--followup-arch-update', action='store_true',
                    help='标记本决议需后续触发 yxspec:change 反向更新 SW-ARCH/SW-SRS')
    p8.add_argument('--index-file', default=None,
                    help='（可选）coding-plan-index.md 路径；与 --index-module-id 同时给定时，'
                         '决议后回写对应模块 blocking_unresolved')
    p8.add_argument('--index-module-id', default=None,
                    help='（可选）目标模块 ID；与 --index-file 配合使用')
    p8.set_defaults(func=cmd_write_resolution)

    p9 = sub.add_parser('read-resolution', parents=[common],
                        help='读 plan resolution[] 与未决议 unresolved')
    p9.add_argument('plan_file')
    p9.set_defaults(func=cmd_read_resolution)

    p12 = sub.add_parser('downgrade-unresolved', parents=[common],
                         help='把 unresolved.severity 从 blocking 降级为 blocking_for_TASK-XXX')
    p12.add_argument('plan_file')
    p12.add_argument('unresolved_id', help='如 U-008')
    p12.add_argument('new_severity',
                     help='形如 blocking_for_TASK-007（限定 blocking_for_TASK-* 前缀）')
    p12.add_argument('--affected-tasks',
                     help='逗号分隔的 TASK-ID（如 TASK-007,TASK-008）；'
                          '同步把本 unresolved.id 追加到对应 TASK 的 blocked_by_unresolved[]')
    p12.add_argument('--index-file', default=None,
                    help='（可选）coding-plan-index.md 路径；与 --index-module-id 同时给定时，'
                         '降级后回写对应模块 blocking_unresolved')
    p12.add_argument('--index-module-id', default=None,
                    help='（可选）目标模块 ID；与 --index-file 配合使用')
    p12.set_defaults(func=cmd_downgrade_unresolved)

    p13 = sub.add_parser('extract-context-pack', parents=[common],
                         help='从 plan frontmatter 提取字段到 context pack JSON（上下文优化）')
    p13.add_argument('plan_file')
    p13.add_argument('--output', required=True,
                     help='输出 JSON 文件路径，如 project/tasks/coding-do/.spawn/context_mod-015.json')
    p13.add_argument('--fields',
                     help='逗号分隔的字段列表（默认提取所有常用字段）')
    p13.set_defaults(func=cmd_extract_context_pack)

    p14 = sub.add_parser('backfill-plan-assembly', parents=[common],
                         help='从 module_name 推导 assembly 字段并回写 plan frontmatter（返回 action ∈ {backfilled, skip, failed} 三态）')
    p14.add_argument('plan_file')
    p14.set_defaults(func=cmd_backfill_plan_assembly)
    p13.set_defaults(func=cmd_extract_context_pack)

    p14 = sub.add_parser('validate-params-ref', parents=[common],
                         help='校验 project/traceability/spawn/{module_id}.params.json 存在且 schema 合法')
    p14.add_argument('--params-file', required=True,
                     help='params.json 路径，如 project/tasks/coding-plan/.spawn/MOD-015.params.json')
    p14.set_defaults(func=cmd_validate_params_ref)

    p15 = sub.add_parser('remove-tasks', parents=[common],
                         help='定点移除 plan tasks[] 中的指定条目'
                              '（UF-20260913-015；默认拒绝移除 done 条目）')
    p15.add_argument('plan_file')
    p15.add_argument('--task-ids', required=True,
                     help='逗号分隔的 task_id 列表，如 TASK-003,TASK-004')
    p15.add_argument('--reason', required=True,
                     help='移除理由（写入 removed_tasks[].reason 供追溯）')
    p15.add_argument('--allow-done', action='store_true',
                     help='显式放行移除 status=done 的条目（默认拒绝）')
    p15.add_argument('--ts', default=None, help='覆盖 removed_at 时间戳')
    p15.add_argument('--swrs-from', default=None,
                     help='同时从该 plan 取 SWR 集合（swrs / mbd_model_swrs / '
                          'c_wrapper_swrs / in_model_suppressed / c_wrapper_routed / '
                          'swr_count）。移除任务会让 SWR 覆盖出现缺口，须与重渲染件'
                          '同时落地，否则 validate-tasks 报 rc=6')
    p15.set_defaults(func=cmd_remove_tasks)

    args = parser.parse_args()
    try:
        args.func(args)
    except TaskTypeMismatch as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.TASK_TYPE_MISMATCH)
    except DoneAssertViolation as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.DONE_ASSERT_VIOLATION)
    except TasksPendingOnDone as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.TASKS_PENDING_ON_DONE)
    except SWRCoverageGap as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.SWR_COVERAGE_GAP)
    except BaselineFrozenViolation as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.BASELINE_FROZEN_VIOLATION)
    except BaselineDriftViolation as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.BASELINE_DRIFT_VIOLATION)
    except FollowupBlocklistViolation as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.FOLLOWUP_BLOCKLIST_VIOLATION)
    except IntegrationTaskMissing as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.INTEGRATION_TASK_MISSING)
    except UpstreamApisMissing as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.UPSTREAM_APIS_MISSING)
    except InvalidIndexStatus as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(ExitCode.INVALID_ARGS)
    except (KeyError, ValueError) as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False))
        sys.exit(ExitCode.INVALID_ARGS)
    except FileNotFoundError as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False))
        sys.exit(ExitCode.FILE_NOT_FOUND)


if __name__ == '__main__':
    main()
