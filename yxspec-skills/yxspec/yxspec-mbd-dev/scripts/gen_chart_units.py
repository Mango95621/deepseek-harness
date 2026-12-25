#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gen_chart_units.py — Stateflow 图表几何骨架生成器（第④层方案）

背景：大图表（如 17 状态 / 150 迁移）的布局数据表（states/trans/junctions/maxid）若由
agent 手写/一次性输出，易触 32k 输出 token 上限（effect_engine 实测血检）。
本脚本把"提取现几何"固化：纯只读解包 .slx → chart_*.xml → 产出 Python 字面量骨架模块，
供 tools/bcm_layout.py 以 `from _<chart>_chars import CHARTS` 组装；agent 在其上做
**小步几何编辑**（每次只改个别状态 position / 迁移 mid/label），不再手写千行表。

字段格式与 slx_layout.py 消费结构逐字段一致（见 rewrite_chart / apply_charts）：
  CHARTS = [(xmlpath, states{sid:[x1,y1,w,h]}, trans{sid:{...}}, junctions{sid:[x1,y1,w,h]}, maxid)]
  trans 键集：src_int / dst_int（8 元组 intersection）、mid（[x,y]）、limits（dataLimits [x1,x2,y1,y2]）、
              label（labelPosition [x,y,w,h]，仅原图带 labelString 时）、dst_state（目标 state SSID）、
              src_none（.src 无 SSID 即默认转移）、src_state / src_junc（src 显式指向 target 时）

用法：
  python gen_chart_units.py --slx <模型.slx> --chart <chart_N.xml> [--out <骨架.py>]
    --out 缺省：<slx 同级>/tools/_<chart-N>_chars.py
  python gen_chart_units.py --slx <模型.slx> --chart <chart_N.xml> --selftest
    幂等自检：提取骨架 A → 组装临时 config → 调 slx_layout.py 应用（--only=chartN）
    → 重解包产物再提取 B → A==B 即 PASS（重写-再提取闭环为 0 差异）

