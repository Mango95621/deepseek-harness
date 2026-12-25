#!/usr/bin/env python3
# vendor of core/scripts/ops/yxspec_naming.py（单源规范本在 core；test_ops_sync 归一化校验一致性）。
# 本 cell 仅 spec-id / ensure-config 子命令消费（gate-check Gate 0 spec_id 兜底）。
# -*- coding: utf-8 -*-
"""yxspec_naming.py — yxspec 产出物命名规则统一工具层（单一事实源）

依据 `yxspec命名规则`：产出物/目录/文件一律小写；产出文件名小写 + 连字符；
脚本小写下划线；模板小写连字符 + .tpl。ASPICE 代号（SYS.1/SWE.2/ACQ.4）与领域
缩写（CLQ/AMB/ASIL）及逻辑 ID（SWR-FUN-0100/MOD-004/UF-*/DEF-*）在「正文/标识符」
中保留大写——本模块只规范「文件名 / 目录名 / 引用路径」。

设计原则（对齐 §2.6）：
  - 跨平台零外部依赖，仅用 Python 标准库。
  - 写入端只生成 canonical 小写路径；读取端优先 canonical，找不到再尝试 legacy
    大写路径并标记 legacy_path_used，便于历史工程平滑迁移。

CLI（便于脚本/命令直接调用，全部输出 JSON）：
  yxspec_naming.py spec-id                     读 spec_id（必要时按默认值生成配置）
  yxspec_naming.py ensure-config               确保 project/config/yxspec.json 存在
  yxspec_naming.py slug <text>                 把任意串转 canonical 小写连字符 slug
  yxspec_naming.py module-slug <MOD-004>       模块 ID -> mod-004
  yxspec_naming.py artifact <kind> [--module M] [--spec S]   构造 canonical 产出路径
  yxspec_naming.py resolve <kind> [--module M] [--spec S] [--root .]
                                               canonical 优先、legacy 兜底地解析实际路径

退出码：0 成功；1 参数错误；2 找不到（resolve 且无 legacy 命中时）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

CONFIG_SCHEMA = 'yxspec-config/v1'
NAMING_VERSION = 'lowercase-paths/v1'
DEFAULT_SPEC_ID = 'spec-pending'   # 中性兜底；真实 spec_id 由项目配置提供
DEFAULT_CONFIG_REL = 'project/config/yxspec.json'

# 模块 ID 形如 MOD-004 / MOD004
_MODULE_RE = re.compile(r'(?i)\bMOD[-_]?(\d{2,4})\b')


# ---------------------------------------------------------------------------
# 仓库根 / 配置
# ---------------------------------------------------------------------------

def find_repo_root(start: str | Path | None = None) -> Path:
    """从 start 向上查找工作区根（含 project/ 或 .gitmodules）。找不到回退 cwd。"""
    cur = Path(start or os.getcwd()).resolve()
    for cand in (cur, *cur.parents):
        if (cand / 'project').is_dir() or (cand / '.gitmodules').is_file():
            return cand
    return cur


def config_path(repo_root: str | Path | None = None) -> Path:
    root = find_repo_root(repo_root)
    return root / DEFAULT_CONFIG_REL


def default_config() -> dict:
    return {
        'schema': CONFIG_SCHEMA,
        'spec_id': DEFAULT_SPEC_ID,
        'naming_version': NAMING_VERSION,
    }


def load_config(repo_root: str | Path | None = None) -> dict:
    """读配置（JSON）；不存在则返回默认（不落盘）。"""
    p = config_path(repo_root)
    if not p.exists():
        return default_config()
    data = json.loads(p.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        return default_config()
    base = default_config()
    base.update({k: v for k, v in data.items() if v})
    return base


def ensure_config(repo_root: str | Path | None = None,
                  spec_id: str | None = None) -> tuple[Path, bool]:
    """确保配置文件存在。返回 (路径, created)。已存在则不覆盖。"""
    p = config_path(repo_root)
    if p.exists():
        return p, False
    cfg = default_config()
    if spec_id:
        cfg['spec_id'] = slug(spec_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + '\n',
                 encoding='utf-8')
    return p, True


def get_spec_id(repo_root: str | Path | None = None) -> str:
    return load_config(repo_root).get('spec_id') or DEFAULT_SPEC_ID


# ---------------------------------------------------------------------------
# slug 化
# ---------------------------------------------------------------------------

def slug(text: str) -> str:
    """canonical 小写连字符 slug：小写、下划线/空白转连字符、去重连字符。

    用于文件名/目录名片段。不改变其中数字与已有连字符语义。
    """
    s = str(text).strip().lower()
    s = re.sub(r'[\s_]+', '-', s)
    s = re.sub(r'-{2,}', '-', s)
    return s.strip('-')


def module_slug(module_id: str) -> str:
    """模块 ID -> 文件名片段：MOD-004/MOD004/mod_004 -> mod-004。

    无法识别时回退通用 slug。
    """
    m = _MODULE_RE.search(str(module_id))
    if m:
        return f'mod-{m.group(1)}'
    return slug(module_id)


def lower_path(path: str) -> str:
    """把一个相对/绝对路径的每个片段做 slug 化（保留 / 分隔与扩展名小写）。

    仅用于「生成路径」规范化，不应用于含逻辑 ID 的正文。
    """
    p = str(path).replace('\\', '/')
    parts = p.split('/')
    out = []
    for seg in parts:
        if seg in ('', '.', '..'):
            out.append(seg)
            continue
        out.append(slug(seg))
    return '/'.join(out)


# ---------------------------------------------------------------------------
# canonical artifact 路径表
# ---------------------------------------------------------------------------

def _spec(spec_id: str | None, repo_root: str | Path | None) -> str:
    return slug(spec_id) if spec_id else get_spec_id(repo_root)


def artifact_path(kind: str, *, module: str | None = None,
                  spec: str | None = None,
                  repo_root: str | Path | None = None) -> str:
    """构造 canonical 小写产出路径（相对工作区根）。

    kind 取值见下表。未知 kind 抛 KeyError。
    """
    s = _spec(spec, repo_root)
    mod = module_slug(module) if module else None

    table = {
        # PRD / SYS
        'prd': f'project/specs/prd/prd-{s}.md',
        'sys-req': f'project/specs/sys/sys-req-{s}.md',
        'sys-arch': f'project/specs/sys/sys-arch-{s}.md',
        # SW-SRS
        'sw-srs': f'project/specs/sw-srs/sw-srs-{s}.md',
        'sw-srs-idmap': f'project/specs/sw-srs/id-map-sw-srs-{s}.json',
        'sw-srs-verify': f'project/specs/sw-srs/verify-sw-srs-{s}.md',
        'sw-srs-tbd': f'project/specs/sw-srs/tbd-sw-srs-{s}.md',
        # SW-ARCH
        'sw-arch': f'project/specs/sw-arch/sw-arch-{s}.md',
        'sw-contract-registry': f'project/specs/sw-arch/sw-contract-registry-{s}.yaml',
        # SW-IF
        'sw-if-index': f'project/specs/sw-arch/sw-if/sw-if-{s}-index.md',
        'sw-if-mod': (f'project/specs/sw-arch/sw-if/sw-if-{s}-if-{mod}.md'
                      if mod else None),
        # SW-DDD
        'sw-ddd-arch-constraints': f'project/specs/sw-ddd/sw-ddd-{s}-arch-constraints.md',
        # SW-MDG
        'sw-mdg-mod': (f'project/specs/sw-mdg/sw-mdg-{s}-{mod}-simple.md'
                       if mod else None),
        'sw-mdg-index': f'project/specs/sw-mdg/sw-mdg-{s}-index-simple.md',
        # coding-plan
        'coding-plan-index': 'project/tasks/coding-plan/coding-plan-index.md',
        'coding-plan-mod': (f'project/tasks/coding-plan/coding-plan-{mod}.md'
                            if mod else None),
        'coding-plan-common': 'project/tasks/coding-plan/coding-plan-common.md',
        'repo-interfaces': (f'project/tasks/coding-plan/repo-interfaces-{mod}.json'
                            if mod else None),
        # clarify
        'clq-index': 'project/inputs/clarify/clq-index.md',
    }
    if kind not in table:
        raise KeyError(f'unknown artifact kind: {kind}')
    val = table[kind]
    if val is None:
        raise ValueError(f'kind {kind!r} requires --module')
    return val


# legacy（大写）候选——读取端兜底用
def legacy_candidates(kind: str, *, module: str | None = None,
                      spec: str | None = None,
                      repo_root: str | Path | None = None) -> list[str]:
    s_new = _spec(spec, repo_root)
    # 历史工程常见 spec_id 形态：2026-001
    s_olds = {s_new, '2026-001'}
    mods = []
    if module:
        m = _MODULE_RE.search(str(module))
        if m:
            n = m.group(1)
            mods = [f'MOD{n}', f'MOD-{n}']

    out: list[str] = []

    def add(p):
        if p and p not in out:
            out.append(p)

    for s in s_olds:
        if kind == 'prd':
            add(f'project/specs/PRD/PRD-{s}.md')
        elif kind == 'sys-req':
            add(f'project/specs/SYS/SYS-REQ-{s}.md')
        elif kind == 'sys-arch':
            add(f'project/specs/SYS/SYS-ARCH-{s}.md')
        elif kind == 'sw-srs':
            add(f'project/specs/SW-SRS/SW-SRS-{s}.md')
        elif kind == 'sw-srs-idmap':
            add(f'project/specs/SW-SRS/id_map-SW-SRS-{s}.json')
        elif kind == 'sw-srs-verify':
            add(f'project/specs/SW-SRS/verify-SW-SRS-{s}.md')
        elif kind == 'sw-srs-tbd':
            add(f'project/specs/SW-SRS/tbd-SW-SRS-{s}.md')
        elif kind == 'sw-arch':
            add(f'project/specs/SW-ARCH/SW-ARCH-{s}.md')
        elif kind == 'sw-contract-registry':
            add(f'project/specs/SW-ARCH/SW-CONTRACT-REGISTRY-{s}.yaml')
        elif kind == 'sw-if-index':
            add(f'project/specs/SW-ARCH/SW-IF/SW-IF-{s}-INDEX.md')
            add(f'project/specs/SW-IF/SW-IF-{s}-INDEX.md')
        elif kind == 'sw-if-mod':
            for mm in mods:
                add(f'project/specs/SW-ARCH/SW-IF/SW-IF-{s}-IF-{mm}.md')
                add(f'project/specs/SW-IF/SW-IF-{s}-IF-{mm}.md')
        elif kind == 'sw-ddd-arch-constraints':
            add(f'project/specs/SW-DDD/SW-DDD-{s}-ARCH-CONSTRAINTS.md')
            add(f'project/specs/SW-MDG/SW-DDD-{s}-ARCH-CONSTRAINTS.md')
        elif kind == 'sw-mdg-mod':
            for mm in mods:
                add(f'project/specs/SW-MDG/SW-MDG-{s}-{mm}-simple.md')
        elif kind == 'sw-mdg-index':
            add(f'project/specs/SW-MDG/SW-MDG-{s}-INDEX-simple.md')

    if kind == 'coding-plan-index':
        add('project/tasks/coding-plan/coding-plan-INDEX.md')
    elif kind == 'coding-plan-mod':
        for mm in mods:
            add(f'project/tasks/coding-plan/coding-plan-{mm}.md')
    elif kind == 'coding-plan-common':
        add('project/tasks/coding-plan/coding-plan-COMMON.md')
    elif kind == 'repo-interfaces':
        for mm in mods:
            add(f'project/tasks/coding-plan/repo-interfaces-{mm}.json')
    elif kind == 'clq-index':
        add('project/inputs/clarify/CLQ-INDEX.md')

    return out


def resolve_existing(kind: str, *, module: str | None = None,
                     spec: str | None = None,
                     repo_root: str | Path | None = None) -> dict:
    """canonical 优先、legacy 兜底地解析实际存在的产出路径。

    返回 {path, exists, legacy_path_used, canonical}。
    """
    root = find_repo_root(repo_root)
    canonical = artifact_path(kind, module=module, spec=spec, repo_root=root)
    if (root / canonical).exists():
        return {'path': canonical, 'exists': True,
                'legacy_path_used': False, 'canonical': canonical}
    for cand in legacy_candidates(kind, module=module, spec=spec, repo_root=root):
        if (root / cand).exists():
            return {'path': cand, 'exists': True,
                    'legacy_path_used': True, 'canonical': canonical}
    return {'path': canonical, 'exists': False,
            'legacy_path_used': False, 'canonical': canonical}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _emit(obj) -> int:
    print(json.dumps(obj, ensure_ascii=False))
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='yxspec 命名规则工具')
    sub = ap.add_subparsers(dest='cmd', required=True)

    sub.add_parser('spec-id')
    p_ec = sub.add_parser('ensure-config')
    p_ec.add_argument('--spec-id', default=None)
    p_ec.add_argument('--root', default=None)

    p_slug = sub.add_parser('slug')
    p_slug.add_argument('text')

    p_ms = sub.add_parser('module-slug')
    p_ms.add_argument('module')

    p_art = sub.add_parser('artifact')
    p_art.add_argument('kind')
    p_art.add_argument('--module', default=None)
    p_art.add_argument('--spec', default=None)
    p_art.add_argument('--root', default=None)

    p_res = sub.add_parser('resolve')
    p_res.add_argument('kind')
    p_res.add_argument('--module', default=None)
    p_res.add_argument('--spec', default=None)
    p_res.add_argument('--root', default=None)

    args = ap.parse_args(argv)

    try:
        if args.cmd == 'spec-id':
            return _emit({'spec_id': get_spec_id()})
        if args.cmd == 'ensure-config':
            path, created = ensure_config(args.root, args.spec_id)
            return _emit({'path': str(path), 'created': created,
                          'spec_id': get_spec_id(args.root)})
        if args.cmd == 'slug':
            return _emit({'slug': slug(args.text)})
        if args.cmd == 'module-slug':
            return _emit({'module_slug': module_slug(args.module)})
        if args.cmd == 'artifact':
            return _emit({'path': artifact_path(
                args.kind, module=args.module, spec=args.spec,
                repo_root=args.root)})
        if args.cmd == 'resolve':
            res = resolve_existing(args.kind, module=args.module,
                                   spec=args.spec, repo_root=args.root)
            print(json.dumps(res, ensure_ascii=False))
            return 0 if res['exists'] else 2
    except (KeyError, ValueError) as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
