#!/usr/bin/env python3
# strategies/merge/amb/run.py
"""amb 策略（provides: merge）—— 合并 worker AMB JSON，分配全局 AMB-NNN，回写副本末尾（行为）。

策略 cell 自包含：本文件就是该能力实现（取代 ambiguity-merge cell 的 run.py）。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

# M19 self-vendor：策略 cell 自包含，从本 cell 的 assets/ 加载算法 helper（非 share/）。
_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import amb_merger  # noqa: E402


def run(args) -> int:
    extracted = Path(args.extracted)   # 上游 bucket 产物目录（artifact.bucket_ambiguity）
    parsed = Path(args.parsed)          # 副本根（artifact.parsed，回写 Clarification Notes 目标）
    out_path = Path(args.out)           # amb_index 落点（artifact.amb_index）
    clq_lookup = amb_merger.load_clq_lookup(Path(args.clq_index)) if args.clq_index else {}
    new_buckets = amb_merger.load_bucket_jsons(extracted)
    flat = amb_merger.assign_global_ids(new_buckets)   # 恒从 AMB-001 确定性编号（M4 全幂等，无增量续号）
    grouped = amb_merger.group_by_file(flat)
    write_report = amb_merger.append_clarification_notes(parsed, grouped, clq_lookup=clq_lookup)
    amb_merger.save_amb_index(flat, out_path)
    return emit({
        "ok": True, "bucket_count": len(new_buckets),
        "amb_count": len(flat),
        "amb_seq_end": f"AMB-{len(flat):03d}" if flat else None,
        "clq_lookup_size": len(clq_lookup),
        "files_annotated": len(write_report["written"]),
        "skipped_files": write_report["skipped"][:5], "amb_index": str(out_path),
    }, args.json)


def build_parser():
    p = argparse.ArgumentParser(prog="amb")
    p.add_argument("--extracted", required=True, help="bucket_ambiguity 产物目录（= artifact.bucket_ambiguity）")
    p.add_argument("--parsed", required=True, help="副本根，回写 Clarification Notes（= artifact.parsed）")
    p.add_argument("--out", required=True, help="amb_index 输出（= artifact.amb_index）")
    p.add_argument("--clq-index", default=None,
                   help="clarify 答案索引（探测型可选；缺失=空表降级）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
