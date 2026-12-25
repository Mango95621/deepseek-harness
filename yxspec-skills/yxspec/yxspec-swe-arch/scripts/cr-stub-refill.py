#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cr-finalize/stub-refill run.py —— pending stub 探测（旧 SKILL「CR 变更档案收尾」段判定逻辑迁移，机械可判）。

只做判定与留痕，不做回填写盘（回填是 LLM 语义工作，走 strategy.md）：
  - glob project/specs/sw-arch/cr-*/cr-*-impact.md，读 frontmatter status
  - pending 清单 → rc=0 且 pending_count>0（本步需回填）
  - 无 stub / 全非 pending → rc=0 且 pending_count=0（本步自跳，常规非 CR 重跑）
  - specs 目录不存在 → 同自跳（常规非 CR 场景）

输出协议：stdout JSON（{"pending": [...], "pending_count", "done_count", "skip"}）；
并把判定留痕写 --out（cr-finalize-status.json，post 可检产物）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys
from datetime import datetime

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def read_frontmatter_status(path: str) -> str:
    """读 frontmatter `status`（无 frontmatter / 不可读 → pending，偏保守由主会话复核）。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            head = f.read(2048)
    except OSError:
        return "pending"
    if not head.startswith("---"):
        return "pending"
    end = head.find("\n---", 3)
    block = head[3:end if end > 0 else len(head)]
    for line in block.splitlines():
        if line.strip().startswith("status:"):
            val = line.split(":", 1)[1].strip().strip("\"'")
            return val or "pending"
    return "pending"


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-arch cr-finalize pending stub 探测")
    ap.add_argument("--specs-dir", required=True, help="sw-arch 产物目录（cr-*/cr-*-impact.md）")
    ap.add_argument("--out", required=True, help="判定留痕 JSON 输出路径")
    ap.add_argument("--json", action="store_true", help="stdout JSON 计数（与留痕同内容）")
    args = ap.parse_args()

    stubs = sorted(glob.glob(os.path.join(args.specs_dir, "cr-*", "cr-*-impact.md")))
    pending, done = [], []
    for sp in stubs:
        status = read_frontmatter_status(sp)
        (pending if status == "pending" else done).append(
            {"path": sp.replace(os.sep, "/"), "status": status})

    skip = not pending
    result = {
        "pending": pending,
        "pending_count": len(pending),
        "done_count": len(done),
        "skip": skip,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump({**result, "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")},
                  f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
