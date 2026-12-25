#!/usr/bin/env python3
"""if_zone_assert.py — sw-shared-types 三区计数软断言（classify schema 对齐版）

断言（对齐 scan_arch shared-types-classify 当前输出）：
  classify 顶层三区列表 new_definitions / existing_shared_types / upstream_gaps 的长度
  分别等于 summary 的 new_count / existing_count / upstream_gap_count；
  三区互不重叠（同一 type_name 不得同时落入两区）。
不等/重叠 → 软失败（IF-B3 零阻塞，调用方写 sw-shared-types-diff.json + UF + continue）。

退出码：0 通过；1 zone_count_mismatch / zone_overlap；2 文件缺失/损坏。
"""
import argparse
import json
import sys
from pathlib import Path

ZONE_LISTS = ("new_definitions", "existing_shared_types", "upstream_gaps")
ZONE_COUNT_KEYS = {"new_definitions": "new_count",
                   "existing_shared_types": "existing_count",
                   "upstream_gaps": "upstream_gap_count"}


def _type_name(item: object) -> str:
    if isinstance(item, dict):
        return str(item.get("type_name") or item.get("name") or item)
    return str(item)


def main() -> int:
    ap = argparse.ArgumentParser(description="sw-shared-types 三区计数软断言")
    ap.add_argument("--classify-json", required=True, help="sw-shared-types-classify.json 路径")
    args = ap.parse_args()

    p = Path(args.classify_json)
    if not p.is_file():
        print(f"FAIL:missing {p}", file=sys.stderr)
        return 2
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        print(f"FAIL:classify 解析失败 {e}", file=sys.stderr)
        return 2

    summary = d.get("summary", {}) if isinstance(d.get("summary"), dict) else {}
    errs = []
    counts = {}
    zone_names = {}
    for zl in ZONE_LISTS:
        items = d.get(zl, [])
        counts[zl] = len(items) if isinstance(items, list) else 0
        zone_names[zl] = {_type_name(x) for x in items} if isinstance(items, list) else set()
        want = summary.get(ZONE_COUNT_KEYS[zl])
        if isinstance(want, int) and want != counts[zl]:
            errs.append(f"{zl}:len={counts[zl]} summary.{ZONE_COUNT_KEYS[zl]}={want}")
    for i, za in enumerate(ZONE_LISTS):
        for zb in ZONE_LISTS[i + 1:]:
            overlap = zone_names[za] & zone_names[zb]
            if overlap:
                errs.append(f"zone_overlap {za}&{zb}:{sorted(overlap)[:5]}")
    if errs:
        print(f"zone_count_mismatch {';'.join(errs)}", file=sys.stderr)
        return 1
    total = sum(counts.values())
    print(f"✓ zone-assert pass (new={counts['new_definitions']} "
          f"existing={counts['existing_shared_types']} "
          f"upstream_gaps={counts['upstream_gaps']} total={total})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
