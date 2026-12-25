#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — mapping/table-gen（《资源命名对照表.md》给 UE + 上游交接件）

主 agent 在 mapping-table 步调用（非全局 Hook）：

    python3 run.py table --src <切图目录> --staging <暂存目录> --page <页面名> --out <对照表.md> \
        [--desc-map <json>] [--text-like "<逗号分隔>"] [--product-config project/product/product.yaml] \
        --report <本步报告.json> [--json]

    python3 run.py handoff --page <页面名> --mapping-table <对照表.md> \
        --ui-dir project/inputs/parsed_ui_ue/ui-v4 --cutout-src <切图目录> \
        --pages-dir project/specs/ui-lvgl/pages \
        [--v4-manifest <该页 manifest.json>] [--mapping-v1-name ui-ue-mapping-v1.md] \
        [--dynamic-name dynamic-elements.json] --report <交接报告.json> [--json]

`table` rc=0 表已落盘；rc=1 表已落盘但层数不符（manifest.elements 与 import_list 条数不一致）；rc=2 输入不可读。
`handoff` rc=0 两件交接件落盘；rc=1 落盘但对照表行数 ≠ 该页 v4 manifest 元素数（人工裁决）；rc=2 输入不可读。
算法权威 = 同 cell `scripts/ops/gen_mapping_table.py`（源搬运；已剥离产品专名的 DEFAULT_TEXT_LIKE）
+ `scripts/ops/gen_ui_lvgl_handoff.py`（**新增**：下游 `ui-lvgl` 硬门⑤⑥ 的 v1 对照表 + 动态元素登记，
源 mastergo-to-lvgl 无此两件 —— 契约缺口补齐，来源/字段口径见该脚本 docstring 与 strategy.md）。

**文本类素材名清单**随产品走：优先 `--text-like` 显式值；否则从 `--product-config` 的数据节
`mastergo_text_like`（列表）直读；都没有则不标注（不阻塞本步）。这两条都不落产品专名进 cell。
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
_OPS_SCRIPT = _HERE / "ops" / "gen_mapping_table.py"
_HANDOFF_SCRIPT = _HERE / "ops" / "gen_ui_lvgl_handoff.py"
EXIT_OK, EXIT_FAIL, EXIT_INPUT = 0, 1, 2


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _text_like_from_product(path: str) -> list[str]:
    """读产品配置数据节 mastergo_text_like（列表）；文件/键缺失或 yaml 不可用 → 空列表（不阻塞）。"""
    p = Path(path)
    if not path or not p.is_file():
        return []
    try:
        import yaml
        data = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    except Exception:  # noqa: BLE001
        return []
    val = (data or {}).get("mastergo_text_like")
    if isinstance(val, str):
        return [s.strip() for s in val.split(",") if s.strip()]
    if isinstance(val, list):
        return [str(s) for s in val]
    return []


def op_table(a) -> int:
    src, staging = Path(a.src), Path(a.staging)
    for p in (src / "manifest.json", staging / "import_list.json"):
        if not p.is_file():
            _emit({"ok": False, "rc": EXIT_INPUT, "error": f"input_not_found: {p}"})
            return EXIT_INPUT
    if not a.page:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page（表头页面名；模板不内置产品专名）"})
        return EXIT_INPUT

    text_like = a.text_like.strip()
    if not text_like:
        got = _text_like_from_product(a.product_config)
        text_like = ",".join(got)

    argv = ["--src", str(src), "--staging", str(staging), "--page", a.page, "--out", a.out]
    if a.desc_map:
        argv += ["--desc-map", a.desc_map]
    if text_like:
        argv += ["--text-like", text_like]

    buf, rc = io.StringIO(), EXIT_OK
    old = sys.argv
    sys.argv = [str(_OPS_SCRIPT), *argv]
    try:
        with contextlib.redirect_stdout(buf):
            runpy.run_path(str(_OPS_SCRIPT), run_name="__main__")
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (EXIT_OK if code is None else EXIT_INPUT)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001
        rc = EXIT_FAIL
        buf.write(f"\n[ERR] gen_mapping_table 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old

    out = buf.getvalue()
    try:
        man = json.loads((src / "manifest.json").read_text(encoding="utf-8"))
        layers = json.loads((staging / "import_list.json").read_text(encoding="utf-8"))
        n_man, n_lay = len(man.get("elements", [])), len(layers)
    except (OSError, json.JSONDecodeError):
        n_man, n_lay = -1, -1
    if rc == EXIT_OK and n_man >= 0 and n_man != n_lay:
        rc = EXIT_FAIL
        out += (f"\n[ERR] 层数不符：manifest.elements={n_man} vs import_list={n_lay}"
                f"（暂存与切图包不同批，或去重后未同步）\n")
    if not Path(a.out).is_file() and rc == EXIT_OK:
        rc = EXIT_FAIL
        out += f"\n[ERR] 未产出对照表: {a.out}\n"

    if out.strip() and (not a.json or rc != EXIT_OK):
        (sys.stderr if a.json else sys.stdout).write(out)

    report = {
        "schema": "yxspec.mastergo-mapping-table/1",
        "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "page": a.page, "cutout_src": str(src), "staging": str(staging), "out": a.out,
        "manifest_elements": n_man, "import_list_layers": n_lay,
        "text_like_source": ("--text-like" if a.text_like.strip()
                             else (a.product_config if text_like else "none")),
        "text_like_count": len([s for s in text_like.split(",") if s.strip()]),
        "note": "组件名↔素材名↔坐标尺寸↔语义 全图层表 + 动态数据↔逻辑接口建议；"
                "去重改过 img_path 的层按 asset-dedup-plan.json 回填素材名（组件名不跟着变）。",
    }
    if a.report:
        p = Path(a.report)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "table", "page": a.page,
           "out": a.out, "manifest_elements": n_man, "import_list_layers": n_lay,
           "text_like_count": report["text_like_count"], "report": a.report})
    return rc