纯 stdlib；只读，不修改任何 .slx / XML。生成物标"勿手改"（优化经 bcm_layout.py 编辑）。
"""
import argparse
import os
import re
import plan_from_arch_subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))


# ---------------------------------------------------------------------------
# 提取（纯读）
# ---------------------------------------------------------------------------

def numlist(text):
    """'[a b c d]' → [a, b, c, d]（保留 float；整数值不强制转换，保证精度无损）"""
    m = re.match(r'\s*\[\s*([-\d.Ee+ ]+)\s*\]\s*', text or '')
    if not m:
        return None
    return [float(v) for v in m.group(1).split() if v != '']


def child_p(e, name):
    """取子元素 <P Name=name> 的文本"""
    for p in e.iter('P'):
        if p.attrib.get('Name') == name:
            return (p.text or '').strip()
    return None


def extract_chart(slx_path, chart_xml):
    z = zipfile.ZipFile(slx_path)
    root = ET.fromstring(z.read(chart_xml))

    # 状态 / 结点 SSID 集合与几何
    states, junctions = {}, {}
    for st in root.iter('state'):
        sid = st.attrib.get('SSID')
        if sid is None:
            continue
        pos = numlist(child_p(st, 'position'))
        if pos and len(pos) == 4:
            states[sid] = pos
    for jc in root.iter('junction'):
        sid = jc.attrib.get('SSID')
        if sid is None:
            continue
        pos = numlist(child_p(jc, 'position'))
        if pos and len(pos) == 4:
            junctions[sid] = pos

    # 转移（带 labelString 判定 → label 键必带，防 verify_charts FAIL）
    trans = {}
    for tr in root.iter('transition'):
        sid = tr.attrib.get('SSID')
        if sid is None:
            continue
        e = {}
        src = tr.find('src')
        dst = tr.find('dst')
        for tag, node in (('src', src), ('dst', dst)):
            if node is None:
                continue
            inter = numlist(child_p(node, 'intersection'))
            tsid = child_p(node, 'SSID')
            if tag == 'src':
                if tsid is None or tsid == '':
                    e['src_none'] = True
                elif tsid in states:
                    e['src_state'] = tsid
                elif tsid in junctions:
                    e['src_junc'] = tsid
                if inter:
                    e['src_int'] = inter
            else:
                if tsid in states:
                    e['dst_state'] = tsid
                if inter:
                    e['dst_int'] = inter
        mid = numlist(child_p(tr, 'midPoint'))
        if mid:
            e['mid'] = mid
        lims = numlist(child_p(tr, 'dataLimits'))
        if lims:
            e['limits'] = lims
        if child_p(tr, 'labelString') is not None:
            lp = numlist(child_p(tr, 'labelPosition')) or [0.0, 0.0, 0.0, 0.0]
            e['label'] = lp
        if e:
            trans[sid] = e

    maxid = 0
    m = re.search(r'<P Name="ssIdHighWaterMark">(\d+)</P>', z.read(chart_xml).decode('utf-8'))
    if m:
        maxid = int(m.group(1))

    return list(states.items()), list(trans.items()), list(junctions.items()), maxid


# ---------------------------------------------------------------------------
# 骨架模块文本（与试点 tools/_chart29_chars.py 同款排版）
# ---------------------------------------------------------------------------

def fmt_num(v):
    s = repr(v) if isinstance(v, float) else str(v)
    return s


def fmt_list(seq, indent=''):
    return '[' + ', '.join(fmt_num(x) for x in seq) + ']'


def gen_module_text(chart_xml, states, trans, junctions, maxid):
    states, trans, junctions = dict(states), dict(trans), dict(junctions)
    L = []
    L.append('# -*- coding: utf-8 -*-')
    L.append('# %s Stateflow 几何骨架（gen_chart_units.py 生成，勿手改——优化以' % chart_xml)
    L.append('# 小步几何编辑施加于本模块或经 tools/bcm_layout.py 覆盖）')
    L.append("CHARTS = [('%s'," % chart_xml)
    L.append('  %s,' % ('{' + ', '.join("'%s': %s" % (k, fmt_list(v, '  ')) for k, v in states.items()) + '}'))
    lines = []
    for sid, d in trans.items():
        inner = ', '.join("'%s': %s" % (k, fmt_list(v) if isinstance(v, list) else repr(v))
                          for k, v in d.items())
        lines.append("    '%s': {%s}," % (sid, inner))
    if trans:
        L.append('  {')
        L.extend(lines)
        L.append('  },')
    else:
        L.append('  {},')
    L.append('  %s,' % ('{' + ', '.join("'%s': %s" % (k, fmt_list(v, '  ')) for k, v in junctions.items()) + '}'))
    L.append('  %d)]' % maxid)
    return '\n'.join(L) + '\n'


# ---------------------------------------------------------------------------
# 幂等自检（--selftest）：提取→应用→再提取，A==B 即 PASS
# ---------------------------------------------------------------------------

def selftest(slx_path, chart_xml):
    import tempfile as _tf
    import shutil as _sh
    slx_path = os.path.abspath(slx_path)
    wd = _tf.mkdtemp(prefix='genchars_selftest_')
    key = 'chart%s' % re.search(r'chart_(\d+).xml$', chart_xml).group(1)
    states_src, trans_src, junc_src, maxid_src = extract_chart(slx_path, chart_xml)
    mod = gen_module_text(chart_xml, states_src, trans_src, junc_src, maxid_src)
    mod_path = os.path.join(wd, '_chars.py')
    cfg_path = os.path.join(wd, 'bcm_layout.py')
    out_slx = os.path.join(wd, 'out.slx')
    with open(mod_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(mod)
    with open(cfg_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            "import sys as _sys, os as _os\n"
            "_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))\n"
            "from _chars import CHARTS\n"
            "CANVAS_LAYO通用 = []\n"
            "BRANCH_POINTS = {}\n"
            "OPTIONAL_ROUTES = {}\n"
            "OPTIONAL_BRANCH_ROUTES = {}\n"
            "SUB_BRANCH_ROUTES = {}\n"
            "PORT_OFFSET_OVERRIDES = {}\n"
            "SF_LAYO通用 = {}\n"
            "LAYOUT_UNITS = [('%s', %r, 'x', 'self-test')]\n" % (key, chart_xml)
            + "CHART_EXCEPTIONS = {}\n")
    # 模块级保真验证：解包 → apply_charts（仅该图表）→ repack，绕过合规门禁
    # （合规性违规属源模型存量问题，优化任务本身去解决，与骨架保真无关）
    sys.path.insert(0, SCRIPT_DIR)
    import plan_from_arch_slx_layout as S
    S.load_config(cfg_path)
    work = os.path.join(wd, '_work')
    os.makedirs(work)
    with zipfile.ZipFile(slx_path) as z:
        z.extractall(work)
    S.apply_charts(work, {chart_xml})
    S.repack(slx_path, out_slx, work, [chart_xml])
    _sh.rmtree(work, ignore_errors=True)
    states_b, trans_b, junc_b, maxid_b = extract_chart(out_slx, chart_xml)
    a = (states_src, trans_src, junc_src, maxid_src)
    b = (states_b, trans_b, junc_b, maxid_b)
    if a == b:
        print('[SELFTEST] PASS: 提取→应用→再提取 全字段一致（%d 状态/%d 转移/%d 结点，maxid=%d）'
              % (len(states_src), len(trans_src), len(junc_src), maxid_src))
        return True
    # 定位首个差异
    for name, x, y in (('states', states_src, states_b), ('trans', trans_src, trans_b),
                       ('junctions', junc_src, junc_b), ('maxid', maxid_src, maxid_b)):
        if x != y:
            print('[SELFTEST] FAIL: %s 不一致\nA=%r\nB=%r' % (name, dict(x) if name != 'maxid' else x,
                                                              dict(y) if name != 'maxid' else y))
            break
    return False


def main():
    ap = argparse.ArgumentParser(description='Stateflow 图表几何骨架生成（只读提取 → Python 字面量模块）')
    ap.add_argument('--slx', required=True, help='.slx 路径')
    ap.add_argument('--chart', required=True, help='chart XML 名（如 simulink/stateflow/chart_2.xml）')
    ap.add_argument('--out', default=None, help='输出骨架 .py 路径（缺省 <slx 同级>/tools/_<chart-N>_chars.py）')
    ap.add_argument('--selftest', action='store_true', help='幂等自检（提取→应用→再提取 diff=0）')
    args = ap.parse_args()

    if args.selftest:
        return 0 if selftest(args.slx, args.chart) else 2

    states, trans, juncs, maxid = extract_chart(args.slx, args.chart)
    if args.out:
        out = args.out
    else:
        out = os.path.join(os.path.dirname(os.path.abspath(args.slx)), 'tools',
                           '_%s_chars.py' % re.search(r'chart_(\d+).xml$', args.chart).group(1))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w', encoding='utf-8', newline='\n') as f:
        f.write(gen_module_text(args.chart, states, trans, juncs, maxid))
    print('生成: %s（%d 状态/%d 转移/%d 结点，maxid=%d）'
          % (out, len(states), len(trans), len(juncs), maxid))
    return 0


if __name__ == '__main__':
    sys.exit(main())
