#!/usr/bin/env python3
# strategies/copy/native/run.py
"""native 策略（provides: copy）—— 复制 native + attachment 到 parsed/，SHA 命中跳过（行为）。

策略 cell 自包含：本文件就是该能力实现（取代 pre-copy cell 的 run.py）。
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

# M19 self-vendor：策略 cell 自包含，从本 cell 的 assets/ 加载算法 helper（非 share/）。
_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import manifest_io  # noqa: E402

def run(args) -> int:
    raw_root = Path(args.raw)
    dst_root = Path(args.dst)
    mf = Path(args.manifest)
    data = manifest_io.load_manifest(mf)
    copied, skipped = [], []
    for e in data["entries"]:
        if e["kind"] not in ("native", "attachment"):
            continue
        src = raw_root / e["path"]
        dst = dst_root / e["path"]
        if dst.exists():
            # 用 content-SHA 比对：两侧均走 sha256_of_content 归一化
            # （剥离 ## Clarification Notes 段 + 尾部空白归一为单换行），
            # 这样 merge-amb 注入过 notes 的副本仍能正确跳过，
            # 且 raw 以多换行/无换行结尾时也不会失配触发误重拷（防冲掉已注入的 Clarification Notes）。
            try:
                if (manifest_io.sha256_of_content(dst) == e["sha256"]
                        or manifest_io.sha256_of(dst) == e["sha256"]
                        or manifest_io.sha256_of_content(dst) == manifest_io.sha256_of_content(src)):
                    skipped.append(e["path"])
                    continue
            except Exception:
                pass
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied.append(e["path"])
    return emit({
        "ok": True, "copied_count": len(copied), "skipped_count": len(skipped),
        "copied": copied[:10] + (["..."] if len(copied) > 10 else []),
        "skipped": skipped[:10] + (["..."] if len(skipped) > 10 else []),
        "truncated": len(copied) > 10 or len(skipped) > 10,
    }, args.json)


def build_parser():
    p = argparse.ArgumentParser(prog="native")
    p.add_argument("--raw", required=True, help="= config.raw")
    p.add_argument("--dst", required=True, help="= config.parsed")
    p.add_argument("--manifest", required=True, help="= artifact.manifest")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
