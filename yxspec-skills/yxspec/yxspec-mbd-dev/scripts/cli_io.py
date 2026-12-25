#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cli_io.py — yxspec CLI 输出编码适配（MBD-SWE 第四轮 §5.2，P1-2）。

问题根因（第四轮修复前基线实测）：
  Windows PowerShell 5.1 的 [Console]::OutputEncoding = UTF-8，
  而 Python 在重定向/管道下的 stdout 编码 = locale（cp936/GBK）。
  两端错配 → 脚本 print 中文时 Python 写 GBK 字节、PowerShell 按 UTF-8 解码 → `�` 乱码。

本模块统一提供：
  1. ensure_utf8_stdio() —— CLI 启动时把 stdout/stderr 重配置为 UTF-8（errors='replace' 兜底），
     对齐 PowerShell / Git Bash 的 UTF-8 解码端；写入文件时为标准 UTF-8（json.loads / 报告链可读）。
  2. print_json(obj) —— 输出合法 JSON：ensure_ascii=True（纯 ASCII 字节，任何管道/代码页安全，
     JSON 结构不受本地编码影响，调用方永远可以 json.loads）。
  3. cli_emit(text) —— 人类可读输出：UTF-8 输出 + errors='replace' 兜底，绝不因编码抛异常。

注意：本模块只做「输出端」适配；测试侧子进程执行器在 env 中显式注入
PYTHONIOENCODING=utf-8 / PYTHONUTF8=1（见 project/tests/unit/mbd_testutil.py run_cli）。
"""
from __future__ import annotations

import json
import sys


def ensure_utf8_stdio() -> None:
    """把 stdout/stderr 重配置为 UTF-8（幂等：已是 UTF-8 则不动）。

    - 不读取/不依赖用户预设的 PYTHONIOENCODING（用户可自定义值可能仍是非 UTF-8）；
    - errors='replace' 只影响「无法编码」的极端情况（str→utf-8 几乎不会失败），
      目的是保证任何环境都不抛 UnicodeEncodeError。
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            enc = (stream.encoding or "").lower().replace("-", "").replace("_", "")
            if enc != "utf8":
                stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):  # 无 reconfigure / 已关闭
            pass


def print_json(obj: dict) -> None:
    """输出合法 JSON（ensure_ascii=True：纯 ASCII 字节，管道/GBK/日志系统均安全可解析）。"""
    sys.stdout.write(json.dumps(obj, ensure_ascii=True, indent=2) + "\n")
    sys.stdout.flush()


def cli_emit(text: str, stream=None) -> None:
    """人类可读输出。UTF-8 写出 + 兜底，不抛编码异常。"""
    out = stream if stream is not None else sys.stdout
    out.write(text + "\n")
    out.flush()
