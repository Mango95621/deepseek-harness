#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""parsed_supplement_v3.py — 以 v3 深度语义面补充 parsed_ui_ue（ue 单落点）。

映射：25 个有效页（supplement-from-reverse 已甄别；6 个无设计稿承载页硬剔除）。
未定事实以〔待确认〕原位并入 ue 注记块（依据 source_code）；澄清子系统已于 2026-10-23 撤销。
ue 落点：§八.3 末尾追加「代码行为事实注记」块（≤6 条/页 + 弹窗行），带 file:line。
幂等：内容含「reverse v3 补充」标记的文件跳过。
红线：映射外屏零触碰；不新增屏/域/元素；坐标/图片不补。

用法：python3 parsed_supplement_v3.py [--apply]
"""
import glob
import json
import os
import re
import sys

WS = os.environ.get('YXSPEC_WORKSPACE', '.')
SEM = f'{WS}/project/design/uiue-reverse/semantics'
MARK = 'reverse v3 补充'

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
# 剔除（无设计稿承载，禁止借题新增）：dropdown/avm/backcar/productiontest/engineer

FAV_CATS = ('跳转', '操作', '显示条件')  # 澄清/正文优先类别


def esc(s):
    return str(s).replace('\n', ' ').replace('|', '\\|')


def pick_facts(facts, n):
    """优先 跳转/操作/显示条件，其次 事件刷新/形态/生命周期；每条截断防灌水。"""
    fav = [f for f in facts if f.get('category') in FAV_CATS]
    rest = [f for f in facts if f.get('category') not in FAV_CATS]
    return (fav + rest)[:n]


def main():
    apply = '--apply' in sys.argv
    n_page = n_ue = 0
    touched = []
    for page, (dom, deliv) in MAPPING.items():
        sp = f'{SEM}/{page}.json'
        if not os.path.exists(sp):
            continue
        sem = json.load(open(sp, encoding='utf-8'))
        facts = sem.get('ue_facts') or []
        dialogs = sem.get('dialogs') or []
        hits_ue = [h for h in glob.glob(f'{WS}/project/inputs/parsed_ui_ue/ue/{dom}/*{deliv}.md')
                   if not re.search(r'qb_' + re.escape(deliv) + r'_\d+\.md$', h)]
        if not hits_ue:
            continue
        ue_p = hits_ue[0]

        # ---- ue：注记块（源码事实，供对照；未定处〔待确认〕） ----
        ue_txt = open(ue_p, encoding='utf-8').read()
        if MARK not in ue_txt and facts:
            picks = pick_facts(facts, 6)
            lines = []
            for f in picks:
                cat = f.get('category', '')
                trigger = esc(f.get('trigger', ''))[:60]
                result = esc(f.get('result', ''))[:180]
                ev = esc(f.get('evidence', ''))
                lines.append(f'- [{cat}] {trigger}：{result}〔依据：源码 {ev}〕')
            for dlg in dialogs[:4]:
                lines.append(f'- [弹窗] {esc(dlg.get("name", ""))}：触发 {esc(dlg.get("trigger", ""))[:60]}；'
                             f'内容 {esc(dlg.get("content", ""))[:80]}〔依据：源码 {esc(dlg.get("evidence", ""))}〕')
            block = (f'\n### 代码行为事实注记（{MARK}，源码逆向页 {page}，供对照；以设计稿 _note/效果图为准）\n\n'
                     + '\n'.join(lines) + '\n')
            # 无「## 待确认」章与页脚锚（澄清子系统已撤销）→ 统一追加文末
            itbd = ue_txt.find('## 待确认')
            if itbd < 0:
                itbd = len(ue_txt)
            ue_txt = ue_txt[:itbd] + block + '\n' + ue_txt[itbd:]
            n_ue += 1
        if apply and MARK in ue_txt:
            open(ue_p, 'w', encoding='utf-8').write(ue_txt)
        if MARK in ue_txt:
            n_page += 1
            touched.append(page)
    mode = 'APPLY' if apply else 'DRY-RUN'
    print(f'[{mode}] 触及 {n_page} 屏：ue 注记块 {n_ue}')


if __name__ == '__main__':
    main()
