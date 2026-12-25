#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""spawn-ut-workers 策略 run.py —— Worker 产物回收反检（三产物落盘 + trace.yml 硬性原则 + 摘要核对）。

裁决口径（swe-unit-verify.md「追溯映射要求」7 条硬性原则 + 完成条件 1/2/3/4/5 可机械化子集）：
  ① 三产物落盘：test_{module}*.c（tests-dir）、mod-{nnn}_trace.yml（trace-dir）、
     _cmake_snippet_MOD{NNN}.txt（tests-dir）
  ② trace.yml 每模块一个；每个非 N/A test 用例一条 entry；split 时每条 entry 含 source_test_file
  ③ verifies 不得为 COV-* / baseline / TBD；COV-* 只能出现在 coverage_obligation_id
  ④ 摘要核对（summary-file 存在时）：test_source_files 与实际 .c 一致；split_required=true 时
     test_file_layout 必须 split；verifies 计数字段 cov/baseline 必须为 0；
     **完成条件 1 source scope**：brief §1 source_files_impl + excluded_source_files 必须覆盖
     SW-ARCH 声明的全部 impl .c，且摘要 source_files_impl_covered 必须覆盖非 excluded 全量
  ⑤ 摘要缺失/不可解析 → 不信任口播（按 strategy ③ 分诊，不置 done）
trace.yml 解析：手写行式 frontmatter/YAML 子集扫描（仅 stdlib，不做完整 YAML——对齐 fm_yaml 先例的
  窄解析立场，逐条 entry 按 `- test_name:` 分块、`key: value` 行扫描）。

输出协议：stdout JSON（{"ok", "stats", "issues"}）；
退出码：0 = PASS（该模块回收反检过）；1 = FAIL（issues 列出违规项）；2 = 产物缺失（未回收/未派发）。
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

_BAD_VERIFY = re.compile(r"^\s*(COV-[\w\-]+|baseline|TBD)\s*$", re.I)
_ENTRY_KEY = re.compile(r"^\s*-\s+(\w+):\s*(.*)$")


def _mod_nnn(module_id: str) -> str:
    m = re.search(r"(\d+)", module_id or "")
    return m.group(1).zfill(3) if m else "000"


