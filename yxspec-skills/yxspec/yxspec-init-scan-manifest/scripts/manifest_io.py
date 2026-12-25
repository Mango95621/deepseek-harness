"""manifest_io — raw/ 目录扫描 + SHA-256 计算 + manifest.json 读写。

模块职责：
- scan_raw(raw_root): 递归扫描，返回 [{path, sha256, size, ext, kind, parse_status}]
- save_manifest / load_manifest: JSON 持久化
- diff_manifests: SHA 对比（added / modified / deleted / unchanged）
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Iterable

_CLARIFICATION_RE = re.compile(
    r'\n+## Clarification Notes\n.*?(?=\n## |\Z)',
    flags=re.DOTALL,
)

NATIVE_EXTS = {'.md', '.txt', '.json', '.yaml', '.yml'}
CONVERT_EXTS = {'.xls', '.xlsx', '.doc', '.docx', '.pdf', '.ppt', '.pptx'}
ATTACHMENT_EXTS = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp'}


def classify(ext: str) -> str:
    e = ext.lower()
    if e in NATIVE_EXTS:
        return 'native'
    if e in CONVERT_EXTS:
        return 'convert'
    if e in ATTACHMENT_EXTS:
        return 'attachment'
    return 'unknown'


def sha256_of(path: Path, chunk: int = 65536) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for blk in iter(lambda: f.read(chunk), b''):
            h.update(blk)
    return h.hexdigest()


def sha256_of_content(path: Path) -> str:
    """对 .md 副本计算 SHA：
    - 若文件不含 `## Clarification Notes` 段：等价于 sha256_of（原始字节）
    - 若含 Notes 段：剥离该段后再哈希（避免 merge-amb 注入导致 SHA 漂移）
    非 .md 文件始终回退到原始字节 SHA。"""
    p = Path(path)
    if p.suffix.lower() != '.md':
        return sha256_of(p)
    try:
        text = p.read_text(encoding='utf-8')
    except (UnicodeDecodeError, OSError):
        return sha256_of(p)
    if '## Clarification Notes' not in text:
        return sha256_of(p)
    stripped = _CLARIFICATION_RE.sub('', text).rstrip() + '\n'
    return hashlib.sha256(stripped.encode('utf-8')).hexdigest()


def scan_raw(raw_root: Path) -> list[dict]:
    raw_root = Path(raw_root)
    entries: list[dict] = []
    for p in sorted(raw_root.rglob('*')):
        if not p.is_file():
            continue
        if p.name.startswith('.'):      # 点文件/占位符（.gitkeep/.DS_Store）不入清单
            continue
        rel = p.relative_to(raw_root).as_posix()
        ext = p.suffix.lower()
        kind = classify(ext)
        entries.append({
            'path': rel,
            'sha256': sha256_of(p),
            'size': p.stat().st_size,
            'ext': ext,
            'kind': kind,
            'parse_status': 'pending',
        })
    return entries


def save_manifest(entries: list[dict], out_path: Path, raw_root: str = 'project/inputs/raw/') -> None:
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        'raw_root': raw_root,
        'entry_count': len(entries),
        'kinds': {
            'native': sum(1 for e in entries if e['kind'] == 'native'),
            'convert': sum(1 for e in entries if e['kind'] == 'convert'),
            'attachment': sum(1 for e in entries if e['kind'] == 'attachment'),
            'unknown': sum(1 for e in entries if e['kind'] == 'unknown'),
        },
        'entries': entries,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')


def load_manifest(path: Path) -> dict:
    return json.loads(Path(path).read_text(encoding='utf-8'))


def diff_manifests(prev: list[dict], curr: list[dict]) -> dict:
    prev_map = {e['path']: e['sha256'] for e in prev}
    curr_map = {e['path']: e['sha256'] for e in curr}
    added = sorted(set(curr_map) - set(prev_map))
    deleted = sorted(set(prev_map) - set(curr_map))
    modified = sorted(p for p in set(prev_map) & set(curr_map) if prev_map[p] != curr_map[p])
    unchanged = sorted(p for p in set(prev_map) & set(curr_map) if prev_map[p] == curr_map[p])
    return {
        'added': added,
        'modified': modified,
        'deleted': deleted,
        'unchanged': unchanged,
    }


def filter_by_kind(entries: Iterable[dict], kind: str) -> list[dict]:
    return [e for e in entries if e['kind'] == kind]
