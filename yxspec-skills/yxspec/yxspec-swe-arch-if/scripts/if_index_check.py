#!/usr/bin/env python3
"""if_index_check.py — IF-INDEX 接口动作表 derived_from 追溯闸门

校验（md 文本）：
  ① 含「接口动作表」节标题
  ② 表格每行 `| api_name | MOD-NNN | (retain|evolve|new) | derived_from |` 的 derived_from 列非空
  ③ derived_from 含「SWR-」与「→」，且 → 前有 contract.api_id（禁止仅写 SWR）

退出码：0 通过；1 追溯断裂（IF-B9 零阻塞，调用方走 IG3）；2 文件缺失。
"""
import argparse
import re
import sys
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser(description="IF-INDEX derived_from 追溯闸门")
    ap.add_argument("--if-index", required=True, help="sw-if-{spec}-index.md 路径")
    args = ap.parse_args()

    p = Path(args.if_index)
    if not p.is_file():
        print(f"FAIL:missing {p}", file=sys.stderr)
        return 2
    txt = p.read_text(encoding="utf-8")

    if "接口动作表" not in txt:
        print("missing_section_api_action_table", file=sys.stderr)
        return 1
    rows = re.findall(r"^\|\s*\S+\s*\|\s*MOD-\d+\s*\|\s*(retain|evolve|new)\s*\|\s*([^|]+?)\s*\|", txt, re.M)
    if not rows:
        print("no_api_action_table_rows", file=sys.stderr)
        return 1
    bad = []
    for action, derived in rows:
        d = derived.strip()
        if action == "retain":
            # 基线 carry-over：无对应 SWR，接受任意基线证据形式——
            # 中文「基线」/「SW-IF」、英 literal `baseline`、或基线头文件/.h/.cpp 源码链接。
            if ("基线" in d or "SW-IF" in d or "baseline" in d.lower()
                    or ".h" in d or ".cpp" in d or "source/" in d):
                continue
        if "SWR-" not in d:
            bad.append(f"derived_from_missing_swr:{d[:40]}")
        elif "→" not in d:
            bad.append(f"derived_from_format_invalid:{d[:40]}")
        elif not d.split("→", 1)[0].strip():
            bad.append(f"derived_from_missing_contract_id:{d[:40]}")
    if bad:
        print("⚠ if-index-done-check 追溯断裂：" + "; ".join(bad[:10]), file=sys.stderr)
        return 1
    print("✓ if-index-done-check pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
