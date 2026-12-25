
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/helpers/file_lock.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
"""跨平台文件锁 helper（Windows + Linux 兼容）。

设计要点
 ========
* POSIX 平台走 ``fcntl.flock(LOCK_EX | LOCK_NB)``，失败抛 ``BlockingIOError``，调用方决定
  是否重试 / 报错。
* Windows 平台 ``fcntl`` 不可用，回退 ``msvcrt.locking(fd, LK_NBLCK, 1)``。
* 锁文件与目标文件同目录（同盘），与 :func:`helpers.atomic_write.atomic_write_text`
  保持一致；锁释放靠 ``__exit__`` 主动 ``LOCK_UN`` + ``close``。
* 推荐用法：上下文管理器，包装 read-modify-write 整个周期。

兼容性
 =======
* Python 3.10+。
* Windows 10/11 + Ubuntu 20.04/22.04 实测。
"""
from __future__ import annotations

import os
import sys
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Union

PathLike = Union[str, os.PathLike]


@contextmanager
def file_lock(path: PathLike, *, blocking: bool = True) -> Iterator[None]:
    """对 ``path`` 关联的 .lock 旁置文件加排他锁。

    Args:
        path: 目标文件路径；锁路径 = ``path`` + ``.lock``，与目标同目录。
        blocking: True 时阻塞等待；False 时立即失败抛 ``BlockingIOError``。

    Raises:
        BlockingIOError: 非阻塞模式下锁被占用。
        OSError: 锁文件创建 / 锁操作失败。

    Example:
        >>> with file_lock("project/tasks/coding-plan/coding-plan-index.md"):
        ...     # 独占 read-modify-write
    """
    target = Path(path)
    lock_path = target.parent / f".{target.name}.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)

    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o644)
    try:
        if sys.platform == "win32":
            import msvcrt  # type: ignore
            mode = msvcrt.LK_NBLCK if not blocking else msvcrt.LK_LOCK
            try:
                msvcrt.locking(fd, mode, 1)
            except OSError as e:
                if not blocking:
                    raise BlockingIOError(
                        f"file_lock: {lock_path} is locked by another process"
                    ) from e
                raise
        else:
            import fcntl  # type: ignore
            flag = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
            try:
                fcntl.flock(fd, flag)
            except OSError as e:
                if e.errno in (os.errno.EWOULDBLOCK, os.errno.EAGAIN):
                    raise BlockingIOError(
                        f"file_lock: {lock_path} is locked by another process"
                    ) from e
                raise
        yield
    finally:
        try:
            if sys.platform == "win32":
                import msvcrt  # type: ignore
                try:
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
            else:
                import fcntl  # type: ignore
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    pass
        finally:
            try:
                os.close(fd)
            finally:
                try:
                    os.unlink(lock_path)
                except FileNotFoundError:
                    pass
                except OSError:
                    pass
