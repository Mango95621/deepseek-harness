#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""build_mcu_check.py — MCU 轨（Keil MDK）编译验证适配层（swe-coding-do build-fix-loop 用）。

把 编译验证技能 的 remote_build.py（远程 Keil Rebuild，退出码 0/1/2、日志 GBK 落 <src-root>/build.log）
规整成与 build_check.py --json **同构**的结果（result / exit_code / errors[] / warnings[]），
让 build_failure_records.py → coding-fix-loop 修复循环与 MPU 轨同一条消费链。

用法（cwd = 工作区根）：
  python3 build_mcu_check.py --src-root project/source/mcu/app --json > build_result.json 2> build_result.log
  python3 build_mcu_check.py --src-root project/source/mcu/app --log-only <build.log> --json   # 只解析已有日志（离线/复核）

退出码（对齐 BUILD_RC 三分支）：
  0 = 0 Error（有无警告均算通过；警告留 warnings[]）
  1 = 有编译/链接错误（errors[] 可进修复循环；errors[] 为空时由 build_failure_records 回退读日志）
  2 = 工具链/环境错误（无 Windows Python/paramiko、SSH 连不上、UV4 缺失、remote_build 缺失、超时、产物缺失且无错误行）

解释器（remote_build 依赖 paramiko，惯例用原生 Windows Python）：
  --py "<命令>" > 环境变量 YXSPEC_MCU_BUILD_PY > PATH 上的 py.exe（-3.11）> 本解释器（已装 paramiko 时）
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

REMOTE_BUILD_CANDIDATES = (
    Path('scripts/remote_build.py'),
    Path('.agents/skills/编译验证技能/scripts/remote_build.py'),
)
PLATFORM_ID = 'mcu_keil'

# ARMCC / armclang 编译诊断：..\source\app\foo.c(123): error:  #20: identifier "x" is undefined
_CC_RE = re.compile(r'^(?P<file>[^()\r\n]+?)\((?P<line>\d+)\)\s*:\s*(?P<sev>error|warning|fatal error)\s*:?\s*(?P<msg>.*)$',
                    re.I)
# armlink：.\Objects\cortex-m4.axf: Error: L6218E: Undefined symbol foo (referred from bar.o).
_LD_RE = re.compile(r'^(?P<file>[^\r\n:]+\.axf)\s*:\s*(?P<sev>error|warning)\s*:\s*(?P<msg>L\d+[EW].*)$', re.I)
_STAT_ERR = re.compile(r'(\d+)\s+Error', re.I)
_STAT_WARN = re.compile(r'(\d+)\s+Warning', re.I)
_UNDEF_SYM = re.compile(r'Undefined symbol\s+(\S+)', re.I)


def _classify(msg: str) -> tuple[str, str]:
    """优先复用 build_check 的分类规则（同包 vendored），不可用时按 Keil 口径兜底。"""
    try:
        import build_check  # type: ignore
        cat, sym = build_check._classify_msg(msg)
        if cat != 'other':
            return cat, sym
    except Exception:
        pass
    m = _UNDEF_SYM.search(msg)
    if m:
        return 'undefined_reference', m.group(1)
    if re.search(r'identifier\s+"[^"]+"\s+is undefined', msg, re.I):
        return 'undeclared', re.search(r'"([^"]+)"', msg).group(1)
    if re.search(r'cannot open source input file', msg, re.I):
        return 'missing_header', ''
    return 'other', ''


def _norm_path(raw: str, src_root: Path) -> str:
    """Keil 诊断路径相对 <src-root>/project/（uvprojx 所在目录），反斜杠；归一为相对 src-root 的 posix 路径。"""
    p = raw.strip().strip('"').replace('\\', '/')
    if re.match(r'^[A-Za-z]:/', p):          # 远程绝对路径（D:/keil_remote_build/...）→ 取 project 后半段
        m = re.search(r'/keil_remote_build/[^/]+/[^/]+/(.*)$', p)
        return m.group(1) if m else p
    try:
        resolved = (src_root / 'project' / p).resolve()
        return resolved.relative_to(src_root.resolve()).as_posix()
    except (ValueError, OSError):
        return p


