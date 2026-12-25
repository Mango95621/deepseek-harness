#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""unresolved-resolve 前置门禁 —— 本阶段入口产物 + plan frontmatter 必填字段校验。

收编旧 gate_coding_plan.py --gate resolve 的全部判定（rc=2 语义）：

  1. 批次反查定位 $BDIR（coding_batch current-batch），plan/ 下至少一个
     coding-plan-mod-*.md（阶段 2 产物）
  2. ISS-025：逐模块校验 plan frontmatter 的 schema 必填字段
     （必填集合来自 schemas/coding-plan.schema.json，经 plan_io._load_plan_required_fields；
      `assembly` 与 plan 生成器旧版本同语义降级为非阻断）
  3. 缺失即 rc=2 并**逐条点名 module_id + 缺失字段**（旧仓收口：原先只在 do 阶段
     extract-context-pack 处 fail-fast，缺字段的 plan 要拖到 do 才被拦下）

自包含仅 stdlib：plan_io 以子进程 / 同目录 import 两种方式取用（脚本与本 cell
scripts/ops/plan_io.py 同目录约定由 --plan-io 显式传入，零 DEFAULT）。

退出码：0 = 放行；2 = 门控不过（无 plan / 必填字段缺失）；1 = 参数或环境错误。
输出协议：stdout 恒为 JSON：
  {"ok":bool,"batch":..,"bdir":..,"plan_count":n,"missing":[{"module_id":..,"fields":[..]}],"issues":[..]}
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def _run(cmd: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def main() -> int:
    ap = argparse.ArgumentParser(description="unresolved-resolve 前置门禁（plan 产物 + frontmatter 必填字段）")
    ap.add_argument("--coding-batch", required=True, help="coding_batch.py 副本路径（批次单一事实源）")
    ap.add_argument("--tasks-root", required=True, help="批次根（project/tasks）")
    ap.add_argument("--plan-io", required=True, help="plan_io.py 副本路径（frontmatter reader + schema 必填集合）")
    ap.add_argument("--plan-dir-name", required=True, help="批次内 plan 目录名（相对 $BDIR）")
    ap.add_argument("--plan-name-glob", required=True, help="plan 产物文件名 glob（如 coding-plan-mod-*.md）")
    ap.add_argument("--json", action="store_true", help="stdout JSON（恒为 JSON，旗标兼容调用方习惯）")
    args = ap.parse_args()

    result: dict = {"ok": False, "batch": "", "bdir": "", "plan_count": 0,
                    "missing": [], "issues": []}

    def emit(rc: int) -> int:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return rc

    rc, out, err = _run([sys.executable, args.coding_batch, "current-batch", "--root", "."])
    if rc != 0:
        result["issues"].append(f"批次反查失败 rc={rc}: {err.strip()[:200]}")
        return emit(1)
    batch = out.strip()
    if not batch:
        result["issues"].append("无当前批次（coding_batch current-batch 为空）——先完成 contract-slice / plan-dispatch")
        return emit(2)

    bdir = f"{args.tasks_root.rstrip('/')}/coding-{batch}"
    plan_dir = Path(bdir) / args.plan_dir_name
    result["batch"], result["bdir"] = batch, bdir

    plans = sorted(plan_dir.glob(args.plan_name_glob))
    result["plan_count"] = len(plans)
    if not plans:
        result["issues"].append(f"前置产物缺失：无 {plan_dir.as_posix()}/{args.plan_name_glob}"
                                f"（先完成 spawn 阶段）")
        return emit(2)

    # 同目录 import plan_io（cell scripts/ops/ 自包含）：取必填字段集合与 frontmatter reader
    ops_dir = str(Path(args.plan_io).resolve().parent)
    if ops_dir not in sys.path:
        sys.path.insert(0, ops_dir)
    try:
        import plan_io  # type: ignore
    except ImportError as e:
        result["issues"].append(f"无法加载 plan_io（{e}）：必填字段校验跳过 = 门禁失效，停步")
        return emit(1)

    required = plan_io._load_plan_required_fields()
    if not required:
        result["issues"].append("plan 必填字段集合为空（schemas/coding-plan.schema.json 缺失或不可读）——"
                                "门禁失效，停步")
        return emit(1)

    for path in plans:
        try:
            data = plan_io._load_plan(str(path))
        except Exception as e:  # noqa: BLE001
            result["missing"].append({"module_id": path.stem, "fields": [f"<plan 读取失败：{e}>"]})
            continue
        fm = data[1] if isinstance(data, tuple) else (data or {})
        if not isinstance(fm, dict):
            fm = {}
        missing = sorted((required - set(fm.keys())) - {"assembly"})
        if missing:
            result["missing"].append({"module_id": str(fm.get("module_id") or path.stem),
                                      "fields": missing})

    if result["missing"]:
        detail = "；".join(f"{m['module_id']} 缺 {', '.join(m['fields'])}" for m in result["missing"])
        print(f"[gate] BLOCK resolve 前置：plan frontmatter 缺 schema 必填字段"
              f"（来源 schemas/coding-plan.schema.json，共 {len(result['missing'])} 个模块）：{detail}",
              file=sys.stderr)
        return emit(2)

    result["ok"] = True
    return emit(0)


if __name__ == "__main__":
    sys.exit(main())
