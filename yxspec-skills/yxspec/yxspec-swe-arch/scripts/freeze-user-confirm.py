#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""freeze/user-confirm run.py —— 冻结步前置门禁 + 负载/质量决策机械统计（仅 stdlib）。

收编旧 .claude/scripts/gate_arch.py --gate freeze 判定（mapping 存在且含 impl_status，即 impl-judge
已跑）与 preview-format 负载阈值统计（N/M/H/U 四值口径的机械部分，供 preview 渲染粘贴）。

  --mode entry    前置门禁 + 统计：rc=2 mapping 缺失或无 impl_status（停步回 impl-judge）；
                  rc=0 时 --json 输出模块计数（new/evolve/retain）、负载分布、待执行极差。
  --mode guard    冻结后反向重入守卫（供 contract/docgen 步复用同语义）：preview 已含
                  freeze_status: confirmed → rc=0（已冻结，正向放行）；未冻结 → rc=2。

零 DEFAULT 路径参数（required=True）；魔法值（负载阈值）由调用方显式传参；UTF-8 输出。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

IMPL_DONE = ("existing", "partial", "new", "unknown", "skipped")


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
    ap = argparse.ArgumentParser(prog="freeze-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "guard"])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--mapping", required=True, help="mod-swr-mapping.json（= {{%%strategy.config.mapping}}）")
    ap.add_argument("--preview", required=True, help="sw-arch-framework-preview.md（= {{%%strategy.config.preview}}）")
    ap.add_argument("--threshold-m", type=int, required=True, help="负载阈值 M（= {{%%strategy.config.load_threshold_m}}）")
    ap.add_argument("--threshold-h", type=int, required=True, help="负载阈值 H（= {{%%strategy.config.load_threshold_h}}）")
    ap.add_argument("--threshold-u-spread", type=int, required=True,
                    help="负载阈值 U 极差（= {{%%strategy.config.load_threshold_u_spread}}）")
    args = ap.parse_args(argv)

    preview = Path(args.preview)

    if args.mode == "guard":
        frozen = preview.is_file() and "freeze_status: confirmed" in preview.read_text(encoding="utf-8")
        if not frozen:
            print("[freeze] BLOCK：preview 无 freeze_status: confirmed（未冻结）", file=sys.stderr)
            return 2
        return _emit({"ok": True, "mode": "guard", "frozen": True}, args.json)

    # entry：mapping 存在 + 含 impl_status（旧 gate_arch --gate freeze 语义）
    mp = Path(args.mapping)
    if not mp.is_file():
        print(f"[freeze] BLOCK：{mp} 缺失（先执行 mapping）", file=sys.stderr)
        return 2
    try:
        mapping = _load_json(mp)
    except Exception as e:  # noqa: BLE001
        print(f"[freeze] BLOCK：mapping 解析失败：{e}", file=sys.stderr)
        return 2
    modules = mapping.get("modules") or {}
    has_impl = any(isinstance(e, dict) and e.get("impl_status") in IMPL_DONE
                   for e in modules.values())
    if not has_impl:
        print("[freeze] BLOCK：mod-swr-mapping.json 无 impl_status 字段（先执行 impl-judge）",
              file=sys.stderr)
        return 2

    # 质量机械门（preview-format「模块质量决策初判表」）：new/evolve 模块 quality_decisions 必须
    # C1~C5 齐备且 answer ∈ {是,否}（答"否"也须显式写——可追溯决策，禁沉默缺失/默认）。
    # 同判据的 canonical 实现 = 本 cell ops scan_arch.py `mapping-validate --require-arch-complete`
    # （正文 ① 与其同批核验）；本 entry 模式另承担 impl_status 门与负载统计，rc=2 停步补齐后再重入。
    # 只校验字段齐全，不校验 design 内容。
    qd_missing: list[str] = []
    for mid, info in (mapping.get("module_catalog") or {}).items():
        if not isinstance(info, dict):
            continue
        if (info.get("module_action") or "retain") not in ("new", "evolve"):
            continue  # retain 可选（preview-format：对每个 new/evolve 模块必填）
        qd = info.get("quality_decisions") or {}
        bad = [k for k in ("C1", "C2", "C3", "C4", "C5")
               if not (isinstance(qd.get(k), dict) and qd[k].get("answer") in ("是", "否"))]
        if bad:
            qd_missing.append(f"{mid}({'/'.join(bad)})")
    if qd_missing:
        print("[freeze] BLOCK：new/evolve 模块 quality_decisions 不齐（C1~C5 每项须有 answer∈{是,否}）："
              + ", ".join(qd_missing[:10]) + f"（共 {len(qd_missing)} 个；补齐后重入）", file=sys.stderr)
        return 2

    # 机械统计：模块 action 计数 + 负载分布（impl_status 按 primary 聚合）
    catalog = mapping.get("module_catalog") or {}
    action_count = {"new": 0, "evolve": 0, "retain": 0}
    for info in catalog.values():
        act = (info or {}).get("module_action") or "retain"
        action_count[act if act in action_count else "retain"] += 1
    load: dict[str, dict] = {}
    for ent in modules.values():
        if not isinstance(ent, dict) or ent.get("skipped"):
            continue
        primary = ent.get("primary")
        if not primary:
            continue
        slot = load.setdefault(primary, {"total": 0, "existing": 0})
        slot["total"] += 1
        if ent.get("impl_status") == "existing":
            slot["existing"] += 1
    loads = []
    for mid, s in sorted(load.items()):
        todo = s["total"] - s["existing"]
        level = ("N" if todo <= args.threshold_m
                 else "M" if todo <= args.threshold_h
                 else "H")
        loads.append({"module_id": mid, "swr_total": s["total"],
                      "existing": s["existing"], "todo": todo, "level": level})
    spread = (max(x["todo"] for x in loads) - min(x["todo"] for x in loads)) if loads else 0
    u_spread = spread > args.threshold_u_spread
    # 极差 U 是**全局分布**信号，不能覆盖逐模块 N/M/H 分级——H（>阈值 H）是「须写 .c 拆分方案」
    # 的触发条件，被 U 抹平后该触发在 preview 里不可见（极差 > 阈值时全模块曾被标 U → H 触发丢失）。
    # 口径：保留 base_level = 逐模块 N/M/H；U 只覆盖非 H 模块的展示位（H 优先级更高，不可掩盖）；
    # 全局极差另以 u_spread 布尔 + load_spread 数值单列，供 preview「负载分布」段点名两端模块。
    for x in loads:
        x["base_level"] = x["level"]
    if u_spread:
        for x in loads:
            if x["base_level"] != "H":
                x["level"] = "U"
    return _emit({"ok": True, "mode": "entry",
                  "modules_total": len(catalog), "action_count": action_count,
                  "loaded_modules": len(loads), "load_spread": spread,
                  "u_spread": u_spread,
                  "load": loads}, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
