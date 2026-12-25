#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""track_env.py — SWE.4 编码链（swe-coding-plan / swe-coding-do）承接轨与路径单源解析。

各步 bash 块开头统一（先赋值再 eval——`eval "$(cmd)" || exit` 拿到的是 eval 的退出码，
cmd 失败时 eval 空串仍返回 0，停步会失效）：

    TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"                    # coding-plan
    TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"   # coding-do

stdout 只输出 `export K='V'` 行（shlex 转义，可直接 eval）；stderr 输出一行人读摘要。
解析失败 rc=2 + stderr 原因，stdout 为空——调用方 `|| exit $?` 停步，禁止带空变量继续。

轨来源（首中即停）：
  ① --track <t>
  ② --index <INDEX>：从批次 INDEX frontmatter 的 arch_file / project_path 反推（批次即权威，coding-do 用）
  ③ 环境变量 YXSPEC_TRACK
  ④ project/runtime/swe-coding/track_current（coding-plan driver 进轨时写入）
  ⑤ project/runtime/swe-arch/track_current（上游 swe-arch / swe-arch-if 运行态）
  ⑥ 空 = 单轨旧布局——仅当 project/config/swe-track-map.json 不存在时允许
--index 模式下，③④ 显式给出的轨与批次轨不一致 → rc=2（防 coding_batch current-batch 取到别轨的最新批次）。

输出变量：
  TRACK TRACK_SRC SPEC_ID SDIR EX REGISTRY ARCH_FILE SRS_DIR SRS_FILE SWIF_DIR IF_INDEX
  SHARED_TYPES MAPPING IMPLICIT_SWR_SRS PROJECT_PATH CODE_DOMAIN FREEZE_MODE
  BUILD_ROUTE BUILD_PLATFORM MAP_GLOB
  - CODE_DOMAIN：c-basic（工程含 base_module.h，C 工程模块框架）/ cpp-mpu / c-mcu / unknown
    —— 与 编码规则 §0 功能域路由同口径
  - FREEZE_MODE：full（c-basic：freeze-interfaces stub 模板与装配锚点适用）/ skip（其余域：stub 模板为
    C 口径（debug.h / INT32S / MODULE_CREATE / app_main.c 装配），落到 C++ 或 os_reg.c 工程不可编译）
  - BUILD_ROUTE：build_check（编译验证技能的同源脚本）/ keil_remote（编译验证技能 remote_build）
  - BUILD_PLATFORM：传给 build_check --platform；空 = 交 build_check 自行解析
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import sys
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

TRACK_MAP = Path('project/config/swe-track-map.json')
YXSPEC_CFG = Path('project/config/yxspec.json')
RUNTIME_CODING = Path('project/runtime/swe-coding/track_current')
RUNTIME_ARCH = Path('project/runtime/swe-arch/track_current')

# 轨 → 编码域 / 编译路由（双轨默认；环境变量 YXSPEC_BUILD_PLATFORM 可覆盖 BUILD_PLATFORM）
_TRACK_DOMAIN = {'mpu': 'cpp-mpu', 'mcu': 'c-mcu'}
_TRACK_BUILD = {
    'mpu': ('build_check', ''),
    'mcu': ('keil_remote', ''),
}
_SKIP_DIRS = {'.git', 'out', 'build', 'backup', '3th', 'third_party', 'node_modules', '_build'}


def _fail(msg: str) -> int:
    print(f'track_env: {msg}', file=sys.stderr)
    return 2


def _read_text(p: Path) -> str:
    try:
        return p.read_text(encoding='utf-8').strip().replace('\r', '')
    except OSError:
        return ''


def _tracks_declared() -> list:
    if not TRACK_MAP.is_file():
        return []
    try:
        return list(json.loads(TRACK_MAP.read_text(encoding='utf-8')).get('tracks') or [])
    except (OSError, ValueError):
        return []


def _track_from_index(index: Path) -> tuple[str, dict]:
    from plan_io import read_index  # type: ignore
    data = read_index(str(index)) or {}
    for key, pat in (('arch_file', r'/sw-arch/([a-z0-9_-]+)/sw-arch-'),
                     ('project_path', r'project/source/([a-z0-9_-]+)/app\b')):
        m = re.search(pat, str(data.get(key) or '').replace('\\', '/'))
        if m:
            return m.group(1), data
    return '', data


