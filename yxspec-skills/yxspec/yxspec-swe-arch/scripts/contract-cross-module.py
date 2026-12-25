#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""contract/cross-module run.py —— 契约步门禁 / 分层校验 / docgen 前置断言（仅 stdlib）。

收编旧 .claude/scripts/gate_arch.py 的 --gate contract / --gate docgen 判定（mapping 冻结 /
双冻结齐备），并执行 ARCH-R1 依赖分层校验（旧 rules/contract/layer-constraint.md 的机械部分）。

  --mode entry    前置门禁：preview 须已含 freeze_status: confirmed（❄ 冻结点一已过），rc=2 阻断。
  --mode layer    ARCH-R1 分层校验：读 mapping cross_module_contract.dependencies，逐条判
                  LAYER_ORDER[caller] >= LAYER_ORDER[callee]；违规条目列出（处置 = 跳过 + 记
                  layer_violation_skipped，由调用方按零阻塞语义回写），全部合法或全部已跳过 → rc=0。
  --mode assert   docgen 前置断言（vendored 自旧 swe-arch-run 命令的 if_contract_assert.py 语义）：
                  sw-arch-if-contract.json 的 freeze.confirmed == True、modules 非空、
                  cross_module_contract 存在，任一不满足 rc=1；文件缺失/损坏 rc=2。
                  （if_contract_assert.py 原件在本 cell scripts/ops/ 同样可直接调用。）

零 DEFAULT 路径参数（required=True）；层级序魔法值经 --layer-order 显式传入；UTF-8 输出；--json 吐计数。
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


def _parse_layer_order(s: str) -> dict:
    out = {}
    for pair in s.split(","):
        k, _, v = pair.partition(":")
        k = k.strip()
        if k:
            out[k] = int(v)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="contract-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "layer", "assert"])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--mapping", required=True, help="mod-swr-mapping.json（= {{%%strategy.config.mapping}}）")
    ap.add_argument("--preview", required=True, help="sw-arch-framework-preview.md（= {{%%strategy.config.preview}}）")
    ap.add_argument("--if-contract", required=True,
                    help="sw-arch-if-contract.json（= {{%%strategy.config.extracted_root}}/sw-arch-if-contract.json）")
    ap.add_argument("--layer-order", required=True,
                    help="层级序（= {{%%strategy.config.layer_order}}，形如 APP:3,SRV:2,...）")
    args = ap.parse_args(argv)

    if args.mode == "entry":
        pv = Path(args.preview)
        ok = pv.is_file() and "freeze_status: confirmed" in pv.read_text(encoding="utf-8")
        if not ok:
            print("[contract] BLOCK：preview 无 freeze_status: confirmed"
                  "（❄ 冻结点一未过，先执行 freeze 步）", file=sys.stderr)
            return 2
        return _emit({"ok": True, "mode": "entry"}, args.json)

    if args.mode == "layer":
        mp = Path(args.mapping)
        if not mp.is_file():
            print(f"[contract] BLOCK：{mp} 缺失", file=sys.stderr)
            return 2
        mapping = _load_json(mp)
        catalog = mapping.get("module_catalog") or {}
        deps = (mapping.get("cross_module_contract") or {}).get("dependencies") or []
        order = _parse_layer_order(args.layer_order)
        violations, checked = [], 0
        for d in deps:
            caller, callee = d.get("caller"), d.get("callee")
            cl, el = (catalog.get(caller) or {}).get("layer"), (catalog.get(callee) or {}).get("layer")
            if cl not in order or el not in order:
                continue  # 层级未知（UNKNOWN）→ 上游兜底逻辑处置，此处不误报
            checked += 1
            if order[cl] < order[el]:
                violations.append({"caller": caller, "caller_layer": cl,
                                   "callee": callee, "callee_layer": el,
                                   "type": d.get("type"), "desc": d.get("desc", "")})
        if violations:
            print(f"⚠ ARCH-R1 分层违规 {len(violations)} 条（处置：跳过 + layer_violation_skipped=true "
                  f"+ UF + continue）：{json.dumps(violations[:10], ensure_ascii=False)}",
                  file=sys.stderr)
        return _emit({"ok": True, "mode": "layer", "checked": checked,
                      "violations": len(violations), "detail": violations[:20]}, args.json)

    # assert —— docgen 前置断言（swe-arch-run 遗产落点，语义同 scripts/ops/if_contract_assert.py）
    p = Path(args.if_contract)
    if not p.is_file():
        print(f"FAIL:missing {p}", file=sys.stderr)
        return 2
    try:
        d = _load_json(p)
    except Exception as e:  # noqa: BLE001
        print(f"FAIL:cmd=contract-assert 读取失败 {e}", file=sys.stderr)
        return 2
    errors = []
    if d.get("freeze", {}).get("confirmed") is not True:
        errors.append("freeze.confirmed != True")
    if not d.get("modules"):
        errors.append("modules 为空")
    if not d.get("cross_module_contract"):
        errors.append("cross_module_contract 缺失")
    if errors:
        print(f"FAIL:cmd=contract-assert rc=1 {errors}", file=sys.stderr)
        if args.json:
            print(json.dumps({"ok": False, "mode": "assert", "errors": errors}, ensure_ascii=False))
        return 1
    return _emit({"ok": True, "mode": "assert"}, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
