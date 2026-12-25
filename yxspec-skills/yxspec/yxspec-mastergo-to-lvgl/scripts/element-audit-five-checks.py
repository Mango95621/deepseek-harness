#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — element-audit/five-checks（元素级五类检查）

主 agent 在 doc-audit 步调用（非全局 Hook）：

    python3 run.py visibility --ui-root <ui 树> [--tol-ratio 0.3] [--index J] [--json]
    python3 run.py geometry   --page <屏目录> [--ui-root R] [--radius 40 --tol-pos 3 --min-gain 2 --max-elem-pct 60 --only a,b --composite P] [--index J] [--json]
    python3 run.py locate     --page <屏目录> ... [--search 72 --tol 8] [--index J] [--json]
    python3 run.py redundancy --page <屏目录> ... [--ui-root R --iou 0.4 --diff 15] [--index J] [--json]
    python3 run.py gap        --page <屏目录> ... [--lum-bg 45 --min-blob 60] [--index J] [--json]
    python3 run.py ink        --page <屏目录> --bg <真底图.png> [--threshold 40] [--index J] [--json]

判负分层（源原文口径）：`visibility` / `geometry` = 硬项，发现项 rc=1；
`locate` / `redundancy` / `gap` / `ink` = 提示项，rc 恒 0（发现项进 payload 交人裁决）。
rc=2 输入不可读 / 参数不足。算法权威 = 同 cell `scripts/ops/`（5 源脚本搬运 + ink_diff.py 机械化）。

外部依赖：Python3 + numpy + Pillow。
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
GATING = {"visibility", "geometry"}          # 硬项：发现项 → rc=1；其余为提示项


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


def _pages(a) -> list[str]:
    return [p for p in (getattr(a, "page", None) or []) if p]


def _finish(op: str, rc: int, out: str, a, extra: dict) -> int:
    summary = _last_json_line(out)
    if out.strip() and (not a.json or rc != EXIT_OK):
        (sys.stderr if a.json else sys.stdout).write(out)
    hard = op in GATING
    eff_rc = rc if hard else (EXIT_OK if rc in (EXIT_OK, EXIT_FAIL) else rc)
    index = {
        "schema": "yxspec.mastergo-element-audit/1",
        "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "op": op, "gating": hard, "rc": eff_rc, "ops_rc": rc,
        "ops_summary": summary, **extra,
        "note": ("硬项：发现项即 rc=1，是回修清单不是步骤失败" if hard
                 else "提示项：rc 恒 0，发现项交人裁决"),
    }
    if getattr(a, "index", ""):
        ip = Path(a.index)
        ip.parent.mkdir(parents=True, exist_ok=True)
        ip.write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    _emit({"ok": eff_rc == EXIT_OK, "rc": eff_rc, "op": op, "gating": hard,
           "ops_rc": rc, "index": getattr(a, "index", ""), **extra})
    return eff_rc


def op_visibility(a) -> int:
    if not Path(a.ui_root).is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"ui_root_not_found: {a.ui_root}"})
        return EXIT_INPUT
    argv = [a.ui_root, "--tol-ratio", str(a.tol_ratio)]
    if a.quiet:
        argv.append("--quiet")
    rc, out = _run_script(_OPS / "state_visibility_audit.py", argv)
    return _finish("visibility", rc, out, a, {"ui_root": a.ui_root})


def op_geometry(a) -> int:
    pages = _pages(a)
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page"})
        return EXIT_INPUT
    bad = [p for p in pages if not (Path(p) / "manifest.json").is_file()]
    if bad:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"page_without_manifest: {bad}"})
        return EXIT_INPUT
    worst_rc, blobs = EXIT_OK, []
    for p in pages:
        argv = [p, "--expect", a.expect, "--radius", str(a.radius), "--tol-pos", str(a.tol_pos),
                "--min-gain", str(a.min_gain), "--max-elem-pct", str(a.max_elem_pct)]
        if a.ui_root:
            argv += ["--ui-root", a.ui_root]
        if a.only:
            argv += ["--only", a.only]
        if a.composite:
            argv += ["--composite", a.composite]
        rc, out = _run_script(_OPS / "element_geometry_audit.py", argv)
        blobs.append(out)
        worst_rc = max(worst_rc, rc) if rc != EXIT_INPUT else EXIT_INPUT
    return _finish("geometry", worst_rc, "\n".join(blobs), a, {"page_count": len(pages)})


