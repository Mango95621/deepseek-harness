#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_uiue_complete.py — uiue-parse 完整性门禁读卡器（确定性置位 uiue_complete）

唯一生产方：A8 澄清回填 + 契约①–④机检全绿后，由本脚本把结果写进
`project/inputs/extracted/uiue/.uiue_state.json`（swe-analysis Step1 Gate 的读取目标）。
`uiue_complete` 禁止 AI/人工"感觉齐了"手写——本脚本是唯一允许置位的确定性路径
（output-contract §四 反自证规则）。

机检项（确定性，可复现）：
  ① 存在性（部分）：ui/ue/澄清 三方双齐（排除 ui/_common 共用元素）
  ④ 文档格式：骨架占位符残留（🟨/待填/【待补充】/空语义列）
  ④ 文档格式：动态元素铁律——`动态（口径）` 后必须带显示规则细节，仅口径标签=fail
  ④ 文档格式：UE_P id 唯一性（跨 ue 文档不重复）
  澄清闭环：逐屏 `澄清/<域>/<屏>-澄清.md` 无 open 项（状态⏳/空答/[D?·X?] 占位）
  空文件：ui/ue 树无空 .md

非机检权威（②引用 / ③需求）需人工/UF 审计，脚本以 `authorities_manual_pending`
登记并在人类可读输出中标出，由编排器在 A8 收口时对照（flows/备注、PRD/SW-SRS）。

用法（在 workspace 根目录，即含 project/ 的目录）：
  python mg_uiue_complete.py                # 校验并写 .uiue_state.json
  python mg_uiue_complete.py --dry-run      # 只校验不落盘（A8 前置自检）
  python mg_uiue_complete.py --root <parsed_ui_ue 路径> --state-out <路径>

退出码: 0=全绿已置位 / 1=未完成（uiue_complete=false，Gate 将阻断）
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime

DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'
DEFAULT_STATE = 'project/inputs/extracted/uiue/.uiue_state.json'
STATE_SCHEMA = 'uiue-complete-state/v1'

# 骨架占位符：出现即 ④ 文档格式 fail（output-contract 权威④）
# 注意：'占位符' 会误伤正文（如"未取到值时显示占位符"），不列入硬标记。
PLACEHOLDER_HARD = ('🟨', '待填', '【待补充】', '＜待补充＞', '（待补充）')
# 语义/动态性列里需要人工确认的字样：warn 不阻断（可能是已登记 TBD/待确认）
PLACEHOLDER_WARN = ('TBD', '待确认', '？？', 'TODO')

# 动态元素铁律：单元格整体 = 动态口径标签（`**动态（…）**` / `动态（…）`），
# 无任何显示规则细节（触发条件/变化行为/取值单位/异常降级）→ fail。
# 只判"整格仅标签"，不判行内嵌在长描述中的动态提及（避免误伤已带细节的单元格）。
# 括号内为交叉引用（见/同/参照 <屏> §<节>）= 细节有指向，不算仅口径标签。
CELL_LABEL_ONLY_RE = re.compile(r'^\*{0,2}动态（([^）]*)）\*{0,2}$')
XREF_HINTS = ('见', '同上', '同 ', '参照', '参见')


def _is_label_only(cell):
    m = CELL_LABEL_ONLY_RE.match(cell)
    if not m:
        return False
    return not any(w in m.group(1) for w in XREF_HINTS)


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _read(p):
    try:
        with open(p, encoding='utf-8') as f:
            return f.read()
    except UnicodeDecodeError:
        try:
            with open(p, encoding='gbk', errors='replace') as f:
                return f.read()
        except OSError:
            return ''
    except OSError:
        return ''


def scan_ui_ue(root):
    """枚举 ui/ue 树。返回 (ue_docs, ui_dirs)。ue_docs: set[(域,name)]；ui_dirs: set[(域,name)]（排除 ui/_common）。"""
    ue_docs, ui_dirs = set(), set()
    ue_root, ui_root = os.path.join(root, 'ue'), os.path.join(root, 'ui')
    if os.path.isdir(ue_root):
        for dom in sorted(os.listdir(ue_root)):
            dp = os.path.join(ue_root, dom)
            if not os.path.isdir(dp):
                continue
            for f in sorted(os.listdir(dp)):
                # ★ `_` 开头的不是逐屏文档（如 `_大仓说明.md` 是大仓级文档），不计入屏文档数
                if f.endswith('.md') and not f.startswith('_'):
                    ue_docs.add((dom, f[:-3]))
    if os.path.isdir(ui_root):
        for dom in sorted(os.listdir(ui_root)):
            dp = os.path.join(ui_root, dom)
            if not os.path.isdir(dp) or dom == '_common':
                continue
            for sub in sorted(os.listdir(dp)):
                if os.path.isdir(os.path.join(dp, sub)):
                    ui_dirs.add((dom, sub))
    return ue_docs, ui_dirs


