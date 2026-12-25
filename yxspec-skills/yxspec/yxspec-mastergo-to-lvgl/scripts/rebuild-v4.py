#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — rebuild/v4（UIUE 元素表 v4 重建 + 屏去重）

主 agent 在 build-doc 步调用（非全局 Hook）：

    python3 run.py stage-tree --src-ui <uiue-parse 的 ui 树> --dst-ui <ui-v4 作业树> [--force] [--json]
    python3 run.py screens --ui-dir <作业树 ui-v4> [--same-max 0.0 --near-max 1.0 --variant-max 15.0 --json]
    python3 run.py bulk-v4 --ui-root <parsed_ui_ue 根> --page <ui-v4 屏目录> [...] [--no-locate] [--json]
    python3 run.py one     --ui-dir <ui-v4 树> --screen <屏名> --config <cfg.json> --json
    python3 run.py unpremultiply --fg <P.png> --bg <B.png> --out <out.png> --json

rc=0 成功；rc=1 有屏失败（逐屏原因见 stdout）；rc=2 输入不可读 / 参数不足。
算法权威 = 同 cell `scripts/ops/`（bulk_v4.py / v4_lib.py / unpremultiply_crop.py 源搬运 + screen_dedup.py 由
源 §8.12 内联片段机械化）；本壳只做「参数装配 + 环境变量注入 + rc 语义 + 协议 JSON」。

写-写解耦：`project/inputs/parsed_ui_ue/ui` 是 **uiue-parse 的独占产物**，本命令只读（`stage-tree --src-ui`）；
本命令的一切写入落 **`project/inputs/parsed_ui_ue/ui-v4`**（io.outputs.rebuilt_pages）——`screens/bulk-v4/one`
与 UI md / state-visibility 都作用在作业树 ui-v4 上，源树永不被回写。

魔法值剥离：v4_lib 需要的 MG_PARSE_UI_DIR 由 `--ui-dir` 显式注入（源以 env 提供、无默认，缺失即 SystemExit
——不再是「必须先 export」的隐形前置）；bulk_v4 的 SEARCH/STEP/TOL/GAIN_MAX/MIN_BLOB/LUM_BG 全部可由
config 经命令行覆盖（源为模块常量）。

外部依赖：Python3 + numpy + Pillow（源脚本依赖，见 strategy.md）。
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import os
import runpy
import shutil
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_OPS = _HERE / "ops"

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


def _load_module(path: Path, alias: str):
    spec = importlib.util.spec_from_file_location(alias, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"无法加载 ops 模块: {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[alias] = mod
    spec.loader.exec_module(mod)
    return mod


def _run_script(script: Path, argv: list[str]) -> tuple[int, str]:
    """in-process 执行 ops CLI（runpy，不引管道），返回 (rc, 捕获的 stdout)。"""
    buf = io.StringIO()
    rc = EXIT_OK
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


def op_stage_tree(a) -> int:
    """作业树就位：把 uiue-parse 的只读源树复制成 ui-v4 作业树（默认不覆盖已存在文件，保上一轮 v4 成果）。"""
    src, dst = Path(a.src_ui), Path(a.dst_ui)
    if not src.is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"src_ui_not_found: {src}",
               "note": "src-ui = uiue-parse 独占产出的 ui 树（只读源）；先跑上游 uiue-parse"})
        return EXIT_INPUT
    dst.mkdir(parents=True, exist_ok=True)
    copied = skipped = 0
    try:
        for f in sorted(src.rglob("*")):
            if not f.is_file():
                continue
            rel = f.relative_to(src)
            t = dst / rel
            if t.exists() and not a.force:
                skipped += 1
                continue
            t.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, t)
            copied += 1
    except OSError as e:
        _emit({"ok": False, "rc": EXIT_FAIL, "error": f"copy_failed: {e}",
               "copied": copied, "skipped": skipped})
        return EXIT_FAIL
    _emit({"ok": True, "rc": EXIT_OK, "op": "stage-tree",
           "src_ui": str(src), "dst_ui": str(dst), "copied": copied, "skipped": skipped,
           "force": bool(a.force),
           "note": "作业树就位；源树（uiue-parse 产物）只读，本命令的写入一律落 dst_ui（ui-v4）"})
    return EXIT_OK


