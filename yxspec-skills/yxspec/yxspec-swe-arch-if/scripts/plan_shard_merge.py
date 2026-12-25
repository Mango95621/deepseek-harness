#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan_shard_merge.py — 合并各模块 sw-if-plan 片段为 sw-if-plan.json（swe-arch-if-plan §3）。

读取 project/traceability/spawn/plan-frag-MOD-NNN.json 片段，按 module_id 升序组装为 sw-if-plan.json 的 modules[]。
覆盖率对账：contract 中 evolve/new 模块集合 vs 片段 module_id 集合，缺失即报告（rc=1）。
shared_type_candidates 不去重——三区裁决由下游 shared-types-classify 全局脚本统一处理，片内重复无害。
"""
import argparse
import json
import sys
from pathlib import Path

SCHEMA = "yxspec.swe-arch-if.plan/v1"
REQUIRED_FIELDS = ("module_id", "module_name", "module_action", "primary_swrs",
                   "existing_public_apis", "public_api_delta", "public_api_decisions",
                   "non_public_swr_coverage", "shared_type_candidates", "retain_refs")
FORBIDDEN_FIELDS = ("generated_from_primary_swrs",)


def main():
    ap = argparse.ArgumentParser(description="合并 sw-if-plan 片段为 sw-if-plan.json")
    ap.add_argument("--fragments-dir", required=True, help="plan-frag-*.json 所在目录")
    ap.add_argument("--contract", required=True, help="sw-arch-if-contract.json（覆盖率对账）")
    ap.add_argument("--spec", required=True, help="spec id")
    ap.add_argument("--out", required=True, help="输出 sw-if-plan.json")
    args = ap.parse_args()

    contract = json.loads(Path(args.contract).read_text(encoding="utf-8"))
    needed = {m["module_id"] for m in contract.get("modules", [])
              if m.get("module_action") in ("evolve", "new")}

    frags = []
    invalid = []
    for fp in sorted(Path(args.fragments_dir).glob("plan-frag-*.json")):
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as e:
            invalid.append("%s: %s" % (fp.name, e))
            continue
        miss = [k for k in REQUIRED_FIELDS if k not in data]
        bad = [k for k in FORBIDDEN_FIELDS if k in data]
        if miss or bad:
            invalid.append("%s: 缺字段%s / 禁字段%s" % (fp.name, miss, bad))
            continue
        frags.append(data)

    covered = {f["module_id"] for f in frags}
    missing = sorted(needed - covered)

    plan = {
        "schema": SCHEMA,
        "spec_id": args.spec,
        "contract_source": str(Path(args.contract)).replace("\\", "/"),
        "modules": sorted(frags, key=lambda x: x["module_id"]),
    }
    outp = Path(args.out)
    outp.parent.mkdir(parents=True, exist_ok=True)
    outp.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
    print("plan_shard_merge: %d 片段合并 → %s（需 %d，缺 %d）" % (
        len(frags), args.out, len(needed), len(missing)))
    if invalid:
        print("⚠ 无效片段 %d 个：" % len(invalid), file=sys.stderr)
        for v in invalid[:10]:
            print("  " + v, file=sys.stderr)
    if missing:
        print("⚠ 缺失模块片段：%s（回退主会话串行规划 + UF）" % ", ".join(missing), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
