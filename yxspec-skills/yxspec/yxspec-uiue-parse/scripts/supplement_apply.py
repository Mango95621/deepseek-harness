#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""supplement_apply.py — supplement-from-reverse 补充执行器（阶段5）。

口径（step-12）：
- 只补 parsed_ui_ue 已有屏（31 页映射表硬编码，映射核对 31/31 通过）；
- 只补「元素语义/动态性/界面跳转」的代码事实缺口，落点：
  ① ue §六 界面跳转表尾追加「代码跳转事实」行（navNotes，带〔依据：源码 file:line〕）；
  ② ue §八.3 追加「机制注记」行（sections 中消息订阅/状态机机制，带依据）；
- 坐标与图片一律不补；不新增屏/域/元素；幂等（已含「reverse supplement」标记的屏跳过）；
- 补充行以「代码跳转事实（reverse supplement）」为锚，红线机检 --touched 传全部 31 屏。

用法：python3 supplement_apply.py [--dry-run]
"""
import glob
import json
import os
import re
import sys

WS = os.environ.get('YXSPEC_WORKSPACE', '.')
SEM = f'{WS}/project/design/uiue-reverse/semantics'

MAPPING = {
    'radio': ('qa_收音机', '收音机-FM'), 'radiofavorite': ('qa_收音机', '收音机-喜欢列表'),
    'usbaudio': ('qa_音乐', 'USB音乐-播放'), 'usbaudiolist': ('qa_音乐', 'USB音乐-列表'),
    'btmusic': ('qa_音乐', '蓝牙音乐'), 'video': ('qa_视频', '视频-播放'), 'videolist': ('qa_视频', '视频-列表'),
    'picture': ('qa_图片', '图片-播放'), 'picturemenu': ('qa_图片', '图片'),
    'btphone': ('qa_蓝牙电话', '蓝牙电话-蓝牙未连接'), 'btphonecall': ('qa_蓝牙电话', '蓝牙电话-通话记录-所有通话'),
    'setting': ('qa_设置', '设置-亮度设置'), 'vinsetting': ('qa_工程模式', '工程模式-VIN设置'),
    'acselfcheck': ('qa_工程模式', '工程模式-空调自检'), 'factorycfg': ('qa_工程模式', '工程模式-出厂配置'),
    'faultcode': ('qa_工程模式', '工程模式-空调故障'),
    'manual': ('qa_用户手册', '用户手册-内容浏览状态'), 'manualdir': ('qa_用户手册', '用户手册-目录'),
    'home': ('qa_主页', 'home'), 'main': ('qa_主页', 'home'), 'ac': ('qa_空调', '空调-吹头'),
    'ecaboutpage': ('qa_手机互联', '手机互联'), 'eclinkpage': ('qa_手机互联', '手机互联'),
    'ecprepare': ('qa_手机互联', '手机互联'), 'virtualpage': ('qa_主页', 'home'),
}
# 剔除（设计稿 220 屏无对应屏，红线「禁止借题新增」——匹配不上的一律跳过）：
#   dropdown(下拉控制中心)/avm|backcar(倒车影像)/
#   productiontest(工装产测)/engineer(工程调试页) —— 6 页无设计稿承载，不补充。

MARK = 'reverse supplement'


def esc(s):
    """表格单元格内的换行/竖线转义。"""
    return str(s).replace('\n', ' ').replace('|', '\\|')


def main():
    dry = '--dry-run' in sys.argv
    n_screen = n_nav = n_mech = 0
    touched = []
    for page, (dom, deliv) in MAPPING.items():
        sp = f'{SEM}/{page}.json'
        if not os.path.exists(sp):
            continue
        sem = json.load(open(sp, encoding='utf-8'))
        hits = [h for h in glob.glob(f'{WS}/project/inputs/parsed_ui_ue/ue/{dom}/*{deliv}.md')
                if not re.search(r'qb_' + re.escape(deliv) + r'_\d+\.md$', h)]
        if not hits:
            print(f'  跳过 {page}: 无主屏文件')
            continue
        p = hits[0]
        txt = open(p, encoding='utf-8').read()
        if MARK in txt:
            continue  # 幂等
        additions_nav = []
        for n in sem.get('navNotes', []):
            if n.get('source', '').startswith('inventory.'):
                continue  # 元注记不进正文
            additions_nav.append(f"| 代码跳转事实（{MARK}）：{esc(n.get('desc', ''))} | 〔依据：源码 {esc(n.get('source', ''))}〕 |")
        # 机制注记：sections 的 dynamics 中含消息订阅/状态机描述
        additions_mech = []
        for s in sem.get('sections', []):
            dyn = str(s.get('dynamics', ''))
            if ('消息' in dyn or '订阅' in dyn or '状态机' in dyn or 'GotoView' in dyn) and dyn != '—':
                additions_mech.append(f"- {esc(s.get('name', ''))}机制（{MARK}）：{esc(dyn)}〔依据：源码 {esc(sem.get('_src', '见语义面 semantics/{page}.json'))}〕")
        if not additions_nav and not additions_mech:
            continue
        # 注入 §六：找「## 六、界面跳转」表尾（下一个空行+## 七 前）
        if additions_nav:
            i6 = txt.find('## 六、界面跳转')
            i7 = txt.find('## 七、溯源')
            if i6 >= 0 and i7 > i6:
                seg = txt[i6:i7]
                # 表尾 = 段内最后一个以 | 开头的行之后
                lines = seg.rstrip().split('\n')
                last_table = max(i for i, l in enumerate(lines) if l.startswith('|'))
                lines.insert(last_table + 1, '\n'.join(additions_nav))
                txt = txt[:i6] + '\n'.join(lines) + '\n\n' + txt[i7:]
                n_nav += len(additions_nav)
        # 注入 §8.3 末尾（## 待确认 前）
        if additions_mech:
            i83 = txt.find('### 8.3')
            itbd = txt.find('## 待确认')
            if i83 >= 0 and itbd > i83:
                seg = txt[i83:itbd].rstrip()
                txt = txt[:i83] + seg + '\n' + '\n'.join(additions_mech) + '\n\n' + txt[itbd:]
                n_mech += len(additions_mech)
        if not dry:
            open(p, 'w', encoding='utf-8').write(txt)
        n_screen += 1
        touched.append(os.path.relpath(p, WS))
    print(f'[{"DRY-RUN" if dry else "APPLY"}] 补充 {n_screen} 屏：跳转事实 {n_nav} 行 + 机制注记 {n_mech} 行')
    if not dry:
        json.dump({'touched': touched, 'nav_lines': n_nav, 'mech_lines': n_mech},
                  open(f'{WS}/project/traceability/uiue-parse/supplement-touched.json', 'w', encoding='utf-8'),
                  ensure_ascii=False, indent=1)
        print(f'  touched 清单 → supplement-touched.json（{len(touched)} 屏）')


if __name__ == '__main__':
    main()
