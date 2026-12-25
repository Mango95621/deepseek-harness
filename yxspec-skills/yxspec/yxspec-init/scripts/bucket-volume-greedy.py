#!/usr/bin/env python3
# strategies/bucket/volume-greedy/run.py
"""volume-greedy 分桶策略：manifest → 桶列表（贪心装填 ≤ max_files & ≤ max_kb）。

策略 cell 自包含：本文件即算法行为（取代旧 @register VolumeGreedy）。只从**能力层 assets/** 加载
算法 helper（manifest_io/bucket_planner/xref_scan —— 策略私有资产，非公共 layer），极小通用
helper（now/emit）直接内联。零公共依赖、零 repo-root 依赖。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent   # 本 cell scripts/（算子随策略自包含）
sys.path.insert(0, str(_ASSETS))

import manifest_io  # noqa: E402
import bucket_planner  # noqa: E402
import xref_scan  # noqa: E402


def now() -> str:
    from datetime import datetime
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def emit(obj: dict, as_json: bool = False, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2, default=str) if as_json
          else json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def run(args) -> int:
    mf = Path(args.manifest)
    if not mf.exists():
        return emit({"ok": False, "error": "manifest_missing"}, args.json, rc=2)
    data = manifest_io.load_manifest(mf)

    refs = components = None
    if args.xref_map:
        xref_map = Path(args.xref_map)
        if xref_map.exists():
            try:
                refs = json.loads(xref_map.read_text(encoding="utf-8")).get("refs", [])
                doc_paths = [e["path"] for e in data["entries"] if e["kind"] == "native"]
                components = xref_scan.build_components(doc_paths, refs)
            except Exception:
                refs, components = None, None

    buckets = bucket_planner.plan_all(data["entries"], max_files=args.max_files,
                                      max_kb=args.max_kb, refs=refs, components=components,
                                      partition_depth=args.partition_depth)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "created_at": now(), "max_files_per_bucket": args.max_files,
        "max_kb_per_bucket": args.max_kb,
        "partition_depth": args.partition_depth,
        "summary": bucket_planner.summarize(buckets), "buckets": buckets,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    return emit({"ok": True, "plan": str(out),
                 "effective": {"max_files": args.max_files, "max_kb": args.max_kb,
                               "partition_depth": args.partition_depth},
                 "summary": bucket_planner.summarize(buckets)}, args.json)


def build_parser():
    p = argparse.ArgumentParser(prog="volume-greedy")
    p.add_argument("--manifest", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--max-files", type=int, default=15)
    p.add_argument("--max-kb", type=int, default=300)
    p.add_argument("--partition-depth", type=int, default=1,
                   help="分区分组深度：1=顶层分区（缺省）；0=整树单分区（flat raw/ 无顶层分区目录时用）")
    p.add_argument("--xref-map", default="")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
