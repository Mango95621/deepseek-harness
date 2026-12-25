#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""freeze 步骤 gate —— do 零阻塞门槛 + 批次定位（自包含仅 stdlib）。

收编旧 gate_coding_do.py --gate freeze 的存在性判定与 freeze 阶段 gate_check.py
零阻塞调用的**前置事实收集**，一条命令出齐本步正文所需变量：

  1. 批次定位：coding_batch current-batch 反查 → BDIR=<tasks_root>/coding-{seq}/
     （批次为权威，不回退 legacy coding-do/——旧仓实跑发现 legacy freeze_result.json
     陈旧残留会骗 spawn/build 门禁误 pass，同语义保留）
  2. INDEX 存在性（缺失 → rc=2，提示先跑 /yxspec:swe-coding-plan）
  3. registry 存在性（缺失 → rc=2，提示先跑 /yxspec:swe-arch-if）
  4. freeze_result.json / do_gate.json 已存在 → 幂等重入标注（reenter=true），
     正文可据此跳过已完成子步

语义门槛（planned>0 / submodule 就绪）仍由正文委托宿主 gate_check.py 判定
（零阻塞模式，do_gate.json 落盘）；本命令只做「输入物在不在」的存在性门槛，
两层不重复实现（与旧仓 gate_coding_do.py 职责切分一致）。

输出协议：stdout JSON（--json 恒为 JSON）：
  {"ok": bool, "batch": "...", "bdir": "...", "do_dir": "...", "spawn_dir": "...",
   "reenter": bool, "issues": [...]}
退出码：0 = 放行；2 = BLOCK（issues 即停步原因）；1 = 参数/环境错误。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def _current_batch(coding_batch: Path) -> tuple[str, list[str]]:
    """批次反查：coding_batch current-batch --root .（无批次返回空串）。"""
    try:
        proc = subprocess.run(
            [sys.executable, str(coding_batch), "current-batch", "--root", "."],
            capture_output=True, text=True, encoding="utf-8", timeout=60,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        return proc.stdout.strip().strip("\r\n"), []
    except (OSError, subprocess.SubprocessError) as e:
        return "", [f"coding_batch current-batch 失败: {e}"]


def main() -> int:
    ap = argparse.ArgumentParser(description="freeze 步骤 gate（批次定位 + 门槛存在性）")
    ap.add_argument("--coding-batch", required=True, help="coding_batch.py 副本路径")
    ap.add_argument("--tasks-root", required=True, help="批次根（project/tasks）")
    ap.add_argument("--registry-glob", required=True, help="契约注册表 glob")
    ap.add_argument("--json", action="store_true", help="stdout JSON（恒为 JSON，旗标兼容调用方习惯）")
    args = ap.parse_args()

    result: dict = {"ok": False, "batch": "", "bdir": "", "do_dir": "",
                    "spawn_dir": "", "reenter": False, "issues": []}

    batch, issues = _current_batch(Path(args.coding_batch))
    result["issues"].extend(issues)
    if not batch:
        result["issues"].append("无活动批次（coding_batch current-batch 为空）——先执行 /yxspec:swe-coding-plan 生成编码计划")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        print("[gate] BLOCK：" + "；".join(result["issues"]), file=sys.stderr)
        return 2

    bdir = f"{args.tasks_root.rstrip('/')}/coding-{batch}"
    do_dir = f"{bdir}/do"
    spawn_dir = f"{do_dir}/.spawn"
    result.update({"batch": batch, "bdir": bdir, "do_dir": do_dir, "spawn_dir": spawn_dir})

    index = f"{bdir}/coding-plan-index.md"
    if not Path(index).is_file():
        result["issues"].append(f"前置产物缺失：无 {index}（先执行 /yxspec:swe-coding-plan 生成编码计划总索引）")
    if not glob.glob(args.registry_glob):
        result["issues"].append(f"前置产物缺失：无 {args.registry_glob}（先执行 /yxspec:swe-arch-if 生成契约注册表）")
    if result["issues"]:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        print("[gate] BLOCK：" + "；".join(result["issues"]), file=sys.stderr)
        return 2

    # 幂等重入标注：freeze 产物已在（四档重入判定之「阶段 1 已完成」——正文可自跳子步）
    result["reenter"] = Path(f"{spawn_dir}/freeze_result.json").is_file()
    result["ok"] = True
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
