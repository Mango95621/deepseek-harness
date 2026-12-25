#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — docgate/hard-gates（UIUE 文档收工门控：单屏 8 项 + 全库体检）

主 agent 在 doc-gate 步调用（非全局 Hook）：

    python3 run.py screen  --page <屏目录> [--page ...] [--ui-root R --expect 效果图 --font "" \
        --out "" --struct-max "" --all-max "" --skip-geometry --index J] [--json]
    python3 run.py library --ui-root <ui 树> --out <独立产物目录> [-j 4] [--skip-geometry] \
        [--only 01,03] [--exclude 00] [--staged] [--timeout 600] [--index J] [--json]

rc=0 无硬门失败（提示项可存在）；rc=1 至少一项硬门失败；rc=2 输入不可读 / 参数不足。
算法权威 = 同 cell `scripts/ops/`（uiue_gate.py / uiue_gate_scan.py 源搬运）；
本壳只做「逐屏驱动 + 汇总索引 + rc 语义」。

--struct-max / --all-max 传空串 = 不覆盖（由 manifest.gate.struct_max/waiver 或源出厂默认裁决）。
**库级体检必须给 --out**（独立于各屏 _verify/，否则污染并发会话工作树）。

外部依赖：Python3 + numpy + Pillow（逐元素坐标子检查另需 scipy 不适用；源脚本仅 numpy/Pillow）。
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
_OPS = _HERE / "ops"
EXIT_OK, EXIT_FAIL, EXIT_INPUT = 0, 1, 2


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _run_script(script: Path, argv: list[str]) -> tuple[int, str]:
    buf, rc = io.StringIO(), EXIT_OK
    old = sys.argv
    sys.argv = [str(script), *argv]
    try:
        with contextlib.redirect_stdout(buf):
            runpy.run_path(str(script), run_name="__main__")
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (EXIT_OK if code is None else 1)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001
        rc = EXIT_FAIL
        buf.write(f"\n[ERR] {script.name} 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old
    return rc, buf.getvalue()


def _read_json(p: Path):
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def _write_index(path: str, payload: dict) -> None:
    if not path:
        return
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")


def op_screen(a) -> int:
    pages = [Path(p) for p in (a.page or []) if p]
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page"})
        return EXIT_INPUT
    bad = [str(p) for p in pages if not (p / "manifest.json").is_file()]
    if bad:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"page_without_manifest: {bad}"})
        return EXIT_INPUT

    results, worst = [], EXIT_OK
    for p in pages:
        argv = [str(p), "--expect", a.expect]
        if a.ui_root:
            argv += ["--ui-root", a.ui_root]
        if a.font:
            argv += ["--font", a.font]
        if a.out:
            argv += ["--out", a.out]
        if a.struct_max != "":
            argv += ["--struct-max", str(a.struct_max)]
        if a.all_max != "":
            argv += ["--all-max", str(a.all_max)]
        if a.skip_geometry:
            argv.append("--skip-geometry")
        gpath = (Path(a.out) if a.out else (p / "_verify")) / "gate.json"
        argv += ["--json", str(gpath)]
        rc, out = _run_script(_OPS / "uiue_gate.py", argv)
        gate = _read_json(gpath)
        hard_fail = []
        if isinstance(gate, dict):
            for item in (gate.get("checks") or gate.get("items") or []):
                if isinstance(item, dict) and item.get("hard") and not item.get("pass", True):
                    hard_fail.append(item.get("id") or item.get("name"))
        rec = {"page": str(p), "rc": rc, "gate_json": str(gpath),
               "verdict": (gate or {}).get("verdict") if isinstance(gate, dict) else None,
               "hard_fail": hard_fail,
               "stdout_tail": [ln for ln in out.strip().splitlines() if ln.strip()][-15:]}
        results.append(rec)
        if not a.json:
            print(f"[{rc}] {p}  verdict={rec['verdict']}  hard_fail={hard_fail}")
        elif rc != EXIT_OK and out.strip():
            sys.stderr.write(out)
        worst = max(worst, rc) if rc != EXIT_INPUT else EXIT_INPUT

    index = {"schema": "yxspec.mastergo-doc-gate/1",
             "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
             "op": "screen", "page_count": len(results),
             "hard_failed_count": sum(1 for r in results if r["rc"] != EXIT_OK),
             "pages": results}
    _write_index(a.index, index)
    _emit({"ok": worst == EXIT_OK, "rc": worst, "op": "screen",
           "page_count": len(results), "hard_failed_count": index["hard_failed_count"],
           "index": a.index})
    return worst