def scan_clarify(root):
    """枚举逐屏澄清文件（排除顶层 澄清清单.md、代码回填-进度.md 等非 *-澄清.md）。"""
    files = []
    croot = os.path.join(root, '澄清')
    if not os.path.isdir(croot):
        return files
    for dom in sorted(os.listdir(croot)):
        dp = os.path.join(croot, dom)
        if not os.path.isdir(dp):
            continue
        for f in sorted(os.listdir(dp)):
            if f.endswith('-澄清.md'):
                files.append((dom, f[:-len('-澄清.md')], os.path.join(dp, f)))
    return files


def check_existence(ue_docs, ui_dirs, clarify):
    """①存在性：ue↔ui↔澄清 三方双齐。返回 (ok, 详情列表)。"""
    issues = []
    for dom, name in sorted(ue_docs):
        if (dom, name) not in ui_dirs:
            issues.append(f'ue/{dom}/{name}.md 无对应 ui/{dom}/{name}/')
    for dom, name in sorted(ui_dirs):
        if (dom, name) not in ue_docs:
            issues.append(f'ui/{dom}/{name}/ 无对应 ue/{dom}/{name}.md')
    for dom, name, _ in clarify:
        if (dom, name) not in ue_docs:
            issues.append(f'澄清/{dom}/{name}-澄清.md 无对应 ue/{dom}/{name}.md')
    return (not issues, issues)


def check_placeholders(root, ue_docs, ui_dirs):
    """④文档格式：骨架占位符残留。返回 (ok, 详情列表, 警告列表)。"""
    hard, warns = [], []
    for sub, key in (('ue', ue_docs), ('ui', ui_dirs)):
        base = os.path.join(root, sub)
        if sub == 'ue':
            paths = [os.path.join(base, d, n + '.md') for d, n in key]
        else:
            paths = [os.path.join(base, d, n, n + '.md') for d, n in key]
        for p in sorted(paths):
            if not os.path.isfile(p):
                continue
            text = _read(p)
            if any(h in text for h in PLACEHOLDER_HARD):
                for h in PLACEHOLDER_HARD:
                    if h in text:
                        hard.append(f'{os.path.relpath(p, root)} 含骨架占位符「{h}」')
            for w in PLACEHOLDER_WARN:
                if w in text:
                    warns.append(f'{os.path.relpath(p, root)} 含待人工确认字样「{w}」')
                    break
    return (not hard, hard, warns)


def check_iron_rule(root, ue_docs):
    """④文档格式：动态元素铁律——单元格整体仅口径标签、无显示规则细节 = fail。"""
    issues = []
    for dom, name in sorted(ue_docs):
        p = os.path.join(root, 'ue', dom, name + '.md')
        if not os.path.isfile(p):
            continue
        for ln, line in enumerate(_read(p).splitlines(), 1):
            for cell in line.split('|'):
                c = cell.strip()
                if _is_label_only(c):
                    issues.append(f'ue/{dom}/{name}.md L{ln} 动态元素仅口径标签、缺显示规则细节：{c}')
    return (not issues, issues)


def check_uep_unique(root, ue_docs):
    """④文档格式：UE_P id 跨文档唯一。返回 (ok, 详情列表)。"""
    ids = {}
    pat = re.compile(r'UE_P[\w-]+')
    for dom, name in sorted(ue_docs):
        p = os.path.join(root, 'ue', dom, name + '.md')
        if not os.path.isfile(p):
            continue
        m = pat.search(_read(p)[:600])
        if m:
            ids.setdefault(m.group(0), []).append(f'ue/{dom}/{name}.md')
    dups = {k: v for k, v in ids.items() if len(v) > 1}
    issues = [f'UE_P id {k} 不唯一：{" / ".join(v)}' for k, v in sorted(dups.items())]
    return (not issues, issues)


