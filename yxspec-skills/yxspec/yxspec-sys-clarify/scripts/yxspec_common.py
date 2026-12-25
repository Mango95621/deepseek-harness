# share/scripts/yxspec_common.py
"""yxspec 通用运行时助手（跨 step 共享的机制，宿主无关）。

这些是各 step cell 的 run.py 共用的通用工具：仓库根定位 / 时间戳 / JSON 输出。
从旧 scan_init.py 里抽出来（不再随单命令复制粘贴），供 task 节点与业务 cell 复用。
"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path


def _find_repo_root(start: str | Path | None = None) -> Path:
    """向上定位仓库根（含 project/ 或 .gitmodules）。与脚本放置深度解耦，供路径/配置定位。"""
    cur = Path(start or Path.cwd()).resolve()
    for cand in (cur, *cur.parents):
        if (cand / "project").is_dir() or (cand / ".gitmodules").is_file():
            return cand
    return cur


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def session_id_from(ts: str) -> str:
    return "S" + ts.replace("-", "").replace(":", "").replace(" ", "-")


def duration(t_start: str, t_end: str) -> str:
    from datetime import datetime as _dt
    a = _dt.strptime(t_start, "%Y-%m-%d %H:%M:%S")
    b = _dt.strptime(t_end, "%Y-%m-%d %H:%M:%S")
    s = int((b - a).total_seconds())
    h, m, sec = s // 3600, s % 3600 // 60, s % 60
    out = f"{h}h {m}m {sec}s"
    if out.startswith("0h "):
        out = out[3:]
    if out.startswith("0m "):
        out = out[3:]
    return out or "0s"


def emit(obj: dict, as_json: bool = False, rc: int = 0) -> int:
    if as_json:
        print(json.dumps(obj, ensure_ascii=False, indent=2, default=str))
    else:
        print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc
