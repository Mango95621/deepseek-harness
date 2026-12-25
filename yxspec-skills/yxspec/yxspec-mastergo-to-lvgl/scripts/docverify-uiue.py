#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — docverify/uiue（文档健康检查 + 拼装预检）

主 agent 在 doc-audit 步调用（非全局 Hook）：

    python3 run.py verify --page <屏目录> [--page <屏目录> ...] --ui-root <ui 树> \
        --expect 效果图 --mode all --font "" --out "" --index <audit-report.json> --json

rc=0 全部目标屏跑完（**不代表通过**：本策略只报数不判负，通过与否由 doc-gate 步裁决）；
rc=1 存在跑失败的屏；rc=2 输入不可读（屏目录缺 manifest.json / --ui-root 不存在）。

算法权威 = 同 cell `scripts/ops/uiue_verify.py`（源搬运，含两处迁移修正：越界判据改读 manifest.canvas、
报告 stats 分区与排除区口径）。本壳只做「逐屏驱动 + 汇总索引 + rc 语义」。

产物：`--index` 指定的汇总 JSON（逐屏 rc + mean + stats + 输出摘要），供 doc-gate 步与台账消费。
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
_OPS_SCRIPT = _OPS / "uiue_verify.py"
EXIT_OK, EXIT_FAIL, EXIT_INPUT = 0, 1, 2


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _verify_one(page: Path, args) -> dict:
    argv = [str(page)]
    if args.ui_root:
        argv += ["--ui-root", args.ui_root]
    argv += ["--expect", args.expect, "--mode", args.mode]
    if args.font:
        argv += ["--font", args.font]
    if args.out:
        argv += ["--out", args.out]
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
        buf.write(f"\n[ERR] uiue_verify 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old

    out = buf.getvalue()
    vdir = Path(args.out) if args.out else (page / "_verify")
    rec: dict = {"page": str(page), "rc": rc, "verify_dir": str(vdir)}
    blocks_p = vdir / "blocks.json"
    if blocks_p.is_file():
        try:
            b = json.loads(blocks_p.read_text(encoding="utf-8"))
            rec["mean"] = b.get("mean")
            rec["stats"] = b.get("stats")
            rec["blocks_top"] = (b.get("blocks") or [])[:5]
        except (OSError, json.JSONDecodeError):
            rec["blocks_error"] = "blocks.json 不可解析"
    rec["stdout_tail"] = [ln for ln in out.strip().splitlines() if ln.strip()][-12:]
    return rec


def op_verify(a) -> int:
    pages = [Path(p) for p in (a.page or []) if p]
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page（至少一个屏目录）"})
        return EXIT_INPUT
    if a.ui_root and not Path(a.ui_root).is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"ui_root_not_found: {a.ui_root}"})
        return EXIT_INPUT
    bad = [str(p) for p in pages if not (p / "manifest.json").is_file()]
    if bad:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"page_without_manifest: {bad}"})
        return EXIT_INPUT

    results = []
    for p in pages:
        rec = _verify_one(p, a)
        results.append(rec)
        if not a.json:
            print(f"[{rec['rc']}] {rec['page']}  mean={rec.get('mean')}  "
                  f"struct={((rec.get('stats') or {}).get('mean_struct'))}")

    failed = [r for r in results if r["rc"] != EXIT_OK]
    rc = EXIT_OK if not failed else EXIT_FAIL
    means = [r["mean"] for r in results if isinstance(r.get("mean"), (int, float))]
    structs = [(r.get("stats") or {}).get("mean_struct") for r in results]
    structs = [s for s in structs if isinstance(s, (int, float))]
    index = {
        "schema": "yxspec.mastergo-doc-audit/1",
        "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "mode": a.mode, "expect": a.expect,
        "page_count": len(results), "failed_count": len(failed),
        "mean_all": round(sum(means) / len(means), 4) if means else None,
        "mean_struct_mean": round(sum(structs) / len(structs), 4) if structs else None,
        "pages": results,
        "note": "本报告只做逐项定位与报数，不判负；验收结论唯一源 = doc-gate 步的 gate.json",
    }
    if a.index:
        ip = Path(a.index)
        ip.parent.mkdir(parents=True, exist_ok=True)
        ip.write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "verify",
           "page_count": index["page_count"], "failed_count": index["failed_count"],
           "mean_all": index["mean_all"], "mean_struct_mean": index["mean_struct_mean"],
           "index": a.index or ""})
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)
    v = sub.add_parser("verify", help="健康检查 + 拼装预检（逐屏）")
    v.add_argument("--page", action="append", default=[], help="屏目录（可重复）")
    v.add_argument("--ui-root", default="", help="ui 树根（file 第二种解析基准）")
    v.add_argument("--expect", default="效果图", help="对照基准文件名（不含 .png 或以 .png 结尾均可）")
    v.add_argument("--mode", default="all", choices=["check", "assemble", "diff", "all"])
    v.add_argument("--font", default="", help="text: 元素近似渲染 TTF；空 = 不渲染 text: 元素")
    v.add_argument("--out", default="", help="产物目录；空 = 逐屏 <页面目录>/_verify/")
    v.add_argument("--index", default="", help="汇总 JSON 输出路径")
    v.add_argument("--json", action="store_true")
    v.set_defaults(func=op_verify)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
