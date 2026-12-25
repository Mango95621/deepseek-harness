#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成「每个页面要改哪些组件的 img_path」清单（契约 §3.1 第 ① 步）。

把 `asset_dedup_cluster.py` 判定的待删件，逐页列出**要改指向的组件**：
先据此清单跑 MCP `update_component{img_path}`，**确认无残留引用后**再移走文件。
顺序反了就打空页面。

保留件（`keep`）**由 cluster 派生，不写死**；页码映射通过 `--page-id-map` 传入
（原实现把页码硬编码在脚本里，换个工程即失效）。

⚠ 改指向后组件名**不会跟着变**（MCP 不支持改名）—— `img_z046_*` 可能实际指向
`z033_*`。核验必须 `batch_get(type="get_component")` 读 `img_path`，不能靠组件名
（契约 §3.3）。改完必须重出图复核（契约 §5）。

用法:
  python3 asset_dedup_plan.py --cluster <tmp>/_clusters.json --plans "<暂存>/*/plan_*.json"
  python3 asset_dedup_plan.py --cluster ... --plans ... --page-id-map <tmp>/_page_ids.json
  # _page_ids.json: {"dm_eco": "page_64", "dm_normal": "page_65", ...}
"""

import argparse
import glob
import json
import os
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def scan_plan_ops(patterns):
    """扫 plan，返回 [(page, op)]，只保留 op=add 且带 asset。"""
    out = []
    for pat in patterns:
        for p in sorted(glob.glob(pat, recursive=True)):
            if p.endswith(".orig.json"):
                continue
            try:
                plan = json.load(open(p, encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(plan, list):
                continue
            page = os.path.basename(p)
            if page.startswith("plan_"):
                page = page[len("plan_"):]
            for suf in (".build.json", ".json"):
                if page.endswith(suf):
                    page = page[:-len(suf)]
                    break
            out.append((page, plan))
    return out


def main():
    ap = argparse.ArgumentParser(
        description="生成改指向清单（改完再删文件；顺序不可反）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__.split("用法:")[-1].strip())
    ap.add_argument("--cluster", required=True, help="asset_dedup_cluster.py 的 JSON 输出")
    ap.add_argument("--plans", action="append", required=True,
                    help="页面 plan 的 glob（可重复）")
    ap.add_argument("--page-id-map",
                    help="页名→Designer 页码 的 JSON（可选，仅用于清单标注）")
    ap.add_argument("--json", help="把清单写成 JSON（供 MCP 批量执行脚本消费）")
    args = ap.parse_args()

    if not os.path.isfile(args.cluster):
        sys.stderr.write("簇文件不存在: %s\n" % args.cluster)
        return 2
    data = json.load(open(args.cluster, encoding="utf-8"))
    keep_of = {}
    for c in data.get("clusters") or []:
        for drop in c["drop"]:
            keep_of[drop] = c["keep"]

    pid = {}
    if args.page_id_map:
        if not os.path.isfile(args.page_id_map):
            sys.stderr.write("页码映射不存在: %s\n" % args.page_id_map)
            return 2
        pid = json.load(open(args.page_id_map, encoding="utf-8"))

    per_page = defaultdict(list)
    for page, plan in scan_plan_ops(args.plans):
        for op in plan:
            if not isinstance(op, dict) or op.get("op") != "add":
                continue
            asset = op.get("asset")
            if asset in keep_of:
                per_page[page].append({
                    "component": op.get("name", ""),
                    "from": asset,
                    "to": keep_of[asset],
                })

    total = 0
    for page in sorted(per_page):
        items = per_page[page]
        tag = "  (%s)" % pid[page] if page in pid else ""
        print("=== %s%s  %d 处 ===" % (page, tag, len(items)))
        for it in items:
            print("    %-20s  %-34s -> %s" % (it["component"], it["from"], it["to"]))
        total += len(items)
        print()

    print("合计 %d 处改指向，涉及 %d 页；改完可移走 %d 个文件"
          % (total, len(per_page), len(keep_of)))
    print()
    print("执行顺序（不可反，契约 §3.1）:")
    print("  ① MCP update_component{img_path} 按上表逐处改（一次一个页面）")
    print("  ② asset_dedup_usage.py 复核：确认待删件引用数归零")
    print("  ③ shutil.move 待删件 -> <工程>/.staging/_deleted/  （备份，不硬删）")
    print("  ④ 重出图复核，横比用 300x176 原生口径（契约 §5）")

    if args.json:
        outdir = os.path.dirname(os.path.abspath(args.json))
        if outdir and not os.path.isdir(outdir):
            os.makedirs(outdir)
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump({
                "per_page": {p: per_page[p] for p in sorted(per_page)},
                "total_rewire": total,
                "pages": len(per_page),
                "files_removable": len(keep_of),
                "order": ["update_component", "verify_refs_zero",
                          "move_to_staging_deleted", "re_render_check"],
            }, fh, ensure_ascii=False, indent=1)
        print("\n写出: %s" % args.json)
    return 0


if __name__ == "__main__":
    sys.exit(main())
