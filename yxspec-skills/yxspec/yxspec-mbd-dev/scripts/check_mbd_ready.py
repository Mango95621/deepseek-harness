#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_mbd_ready.py — build 前 MBD 就绪门 CLI（MBD-SWE 阶段3）。

swe-coding-do-build 在 build_check.py 前的 MBD 前置门（fail-closed）：
  - 无 mbd 模块（.arch_modules.json mode 无 mbd）→ rc=0 no-op（纯 C 轨，零变化）
  - 有 mbd 模块 → ① mbd_gen/<module>/ generated 存在性 ② RTE.h 契约一致性
    任一缺失 → rc=2 + 提示先跑 /yxspec-mbd-dev
用法：
  python3 check_mbd_ready.py --arch-modules <json> [--gen-root] [--rte-contract] [--rte-file] [--json]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Optional

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from mbd_contract import check_mbd_generated, check_rte_contract, mbd_modules_from_arch  # noqa: E402
from mbd_arch import validate_arch_assets  # noqa: E402


def main(argv: Optional[list] = None) -> int:
    from cli_io import cli_emit, ensure_utf8_stdio, print_json

    ensure_utf8_stdio()  # P1-2：Windows 管道（GBK）与 PowerShell（UTF-8）解码错配修复
    ap = argparse.ArgumentParser(description="MBD readiness gate (generated + RTE.h contract, fail-closed)")
    ap.add_argument("--arch-modules", required=True, help=".arch_modules.json path")
    ap.add_argument("--gen-root", default="project/source/app_src/mbd_gen",
                    help="MBD generated code root")
    ap.add_argument("--rte-contract", default="project/tasks/mbd-dev/.spawn/rte_contract.json")
    ap.add_argument("--rte-file", default="project/source/app_src/rte/ASW_RTE.h")
    ap.add_argument("--repo-root", default=".", help="repo root (asset existence resolution base)")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    # R4 §6.1：统一 repo_root 解析（相对 → 相对 CWD 的绝对路径；失败则保留原值由校验报错）
    try:
        args.repo_root = os.path.abspath(args.repo_root)
    except OSError:
        pass

    # fail-closed：arch_modules 缺失/损坏/空/非法mode/缺slices → 抛 ArchError → rc=2
    try:
        mbd = mbd_modules_from_arch(args.arch_modules)
    except Exception as e:
        result = {"ok": False, "mbd_modules": [], "generated_ok": False, "rte_ok": False,
                  "missing": [{"module_id": "?", "item": f"arch_modules 加载失败: {e}"}]}
        if args.json:
            print_json(result)
        else:
            cli_emit(f"[check_mbd_ready] BLOCK arch_modules 加载失败: {e}", stream=sys.stderr)
        return 2

    mbd_ids = [m["module_id"] for m in mbd]

    if not mbd:
        result = {"ok": True, "mbd_modules": [], "generated_ok": True, "rte_ok": True,
                  "missing": [], "note": "无 MBD 模块（纯 C 轨），no-op"}
        if args.json:
            print_json(result)
        else:
            cli_emit("[check_mbd_ready] 无 MBD 模块，跳过（纯 C 轨）")
        return 0

    gen_ok, gen_missing = check_mbd_generated(args.arch_modules, args.gen_root)
    rte_ok, rte_missing = (True, [])
    if os.path.isfile(args.rte_contract):
        rte_ok, rte_missing = check_rte_contract(args.rte_contract, args.rte_file)
    else:
        rte_ok, rte_missing = False, [{"module_id": "?", "item": f"rte_contract.json 缺失：{args.rte_contract}"}]

    # 第四轮 §6.3 + 第五轮 §4.3：统一 validate_arch_assets(profile=build-ready)
    # （build-ready 要求 plan/model/codegen/wrapper/integration 真实存在；
    #  verification 只以 planned 呈现，不提前阻断也不报告 PASS）
    slice_ok, slice_errs = True, []
    try:
        with open(args.arch_modules, encoding="utf-8") as f:
            res = validate_arch_assets(json.load(f), repo_root=args.repo_root,
                                       profile="build-ready")
            slice_errs = res["errors"]
            slice_ok = not slice_errs
    except (OSError, ValueError) as e:
        slice_ok, slice_errs = False, [f"slices 校验异常: {e}"]

    missing = gen_missing + rte_missing
    if not slice_ok:
        missing.extend({"module_id": "?", "item": e} for e in slice_errs)
    ok = gen_ok and rte_ok and slice_ok
    # 第五轮 §8.1：JSON 最小公共字段（schema/ok/rc/repo_root/checked_stages/present/
    # planned/missing/errors）
    try:
        with open(args.arch_modules, encoding="utf-8") as f:
            assets = validate_arch_assets(json.load(f), repo_root=args.repo_root,
                                          profile="build-ready")
    except Exception:  # noqa: BLE001
        assets = {"checked_stages": [], "present": [], "planned": [],
                  "missing": [], "errors": []}
    result = {"schema": "yxspec.check-mbd-ready/v1", "ok": ok, "rc": 0 if ok else 2,
              "repo_root": args.repo_root, "mbd_modules": mbd_ids,
              "generated_ok": gen_ok, "rte_ok": rte_ok, "slices_ok": slice_ok,
              "checked_stages": assets["checked_stages"],
              "present": assets["present"], "planned": assets["planned"],
              "missing_assets": assets["missing"],
              "missing": missing, "errors": slice_errs}
    if args.json:
        # ensure_ascii=True：纯 ASCII JSON，任何管道/GBK 控制台都可 json.loads（P1-2）
        print_json(result)
    else:
        if ok:
            cli_emit(f"[check_mbd_ready] MBD 模块 {mbd_ids} 就绪（generated + RTE.h 一致）")
        else:
            cli_emit(f"[check_mbd_ready] BLOCK MBD 模块未就绪：{missing}", stream=sys.stderr)
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
