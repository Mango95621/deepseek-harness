#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_checkcomplete.py — 元素完整性校验（不允许空屏/缺失，元素必须完整）

检查每个屏：
  1. elements.json 元素数 > 0（不允许空屏）
  2. 元素数 == 图片/ PNG 数（无缺失）
  3. 屏文档图片引用全部可解析
  4. [--mcp <mg-pull目录>] MCP 元素树交叉核对：
     每个 MCP section（有内容）必须被 API 导出元素覆盖，防元素丢失

用法:
  python mg_checkcomplete.py --src <screens 目录> [--mcp <mg-pull 目录>]
退出码: 0=全部通过 / 1=有违规
"""
import argparse, glob, io, json, os, re, sys

def mcp_sections(frame_dir):
    """读 MCP sections.json → [{x,y,w,h,nodeCount}]。"""
    p = os.path.join(frame_dir, 'sections.json')
    if not os.path.exists(p): return []
    s = json.load(io.open(p, encoding='utf-8'))
    return s.get('sections') or s.get('result', {}).get('sections') or []

def overlaps(a, b):
    return not (a['x']+a['w'] <= b['x'] or b['x']+b['w'] <= a['x'] or a['y']+a['h'] <= b['y'] or b['y']+b['h'] <= a['y'])

def load_waived(path):
    """豁免清单（export-waiver.json）→ {(safe_id, 元素名)}；缺省/不可读 = 无豁免。"""
    if not path or not os.path.exists(path): return set()
    try:
        w = json.load(io.open(path, encoding='utf-8'))
    except ValueError:
        return set()
    return {(i.get('screenId'), i.get('element')) for i in w.get('items', [])}

def load_waived_offscreen(path):
    """豁免清单中 kind=='offscreen' 的条目 → {(safe_id, 元素名)}：设计本意的屏外内容（滚动列表后续项/分页图标），
    须带 reason 与证据；未登记的屏外元素仍由 mg_recheck 硬拦。"""
    if not path or not os.path.exists(path): return set()
    try:
        w = json.load(io.open(path, encoding='utf-8'))
    except ValueError:
        return set()
    return {(i.get('screenId'), i.get('element')) for i in w.get('items', []) if i.get('kind') == 'offscreen' and i.get('reason')}

def screen_gaps(sdir, waived=frozenset()):
    """按导出恒等式 元素 = 切片 + TEXT + 隐藏 + 失败 + 超时 核账。
    返回 (n, pngs, 缺口说明列表)。超时/失败元素必须在豁免清单里，否则算缺口。"""
    d = json.load(open(os.path.join(sdir, 'elements.json'), encoding='utf-8'))
    els = d['elements']
    n = len(els)
    img_dir = os.path.join(sdir, '图片')
    pngs = len([f for f in os.listdir(img_dir) if f.endswith('.png')]) if os.path.isdir(img_dir) else 0
    n_text = sum(1 for e in els if e.get('type') == 'TEXT')
    inv, fail, tmo = d.get('invisible', []), d.get('exportFailed', []), d.get('exportTimeout', [])
    safe = os.path.basename(sdir.rstrip('/' + chr(92)))
    unwaived = [e.get('name') for e in list(fail) + list(tmo) if (safe, e.get('name')) not in waived]
    gaps = []
    expected = n - n_text - len(inv) - len(fail) - len(tmo)
    if pngs != expected:
        gaps.append(f'切片账不平：元素 {n} − TEXT {n_text} − 隐藏 {len(inv)} − 失败 {len(fail)} − 超时 {len(tmo)} = {expected} ≠ 图片 {pngs}')
    if unwaived:
        gaps.append(f'导出失败/超时且无豁免登记 {len(unwaived)}: {unwaived[:4]}')
    if not os.path.isfile(os.path.join(sdir, '效果图.png')) and (safe, '效果图.png') not in waived:
        why = d.get('heroFailed')
        gaps.append('缺 效果图.png' + (f'（导出报错：{str(why)[:50]}）' if why else '') + '，无豁免登记')
    return n, pngs, gaps

def check_screen(sdir, waived=frozenset()):
    """检查单个屏目录（含 elements.json 与 图片/）。返回 (违规列表, 元素数)。"""
    problems = []
    ep = os.path.join(sdir, 'elements.json')
    if not os.path.exists(ep):
        return (['缺 elements.json'], -1)
    d = json.load(open(ep, encoding='utf-8'))
    # 元素树里本就没有 qt_ 的屏是组件切片帧（弹窗底框/进度条部件等），0 元素合法，不算空屏；
    # 只有「树里有、导出为 0」才是空屏
    if len(d['elements']) == 0 and (d.get('qtCount') or 0) > 0:
        problems.append('空屏：树内有元素但导出 0 元素')
    n, pngs, gaps = screen_gaps(sdir, waived)
    problems += gaps
    img_dir = os.path.join(sdir, '图片')
    # 屏文档引用可解析
    md_cands = [f for f in os.listdir(sdir) if f.endswith('.md') and '图标' not in f]
    if md_cands:
        md = open(os.path.join(sdir, md_cands[0]), encoding='utf-8').read()
        refs = re.findall(r'图片/([^\s`|]+\.png)', md)
        missing = [r for r in refs if not os.path.exists(os.path.join(img_dir, r))]
        if missing:
            problems.append(f'屏文档引用缺失 {len(missing)}: {missing[:3]}')
    return (problems, n)

def check_mcp(sdir, frame_dir, mcp_root):
    """MCP 元素树交叉核对：每个有内容的 section 必须被 API 元素覆盖。返回 (违规, 说明)。"""
    if not frame_dir: return ([], '')
    secs = mcp_sections(frame_dir)
    if not secs: return ([], '')
    ep = os.path.join(sdir, 'elements.json')
    if not os.path.exists(ep): return (['缺 elements.json'], '')
    mine = [{'x':e['x'],'y':e['y'],'w':e['w'],'h':e['h']} for e in json.load(open(ep, encoding='utf-8'))['elements']]
    uncovered = []
    for s in secs:
        if not (s.get('nodeCount') or 1): continue
        box = {'x': s.get('x') or 0, 'y': s.get('y') or 0, 'w': s.get('width') or 1, 'h': s.get('height') or 1}
        # section 在画布内且非背景类 → 需被覆盖
        if box['x'] < -1 or box['y'] < -1 or box['x'] >= 1024 or box['y'] >= 600: continue
        if box['w'] > 1030 and box['h'] > 610: continue  # 全画布 bg，不单独要求
        if not any(overlaps(box, m) for m in mine):
            uncovered.append(f"{s.get('name','?')[:12]}@({int(box['x'])},{int(box['y'])})")
    if uncovered:
        return ([f'MCP section 无元素覆盖 {len(uncovered)}: {uncovered[:4]}'], '')
    return ([], '')

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--mcp', default=None, help='mg-pull 目录（MCP 元素树交叉核对）')
    ap.add_argument('--waiver', default=None, help='export-waiver.json：已登记 UF 豁免的导出失败/超时元素')
    args = ap.parse_args()
    waived = load_waived(args.waiver)
    # 屏目录 → 对应 mg-pull frame 目录
    frame_by_safe = {}
    if args.mcp and os.path.isdir(args.mcp):
        fdir = os.path.join(args.mcp, 'frames')
        if os.path.isdir(fdir):
            for d in os.listdir(fdir):
                frame_by_safe[d] = os.path.join(fdir, d)
    bad = 0
    for root, dirs, files in os.walk(args.src):
        if 'elements.json' in files:
            problems, n = check_screen(root, waived)
            if args.mcp and frame_by_safe:
                safe = os.path.basename(root)
                fr = frame_by_safe.get(safe)
                if fr:
                    mcp_problems, _ = check_mcp(root, fr, args.mcp)
                    problems += mcp_problems
            if problems:
                bad += 1
                print(f'[x] {os.path.basename(root)}: {"; ".join(problems)}')
    if bad:
        print(f'[mg_checkcomplete] 违规 {bad} 屏（不允许空屏/缺失/元素丢失；豁免须登记）')
        sys.exit(1)
    print('[mg_checkcomplete] 全部通过：元素完整，无空屏/缺失/元素丢失')
    sys.exit(0)

if __name__ == '__main__':
    main()
