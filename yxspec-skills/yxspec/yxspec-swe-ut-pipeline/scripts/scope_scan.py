#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan-confirm 策略 run.py —— 模块表提取 + test-scope 决策 + 队列落盘（含远端运行参数）。

同源拷贝自 steps/commands/coding/swe-unit-verify/steps/module-list-confirm/strategies/scope/
table-extract/scripts/scope_scan.py（逐字，guide 03 §二「附件随 cell 自包含，共享即各自持副本」）。
**唯一差异（本命令专属扩展）**：--app-branch / --repo-url / --repo-dir —— 旧源
skills/coding/swe-ut-pipeline SKILL.md §2 明文「--app-branch（基线无默认分支；未配置时必填）」
与 issue 模板明文「REPO_URL（基线不内置 git 服务器地址/账号）」；本命令随队列落盘进
`run_parameters`，供 remote-dispatch 步渲染 issue prompt 时权威取值（远端 Worker 侧 checkout
与 app_src submodule 切分支都要用）。三者均为显式参数、无魔法默认值；缺失由前置门
scripts/gate_check.py rc=1 停步（本脚本不代填）。因多了这三个参数，与 swe-unit-verify 那份同名
不同哈希——不构成同源拷贝对（check_copy_sync 只对同名同哈希建对），两侧各自维护。
其余判定与 swe-unit-verify 逐字一致——两条命令共用同一确定性实现。

旧单体收编（swe-unit-verify.md）：
  Gate Check 三门（旧文 §Gate Check 逐字）：
    Gate 1: project/source/ 下存在 .c 源文件        → 否则「编码未完成，请先执行 /yxspec:swe-coding-do」
    Gate 2: project/specs/sw-arch/sw-arch-*.md 存在 → 否则「软件架构设计文档未完成，请先执行 /yxspec:swe-arch」
    Gate 3: project/tests/CMakeLists.txt 存在       → 否则「测试框架未初始化，请先手动搭建 project/tests/ 基础设施」
    Gate 3 追加基建探测（ISS-033，与文件存在性同批复判，不代替文件存在性）：
      只做「可执行 / 路径可解析」判定，不编译、不联网、不创建目录：
        cmake 可执行（≥ 版本下限，--cmake-min，默认 3.16）
        ctest 可执行（与 cmake 同源分发，一并探测，避免 Gate 3 过而 Step 7 ctest 才失败）
        Unity 根可解析且含 ${UNITY_ROOT}/src/unity.h
      Unity 根解析顺序 = -DUNITY_ROOT 注入 > 环境变量 UNITY_ROOT > 默认 /opt/test-frameworks/Unity
        （与业务 project/tests/CMakeLists.txt 一致，shell 侧按「环境变量 → 默认」解析；本轮拟用
         -DUNITY_ROOT=<path> 注入时须先把同一路径导出为 UNITY_ROOT 再探测，保证与 CMake 取值同源）
        任一缺失 → GATE3=BLOCK，报告「缺什么 + 装什么 + 命令」三要素后停止，不进入 Step 1 清单确认。
      开关 --probe-env / --no-probe-env：默认探测并 BLOCK；显式 --no-probe-env 时仅打印探测行、
      GATE3 恒 PASS（工具链不在本机装载的 CI/开发机逃生门），缺失项仍原样可见（不静默）。
  Step 1 模块清单提取规则（旧文 §1 逐字）：
    - 只以 project/specs/sw-arch/sw-arch-*.md 为模块清单权威来源
    - 识别模块设计表/软件模块分解表/模块清单，提取 module_id/module_name/baseline_action/
      module_type/source_files(source_hint)/interface_doc
    - baseline_action 允许值 new/evolve/reuse/delete/deprecated；缺失标 unknown 且默认不进目标清单，
      除非用户显式 --module 指定（且必须记 arch_metadata_gap）
    - status 不作过滤条件
  Step 1 过滤：baseline_action ∈ {evolve,new}（--scope 默认）；--module 单选
  Step 1 测试范围决策：--test-scope 默认 auto：new→full、evolve→changed-api-lite；
    显式 full 强制；new + changed-api-lite → 自动降级 full 记 scope_override_reason
  Step 2 断点续传：队列已存在 → done 行保留（模块集一致）；漂移 rc=2 停步
    （旧 task_sw_ut.md 列名逐字保留，本仓对齐 task_sw_ddd.json 先例落 JSON）

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）；
退出码：0 = PASS（gate 过 + 队列落盘）；1 = FAIL（gate 项缺失 / SW-ARCH 无模块表）；2 = 队列模块集漂移待裁决。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# ── Gate 3 基建探测常量（ISS-033；默认值可由 --unity-root / --cmake-min 覆盖）
_UNITY_ROOT_DEFAULT = "/opt/test-frameworks/Unity"
_CMAKE_MIN_DEFAULT = "3.16"
# 缺失处置映射（旧文「缺失处置映射」表逐字；BLOCK 报告必须含「缺什么 + 装什么 + 命令」三要素）
_MISSING_FIX = {
    "cmake": ("CMake ≥{ver}（含 ctest）",
              "Debian/Ubuntu：`sudo apt install -y cmake`；"
              "Windows MSYS2 UCRT64：`pacman -S --needed mingw-w64-ucrt-x86_64-cmake`"),
    "ctest": ("CMake ≥{ver}（ctest 随 cmake 分发）",
              "同上（安装 cmake 即得 ctest）"),
    "Unity": ("Unity 源码（ThrowTheSwitch）",
              "系统级：`sudo mkdir -p /opt/test-frameworks && sudo git clone --depth 1 "
              "https://github.com/ThrowTheSwitch/Unity.git /opt/test-frameworks/Unity`；"
              "项目内：`git clone --depth 1 https://github.com/ThrowTheSwitch/Unity.git "
              "project/tests/third_party/Unity && export UNITY_ROOT=$(pwd)/project/tests/third_party/Unity`"),
}
# 非门禁项（后段依赖，Gate 3 不阻塞）：CMock（+ Ruby ≥2.7）→ Step 6/7 generate_mocks；lcov → Step 7 覆盖率
_NON_GATE_DEPS = {
    "cmock": ("CMock + Ruby ≥2.7",
              "`sudo apt install -y ruby ruby-dev && sudo git clone --depth 1 --recurse-submodules "
              "https://github.com/ThrowTheSwitch/CMock.git /opt/test-frameworks/CMock && "
              "export CMOCK_ROOT=/opt/test-frameworks/CMock`"),
    "lcov": ("lcov", "`sudo apt install -y lcov`（gcov 随 gcc）"),
}

