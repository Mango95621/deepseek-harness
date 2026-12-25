#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pc-plan 门禁判定（旧 gate_coding_verify.py --flow verify-pc --gate plan + gate_check.py done 计数继承位）。

检查项（确定性，机械判定）：
  1. 批次定位：scripts/ops/coding_batch.py current-batch 反查 $BDIR（无批次 → 停步）
  2. $BDIR/coding-plan-index.md 存在（与嵌入式 verify 共用的批次单源，只读）
  3. INDEX done 模块数 ≥ done_min（status ∈ {done, done_with_blocked_tasks, verified, verify_stuck}）
  4. project/tasks/coding-do/review-swe_coding-*.md 软读取（review 矩阵 swe_coding 的 report_dir；
     存在读 verdict 作信息项；缺位/未过不阻塞（报告注明））

目录强隔离（铁律）：本脚本只读 $BDIR/verify-pc/ 与批次单源；$BDIR/verify/（嵌入式专属）严禁读写。

输出协议：stdout JSON（{"ok": bool, "batch_dir": ..., "pc_dir": ..., "stats": {...}, "issues": [...]}）；
退出码：0 = PASS；2 = BLOCK（前置产物缺失，停步——沿旧编排 rc=2 语义）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

# 自包含共享件：批次定位 / INDEX frontmatter 读取（stdlib 副本，随本 cell scripts/ops 走）
_ASSETS_OPS = Path(__file__).resolve().parent / "ops"   # 仓内/打包同构：ops/ 与 run.py 同级
sys.path.insert(0, str(_ASSETS_OPS))
import coding_batch  # noqa: E402
import plan_io  # noqa: E402

# done 计数口径：done_with_blocked_tasks（有 blocked TASK 跳过）与 verified/verify_stuck（重验/恢复）
# 均视为「编码已完成可验证」；与 gate_check 的 done 语义对齐。
DONE_STATUSES = ("done", "done_with_blocked_tasks", "verified", "verify_stuck")
REVIEW_VERDICTS_OK = ("approved", "conditional")


def check_gate(root: str, done_min: int, platform: str = "win") -> dict:
    result: dict = {"ok": True, "stats": {}, "issues": []}
    result["stats"]["platform"] = platform

    batch = coding_batch.current_batch(Path(root))
    if not batch:
        result["ok"] = False
        result["issues"].append("无编码批次目录（先执行 /yxspec:swe-coding-do 生成 coding-YYYYMMDD-NNN/）")
        return result
    bdir = os.path.join("project", "tasks", f"coding-{batch}")
    pcdir = os.path.join(bdir, "verify-pc")   # PC verify 目录族（唯一写入区；verify/ 为嵌入式专属，严禁读写）
    result["batch_dir"] = bdir
    result["pc_dir"] = pcdir
    result["stats"]["batch"] = batch

    index_file = os.path.join(bdir, "coding-plan-index.md")
    if not Path(index_file).is_file():
        result["ok"] = False
        result["issues"].append(f"前置产物缺失：无 {index_file}（先执行 /yxspec:swe-coding-do）")
        return result

    data = plan_io.read_index(index_file)
    modules = data.get("modules") or []
    by_status: dict[str, list[str]] = {}
    for m in modules:
        if not isinstance(m, dict):
            continue
        mid = str(m.get("module_id") or "?")
        by_status.setdefault(str(m.get("status") or "unknown"), []).append(mid)
    result["stats"]["modules_by_status"] = by_status
    done_ids = [mid for st in DONE_STATUSES for mid in by_status.get(st, [])]
    result["stats"]["done_count"] = len(done_ids)
    result["stats"]["done_modules"] = done_ids
    result["stats"]["project_path"] = data.get("project_path")
    if len(done_ids) < done_min:
        result["ok"] = False
        result["issues"].append(f"done 模块数不足：{len(done_ids)} < {done_min}（先执行 /yxspec:swe-coding-do）")
        return result

    # 软读取：review swe_coding 机械门禁（缺位/未过不阻塞 verify）
    # 报告落点 = review 命令矩阵 swe_coding 的 report_dir（project/tasks/coding-do，decode_token=coding_do），
    # 不在批次目录内；glob 名 = report_stem-*.md（无 report- 前缀）。
    reviews = sorted(glob.glob(os.path.join("project", "tasks", "coding-do", "review-swe_coding-*.md")))
    if reviews:
        text = Path(reviews[-1]).read_text(encoding="utf-8", errors="replace")
        vm = (re.search(r"(?m)^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)", text)
              or re.search(r"(?m)^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**", text))
        verdict = vm.group(1).strip().lower() if vm else "other"
        result["stats"]["review_swe_coding"] = {"file": os.path.basename(reviews[-1]), "verdict": verdict}
    else:
        result["stats"]["review_swe_coding"] = {"file": None, "verdict": "absent"}

    # spawn 范围（plans/*.md 相对 $BDIR；由 ② 消费）
    result["stats"]["plan_glob"] = os.path.join(bdir, "plans", "*.md")
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description="pc-plan 门禁判定（verify-pc plan 入口）")
    ap.add_argument("--stage", required=True, choices=["plan"], help="门禁阶段（固定 plan）")
    ap.add_argument("--root", default=".", help="仓库根（批次扫描起点）")
    ap.add_argument("--platform", default="win", choices=["win", "linux"], help="目标平台（M1 前置仅 win 执行）")
    ap.add_argument("--done-min", type=int, required=True, help="done 模块数下限")
    ap.add_argument("--json", action="store_true", help="输出 JSON 计数（恒 JSON，占位对齐）")
    args = ap.parse_args()

    result = check_gate(args.root, args.done_min, args.platform)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    sys.exit(main())
