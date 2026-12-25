"""bucket_planner — 按工作包体量切桶。

切桶规则：
- native 文件按贪心算法切桶（≤ max_files & ≤ max_kb）
- convert 文件每个单独成桶（处理重，并发隔离）
- attachment 不派 worker，仅在 manifest 标记
- 同一顶层分区（01/02/...）尽量切在同桶，跨分区拆桶
"""

from __future__ import annotations

from collections import defaultdict
from typing import Iterable


def _top_partition(rel_path: str, depth: int = 1) -> str:
    """取分区分组键。depth=1（默认）取首段；depth=0 整路径单分区（flat raw/ 整体贪心，
    防无顶层分区目录的平台每文件独占一桶）。"""
    if depth <= 0:
        return '*'
    parts = rel_path.split('/')
    return '/'.join(parts[:depth]) if len(parts) > depth else rel_path


def plan_native(entries: list[dict], max_files: int = 15, max_kb: int = 300,
                components: dict[str, str] | None = None,
                partition_depth: int = 1) -> list[dict]:
    """对 native 文件切桶。返回 [{bucket_id, kind, files, total_size, partition}].

    partition_depth：分区分组深度（1=顶层分区；0=整树单分区，适用无顶层分区目录的 flat raw/）。
    components：A2 引用连通分量映射 {path: component_root}。给定时，同一连通分量的
    文件**优先同桶**——贪心装填以连通分量为单位（分量内按原顺序），分量整体超过
    max_files/max_kb 时才在分量内部继续切分（降级，不强行合桶破坏上限）。
    """
    max_bytes = max_kb * 1024
    buckets: list[dict] = []
    by_partition: dict[str, list[dict]] = defaultdict(list)
    for e in entries:
        by_partition[_top_partition(e['path'], partition_depth)].append(e)

    for partition in sorted(by_partition):
        part_entries = by_partition[partition]
        if components:
            # 以连通分量分组；同分量聚合，保持分量内原顺序
            comp_order: list[str] = []
            by_comp: dict[str, list[dict]] = defaultdict(list)
            for e in part_entries:
                root = components.get(e['path'], e['path'])
                if root not in by_comp:
                    comp_order.append(root)
                by_comp[root].append(e)
            units = [by_comp[r] for r in comp_order]
        else:
            units = [[e] for e in part_entries]

        cur: list[dict] = []
        cur_size = 0
        for unit in units:
            unit_size = sum(e['size'] for e in unit)
            # 当前桶非空且加入本单元会超上限 → 先收桶
            if cur and (len(cur) + len(unit) > max_files or cur_size + unit_size > max_bytes):
                buckets.append(_make_bucket('native', partition, cur))
                cur, cur_size = [], 0
            # 单元本身超上限（大分量）→ 单元内部按原贪心继续切
            if len(unit) > max_files or unit_size > max_bytes:
                for e in unit:
                    if cur and (len(cur) >= max_files or cur_size + e['size'] > max_bytes):
                        buckets.append(_make_bucket('native', partition, cur))
                        cur, cur_size = [], 0
                    cur.append(e)
                    cur_size += e['size']
            else:
                cur.extend(unit)
                cur_size += unit_size
        if cur:
            buckets.append(_make_bucket('native', partition, cur))
    return buckets


def plan_convert(entries: list[dict]) -> list[dict]:
    """convert 文件每个单独成桶。"""
    return [_make_bucket('convert', _top_partition(e['path']), [e]) for e in entries]


def plan_attachment(entries: list[dict]) -> list[dict]:
    """attachment 不派 worker，归一桶供 copy 阶段使用。"""
    if not entries:
        return []
    return [{
        'bucket_id': 'INIT-ATT',
        'kind': 'attachment',
        'partition': '*',
        'files': [e['path'] for e in entries],
        'total_size': sum(e['size'] for e in entries),
        'skip_worker': True,
    }]


def _make_bucket(kind: str, partition: str, files: list[dict]) -> dict:
    return {
        'bucket_id': None,  # 由 plan_all 统一编号
        'kind': kind,
        'partition': partition,
        'files': [e['path'] for e in files],
        'total_size': sum(e['size'] for e in files),
        'skip_worker': False,
    }


def plan_all(manifest_entries: list[dict], max_files: int = 15, max_kb: int = 300,
             refs: list[dict] | None = None,
             components: dict[str, str] | None = None,
             partition_depth: int = 1) -> list[dict]:
    native = [e for e in manifest_entries if e['kind'] == 'native']
    convert = [e for e in manifest_entries if e['kind'] == 'convert']
    attach = [e for e in manifest_entries if e['kind'] == 'attachment']

    buckets = []
    buckets.extend(plan_native(native, max_files=max_files, max_kb=max_kb,
                               components=components, partition_depth=partition_depth))
    buckets.extend(plan_convert(convert))
    buckets.extend(plan_attachment(attach))

    seq_native = 1
    seq_convert = 1
    for b in buckets:
        if b['kind'] == 'native':
            b['bucket_id'] = f'INIT-W{seq_native:02d}'
            seq_native += 1
        elif b['kind'] == 'convert':
            b['bucket_id'] = f'INIT-WC{seq_convert:02d}'
            seq_convert += 1

    # A2/A3：标注跨桶引用——引用双方在切桶后仍被拆散的，供 brief 注入桶外摘要降级。
    if refs:
        path2bucket: dict[str, str] = {}
        for b in buckets:
            for f in b['files']:
                path2bucket[f] = b['bucket_id']
        for r in refs:
            fb, tb = path2bucket.get(r['from']), path2bucket.get(r['to'])
            if fb and tb and fb != tb:
                for b in buckets:
                    if b['bucket_id'] == fb:
                        b.setdefault('cross_bucket_refs', []).append({
                            'to': r['to'], 'hint': r.get('hint', ''), 'line': r.get('line', 0),
                        })
    return buckets


def summarize(buckets: Iterable[dict]) -> dict:
    bs = list(buckets)
    return {
        'total_buckets': len(bs),
        'native_buckets': sum(1 for b in bs if b['kind'] == 'native'),
        'convert_buckets': sum(1 for b in bs if b['kind'] == 'convert'),
        'attachment_buckets': sum(1 for b in bs if b['kind'] == 'attachment'),
        'worker_buckets': sum(1 for b in bs if not b.get('skip_worker')),
        'total_files': sum(len(b['files']) for b in bs),
    }