# markdown 表格行解析：| a | b | ... |
_ROW_RE = re.compile(r"^\s*\|(.+)\|\s*$")
_SEP_RE = re.compile(r"^\s*\|[\s:|-]+\|\s*$")   # markdown 表分隔行 |---|:---:|---|


def _norm(s: str) -> str:
    """表格单元格归一：去粗体/斜体/反引号/首尾空白。"""
    t = (s or "").strip().strip("`").strip("*").strip("_").strip()
    return re.sub(r"\s+", " ", t)


def _split_row(line: str) -> list[str]:
    m = _ROW_RE.match(line)
    if not m:
        return []
    return [_norm(c) for c in m.group(1).split("|")]


def _column_alias(keys: list[str], wanted: list[str]) -> str | None:
    """wanted 词表中命中 keys 任一别名 → 返回首个命中词（按词表优先序）。"""
    low = [k.lower() for k in keys]
    for w in wanted:
        if w.lower() in low:
            return w
    return None


def _parse_cell_list(cell: str) -> list[str]:
    """源文件单元格展开：<br>、;、空格分隔的多文件 + role=xxx 前缀剥离。"""
    if not cell or cell.upper() in ("N/A", "NA", "—", "-"):
        return []
    parts = re.split(r"<br\s*/?>|;|,,|\s{2,}", cell)
    out = []
    for p in parts:
        t = p.strip().strip(",").strip()
        t = re.sub(r"(?i)\brole\s*=\s*\w+\s*[:：]?\s*", "", t).strip()
        if t and t.lower() not in ("n/a", "na", "—", "-", "todo", "tbd"):
            out.append(t)
    return out


