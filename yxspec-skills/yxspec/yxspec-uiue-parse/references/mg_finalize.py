#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_finalize.py — 生成根目录三个集中文件夹 + 大屏级交互说明（对齐基准 mastergo-提取-按大屏）

1. 效果图/   每屏效果图集中（{屏名}.png）
2. 校验图/   每屏校验图（对照_组装vs真实，{屏名}.png）
3. 真实渲染/ 每屏真实渲染（优先基准真实渲染，{屏名}.png）
4. 大屏级 交互说明.md（大屏组成/通用规则/分屏说明/屏间流程，骨架+待补交互注解）

用法:
  python mg_finalize.py --src <uiue 目录> [--real-base <基准真实渲染根目录>]
"""
import argparse, io, json, os, re, shutil, sys

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='uiue 目录（含 15 大屏）')
    ap.add_argument('--real-base', default=None, help='基准 mastergo-提取-按大屏 根目录（取真实渲染）')
    args = ap.parse_args()
    root = args.src

    # 收集 大屏→屏
    bigscreens = {}
    for bs in sorted(os.listdir(root)):
        bdir = os.path.join(root, bs)
        if not os.path.isdir(bdir): continue
        screens = []
        for s in sorted(os.listdir(bdir)):
            sp = os.path.join(bdir, s)
            if os.path.isdir(sp) and os.path.exists(os.path.join(sp, '效果图.png')):
                screens.append((s, sp))
        if screens:
            bigscreens[bs] = screens

    # 真实渲染索引（基准）
    real_map = {}
    if args.real_base:
        for bsb in os.listdir(args.real_base):
            bb = os.path.join(args.real_base, bsb)
            if not os.path.isdir(bb): continue
            for s in os.listdir(bb):
                rp = os.path.join(bb, s, '真实渲染.png')
                if os.path.exists(rp): real_map[s] = rp

    # 1. 三个集中文件夹
    for folder in ('效果图', '校验图', '真实渲染'):
        fdir = os.path.join(root, folder)
        if os.path.isdir(fdir): shutil.rmtree(fdir)
        os.makedirs(fdir)
    made = {'效果图': 0, '校验图': 0, '真实渲染': 0}
    for bs, screens in bigscreens.items():
        for s, sp in screens:
            # 效果图
            shutil.copyfile(os.path.join(sp, '效果图.png'), os.path.join(root, '效果图', s + '.png'))
            made['效果图'] += 1
            # 校验图 = 对照_组装vs真实（若存在）
            cmp = os.path.join(sp, '对照_组装vs真实.png')
            if os.path.exists(cmp):
                shutil.copyfile(cmp, os.path.join(root, '校验图', s + '.png'))
                made['校验图'] += 1
            # 真实渲染（基准）
            rp = real_map.get(s)
            if rp:
                shutil.copyfile(rp, os.path.join(root, '真实渲染', s + '.png'))
                made['真实渲染'] += 1
    print(f'[mg_finalize] 集中文件夹: 效果图 {made["效果图"]} / 校验图 {made["校验图"]} / 真实渲染 {made["真实渲染"]}')

    # 2. 大屏级 交互说明.md（骨架）
    for bs, screens in bigscreens.items():
        lines = []
        lines.append(f'# 【{bs}】· 交互说明\n')
        lines.append('> 来源：MasterGo 设计稿文字注解。按键约定：上拨/下拨 = 选择切换，+键 = 确认。\n')
        lines.append('## 大屏组成\n')
        lines.append('| 屏 | 说明 |')
        lines.append('| --- | --- |')
        for s, _ in screens:
            lines.append(f'| {s} | （待补） |')
        lines.append('\n## 通用规则\n')
        lines.append('- （待补：基于设计稿注解）\n')
        lines.append('## 分屏说明\n')
        for s, _ in screens:
            lines.append(f'### {s}\n- （待补）\n')
        lines.append('## 屏间流程\n')
        lines.append('- （待补：基于 DSL interactive 字段 + 设计稿注解）\n')
        doc = os.path.join(root, bs, '交互说明.md')
        io.open(doc, 'w', encoding='utf-8').write('\n'.join(lines))
    print(f'[mg_finalize] 交互说明.md: {len(bigscreens)} 大屏（骨架，交互注解待补）')
    sys.exit(0)

if __name__ == '__main__':
    main()
