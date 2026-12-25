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

def check_screen(sdir):
    """检查单个屏目录（含 elements.json 与 图片/）。返回 (违规列表, 元素数)。"""
    problems = []
    ep = os.path.join(sdir, 'elements.json')
    if not os.path.exists(ep):
        return (['缺 elements.json'], -1)
    top = json.load(open(ep, encoding='utf-8'))
    els = top.get('elements') or []
    # 切片口径：只数真实导出切片（有 file 字段）；TEXT/隐藏条目为信息项不产图
    # （导出器恒等式：qt_ 计 = 切片 + TEXT + 隐藏 + 失败 + 超时）
    n = len([e for e in els if e.get('file')])
    # 空屏判据排除设计侧真空容器（qtCount=0：上游本无 qt_ 元素，非导出缺失）
    if n == 0 and (top.get('qtCount') is None or top.get('qtCount') > 0):
        problems.append('空屏：0 元素')
    # 图片计数
    img_dir = os.path.join(sdir, '图片')
    pngs = len([f for f in os.listdir(img_dir) if f.endswith('.png')]) if os.path.isdir(img_dir) else 0
    if n != pngs:
        problems.append(f'元素 {n} ≠ 图片 {pngs}')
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
    args = ap.parse_args()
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
            problems, n = check_screen(root)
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
        print(f'[mg_checkcomplete] 违规 {bad} 屏（不允许空屏/缺失/元素丢失）')
        sys.exit(1)
    print('[mg_checkcomplete] 全部通过：元素完整，无空屏/缺失/元素丢失')
    sys.exit(0)

if __name__ == '__main__':
    main()
