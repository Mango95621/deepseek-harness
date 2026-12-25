#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ifmod/delta-parallel run.py —— ifmod 步前置门禁 + 派发清单/模板分流判定（仅 stdlib）。

收编旧 .claude/scripts/gate_arch_if.py 的 --gate ifmod 判定（sw-if-plan.json 存在）。

  --mode entry    前置门禁：sw-if-plan.json 存在且可解析（validate 持续失败由 if-plan 步 partial 兜底）。
                  rc=0 放行；rc=2 阻断（stderr 给原因，停步回 if-plan 步）。
  --mode plan     派发清单分流（设计内分支的机械判定）：读 sw-if-plan.json + 契约，按 module_id 升序输出
                  三组——spawn（delta=changed，须 worker 派发）/ template（delta=none，gen_if_mod_template
                  机械模板化，不派 worker）/ missing（contract 有但 plan 无片段 = 异常清单）。
                  --json 吐计数；--out 把清单落盘（spawn_dir/ifmod-dispatch.json，post 可检留痕）。

零 DEFAULT 路径参数（required=True）；UTF-8 输出；--json 吐计数。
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


def _plan(a) -> int:
    plan = _load_json(Path(a.plan))
    contract = _load_json(Path(a.contract))
    cmods = {m.get("module_id"): m for m in contract.get("modules") or []}
    pmods = {m.get("module_id"): m for m in plan.get("modules") or []}

    # contract 权威集合过滤：retain 不进任何分支；plan 历史残留/缺失在此暴露
    contract_en = {mid for mid, m in cmods.items() if m.get("module_action") in ("evolve", "new")}
    spawn, template, missing = [], [], []
    for mid in sorted(contract_en):
        m = pmods.get(mid)
        if m is None:
            missing.append(mid)
            continue
        entry = {
            "module_id": mid,
            "module_name": m.get("module_name") or (cmods.get(mid) or {}).get("module_name", mid),
            "module_action": m.get("module_action") or (cmods.get(mid) or {}).get("module_action", ""),
            "public_api_delta": m.get("public_api_delta", "none"),
            "output_file": f"project/specs/sw-arch/sw-if/sw-if-{plan.get('spec_id', '')}"
                           f"-if-mod-{mid.split('-')[-1]}.md",
        }
        if entry["public_api_delta"] == "changed":
            spawn.append(entry)      # delta=changed → worker 派发（IF-MOD generated_by=ifmod-worker）
        else:
            template.append(entry)   # delta=none → gen_if_mod_template 机械模板化（generated_by=sw-if-template）
    payload = {"ok": True, "mode": "plan", "spawn": spawn, "template": template,
               "missing": missing, "spawn_count": len(spawn),
               "template_count": len(template), "missing_count": len(missing)}
    if a.out:
        outp = Path(a.out)
        outp.parent.mkdir(parents=True, exist_ok=True)
        outp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        payload["out"] = str(outp)
    return _emit(payload, a.json)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="ifmod-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "plan"])
    ap.add_argument("--plan", required=True, help="sw-if-plan.json（= <cell.config.if_plan>）")
    ap.add_argument("--contract", required=True,
                    help="sw-arch-if-contract.json（= <cell.config.if_contract>）")
    ap.add_argument("--out", default=None, help="分流清单落点（--mode plan 可选；= <cell.config.spawn_dir>/ifmod-dispatch.json）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.mode == "plan":
        return _plan(args)

    # mode=entry —— 旧 gate_arch_if --gate ifmod 判定
    p = Path(args.plan)
    if not p.is_file():
        print(f"[ifmod] BLOCK：前置产物缺失 {p.as_posix()}（先执行 if-plan 步）", file=sys.stderr)
        return 2
    try:
        plan = _load_json(p)
    except (ValueError, OSError) as e:
        print(f"[ifmod] BLOCK：sw-if-plan.json 解析失败 {e}", file=sys.stderr)
        return 2
    n = len(plan.get("modules") or [])
    return _emit({"ok": True, "mode": "entry", "plan_modules": n}, args.json)


if __name__ == "__main__":
    sys.exit(main())