def _extract_modules(arch_files: list[str], columns_cfg: str) -> tuple[list[dict], list[str]]:
    """扫描 SW-ARCH 全部主文档的模块设计表 → 模块行列表（零臆造：只抄命中词表列）。"""
    aliases = [c.strip() for c in columns_cfg.split(",") if c.strip()]
    # 词表 → 语义字段映射（命中任一别名即认列；顺序即优先级）
    field_map = {
        "module_id": ["module_id", "模块ID", "模块ID", "模块编号", "id"],
        "module_name": ["module_name", "模块名", "模块名称"],
        "baseline_action": ["baseline_action", "基线动作"],
        "module_type": ["module_type", "类型", "模块类型"],
        "source_files": ["source_files", "source_files_impl", "实现文件", "源文件", "source_hint", "module_path"],
        "interface_doc": ["interface_doc", "接口文档"],
    }
    modules: list[dict] = []
    seen_ids: set[str] = set()
    for path in arch_files:
        try:
            with open(path, "r", encoding="utf-8") as f:
                lines = f.readlines()
        except OSError as e:
            continue
        i = 0
        while i < len(lines):
            header = _split_row(lines[i])
            if len(header) >= 3 and i + 1 < len(lines) and _SEP_RE.match(lines[i + 1]):
                colidx: dict[str, int] = {}
                for field, wanted in field_map.items():
                    w = _column_alias(header, wanted)
                    if w is not None:
                        colidx[field] = header.index(w)
                # 至少认出 module_id 与 module_name 才认为是模块设计表
                if "module_id" in colidx or "module_name" in colidx:
                    j = i + 2
                    while j < len(lines) and _ROW_RE.match(lines[j]):
                        cells = _split_row(lines[j])
                        row = {}
                        for field, idx in colidx.items():
                            if idx < len(cells):
                                row[field] = cells[idx]
                        mid = row.get("module_id") or ""
                        mname = row.get("module_name") or ""
                        if (mid or mname) and not re.match(r"^(#|\*{2,}|注[:：]?)$", mid):
                            mid = mid or mname
                            key = f"{path}::{mid}"
                            if key not in seen_ids:
                                seen_ids.add(key)
                                row["module_id"] = mid
                                row["_arch_file"] = path
                                row["_line"] = j + 1
                                modules.append(row)
                        j += 1
                    i = j
                    continue
            i += 1
    return modules, []


def _decide_scope(baseline_action: str, test_scope_arg: str) -> tuple[str, str]:
    """test-scope 决策（旧文 §1 逐字）。返回 (effective_test_scope, scope_override_reason)。"""
    ba = (baseline_action or "unknown").lower()
    if test_scope_arg == "full":
        return "full", ""
    if test_scope_arg == "changed-api-lite":
        if ba == "new":
            return "full", "baseline_action=new 不适用 changed-api-lite，自动降级 full"
        return "changed-api-lite", ""
    # auto
    if ba == "new":
        return "full", ""
    return "changed-api-lite", ""


def _cmake_version_ok(raw: str, minimum: str) -> bool:
    """cmake/ctest --version 首行 `cmake version X.Y.Z` → 与下限比较（不满足即视为不可用）。"""

    def _nums(s: str) -> tuple[int, ...]:
        return tuple(int(x) for x in re.findall(r"\d+", s)[:3])

    got, want = _nums(raw), _nums(minimum)
    if not got:
        return False
    return got >= want


