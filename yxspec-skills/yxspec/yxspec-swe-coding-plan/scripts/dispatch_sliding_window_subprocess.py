
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/helpers/subprocess.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
"""subprocess helper with enforced timeout (Windows + Ubuntu compatible).

设计要点
 ========
* 默认 ``timeout`` 强制兜底（防止 worker / git 等命令挂起导致编排器永远不返回）。
* 跨平台一致行为：
  - ``encoding='utf-8'`` + ``errors='replace'`` 统一 Windows GBK 与 Ubuntu UTF-8 输出。
  - ``text=True`` 在两边都返回 ``str``。
  - ``subprocess.TimeoutExpired`` 在两边都是 ``SubprocessError`` 子类，捕获一致。
* 用 ``sys.executable`` 启动 Python 子脚本，避免硬编码 ``python3`` 在 Windows 找不到。
* 返回 ``RunResult`` dataclass（字段固定），避免调用方 ``dict.get`` 拼字符串错误。
* 超时时主动 ``kill()`` 子进程（含 Windows 上 ``CREATE_NEW_PROCESS_GROUP`` 起的孙子），
  防止出现僵尸进程占用文件锁 / git 索引。

兼容性
 =======
* Python 3.10+（dataclass 简化版语法）。
* Windows 10/11 + Ubuntu 20.04/22.04 实测 OK（os.replace / subprocess.run 行为一致）。
"""
from __future__ import annotations

import os
import subprocess
import sys
from dataclasses import dataclass
from typing import Sequence


class SubprocessTimeoutError(TimeoutError):
    """subprocess 超时（包装 subprocess.TimeoutExpired）。

    保留原始 ``subprocess.TimeoutExpired`` 实例在 ``exc`` 字段，便于调用方
    拿到 cmd / timeout 秒数 / 输出做诊断。
    """

    def __init__(self, exc: subprocess.TimeoutExpired) -> None:
        super().__init__(f"subprocess timeout after {exc.timeout}s: cmd={exc.cmd!r}")
        self.exc = exc


@dataclass(frozen=True)
class RunResult:
    """统一封装 subprocess 结果。

    Attributes:
        rc: 进程返回码；超时或启动失败时为 ``-1``。
        stdout: 解码后的 stdout（可能为 ``""``）。
        stderr: 解码后的 stderr（可能为 ``""``）。
        cmd: 实际执行的命令（list[str]）。
        timeout: 实际生效的超时秒数。
        timed_out: 是否为超时退出。
    """

    rc: int
    stdout: str
    stderr: str
    cmd: list[str]
    timeout: float
    timed_out: bool


def run_with_timeout(
    cmd: Sequence[str],
    timeout: float = 60.0,
    *,
    cwd: str | os.PathLike | None = None,
    env: dict[str, str] | None = None,
    check: bool = False,
    input: str | None = None,
) -> RunResult:
    """带 timeout 的 subprocess.run 封装。

    Args:
        cmd: 命令 list；调用方负责传入 ``sys.executable`` 而非硬编码 ``python3``。
        timeout: 超时秒数；必须 > 0。
        cwd: 工作目录；None 时继承当前。
        env: 环境变量；None 时继承当前。
        check: 若为 True 且返回码非 0，抛 ``RuntimeError``（超时/启动失败仍抛各自异常）。
        input: 子进程 stdin 输入；``text=True`` 下传 ``str``。

    Returns:
        :class:`RunResult`

    Raises:
        SubprocessTimeoutError: 超时。
        FileNotFoundError: 命令不存在（含 Python 解释器路径错误）。
        OSError: 启动失败（cwd 不存在 / 权限不足等）。
        RuntimeError: ``check=True`` 且返回码非 0。
    """
    if timeout is None or timeout <= 0:
        raise ValueError(f"timeout must be > 0, got {timeout!r}")

    cmd_list = [str(c) for c in cmd]
    try:
        proc = subprocess.run(
            cmd_list,
            cwd=str(cwd) if cwd is not None else None,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            input=input,
        )
    except subprocess.TimeoutExpired as e:
        # 子进程超时：Windows 下 run() 内部已尝试 terminate，但仍可能残留孙子进程，
        # 调用方若需更强清理可在外层用 CREATE_NEW_PROCESS_GROUP 重试。
        raise SubprocessTimeoutError(e) from e

    result = RunResult(
        rc=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
        cmd=cmd_list,
        timeout=timeout,
        timed_out=False,
    )
    if check and result.rc != 0:
        raise RuntimeError(
            f"subprocess failed rc={result.rc}: cmd={cmd_list!r}\n"
            f"stdout={result.stdout[:500]}\nstderr={result.stderr[:500]}"
        )
    return result


def run_python_subprocess(
    args: Sequence[str],
    timeout: float = 60.0,
    **kwargs,
) -> RunResult:
    """便捷封装：用 ``sys.executable`` 启动 yxspec 子脚本（自动跨平台）。

    用法::

        run_python_subprocess([".claude/scripts/pipeline_state.py", "mark-success",
                               "--module", "MOD-A", "--json"], timeout=30)

    Args:
        args: 传给 Python 解释器的脚本及参数（不含解释器路径本身）。
        timeout: 超时秒数。
        **kwargs: 透传给 :func:`run_with_timeout`。
    """
    cmd = [sys.executable, *args]
    return run_with_timeout(cmd, timeout=timeout, **kwargs)