def op_library(a) -> int:
    if not Path(a.ui_root).is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"ui_root_not_found: {a.ui_root}"})
        return EXIT_INPUT
    if not a.out:
        _emit({"ok": False, "rc": EXIT_INPUT,
               "error": "库级体检必须给 --out（独立产物目录；不给会写各屏 _verify/，污染并发会话工作树）"})
        return EXIT_INPUT
    argv = [a.ui_root, "--out", a.out, "-j", str(a.jobs), "--timeout", str(a.timeout)]
    if a.skip_geometry:
        argv.append("--skip-geometry")
    if a.only:
        argv += ["--only", a.only]
    if a.exclude:
        argv += ["--exclude", a.exclude]
    if a.staged:
        argv.append("--staged")
    if a.quiet:
        argv.append("--quiet")
    rc, out = _run_script(_OPS / "uiue_gate_scan.py", argv)
    if not a.json and out.strip():
        print(out.rstrip())
    elif a.json and rc != EXIT_OK and out.strip():
        sys.stderr.write(out)

    odir = Path(a.out)
    rep = _read_json(odir / "体检表.json") or {}
    pages = rep.get("records") or rep.get("pages") or rep.get("results") or []
    passed = rep.get("passed") if isinstance(rep, dict) else None
    if passed is None and isinstance(pages, list) and pages:
        passed = sum(1 for x in pages if isinstance(x, dict)
                     and (x.get("exit") == 0 or x.get("verdict") in ("PASS", "pass")))
    fail_dist = {}
    if isinstance(pages, list):
        for x in pages:
            if not isinstance(x, dict):
                continue
            for c in (x.get("checks") or []):
                if isinstance(c, dict) and c.get("result") == "FAIL":
                    fail_dist[c.get("key") or c.get("name")] = fail_dist.get(
                        c.get("key") or c.get("name"), 0) + 1
    index = {"schema": "yxspec.mastergo-doc-gate/1",
             "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
             "op": "library", "ui_root": a.ui_root, "out_dir": a.out,
             "page_count": len(pages) if isinstance(pages, list) else None,
             "passed": passed,
             "fail_distribution": rep.get("fail_distribution") or fail_dist or None,
             "report_json": str(odir / "体检表.json"), "report_md": str(odir / "体检表.md")}
    _write_index(a.index, index)
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "library",
           "page_count": index["page_count"], "passed": passed,
           "fail_distribution": index["fail_distribution"],
           "report": index["report_md"], "index": a.index})
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    s = sub.add_parser("screen", help="单屏 8 项硬门门控（一个退出码）")
    s.add_argument("--page", action="append", default=[])
    s.add_argument("--ui-root", default="")
    s.add_argument("--expect", default="效果图")
    s.add_argument("--font", default="")
    s.add_argument("--out", default="", help="产物目录；空 = 逐屏 <页面>/_verify/")
    s.add_argument("--struct-max", default="", help="结构区硬线；空 = manifest.gate 或源出厂默认 2.5")
    s.add_argument("--all-max", default="", help="全图硬线；空 = manifest.gate 或源出厂默认 8")
    s.add_argument("--skip-geometry", action="store_true")
    s.add_argument("--index", default="")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=op_screen)

    l = sub.add_parser("library", help="全库体检（体检表.md/.json）")
    l.add_argument("--ui-root", required=True)
    l.add_argument("--out", required=True, help="独立产物目录（**不得**指向各屏 _verify/）")
    l.add_argument("--jobs", type=int, default=4)
    l.add_argument("--skip-geometry", action="store_true")
    l.add_argument("--only", default="")
    l.add_argument("--exclude", default="")
    l.add_argument("--staged", action="store_true", help="只门控 staged 变更涉及的屏")
    l.add_argument("--timeout", type=int, default=600)
    l.add_argument("--quiet", action="store_true")
    l.add_argument("--index", default="")
    l.add_argument("--json", action="store_true")
    l.set_defaults(func=op_library)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
