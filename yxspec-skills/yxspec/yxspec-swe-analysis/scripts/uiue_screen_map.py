#!/usr/bin/env python3
"""uiue_screen_map.py — 屏域映射（功能域名 → UIUE 屏目录）解析**单源**。

背景（V2.15）：映射的键是**项目的功能域名**（PRD §3.2.x 标题），属项目数据；
而 `uiue_screen_map.json` 位于框架 submodule 内，换项目必然全部失配——
实测某项目 17 个屏目录全部 unmapped、UI/UE 0 挂载，界面显示类 FUN 会在
verify V36 硬 fail，且要等 16 个 Worker 全跑完才暴露。

解析顺序：
  1. 项目覆盖 ``project/config/uiue-screen-map.json``（存在即优先）
  2. 框架默认 ``<历史安装位>/scripts/uiue_screen_map.json``（示例 / 向后兼容）

消费方（**禁止在各自脚本内再抄副本**）：
  - swe-analysis  pipeline.py    inject-ue
  - swe-coding-do ui_screen_binding.py
"""
from __future__ import annotations

import json
from pathlib import Path

FRAMEWORK_JSON = Path(__file__).resolve().parent / 'uiue_screen_map.json'
PROJECT_JSON = Path('project/config/uiue-screen-map.json')


def resolve_map_path() -> Path:
    """返回实际生效的映射文件路径（项目覆盖优先）。"""
    return PROJECT_JSON if PROJECT_JSON.exists() else FRAMEWORK_JSON


def load_domains() -> tuple[dict[str, list[str]], Path]:
    """读取映射，返回 ``({域名: [屏目录, ...]}, 生效文件路径)``。

    文件缺失 / JSON 损坏 / domains 为空 → 抛 ValueError，由调用方按各自
    的错误输出约定处理（pipeline 走 emit_json，binding 走 print+exit）。
    """
    path = resolve_map_path()
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError) as e:
        raise ValueError(f'{path} 不可读或非法 JSON：{e}') from e
    domains = data.get('domains')
    if not isinstance(domains, dict) or not domains:
        raise ValueError(f'{path} 的 domains 为空或非对象')
    return ({str(k): [str(v) for v in vals] for k, vals in domains.items()}, path)


def entry_hits(entry: str, frame_key: str) -> bool:
    """屏域映射值是否命中单屏键 ``<屏目录>/<单屏名>``（V2.20，单源）。

    两种写法：``<屏目录>`` = 整目录（旧口径，向后兼容）；
    ``<目录 glob>/<单屏 glob>`` = 单屏粒度（fnmatch，如 ``qa_设置/*蓝牙设置*``）。
    消费方：config-inject-ue（文档挂载）、uiue_link（交互事实归域）。
    """
    from fnmatch import fnmatchcase
    d, _, f = frame_key.partition('/')
    if '/' not in entry:
        return fnmatchcase(d, entry)
    ed, _, ef = entry.partition('/')
    return fnmatchcase(d, ed) and fnmatchcase(f, ef)


def frame_domains(screen_map: dict[str, list[str]], frame_key: str) -> list[str]:
    """单屏键命中的全部功能域（按映射文件键序，稳定）。"""
    return [dom for dom, entries in screen_map.items()
            if any(entry_hits(e, frame_key) for e in entries)]


# 音频资源清单注入的目标域（B 方案，V2.12）。键同样是**项目功能域名**，
# 此前硬编码在 pipeline.py 的 AUDIO_MAP 里（值为某项目的「音频策略」），
# 换项目即失配 → audio-index.md 0 注入 → 规则 12d（声音报警类 FUN 必须引用
# 音频清单 + raw 音频文件）无法满足。
DEFAULT_AUDIO_DOMAINS = {"音频策略": ["audio-index.md"]}


def load_audio_domains() -> dict[str, list[str]]:
    """读音频清单注入映射；生效文件未声明 audio_domains 时回退框架默认。"""
    path = resolve_map_path()
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return dict(DEFAULT_AUDIO_DOMAINS)
    ad = data.get('audio_domains')
    if not isinstance(ad, dict) or not ad:
        return dict(DEFAULT_AUDIO_DOMAINS)
    return {str(k): [str(v) for v in vals] for k, vals in ad.items()}
