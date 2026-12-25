#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gen_layout_units.py — 模型工作台 tools/ 骨架生成器

纯 stdlib、只读输入。输入：<工作台>/<模型>.slx（zipfile 只读），产出四件（默认不覆盖，--force 显式覆写）：
  tools/bcm_layout.py    LAYOUT_UNITS 骨架 + 9 全局齐备（引擎 load_config 硬检查通过）；
                          包装画布候选标注"待001:9核验"（判定权在 MATLAB probe_001_9.m）
  tools/verify_config.m  newMdl/oldMdl(=temp/<模型>_baseline)/stopTime/tsStep/portsJson/inWaves
                          （inWaves 按根层 system_root.xml 的 Inport 名生成，类型随 OutDataTypeStr）
  tools/probe_001_9.m    001:9 宿主性核验器（候选 = 全部非根层子系统画布，内嵌列表）
  tools/proj_smoke.m     junction 工程根语义冒烟（MATLAB which 前缀比对）

CLI: python gen_layout_units.py --model <模型名> [--workdir <工作台根>] [--dry-run] [--force]
     python gen_layout_units.py --all [--dry-run] [--force]
默认 workdir = <cwd>/<模型名>_layout_optimizer（工作台约定：与模型同级、命名 <模型名>_layout_optimizer）。
"""
import argparse
import os
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

ROOT_XML = 'simulink/systems/system_root.xml'


def zip_parse(slx_path):
    """返回 (systems: [(sid|'root', xmlpath, blockinfo)], charts: [xmlpath])"""
    z = zipfile.ZipFile(slx_path)
    systems = sorted(n for n in z.namelist()
                     if re.match(r'simulink/systems/system_(root|\d+)\.xml$', n))
    charts = sorted(n for n in z.namelist()
                    if re.match(r'simulink/stateflow/chart_\d+\.xml$', n))
    def inport_types(blk):
        # 块子元素 <P Name="OutDataTypeStr"> 才是类型声明（块属性无此键）
        out = []
        for e in blk:
            if e.attrib.get('BlockType') != 'Inport':
                continue
            t = ''
            for pt in e.iter():
                if pt.tag.endswith('P') and pt.attrib.get('Name') == 'OutDataTypeStr':
                    t = (pt.text or '').strip()
                    break
            out.append(t)
        return out

    info = {}
    for s in systems:
        root = ET.fromstring(z.read(s))
        blk = [e for e in root.iter() if e.tag.endswith('Block') and e.attrib.get('BlockType')]
        info[s] = {
            'nin': sum(1 for e in blk if e.attrib.get('BlockType') == 'Inport'),
            'nout': sum(1 for e in blk if e.attrib.get('BlockType') == 'Outport'),
            'n': len(blk),
            'inports': [e.attrib.get('Name') for e in blk if e.attrib.get('BlockType') == 'Inport'],
            'intypes': inport_types(blk),
            'subs': [(e.attrib.get('Name'), e.attrib.get('SID')) for e in blk
                     if e.attrib.get('BlockType') == 'SubSystem'],
            'hasSfunc': any(e.attrib.get('BlockType') in ('S-Function', 'SFunction')
                            for e in blk),
        }
    return info, charts


def mstr(s):
    """MATLAB 单引号字符串字面量（单引号翻倍，反斜杠保留）"""
    return "'" + str(s).replace("'", "''") + "'"


def host_map(info):
    """子系统 SID → 根路径名链（根层子系统 par='root'；未映射返回 '?'）"""
    tree = {}
    for name, csid in info[ROOT_XML]['subs']:
        if csid:
            tree[str(csid)] = (name, 'root')
    for s, d in info.items():
        mch = re.search(r'system_(\d+)\.xml$', s)
        if not mch:
            continue
        for name, csid in d['subs']:
            if csid:
                tree[str(csid)] = (name, mch.group(1))

    def path_of(sid):
        chain = []
        cur = str(sid)
        while cur in tree:
            nm, par = tree[cur]
            chain.insert(0, nm)
            if par == 'root':
                break
            cur = par
        return '/'.join(chain) or '?'
    return path_of


def gen_bcm_layout(m, info, charts, wd):
    host_path = host_map(info)
    units = []
    canvases = []
    for s, d in sorted(info.items(), key=lambda kv: (kv[0] != ROOT_XML, kv[0])):
        mch = re.search(r'system_(root|\d+)\.xml$', s)
        sid = mch.group(1)
        if sid == 'root':
            treepath = '%s（根画布）' % m
            desc = '根层：%d 输入/%d 输出/%d 子系统（%s）' % (
                d['nin'], d['nout'], len(d['subs']), '、'.join(n for n, _ in d['subs']) or '—')
        else:
            treepath = '%s/%s' % (m, host_path(sid))
            feat = '；S-Function 包装骨架' if d['hasSfunc'] else ''
            desc = '%d 块：%d 输入/%d 输出（待001:9核验%s）' % (
                d['n'], d['nin'], d['nout'], feat)
        units.append("    (%s, %s, %s, %s)," % (
            mstr(sid), mstr(s), mstr(treepath), mstr(desc)))
        canvases.append('    (%s, {}),' % mstr(s))
    chart_units = []
    chart_entries = []
    for c in charts:
        mid = re.search(r'chart_(\d+)\.xml$', c).group(1)
        chart_units.append("    (%s, %s, %s, %s)," % (
            mstr('chart' + mid), mstr(c), mstr('（宿主待001:9核验）'),
            mstr('Stateflow 图表 %s（图表内部几何优化对象）' % mid)))
        chart_entries.append("    (%s, {}, {}, {}, 0)," % mstr(c))

    return (
        "# -*- coding: utf-8 -*-\n"
        "# tools/bcm_layout.py — 项目特有布局数据表（%s 工作台，gen_layout_units.py 生成）\n"
        "# 约定：9 全局齐备（引擎 load_config 硬检查；缺任一 AttributeError）；\n"
        "# 待办：① MATLAB probe_001_9.m 核验后回填各画布/图表的 001:9 结论；\n"
        "#       ② 逐单元布局数据按 SKILL-LAY-001/002 填写（编辑本文件即可，勿改引擎）。\n\n" % m
        + "CANVAS_LAYO通用 = [\n" + "\n".join(canvases) + "\n]\n"
        + "BRANCH_POINTS = {}\n"
        + "OPTIONAL_ROUTES = {}\n"
        + "OPTIONAL_BRANCH_ROUTES = {}\n"
        + "SUB_BRANCH_ROUTES = {}\n"
        + "PORT_OFFSET_OVERRIDES = {}\n"
        + "CHARTS = [\n" + "\n".join(chart_entries) + "\n]\n"
        + "SF_LAYO通用 = {}\n"
        + "LAYOUT_UNITS = [\n" + "\n".join(units + chart_units) + "\n]\n"
        + "CHART_EXCEPTIONS = {}\n"
    )


def gen_verify_config(m, info, wd):
    inports = info[ROOT_XML]['inports']
    intypes = info[ROOT_XML]['intypes']
    names = '{%s}' % ','.join(mstr(n) for n in inports) if inports else '{}'
    exprs = []
    for n, t in zip(inports, intypes):
        base = 'double(ts>=0.5 & ts<8.0)'
        if t == 'boolean':
            base = 'logical(%s)' % base
        elif t and t not in ('double', 'auto',):
            base = '%s(%s)' % (t, base)
        exprs.append(mstr(base))
    exprsj = '{%s}' % ','.join(exprs) if exprs else '{}'
    return (
        "function cfg = verify_config()\n"
        # 注意：本组字面量参与 %-格式化，行首 MATLAB cell 分隔符 `%%` 必须写 `%%%%`
        # 才能在产物中落成 `%%`（写 `%%` 会被折叠成一个 `%`，分隔符退化为普通注释）。
        # 见踩坑登记册 共性 I / 检查项 P-09。
        + "%%%% tools/verify_config.m — %s 模型对+波形（gen_layout_units.py 生成）\n"
        "%%%% 约定：oldMdl=temp/%s_baseline.slx（工作台初始化时从源模型复制）；inWaves 按根层 Inport 名生成（脉冲常量）。\n"
        "%%%% 修改模型对/波形/步长直接编辑本文件。\n" % (m, m)
        + "cfg = struct();\n"
        + "cfg.proj = %s;\n" % mstr(os.path.abspath(wd))
        + "cfg.newMdl = %s;\n" % mstr(m + '_layout')
        + "cfg.oldMdl = %s;\n" % mstr(os.path.join('temp', m + '_baseline'))
        + "cfg.stopTime = '10';\n"
        + "cfg.tsStep = '0.001';\n"
        + "cfg.portsJson = fullfile(cfg.proj, 'tools', 'ports.json');\n"
        + "cfg.inWaves = struct('name', %s, 'expr', %s);\n" % (names, exprsj)
        + "end\n"
    )


def gen_probe_001_9(m, info, wd):
    host_path = host_map(info)
    cands = []
    for s, d in info.items():
        mch = re.search(r'system_(\d+)\.xml$', s)
        if not mch:
            continue
        sid = mch.group(1)
        cands.append('%s/%s' % (m, host_path(sid)))
    candj = '{%s}' % ','.join(mstr(c) for c in cands) if cands else '{}'
    return (
        "%%%% tools/probe_001_9.m — 001:9 宿主性核验（SKILL-LAY-001 适用边界；gen 生成）\n"
        "%%%% 判定：SFBlockType=Chart/SF（Stateflow 宿主）（SFBlockType &isin; {Chart, SF}）→ 数据层包装画布（取消执行，标\"无可见优化对象\"）；\n"
        "%%%%      否则真实画布（可优化对象）。结论人工写回 tools/bcm_layout.py 的 LAYOUT_UNITS 说明。\n"
        "mdl = %s;\n" % mstr(m)
        + "load_system(fullfile(%s, [mdl '.slx']));\n" % mstr(os.path.abspath(wd))
        + "cands = %s;\n" % candj
        + "for i = 1:numel(cands)\n"
        + "    p = cands{i};\n"
        + "    try, sfbt = char(get_param(p, 'SFBlockType')); catch, sfbt = ''; end\n"
        + "    try\n"
        + "        inner = find_system(p, 'SearchDepth', 1, 'LookUnderMasks', 'all', 'FollowLinks', 'on', 'IncludeCommented', 'on', 'Type', 'block');\n"
        + "        inner = setdiff(inner, {p});\n"
        + "    catch, inner = {'<err>'}; end\n"
        + "    ishost = any(strcmpi(sfbt, {'Chart', 'SF'}));\n"
        + "    if ishost\n"
        + "        fprintf('[001:9] %s -> 包装画布(数据层・取消执行) [SFBlockType=%s]\\n', p, sfbt);\n"
        + "    else\n"
        + "        fprintf('[001:9] %s -> 真实画布(可优化) [SFBlockType=%s inner=%d]\\n', p, sfbt, numel(inner));\n"
        + "    end\n"
        + "end\n"
        + "bdclose all;\n"
    )


def gen_proj_smoke(m, wd):
    sd = os.path.join(os.path.abspath(wd), '.claude', 'skills',
                      'slx-layout-optimizer', 'scripts')
    return (
        "%%%% tools/proj_smoke.m — junction 工程根语义冒烟（gen 生成；无模型加载，可不加锁）\n"
        "sd = %s;\n" % mstr(sd)
        + "addpath(sd);\n"
        + "v = which('verify_layout.m');\n"
        + "if ~isempty(v) && strncmp(v, sd, numel(sd))\n"
        + "    fprintf('[SMOKE] OK: 经工作台 junction 路径解析: %s\\n', v);\n"
        + "else\n"
        + "    fprintf('[SMOKE] FAIL: which 解析为 %s（预期前缀 %s）——MATLAB 可能规范化了 junction，该工作台需回退 skill 实体副本\\n', v, sd);\n"
        + "end\n"
    )


def main():
    ap = argparse.ArgumentParser(description='生成模型工作台 tools/ 骨架')
    ap.add_argument('--model', '-m', default=None)
    ap.add_argument('--workdir', default=None)
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--gen-chars', dest='gen_chars', action='store_true', default=True,
                    help='生成 Stateflow 几何骨架 tools/_<chart>_chars.py（gen_chart_units.py；默认开，--no-gen-chars 关）')
    ap.add_argument('--no-gen-chars', dest='gen_chars', action='store_false')
    args = ap.parse_args()

    models = []
    if args.all:
        base = os.path.abspath(args.workdir or os.getcwd())
        models = [d for d in os.listdir(base) if os.path.isdir(os.path.join(base, d)) and
                  os.path.exists(os.path.join(base, d, d + '.slx'))]
    elif args.model:
        models = [args.model]
    if not models:
        print('无模型可处理（--model=<名> 或 --all，工作台须含 <模型>/<模型>.slx）', file=sys.stderr)
        return 2

    for m in models:
        wd = os.path.abspath(args.workdir or os.path.join(os.getcwd(), m))
        slx = os.path.join(wd, m + '.slx')
        if not os.path.exists(slx):
            print('模型缺失: %s' % slx, file=sys.stderr)
            return 2
        info, charts = zip_parse(slx)
        if ROOT_XML not in info:
            print('异常：%s 无 system_root.xml' % slx, file=sys.stderr)
            return 2
        root = info[ROOT_XML]
        baseline = os.path.join(wd, 'temp', m + '_baseline.slx')
        if not os.path.exists(baseline):
            print('ERROR: 基线缺失 %s（应先在初始化时复制）' % baseline, file=sys.stderr)
            return 2
        # 生成内容（行内一致性校验：expr/name 数相等、非空）
        assert len(root['inports']) == len(root['intypes'])
        files = {
            os.path.join(wd, 'tools', 'bcm_layout.py'): gen_bcm_layout(m, info, charts, wd),
            os.path.join(wd, 'tools', 'verify_config.m'): gen_verify_config(m, info, wd),
            os.path.join(wd, 'tools', 'probe_001_9.m'): gen_probe_001_9(m, info, wd),
            os.path.join(wd, 'tools', 'proj_smoke.m'): gen_proj_smoke(m, wd),
        }
        if args.dry_run:
            print('== %s（dry-run）' % m)
            for p, _ in files.items():
                print('  产出: %s' % os.path.relpath(p, os.path.abspath(os.getcwd())))
            print('  inWaves(%d): %s' % (len(root['inports']), ', '.join(root['inports'])))
            continue
        for p, txt in files.items():
            if os.path.exists(p) and not args.force:
                print('已存在（--force 覆写）: %s' % p)
                continue
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, 'w', encoding='utf-8', newline='\n') as f:
                f.write(txt)
            print('生成: %s' % os.path.relpath(p, os.path.abspath(os.getcwd())))
        # 骨架生成（第④层方案，）：每个 Stateflow 图表产出 _<chart>_chars.py。
        # 只读提取现几何 → agent 小步编辑，避免手写千行表触输出上限。
        if args.gen_chars:
            gen = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'gen_chart_units.py')
            import plan_from_arch_subprocess as _sp
            for c in charts:
                _mk = re.search(r'chart_(\d+)\.xml$', c).group(1)
                _out = os.path.join(wd, 'tools', '_%s_chars.py' % _mk)  # noqa: E501
                if os.path.exists(_out) and not args.force:
                    print('骨架已存在(--force 覆写): %s' % os.path.relpath(_out, os.path.abspath(os.getcwd())))
                    continue
                _r = _sp.run([sys.executable, gen, '--slx', slx, '--chart', c, '--out', _out],
                             capture_output=True, text=True)
                if _r.returncode != 0:
                    print('WARN: 骨架生成失败 %s: %s' % (c, _r.stderr[-300:]), file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
