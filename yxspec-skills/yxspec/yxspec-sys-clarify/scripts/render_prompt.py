#!/usr/bin/env python3
"""Mechanically render a worker prompt template for one dispatch (LD-018).

Copy this file to ``<target-skill>/scripts/render_prompt.py`` when a migrated
flow delivers worker role prompts via the blind-dispatch spawn-file channel
(LD-027).  The controller declares its anchor map in SKILL.md, builds
``--map`` pairs from the run's authoritative parameters, redirects stdout to
a dispatch file, and hashes it — the rendered text never enters
the controller context.  The stored ``prompts/*.md`` bodies stay
byte-faithful; rendering never writes them back.

> 迁移落位：源包的渲染产物落点 `project/traceability/spawn/dispatch/` 按运行态三分区改为
> `project/traceability/dispatch/`（禁裸 `.spawn`、禁 `/tmp`）；调用方 run.py `--mode prepare`
> 负责建目录、把 stdout 重定向到该落点、算 sha256 并回吐诊断计数。

This script reads only the file named by ``--prompt``.  It never reads
migration records, contract slices, or any audit directory, and it carries no
model or tool semantics.  Output is byte-exact: the prompt text goes to
stdout, one JSON diagnostics line goes to stderr.  Replacement is structural:
every anchor occurrence is first pulled out in longest-first order into a
sentinel channel, then values are sequential verbatim insertion with no
re-scan, so a value that legitimately contains another anchor (e.g. a full
path embedding a bucket slug) cannot trigger double substitution.  Sentinel
bytes are NUL-delimited and cannot occur in ordinary UTF-8 prompt text.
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
    """Replace every anchor exactly once via the sentinel channel."""

    order = sorted(pairs, key=len, reverse=True)
    carried = text
    counts: dict[str, int] = {}
    for rank, anchor in enumerate(order):
        token = f"{_START}{rank}{_END}"
        found = carried.count(anchor)
        if found:
            counts[anchor] = wrong_count_guard(counts, anchor, found)
        carried = carried.replace(anchor, token)
    for rank, anchor in enumerate(order):
        carried = carried.replace(f"{_START}{rank}{_END}", pairs[anchor])
    return carried, counts


def wrong_count_guard(counts: dict[str, int], anchor: str, found: int) -> int:
    """Bookkeeping helper kept trivial for clarity and future hooks."""

    counts[anchor] = found
    return found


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

    rendered, counts = render(text, pairs)
    missing = [anchor for anchor in args.require if counts.get(anchor, 0) == 0]
    if missing:
        print(json.dumps({"ok": False, "error": "REQUIRED_ANCHOR_MISSING",
                          "missing": missing}), file=sys.stderr)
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
