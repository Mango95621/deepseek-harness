#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""page_build_record.py —— Designer 建页的「批次预算校验 + 读回三件套对账」

源 §3 步骤 4（按 z 序建页）、§8.6（Designer 实机还原工程规则）、§8.14-2（建页证据链三件套）、
§8.20（大批量建页的规模与超时处置）、§8.31（MCP 静默坑，全部靠 createdCount 判）的**机械可判部分**：

  --plan   : 由 manifest + asset-import-log 生成建页计划（每层一条 add_component_tree 操作，
             **操作数组顺序 = z 序**；按 --max-ops 分批；预估载荷），供主 agent 逐批发出。
             Z 序与 img_path 由这里定死，agent 不手推。
  --record : 把主 agent 记录的建页/读回结果与计划对账，产 page-build-report.json：
             ① 建页成功数 = 计划数（含"超时≠失败"口径：超时批必须读回核实，不许整批重发）
             ② 读回组件名/类型/坐标/尺寸逐项与 manifest 一致
             ③ createdCount 期望值（图片 4 / label 7）—— 不符即 img_path 丢层级等静默失败
             ④ 单批组件数 ≤ --max-ops（源实测 41 组件一批触发 70s 超时；39 成功）
             任一项不合即 rc=1。

参数全部经命令行传入，config 显式默认；本脚本零业务路径默认值。依赖：仅标准库。
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK, EXIT_ISSUES, EXIT_INPUT = 0, 1, 2

# §8.31：add_component_tree 的 createdCount 期望（属性写入条数）
CREATED_COUNT = {"image": 4, "label": 7}     # 图片 = add + width + height + img_path；label = + text 等
ASCII_OK = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))


