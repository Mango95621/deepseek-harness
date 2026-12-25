#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
search_log.py — 从日志文件搜索/统计/检测设备复位/崩溃分析

日志格式（LogviewCmd 解码输出，业务日志带 [ cmlog ] 标记）：
  [15:23:55.053] [ cmlog ][OPENCPU]:[I-sys_time.c:0119] pptime read fail

用法：
  # 统计匹配行数（0 输出，先探水深）
  python search_log.py --latest --count --filter "link_init"

  # 搜索并输出匹配行
  python search_log.py --latest --search --filter "link_init" --head 20

  # 检测设备复位（fw main start >= 2 / USB 重枚举 / RECONNECT / STALE）
  python search_log.py --latest --check-reset

  # 崩溃模式分析（基于时间戳静默检测，用于 boot-loop 诊断）
  python search_log.py --latest --crash-pattern
  python search_log.py --latest --crash-pattern --silence 3.0 --context 8
  # 退出码: 0=稳定, 1=偶发静默, 2=规律性 boot-loop

  # 指定文件
  python search_log.py --file tools/logs/260507-153000-trace.txt --search --filter "error"
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
from collections import defaultdict, deque
from datetime import datetime
from pathlib import Path

# Windows 控制台强制 UTF-8 输出，避免中文乱码
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')

SCRIPT_DIR = Path(__file__).parent.resolve()
LOG_DIR    = SCRIPT_DIR.parent / 'logs'
LOG_FILE   = LOG_DIR / 'trace.txt'   # 固定活跃日志文件

# 日志行时间戳正则：
# - device_trace 行首：[HH:MM:SS.mmm] ...（match 锚行首）
# - 旧历史日志：       HH:MM:SS.mmm ...
TIMESTAMP_RE = re.compile(r'^\[?(\d{2}):(\d{2}):(\d{2})\.(\d{3})\]?')
# LogviewCmd 行内真实时间戳：[序号][tick][uptime][YYYY-MM-DD HH:MM:SS.mmm][级别码]...
# 日期锚定避免误匹配；uptime 冒号分毫秒（:695）不撞此正则
LOGVIEWCMD_TS_RE = re.compile(r'\d{4}-\d{2}-\d{2}\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})')

DEFAULT_SILENCE_S = 3.0  # --crash-pattern 默认静默阈值（秒）
DEFAULT_CONTEXT   = 8    # --crash-pattern 默认上下文行数
DEFAULT_MIN_CLUSTER = 2  # 崩溃签名最少出现次数才报告
# boot-loop 周期判定阈值：静默间隔标准差 < PERIODIC_STD_THRESHOLD 且 gap 数 ≥ PERIODIC_MIN_GAPS → 视为规律性 boot-loop
PERIODIC_STD_THRESHOLD = 5.0
PERIODIC_MIN_GAPS = 2
# 崩溃签名文本截断长度（避免长行污染签名）
SIG_TEXT_MAX = 50

# 通用诊断关键词（嵌入式固件常见崩溃特征，不与业务绑定）
# 每条配置：name 用于人读报告，pattern 正则匹配，exclude 业务字符串白名单，
#           case_sensitive=True 强制大小写避免小写业务字符串命中大写关键字。
# 已知 ASR 模组常态打印 "virt_at_event_queue already exist" 不属于崩溃证据。
DIAG_KEYWORDS = [
    {"name": "Assert",     "pattern": r"\bAssert\b",          "exclude": [],                                                       "case_sensitive": True},
    {"name": "fault",      "pattern": r"\bfault\b",           "exclude": [r"fault\s*=\s*0x00"],                                    "case_sensitive": False},
    {"name": "os_reset",   "pattern": r"\bos_reset\b",        "exclude": [],                                                       "case_sensitive": False},
    {"name": "wait_reset", "pattern": r"\bwait\b.*\breset\b", "exclude": [],                                                       "case_sensitive": False},
    {"name": "stack",      "pattern": r"\bstack\b",           "exclude": [r"call stack", r"stack trace", r"stack overflow check"], "case_sensitive": False},
    {"name": "timeout",    "pattern": r"\btimeout\b",         "exclude": [
        r"auth timeout",
        r"reconnect timeout",
        r"timeout[=\s]+0(?:\D|$)",
        r"charger heartbeat timeout",    # BMS 充电器心跳超时=无充电器环境，非设备故障
    ], "case_sensitive": False},
    {"name": "NULL",       "pattern": r"\bNULL\b",            "exclude": [
        r"ports\s*=\s*null",
        r"value\s*=\s*null",
        r"\=\s*null",
        r"\bis\s+not\s+NULL\b",        # 否定语义误报："g_virt_at_sem is not NULL"
        r"\bnot\s+NULL\b",             # 否定语义误报
    ], "case_sensitive": True},
    {"name": "invalid",    "pattern": r"\binvalid\b",         "exclude": [r"pos is invalid"],                                     "case_sensitive": False},
    {"name": "deadlock",   "pattern": r"\bdeadlock\b",        "exclude": [],                                                       "case_sensitive": False},
]

# 业务周期打印白名单：S1 stability-check 在判定 reset 时间跳跃前过滤这些匹配行
# 出现匹配 → 视为业务正常行为，不计入 reset 跳跃证据
# 兼容日志格式：[I-timer.c:0422] run 5 sec  与  timer.c:0422 run 5 sec
BUSINESS_PERIODIC_KEYWORDS = [
    r"timer\.c:\d+\]?\s+run\s+\d+\s+sec",
    r"sys_time\.c:\d+\]?\s+heartbeat",
    r"sys_tsk\.c:\d+\]?\s+tick",
]

