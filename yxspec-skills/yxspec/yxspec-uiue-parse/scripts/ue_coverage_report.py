#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ue_coverage_report.py — UE 信息覆盖报告（MasterGo 里有多少、UE 里用了多少、哪些元素没有任何 MasterGo 依据）。

本技能不设澄清、不在 UE 正文放占位；缺口只在这里呈现，供人查看，不影响 uiue_complete 置位。

逐屏统计：
  · 元素数 / 带设计注的元素 / 带变体状态（≥2 态 / 仅 1 态）的元素 / 文本元素
  · 「无依据元素」：既无设计注、也无变体状态、也不是静态装饰类（名称含 bg/背景/遮罩/装饰）的元素
  · 屏级备注数、unmatched 备注数（MasterGo 数据错挂）
  · 变体状态在 UE 里是否已落（逐字标记〔变体：…〕）、设计注是否已落

用法（workspace 根目录）：
  python3 ue_coverage_report.py [--root project/inputs/parsed_ui_ue] [--out project/traceability/uiue-parse/ue-coverage.md]
"""
import argparse
import glob
import json
import os
import re
import sys

STATIC_RE = re.compile(r'(?:^|_)(bg|bgd|mask|shadow|line|divider)(?:_|\d|$)|背景|遮罩|装饰', re.I)
STATUS_RE = re.compile(r'^qt_(?:icon_)?i?status_|^qt_status_time$|^qt_\d{1,2}:\d{2}$', re.I)


def jl(p):
    try:
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def rd(p):
    try:
        with open(p, encoding='utf-8') as f:
            return f.read().replace('\r\n', '\n')
    except OSError:
        return ''


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--root', default='project/inputs/parsed_ui_ue')
    ap.add_argument('--out', default='project/traceability/uiue-parse/ue-coverage.md')
    a = ap.parse_args()
    rows, gaps_all = [], []
    tot = dict(el=0, note=0, var2=0, var1=0, text=0, gap=0)
    for ue in sorted(glob.glob(f'{a.root}/ue/*/*.md')):
        if os.path.basename(ue).startswith('_') or os.path.basename(os.path.dirname(ue)).startswith('_'):
            continue
        qa, name = os.path.basename(os.path.dirname(ue)), os.path.basename(ue)[:-3]
        txt = rd(ue)
        m = re.search(r'\*\*同构主屏\*\*：\[[^\]]+\]\(([^)]+)\)', txt)
        if m:
            txt += rd(os.path.normpath(os.path.join(os.path.dirname(ue), m.group(1))))
        d = f'{a.root}/ui/{qa}/{name}'
        els = jl(f'{d}/manifest.json').get('elements') or []
        nj = jl(f'{d}/note_join.json')
        noted = {e.get('nodeId') for e in els if (nj.get('element_notes') or {}).get(e.get('nodeId'))}
        n_el = len(els)
        n_note = len(noted)
        v2 = sum(1 for e in els if len((e.get('variant') or {}).get('all') or []) >= 2)
        v1 = sum(1 for e in els if (e.get('variant') or {}) and len(e['variant'].get('all') or []) < 2)
        n_text = sum(1 for e in els if e.get('type') == 'TEXT')
        gaps = []
        for e in els:
            nm = e.get('name') or ''
            if e.get('nodeId') in noted or e.get('variant') or e.get('type') == 'TEXT':
                continue
            if STATIC_RE.search(nm) or STATUS_RE.match(nm):
                continue
            gaps.append(nm)
        vtags = [f"〔变体：{e['variant'].get('set')}｜本帧：{e['variant'].get('current')}｜全部：{'/'.join(e['variant'].get('all') or [])}〕"
                 for e in els if e.get('variant') and not STATUS_RE.match(e.get('name') or '')]
        v_ok = sum(1 for t in set(vtags) if t in txt)
        rows.append((name, n_el, n_note, v2, v1, n_text, len(gaps), len(nj.get('screen_notes') or []),
                     len(nj.get('unmatched') or []), f'{v_ok}/{len(set(vtags))}'))
        gaps_all.append((name, gaps))
        for k, v in (('el', n_el), ('note', n_note), ('var2', v2), ('var1', v1), ('text', n_text), ('gap', len(gaps))):
            tot[k] += v
    L = ['# UE 信息覆盖报告', '',
         '> 本技能不设澄清、UE 正文不放占位；缺口只在此呈现。「无依据元素」= 既无设计注、也无变体状态、也不是文本/静态装饰/状态栏公共件的元素：'
         'UE 对它们只能陈述名称与所属区域，其行为 MasterGo 未给出。', '',
         f'合计：元素 {tot["el"]}；带设计注 {tot["note"]}；变体≥2 态 {tot["var2"]}；变体仅 1 态 {tot["var1"]}；文本 {tot["text"]}；**无依据元素 {tot["gap"]}**', '',
         '| 屏 | 元素 | 带设计注 | 变体≥2态 | 变体仅1态 | 文本 | 无依据 | 屏级备注 | 错挂备注 | 变体已落 |',
         '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |']
    for r in rows:
        L.append('| ' + ' | '.join(str(x) for x in r) + ' |')
    L += ['', '## 无依据元素明细', '']
    for name, g in gaps_all:
        if g:
            L.append(f'- **{name}**（{len(g)}）：' + '、'.join(g[:30]) + (' …' if len(g) > 30 else ''))
    os.makedirs(os.path.dirname(a.out) or '.', exist_ok=True)
    with open(a.out, 'w', encoding='utf-8', newline='') as f:
        f.write('\n'.join(L) + '\n')
    print(f'[coverage] {len(rows)} 屏 / 元素 {tot["el"]} / 带设计注 {tot["note"]} / 变体≥2态 {tot["var2"]} / 无依据 {tot["gap"]} → {a.out}')
    return 0


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass
    sys.exit(main())
