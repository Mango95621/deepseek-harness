#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""render_prompt — 单次机械渲染 ut-worker role prompt（旧文 Dispatch「Prompt rendering（LD-018）」）。

旧单体随包 `scripts/render_prompt.py` 收编（逐字同源；仅去掉脚本自述里对 skill 包布局的描述，
改为本架构的 cell 资产事实）。三条承载规则（旧文逐字）：
  ① 单次渲染——派发前渲染一次落 `project/traceability/dispatch/` 并取 sha256；渲染产物是 worker 收到的
     权威 role 依据，`prompt_path` 仅作溯源登记；禁止把本批未用到的 prompt 预读进 controller 上下文，
     也禁止「Read 模板 → 物化临时 prompt → 再 Read」的多趟循环；
  ② 确定性机械渲染——按锚点最长优先摘出全部裸值锚点，再以本轮 run_parameters 的权威值填充，
     填值后不再对已填值二次替换（值里含别的锚点也不会触发双重替换）；渲染输入只有 prompt 常量与
     本轮参数，不含 attempt / 时间戳 / 环境状态——同模块同参数任何重派重渲染逐字节一致；
     替换不由 AI 凭语义改写；`--require` 锚点在源 prompt 缺失 rc=3 即停，不带残留派发；
  ③ 边界不变（LD-027 盲派发）——渲染只作用于交付副本，`templates/prompts/ut-worker.md` 原文
     保持 byte-faithful；渲染产物落 `project/traceability/dispatch/`（运行态三分区之 runtime/，禁 /tmp、
     禁裸 .spawn）。

本脚本只读 `--prompt` 指名的文件，不读迁移记录 / 切片库 / 审计目录，不携带任何模型或工具语义。
仅 stdlib。stdout = 渲染后 prompt 全文（UTF-8，逐字节）；stderr = 一行 JSON 诊断。
退出码：0 成功；2 用法错（--map 形制）；3 必含锚点缺失 / 已映射锚点残留；4 读文件失败。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Optional, Sequence

EXIT_USAGE = 2
EXIT_REQUIRE = 3
EXIT_IO = 4

_START = "\x00R:"
_END = ":R\x00"


def _parse_pairs(raw: Sequence[str]) -> dict[str, str]:
    pairs: dict[str, str] = {}
    for item in raw:
        anchor, sep, value = item.partition("=")
        if not sep or not anchor:
            raise ValueError(f"--map expects ANCHOR=VALUE, got: {item!r}")
        if anchor in pairs:
            raise ValueError(f"duplicate anchor: {anchor!r}")
        pairs[anchor] = value
    return pairs


def render(text: str, pairs: dict[str, str]) -> tuple[str, dict[str, int]]:
    """按最长锚点优先 + NUL 哨兵通道，逐锚点替换恰好一次（无二次替换）。"""

    order = sorted(pairs, key=len, reverse=True)
    carried = text
    counts: dict[str, int] = {}
    for rank, anchor in enumerate(order):
        token = f"{_START}{rank}{_END}"
        found = carried.count(anchor)
        if found:
            counts[anchor] = found
        carried = carried.replace(anchor, token)
    for rank, anchor in enumerate(order):
        carried = carried.replace(f"{_START}{rank}{_END}", pairs[anchor])
    return carried, counts


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Render a prompt template by deterministic anchor replacement."
    )
    parser.add_argument("--prompt", required=True, type=Path,
                        help="prompt template file; read-only, never written back")
    parser.add_argument("--map", action="append", default=[],
                        metavar="ANCHOR=VALUE",
                        help="anchor replacement pair; repeat for all pairs")
    parser.add_argument("--require", action="append", default=[],
                        metavar="ANCHOR",
                        help="anchor that must occur at least once; exit 3 otherwise")
    args = parser.parse_args(argv)

    try:
        pairs = _parse_pairs(args.map)
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        return EXIT_USAGE
    try:
        with open(args.prompt, "r", encoding="utf-8", newline="") as handle:
            text = handle.read()
    except OSError as exc:
        print(json.dumps({"ok": False, "error": f"read failed: {exc}"}),
              file=sys.stderr)
        return EXIT_IO

    try:
        sys.stderr.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):   # 非 tty / 老解释器兜底
        pass

    rendered, counts = render(text, pairs)
    missing = [anchor for anchor in args.require if counts.get(anchor, 0) == 0]
    if missing:
        print(json.dumps({"ok": False, "error": "REQUIRED_ANCHOR_MISSING",
                          "missing": missing}, ensure_ascii=False), file=sys.stderr)
        return EXIT_REQUIRE

    # 残留自检：已映射锚点在渲染产物中计数必须归零（旧文「残留已映射锚点计数非零同样视为失败」）
    residue = {anchor: rendered.count(anchor) for anchor in pairs if rendered.count(anchor)}
    if residue:
        print(json.dumps({"ok": False, "error": "ANCHOR_RESIDUE",
                          "residue": residue}, ensure_ascii=False), file=sys.stderr)
        return EXIT_REQUIRE

    sys.stdout.buffer.write(rendered.encode("utf-8"))
    sys.stdout.buffer.flush()
    print(json.dumps({"ok": True, "prompt": str(args.prompt),
                      "replacements": counts,
                      "declared": sorted(pairs)}, ensure_ascii=False),
          file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
