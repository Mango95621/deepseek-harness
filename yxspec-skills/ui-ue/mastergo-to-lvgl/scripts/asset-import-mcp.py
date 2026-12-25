#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — asset-import/mcp（Designer 环境预检 + 素材入库对账）

主 agent 在 import-assets 步调用（非全局 Hook）：

    python3 run.py check-env --designer-home "" --bridge-port 39001 --bridge-timeout 2.0 \
        --resize-script "" --snapshot <preflight.json> [--json]
    python3 run.py schema [--json]
    python3 run.py record --calls <mcp-import-calls.json> --import-list <import_list.json> \
        --staging <暂存目录> --out <asset-import-log.json> [--json]
    python3 run.py extract-dir [--designer-home ""] [--windows-user ""] [--json]

rc=0 通过；rc=1 有不合规条目 / 缺 Pillow 或 resize 脚本；rc=2 输入不可读 / 参数不足；
rc=3 bridge 不可达（提示用户启动 Designer，**禁止盲试 MCP**）。

算法权威 = 同 cell `scripts/ops/mcp_import_record.py`（跨平台探针 + 契约 + 对账，仅标准库）。
本壳只做「参数装配 + rc 语义」，不改其判定。**本 cell 不调用 MCP**——MCP 握手由主 agent 的客户端完成。
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import runpy
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_OPS_SCRIPT = _HERE / "ops" / "mcp_import_record.py"


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _run(argv: list[str], as_json: bool) -> int:
    if not _OPS_SCRIPT.is_file():
        _emit({"ok": False, "rc": 2, "error": f"缺 ops 脚本: {_OPS_SCRIPT}"})
        return 2
    buf, rc = io.StringIO(), 0
    old = sys.argv
    sys.argv = [str(_OPS_SCRIPT), *argv]
    try:
        with contextlib.redirect_stdout(buf):
            runpy.run_path(str(_OPS_SCRIPT), run_name="__main__")
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (0 if code is None else 1)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001
        rc = 1
        buf.write(f"[ERR] mcp_import_record 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old
    out = buf.getvalue()
    if out.strip() and not as_json:
        print(out.rstrip())
    elif rc not in (0,) and out.strip():
        sys.stderr.write(out)
    return rc


def op_check_env(a) -> int:
    argv = ["check-env", "--designer-home", a.designer_home,
            "--bridge-port", str(a.bridge_port), "--bridge-timeout", str(a.bridge_timeout),
            "--resize-script", a.resize_script, "--snapshot", a.snapshot, "--json"]
    rc = _run(argv, a.json)
    snap = {}
    p = Path(a.snapshot) if a.snapshot else None
    if p and p.is_file():
        try:
            snap = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            snap = {}
    _emit({"ok": rc == 0, "rc": rc, "op": "check-env",
           "designer_home": snap.get("designer_home"),
           "bridge_listening": snap.get("bridge_listening"),
           "pillow": snap.get("pillow"), "resize_script": snap.get("resize_script"),
           "hints": snap.get("hints", []), "snapshot": a.snapshot})
    return rc


def op_schema(a) -> int:
    return _run(["schema", "--json"], a.json)


def op_record(a) -> int:
    for p in (a.calls, a.import_list):
        if not Path(p).is_file():
            _emit({"ok": False, "rc": 2, "error": f"input_not_found: {p}"})
            return 2
    argv = ["record", "--calls", a.calls, "--import-list", a.import_list,
            "--staging", a.staging, "--out", a.out, "--json"]
    rc = _run(argv, a.json)
    log = {}
    if Path(a.out).is_file():
        try:
            log = json.loads(Path(a.out).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            log = {}
    _emit({"ok": rc == 0, "rc": rc, "op": "record",
           "unique_count": log.get("unique_count"), "recorded_count": log.get("recorded_count"),
           "issue_count": len(log.get("issues") or []), "issues": (log.get("issues") or [])[:20],
           "log": a.out})
    return rc


def op_extract_dir(a) -> int:
    return _run(["extract-dir", "--designer-home", a.designer_home,
                 "--windows-user", a.windows_user, "--json"], a.json)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    c = sub.add_parser("check-env", help="环境/bridge 体检（只探测不代启动）")
    c.add_argument("--designer-home", default="")
    c.add_argument("--bridge-port", type=int, default=39001)
    c.add_argument("--bridge-timeout", type=float, default=2.0)
    c.add_argument("--resize-script", default="")
    c.add_argument("--snapshot", default="", help="预检快照输出路径")
    c.add_argument("--json", action="store_true")
    c.set_defaults(func=op_check_env)

    s = sub.add_parser("schema", help="打印 MCP 工具集与入库契约/错误码")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=op_schema)

    r = sub.add_parser("record", help="MCP 调用结果对账 → asset-import-log.json")
    r.add_argument("--calls", required=True)
    r.add_argument("--import-list", required=True)
    r.add_argument("--staging", default="")
    r.add_argument("--out", required=True)
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=op_record)

    e = sub.add_parser("extract-dir", help="Windows 侧可访问的桥接临时目录")
    e.add_argument("--designer-home", default="")
    e.add_argument("--windows-user", default="")
    e.add_argument("--json", action="store_true")
    e.set_defaults(func=op_extract_dir)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    rc = args.func(args)
    code = 0 if rc is None else int(rc)
    return code


if __name__ == "__main__":
    sys.exit(main())
