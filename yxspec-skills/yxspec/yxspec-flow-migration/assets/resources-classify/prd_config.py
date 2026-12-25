#!/usr/bin/env python3
"""
prd_config.py — PRD 流程行为常量的唯一取值源（三级链：workspace config → CLI 实参 → 代码缺省）

职责（genericity-checklist §2「行为常量三态」的 config-tunable 承载件）：
  * 读取业务 workspace 的 `project/config/yxspec.json`，取 `prd` 节；
  * **按键合并**（genericity-checklist §3）：项目文件只覆盖显式给出的键，缺键回退框架缺省，
    禁止整文件替换；
  * 兼容顶层同名键（`anchor_template` / `anchor_template_dir`）作为 `prd` 节缺键时的回退；
  * 向包内其它脚本提供统一入口 `load()` / `get()` / `resolve_anchor_template()`；
  * 非 UTF-8 配置**不得静默丢弃**：`decode_errors()` 供调用方取用，进程内首次读取即向
    stderr 落一条 stats/issues 信封（此前只写函数属性、无读取方 = 配置被悄悄换成缺省）。

零硬编码约束：本文件不得出现任何项目专名（产品线/客户/型号）；所有缺省值均为框架缺省，
可被 workspace config 覆盖。业务锚点模板路径**只从 workspace config 取**，不在本包内写死。

用法:
  python3 prd_config.py show [--workspace-root DIR]
  python3 prd_config.py get <key> [--workspace-root DIR] [--override VALUE]
  python3 prd_config.py resolve-anchor-template [--workspace-root DIR]
  python3 prd_config.py anchor-map [--workspace-root DIR]   # 每行 LITERAL=VALUE（--map 实参）
退出码: 0=成功, 1=取值失败（如锚点模板未配置）
"""

import json
import os
import re
import sys

CONFIG_REL = os.path.join('project', 'config', 'yxspec.json')
PROMPTS_REL = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, 'prompts')
_ANCHOR_LITERAL_RE = re.compile(r'([A-Za-z0-9_.\-]+-anchor-template\.ya?ml)')
_ANCHOR_PATH_RE = re.compile(r'((?:[A-Za-z0-9_.\-]+/)+[A-Za-z0-9_.\-]+-anchor-template\.ya?ml)')

# 框架缺省（config-tunable 的第三级）；任何项目都可通过 workspace config 覆盖。
DEFAULTS = {
    # 业务锚点模板：唯一活源在 workspace project/config/ 下，本包不携带、不写死路径。
    # 缺省 None 表示「必须由 workspace config 提供」，未提供时取值失败并报 ANCHOR_TEMPLATE_UNSET。
    'anchor_template': None,
    'anchor_template_dir': os.path.join('project', 'config', 'anchor-templates'),
    # 源 prompt 中出现的锚点模板文件名字面（业务配置提供，如某产品线模板名）。
    # 框架代码不携带任何产品线名：派发时由 anchor_maps() 用它生成 --map 对。
    'anchor_template_anchor': None,
    # Phase 1 sliding-window 槽位（source 硬数值 7 的 config 化出口）
    'extract_workers': 7,
    # 每 Phase 独立 retry 上限
    'retry_limit_phase': 3,
    # spawn 失败退避（限流/瞬时错误）
    'spawn_backoff': {
        'base_sec': 15,
        'factor': 2.0,
        'max_sec': 300,
        'max_attempts': 5,
        'jitter_ratio': 0.2,
    },
    # 派发看门狗（停摆检测与补派）。max_redispatch = **总派发次数上限（含首发）**，
    # 按 batch 键记账（换 worker id 不重置预算）：2 = 首发 1 次 + 补派 1 次，
    # 第 2 次超时即 escalated（对齐 SFP-2026-001 FIX-02「同 batch 连续 2 次超时→escalated」）。
    'watchdog': {
        'stall_sec': 900,
        'max_redispatch': 2,
    },
    # 行段覆盖门
    'coverage': {
        'min_file_coverage': 0.98,
        'min_line_coverage': 0.95,
    },
    # Sign off 前置门是否强制（false 仅用于调试，正常流程必须 true）
    'signoff_required': True,
}

