#!/usr/bin/env python3
"""uiue_display.py — 显示层接入清单解析**单源**（LD-037 包内 vendored）。

项目数据文件：``project/config/uiue-display.json``（schema ``uiue-display/v1``）。

这份清单描述「UIUE 规格 + 已实现显示层 + 冻结对外接口」三件事，是下列消费方的
**同一份真值**（禁止在各自脚本内再抄副本）：

  - swe-analysis    ``pipeline.py`` gate（UIUE/显示层门控）与 ``inject-ue``（规格半注入）
                    以及 ``display_api_closure.py``（V40/V41 接口闭环）
  - swe-coding-plan ``inject_display_contract.py``（契约面注入 params）
  - swe-coding-do   ``check_display_layer.py``（禁改面门禁）

设计口径：
  - 文件缺失 → 各消费方按各自约定**降级**（WARN，不阻断）；本模块统一抛
    ``DisplayManifestMissing``，由调用方决定是 warn 还是 err。
  - 文件存在但 schema 非法 / 结构残缺 → 抛 ``DisplayManifestInvalid``（属硬错，
    上游漂移必须可见，不得静默降级）。
  - 所有路径字段均为 **workspace 相对**；调用方传 ``root`` 得到绝对路径。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

SCHEMA = 'uiue-display/v1'
REL_PATH = 'project/config/uiue-display.json'

# 契约面里随附的路径字段（供 plan/do 注入，避免整份清单进 worker 上下文）
_API_FIELDS = ('api_header', 'ui_header', 'binding_table', 'runtime_geometry')


class DisplayManifestMissing(FileNotFoundError):
    """清单文件不存在 —— 调用方按各自约定降级（WARN 或 err）。"""


class DisplayManifestInvalid(ValueError):
    """清单存在但不可用（JSON 坏 / schema 不符 / 关键段缺失）。"""


def manifest_path(root: str | Path = '.') -> Path:
    return Path(root) / REL_PATH


def is_present(root: str | Path = '.') -> bool:
    return manifest_path(root).is_file()


def load(root: str | Path = '.') -> dict[str, Any]:
    """读取并校验清单，返回原始 dict（另附 ``_path`` 便于报告溯源）。

    Raises:
        DisplayManifestMissing: 文件不存在。
        DisplayManifestInvalid: JSON 非法 / schema 不符 / 关键段缺失。
    """
    path = manifest_path(root)
    if not path.is_file():
        raise DisplayManifestMissing(f'{REL_PATH} 不存在')
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError) as e:
        raise DisplayManifestInvalid(f'{REL_PATH} 不可读或非法 JSON：{e}') from e
    if not isinstance(data, dict):
        raise DisplayManifestInvalid(f'{REL_PATH} 顶层不是对象')
    if data.get('_schema') != SCHEMA:
        raise DisplayManifestInvalid(
            f'{REL_PATH} _schema={data.get("_schema")!r}，期望 {SCHEMA!r}')
    for seg in ('specs', 'display_layer', 'target', 'screen_map', 'screens'):
        if not isinstance(data.get(seg), dict) or not data[seg]:
            raise DisplayManifestInvalid(f'{REL_PATH} 段 {seg!r} 缺失或为空')
    data['_path'] = str(path)
    return data


# ---------------------------------------------------------------------------
# 规格半（SWE.1 输入）
# ---------------------------------------------------------------------------

def spec_docs(m: dict[str, Any]) -> dict[str, str]:
    """UIUE 规格半的文档路径表（去掉 ``_note`` 键）。"""
    return {k: v for k, v in m['specs'].items()
            if not k.startswith('_') and isinstance(v, str)}


def screen_map(m: dict[str, Any]) -> dict[str, list[str]]:
    """功能域名 → 界面名列表（空列表 = 纯协议域，不挂界面事实源）。"""
    return {k: [str(x) for x in v]
            for k, v in m['screen_map'].items() if not k.startswith('_')}


def screens(m: dict[str, Any]) -> dict[str, list[str]]:
    """界面名 → 帧名列表（帧名 = ``<frame>_init.c`` 前缀）。"""
    return {k: [str(x) for x in v]
            for k, v in m['screens'].items() if not k.startswith('_')}


def domains_for(m: dict[str, Any], domain: str) -> list[str]:
    """某功能域挂载的界面名（未登记的域返回空列表，不抛错）。"""
    return screen_map(m).get(domain, [])


def all_screens(m: dict[str, Any]) -> list[str]:
    return sorted(screens(m))


# ---------------------------------------------------------------------------
# 显示层半（SWE.4 禁改面 + 契约面）
# ---------------------------------------------------------------------------

def source_files(m: dict[str, Any]) -> list[str]:
    """显示层自研源文件（禁改面：worker 不得写这些路径）。"""
    return [str(p) for p in m['display_layer'].get('source_files', [])]


def generated_glob(m: dict[str, Any]) -> str:
    """设计器导出副本的 glob（禁改面：只能经生成器再生，不得手改）。"""
    return str(m['display_layer'].get('generated_files', {}).get('glob', ''))


def frozen_paths(m: dict[str, Any]) -> list[str]:
    """交付包内的**禁改路径**清单（自研源文件 + 设计器导出目录 + 冻结头）。"""
    out: list[str] = list(source_files(m))
    gen = generated_glob(m)
    if gen:
        # 把 glob 收敛成目录前缀：a/b/*_init.c → a/b
        out.append(str(Path(gen).parent))
    for key in ('api_header', 'ui_header', 'binding_table'):
        p = m['display_layer'].get(key)
        if p:
            out.append(str(p))
    return sorted(set(out))


def frozen_prefixes(m: dict[str, Any]) -> list[str]:
    """禁改路径前缀（**workspace 相对**）——交付包源 + 真机落地位置两处都算。

    交付期显示层在 ``project/uiue-display/lvsim/beken_generated``；落地后同一批文件
    出现在 ``<target.submodule>/<target.module_dir>``。两处都必须禁改，否则"改了交付包
    不改真机"与"改了真机不回交付包"都会漏。
    """
    pre = set(frozen_paths(m))
    t = m.get('target', {}) or {}
    sub = str(t.get('submodule', '')).strip('/')
    mdir = str(t.get('module_dir', '')).strip('/')
    if mdir:
        pre.add(f'{sub}/{mdir}' if sub else mdir)
    for key in ('api_install', 'pages_install'):
        v = t.get(key)
        if v:
            pre.add(str(v).strip('/'))
    for v in (t.get('framework_headers') or []):
        pre.add(str(v).strip('/'))
    return sorted(p for p in pre if p)


def match_frozen(m: dict[str, Any], candidate: str) -> str | None:
    """候选路径是否命中禁改面；命中返回命中的前缀，否则 ``None``。

    ``candidate`` 可以是 workspace 相对，也可以是 ``target.submodule`` 相对
    （worker 报 changed_files 时两种写法都常见），两种都判。
    """
    t = m.get('target', {}) or {}
    sub = str(t.get('submodule', '')).strip('/')
    cand = str(candidate).replace('\\', '/').strip('/')
    if not cand:
        return None
    variants = {cand}
    if sub and cand.startswith(sub + '/'):
        variants.add(cand[len(sub) + 1:])
    elif sub:
        variants.add(f'{sub}/{cand}')
    for pre in frozen_prefixes(m):
        for c in variants:
            if c == pre or c.startswith(pre.rstrip('/') + '/'):
                return pre
    return None


def display_contract(m: dict[str, Any], root: str | Path = '.') -> dict[str, Any]:
    """编码节点消费的**契约面**摘要（不含完整文件清单，避免灌爆 worker 上下文）。

    形如::

        {"present": true, "manifest": "...",
         "api_header": "<绝对路径>", "ui_header": ...,
         "api_public": [...52], "api_internal_count": 26,
         "counts": {...}, "target": {...},
         "rule": "调用而非实现；显示层文件禁改，改动走 CR"}
    """
    dl = m['display_layer']
    base = Path(root)
    contract: dict[str, Any] = {
        'present': True,
        'manifest': m.get('_path', REL_PATH),
        'rule': ('显示层为已提供基线：中间件只经 msg 状态/队列 ID 驱动，'
                 '或调用 api.h 的 api_public 接口；禁止改写显示层源文件（改动走 CR）'),
        'api_public': [str(x) for x in dl.get('api_public', [])],
        'api_internal_count': len(dl.get('api_internal', [])),
        'counts': dl.get('counts', {}),
        'target': {k: v for k, v in m.get('target', {}).items()
                   if not k.startswith('_')},
    }
    for key in _API_FIELDS:
        p = dl.get(key)
        if p:
            contract[key] = str(base / p)
    return contract


def validate_paths(m: dict[str, Any], root: str | Path = '.') -> list[str]:
    """返回**缺失文件**清单（用于 gate 报错；空列表 = 全在）。"""
    base = Path(root)
    missing: list[str] = []
    for rel in list(spec_docs(m).values()) + source_files(m):
        if not (base / rel).exists():
            missing.append(rel)
    for key in ('api_header', 'ui_header', 'binding_table', 'runtime_geometry', 'assets_dir'):
        p = m['display_layer'].get(key)
        if p and not (base / p).exists():
            missing.append(str(p))
    return sorted(set(missing))
