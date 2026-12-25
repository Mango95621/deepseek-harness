#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_recheck.py — 提取后复检（回看确认，防元素缺失/冗余/丢失）

提取完成后再做一次复检（对齐用户规则）：
  1. 多余检查：位置在屏界(0-1024×0-600)外的元素 = 多余，须 0（本不属于本屏却出现）
  2. 缺失检查：MCP 元素树 sections 覆盖——每个有内容 section 须被导出元素覆盖（元素丢失检测）
  3. 完整检查：元素==PNG==屏文档引用（复用 mg_checkcomplete 逻辑）
  4. 汇总报告：每屏元素数 + 异常清单

用法:
  python mg_recheck.py --src <screens 目录> [--mcp <mg-pull 目录>] [--real-base <基准真实渲染根>]
退出码: 0=复检通过 / 1=有异常（阻塞交付）
"""
import argparse, glob, io, json, os, re, sys

def overlaps(a, b):
    return not (a['x']+a['w'] <= b['x'] or b['x']+b['w'] <= a['x'] or a['y']+a['h'] <= b['y'] or b['y']+b['h'] <= a['y'])

def recheck_screen(sdir, frame_dir, real_map):
    """复检单屏。返回 (异常列表, 元素数, 信息)。"""
    problems = []
    ep = os.path.join(sdir, 'elements.json')
    if not os.path.exists(ep):
        return (['缺 elements.json'], -1, {})
    top = json.load(open(ep, encoding='utf-8'))
    els = top.get('elements') or []
    # 切片口径：只数真实导出切片（有 file 字段）；与 checkcomplete 同口径适配导出器
    n = len([e for e in els if e.get('file')])
    if n == 0 and (top.get('qtCount') is None or top.get('qtCount') > 0):
        problems.append('空屏：0 元素')
    # 1. 多余检查：屏外元素（本不属于本屏却出现）
    oob = [e for e in els if e['x'] < -1 or e['y'] < -1 or e['x'] >= 1024 or e['y'] >= 600]
    if oob:
        problems.append(f'屏外多余 {len(oob)}: {[(e["name"][:10], e["x"], e["y"]) for e in oob[:4]]}')
    # 2. 完整检查：元素==PNG
    img_dir = os.path.join(sdir, '图片')
    pngs = len([f for f in os.listdir(img_dir) if f.endswith('.png')]) if os.path.isdir(img_dir) else 0
    if n != pngs:
        problems.append(f'元素 {n} ≠ 图片 {pngs}')
    # 3. 缺失检查：MCP sections 覆盖
    mcp_uncov = 0
    if frame_dir:
        sp = os.path.join(frame_dir, 'sections.json')
        if os.path.exists(sp):
            secs = json.load(io.open(sp, encoding='utf-8')).get('sections') or []
            mine = [{'x':e['x'],'y':e['y'],'w':e['w'],'h':e['h']} for e in els]
            for s in secs:
                if not (s.get('nodeCount') or 1): continue
                box = {'x': s.get('x') or 0, 'y': s.get('y') or 0, 'w': s.get('width') or 1, 'h': s.get('height') or 1}
                if box['x'] < -1 or box['y'] < -1 or box['x'] >= 1024 or box['y'] >= 600: continue
                if box['w'] > 1030 and box['h'] > 610: continue
                if not any(overlaps(box, m) for m in mine):
                    mcp_uncov += 1
            if mcp_uncov:
                problems.append(f'MCP section 无元素覆盖 {mcp_uncov}')
    # 4. 屏文档引用
    md_cands = [f for f in os.listdir(sdir) if f.endswith('.md') and '图标' not in f]
    if md_cands:
        md = open(os.path.join(sdir, md_cands[0]), encoding='utf-8').read()
        refs = re.findall(r'图片/([^\s`|]+\.png)', md)
        missing = [r for r in refs if not os.path.exists(os.path.join(img_dir, r))]
        if missing:
            problems.append(f'引用缺失 {len(missing)}')
    return (problems, n, {'pngs': pngs, 'mcp_uncov': mcp_uncov})

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--mcp', default=None)
    ap.add_argument('--real-base', default=None)
    args = ap.parse_args()
    # mg-pull frame 目录索引
    frame_by_safe = {}
    if args.mcp:
        fdir = os.path.join(args.mcp, 'frames')
        if os.path.isdir(fdir):
            for d in os.listdir(fdir):
                frame_by_safe[d] = os.path.join(fdir, d)
    bad = 0
    total = 0; total_oob = 0; total_uncov = 0
    print('=== uiue 元素复检报告 ===')
    for root, dirs, files in os.walk(args.src):
        if 'elements.json' not in files: continue
        problems, n, info = recheck_screen(root, frame_by_safe.get(os.path.basename(root)), None)
        total += max(n, 0); total_oob += len([1]) if any('屏外' in p for p in problems) else 0
        if problems:
            bad += 1
            print(f'  [x] {os.path.basename(root)}: {"; ".join(problems)}')
    print(f'复检 {args.src}: 全量元素 {total}')
    if bad:
        print(f'[mg_recheck] 异常 {bad} 屏（缺失/冗余/屏外多余）→ 阻塞交付')
        sys.exit(1)
    print('[mg_recheck] 复检通过：无缺失/冗余/屏外多余')
    sys.exit(0)

if __name__ == '__main__':
    main()
