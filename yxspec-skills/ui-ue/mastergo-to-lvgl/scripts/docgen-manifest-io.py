#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — docgen/manifest-io（UI md 机读生成 + 页面跳转索引机械重建）

主 agent 在 build-doc 步调用（非全局 Hook）：

    python3 run.py ui-md --page <屏目录> [--out <md>] [--json]
    python3 run.py transition-index --root <parsed_ui_ue 根> [--out-json J --out-md M] \
        [--inherit-from <旧索引>] [--date YYYY-MM-DD] [--exclude-domain 域]... [--check] [--json]

rc=0 成功；rc=1 `--check` 有差异 / 索引写入失败；rc=2 输入不可读或参数不足。
算法权威 = 同 cell `scripts/ops/`（gen_ui_md.py / gen_transition_index.py 源搬运）；
本壳只做「参数装配 + rc 语义 + 协议 JSON」，不改其算法。

外部依赖：Python3（两脚本均仅标准库）。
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


def op_ui_md(a) -> int:
    page = Path(a.page)
    if not (page / "manifest.json").is_file():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"page_without_manifest: {page}"})
        return EXIT_INPUT
    argv = [str(page)]
    if a.out:
        argv += ["--out", a.out]
    rc, out = _run_script(_OPS / "gen_ui_md.py", argv)
    if out.strip() and (not a.json or rc != EXIT_OK):
        (sys.stderr if a.json else sys.stdout).write(out)
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "ui-md", "page": str(page),
           "out": a.out or str(page / "（<screen>.md）")})
    return rc


def op_transition_index(a) -> int:
    root = Path(a.root)
    if not root.is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"root_not_found: {root}"})
        return EXIT_INPUT
    argv = ["--root", str(root)]
    if a.out_json:
        argv += ["--out-json", a.out_json]
    if a.out_md:
        argv += ["--out-md", a.out_md]
    if a.inherit_from:
        argv += ["--inherit-from", a.inherit_from]
    if a.date:
        argv += ["--date", a.date]
    for d in (a.exclude_domain or []):
        argv += ["--exclude-domain", d]
    if a.check:
        argv.append("--check")
    rc, out = _run_script(_OPS / "gen_transition_index.py", argv)
    if out.strip() and (not a.json or rc != EXIT_OK):
        (sys.stderr if a.json else sys.stdout).write(out)
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "transition-index", "root": str(root),
           "check_only": bool(a.check),
           "out_json": a.out_json or str(root / "transition-index.json"),
           "out_md": a.out_md or str(root / "transition-index.md")})
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    u = sub.add_parser("ui-md", help="由 manifest 机读生成 <屏>.md（禁手写）")
    u.add_argument("--page", required=True, help="屏目录（含 manifest.json）")
    u.add_argument("--out", default=None, help="输出 md 路径（缺省 <屏目录>/<manifest.screen>.md）")
    u.add_argument("--json", action="store_true")
    u.set_defaults(func=op_ui_md)

    t = sub.add_parser("transition-index", help="从 ue md §六 四列表机械重建跳转索引")
    t.add_argument("--root", required=True, help="parsed_ui_ue 库根（含 ue/**/*.md）")
    t.add_argument("--out-json", default=None)
    t.add_argument("--out-md", default=None)
    t.add_argument("--inherit-from", default=None, help="续编号来源（上一版索引 JSON）")
    t.add_argument("--date", default=None, help="固定 generated 字段（YYYY-MM-DD），保证幂等")
    t.add_argument("--exclude-domain", action="append", default=[], help="排除域（可重复）")
    t.add_argument("--check", action="store_true", help="只比对不写盘；有差异 rc=1")
    t.add_argument("--json", action="store_true")
    t.set_defaults(func=op_transition_index)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
