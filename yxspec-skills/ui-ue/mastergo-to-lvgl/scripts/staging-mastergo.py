#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — staging/mastergo（切图包解析 + @2x→1x 缩放 + 像素哈希去重）

主 agent 在 stage-assets 步调用（非全局 Hook）：

    python3 run.py stage --src <切图目录> --out <暂存目录> \
        --export-scale-expected 2 --import-list-name import_list.json \
        --name-map "" --resize-script "" --designer-home "" --json

rc=0 → 暂存集与 import_list.json 就绪，放行进入 build-doc；
rc=2 → 切图目录不可读 / manifest.json 缺失或非法；
rc=3 → exportScale ≠ 期望（切图包不是 @2x 导出，1x 坐标口径不成立）；
rc=4 → resize 脚本探测不到（源三探测位全空）或单张缩放失败。

算法权威 = 同 cell `scripts/ops/stage_mastergo_assets.py`（源 scripts/ 同哈希搬运，本壳只做
「参数装配 + exportScale 断言 + rc 语义 + 协议 JSON」，不改其算法）。
路径/开关全部由 strategy.md 经命令行传入（本脚本零业务路径默认值）。

外部依赖：Python3 + Pillow（源脚本依赖，见 strategy.md）。
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import runpy
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_OPS = _HERE / "ops"
_OPS_SCRIPT = _OPS / "stage_mastergo_assets.py"

EXIT_OK = 0
EXIT_INPUT = 2
EXIT_SCALE = 3
EXIT_RESIZE = 4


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


def _assert_export_scale(src: Path, expected: int) -> tuple[int, str]:
    """exportScale 断言（源 §3 步骤 1「确认 exportScale==2」的机械判据）→ (rc, 说明)。"""
    man_p = src / "manifest.json"
    if not man_p.is_file():
        return EXIT_INPUT, f"缺 manifest.json: {man_p}"
    try:
        man = json.loads(man_p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        return EXIT_INPUT, f"manifest.json 不可解析: {e}"
    if not isinstance(man, dict):
        return EXIT_INPUT, "manifest.json 顶层不是对象"
    for key in ("canvas", "elements"):
        if not man.get(key):
            return EXIT_INPUT, f"manifest.json 缺 {key}（坐标权威不成立）"
    got = man.get("exportScale")
    try:
        got_i = int(got)
    except (TypeError, ValueError):
        return EXIT_SCALE, f"exportScale 缺失或非整数: {got!r}（期望 {expected}）"
    if got_i != expected:
        return EXIT_SCALE, (f"exportScale={got_i} ≠ {expected}：切图包不是 @2x 导出，"
                            f"1x 逻辑坐标口径不成立——重新导出或改 --export-scale-expected")
    return EXIT_OK, ""


def run_stage(args) -> int:
    src = Path(args.src)
    if not src.is_dir():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"cutout_src_not_found: {src}"})
        return EXIT_INPUT
    rc, why = _assert_export_scale(src, args.export_scale_expected)
    if rc != EXIT_OK:
        _emit({"ok": False, "rc": rc, "error": why, "cutout_src": str(src)})
        return rc
    if not _OPS_SCRIPT.is_file():
        _emit({"ok": False, "rc": EXIT_INPUT, "error": f"缺 ops 脚本: {_OPS_SCRIPT}"})
        return EXIT_INPUT

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    argv = ["--src", str(src), "--out", str(out)]
    if args.name_map:
        argv += ["--name-map", args.name_map]
    if args.resize_script:
        argv += ["--resize-script", args.resize_script]
    if args.designer_home:
        os.environ["LVGL_DESIGNER_HOME"] = args.designer_home

    buf = io.StringIO()
    rc = EXIT_OK
    old_argv = sys.argv
    sys.argv = [str(_OPS_SCRIPT), *argv]
    try:
        with contextlib.redirect_stdout(buf):
            runpy.run_path(str(_OPS_SCRIPT), run_name="__main__")
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (EXIT_OK if code is None else 1)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001 —— 源脚本异常统一转 rc=4 并如实上报
        rc = EXIT_RESIZE
        buf.write(f"\n[ERR] 暂存脚本异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old_argv

    captured = buf.getvalue()
    summary = _last_json_line(captured)

    list_p = out / args.import_list_name
    layers: list = []
    if list_p.is_file():
        try:
            layers = json.loads(list_p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            layers = []
    uniq = [l for l in layers if isinstance(l, dict) and not l.get("dup_of")]
    dups = [l for l in layers if isinstance(l, dict) and l.get("dup_of")]
    pngs = [p for p in out.glob("*.png")]
    if rc == EXIT_OK and not list_p.is_file():
        rc = EXIT_RESIZE
        captured += f"\n[ERR] 未产出 {list_p}\n"

    payload = {
        "ok": rc == EXIT_OK,
        "rc": rc,
        "cutout_src": str(src),
        "staging": str(out),
        "import_list": str(list_p),
        "export_scale_expected": args.export_scale_expected,
        "layer_count": len(layers),
        "unique_count": len(uniq),
        "dup_count": len(dups),
        "png_count": len(pngs),
        "ops_summary": summary,
    }
    if rc == EXIT_OK and not args.json:
        print(captured.rstrip())
    elif rc != EXIT_OK and captured.strip():
        sys.stderr.write(captured)
    _emit(payload)
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)
    s = sub.add_parser("stage", help="解析切图包 + 缩放到 1x + 像素哈希去重")
    s.add_argument("--src", required=True, help="含 manifest.json 的切图目录")
    s.add_argument("--out", required=True, help="暂存输出目录（重建）")
    s.add_argument("--export-scale-expected", type=int, default=2,
                   help="manifest.exportScale 期望值（默认 2=@2x）")
    s.add_argument("--import-list-name", default="import_list.json")
    s.add_argument("--name-map", default="", help="可选 {z: 素材名} JSON；空串=不覆盖")
    s.add_argument("--resize-script", default="", help="官方 resize-image.py；空串=自动探测")
    s.add_argument("--designer-home", default="", help="Designer 安装目录；空串=自动探测")
    s.add_argument("--json", action="store_true", help="只吐协议 JSON（机器模式）")
    s.set_defaults(func=run_stage)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
