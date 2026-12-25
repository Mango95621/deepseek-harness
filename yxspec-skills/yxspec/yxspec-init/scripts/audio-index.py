#!/usr/bin/env python3
# strategies/audio/index/run.py
"""index 策略（provides: audio_index）—— 音频辅助事实源生成/校验（行为）。

策略 cell 自包含：本文件就是该能力实现（取代 audio-index step 的 run.py）。
算法 helper 从 scripts/（模块随行）加载；库实现见 audio_index.py。

子命令：
  gen-map   生成 project/config/audio_source_map.yaml 骨架（人工补全后重跑 index）
  index     生成 parsed/05_audio/audio-index.md + extracted/init/audio/audio-index.json
  verify    门控校验（映射完整 / 文件覆盖 diff=0 / 场景覆盖 / 参数透传 diff=0）
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）

import audio_index  # noqa: E402

DEFAULT_AUDIO_DIR = audio_index.DEFAULT_AUDIO_DIR
DEFAULT_PRD_SPEC = audio_index.DEFAULT_PRD_SPEC
DEFAULT_AUDIO_MAP = audio_index.DEFAULT_CONFIG_MAP
DEFAULT_AUDIO_MD = audio_index.DEFAULT_OUT_MD
DEFAULT_AUDIO_JSON = audio_index.DEFAULT_OUT_JSON


def build_parser():
    p = argparse.ArgumentParser(prog="audio-index",
                                description="init 音频辅助事实源：raw/05_audio + 产品规范声音报警表 → audio-index")
    sub = p.add_subparsers(dest="cmd", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--audio-dir", default=DEFAULT_AUDIO_DIR,
                        help="音频资源目录（raw/ 下相对工作区根）")
    common.add_argument("--prd-spec", default=DEFAULT_PRD_SPEC,
                        help="场景权威文档（产品功能规范 md；中性占位缺省，项目侧必须显式指向实际文档）")
    common.add_argument("--map", default=DEFAULT_AUDIO_MAP,
                        help="序号名↔实际文件名映射 yaml（唯一人工自由度）")
    common.add_argument("--json", action="store_true")

    sp = sub.add_parser("gen-map", parents=[common],
                        help="生成映射骨架（spec 序号名初值留空，人工补全）")

    sp = sub.add_parser("index", parents=[common], help="生成 audio-index.md + audio-index.json")
    sp.add_argument("--out-md", default=DEFAULT_AUDIO_MD)
    sp.add_argument("--out-json", default=DEFAULT_AUDIO_JSON)

    sp = sub.add_parser("verify", parents=[common], help="门控校验（rc != 0 停步）")
    sp.add_argument("--out-md", default=DEFAULT_AUDIO_MD)
    sp.add_argument("--out-json", default=DEFAULT_AUDIO_JSON)
    return p


def main(argv=None) -> int:
    for _s in (sys.stdout, sys.stderr):
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")
    args = build_parser().parse_args(argv)
    if args.cmd == "gen-map":
        return audio_index.run_gen_map(Path(args.audio_dir), Path(args.prd_spec),
                                       Path(args.map), args.json)
    if args.cmd == "index":
        return audio_index.run_index(Path(args.audio_dir), Path(args.prd_spec),
                                     Path(args.map), Path(args.out_md),
                                     Path(args.out_json), args.json)
    return audio_index.run_verify(Path(args.audio_dir), Path(args.prd_spec),
                                  Path(args.map), Path(args.out_md),
                                  Path(args.out_json), args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