# 断言硬证据(case-insensitive,覆盖软复位/通用断言/终态日志/强制复位入口 6 类)
# check_reset 与 stability-check 共用,确保稳定性窗口也能捕获 assert 类崩溃
ASSERT_PAT = re.compile(
    r'(Assert\s+type:\s*\d+|ASSERT\(|assert\s+failed|'
    r'system\s+reset\s+now|system\s+power\s+off\s+now|'
    r'try\s+reset\s+(modem|mpu))',
    re.IGNORECASE,
)


def scan_assert_evidence(lines):
    """扫描行列表中的断言硬证据,返回命中行。"""
    return [ln for ln in lines if ASSERT_PAT.search(ln)]


def _resolve_business_periodic_keywords() -> list:
    """解析业务周期白名单：默认基线 + 环境变量 YXSPEC_BUSINESS_PERIODIC_KEYWORDS 追加。

    新模块引入周期打印时，一次性登记到该环境变量（分号分隔的多条正则），
    避免其周期性输出触发 reset 跳跃误判。基线保持代码内常量，确保默认可用。
    """
    resolved = list(BUSINESS_PERIODIC_KEYWORDS)
    extra = os.environ.get('YXSPEC_BUSINESS_PERIODIC_KEYWORDS', '').strip()
    if extra:
        for part in extra.split(';'):
            part = part.strip()
            if part:
                resolved.append(part)
    return resolved


# 启动期一次性解析（环境变量在进程启动前确定，无需每次调用重读）
_BUSINESS_PERIODIC_KEYWORDS = _resolve_business_periodic_keywords()


def is_real_fatal(kw_config: dict, line: str) -> bool:
    """判定单行日志是否触发该 fatal 关键字：命中 pattern 且未命中任一 exclude。"""
    flags = 0 if kw_config["case_sensitive"] else re.IGNORECASE
    if not re.search(kw_config["pattern"], line, flags):
        return False
    return not any(re.search(ex, line, re.IGNORECASE) for ex in kw_config["exclude"])


def is_business_periodic(line: str) -> bool:
    """判定单行日志是否为业务周期打印（不应计入 reset 跳跃）。"""
    return any(re.search(pat, line, re.IGNORECASE) for pat in _BUSINESS_PERIODIC_KEYWORDS)


# 进程启动事件：fw_main() 入口（fw_main.c:85）每个进程生命周期仅打印一次
# 出现 >= 2 次即进程级重启（业务语义事件，最权威的复位证据）
FW_MAIN_START_RE = re.compile(r'fw\s+main\s+start', re.IGNORECASE)


def parse_args():
    p = argparse.ArgumentParser(description='search_log — query device log files')

    # 文件选择
    sel = p.add_mutually_exclusive_group(required=True)
    sel.add_argument('--latest', action='store_true',
                     help='Auto-select newest *-trace.txt in tools/logs/')
    sel.add_argument('--file', metavar='PATH',
                     help='Specify exact log file path')

    # 操作模式
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument('--count',         action='store_true',
                      help='Count matching lines (no content output)')
    mode.add_argument('--search',        action='store_true',
                      help='Output matching lines')
    mode.add_argument('--check-reset',   action='store_true', dest='check_reset',
                      help='Detect timestamp gaps / COM reconnects (device reset detection)')
    mode.add_argument('--crash-pattern', action='store_true', dest='crash_pattern',
                      help='Time-based silence analysis: detect boot-loop, extract crash context')
    mode.add_argument('--wait',          action='store_true',
                      help='Real-time poll for keywords-file hits or timeout (event-driven verify)')
    mode.add_argument('--stability-check', action='store_true', dest='stability_check',
                      help='Stability window analysis: sleep duration then slice-scan trace.txt for reset / periodic boot-loop / fatal keywords')

    # count/search 参数
    p.add_argument('--filter',  action='append', default=[], metavar='KW',
                   help='Filter keyword, repeatable (OR logic)')
    p.add_argument('--exclude', action='append', default=[], metavar='KW',
                   help='Exclude keyword, repeatable')
    p.add_argument('--head',    type=int, default=200,
                   help='Max output lines for --search (default 200)')

    # crash-pattern 参数
    p.add_argument('--silence', type=float, default=DEFAULT_SILENCE_S,
                   help=f'Silence threshold in seconds for --crash-pattern (default {DEFAULT_SILENCE_S})')
    p.add_argument('--context', type=int, default=DEFAULT_CONTEXT,
                   help=f'Lines to capture before each silence for --crash-pattern (default {DEFAULT_CONTEXT})')
    p.add_argument('--min-cluster', type=int, default=DEFAULT_MIN_CLUSTER, dest='min_cluster',
                   help=f'Min occurrences to report a crash signature (default {DEFAULT_MIN_CLUSTER})')

    # wait 模式参数
    p.add_argument('--keywords-file', metavar='PATH',
                   help='Text file: one keyword/regex per line (--wait / --count / --search 均可用)')
    p.add_argument('--timeout', type=float, default=60.0,
                   help='Max seconds to wait in --wait mode (default 60)')
    p.add_argument('--poll-interval', type=float, default=0.5,
                   help='Poll interval seconds in --wait mode (default 0.5)')
    p.add_argument('--json', action='store_true',
                   help='Emit structured JSON to stdout (default for --wait)')

    # stability-check 模式参数
    p.add_argument('--duration', type=int, default=300,
                   help='Stability window duration in seconds (default 300; '
                        'configurable, e.g. --duration 3600 for long-soak runs)')

    return p.parse_args()


def resolve_log_file(args):
    if args.file:
        f = Path(args.file)
        if not f.exists():
            print(f'[ERROR] File not found: {f}')
            sys.exit(1)
        return f

    if not LOG_FILE.exists():
        print(f'[ERROR] Log file not found: {LOG_FILE}')
        print('[INFO] Run: python cat_log.py --start')
        sys.exit(1)
    return LOG_FILE


