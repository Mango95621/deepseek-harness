#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""docgen/generate run.py —— docgen 步门禁 + impl 负载聚合 + spec_id 读取（仅 stdlib）。

收编旧 .claude/scripts/gate_arch.py --gate docgen 判定（preview 双 confirmed 齐备），并把旧
gen_sw_arch.py 经 `from docgen_generate_scan_arch import aggregate_impl_load` 引入的 impl 负载聚合函数内联为纯函数
（免 vendored 7000 行 scan_arch；语义与 scan_arch.aggregate_impl_load 逐字一致）。

  --mode entry    前置门禁：preview 须同时含 freeze_status: confirmed 与
                  contract_freeze_status: confirmed（双冻结齐备），任一缺失 rc=2 阻断。
  --mode context  输出 spec_id / impl 负载聚合（--json），供生成器调用方与 preview 负载表复用。

零 DEFAULT 路径参数（required=True）；UTF-8 输出。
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


def aggregate_impl_load(modules):
    """SWR 级 impl_status 按 primary 模块聚合负载（vendor of scan_arch.aggregate_impl_load 纯函数）。

    兼容传入整个 mapping 对象（含 'modules' 键），内部自动取 ['modules']。
    impl_status 缺失或非 existing/partial → 归入 new（保守，按待执行处理），
    「待执行需求数 = total - existing = partial + new」。
    """
    if isinstance(modules, dict) and isinstance(modules.get("modules"), dict):
        modules = modules["modules"]
    load = {}
    for entry in modules.values():
        if not isinstance(entry, dict):
            continue
        primary = entry.get("primary")
        if not primary:
            continue
        slot = load.setdefault(primary, {"total": 0, "existing": 0, "partial": 0, "new": 0})
        slot["total"] += 1
        status = entry.get("impl_status", "new")
        if status == "existing":
            slot["existing"] += 1
        elif status == "partial":
            slot["partial"] += 1
        else:
            slot["new"] += 1
    return load


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="docgen-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "context"])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--mapping", required=True, help="mod-swr-mapping.json（= {{%%strategy.config.mapping}}）")
    ap.add_argument("--preview", required=True, help="sw-arch-framework-preview.md（= {{%%strategy.config.preview}}）")
    ap.add_argument("--spec-config", required=True, help="yxspec.json（= {{%%strategy.config.spec_config}}，spec_id 来源）")
    args = ap.parse_args(argv)

    pv = Path(args.preview)
    if not pv.is_file():
        print(f"[docgen] BLOCK：{pv} 缺失（先执行 freeze/contract 步）", file=sys.stderr)
        return 2
    pv_text = pv.read_text(encoding="utf-8")
    if "freeze_status: confirmed" not in pv_text:
        print("[docgen] BLOCK：preview 无 freeze_status: confirmed", file=sys.stderr)
        return 2
    if "contract_freeze_status: confirmed" not in pv_text:
        print("[docgen] BLOCK：preview 无 contract_freeze_status: confirmed（❄ 冻结点二未过，"
              "先执行 contract 步）", file=sys.stderr)
        return 2

    mp = Path(args.mapping)
    if not mp.is_file():
        print(f"[docgen] BLOCK：{mp} 缺失", file=sys.stderr)
        return 2
    mapping = _load_json(mp)

    if args.mode == "entry":
        return _emit({"ok": True, "mode": "entry"}, args.json)

    spec_id = ""
    sp = Path(args.spec_config)
    if sp.is_file():
        spec_id = str(json.loads(sp.read_text(encoding="utf-8")).get("spec_id") or "")
    if not spec_id:
        print(f"[docgen] BLOCK：{sp} 无 spec_id（先补项目配置）", file=sys.stderr)
        return 2
    load = aggregate_impl_load(mapping.get("modules") or {})
    return _emit({"ok": True, "mode": "context", "spec_id": spec_id,
                  "impl_load": load,
                  "modules_total": len(mapping.get("module_catalog") or {})}, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