def op_locate(a) -> int:
    pages = _pages(a)
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page"})
        return EXIT_INPUT
    rc, out = _run_script(_OPS / "element_offset_audit.py",
                          [*pages, "--search", str(a.search), "--tol", str(a.tol)])
    return _finish("locate", rc, out, a, {"page_count": len(pages)})


def op_redundancy(a) -> int:
    pages = _pages(a)
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page"})
        return EXIT_INPUT
    argv = [*pages, "--iou", str(a.iou), "--diff", str(a.diff)]
    if a.ui_root:
        argv += ["--ui-root", a.ui_root]
    rc, out = _run_script(_OPS / "redundancy_audit.py", argv)
    return _finish("redundancy", rc, out, a, {"page_count": len(pages)})


def op_gap(a) -> int:
    pages = _pages(a)
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page"})
        return EXIT_INPUT
    rc, out = _run_script(_OPS / "coverage_gap_audit.py",
                          [*pages, "--lum-bg", str(a.lum_bg), "--min-blob", str(a.min_blob)])
    return _finish("gap", rc, out, a, {"page_count": len(pages)})


def op_ink(a) -> int:
    if not a.bg:
        _emit({"ok": False, "rc": EXIT_INPUT,
               "error": "缺 --bg（真·底图；不能是效果图整屏裁切，否则每个元素 ink 都非 0，判据失效）"})
        return EXIT_INPUT
    if not Path(a.bg).is_file():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"bg_not_found: {a.bg}"})
        return EXIT_INPUT
    argv = ["--page", a.page[0], "--bg", a.bg, "--expect", a.expect,
            "--threshold", str(a.threshold)]
    rc, out = _run_script(_OPS / "ink_diff.py", argv)
    return _finish("ink", rc, out, a, {"bg": a.bg})


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    s = sub.add_parser("visibility", help="状态白名单一致性（按 z 匹配，OK/DRIFT/BROKEN）")
    s.add_argument("--ui-root", required=True)
    s.add_argument("--tol-ratio", type=float, default=0.3)
    s.add_argument("--quiet", action="store_true")
    s.add_argument("--index", default="")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=op_visibility)

    g = sub.add_parser("geometry", help="逐元素坐标（效果图真值模板匹配 + alpha 合成 + 置信度门控）")
    g.add_argument("--page", action="append", default=[])
    g.add_argument("--ui-root", default="")
    g.add_argument("--expect", default="效果图")
    g.add_argument("--radius", type=int, default=40)
    g.add_argument("--tol-pos", type=float, default=3.0)
    g.add_argument("--min-gain", type=float, default=2.0)
    g.add_argument("--max-elem-pct", type=float, default=60)
    g.add_argument("--only", default="", help="只查这些元素名（逗号分隔）")
    g.add_argument("--composite", default="", help="拼装图路径（缺省 拼装图.png → _verify/composite.png）")
    g.add_argument("--index", default="")
    g.add_argument("--json", action="store_true")
    g.set_defaults(func=op_geometry)

    l = sub.add_parser("locate", help="逐元素 FFT 定位一致性（与 geometry 互补的第二口径）")
    l.add_argument("--page", action="append", default=[])
    l.add_argument("--search", type=int, default=72)
    l.add_argument("--tol", type=int, default=8)
    l.add_argument("--index", default="")
    l.add_argument("--json", action="store_true")
    l.set_defaults(func=op_locate)

    r = sub.add_parser("redundancy", help="元素表冗余粗筛（IoU；仅提示，最终由人判定）")
    r.add_argument("--page", action="append", default=[])
    r.add_argument("--ui-root", default="")
    r.add_argument("--iou", type=float, default=0.4)
    r.add_argument("--diff", type=float, default=15.0)
    r.add_argument("--index", default="")
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=op_redundancy)

    p2 = sub.add_parser("gap", help="覆盖缺口（排除真·全屏级元素后的连通域 = 漏元素探测）")
    p2.add_argument("--page", action="append", default=[])
    p2.add_argument("--lum-bg", type=int, default=45)
    p2.add_argument("--min-blob", type=int, default=60)
    p2.add_argument("--index", default="")
    p2.add_argument("--json", action="store_true")
    p2.set_defaults(func=op_gap)

    k = sub.add_parser("ink", help="效果图−底图墨迹差分（判元素是否渲染）")
    k.add_argument("--page", action="append", default=[])
    k.add_argument("--bg", default="", help="真·底图 PNG（必需；不能是效果图整屏裁切）")
    k.add_argument("--expect", default="效果图")
    k.add_argument("--threshold", type=int, default=40)
    k.add_argument("--index", default="")
    k.add_argument("--json", action="store_true")
    k.set_defaults(func=op_ink)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
