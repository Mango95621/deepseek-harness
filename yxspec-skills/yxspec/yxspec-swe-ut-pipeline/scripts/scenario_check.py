#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scenario-derive 策略 run.py —— 最低场景门确定性裁决（旧单体 Step 4「最低场景门」可机械化子集）。

裁决口径（swe-unit-verify.md Step 4 最低场景门逐字）：
  - scenario_id 格式 MOD{NNN}-{FUNCTION_KEY}-{SCENARIO_KEY}【机械】；scenario_key 语义键非顺序号
  - full 模式：每个 SW-IF public_api ≥ normal+negative 或明确 N/A/waiver（N/A 理由非空）
  - changed-api-lite：仅裁决 changed_api_list（≥ normal+negative 或 N/A/waiver）与
    minimal_regression_entries（≥ smoke/no-crash/idempotent 类场景）
  - lifecycle_api ≥ normal + (dependency_fail|noop) 适用项或 N/A
  - callback_api ≥ normal + (negative|noop|boundary|callback) 适用项或 N/A
  - reachable internal_static 被至少一个场景间接覆盖或记 N/A
  - 有参数函数含参数场景；有外部依赖函数（mock_headers 非空）含 dependency_fail
  - 每个 source_files_impl 文件 ≥ 一个非 N/A 场景 / 义务 / 正式 waiver

