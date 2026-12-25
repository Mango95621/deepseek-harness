#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — render-diff/composite（合成差值门控）

主 agent 在 verify-render 步调用（非全局 Hook）：

    python3 run.py composite --src <切图目录> --staging <暂存目录> [--official <png>] \
        --threshold 2.0 --index <verify-render-report.json> [--json]

rc=0 过门（mean_abs_diff ≤ 阈值）；rc=1 差值超线（**不过门不收工**）；rc=2 输入不可读。
算法权威 = 同 cell `scripts/ops/verify_render.py`（源搬运）；本壳只做「参数装配 + rc 语义 + 报告落盘」。
外部依赖：Python3 + Pillow。
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import runpy
import sys
from datetime import datetime
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_OPS_SCRIPT = _HERE / "ops" / "verify_render.py"
EXIT_OK, EXIT_FAIL, EXIT_INPUT = 0, 1, 2


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _last_json_line(text: str) -> dict:
    for line in reversed([ln.strip() for ln in text.splitlines() if ln.strip()]):
        if line.startswith("{") and line.endswith("}"):
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    return obj
            except json.JSONDecodeError:
                continue
    return {}


def op_composite(a) -> int:
    src, staging = Path(a.src), Path(a.staging)
    for p in (src / "manifest.json", staging / "import_list.json"):
        if not p.is_file():
            _emit({"ok": False, "rc": EXIT_INPUT, "error": f"input_not_found: {p}"})
            return EXIT_INPUT
    official = a.official or str(src / "组装渲染.png")
    if not Path(official).is_file():
        _emit({"ok": False, "rc": EXIT_INPUT,
               "error": f"official_not_found: {official}（不要拿效果图顶替——那是自证）"})
        return EXIT_INPUT

    argv = ["--src", str(src), "--staging", str(staging),
            "--official", official, "--threshold", str(a.threshold)]
    buf, rc = io.StringIO(), EXIT_OK
    old = sys.argv
    sys.argv = [str(_OPS_SCRIPT), *argv]
    try:
        with contextlib.redirect_stdout(buf):
            runpy.run_path(str(_OPS_SCRIPT), run_name="__main__")
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (EXIT_OK if code is None else 1)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001
        rc = EXIT_FAIL
        buf.write(f"\n[ERR] verify_render 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old

    out = buf.getvalue()
    summary = _last_json_line(out)
    passed = bool(summary.get("pass"))
    if not passed and rc == EXIT_OK:
        rc = EXIT_FAIL                       # 源脚本只打印 pass 字段、不改 rc；本壳把「不过门」落成 rc=1
    if not a.json and out.strip():
        print(out.rstrip())
    elif rc != EXIT_OK and out.strip():
        sys.stderr.write(out)

    report = {
        "schema": "yxspec.mastergo-verify-render/1",
        "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "cutout_src": str(src), "staging": str(staging), "official": official,
        "threshold": a.threshold, "mean_abs_diff": summary.get("mean_abs_diff"),
        "pass": passed, "composite": summary.get("composite"),
        "note": "切图包口径的硬校验；页面口径的拼装 diff 见 doc-audit 步。"
                "差值超线按序排查：坐标 → 漏层 → z 序 → 底图取错。",
    }
    if a.index:
        p = Path(a.index)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "composite",
           "mean_abs_diff": report["mean_abs_diff"], "pass": passed,
           "threshold": a.threshold, "composite": report["composite"], "index": a.index or ""})
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)
    c = sub.add_parser("composite", help="按 manifest 坐标合成期望图并与官方组装渲染.png 比差值")
    c.add_argument("--src", required=True, help="含 manifest.json 与 组装渲染.png 的切图目录")
    c.add_argument("--staging", required=True, help="暂存目录（import_list.json + 唯一 1x PNG）")
    c.add_argument("--official", default="", help="官方基准图；空 = <src>/组装渲染.png")
    c.add_argument("--threshold", type=float, default=2.0, help="过门线（默认 2.0/255）")
    c.add_argument("--index", default="", help="报告输出路径")
    c.add_argument("--json", action="store_true")
    c.set_defaults(func=op_composite)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    rc = args.func(args)
    return 0 if rc is None else int(rc)


if __name__ == "__main__":
    sys.exit(main())