def check_clarify_closed(clarify):
    """澄清闭环（**规则 a**，2026-09-11 用户裁决）。返回 (ok, 阻断项, 已登记开放项)。

    判据：
      · `answered`                                  → 闭环
      · `open ｜ 依据：<非空> ｜ 负责人：<非空>`      → **不阻断**，单列「已登记开放项」清单
        （确需设计侧/需求侧确认的事项必须如实标 open，不再靠"压成 answered + 正文注明"绕过门禁）
      · 其它非 answered 状态行                        → 阻断
      · 空答行 `答：` / 未填维度 `[D?` / `⏳` 标记     → 阻断

    只认行首状态行，避免把说明性正文（用法/销账指令/散文里的"状态："）误判。
    """
    blocking, registered = [], []
    hard_pat = re.compile(r'^[\s>　]*答：\s*$|\[D\?|⏳')
    status_re = re.compile(r'^[\s>　]*状态：\s*(.*)$')
    for dom, name, p in clarify:
        rel = os.path.relpath(p, os.path.dirname(os.path.dirname(p)))
        for ln, line in enumerate(_read(p).splitlines(), 1):
            s = line.strip()
            if hard_pat.search(line):
                blocking.append(f'{rel} L{ln}: {s[:70]}')
                continue
            m = status_re.match(line)
            if not m:
                continue
            st = m.group(1).strip()
            if re.match(r'answered\b', st):
                continue
            has_ev = re.search(r'依据：\s*\S', st)
            has_owner = re.search(r'负责人：\s*\S', st)
            if re.match(r'open\b', st) and has_ev and has_owner:
                registered.append(f'{rel} L{ln}: {s[:110]}')
            else:
                blocking.append(f'{rel} L{ln}: {s[:70]}')
    return (not blocking, blocking, registered)


def check_empty_files(root, ue_docs, ui_dirs):
    """ui/ue 树无空 .md。返回 (ok, 详情列表)。"""
    issues = []
    ue_root, ui_root = os.path.join(root, 'ue'), os.path.join(root, 'ui')
    for base, suffix in ((ue_root, '.md'), (ui_root, '')):
        if not os.path.isdir(base):
            continue
        for dirpath, _dirs, files in os.walk(base):
            for f in files:
                if not f.endswith('.md'):
                    continue
                p = os.path.join(dirpath, f)
                if os.path.getsize(p) == 0:
                    issues.append(os.path.relpath(p, root))
    return (not issues, issues)


def check_no_common_dir(root):
    """④ 文档格式：产物**不得出现 `ui/_common/`**（共用元素机制已于 2026-09-10 取消，
    出现即 fail —— output-contract §一 / node-flow §四.5）。"""
    issues = []
    for base, _dirs, files in os.walk(root):
        parts = os.path.relpath(base, root).replace('\\', '/').split('/')
        if '_common' in parts:
            issues.append(os.path.relpath(base, root).replace('\\', '/'))
    for name in ('共用元素清单.md', 'element_dedup.json'):
        for base, _dirs, files in os.walk(root):
            if name in files:
                issues.append(os.path.join(os.path.relpath(base, root), name).replace('\\', '/'))
    return (not issues, sorted(set(issues))[:50])


FONT_KEYS = ('fontSize', 'fontWeight', 'color', 'fontFamily',
             'lineHeight', 'letterSpacing', 'textAlign')
FONT_PROVENANCE = ('fontResolvedFrom', 'fontDerived', 'fontDerivedNote', 'fontNote', 'bitmapGlyph')


def check_text_font_complete(root):
    """④ 文档格式：TEXT 行的字体字段必须**有交代**。

    判据（可复现）：逐 `ui/**/manifest.json` 的 TEXT 元素——
      · `font.bitmapGlyph` = true          → 合理（设计稿为位图内字形，无独立文本样式）
      · 7 字段齐全                          → 合理
      · 有缺口但带溯源标记（fontResolvedFrom / fontDerived / fontDerivedNote / fontNote）
                                            → 合理（缺口已解释：来源=澄清或按证据推导，或已注明待设计给定）
      · 有缺口且**无任何溯源标记**           → fail（机读取不到又没进澄清，属漏项）
    返回 (ok, 详情列表)；详情形如「路径　元素名　缺 [字段]　且无溯源标记」。
    """
    issues = []
    ui_root = os.path.join(root, 'ui')
    if not os.path.isdir(ui_root):
        return (True, issues)
    for dirpath, _dirs, files in os.walk(ui_root):
        if 'manifest.json' not in files:
            continue
        mp = os.path.join(dirpath, 'manifest.json')
        try:
            man = json.load(open(mp, encoding='utf-8'))
        except Exception as e:
            issues.append(f'{os.path.relpath(mp, root)} 解析失败：{e}')
            continue
        rel = os.path.relpath(dirpath, root).replace('\\', '/')
        for e in man.get('elements') or []:
            if str(e.get('type')) != 'TEXT':
                continue
            fo = e.get('font') or {}
            if fo.get('bitmapGlyph'):
                continue
            miss = [k for k in FONT_KEYS if fo.get(k) in (None, '', '待确认')]
            if not miss:
                continue
            if any(fo.get(k) for k in FONT_PROVENANCE):
                continue
            issues.append(f'{rel} `{e.get("name")}` 缺 {miss} 且无溯源标记')
    return (not issues, issues)


def main():
    ap = argparse.ArgumentParser(description='uiue-parse 完整性门禁读卡器')
    ap.add_argument('--root', default=DEFAULT_ROOT, help='parsed_ui_ue 根（默认 project/inputs/parsed_ui_ue）')
    ap.add_argument('--state-out', default=DEFAULT_STATE, help='状态文件输出（默认 %s）' % DEFAULT_STATE)
    ap.add_argument('--dry-run', action='store_true', help='只校验不写盘（A8 前置自检）')
    args = ap.parse_args()

    root = args.root
    checks = {}

    ue_docs, ui_dirs = scan_ui_ue(root)
    clarify = scan_clarify(root)

    ok_ex, issues_ex = check_existence(ue_docs, ui_dirs, clarify)
    checks['existence_ui_ue_clarify_dual'] = {'ok': ok_ex, 'detail': issues_ex}

    ok_ph, issues_ph, warns_ph = check_placeholders(root, ue_docs, ui_dirs)
    checks['placeholder_residue'] = {'ok': ok_ph, 'detail': issues_ph}

    ok_ir, issues_ir = check_iron_rule(root, ue_docs)
    checks['dynamic_detail_ironrule'] = {'ok': ok_ir, 'detail': issues_ir}

    ok_uep, issues_uep = check_uep_unique(root, ue_docs)
    checks['uep_id_unique'] = {'ok': ok_uep, 'detail': issues_uep}

    ok_cl, issues_cl, reg_open = check_clarify_closed(clarify)
    checks['clarify_closed'] = {'ok': ok_cl, 'detail': issues_cl}

    ok_empty, issues_empty = check_empty_files(root, ue_docs, ui_dirs)
    checks['empty_files'] = {'ok': ok_empty, 'detail': issues_empty}

    ok_nc, issues_nc = check_no_common_dir(root)
    checks['no_common_dir'] = {'ok': ok_nc, 'detail': issues_nc}

    ok_font, issues_font = check_text_font_complete(root)
    checks['text_font_complete'] = {'ok': ok_font, 'detail': issues_font}

    complete = all(c['ok'] for c in checks.values())
    warnings = warns_ph[:20]
    if complete:
        warnings.append('权威②（引用：flows/备注跳转）与③（需求：PRD/SW-SRS）未自动化，'
                        '由编排器 A8 收口对照 flows/备注 与 PRD/SW-SRS 人工/UF 审计')

    state = {
        '_schema': STATE_SCHEMA,
        '_note': 'swe-analysis Step1 Gate 读取 uiue_complete：false 阻断 / true 放行 / 缺失 WARN 降级。'
                 '本文件唯一生产方 = mg_uiue_complete.py（确定性机检），禁止 AI/人工手写置位。',
        'uiue_complete': complete,
        'checked_at': _now(),
        'root': root,
        'totals': {'ue_docs': len(ue_docs), 'ui_dirs': len(ui_dirs),
                   'clarify_files': len(clarify), 'domains': len(set(d for d, _ in ue_docs))},
        'checks': {k: (v if isinstance(v, dict) else {'ok': bool(v)}) for k, v in checks.items()},
        'authorities_manual_pending': ['② 引用（flows/屏旁备注跳转）', '③ 需求（PRD/SW-SRS 界面类覆盖）'],
        'open_items': issues_cl[:30],
        'registered_open_items': reg_open,
        'warnings': warnings[:30],
    }

    if args.dry_run:
        print('[dry-run] 不写盘。')
    else:
        out = args.state_out
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.write('\n')
        print(f'[mg_uiue_complete] 已写 {out}')

    print(f'[mg_uiue_complete] uiue_complete = {str(complete).lower()}  '
          f'（ue {len(ue_docs)} / ui {len(ui_dirs)} / 澄清 {len(clarify)}）')
    for k, c in checks.items():
        print(f'  {"PASS" if c["ok"] else "FAIL"} {k}' + (f' ×{len(c["detail"])}' if c["detail"] else ''))
        for d in c['detail'][:5]:
            print(f'        {d}')
    for w in warnings[:5]:
        print(f'  WARN {w}')
    if reg_open:
        print(f'  OPEN(已登记，不阻断) clarify_registered_open ×{len(reg_open)}'
              f'  —— 已登记 依据+负责人 的开放项，清单见状态卡 registered_open_items')
        for d in reg_open[:5]:
            print(f'        {d}')

    return 0 if complete else 1


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass
    sys.exit(main())