def line_matches(line, filters, excludes):
    lower = line.lower()
    if excludes and any(kw.lower() in lower for kw in excludes):
        return False
    if not filters:
        return True
    return any(kw.lower() in lower for kw in filters)


def _load_keywords_file(keywords_file):
    """读取 keywords-file：每行一个关键词（# 注释 / 空行跳过）。不存在或空返回 []。

    供 --count / --search 模式复用：多关键词文件并入 filters 做 OR，
    覆盖"扫描已采集日志"场景（非实时 --wait）。
    """
    if not keywords_file:
        return []
    kw_path = Path(keywords_file)
    if not kw_path.exists():
        print(f'[WARN] keywords-file not found: {kw_path}（忽略，仅用 --filter）', file=sys.stderr)
        return []
    kws = [ln.strip() for ln in
           kw_path.read_text(encoding='utf-8', errors='replace').splitlines()
           if ln.strip() and not ln.lstrip().startswith('#')]
    if not kws:
        print(f'[WARN] keywords-file is empty: {kw_path}（忽略，仅用 --filter）', file=sys.stderr)
    return kws


def cmd_count(log_file, filters, excludes, extra_keywords=None):
    """统计匹配行数。filters 与 extra_keywords 合并 OR；有关键词时附每词命中计数。"""
    all_kws = list(filters) + list(extra_keywords or [])
    total = 0
    matched = 0
    per_kw = {kw: 0 for kw in all_kws}
    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        for raw in f:
            total += 1
            line = raw.rstrip()
            if line_matches(line, all_kws, excludes):
                matched += 1
            if all_kws:
                low = line.lower()
                for kw in all_kws:
                    if kw.lower() in low:
                        per_kw[kw] += 1

    print(f'[INFO] File: {log_file.name}')
    if all_kws:
        print(f'[INFO] Keywords ({len(all_kws)}): {all_kws}')
    print(f'[COUNT] Total: {total}  Matched: {matched}')
    if all_kws:
        print('[PER-KEYWORD] 每词命中行数:')
        for kw in all_kws:
            print(f'  {kw}: {per_kw[kw]}')
    elif matched > 0:
        tip_head = min(matched, 50)
        print(f'[TIP] python search_log.py --latest --search --head {tip_head}')
    return 0


def cmd_search(log_file, filters, excludes, head, extra_keywords=None):
    all_kws = list(filters) + list(extra_keywords or [])
    print(f'[INFO] File: {log_file.name}')
    if all_kws:
        print(f'[INFO] Keywords ({len(all_kws)}): {all_kws}')
    print('---')

    total = 0
    matched = 0
    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        for raw in f:
            total += 1
            line = raw.rstrip()
            if line_matches(line, all_kws, excludes):
                matched += 1
                if matched <= head:
                    print(line)

    print('---')
    print(f'[INFO] Total: {total}  Matched: {matched}  Shown: {min(matched, head)}')
    if matched > head:
        print(f'[TIP] {matched - head} lines not shown, use --head {matched} to see all')
    return 0


def parse_ts_ms(line):
    """从日志行提取时间戳（毫秒），无时间戳返回 None。
    兼容两种采集器：device_trace 行首 [HH:MM:SS.mmm]，LogviewCmd 行内 [YYYY-MM-DD HH:MM:SS.mmm]"""
    m = TIMESTAMP_RE.match(line)
    if not m:
        m = LOGVIEWCMD_TS_RE.search(line)   # LogviewCmd 行内真实时间戳
    if not m:
        return None
    h, mi, s, ms = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))
    return h * 3_600_000 + mi * 60_000 + s * 1_000 + ms


def _count_fw_main_start(lines):
    """统计 fw main start 出现次数（每个进程仅 1 次，>= 2 即为复位重启）

    业务语义：fw_main() 是固件统一入口（fw_main.c:85），
    每个进程生命周期仅打印一次。多次出现必为进程重启。
    """
    count = 0
    first_line = None
    for idx, line in enumerate(lines, 1):
        if FW_MAIN_START_RE.search(line):
            count += 1
            if first_line is None:
                first_line = (idx, line[:200])
    return count, first_line


