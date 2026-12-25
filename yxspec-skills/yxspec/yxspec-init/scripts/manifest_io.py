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
AUDIO_EXTS = {'.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.wma'}


def classify(ext: str) -> str:
    e = ext.lower()
    if e in NATIVE_EXTS:
        return 'native'
    if e in CONVERT_EXTS:
        return 'convert'
    if e in ATTACHMENT_EXTS:
        return 'attachment'
    if e in AUDIO_EXTS:
        return 'audio'
    return 'unknown'


def sha256_of(path: Path, chunk: int = 65536) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for blk in iter(lambda: f.read(chunk), b''):
            h.update(blk)
    return h.hexdigest()


def sha256_of_content(path: Path) -> str:
    """对 .md 文件计算归一化 SHA：
    - 统一剥离 `## Clarification Notes` 段（无该段时为 no-op）后，
      将尾部空白归一化为单个换行再哈希。
    - 归一化保证副本（merge-amb 注入过 notes）与原始 raw 文件可比对一致，
      即使 raw 以多个换行/无换行结尾（如 `...|\n\n`）也不会因 rstrip+'\n'
      失配而触发 copy-native 误重拷（避免冲掉已注入的 Clarification Notes）。
    非 .md 文件始终回退到原始字节 SHA。"""
    p = Path(path)
    if p.suffix.lower() != '.md':
        return sha256_of(p)
    try:
        text = p.read_text(encoding='utf-8')
    except (UnicodeDecodeError, OSError):
        return sha256_of(p)
    stripped = _CLARIFICATION_RE.sub('', text).rstrip() + '\n'
    return hashlib.sha256(stripped.encode('utf-8')).hexdigest()


def is_ignored(rel_path: str, ignore_paths: Iterable[str] | None) -> bool:
    """判断 rel_path（相对 raw_root）是否命中忽略前缀（init 单次运行 --ignore-path）。

    前缀语义：rel == prefix 或 rel.startswith(prefix + '/')。
    前缀按 raw_root 下相对路径书写（如 '01_原始客户输入/uiue'），容忍尾斜杠。
    无配置 / 空前缀 → False（不忽略）。单次运行生效，不写入持久配置。
    """
    if not ignore_paths:
        return False
    for prefix in ignore_paths:
        prefix = (prefix or '').strip().strip('/')
        if not prefix:
            continue
        if rel_path == prefix or rel_path.startswith(prefix + '/'):
            return True
    return False


def filter_ignored(entries: Iterable[dict], ignore_paths: Iterable[str] | None) -> list[dict]:
    """按忽略前缀过滤条目列表；ignore_paths 为空时原样返回。"""
    if not ignore_paths:
        return list(entries)
    return [e for e in entries if not is_ignored(e['path'], ignore_paths)]


def scan_raw(raw_root: Path, ignore_paths: Iterable[str] | None = None) -> list[dict]:
    raw_root = Path(raw_root)
    entries: list[dict] = []
    for p in sorted(raw_root.rglob('*')):
        if not p.is_file():
            continue
        if p.name.startswith('.'):      # 点文件/占位符（.gitkeep/.DS_Store）不入清单
            continue
        rel = p.relative_to(raw_root).as_posix()
        if is_ignored(rel, ignore_paths):
            continue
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


def save_manifest(entries: list[dict], out_path: Path, raw_root: str = 'project/inputs/raw/',
                  ignore_paths: Iterable[str] | None = None) -> None:
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ignored = sorted({p.strip('/') for p in (ignore_paths or []) if p and p.strip().strip('/')})
    payload = {
        'raw_root': raw_root,
        'entry_count': len(entries),
        'kinds': {
            'native': sum(1 for e in entries if e['kind'] == 'native'),
            'convert': sum(1 for e in entries if e['kind'] == 'convert'),
            'attachment': sum(1 for e in entries if e['kind'] == 'attachment'),
            'audio': sum(1 for e in entries if e['kind'] == 'audio'),
            'unknown': sum(1 for e in entries if e['kind'] == 'unknown'),
        },
        'entries': entries,
    }
    if ignored:
        payload['ignored_paths'] = ignored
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
