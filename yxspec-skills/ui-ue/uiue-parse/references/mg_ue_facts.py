# -*- coding: utf-8 -*-
"""
mg_ue_facts — uiue-parse 收尾：从大屏语料聚合生成 UE_*.md 界面事实源

定位：/uiue-parse 的 A7 finalize 步骤（UE 界面事实源唯一生产方）。
init (ACQ.4) 不再生成 UE_*.md；本脚本是唯一写 `project/inputs/parsed_ui_ue/UE_*.md` 的确定性工具。

背景：swe-analysis (SWE.1 V2.12) 的 inject-ue 需要 `project/inputs/parsed_ui_ue/UE_*.md`
（UE_MAIN/UE_POWER_ON/OFF/PASSWORD/UE_CHARG/UE_CAST/UE_MENU/UE_MENU_VEHICLE/UE_MENU_CONNECT/
UE_MOTION_ALERT/UE_UPGRADE），作为界面显示类 SWR 的界面事实源（显示条件/用户操作/界面跳转）。

本模块从 uiue-parse Part A 的落盘语料 `project/inputs/parsed/01_原始客户输入/uiue/`（每「大屏」目录
含 mg_finalize 生成的 交互说明.md + mg_organize 生成的 README 大屏组成表）确定性拼接生成每个
UE_*.md（零臆造，内容逐字取自语料）。
纯协议/硬件域（电源/CAN/BLE/WIFI/TPMS/SOC-MCU）不挂 UE，与 pipeline.py inject-ue 的 UE_MAP 对齐。

输出：`project/inputs/parsed_ui_ue/UE_*.md`
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

# uiue root：uiue-parse Part A（mg_organize/mg_finalize）落盘的大屏语料
# （扁平：<大屏>/交互说明.md + <大屏>/README.md），兼容嵌套情形（…/mastergo-提取-按大屏/），
# 由 _find_screens 递归探测
DEFAULT_UIUE_ROOT = 'project/inputs/parsed/01_原始客户输入/uiue'
DEFAULT_UE_OUT = 'project/inputs/parsed_ui_ue'

# 大屏目录名 → 归属的 UE 文件（与 pipeline.py inject-ue UE_MAP 对齐，按界面主题分组）
# 大屏名用前缀匹配（容忍目录名含特殊字符差异）
SCREEN_TO_UE = [
    # (大屏名子串, UE 文件列表)
    ('00首页', ['UE_MAIN.md']),
    ('01开机密码', ['UE_POWER_ON.md', 'UE_PASSWORD.md']),
    ('02关机报警', ['UE_POWER_OFF.md']),
    ('03充电', ['UE_CHARG.md']),
    ('06超速音乐', ['UE_MAIN.md']),
    ('07来车预警', ['UE_MOTION_ALERT.md']),
    ('08一级菜单', ['UE_MENU.md']),
    ('09行车信息', ['UE_MAIN.md']),
    ('10导航', ['UE_CAST.md']),
    ('11音乐', ['UE_MENU.md']),
    ('12一级菜单-蓝牙通话', ['UE_MENU.md']),
    ('13设置', ['UE_MENU_VEHICLE.md', 'UE_MENU_CONNECT.md']),
    ('14来电弹窗', ['UE_MENU.md']),
    ('15档位', ['UE_MAIN.md']),
    ('16升级', ['UE_UPGRADE.md']),
]

# 全部 UE 文件（生成顺序即输出顺序）
ALL_UE = ['UE_MAIN.md', 'UE_POWER_ON.md', 'UE_POWER_OFF.md', 'UE_PASSWORD.md',
          'UE_CHARG.md', 'UE_CAST.md', 'UE_MENU.md', 'UE_MENU_VEHICLE.md',
          'UE_MENU_CONNECT.md', 'UE_MOTION_ALERT.md', 'UE_UPGRADE.md']


def _find_screens(uiue_root: Path):
    """扫描 uiue root 下含 交互说明.md 的大屏目录，返回 (dir_name, 交互说明路径, 单屏数)。

    兼容两种布局：
    - 扁平：uiue/00首页/交互说明.md
    - 嵌套：uiue/mastergo-提取-按大屏/00首页/交互说明.md
    """
    screens = []
    if not uiue_root.is_dir():
        return screens
    candidates = []
    for d in uiue_root.iterdir():
        if not d.is_dir():
            continue
        if (d / '交互说明.md').is_file():
            candidates.append(d)          # 扁平：d 本身是大屏
        else:
            candidates.extend(x for x in d.iterdir()
                              if x.is_dir() and (x / '交互说明.md').is_file())  # 嵌套
    seen = set()
    for d in sorted(candidates, key=lambda p: p.name):
        key = str(d)
        if key in seen:
            continue
        seen.add(key)
        jh = d / '交互说明.md'
        sub_screens = [x for x in d.iterdir() if x.is_dir() and x.name not in ('图标',)]
        screens.append({'name': d.name, 'interact': jh, 'sub_count': len(sub_screens)})
    return screens


def _map_screen(screen_name: str):
    """按前缀匹配大屏 → UE 文件列表。"""
    for pat, ues in SCREEN_TO_UE:
        if screen_name.startswith(pat) or pat in screen_name:
            return ues
    return None


def _build_ue(ue_file: str, uiue_root: Path, screens, summary):
    """拼接单个 UE_*.md：头部 + 大屏组成 + 各归属大屏的交互说明正文。"""
    src_screens = []
    for s in screens:
        ues = _map_screen(s['name'])
        if ues and ue_file in ues:
            src_screens.append(s)
    if not src_screens:
        return None  # 该 UE 无来源大屏（框架兜底不生成）

    lines = []
    lines.append(f'# {ue_file.replace(".md", "")} — 界面事实源')
    lines.append('')
    lines.append('> 用途：swe-analysis 界面显示类 SWR 的界面事实源（显示条件/用户操作/界面跳转）。')
    lines.append('> 内容逐字取自 MasterGo 提取产物的「交互说明」，零臆造；纯协议/配置字使能位 FUN 不强制引用本文件。')
    src_names = ' / '.join(s['name'] for s in src_screens)
    lines.append(f'> 来源大屏：{src_names}')
    lines.append('')
    # 大屏组成（来自各交互说明「大屏组成」表）
    lines.append('## 大屏组成')
    lines.append('')
    lines.append('| 大屏 | 单屏数 | 交互说明 |')
    lines.append('| --- | --- | --- |')
    for s in src_screens:
        for row in summary:
            if row.get('name') == s['name']:
                lines.append(f"| {s['name']} | {row.get('single_screens', s['sub_count'])} | 见下 |")
                break
        else:
            lines.append(f"| {s['name']} | {s['sub_count']} | 见下 |")
    lines.append('')
    # 各归属大屏的交互说明正文
    for s in src_screens:
        body = s['interact'].read_text(encoding='utf-8')
        # 去掉原文件首行标题（保留正文）
        text = re.sub(r'^#\s+.*\n', '', body, count=1).strip()
        lines.append(f'## {s["name"]} · 交互说明')
        lines.append('')
        lines.append(text)
        lines.append('')
    return '\n'.join(lines) + '\n'


def run_gen_ue(uiue_root=None, ue_out=None, json_out=None, emit_json=False):
    uiue_root = Path(uiue_root or DEFAULT_UIUE_ROOT)
    ue_out = Path(ue_out or DEFAULT_UE_OUT)
    screens = _find_screens(uiue_root)
    generated = {}
    for ue in ALL_UE:
        content = _build_ue(ue, uiue_root, screens, _read_summary(uiue_root))
        if content is None:
            continue
        ue_out.mkdir(parents=True, exist_ok=True)
        (ue_out / ue).write_text(content, encoding='utf-8')
        generated[ue] = len(content.splitlines())
    result = {
        'ok': True,
        'uiue_root': str(uiue_root),
        'ue_out': str(ue_out),
        'screens_found': [s['name'] for s in screens],
        'ue_generated': list(generated),
        'ue_line_counts': generated,
        'skipped_ue': [u for u in ALL_UE if u not in generated],
    }
    if json_out:
        Path(json_out).parent.mkdir(parents=True, exist_ok=True)
        Path(json_out).write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding='utf-8')
    return _emit(result, emit_json)


def _read_summary(uiue_root: Path):
    """读取 mastergo README.md 大屏组成表（大屏名 → 单屏数）。失败返回 []。"""
    summary = []
    readme = uiue_root / 'README.md'
    if not readme.is_file():
        return summary
    text = readme.read_text(encoding='utf-8')
    # 表格行: | 00首页 | 7 | 5 条 | 2 |
    for m in re.finditer(r'^\|\s*(\S+?)\s*\|\s*(\d+)\s*\|\s*', text, re.MULTILINE):
        summary.append({'name': m.group(1), 'single_screens': int(m.group(2))})
    return summary


def _emit(data, json_mode):
    if json_mode:
        print(json.dumps(data, ensure_ascii=False, indent=1))
        return 0
    print(f"UE 生成完成：{len(data['ue_generated'])} 个文件 → {data['ue_out']}")
    for ue, lines in data['ue_line_counts'].items():
        print(f"  {ue}: {lines} 行")
    return 0


if __name__ == '__main__':
    import argparse
    ap = argparse.ArgumentParser(description='生成 UE_*.md 界面事实源')
    ap.add_argument('--uiue-root', default=DEFAULT_UIUE_ROOT)
    ap.add_argument('--ue-out', default=DEFAULT_UE_OUT)
    ap.add_argument('--json-out', default=None)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    raise SystemExit(run_gen_ue(a.uiue_root, a.ue_out, a.json_out, a.json))
