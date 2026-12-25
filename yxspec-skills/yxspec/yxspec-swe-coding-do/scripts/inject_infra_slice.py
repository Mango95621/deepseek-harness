# [yxspec 副本] 复制自旧仓 yxspec/.claude/skills/swe-coding-do-spawn/scripts/inject_infra_slice.py
# swe-coding-do stage 自包含副本：策略 cell 随迁（单命令独占脚本）；归位/退役随主会话统一裁决。
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""inject_infra_slice.py — 据 context pack 的 upstream_apis 推断模块用到的基础设施，
从 模块 API 速查 SKILL.md 切片对应 ### 章节，生成 infra_slice_{mid}.md 供 coding-worker 加载。

由 swe-coding-do-spawn 步骤 7.5（2）调用（context pack 生成后、worker prompt 构造前）。

匹配规则：
  1. 从 context pack 取 upstream_apis[].function（去重去空）。
  2. function.startswith(prefix) 命中映射表 → 收集 fragments。
  3. 模块 API 速查 的 ### 标题行包含某 fragment → 切该章节（### 到下一个 ## / ###）。
  4. 章节去重 + 按 模块 API 速查 出现顺序拼接 → infra_slice.md。

无匹配（模块未用到已映射基础设施）→ 输出空文件，不阻断 spawn。
"""
import argparse
import json
import sys
from pathlib import Path


def scan_h3_slices(lines):
    """返回 ### 章节切片 [(start_idx, title, end_idx), ...]。
    范围 [start_idx, end_idx)：### 行到下一个 ## 或 ### 行（不含）。
    `### ` 优先于 `## ` 判定（### 的第 3 字符是 '#' 非 ' '，不会误命中 `## `）。"""
    headings = []  # (idx, level)
    for i, ln in enumerate(lines):
        s = ln.lstrip()
        if s.startswith('### '):
            headings.append((i, 3))
        elif s.startswith('## '):
            headings.append((i, 2))
    slices = []
    for k, (i, level) in enumerate(headings):
        if level != 3:
            continue
        end = len(lines)
        for j in range(k + 1, len(headings)):
            nj, _ = headings[j]
            if nj > i:
                end = nj
                break
        slices.append((i, lines[i].lstrip(), end))
    return slices


def collect_functions(context_pack_path):
    """从 context pack 提取 upstream_apis 的 function 名（去重、去空）。"""
    cp = json.loads(Path(context_pack_path).read_text(encoding='utf-8'))
    funcs = []
    for u in cp.get('upstream_apis') or []:
        if isinstance(u, dict):
            f = u.get('function')
            if isinstance(f, str) and f.strip():
                funcs.append(f.strip())
    return sorted(set(funcs))


def main():
    ap = argparse.ArgumentParser(description='据 upstream_apis 切 模块 API 速查 章节')
    ap.add_argument('--context-pack', required=True, help='context_{mid}.json (plan_io extract-context-pack 产物)')
    ap.add_argument('--api-ref', required=True, help='模块 API 速查文档路径')
    ap.add_argument('--map', required=True, help='infra_slice_map.json')
    ap.add_argument('--output', required=True, help='infra_slice_{mid}.md 输出路径')
    args = ap.parse_args()

    functions = collect_functions(args.context_pack)
    # 资产文件带 '#' 溯源注释头（仓库惯例，同 plan_io/pipeline_state），解析前剥离
    map_text = '\n'.join(
        ln for ln in Path(args.map).read_text(encoding='utf-8').splitlines()
        if not ln.lstrip().startswith('#'))
    mp = json.loads(map_text)

    # function → fragments（前缀匹配，跳过映射表里 _ 开头的元数据键如 _doc）
    frags = set()
    for fn in functions:
        for prefix, flist in mp.items():
            if prefix.startswith('_'):
                continue
            if fn.startswith(prefix):
                frags.update(flist)

    if not frags:
        Path(args.output).write_text('', encoding='utf-8')
        print(f'[infra_slice] no match (functions={len(functions)}) -> empty slice', file=sys.stderr)
        return 0

    lines = Path(args.app_api_ref).read_text(encoding='utf-8').splitlines()
    slices = scan_h3_slices(lines)

    # fragment → 章节（标题含 fragment），去重 + 按 模块 API 速查 出现顺序
    matched = []
    seen = set()
    for (i, title, end) in slices:
        if any(frag in title for frag in frags):
            if i not in seen:
                seen.add(i)
                matched.append((i, title, end))
    matched.sort(key=lambda x: x[0])

    out = []
    out.append('# 基础设施用法速查切片（inject_infra_slice.py 自动抽取自 模块 API 速查）')
    out.append('')
    out.append(f'> 依据模块 upstream_apis（{len(functions)} 条）匹配基础设施前缀抽取。')
    out.append('> 编码红线见 编码规则（必加载）；本文件是详细签名 + 踩坑明细速查。')
    out.append('')
    for (i, title, end) in matched:
        out.append('---')
        out.append('')
        out.extend(lines[i:end])
        out.append('')

    Path(args.output).write_text('\n'.join(out), encoding='utf-8')
    print(f'[infra_slice] matched {len(matched)} sections -> {args.output}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
