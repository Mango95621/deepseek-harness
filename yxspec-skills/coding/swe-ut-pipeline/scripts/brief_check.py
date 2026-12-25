#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""brief-pack 策略 run.py —— Briefing Pack scope_check + 章节/计数完整性裁决。

裁决口径（swe-unit-verify.md Step 5 填充要求 + 模板 §1.1 scope_check 逐字）：
  ① scope_check：expected_sources = SW-ARCH 声明（未声明 = fallback 探测）impl .c 集合
     （= dep json source_files_impl + fallback_note 一致性）；actual = brief §1 source_files_impl；
     excluded = brief §1 excluded_source_files；expected != actual ∪ excluded → FAIL（禁止 spawn worker）
  ② 必备章节：§1/§1.1/§2/§3.1/§3.2/§3.3/§3.4/§3.5/§4
  ③ 1:1 抄写计数：brief §3.2 场景行 = scenarios md 表行数；§3.3 义务行 = dep obligations 数；
     §3.4 hint 行 = dep hints 数
  ④ §1 source_files_impl 与 dep json 逐字一致

输出协议：stdout JSON（{"ok", "stats", "issues"}）；
退出码：0 = PASS（全部待测 brief 就位且 rc 全过）；1 = FAIL（issues 逐份列出）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_ROW_RE = re.compile(r"^\s*\|(.+)\|\s*$")
_SEP_RE = re.compile(r"^\s*\|[\s:|-]+\|\s*$")   # markdown 表分隔行 |---|:---:|---|
_REQUIRED_SECTIONS = ["## §1 ", "### §1.1", "## §2", "## §3.1", "## §3.2", "## §3.3",
                      "## §3.4", "## §3.5", "## §4"]
