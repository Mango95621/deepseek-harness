#!/usr/bin/env python3
"""audio_index — init 阶段音频资源索引子模块（库；CLI 薄壳见 scripts/audio-index.py）。

职责（全机械、确定性、零臆造）：
  scan_sources()     扫描 raw/05_audio 文件清单 + 解析产品功能规范声音提示场景表
  load_map()         读 project/config/audio_source_map.yaml（序号名 ↔ 实际文件名的唯一人工自由度）
  gen_map()          生成默认映射骨架（供人工确认后修订）
  render_index()     渲染 parsed/05_audio/audio-index.md + extracted/init/audio/audio-index.json
  verify_index()     门控校验（文件覆盖 diff=0 / 场景覆盖 / 映射完整 / 参数逐字透传）

铁律：
  - 播放参数（次数/单次时间/间隔时间）与 Level 逐字透传产品规范原文，禁止改写
  - 权威资源标识以 raw/05_audio 实际文件名为准（如规范标注「7-1.开机音效wav」而实际为
    power_on.mp3 → 以 raw 为准）
  - 格式列取自实际文件后缀，非规范标注

项目适配点（去品牌化中性默认，均可经 CLI 覆盖）：
  - 场景权威文档：DEFAULT_PRD_SPEC（中性占位路径；项目侧用 --prd-spec 指向实际产品功能规范）
  - 规范内锚点：SECTION_56 / SUBSECTION_ALARM 常量（默认对齐「声音提示/声音报警」章节，
    项目规范章节号不同时改包内常量）
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

SCRIPT_DIR = Path(__file__).resolve().parent

# 工作区根候选：包内向上探测（lq 安装深度 parents[3] / 更深嵌套 parents[4]）+ cwd 兜底
REPO_ROOT_CANDIDATES = [SCRIPT_DIR.parents[4], SCRIPT_DIR.parents[3], Path.cwd()]

DEFAULT_AUDIO_DIR = 'project/inputs/raw/05_audio'
# 中性占位：项目侧经 CLI --prd-spec 指向实际产品功能规范（含声音提示章节的 md 文档）
DEFAULT_PRD_SPEC = 'project/inputs/raw/01_产品需求/产品功能规范.md'
DEFAULT_CONFIG_MAP = 'project/config/audio_source_map.yaml'
DEFAULT_OUT_MD = 'project/inputs/parsed/05_audio/audio-index.md'
DEFAULT_OUT_JSON = 'project/inputs/extracted/init/audio/audio-index.json'
DEFAULT_MAP_JSON = 'project/inputs/extracted/init/audio/source-map.json'

# 项目信息配置：lq 范式优先 project/product/product.yaml，兼容 project/config/yxspec.json
DEFAULT_PRODUCT_CONFIG = 'project/product/product.yaml'
DEFAULT_YXSPEC_CONFIG = 'project/config/yxspec.json'

# 场景表解析锚点（项目规范章节号不同时改这两个常量）
SECTION_56 = '### 5.6 声音提示'
SUBSECTION_ALARM = '#### 声音报警'
TABLE_HEADER_RE = re.compile(r'^\|\s*场景\(text\)\s*\|', re.MULTILINE)
ROW_RE = re.compile(r'^\|\s*([^|]+?)\s*\|(?:\s*([^|]*?)\s*\|){6}$')

# 渲染常量
_MD_HEADER_COLS = ['#', '产品规范序号（音频文件名称列）', '实际音频文件', '格式',
                   '覆盖场景', 'Level', '播放参数（次数/单次时间/间隔时间）']
_SCENE_COLS = ['报警场景', 'Level', '音频文件']

# 去品牌化中性默认（spec_id / 项目名兜底，实际以项目配置为准）
DEFAULT_SPEC_ID = 'project-2026'
DEFAULT_PROJECT_NAME = 'IVI 项目'


def _now() -> str:
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _repo_root() -> Path:
    for c in REPO_ROOT_CANDIDATES:
        if (c / 'project' / 'config').is_dir() or (c / 'project' / 'inputs').is_dir():
            return c
    return Path.cwd()


def _emit(obj: dict, as_json: bool = False, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2, default=str) if as_json
          else json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def sha256_of(path: Path, chunk: int = 65536) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for blk in iter(lambda: f.read(chunk), b''):
            h.update(blk)
    return h.hexdigest()


def load_project_config(repo_root: Path | None = None) -> dict:
    """读项目配置（product.yaml 优先，兼容 yxspec.json）。缺文件/不可解析 → {}。"""
    root = Path(repo_root) if repo_root else _repo_root()
    data: dict = {}
    for rel in (DEFAULT_PRODUCT_CONFIG, DEFAULT_YXSPEC_CONFIG):
        p = root / rel
        if not p.exists():
            continue
        try:
            if p.suffix == '.json':
                data = json.loads(p.read_text(encoding='utf-8')) or {}
            elif yaml is not None:
                data = yaml.safe_load(p.read_text(encoding='utf-8')) or {}
            if data:
                return data
        except Exception:
            continue
    return data


def _cfg_spec_id(cfg: dict) -> str:
    return str(cfg.get('spec_id') or DEFAULT_SPEC_ID)


def _cfg_project_name(cfg: dict) -> str:
    scope = cfg.get('product_scope') or cfg.get('project') or {}
    return str(scope.get('product') or scope.get('name') or cfg.get('project_name')
               or DEFAULT_PROJECT_NAME)


# ---------------------------------------------------------------------------
# 一、机械提取：raw/05_audio 文件清单 + 场景表
# ---------------------------------------------------------------------------

def scan_audio_files(audio_dir: Path) -> list[dict]:
    """扫描 raw/05_audio，返回 [{file, format, size, sha256}]（按文件名排序）。"""
    out = []
    if not audio_dir.is_dir():
        return out
    for p in sorted(audio_dir.iterdir()):
        if not p.is_file() or p.name.startswith('.'):
            continue
        out.append({
            'file': p.name,
            'format': p.suffix.lstrip('.').lower(),
            'size': p.stat().st_size,
            'sha256': sha256_of(p),
        })
    return out


def load_spec_text(prd_spec: Path) -> str:
    """读场景权威文档。缺文件 → ''（能力可空数据运行；verify 侧对缺失显式报错）。"""
    p = Path(prd_spec)
    if not p.exists():
        return ''
    try:
        return p.read_text(encoding='utf-8')
    except OSError:
        return ''


def parse_sound_alarm_table(spec_text: str) -> tuple[list[dict], str]:
    """解析「声音报警」表，返回 (rows, note)。

    row: {scene, level, voice_sort, times, duration, interval, spec_name}
    播放参数逐字透传原文；空白单元格保留为空串。
    note: 表格后「> 备注：」段原文（含 Level 优先级规则、压制规则等）。
    """
    rows: list[dict] = []
    note = ''
    # 注意：lookahead 必须锚定行首（\n### ），否则 `#### 声音报警` 内含的 `### ` 子串会误截
    m56 = re.search(re.escape(SECTION_56) + r'.*?(?=\n### |\Z)', spec_text, re.DOTALL)
    if not m56:
        return rows, note
    sec = m56.group(0)
    m_sub = re.search(re.escape(SUBSECTION_ALARM) + r'(.*?)(?=\n#### |\Z)', sec, re.DOTALL)
    if not m_sub:
        return rows, note
    body = m_sub.group(1)
    # 备注行（> 备注：…）
    m_note = re.search(r'>\s*备注[：:]\s*(.+)$', body, re.MULTILINE)
    if m_note:
        note = m_note.group(1).strip()
    # 表格行（表头后的管道行，需 ≥6 个分隔符）
    lines = body.splitlines()
    in_table = False
    for ln in lines:
        if TABLE_HEADER_RE.search(ln):
            in_table = True
            continue
        if not in_table:
            continue
        if not ln.strip().startswith('|'):
            continue
        if re.match(r'^\|[\s\-:|]+\|$', ln):  # 分隔行
            continue
        m = ROW_RE.match(ln.strip())
        if not m:
            continue
        cols = [c.strip() for c in ln.strip().strip('|').split('|')]
        if len(cols) < 7:
            continue
        rows.append({
            'scene': cols[0],
            'level': cols[1],
            'voice_sort': cols[2],
            'times': cols[3],
            'duration': cols[4],
            'interval': cols[5],
            'spec_name': cols[6],
        })
    return rows, note


def load_map(map_path: Path) -> dict:
    """读 audio_source_map.yaml → {spec_name: file}。缺文件/无 yaml 依赖返回 {}。"""
    if yaml is None or not map_path.exists():
        return {}
    try:
        data = yaml.safe_load(map_path.read_text(encoding='utf-8')) or {}
    except Exception:
        return {}
    return {str(k): str(v) for k, v in (data.get('spec_name_to_file') or {}).items()}


def gen_map_skeleton(spec_rows: list[dict], files: list[dict]) -> dict:
    """生成默认映射骨架（场景表唯一序号名 ↔ raw 实际文件名，启发式初填留空，待人工确认）。"""
    spec_names = [r['spec_name'] for r in spec_rows]
    unique_names: list[str] = []
    for n in spec_names:
        if n not in unique_names:
            unique_names.append(n)
    mapping: dict[str, str] = {}
    for n in unique_names:
        mapping[n] = ''
    return {'version': 1, 'spec_name_to_file': mapping}


def render_params(row: dict) -> str:
    """播放参数格式化为 `次数 / 单次时间 / 间隔时间`，空单元格 → '-'。"""
    def _f(v: str) -> str:
        return v if v else '-'
    return f"{_f(row['times'])} / {_f(row['duration'])} / {_f(row['interval'])}"


def _fmt_spec_levels(rows: list[dict]) -> str:
    """同一文件覆盖场景的 Level 唯一值集合（按场景表行序），`/` 连接。"""
    seen: list[str] = []
    for r in rows:
        if r['level'] and r['level'] not in seen:
            seen.append(r['level'])
    return '/'.join(seen) if seen else '-'


def build_audio_json(spec_rows: list[dict], files: list[dict], mapping: dict,
                     note: str) -> dict:
    """组装结构化索引 JSON：文件登记表（按文件聚合）+ 场景速查表（场景表透传）。"""
    file_map = {f['file']: f for f in files}
    by_file: dict[str, list[dict]] = {}
    unmatched: list[dict] = []
    for r in spec_rows:
        target = mapping.get(r['spec_name'], '')
        if target and target in file_map:
            by_file.setdefault(target, []).append(r)
        else:
            unmatched.append(r)

    registry = []
    for fname in sorted(file_map):
        rows = by_file.get(fname, [])
        if rows:
            scenes = ' / '.join(r['scene'] for r in rows)
            level = _fmt_spec_levels(rows)
            params = '；'.join(f"{render_params(r)}" for r in rows)
        else:
            scenes = '（场景表未关联场景）'
            level = '-'
            params = '-'
        spec_names: list[str] = []
        for r in rows:
            if r['spec_name'] not in spec_names:
                spec_names.append(r['spec_name'])
        registry.append({
            'file': fname,
            'format': file_map[fname]['format'],
            'size': file_map[fname]['size'],
            'sha256': file_map[fname]['sha256'],
            'scenes': scenes,
            'level': level,
            'params': params,
            'spec_names': spec_names,
        })

    quick = []
    for r in spec_rows:
        quick.append({
            'scene': r['scene'],
            'level': r['level'],
            'file': mapping.get(r['spec_name'], '') or '（未映射）',
            'voice_sort': r['voice_sort'],
            'times': r['times'],
            'duration': r['duration'],
            'interval': r['interval'],
        })

    return {
        'meta': {
            'generated_at': _now(),
            'audio_dir': str(DEFAULT_AUDIO_DIR),
            'spec_source': str(DEFAULT_PRD_SPEC),
            'file_count': len(files),
            'scene_count': len(spec_rows),
        },
        'note': note,
        'registry': registry,
        'quick': quick,
        'unmatched': unmatched,
        'mapping_missing': sorted(sn for sn, f in mapping.items() if not f),
    }


def _md_escape(v: str) -> str:
    return v.replace('|', '\\|')


def _spec_rel_link(spec_source: str) -> str:
    """场景权威文档相对 audio-index.md（parsed/05_audio/ 下）的链接。"""
    rel = str(spec_source)
    for prefix in ('project/inputs/raw/', 'project/inputs/parsed/'):
        if rel.startswith(prefix):
            rel = rel[len(prefix):]
            break
    return f'../../raw/{rel}'


def render_md(data: dict, cfg: dict, project_name: str) -> str:
    """渲染 audio-index.md（全机械，数据全部来自 build_audio_json 结果）。

    注意：不渲染时间戳——verify 侧会用重渲染结果与落盘 md 逐字比对，时间入 md 会让
    md_drift 永远命中；生成时间只在 JSON 侧 meta.generated_at。"""
    spec_id = _cfg_spec_id(cfg)
    n_files = data['meta']['file_count']
    n_scenes = data['meta']['scene_count']
    note = data['note']

    lines: list[str] = []
    lines.append('# 音频资源清单（车载 IVI 音效）')
    lines.append('')
    lines.append('## 元信息')
    lines.append('')
    lines.append(f'- **spec_id**: {spec_id}')
    lines.append(f'- **项目名称**：{project_name}')
    lines.append(f'- **资源目录**：`{data["meta"]["audio_dir"]}`')
    lines.append(f'- **资源数量**：{n_files}')
    lines.append(f'- **场景数量**：{n_scenes}（产品功能规范声音提示-声音报警表）')
    lines.append('- **用途**：建立「产品规范序号（音频文件名称列）→ 实际文件名」与「报警场景 → 音频文件」映射，'
                 '供 SYS/SWE 系「播放音频」类需求引用')
    lines.append('- **derived_from**:')
    lines.append(f'  - [{Path(data["meta"]["spec_source"]).name} 声音提示-声音报警]'
                 f'({_spec_rel_link(data["meta"]["spec_source"])})')
    lines.append(f'  - [project/inputs/raw/05_audio/（{n_files} 个音频文件）](../../raw/05_audio/)')
    lines.append('')
    lines.append('> 本清单由 yxspec:init 流水线机械生成（audio-index 步），'
                 'raw/05_audio 实际文件为资源权威，场景表为场景权威，映射见 '
                 '`project/config/audio_source_map.yaml`。')
    lines.append('')
    lines.append('## 音频登记表')
    lines.append('')
    lines.append('| ' + ' | '.join(_MD_HEADER_COLS) + ' |')
    lines.append('|' + '---|' * len(_MD_HEADER_COLS))
    for i, e in enumerate(data['registry'], start=1):
        lines.append(f"| {i} | {_md_escape('；'.join(e['spec_names']) or '-')} | "
                     f"[{e['file']}](../../raw/05_audio/{e['file']}) | {e['format']} | "
                     f"{_md_escape(e['scenes'])} | {e['level']} | {_md_escape(e['params'])} |")
    lines.append('')
    lines.append('## 场景速查表')
    lines.append('')
    lines.append('| ' + ' | '.join(_SCENE_COLS) + ' |')
    lines.append('|' + '---|' * len(_SCENE_COLS))
    for q in data['quick']:
        lines.append(f"| {_md_escape(q['scene'])} | {_md_escape(q['level'])} | {q['file']} |")
    lines.append('')
    lines.append('## 权威来源声明')
    lines.append('')
    lines.append(f"- **资源权威**：`{data['meta']['audio_dir']}/` 实际音频文件，文件名即权威资源标识"
                 f"（共 {n_files} 个：{ '、'.join(e['file'] for e in data['registry']) }）。")
    lines.append('- **场景权威**：产品功能规范「声音报警」表（场景 / Level / Voice Sort / '
                 '次数 / 单次时间 / 间隔时间 / 音频文件名称 7 列，逐字透传）。')
    lines.append('- **映射**：`project/config/audio_source_map.yaml` 中「音频文件名称列」序号 ↔ raw 实际文件名，'
                 '由 init 阶段人工确认一次。')
    lines.append('')
    lines.append('## 备注')
    lines.append('')
    if note:
        lines.append(f'> 场景表原文备注：{note}')
        lines.append('')
    lines.append('- **格式差异**：格式列取自 raw 实际文件后缀（如规范标注「7-1.开机音效wav」而实际资源为 '
                 '`power_on.mp3`）——以 raw 实际文件为准，产品规范标注差异属文档表述问题。')
    lines.append('')
    return '\n'.join(lines)


def render_map_yaml(mapping: dict) -> str:
    """渲染 audio_source_map.yaml（含注释说明）。"""
    lines = ['# yxspec:init — 音频资源映射（唯一人工自由度）', '#',
             '# 键：产品功能规范「声音报警」表「音频文件名称」列原文（如 "1一键寻车"）',
             '# 值：project/inputs/raw/05_audio/ 下实际文件名（如 find_car.mp3）',
             '# 完整确认后由 audio-index --verify 校验：全部文件全覆盖 + 场景表无未映射项', '',
             'version: 1', 'spec_name_to_file:']
    for k, v in mapping.items():
        lines.append(f'  "{k}": "{v}"')
    lines.append('')
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# 子命令实现（由 scripts/audio-index.py CLI 薄壳调用）
# ---------------------------------------------------------------------------

def run_gen_map(audio_dir: Path, prd_spec: Path, map_out: Path, as_json: bool) -> int:
    files = scan_audio_files(audio_dir)
    rows, _ = parse_sound_alarm_table(load_spec_text(prd_spec))
    skeleton = gen_map_skeleton(rows, files)
    map_out.parent.mkdir(parents=True, exist_ok=True)
    map_out.write_text(render_map_yaml(skeleton['spec_name_to_file']), encoding='utf-8')
    return _emit({
        'ok': True,
        'map': str(map_out),
        'spec_names': len(skeleton['spec_name_to_file']),
        'prd_spec_found': prd_spec.exists(),
        'note': '请人工填写每个序号名对应的 raw/05_audio 实际文件名后重跑 audio-index',
    }, as_json)


def run_index(audio_dir: Path, prd_spec: Path, map_path: Path, out_md: Path, out_json: Path,
              as_json: bool) -> int:
    files = scan_audio_files(audio_dir)
    rows, note = parse_sound_alarm_table(load_spec_text(prd_spec))
    mapping = load_map(map_path)
    data = build_audio_json(rows, files, mapping, note)
    data['meta']['spec_source'] = str(prd_spec)
    data['meta']['audio_dir'] = str(audio_dir)
    data['meta']['prd_spec_found'] = prd_spec.exists()
    if data['mapping_missing']:
        return _emit({'ok': False, 'error': 'mapping_incomplete',
                      'missing': data['mapping_missing'],
                      'hint': 'run audio-index gen-map 生成骨架并人工补全 project/config/audio_source_map.yaml'},
                     as_json, rc=1)
    cfg = load_project_config()
    project_name = _cfg_project_name(cfg)
    out_md.parent.mkdir(parents=True, exist_ok=True)
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_md.write_text(render_md(data, cfg, project_name), encoding='utf-8')
    out_json.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    return _emit({
        'ok': True,
        'md': str(out_md),
        'json': str(out_json),
        'file_count': data['meta']['file_count'],
        'scene_count': data['meta']['scene_count'],
        'registry_count': len(data['registry']),
        'unmatched_scene_count': len(data['unmatched']),
        'prd_spec_found': data['meta']['prd_spec_found'],
    }, as_json)


def run_verify(audio_dir: Path, prd_spec: Path, map_path: Path, out_md: Path,
               out_json: Path, as_json: bool) -> int:
    """门控校验（全机械）：
    1. 输入存在（场景权威文档与 raw/05_audio 目录均须存在——缺失即失败，不静默通过）
    2. 映射完整（场景表唯一序号名全覆盖 + 不指向不存在的文件）
    3. 文件覆盖 diff=0（raw/05_audio 全部进登记表，登记表全部存在于 raw）
    4. 场景覆盖（场景表每行场景都出现在速查表，数量一致）
    5. 参数透传 diff=0（速查表 Level/播放参数与场景表原文一致）
    """
    errors: list[str] = []
    if not prd_spec.exists():
        errors.append(f'prd_spec_missing: {prd_spec}（用 --prd-spec 指向实际产品功能规范）')
    if not audio_dir.is_dir():
        errors.append(f'audio_dir_missing: {audio_dir}')
    files = scan_audio_files(audio_dir)
    rows, note = parse_sound_alarm_table(load_spec_text(prd_spec))
    mapping = load_map(map_path)
    file_map = {f['file'] for f in files}

    # 1. 映射完整
    unique_spec_names: list[str] = []
    for r in rows:
        if r['spec_name'] not in unique_spec_names:
            unique_spec_names.append(r['spec_name'])
    for sn in unique_spec_names:
        if sn not in mapping:
            errors.append(f'mapping_missing_key: {sn}')
        elif not mapping[sn]:
            errors.append(f'mapping_empty: {sn}')
        elif mapping[sn] not in file_map:
            errors.append(f'mapping_dangling_file: {sn} -> {mapping[sn]}')
    extra_files = sorted(file_map - set(mapping.values()))
    if extra_files:
        errors.append(f'raw_file_not_mapped: {extra_files}')

    # 2. 产物文件存在
    if not out_md.exists():
        errors.append(f'md_missing: {out_md}')
    if not out_json.exists():
        errors.append(f'json_missing: {out_json}')

    if errors:
        return _emit({'ok': False, 'verify': 'audio-index', 'errors': errors}, as_json, rc=1)

    # 3/4/5. 重新生成并与落盘产物对比（零臆造：重解析必须与产物逐字一致）
    cfg = load_project_config()
    data = build_audio_json(rows, files, mapping, note)
    data['meta']['spec_source'] = str(prd_spec)
    data['meta']['audio_dir'] = str(audio_dir)
    re_md = render_md(data, cfg, _cfg_project_name(cfg))
    disk_md = out_md.read_text(encoding='utf-8')
    if disk_md != re_md:
        errors.append('md_drift: 落盘 audio-index.md 与当前 raw/映射重渲染不一致（raw 变更后未重跑 audio-index）')
    try:
        disk_json = json.loads(out_json.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        errors.append('json_invalid')
        disk_json = None
    if disk_json is not None:
        # 场景速查表逐条对比（Level/播放参数透传 diff=0）
        disk_quick = {q['scene']: q for q in disk_json.get('quick', [])}
        for q in data['quick']:
            dq = disk_quick.get(q['scene'])
            if dq is None:
                errors.append(f'scene_missing_in_md_json: {q["scene"]}')
                continue
            for field in ('level', 'file'):
                if dq[field] != q[field]:
                    errors.append(f'param_drift: {q["scene"]}.{field} {dq[field]} != {q[field]}')

    if errors:
        return _emit({'ok': False, 'verify': 'audio-index', 'errors': errors}, as_json, rc=1)
    return _emit({
        'ok': True,
        'verify': 'audio-index',
        'file_count': len(files),
        'scene_count': len(rows),
        'registry_count': len(data['registry']),
        'unmatched_scene_count': len(data['unmatched']),
    }, as_json)
