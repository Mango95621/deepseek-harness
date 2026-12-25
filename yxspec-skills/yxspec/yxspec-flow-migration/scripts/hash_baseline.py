#!/usr/bin/env python3
"""hash_baseline.py — produce a validator-compatible baseline hash map.

The flow contract's ``source.baseline.files_sha256`` maps a short key
(convention: file basename) to the sha256 of the file content with
newlines normalized to LF.  Record authors kept guessing raw-vs-normalized
and wrote wrong hashes (caught by self-review twice in real migrations);
this tool eliminates that error class by emitting the exact format both
existing records and the validator accept (the validator's ``_hash_matches``
accepts raw, LF-normalized, and LF->CRLF-rebuilt variants — LF-normalized
is the canonical registration form).

Usage:
    python3 hash_baseline.py FILE [FILE ...] [--raw]

Prints a JSON object ``{"<basename>": "<sha256>", ...}`` on stdout; with
``--raw`` the hash is over the raw bytes instead of LF-normalized text
(only for files that must be compared byte-exactly regardless of EOL).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path


def _lf_normalized_sha256(path: Path) -> str:
    data = path.read_bytes()
    data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    return hashlib.sha256(data).hexdigest()


def _raw_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Emit a validator-compatible source baseline hash map "
                    "(LF-normalized sha256 keyed by file basename)."
    )
    parser.add_argument("files", nargs="+", type=Path,
                        help="source files to hash")
    parser.add_argument("--raw", action="store_true",
                        help="hash raw bytes instead of LF-normalized text")
    args = parser.parse_args()

    out: dict[str, str] = {}
    failed: list[str] = []
    for path in args.files:
        if not path.is_file():
            failed.append(str(path))
            continue
        key = path.name
        out[key] = _raw_sha256(path) if args.raw else _lf_normalized_sha256(path)
    if failed:
        print(json.dumps({"error": "files_not_found", "paths": failed}),
              file=sys.stderr)
        return 2
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
