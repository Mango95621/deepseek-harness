#!/usr/bin/env python3
"""uiue_parse.py — yxspec uiue-parse 脚本（双用途，见下）。

⚠ 双用途：
  (1) 现役：/uiue-parse Part A 只调用本脚本的 `task` 子命令做 session/任务编排辅助；
  (2) LEGACY：旧「raw/uiue 静态素材 → 按界面聚合 UE 文档」引擎（gate/manifest/source-map/
      finalize 等子命令），已被 A7 取代——UE 界面事实源（parsed_ui_ue/UE_*.md）现由
      `mg_ue_facts.py` 从大屏语料确定性产出（唯一生产方），本文件 legacy 线不再作事实源。

子命令：
  gate            11 步流程契约检查（--step N [--mark-done]）
  task            session-open / row-add / row-update / session-close / plan-record / integrity-check
  manifest        递归扫描 raw/uiue，生成 manifest.json（SHA-256 + 分类）
  resume          增量判定 mode（FULL / INCREMENTAL + impacted interfaces）
  source-map      生成/校验界面↔源映射 → extracted/uiue/source-map.json
  split-positions 位置信息表按界面切分 → extracted/uiue/positions/{page}.md
  extract-flows   逻辑关系状态机 → extracted/uiue/flows/{slug}.yaml
  index-images    img/** 递归登记 → extracted/uiue/image-index.json
  gap-check       4 源齐备门控 → extracted/uiue/gap-report.md
  （gen-briefs 已退役：Part B 旧轨，现役主链路 A7 不经此步）
  finalize        [LEGACY] partial 转正 parsed_ui_ue/UE_*.md + README 机械渲染（主链路用 A7 mg_ue_facts）
  verify          一致性门（六段模板 / derived_from / 坐标 diff / 跳转一致）
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

REPO_ROOT_CANDIDATES = [SCRIPT_DIR.parents[4], Path.cwd()]

# 默认路径（均可被 CLI 覆盖）
RAW_UIUE = 'project/inputs/raw/01_原始客户输入/uiue'
POSITIONS_SRC = RAW_UIUE + '/位置信息/UE_23_IMG_LVGL_POSITIONS.md'
FLOW_DIR = RAW_UIUE + '/逻辑关系'
IMG_ROOT = RAW_UIUE + '/img'
EXTRACTED = 'project/inputs/extracted/uiue'
PARSED_UE = 'project/inputs/parsed_ui_ue'
CONFIG_MAP = 'project/config/uiue_source_map.yaml'
TASK_FILE = 'project/tasks/task_uiue_parse.md'
STATE_FILE = 'project/inputs/extracted/uiue/.uiue_state.json'
VERIFY_OUT = 'project/inputs/extracted/uiue/verify.json'
TEMPLATE_TPL = 'templates/md/uiue-ue.md.tpl'

# 逻辑关系文件名 → 小写英文 slug（命名规范：禁止中文文件名作为中间件标识）
FLOW_SLUGS = {
    'OTA升级说明+升级UI状态.md': 'ota_upgrade',
    '主页结构与元素定义说明图.md': 'home_structure',
    '充电流程状态机图.md': 'charging',
    '关机流程状态机图.md': 'power_off',
    '启动开机流程状态机图.md': 'power_on',
    '档位切换图+BSDRCW 盲区监测警报.md': 'gear_bsd_rcw',
    '菜单树状结构图.md': 'menu_tree',
    '驾驶模式UI底色风格切换说明.md': 'driving_mode_bg',
}

# README 界面清单分组顺序
GROUPS = ['开关机流程', '日常使用', '菜单', '报警与升级', '测试工装']

# 默认界面↔源映射（source-map --gen 落盘为 yaml，用户确认/修订）
DEFAULT_SOURCE_MAP = {
    'version': 1,
    'screen': '1024x600',
    'interfaces': {
        'UE_POWER_ON': {
            'title': '开机界面', 'group': '开关机流程',
            'positions_sections': [13],
            'flows': ['启动开机流程状态机图.md'],
            'image_domains': ['ani/boot'], 'note': '',
        },
        'UE_BOOT_ANIM': {
            'title': '开机动画页', 'group': '开关机流程',
            'positions_sections': [],
            'flows': ['启动开机流程状态机图.md'],
            'image_domains': ['ani/boot'],
            'deprecated': True, 'note': '已废弃，动画由开机界面接管',
        },
        'UE_PASSWORD': {
            'title': '密码界面', 'group': '开关机流程',
            'positions_sections': [7],
            'flows': ['启动开机流程状态机图.md', '关机流程状态机图.md'],
            'image_domains': [], 'note': '密码输入界面子操作见开机流程',
        },
        'UE_POWER_OFF': {
            'title': '关机界面', 'group': '开关机流程',
            'positions_sections': [8],
            'flows': ['关机流程状态机图.md'],
            'image_domains': [], 'note': '',
        },
        'UE_MAIN': {
            'title': '主界面', 'group': '日常使用',
            'positions_sections': [1, 2, 3, 4, 5, 12, 17, 19],
            'flows': ['主页结构与元素定义说明图.md', '驾驶模式UI底色风格切换说明.md',
                      '档位切换图+BSDRCW 盲区监测警报.md', '菜单树状结构图.md',
                      '充电流程状态机图.md', '关机流程状态机图.md'],
            'image_domains': ['home', 'status', 'bg', 'dynamic_island', 'ani/normal', 'ani/eco', 'ani/sport'],
            'note': '聚合主页+顶栏+底栏+灵动岛+通话弹窗+拷机弹窗',
        },
        'UE_CHARG': {
            'title': '充电界面', 'group': '日常使用',
            'positions_sections': [6],
            'flows': ['充电流程状态机图.md'],
            'image_domains': ['charg'], 'note': '',
        },
        'UE_CAST': {
            'title': '投屏界面', 'group': '日常使用',
            'positions_sections': [10, 2, 3, 4, 5],
            'flows': ['主页结构与元素定义说明图.md', '档位切换图+BSDRCW 盲区监测警报.md'],
            'image_domains': ['bg', 'dynamic_island/navi'],
            'note': '含顶栏/底栏导航精简模式（§2.2/§3.1）、通话弹窗换位（§5）、灵动岛浅色主题（§4）',
        },
        'UE_MENU': {
            'title': '菜单界面', 'group': '菜单',
            'positions_sections': [1], 'partial_positions': True,
            'flows': ['菜单树状结构图.md', '主页结构与元素定义说明图.md'],
            'image_domains': ['setting'], 'note': '坐标来自主页 §1 menu_management，无独立界面节',
        },
        'UE_MENU_VEHICLE': {
            'title': '车辆二级界面', 'group': '菜单',
            'positions_sections': [1], 'partial_positions': True,
            'flows': ['菜单树状结构图.md'],
            'image_domains': ['setting'],
            'note': '坐标来自主页 §1 menu_management（menu_list 子树），无独立界面节；跳转/内容来自菜单树状态机',
        },
        'UE_MENU_CONNECT': {
            'title': '连接二级界面', 'group': '菜单',
            'positions_sections': [1], 'partial_positions': True,
            'flows': ['菜单树状结构图.md'],
            'image_domains': ['setting'],
            'note': '坐标来自主页 §1 menu_management（menu_list 子树），无独立界面节；跳转/内容来自菜单树状态机',
        },
        'UE_MOTION_ALERT': {
            'title': '异动报警界面', 'group': '报警与升级',
            'positions_sections': [9],
            'flows': ['档位切换图+BSDRCW 盲区监测警报.md', '启动开机流程状态机图.md',
                      '关机流程状态机图.md'],
            'image_domains': [], 'note': '异动唤醒/异动报警分支',
        },
        'UE_UPGRADE': {
            'title': '升级界面', 'group': '报警与升级',
            'positions_sections': [11],
            'flows': ['OTA升级说明+升级UI状态.md'],
            'image_domains': [], 'note': '',
        },
        'UE_TEST_WORKWEAR': {
            'title': '测试工装界面', 'group': '测试工装',
            'positions_sections': [14], 'partial_positions': True,
            'flows': [],
            'image_domains': [], 'no_flow_required': True,
            'note': '坐标由 workwear_*.c 内 lv_obj_align 决定，无逐控件坐标',
        },
        'UE_TEST_BG1': {
            'title': '测试背景1界面', 'group': '测试工装',
            'positions_sections': [15, 16],
            'flows': [], 'image_domains': [], 'no_flow_required': True,
            'note': '研发调试，默认关闭',
        },
        'UE_TEST_BG2': {
            'title': '测试背景2界面', 'group': '测试工装',
            'positions_sections': [15, 16],
            'flows': [], 'image_domains': [], 'no_flow_required': True,
            'note': '研发调试，无运行时入口',
        },
    },
}

# 11 Step pre/post 流程契约
UIUE_STEPS = [
    {'name': 'session-start', 'posts': ['task_session_row']},
    {'name': 'gate-check', 'posts': ['task_row_done:UI-GATE']},
    {'name': 'scan-manifest', 'posts': ['manifest_file']},
    {'name': 'resume-probe', 'posts': ['task_row_done:UI-RESUME']},
    {'name': 'source-map', 'posts': ['source_map_file', 'task_row_done:UI-MAP']},
    {'name': 'extract', 'posts': ['positions_slices', 'flows_yaml', 'image_index', 'task_row_done:UI-EXTRACT']},
    {'name': 'gap-check', 'posts': ['gap_report_file', 'task_row_done:UI-GAP']},
    {'name': 'worker-spawn', 'posts': ['partial_ready', 'task_row_done:UI-WORKER-ALL']},
    {'name': 'finalize', 'posts': ['parsed_ue_ready', 'readme_ready', 'task_row_done:UI-FINAL']},
    {'name': 'verify', 'posts': ['verify_pass', 'task_row_done:UI-VERIFY']},
]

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


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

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
    for pre in ('0h ', '0m '):
        if out.startswith(pre):
            out = out[len(pre):]
    return out or '0s'


def _emit(obj: dict, as_json: bool = False, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2 if as_json else None, default=str))
    return rc


def _repo_root() -> Path:
    for c in REPO_ROOT_CANDIDATES:
        if (c / 'project').is_dir():
            return c
    return Path.cwd()


def _load_json(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return {}


def _dump_json(obj, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding='utf-8')


def _load_yaml(path: Path) -> dict:
    try:
        import yaml
    except ImportError:
        return {}
    if not path.exists():
        return {}
    try:
        return yaml.safe_load(path.read_text(encoding='utf-8')) or {}
    except Exception:
        return {}


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def _task_file(args) -> Path:
    return Path(getattr(args, 'file', None) or TASK_FILE)


# ---------------------------------------------------------------------------
# 流程契约 gate
# ---------------------------------------------------------------------------

def _check_post(expr: str, args) -> tuple:
    """返回 (ok, detail)。expr 见 UIUE_STEPS posts 列表。"""
    root = _repo_root()
    if expr == 'task_session_row':
        p = _task_file(args)
        if not p.exists():
            return False, 'task_file_missing'
        return 'running' in p.read_text(encoding='utf-8'), str(p)
    if expr.startswith('task_row_done:'):
        rid = expr.split(':', 1)[1]
        p = _task_file(args)
        if not p.exists():
            return False, 'task_file_missing'
        m = re.search(r'^\| ' + re.escape(rid) + r' \|.*?\|\n', p.read_text(encoding='utf-8'),
                      re.MULTILINE)
        return bool(m and '| true |' in m.group(0)), rid
    if expr == 'manifest_file':
        f = root / EXTRACTED / 'manifest.json'
        return f.exists(), str(f)
    if expr == 'source_map_file':
        f = root / EXTRACTED / 'source-map.json'
        return f.exists(), str(f)
    if expr == 'positions_slices':
        d = root / EXTRACTED / 'positions'
        return d.is_dir() and len(list(d.glob('*.md'))) > 0, str(d)
    if expr == 'flows_yaml':
        d = root / EXTRACTED / 'flows'
        return d.is_dir() and len(list(d.glob('*.yaml'))) > 0, str(d)
    if expr == 'image_index':
        f = root / EXTRACTED / 'image-index.json'
        return f.exists(), str(f)
    if expr == 'gap_report_file':
        f = root / EXTRACTED / 'gap-report.md'
        return f.exists(), str(f)
    if expr == 'briefs_ready':
        d = root / EXTRACTED / 'briefs'
        return d.is_dir() and len(list(d.glob('*.json'))) > 0, str(d)
    if expr == 'partial_ready':
        d = root / EXTRACTED / 'partial'
        return d.is_dir() and len(list(d.glob('*.md'))) > 0, str(d)
    if expr == 'parsed_ue_ready':
        d = root / PARSED_UE
        return d.is_dir() and len([f for f in d.glob('UE_*.md')]) > 0, str(d)
    if expr == 'readme_ready':
        f = root / PARSED_UE / 'README.md'
        return f.exists(), str(f)
    if expr == 'verify_pass':
        f = root / VERIFY_OUT
        d = _load_json(f)
        return bool(d.get('pass')), str(f)
    return False, f'unknown_expr: {expr}'


def cmd_gate(args):
    if args.step < 0 or args.step >= len(UIUE_STEPS):
        return _emit({'ok': False, 'error': f'bad_step: {args.step}'}, args.json, rc=3)
    if args.mark_done:
        step = UIUE_STEPS[args.step]
        checks = [(p, _check_post(p, args)) for p in step['posts']]
        ok = all(c[1][0] for c in checks)
        return _emit({
            'mode': 'mark-done', 'step': args.step, 'name': step['name'], 'ok': ok,
            'posts': [{'expr': p, 'ok': r[0], 'detail': r[1]} for p, r in checks],
        }, args.json, rc=0 if ok else 1)
    if args.step == 0:
        return _emit({'mode': 'pre', 'step': 0, 'ok': True, 'msg': 'step 0 has no prerequisite'}, args.json)
    prev = UIUE_STEPS[args.step - 1]
    checks = [(p, _check_post(p, args)) for p in prev['posts']]
    ok = all(c[1][0] for c in checks)
    return _emit({
        'mode': 'pre', 'step': args.step, 'pre_of': prev['name'], 'ok': ok,
        'posts': [{'expr': p, 'ok': r[0], 'detail': r[1]} for p, r in checks],
    }, args.json, rc=0 if ok else 1)


# ---------------------------------------------------------------------------
# task 文件管理（与 scan_init 同列结构/同标记）
# ---------------------------------------------------------------------------

def cmd_task_session_open(args):
    p = _task_file(args)
    started_at = _now()
    session_id = _session_id_from(started_at)
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(TASK_HEADER_TEMPLATE.format(
            stage_title=args.title or 'uiue-parse 阶段任务',
            stage_desc=args.stage or 'UIUE 素材解析',
            command=args.command or 'yxspec:uiue-parse',
            created_at=started_at,
        ), encoding='utf-8')
    text = p.read_text(encoding='utf-8')
    row = (f'| {session_id} | {started_at} | — | — | '
           f'{args.code_baseline or "filesystem"} | '
           f'{args.module_scope or "uiue"} | running | session 启动；待 Gate Check |\n')
    header_re = re.compile(r'(\| session_id .*?\n\|[-\| ]+\|\n)', re.DOTALL)
    new_text, n = header_re.subn(r'\1' + row, text, count=1)
    if n == 0:
        return _emit({'ok': False, 'error': 'session_row_insert_failed'}, args.json, rc=2)
    p.write_text(new_text, encoding='utf-8')
    return _emit({'ok': True, 'session_id': session_id, 'started_at': started_at, 'file': str(p)}, args.json)


def cmd_task_session_close(args):
    p = _task_file(args)
    if not p.exists():
        return _emit({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    finished_at = _now()
    text = p.read_text(encoding='utf-8')
    sid = re.escape(args.session_id)
    row_re = re.compile(
        r'^(\| ' + sid + r' \| )([0-9\- :]+?)( \| )— \| — \|([^|]*)\|([^|]*)\| running \|([^|]*)\|',
        re.MULTILINE,
    )
    m = row_re.search(text)
    if not m:
        return _emit({'ok': False, 'error': 'session_row_not_found'}, args.json, rc=2)
    started_at = m.group(2)
    duration = _duration(started_at, finished_at)
    new_row = (f'{m.group(1)}{started_at}{m.group(3)}{finished_at} | {duration} |'
               f'{m.group(4)}|{m.group(5)}| {args.result} |{m.group(6)}|')
    new_text = text[:m.start()] + new_row + text[m.end():]
    summary = (f'| {args.session_id} | {args.planned or "—"} | {args.done or "—"} | '
               f'{args.skipped or "—"} | {args.failed or "—"} | {duration} | '
               f'{args.notes or ""} |\n')
    summary_re = re.compile(r'(## 规划 vs 实际.*?\|[-\| ]+\|\n)', re.DOTALL)
    new_text, n = summary_re.subn(r'\1' + summary, new_text, count=1)
    p.write_text(new_text, encoding='utf-8')
    return _emit({'ok': True, 'session_id': args.session_id, 'finished_at': finished_at,
                  'duration': duration, 'result': args.result}, args.json)


def cmd_task_row_add(args):
    p = _task_file(args)
    if not p.exists():
        return _emit({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    started_at = args.started_at or '—'
    row = (f'| {args.id} | {args.name} | {args.type} | {args.module or "—"} | '
           f'{args.action or ""} | {args.verify or ""} | false | {started_at} | '
           f'— | — | {args.model or "—"} | {args.notes or ""} |\n')
    marker_re = re.compile(r'(<!-- TASK_ROWS_START -->\n)(.*?)(<!-- TASK_ROWS_END -->)', re.DOTALL)
    m = marker_re.search(text)
    if not m:
        return _emit({'ok': False, 'error': 'task_rows_markers_not_found'}, args.json, rc=2)
    new_text = text[:m.end(1)] + m.group(2) + row + text[m.start(3):]
    p.write_text(new_text, encoding='utf-8')
    return _emit({'ok': True, 'id': args.id, 'started_at': started_at}, args.json)


def cmd_task_row_update(args):
    p = _task_file(args)
    if not p.exists():
        return _emit({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    rid = re.escape(args.id)
    row_re = re.compile(r'^\| ' + rid + r' \|.*?\|\n', re.MULTILINE)
    m = row_re.search(text)
    if not m:
        return _emit({'ok': False, 'error': f'task_row_not_found: {args.id}'}, args.json, rc=2)
    row = m.group(0)
    cols = [c.strip() for c in row.strip().strip('|').split('|')]
    if len(cols) < 12:
        return _emit({'ok': False, 'error': 'malformed_row'}, args.json, rc=2)
    finished_at = args.finished_at or _now()
    if args.status == 'done':
        cols[6] = 'true'
        if cols[7] in ('—', '', '-'):
            cols[7] = finished_at
        cols[8] = finished_at
        cols[9] = _duration(cols[7], finished_at) if cols[7] != '—' else '—'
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
    p.write_text(new_text, encoding='utf-8')
    return _emit({'ok': True, 'id': args.id, 'status': args.status, 'finished_at': finished_at}, args.json)


def cmd_task_integrity_check(args):
    p = _task_file(args)
    if not p.exists():
        return _emit({'ok': False, 'error': 'task_file_not_found'}, args.json, rc=3)
    text = p.read_text(encoding='utf-8')
    missing = [t for t in ('## 会话日志', '## 规划节点', '## 任务表', '## 规划 vs 实际') if t not in text]
    done = text.count('| true |')
    return _emit({'ok': not missing, 'missing_sections': missing, 'task_rows_done': done}, args.json,
                 rc=0 if not missing else 1)


# ---------------------------------------------------------------------------
# manifest
# ---------------------------------------------------------------------------

def cmd_manifest(args):
    root = _repo_root()
    raw = Path(args.raw or RAW_UIUE)
    if not raw.is_dir():
        return _emit({'ok': False, 'error': f'raw_root_not_found: {raw}'}, args.json, rc=2)
    entries = []
    for p in sorted(raw.rglob('*')):
        if p.is_file():
            rel = p.relative_to(raw).as_posix()
            cat = 'positions' if '位置信息' in rel else ('flows' if '逻辑关系' in rel
                 else ('images' if rel.startswith('img/') else ('ui_links' if 'UI链接信息' in rel else 'other')))
            entries.append({
                'path': rel, 'sha256': _sha256_file(p), 'size': p.stat().st_size, 'cat': cat,
            })
    out = Path(args.out or (root / EXTRACTED / 'manifest.json'))
    _dump_json({'generated_at': _now(), 'raw_root': str(raw), 'entry_count': len(entries),
                'entries': entries}, out)
    return _emit({'ok': True, 'manifest': str(out), 'entry_count': len(entries)}, args.json)


# ---------------------------------------------------------------------------
# resume（增量判定）
# ---------------------------------------------------------------------------

def cmd_resume(args):
    root = _repo_root()
    manifest = _load_json(root / EXTRACTED / 'manifest.json')
    state = _load_json(root / STATE_FILE)
    if not manifest.get('entries'):
        return _emit({'ok': False, 'error': 'manifest_missing'}, args.json, rc=2)
    prev_entries = {e['path']: e['sha256'] for e in state.get('manifest', [])}
    cur_entries = {e['path']: e['sha256'] for e in manifest['entries']}
    changed = [p for p in cur_entries if prev_entries.get(p) != cur_entries[p]]
    has_prev = bool(prev_entries)
    mode = 'FULL' if (not has_prev or changed) else 'INCREMENTAL'
    source_map = _load_json(root / EXTRACTED / 'source-map.json')
    impacted = set()
    if mode == 'FULL':
        impacted = set(source_map.get('interfaces', {}).keys())
    else:
        # 把变更的源文件反查映射到受影响界面
        for page, meta in (source_map.get('interfaces') or {}).items():
            for sec in meta.get('positions_sections', []):
                if any(('位置信息' in c and (f'§{sec}' in c or True)) for c in changed):
                    impacted.add(page)
            for flow in meta.get('flows', []):
                if any(c.endswith(flow) for c in changed):
                    impacted.add(page)
        if not impacted:
            impacted = set(source_map.get('interfaces', {}).keys())
    return _emit({'mode': mode, 'changed_count': len(changed), 'impacted_interfaces': sorted(impacted),
                  'impacted_count': len(impacted)}, args.json)


# ---------------------------------------------------------------------------
# source-map（界面↔源映射）
# ---------------------------------------------------------------------------

def cmd_source_map(args):
    root = _repo_root()
    cfg = Path(args.config or CONFIG_MAP)
    if args.gen:
        cfg.parent.mkdir(parents=True, exist_ok=True)
        try:
            import yaml
        except ImportError:
            return _emit({'ok': False, 'error': 'pyyaml_required'}, args.json, rc=2)
        cfg.write_text(yaml.safe_dump(DEFAULT_SOURCE_MAP, allow_unicode=True, sort_keys=False),
                       encoding='utf-8')
    data = _load_yaml(cfg) if cfg.exists() else DEFAULT_SOURCE_MAP
    interfaces = data.get('interfaces', {})
    if not interfaces:
        return _emit({'ok': False, 'error': 'empty_source_map'}, args.json, rc=1)
    # 校验：interface 名 + 必填字段
    errors = []
    for pid, meta in interfaces.items():
        if not re.fullmatch(r'[A-Z][A-Z0-9_]*', pid):
            errors.append(f'bad_interface_id: {pid}')
        for f in ('title', 'group'):
            if f not in meta:
                errors.append(f'missing_field:{pid}.{f}')
        if meta.get('group') not in GROUPS:
            errors.append(f'bad_group:{pid} -> {meta.get("group")}')
        for flow in meta.get('flows', []):
            if flow not in FLOW_SLUGS:
                errors.append(f'unknown_flow:{pid} -> {flow}')
        for sec in meta.get('positions_sections', []):
            if not isinstance(sec, int) or not (1 <= sec <= 20):
                errors.append(f'bad_section:{pid} -> {sec}')
    ok = not errors
    if ok:
        _dump_json({'version': data.get('version', 1), 'screen': data.get('screen', '1024x600'),
                    'interfaces': interfaces, 'group_order': GROUPS},
                   root / EXTRACTED / 'source-map.json')
    return _emit({'ok': ok, 'interface_count': len(interfaces), 'errors': errors,
                  'config': str(cfg)}, args.json, rc=0 if ok else 1)


# ---------------------------------------------------------------------------
# split-positions（坐标表按界面切分，零臆造）
# ---------------------------------------------------------------------------

def _parse_position_sections(doc_text: str) -> dict:
    """按 `## N. 标题` 切分位置信息文档 → {sec_num: {'title':..., 'body':...}}。"""
    out = {}
    cur = None
    for line in doc_text.splitlines():
        m = re.match(r'^## (\d{1,2})[.．、]\s*(.*)$', line)
        if m:
            cur = int(m.group(1))
            out[cur] = {'title': m.group(2).strip(), 'lines': [line]}
        elif cur is not None and line.strip():
            out[cur]['lines'].append(line)
    return out


def cmd_split_positions(args):
    root = _repo_root()
    src = Path(args.source or (root / POSITIONS_SRC))
    if not src.exists():
        return _emit({'ok': False, 'error': f'positions_source_missing: {src}'}, args.json, rc=2)
    source_map = _load_json(root / EXTRACTED / 'source-map.json')
    interfaces = source_map.get('interfaces', {})
    sections = _parse_position_sections(src.read_text(encoding='utf-8'))
    out_dir = root / EXTRACTED / 'positions'
    out_dir.mkdir(parents=True, exist_ok=True)
    produced = []
    missing_secs = []
    for pid, meta in interfaces.items():
        secs = meta.get('positions_sections', [])
        if not secs:
            continue
        head = [f'# {meta.get("title")} — 坐标切片',
                '',
                '> 屏幕 1024×600，左上角为原点。以下坐标均为屏幕绝对坐标（来源：位置信息原表 §切片，逐字透传，AI 禁止改写）。',
                '',
                '> 来源：`位置信息/UE_23_IMG_LVGL_POSITIONS.md`',
                '']
        body = []
        for sec in secs:
            if sec in sections:
                body.extend(sections[sec]['lines'])
                body.append('')
            else:
                missing_secs.append(f'{pid}:§{sec}')
        out = out_dir / f'{pid}.md'
        out.write_text('\n'.join(head + body), encoding='utf-8')
        produced.append(pid)
    ok = not missing_secs
    return _emit({'ok': ok, 'produced': produced, 'slice_count': len(produced),
                  'missing_sections': missing_secs}, args.json, rc=0 if ok else 1)


# ---------------------------------------------------------------------------
# extract-flows（逻辑关系状态机 → YAML）
# ---------------------------------------------------------------------------

def _table_to_rows(md_text: str):
    """提取所有 markdown 表格 → [{'header':[...], 'rows':[[...]]}]。"""
    tables = []
    rows = []
    header = None
    for line in md_text.splitlines():
        if line.strip().startswith('|'):
            cells = [c.strip() for c in line.strip().strip('|').split('|')]
            if all(re.fullmatch(r':?-{2,}:?', c) for c in cells if c):
                continue
            if header is None:
                header = cells
            else:
                rows.append(cells)
        else:
            if header is not None:
                tables.append({'header': header, 'rows': rows})
            header = None
            rows = []
    if header is not None:
        tables.append({'header': header, 'rows': rows})
    return tables


def _extract_nodes(md_text: str) -> list:
    nodes = []
    seen = set()
    for t in _table_to_rows(md_text):
        hdr = [h.lower() for h in t['header']]
        if any('节点名称' in h or ('节点' in h and 'id' in h) for h in hdr) or \
           any('状态' in h for h in hdr) and any('名称' in h for h in hdr):
            name_idx = next((i for i, h in enumerate(hdr) if '名称' in h), None)
            id_idx = next((i for i, h in enumerate(hdr) if h in ('id', '编号')), None)
            for r in t['rows']:
                name = r[name_idx] if name_idx is not None and name_idx < len(r) else (r[1] if len(r) > 1 else '')
                if not name or name in seen:
                    continue
                seen.add(name)
                nodes.append({'id': r[id_idx] if id_idx is not None and id_idx < len(r) else name, 'name': name})
    return nodes


def _extract_edges_from_table(md_text: str) -> list:
    edges = []
    for t in _table_to_rows(md_text):
        hdr = [h.lower() for h in t['header']]
        has_from = any(h in ('from', '来源', '当前状态') for h in hdr)
        has_to = any(h in ('to', '去向', '目标', '跳转到') for h in hdr)
        has_event = any(h in ('event', '事件', '触发', '动作') for h in hdr)
        if not (has_from and has_to):
            continue
        f_idx = next((i for i, h in enumerate(hdr) if h in ('from', '来源', '当前状态')), 0)
        t_idx = next((i for i, h in enumerate(hdr) if h in ('to', '去向', '目标', '跳转到')), 1)
        e_idx = next((i for i, h in enumerate(hdr) if h in ('event', '事件', '触发', '动作')), None)
        n_idx = next((i for i, h in enumerate(hdr) if h in ('备注', 'note', '说明')), None)
        for r in t['rows']:
            if len(r) <= max(f_idx, t_idx):
                continue
            f, to = r[f_idx], r[t_idx]
            if not f or not to:
                continue
            edges.append({
                'from': f, 'event': r[e_idx] if e_idx is not None and e_idx < len(r) else '',
                'to': to,
                'note': r[n_idx] if n_idx is not None and n_idx < len(r) else '',
            })
    return edges


def _extract_edges_from_arrows(md_text: str) -> list:
    """fallback：从 `X ── event ──► Y` / 【X】→【Y】 文字流提取边。"""
    edges = []
    for line in md_text.splitlines():
        for m in re.finditer(r'([^──►\s][^──]*?)──\s*([^─]*?)\s*──►\s*([^│\n]+?)(?=\s*──|$)', line):
            f, ev, to = m.group(1).strip('[]【】 '), m.group(2).strip(), m.group(3).strip('[]【】 ')
            if f and to:
                edges.append({'from': f, 'event': ev or '触发', 'to': to, 'note': ''})
        for m in re.finditer(r'【([^】]+)】\s*─+\s*([^─→►]*?)\s*→\s*【([^】]+)】', line):
            edges.append({'from': m.group(1), 'event': m.group(2).strip() or '触发',
                          'to': m.group(3), 'note': ''})
    return edges


def cmd_extract_flows(args):
    root = _repo_root()
    flow_dir = Path(args.flow_dir or (root / FLOW_DIR))
    if not flow_dir.is_dir():
        return _emit({'ok': False, 'error': f'flow_dir_not_found: {flow_dir}'}, args.json, rc=2)
    out_dir = root / EXTRACTED / 'flows'
    out_dir.mkdir(parents=True, exist_ok=True)
    produced = []
    for f in sorted(flow_dir.glob('*.md')):
        slug = FLOW_SLUGS.get(f.name)
        if not slug:
            continue
        text = f.read_text(encoding='utf-8')
        title_m = re.match(r'^#\s*(.+)$', text, re.MULTILINE)
        nodes = _extract_nodes(text)
        edges = _extract_edges_from_table(text)
        if not edges:
            edges = _extract_edges_from_arrows(text)
        yml = {
            'page': title_m.group(1).strip() if title_m else f.name,
            'source_file': f.name,
            'source_sha256': _sha256_file(f),
            'nodes': nodes,
            'edges': edges,
            'edge_count': len(edges),
        }
        try:
            import yaml
        except ImportError:
            return _emit({'ok': False, 'error': 'pyyaml_required'}, args.json, rc=2)
        out = out_dir / f'{slug}.yaml'
        out.write_text(yaml.safe_dump(yml, allow_unicode=True, sort_keys=False), encoding='utf-8')
        produced.append({'slug': slug, 'source': f.name, 'edges': len(edges), 'nodes': len(nodes)})
    return _emit({'ok': True, 'produced': produced, 'flow_count': len(produced)}, args.json)


# ---------------------------------------------------------------------------
# index-images（img/** 登记）
# ---------------------------------------------------------------------------

def cmd_index_images(args):
    root = _repo_root()
    img_root = Path(args.img_root or (root / IMG_ROOT))
    if not img_root.is_dir():
        return _emit({'ok': False, 'error': f'img_root_not_found: {img_root}'}, args.json, rc=2)
    images = []
    for p in sorted(img_root.rglob('*')):
        if p.is_file() and p.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'):
            rel = p.relative_to(img_root).as_posix()
            domain = rel.rsplit('/', 1)[0] if '/' in rel else '(root)'
            images.append({'file': rel, 'domain': domain, 'size': p.stat().st_size})
    _dump_json({'generated_at': _now(), 'image_count': len(images), 'images': images},
               root / EXTRACTED / 'image-index.json')
    domains = {}
    for im in images:
        domains.setdefault(im['domain'], []).append(im['file'])
    return _emit({'ok': True, 'image_count': len(images), 'domain_count': len(domains),
                  'domains': list(domains)}, args.json)


# ---------------------------------------------------------------------------
# gap-check（4 源齐备门控，LLM 前置闸门）
# ---------------------------------------------------------------------------

def cmd_gap_check(args):
    root = _repo_root()
    source_map = _load_json(root / EXTRACTED / 'source-map.json')
    interfaces = source_map.get('interfaces', {})
    image_index = _load_json(root / EXTRACTED / 'image-index.json')
    image_files = {im['file'] for im in image_index.get('images', [])}
    domains = {im['domain'] for im in image_index.get('images', [])}
    gaps = []
    for pid, meta in interfaces.items():
        secs = meta.get('positions_sections', [])
        flows = meta.get('flows', [])
        doms = meta.get('image_domains', [])
        items = []
        if not secs:
            items.append(('blocking', '缺坐标源', '无 positions_sections，界面元素坐标缺失'))
        elif meta.get('partial_positions'):
            items.append(('advisory', '坐标部分覆盖', meta.get('note', '')))
        if not flows and not meta.get('no_flow_required'):
            items.append(('blocking', '缺流程源', '无逻辑关系源，跳转/操作/显示条件缺失'))
        if doms:
            missing = [d for d in doms if d not in domains and not any(f.startswith(d + '/') for f in image_files)]
            if missing:
                items.append(('advisory', '缺图片域', f"image_domains 未在 img/ 找到: {', '.join(missing)}"))
        if meta.get('deprecated'):
            # 已废弃界面不参与 spawn/生成，其任何缺口降级为 info（不阻塞）
            items = [('info', name, desc) if sev == 'blocking' else (sev, name, desc)
                     for sev, name, desc in items]
            items.append(('info', '已废弃', meta.get('note', '')))
        if items:
            gaps.append({'interface': pid, 'title': meta.get('title', ''), 'items': items})
        else:
            gaps.append({'interface': pid, 'title': meta.get('title', ''), 'items': []})
    blocking = [g for g in gaps if any(it[0] == 'blocking' for it in g['items'])]
    lines = ['# UIUE gap-report',
             '',
             f'> 生成时间：{_now()}。坐标/流程/素材 4 源齐备门控：blocking 缺源界面禁止 spawn worker（AI 不得补全臆造）。',
             '']
    for g in gaps:
        if not g['items']:
            continue
        lines.append(f"## {g['interface']} — {g['title']}")
        for sev, name, desc in g['items']:
            lines.append(f"- [{sev}] {name}：{desc}")
        lines.append('')
    if blocking:
        lines.append('## BLOCKING 汇总（必须先处理才能进入 worker 派发）')
        for g in blocking:
            lines.append(f"- `{g['interface']}` — " + '；'.join(d for _, _, d in g['items'] if True))
        lines.append('')
    out = root / EXTRACTED / 'gap-report.md'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text('\n'.join(lines), encoding='utf-8')
    return _emit({'ok': not blocking, 'gap_count': len([g for g in gaps if g['items']]),
                  'blocking_count': len(blocking), 'blocking_interfaces': [g['interface'] for g in blocking]},
                 args.json, rc=0 if not blocking else 1)


# ---------------------------------------------------------------------------
# gen-briefs（Part B 旧轨）已退役：2026-09-15 审计整改——其向 brief JSON 写入的
# templates/md/uiue-ue.md.tpl 为旧 7 段聚合链模板（references/uiue-ue-template.md 声明
# 非现役），且现役主链路 A7 不经 gen-briefs。子命令与 task 注册一并移除。
# ---------------------------------------------------------------------------

def _load_gap_items(root: Path) -> dict:
    """解析 gap-report.md → {interface: [(sev, name, desc), ...]}。"""
    gap_p = root / EXTRACTED / 'gap-report.md'
    if not gap_p.exists():
        return {}
    out = {}
    text = gap_p.read_text(encoding='utf-8')
    for sec_m in re.finditer(r'^## (\S+)\s*—\s*(.+)$', text, re.MULTILINE):
        pid = sec_m.group(1)
        end = text.find('\n## ', sec_m.end())
        body = text[sec_m.end(): end if end != -1 else len(text)]
        items = []
        for l in body.splitlines():
            m = re.match(r'- \[(\w+)\] ([^：]+)：(.*)', l)
            if m:
                items.append((m.group(1), m.group(2), m.group(3)))
        if items:
            out[pid] = items
    return out


def cmd_gen_briefs(args):
    raise SystemExit('gen-briefs 已退役（Part B 旧轨；见 2026-09-15 审计整改）：'
                     '现役逐屏 UE 由 A7 主链路直接产出，模板权威 references/uiue-ue-template.md')


# ---------------------------------------------------------------------------
# finalize（partial 转正 + README 机械渲染）
# ---------------------------------------------------------------------------

def _render_ascii_flow(edges: list) -> str:
    """对链式流程渲染 ASCII 微图；分支/环状流程降级为逐行边表。"""
    if not edges:
        return ''
    froms = {e['from'] for e in edges}
    tos = {e['to'] for e in edges}
    # 链判定：每个节点出度≤1 且无环
    out_deg = {}
    for e in edges:
        out_deg[e['from']] = out_deg.get(e['from'], 0) + 1
    is_chain = all(d <= 1 for d in out_deg.values()) and len(froms.intersection(tos)) == 0
    if not is_chain:
        return ''
    by_from = {e['from']: e for e in edges}
    start = next((n for n in froms if n not in tos), froms.pop() if froms else None)
    if not start:
        return ''
    lines = ['```', start]
    cur = start
    seen = set()
    while cur in by_from and cur not in seen:
        seen.add(cur)
        e = by_from[cur]
        ev = e['event'] or '触发'
        lines.append(f'   │ {ev}')
        lines.append('   ▼')
        cur = e['to']
        lines.append(cur)
    lines.append('```')
    return '\n'.join(lines)


def _render_readme(source_map: dict, flows_map: dict, gap_items: list, existing_todo: list) -> str:
    interfaces = source_map.get('interfaces', {})
    groups = source_map.get('group_order', GROUPS)
    out = ['# 示例 仪表 UE 文档',
           '',
           '> 屏幕 1024×600，左上角为原点，X 向右、Y 向下。各篇中的坐标均为屏幕绝对坐标。',
           '',
           '按**界面**组织，一个界面一篇。每篇包含：界面分区 → 可见元素（含位置尺寸）→ 显示条件 → 用户操作 → 界面形态 → 界面跳转。',
           '',
           '---', '', '## 界面清单', '']
    for g in groups:
        members = [p for p, m in interfaces.items() if m.get('group') == g]
        if not members:
            continue
        out.append(f'### {g}')
        out.append('')
        out.append('| 文档 | 界面 | 说明 |')
        out.append('|---|---|---|')
        for p in members:
            m = interfaces[p]
            note = m.get('note', '')
            if m.get('deprecated'):
                note = '⚠ 已废弃，' + (note.lstrip('已废弃，') or '')
            out.append(f'| [{p}.md]({p}.md) | {m.get("title")} | {note} |')
        out.append('')
    # 跳转关系（机械渲染：全局边表 + 链式流程微图）
    out += ['---', '', '## 界面跳转关系', '']
    all_edges = []
    for slug, fl in sorted(flows_map.items()):
        for e in fl.get('edges', []):
            all_edges.append({'from': e['from'], 'event': e.get('event', ''),
                              'to': e['to'], 'flow': fl.get('source_file', slug)})
    seen = set()
    uniq = []
    for e in all_edges:
        k = (e['from'], e['event'], e['to'])
        if k in seen:
            continue
        seen.add(k)
        uniq.append(e)
    if uniq:
        out += ['### 跳转边表（与各篇「界面跳转」章节同源）', '',
                '| 来源界面 | 触发 | 目标界面 | 来源流程 |', '|---|---|---|---|']
        for e in uniq:
            out.append(f'| {e["from"]} | {e.get("event") or "—"} | {e["to"]} | {e["flow"]} |')
        out.append('')
    for slug, fl in sorted(flows_map.items()):
        art = _render_ascii_flow(fl.get('edges', []))
        if art:
            out += [f'### {fl.get("page", slug)}', '', art, '']
    # 待确认
    todo = list(existing_todo)
    for g in gap_items:
        if g.get('items'):
            todo.append({'from': 'gap-check', 'text': f"{g['interface']} — " +
                         '；'.join(desc for _, _, desc in g['items'])})
    if todo:
        out += ['---', '', '## 待确认事项', '', '| 编号 | 来源 | 问题 |', '|---|---|---|']
        for i, t in enumerate(todo, 1):
            src = t.get('from', 'gap-check')
            out.append(f'| {i} | {src} | {t.get("text", "")} |')
        out.append('')
    out += ['---', '', '## 说明', '',
            '- 本目录只描述用户可感知的界面内容，不包含代码实现、通信协议、芯片与总线等信息。',
            '- 本 README 由 `uiue_parse.py finalize` 机械生成：界面清单来自 source-map，跳转关系来自 flows.yaml，待确认来自 gap-report。',
            '']
    return '\n'.join(out)


def cmd_finalize(args):
    root = _repo_root()
    partial_dir = root / EXTRACTED / 'partial'
    parsed_dir = root / PARSED_UE
    parsed_dir.mkdir(parents=True, exist_ok=True)
    source_map = _load_json(root / EXTRACTED / 'source-map.json')
    interfaces = source_map.get('interfaces', {})
    flows_map = {}
    for f in sorted((root / EXTRACTED / 'flows').glob('*.yaml')):
        flows_map[f.stem] = _load_yaml(f)
    promoted = []
    for p in sorted(partial_dir.glob('*.md')):
        shutil.copy2(p, parsed_dir / p.name)
        promoted.append(p.name)
    # 收集既有 README 待确认 + gap-report
    existing_todo = []
    readme_p = parsed_dir / 'README.md'
    if readme_p.exists():
        text = readme_p.read_text(encoding='utf-8')
        m = re.search(r'## 待确认事项.*?\n((?:\|.*\n)+)', text)
        if m:
            for line in m.group(1).splitlines():
                cells = [c.strip() for c in line.strip().strip('|').split('|')]
                if len(cells) >= 3 and cells[0] != '编号':
                    existing_todo.append({'from': cells[1], 'text': cells[2]})
    gap_items = []
    gap_p = root / EXTRACTED / 'gap-report.md'
    if gap_p.exists():
        text = gap_p.read_text(encoding='utf-8')
        for sec_m in re.finditer(r'^## (\S+)\s*—\s*(.+)$', text, re.MULTILINE):
            pid = sec_m.group(1)
            end = text.find('\n## ', sec_m.end())
            body = text[sec_m.end(): end if end != -1 else len(text)]
            items = [tuple(re.match(r'- \[(\w+)\] ([^：]+)：(.*)', l).groups())
                     for l in body.splitlines() if l.startswith('- [')]
            if items:
                gap_items.append({'interface': pid, 'title': sec_m.group(2), 'items': items})
    readme = _render_readme(source_map, flows_map, gap_items, existing_todo)
    (parsed_dir / 'README.md').write_text(readme, encoding='utf-8')
    return _emit({'ok': True, 'promoted': promoted, 'readme': str(parsed_dir / 'README.md'),
                  'interface_count': len(interfaces)}, args.json)


# ---------------------------------------------------------------------------
# verify（一致性门）
# ---------------------------------------------------------------------------

# derived_from 五件套（agent 铁律 5）：file_name / source_path / version /
# section / paragraph_id。缺任一即视为格式漂移（V1.1 新增 frontmatter 校验）。
DERIVED_FROM_FIELDS = ('file_name', 'source_path', 'version', 'section',
                       'paragraph_id')


def _check_frontmatter(pid: str, text: str) -> list[str]:
    """V1.1 — frontmatter 格式校验：拦截 derived_from 格式漂移。

    检查：
      1. frontmatter（---...---）是合法 YAML
      2. `_meta.derived_from` 是 dict 列表（非字符串列表/非单行内联）
      3. 每项含五件套字段（file_name/source_path/version/section/paragraph_id）
      4. `_meta` 基础字段（page_id/page_title/group/date）非空

    返回错误列表（空 = 通过）。
    """
    errs: list[str] = []
    fm = re.match(r'^---\n(.*?)\n---\n', text, re.S)
    if not fm:
        return [f'{pid}: 缺 frontmatter 块']
    try:
        import yaml
        data = yaml.safe_load(fm.group(1))
    except Exception as e:
        return [f'{pid}: frontmatter YAML 解析失败（{str(e).splitlines()[0][:60]}）']
    if not isinstance(data, dict) or '_meta' not in data:
        return [f'{pid}: frontmatter 缺 _meta 键']
    meta = data['_meta']
    if not isinstance(meta, dict):
        return [f'{pid}: _meta 不是 dict']
    # 1) 基础字段非空
    for k in ('page_id', 'page_title', 'group', 'date'):
        if not meta.get(k):
            errs.append(f'{pid}: _meta.{k} 为空')
    # 2) derived_from 是 dict 列表
    df = meta.get('derived_from')
    if not isinstance(df, list) or not df:
        errs.append(f'{pid}: _meta.derived_from 缺失或为空')
    elif not all(isinstance(i, dict) for i in df):
        errs.append(f'{pid}: _meta.derived_from 含非 dict 项（应为五件套对象列表，'
                    f'非字符串列表）')
    else:
        # 3) 每项五件套齐全
        for i, item in enumerate(df):
            miss = [k for k in DERIVED_FROM_FIELDS if not item.get(k)]
            if miss:
                errs.append(f'{pid}: derived_from[{i}] 缺字段 {miss} '
                            f'（完整五件套应为 {list(DERIVED_FROM_FIELDS)}）')
    return errs


def cmd_verify(args):
    root = _repo_root()
    parsed_dir = root / PARSED_UE
    partial_dir = root / EXTRACTED / 'partial'
    source_map = _load_json(root / EXTRACTED / 'source-map.json')
    interfaces = source_map.get('interfaces', {})
    gap_items = _load_gap_items(root)
    # 从模板派生章节关键词（`## 一、界面分区` → `界面分区`）
    template = root / TEMPLATE_TPL
    tpl_sections = []
    if template.exists():
        for line in template.read_text(encoding='utf-8').splitlines():
            m = re.match(r'^##\s*[一二三四五六七八九十]+、(.+)$', line)
            if m:
                tpl_sections.append(m.group(1).strip())
    required_sections = tpl_sections or ['界面分区', '可见元素', '显示条件', '用户操作', '界面形态', '界面跳转']
    errors = []
    warnings = []
    checked = []
    skipped = []

    def coord_set(p: Path) -> set:
        if not p.exists():
            return set()
        return set(re.findall(r'\((\d{2,4}),\s*(\d{2,4})\)', p.read_text(encoding='utf-8')))

    # 1) 增量感知的严格校验：仅对本次有 partial（重新生成）的非阻塞界面
    for pid, meta in interfaces.items():
        f = parsed_dir / f'{pid}.md'
        blocked = any(sev == 'blocking' for sev, _, _ in gap_items.get(pid, []))
        fresh = (partial_dir / f'{pid}.md').exists()
        if meta.get('deprecated') or blocked:
            warnings.append(f'{pid}: 已废弃/阻塞，跳过六段校验（保留现有文档）')
            skipped.append(pid)
            continue
        if not fresh:
            if f.exists():
                warnings.append(f'{pid}: 本次未重新生成，仅做坐标反幻觉校验')
            else:
                errors.append(f'{pid}: 未生成 UE 文档')
            continue
        if not f.exists():
            errors.append(f'{pid}: partial 存在但未转正到 parsed')
            continue
        text = f.read_text(encoding='utf-8')
        for sec in required_sections:
            if not re.search(r'^##\s*[一二三四五六七八九十]+、' + re.escape(sec) + r'\s*$',
                             text, re.MULTILINE):
                errors.append(f'{pid}: 缺章节「{sec}」')
        if 'derived_from' not in text and '_meta' not in text[:3000]:
            errors.append(f'{pid}: 缺 derived_from 声明')
        # V1.1 — frontmatter 格式校验（拦截 derived_from 漂移）
        errors.extend(_check_frontmatter(pid, text))
        checked.append(pid)

    # 2) 坐标反幻觉：文档中出现的每个坐标必须存在于对应 positions 切片（零臆造）
    #    阻塞/废弃界面保留旧文档（无新切片），跳过本项
    for f in sorted(parsed_dir.glob('UE_*.md')):
        pid = f.stem
        if pid not in interfaces:
            continue
        meta = interfaces.get(pid, {})
        blocked = any(sev == 'blocking' for sev, _, _ in gap_items.get(pid, []))
        if meta.get('deprecated') or blocked:
            continue
        # V1.1 — frontmatter 格式校验：fresh 文件已在第 1 步校验，这里只兜底
        # 本次未重新生成的历史文档（防止旧版本格式漂移漏检）
        if not (partial_dir / f'{pid}.md').exists():
            text_all = f.read_text(encoding='utf-8')
            errors.extend(_check_frontmatter(pid, text_all))
        slice_p = root / EXTRACTED / 'positions' / f'{pid}.md'
        allowed = coord_set(slice_p)
        for x, y in coord_set(f):
            if (x, y) not in allowed:
                errors.append(f'{pid}: 坐标 ({x},{y}) 不在切片中（疑似臆造）')

    ok = not errors
    verify = {'pass': ok, 'generated_at': _now(), 'strict_checked': len(checked),
              'skipped_interfaces': skipped, 'errors': errors, 'warnings': warnings}
    _dump_json(verify, root / VERIFY_OUT)
    return _emit(verify, args.json, rc=0 if ok else 1)


# ---------------------------------------------------------------------------
# argparse
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description='yxspec uiue-parse 流水线')
    sub = p.add_subparsers(dest='cmd', required=True)

    def add_common(sp, with_mark=True):
        sp.add_argument('--json', action='store_true', help='stdout emit pretty JSON')
        if with_mark:
            sp.add_argument('--mark-done', action='store_true')

    sp = sub.add_parser('gate')
    sp.add_argument('--step', type=int, required=True)
    add_common(sp)
    sp.set_defaults(func=cmd_gate)

    sp = sub.add_parser('task')
    tsp = sp.add_subparsers(dest='task_cmd', required=True)
    t1 = tsp.add_parser('session-open')
    t1.add_argument('--file'); t1.add_argument('--title'); t1.add_argument('--stage')
    t1.add_argument('--command'); t1.add_argument('--code-baseline'); t1.add_argument('--module-scope')
    t1.add_argument('--json', action='store_true'); t1.set_defaults(func=cmd_task_session_open)
    t2 = tsp.add_parser('session-close')
    t2.add_argument('--file'); t2.add_argument('--session-id', required=True); t2.add_argument('--result', default='ok')
    t2.add_argument('--planned'); t2.add_argument('--done'); t2.add_argument('--skipped'); t2.add_argument('--failed')
    t2.add_argument('--notes'); t2.add_argument('--json', action='store_true'); t2.set_defaults(func=cmd_task_session_close)
    t3 = tsp.add_parser('row-add')
    t3.add_argument('--file'); t3.add_argument('--id', required=True); t3.add_argument('--name', required=True)
    t3.add_argument('--type', required=True); t3.add_argument('--module'); t3.add_argument('--action')
    t3.add_argument('--verify'); t3.add_argument('--started-at'); t3.add_argument('--model'); t3.add_argument('--notes')
    t3.add_argument('--json', action='store_true'); t3.set_defaults(func=cmd_task_row_add)
    t4 = tsp.add_parser('row-update')
    t4.add_argument('--file'); t4.add_argument('--id', required=True)
    t4.add_argument('--status', required=True, choices=['done', 'in_progress', 'skipped', 'failed'])
    t4.add_argument('--started-at'); t4.add_argument('--finished-at'); t4.add_argument('--notes')
    t4.add_argument('--json', action='store_true'); t4.set_defaults(func=cmd_task_row_update)
    t5 = tsp.add_parser('integrity-check')
    t5.add_argument('--file'); t5.add_argument('--json', action='store_true')
    t5.set_defaults(func=cmd_task_integrity_check)

    for name, fn, extra in [
        ('manifest', cmd_manifest, [('--raw',), ('--out',)]),
        ('resume', cmd_resume, []),
        ('source-map', cmd_source_map, [('--config',), ('--gen', 'store_true')]),
        ('split-positions', cmd_split_positions, [('--source',)]),
        ('extract-flows', cmd_extract_flows, [('--flow-dir',)]),
        ('index-images', cmd_index_images, [('--img-root',)]),
        ('gap-check', cmd_gap_check, []),
        ('finalize', cmd_finalize, []),
        ('verify', cmd_verify, []),
    ]:
        sp = sub.add_parser(name)
        for opt, *rest in extra:
            sp.add_argument(opt, action=rest[0] if rest else 'store')
        sp.add_argument('--json', action='store_true')
        sp.set_defaults(func=fn)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == '__main__':
    sys.exit(main())
