#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ue_variant_asset_coverage.py — 变体素材覆盖清单（哪些态有切图、哪些态没有、哪些声明与切图对不上）。

背景（已实测的固有事实）：
  · 切片是**节点级**导出的：每个 qt_ 节点一张 PNG（本帧实例），文件名 = 元素名，不带态后缀；
  · 元素 manifest 的 variant{set,current,all} 是 MasterGo **状态语义**元数据，不是素材清单；
  · 某个态只有在某张帧里被画出来（作为该帧的 current 且有切片）才有图。

本脚本把"声明态 ↔ 实际切图"对齐，产出机器可读 + 人可读两份清单，供下游（LVGL 还原、UI 契约、测试）
直接消费，不再各自用 md5 猜。

检查项：
  1. missing_state      声明了但全库从未作为任何帧 current 渲染的取值（= 无图态）
  2. variant_foreign    变体取值全部挂在同屏另一个元素名下（MasterGo 数据串味，如 auto ← defrost）
  3. variant_mixed      变体取值部分挂到别的元素（可能是合法设计，如气/电喇叭同组），仅提示
  4. current_conflict   「本帧」取值相同、但跨帧切图内容显著不同（本帧声明与实际切图不符）
  5. size_mismatch      切图像素尺寸既不是声明 w/h 的 2 倍、也不是 1 倍
  6. no_slice           带 variant 但 file 为空/文件缺失（设计稿隐藏节点）

用法（workspace 根目录）：
  python3 ue_variant_asset_coverage.py [--root project/inputs/parsed_ui_ue]
                                       [--out project/inputs/extracted/uiue]
                                       [--quiet]

产出（默认）：
  project/inputs/extracted/uiue/variant-asset-coverage.json   机读（下游读这个）
  project/inputs/extracted/uiue/variant-asset-coverage.md     人读（含澄清候选）
