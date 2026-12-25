#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan-confirm 策略 run.py（前置门） —— 编码契约门 G2 + 框架根探测 G5 + 运行参数门。

旧源收编（skills/coding/swe-ut-pipeline/SKILL.md §3 前置条件 Gate Check 逐字）：
  G1: project/source/app_src 下存在 .c 源文件               → 否则「编码未完成」（本脚本判，rc=1）
  G2: 编码契约任一存在（两条路线并列，源 §3 逐字）：
        历史 MDG 路线   project/specs/sw-mdg/sw-mdg-*-index-simple.md
        基线编码路线    coding-plan 批次 plan/ 产物（swe-coding-plan 直接承接 swe-arch-if）
      → 两路线皆无「编码契约未完成」（本脚本判，rc=1）
  G5: project/tests/CMakeLists.txt 存在                     → 否则「测试框架未初始化」
      （框架根对远端执行面而言在 Worker 侧；协调器侧只判「存在性是否可判」——
       路径不存在且 --framework-root-optional 时记为 MISSING 不阻塞，仍原样打印）
  G3/G4（multica daemon 在线 / agent idle）不在本脚本判——远端执行面前提，由 remote-dispatch 步
    在派发前同批探测（见该步 strategy.md）。
  --app-branch / --repo-url 门：源 §2 明文「基线无默认分支」/「基线不内置 git 服务器地址账号」，
    未配置即本脚本 rc=1 停步——不得凭记忆填一个分支名或仓库地址。

与 swe-unit-verify 的 table-extract 分工：本脚本只判上述门与运行参数，**模块表提取与 test-scope
决策仍走 scope_scan.py**（逐字同源拷贝，两条命令共用同一确定性实现）。

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）；
退出码：0 = PASS（全部门过）；1 = FAIL（issues 即阻塞原因话术）；3 = 参数错误。
仅 stdlib；不编译、不联网、不创建目录。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

EXIT_USAGE = 3


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-ut-pipeline 协调器侧门（G1/G2/G5 + 运行参数）")
    ap.add_argument("--source-c-glob", required=True, help="G1：.c 源文件 glob")
    ap.add_argument("--coding-contract-globs", required=True,
                    help="G2：编码契约 glob 列表（逗号分隔；任一路线命中即 PASS）")
    ap.add_argument("--tests-cmake", required=True, help="G5：project/tests/CMakeLists.txt 路径")
    ap.add_argument("--app-branch", default=None, help="源 §2 --app-branch（基线无默认，未配即 FAIL）")
    ap.add_argument("--repo-url", default=None, help="源 issue 模板 REPO_URL（基线不内置，未配即 FAIL）")
    ap.add_argument("--repo-dir", default=None, help="源 issue 模板 REPO_DIR（缺省取 repo_url 末段）")
    ap.add_argument("--framework-root-optional", dest="framework_optional",
                    action="store_true", default=True,
                    help="G5 框架根缺失不阻塞（默认；远端执行面在 Worker 侧）")
    ap.add_argument("--no-framework-root-optional", dest="framework_optional", action="store_false",
                    help="G5 框架根缺失即阻塞（本地执行面/需先搭 framework 时用）")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    result: dict = {"ok": True, "stats": {}, "issues": []}

    # ── G1 编码未完成
    c_sources = sorted(glob.glob(args.source_c_glob, recursive=True))
    if not c_sources:
        result["ok"] = False
        result["issues"].append(
            f"G1 失败：{args.source_c_glob} 下无 .c 源文件——编码未完成，请先执行 /yxspec:swe-coding-do")

    # ── G2 编码契约（两条路线并列；源 §3 逐字）
    globs = [g.strip() for g in args.coding_contract_globs.split(",") if g.strip()]
    contract_hits: dict[str, list[str]] = {}
    for g in globs:
        hits = sorted(glob.glob(g, recursive=True))
        contract_hits[g] = hits
    if not any(contract_hits.values()):
        result["ok"] = False
        result["issues"].append(
            "G2 失败：未找到任何编码契约（历史 MDG 路线 "
            f"{globs[0] if globs else '-'} 或基线编码路线 coding-plan 批次 plan/ 产物均无）"
            "——编码契约未完成，请先执行 /yxspec:swe-coding-plan")

    # ── G5 测试框架
    cmake_present = os.path.isfile(args.tests_cmake)
    if not cmake_present:
        msg = (f"G5：测试框架入口 {args.tests_cmake} 在协调器本机不存在"
               "（远端执行面在 Worker 侧，框架根随远端工作区）")
        if args.framework_optional:
            result["issues"].append(msg + "——记录不阻塞（--framework-root-optional 默认开）")
        else:
            result["ok"] = False
            result["issues"].append(msg + "——测试框架未初始化，请先搭建 project/tests/ 基础设施")

    # ── 运行参数门（源 §2 明文「基线无默认」）
    app_branch = (args.app_branch or "").strip()
    repo_url = (args.repo_url or "").strip()
    if not app_branch:
        result["ok"] = False
        result["issues"].append(
            "运行参数门失败：--app-branch 未配置——源 §2 明文「基线无默认分支，未配置时必填」；"
            "请先向用户取得 app_src 分支名")
    if not repo_url:
        result["ok"] = False
        result["issues"].append(
            "运行参数门失败：--repo-url 未配置——源 issue 模板明文「基线不内置 git 服务器地址/账号」；"
            "请先向用户取得业务仓地址")
    repo_dir = (args.repo_dir or "").strip()
    if not repo_dir and repo_url:
        repo_dir = repo_url.rstrip("/").rstrip(".git").rsplit("/", 1)[-1]

    result["stats"] = {
        "gate1_c_sources": len(c_sources),
        "gate2_contract_hits": {g: len(h) for g, h in contract_hits.items()},
        "gate2_contract_files": [h for hs in contract_hits.values() for h in hs][:5],
        "gate5_tests_cmake": cmake_present,
        "gate5_enforced": not args.framework_optional and not cmake_present,
        "run_parameters": {"app_branch": app_branch, "repo_url": repo_url, "repo_dir": repo_dir},
        "note": "G3（daemon 在线）/G4（agent idle）由 remote-dispatch 步派发前同批探测",
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
