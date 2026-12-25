#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""impl-judge/needs-review run.py —— 前置门禁 + needs_ai_review 模块清单 + 硬校验（仅 stdlib）。

收编旧 .claude/scripts/gate_arch.py --gate impl-judge / --gate freeze 两项判定（mapping 存在 /
mapping 含 impl_status），并从 mod-swr-mapping.json 现算 needs_ai_review 待精判模块清单
（impl_status 缺失且 primary 非空的模块）供派发消费。

  --mode entry     前置门禁：mapping 存在（rc=2 阻断）+ 输出待精判模块清单。
  --mode validate  硬校验（旧 mapping-validate --require-impl-status 语义）：全部非 skipped SWR
                   均有 impl_status → rc=0；有缺失 → rc=5（触发重跑路径）。

零 DEFAULT 路径参数（required=True）；UTF-8 输出；--json 吐计数。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

SKIPPED_SWR_STATUS = ("existing", "partial", "new", "unknown", "skipped")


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


def _pending_modules(mapping: dict) -> list[dict]:
    """needs_ai_review 待精判模块：primary 非空且模块内存在未判定 SWR。输出模块 + 未判定 SWR 清单。"""
    mods: dict[str, list[str]] = {}
    for sid, ent in (mapping.get("modules") or {}).items():
        if not isinstance(ent, dict) or ent.get("skipped"):
            continue
        if ent.get("impl_status") in SKIPPED_SWR_STATUS:
            continue
        primary = ent.get("primary")
        if primary:
            mods.setdefault(primary, []).append(sid)
    return [{"module_id": mid, "swr_ids": ids} for mid, ids in sorted(mods.items())]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="impl-judge-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "validate"])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--mapping", required=True, help="mod-swr-mapping.json（= {{%%strategy.config.mapping}}）")
    args = ap.parse_args(argv)

    mp = Path(args.mapping)
    if not mp.is_file():
        print(f"[impl-judge] BLOCK：{mp} 缺失（先执行 mapping 步）", file=sys.stderr)
        return 2
    try:
        mapping = _load_json(mp)
    except Exception as e:  # noqa: BLE001
        print(f"[impl-judge] BLOCK：mapping 解析失败：{e}", file=sys.stderr)
        return 2

    if args.mode == "entry":
        pending = _pending_modules(mapping)
        return _emit({"ok": True, "mode": "entry", "pending_modules": pending,
                      "pending_count": len(pending)}, args.json)

    # validate：全部非 skipped SWR 必须有 impl_status（未知值视同缺失）
    missing: list[str] = []
    total = 0
    for sid, ent in (mapping.get("modules") or {}).items():
        if not isinstance(ent, dict) or ent.get("skipped"):
            continue
        total += 1
        if ent.get("impl_status") not in SKIPPED_SWR_STATUS:
            missing.append(sid)
    if missing:
        print(f"[impl-judge] {len(missing)}/{total} 条 SWR 缺 impl_status（重跑召回→brief→spawn→重校验，"
              f"1 轮后降级 unknown + UF）：{missing[:10]}", file=sys.stderr)
        if args.json:
            print(json.dumps({"ok": False, "mode": "validate", "total": total,
                              "missing": missing[:20]}, ensure_ascii=False))
        return 5
    return _emit({"ok": True, "mode": "validate", "total": total, "missing": 0}, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