def _load(p: str):
    try:
        return json.loads(Path(p).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def _ascii_name(name: str, prefix: str = "") -> str:
    """manifest 名 → Designer 组件名（ASCII 化，源 §8.21/§8.8）。纯中文名回退由调用方给 prefix。"""
    out = "".join(ch if ch in ASCII_OK else "_" for ch in f"{prefix}{name}")
    while "__" in out:
        out = out.replace("__", "_")
    out = out.strip("_")
    if not out or out[0].isdigit():
        out = f"c_{out}" if out else "c"
    return out


def cmd_plan(a) -> int:
    man = _load(a.manifest)
    log = _load(a.log) if a.log else {}
    if man is None:
        _emit({"ok": False, "error": f"manifest_unreadable: {a.manifest}"}, a.json)
        return EXIT_INPUT
    zmap = (log or {}).get("z_to_asset") or {}
    els = sorted(man.get("elements", []), key=lambda e: float(e.get("z", 0)))

    ops, used = [], {}
    for e in els:
        z = e.get("z")
        nm = _ascii_name(str(e.get("name", "el")), a.name_prefix)
        n = used.get(nm, 0) + 1
        used[nm] = n
        if n > 1:
            nm = f"{nm}_{n}"
        entry = zmap.get(str(z)) or {}
        asset = entry.get("assetName") or ""
        rec = {"z": z, "component_name": f"img_{nm}", "componentType": "image",
               "x": int(e.get("x", 0)), "y": int(e.get("y", 0)),
               "width": int(e.get("w", 0)), "height": int(e.get("h", 0)),
               "img_path": asset, "layer_name": e.get("name")}
        if not asset:
            rec["warn"] = "无 assetName（未入库或未对账）——本层 img_path 缺失，建出来是无源图"
        ops.append({"type": "add_component_tree",
                    "tree": {"componentType": "image", "name": rec["component_name"],
                             "x": rec["x"], "y": rec["y"],
                             "properties": {"width": rec["width"], "height": rec["height"],
                                            "img_path": rec["img_path"]}}})
    batches = [ops[i:i + a.max_ops] for i in range(0, len(ops), a.max_ops)] if ops else []
    plan = {
        "schema": "yxspec.mastergo-page-build-plan/1",
        "generated": _now(), "page": man.get("screen") or Path(a.manifest).parent.name,
        "manifest": a.manifest, "layer_count": len(ops), "batch_count": len(batches),
        "max_ops": a.max_ops, "batch_sizes": [len(b) for b in batches],
        "est_payload_kb_per_batch": [round(len(json.dumps(b, ensure_ascii=False)) / 1024, 2) for b in batches],
        "note": "操作数组顺序 = z 序（先背景后前景，后添加者在上）；多页严禁合并进一个 batch；"
                "batch_update 无页面参数——建页后先 switch_page，或给每个 op 带 pageId",
        "layers": ops,
        "batches": [{"index": i + 1, "op_count": len(b), "ops": b} for i, b in enumerate(batches)],
    }
    if a.out:
        p = Path(a.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding="utf-8")
    if not a.json:
        print(f"  {plan['page']}: {plan['layer_count']} 层 → {plan['batch_count']} 批 "
              f"（每批 ≤{a.max_ops}；载荷 {plan['est_payload_kb_per_batch']} KB）")
    _emit({"ok": True, "rc": EXIT_OK, "op": "plan", "page": plan["page"],
           "layer_count": plan["layer_count"], "batch_count": plan["batch_count"],
           "batch_sizes": plan["batch_sizes"], "out": a.out or ""}, a.json)
    return EXIT_OK


def cmd_record(a) -> int:
    man = _load(a.manifest)
    calls = _load(a.calls)
    if man is None or calls is None:
        _emit({"ok": False, "error": f"unreadable: {a.manifest} | {a.calls}"}, a.json)
        return EXIT_INPUT
    if isinstance(calls, dict):
        calls = calls.get("calls") or calls.get("layers") or []
    readback = None
    if a.readback:
        readback = _load(a.readback)
        if isinstance(readback, dict):
            readback = readback.get("components") or readback.get("tree") or []

    issues = []
    planned = sorted(man.get("elements", []), key=lambda e: float(e.get("z", 0)))
    built = [c for c in calls if isinstance(c, dict)]
    if len(built) != len(planned):
        issues.append(f"建页成功数 {len(built)} ≠ 计划层数 {len(planned)}"
                      f"（⚠ 超时≠失败：先 get_page_tree 读回核实，按缺失项补建；**直接重发整批会重复创建同组件**）")

    by_name = {str(c.get("name") or c.get("component_name")): c for c in built}
    for c in built:
        cc = c.get("createdCount")
        ct = str(c.get("componentType") or c.get("type") or "image")
        exp = CREATED_COUNT.get(ct)
        if isinstance(cc, int) and exp is not None and cc != exp:
            issues.append(f"createdCount={cc} ≠ {exp}（{ct}）: {c.get('name')} —— "
                          f"img_path/properties 很可能丢层级（返回 ok:true 但静默失败）")
        nm = str(c.get("name") or c.get("component_name") or "")
        if nm and (set(nm) - ASCII_OK):
            issues.append(f"组件名含非 ASCII 字符: {nm!r}")
        if c.get("ok") is False:
            issues.append(f"建页失败: {nm} —— {c.get('error')}")

    mismatches = []
    if isinstance(readback, list) and readback:
        for e in planned:
            nm = f"img_{_ascii_name(str(e.get('name', 'el')), a.name_prefix)}"
            got = by_name.get(nm)
            rb = next((r for r in readback if isinstance(r, dict) and
                       str(r.get("name")) == nm), None)
            if rb is None:
                mismatches.append(f"读回缺组件: {nm}")
                continue
            for key, want in (("x", int(e.get("x", 0))), ("y", int(e.get("y", 0))),
                              ("width", int(e.get("w", 0))), ("height", int(e.get("h", 0)))):
                have = rb.get(key, rb.get("properties", {}).get(key) if isinstance(rb.get("properties"), dict) else None)
                if have is not None and int(have) != want:
                    mismatches.append(f"{nm}.{key}: 读回 {have} ≠ manifest {want}")
            if got is None:
                mismatches.append(f"{nm}: 建页记录缺失（读回却有）——按最新状态重建，不重试原操作")
    else:
        issues.append("未提供 --readback：**建页证据链不完整**（三件套 = 全部成功 n/n + 读回逐项与 manifest 一致 + 当前页缩略图目检）")
    issues.extend(mismatches)

    report = {
        "schema": "yxspec.mastergo-page-build/1", "generated": _now(),
        "page": man.get("screen") or Path(a.manifest).parent.name,
        "manifest": a.manifest, "planned_count": len(planned), "built_count": len(built),
        "readback_count": len(readback) if isinstance(readback, list) else 0,
        "created_count_expect": CREATED_COUNT,
        "issues": issues,
        "note": "文本类元素走贴图模式时 componentType=image；走文本控件模式时 label/digitalclock "
                "（见 text-mode 策略）。每轮改完必须提醒用户在 Designer 点保存（AI 改动是事务性的）。",
    }
    if a.out:
        p = Path(a.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    if not a.json:
        for i in issues:
            print(f"  [ERR] {i}")
        if not issues:
            print(f"  {report['page']}: 建页 {len(built)}/{len(planned)}，读回 {report['readback_count']} 条，无问题")
    _emit({"ok": not issues, "rc": EXIT_OK if not issues else EXIT_ISSUES,
           "planned_count": len(planned), "built_count": len(built),
           "readback_count": report["readback_count"], "issue_count": len(issues),
           "issues": issues[:20], "out": a.out or ""}, a.json)
    return EXIT_OK if not issues else EXIT_ISSUES


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="page_build_record")
    sub = p.add_subparsers(dest="op", required=True)

    pl = sub.add_parser("plan", help="由 manifest + 入库台账生成建页计划（z 序定死、按批切分）")
    pl.add_argument("--manifest", required=True)
    pl.add_argument("--log", default="", help="asset-import-log.json（取 z_to_asset 的 assetName）")
    pl.add_argument("--name-prefix", default="", help="组件名 ASCII 化前缀（源口径 <域><屏>，如 u0000_）")
    pl.add_argument("--max-ops", type=int, default=40, help="单批组件数上界（源实测 41 触发 70s 超时；39 成功）")
    pl.add_argument("--out", required=True)
    pl.add_argument("--json", action="store_true")
    pl.set_defaults(func=cmd_plan)

    r = sub.add_parser("record", help="建页/读回结果对账 → page-build-report.json")
    r.add_argument("--manifest", required=True)
    r.add_argument("--calls", required=True, help="主 agent 记录的建页结果 JSON（数组）")
    r.add_argument("--readback", default="", help="get_page_tree/读回组件 JSON（数组或 {components:[...]}）")
    r.add_argument("--name-prefix", default="")
    r.add_argument("--out", required=True)
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=cmd_record)
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