"""
import argparse
import glob
import hashlib
import json
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime

STATE_SUFFIX_RE = re.compile(r'_\d+$')
STRONG_PIXEL_DIFF = 0.02          # 显著像素差阈值（2% 像素）
PIXEL_TOL = 8                     # 单通道差值 > 8 记为不同像素


def read_json(p):
    try:
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def md5_of(p):
    try:
        with open(p, 'rb') as f:
            return hashlib.md5(f.read()).hexdigest()[:8]
    except OSError:
        return ''


def png_size(p):
    """读 PNG 像素尺寸（不依赖 Pillow：直接解析 IHDR，前 24 字节）。"""
    try:
        with open(p, 'rb') as f:
            head = f.read(24)
        if head[:8] != b'\x89PNG\r\n\x1a\n' or head[12:16] != b'IHDR':
            return None
        import struct
        return struct.unpack('>II', head[16:24])
    except OSError:
        return None


def pixel_diff(p1, p2):
    """返回 (差异像素占比, size1, size2)；需要 Pillow，缺失时返回 (None, s1, s2)。"""
    s1, s2 = png_size(p1), png_size(p2)
    if s1 and s2 and s1 != s2:
        return 1.0, s1, s2
    try:
        from PIL import Image, ImageChops
    except ImportError:
        return None, s1, s2
    try:
        a = Image.open(p1).convert('RGBA')
        b = Image.open(p2).convert('RGBA')
        if a.size != b.size:
            return 1.0, a.size, b.size
        d = ImageChops.difference(a, b).convert('L')
        hist = d.histogram()
        total = a.size[0] * a.size[1]
        changed = sum(hist[PIXEL_TOL + 1:])
        return (changed / total if total else 0.0), a.size, b.size
    except Exception:
        return None, s1, s2


def base_name(name):
    """去掉元素名末尾的实例序号：qt_page_2 → qt_page（仅用于归属判断）。"""
    return STATE_SUFFIX_RE.sub('', name or '').lower()


def belongs_to(value, element_name):
    """取值名是否属于该元素名（前缀互含即算）。"""
    v, e = (value or '').lower(), base_name(element_name)
    return bool(v and e and (v.startswith(e) or e.startswith(v)))


def build(root):
    """扫描 root 下全部屏，返回覆盖数据 dict。"""
    ui_dir = os.path.join(root, 'ui')
    screens = {}
    elements = {}
    issues = defaultdict(list)
    n_instances = 0
    n_variant_instances = 0

    for mf in sorted(glob.glob(os.path.join(ui_dir, '*', '*', 'manifest.json'))):
        screen_dir = os.path.relpath(os.path.dirname(mf), ui_dir).replace(os.sep, '/')
        screen_name = os.path.basename(os.path.dirname(mf))
        man = read_json(mf)
        els = man.get('elements') or []
        pic = os.path.join(os.path.dirname(mf), '图片')
        sibling_names = {e.get('name') for e in els if e.get('name')}
        screens[screen_dir] = {}

        for e in els:
            n_instances += 1
            name = e.get('name')
            if not name:
                continue
            fname = e.get('file')
            fp = os.path.join(pic, fname) if fname and fname != 'None' else None
            has_file = bool(fp and os.path.isfile(fp))
            px = png_size(fp) if has_file else None
            w, h = e.get('w'), e.get('h')

            # 尺寸异常（全部带图元素都查）
            if has_file and px and w and h:
                if px != (w * 2, h * 2) and px != (w, h):
                    issues['size_mismatch'].append({
                        'screen': screen_dir, 'element': name, 'file': fname,
                        'declared': [w, h], 'pixels': list(px),
                        'ratio': [round(px[0] / w, 3), round(px[1] / h, 3)],
                    })

            v = e.get('variant') or None
            if not v:
                continue
            n_variant_instances += 1
            declared = [x for x in (v.get('all') or []) if x]
            current = v.get('current') or ''
            el = elements.setdefault(name, {
                'sets': [], 'declared': [], 'rendered': [], 'missing': [],
                'screens': {}, 'anomalies': [],
            })
            if v.get('set') and v['set'] not in el['sets']:
                el['sets'].append(v['set'])
            for x in declared:
                if x not in el['declared']:
                    el['declared'].append(x)
            inst = {
                'current': current, 'file': fname, 'md5': md5_of(fp) if has_file else '',
                'pixels': list(px) if px else None,
                'declared': [w, h] if (w and h) else None,
            }
            el['screens'][screen_dir] = inst
            screens[screen_dir][name] = {'current': current, 'file': fname}
            if has_file and current and current not in el['rendered']:
                el['rendered'].append(current)

            # 变体元素无切图（隐藏节点留痕）
            if not has_file:
                issues['no_slice'].append({
                    'screen': screen_dir, 'element': name, 'current': current,
                    'declared': declared,
                })
                if 'no_slice' not in el['anomalies']:
                    el['anomalies'].append('no_slice')

            # 串味：取值全部挂在别的元素名下
            foreign = [x for x in declared if not belongs_to(x, name)]
            if foreign:
                sibs = sorted({s for s in sibling_names
                               if s and s != name and any(x.startswith(s) for x in declared)})
                if len(foreign) == len(declared) and sibs:
                    issues['variant_foreign'].append({
                        'screen': screen_dir, 'element': name,
                        'declared': declared, 'siblings': sibs, 'set': v.get('set'),
                    })
                    if 'variant_foreign' not in el['anomalies']:
                        el['anomalies'].append('variant_foreign')
                elif any(x not in foreign for x in declared):
                    issues['variant_mixed'].append({
                        'screen': screen_dir, 'element': name,
                        'declared': declared, 'foreign': foreign,
                    })
                    if 'variant_mixed' not in el['anomalies']:
                        el['anomalies'].append('variant_mixed')

    # 缺图态 + 本帧冲突（跨帧汇总）
    for name, el in elements.items():
        el['missing'] = sorted(set(el['declared']) - set(el['rendered']))
        el['rendered'] = sorted(set(el['rendered']))
        el['slice_variants'] = len(el['rendered'])

        # 同一 current 取值 → 多个 md5，按像素差异分级
        buckets = defaultdict(list)
        for screen_dir, inst in el['screens'].items():
            if inst['file'] and inst['md5']:
                buckets[inst['current']].append((screen_dir, inst))
        for current, items in buckets.items():
            if len({i['md5'] for _, i in items}) < 2:
                continue
            worst = None
            for i in range(len(items)):
                for j in range(i + 1, len(items)):
                    s1, a = items[i]
                    s2, b = items[j]
                    if a['md5'] == b['md5']:
                        continue
                    p1 = os.path.join(ui_dir, s1.replace('/', os.sep), '图片', a['file'])
                    p2 = os.path.join(ui_dir, s2.replace('/', os.sep), '图片', b['file'])
                    ratio, sz1, sz2 = pixel_diff(p1, p2)
                    if ratio is None:
                        ratio = 1.0 if (sz1 and sz2 and sz1 != sz2) else 0.0
                    if worst is None or ratio > worst['pixel_diff']:
                        worst = {'pixel_diff': round(ratio, 4), 'screens': [s1, s2],
                                 'pixels': [list(sz1) if sz1 else None, list(sz2) if sz2 else None]}
            if worst and (worst['pixel_diff'] >= STRONG_PIXEL_DIFF or
                          (worst['pixels'][0] and worst['pixels'][1] and
                           worst['pixels'][0] != worst['pixels'][1])):
                issues['current_conflict'].append({
                    'element': name, 'current': current,
                    'screens': sorted(s for s, _ in items),
                    'pixel_diff': worst['pixel_diff'], 'pixels': worst['pixels'],
                })
                if 'current_conflict' not in el['anomalies']:
                    el['anomalies'].append('current_conflict')

    # 汇总
    names_with_missing = [n for n, e in elements.items() if e['missing']]
    summary = {
        'screens': len(screens),
        'element_instances': n_instances,
        'variant_instances': n_variant_instances,
        'distinct_variant_names': len(elements),
        'declared_values': len({x for e in elements.values() for x in e['declared']}),
        'rendered_values': len({x for e in elements.values() for x in e['rendered']}),
        'names_with_missing_state': len(names_with_missing),
        'missing_state_values': sum(len(e['missing']) for e in elements.values()),
        'anomalies': {k: len(v) for k, v in sorted(issues.items())},
        'anomaly_names': {k: len({i['element'] for i in v}) for k, v in sorted(issues.items())},
    }
    return {
        'generated_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'root': root.replace('\\', '/'),
        'summary': summary,
        'elements': dict(sorted(elements.items())),
        'screens': dict(sorted(screens.items())),
        'issues': {k: v for k, v in sorted(issues.items())},
    }


def render_md(data, max_rows=200):
    s = data['summary']
    L = ['# 变体素材覆盖清单', '',
         f"> 生成时间：{data['generated_at']}　数据源：`{data['root']}`", '',
         '> **口径**：切片按帧、按节点导出（`<元素名>.png`，不带态后缀）；元素的 `variant` 是'
         '**状态语义**，不是素材清单。某个态只有在某张帧里被画出来（作为该帧 `current` 且有切片）才有图。',
         '',
         '## 总览', '',
         f"- 屏 {s['screens']} / 元素实例 {s['element_instances']} / 带变体实例 {s['variant_instances']}"
         f" / 变体元素名 {s['distinct_variant_names']}",
         f"- 声明取值 {s['declared_values']} / 有图取值 {s['rendered_values']}"
         f" / **无图取值 {s['declared_values'] - s['rendered_values']}**",
         f"- **存在无图态的元素名 {s['names_with_missing_state']} / {s['distinct_variant_names']}**"
         f"（无图取值合计 {s['missing_state_values']} 条，含同一取值在多个元素名下重复计）",
         '']

    if s['anomalies']:
        L += ['## 异常计数', '', '| 类型 | 条数 | 涉及元素 |', '| --- | --- | --- |']
        for k, n in s['anomalies'].items():
            L.append(f"| {k} | {n} | {s['anomaly_names'].get(k, 0)} |")
        L.append('')

    L += ['## 一、无图态（声明了但全库从未渲染）', '',
          '| 元素 | 变体集合 | 声明态 | 有图态 | 无图态 |', '| --- | --- | --- | --- | --- |']
    rows = [(n, e) for n, e in data['elements'].items() if e['missing']]
    for n, e in rows[:max_rows]:
        L.append(f"| {n} | {'、'.join(e['sets'])} | {len(e['declared'])} | {len(e['rendered'])} | "
                 f"{'、'.join(e['missing'])} |")
    if len(rows) > max_rows:
        L.append(f"| … | | | | 其余 {len(rows) - max_rows} 个元素见 JSON |")
    L.append('')

    def issue_table(key, title, cols):
        items = data['issues'].get(key) or []
        L.extend([f'## {title}', ''])
        if not items:
            L.extend(['（无）', ''])
            return
        L.append('| ' + ' | '.join(cols) + ' |')
        L.append('|' + ' --- |' * len(cols))
        for it in items[:max_rows]:
            L.append('| ' + ' | '.join(str(it.get(c, '')) for c in cols) + ' |')
        if len(items) > max_rows:
            L.append(f"| … 其余 {len(items) - max_rows} 条见 JSON |" + ' |' * (len(cols) - 1))
        L.append('')

    issue_table('variant_foreign', '二、变体取值挂在别的元素名下（串味，需澄清）',
                ['element', 'declared', 'siblings', 'screen'])
    issue_table('current_conflict', '三、本帧取值相同但切图显著不同（本帧声明不可信）',
                ['element', 'current', 'pixel_diff', 'screens'])
    issue_table('size_mismatch', '四、切图尺寸不是声明尺寸的 2 倍（导出/声明异常）',
                ['screen', 'element', 'declared', 'pixels', 'ratio'])
    issue_table('no_slice', '五、带变体但无切图（设计稿隐藏节点）',
                ['screen', 'element', 'current'])

    L += ['## 六、用法', '',
          '- 取图规则：某态要取图，只能去「该屏 `current` = 该态」的屏目录里找同名 `<元素名>.png`；查不到 = 无图。',
          '- 无图态的处理：按设计自有配色重着色 / 自绘叠层 / 登记返修（见 LVGL 还原技能 `ue-state-coverage.md`）。',
          '- 下游勿再用 md5 猜态：直接读本清单 JSON 的 `elements.<名>.rendered` / `missing`。', '']
    return '\n'.join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--root', default='project/inputs/parsed_ui_ue')
    ap.add_argument('--out', default='project/inputs/extracted/uiue')
    ap.add_argument('--json-name', default='variant-asset-coverage.json')
    ap.add_argument('--md-name', default='variant-asset-coverage.md')
    ap.add_argument('--quiet', action='store_true')
    a = ap.parse_args()

    if not os.path.isdir(os.path.join(a.root, 'ui')):
        print(f'ui 目录不存在: {a.root}/ui')
        return 2
    data = build(a.root)
    os.makedirs(a.out, exist_ok=True)
    jp = os.path.join(a.out, a.json_name)
    mp = os.path.join(a.out, a.md_name)
    with open(jp, 'w', encoding='utf-8', newline='') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write('\n')
    with open(mp, 'w', encoding='utf-8', newline='') as f:
        f.write(render_md(data) + '\n')
    if not a.quiet:
        s = data['summary']
        print(f"[variant-coverage] 屏 {s['screens']} / 变体元素 {s['distinct_variant_names']} / "
              f"无图态元素 {s['names_with_missing_state']} / 异常 "
              + '、'.join(f'{k}={v}' for k, v in s['anomalies'].items()))
        print(f'  → {jp}\n  → {mp}')
    return 0


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass
    sys.exit(main())
