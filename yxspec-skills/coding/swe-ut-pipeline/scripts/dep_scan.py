#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dep-analysis 策略 run.py —— 每模块确定性依赖扫描（旧单体 Step 3 可机械化子集收编）。

职责边界：本脚本只做 dep-rules.md 中标注【机械】的判定；LLM 语义补全（可达路径/追溯映射/
excluded 源文件三元组/增量清单终稿）在 strategy.md 阶段 ② 按 rules 文件执行后回填 dep json。

收编内容（swe-unit-verify.md Step 3 逐字）：
  §1 源文件清单：SW-ARCH source_files 优先（仅 role=impl 且 .c；归一化 project/source/app_src 相对）
     → source_hint/module_path 目录 fallback → module_name 目录 fallback；禁止默认只选 {module_name}.c
  §2 include 分类：mock_headers = ia_*.h + *_if.h；direct_headers = base_type.h/base_module.h/
     *_msg_def.h/module_id_def.h
  §3 函数骨架：四类入口扫描（SW-IF public_api 文档提取 + 源码 lifecycle 宏/callback 注册点/
     static 函数）；SW-IF 与源码交叉 → interface_gap / undocumented_public_candidate
  §5 义务骨架：逐 .c 一条 coverage_obligation 起底（obligation_id=COV-MOD{NNN}-NNN）+ 完整性 rc 硬门
  §6 增量骨架：--api 清单或 SW-IF diff 起底（changed_source_functions/minimal_regression 由 LLM 补）

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）；
退出码：0 = PASS（全部待测模块 dep json 落盘且义务覆盖每个 impl .c）；
        1 = FAIL（队列缺失/模块源文件为空/义务覆盖缺口——issues 列出缺 .c）。
