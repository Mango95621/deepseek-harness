#!/usr/bin/env python3
# strategies/ingest/clq/gen-rules.py
"""clq 规则草稿推导（ingest 辅助工具）—— 从 raw 目录结构自动推导分区规则。

扫描 project/inputs/raw 的 .md 文档树，按语义关键词对顶层分区/一级子目录做
多数票受众判定，生成 clq_priority_rules 草稿（customer_partitions + audience_map，
category_rules / blocking_keywords 沿用现有配置或框架默认）；`--apply` 时把草稿
并入 `project/config/yxspec.json` 的 `clq_priority_rules` 节（写前备份 .json.bak）。
product.yaml 单源项目从草稿人工并入对应节即可，本工具不写 YAML。
产物：规则草稿 JSON（audience 全量审计：每分区计数/未命中清单/每文件有效命中）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import now, emit  # noqa: E402
import priority_rules  # noqa: E402

DEFAULT_CONFIG = "project/config/yxspec.json"
DEFAULT_RAW = "project/inputs/raw"
DEFAULT_CLARIFY_RULES_DRAFT = "project/config/yxspec.clarify-rules.draft.json"

# audience 语义关键词（顺序即优先级：先到先得；按语义而非具体分区名，适配任意项目分区结构）。
# 注意顺序是有意的：
#   - 硬件组在 客户/PM 之前 → "<硬件分区>/...产品方案..." 中 "方案"(PM) 不会盖掉 "硬件/引脚"(HW)
#   - 客户/标准化 在 合规/PM 之前 → "企业标准" 命中"企业标准"前不会被泛化"标准"夺走
AUDIENCE_HINTS = (
    ('客户/系统工程师', ('协议', '通讯', '通信', '报文', '接口', 'CAN', 'RS485')),
    ('硬件工程师',       ('硬件', '资源', '引脚', 'GPIO', '电路')),
    ('客户/PM',          ('需求', '规格', '方案', '功能', '清单', '配置', 'SOR')),
    ('客户/标准化',      ('企标', '企业标准')),
    ('合规/PM',          ('法规', '标准', '国标', 'GB', '认证')),
    ('客户/结构',        ('结构', '包装')),
)

# 素材目录排除（精确名集合 + 中文子串集合）。绝不含 '资源'，否则会误杀硬件资源类目录。
MATERIAL_DIR_NAMES = {
    'images', 'img', '素材', '附件', 'attachment', 'attachments',
    'assets', 'fonts', 'icons', 'audios', 'videos', '音频', '视频', '字体', '图标',
}
MATERIAL_DIR_SUBSTR = ('图片', '素材', '附件', '图标')
MATERIAL_FILE_EXTS = {
    '.zip', '.rar', '.7z', '.tar', '.gz', '.png', '.jpg', '.jpeg',
    '.gif', '.bmp', '.webp', '.ico', '.svg', '.ttf', '.otf',
    '.wav', '.mp3', '.mp4', '.ppt', '.pptx',
}

# config 内可承载分区规则的节名（按序取首个存在的；覆盖 lq 引擎 _flatten 认的全部节名）
RULES_SECTIONS = ('clq_priority_rules', 'clarify_rules', 'clarify_partitions')


def _is_material_dir(name: str) -> bool:
    low = name.lower()
    return low in MATERIAL_DIR_NAMES or any(s in low for s in MATERIAL_DIR_SUBSTR)


def _is_material_file(name: str) -> bool:
    return Path(name).suffix.lower() in MATERIAL_FILE_EXTS


def _scan_raw_docs(raw_root: Path) -> tuple[list[str], list[str]]:
    """扫描 raw 目录树，收集相对 raw 的 .md 路径（/ 分隔），原地剪枝素材目录。

    返回 (md_paths, excluded)：md_paths 为参与 audience 推导的文档；excluded 为被排除的素材/附件。
    """
    md_paths: list[str] = []
    excluded: list[str] = []
    if not raw_root.is_dir():
        return md_paths, excluded
    for dirpath, dirnames, filenames in os.walk(raw_root):
        dirnames[:] = [d for d in dirnames
                       if not _is_material_dir(d) and not d.startswith('.')]
        rel_dir = os.path.relpath(dirpath, raw_root)
        for fn in filenames:
            rel = fn if rel_dir == '.' else os.path.join(rel_dir, fn).replace(os.sep, '/')
            if Path(fn).suffix.lower() == '.md':
                md_paths.append(rel)
            elif _is_material_file(fn) or fn.startswith('.'):
                excluded.append(rel)
    md_paths.sort()
    excluded.sort()
    return md_paths, excluded


def _classify_audience(rel: str) -> tuple[str | None, str | None]:
    """按 AUDIENCE_HINTS 顺序对相对 raw 路径做子串命中，返回 (audience, matched_keyword)。

    ASCII 关键词（CAN/GB/GPIO/RS485/SOR）加大小写不敏感兜底（rel.upper() 命中 kw）。
    """
    for audience, keywords in AUDIENCE_HINTS:
        for kw in keywords:
            if kw in rel or (kw.isascii() and kw in rel.upper()):
                return audience, kw
    return None, None


def _make_node(path: str, files: list[str]) -> dict:
    """构造一个聚合节点：统计各 audience 的文件计数、已分类数、未命中清单。"""
    counts: dict[str, int] = {}
    unmatched: list[str] = []
    for f in files:
        aud, _kw = _classify_audience(f)
        if aud:
            counts[aud] = counts.get(aud, 0) + 1
        else:
            unmatched.append(f)
    return {
        'path': path,
        'files': files,
        'audience_counts': counts,
        'classified_count': sum(counts.values()),
        'unmatched': unmatched,
    }


def _majority_audience(node: dict) -> str | None:
    """多数票定节点 audience；平局按 AUDIENCE_HINTS 顺序取先出现者。"""
    counts = node['audience_counts']
    if not counts:
        return None
    mx = max(counts.values())
    winners = [a for a, c in counts.items() if c == mx]
    if len(winners) == 1:
        return winners[0]
    order = {a: i for i, (a, _) in enumerate(AUDIENCE_HINTS)}
    return min(winners, key=lambda a: order.get(a, 999))


def _build_partition_nodes(rel_paths: list[str], raw_name: str) -> list[dict]:
    """聚合节点 = 顶层分区 + 一级子目录。

    把「顶层分区/一级子目录」（如 01_原始客户输入/协议）拆成独立节点，
    避免协议文件被顶层分区多数票误伤（顶层分区直接文件多数是 PM 类，
    但协议子目录整体可能是系统工程师类）。
    """
    tops: dict[str, list[str]] = {}
    subs: dict[str, list[str]] = {}
    for rel in rel_paths:
        parts = rel.split('/')
        if len(parts) == 1:
            tops.setdefault('.', []).append(rel)
            continue
        tops.setdefault(parts[0], []).append(rel)
        if len(parts) >= 3:
            sub = f'{parts[0]}/{parts[1]}'
            subs.setdefault(sub, []).append(rel)

    nodes: list[dict] = []
    for sub, files in sorted(subs.items()):
        nodes.append(_make_node(sub, files))
    for top, files in sorted(tops.items()):
        covered = {r for sub_files in subs.values() for r in sub_files
                   if r.startswith(top + '/')}
        direct = [r for r in files if r not in covered]
        if direct:
            nodes.append(_make_node(top if top != '.' else raw_name, direct))
    return nodes


def _build_audience_map(nodes: list[dict]) -> list[dict]:
    """生成 audience_map。

    排序策略（先到先得）：
      1. 语义关键词条目在前（按 AUDIENCE_HINTS 顺序）—— 协议/CAN/硬件 等精确命中，
         不被分区多数票盖掉；
      2. 分区路径条目在后 —— 每节点一条，按 match 长度降序（更具体路径优先，
         如 01_原始客户输入/协议 排在 01_原始客户输入 之前）。
    """
    entries: list[dict] = []
    for audience, keywords in AUDIENCE_HINTS:
        entries.append({'match': list(keywords), 'audience': audience})
    parts: list[dict] = []
    for n in nodes:
        if n['files'] and n['audience_counts']:
            aud = _majority_audience(n)
            if aud:
                parts.append({'match': [n['path']], 'audience': aud})
    parts.sort(key=lambda e: -len(e['match'][0]))
    entries.extend(parts)
    return entries


def _build_customer_partitions(rel_paths: list[str], raw_name: str) -> list[str]:
    """从 raw 顶层分区派生 customer_partitions（保留原名含数字前缀，可追溯）。"""
    tops = sorted({r.split('/')[0] for r in rel_paths if '/' in r})
    if any('/' not in r for r in rel_paths):
        tops.append(raw_name)
    return tops


def _load_existing_rules(config_path: str | Path | None = None) -> dict:
    """沿用现有 config 的 category_rules / blocking_keywords；config 缺失/无规则节回退框架默认。"""
    existing: dict = {}
    p = Path(config_path or DEFAULT_CONFIG)
    if p.exists():
        try:
            data = json.loads(p.read_text(encoding='utf-8'))
            for section_key in RULES_SECTIONS:
                section = data.get(section_key)
                if isinstance(section, dict) and section:
                    existing = section
                    break
        except (OSError, json.JSONDecodeError):
            existing = {}
    rules = priority_rules.DEFAULT_RULES
    return {
        'category_rules': existing.get('category_rules')
            or [dict(r) for r in rules['category_rules']],
        'blocking_keywords': list(existing.get('blocking_keywords')
            or list(rules['blocking_keywords'])),
    }


def _simulate_match(rel: str, audience_map: list[dict]) -> tuple[str | None, str | None]:
    """复演 priority_rules.infer_audience 的第一遍（仅 source_path），返回 (audience, keyword)。"""
    for rule in audience_map:
        for kw in rule.get('match', []):
            if kw and kw in rel:
                return rule['audience'], kw
    return None, None


def _apply_rules_to_config(config_path: Path, clarify_rules: dict) -> dict:
    """把生成的规则并入 config：整段替换 clq_priority_rules、保留其它顶层键、写前备份 .json.bak。"""
    data = json.loads(config_path.read_text(encoding='utf-8'))
    old = {}
    for section_key in RULES_SECTIONS:
        section = data.get(section_key)
        if isinstance(section, dict) and section:
            old = section
            break
    old_map = old.get('audience_map') or []
    new_map = clarify_rules['audience_map']
    changed = {
        'customer_partitions': clarify_rules['customer_partitions'],
        'audience_map': {
            'count': len(new_map),
            'added': [e for e in new_map if e not in old_map],
            'removed': [e for e in old_map if e not in new_map],
        },
        'category_rules': 'kept',
        'blocking_keywords': 'kept',
    }
    for section_key in RULES_SECTIONS:      # 旧节名让位（数据已并入新节）
        data.pop(section_key, None)
    data['clq_priority_rules'] = clarify_rules
    config_path.with_suffix('.json.bak').write_text(
        config_path.read_text(encoding='utf-8'), encoding='utf-8')
    config_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return changed


def run(raw: str, config: str, out: str, apply: bool, json_out: bool) -> int:
    raw_root = Path(raw)
    if not raw_root.is_dir():
        return emit({'ok': False, 'error': 'raw_missing', 'raw': str(raw_root)}, json_out, rc=2)

    md_paths, excluded = _scan_raw_docs(raw_root)
    if not md_paths:
        return emit({'ok': False, 'error': 'no_md_files', 'raw': str(raw_root)}, json_out, rc=2)

    classified: list[dict] = []
    for r in md_paths:
        aud, kw = _classify_audience(r)
        classified.append({
            'path': r,
            'semantic_audience': aud,
            'matched_by': kw,
        })

    nodes = _build_partition_nodes(md_paths, raw_root.name)
    customer_partitions = _build_customer_partitions(md_paths, raw_root.name)
    audience_map = _build_audience_map(nodes)
    existing = _load_existing_rules(config)
    clarify_rules = {
        'customer_partitions': customer_partitions,
        'audience_map': audience_map,
        'category_rules': existing['category_rules'],
        'blocking_keywords': existing['blocking_keywords'],
    }

    for c in classified:
        eff, eff_kw = _simulate_match(c['path'], audience_map)
        c['effective_audience'] = eff
        c['effective_match'] = eff_kw

    draft = {
        'generated_at': now(),
        'source_raw': str(raw_root),
        'clarify_rules': clarify_rules,
        'audience_audit': {
            'scanned_md_count': len(md_paths),
            'excluded_paths': excluded,
            'partitions': [
                {'partition': n['path'],
                 'audience': _majority_audience(n),
                 'file_count': len(n['files']),
                 'classified_count': n['classified_count'],
                 'audience_counts': n['audience_counts'],
                 'unmatched': n['unmatched']}
                for n in nodes if n['files']
            ],
            'per_file': classified,
        },
    }

    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(draft, ensure_ascii=False, indent=2), encoding='utf-8')

    applied = None
    if apply:
        cfg = Path(config)
        if not cfg.exists():
            return emit({'ok': True, 'draft': str(out_path),
                         'apply': {'ok': False, 'error': 'config_missing'}}, json_out, rc=2)
        try:
            applied = _apply_rules_to_config(cfg, clarify_rules)
        except (OSError, json.JSONDecodeError):
            return emit({'ok': True, 'draft': str(out_path),
                         'apply': {'ok': False, 'error': 'config_invalid_json'}}, json_out, rc=2)

    return emit({
        'ok': True,
        'draft': str(out_path),
        'apply': applied,
        'scanned_md_count': len(md_paths),
        'customer_partitions': customer_partitions,
        'audience_map': audience_map,
        'unmatched_files': [c['path'] for c in classified if not c['effective_audience']],
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="gen-rules")
    p.add_argument('--raw', default=DEFAULT_RAW,
                   help='raw 文档根目录（默认 project/inputs/raw）')
    p.add_argument('--config', default=DEFAULT_CONFIG,
                   help='规则 config 落点（--apply 目标；也是 existing 规则读取源）')
    p.add_argument('--out', default=DEFAULT_CLARIFY_RULES_DRAFT,
                   help='规则草稿输出路径')
    p.add_argument('--apply', action='store_true',
                   help='把草稿并入 config 的 clq_priority_rules 节（写前备份 .json.bak）')
    p.add_argument('--json', action='store_true')
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.raw, args.config, args.out, args.apply, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
