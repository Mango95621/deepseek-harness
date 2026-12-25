#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""font_note_backfill.py — 给 TEXT 元素补 fontNote 溯源标记（事实陈述，非臆造）。

背景：本轮 MasterGo 导出的 TEXT 元素 font 全空（导出 API 未提供文本样式属性），
mg_uiue_complete 的 text_font_complete 判「缺 7 字段且无溯源标记」= fail。
处理：font=null 的 TEXT 写 font={"fontNote": "..."}——如实登记缺口来源，
属于原 resolve-clarify「字体答案写回」的溯源标记路径（FONT_PROVENANCE 认 fontNote）；澄清子系统撤销后仅作历史工具保留。

用法：python3 font_note_backfill.py <parsed_root> [--apply]
"""
import json, os, sys, glob

root = sys.argv[1] if len(sys.argv) > 1 else 'project/inputs/parsed_ui_ue'
apply = '--apply' in sys.argv
n = 0
for p in sorted(glob.glob(f'{root}/ui/qa_*/*/manifest.json')):
    m = json.load(open(p, encoding='utf-8'))
    changed = False
    for e in m.get('elements', []):
        if e.get('type') != 'TEXT':
            continue
        fo = e.get('font')
        if not fo:
            e['font'] = {'fontNote': '设计稿导出未含文本样式属性（MasterGo 导出 API 未提供）；字号/颜色/字体以切图位图呈现为准，结构化字段待设计给定'}
            changed = True
            n += 1
    if changed:
        if apply:
            json.dump(m, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(f'[{"APPLY" if apply else "DRY-RUN"}] 补 fontNote {n} 个 TEXT 元素')
