#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — dedup/library-chain（入库后素材库去重全链）

主 agent 在 asset-refine 步调用（非全局 Hook）：

    python3 run.py index   --assets <工程>/assets --out <索引.json> [--quiet] [--json]
    python3 run.py scan    --assets <工程>/assets [--md-max 2.0 --iou-min 0.85 --ink-min 20] --out <json> [--json]
    python3 run.py cross   --assets <工程>/assets [--md-max 4.0 --iou-min 0.90 --ink-min 8] --out <json> [--json]
    python3 run.py cluster --assets <工程>/assets --plans "<glob>" [--out <json>] [--json]
    python3 run.py usage   --cluster <簇JSON> --plans "<glob>" [--out <json>] [--json]
    python3 run.py plan    --cluster <簇JSON> --plans "<glob>" [--page-id-map <json>] --out <json> [--json]

rc=0 完成；rc=1 有异常件（逐条在 stdout）；rc=2 输入不可读 / 参数不足。
算法权威 = 同 cell `scripts/ops/`（6 个 CLI 源脚本搬运 + asset_metrics.py 公共度量库）。
本壳只做「参数装配 + 报告落盘」，不改其判定。

外部依赖：Python3 + numpy + Pillow。
"""

from __future__ import annotations

import argparse
import contextlib
import glob
import io
import json
import runpy
import sys
from datetime import datetime
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_OPS = _HERE / "ops"
EXIT_OK, EXIT_FAIL, EXIT_INPUT = 0, 1, 2
OPS_MAP = {"index": "asset_index_regen.py", "scan": "asset_dedup_scan.py",
           "cross": "asset_dedup_cross.py", "cluster": "asset_dedup_cluster.py",
           "usage": "asset_dedup_usage.py", "plan": "asset_dedup_plan.py"}


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _run(op: str, argv: list[str], as_json: bool) -> tuple[int, str]:
    script = _OPS / OPS_MAP[op]
    if not script.is_file():
        return EXIT_INPUT, f"缺 ops 脚本: {script}"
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


def _plans(pattern: str) -> list[str]:
    return sorted(glob.glob(pattern)) if pattern else []


def _finish(op: str, rc: int, out: str, a, extra: dict) -> int:
    if out.strip() and (not a.json or rc != EXIT_OK):
        (sys.stderr if a.json else sys.stdout).write(out)
    entry = {
        "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "op": op, "rc": rc, **extra,
    }
    report = {
        "schema": "yxspec.mastergo-asset-refine/1",
        "last_op": op, "last_rc": rc,
        "steps": [entry],
        "note": "去重顺序不可换：改指向 → 全库扫引用复核 → 备份 move → 重出图复核；备份不硬删。"
                "完整判据/阈值/三个坑见 references/asset-dedup.md。",
    }
    if getattr(a, "report", ""):
        p = Path(a.report)
        p.parent.mkdir(parents=True, exist_ok=True)
        # 累积（重跑同一子命令追加新行；保留整条链的执行留痕，不覆盖历史）
        if p.is_file():
            try:
                prev = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(prev, dict) and isinstance(prev.get("steps"), list):
                    report["steps"] = prev["steps"] + [entry]
            except (OSError, json.JSONDecodeError):
                pass
        p.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": op,
           "report": getattr(a, "report", ""), **extra})
    return rc


def _need_assets(a) -> bool:
    return Path(a.assets).is_dir()


def op_index(a) -> int:
    if not _need_assets(a):
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"assets_dir_not_found: {a.assets}"})
        return EXIT_INPUT
    argv = ["--assets", a.assets, "--out", a.out]
    if a.quiet:
        argv.append("--quiet")
    rc, out = _run("index", argv, a.json)
    n = 0
    if Path(a.out).is_file():
        try:
            n = len(json.loads(Path(a.out).read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError):
            n = 0
    return _finish("index", rc, out, a, {"assets": a.assets, "index": a.out, "entry_count": n})


def _dedup_common(a, op: str) -> int:
    if not _need_assets(a):
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"assets_dir_not_found: {a.assets}"})
        return EXIT_INPUT
    argv = ["--assets", a.assets, "--md-max", str(a.md_max),
            "--iou-min", str(a.iou_min), "--ink-min", str(a.ink_min)]
    if a.out:
        argv += ["--json", a.out]
    rc, out = _run(op, argv, a.json)
    return _finish(op, rc, out, a, {"assets": a.assets, "out": a.out})


def op_scan(a) -> int:
    return _dedup_common(a, "scan")


def op_cross(a) -> int:
    return _dedup_common(a, "cross")


def op_cluster(a) -> int:
    if not _need_assets(a):
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"assets_dir_not_found: {a.assets}"})
        return EXIT_INPUT
    plans = _plans(a.plans)
    if not plans:
        _emit({"ok": False, "rc": EXIT_INPUT,
               "error": f"plans_not_found: {a.plans}（引用表必须基于**全量**页面 plan，"
                        f"否则会漏掉别的页对已删素材的引用）"})
        return EXIT_INPUT
    argv = ["--assets", a.assets, "--md-max", str(a.md_max),
            "--iou-min", str(a.iou_min), "--ink-min", str(a.ink_min)]
    for p in plans:
        argv += ["--plans", p]
    if a.out:
        argv += ["--out", a.out]
    rc, out = _run("cluster", argv, a.json)
    return _finish("cluster", rc, out, a, {"assets": a.assets, "plan_count": len(plans), "out": a.out})


def op_usage(a) -> int:
    if not Path(a.cluster).is_file():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"cluster_not_found: {a.cluster}"})
        return EXIT_INPUT
    argv = ["--cluster", a.cluster]
    for p in _plans(a.plans):
        argv += ["--plans", p]
    if a.out:
        argv += ["--json", a.out]
    rc, out = _run("usage", argv, a.json)
    return _finish("usage", rc, out, a, {"cluster": a.cluster, "out": a.out})


def op_plan(a) -> int:
    if not Path(a.cluster).is_file():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"cluster_not_found: {a.cluster}"})
        return EXIT_INPUT
    plans = _plans(a.plans)
    if not plans:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"plans_not_found: {a.plans}"})
        return EXIT_INPUT
    argv = ["--cluster", a.cluster]
    for p in plans:
        argv += ["--plans", p]
    if a.page_id_map:
        argv += ["--page-id-map", a.page_id_map]
    argv += ["--json", a.out]
    rc, out = _run("plan", argv, a.json)
    return _finish("plan", rc, out, a, {"cluster": a.cluster, "plan_count": len(plans),
                                        "plan_out": a.out})


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    def _common(sp, md_max=2.0, iou_min=0.85, ink_min=20, with_assets=True):
        if with_assets:
            sp.add_argument("--assets", required=True, help="素材库目录（Designer <工程>/assets）")
        sp.add_argument("--md-max", type=float, default=md_max,
                        help=f"三通道平均 RGB 均差上限（默认 {md_max}；**是 2 不是 3**）")
        sp.add_argument("--iou-min", type=float, default=iou_min, help=f"alpha IoU 下限（默认 {iou_min}）")
        sp.add_argument("--ink-min", type=int, default=ink_min, help=f"掩码交集下限 px（默认 {ink_min}）")
        sp.add_argument("--out", default="", help="结果 JSON 输出路径")
        sp.add_argument("--report", default="", help="本步汇总报告输出路径")
        sp.add_argument("--json", action="store_true")

    i = sub.add_parser("index", help="重建索引 + 退化件普查（每域开工前必跑）")
    i.add_argument("--assets", required=True)
    i.add_argument("--out", required=True)
    i.add_argument("--quiet", action="store_true")
    i.add_argument("--report", default="")
    i.add_argument("--json", action="store_true")
    i.set_defaults(func=op_index)

    s = sub.add_parser("scan", help="库内查重（逐字节 / 同尺寸视觉同一）")
    _common(s)
    s.set_defaults(func=op_scan)

    c = sub.add_parser("cross", help="跨尺寸候选（⚠ 仅候选，不是判定结论）")
    _common(c, md_max=4.0, iou_min=0.90, ink_min=8)
    c.set_defaults(func=op_cross)

    cl = sub.add_parser("cluster", help="成簇 + 引用表（keep 按引用数自动派生）")
    _common(cl)
    cl.add_argument("--plans", required=True, help="页面 plan 的 glob（必须覆盖全部页面）")
    cl.set_defaults(func=op_cluster)

    u = sub.add_parser("usage", help="全库引用表（每件重复被哪些页引用）")
    u.add_argument("--cluster", required=True)
    u.add_argument("--plans", required=True)
    u.add_argument("--out", default="")
    u.add_argument("--report", default="")
    u.add_argument("--json", action="store_true")
    u.set_defaults(func=op_usage)

    pl = sub.add_parser("plan", help="逐页改指向清单（MCP update_component{img_path} 的输入）")
    pl.add_argument("--cluster", required=True)
    pl.add_argument("--plans", required=True)
    pl.add_argument("--page-id-map", default="", help="页名→pageId 映射 JSON；空 = 不注入")
    pl.add_argument("--out", required=True)
    pl.add_argument("--report", default="")
    pl.add_argument("--json", action="store_true")
    pl.set_defaults(func=op_plan)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    rc = args.func(args)
    return 0 if rc is None else int(rc)


if __name__ == "__main__":
    sys.exit(main())
