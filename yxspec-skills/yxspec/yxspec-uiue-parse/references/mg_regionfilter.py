# -*- coding: utf-8 -*-
"""mg_regionfilter.py — 区域内容过滤：剔除"帧对应区域无内容"（不渲染）的元素
规则：
  1. 全屏元素(w>=1000,h>=580)豁免（bg 类）
  2. 元素 bbox 对应帧区域内容占比 < 阈值 → 该元素没渲染 → 剔除
  3. 全透明导出（empty）→ 剔除
用法: python mg_regionfilter.py <screens_dir> [--threshold 0.03] [--dry]
"""
import json, os, io, sys
import numpy as np
from PIL import Image
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

def region_content(eff, x, y, w, h):
    """帧 bbox 区域内容占比：与区域主色差>40 或亮度>60 的像素比例"""
    H, W = eff.shape[:2]
    x0, y0, x1, y1 = max(0,x), max(0,y), min(W,x+w), min(H,y+h)
    if x1 <= x0 or y1 <= y0: return 0.0
    r = eff[y0:y1, x0:x1].astype(int)
    dom = np.median(r.reshape(-1,3), axis=0)
    diff = np.abs(r - dom).mean(axis=2)
    bright = r.mean(axis=2)
    return float(((diff > 40) | (bright > 60)).mean())

def filter_screen(sdir, threshold):
    ep = os.path.join(sdir, 'elements.json')
    eff_p = os.path.join(sdir, '效果图.png')
    if not os.path.exists(ep) or not os.path.exists(eff_p): return None
    eff = np.array(Image.open(eff_p).convert('RGB'))
    # 帧级内容（非黑占比）：判断该帧是否整体为"暗底简单屏"
    nb = float(((eff.astype(int).sum(axis=2)) > 60).mean())
    dark_frame = nb < 0.12
    els = json.load(open(ep, encoding='utf-8'))['elements']
    remove = []
    for e in els:
        if e['w'] >= 1000 and e['h'] >= 580: continue
        if e['w'] < 2 or e['h'] < 2: continue
        content = region_content(eff, e['x'], e['y'], e['w'], e['h'])
        if content < threshold:
            remove.append((e['idx'], e['file'], e['name'], round(content, 3)))
        elif dark_frame and (e['w'] > 150 or e['h'] > 150) and content < 0.2:
            # 暗底简单屏上的大尺寸稀疏元素（表盘/蒙版组）→ 不渲染
            remove.append((e['idx'], e['file'], e['name'], round(content, 3)))
    return remove

def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    if not args:
        print('用法: mg_regionfilter.py <screens 目录> [--threshold F] [--dry]（路径必填，基线不内置机器路径）')
        return 2
    root = args[0]
    threshold = 0.03
    if '--threshold' in sys.argv:
        threshold = float(sys.argv[sys.argv.index('--threshold')+1])
    dry = '--dry' in sys.argv
    total_rm = 0; screens_done = 0
    for d in sorted(os.listdir(root)):
        sdir = os.path.join(root, d)
        if not os.path.isdir(sdir): continue
        rm = filter_screen(sdir, threshold)
        if rm is None: continue
        screens_done += 1
        total_rm += len(rm)
        if not dry:
            # 执行：更新 elements.json、删图片
            ep = os.path.join(sdir, 'elements.json')
            data = json.load(open(ep, encoding='utf-8'))
            remove_idx = {r[0] for r in rm}
            keep = [e for e in data['elements'] if e['idx'] not in remove_idx]
            # 重编号
            for i, e in enumerate(keep): e['idx'] = i
            data['elements'] = keep
            json.dump(data, open(ep, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
            for r in rm:
                fp = os.path.join(sdir, '图片', r[1])
                if os.path.exists(fp): os.remove(fp)
        if rm:
            print(f'  {d}: 剔 {len(rm)} 个')
            for r in rm[:8]: print(f'      {r[1]:26s} {str(r[2])[:14]!r} content={r[3]}')
    print(f'---\n处理 {screens_done} 屏, 共剔 {total_rm} 个' + (' (dry)' if dry else ''))

if __name__ == '__main__':
    main()