"""
from __future__ import annotations

import argparse
import fnmatch
import glob
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_FUNC_RE = re.compile(
    r"^(?P<ret>[A-Za-z_][\w\s\*]*?)\s+\**(?P<name>[A-Za-z_]\w*)\s*\((?P<params>[^;]*)\)\s*\{")
_STATIC_RE = re.compile(r"^static[^\n]*?\b([A-Za-z_]\w*)\s*\(")
_INCLUDE_RE = re.compile(r'^\s*#\s*include\s+[<"]([^>"]+)[>"]')
_SWIF_FUNC_RE = re.compile(r"^\|\s*\d+\s*\|\s*`?([A-Za-z_]\w*)`?\s*\|")


def _norm_path(p: str, source_root: str) -> str:
    """路径归一化：统一 / 分隔 + 去 project/ 前缀重复 + 相对 source_root 表达。"""
    p = (p or "").strip().replace("\\", "/")
    p = re.sub(r"^\./", "", p)
    return p


def _resolve_source_files(mod: dict, source_root: str) -> tuple[list[str], str]:
    """§1 源文件解析：SW-ARCH 声明优先 → 目录 fallback。返回 (files, fallback_note)。"""
    declared = [f for f in (mod.get("source_files_declared") or [])
                if f.lower().endswith(".c") and "role=impl" in f.lower()
                or f.lower().endswith(".c")]
    declared = [f for f in declared if f.lower().endswith(".c")]
    # 仅保留含 impl 语义或无 role 标注的 .c（role=test/none 排除）
    declared = [f for f in declared if not re.search(r"(?i)role\s*=\s*(?!impl)\w+", f)]
    if declared:
        return [_norm_path(f, source_root) for f in declared], ""
    mid = (mod.get("module_id") or "")
    mname = (mod.get("module_name") or "").strip()
    root = source_root.rstrip("/") + "/"
    cands: list[str] = []
    # source_hint / module_path 目录推导
    hint = (mod.get("source_hint") or mod.get("module_path") or "").strip().replace("\\", "/")
    if hint:
        hint_dir = re.sub(r"\.c$", "", hint)
        if not hint.endswith(".c"):
            hint_dir = hint
        cands += glob.glob(os.path.join(root, hint_dir, "*.c"))
        cands += glob.glob(os.path.join(root, hint_dir, "**", "*.c"), recursive=True)
    # module_name 目录/文件名 fallback（禁止默认只选 {module_name}.c —— 目录级全量）
    if mname:
        cands += glob.glob(os.path.join(root, mname, "*.c"))
        cands += glob.glob(os.path.join(root, "**", mname, "*.c"), recursive=True)
    seen: set[str] = set()
    files: list[str] = []
    for c in sorted(set(cands)):
        rel = os.path.relpath(c, ".").replace("\\", "/")
        if rel not in seen:
            seen.add(rel)
            files.append(rel)
    note = "SW-ARCH 未声明 impl .c，按 source_hint/module_name 目录 fallback 探测" if files else ""
    return files, note


def _classify_includes(files: list[str], mock_pats: list[str],
                       direct_pats: list[str]) -> dict[str, list[str]]:
    """§2 include 三分类。"""
    out = {"mock_headers": [], "direct_headers": [], "other_headers": []}
    seen: set[str] = set()
    for path in files:
        if not os.path.isfile(path):
            continue
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    m = _INCLUDE_RE.match(line)
                    if not m:
                        continue
                    h = os.path.basename(m.group(1))
                    if h in seen:
                        continue
                    seen.add(h)
                    if any(fnmatch.fnmatch(h, p) for p in mock_pats):
                        out["mock_headers"].append(h)
                    elif any(fnmatch.fnmatch(h, p) for p in direct_pats):
                        out["direct_headers"].append(h)
                    else:
                        out["other_headers"].append(h)
        except OSError:
            continue
    return out


def _scan_c(path: str, lifecycle_macros: list[str], registrars: list[str],
            registrar_pats: list[str]) -> dict:
    """§3 源码侧函数/宏/注册点扫描。"""
    funcs: list[dict] = []
    callbacks: list[dict] = []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return {"funcs": [], "callbacks": []}
    for i, line in enumerate(lines):
        for mac in lifecycle_macros:
            if re.search(rf"\b{re.escape(mac)}\s*\(", line):
                m = _FUNC_RE.match(line.strip())
                name = m.group("name") if m else ""
                funcs.append({"name": name, "line": i + 1, "kind": "lifecycle_api",
                              "source_of_truth": "MODULE_CREATE", "anchor": mac})
                break
        else:
            m = _FUNC_RE.match(line.strip())
            if m and line.strip().startswith("static"):
                funcs.append({"name": m.group("name"), "line": i + 1,
                              "kind": "internal_static", "source_of_truth": "source",
                              "anchor": ""})
            elif m:
                funcs.append({"name": m.group("name"), "line": i + 1,
                              "kind": "source_public_candidate", "source_of_truth": "source",
                              "anchor": ""})
            for reg in registrars:
                if reg in line:
                    cm = re.search(rf"{re.escape(reg)}\s*\(([^)]*)\)", line)
                    cfunc = ""
                    if cm:
                        args = [a.strip() for a in cm.group(1).split(",")]
                        for a in args:
                            fm = re.search(r"([A-Za-z_]\w*)\s*$", a)
                            if fm and not re.match(r"^(SID|PP|0x\d+|\d+)$", a, re.I):
                                cfunc = fm.group(1)
                    callbacks.append({"registrar": reg, "line": i + 1,
                                      "callback": cfunc, "args_raw": cm.group(1) if cm else ""})
                    break
            for pat in registrar_pats:
                if fnmatch.fnmatch(line.strip().split("(")[0].split()[-1] if "(" in line else "", pat):
                    callbacks.append({"registrar": pat, "line": i + 1,
                                      "callback": "", "args_raw": ""})
                    break
    return {"funcs": funcs, "callbacks": callbacks}


def _parse_swif(swif_files: list[str], module_id: str, module_name: str) -> tuple[str | None, list[dict]]:
    """§3.1 SW-IF public_api 提取：module_id 优先 → module_name 匹配文件名。"""
    chosen: str | None = None
    for p in swif_files:
        base = os.path.basename(p).upper()
        if module_id and module_id.upper() in base:
            chosen = p
            break
    if chosen is None and module_name:
        for p in swif_files:
            if module_name.lower() in os.path.basename(p).lower():
                chosen = p
                break
    if chosen is None:
        return None, []
    funcs: list[dict] = []
    try:
        with open(chosen, "r", encoding="utf-8") as f:
            for i, line in enumerate(f):
                m = _SWIF_FUNC_RE.match(line)
                if m:
                    funcs.append({"name": m.group(1), "line": i + 1, "kind": "public_api",
                                  "source_of_truth": "SW-IF", "anchor": os.path.basename(chosen)})
    except OSError:
        pass
    return chosen, funcs


def _mod_nnn(module_id: str) -> str:
    m = re.search(r"(\d+)", module_id or "")
    return m.group(1).zfill(3) if m else "000"


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify 依赖分析确定性扫描")
    ap.add_argument("--queue", required=True, help="task_sw_ut.json 路径")
    ap.add_argument("--sw-arch-glob", required=True, help="SW-ARCH 主文档 glob（source_files 权威源）")
    ap.add_argument("--sw-if-glob", required=True, help="SW-IF 文档 glob（public_api 权威源）")
    ap.add_argument("--source-root", required=True, help="被测源码根（路径归一化基准）")
    ap.add_argument("--dep-dir", required=True, help="dep-mod-{nnn}.json 输出目录")
    ap.add_argument("--mock-header-pats", required=True, help="mock_headers 通配（逗号分隔）")
    ap.add_argument("--direct-header-pats", required=True, help="direct_headers 通配（逗号分隔）")
    ap.add_argument("--lifecycle-macros", required=True, help="lifecycle 入口识别宏（逗号分隔）")
    ap.add_argument("--callback-registrars", required=True, help="注册点函数（逗号分隔）")
    ap.add_argument("--callback-registrar-pats", required=True, help="注册点通配模式（逗号分隔）")
    ap.add_argument("--module", default=None, help="仅处理/校验该模块", action="append")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}
    try:
        with open(args.queue, "r", encoding="utf-8") as f:
            queue = json.load(f)
    except (OSError, ValueError) as e:
        result["ok"] = False
        result["issues"].append(f"队列读取失败: {e}（先完成 module-list-confirm 步）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    targets = [m for m in (queue.get("modules") or [])
               if not m.get("done") and m.get("status") != "failed"]
    if args.module:
        wanted = set(args.module)
        targets = [m for m in targets if m["module_id"] in wanted]

    mock_pats = [p.strip() for p in args.mock_header_pats.split(",") if p.strip()]
    direct_pats = [p.strip() for p in args.direct_header_pats.split(",") if p.strip()]
    lifecycle_macros = [p.strip() for p in args.lifecycle_macros.split(",") if p.strip()]
    registrars = [p.strip() for p in args.callback_registrars.split(",") if p.strip()]
    registrar_pats = [p.strip() for p in args.callback_registrar_pats.split(",") if p.strip()]
    arch_files = sorted(glob.glob(args.sw_arch_glob, recursive=True))
    swif_files = sorted(glob.glob(args.sw_if_glob))
    os.makedirs(args.dep_dir, exist_ok=True)

    n_missing_sources = 0
    n_gap = 0
    totals = {"modules": 0, "impl_c": 0, "mock_headers": 0, "entries": 0, "obligations": 0}
    for mod in targets:
        mid = mod["module_id"]
        nnn = _mod_nnn(mid)
        files, fallback_note = _resolve_source_files(mod, args.source_root)
        if not files:
            result["issues"].append(f"{mid}: 源文件清单为空（SW-ARCH 未声明且 fallback 未探测到 .c）")
            n_missing_sources += 1
            continue
        inc = _classify_includes(files, mock_pats, direct_pats)
        swif_doc, swif_funcs = (None, [])
        if mod.get("interface_doc") or swif_files:
            swif_doc, swif_funcs = _parse_swif(swif_files, mid, mod.get("module_name", ""))
        entries: list[dict] = list(swif_funcs)
        callbacks: list[dict] = []
        for p in files:
            scan = _scan_c(p, lifecycle_macros, registrars, registrar_pats)
            entries += scan["funcs"]
            callbacks += scan["callbacks"]
        src_pub = [e["name"] for e in entries if e["kind"] == "source_public_candidate"]
        swif_names = {e["name"] for e in swif_funcs}
        gaps = sorted(set(swif_names) ^ set(n for n in src_pub if n not in swif_names)
                      & set(n for n in src_pub if n not in swif_names))
        undocumented = sorted(n for n in src_pub if n not in swif_names)
        obligations = []
        for k, p in enumerate(files, 1):
            obligations.append({
                "obligation_id": f"COV-MOD{nnn}-{k:03d}",
                "source_file": p,
                "function": "N/A",
                "function_type": "file_level_na",
                "source_of_truth": "N/A",
                "interface_ref": f"SW-IF-MOD{nnn}" if swif_doc else "N/A",
                "reachability": "N/A",
                "reachable_via": "",
                "required_paths": [],
                "suggested_scenarios": [],
                "na_reason": "骨架占位：LLM 语义补全后替换为真实函数级义务",
            })
        doc = {
            "module_id": mid,
            "module_name": mod.get("module_name", ""),
            "nnn": nnn,
            "effective_test_scope": mod.get("effective_test_scope", "full"),
            "source_files_impl": files,
            "fallback_note": fallback_note,
            "excluded_source_files": [],
            "mock_headers": inc["mock_headers"],
            "direct_headers": inc["direct_headers"],
            "other_headers": inc["other_headers"],
            "swif_doc": swif_doc,
            "entries": entries,
            "callback_registrations": callbacks,
            "interface_gaps": gaps,
            "undocumented_public_candidates": undocumented,
            "coverage_obligations": obligations,
            "first_pass_coverage_hints": [],
            "changed_api_list": list(mod.get("api_list") or []),
            "changed_source_functions": [],
            "minimal_regression_entries": [],
            "fallback_to_full_reason": "",
        }
        out = os.path.join(args.dep_dir, f"dep-mod-{nnn}.json")
        with open(out, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
        totals["modules"] += 1
        totals["impl_c"] += len(files)
        totals["mock_headers"] += len(inc["mock_headers"])
        totals["entries"] += len(entries)
        totals["obligations"] += len(obligations)

    # 义务完整性硬门：每个 impl .c 至少一条 obligation（骨架态即满足；LLM 补全后复跑仍须满足）
    for mod in targets:
        nnn = _mod_nnn(mod["module_id"])
        p = os.path.join(args.dep_dir, f"dep-mod-{nnn}.json")
        if not os.path.isfile(p):
            continue
        with open(p, "r", encoding="utf-8") as f:
            doc = json.load(f)
        cov = {o["source_file"] for o in doc["coverage_obligations"]}
        missing = [s for s in doc["source_files_impl"] if s not in cov]
        if missing:
            result["ok"] = False
            result["issues"].append(f"{mod['module_id']}: coverage obligations 未覆盖 impl .c: {missing}")
            n_gap += 1

    if n_missing_sources:
        result["ok"] = False
    result["stats"] = {**totals, "missing_sources": n_missing_sources,
                       "obligation_gaps": n_gap, "dep_dir": args.dep_dir}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