def cmd_check_reset(log_file, json_out=False):
    """
    设备复位检测（四类证据等价，皆视为设备复位）：
    1. fw main start 出现 >= 2 次 → 进程级重启（业务语义事件，最权威）
    2. [CAT_LOG][RECONNECT] 标记行 → watchdog 检测到 LogviewCmd 退出并重连
    3. [CAT_LOG][STALE] 标记行 → watchdog 检测到 20s 无新数据，主动 kill 触发重连
    4. [device] waiting for device → USB 重枚举（设备断开后重新连接）

    注：在 ASR 芯片 USB DIAG 方案下，日志静默/RECONNECT 一律视为设备复位证据，
    不存在"USB 物理抖动"豁免分类——任何"日志没了"都是设备问题。
    """
    reconnects = []
    usb_reenums = []
    asserts    = []
    total_lines = 0

    # Assert 行硬识别（最高优先级）：
    #   - "Assert type:N, errid 0xN, file:XXX.c, line:N"  (sys_os.c 软复位)
    #   - "ASSERT" / "assert failed"  (通用断言)
    #   - "system reset now" / "system power off now"      (rest_tmr_proc 终态)
    #   - "try reset modem" / "try reset mpu"              (gsm/net 强复位入口)
    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        for lno, raw in enumerate(f, 1):
            line = raw.rstrip()
            total_lines += 1

            if ASSERT_PAT.search(line):
                asserts.append({'lno': lno, 'line': line})

            if '[CAT_LOG][RECONNECT]' in line:
                reconnects.append({'lno': lno, 'line': line})
                continue

            if '[device] waiting for device' in line:
                usb_reenums.append({'lno': lno, 'line': line})
                continue

    # 单次扫描 fw main start（一次性全文件 readlines，比逐行正则合并更便宜）
    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        all_lines = f.readlines()
    fw_start_count, fw_start_first = _count_fw_main_start(all_lines)
    fw_restarts = max(0, fw_start_count - 1)

    print(f'[INFO] File: {log_file.name}')
    print(f'[INFO] Total lines: {total_lines}')
    print('---')

    has_issue = bool(fw_restarts > 0 or reconnects or usb_reenums or asserts)

    if asserts:
        print(f'[CRIT] 软件 Assert / OS_RESET 触发 {len(asserts)} 次（最高优先级证据，必须修复）：')
        for r in asserts:
            print(f'  line {r["lno"]}: {r["line"]}')

    if fw_restarts > 0:
        first_lno, first_text = fw_start_first if fw_start_first else (0, '')
        print(f'[CRIT] 进程级重启 {fw_restarts} 次（fw main start 出现 {fw_start_count} 次）：')
        print(f'       首次: line {first_lno}: {first_text}')

    if usb_reenums:
        print(f'[WARN] 设备复位证据 — USB 重枚举 {len(usb_reenums)} 次（设备断开后重新连接，等同硬复位）：')
        for r in usb_reenums:
            print(f'  line {r["lno"]}: {r["line"]}')

    if reconnects:
        print(f'[WARN] 设备复位证据 — RECONNECT 标记 {len(reconnects)} 次（LogviewCmd 退出并被 watchdog 重启，对应设备一次复位）：')
        for r in reconnects:
            print(f'  line {r["lno"]}: {r["line"]}')

    if not has_issue:
        print('[OK] 无异常：fw main start 仅 1 次，无 RECONNECT/STALE/USB 重枚举/Assert')
        return 0

    print(f'\n[TIP] 查看复位/重连后的初始化日志：')
    print(f'       python search_log.py --latest --search --filter "init" --head 30')

    # ✨ 复位检测后自动触发诊断
    if json_out:
        reset_result = {
            'verdict': 'reset_detected',
            'reconnect_count': len(reconnects),
            'stale_count': 0,
            'usb_reenum_count': len(usb_reenums),
            'fw_start_count': fw_start_count,
            'fw_restarts': fw_restarts,
            'fw_start_first': {'lno': fw_start_first[0], 'line': fw_start_first[1]} if fw_start_first else None,
            'asserts': [{'lno': r['lno'], 'line': r['line']} for r in asserts],
            'usb_reenums': [{'lno': r['lno'], 'line': r['line']} for r in usb_reenums],
            'log_file': str(log_file),
        }
        print(json.dumps(reset_result, ensure_ascii=False, indent=2))

        if os.getenv('AUTO_DIAGNOSE_RESET', '0') == '1':
            diagnose_script = SCRIPT_DIR / 'diagnose_reset.py'
            if diagnose_script.exists():
                reset_result_file = log_file.parent / 'reset_detection.json'
                with open(reset_result_file, 'w', encoding='utf-8') as f:
                    json.dump(reset_result, f, ensure_ascii=False, indent=2)
                project_path = os.getenv('PROJECT_PATH', 'project/source/app_src')
                subprocess.run([
                    sys.executable, str(diagnose_script),
                    '--input', str(reset_result_file),
                    '--log-file', str(log_file),
                    '--project-path', project_path,
                    '--output', str(log_file.parent / 'reset_diagnosis.md'),
                    '--json-output', str(log_file.parent / 'reset_diagnosis.json')
                ], check=False)

    return 1


# ---------------------------------------------------------------------------
# --crash-pattern 实现
# ---------------------------------------------------------------------------

def extract_sig(line):
    """
    提取崩溃签名（不含行号，跨构建稳定）。
    层1（跨构建）：文件名 + 去行号后的文本摘要
    同时返回精确位置（含行号，供本轮定位）。
    """
    # 匹配嵌入式日志格式: [file.c:NNNN] 或 [D-file.c:NNNN]
    m = re.search(r'\[(?:[A-Z]-)?(\w+\.c):(\d+)\]\s*(.*)', line)
    if m:
        filename  = m.group(1)          # alarm.c
        line_no   = m.group(2)          # 0155  (精确位置)
        text      = m.group(3)[:SIG_TEXT_MAX]     # alarm_clear_handler:0x00000001...
        # 去掉文本中的纯数字（地址、计数等），保留语义词
        text_key  = re.sub(r'\b0x[0-9a-fA-F]+\b|\b\d+\b', 'N', text).strip()
        sig       = f'{filename} | {text_key}'
        precise   = f'{filename}:{line_no}'
        return sig, precise

    # Fallback：取末尾50字符，去掉数字
    text_key = re.sub(r'\b0x[0-9a-fA-F]+\b|\b\d+\b', 'N', line[-SIG_TEXT_MAX:]).strip()
    return text_key, ''


def _period_stats(gaps):
    """计算相邻 gap 的间隔（周期）统计：均值、标准差"""
    if len(gaps) < 2:
        return None, None
    periods = []
    for i in range(1, len(gaps)):
        p = gaps[i]['before_ms'] - gaps[i - 1]['before_ms']
        if p < 0:
            p += 86_400_000
        periods.append(p / 1000)
    avg = sum(periods) / len(periods)
    std = (sum((p - avg) ** 2 for p in periods) / len(periods)) ** 0.5
    return avg, std


