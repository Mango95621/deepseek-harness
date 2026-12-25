#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build_size_report.py — 链接 map → 体积归因产物（按目标对象的 flash/RAM 占用 + 区域容量）

用途：编译（链接）失败时回答「谁在吃 flash / RAM」，把这次靠人工做的归因变成机械值。

为什么要有它：整条 flow 唯一的集成/体积信号出现在 build 步的链接阶段，此前 10 轮 worker
零链接；且体积问题不可由 fix worker 在 ≤max_rounds 轮内收敛 → 不进 failure_records，
只作最终报告与人工裁决的输入（事实，不是门禁；不引入任何阈值）。

输入：
  --map-glob   链接 map 反查 glob（工作区根起，如 "**/out/image/*.map"）；命中多份取最新
  --build-log  可选：编译控制台日志，用于摘录 region overflow 原文（ld 的权威口径）
输出 JSON：
  { "available", "map_path", "regions":[{name,origin,length}],
    "sections":{<名>:{size,attributed}}, "usage":{flash,ram},
    "top_flash":[..], "top_ram":[..], "capacity_findings":[原文行] }

map 格式要点（GNU ld）：同一记录可能拆两行——输入段名独占一行，随后
`<空格>0xADDR 0xSIZE <对象>`；同型记录也可能压成一行 ` .text.foo 0xADDR 0xSIZE <对象>`。
因此解析必须「跟踪顶层输出段 + 认两种记录形态」，否则会漏掉全部 .text/.rodata 归因
（实测只读单行形态时 libGPS.a 成员仅入账 1.6 KB，真值 ~510 KB）。

退出码：0 成功（含 map 未命中，输出 available:false）；1 参数/IO 错误。
"""

import argparse
import glob
import json
import os
import re
import sys
from collections import defaultdict
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# 顶层输出段（col 0 起）与「地址+尺寸+对象」记录
_RE_OUT_SEC = re.compile(r'^(\.[\w.]+)\s+0x[0-9a-fA-F]+\s+0x([0-9a-fA-F]+)')
_RE_RECORD = re.compile(r'^\s+(?:\S+\s+)?0x[0-9a-fA-F]+\s+0x([0-9a-fA-F]+)\s+(\S+\.o\)?)\s*$')
# Memory Configuration 表行：name origin length attributes
_RE_REGION = re.compile(r'^(\w+)\s+0x([0-9a-fA-F]+)\s+0x([0-9a-fA-F]+)\s+\S+$')

_ALLOC = {'text', 'rodata', 'data', 'bss', 'sramtext', 'ARM.exidx', 'ARM.extab',
          'init_array', 'fini_array', 'preinit_array', 'eh_frame', 'jcr', 'COMMON'}
_FLASH_PARTS = ('text', 'rodata', 'data', 'sramtext', 'ARM.exidx', 'ARM.extab')
_RAM_PARTS = ('bss', 'data', 'COMMON')
_RE_OVERFLOW = re.compile(r'region\s+[`\']?\w+[`\']?\s+overflowed|(?:FLASH|RAM)\s+overflow')


def _section_key(sec: str) -> str:
    """`.text.tl_foo` / `.text` → `text`；非 `.` 开头原样。"""
    return sec[1:].split('.')[0] if sec.startswith('.') else sec


def parse_map(map_path: Path) -> dict:
    lines = map_path.read_text(encoding='utf-8', errors='replace').splitlines()
    cur = None
    regions = []
    sec_size = defaultdict(int)          # 顶层段头申报尺寸
    per_obj = defaultdict(lambda: defaultdict(int))
    in_memcfg = False
    for ln in lines:
        if ln.startswith('Memory Configuration'):
            in_memcfg = True
            continue
        if in_memcfg:
            if ln.startswith('Linker script'):
                in_memcfg = False
            else:
                m = _RE_REGION.match(ln.strip())
                if m and not m.group(1).startswith('*'):
                    regions.append({'name': m.group(1),
                                    'origin': int(m.group(2), 16),
                                    'length': int(m.group(3), 16)})
                continue

        m0 = _RE_OUT_SEC.match(ln)
        if m0:
            cur = _section_key(m0.group(1))
            sec_size[cur] += int(m0.group(2), 16)
            continue
        m = _RE_RECORD.match(ln)
        if m and cur in _ALLOC:
            per_obj[m.group(2)][cur] += int(m.group(1), 16)

    rows = []
    for obj, secs in per_obj.items():
        flash = sum(v for k, v in secs.items() if k in _FLASH_PARTS)
        ram = sum(v for k, v in secs.items() if k in _RAM_PARTS)
        rows.append({
            'object': obj,
            'unit': obj.replace('\\', '/').split('/')[-1],
            **{k: secs.get(k, 0) for k in ('text', 'rodata', 'data', 'sramtext', 'bss')},
            'flash': flash, 'ram': ram,
        })
    return {
        'regions': regions,
        'sections': {k: {'size': v,
                         'attributed': sum(s.get(k, 0) for s in per_obj.values())}
                     for k, v in sorted(sec_size.items(), key=lambda kv: -kv[1])
                     if k in _ALLOC},
        'rows': rows,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description='链接 map → 体积归因产物（按对象 flash/RAM）')
    ap.add_argument('--map-glob', required=True,
                    help='链接 map 反查 glob（工作区根起，如 "**/out/image/*.map"）')
    ap.add_argument('--build-log', default='', help='可选：编译控制台日志（摘录 overflow 原文）')
    ap.add_argument('--output', required=True, help='输出 JSON 路径')
    ap.add_argument('--top', type=int, default=20, help='top_flash/top_ram 保留条数（默认 20）')
    args = ap.parse_args()

    hits = [p for p in glob.glob(args.map_glob, recursive=True) if os.path.isfile(p)]
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)

    if not hits:
        out.write_text(json.dumps({'available': False, 'searched': args.map_glob},
                                  indent=2, ensure_ascii=False), encoding='utf-8')
        print(f"[build_size_report] map 未命中（{args.map_glob}）→ available:false → {out}")
        return 0

    map_path = Path(max(hits, key=lambda p: os.path.getmtime(p)))
    parsed = parse_map(map_path)
    rows = parsed['rows']
    flash_total = sum(r['flash'] for r in rows)
    ram_total = sum(r['ram'] for r in rows)

    capacity: list[str] = []
    if args.build_log and Path(args.build_log).is_file():
        for raw in Path(args.build_log).read_text(encoding='utf-8', errors='replace').splitlines():
            line = re.sub(r'\s*\.\.\.（共 \d+ 字符，已截断）\s*$', '', raw.strip())
            if line and _RE_OVERFLOW.search(line) and line not in capacity:
                capacity.append(line)

    report = {
        'available': True,
        'map_path': str(map_path),
        'map_candidates': len(hits),
        'regions': parsed['regions'],
        'sections': parsed['sections'],
        'usage': {'flash': flash_total, 'ram': ram_total},
        'top_flash': sorted(rows, key=lambda r: -r['flash'])[:args.top],
        'top_ram': sorted(rows, key=lambda r: -r['ram'])[:args.top],
        'capacity_findings': capacity,
    }
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')

    hdr = ' '.join(f"{r['name']}={r['length'] // 1024}KB" for r in parsed['regions'])
    print(f"[build_size_report] {map_path} | 区域: {hdr} | 归因 flash={flash_total / 1024:.1f}KB "
          f"ram={ram_total / 1024:.1f}KB → {out}")
    for r in report['top_flash'][:5]:
        print(f"    flash {r['flash']:>8,}  {r['unit']}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
