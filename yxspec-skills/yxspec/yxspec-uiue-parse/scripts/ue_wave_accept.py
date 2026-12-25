#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ue_wave_accept.py — UE 文档波次验收机检（五节结构 · 模板 templates/uiue-ue-template.md 的确定性检查）。

用法（workspace 根目录）：python3 ue_wave_accept.py [--root project/inputs/parsed_ui_ue] [--dom qa_音乐,qa_图片,...]
缺省验收 parsed_ui_ue/ue 全部大仓（`_` 前缀目录为公共件，跳过）。

检查项（逐屏）：
  A 结构：常规屏五节齐全且有序（一 界面分区 / 二 可见元素 / 三 显示条件 / 四 用户操作 / 五 界面跳转）；
         别名文档带「同构主屏」链（目标存在）与「## 本屏差异」；页头标识 UE_P<域>_<序>
  B 元素覆盖：manifest 每个元素名都在 §二 出现（别名文档随主屏）
  B2 变体状态：manifest 元素的 variant（集合/本帧取值/全部取值）以逐字标记〔变体：集合｜本帧：x｜全部：a/b〕出现
  C 设计注：note_join element_notes 每条唯一原文以〔设计注：原文〕出现（别名文档可由主屏承载）；
         screen_notes 原文照录；unmatched 非空时正文须有〔待确认〕承接
  D 骨架残留：🟨 / （待填） / <一句话界面说明>
  E 动态铁律：整格仅「动态（…）」标签（无显示规则细节）
  F 关联 UI 链接目标存在
  G 旧结构残留：ASCII 布局图 / 元素 id 列（UE_P…_eNNN）/ 七、溯源 / 八、元素动态 / ## 待确认 章 /
         正文裸「待澄清」字样、「待确认」未用规范标记〔待确认〕包裹
  H 变体素材一致性（口径见 variant-asset-coverage.json，先跑 ue_variant_asset_coverage.py）：
         H1 串味：变体取值全部挂在同屏另一元素名下（如 auto ← defrost）而正文无〔待确认〕→ 失败
         H2 本帧冲突 / H3 切图尺寸异常 → 只打印告警，逐条见覆盖清单，不判失败
