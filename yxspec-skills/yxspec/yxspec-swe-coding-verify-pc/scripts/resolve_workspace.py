#!/usr/bin/env python3
"""Resolve a target flow's business workspace without relying on package layout.

Copy this file to ``<target-skill>/scripts/resolve_workspace.py`` when a
migrated flow needs project-relative paths.  The package location is reported
for diagnostics only; it is never used as a search root for the workspace.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Iterable, List, Optional, Sequence


EXIT_USAGE = 2
EXIT_NOT_FOUND = 3
EXIT_AMBIGUOUS = 4
EXIT_INVALID = 5


def _real(path: Path) -> Path:
    """Return the filesystem identity used for all comparisons and output."""

    return path.expanduser().resolve(strict=False)


def _marker(raw: str) -> Path:
    marker = Path(raw)
    if marker.is_absolute() or ".." in marker.parts:
        raise ValueError("markers must be relative paths without '..'")
    if str(marker) in ("", "."):
        raise ValueError("a marker must name a file or directory")
    return marker


def _ancestors(start: Path) -> Iterable[Path]:
    current = _real(start)
    if current.exists() and current.is_file():
        current = current.parent
    while True:
        yield current
        parent = current.parent
        if parent == current:
            return
        current = parent


def _matches(root: Path, markers: Sequence[Path]) -> bool:
    return all((root / marker).exists() for marker in markers)


def _failure(code: str, message: str, exit_code: int, **details: object) -> int:
    payload = {
        "ok": False,
        "error": {"code": code, "message": message, **details},
    }
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True))
    return exit_code


def resolve(
    workspace_root: Optional[str], start: str, marker_values: Sequence[str]
) -> tuple[int, dict]:
    try:
        markers = [_marker(value) for value in marker_values]
    except ValueError as exc:
        return EXIT_INVALID, {
            "ok": False,
            "error": {
                "code": "WORKSPACE_MARKER_INVALID",
                "message": str(exc),
            },
        }

    if not markers:
        return EXIT_INVALID, {
            "ok": False,
            "error": {
                "code": "WORKSPACE_MARKER_REQUIRED",
                "message": "provide at least one flow-specific --require marker",
            },
        }

    if workspace_root:
        root = _real(Path(workspace_root))
        if not root.is_dir():
            return EXIT_NOT_FOUND, {
                "ok": False,
                "error": {
                    "code": "WORKSPACE_ROOT_NOT_FOUND",
                    "message": "explicit workspace root is not a directory",
                    "workspace_root": str(root),
                },
            }
        if not _matches(root, markers):
            missing = [str(marker) for marker in markers if not (root / marker).exists()]
            return EXIT_INVALID, {
                "ok": False,
                "error": {
                    "code": "WORKSPACE_MARKER_MISSING",
                    "message": "explicit workspace root does not satisfy markers",
                    "workspace_root": str(root),
                    "missing_markers": missing,
                },
            }
        source = "explicit"
    else:
        start_path = _real(Path(start))
        if not start_path.exists():
            return EXIT_NOT_FOUND, {
                "ok": False,
                "error": {
                    "code": "WORKSPACE_START_NOT_FOUND",
                    "message": "resolver start path does not exist",
                    "start": str(start_path),
                },
            }
        candidates = [root for root in _ancestors(start_path) if _matches(root, markers)]
        if not candidates:
            return EXIT_NOT_FOUND, {
                "ok": False,
                "error": {
                    "code": "WORKSPACE_ROOT_NOT_FOUND",
                    "message": "no ancestor satisfies all flow-specific markers",
                    "start": str(start_path),
                    "required_markers": [str(marker) for marker in markers],
                },
            }
        if len(candidates) != 1:
            return EXIT_AMBIGUOUS, {
                "ok": False,
                "error": {
                    "code": "WORKSPACE_ROOT_AMBIGUOUS",
                    "message": "multiple ancestors satisfy all flow-specific markers",
                    "start": str(start_path),
                    "candidates": [str(root) for root in candidates],
                },
            }
        root = candidates[0]
        source = "ancestor-search"

    package_root = _real(Path(__file__).parent.parent)
    project_dir = root / "project"
    result = {
        "ok": True,
        "package_root": str(package_root),
        "workspace_root": str(root),
        "project_dir": str(project_dir) if project_dir.is_dir() else None,
        "required_markers": [str(marker) for marker in markers],
        "resolution": source,
    }
    return 0, result


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Resolve a unique business workspace from explicit root or ancestor markers."
    )
    parser.add_argument(
        "--workspace-root",
        help="explicit workspace root; it is validated but never searched from package layout",
    )
    parser.add_argument(
        "--start",
        default=str(Path.cwd()),
        help="directory/file from which ancestor search starts (default: current directory)",
    )
    parser.add_argument(
        "--require",
        action="append",
        required=True,
        metavar="RELATIVE_PATH",
        help="flow-specific file or directory marker; repeat for all required markers",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = _parser().parse_args(argv)
    exit_code, payload = resolve(args.workspace_root, args.start, args.require)
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