def _probe_substrate(unity_root: str, cmake_min: str) -> dict:
    """Gate 3 基建探测（ISS-033）：只判「可执行 / 路径可解析」，不编译、不联网、不创建目录。"""
    probe: dict = {"cmake": None, "ctest": None, "unity_root": unity_root, "unity_header": None,
                   "missing": [], "lines": [], "non_gate_missing": []}

    for tool in ("cmake", "ctest"):
        exe = shutil.which(tool)
        if not exe:
            probe[tool] = "MISSING"
            probe["missing"].append(tool)
            probe["lines"].append(f"MISSING  {tool}（Gate 3 必需）")
            continue
        try:
            cp = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=30)
            first = (cp.stdout or cp.stderr or "").splitlines()[0].strip() if (cp.stdout or cp.stderr) else ""
        except (OSError, subprocess.SubprocessError):
            first = ""
        if cp.returncode != 0 or not first or not _cmake_version_ok(first, cmake_min):
            probe[tool] = "MISSING"
            probe["missing"].append(tool)
            probe["lines"].append(f"MISSING  {tool}（Gate 3 必需，需 ≥{cmake_min}）")
        else:
            probe[tool] = first
            probe["lines"].append(f"OK  {tool}: {first}")

    header = os.path.join(unity_root, "src", "unity.h")
    probe["unity_header"] = header
    if os.path.isfile(header):
        probe["lines"].append(f"OK  Unity: {header}")
    else:
        probe["missing"].append("Unity")
        probe["lines"].append(f"MISSING  Unity: {header}（Gate 3 必需）")

    # 非门禁项：只记录缺失，不阻塞（旧文 ISS-033「明确不加门禁」）
    if not shutil.which("lcov"):
        probe["non_gate_missing"].append("lcov")
    cmock_root = os.environ.get("CMOCK_ROOT", "/opt/test-frameworks/CMock")
    if not os.path.isfile(os.path.join(cmock_root, "src", "cmock.h")):
        probe["non_gate_missing"].append("cmock")
    probe["gate3"] = "PASS" if not probe["missing"] else "BLOCK"
    return probe