def parse_keil_log(log: Path, src_root: Path) -> dict:
    if not log.is_file():
        return {'available': False, 'errors': [], 'warnings': [], 'stats': {'errors': None, 'warnings': None}}
    text = log.read_text(encoding='gbk', errors='replace')
    errors, warnings, seen = [], [], set()
    for raw in text.splitlines():
        line = raw.rstrip()
        m = _CC_RE.match(line) or _LD_RE.match(line)
        if not m:
            continue
        d = m.groupdict()
        is_ld = d['file'].lower().endswith('.axf')
        item = {
            'file': '' if is_ld else _norm_path(d['file'], src_root),
            'line': int(d.get('line') or 0) if not is_ld else 0,
            'col': 0,
            'message': d['msg'].strip(),
        }
        key = (item['file'], item['line'], item['message'][:80])
        if key in seen:
            continue
        seen.add(key)
        if d['sev'].lower().startswith(('error', 'fatal')):
            item['category'], item['symbol'] = _classify(item['message'])
            errors.append(item)
        else:
            warnings.append(item)
    se, sw = _STAT_ERR.findall(text), _STAT_WARN.findall(text)
    return {'available': True, 'errors': errors, 'warnings': warnings,
            'stats': {'errors': int(se[-1]) if se else None, 'warnings': int(sw[-1]) if sw else None}}


def _pick_interpreter(cli: str) -> list | None:
    spec = cli or os.environ.get('YXSPEC_MCU_BUILD_PY', '')
    if spec:
        return shlex.split(spec)
    for exe in ('py.exe', 'py'):
        if shutil.which(exe):
            return [exe, '-3.11']
    if importlib.util.find_spec('paramiko') is not None:
        return [sys.executable]
    return None


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='MCU 轨编译验证（remote_build 规整为 build_check 同构 JSON）')
    ap.add_argument('--src-root', required=True, help='MCU 工程仓根（其下须有 project/cortex-m4.uvprojx）')
    ap.add_argument('--remote-build', default='', help='remote_build.py 路径（缺省按宿主技能库探测）')
    ap.add_argument('--py', default='', help='运行 remote_build 的解释器命令（如 "py.exe -3.11"）')
    ap.add_argument('--log-only', default='', help='只解析给定 build.log，不触发远程编译')
    ap.add_argument('--timeout', type=int, default=1800)
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)

    t0 = time.time()
    src_root = Path(args.src_root)
    out = {'builder': 'keil_remote', 'mode': '--rebuild',
           'platform': {'id': PLATFORM_ID, 'source': 'track_env'}, 'remote_rc': None, 'toolchain_error': ''}

    if args.log_only:
        log = Path(args.log_only)
        remote_rc = 0
    else:
        log = src_root / 'build.log'
        rb = Path(args.remote_build) if args.remote_build else next(
            (c for c in REMOTE_BUILD_CANDIDATES if c.is_file()), None)
        interp = _pick_interpreter(args.py)
        if not (src_root / 'project' / 'cortex-m4.uvprojx').is_file():
            out['toolchain_error'] = f'MCU 工程未检出或缺 project/cortex-m4.uvprojx: {src_root}'
        elif rb is None or not Path(rb).is_file():
            out['toolchain_error'] = '编译验证技能 remote_build.py 不在位（宿主技能库未安装 编译验证技能）'
        elif interp is None:
            out['toolchain_error'] = '无可用解释器跑 remote_build（需 py.exe 原生 Windows Python 或装有 paramiko 的 python）'
        if out['toolchain_error']:
            remote_rc = 2
        else:
            if log.is_file():
                log.unlink()          # 防上一轮残留日志冒充本轮结果
            cmd = interp + [str(rb), '--mode', 'full', '--src-root', str(src_root)]
            print(f'[build_mcu_check] $ {" ".join(cmd)}', file=sys.stderr)
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8',
                                      errors='replace', timeout=args.timeout)
                sys.stderr.write(proc.stdout or '')
                sys.stderr.write(proc.stderr or '')
                remote_rc = proc.returncode
            except subprocess.TimeoutExpired:
                out['toolchain_error'] = f'remote_build 超时（>{args.timeout}s）'
                remote_rc = 2
            except OSError as e:
                out['toolchain_error'] = f'remote_build 启动失败: {e}'
                remote_rc = 2
    out['remote_rc'] = remote_rc

    parsed = parse_keil_log(log, src_root)
    n_err = len(parsed['errors']) or (parsed['stats']['errors'] or 0)
    if n_err > 0:
        exit_code = 1
    elif remote_rc in (0, 1) and not out['toolchain_error']:
        exit_code = 0
    else:
        exit_code = 2
        out['toolchain_error'] = out['toolchain_error'] or (
            f'remote_build rc={remote_rc} 且日志无错误行（连接失败 / UV4 异常 / 产物缺失）')

    out.update({
        'result': {0: 'passed', 1: 'failed', 2: 'toolchain_error'}[exit_code],
        'exit_code': exit_code,
        'elapsed_s': round(time.time() - t0, 2),
        'errors': parsed['errors'],
        'warnings': parsed['warnings'],
        'log_file': log.as_posix(),
        'log_stats': parsed['stats'],
    })
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"[build_mcu_check] result={out['result']} errors={len(out['errors'])} "
              f"warnings={len(out['warnings'])} {out['toolchain_error']}")
    return exit_code


if __name__ == '__main__':
    sys.exit(main())
