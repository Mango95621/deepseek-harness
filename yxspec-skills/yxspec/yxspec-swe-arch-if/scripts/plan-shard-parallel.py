#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan/shard-parallel run.py —— if-plan 步前置门禁（仅 stdlib）。

收编旧 .claude/scripts/gate_arch_if.py 的 --gate if-plan 判定（sw-arch-if-contract 存在 +
freeze.confirmed is True），并叠加 SWE.3 契约语义断言（同 swe-arch/04-contract 收编的
if_contract_assert 语义：modules 非空 + cross_module_contract 存在——本步是契约入参断言；
断言脚本原件单源在 swe-arch contract 步 scripts/ops/，本步不重复持有副本，只做同语义判定）。

  rc=0 前置齐备（--json 吐契约摘要：模块数 / evolve+new 数 / 冻结状态）
  rc=1 契约语义断言失败（freeze 未确认 / modules 空 / cross_module_contract 缺失）
  rc=2 前置产物缺失或损坏（停步，先执行 swe-arch）

零 DEFAULT 路径参数（required=True）；UTF-8 输出；魔法值无（判定阈值即布尔语义）。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _load_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def _emit(payload: dict, as_json: bool) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    if as_json:
        print(json.dumps(payload, ensure_ascii=False))
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="if-plan-gate", description=__doc__)
    ap.add_argument("--contract", required=True,
                    help="sw-arch-if-contract.json（= <cell.config.if_contract>）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    p = Path(args.contract)
    if not p.is_file():
        print(f"[if-plan] BLOCK：前置产物缺失 {p.as_posix()}（先执行 swe-arch SWE.2 生成契约）", file=sys.stderr)
        return 2
    try:
        d = _load_json(p)
    except (ValueError, OSError) as e:
        print(f"[if-plan] BLOCK：契约文件解析失败 {e}", file=sys.stderr)
        return 2

    # ① 旧 gate_arch_if --gate if-plan 判定：freeze.confirmed is True（架构未定版禁止提取接口）
    if (d.get("freeze") or {}).get("confirmed") is not True:
        print("[if-plan] BLOCK：sw-arch-if-contract.json freeze.confirmed != True"
              "（架构未定版禁止提取接口；先完成 swe-arch freeze/contract 双冻结）", file=sys.stderr)
        return 1

    # ② if_contract_assert 同语义断言（原件单源在 swe-arch/04-contract scripts/ops，此处只判不复制）
    modules = d.get("modules") or []
    errs = []
    if not modules:
        errs.append("modules 为空")
    if not d.get("cross_module_contract"):
        errs.append("cross_module_contract 缺失")
    if errs:
        print(f"[if-plan] BLOCK：契约语义断言失败 {'; '.join(errs)}", file=sys.stderr)
        return 1

    en = [m for m in modules if m.get("module_action") in ("evolve", "new")]
    return _emit({
        "ok": True,
        "mode": "entry",
        "module_total": len(modules),
        "evolve_new": len(en),
        "retain": len(modules) - len(en),
        "freeze_confirmed": True,
    }, args.json)


if __name__ == "__main__":
    sys.exit(main())
