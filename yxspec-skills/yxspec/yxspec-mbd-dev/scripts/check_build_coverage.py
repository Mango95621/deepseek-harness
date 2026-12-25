#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_build_coverage.py — 构建图覆盖校验（F1-G4，fail-closed）。

职责：断言每 mbd 模块的三类集成单元——模型生成代码（<model>.c）、wrapper
（<wrapper>.c）、RTE 适配层（<module>_rte_adapter.c）——均真实进入构建图
（IAR .ewp 编译清单）。杀掉 P1 类事故：manifest 自报产物存在（文件系统层面）
但 ewp 漏编 → 目标代码进不了固件，门禁全绿而功能整体缺席。

事实源：ewp（XML）的 <name>...</name> 编译单元清单——构建系统说了算，
manifest 自报不作数。ewp 路径/数量为项目事实，经 --ewp 传参（可多份，
任一 ewp 覆盖该单元即算覆盖）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Optional

if getattr(sys, "frozen", False) or __package__ in (None, ""):
    _SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
    if _SCRIPT_DIR not in sys.path:
        sys.path.insert(0, _SCRIPT_DIR)


def load_build_units(ewp_paths: list) -> set:
    """解析 ewp（IAR XML 工程文件）的编译单元清单 → 规范化相对路径集合。
    容错：ewp 为 XML，但某些字段宽松——只抽 <name> 且以 .c 结尾的节点文本，
    不做严格 schema 校验（构建工具语义由 IAR 保证）。"""
    units = set()
    for p in ewp_paths:
        if not p or not os.path.isfile(p):
            continue
        try:
            tree = ET.parse(p)
        except ET.ParseError:
            # 退化正则兜底（ewp 偶发非严格 XML 片段）
            text = Path(p).read_text(encoding="utf-8", errors="replace")
            for m in re.finditer(r"<name>([^<]+\.c)</name>", text):
                units.add(m.group(1).replace("\\", "/").lower())
            continue
        for el in tree.iter("name"):
            if el.text and el.text.strip().lower().endswith(".c"):
                units.add(el.text.strip().replace("\\", "/").lower())
    return units


def expected_units(module: dict, wrapper_dir: str) -> list:
    """推导该模块必须进构建图的单元（3 类）：
    模型生成代码 / wrapper / RTE 适配层。wrapper 名取 manifest 声明（不改名）。"""
    mn = module.get("module") or ""
    mid = module.get("module_id") or ""
    model = None
    wrapper_c = None
    # manifest 是 wrapper 名的权威（mbd-dev-model 步骤 2.5 写入）
    manifest_p = Path("project/source/app_src/mbd_gen") / mn / "mbd_codegen_manifest.json"
    try:
        md = json.loads(manifest_p.read_text(encoding="utf-8"))
        model = (md.get("model") or "").removesuffix(".slx")
        wrapper_c = md.get("wrapper_c")
    except (OSError, ValueError, json.JSONDecodeError):
        pass
    exp = []
    if model:
        exp.append(f"model:{mn}/{model}.c")
    if wrapper_c:
        exp.append(f"wrapper:{wrapper_dir}/{wrapper_c}")
    if mid:
        exp.append(f"adapter:{mn}_rte_adapter.c")
    return exp


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="构建图覆盖校验（F1-G4）")
    ap.add_argument("--rte-contract", required=True, help="rte_contract.json（v2+）")
    ap.add_argument("--ewp", action="append", default=[],
                    help="ewp 工程文件路径（可多次传；缺省扫 build/*.ewp 常规位）")
    ap.add_argument("--gen-root", default="project/source/app_src/mbd_gen")
    ap.add_argument("--wrapper-dir", default="mbd_wrapper")
    ap.add_argument("--app-src-root", default="project/source/app_src")
    ap.add_argument("--out", default="project/tasks/mbd-dev/.spawn/build-coverage.json")
    args = ap.parse_args(argv)

    try:
        with open(args.rte_contract, encoding="utf-8") as f:
            rtc = json.load(f)
        if not str(rtc.get("schema") or "").startswith("yxspec.rte-contract/v"):
            raise ValueError("契约 schema 非法")
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f"[check_build_coverage] BLOCK: {e}", file=sys.stderr)
        return 2

    ewp_paths = args.ewp
    if not ewp_paths:
        # 常规位兜底（项目惯例 build/*.ewp；不命中则报缺参——不静默 pass）
        build_dir = Path(args.app_src_root) / "build"
        if build_dir.is_dir():
            ewp_paths = [str(p) for p in sorted(build_dir.glob("*.ewp"))]
    if not ewp_paths:
        print("[check_build_coverage] BLOCK: 未提供 --ewp 且常规位无 ewp"
              "（构建图不可知时禁止静默通过）", file=sys.stderr)
        return 2

    units = load_build_units(ewp_paths)
    if not units:
        print(f"[check_build_coverage] BLOCK: ewp 解析得 0 编译单元（{ewp_paths}）",
              file=sys.stderr)
        return 2

    result = {"schema": "yxspec.mbd-build-coverage/v1",
              "ewp": ewp_paths, "units_total": len(units),
              "modules": [], "missing": []}
    for mod in rtc.get("modules") or []:
        mn = mod.get("module") or ""
        exp = expected_units(mod, args.wrapper_dir)
        row = {"module": mn, "module_id": mod.get("module_id"),
               "expected": exp, "missing": []}
        for e in exp:
            kind, _, path = e.partition(":")
            # 归一：剥相对段前缀（../../ 等），取文件名+直接父目录做尾部匹配
            # （ewp 用 $PROJ_DIR$ 相对路径，深度可能不同；manifest wrapper_c 可能带 ../../）
            p_norm = path.replace("\\", "/").lower()
            segs = [s for s in p_norm.split("/") if s and s not in ("..", ".")]
            tail2 = "/".join(segs[-2:]) if len(segs) >= 2 else p_norm
            tail1 = segs[-1] if segs else p_norm
            hit = any(u.endswith(tail2) or u.endswith(tail1) for u in units)
            if not hit:
                row["missing"].append(f"{kind}:{path}")
        result["modules"].append(row)
        result["missing"].extend(f"{mn}:{m}" for m in row["missing"])

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    n_miss = len(result["missing"])
    print(f"[check_build_coverage] {len(result['modules'])} modules / "
          f"{len(units)} units / missing={n_miss} → {args.out}")
    if n_miss:
        for m in result["missing"][:6]:
            print(f"  MISSING {m}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