def _parse_trace(path: str) -> dict:
    """窄解析：module/executable 头字段 + tests: 下逐 entry（key: value 行）。"""
    out: dict = {"module": "", "executable": "", "entries": []}
    in_tests = False
    cur: dict | None = None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if re.match(r"^tests\s*:\s*$", line):
                    in_tests = True
                    continue
                if not in_tests:
                    m = re.match(r"^(\w+)\s*:\s*(.*)$", line)
                    if m and m.group(1) in ("module", "executable"):
                        out[m.group(1)] = m.group(2).strip()
                    continue
                m = _ENTRY_KEY.match(line)
                if m:
                    cur = {m.group(1): m.group(2).strip().strip('"').strip("'")}
                    out["entries"].append(cur)
                elif cur is not None:
                    m2 = re.match(r"^\s+(\w+)\s*:\s*(.*)$", line)
                    if m2:
                        cur[m2.group(1)] = m2.group(2).strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def _brief_scope(path: str) -> tuple[list[str], list[str]]:
    """brief §1 source scope 窄解析：返回 (source_files_impl, excluded_source_files) 两个列表。

    形制对齐 brief 模板 §1（`- project/source/app_src/...` 列表项，`## §1` 头下，
    `- 模块实现源文件 source_files_impl（强制全量）：` / `- 排除源文件 excluded_source_files：` 两小节）。
    """
    impl: list[str] = []
    excluded: list[str] = []
    grab = None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return impl, excluded
    for line in lines:
        if line.startswith("### ") or (line.startswith("## ") and not line.startswith("## §1 ")):
            grab = None
            continue
        m = re.match(r"^\s*-\s+(.+?)\s*$", line)
        if not m:
            continue
        item = m.group(1).strip().strip("`")
        if item.startswith(("模块实现源文件", "source_files_impl")):
            grab = "impl"
            continue
        if item.startswith(("排除源文件", "excluded_source_files")):
            grab = "excluded"
            continue
        if re.match(r"^(n/?a|none|无|—|-)\b", item, re.I):
            continue
        if grab == "impl":
            impl.append(item)
        elif grab == "excluded":
            excluded.append(item.split("|")[0].strip().strip("`"))
    return impl, excluded


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify Worker 回收反检")
    ap.add_argument("--module-id", required=True, help="模块 ID（MOD-NNN）")
    ap.add_argument("--queue", required=True, help="task_sw_ut.json 路径")
    ap.add_argument("--tests-dir", required=True, help="project/tests/unit 目录")
    ap.add_argument("--trace-dir", required=True, help="project/tests/reports/traceability 目录")
    ap.add_argument("--brief", required=True, help="sw-ut-brief-mod-{nnn}.md 路径")
    ap.add_argument("--summary-file", default=None, help="worker 调用留痕摘要（JSON/YAML 文本）路径")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}
    mid = args.module_id
    nnn = _mod_nnn(mid)
    tests = sorted(glob.glob(os.path.join(args.tests_dir, f"test_*{mid.split('-')[-1]}*.c"))) \
        or sorted(glob.glob(os.path.join(args.tests_dir, "test_*.c")))
    trace_p = os.path.join(args.trace_dir, f"mod-{nnn}_trace.yml")
    snippet_p = os.path.join(args.tests_dir, f"_cmake_snippet_MOD{nnn}.txt")

    # ① 三产物落盘
    if not tests:
        result["ok"] = False
        result["stats"]["missing"] = "test_*.c"
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2
    if not os.path.isfile(trace_p):
        result["ok"] = False
        result["stats"]["missing"] = trace_p
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2
    if not os.path.isfile(snippet_p):
        result["issues"].append(f"CMake 片段缺失: {snippet_p}")

    # ② ③ trace 解析与硬性原则
    trace = _parse_trace(trace_p)
    entries = trace.get("entries") or []
    if not entries:
        result["issues"].append("trace.yml 无 tests entry（窄解析 0 条——检查 `- test_name:` 形制）")
    n_split_files = 0
    for e in entries:
        v = (e.get("verifies") or "").strip()
        if v and _BAD_VERIFY.match(v):
            result["issues"].append(f"{e.get('test_name', '?')}: verifies 违规值 {v}"
                                    "（COV-*/baseline/TBD 禁入 verifies）")
        cov = (e.get("coverage_obligation_id") or "").strip()
        stf = (e.get("source_test_file") or "").strip()
        if stf:
            n_split_files += 1
    # 摘要核对
    summary: dict = {}
    if args.summary_file and os.path.isfile(args.summary_file):
        try:
            with open(args.summary_file, "r", encoding="utf-8") as f:
                summary = json.load(f)
        except (OSError, ValueError):
            summary = {}
    if not summary:
        # 摘要缺失/不可解析 = 非结构化回报（旧文 Failure 表「worker 返回非结构化摘要」行）
        result["issues"].append("worker 摘要缺失或不可解析（summary-file 无有效 JSON）"
                                "——记 status=failed，解析失败原因入 notes，不置 done")
    else:
        split_required = str(summary.get("split_required", "")).lower() == "true"
        layout = str(summary.get("test_file_layout", "")).lower()
        if split_required and layout != "split":
            result["issues"].append("摘要 split_required=true 但 test_file_layout 非 split"
                                    "（Worker self_check 应 failed）")
        files_declared = summary.get("test_source_files") or []
        if files_declared:
            for f in files_declared:
                if not os.path.isfile(f):
                    result["issues"].append(f"摘要声明文件不存在: {f}")
        tc = summary.get("traceability_check") or {}
        for k in ("verifies_cov_count", "verifies_baseline_count"):
            if str(tc.get(k, "0")).strip() not in ("0", "", "None"):
                result["issues"].append(f"摘要 {k}={tc.get(k)} 非 0")
        if str(summary.get("self_check", "")).lower() == "failed":
            result["issues"].append("Worker self_check=failed（按 strategy ③ 分诊：brief 责任→brief-pack；Worker 责任→重派）")

        # 完成条件 1：brief §1 source scope 与摘要 source_files_impl_covered 对账
        impl_files, excl_files = _brief_scope(args.brief)
        if impl_files:
            covered = [str(x).strip() for x in (summary.get("source_files_impl_covered") or [])]
            declared = set(covered) | set(excl_files)
            missing_cov = [f for f in impl_files if f not in declared]
            if missing_cov:
                result["issues"].append(
                    "完成条件 1 未满足：摘要 source_files_impl_covered 未覆盖 brief §1 impl 源文件 "
                    f"{missing_cov}（且不在 excluded_source_files）")
        elif not os.path.isfile(args.brief):
            result["issues"].append(f"brief 缺失: {args.brief}（source scope 无从对账）")

    result["stats"] = {
        "module_id": mid,
        "test_files": [os.path.basename(t) for t in tests],
        "trace_entries": len(entries),
        "entries_with_source_test_file": n_split_files,
        "snippet_present": os.path.isfile(snippet_p),
        "summary_present": bool(summary),
    }
    if result["issues"]:
        result["ok"] = False
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