"""
import argparse
import glob
import json
import os
import re
import sys

SECTIONS = ['## 一、界面分区', '## 二、可见元素', '## 三、显示条件', '## 四、用户操作', '## 五、界面跳转']
LEGACY = [(re.compile(r'^## 七、溯源', re.M), '残留「七、溯源」'),
          (re.compile(r'^## 八、', re.M), '残留「八、元素动态与状态说明」'),
          (re.compile(r'^## 待确认', re.M), '残留「## 待确认」章'),
          (re.compile(r'^```', re.M), '残留 ASCII 布局图 / 代码块'),
          (re.compile(r'\| 元素id \||UE_P\d+_\d+(?:_\d+)?_e\d{3}'), '残留元素 id 列 / id 引用'),
          (re.compile(r'待澄清|(?<!〔)(?<!命名)待确认(?![〕：])'), '正文裸「待澄清/待确认」字样（未定事实须用规范标记〔待确认〕包裹）')]
ALIAS_RE = re.compile(r'\*\*同构主屏\*\*：\[[^\]]+\]\(([^)]+)\)')


def read(p):
    with open(p, encoding='utf-8') as f:
        return f.read().replace('\r\n', '\n')


def _common_txt(root):
    try:
        return read(f'{root}/ue/_公共/状态栏.md')
    except OSError:
        return ''


def section(text, title):
    m = re.search(r'^## %s\n(.*?)(?=^## |\Z)' % re.escape(title), text, re.S | re.M)
    return m.group(1) if m else ''


def jload(p):
    try:
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def accept(root, screen_path, errors, warnings=None, coverage=None):
    warnings = warnings if warnings is not None else []
    name = os.path.basename(screen_path)[:-3]
    dom_code = name[:2]
    qa = os.path.basename(os.path.dirname(screen_path))
    txt = read(screen_path)
    err = errors.setdefault(name, [])
    ma = ALIAS_RE.search(txt)
    canon_txt = ''
    # A 结构
    if ma:
        cp = os.path.normpath(os.path.join(os.path.dirname(screen_path), ma.group(1)))
        if not os.path.exists(cp):
            err.append(f'同构主屏链接失效: {ma.group(1)}')
        else:
            canon_txt = read(cp)
        if '## 本屏差异' not in txt:
            err.append('别名文档缺「## 本屏差异」')
    else:
        pos = [txt.find(s) for s in SECTIONS]
        for s, i in zip(SECTIONS, pos):
            if i < 0:
                err.append(f'缺节 {s}')
        if all(i >= 0 for i in pos) and pos != sorted(pos):
            err.append('章节顺序错乱')
    if f'UE_P{dom_code}_' not in txt[:800]:
        err.append('页头无 UE_P 标识')
    md = re.search(r'本屏 (\d+) 元素单元', txt[:800])
    if md is None:
        err.append('页头无「本屏 N 元素单元」')
    mc = re.search(r'\[([^\]]+-澄清\.md)\]\(([^)]+)\)', txt)
    if mc:
        err.append('残留澄清链接（澄清子系统已撤销，须删除页头/页脚澄清链接）')
    # B 元素覆盖
    man = jload(f'{root}/ui/{qa}/{name}/manifest.json').get('elements') or []
    sec2 = section(canon_txt if ma else txt, '二、可见元素')
    if ma:
        sec2 += section(txt, '二、可见元素')
    if md and man and int(md.group(1)) != len(man):
        err.append(f'页头元素数 {md.group(1)} != manifest {len(man)}')
    miss = sorted({e['name'] for e in man if e.get('name') and e['name'] not in sec2})
    if miss:
        err.append(f'§二 未覆盖 manifest 元素 {len(miss)} 个: {"、".join(miss[:6])}')
    # B2 组件变体状态（MasterGo 一手数据）：manifest 里带 variant 的元素，其变体集合/本帧取值/全部取值须以逐字标记
    #    〔变体：<集合>｜本帧：<取值>｜全部：<v1>/<v2>〕写进 UE（状态栏公共件折叠行豁免；别名文档随主屏）
    vtags = set()
    for e in man:
        v = e.get('variant')
        if not v or re.match(r'^qt_(?:icon_)?i?status_|^qt_i?status_', e.get('name') or ''):
            continue
        vtags.add(f"〔变体：{v.get('set')}｜本帧：{v.get('current')}｜全部：{'/'.join(v.get('all') or [])}〕")
    vpool = txt + canon_txt
    # 「全部：a/b」的斜杠两侧允许有空格（写成 a / b 也认），其余逐字
    vpool_n = re.sub(r'\s*/\s*', '/', vpool)
    vmiss = sorted(tg for tg in vtags if tg not in vpool and tg not in vpool_n)
    if vmiss:
        err.append(f'变体状态未落 {len(vmiss)} 条: {vmiss[0]}' + (' …' if len(vmiss) > 1 else ''))
    # H 变体素材一致性（清单见 project/inputs/extracted/uiue/variant-asset-coverage.json）
    #   H1 串味：取值全部挂在同屏另一个元素名下（如 auto ← defrost）。正文已写该元素变体标记却没〔待确认〕→ 失败
    foreign = []
    names = [e.get('name') for e in man if e.get('name')]
    for e in man:
        v, nm = e.get('variant') or {}, e.get('name') or ''
        declared = [x for x in (v.get('all') or []) if x]
        if not declared or not nm:
            continue
        base = re.sub(r'_\d+$', '', nm).lower()
        if any(x.lower().startswith(base) or base.startswith(x.lower()) for x in declared):
            continue
        if any(o != nm and any(x.startswith(o) for x in declared) for o in names if o):
            if f'〔变体：{nm}｜' in vpool:
                foreign.append(nm)
    if foreign and '〔待确认：' not in txt:
        err.append(f'变体取值挂在别的元素名下但无〔待确认〕: {"、".join(sorted(set(foreign))[:4])}')
    if coverage:
        screen_key = f'{qa}/{name}'
        conflicts = sorted({i['element'] for i in (coverage.get('issues') or {}).get('current_conflict') or []
                            if screen_key in (i.get('screens') or [])})
        if conflicts:
            warnings.append(f'{name}: 本帧取值与切图冲突（人工核对/补〔待确认〕）: {"、".join(conflicts[:4])}')
        for it in (coverage.get('issues') or {}).get('size_mismatch') or []:
            if it.get('screen') == screen_key:
                warnings.append(f'{name}: 切图尺寸非声明 2 倍 {it.get("element")} '
                                f'{it.get("declared")}→{it.get("pixels")}')
    # C 设计注
    nj = jload(f'{root}/ui/{qa}/{name}/note_join.json')
    # 状态栏公共件的设计注统一放在 ue/_公共/状态栏.md（逐屏折叠行只列元素名），一并计入比对池
    pool = txt + canon_txt + _common_txt(root)

    def fold(s):
        """设计注原文可含换行：写进 markdown 表格行必须折成单个空格，比对时两侧同样折叠（其余字符逐字不动）。"""
        return re.sub(r'\r?\n', ' ', s or '')
    pool_f = fold(pool)
    for item in sorted({i['text'] for v in nj.get('element_notes', {}).values() for i in v}):
        if f'〔设计注：{item}〕' not in pool and f'〔设计注：{fold(item)}〕' not in pool_f:
            err.append(f'设计注未落: {item}')
    for item in nj.get('screen_notes', []):
        fi = fold(item)
        if f'〔设计注：{item}〕' not in pool and f'`{item}`' not in pool and item not in pool \
                and f'〔设计注：{fi}〕' not in pool_f and fi not in pool_f:
            err.append(f'屏级备注未照录: {item}')
    # unmatched（宿主不在 manifest 的备注）属 MasterGo 数据错挂：须在正文以〔待确认：…〕登记冲突，不得静默丢弃
    if nj.get('unmatched') and '〔待确认：' not in txt and '〔待确认〕' not in txt:
        err.append('有 unmatched 备注但正文无〔待确认：冲突说明〕登记')
    # 泛泛占位：不带冲突说明的〔待确认〕已作废（MasterGo 没写的不写、不放占位）
    if '〔待确认〕' in txt:
        err.append('泛泛〔待确认〕占位已作废：MasterGo 没写的不写；数据冲突才用〔待确认：<冲突>〕')
    # D 骨架残留
    if '🟨' in txt:
        err.append('残留 🟨')
    if '（待填）' in txt or '<一句话界面说明>' in txt:
        err.append('残留骨架占位')
    # E 动态铁律
    for m2 in re.finditer(r'^\|.*\|\s*\*{0,2}动态（[^）*]*）\*{0,2}\s*\|\s*$', txt, re.M):
        err.append(f'动态仅标签: {m2.group(0)[:60]}')
    # F 关联 UI 链
    mu = re.search(r'\[([^\]]+)\]\((\.\./\.\./ui/[^)]+\.md)\)', txt)
    if not mu:
        err.append('页头无关联 UI 链接')
    elif not os.path.exists(os.path.normpath(os.path.join(os.path.dirname(screen_path), mu.group(2)))):
        err.append(f'关联 UI 链接失效: {mu.group(2)}')
    # G 旧结构残留
    for rx, msg in LEGACY:
        if rx.search(txt):
            err.append(msg)
    if not err:
        del errors[name]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--root', default='project/inputs/parsed_ui_ue')
    ap.add_argument('--dom', default='')
    ap.add_argument('--coverage', default='project/inputs/extracted/uiue/variant-asset-coverage.json',
                    help='变体素材覆盖清单（ue_variant_asset_coverage.py 产出）；不存在则只跑 H1 串味检查')
    a = ap.parse_args()
    ue = f'{a.root}/ue'
    if not os.path.isdir(ue):
        print(f'ue 目录不存在: {ue}')
        return 2
    coverage = jload(a.coverage) if a.coverage and os.path.isfile(a.coverage) else None
    if coverage is None:
        print(f'[warn] 未找到覆盖清单 {a.coverage}，H2/H3 跳过（先跑 ue_variant_asset_coverage.py）')
    doms = a.dom.split(',') if a.dom else sorted(d for d in os.listdir(ue)
                                                 if os.path.isdir(f'{ue}/{d}') and not d.startswith('_'))
    errors, warnings, n = {}, [], 0
    for qa in doms:
        for p in sorted(glob.glob(f'{ue}/{qa.strip()}/*.md')):
            if os.path.basename(p).startswith('_'):
                continue
            accept(a.root, p, errors, warnings, coverage)
            n += 1
    bad = sum(len(v) for v in errors.values())
    print(f'验收 {n} 屏 / 问题 {bad} 处 / 涉及 {len(errors)} 屏')
    for name, errs in sorted(errors.items()):
        for e in errs:
            print(f'  ✗ {name}: {e}')
    if warnings:
        print(f'告警 {len(warnings)} 处（不判失败，逐条见 variant-asset-coverage.md）')
        for w in warnings:
            print(f'  ⚠ {w}')
    return 1 if errors else 0


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass
    sys.exit(main())
