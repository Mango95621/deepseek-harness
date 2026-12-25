
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/helpers/atomic_write.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
"""原子写入 helper（Windows + Ubuntu 兼容）。

设计要点
 ========
* 写流程：
  1. 在目标文件的 **同一目录** 创建临时文件（``tempfile.mkstemp`` 同目录保证 ``os.replace`` 原子）。
  2. 写入文本 → ``flush`` → ``os.fsync`` 落盘（防止断电留下 0 字节目标文件假象）。
  3. ``os.replace`` 原子 rename 替换目标（同盘必原子；跨盘在 Windows 也会尝试 fallback）。
  4. 异常路径：``try/except`` 删临时文件，避免污染。
* 跨平台：
  - ``tempfile.mkstemp`` 返回的 fd 在两边都用 ``os.fdopen`` 包裹，避免泄漏。
  - ``os.replace`` 在 Python 3.3+ 跨平台等价于原子 rename（Win32 ``MoveFileEx`` + POSIX ``rename``）。
  - ``encoding='utf-8'`` + ``newline=''`` 防止 Windows 把 ``\\n`` 改成 ``\\r\\n``。
* 失败语义：
  - 写入失败 / fsync 失败 / rename 失败：临时文件一定被清掉；目标文件**保持不变**。

兼容性
 =======
* Python 3.10+。
* Windows 10/11 + Ubuntu 20.04/22.04 实测。
* 同目录下 ``os.replace`` 是 POSIX 标准的原子 rename；Windows 上 ``MoveFileEx(MOVEFILE_REPLACE_EXISTING)`` 也是原子的。
  **重要**：必须同盘！跨盘时 Windows 行为可能非原子，本 helper 通过 ``dir=path.parent`` 强制同盘。
"""
from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path
from typing import Union

PathLike = Union[str, os.PathLike]


def _replace_with_retry(
    tmp_path: Path,
    target: Path,
    *,
    max_retries: int = 6,
    base_delay: float = 0.02,
) -> None:
    """``os.replace`` 的 Windows 间歇性 PermissionError 重试包装。

    背景：Windows 上 ``os.replace`` 底层是 ``MoveFileEx(MOVEFILE_REPLACE_EXISTING)``。
    当 Windows Defender 实时扫描、索引服务或上一写入句柄延迟释放持锁时，
    会间歇性返回 ``ERROR_ACCESS_DENIED (WinError 5)``，但目标文件其实可写——
    稍等片刻重试即可成功。前 N 次成功、第 N+1 次失败是其典型特征。

    原子性：每次 ``os.replace`` 尝试本身都是原子 rename；重试期间目标文件保持
    上一次的内容不变（rename 尚未成功），因此重试不破坏原子写语义。仅对
    ``PermissionError`` 重试（真权限问题重试耗尽后仍抛出原异常）；其它
    ``OSError``（如目标盘满、跨盘非原子等）不重试，原样上抛。

    Args:
        tmp_path: 临时文件路径（同目录，同盘）。
        target: 目标文件路径。
        max_retries: 最大重试次数（含首次）。
        base_delay: 首次退避秒数，指数退避（base_delay * 2**i）。
    """
    last_err: PermissionError | None = None
    for attempt in range(max_retries):
        try:
            os.replace(tmp_path, target)
            return
        except PermissionError as err:
            # WinError 5 间歇性拒绝访问：短退避后重试。
            last_err = err
            if attempt < max_retries - 1:
                time.sleep(base_delay * (2 ** attempt))
    assert last_err is not None  # 循环至少跑一次，必然赋值
    raise last_err


def atomic_write_text(
    path: PathLike,
    text: str,
    *,
    encoding: str = "utf-8",
) -> None:
    """原子写入文本到 ``path``（覆盖语义）。

    Args:
        path: 目标文件路径；父目录不存在会自动创建。
        text: 待写入的文本内容。
        encoding: 文本编码；默认 UTF-8。

    Raises:
        OSError: 写入 / fsync / rename 失败（目标文件保持不变）。
        TypeError: ``text`` 不是 ``str``（bytes 请用 :func:`atomic_write_bytes`）。

    Example:
        >>> atomic_write_text("foo/bar.md", "# Hello\\n")
    """
    if not isinstance(text, str):
        raise TypeError(f"text must be str, got {type(text).__name__}")

    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)

    # 同目录 mkstemp 保证 os.replace 原子（同盘）。
    fd, tmp_str = tempfile.mkstemp(
        dir=str(target.parent),
        prefix=f".{target.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_str)
    try:
        # newline='' 防止 Windows 把 \n 改成 \r\n，避免破坏 MD / YAML / JSON 的换行语义。
        with os.fdopen(fd, "w", encoding=encoding, newline="") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        _replace_with_retry(tmp_path, target)
    except BaseException:
        # 任何异常：删临时文件，再抛。
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise


def atomic_write_bytes(path: PathLike, data: bytes) -> None:
    """原子写入二进制到 ``path``（同目录 fsync + os.replace）。

    Args:
        path: 目标文件路径；父目录不存在会自动创建。
        data: 待写入的 bytes 内容。
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)

    fd, tmp_str = tempfile.mkstemp(
        dir=str(target.parent),
        prefix=f".{target.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_str)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        _replace_with_retry(tmp_path, target)
    except BaseException:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise


def atomic_write_json(
    path: PathLike,
    obj,
    *,
    indent: int | None = 2,
    ensure_ascii: bool = False,
    encoding: str = "utf-8",
) -> None:
    """原子写入 JSON（``json.dumps`` + :func:`atomic_write_text`）。

    Args:
        path: 目标 .json 路径。
        obj: 可被 ``json.dumps`` 序列化的对象。
        indent: ``json.dumps`` indent 参数；``None`` 表示最紧凑。
        ensure_ascii: ``json.dumps`` ensure_ascii 参数；默认 False 以保留中文。
        encoding: 文件编码。
    """
    import json
    text = json.dumps(obj, ensure_ascii=ensure_ascii, indent=indent)
    atomic_write_text(path, text, encoding=encoding)