def _scan_diag_keywords(log_file):
    """在全文件中扫描通用诊断关键词，返回 {name: count} 字典（已过滤业务白名单）"""
    counts = {kw["name"]: 0 for kw in DIAG_KEYWORDS}
    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        for raw in f:
            line = raw.rstrip()
            if is_business_periodic(line):
                continue
            for kw in DIAG_KEYWORDS:
                if is_real_fatal(kw, line):
                    counts[kw["name"]] += 1
    return counts


def cmd_crash_pattern(log_file, silence_sec, context_lines, min_cluster):
    """
    基于时间戳静默检测的崩溃模式分析。

    算法：
      1. 逐行解析时间戳，维护滚动缓冲（最后 context_lines 行）
      2. 相邻有效时间戳间隔 >= silence_sec → 记录一次"静默事件"
         保存：静默前 context_lines 行、静默时长、静默后首行
      3. 按崩溃签名（文件名+去行号文本）聚类
      4. 计算静默间隔的均值/标准差 → 判断是否为规律性 boot-loop
      5. 扫描全文件诊断关键词（不预判含义，只输出数量）

    退出码：
      0 = 无静默（设备稳定）
      1 = 存在静默但不规律（偶发异常）
      2 = 规律性静默（boot-loop，std < 5s 且 count >= 2）
    """
    gaps    = []
    ring    = deque(maxlen=context_lines)
    prev_ms   = None
    prev_line = ''
    total_ts  = 0

    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        for raw in f:
            line = raw.rstrip()
            ms = parse_ts_ms(line)
            if ms is None:
                # 无时间戳的行也进缓冲（CAT_LOG 标记行等）
                ring.append(line)
                continue

            total_ts += 1
            if prev_ms is not None:
                delta_ms = ms - prev_ms
                if delta_ms < -3_600_000:          # 跨午夜修正
                    delta_ms += 86_400_000
                if delta_ms >= int(silence_sec * 1000):
                    gaps.append({
                        'gap_sec':    round(delta_ms / 1000, 2),
                        'before_ms':  prev_ms,
                        'after_ms':   ms,
                        'last_lines': list(ring),   # 静默前 context 行
                        'resume_line': line,         # 静默后第一行
                    })

            ring.append(line)
            prev_ms   = ms
            prev_line = line

    # ── 输出头部 ────────────────────────────────────────────────────────────
    print(f'[INFO] File: {log_file.name}')
    print(f'[INFO] Timestamped lines: {total_ts}')
    print(f'[INFO] Silence threshold: {silence_sec}s  Context: {context_lines} lines')
    print('---')

    if not gaps:
        print('[OK] 无静默窗口，设备运行稳定')
        return 0

    # ── 周期统计 ─────────────────────────────────────────────────────────────
    avg_period, std_period = _period_stats(gaps)
    is_periodic = (avg_period is not None and std_period is not None
                   and std_period < PERIODIC_STD_THRESHOLD and len(gaps) >= PERIODIC_MIN_GAPS)

    period_str = ''
    if avg_period is not None:
        period_str = f'  平均间隔: {avg_period:.1f}s  标准差: {std_period:.1f}s'
        period_str += '  → ⚠️ 高度规律（疑似定时 boot-loop）' if is_periodic else '  → 不规律（偶发）'

    print(f'[CRASH-PATTERN] 检测到 {len(gaps)} 次静默（>{silence_sec}s）{period_str}')

    # ── 崩溃签名聚类 ─────────────────────────────────────────────────────────
    clusters  = defaultdict(list)
    precise_map = {}   # sig → precise location (含行号)
    for g in gaps:
        last = g['last_lines'][-1] if g['last_lines'] else ''
        sig, precise = extract_sig(last)
        clusters[sig].append(g)
        if sig not in precise_map and precise:
            precise_map[sig] = precise

    fixed = {k: v for k, v in clusters.items() if len(v) >= min_cluster}

    if fixed:
        print(f'\n固定崩溃点（出现 ≥{min_cluster} 次，按频率排序）：')
        for sig, gap_list in sorted(fixed.items(), key=lambda x: -len(x[1])):
            precise = precise_map.get(sig, '')
            print(f'\n  ── 签名（跨构建稳定）: {sig}')
            if precise:
                print(f'     精确位置（本轮）  : {precise}')
            print(f'     出现次数: {len(gap_list)}/{len(gaps)}  '
                  f'典型静默时长: {gap_list[0]["gap_sec"]}s')
            print(f'     崩溃前 {min(3, len(gap_list[0]["last_lines"]))} 行（典型）：')
            for ln in gap_list[0]['last_lines'][-3:]:
                print(f'       {ln}')
            print(f'     静默后首行: {gap_list[0]["resume_line"][:100]}')
    else:
        print('\n无固定崩溃点（各次崩溃位置不同）：')
        for i, g in enumerate(gaps, 1):
            last = g['last_lines'][-1] if g['last_lines'] else '(无日志)'
            print(f'  [{i}] 静默 {g["gap_sec"]}s，最后行: {last[:100]}')

    # 未达到聚类阈值但只出现1次的单发静默
    singles = {k: v for k, v in clusters.items() if len(v) < min_cluster}
    if singles and fixed:
        print(f'\n其他静默（出现1次，未聚类）：')
        for sig, gap_list in singles.items():
            print(f'  {sig}  静默 {gap_list[0]["gap_sec"]}s')

    # ── 通用诊断关键词扫描 ────────────────────────────────────────────────────
    print('\n通用诊断关键词扫描（全文件，供 Worker 分析原因）：')
    kw_counts = _scan_diag_keywords(log_file)
    any_hit = False
    for kw, cnt in kw_counts.items():
        flag = '⚠' if cnt > 0 else ' '
        if cnt > 0:
            any_hit = True
        print(f'  {flag} {kw:25s}: {cnt} 次')
    if not any_hit:
        print('  （所有关键词均为 0，无标准崩溃特征）')

    # ── 崩溃路径涉及的源文件 ──────────────────────────────────────────────────
    file_set = set()
    for g in gaps:
        for ln in g['last_lines']:
            m = re.search(r'\[(?:[A-Z]-)?(\w+\.c):\d+\]', ln)
            if m:
                file_set.add(m.group(1))
    if file_set:
        print(f'\n崩溃路径涉及源文件: {", ".join(sorted(file_set))}')

    # ── 返回码 ────────────────────────────────────────────────────────────────
    if is_periodic:
        print('\n[RESULT] 规律性 boot-loop（退出码 2）→ 建议跳过 VP 搜索，进入崩溃诊断')
        return 2
    else:
        print('\n[RESULT] 偶发静默（退出码 1）→ 建议标记 ⚠️ 后继续验证')
        return 1