def _has_base_module_h(root: Path, max_depth: int = 4) -> bool:
    if not root.is_dir():
        return False
    base_depth = len(root.parts)
    for cur, dirs, files in os.walk(root):
        if 'base_module.h' in files:
            return True
        if len(Path(cur).parts) - base_depth >= max_depth:
            dirs[:] = []
        else:
            dirs[:] = [d for d in dirs if d not in _SKIP_DIRS]
    return False


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='SWE.4 编码链承接轨与路径单源解析（输出 export 行）')
    ap.add_argument('--track', default='', help='显式承接轨（mcu / mpu）')
    ap.add_argument('--index', default='', help='批次 INDEX（coding-plan-index.md）；给出则以批次为权威反推轨')
    args = ap.parse_args(argv)

    declared = _tracks_declared()
    explicit = (args.track or os.environ.get('YXSPEC_TRACK', '') or _read_text(RUNTIME_CODING)).strip()
    explicit_src = ('--track' if args.track else 'env:YXSPEC_TRACK' if os.environ.get('YXSPEC_TRACK')
                    else str(RUNTIME_CODING) if explicit else '')

    index_data: dict = {}
    if args.index:
        if not Path(args.index).is_file():
            return _fail(f'批次 INDEX 不存在: {args.index}')
        idx_track, index_data = _track_from_index(Path(args.index))
        if explicit and idx_track and explicit != idx_track:
            return _fail(f'承接轨不一致：{explicit_src}={explicit}，但当前批次 {args.index} 属 {idx_track} 轨'
                         f'（coding_batch current-batch 取的是全局最新批次）——先对 {explicit} 轨跑 '
                         f'/yxspec-swe-coding-plan 生成该轨批次，或改承接轨为 {idx_track}')
        track, track_src = (idx_track, f'index:{args.index}') if idx_track else (explicit, explicit_src)
    else:
        track, track_src = explicit, explicit_src
        if not track:
            track = _read_text(RUNTIME_ARCH)
            track_src = str(RUNTIME_ARCH) if track else ''

    if declared:
        if not track:
            return _fail(f'双轨项目（{TRACK_MAP} tracks={declared}）必须先确定承接轨：'
                         f'mkdir -p {RUNTIME_CODING.parent} && printf mpu > {RUNTIME_CODING}（或 --track）')
        if track not in declared:
            return _fail(f'承接轨 {track!r}（来源 {track_src}）不在 {TRACK_MAP} tracks={declared}')

    sfx = f'/{track}' if track else ''
    sdir = f'project/specs/sw-arch{sfx}'
    ex = f'project/inputs/extracted/swe-arch{sfx}'

    # SPEC_ID：批次 INDEX > registry 文件名（同轨目录唯一）> yxspec.json spec_id
    regs = sorted(Path(sdir).glob('sw-contract-registry-*.json'))
    if len(regs) > 1:
        return _fail(f'{sdir} 下 registry 不唯一（{[r.name for r in regs]}），禁止模糊择一——清理残留后重跑')
    registry = regs[0].as_posix() if regs else ''
    spec_id = str(index_data.get('spec_id') or '').strip()
    if not spec_id and registry:
        spec_id = re.sub(r'^sw-contract-registry-|\.json$', '', regs[0].name)
    if not spec_id:
        try:
            spec_id = str(json.loads(YXSPEC_CFG.read_text(encoding='utf-8')).get('spec_id') or '')
        except (OSError, ValueError):
            spec_id = ''
    if not spec_id:
        return _fail(f'无法确定 SPEC_ID（{sdir} 无 registry，{YXSPEC_CFG} 无 spec_id）')
    # registry 文件名可能已带轨后缀（<spec>-<track>），归一为不带轨的 spec_id
    if track and spec_id.endswith(f'-{track}'):
        spec_id = spec_id[: -len(track) - 1]

    def _first(*cands: str) -> str:
        return next((c for c in cands if c and Path(c).is_file()), cands[0])

    tsfx = f'-{track}' if track else ''
    arch_file = str(index_data.get('arch_file') or '') or _first(
        f'{sdir}/sw-arch-{spec_id}{tsfx}.md', f'{sdir}/sw-arch-{spec_id}.md')
    srs_dir = f'project/specs/sw-srs{sfx}'
    if track and not Path(srs_dir).is_dir():
        srs_dir = 'project/specs/sw-srs'
    srs_file = str(index_data.get('srs_file') or '') or _first(
        f'{srs_dir}/sw-srs-{spec_id}{tsfx}.md', f'{srs_dir}/sw-srs-{spec_id}.md',
        f'project/specs/sw-srs/sw-srs-{spec_id}.md')
    implicit = f'project/inputs/baselines/{track}-implicit-swr_srs.md' if track else ''
    implicit = implicit if implicit and Path(implicit).is_file() else ''

    project_path = str(index_data.get('project_path') or '').strip()
    if not project_path:
        cand = f'project/source/{track}/app' if track else ''
        project_path = cand if cand and Path(cand).is_dir() else 'project/source/app_src'

    if _has_base_module_h(Path(project_path)):
        domain = 'c-basic'
    else:
        domain = _TRACK_DOMAIN.get(track, 'unknown')
    freeze_mode = 'full' if domain == 'c-basic' else 'skip'

    build_route, build_platform = _TRACK_BUILD.get(track, ('build_check', ''))
    build_platform = os.environ.get('YXSPEC_BUILD_PLATFORM', build_platform)
    if build_route == 'keil_remote':
        map_glob = f'{project_path}/project/**/*.map'
    elif track:
        map_glob = f'{project_path}/out/**/*.map'
    else:
        map_glob = '**/out/image/*.map'

    env = {
        'TRACK': track, 'TRACK_SRC': track_src, 'SPEC_ID': spec_id,
        'SDIR': sdir, 'EX': ex, 'REGISTRY': registry, 'ARCH_FILE': arch_file,
        'SRS_DIR': srs_dir, 'SRS_FILE': srs_file,
        'SWIF_DIR': f'{sdir}/sw-if', 'IF_INDEX': f'{sdir}/sw-if/sw-if-{spec_id}-index.md',
        'SHARED_TYPES': f'{sdir}/sw-shared-types.md', 'MAPPING': f'{ex}/mod-swr-mapping.json',
        'IMPLICIT_SWR_SRS': implicit, 'PROJECT_PATH': project_path,
        'CODE_DOMAIN': domain, 'FREEZE_MODE': freeze_mode,
        'BUILD_ROUTE': build_route, 'BUILD_PLATFORM': build_platform, 'MAP_GLOB': map_glob,
    }
    for k, v in env.items():
        print(f'export {k}={shlex.quote(v)}')
    print(f'track_env: track={track or "<单轨>"}({track_src or "-"}) spec={spec_id} domain={domain} '
          f'project_path={project_path} freeze={freeze_mode} build={build_route}:{build_platform or "auto"} '
          f'srs={srs_file}{" [缺失]" if not Path(srs_file).is_file() else ""} '
          f'registry={registry or "<缺失>"}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