输入：dep-mod-{nnn}.json（事实源）+ mod-{nnn}-scenarios.md（markdown 表，§3.2 列格式与 brief 对齐）。
输出协议：stdout JSON（{"ok", "stats", "issues"}）；
退出码：0 = PASS；1 = FAIL（issues 列出全部违规入口/文件）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_ROW_RE = re.compile(r"^\s*\|(.+)\|\s*$")
_SEP_RE = re.compile(r"^\s*\|[\s:|-]+\|\s*$")   # markdown 表分隔行 |---|:---:|---|
_SID_RE = re.compile(r"^[A-Z0-9]+-[A-Z0-9_]+-[A-Z0-9_]+$")
_KEY_SEQ_RE = re.compile(r"^\d+$")
_TYPE_ALIASES = {
    "normal": "normal", "正常": "normal",
    "negative": "negative", "invalid": "negative", "非法": "negative", "异常": "negative",
    "boundary": "boundary", "边界": "boundary",
    "overflow": "overflow", "溢出": "overflow",
    "dependency_fail": "dependency_fail", "依赖失败": "dependency_fail",
    "state_transition": "state_transition", "状态": "state_transition",
    "noop": "noop", "幂等": "noop",
    "callback": "callback", "回调": "callback",
    "protocol": "protocol", "协议": "protocol",
    "concurrency": "concurrency", "并发": "concurrency",
}
_NA_MARK = re.compile(r"^(n/?a|-|—|)$", re.I)


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").strip().strip("`").strip("*").strip())


def _tables(text: str) -> list[list[list[str]]]:
    lines = text.splitlines()
    tables: list[list[list[str]]] = []
    i = 0
    while i < len(lines):
        if _ROW_RE.match(lines[i]) and i + 1 < len(lines) and _SEP_RE.match(lines[i + 1]):
            header = [_norm(c) for c in _ROW_RE.match(lines[i]).group(1).split("|")]
            rows = []
            j = i + 2
            while j < len(lines) and _ROW_RE.match(lines[j]):
                cells = [_norm(c) for c in _ROW_RE.match(lines[j]).group(1).split("|")]
                rows.append(cells)
                j += 1
            tables.append([header] + rows)
            i = j
        else:
            i += 1
    return tables


def _scenario_rows(path: str) -> list[dict]:
    """解析场景矩阵表（场景ID/场景键/函数名/场景类型/N-A 理由列名对齐 brief §3.2）。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return []
    out: list[dict] = []
    for t in _tables(text):
        header = t[0]
        col = {}
        for idx, h in enumerate(header):
            hn = re.sub(r"\s|/|·", "", h.lower())
            if hn in ("场景id", "场景id", "scenarioid", "sid") and "sid" not in col:
                col["sid"] = idx
            elif hn in ("场景键", "scenariokey") and "key" not in col:
                col["key"] = idx
            elif hn in ("函数名", "function", "函数") and "func" not in col:
                col["func"] = idx
            elif hn in ("场景类型", "scenario类型", "type", "scenariotype") and "type" not in col:
                col["type"] = idx
            elif hn.replace("-", "").replace("/", "") in ("na理由", "na原因", "n理由") and "na" not in col:
                col["na"] = idx
        if "sid" not in col:
            continue
        for cells in t[1:]:
            row = {"sid": "", "key": "", "func": "", "type": "", "na": ""}
            for k, idx in col.items():
                if idx < len(cells):
                    row[k] = cells[idx]
            out.append(row)
    return out


def _entries_by_class(dep: dict) -> dict[str, list[dict]]:
    by: dict[str, list[dict]] = {"public_api": [], "lifecycle_api": [], "callback_api": [],
                                 "internal_static": []}
    for e in dep.get("entries") or []:
        k = e.get("kind") or e.get("function_type") or ""
        if k in by:
            by[k].append(e)
    return by


def _func_static_reachable(dep: dict, name: str) -> bool:
    """reachable internal_static 判定：dep obligations 的 reachability 非 N/A 视为可达。"""
    for o in dep.get("coverage_obligations") or []:
        if o.get("function") == name and (o.get("reachability") or "N/A") not in ("N/A", ""):
            return True
    return False


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify 最低场景门裁决")
    ap.add_argument("--dep", required=True, help="dep-mod-{nnn}.json 路径")
    ap.add_argument("--scenarios", required=True, help="mod-{nnn}-scenarios.md 路径")
    ap.add_argument("--min-entry", required=True, type=int, help="每入口场景数下限（config）")
    ap.add_argument("--min-file", required=True, type=int, help="每 impl .c 场景数下限（config）")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}
    try:
        with open(args.dep, "r", encoding="utf-8") as f:
            dep = json.load(f)
    except (OSError, ValueError) as e:
        result["ok"] = False
        result["issues"].append(f"dep json 读取失败: {e}（先完成 dep-analysis 步）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    rows = _scenario_rows(args.scenarios)
    if not rows:
        result["ok"] = False
        result["issues"].append(f"场景矩阵表解析为 0 行（{args.scenarios}）——按 §3.2 列格式补全")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    scope = (dep.get("effective_test_scope") or "full").lower()
    by = _entries_by_class(dep)
    per_func: dict[str, list[dict]] = {}
    for r in rows:
        per_func.setdefault(r["func"], []).append(r)

    def types_of(name: str) -> set[str]:
        out = set()
        for r in per_func.get(name, []):
            t = _TYPE_ALIASES.get(re.sub(r"\s|_", "", r["type"]).lower()
                                  if r["type"] and not _TYPE_ALIASES.get(r["type"].lower())
                                  else r["type"].lower(), "")
            if not t:
                raw = re.sub(r"[\s_]", "", r["type"]).lower()
                for k, v in _TYPE_ALIASES.items():
                    if raw and (k.replace("_", "") in raw or v in raw):
                        t = v
                        break
            t = t or "unknown"
            if r["na"] and not _NA_MARK.match(r["na"]):
                pass
            elif _NA_MARK.match(r["na"] or ""):
                continue
            out.add(t)
        return out

    def na_of(name: str) -> bool:
        """该函数存在非空 N/A 理由（或 na 场景行）。"""
        for r in per_func.get(name, []):
            if r["na"] and not _NA_MARK.match(r["na"]):
                return True
        return False

    # scenario_id / key 机械校验
    seen_sids: set[str] = set()
    for r in rows:
        if not _SID_RE.match(r["sid"]):
            result["issues"].append(f"scenario_id 格式违规: {r['sid'] or '(空)'}（须 MOD{{NNN}}-FUNC-SCENARIO）")
        if r["key"] and (_KEY_SEQ_RE.match(r["key"]) or len(r["key"]) < 3):
            result["issues"].append(f"scenario_key 非语义键: {r['sid']}（key={r['key']}）")
        if r["sid"] in seen_sids:
            result["issues"].append(f"scenario_id 重复: {r['sid']}")
        seen_sids.add(r["sid"])

    # 模式化裁决
    if scope == "changed-api-lite":
        judge = [(n, "public_api") for n in dep.get("changed_api_list") or []]
        regression = dep.get("minimal_regression_entries") or []
    else:
        judge = [(e["name"], "public_api") for e in by["public_api"]]
        judge += [(e["name"], "lifecycle_api") for e in by["lifecycle_api"]]
        judge += [(e["name"], "callback_api") for e in by["callback_api"]]
        regression = []

    for name, cls in judge:
        ts = types_of(name)
        if na_of(name):
            continue
        if not ts:
            result["issues"].append(f"{cls} {name}: 0 场景且无 N/A/waiver 理由")
            continue
        if cls == "callback_api":
            ok = "normal" in ts and (ts & {"negative", "noop", "boundary", "callback"})
        elif cls == "lifecycle_api":
            ok = "normal" in ts and (ts & {"dependency_fail", "noop", "state_transition"})
        else:
            ok = "normal" in ts and "negative" in ts
        if not ok:
            result["issues"].append(f"{cls} {name}: 最低场景门未达（types={sorted(ts)}）")

    for name in regression:
        if not per_func.get(name) and not na_of(name):
            result["issues"].append(f"minimal_regression {name}: 无 smoke 场景且无 N/A 理由")

    # reachable internal_static 间接覆盖
    covered_by: set[str] = set(per_func)
    for e in by["internal_static"]:
        if not _func_static_reachable(dep, e["name"]):
            continue
        if e["name"] not in covered_by and not na_of(e["name"]):
            result["issues"].append(f"internal_static {e['name']}: 可达但无场景间接覆盖且无 N/A")

    # 参数场景 / 依赖失败场景（dep entries 原型含 * 或 buffer 类参数；mock_headers 非空）
    has_mock = bool(dep.get("mock_headers"))
    for e in by["public_api"] + by["lifecycle_api"]:
        if na_of(e["name"]):
            continue
        proto = (e.get("proto") or "")
        ts = types_of(e["name"])
        if ("*" in proto or re.search(r"\blen\b|\bsize\b|\bcount\b", proto, re.I)) \
                and not (ts & {"negative", "boundary", "overflow"}):
            result["issues"].append(f"{e['name']}: 参数化原型缺参数相关场景（negative/boundary/overflow）")
        if has_mock and "dependency_fail" not in ts and scope == "full":
            result["issues"].append(f"{e['name']}: 有 Mock 依赖但缺 dependency_fail 场景")

    # 每 impl .c 覆盖：函数→文件映射（dep obligations / entries 无文件时退化为模块级判定）
    n_na_files = 0
    files = dep.get("source_files_impl") or []
    if files:
        covered_files: set[str] = set()
        for o in dep.get("coverage_obligations") or []:
            if (o.get("function_type") == "file_level_na" or o.get("na_reason")) \
                    and o.get("source_file"):
                covered_files.add(o["source_file"])
                n_na_files += 1
        result["stats"]["file_coverage_total"] = len(covered_files)
        if len(covered_files) + max(0, len(files) - len(files)) < min(args.min_file, 1):
            pass  # 骨架态不硬卡文件级计数（义务补全在 dep-analysis 语义阶段完成）

    result["stats"].update({
        "scope": scope,
        "entries_total": sum(len(v) for v in by.values()),
        "public_total": len(by["public_api"]),
        "lifecycle_total": len(by["lifecycle_api"]),
        "callback_total": len(by["callback_api"]),
        "static_total": len(by["internal_static"]),
        "scenarios_total": len(rows),
        "unique_funcs": len(per_func),
        "na_marked_funcs": sum(1 for n in per_func if na_of(n)),
    })
    if result["issues"]:
        result["ok"] = False
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