# ---------------------------------------------------------------------------
# --wait 实现：事件驱动验证（命中即返回，超时分级）
# ---------------------------------------------------------------------------


def _wait_print(out_dict, json_out, exit_code):
    """统一 wait 输出：JSON or 人话。"""
    if json_out:
        print(json.dumps(out_dict, ensure_ascii=False, indent=2))
        return exit_code
    print(f'[INFO] elapsed={out_dict["elapsed_s"]}s  '
          f'matched={len(out_dict["matched"])}/'
          f'{len(out_dict["matched"]) + len(out_dict["missing"])}')
    if out_dict['matched']:
        print('[OK] matched:')
        for kw in out_dict['matched']:
            print(f'  - {kw}')
    if out_dict['missing']:
        print('[MISS] missing:')
        for kw in out_dict['missing']:
            print(f'  - {kw}')
    if out_dict.get('crash_evidence'):
        ce = out_dict['crash_evidence']
        print(f'[CRASH] keyword={ce["keyword"]!r} @ elapsed={ce["elapsed_s"]}s')
        print(f'        line: {ce["line"]}')
    if out_dict.get('silence_evidence'):
        se = out_dict['silence_evidence']
        print(f'[SILENCE] silent for {se["silence_for_s"]}s @ elapsed={se["detected_at_elapsed_s"]}s')
    return exit_code


def _wait_error_exit(msg, json_out):
    if json_out:
        print(json.dumps({'error': msg}, ensure_ascii=False), file=sys.stderr)
    else:
        print(f'[ERROR] {msg}', file=sys.stderr)
    return 4


def cmd_wait(log_file, keywords_file, timeout_s, silence_s, poll_interval,
             json_out):
    """
    实时轮询日志文件等待关键词命中或超时。

    退出码：
      0  全部 keywords 命中
      1  超时但部分命中（含命中数 ≥ 1 的场景）
      2  检出 crash 证据（可含部分命中）
      3  无命中且 silence 触发（设备无输出）
      4  输入参数错（缺 --keywords-file 等）
    """
    if not keywords_file:
        return _wait_error_exit(
            '--wait requires --keywords-file <path>', json_out,
        )
    kw_path = Path(keywords_file)
    if not kw_path.exists():
        return _wait_error_exit(
            f'keywords-file not found: {kw_path}', json_out,
        )
    keywords = [ln.strip() for ln in
                kw_path.read_text(encoding='utf-8', errors='replace').splitlines()
                if ln.strip() and not ln.lstrip().startswith('#')]
    if not keywords:
        return _wait_error_exit(
            f'keywords-file is empty: {kw_path}', json_out,
        )

    # 打开文件并 seek 到末尾（仅看新增行；历史行交给 --search）
    try:
        f = open(log_file, 'r', encoding='utf-8', errors='replace')
    except OSError as e:
        return _wait_error_exit(f'open failed: {e}', json_out)
    f.seek(0, 2)

    matched: set[str] = set()
    crash_evidence = None
    silence_evidence = None
    start = time.monotonic()
    last_line_at = start

    try:
        while True:
            elapsed = time.monotonic() - start
            if elapsed >= timeout_s:
                break

            line = f.readline()
            if not line:
                # 无新行：silence 检测
                quiet_for = time.monotonic() - last_line_at
                if (silence_evidence is None
                        and quiet_for >= silence_s
                        and silence_s > 0):
                    silence_evidence = {
                        'silence_for_s': round(quiet_for, 2),
                        'detected_at_elapsed_s': round(elapsed, 2),
                    }
                # 满足 missing 全空 + crash 已经出现 → 提前退出（无需再等）
                if not (set(keywords) - matched) and crash_evidence is None:
                    break
                time.sleep(poll_interval)
                continue

            last_line_at = time.monotonic()
            line_strip = line.rstrip('\r\n')

            # 关键词命中
            low = line_strip.lower()
            for kw in keywords:
                if kw not in matched and kw.lower() in low:
                    matched.add(kw)

            # crash 检测
            if crash_evidence is None:
                # 业务周期打印 + exclude 白名单内的命中不计 crash
                if is_business_periodic(line_strip):
                    pass
                else:
                    for kw in DIAG_KEYWORDS:
                        if is_real_fatal(kw, line_strip):
                            crash_evidence = {
                                'keyword': kw["name"],
                                'line': line_strip[:200],
                                'elapsed_s': round(elapsed, 2),
                            }
                            break

            # 全命中即提前退出
            if not (set(keywords) - matched):
                break
    finally:
        f.close()

    elapsed_final = round(time.monotonic() - start, 2)
    matched_list = [kw for kw in keywords if kw in matched]
    missing_list = [kw for kw in keywords if kw not in matched]

    out = {
        'elapsed_s': elapsed_final,
        'matched': matched_list,
        'missing': missing_list,
        'crash_evidence': crash_evidence,
        'silence_evidence': silence_evidence,
        'log_file': str(log_file),
        'timeout_s': timeout_s,
    }

    # 退出码：全命中优先；其后 crash > silence > 部分命中
    if not missing_list:
        exit_code = 0
    elif crash_evidence is not None:
        exit_code = 2
    elif silence_evidence is not None and not matched_list:
        exit_code = 3
    else:
        exit_code = 1

    return _wait_print(out, json_out, exit_code)