def op_screens(a) -> int:
    ui = Path(a.ui_dir)
    if not ui.is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"ui_dir_not_found: {ui}"})
        return EXIT_INPUT
    argv = ["--ui-dir", str(ui),
            "--same-max", str(a.same_max), "--near-max", str(a.near_max),
            "--variant-max", str(a.variant_max)]
    if a.only:
        argv += ["--only", a.only]
    if a.exclude:
        argv += ["--exclude", a.exclude]
    rc, out = _run_script(_OPS / "screen_dedup.py", argv)
    summary = _last_json_line(out)
    if not a.json and out.strip():
        print(out.rstrip())
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "screens",
           "scanned": summary.get("scanned"), "bucket_counts": summary.get("bucket_counts"),
           "groups": summary.get("groups", [])})
    return rc


def op_bulk_v4(a) -> int:
    pages = [p for p in (a.page or []) if p]
    if not pages:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page（至少一个屏目录）"})
        return EXIT_INPUT
    missing = [p for p in pages if not (Path(p) / "manifest.json").is_file()]
    if missing:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"屏目录缺 manifest.json: {missing}"})
        return EXIT_INPUT
    argv: list[str] = []
    for p in pages:
        argv += ["--page", p]
    if a.no_locate:
        argv.append("--no-locate")
    for flag, val in (("--limit", a.limit), ("--search-px", a.search_px), ("--step-px", a.step_px),
                      ("--tol-px", a.tol_px), ("--gain-max", a.gain_max),
                      ("--min-blob", a.min_blob), ("--lum-bg", a.lum_bg)):
        if val is not None:
            argv += [flag, str(val)]
    rc, out = _run_script(_OPS / "bulk_v4.py", argv)
    summary = _last_json_line(out)
    if not a.json and out.strip():
        print(out.rstrip())
    elif a.json and rc != EXIT_OK and out.strip():
        sys.stderr.write(out)
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "bulk-v4",
           "total": summary.get("total"), "converted": summary.get("ok"),
           "failed": summary.get("failed"), "skipped": summary.get("skipped"),
           "results": summary.get("results", [])})
    return rc


def op_one(a) -> int:
    ui = Path(a.ui_dir)
    if not ui.is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"ui_dir_not_found: {ui}"})
        return EXIT_INPUT
    cfg_p = Path(a.config)
    if not cfg_p.is_file():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"config_not_found: {cfg_p}"})
        return EXIT_INPUT
    try:
        cfg = json.loads(cfg_p.read_text(encoding="utf-8-sig"))   # 容忍 BOM（手工编辑的配置常带）
    except (OSError, json.JSONDecodeError) as e:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"config_unreadable: {e}"})
        return EXIT_INPUT
    os.environ["MG_PARSE_UI_DIR"] = str(ui)     # v4_lib 的 env 前置 → 由 config 显式注入
    buf = io.StringIO()
    rc = EXIT_OK
    try:
        v4 = _load_module(_OPS / "v4_lib.py", "_mg_v4_lib")
        with contextlib.redirect_stdout(buf):
            v4.build(a.screen, cfg or {})
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (EXIT_OK if code is None else 1)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001
        rc = EXIT_FAIL
        buf.write(f"[ERR] v4_lib.build 异常: {type(e).__name__}: {e}\n")
    out = buf.getvalue()
    if not a.json and out.strip():
        print(out.rstrip())
    elif rc != EXIT_OK and out.strip():
        sys.stderr.write(out)
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "one", "screen": a.screen,
           "ui_dir": str(ui), "config": str(cfg_p), "log": out.strip().splitlines()[-1:]})
    return rc


