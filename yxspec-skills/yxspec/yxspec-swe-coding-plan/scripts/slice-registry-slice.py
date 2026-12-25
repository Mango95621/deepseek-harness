#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""contract-slice 步骤 gate —— registry 校验 + 批次定位（自包含仅 stdlib）。

收编旧 gate_coding_plan.py --gate prepare 的内容级判定（rc=2 语义）与编排器内联的
coding_batch next-seq 批次定位，一条命令出齐本步前置事实：

  1. registry 存在且任一 sw-contract-registry-*.json 的 validation.status ∈ 白名单
  2. 从 registry 文件名解析 spec_id（禁止 ls|head 模糊匹配）
  3. coding_batch next-seq 定位/分配批次 → BDIR=project/tasks/coding-{seq}/（规划中占位：
     INDEX 未落盘前批次目录可能尚不存在——本命令只做 next-seq 预告，正式分配发生在
     init-index 落盘时；幂等重跑同日序号不漂移由 coding_batch file_lock 保证）

输出协议：stdout JSON（--json 吐计数）：
  {"ok": bool, "spec_id": "...", "batch": "YYYYMMDD-NNN", "bdir": "...",
   "registry": "...", "issues": [...]}
退出码：0 = gate 放行；2 = BLOCK（issues 即停步原因）；1 = 参数/环境错误。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

REGISTRY_STATUS_KEY = ("validation", "status")
SPEC_ID_RE = re.compile(r"sw-contract-registry-(.+)\.json$")


def _check_registry(registry_glob: str, allowed: list[str]) -> tuple[bool, str, list[str]]:
    """registry 存在性 + validation.status 白名单（任一通过即放行，多 spec 场景）。"""
    matches = sorted(glob.glob(registry_glob))
    if not matches:
        return False, "", [f"无 {registry_glob}（先执行 /yxspec:swe-arch-if 生成契约注册表）"]
    reasons: list[str] = []
    for m in matches:
        try:
            d = json.loads(Path(m).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as e:
            reasons.append(f"{m} 解析失败: {e}")
            continue
        node = d
        for k in REGISTRY_STATUS_KEY:
            node = node.get(k) if isinstance(node, dict) else None
        if node in allowed:
            return True, m, []
        reasons.append(f"{m} validation.status={node!r} 不在白名单 {allowed}")
    return False, "", reasons


def _derive_spec_id(registry_file: str, fallback_config: str) -> tuple[str, list[str]]:
    """spec_id 从 registry 文件名解析；解析失败回落 project/config/yxspec.json。"""
    m = SPEC_ID_RE.search(Path(registry_file).name)
    if m and m.group(1):
        return m.group(1), []
    try:
        cfg = json.loads(Path(fallback_config).read_text(encoding="utf-8"))
        sid = str(cfg.get("spec_id") or "")
        if sid:
            return sid, [f"registry 文件名未含 spec_id，回落 config spec_id={sid}"]
    except (OSError, json.JSONDecodeError):
        pass
    return "", ["无法确定 spec_id（registry 文件名与 config 均未提供）"]


def _next_batch(coding_batch: Path, tasks_root: str) -> tuple[str, str, list[str]]:
    """批次预告：coding_batch next-seq（file_lock 防并发序号分配）。返回 (batch, bdir, issues)。"""
    issues: list[str] = []
    try:
        proc = subprocess.run(
            [sys.executable, str(coding_batch), "next-seq", "--root", "."],
            capture_output=True, text=True, encoding="utf-8", timeout=60,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        token = json.loads(proc.stdout or "{}").get("batch", "")
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        return "", "", [f"coding_batch next-seq 失败: {e}"]
    if not token:
        return "", "", ["coding_batch 未返回批次 token"]
    bdir = f"{tasks_root.rstrip('/')}/coding-{token}"
    if not Path(bdir).is_dir():
        issues.append(f"批次目录 {bdir} 尚未创建（本步落盘 INDEX 时由 init-index 建立）")
    return token, bdir, issues


def main() -> int:
    ap = argparse.ArgumentParser(description="contract-slice 前置 gate（registry + 批次定位）")
    ap.add_argument("--registry-glob", required=True)
    ap.add_argument("--allowed-status", required=True, help="逗号分隔 validation.status 白名单")
    ap.add_argument("--coding-batch", required=True, help="coding_batch.py 副本路径")
    ap.add_argument("--tasks-root", required=True, help="批次根（project/tasks）")
    ap.add_argument("--spec-config", required=True, help="spec_id 兜底配置")
    ap.add_argument("--json", action="store_true", help="stdout JSON（恒为 JSON，旗标兼容调用方习惯）")
    args = ap.parse_args()

    result: dict = {"ok": False, "spec_id": "", "batch": "", "bdir": "",
                    "registry": "", "issues": []}

    allowed = [s.strip() for s in args.allowed_status.split(",") if s.strip()]
    ok, registry, issues = _check_registry(args.registry_glob, allowed)
    result["issues"].extend(issues)
    if not ok:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        print("[gate] BLOCK：" + "；".join(result["issues"]), file=sys.stderr)
        return 2
    result["registry"] = registry

    spec_id, issues = _derive_spec_id(registry, args.spec_config)
    result["spec_id"] = spec_id
    result["issues"].extend(issues)
    if not spec_id:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    batch, bdir, issues = _next_batch(Path(args.coding_batch), args.tasks_root)
    result["batch"], result["bdir"] = batch, bdir
    result["issues"].extend(issues)
    result["ok"] = True
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
