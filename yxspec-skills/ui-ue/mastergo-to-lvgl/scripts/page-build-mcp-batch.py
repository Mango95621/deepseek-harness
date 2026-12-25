#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — page-build/mcp-batch（建页计划 + 读回对账）

主 agent 在 build-page 步调用（非全局 Hook）：

    python3 run.py plan   --manifest <manifest.json> --log <asset-import-log.json> \
        --name-prefix "" --max-ops 40 --out <build-plan.json> [--json]
    python3 run.py record --manifest <manifest.json> --calls <mcp-build-calls.json> \
        [--readback <mcp-build-readback.json>] --name-prefix "" --out <page-build-report.json> [--json]

rc=0 通过；rc=1 有 issue（建页数不符 / createdCount 异常 / 读回与 manifest 不一致 / 证据链不完整）；
rc=2 输入不可读。算法权威 = 同 cell `scripts/ops/page_build_record.py`（仅标准库）。
**本 cell 不调用 MCP**——batch_update 的发出由主 agent 的 MCP 客户端完成。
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
_OPS_SCRIPT = _HERE / "ops" / "page_build_record.py"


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
        buf.write(f"[ERR] page_build_record 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old
    out = buf.getvalue()
    if out.strip() and not as_json:
        print(out.rstrip())
    elif rc != 0 and out.strip():
        sys.stderr.write(out)
    return rc


def op_plan(a) -> int:
    if not Path(a.manifest).is_file():
        _emit({"ok": False, "rc": 2, "error": f"manifest_not_found: {a.manifest}"})
        return 2
    argv = ["plan", "--manifest", a.manifest, "--name-prefix", a.name_prefix,
            "--max-ops", str(a.max_ops), "--out", a.out, "--json"]
    if a.log:
        argv += ["--log", a.log]
    rc = _run(argv, a.json)
    return rc


def op_record(a) -> int:
    if not Path(a.manifest).is_file() or not Path(a.calls).is_file():
        _emit({"ok": False, "rc": 2, "error": f"input_not_found: {a.manifest} | {a.calls}"})
        return 2
    argv = ["record", "--manifest", a.manifest, "--calls", a.calls,
            "--name-prefix", a.name_prefix, "--out", a.out, "--json"]
    if a.readback:
        argv += ["--readback", a.readback]
    rc = _run(argv, a.json)
    rep = {}
    if Path(a.out).is_file():
        try:
            rep = json.loads(Path(a.out).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            rep = {}
    _emit({"ok": rc == 0, "rc": rc, "op": "record",
           "planned_count": rep.get("planned_count"), "built_count": rep.get("built_count"),
           "readback_count": rep.get("readback_count"),
           "issue_count": len(rep.get("issues") or []),
           "issues": (rep.get("issues") or [])[:20], "report": a.out})
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    pl = sub.add_parser("plan", help="生成建页计划（z 序定死、按批切分、img_path 取入库台账）")
    pl.add_argument("--manifest", required=True)
    pl.add_argument("--log", default="", help="asset-import-log.json（取 z_to_asset 的 assetName）")
    pl.add_argument("--name-prefix", default="")
    pl.add_argument("--max-ops", type=int, default=40)
    pl.add_argument("--out", required=True)
    pl.add_argument("--json", action="store_true")
    pl.set_defaults(func=op_plan)

    r = sub.add_parser("record", help="建页/读回结果对账 → page-build-report.json")
    r.add_argument("--manifest", required=True)
    r.add_argument("--calls", required=True)
    r.add_argument("--readback", default="")
    r.add_argument("--name-prefix", default="")
    r.add_argument("--out", required=True)
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=op_record)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    rc = args.func(args)
    return 0 if rc is None else int(rc)


if __name__ == "__main__":
    sys.exit(main())
