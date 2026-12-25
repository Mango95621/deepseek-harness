#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan_lint.py — 编码计划审查机械门禁（GATE-PLAN-LINT）

对应偏差分析 AUDIT-PROC-DEV-2026-001-V2 §2.3/§4/§5：为 review swe_coding_plan
引入异源交叉（repo-interfaces 符号表 / Registry / 决策边），把"形式审查天花板"
（300 项 criteria 零语义交叉）打破一道。规则参数全部来自检查单 YAML
``meta.lint_rules``（唯一规则源，缺键即 INVALID_ARGS，禁止脚本内第二份默认值）。

七条规则（R4 为人工证据面，不计 violation）：
  R1 done_check 外部调用形符号存在性交叉   —— 拦 D3-2 类臆造上游 API（诚实窄作用域：
     只抓 done_check/description 引用的、白名单外的【外部】调用形函数；本模块自前缀
     计划符号不碰，否则误报。零误报机械地板。）
  R2 占位值模式                            —— 拦 admin/admin 类凭据占位写进正式承诺
  R3 契约防漂移                            —— 拦 D3-3 复发（plan cross_module_api_contract
     与 Registry interface_contract 比对；断言 Registry validation.semantic 存在）
  R4 委托决策对照表（needs_human_review）  —— 为 D3-1 造异源证据面，不自动判
  R5 粒度算术（吸收旧 CHK-PLAN-003）       —— business_task ≥ ceil(primary_swr/divisor)，
     每 task target_files ≤ max
  R6 COMMON 引用比对（吸收旧 CHK-PLAN-005）—— common_deps ⊆ COMMON tasks
  R7 锚点存在性（吸收旧 CHK-PLAN-006 半句）—— arch_anchor_line / srs_anchor 行命中

退出码：0 无 violation（R4 needs_human_review 不计）；PLAN_LINT_VIOLATION(12) 有 violation；
INVALID_ARGS(1) 规则参数缺键；FILE_NOT_FOUND(2) 输入缺失。

用法:
    python3 plan_lint.py \\
        --plan-file project/tasks/coding-plan/coding-plan-mod-004.md \\
        --config templates/review-checklist/review-swe_coding_plan.yaml
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from fm_yaml import safe_load as _yaml_safe_load  # noqa: E402  # yaml → stdlib（策略 cell 仅 stdlib）

# 复用既有单一来源（禁止复制第二份）
from plan_io import extract_frontmatter_yaml, _collect_plan_declared_symbols  # noqa: E402
from check_undeclared_symbols import SYSTEM_WHITELIST as _CUS_WHITELIST  # noqa: E402
from helpers.exit_codes import ExitCode  # noqa: E402

# 扁平化系统白名单（check_undeclared_symbols 按"类别分组"，此处合并为一个 set）
SYSTEM_WHITELIST: set[str] = set()
for _grp in _CUS_WHITELIST.values():
    SYSTEM_WHITELIST |= {_x for _x in _grp}

# 调用形符号提取正则（复用 check_undeclared_symbols 的形态：\bname\s*( ，≥3 字符）
_CALL_RE = re.compile(r'\b([A-Za-z_][A-Za-z_0-9]{2,})\s*\(')

# lint_rules 必填键（resolve_rules 校验；缺一即 INVALID_ARGS）
_REQUIRED_LINT_KEYS = (
    'placeholder_patterns',
    'delegation_keywords',
    'granularity_divisor',
    'target_files_max',
    'self_symbol_prefixes',
    'external_symbol_prefixes',
    'framework_symbol_prefixes',
)


# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------
def load_config(yaml_path: str) -> dict | None:
    """读检查单 YAML，返回完整解析 dict；返回 meta['lint_rules']（缺则 None）。"""
    p = Path(yaml_path)
    if not p.is_file():
        return None
    data = _yaml_safe_load(p.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        return None
    return data


def resolve_rules(config: dict, module_name: str) -> dict:
    """从 config.meta.lint_rules 实例化规则参数（占位符替换 + 必填键校验）。

    占位符：self_symbol_prefixes 中 ``{module_name}`` → 小写模块名，
    ``{MODULE}`` → 大写模块名。其余键原样透传。
    缺任一 _REQUIRED_LINT_KEYS → 抛 KeyError（main 转 INVALID_ARGS）。
    """
    meta = config.get('meta') if isinstance(config, dict) else None
    if not isinstance(meta, dict):
        raise KeyError('meta.lint_rules 缺失')
    rules = meta.get('lint_rules')
    if not isinstance(rules, dict):
        raise KeyError('meta.lint_rules 缺失')
    missing = [k for k in _REQUIRED_LINT_KEYS if k not in rules]
    if missing:
        raise KeyError('meta.lint_rules 缺键: ' + ','.join(missing))
    mod_upper = str(module_name).upper()
    resolved = dict(rules)
    prefixes = []
    for pf in rules['self_symbol_prefixes']:
        prefixes.append(
            str(pf).replace('{module_name}', module_name).replace('{MODULE}', mod_upper)
        )
    resolved['self_symbol_prefixes'] = prefixes
    return resolved


# ===========================================================================
# 纯数据规则函数（TDD 目标；不入参文件句柄，全部接收已装配的 plain data）
# ===========================================================================

def rule_r1_symbol_existence(tasks, declared_symbols, upstream_apis,
                             baseline_symbols, self_prefixes, external_prefixes,
                             framework_prefixes, prose_annotation_patterns=None,
                             known_module_names=None, msg_macros=None,
                             source_root=None):
    """R1 done_check 外部调用形符号存在性交叉（诚实窄作用域，零误报）。

    提取每个 business task 的 done_check+description 中【调用形】符号（\\bname\\s*(）。
    逐符号走判定级联（任一命中即放行，全部不中 → violation）：
      1. self_prefixes  命中 → 本模块计划新建符号，跳过（不查存在性，否则误报）；
      2. 非 external_prefixes（默认 /）→ prose 澄清括号（link_man(linkid=2)、
         DSC(state)、gps_data(...)），忽略（不查、不报）；
      2b. prose 实参标注守卫：括号内首个 token 命中 prose_annotation_patterns
          （默认模块 ID 标注 MOD-NNN，如 'storage_if(MOD-034)' 是模块号澄清非调用）
          → 跳过；亦对 known_module_names（registry 模块名 + repo-interfaces 头文件主干）
          直呼放行。真实 C 调用实参不可能是 MOD-NNN（含连字符，非合法标识符）→ 零漏检。
      3. framework_prefixes 命中（dsc_/msg_bus_/utils_ 等）→ 框架基座 API，
          任意模块可用，放行（不依赖本模块 repo-interfaces 是否探测到 common/ 头）；
      4. 在 declared_symbols ∪ upstream_apis ∪ SYSTEM_WHITELIST ∪ baseline_symbols 中 → 放行；
      4b. ISSUE-17：消息总线宏族 MSG_(MID|SID)_XXX 与 *_msg_def.h / msg_bus_if.h
          内 #define MSG_* 宏（msg_macros，run() 启动时收集）→ 公共契约面，放行；
      5. 是上述集合某符号的【前缀】（如 ia_sif 是 ia_sif_open 的族名简写）→ 放行；
         注：仅"短是长的前缀"，拼写错误（更长）不受庇护。
      6. ISSUE-17：仍未命中时对 source_root 头文件做一次符号 grep 实证——可实证 → 记
         needs_source_verify（不判 violation，由审查 controller 决定实证降级或维持），
         与 R4 同级；grep 不到才 violation。
    设计依据：prose 中  名字后跟 (模块号)/(参数示例) 常是澄清非调用，且 plan 生成器
    可能提及本模块 repo-interfaces 未探测的框架 API → 以上级联确保零误报，同时仍能抓
    真正臆造的  符号（不在任何集合、非框架前缀、非任何符号前缀、括号内非模块号标注、
    源码亦 grep 不到）。

    prose_annotation_patterns：来自 lint_rules 配置（数据驱动，默认含模块 ID 标注），
    每条按 re 在括号后位置匹配首个实参 token。
    known_module_names：registry module_catalog.module_name ∪ repo-interfaces 头文件主干，
    命中即放行（模块名/接口名直呼，非函数调用）。
    msg_macros：消息总线宏名集合（MSG_* #define，源头 *_msg_def.h + msg_bus_if.h）。
    source_root：应用源码根（needs_source_verify 实证 grep 用），None 时跳过实证。
    """
    declared = set(declared_symbols) | set(upstream_apis) | set(baseline_symbols)
    whitelist = declared | SYSTEM_WHITELIST | set(msg_macros or [])
    name_set = set(known_module_names or [])
    _MSG_MACRO_RE = re.compile(r'^MSG_(?:MID|SID)_[A-Z0-9_]+$')

    # needs_source_verify 实证：受限 grep 头文件（#define/声明/函数定义形）
    _src_header_cache = None

    def _grep_in_source(sym):
        nonlocal _src_header_cache
        if not source_root or not Path(source_root).exists():
            return False
        if _src_header_cache is None:
            texts = []
            for root, _dirs, files in os.walk(source_root):
                norm = root.replace('\\', '/')
                if '/sdk/' in norm + '/':
                    continue
                for f in files:
                    if f.endswith('.h'):
                        try:
                            texts.append(Path(root, f).read_text(encoding='utf-8', errors='ignore'))
                        except OSError:
                            pass
            _src_header_cache = '\n'.join(texts)
        hay = _src_header_cache
        return bool(re.search(r'#\s*define\s+' + re.escape(sym) + r'\b', hay)
                    or re.search(r'\b' + re.escape(sym) + r'\s*\(', hay))

    # 编译 prose 标注模式（容错：单条非法不影响其余）
    compiled_prose = []
    for pat in (prose_annotation_patterns or []):
        try:
            compiled_prose.append(re.compile(pat))
        except re.error:
            pass

    def _ok(sym):
        if any(sym.startswith(p) for p in framework_prefixes):
            return True
        if sym in whitelist:
            return True
        if _MSG_MACRO_RE.match(sym):
            return True
        if name_set and sym in name_set:
            return True
        # 族名简写：sym 是某 declared/upstream/baseline 符号的前缀
        return any(d.startswith(sym) for d in declared)

    violations = []
    needs_verify = []
    for t in tasks or []:
        if not isinstance(t, dict):
            continue
        if t.get('type', 'business') != 'business':
            continue
        tid = t.get('task_id', '?')
        texts = [x for x in (t.get('done_check') or []) if isinstance(x, str)]
        if isinstance(t.get('description'), str):
            texts.append(t['description'])
        joined = '\n'.join(texts)
        seen = set()
        for m in _CALL_RE.finditer(joined):
            sym = m.group(1)
            if sym in seen:
                continue
            seen.add(sym)
            if any(sym.startswith(p) for p in self_prefixes):
                continue
            if not any(sym.startswith(p) for p in external_prefixes):
                continue
            # 2b. prose 实参标注守卫：括号内首个 token 命中配置模式（MOD-NNN 模块号标注）
            # → prose 澄清提及，跳过。切片让 ^ 锚定括号后位置（match(string,pos) 的 ^ 仍指
            # string 开头，故不用 pos 形式）。
            if compiled_prose:
                tail = joined[m.end():m.end() + 32]
                if any(p.match(tail) for p in compiled_prose):
                    continue
            if _ok(sym):
                continue
            # ISSUE-17 步骤 2：源码可实证 → needs_source_verify（不判 violation）
            if _grep_in_source(sym):
                needs_verify.append({
                    'task_id': tid,
                    'field': 'done_check',
                    'symbol': sym,
                    'note': '源码 grep 可实证（声明/定义存在）但不在 registry 放行集——'
                            'registry 覆盖缺口，由审查 controller 决定实证降级或补登记',
                })
                continue
            violations.append({
                'task_id': tid,
                'field': 'done_check',
                'symbol': sym,
                'hint': 'done_check/description 引用的 / 调用形符号不在 '
                        'declared_symbols ∪ upstream_apis ∪ 系统白名单 ∪ baseline_frozen '
                        '∪ 消息总线宏族(MSG_*), '
                        '亦非框架基座前缀/已知符号族名前缀/模块名直呼，源码 grep 亦不可实证'
                        '（疑为臆造/失准上游 API）',
            })
    result = {}
    if needs_verify:
        result['needs_source_verify'] = needs_verify
    if violations:
        result['status'] = 'violation'
        result['violations'] = violations
    else:
        result['status'] = 'needs_source_verify' if needs_verify else 'ok'
    return result


def rule_r2_placeholder(tasks, patterns, exemption_patterns=None,
                        win_before=30, win_after=50):
    """R2 占位值模式：done_check/description 命中 patterns → violation（带上下文豁免）。

    占位值（admin/admin、123456、password=test 等）作为 done_check 完成断言是
    "假承诺"——断言本身不真实。模式为正则字符串（来自 config.placeholder_patterns）。

    上下文豁免（exemption_patterns）：命中后取窗口 [m.start()-win_before, m.end()+win_after]，
    若匹配任一豁免模式（UF-/followup/预留/降级/注册占位/骨架 等闭环跟踪语义），判为描述性
    说明（非裸占位承诺）跳过。豁免模式来自 config.placeholder_exemption_context_patterns，
    走 rules_cfg.get() 容错（旧配置缺键不报 INVALID_ARGS，向后兼容）。
    无 tbd_flags 豁免：占位值在 done_check 中本就不该出现，CHK-COMMON-TBD 对内容字段裸
    占位同样计 violation。
    """
    compiled = []
    for p in patterns or []:
        try:
            compiled.append((str(p), re.compile(str(p))))
        except re.error:
            continue  # 非法正则跳过，不阻断其余模式
    compiled_exemption = []
    for p in exemption_patterns or []:
        try:
            compiled_exemption.append(re.compile(str(p)))
        except re.error:
            continue
    violations = []
    for t in tasks or []:
        if not isinstance(t, dict):
            continue
        if t.get('type', 'business') != 'business':
            continue
        tid = t.get('task_id', '?')
        texts = []
        dc = t.get('done_check') or []
        texts.extend(x for x in dc if isinstance(x, str))
        if isinstance(t.get('description'), str):
            texts.append(t['description'])
        joined = '\n'.join(texts)
        for pat, rx in compiled:
            m = rx.search(joined)
            if m:
                # 上下文豁免：命中点 ±窗口 内匹配任一闭环跟踪/降级标注 → 描述性说明，跳过
                if compiled_exemption:
                    ctx = joined[max(0, m.start() - win_before):m.end() + win_after]
                    if any(p.search(ctx) for p in compiled_exemption):
                        continue
                snippet = joined[max(0, m.start() - 10):m.end() + 10]
                violations.append({
                    'task_id': tid,
                    'field': 'done_check',
                    'pattern': pat,
                    'match': m.group(0),
                    'snippet': snippet,
                    'hint': 'done_check/description 含占位值，不得作为完成断言（应落 tbd_flags '
                            '或真实派生方案）',
                })
                break  # 单 task 单 pattern 命中一次即可
    if violations:
        return {'status': 'violation', 'violations': violations}
    return {'status': 'ok'}


def rule_r3_contract_drift(plan_contract, registry_interface_contract,
                           registry_has_semantic):
    """R3 契约防漂移：Registry semantic 断言 + plan cross_module_api_contract 与 Registry 比对。

    - registry_has_semantic=False（Registry 旧版，pre-b428446a 实测回填，无 validation.semantic）
      → skipped + hint（项目级上游条件，浮现但不逐模块硬阻塞；重跑 swe-arch-if 一次性清扫）。
    - plan 无 cross_module_api_contract → skipped（老 plan 兼容）。
    - 否则逐条按 (provider_module, function) 在 Registry interface_contract 查同名条目，
      比对 header_path / signature；不一致或 plan 引用不在 Registry → violation（plan 抄抄了
      失准/陈旧数据，D3-3 类）。
    """
    if not registry_has_semantic:
        return {'status': 'skipped', 'reason': 'registry_semantic_missing',
                'hint': 'Registry validation.semantic 缺失（旧版 pre-实测回填），'
                        '重跑 swe-arch-if 生成含 semantic 计数的实测回填版 Registry；'
                        '此后本规则方可比对 plan↔Registry 漂移'}
    if not plan_contract:
        return {'status': 'skipped', 'reason': 'plan_no_cross_module_api_contract'}

    # 建 (provider_module, function) → entry 索引
    index = {}
    ric = registry_interface_contract or {}
    for mod_id, entries in ric.items():
        if not isinstance(entries, list):
            continue
        for e in entries:
            if isinstance(e, dict) and e.get('function'):
                index[(mod_id, e['function'])] = e

    violations = []
    skipped_empty_function = []
    for pc in plan_contract:
        if not isinstance(pc, dict):
            continue
        fn = pc.get('function', '')
        # 空函数条目（典型：interface_action=retain 保留既有 API，Registry 未登记具体函数名）：
        # plan 未声称具体 API，无"漂移/虚构"可言——属上游 Registry 覆盖缺口，plan 生成器已记
        # unresolved[] + followup_arch_update=true 跟踪。跳过不报 violation，否则 retain 条目
        # 必然 not_in_registry 误报阻塞编码门。new 条目空函数属命名缺陷，由 R1/CHK-PLAN-001 兜底。
        if not fn or not str(fn).strip():
            skipped_empty_function.append({
                'provider_module': pc.get('provider_module'),
                'interface_action': pc.get('interface_action'),
            })
            continue
        key = (pc.get('provider_module'), fn)
        entry = index.get(key)
        if entry is None:
            violations.append({
                'function': fn, 'provider_module': pc.get('provider_module'),
                'field': 'reference', 'reason': 'not_in_registry',
                'hint': 'plan cross_module_api_contract 引用的 (provider,function) 在 '
                        'Registry interface_contract 中不存在（plan 抄抄了陈旧/虚构契约）',
            })
            continue
        if str(pc.get('header_path', '')) != str(entry.get('header_path', '')):
            violations.append({
                'function': fn, 'provider_module': pc.get('provider_module'),
                'field': 'header_path', 'reason': 'drift',
                'plan_value': pc.get('header_path'),
                'registry_value': entry.get('header_path'),
                'hint': 'plan header_path 与 Registry 实测回填值不一致（plan 陈旧，需重跑 plan）',
            })
        if str(pc.get('signature', '')) != str(entry.get('signature', '')):
            violations.append({
                'function': fn, 'provider_module': pc.get('provider_module'),
                'field': 'signature', 'reason': 'drift',
                'plan_value': pc.get('signature'),
                'registry_value': entry.get('signature'),
                'hint': 'plan signature 与 Registry 不一致',
            })
    if violations:
        return {'status': 'violation', 'violations': violations,
                'skipped_empty_function': skipped_empty_function}
    if skipped_empty_function:
        return {'status': 'ok',
                'skipped_empty_function': skipped_empty_function,
                'note': '空函数 retain 条目为 Registry 覆盖缺口（plan 已记 unresolved[]），非漂移'}
    return {'status': 'ok'}


def rule_r4_delegation_review(module_id, dependency_contract,
                              declared_symbols_with_module, keywords,
                              tasks, self_prefixes, framework_prefixes):
    """R4 委托决策对照表（D3-1 证据面，needs_human_review，不计 violation，不影响退出码）。

    1. 取 dependency_contract 中 caller==module_id 且 description 命中 delegation_keywords
       的边（arch 的"复用/委托/经由"类决策）。
    2. 无此类边 → ok（本模块无委托决策，无需人工判定）。
    3. 有边 → 收集 tasks done_check+description 中引用的、归属【其他上游模块】的
       / 调用形符号（按 declared_symbols[].upstream_module 归类），渲染对照表，
       status=needs_human_review。供 CHK-PLAN-002 人工判定"done_check 引用路线与委托决策
       是否矛盾"——本规则不做语义判定（词表→黑名单自动判误报高：合法依赖边与委托边共存）。
    """
    sym2mod = {}
    for s in declared_symbols_with_module or []:
        if isinstance(s, dict) and s.get('name') and s.get('upstream_module'):
            sym2mod[s['name']] = s['upstream_module']

    edges = []
    for e in dependency_contract or []:
        if not isinstance(e, dict):
            continue
        if str(e.get('caller')) != str(module_id):
            continue
        desc = str(e.get('description') or '')
        if any(kw and kw in desc for kw in keywords):
            edges.append({'callee': e.get('callee'), 'type': e.get('type'),
                          'description': desc})
    if not edges:
        return {'status': 'ok', 'delegation_edges': [],
                'referenced_upstream_modules': {}}

    # 抽取 done_check+description 中【裸  标识符】（非仅调用形——done_check 常以
    # "调用 ia_mqtt_init/connect 建立" 无括号形式提及 API），排除自前缀/框架基座前缀，
    # 按 declared_symbols[].upstream_module 归类。R4 是人工证据面（不自动判），多捕可接受、
    # 噪声由人工剔除。
    bare_re = re.compile(r'\b([A-Za-z][A-Za-z0-9_]+)\b')
    referenced: dict[str, list[str]] = {}
    seen = set()
    for t in tasks or []:
        if not isinstance(t, dict) or t.get('type', 'business') != 'business':
            continue
        texts = [x for x in (t.get('done_check') or []) if isinstance(x, str)]
        if isinstance(t.get('description'), str):
            texts.append(t['description'])
        joined = '\n'.join(texts)
        for m in bare_re.finditer(joined):
            sym = m.group(1)
            if sym in seen:
                continue
            seen.add(sym)
            if any(sym.startswith(p) for p in self_prefixes):
                continue
            if any(sym.startswith(p) for p in framework_prefixes):
                continue
            mod = sym2mod.get(sym)
            if mod:
                referenced.setdefault(mod, []).append(sym)

    return {
        'status': 'needs_human_review',
        'delegation_edges': edges,
        'referenced_upstream_modules': referenced,
        'note': '请人工判定 done_check 引用的上游符号路线是否与委托/复用决策矛盾'
                '（决策边要求 X，done_check 却承诺调用被替代层 Y → 偏离；'
                '上游符号用于决策未覆盖的职责（如组包收发）→ pass）',
    }


def rule_r5_granularity(tasks, swrs, divisor, max_files):
    """R5 粒度算术（吸收旧 CHK-PLAN-003，参数来自 config，消灭原 criteria 魔数）。

    (a) business_task_count ≥ ceil(primary_swr_count / granularity_divisor)——下限，
        防止 SWR 被过度合并（M-X12）；
    (b) 每个 business task 的 target_files ≤ target_files_max——上限，防止单 task 过大。
    primary SWR = role≠co-impl；primary 为 0 时不施加下限（COMMON/纯骨架兼容）。
    """
    import math
    primary = sum(
        1 for s in (swrs or [])
        if isinstance(s, dict) and s.get('role') != 'co-impl' and s.get('id')
    )
    biz = [t for t in (tasks or [])
           if isinstance(t, dict) and t.get('type', 'business') == 'business']
    violations = []

    if primary > 0 and divisor > 0:
        floor = math.ceil(primary / divisor)
        if len(biz) < floor:
            violations.append({
                'reason': 'business_tasks_below_floor',
                'primary_swr_count': primary, 'floor': floor,
                'business_task_count': len(biz), 'divisor': divisor,
                'hint': f'business task 数 {len(biz)} < 下限 ceil({primary}/{divisor})={floor}'
                        f'，SWR 疑被过度合并',
            })

    for t in biz:
        tf = t.get('target_files') or []
        if isinstance(tf, list) and len(tf) > max_files:
            violations.append({
                'reason': 'target_files_exceeds_max',
                'task_id': t.get('task_id', '?'),
                'target_files_count': len(tf), 'max_files': max_files,
                'hint': f'{t.get("task_id", "?")} 的 target_files 数 {len(tf)} > 上限 {max_files}'
                        f'，单 task 覆盖过多文件',
            })

    if violations:
        return {'status': 'violation', 'violations': violations}
    return {'status': 'ok'}


def rule_r6_common_refs(common_deps, assembly_refs, common_task_ids):
    """R6 COMMON 引用比对（吸收旧 CHK-PLAN-005）。

    - common_deps 为空 → skipped（本模块无 COMMON 依赖）。
    - common_deps 非空但 common_task_ids 为空（COMMON plan 文件缺失/无 tasks）→ violation。
    - common_deps 每条须在 common_task_ids 中（dangling_ref）。
    - assembly.common_task_ref 与 common_deps 集合须一致（assembly_mismatch）。
    """
    deps = list(common_deps or [])
    if not deps:
        return {'status': 'skipped', 'reason': 'common_deps_empty'}
    ids = set(common_task_ids or [])
    violations = []
    if not ids:
        violations.append({'reason': 'common_plan_missing',
                           'common_deps': deps,
                           'hint': 'common_deps 非空但 COMMON plan（coding-plan-common.md）'
                                   '不存在或无 tasks'})
    else:
        for d in deps:
            if d not in ids:
                violations.append({'reason': 'dangling_ref', 'task_id': d,
                                   'hint': f'common_deps 引用 {d}，COMMON plan tasks 中不存在'})
    if assembly_refs is not None:
        aref = set(assembly_refs or [])
        if aref != set(deps):
            violations.append({'reason': 'assembly_mismatch',
                               'common_deps': sorted(set(deps)),
                               'assembly_common_task_ref': sorted(aref),
                               'hint': 'assembly.common_task_ref 与 common_deps 集合不一致'})
    if violations:
        return {'status': 'violation', 'violations': violations}
    return {'status': 'ok'}


def rule_r7_anchors(arch_lines, arch_anchor_line, module_id, swrs, srs_lines):
    """R7 锚点存在性（吸收旧 CHK-PLAN-006 存在性半句）。

    忠实吸收旧 CHK-PLAN-006 的"章节存在 + 命中"语义——**存在性**，非精确行匹配：
      - arch：module_id 在 SW-ARCH 文件中【出现】即 ok（不绑定 arch_anchor_line 精确行，
        因 arch 编辑会导致行号整体漂移，精确匹配对全部 plan 误报；arch_anchor_line 仅作
        上下文记录）。module_id 不在 arch → violation（模块未入架构）。
      - srs：每个 primary SWR（role≠co-impl）的 id 在 SW-SRS 文件中【出现】即 ok；
        不出现 → violation（SWR 未入需求）。co-impl 不验（与 plan_io 口径一致）。
      - arch_lines / srs_lines 为空 → 对应段 skipped（文件不可读属装配层问题）。
    """
    violations = []
    if arch_lines:
        if not any(module_id in line for line in arch_lines if isinstance(line, str)):
            violations.append({'field': 'arch_anchor', 'reason': 'module_id_not_in_arch',
                               'module_id': module_id,
                               'declared_anchor_line': arch_anchor_line})
    if srs_lines:
        for s in swrs or []:
            if not isinstance(s, dict) or s.get('role') == 'co-impl':
                continue
            sid = s.get('id')
            if not sid:
                continue
            if not any(sid in line for line in srs_lines if isinstance(line, str)):
                violations.append({'field': 'srs_anchor', 'reason': 'swr_id_not_in_srs',
                                   'swr_id': sid, 'srs_anchor': s.get('srs_anchor')})

    if not arch_lines and not srs_lines:
        return {'status': 'skipped', 'reason': 'arch_and_srs_lines_empty'}
    if violations:
        return {'status': 'violation', 'violations': violations}
    return {'status': 'ok'}


# ===========================================================================
# IO 装配（读文件 → 调纯规则 → 汇总）
# ===========================================================================

def _registry_path_for(arch_file: str) -> tuple[str | None, list[str]]:
    """从 arch_file 所在目录 glob sw-contract-registry-*.json，取 mtime 最新。

    返回 (path, warnings)；多命中 → warnings 记录；无命中 → (None, [])。
    """
    warnings: list[str] = []
    d = Path(arch_file).resolve().parent
    cands = sorted(d.glob('sw-contract-registry-*.json'))
    if not cands:
        return None, warnings
    if len(cands) > 1:
        latest = max(cands, key=lambda p: p.stat().st_mtime)
        warnings.append(
            f'Registry 多命中({len(cands)}个)，取 mtime 最新 {latest.name}；'
            f'其余: {[p.name for p in cands if p != latest]}'
        )
        return str(latest), warnings
    return str(cands[0]), warnings


def _git_blob_sha(path: str) -> str:
    """返回文件 git blob sha（无 git 或未跟踪 → 空串）。供报告基线锚定。"""
    import subprocess
    try:
        out = subprocess.run(
            ['git', 'hash-object', path],
            capture_output=True, text=True, timeout=5,
        )
        if out.returncode == 0:
            return out.stdout.strip()
    except Exception:
        pass
    return ''


def run(plan_file: str, config_path: str, index_file: str | None = None):
    """装配入口：读 plan/config/repo-interfaces/registry/common，跑七规则，返回 (result, exit_code)。"""
    plan_path = Path(plan_file)
    if not plan_path.is_file():
        return {'error': 'plan_file 不存在', 'plan_file': plan_file}, ExitCode.FILE_NOT_FOUND
    config = load_config(config_path)
    if config is None:
        return {'error': 'config 不存在或非法', 'config': config_path}, ExitCode.FILE_NOT_FOUND

    plan_text = plan_path.read_text(encoding='utf-8')
    fm = extract_frontmatter_yaml(plan_text)
    if not isinstance(fm, dict):
        return {'error': 'plan frontmatter 解析失败', 'plan_file': plan_file}, ExitCode.INVALID_ARGS

    module_id = str(fm.get('module_id') or '')
    module_name = str(fm.get('module_name') or '')
    try:
        rules_cfg = resolve_rules(config, module_name)
    except KeyError as e:
        return {'error': f'规则参数非法: {e}', 'config': config_path}, ExitCode.INVALID_ARGS

    tasks = fm.get('tasks') or []
    swrs = fm.get('swrs') or []

    # repo-interfaces（符号白名单来源）
    declared_symbols: set[str] = set()
    declared_with_module: list[dict] = []
    known_module_names: set[str] = set()   # R1 B2 防御纵深：模块名/接口名直呼放行
    ri_path = fm.get('repo_interfaces_file')
    if ri_path and Path(ri_path).is_file():
        ri = json.loads(Path(ri_path).read_text(encoding='utf-8'))
        for s in ri.get('declared_symbols') or []:
            if isinstance(s, dict) and s.get('name'):
                declared_symbols.add(s['name'])
                declared_with_module.append(s)
        # 头文件主干（common/storage/storage_if.h → storage_if）加入 R1 模块名白名单，
        # 覆盖 done_check 中接口头名直呼（非函数调用）的 prose 场景。
        for h in ri.get('resolved_headers') or []:
            if isinstance(h, str):
                stem = Path(h).stem
                if stem:
                    known_module_names.add(stem)

    # R1 放行集：统一从 plan frontmatter 抽全部声明/引用符号（baseline_frozen 全段 +
    # shared_type_contract + pp_additions + cross_module_api_contract + upstream_apis），
    # 复用 plan_io._collect_plan_declared_symbols（消除旧 612-619 重复且漏抽 module_decl
    # 四键/enums.values/structs.fields + 漏抽 shared_type/pp_additions/cross_module 的实现）
    plan_declared_symbols = _collect_plan_declared_symbols(fm)

    # Registry（R3/R4 来源）
    registry: dict = {}
    registry_warnings: list[str] = []
    arch_file = str(fm.get('arch_file') or '')
    reg_path, registry_warnings = _registry_path_for(arch_file)
    if reg_path:
        registry = json.loads(Path(reg_path).read_text(encoding='utf-8'))

    # registry 全局公开 API 并入 R1 放行集（interface_contract 是跨模块 API 权威源，
    # 任意模块可调用的公开 API；解决 done_check 引用他模块 registry 登记 API 的 grounding）
    for _mod_entries in (registry.get('interface_contract') or {}).values():
        for _e in _mod_entries or []:
            if isinstance(_e, dict) and isinstance(_e.get('function'), str):
                _fn = _e['function'].strip()
                if _fn:
                    plan_declared_symbols.add(_fn)

    ic = registry.get('interface_contract') or {}
    val = registry.get('validation') or {}
    registry_has_semantic = isinstance(val.get('semantic'), (dict, str)) and bool(val.get('semantic'))

    # registry module_catalog.module_name 加入 R1 模块名白名单（B2 防御纵深：模块名直呼放行）
    mc = registry.get('module_catalog') or {}
    mc_items = mc.values() if isinstance(mc, dict) else (mc if isinstance(mc, list) else [])
    for m in mc_items:
        if isinstance(m, dict) and m.get('module_name'):
            known_module_names.add(m['module_name'])

    # COMMON plan（R6）
    common_task_ids: set[str] = set()
    common_path = plan_path.parent / 'coding-plan-common.md'
    if common_path.is_file():
        cfm = extract_frontmatter_yaml(common_path.read_text(encoding='utf-8'))
        for t in (cfm or {}).get('tasks') or []:
            if isinstance(t, dict) and t.get('task_id'):
                common_task_ids.add(t['task_id'])

    # SW-SRS（R7）
    srs_lines: list[str] = []
    srs_file = str(fm.get('srs_file') or '')
    if srs_file and Path(srs_file).is_file():
        srs_lines = Path(srs_file).read_text(encoding='utf-8').splitlines()

    # arch（R7）
    arch_lines: list[str] = []
    if arch_file and Path(arch_file).is_file():
        arch_lines = Path(arch_file).read_text(encoding='utf-8').splitlines()

    # ISSUE-17：消息总线宏族收集——project/source/app_src/**/*_msg_def.h 与
    # common/core/msg_bus_if.h 内全部 #define MSG_* 宏并入 R1 放行集
    # （公共契约面；源头在各 *_msg_def.h，registry 不登记）
    msg_macros: set[str] = set()
    _src_root = str(fm.get('project_path') or 'project/source/app_src')
    if Path(_src_root).exists():
        _msg_def_files = list(Path(_src_root).glob('**/*_msg_def.h'))
        _core_if = Path(_src_root) / 'common' / 'core' / 'msg_bus_if.h'
        if _core_if.is_file():
            _msg_def_files.append(_core_if)
        for _mf in _msg_def_files:
            try:
                for _dm in re.finditer(r'#\s*define\s+(MSG_[A-Z0-9_]+)',
                                        _mf.read_text(encoding='utf-8', errors='ignore')):
                    msg_macros.add(_dm.group(1))
            except OSError:
                pass

    r1 = rule_r1_symbol_existence(
        tasks, declared_symbols, set(), plan_declared_symbols,
        rules_cfg['self_symbol_prefixes'], rules_cfg['external_symbol_prefixes'],
        rules_cfg['framework_symbol_prefixes'],
        prose_annotation_patterns=rules_cfg.get('prose_annotation_patterns'),
        known_module_names=known_module_names,
        msg_macros=msg_macros,
        source_root=_src_root if Path(_src_root).exists() else None)
    r2 = rule_r2_placeholder(
        tasks,
        rules_cfg['placeholder_patterns'],
        exemption_patterns=rules_cfg.get('placeholder_exemption_context_patterns'),
        win_before=rules_cfg.get('placeholder_exemption_window_before', 30),
        win_after=rules_cfg.get('placeholder_exemption_window_after', 50))
    r3 = rule_r3_contract_drift(
        fm.get('cross_module_api_contract'), ic, registry_has_semantic)
    r4 = rule_r4_delegation_review(
        module_id, registry.get('dependency_contract') or [],
        declared_with_module, rules_cfg['delegation_keywords'],
        tasks, rules_cfg['self_symbol_prefixes'], rules_cfg['framework_symbol_prefixes'])
    r5 = rule_r5_granularity(
        tasks, swrs, rules_cfg['granularity_divisor'], rules_cfg['target_files_max'])
    r6 = rule_r6_common_refs(
        fm.get('common_deps'), (fm.get('assembly') or {}).get('common_task_ref'),
        common_task_ids)
    r7 = rule_r7_anchors(
        arch_lines, fm.get('arch_anchor_line'), module_id, swrs, srs_lines)

    rules_out = {
        'R1_symbol_existence': r1,
        'R2_placeholder': r2,
        'R3_contract_drift': r3,
        'R4_delegation_review': r4,
        'R5_granularity': r5,
        'R6_common_refs': r6,
        'R7_anchors': r7,
    }
    violation_count = sum(
        1 for k, v in rules_out.items()
        if k != 'R4_delegation_review' and isinstance(v, dict) and v.get('status') == 'violation'
    )
    needs_review = 1 if isinstance(r4, dict) and r4.get('status') == 'needs_human_review' else 0
    skipped = sum(
        1 for v in rules_out.values()
        if isinstance(v, dict) and v.get('status') == 'skipped'
    )

    result = {
        'module_id': module_id,
        'module_name': module_name,
        'plan_file': plan_file,
        'baseline': {
            'plan_sha': _git_blob_sha(plan_file),
            'registry_sha': _git_blob_sha(reg_path) if reg_path else '',
        },
        'warnings': registry_warnings,
        'rules': rules_out,
        'summary': {
            'violations': violation_count,
            'needs_human_review': needs_review,
            'skipped': skipped,
        },
    }
    exit_code = (ExitCode.PLAN_LINT_VIOLATION if violation_count > 0 else ExitCode.SUCCESS)
    return result, exit_code


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='编码计划审查机械门禁 GATE-PLAN-LINT')
    ap.add_argument('--plan-file', required=True)
    ap.add_argument('--config', required=True,
                    help='review-swe_coding_plan.yaml（meta.lint_rules 规则参数源）')
    ap.add_argument('--index-file', default=None,
                    help='coding-plan-index.md（预留，当前未用）')
    ap.add_argument('--pretty', action='store_true', help='缩进输出 JSON')
    args = ap.parse_args(argv)

    result, code = run(args.plan_file, args.config, args.index_file)
    print(json.dumps(result, ensure_ascii=False,
                     indent=(2 if args.pretty else None)))
    return code.value


if __name__ == '__main__':
    sys.exit(main())
