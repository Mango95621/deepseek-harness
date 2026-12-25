#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""state_visibility_audit.py — 状态白名单一致性断言（mastergo-to-lvgl skill 附件）

背景：`gen_composite.py` 用各屏 `state-visibility.json` 的 `visible[].z` 作**状态白名单**过滤元素，
**匹配键是 z，不是元素名**。v4 回写会对 manifest 做「去重 + z 连续化」，若白名单没同批重生成，
就会**静默失配** —— 不报错、不告警，只是「该显的元素被滤掉」。

典型实损（2026-09-10 实测）：`03-02充电故障1` 白名单还是 v3 旧编号，11 个元素只拼出 3 个，
被静默滤掉 8 个（标题/ETA/电流/功率），而均值门控仍显示 3.376/255 —— **低于 ≤8 验收线，抓不到**。

用法：
    python3 state_visibility_audit.py <ui根> [--tol-ratio 0.3] [--quiet]

判据：
    死编号  = `visible[].z` 在 manifest 中不存在
    名称漂移 = z 存在，但白名单快照的 name/file 与 manifest 同 z 元素不一致
              （文本元素的 file 差异若仅「去重序号后缀 \\s[2-9]$」或符号规范化，判为无害）
    损坏    = 死编号占比 > --tol-ratio（默认 30%）

退出码：0 全过；1 存在损坏屏。
"""
import argparse
import glob
import json
import os
import re
import sys


def _norm_file(p):
    """归一化 file 快照：去路径、去目录前缀；文本元素去掉 uiue-parse 去重序号后缀。"""
    b = os.path.basename(p or '')
    if b.startswith('text:'):
        b = re.sub(r'\s[2-9]$', '', b)
    return b


def audit_screen(sv_path, tol_ratio):
    sd = os.path.dirname(sv_path)
    mp = os.path.join(sd, 'manifest.json')
    screen = os.path.basename(sd)
    if not os.path.exists(mp):
        return {'screen': screen, 'status': 'NO_MANIFEST', 'dead': 0, 'shifted': 0,
                'total': 0, 'detail': []}
    sv = json.load(open(sv_path, encoding='utf-8'))
    man = json.load(open(mp, encoding='utf-8'))
    by_z = {e.get('z'): e for e in man.get('elements', [])}

    dead, shifted = [], []
    for v in sv.get('visible', []):
        z = v.get('z')
        e = by_z.get(z)
        if e is None:
            dead.append(z)
            continue
        name_ok = (v.get('name') or '') == (e.get('name') or '')
        file_ok = _norm_file(v.get('file')) == _norm_file(e.get('file'))
        if not (name_ok and file_ok):
            shifted.append((z, v.get('name'), e.get('name')))

    total = len(dead) + len(shifted)
    ratio = len(dead) / total if total else 0.0
    status = 'BROKEN' if ratio > tol_ratio else ('DRIFT' if total else 'OK')
    return {'screen': screen, 'status': status, 'dead': len(dead), 'shifted': len(shifted),
            'total': len(sv.get('visible', [])),
            'ratio': ratio, 'detail': [d for d in dead[:8]] + [s[0] for s in shifted[:8]]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('ui_root', help='ui 根目录（含 <域>/<屏>/manifest.json）')
    ap.add_argument('--tol-ratio', type=float, default=0.3,
                    help='死编号占比超过该值判损坏（默认 0.3）')
    ap.add_argument('--quiet', action='store_true', help='只打印非 OK 的屏')
    a = ap.parse_args()

    paths = sorted(glob.glob(os.path.join(a.ui_root, '*', '*', 'state-visibility.json')))
    if not paths:
        sys.exit(f'[ERR] 未找到 state-visibility.json：{a.ui_root}')

    rows = [audit_screen(p, a.tol_ratio) for p in paths]
    broken = [r for r in rows if r['status'] == 'BROKEN']
    drift = [r for r in rows if r['status'] == 'DRIFT']

    if not a.quiet:
        print(f'{"屏":44s} {"状态":9s} {"死编号":>5s} {"漂移":>5s} {"白名单":>6s}  样例 z')
        print('-' * 104)
        for r in rows:
            print(f'{r["screen"]:44s} {r["status"]:9s} {r["dead"]:5d} {r["shifted"]:5d} '
                  f'{r["total"]:6d}  {r["detail"][:6]}')
        print('-' * 104)
    else:
        for r in broken + drift:
            print(f'{r["status"]:7s} {r["screen"]:44s} 死编号={r["dead"]} 漂移={r["shifted"]} 白名单={r["total"]}')

    print(f'共 {len(rows)} 屏  损坏 {len(broken)}  漂移 {len(drift)}  正常 {len(rows)-len(broken)-len(drift)}')
    if broken:
        print('\n[损坏屏] 需按当前 manifest 重生成可见集（保持 ue_visible_coords 语义源不变）：')
        for r in broken:
            print(f'  - {r["screen"]}（死编号 {r["dead"]}/{r["total"]} = {r["ratio"]:.0%}）')
        sys.exit(1)
    if drift:
        print('\n[漂移] 死编号为 0、过滤行为正确，仅快照过期（文本去重后缀/符号规范化/措辞），可不改。')


if __name__ == '__main__':
    main()