# ---------------------------------------------------------------------------
# --stability-check 实现：窗口期切片分析（复用 check_reset / crash_pattern / DIAG 内核）
# ---------------------------------------------------------------------------

def _slice_log_after(log_file: Path, pos0: int) -> list:
    """读取 log_file 从字节偏移 pos0 到 EOF 的所有行（rstrip 后）"""
    if not log_file.exists():
        return []
    with open(log_file, 'r', encoding='utf-8', errors='replace') as f:
        f.seek(pos0)
        return [ln.rstrip() for ln in f]


def _analyze_reset_in_lines(lines):
    """切片版 check_reset：从行列表分析复位事件（fw main start + RECONNECT/STALE/USB 重枚举）。"""
    reconnects = 0
    stales = 0
    usb_reenums = 0
    for line in lines:
        if '[CAT_LOG][RECONNECT]' in line:
            reconnects += 1
            continue
        if '[CAT_LOG][STALE]' in line:
            stales += 1
            continue
        if '[device] waiting for device' in line:
            usb_reenums += 1
            continue

    fw_start_count, fw_start_first = _count_fw_main_start(lines)
    fw_restarts = max(0, fw_start_count - 1)
    return {
        'reconnect_count': reconnects,
        'stale_count':     stales,
        'usb_reenum_count': usb_reenums,
        'fw_start_count':  fw_start_count,
        'fw_restarts':     fw_restarts,
        'fw_start_first':  fw_start_first,
    }


def _analyze_crash_in_lines(lines, silence_s, context_lines=DEFAULT_CONTEXT):
    """切片版 crash_pattern：从行列表分析周期 boot-loop（已过滤业务周期打印）"""
    gaps = []
    ring = deque(maxlen=context_lines)
    prev_ms = None
    for line in lines:
        if is_business_periodic(line):
            # 业务周期打印不参与 gap 计算，避免 5s 周期误判为 boot-loop
            continue
        ms = parse_ts_ms(line)
        if ms is None:
            ring.append(line)
            continue
        if prev_ms is not None:
            delta_ms = ms - prev_ms
            if delta_ms < -3_600_000:
                delta_ms += 86_400_000
            if delta_ms >= int(silence_s * 1000):
                gaps.append({
                    'gap_sec':     round(delta_ms / 1000, 2),
                    'before_ms':   prev_ms,
                    'after_ms':    ms,
                    'last_lines':  list(ring),
                    'resume_line': line,
                })
        ring.append(line)
        prev_ms = ms

    avg_period, std_period = _period_stats(gaps)
    is_periodic = (avg_period is not None and std_period is not None
                   and std_period < PERIODIC_STD_THRESHOLD and len(gaps) >= PERIODIC_MIN_GAPS)

    first_signature = ''
    first_precise   = ''
    last_lines      = []
    if gaps:
        last = gaps[0]['last_lines'][-1] if gaps[0]['last_lines'] else ''
        first_signature, first_precise = extract_sig(last)
        last_lines = gaps[0]['last_lines'][-3:]

    return {
        'gaps_count':      len(gaps),
        'is_periodic':     is_periodic,
        'avg_period_s':    round(avg_period, 2) if avg_period is not None else None,
        'std_period_s':    round(std_period, 2) if std_period is not None else None,
        'first_signature': first_signature,
        'first_precise':   first_precise,
        'last_lines':      last_lines,
    }


def _scan_fatal_in_lines(lines):
    """切片版 DIAG_KEYWORDS 扫描：返回各 keyword 命中计数 + 首次命中行（已过滤业务白名单）"""
    hits = {kw["name"]: 0 for kw in DIAG_KEYWORDS}
    first_lines = []
    seen_kw = set()
    for idx, line in enumerate(lines, 1):
        if is_business_periodic(line):
            continue
        for kw in DIAG_KEYWORDS:
            if is_real_fatal(kw, line):
                hits[kw["name"]] += 1
                if kw["name"] not in seen_kw:
                    seen_kw.add(kw["name"])
                    first_lines.append({
                        'keyword': kw["name"],
                        'lno':     idx,
                        'line':    line[:200],
                    })
    return {'hits': hits, 'first_lines': first_lines}


def _extract_involved_files(lines):
    """从行列表中提取出现过的 .c 源文件名"""
    file_set = set()
    for line in lines:
        m = re.search(r'\[(?:[A-Z]-)?(\w+\.c):\d+\]', line)
        if m:
            file_set.add(m.group(1))
    return sorted(file_set)


HEAPINFO_RE = re.compile(
    r'heapinfo:\s*total:(\d+)\s+free:(\d+)\s+used:(\d+)\s+hismin:(\d+)',
    re.IGNORECASE,
)


