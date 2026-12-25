#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""normalize_slices.py —— 切图倍率校正入库(元素表尺寸 = 唯一真值)

背景(打样实证):MasterGo 导出的切图倍率混杂——同域内部分 2x(状态栏图标 120x120)、
部分 1x(qt_bg 1024x600)并存。禁止用任何尺寸阈值(如 w>=160)猜测倍率;
必须逐张以元素表声明的 w×h 为真值校正:
  PNG == 真值        → 原样入库
  PNG == 真值 × 2    → LANCZOS 降采样
  其他(含透明边裁剪)→ 强缩到真值,登记返修
同名不同内容(md5 异)是状态切图语义,必须 _on/_off 等显式后缀命名,禁止同名覆盖。

用法:
  python3 normalize_slices.py --uiue <parsed_ui_ue域目录> --out <工程ui/images目录> \
      [--auth-first 屏目录名,屏目录名...]   # 权威屏优先(同名异图时以权威屏版本为准)

输出:入库统计 + 倍率分布 + 同名异图冲突清单(应转人工/返修)。
"""

import argparse
import hashlib
import os
import re
from collections import Counter
from pathlib import Path

from PIL import Image

ROW_RE = re.compile(
    r'\| (qt_[^|]+?) \| \w+ \| `图片/([^|`]+?\.png)` \| \(([-\d]+),([-\d]+)\) \| (\d+)x(\d+)')


def truth_table(uiue: Path):
    """全部屏元素表 → {切图名: 真值(w,h)}(同名取众数;尺寸冲突单独报)。"""
    sizes = {}
    for s in sorted(os.listdir(uiue)):
        md = uiue / s / (s + '.md')
        if not md.exists():
            continue
        for m in ROW_RE.finditer(md.read_text(encoding='utf-8')):
            name = m.group(2).strip().replace(' ', '_').removesuffix('.png')
            sizes.setdefault(name, []).append((int(m.group(5)), int(m.group(6))))
    conflicts = {n: dict(Counter(v)) for n, v in sizes.items() if len(set(v)) > 1}
    truth = {n: Counter(v).most_common(1)[0][0] for n, v in sizes.items()}
    return truth, conflicts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--uiue', required=True, help='parsed_ui_ue 域目录(如 .../ui/qa_收音机)')
    ap.add_argument('--out', required=True, help='LVGL Pro 工程 images 目录')
    ap.add_argument('--auth-first', default='',
                    help='逗号分隔的权威屏目录名(同名异图时其版本优先)')
    args = ap.parse_args()
    uiue, out = Path(args.uiue), Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    truth, conflicts = truth_table(uiue)
    assert truth, '真值表为空:检查域目录/元素表格式'

    auth = [s for s in args.auth_first.split(',') if s]
    order = auth + sorted(s for s in os.listdir(uiue) if s not in auth)
    stat, conflicts_named, md5_seen = Counter(), [], {}
    for s in order:
        d = uiue / s / '图片'
        if not d.exists():
            continue
        for p in sorted(d.glob('*.png')):
            name = p.stem.replace(' ', '_')
            tw, th = truth.get(name, (None, None))
            im = Image.open(p).convert('RGBA')
            if (tw, th) != (None, None) and im.size != (tw, th):
                im = im.resize((tw, th), Image.LANCZOS)
                stat['校正(降采样/强缩)'] += 1
            else:
                stat['原样'] += 1
            h = hashlib.md5(im.tobytes()).hexdigest()
            if name in md5_seen and md5_seen[name][0] != h:
                conflicts_named.append((name, s))          # 同名异图:需显式状态命名
                continue
            if name not in md5_seen:
                im.save(out / f'{name}.png')
                md5_seen[name] = (h, s)
            got = Image.open(out / f'{name}.png').size
            assert (tw, th) == (None, None) or got == (tw, th), f'{name}: {got} != {(tw,th)}'

    print(f'入库 {len(md5_seen)} 张 | {dict(stat)}')
    if conflicts_named:
        print(f'⚠ 同名异图 {len(conflicts_named)} 处(需 _on/_off 显式状态命名,已跳过后到者):')
        for n, s in conflicts_named[:10]:
            print(f'  {n} @ {s}')


if __name__ == '__main__':
    main()