# 顶层同名键回退表：prd 节缺键时按此从配置顶层取
_TOP_LEVEL_FALLBACK = {
    'anchor_template': 'anchor_template',
    'anchor_template_dir': 'anchor_template_dir',
    'anchor_template_anchor': 'anchor_template_anchor',
}


def _deep_merge(base, override):
    """按键合并：override 中显式给出的键覆盖 base 同名键；嵌套 dict 递归合并。"""
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


# 非 UTF-8 配置的显式可见化登记（path -> message）。进程内首次读到即向 stderr 落一条
# stats/issues 信封；调用方也可用 decode_errors() 取用后并入自身 envelope 的 stats/issues。
_DECODE_ERRORS = {}


def decode_errors():
    """返回本进程已记录的非 UTF-8 配置错误 {path: message}，供调用方落 stats/issues。

    没有这个读取方时，`UnicodeDecodeError` 分支只写函数属性、无人消费 → 非 UTF-8 的
    workspace 配置被静默丢弃、prd 节覆盖全部失效而调用方毫不知情（本次修复的正是这一点）。
    """
    return dict(_DECODE_ERRORS)


def _report_decode_error(path, msg):
    """首次发现即显式可见化：stderr 落一条 stats/issues 信封，并登记供调用方取用。"""
    if path in _DECODE_ERRORS:
        return
    _DECODE_ERRORS[path] = msg
    sys.stderr.write(json.dumps({
        'passed': True,
        'stats': {'config_decode_error': msg, 'config_path': path},
        'issues': [msg],
        'auto_fixed': [],
    }, ensure_ascii=False) + '\n')


