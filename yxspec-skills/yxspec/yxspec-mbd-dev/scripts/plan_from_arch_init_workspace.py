#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
init_workspace.py — 单模型工作台一键初始化（多工程并行 A 档）

用法：python init_workspace.py --model <模型名> [--src-dir <源目录>] [--skill-src <.claude 宿主>]
      [--junction] [--full-claude] [--with-assets] [--dry-run]

默认（推荐）实体 skill 副本：MATLAB mfilename('fullpath') 会把 junction 规范化到宿主路径 →
verify_layout.m 上溯 4 级工程根推导失败（血检实证）；--junction 仅限无 MATLAB 环节试验。

**复制范围（2026-09-11 收窄，UF-20260911-004 项 ⑤）**：只需
`<ws>/.claude/skills/slx-layout-optimizer/scripts/` 这条形状真实存在——verify_layout.m /
slx_layout.py 都靠「从 scripts/ 上溯 4 级」定位工作台根，故**形状必须实体**，但**内容无需全量**。
默认只拷该技能目录本体（排除 `assets/`——4.9MB 的 BodyCtrl.slx 是"只读参考模板工程"，
SKILL.md/references 交叉确认**无任何脚本在运行时加载它**），约 0.4MB；
替代旧行为（拷整个宿主 .claude，本仓实测 30MB，其中 ~15MB 是与布局优化无关的其它 skill）。
逃生舱：`--with-assets` 补 assets/；`--full-claude` 恢复旧的全量拷贝（排障用）。

