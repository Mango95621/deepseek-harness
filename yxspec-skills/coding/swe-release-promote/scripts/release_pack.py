#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 原型标注：旧仓 swe-release/scripts/release_pack.py 的**原型副本**（未改造）；随 swe-release pack-state 步
# 携带。stdlib 自包含（argparse/shutil/sys/zipfile）。
"""Package release artifacts into a zip for customer delivery.

Run from project root:
    python .claude/skills/swe-release/scripts/release_pack.py \
        --version <FULL_VERSION> --report <path> [--out <dir>]
"""

import argparse
import shutil
import sys
import zipfile
from datetime import datetime
from pathlib import Path


def pack(version: str, report: str, out: str = None) -> str:
    """Collect release artifacts and zip them.

    Returns path to created zip file.
    sys.exit(1) if no *_release.zip firmware found.
    sys.exit(2) if report file not found.
    """
    report_path = Path(report)
    if not report_path.exists():
        print(f'ERROR: report not found: {report_path}', file=sys.stderr)
        sys.exit(2)

    # 默认按 stage 分层：project/build/{beta|rc|releases}/
    if out is None:
        # 从 report 路径里抽 stage 子目录作为 out
        # report 位置形如 project/build/<stage>/<full>_<date>/release-report.md
        out = str(report_path.parent.parent)

    build_dir = Path('project/source/app_src/_build')
    firmware_files = sorted(build_dir.glob('*_release.zip')) if build_dir.exists() else []
    if not firmware_files:
        print(
            f'ERROR: no *_release.zip in {build_dir} -- run the build step first.',
            file=sys.stderr,
        )
        sys.exit(1)

    today = datetime.now().strftime('%Y%m%d')
    pack_name = f'{version}_{today}'
    out_dir = Path(out)
    temp_dir = out_dir / f'_{pack_name}_tmp'
    temp_dir.mkdir(parents=True, exist_ok=True)

    manifest = []

    try:
        shutil.copy2(report_path, temp_dir / 'release-report.md')
        manifest.append(('release-report.md', report_path.stat().st_size))

        fw_dst = temp_dir / 'firmware'
        fw_dst.mkdir()
        for f in firmware_files:
            shutil.copy2(f, fw_dst / f.name)
            manifest.append((f'firmware/{f.name}', f.stat().st_size))

        specs_dst = temp_dir / 'specs'
        specs_dst.mkdir()
        for pattern in ('SW-SRS-*.md', 'SW-SRS-*.yaml', 'SW-ARCH-*.md',
                         'SW-ARCH-*.yaml', 'SW-DDD-*.md', 'SW-IF-*.md',
                         'SYS-REQ-*.md', 'PRD-*.md'):
            for f in sorted(Path('project/specs').rglob(pattern)):
                if '.bak' in f.name:
                    continue
                rel = f.relative_to(Path('project/specs'))
                target = specs_dst / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, target)
                manifest.append((f'specs/{rel.as_posix()}', f.stat().st_size))

        rpt_dst = temp_dir / 'tests' / 'reports'
        rpt_dst.mkdir(parents=True)
        for f in sorted(Path('project/tests/reports').glob('*.md')):
            shutil.copy2(f, rpt_dst / f.name)
            manifest.append((f'tests/reports/{f.name}', f.stat().st_size))

        static_src = Path('project/tests/static')
        if static_src.exists():
            static_dst = temp_dir / 'tests' / 'static'
            shutil.copytree(str(static_src), str(static_dst))
            for f in sorted(static_dst.rglob('*')):
                if f.is_file():
                    rel = str(f.relative_to(temp_dir)).replace('\\', '/')
                    manifest.append((rel, f.stat().st_size))

        zip_path = out_dir / f'{pack_name}.zip'
        with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as zf:
            for f in sorted(temp_dir.rglob('*')):
                if f.is_file():
                    arcname = str(f.relative_to(temp_dir)).replace('\\', '/')
                    zf.write(f, arcname)

    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)

    total_kb = zip_path.stat().st_size // 1024
    print(f'\nPassed: {zip_path} ({total_kb} KB)')
    print(f'\n交付物清单 ({len(manifest)} 个文件):')
    for name, size in manifest:
        val, unit = (size // 1024, 'KB') if size >= 1024 else (size, 'B')
        print(f'  {name} ({val} {unit})')

    return str(zip_path)


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except AttributeError:
        pass  # Python < 3.7 fallback
    p = argparse.ArgumentParser(description='Package release artifacts')
    p.add_argument('--version', required=True)
    p.add_argument('--report', required=True)
    p.add_argument('--out', default=None, help='输出目录；默认按 report 路径自动推断（project/build/<stage>/）')
    args = p.parse_args()
    pack(version=args.version, report=args.report, out=args.out)


if __name__ == '__main__':
    main()
