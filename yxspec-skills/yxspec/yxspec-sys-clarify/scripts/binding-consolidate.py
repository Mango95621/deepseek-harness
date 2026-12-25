#!/usr/bin/env python3
# strategies/binding/consolidate/run.py
"""consolidate 策略（provides: binding）—— BASELINE-BINDING 头部机械核验。

旧 GEN-BINDING 的五类提取由模型完成（参考材料 → consolidated summary，无确定性脚本可代跑）；
本 run.py 只做门控级的机械判定：Binding 存在性 + 头部 version/generated_at 齐备性。
rc 语义：0=头部齐备；2=文件缺失；3=binding_header_incomplete（缺 version 或 generated_at）。
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402


def run(binding: str, json_out: bool) -> int:
    p = Path(binding)
    if not p.exists():
        return emit({"ok": False, "error": f"binding_missing: {p}",
                     "hint": "按策略正文提取五大类生成 Binding 后重跑本步"}, json_out, rc=2)
    # 全文扫描（旧实现 head[:4000] 截断：富 frontmatter 的长 protocols 段会把 sw_baseline /
    # hw_topology / known_gaps 挤出窗口 → 三类误报 absent）
    text = p.read_text(encoding="utf-8", errors="replace")
    has_version = re.search(r"(?m)^version\s*:", text) is not None
    has_generated = re.search(r"(?m)^generated_at\s*:", text) is not None
    if not (has_version and has_generated):
        return emit({
            "ok": False,
            "stop": "binding_header_incomplete",
            "missing": [k for k, v in (("version", has_version),
                                       ("generated_at", has_generated)) if not v],
            "hint": "补写头部缺失字段（version/generated_at 实时取值）后重跑本步",
        }, json_out, rc=3)
    # 粗粒度五类骨架盘点（缺类只告警不阻塞——空项目可能合法缺某类参考材料）
    sections = {name: (re.search(rf"(?m)^{name}\s*:", text) is not None)
                for name in ("hardware", "protocols", "sw_baseline", "hw_topology", "known_gaps")}
    return emit({
        "ok": True,
        "binding": str(p),
        "version_present": True,
        "generated_at_present": True,
        "sections": {k: ("present" if v else "absent") for k, v in sections.items()},
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="consolidate")
    p.add_argument("--binding", required=True, help="BASELINE-BINDING 路径（= artifact.binding）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.binding, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