def _read_json(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return json.load(f)
    except UnicodeDecodeError:
        # 非 UTF-8（如 GBK）配置：显式降级 + 可见化（不裸栈崩溃，也不静默丢弃）。
        msg = 'CONFIG_DECODE_ERROR: %s 不是 UTF-8 编码，已按空配置降级（prd 节覆盖全部失效）' % path
        _read_json.decode_error = msg
        _report_decode_error(path, msg)
        return {}
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def load(workspace_root=None):
    """返回合并后的配置 dict（框架缺省 ← workspace config 顶层回退 ← workspace config prd 节）。"""
    root = workspace_root or os.getcwd()
    raw = _read_json(os.path.join(root, CONFIG_REL))

    cfg = dict(DEFAULTS)

    # 顶层同名键回退（PR-1 之后的锚点模板归属：workspace 业务配置）
    top_fallback = {}
    for src_key, dst_key in _TOP_LEVEL_FALLBACK.items():
        if isinstance(raw, dict) and raw.get(src_key) is not None:
            top_fallback[dst_key] = raw[src_key]
    cfg = _deep_merge(cfg, top_fallback)

    # prd 节覆盖（按键合并，最高优先级）
    prd_section = raw.get('prd') if isinstance(raw, dict) else None
    if isinstance(prd_section, dict):
        cfg = _deep_merge(cfg, prd_section)

    return cfg


def get(key, workspace_root=None, override=None):
    """三级取值链：override（CLI 实参）→ workspace config → 代码缺省。"""
    if override is not None:
        return override
    return load(workspace_root).get(key, DEFAULTS.get(key))


def resolve_anchor_template(workspace_root=None, override=None):
    """解析业务锚点模板路径。

    返回 (abs_path, rel_path)；未配置时抛 KeyError('ANCHOR_TEMPLATE_UNSET')。
    路径按 workspace_root 相对解析；配置值已是绝对路径时原样使用。
    """
    value = get('anchor_template', workspace_root=workspace_root, override=override)
    if not value:
        raise KeyError('ANCHOR_TEMPLATE_UNSET')
    root = workspace_root or os.getcwd()
    if not os.path.isabs(value) and os.sep not in value and '/' not in value:
        # 仅给文件名时按 anchor_template_dir 拼接（该键因此实际生效）
        base = get('anchor_template_dir', workspace_root=workspace_root) or DEFAULTS['anchor_template_dir']
        value = os.path.join(base, value)
    abs_path = value if os.path.isabs(value) else os.path.join(root, value)
    return os.path.normpath(abs_path), value


def _anchor_literals_from_prompts():
    """从包内 `prompts/`（byte-faithful 正文）抽取锚点模板源字面。

    返回 (paths, basenames)：完整路径字面与裸文件名字面，各自去重、长字面优先。
    这是「源字面」的第二权威来源：源字面本来就是 source prompt 的正文事实，直接扫正文
    比要求业务配置复制一份更不易漂移；两者都抽不到即视为无法安全重映射。
    """
    paths, bases = set(), set()
    try:
        names = sorted(os.listdir(PROMPTS_REL))
    except OSError:
        return [], []
    for name in names:
        if not name.endswith('.md'):
            continue
        try:
            with open(os.path.join(PROMPTS_REL, name), 'r', encoding='utf-8', errors='replace') as f:
                text = f.read()
        except OSError:
            continue
        paths.update(_ANCHOR_PATH_RE.findall(text))
        bases.update(_ANCHOR_LITERAL_RE.findall(text))
    return (sorted(paths, key=lambda s: (-len(s), s)),
            sorted(bases, key=lambda s: (-len(s), s)))


def anchor_maps(workspace_root=None):
    """产出锚点模板的 `--map` 对（长字面先行）与源字面来源。

    源字面优先级：业务配置 `prd.anchor_template_anchor`（或顶层同名键）→ 包内 `prompts/`
    正文扫描（`_anchor_literals_from_prompts`）。值为 `anchor_template` 解析出的 rel 路径
    与其 basename（统一正斜杠，避免 Windows 反斜杠污染 prompt）。
    两者都取不到源字面时抛 KeyError('ANCHOR_TEMPLATE_ANCHOR_UNSET')——**不猜、不静默**；
    `anchor_template` 本身未配置时抛 KeyError('ANCHOR_TEMPLATE_UNSET')。
    返回 (pairs, source)，source ∈ {'config', 'prompts-scan'}。
    """
    configured = get('anchor_template_anchor', workspace_root=workspace_root)
    _, rel = resolve_anchor_template(workspace_root=workspace_root)
    rel = rel.replace('\\', '/')
    base = os.path.basename(rel)
    directory = os.path.dirname(rel)
    paths, bases = _anchor_literals_from_prompts()
    if configured:
        # 配置字面 + 正文扫描字面取并集：正文若出现另一种字面形态（完整路径 vs 裸名），
        # 只认配置字面会静默留下未重映射的旧路径（P1-① 实测复现）。
        literals, source = [configured] + paths + bases, 'config+prompts-scan'
    else:
        literals, source = paths + bases, 'prompts-scan'
        if not literals:
            raise KeyError('ANCHOR_TEMPLATE_ANCHOR_UNSET')
    pairs, seen = [], set()
    for literal in sorted(literals, key=lambda s: (-len(s), s)):
        candidates = []
        if '/' in literal:
            candidates.append((literal, rel))            # 正文里的完整路径字面：原样重映射
        else:
            if directory:
                candidates.append((directory + '/' + literal, rel))
            candidates.append((literal, base))
        for lit, value in candidates:
            if lit not in seen:
                seen.add(lit)
                pairs.append((lit, value))
    return pairs, source


def _cmd_anchor_map(args, root):
    try:
        pairs, source = anchor_maps(workspace_root=root)
    except KeyError as exc:
        key = exc.args[0] if exc.args else 'ANCHOR_TEMPLATE_UNSET'
        if key == 'ANCHOR_TEMPLATE_ANCHOR_UNSET':
            msg = ('ANCHOR_TEMPLATE_ANCHOR_UNSET: 既未配置 prd.anchor_template_anchor，'
                   '也无法从包内 prompts/ 抽到锚点模板源字面；拒绝生成可能失效的 --map 对')
        else:
            msg = ('ANCHOR_TEMPLATE_UNSET: 业务锚点模板未配置。请在 %s 的 prd.anchor_template'
                   '（或顶层 anchor_template）指向 project/config/ 下的模板文件' % CONFIG_REL)
        print(json.dumps({
            'passed': False, 'stats': {}, 'issues': [msg], 'auto_fixed': [],
        }, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    if source == 'prompts-scan':
        sys.stderr.write(json.dumps({
            'passed': True,
            'stats': {'anchor_map_source': source,
                      'anchor_map_literals': [lit for lit, _ in pairs]},
            'issues': ['ANCHOR_TEMPLATE_ANCHOR_SCANNED: 未配置 prd.anchor_template_anchor，'
                       '源字面取自包内 prompts/ 正文；如需固定取值请显式配置该键'],
            'auto_fixed': [],
        }, ensure_ascii=False) + '\n')
    for literal, value in pairs:
        print('%s=%s' % (literal, value))
    return 0


def _cmd_show(args, root):
    print(json.dumps(load(root), ensure_ascii=False, indent=2))
    return 0


def _cmd_get(args, root):
    if not args:
        print('用法: prd_config.py get <key> [--workspace-root DIR] [--override VALUE]',
              file=sys.stderr)
        return 1
    key = args[0]
    override = _arg_value(args, '--override')
    if key not in DEFAULTS:
        print(json.dumps({
            'passed': False, 'stats': {'key': key},
            'issues': ['CONFIG_KEY_UNKNOWN: %s（合法键见 prd_config.DEFAULTS）' % key],
            'auto_fixed': [],
        }, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    value = get(key, workspace_root=root, override=override)
    if isinstance(value, (dict, list)):
        print(json.dumps(value, ensure_ascii=False, indent=2))
    else:
        print('' if value is None else value)
    return 0


def _cmd_resolve_anchor_template(args, root):
    try:
        abs_path, rel_path = resolve_anchor_template(workspace_root=root)
    except KeyError:
        print(json.dumps({
            'passed': False,
            'stats': {},
            'issues': [
                'ANCHOR_TEMPLATE_UNSET: 业务锚点模板未配置。请在 %s 的 prd.anchor_template'
                '（或顶层 anchor_template）指向 project/config/ 下的模板文件' % CONFIG_REL
            ],
            'auto_fixed': [],
        }, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    print(json.dumps({
        'passed': os.path.exists(abs_path),
        'stats': {'anchor_template_abs': abs_path, 'anchor_template_rel': rel_path,
                  'exists': os.path.exists(abs_path)},
        'issues': [] if os.path.exists(abs_path) else ['ANCHOR_TEMPLATE_MISSING: %s' % abs_path],
        'auto_fixed': [],
    }, ensure_ascii=False, indent=2))
    return 0 if os.path.exists(abs_path) else 1


def _arg_value(args, flag):
    if flag in args:
        idx = args.index(flag)
        if idx + 1 < len(args):
            return args[idx + 1]
    return None


def _strip_global(argv):
    """剥离全局 --workspace-root DIR，返回 (root, 其余 args)。"""
    root, out, i = os.getcwd(), [], 0
    while i < len(argv):
        if argv[i] == '--workspace-root' and i + 1 < len(argv):
            root = argv[i + 1]
            i += 2
            continue
        out.append(argv[i])
        i += 1
    return root, out


def main():
    # 跨平台一致：win32 文本模式会把 '\n' 翻成 '\r\n'，而 anchor-map 是行式消费
    # （controller 用 `while read -r line` 逐行转 --map），残留的 CR 会污染 --map 值。
    try:
        sys.stdout.reconfigure(newline='\n')
    except (AttributeError, OSError, ValueError):
        pass
    root, args = _strip_global(sys.argv[1:])
    if not args:
        print('用法: prd_config.py <show|get|resolve-anchor-template> [args]', file=sys.stderr)
        return 1
    cmd, rest = args[0], args[1:]
    table = {
        'show': _cmd_show,
        'get': _cmd_get,
        'resolve-anchor-template': _cmd_resolve_anchor_template,
        'anchor-map': _cmd_anchor_map,
    }
    if cmd not in table:
        print('未知命令: %s，支持: %s' % (cmd, list(table)), file=sys.stderr)
        return 1
    return table[cmd](rest, root)


if __name__ == '__main__':
    sys.exit(main())
