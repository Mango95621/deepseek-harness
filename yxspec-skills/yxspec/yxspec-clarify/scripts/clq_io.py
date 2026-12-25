"""clq_io — CLQ index / batch JSON 的读写。"""

from __future__ import annotations

import json
from pathlib import Path


def save_clq_index(items: list[dict], out_path: Path) -> None:
    p = Path(out_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(
        json.dumps({'count': len(items), 'items': items}, ensure_ascii=False, indent=2),
        encoding='utf-8',
    )


def load_clq_index(path: Path) -> list[dict]:
    d = json.loads(Path(path).read_text(encoding='utf-8'))
    return d.get('items', [])


def group_by_bucket(items: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for it in items:
        out.setdefault(it['bucket_id'], []).append(it)
    return out


def group_by_file(items: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for it in items:
        out.setdefault(it['source_path'], []).append(it)
    return out


def filter_by_severity(items: list[dict], severity: str) -> list[dict]:
    return [i for i in items if i.get('severity') == severity]


def next_clq_seq(existing: list[dict]) -> int:
    nums = []
    for it in existing:
        cid = it.get('clq_id', '')
        if cid.startswith('CLQ-'):
            try:
                nums.append(int(cid[4:]))
            except ValueError:
                pass
    return (max(nums) + 1) if nums else 1
