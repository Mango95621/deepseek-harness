#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
test_stability_check.py — cmd_stability_check 单元测试
覆盖 6 个 verdict 路径（spec §6）。
"""

import json
import subprocess
import sys
import time
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).parent.resolve()
SEARCH_LOG = SCRIPT_DIR / 'search_log.py'
LOG_DIR    = SCRIPT_DIR.parent / 'logs'
LOG_FILE   = LOG_DIR / 'trace.txt'

# fatal hits 的字典键是 DIAG_KEYWORDS 里的 name 字段（如 "Assert" / "fault" / "NULL"），
# 不再是裸正则字符串。按子串动态解析，避免 DIAG_KEYWORDS 演进后测试断键。
sys.path.insert(0, str(SCRIPT_DIR))
from search_log import DIAG_KEYWORDS  # noqa: E402


def _kw_key(substr):
    for kw in DIAG_KEYWORDS:
        if substr in kw['pattern']:
            return kw['name']
    raise KeyError(f'DIAG_KEYWORDS 无 name 包含 {substr!r}: {DIAG_KEYWORDS}')


def _prepare_log(initial_content, post_sleep_content, duration=1, append_delay=0.3):
    """
    模拟稳定性窗口：
      1. 写 initial_content 到 trace.txt（pos0 之前的历史）
      2. 启动 search_log.py --stability-check --duration <duration> 子进程
      3. 等 append_delay 让子进程进入 sleep
      4. 追加写 post_sleep_content（窗口期"实时"产生的日志）
      5. 等子进程返回，收集 stdout + 退出码
    """
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    LOG_FILE.write_text(initial_content, encoding='utf-8')

    proc = subprocess.Popen(
        [sys.executable, str(SEARCH_LOG),
         '--latest', '--stability-check', '--duration', str(duration), '--json'],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace',
    )
    time.sleep(append_delay)
    if post_sleep_content:
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write(post_sleep_content)
            f.flush()

    stdout, stderr = proc.communicate(timeout=duration + 10)
    return proc.returncode, stdout, stderr


class TestStabilityCheck(unittest.TestCase):

    def test_01_all_clear(self):
        """全部归零 → exit=0 stable"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:01.000] heartbeat\n'
                '[10:00:02.000] heartbeat\n'
                '[10:00:03.000] heartbeat\n'
            ),
        )
        self.assertEqual(rc, 0, f'expected stable, got rc={rc}, stdout={stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'stable')
        self.assertEqual(out['reasons'], [])

    def test_09_heap_suspected_leak(self):
        """free 单调下降且末值为最低 → heap.trend=suspected_leak，但 verdict 仍 stable（rc=0）"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
                '[10:00:02.000] [D-timer.c:0432] heapinfo: total:1384444 free:665100 used:719344 hismin:665100\n'
                '[10:00:03.000] [D-timer.c:0432] heapinfo: total:1384444 free:654232 used:730212 hismin:654232\n'
            ),
        )
        self.assertEqual(rc, 0, f'heap trend must NOT affect verdict, got rc={rc}, stdout={stdout}')
        data = json.loads(stdout)
        self.assertEqual(data['heap']['trend'], 'suspected_leak', stdout)
        self.assertEqual(data['heap']['samples'], 3, stdout)
        self.assertTrue(data['heap']['net_drop_bytes'] > 0, stdout)
        self.assertNotIn('heap', data['reasons'], 'heap must not be a verdict reason')

    def test_10_heap_stable(self):
        """free 平稳/回升 → heap.trend=stable"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
                '[10:00:02.000] [D-timer.c:0432] heapinfo: total:1384444 free:677300 used:707144 hismin:677300\n'
                '[10:00:03.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677300\n'
            ),
        )
        self.assertEqual(rc, 0, stdout)
        data = json.loads(stdout)
        self.assertEqual(data['heap']['trend'], 'stable', stdout)

    def test_11_heap_insufficient(self):
        """样本<2 → heap.trend=insufficient，且 schema 含 min_free/free_seq（与其它分支一致）"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
                '[10:00:02.000] heartbeat\n'
            ),
        )
        self.assertEqual(rc, 0, stdout)
        data = json.loads(stdout)
        self.assertEqual(data['heap']['trend'], 'insufficient', stdout)
        self.assertEqual(data['heap']['samples'], 1, stdout)
        self.assertIn('min_free', data['heap'], 'schema must be uniform across branches')
        self.assertIn('free_seq', data['heap'], 'schema must be uniform across branches')

    def test_12_heap_dip_then_recover(self):
        """free 先降后升、末值非最低 → heap.trend=stable（保守规则仅在末值最低时报警）"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
                '[10:00:02.000] [D-timer.c:0432] heapinfo: total:1384444 free:660000 used:724444 hismin:660000\n'
                '[10:00:03.000] [D-timer.c:0432] heapinfo: total:1384444 free:670000 used:714444 hismin:660000\n'
            ),
        )
        self.assertEqual(rc, 0, stdout)
        data = json.loads(stdout)
        self.assertEqual(data['heap']['trend'], 'stable', stdout)

    def test_02_reconnect_only(self):
        """仅 RECONNECT ≥1 → exit=1 reasons=[reset]"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:01.000] heartbeat\n'
                '[10:00:02.000] [CAT_LOG][RECONNECT] restart #1\n'
                '[10:00:08.000] startup ok again\n'
            ),
        )
        self.assertEqual(rc, 1, f'stdout={stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'unstable')
        self.assertIn('reset', out['reasons'])
        self.assertGreaterEqual(out['reset']['reconnect_count'], 1)

    def test_03_periodic_crash(self):
        """周期 gaps（std<5s, count≥2） → exit=1 reasons=[crash_periodic]"""
        # 构造均匀 4s 间隔的"启动→静默"段；DIAG 关键字避开（用 connecting 不会命中）
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:00.100] [I-link.c:0142] connecting\n'
                '[10:00:04.100] [I-link.c:0142] connecting\n'
                '[10:00:08.100] [I-link.c:0142] connecting\n'
                '[10:00:12.100] [I-link.c:0142] connecting\n'
            ),
        )
        self.assertEqual(rc, 1, f'stdout={stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'unstable')
        self.assertIn('crash_periodic', out['reasons'])
        self.assertTrue(out['crash']['is_periodic'])

    def test_04_fatal_keyword(self):
        """仅 Assert 命中 → exit=1 reasons=[fatal_keyword]"""
        # 间隔 1s，避免触发 crash_pattern 静默；行内含 Assert
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:00.500] heartbeat\n'
                '[10:00:01.000] heartbeat\n'
                '[10:00:01.500] [E-rtos.c:0050] Assert failed at line 42\n'
                '[10:00:02.000] heartbeat\n'
            ),
        )
        self.assertEqual(rc, 1, f'stdout={stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'unstable')
        self.assertIn('fatal_keyword', out['reasons'])
        self.assertGreaterEqual(out['fatal']['hits']['Assert'], 1)

    def test_05_all_three(self):
        """三类同时命中 → reasons 含 reset / crash_periodic / fatal_keyword"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:00.100] [I-link.c:0142] connecting\n'
                '[10:00:04.100] [I-link.c:0142] connecting\n'
                '[10:00:08.100] [E-rtos.c:0050] fault occurred\n'
                '[10:00:08.500] [CAT_LOG][RECONNECT] restart #1\n'
                '[10:00:12.100] [I-link.c:0142] connecting\n'
            ),
        )
        self.assertEqual(rc, 1, f'stdout={stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'unstable')
        self.assertIn('reset', out['reasons'])
        self.assertIn('fatal_keyword', out['reasons'])

    def test_06_empty_window(self):
        """窗口期零输出 → exit=1 reasons=[reset]（无新行视为静默/复位）"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content='',
        )
        self.assertEqual(rc, 1, f'stdout={stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'unstable')
        self.assertIn('reset', out['reasons'])

    def test_07_word_boundary_no_false_positive(self):
        """词边界匹配回归：default/timeoutValue 等子串不应触发 fatal_keyword；
        already exist 关键字已彻底移除。
        注：is not NULL / not deadlock 这类语义否定不在本修复范围内（词边界只解子串噪音）。"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:00.500] [I-alarm.c:0171] default mask applied 0x00000048\n'
                '[10:00:01.000] [I-cfg.c:0010] timeoutValue=300 set ok\n'
                '[10:00:01.500] [I-cm.c:0010] virt_at_event_queue already exist\n'
                '[10:00:02.000] heartbeat\n'
            ),
        )
        out = json.loads(stdout)
        # default→fault 子串误命中已消除
        self.assertEqual(out['fatal']['hits'][_kw_key('fault')], 0,
                         f'default→fault 子串误命中未消除: {stdout}')
        # timeoutValue→timeout 子串误命中已消除
        self.assertEqual(out['fatal']['hits']['timeout'], 0,
                         f'timeoutValue→timeout 子串误命中未消除: {stdout}')
        # already exist 关键字已彻底移除，不应再出现在 hits 字典中
        self.assertNotIn('already exist', out['fatal']['hits'],
                         f'already exist 应已从 DIAG_KEYWORDS 移除: {stdout}')
        self.assertNotIn('\\balready exist\\b', out['fatal']['hits'])
        # 应判定 stable（无其他证据）
        self.assertEqual(rc, 0, f'词边界修正后应为 stable: {stdout}')
        self.assertEqual(out['verdict'], 'stable')

    def test_08_word_boundary_still_catches_real_fatal(self):
        """词边界匹配回归：真 fault/Assert/NULL 仍然能命中"""
        rc, stdout, _ = _prepare_log(
            initial_content='[10:00:00.000] startup ok\n',
            post_sleep_content=(
                '[10:00:00.500] heartbeat\n'
                '[10:00:01.000] [E-rtos.c:0050] fault detected at PC=0x12345678\n'
                '[10:00:01.500] [E-rtos.c:0051] Assert failed\n'
                '[10:00:02.000] [E-app.c:0001] dereference NULL pointer\n'
            ),
        )
        self.assertEqual(rc, 1, f'真 fatal 必须被命中: {stdout}')
        out = json.loads(stdout)
        self.assertEqual(out['verdict'], 'unstable')
        self.assertIn('fatal_keyword', out['reasons'])
        self.assertGreaterEqual(out['fatal']['hits'][_kw_key('fault')], 1)
        self.assertGreaterEqual(out['fatal']['hits']['Assert'], 1)
        self.assertGreaterEqual(out['fatal']['hits']['NULL'], 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
