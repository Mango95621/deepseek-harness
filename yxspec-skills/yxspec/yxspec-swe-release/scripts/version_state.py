#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 原型标注：本文件是旧仓 monolith 单事实源脚本的**原型副本**（未改造）。原位 = 旧仓 swe-release/scripts/；
# swe-release 共用，各策略 assets/ops/ 各持一份副本；
# 待主会话统一归位 core/scripts/ops/ 后收敛为单份。纯计算子命令（parse/read-macros/write-macro/bump/promote/
# gate-scan/reconcile/state-append-history/last-tag/list-tags）可离线跑；commit/tag/push 类 git 动作经
# subprocess 调 git——strategy.md 已声明「需远端」依赖。stdlib 自包含（argparse/json/os/re/subprocess/sys/Path）。
"""version_state.py — 版本发布流水线的单事实源读写脚本

> core/scripts/ops 单源（M55 归位）：release 命令共用（version-state.json 版本账本）。

职责：
  - 解析/序列化 APP_VERSION 宏
  - 读写 chip_version.h 的 CHIP_VERSION / FIRMWARE_VERSION
  - 维护 project/releases/version-state.json（全部版本事件的账本）
  - 提供 commit/tag/push 原子动作（失败自动回滚）
  - 扫描 gate：UT/IT/static

子命令：
  parse <app_ver_str>                     → 输出 JSON 字段分解
  read-macros                             → 读三个宏到 stdout JSON
  write-macro --key APP_VERSION --value <new>  → 改宏（保留注释）
  state-get <key-path>                    → 读 state.json 中指定字段
  state-set --event <ev> [--field k=v]... → 写一条 history 事件
  bump --kind seq|upgrade                 → 计算下一版本号（不落盘）
  promote --to alpha|beta|rc|release      → 计算阶段切换后的版本号（不落盘）
  gate-scan                               → 扫描 UT/IT/static 结果，更新 state.gates
  reconcile                               → 宏 ↔ state 漂移时以宏为准
  commit-tag-push --message <m> --tag <t> [--push-sdk] [--push-main]
                                          → 原子 commit+tag+push，失败回滚
  last-tag                                → 返回 state.history 中最近一条 tag
  list-tags                               → 按 history 顺序列出全部 tag

退出码：
  0  成功
  1  逻辑错误 / gate 失败 / 漂移不可收敛
  2  I/O / 解析错误
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

ROOT = None  # 主仓根目录，在 _resolve_root() 中确定


def _resolve_root() -> Path:
    """向上搜索包含 project/source/app_src/config/app_version.h 的目录作为主仓根。

    支持三种场景：
      1. 脚本被从主仓根执行（cwd 已是主仓根）
      2. 脚本从 yxspec 子模块内执行
      3. 通过环境变量 YXSPEC_PROJECT_ROOT 显式指定
    """
    env = os.environ.get('YXSPEC_PROJECT_ROOT')
    if env:
        p = Path(env).resolve()
        if (p / 'project' / 'source' / 'app_src' / 'config' / 'app_version.h').exists():
            return p
    # 从 cwd 向上找
    for base in (Path.cwd().resolve(), Path(__file__).resolve().parent):
        cur = base
        for _ in range(8):
            if (cur / 'project' / 'source' / 'app_src' / 'config' / 'app_version.h').exists():
                return cur
            if cur.parent == cur:
                break
            cur = cur.parent
    raise RuntimeError('无法定位主仓根（未找到 project/source/app_src/config/app_version.h），请设置 YXSPEC_PROJECT_ROOT 环境变量')


def _init_paths():
    global ROOT, APP_SRC, CONFIG_DIR, APP_VER, CHIP_VER, STATE_FILE
    ROOT = _resolve_root()
    APP_SRC = ROOT / 'project' / 'source' / 'app_src'
    CONFIG_DIR = APP_SRC / 'config'
    APP_VER = CONFIG_DIR / 'app_version.h'
    CHIP_VER = CONFIG_DIR / 'chip_version.h'
    STATE_FILE = ROOT / 'project' / 'releases' / 'version-state.json'


APP_SRC = None
CONFIG_DIR = None
APP_VER = None
CHIP_VER = None
STATE_FILE = None

APP_VER_RE = re.compile(
    r'^(?P<customer>[a-z]{1,5}\d{0,4})'
    r'(?P<upgrade>\d{3})-'
    r'(?P<product>[a-z]+)(?P<platform>[a-z]\d)'
    r'(?P<hardware>h\d{2})-'
    r'(?P<feat>\d{3})'
    r'(?:-(?P<stage>alpha|beta|rc)(?P<seq>\d+))?$'
)

STAGE_ORDER = ['alpha', 'beta', 'rc', 'release']


def now_str() -> str:
    return _dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')


# ========== 版本号解析 / 序列化 ==========

def parse_app_ver(s: str) -> dict:
    m = APP_VER_RE.match(s.strip())
    if not m:
        raise ValueError(f'APP_VERSION 格式不合法: {s!r}')
    d = m.groupdict()
    d['seq'] = int(d['seq']) if d['seq'] is not None else None
    if d['stage'] is None:
        d['stage'] = 'release'
    return d


def format_app_ver(parsed: dict) -> str:
    base = (
        f"{parsed['customer']}{parsed['upgrade']}-"
        f"{parsed['product']}{parsed['platform']}{parsed['hardware']}-"
        f"{parsed['feat']}"
    )
    if parsed.get('stage') in ('alpha', 'beta', 'rc') and parsed.get('seq') is not None:
        base += f"-{parsed['stage']}{parsed['seq']}"
    return base


# ========== 宏读写 ==========

_MACRO_RE_CACHE: dict = {}


def _macro_re(key: str) -> re.Pattern:
    if key not in _MACRO_RE_CACHE:
        _MACRO_RE_CACHE[key] = re.compile(
            r'(#define\s+' + re.escape(key) + r'\s+")([^"]*)(")'
        )
    return _MACRO_RE_CACHE[key]


def read_macro(file: Path, key: str) -> str:
    if not file.exists():
        raise FileNotFoundError(file)
    content = file.read_text(encoding='utf-8')
    m = _macro_re(key).search(content)
    if not m:
        raise KeyError(f'宏 {key} 未在 {file} 中找到')
    return m.group(2)


def _detect_newline(file: Path) -> str:
    """探测文件使用的换行符，保持原风格（CRLF / LF）。"""
    try:
        raw = file.read_bytes()
    except Exception:
        return '\n'
    if b'\r\n' in raw:
        return '\r\n'
    return '\n'


def write_macro(file: Path, key: str, value: str) -> None:
    if not file.exists():
        raise FileNotFoundError(file)
    newline = _detect_newline(file)
    # open with newline='' 避免 Python 自动转换；读成文本用 utf-8
    raw = file.read_bytes()
    content = raw.decode('utf-8')
    pat = _macro_re(key)
    if not pat.search(content):
        raise KeyError(f'宏 {key} 未在 {file} 中找到')
    new = pat.sub(lambda mo: mo.group(1) + value + mo.group(3), content)
    # 如果宏值未变，避免重写（保持 mtime）
    if new == content:
        return
    # 写入时保持原换行符
    with open(file, 'wb') as fp:
        fp.write(new.encode('utf-8'))


def read_all_macros() -> dict:
    return {
        'APP_VERSION': read_macro(APP_VER, 'APP_VERSION'),
        'CHIP_VERSION': read_macro(CHIP_VER, 'CHIP_VERSION'),
        'FIRMWARE_VERSION': read_macro(CHIP_VER, 'FIRMWARE_VERSION'),
    }


# ========== state.json 读写 ==========

STATE_SCHEMA_VERSION = 'v1'


def _empty_state() -> dict:
    return {
        'schema_version': STATE_SCHEMA_VERSION,
        'current': {},
        'gates': {
            'ut_passed': None,
            'it_passed': None,
            'static_clean': None,
            'critical_defect_count': None,
        },
        'history': [],
        'locks': {'in_progress': None},
    }


def load_state() -> dict:
    if not STATE_FILE.exists():
        return _empty_state()
    try:
        return json.loads(STATE_FILE.read_text(encoding='utf-8'))
    except Exception as e:
        raise RuntimeError(f'state 文件解析失败: {e}')


def save_state(state: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    state['schema_version'] = STATE_SCHEMA_VERSION
    STATE_FILE.write_text(
        json.dumps(state, ensure_ascii=False, indent=2) + '\n',
        encoding='utf-8',
    )


def _deep_get(d: dict, path: str):
    cur = d
    for k in path.split('.'):
        if isinstance(cur, list):
            cur = cur[int(k)]
        elif isinstance(cur, dict):
            cur = cur.get(k)
        else:
            return None
        if cur is None:
            return None
    return cur


def _deep_set(d: dict, path: str, value):
    keys = path.split('.')
    cur = d
    for k in keys[:-1]:
        if k not in cur or not isinstance(cur[k], dict):
            cur[k] = {}
        cur = cur[k]
    cur[keys[-1]] = value


# ========== bump / promote ==========

def bump(parsed: dict, kind: str) -> dict:
    new = dict(parsed)
    if kind == 'seq':
        if new.get('stage') not in ('alpha', 'beta', 'rc'):
            raise ValueError(f'release 阶段不允许 seq+1，当前 stage={new.get("stage")}；请先 promote 回迭代阶段')
        new['seq'] = (new.get('seq') or 0) + 1
    elif kind == 'upgrade':
        n = int(new['upgrade']) + 1
        new['upgrade'] = f'{n:03d}'
        if new.get('stage') in ('alpha', 'beta', 'rc'):
            new['seq'] = 0
    else:
        raise ValueError(f'未知 bump kind: {kind}')
    return new


def promote(parsed: dict, to_stage: str) -> dict:
    cur_stage = parsed.get('stage') or 'release'
    if to_stage not in STAGE_ORDER:
        raise ValueError(f'未知 stage: {to_stage}')
    cur_idx = STAGE_ORDER.index(cur_stage)
    new_idx = STAGE_ORDER.index(to_stage)
    if new_idx <= cur_idx:
        raise ValueError(f'不允许回退或同级: {cur_stage} → {to_stage}')
    if new_idx - cur_idx > 1:
        raise ValueError(
            f'不允许跳级: {cur_stage} → {to_stage}'
            f'（必须依次过渡 alpha→beta→rc→release）'
        )
    new = dict(parsed)
    new['stage'] = to_stage
    new['seq'] = None if to_stage == 'release' else 0
    return new


# ========== gate 扫描 ==========

def _scan_md_verdict(path: Path, pass_keywords=('PASS', '通过'), fail_keywords=('FAIL', '失败')) -> str:
    try:
        text = path.read_text(encoding='utf-8', errors='replace')
    except Exception:
        return 'unknown'
    up = text.upper()
    for k in fail_keywords:
        if k.upper() in up:
            return 'fail'
    for k in pass_keywords:
        if k.upper() in up:
            return 'pass'
    return 'unknown'


def gate_scan() -> dict:
    reports_dir = ROOT / 'project' / 'tests' / 'reports'
    static_dir = ROOT / 'project' / 'tests' / 'static'
    defect_dir = ROOT / 'project' / 'specs'

    ut = 'na'
    it = 'na'
    ut_files = sorted(reports_dir.glob('SW-UT-*.md')) if reports_dir.exists() else []
    it_files = sorted(reports_dir.glob('SW-IT-*.md')) if reports_dir.exists() else []
    if ut_files:
        verdicts = [_scan_md_verdict(f) for f in ut_files]
        ut = 'fail' if 'fail' in verdicts else ('pass' if all(v == 'pass' for v in verdicts) else 'partial')
    if it_files:
        verdicts = [_scan_md_verdict(f) for f in it_files]
        it = 'fail' if 'fail' in verdicts else ('pass' if all(v == 'pass' for v in verdicts) else 'partial')

    static_clean = None
    if static_dir.exists():
        session_reports = list(static_dir.glob('*/SESSION-REPORT.md'))
        critical_hit = False
        for sr in session_reports:
            try:
                t = sr.read_text(encoding='utf-8', errors='replace')
                if re.search(r'critical\s*[:：]\s*[1-9]', t, re.IGNORECASE):
                    critical_hit = True
                    break
            except Exception:
                pass
        static_clean = not critical_hit if session_reports else None

    critical_def = 0
    if defect_dir.exists():
        for f in defect_dir.glob('SW-DEF-*.md'):
            try:
                t = f.read_text(encoding='utf-8', errors='replace').lower()
                if 'severity: critical' in t and 'status: open' in t:
                    critical_def += 1
            except Exception:
                pass

    return {
        'ut_passed': (ut == 'pass') if ut != 'na' else None,
        'it_passed': (it == 'pass') if it != 'na' else None,
        'static_clean': static_clean,
        'critical_defect_count': critical_def,
        '_ut_verdict': ut,
        '_it_verdict': it,
    }


# ========== git 原子动作 ==========

def _run(cmd, cwd=None, check=True, capture=True):
    res = subprocess.run(
        cmd, cwd=cwd,
        capture_output=capture, text=True, encoding='utf-8', errors='replace',
    )
    if check and res.returncode != 0:
        raise subprocess.CalledProcessError(res.returncode, cmd, res.stdout, res.stderr)
    return res


def git_head_sha(cwd: Path) -> str:
    return _run(['git', 'rev-parse', 'HEAD'], cwd=cwd).stdout.strip()


def git_short_sha(cwd: Path) -> str:
    return _run(['git', 'rev-parse', '--short', 'HEAD'], cwd=cwd).stdout.strip()


def git_branch(cwd: Path) -> str:
    return _run(['git', 'branch', '--show-current'], cwd=cwd).stdout.strip()


def git_is_clean(cwd: Path, paths=None) -> bool:
    args = ['git', 'status', '--porcelain']
    if paths:
        args += ['--'] + list(paths)
    out = _run(args, cwd=cwd).stdout.strip()
    return out == ''


def git_has_tag(cwd: Path, tag: str) -> bool:
    res = _run(['git', 'tag', '-l', tag], cwd=cwd, check=False)
    return tag in res.stdout.split()


def git_stage_paths(cwd: Path, paths):
    _run(['git', 'add', '--'] + list(paths), cwd=cwd)


def git_commit(cwd: Path, message: str) -> str:
    _run(['git', 'commit', '-m', message], cwd=cwd)
    return git_head_sha(cwd)


def git_create_tag(cwd: Path, tag: str, message: str) -> None:
    _run(['git', 'tag', '-a', tag, '-m', message], cwd=cwd)


def git_delete_tag(cwd: Path, tag: str) -> None:
    _run(['git', 'tag', '-d', tag], cwd=cwd, check=False)


def git_push(cwd: Path, refspecs, timeout: int = 120) -> None:
    cmd = ['git', 'push', 'origin'] + list(refspecs)
    res = subprocess.run(
        cmd, cwd=cwd, capture_output=True, text=True,
        encoding='utf-8', errors='replace', timeout=timeout,
    )
    if res.returncode != 0:
        raise RuntimeError(f'git push 失败: {res.stderr.strip() or res.stdout.strip()}')


def atomic_commit_tag_push(
    cwd: Path, stage_paths_list, commit_msg: str, tag: str, tag_msg: str,
    do_push: bool = True,
) -> dict:
    """原子：add → commit → tag → push；任一失败自动回滚"""
    rollback = []
    try:
        if stage_paths_list:
            git_stage_paths(cwd, stage_paths_list)
        head_before = git_head_sha(cwd)
        rollback.append(('reset', head_before))
        commit_sha = git_commit(cwd, commit_msg)

        if git_has_tag(cwd, tag):
            raise RuntimeError(f'tag 已存在: {tag}')
        git_create_tag(cwd, tag, tag_msg)
        rollback.append(('del-tag', tag))

        if do_push:
            git_push(cwd, ['HEAD', tag])

        return {'commit': commit_sha, 'tag': tag, 'pushed': do_push}
    except Exception as e:
        for action, arg in reversed(rollback):
            try:
                if action == 'del-tag':
                    git_delete_tag(cwd, arg)
                elif action == 'reset':
                    _run(['git', 'reset', '--soft', arg], cwd=cwd, check=False)
            except Exception:
                pass
        raise RuntimeError(f'atomic_commit_tag_push 失败已回滚: {e}') from e


# ========== CLI ==========

def cmd_parse(args):
    d = parse_app_ver(args.app_ver)
    print(json.dumps(d, ensure_ascii=False, indent=2))


def cmd_read_macros(_args):
    print(json.dumps(read_all_macros(), ensure_ascii=False, indent=2))


def cmd_write_macro(args):
    file = APP_VER if args.key == 'APP_VERSION' else CHIP_VER
    write_macro(file, args.key, args.value)
    print(json.dumps({'ok': True, 'file': str(file.relative_to(ROOT)), 'key': args.key, 'value': args.value}))


def cmd_state_get(args):
    state = load_state()
    val = _deep_get(state, args.path) if args.path else state
    print(json.dumps(val, ensure_ascii=False, indent=2))


def cmd_state_append_history(args):
    state = load_state()
    entry = {
        'event': args.event,
        'at': now_str(),
    }
    for kv in args.field or []:
        if '=' in kv:
            k, v = kv.split('=', 1)
            try:
                entry[k] = json.loads(v)
            except Exception:
                entry[k] = v
    state.setdefault('history', []).append(entry)
    save_state(state)
    print(json.dumps({'ok': True, 'appended': entry}, ensure_ascii=False))


def cmd_bump(args):
    current = read_macro(APP_VER, 'APP_VERSION')
    parsed = parse_app_ver(current)
    new_parsed = bump(parsed, args.kind)
    print(json.dumps({
        'from': current,
        'to': format_app_ver(new_parsed),
        'parsed': new_parsed,
    }, ensure_ascii=False, indent=2))


def cmd_promote(args):
    current = read_macro(APP_VER, 'APP_VERSION')
    parsed = parse_app_ver(current)
    new_parsed = promote(parsed, args.to)

    if args.enforce_gate:
        state = load_state()
        gates = state.get('gates', {})
        problems = []
        # stage-specific
        if args.to in ('rc', 'release'):
            if gates.get('ut_passed') is not True:
                problems.append(f'gates.ut_passed = {gates.get("ut_passed")}（需 true）')
            if gates.get('it_passed') is not True:
                problems.append(f'gates.it_passed = {gates.get("it_passed")}（需 true）')
            if gates.get('static_clean') is not True:
                problems.append(f'gates.static_clean = {gates.get("static_clean")}（需 true）')
            crit = gates.get('critical_defect_count')
            if crit is None or crit > 0:
                problems.append(f'gates.critical_defect_count = {crit}（需 0）')
        if args.to == 'release' and not args.confirm:
            problems.append('rc→release 必须显式 --confirm（对外正式版）')

        result = {
            'from': current,
            'to': format_app_ver(new_parsed),
            'parsed': new_parsed,
            'gate_ok': len(problems) == 0,
            'gate_problems': problems,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if problems:
            sys.exit(1)
    else:
        print(json.dumps({
            'from': current,
            'to': format_app_ver(new_parsed),
            'parsed': new_parsed,
        }, ensure_ascii=False, indent=2))


def cmd_gate_scan(args):
    scan = gate_scan()
    state = load_state()
    g = state.setdefault('gates', {})
    g['ut_passed'] = scan['ut_passed']
    g['it_passed'] = scan['it_passed']
    g['static_clean'] = scan['static_clean']
    g['critical_defect_count'] = scan['critical_defect_count']
    save_state(state)
    print(json.dumps(scan, ensure_ascii=False, indent=2))


def cmd_reconcile(_args):
    try:
        macros = read_all_macros()
    except Exception as e:
        print(f'ERROR: 读宏失败 {e}', file=sys.stderr)
        sys.exit(2)
    parsed = parse_app_ver(macros['APP_VERSION'])
    state = load_state()
    cur = state.setdefault('current', {})
    drift = []
    if cur.get('app_ver_str') != macros['APP_VERSION']:
        drift.append(('app_ver_str', cur.get('app_ver_str'), macros['APP_VERSION']))
    if cur.get('plat_var_version') != macros['CHIP_VERSION']:
        drift.append(('plat_var_version', cur.get('plat_var_version'), macros['CHIP_VERSION']))
    cur['app_ver_str'] = macros['APP_VERSION']
    cur['parsed'] = parsed
    cur['plat_var_version'] = macros['CHIP_VERSION']
    cur['plat_firmware_version'] = macros['FIRMWARE_VERSION']
    cur['updated_at'] = now_str()
    try:
        cur.setdefault('git', {})
        cur['git']['branch'] = git_branch(APP_SRC)
        cur['git']['commit'] = git_short_sha(APP_SRC)
    except Exception:
        pass
    save_state(state)
    print(json.dumps({'ok': True, 'drift': drift, 'current': cur}, ensure_ascii=False, indent=2))


def cmd_last_tag(_args):
    state = load_state()
    for h in reversed(state.get('history', [])):
        if h.get('tag'):
            print(h['tag'])
            return
    print('')


def cmd_list_tags(_args):
    state = load_state()
    for h in state.get('history', []):
        if h.get('tag'):
            print(f"{h.get('at','')}\t{h.get('event','')}\t{h['tag']}")


def build_parser():
    p = argparse.ArgumentParser(prog='version_state.py')
    sub = p.add_subparsers(dest='cmd', required=True)

    sp = sub.add_parser('parse'); sp.add_argument('app_ver'); sp.set_defaults(func=cmd_parse)
    sp = sub.add_parser('read-macros'); sp.set_defaults(func=cmd_read_macros)
    sp = sub.add_parser('write-macro'); sp.add_argument('--key', required=True); sp.add_argument('--value', required=True); sp.set_defaults(func=cmd_write_macro)
    sp = sub.add_parser('state-get'); sp.add_argument('path', nargs='?', default=''); sp.set_defaults(func=cmd_state_get)
    sp = sub.add_parser('state-append-history'); sp.add_argument('--event', required=True); sp.add_argument('--field', action='append'); sp.set_defaults(func=cmd_state_append_history)
    sp = sub.add_parser('bump'); sp.add_argument('--kind', choices=['seq', 'upgrade'], required=True); sp.set_defaults(func=cmd_bump)
    sp = sub.add_parser('promote'); sp.add_argument('--to', choices=STAGE_ORDER, required=True); sp.add_argument('--enforce-gate', action='store_true', help='校验 gates 是否通过，通过才允许执行'); sp.add_argument('--confirm', action='store_true', help='rc→release 必填'); sp.set_defaults(func=cmd_promote)
    sp = sub.add_parser('gate-scan'); sp.set_defaults(func=cmd_gate_scan)
    sp = sub.add_parser('reconcile'); sp.set_defaults(func=cmd_reconcile)
    sp = sub.add_parser('last-tag'); sp.set_defaults(func=cmd_last_tag)
    sp = sub.add_parser('list-tags'); sp.set_defaults(func=cmd_list_tags)
    return p


def main():
    args = build_parser().parse_args()
    # 纯计算子命令（parse）不需要主仓根；文件 IO 子命令才定位（M55 归位注：延迟初始化）
    try:
        if args.func is not cmd_parse:
            _init_paths()
        args.func(args)
    except KeyError as e:
        print(f'ERROR: {e}', file=sys.stderr); sys.exit(2)
    except FileNotFoundError as e:
        print(f'ERROR: 文件不存在 {e}', file=sys.stderr); sys.exit(2)
    except ValueError as e:
        print(f'ERROR: {e}', file=sys.stderr); sys.exit(1)
    except Exception as e:
        print(f'ERROR: {e}', file=sys.stderr); sys.exit(1)


if __name__ == '__main__':
    main()
