#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""index-rebuild 策略 run.py —— cr_index 重建后的收口校验。

核验（旧单体 Step 8 「index 已运行 / stub 齐备 / frontmatter 合法」三项收编）：
  1. cr_index.md 存在且含本 CR 一行（按目录名 cr-YYYYMMDD-NNN 与大写 CR- 双查）
  2. changes-index.json schema 正确、本 CR 条目 pending_stubs 与磁盘 stub 对账
  3. 调 scan_changes.py validate 子命令，rc=0（frontmatter 枚举 / stub status 合法）

仅 stdlib；路径全走参数（零 DEFAULT）；UTF-8 输出；--json 吐计数。
退出码：0=PASS；1=任一校验不过。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

SCHEMA = "yxspec.change-index/v1"


def cr_folders(changes_dir: Path) -> list[str]:
    if not changes_dir.is_dir():
        return []
    return sorted(d.name for d in changes_dir.iterdir()
                  if d.is_dir() and len(d.name) == 15 and d.name.startswith("cr-"))


def main() -> int:
    ap = argparse.ArgumentParser(description="change index-rebuild：收口校验")
    ap.add_argument("--changes-dir", required=True, help="changes 目录")
    ap.add_argument("--specs-dir", required=True, help="specs 目录")
    ap.add_argument("--scanner", required=True, help="scan_changes.py 路径")
    ap.add_argument("--schema", required=True, help="期望的 changes-index.json schema 串")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    changes = Path(args.changes_dir)
    specs = Path(args.specs_dir)
    issues: list[str] = []
    stats: dict = {}

    index_md = changes / "cr_index.md"
    index_json = changes / "changes-index.json"
    if not index_md.is_file():
        issues.append(f"cr_index.md 未生成: {index_md}")
    if not index_json.is_file():
        issues.append(f"changes-index.json 未生成: {index_json}")
    if issues:
        print(json.dumps({"ok": False, "issues": issues}, ensure_ascii=False))
        return 1

    folders = cr_folders(changes)
    try:
        data = json.loads(index_json.read_text(encoding="utf-8"))
    except ValueError as e:
        print(json.dumps({"ok": False, "issues": [f"changes-index.json 解析失败: {e}"]}, ensure_ascii=False))
        return 1
    if str(data.get("schema")) != args.schema:
        issues.append(f"schema 漂移: {data.get('schema')!r} ≠ {args.schema!r}（逐字保持红线）")
    items = {str(it.get("folder")): it for it in data.get("items", [])}
    stats["indexed_cr"] = len(items)

    for folder in folders:
        cr_id = folder.upper()
        md_text = index_md.read_text(encoding="utf-8", errors="ignore")
        if folder not in md_text and cr_id not in md_text:
            issues.append(f"cr_index.md 不含本 CR 行: {cr_id}")
        it = items.get(folder)
        if it is None:
            issues.append(f"changes-index.json 缺本 CR 条目: {folder}")
            continue
        # pending_stubs 与磁盘 stub 对账
        disk_pending: list[str] = []
        if specs.is_dir():
            for stage_dir in sorted(specs.iterdir()):
                stub = stage_dir / folder / f"{folder}-impact.md"
                if stub.is_file():
                    head = stub.read_text(encoding="utf-8", errors="ignore")[:400]
                    if "status:" in head and "done" not in head.split("status:", 1)[1].splitlines()[0]:
                        disk_pending.append(stage_dir.name)
        idx_pending = sorted(str(s.get("stage")) for s in it.get("pending_stubs", []))
        if sorted(disk_pending) != idx_pending:
            issues.append(f"pending_stubs 与磁盘不一致: 索引={idx_pending} 磁盘={sorted(disk_pending)}")
        stats[folder] = {"pending_stubs": idx_pending, "status": it.get("status")}

    # scanner validate 子命令（frontmatter 枚举 / stub status 合法）
    proc = subprocess.run([sys.executable, args.scanner, "validate",
                           "--changes-dir", str(changes), "--specs-dir", str(specs)],
                          capture_output=True, text=True, encoding="utf-8")
    stats["validate_rc"] = proc.returncode
    if proc.returncode != 0:
        issues.append(f"scan_changes validate rc={proc.returncode}: {(proc.stderr or proc.stdout).strip()}")

    payload = {"ok": not issues, "stats": stats, "issues": issues}
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main())
