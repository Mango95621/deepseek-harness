# [yxspec 副本] 复制自旧仓 yxspec/.claude/skills/swe-coding-do-build/scripts/build_failure_records.py
# swe-coding-do stage 自包含副本：策略 cell 随迁（单命令独占脚本）；归位/退役随主会话统一裁决。
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build_failure_records.py — 把 build_result.json 的 errors[] 转成 fix_loop 消费的 failure_records

swe-coding-do-build 独占脚本，拆自原 swe-coding-do 命令 Step 11.3 的 inline
python3 -c。原 inline 代码与历史产物 failures_round1.json 不一致（inline 对 col=0 会产出
":1567:0:"，但实际产物为 ":1567:"），本脚本对齐实际产物格式：col 为正整数才拼入签名。

输入：build_check.py --json 产出的 build_result.json，结构：
  { "result": "failed", "errors": [ {"file","line","col","message","category","symbol"}, ... ] }
输出：failure_records 列表（供 coding-fix-loop 的 fix_loop.py build-spawn-params 消费）：
  [ {"failure_type":"compile_error", "error_signature":..., "candidate_modules":[],
     "evidence_files":[<build_result 路径>]}, ... ]

日志回退（--build-log，仅当 errors[] 为空时启用）：
  build_check.py 的 errors[] 走结构化正则（GCC `file:line:col: error:` 与 ld `.o:(.text+..)`
  两种形态），链接期两类行都进不去 → exit_code=1 却 errors=[]，修复循环空转：
    ① 带盘符的源级链接行 `E:\\...\\a.c:2478: undefined reference to \`sym'`（file 段吃不下 `E:`）
    ② 容量行 `region \`flash' overflowed by N bytes` / `FLASH overflow` / `RAM overflow`
  回退按控制台同一口径补齐 ①（保留 file:line 供下游 classify-fix 推模块）；② 属容量级、
  不可由 fix worker 在 ≤max_rounds 轮内收敛 → **不进 failure_records**，只计数提示体积归因产物。

退出码：0 成功（含 errors 为空且日志无可修复行，输出 []）；1 输入文件缺失 / JSON 解析失败。
通用性：所有路径经参数传入；error 字段全部用 .get 容错（缺 col/line 不崩溃）。

用法:
    python3 build_failure_records.py \\
        --build-result project/tasks/coding-do/build_result.json \\
        --build-log project/tasks/coding-do/build_result.log \\
        --output project/tasks/coding-do/failures_round1.json
"""

import argparse
import json
import re
import sys
from pathlib import Path

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


def build_signature(err: dict) -> str:
    """构造 error_signature，对齐历史产物 failures_round1.json 格式。

    col 为正整数时拼 "{file}:{line}:{col}: error: {message}"，
    col 缺失/为 0/非正时拼 "{file}:{line}: error: {message}"（省略 col）。
    """
    f = err.get('file', '')
    line = err.get('line', '')
    col = err.get('col')
    msg = err.get('message', '')
    try:
        col_int = int(col) if col is not None else 0
    except (TypeError, ValueError):
        col_int = 0
    if col_int > 0:
        return f"{f}:{line}:{col_int}: error: {msg}"
    return f"{f}:{line}: error: {msg}"


# 容量类行（不进 failure_records；体积归因见 build_size_report.py 产物）
# 注：build.py 会截断过长行（如 `region \`flash' overflowed b  ...（共 N 字符，已截断）`），
# 故此处不锚 "by"，只锚 "overflowed"，避免截断后漏判。
_RE_CAPACITY = re.compile(
    r"region\s+[`']?\w+[`']?\s+overflowed|(?:FLASH|RAM)\s+overflow|is not within region")
# 可修复错误行（比 build_check 控制台的宽口径窄：只收带签名的行，避免 collect2/scons 噪声触发误 spawn）
_RE_FIXABLE = re.compile(
    r"undefined reference to|multiple definition of|implicit declaration of function|"
    r"No such file or directory|^.*?:\d+:(?:\d+:)?\s*(?:fatal\s+)?error:")
# build.py 对过长上下文行追加的截断标记
_RE_TRUNC = re.compile(r"\s*\.\.\.（共 \d+ 字符，已截断）\s*$")


def extract_from_log(log_path: Path) -> tuple[list[str], list[str]]:
    """从编译控制台日志回退抽取 (可修复错误签名, 容量类行)，各自按内容去重。

    只认带签名的行（undefined reference / multiple definition / implicit declaration /
    fatal error / file:line[:col]: error: / header not found），裸 `error` 行（collect2、
    scons: *** Error 1）不收——否则会产出无法归因的伪记录并触发无意义 fix spawn。
    """
    fixable: list[str] = []
    capacity: list[str] = []
    seen: set[str] = set()
    for raw in log_path.read_text(encoding='utf-8', errors='replace').splitlines():
        line = _RE_TRUNC.sub('', raw.strip())
        if not line or line in seen:
            continue
        if _RE_CAPACITY.search(line):
            seen.add(line)
            capacity.append(line)
        elif _RE_FIXABLE.search(line):
            seen.add(line)
            fixable.append(line)
    return fixable, capacity


def main() -> int:
    ap = argparse.ArgumentParser(
        description='把 build_result.json 的 errors[] 转成 fix_loop 消费的 failure_records')
    ap.add_argument('--build-result', required=True,
                    help='build_check.py --json 产出的 build_result.json 路径')
    ap.add_argument('--build-log', default='',
                    help='build_check.py 控制台日志（stderr）路径；errors[] 为空时回退解析。'
                         '省略或文件不存在则跳过回退')
    ap.add_argument('--output', required=True, help='输出 failure_records JSON 路径')
    args = ap.parse_args()

    src = Path(args.build_result)
    if not src.is_file():
        print(f"[build_failure_records] 输入缺失：{src}", file=sys.stderr)
        return 1
    try:
        data = json.loads(src.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError) as e:
        print(f"[build_failure_records] 解析 {src} 失败：{e}", file=sys.stderr)
        return 1

    errors = data.get('errors') or []
    records = [{
        'failure_type': 'compile_error',
        'error_signature': build_signature(e),
        'candidate_modules': [],  # classify-fix 内部填充
        'evidence_files': [args.build_result],
    } for e in errors]

    # errors[] 为空时按控制台日志回退（build_check 结构化正则漏链接期两形态时的兜底）
    fallback_note = ''
    if not records and args.build_log:
        log = Path(args.build_log)
        if log.is_file():
            fixable, capacity = extract_from_log(log)
            records = [{
                'failure_type': 'compile_error',
                'error_signature': sig,
                'candidate_modules': [],
                'evidence_files': [args.build_log],
            } for sig in fixable]
            fallback_note = (f"；日志回退：可修复 {len(fixable)} 条"
                             f" / 容量类 {len(capacity)} 条已排除（不进修复循环，见体积归因产物）")
            if capacity and not fixable:
                print(f"[build_failure_records] 仅容量类失败（{len(capacity)} 条）——"
                      f"无可修复项，修复循环应直接跳出并记录容量事实", file=sys.stderr)

    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(records, indent=2, ensure_ascii=False), encoding='utf-8')
    print(f"[build_failure_records] {len(records)} 条 failure_record → {out}{fallback_note}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