def _analyze_heap_trend_in_lines(lines):
    """
    解析设备周期打印的 heapinfo 行，做纯结构化趋势判定（不设字节阈值）。

    trend:
      'insufficient'   样本 < 2，无法判趋势
      'suspected_leak' 末次 free 是窗口内最低点且严格小于首次 free（疑似泄漏，供人工判）
      'stable'         其余（平稳/回升）

    返回 dict，仅作 S1 附加报告项，不参与 verdict 判定。
    """
    samples = []
    for line in lines:
        m = HEAPINFO_RE.search(line)
        if m:
            samples.append({
                'free': int(m.group(2)),
                'used': int(m.group(3)),
                'hismin': int(m.group(4)),
            })

    n = len(samples)
    if n < 2:
        return {'samples': n, 'trend': 'insufficient', 'net_drop_bytes': 0,
                'first_free': samples[0]['free'] if n else None,
                'last_free': samples[-1]['free'] if n else None,
                'min_free': samples[0]['free'] if n else None,
                'free_seq': [s['free'] for s in samples]}

    free_seq = [s['free'] for s in samples]
    first_free = free_seq[0]
    last_free = free_seq[-1]
    min_free = min(free_seq)
    net_drop = first_free - last_free

    if last_free < first_free and last_free == min_free:
        trend = 'suspected_leak'
    else:
        trend = 'stable'

    return {
        'samples': n,
        'trend': trend,
        'first_free': first_free,
        'last_free': last_free,
        'min_free': min_free,
        'net_drop_bytes': net_drop,
        'free_seq': free_seq,
    }


def cmd_stability_check(log_file, duration_s, silence_s, json_out):
    """
    稳定性窗口分析：sleep duration_s 秒后对窗口期日志做切片分析。

    退出码：
      0 stable
      1 unstable（任一项命中）
      4 输入参数错（duration<=0 / log_file 不存在）
    """
    if duration_s <= 0:
        msg = f'--duration must be positive, got {duration_s}'
        if json_out:
            print(json.dumps({'error': msg}, ensure_ascii=False), file=sys.stderr)
        else:
            print(f'[ERROR] {msg}', file=sys.stderr)
        return 4

    if not log_file.exists():
        msg = f'log file not found: {log_file}'
        if json_out:
            print(json.dumps({'error': msg}, ensure_ascii=False), file=sys.stderr)
        else:
            print(f'[ERROR] {msg}', file=sys.stderr)
        return 4

    started_at = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    pos0 = log_file.stat().st_size
    time.sleep(duration_s)
    ended_at = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

    lines = _slice_log_after(log_file, pos0)
    reset = _analyze_reset_in_lines(lines)
    crash = _analyze_crash_in_lines(lines, silence_s)
    fatal = _scan_fatal_in_lines(lines)
    assert_hits = scan_assert_evidence(lines)
    involved = _extract_involved_files(lines)
    heap = _analyze_heap_trend_in_lines(lines)

    reasons = []
    if reset['reconnect_count'] > 0 or reset['stale_count'] > 0 or reset.get('usb_reenum_count', 0) > 0:
        reasons.append('reset')
    if reset.get('fw_restarts', 0) > 0:
        reasons.append('fw_restart_detected')
    if crash['is_periodic']:
        reasons.append('crash_periodic')
    if any(cnt > 0 for cnt in fatal['hits'].values()):
        reasons.append('fatal_keyword')
    if assert_hits:
        reasons.append('assert_evidence')
    if not lines and 'reset' not in reasons:
        reasons.append('reset')

    verdict = 'stable' if not reasons else 'unstable'

    out = {
        'duration_s':     duration_s,
        'started_at':     started_at,
        'ended_at':       ended_at,
        'verdict':        verdict,
        'reasons':        reasons,
        'reset':          reset,
        'crash':          crash,
        'fatal':          fatal,
        'assert_hits':    assert_hits,
        'involved_files': involved,
        'heap':           heap,
    }

    if json_out:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f'[INFO] Stability window: {duration_s}s  ({started_at} ~ {ended_at})')
        print(f'[RESULT] verdict={verdict}  reasons={reasons}')
        print(f'         reset: reconnects={reset["reconnect_count"]} stales={reset["stale_count"]} usb_reenums={reset.get("usb_reenum_count",0)} fw_restarts={reset.get("fw_restarts",0)} (fw_starts={reset.get("fw_start_count",0)})')
        print(f'         crash: gaps={crash["gaps_count"]} periodic={crash["is_periodic"]}')
        fatal_str = ', '.join(f'{k}={v}' for k, v in fatal['hits'].items() if v > 0)
        print(f'         fatal: {fatal_str if fatal_str else "(none)"}')
        heap_trend = heap['trend']
        if heap_trend == 'suspected_leak':
            print(f'         heap: [WARN] suspected_leak  free {heap["first_free"]}->{heap["last_free"]} '
                  f'(net_drop={heap["net_drop_bytes"]} bytes, samples={heap["samples"]}) - need manual check for leak')
        else:
            print(f'         heap: {heap_trend}  (samples={heap["samples"]})')

    return 0 if verdict == 'stable' else 1


def main():
    args = parse_args()
    log_file = resolve_log_file(args)

    if args.count:
        return cmd_count(log_file, args.filter, args.exclude,
                         extra_keywords=_load_keywords_file(args.keywords_file))

    if args.search:
        return cmd_search(log_file, args.filter, args.exclude, args.head,
                          extra_keywords=_load_keywords_file(args.keywords_file))

    if args.check_reset:
        return cmd_check_reset(log_file, args.json)

    if args.crash_pattern:
        return cmd_crash_pattern(log_file, args.silence, args.context, args.min_cluster)

    if args.wait:
        return cmd_wait(
            log_file=log_file,
            keywords_file=args.keywords_file,
            timeout_s=args.timeout,
            silence_s=args.silence,
            poll_interval=args.poll_interval,
            json_out=args.json,
        )

    if args.stability_check:
        return cmd_stability_check(
            log_file=log_file,
            duration_s=args.duration,
            silence_s=args.silence,
            json_out=args.json,
        )


if __name__ == '__main__':
    sys.exit(main())