步骤：mkdir tools/temp → .claude/skills/slx-layout-optimizer（实体复制或 junction）→ 复制 <模型>.slx
+ temp/<模型>_baseline.slx → 调用 gen_layout_units.py 生成 tools/ 四件 + 图表骨架
→ 引擎版本防呆 → 打印后续执行剧本。
"""
import argparse
import os
import shutil
import plan_from_arch_subprocess
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
GEN = os.path.join(SCRIPT_DIR, 'gen_layout_units.py')


def main():
    ap = argparse.ArgumentParser(description='单模型工作台一键初始化（多工程并行 A 档）')
    ap.add_argument('--model', '-m', required=True, help='模型名（=工作台目录名）')
    ap.add_argument('--src-dir', default='.', help='源 .slx 所在目录（默认 cwd）')
    ap.add_argument('--base', default=None, help='工作台根（默认 <src-dir>/<模型名>_layout_optimizer）')
    ap.add_argument('--skill-src', default=None, help='技能宿主 .claude 目录（默认 <src-dir>/.claude）')
    ap.add_argument('--junction', action='store_true',
                    help='junction 共享 .claude（仅限无 MATLAB 环节的试验；MATLAB 会规范化 junction）')
    ap.add_argument('--full-claude', action='store_true',
                    help='逃生舱：恢复旧行为，拷贝整个宿主 .claude（本仓 ~30MB；排障用，默认关闭）')
    ap.add_argument('--with-assets', action='store_true',
                    help='一并拷入技能包 assets/（4.9MB 只读参考模板工程，运行时无脚本加载，默认不拷）')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    m = args.model
    src = os.path.abspath(args.src_dir)
    ws = os.path.abspath(args.base or os.path.join(src, m + '_layout_optimizer'))
    claude_src = os.path.abspath(args.skill_src or os.path.join(src, '.claude'))
    slx_src = os.path.join(src, m + '.slx')
    skill_dir = os.path.join(claude_src, 'skills', 'slx-layout-optimizer')

    # 包内自包含回退（LD-037）：随 yxspec-mbd-dev 包分发（<pkg>/scripts/stages/
    # slx-layout-optimizer/scripts/init_workspace.py）且宿主 .claude 缺失时，直接以
    # 包内 stage 目录为技能源——scripts/ 形状与独立安装位一致，上溯 4 级推导不受影响。
    _stage_self = os.path.dirname(SCRIPT_DIR)
    _self_hosted = (os.path.basename(_stage_self) == 'slx-layout-optimizer'
                    and os.path.isfile(os.path.join(_stage_self, 'scripts', 'verify_layout.m')))
    if not args.skill_src and not os.path.isdir(skill_dir) and _self_hosted:
        skill_dir = _stage_self
        claude_src = None  # 包内源：无 agents/ 兄弟目录，跳过宿主检查

    checks = [(slx_src, '源模型缺失')]
    if claude_src is not None:
        checks += [(os.path.join(claude_src, 'agents'), '技能宿主缺失'),
                   (os.path.join(claude_src, 'skills'), '技能宿主缺失')]
    for p, why in checks:
        if not os.path.exists(p):
            print('ERROR: %s（%s）' % (p, why), file=sys.stderr)
            if claude_src is not None and p.startswith(claude_src) and not args.skill_src:
                print('       当前技能宿主按 <--src-dir>/.claude 推导（%s）；'
                      '源目录不在框架仓内时请显式传 --skill-src <框架 .claude 路径>。'
                      % claude_src, file=sys.stderr)
            return 2
    if not os.path.isdir(skill_dir):
        print('注意: 技能宿主内无 slx-layout-optimizer（%s）' % skill_dir, file=sys.stderr)
        return 2

    def act(desc, fn):
        if args.dry_run:
            print('[dry] ' + desc)
            return
        fn()
        print('OK: %s' % desc)

    act('mkdir %s\\tools + %s\\temp' % (ws, ws),
        lambda: (os.makedirs(os.path.join(ws, 'tools'), exist_ok=True),
                 os.makedirs(os.path.join(ws, 'temp'), exist_ok=True)))
    dst_claude = os.path.join(ws, '.claude')
    dst_skill = os.path.join(dst_claude, 'skills', 'slx-layout-optimizer')

    def _copy_scoped():
        # 只实体化「上溯 4 级」所需的那条形状：<ws>/.claude/skills/slx-layout-optimizer/scripts/
        # 其余 skill / agents / commands 一律不拷（运行时无任何脚本按路径解析它们）。
        os.makedirs(os.path.join(dst_claude, 'skills'), exist_ok=True)
        shutil.copytree(skill_dir, dst_skill, dirs_exist_ok=True,
                        ignore=None if args.with_assets else shutil.ignore_patterns('assets'))

    if args.junction:
        act('junction %s\\.claude -> %s' % (ws, claude_src),
            lambda: subprocess.check_call(['powershell', '-NoProfile', '-Command',
                'New-Item -ItemType Junction -Path "%s\\.claude" -Target "%s" | Out-Null'
                % (ws, claude_src)]))
    elif args.full_claude:
        act('复制整个 .claude -> %s\\.claude（实体·全量，逃生舱）' % ws,
            lambda: shutil.copytree(claude_src, dst_claude, dirs_exist_ok=True))
    else:
        act('复制 skills/slx-layout-optimizer -> %s\\skills\\（实体·收窄，默认）' % dst_claude,
            _copy_scoped)
    act('复制 %s -> %s\\%s.slx' % (slx_src, ws, m),
        lambda: shutil.copy2(slx_src, os.path.join(ws, m + '.slx')))
    act('复制基线 %s -> %s\\temp\\%s_baseline.slx' % (slx_src, ws, m),
        lambda: shutil.copy2(slx_src, os.path.join(ws, 'temp', m + '_baseline.slx')))
    act('gen_layout_units.py --model %s（tools/ 四件 + 图表骨架）' % m,
        lambda: subprocess.check_call([sys.executable, GEN, '--model', m, '--workdir', ws]))

    vl = os.path.join(ws, '.claude', 'skills', 'slx-layout-optimizer', 'scripts', 'verify_layout.m')
    if not args.dry_run:
        with open(vl, encoding='utf-8') as f:
            src_txt = f.read()
        if 'c = subs(ci)' not in src_txt:
            print('WARN: 工作台 verify_layout.m 非最新（card_pitch 修复缺失）——用 robocopy 从宿主同步:',
                  file=sys.stderr)
        else:
            print('OK: 引擎最新（card_pitch 修复在位）')

    print('---- 后续执行剧本（每工作台一份，流程见 docs/MULTI-PROJECT-CONCURRENCY-A.md §执行剧本）----')
    print('1. 冒烟:           mcp__matlab__run_matlab_file(tools/proj_smoke.m)        # junction 语义检测（实体副本应 OK）')
    print('2. 001:9 核验(锁): verify_lock.py acquire → tools/probe_001_9.m → release; 结论写回 bcm_layout.py 的 LAYOUT_UNITS 说明')
    print('3. 逐单元执行:     slx_layout.py <src> <dst> --config=tools/bcm_layout.py --only=<key> [--no-ports|--ports]')
    print('                   # 每次执行后 SHA256(src)≠SHA256(dst) 生效自检；stdout 须 [LAYOUT] VERIFY PASS')
    print('4. 整包验证(锁):   verify_layout.m（端口实测→ports.json→计数→仿真 maxdiff=0→状态文本）; 第2轮 --ports=tools/ports.json 收敛')
    print('5. 交付闸门(锁):   audit_model(<ws>\\%s_layout.slx, <ws>\\temp\\%s_baseline.slx)  r.pass==true 才交付' % (m, m))
    print('6. 报告:           agent §6 分层执行报告（Simulink 层=MATLAB 实测为准；Stateflow 层=verify_charts 为准）')
    print('注意: 001:9 标注后不要再跑 gen_layout_units.py --force（R9：会覆盖人工标注）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