def op_handoff(a) -> int:
    """上游交接件：v1 对照表 + 动态元素登记（下游 ui-lvgl 硬门⑤⑥）。"""
    if not a.page:
        _emit({"ok": False, "rc": EXIT_INPUT, "error": "缺 --page（页目录名；模板不内置产品专名）"})
        return EXIT_INPUT
    if not Path(a.mapping_table).is_file():
        _emit({"ok": False, "rc": EXIT_INPUT,
               "error": f"mapping_table_not_found: {a.mapping_table}（先跑本策略 table 子命令）"})
        return EXIT_INPUT

    argv = ["--page", a.page, "--mapping-table", a.mapping_table, "--pages-dir", a.pages_dir]
    for flag, val in (("--ui-dir", a.ui_dir), ("--v4-manifest", a.v4_manifest),
                      ("--cutout-src", a.cutout_src), ("--note-glob", a.note_glob),
                      ("--mapping-v1-name", a.mapping_v1_name), ("--dynamic-name", a.dynamic_name),
                      ("--schema", a.dynamic_schema), ("--report", a.report)):
        if val:
            argv += [flag, val]

    buf, rc = io.StringIO(), EXIT_OK
    old = sys.argv
    sys.argv = [str(_HANDOFF_SCRIPT), *argv]
    try:
        with contextlib.redirect_stdout(buf):
            runpy.run_path(str(_HANDOFF_SCRIPT), run_name="__main__")
    except SystemExit as e:
        code = e.code
        rc = code if isinstance(code, int) else (EXIT_OK if code is None else EXIT_INPUT)
        if not isinstance(code, int) and code:
            buf.write(f"\n[EXIT] {code}\n")   # 非整数退出码（如 SystemExit("消息")）不得静默丢掉原因
    except Exception as e:  # noqa: BLE001
        rc = EXIT_FAIL
        buf.write(f"\n[ERR] gen_ui_lvgl_handoff 异常: {type(e).__name__}: {e}\n")
    finally:
        sys.argv = old

    out = buf.getvalue()
    payload = {}
    for line in out.splitlines():
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                continue
    v1 = Path(a.pages_dir) / a.page / a.mapping_v1_name
    dyn_path = Path(a.pages_dir) / a.page / a.dynamic_name
    for p in (v1, dyn_path):
        if not p.is_file() and rc == EXIT_OK:
            rc = EXIT_FAIL
            out += f"\n[ERR] 未产出交接件: {p}\n"

    if out.strip() and (not a.json or rc != EXIT_OK):
        (sys.stderr if a.json else sys.stdout).write(out)

    _emit({"ok": rc == EXIT_OK, "rc": rc, "op": "handoff", "page": a.page,
           "mapping_v1": str(v1), "dynamic_elements": str(dyn_path),
           "mapping_rows": payload.get("mapping_rows"),
           "dynamic_true": payload.get("dynamic_true"),
           "v4_matched": payload.get("v4_matched"), "v4_unmatched": payload.get("v4_unmatched"),
           "warnings": payload.get("warnings", []), "report": a.report})
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="run")
    sub = p.add_subparsers(dest="op", required=True)
    t = sub.add_parser("table", help="生成《资源命名对照表.md》")
    t.add_argument("--src", required=True, help="含 manifest.json 的切图目录")
    t.add_argument("--staging", required=True, help="暂存目录（import_list.json）")
    t.add_argument("--page", required=True, help="页面名（表头）")
    t.add_argument("--out", required=True, help="对照表 .md 输出路径")
    t.add_argument("--desc-map", default="", help="可选 {素材名: 中文语义} JSON")
    t.add_argument("--text-like", default="", help="逗号分隔文本类素材名；空 = 读产品配置数据节")
    t.add_argument("--product-config", default="", help="产品配置（数据节 mastergo_text_like）")
    t.add_argument("--report", default="", help="本步报告输出路径")
    t.add_argument("--json", action="store_true")
    t.set_defaults(func=op_table)

    h = sub.add_parser("handoff", help="上游交接件：v1 对照表 + 动态元素登记（ui-lvgl 硬门⑤⑥）")
    h.add_argument("--page", required=True, help="页面名（= 下游 pages/<page>/ 目录名）")
    h.add_argument("--mapping-table", required=True, help="《资源命名对照表.md》（行集与命名权威）")
    h.add_argument("--pages-dir", required=True, help="下游 pages 根 project/specs/ui-lvgl/pages")
    h.add_argument("--ui-dir", default="", help="v4 语料树根（语义/动态性佐证来源）")
    h.add_argument("--v4-manifest", default="", help="显式指定该页 v4 manifest.json（消除同名屏歧义）")
    h.add_argument("--cutout-src", default="", help="切图包目录（切图注释所在）")
    h.add_argument("--note-glob", default="00-*_切图注释.md", help="切图注释文件名 glob")
    h.add_argument("--mapping-v1-name", default="ui-ue-mapping-v1.md", help="v1 对照表产物名")
    h.add_argument("--dynamic-name", default="dynamic-elements.json", help="动态元素登记产物名")
    h.add_argument("--dynamic-schema", default="yxspec.ui-dynamic-elements/v1", help="动态登记的 schema 名")
    h.add_argument("--report", default="", help="交接件报告输出路径")
    h.add_argument("--json", action="store_true")
    h.set_defaults(func=op_handoff)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    rc = args.func(args)
    return 0 if rc is None else int(rc)


if __name__ == "__main__":
    sys.exit(main())