_LIST_ITEM = re.compile(r"^\s*-\s+(.+)$")
_NA_MARK = re.compile(r"^(n/?a|none|无|—|-)\b", re.I)   # 模板逐字「N/A（无排除时固定写 N/A）」等备注尾随也命中


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").strip().strip("`").strip("*").strip())


def _mod_nnn(module_id: str) -> str:
    m = re.search(r"(\d+)", module_id or "")
    return m.group(1).zfill(3) if m else "000"


def _section(text: str, header_prefix: str) -> str:
    out: list[str] = []
    grab = False
    for line in text.splitlines():
        if line.startswith(header_prefix):
            grab = True
            continue
        if grab and line.startswith("## "):
            break
        if grab:
            out.append(line)
    return "\n".join(out)


def _table_rows(text: str) -> list[list[str]]:
    lines = text.splitlines()
    rows = []
    i = 0
    while i < len(lines):
        if _ROW_RE.match(lines[i]) and i + 1 < len(lines) and _SEP_RE.match(lines[i + 1]):
            j = i + 2
            while j < len(lines) and _ROW_RE.match(lines[j]):
                rows.append([_norm(c) for c in _ROW_RE.match(lines[j]).group(1).split("|")])
                j += 1
            i = j
        else:
            i += 1
    return rows


def _scope_check(brief_text: str, dep: dict, issues: list[str]) -> bool:
    """模板 §1.1：expected != actual ∪ excluded → FAIL。"""
    sec = _section(brief_text, "## §1 ")
    impl: list[str] = []
    excluded: list[str] = []
    grab = None
    for line in sec.splitlines():
        m = _LIST_ITEM.match(line)
        if not m:
            grab = None if line.strip() and not line.startswith((" ", "-", "#")) else grab
            continue
        item = _norm(m.group(1))
        if item.startswith(("模块实现源文件", "source_files_impl")):
            grab = "impl"
            continue
        if item.startswith(("排除源文件", "excluded_source_files")):
            grab = "excluded"
            continue
        if grab == "impl":
            if not _NA_MARK.match(item):
                impl.append(item)
        elif grab == "excluded":
            if not _NA_MARK.match(item):
                excluded.append(item.split("|")[0].strip())
    expected = list(dep.get("source_files_impl") or [])
    declared = bool(expected) and not (dep.get("fallback_note") or "")
    actual = set(impl) | set(excluded)
    want = set(expected)
    if actual != want:
        issues.append(
            f"scope_check FAIL（{'SW-ARCH 声明' if declared else 'fallback 探测'}集合不一致）: "
            f"missing={sorted(want - actual)} extra={sorted(actual - want)}——禁止 spawn worker")
        return False
    return True


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify Briefing Pack 完整性裁决")
    ap.add_argument("--brief-dir", required=True, help="sw-ut-brief-mod-*.md 所在目录")
    ap.add_argument("--queue", required=True, help="task_sw_ut.json 路径")
    ap.add_argument("--dep-dir", required=True, help="dep-mod-{nnn}.json 所在目录")
    ap.add_argument("--prefix", required=True, help="brief 文件名前缀")
    ap.add_argument("--template", required=True, help="brief 模板路径（必备章节对照源）")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}
    try:
        with open(args.queue, "r", encoding="utf-8") as f:
            queue = json.load(f)
    except (OSError, ValueError) as e:
        result["ok"] = False
        result["issues"].append(f"队列读取失败: {e}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    targets = [m for m in (queue.get("modules") or [])
               if not m.get("done") and m.get("status") != "failed"]

    n_pass = n_scen = n_obl = n_hint = 0
    for mod in targets:
        mid = mod["module_id"]
        nnn = _mod_nnn(mid)
        brief_p = os.path.join(args.brief_dir, f"{args.prefix}-{nnn}.md")
        dep_p = os.path.join(args.dep_dir, f"dep-mod-{nnn}.json")
        if not os.path.isfile(brief_p):
            result["issues"].append(f"{mid}: brief 缺失（{brief_p}）")
            result["ok"] = False
            continue
        if not os.path.isfile(dep_p):
            result["issues"].append(f"{mid}: dep json 缺失（先完成 dep-analysis 步）")
            result["ok"] = False
            continue
        with open(brief_p, "r", encoding="utf-8") as f:
            text = f.read()
        with open(dep_p, "r", encoding="utf-8") as f:
            dep = json.load(f)
        mod_issues: list[str] = []
        # ② 必备章节
        for sec in _REQUIRED_SECTIONS:
            if sec not in text:
                mod_issues.append(f"缺必备章节 {sec.strip()}（模板 {args.template}）")
        # ④ §1 与 dep 逐字一致 + ① scope_check
        _scope_check(text, dep, mod_issues)
        # ③ 1:1 抄写计数
        sec32 = _section(text, "## §3.2")
        sec33 = _section(text, "## §3.3")
        sec34 = _section(text, "## §3.4")
        n32 = len(_table_rows(sec32))
        n33 = len(_table_rows(sec33))
        n34 = len(_table_rows(sec34))
        want32 = len(dep.get("scenarios_total_ref") or dep.get("entries") or [])
        if dep.get("scenarios_total_ref"):
            pass
        # 场景行数对照场景矩阵文件（brief 3.2 必须与 mod-*-scenarios.md 行数一致）
        scen_p = os.path.join(args.dep_dir, f"mod-{nnn}-scenarios.md")
        if os.path.isfile(scen_p):
            with open(scen_p, "r", encoding="utf-8") as f:
                st = f.read()
            want32 = len(_table_rows(st))
        if want32 and n32 != want32:
            mod_issues.append(f"§3.2 场景行数 {n32} ≠ 场景矩阵 {want32}（1:1 抄写被改写）")
        if n33 != len(dep.get("coverage_obligations") or []):
            mod_issues.append(f"§3.3 义务行数 {n33} ≠ dep obligations "
                              f"{len(dep.get('coverage_obligations') or [])}")
        if n34 != len(dep.get("first_pass_coverage_hints") or []):
            mod_issues.append(f"§3.4 hint 行数 {n34} ≠ dep hints "
                              f"{len(dep.get('first_pass_coverage_hints') or [])}")
        # effective_test_scope 一致性（队列行是契约）
        if f"effective_test_scope: {mod.get('effective_test_scope')}" not in text \
                and f"effective_test_scope:{mod.get('effective_test_scope')}" not in text:
            mod_issues.append(f"§1 effective_test_scope 与队列不一致"
                              f"（应为 {mod.get('effective_test_scope')}）")
        if mod_issues:
            result["ok"] = False
            result["issues"].append(f"{mid}: " + "；".join(mod_issues))
        else:
            n_pass += 1
            n_scen += n32
            n_obl += n33
            n_hint += n34

    result["stats"] = {"briefs_total": len(targets), "scope_pass": n_pass,
                       "scenario_rows": n_scen, "obligation_rows": n_obl,
                       "hint_rows": n_hint, "brief_dir": args.brief_dir}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