def _gate3_issues(probe: dict, cmake_min: str) -> list[str]:
    """BLOCK 报告三要素：缺什么 + 装什么 + 命令（旧文「缺失处置映射」表逐字）。"""
    out = ["Gate 3 基建探测 BLOCK（ISS-033，与文件存在性同批复判）："]
    for item in probe["missing"]:
        what, cmd = _MISSING_FIX.get(item, ("未知", ""))
        out.append(f"  缺：{item} → 装：{what.format(ver=cmake_min)} → 命令：{cmd}")
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-unit-verify gate 三门 + 模块清单提取 + 队列落盘")
    ap.add_argument("--source-c-glob", required=True, help="gate 项 1：.c 源文件 glob")
    ap.add_argument("--sw-arch-glob", required=True, help="gate 项 2 + 模块清单源：SW-ARCH 主文档 glob")
    ap.add_argument("--tests-cmake", required=True, help="gate 项 3：project/tests/CMakeLists.txt 路径")
    ap.add_argument("--module-columns", required=True, help="模块表列名识别词表（逗号分隔，含中文别名）")
    ap.add_argument("--baseline-actions", required=True, help="baseline_action 允许值（逗号分隔）")
    ap.add_argument("--target-actions", required=True, help="默认过滤集（逗号分隔；--scope 可覆盖）")
    ap.add_argument("--queue-out", required=True, help="task_sw_ut.json 输出路径")
    ap.add_argument("--module", default=None, help="仅保留该模块（可多次传入）", action="append")
    ap.add_argument("--scope", default=None, help="baseline_action 过滤集（逗号分隔；缺省用 --target-actions）")
    ap.add_argument("--test-scope", default="auto", help="auto | full | changed-api-lite")
    ap.add_argument("--api", action="append", default=None, help="changed-api-lite 手动指定接口（可重复）")
    ap.add_argument("--probe-env", dest="probe_env", action="store_true", default=True,
                    help="Gate 3 基建可用性探测（ISS-033；默认开：任一缺失即 BLOCK 停步）")
    ap.add_argument("--no-probe-env", dest="probe_env", action="store_false",
                    help="关闭 Gate 3 基建探测（仅打印探测行，GATE3 恒 PASS；缺件仍原样可见）")
    ap.add_argument("--unity-root", default=os.environ.get("UNITY_ROOT") or _UNITY_ROOT_DEFAULT,
                    help="Unity 根（解析顺序：-DUNITY_ROOT 注入 > UNITY_ROOT > 默认 %s）" % _UNITY_ROOT_DEFAULT)
    ap.add_argument("--cmake-min", default=_CMAKE_MIN_DEFAULT, help="cmake/ctest 版本下限（默认 %s）" % _CMAKE_MIN_DEFAULT)
    ap.add_argument("--app-branch", default=None,
                    help="远端 app_src 分支（旧源 §2：基线无默认，未配置时必填；随队列 run_parameters 落盘）")
    ap.add_argument("--repo-url", default=None,
                    help="远端业务仓地址（旧源 issue 模板 REPO_URL：基线不内置；随队列 run_parameters 落盘）")
    ap.add_argument("--repo-dir", default=None,
                    help="checkout 后工作仓目录名（缺省取 repo_url 末段）")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}

    # ── gate 三门（旧文 Gate Check 逐字；任一不过 rc=1）
    gate = {"c_sources": sorted(glob.glob(args.source_c_glob, recursive=True)),
            "sw_arch": sorted(glob.glob(args.sw_arch_glob, recursive=True)),
            "tests_cmake": args.tests_cmake if os.path.isfile(args.tests_cmake) else None}
    if not gate["c_sources"]:
        result["ok"] = False
        result["issues"].append("Gate 1 失败：project/source/ 下无 .c 源文件——编码未完成，请先执行 /yxspec:swe-coding-do")
    if not gate["sw_arch"]:
        result["ok"] = False
        result["issues"].append("Gate 2 失败：未找到 SW-ARCH 文档——软件架构设计文档未完成，请先执行 /yxspec:swe-arch")
    if gate["tests_cmake"] is None:
        result["ok"] = False
        result["issues"].append("Gate 3 失败：project/tests/CMakeLists.txt 不存在——测试框架未初始化，请先手动搭建 project/tests/ 基础设施")

    # ── Gate 3 基建可用性探测（ISS-033，与文件存在性同批复判，不代替文件存在性）
    probe = _probe_substrate(args.unity_root, args.cmake_min)
    if args.probe_env and probe["gate3"] == "BLOCK":
        result["ok"] = False
        result["issues"].extend(_gate3_issues(probe, args.cmake_min))
    elif probe["gate3"] == "BLOCK":
        result["issues"].append(
            "提示（--no-probe-env，不阻塞）：Gate 3 基建探测 GATE3=BLOCK，缺失 "
            f"{probe['missing']}——后续 Step 6/7 将在编译或覆盖率采集期显式失败")

    if not result["ok"]:
        result["stats"] = {"gate3_probe": {"gate3": probe["gate3"], "missing": probe["missing"],
                                           "unity_root": probe["unity_root"],
                                           "missing_lines": probe["lines"],
                                           "non_gate_missing": probe["non_gate_missing"]}}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    # ── 模块表提取（旧文 §1：SW-ARCH 唯一权威）
    modules, _ = _extract_modules(gate["sw_arch"], args.module_columns)
    if not modules:
        result["ok"] = False
        result["issues"].append(f"SW-ARCH 模块表提取为 0 行（{len(gate['sw_arch'])} 份文档均未识别出模块设计表）——检查 §6 模块清单表列名")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    allowed = [a.strip().lower() for a in args.baseline_actions.split(",") if a.strip()]
    target = [a.strip().lower() for a in (args.scope or args.target_actions).split(",") if a.strip()]
    only = [m.strip() for m in (args.module or []) if m.strip()]

    rows: list[dict] = []
    n_unknown_gap = 0
    for mod in modules:
        mid = mod.get("module_id", "")
        mname = mod.get("module_name", "")
        ba_raw = _norm(mod.get("baseline_action", "")).lower()
        ba = ba_raw if ba_raw in allowed else "unknown"
        if only:
            if mid not in only:
                continue
            if ba == "unknown":
                n_unknown_gap += 1
        elif ba not in target:
            continue
        scope, override_reason = _decide_scope(ba, args.test_scope)
        rows.append({
            "module_id": mid,
            "module_name": mname,
            "baseline_action": ba,
            "arch_metadata_gap": ba == "unknown",
            "module_type": _norm(mod.get("module_type", "")),
            "source_files_declared": _parse_cell_list(mod.get("source_files", "")),
            "interface_doc": _norm(mod.get("interface_doc", "")),
            "arch_file": mod.get("_arch_file", ""),
            "arch_line": mod.get("_line", 0),
            "effective_test_scope": scope,
            "scope_override_reason": override_reason,
            "api_list": list(args.api or []),
            "function_count": 0,
            "status": "pending",
            "test_count": 0,
            "ut_start": None,
            "ut_done_at": None,
            "duration": None,
            "done": False,
            "notes": "",
        })
    if not rows:
        result["ok"] = False
        result["issues"].append(
            f"过滤后目标模块为 0（全部 {len(modules)} 模块 baseline_action 不在 "
            f"[{','.join(target)}]；用 --module 显式指定可带 unknown 进入）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    # ── 断点续传（旧文 Step 2 收编为 JSON 队列 done 标志）
    prev_done: dict[str, dict] = {}
    if os.path.exists(args.queue_out):
        try:
            with open(args.queue_out, "r", encoding="utf-8") as f:
                for m in (json.load(f).get("modules") or []):
                    if m.get("done"):
                        prev_done[m.get("module_id", "")] = m
        except (OSError, ValueError):
            prev_done = {}
    if prev_done:
        prev_ids = set(prev_done)
        new_ids = {r["module_id"] for r in rows}
        if not prev_ids <= new_ids:
            result["ok"] = False
            result["issues"].append(
                f"队列模块集漂移：已 done 的 {sorted(prev_ids - new_ids)} 不在本轮目标清单——"
                "请裁决（重置队列或改回 --scope/--module）")
            result["stats"] = {"drift": sorted(prev_ids - new_ids)}
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 2
        for r in rows:
            if r["module_id"] in prev_done:
                r["done"] = True
                r["status"] = "done"
                for k in ("test_count", "ut_start", "ut_done_at", "duration", "function_count"):
                    if prev_done[r["module_id"]].get(k) is not None:
                        r[k] = prev_done[r["module_id"]][k]

    os.makedirs(os.path.dirname(args.queue_out) or ".", exist_ok=True)
    repo_dir = (args.repo_dir or "").strip()
    repo_url = (args.repo_url or "").strip()
    if not repo_dir and repo_url:
        repo_dir = repo_url.rstrip("/").rstrip(".git").rsplit("/", 1)[-1]
    run_parameters = {
        "app_branch": (args.app_branch or "").strip(),
        "repo_url": repo_url,
        "repo_dir": repo_dir,
        "probe_env": bool(args.probe_env),
        # 远端执行面提示：G3（daemon 在线）/G4（agent idle）由 remote-dispatch 步派发前同批探测
        "remote_gates_owner": "remote-dispatch",
    }
    with open(args.queue_out, "w", encoding="utf-8") as f:
        json.dump({"run_parameters": run_parameters, "modules": rows}, f, ensure_ascii=False, indent=2)

    result["stats"] = {
        "gate_passed": True,
        "c_sources": len(gate["c_sources"]),
        "sw_arch_docs": len(gate["sw_arch"]),
        "module_total": len(modules),
        "target_total": len(rows),
        "full_scope": sum(1 for r in rows if r["effective_test_scope"] == "full"),
        "lite_scope": sum(1 for r in rows if r["effective_test_scope"] == "changed-api-lite"),
        "scope_overrides": sum(1 for r in rows if r["scope_override_reason"]),
        "arch_metadata_gaps": sum(1 for r in rows if r["arch_metadata_gap"]) + n_unknown_gap,
        "done_kept": sum(1 for r in rows if r["done"]),
        "gate3_probe": {"gate3": probe["gate3"], "missing": probe["missing"],
                        "unity_root": probe["unity_root"], "missing_lines": probe["lines"],
                        "non_gate_missing": probe["non_gate_missing"],
                        "enforced": bool(args.probe_env)},
        "queue_out": args.queue_out,
        "run_parameters": run_parameters,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