def op_unpremultiply(a) -> int:
    for p in (a.fg, a.bg):
        if not Path(p).is_file():
            _emit({"ok": False, "rc": EXIT_INPUT, "error": f"input_not_found: {p}"})
            return EXIT_INPUT
    try:
        import numpy as np
        from PIL import Image
        mod = _load_module(_OPS / "unpremultiply_crop.py", "_mg_unpremul")
        P = np.asarray(Image.open(a.fg).convert("RGB")).astype(np.float32)
        B = np.asarray(Image.open(a.bg).convert("RGB")).astype(np.float32)
        if P.shape != B.shape:
            _emit({"ok": False, "rc": EXIT_INPUT,
                   "error": f"尺寸不一致: fg={P.shape[1]}x{P.shape[0]} bg={B.shape[1]}x{B.shape[0]}"})
            return EXIT_INPUT
        rgba = mod.unpremultiply(P, B)
        err = mod.check_roundtrip(P, B, rgba, name=a.fg)
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        rgba.save(a.out)
        _emit({"ok": True, "rc": EXIT_OK, "op": "unpremultiply", "out": a.out,
               "roundtrip_mean_err": err,
               "note": "压平层裁切：本层墨迹 + 反预乘 alpha；roundtrip 均值误差越小越好（量化误差）"})
        return EXIT_OK
    except Exception as e:  # noqa: BLE001
        _emit({"ok": False, "rc": EXIT_FAIL, "error": f"{type(e).__name__}: {e}"})
        return EXIT_FAIL


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)

    st = sub.add_parser("stage-tree", help="作业树就位：ui（uiue-parse 只读源）→ ui-v4（本命令产物树）")
    st.add_argument("--src-ui", required=True, help="只读源树 project/inputs/parsed_ui_ue/ui")
    st.add_argument("--dst-ui", required=True, help="作业树 project/inputs/parsed_ui_ue/ui-v4")
    st.add_argument("--force", action="store_true", help="已存在文件也覆盖（默认不覆盖，保上一轮 v4 成果）")
    st.add_argument("--json", action="store_true")
    st.set_defaults(func=op_stage_tree)

    s = sub.add_parser("screens", help="屏去重（批量作业前置；像素比对不按文件名/md5）")
    s.add_argument("--ui-dir", required=True, help="作业树 project/inputs/parsed_ui_ue/ui-v4")
    s.add_argument("--same-max", type=float, default=0.0, help="A 档上界（默认 0.0=像素全等）")
    s.add_argument("--near-max", type=float, default=1.0, help="B 档上界（默认 1.0）")
    s.add_argument("--variant-max", type=float, default=15.0, help="C 档上界（默认 15.0）")
    s.add_argument("--only", default="", help="只扫这些域（逗号分隔）")
    s.add_argument("--exclude", default="", help="排除这些域（逗号分隔）")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=op_screens)

    b = sub.add_parser("bulk-v4", help="批量转化生产线（零逐屏配置，七步）")
    b.add_argument("--ui-root", default="", help="parsed_ui_ue 库根（仅作留痕/校验，转化逐屏目录驱动）")
    b.add_argument("--page", action="append", default=[], help="屏目录（可重复；传 **ui-v4 作业树**里的屏目录）")
    b.add_argument("--no-locate", action="store_true", help="跳过坐标自动校正（快）")
    b.add_argument("--limit", type=int, default=None)
    b.add_argument("--search-px", type=int, default=None, help="模板匹配搜索半径（源默认 48）")
    b.add_argument("--step-px", type=int, default=None, help="粗到细步长（源默认 4）")
    b.add_argument("--tol-px", type=int, default=None, help="坐标改动容差 px（源默认 8）")
    b.add_argument("--gain-max", type=float, default=None, help="采纳匹配的 RMSE 上界（源默认 5.0）")
    b.add_argument("--min-blob", type=int, default=None, help="覆盖缺口最小连通域面积（源默认 60）")
    b.add_argument("--lum-bg", type=int, default=None, help="背景亮度阈值（源默认 45）")
    b.add_argument("--json", action="store_true")
    b.set_defaults(func=op_bulk_v4)

    o = sub.add_parser("one", help="单屏配置驱动重建（drop_z/fix_z/add/rename_z/rename_name）")
    o.add_argument("--ui-dir", required=True, help="ui-v4 作业树/<域>（v4_lib 的 MG_PARSE_UI_DIR）")
    o.add_argument("--screen", required=True, help="屏名（ui/<域>/<屏> 的 <屏>）")
    o.add_argument("--config", required=True, help="逐屏配置 JSON（{drop_z,fix_z,add,rename_z,rename_name}）")
    o.add_argument("--json", action="store_true")
    o.set_defaults(func=op_one)

    u = sub.add_parser("unpremultiply", help="压平层裁切：本层墨迹 + 反预乘 alpha")
    u.add_argument("--fg", required=True, help="含 UI 元素的压平图 P")
    u.add_argument("--bg", required=True, help="同尺寸已知背景 B（场景层）")
    u.add_argument("--out", required=True, help="输出 RGBA PNG")
    u.add_argument("--json", action="store_true")
    u.set_defaults(func=op_unpremultiply)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
