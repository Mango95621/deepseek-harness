#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_irreversible.py — 判定 source_anchors 是否命中「不可逆实体」（确定性正则匹配）

供 swe-coding-plan plan-worker W6-X1（条件B）调用：把 advisory 升级为
blocking_for_TASK 的「source_anchors 指向不可逆实体」判定，从 LLM 启发式改为
确定性正则匹配，保证 do gate 拦截的可复现性。

匹配规则来自项目机读配置（默认 project/config/storage_anchors.yaml）。脚本本身
不硬编码任何项目字面；配置缺失时输出 configured=false，由 plan-worker 退回 LLM
通用启发式兜底（保证框架对无配置项目也能工作）。

用法:
    python3 check_irreversible.py --anchors-file project/config/storage_anchors.yaml \\
        --anchor "<path/file.h>:<line> <symbol 或描述文本>"
    # 或从 JSON 文件读 anchors 数组
    python3 check_irreversible.py --anchors-file ... --anchors-json-file anchors.json

stdout 始终为 JSON；退出码恒为 0（含 configured=false 与空 anchors）。
"""
import argparse
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


def load_rules(yaml_path):
    """读配置 → rules 列表；文件缺失返回 None（调用方走 LLM 兜底）。"""
    p = Path(yaml_path)
    if not p.is_file():
        return None
    import yaml  # 运行环境已具备（auto_resolve.py 同依赖）
    data = yaml.safe_load(p.read_text(encoding='utf-8')) or {}
    rules = []
    for r in (data.get('irreversible_anchors') or []):
        match = (r.get('match') or '').strip()
        if not match:
            continue
        rules.append({
            'id': r.get('id', ''),
            'match': match,
            'file': (r.get('file') or '').strip(),
            'level': r.get('level', ''),
        })
    return rules


def check(rules, anchors):
    """对每条 anchor 按规则顺序匹配，命中第一条即记录（一条 anchor 至多一条命中）。

    双通道（任一命中即判不可逆）：
      - match：anchor 全文含固化标识字面（字面由配置 match 正则定义）
      - file  ：anchor 指向某类固化实体的文件（文件模式由配置 file 正则定义）
    覆盖"anchor 引用宏字面"与"anchor 指向定义文件"两种 source_anchors 写法。
    """
    compiled = []
    for r in rules:
        try:
            rxm = re.compile(r['match'])
        except re.error:
            continue  # match 正则非法则跳过该规则
        rxf = None
        if r.get('file'):
            try:
                rxf = re.compile(r['file'])
            except re.error:
                rxf = None  # file 正则非法仅放弃 file 通道，保留 match 通道
        compiled.append((rxm, rxf, r))
    hits = []
    for a in anchors:
        for rxm, rxf, r in compiled:
            match_hit = bool(rxm.search(a))
            file_hit = bool(rxf and rxf.search(a))
            if match_hit or file_hit:
                hits.append({'anchor': a, 'rule_id': r['id'], 'level': r['level'],
                             'matched_by': 'match' if match_hit else 'file'})
                break
    return hits


def main():
    ap = argparse.ArgumentParser(
        description='判定 source_anchors 是否命中不可逆实体（确定性正则匹配）')
    ap.add_argument('--anchors-file', default='project/config/storage_anchors.yaml',
                    help='项目机读配置路径（irreversible_anchors 规则清单）')
    ap.add_argument('--anchor', action='append', default=[],
                    help='单条 source_anchor，可重复')
    ap.add_argument('--anchors-json-file', default=None,
                    help='JSON 文件（source_anchor 字符串数组，与 --anchor 合并）')
    args = ap.parse_args()

    anchors = list(args.anchor)
    if args.anchors_json_file:
        arr = json.loads(Path(args.anchors_json_file).read_text(encoding='utf-8'))
        if isinstance(arr, list):
            anchors.extend(str(x) for x in arr)

    rules = load_rules(args.anchors_file)
    if rules is None:
        print(json.dumps({'configured': False, 'checked': len(anchors), 'hits': [],
                          'has_irreversible': False,
                          'note': 'anchors config not found; defer to LLM heuristic'},
                         ensure_ascii=False, indent=2))
        return 0
    hits = check(rules, anchors)
    print(json.dumps({'configured': True, 'rules_count': len(rules),
                      'checked': len(anchors), 'hits': hits,
                      'has_irreversible': len(hits) > 0}, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
