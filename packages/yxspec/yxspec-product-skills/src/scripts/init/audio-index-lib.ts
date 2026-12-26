/**
 * Audio-resource indexing library: scan raw audio files, parse the product
 * specification sound-alarm table, render `audio-index.md`/`audio-index.json`,
 * and verify mapping completeness.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/audio-index-lib
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { ScriptResult } from '../../types.ts'
import {
  displayPosix,
  emit,
  isDirectory,
  isFile,
  isRecord,
  now,
  parseYamlSubset,
  pyRepr,
  pyStr,
  pySplitLines,
  pyTruthy,
  type JsonRecord,
} from '../../core/yxspec-common.ts'
import { sha256Of } from './manifest-io.ts'

/** SHA-256 helper re-exported for parity with `audio_index.py`. */
export { sha256Of } from './manifest-io.ts'

/** Default audio resource directory relative to the workspace root. */
export const DEFAULT_AUDIO_DIR = 'project/inputs/raw/05_audio'
/** Default product specification document path. */
export const DEFAULT_PRD_SPEC = 'project/inputs/raw/01_产品需求/产品功能规范.md'
/** Default audio source mapping YAML path. */
export const DEFAULT_CONFIG_MAP = 'project/config/audio_source_map.yaml'
/** Default markdown index output path. */
export const DEFAULT_OUT_MD = 'project/inputs/parsed/05_audio/audio-index.md'
/** Default JSON index output path. */
export const DEFAULT_OUT_JSON = 'project/inputs/extracted/init/audio/audio-index.json'
/** Default source-map JSON path (retained for compatibility). */
export const DEFAULT_MAP_JSON = 'project/inputs/extracted/init/audio/source-map.json'
/** Product configuration YAML path checked first for project metadata. */
export const DEFAULT_PRODUCT_CONFIG = 'project/product/product.yaml'
/** Legacy project configuration JSON path checked second. */
export const DEFAULT_YXSPEC_CONFIG = 'project/config/yxspec.json'
/** Sound-alert table section heading anchor. */
export const SECTION_56 = '### 5.6 声音提示'
/** Sound-alert table subsection heading anchor. */
export const SUBSECTION_ALARM = '#### 声音报警'
/** Fallback specification id. */
export const DEFAULT_SPEC_ID = 'project-2026'
/** Fallback project name. */
export const DEFAULT_PROJECT_NAME = 'IVI 项目'

/** One discovered audio file. */
export interface AudioFile {
  file: string
  format: string
  size: number
  sha256: string
}

/** One parsed sound-alert table row. */
export interface SoundAlarmRow {
  scene: string
  level: string
  voice_sort: string
  times: string
  duration: string
  interval: string
  spec_name: string
}

/** One audio registry row in the generated index JSON. */
export interface AudioRegistryEntry {
  file: string
  format: string
  size: number
  sha256: string
  scenes: string
  level: string
  params: string
  spec_names: string[]
}

/** One scene quick-lookup row in the generated index JSON. */
export interface AudioQuickEntry {
  scene: string
  level: string
  file: string
  voice_sort: string
  times: string
  duration: string
  interval: string
}

/** Metadata block of the generated audio index JSON. */
export interface AudioIndexMeta {
  generated_at: string
  audio_dir: string
  spec_source: string
  file_count: number
  scene_count: number
  prd_spec_found?: boolean
}

/** Structured audio index payload. */
export interface AudioIndexData {
  meta: AudioIndexMeta
  note: string
  registry: AudioRegistryEntry[]
  quick: AudioQuickEntry[]
  unmatched: SoundAlarmRow[]
  mapping_missing: string[]
}

/** Column headers of the rendered registry markdown table. */
const MD_HEADER_COLS = [
  '#', '产品规范序号（音频文件名称列）', '实际音频文件', '格式',
  '覆盖场景', 'Level', '播放参数（次数/单次时间/间隔时间）',
]
/** Column headers of the rendered scene quick-lookup table. */
const SCENE_COLS = ['报警场景', 'Level', '音频文件']
/** Table header regex for the sound-alert table. */
const TABLE_HEADER_RE = /^\|\s*场景\(text\)\s*\|/
/** Data row regex requiring seven columns. */
const ROW_RE = /^\|\s*([^|]+?)\s*\|(?:\s*([^|]*?)\s*\|){6}$/


/** Escape regex special characters. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Resolve a path against an optional workspace root. */
function at(cwd: string | undefined, path: string): string {
  return cwd === undefined ? path : resolve(cwd, path)
}



/** Walk upward from a workspace root to the directory holding `project/`. */
function detectRepoRoot(cwd: string): string {
  const start = resolve(cwd)
  let current = start
  for (;;) {
    if (isDirectory(join(current, 'project', 'config')) || isDirectory(join(current, 'project', 'inputs'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

/**
 * Load project metadata from `project/product/product.yaml` or the legacy
 * `project/config/yxspec.json`.
 * @param repoRoot - explicit repository root.
 * @param cwd - optional workspace root used to locate or resolve the root.
 * @returns parsed project configuration, or an empty record.
 */
export function loadProjectConfig(repoRoot?: string, cwd?: string): JsonRecord {
  let root = ''
  if (repoRoot !== undefined && repoRoot.length > 0) {
    root = cwd === undefined ? repoRoot : resolve(cwd, repoRoot)
  } else if (cwd !== undefined) {
    root = detectRepoRoot(cwd)
  }
  let data: JsonRecord = {}
  for (const rel of [DEFAULT_PRODUCT_CONFIG, DEFAULT_YXSPEC_CONFIG]) {
    const path = root.length > 0 ? join(root, rel) : rel
    if (!existsSync(path)) continue
    try {
      let parsed: unknown
      if (extname(path) === '.json') {
        parsed = JSON.parse(readFileSync(path, 'utf8'))
      } else {
        parsed = parseYamlSubset(readFileSync(path, 'utf8'))
      }
      data = isRecord(parsed) ? parsed : {}
      if (Object.keys(data).length > 0) return data
    } catch (_error) {
      // Unreadable or malformed configuration files are skipped.
      continue
    }
  }
  return data
}

/** Read the configured specification id. */
function cfgSpecId(config: JsonRecord): string {
  return pyTruthy(config.spec_id) ? pyStr(config.spec_id) : DEFAULT_SPEC_ID
}

/** Read the configured project name from nested metadata. */
function cfgProjectName(config: JsonRecord): string {
  const scope = pyTruthy(config.product_scope)
    ? config.product_scope
    : pyTruthy(config.project)
      ? config.project
      : {}
  if (isRecord(scope)) {
    if (pyTruthy(scope.product)) return pyStr(scope.product)
    if (pyTruthy(scope.name)) return pyStr(scope.name)
  }
  if (pyTruthy(config.project_name)) return pyStr(config.project_name)
  return DEFAULT_PROJECT_NAME
}

/**
 * Scan the audio resource directory for files and their SHA-256 digests.
 * @param audioDir - audio directory path.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns audio files sorted by filename.
 */
export function scanAudioFiles(audioDir: string, cwd?: string): AudioFile[] {
  const dir = at(cwd, audioDir)
  const out: AudioFile[] = []
  if (!isDirectory(dir)) return out
  let names: string[]
  try {
    names = readdirSync(dir).sort()
  } catch (_error) {
    // Unreadable audio directories yield no files.
    return out
  }
  for (const name of names) {
    if (name.startsWith('.')) continue
    const path = join(dir, name)
    if (!isFile(path)) continue
    out.push({
      file: name,
      format: extname(name).replace(/^\.+/, '').toLowerCase(),
      size: statSync(path).size,
      sha256: sha256Of(path),
    })
  }
  return out
}

/**
 * Read the authoritative product specification document.
 * @param prdSpec - specification document path.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns document text, or empty string when unavailable.
 */
export function loadSpecText(prdSpec: string, cwd?: string): string {
  const path = at(cwd, prdSpec)
  if (!existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8')
  } catch (_error) {
    // Unreadable specification files degrade to empty text.
    return ''
  }
}

/**
 * Parse the sound-alert table and its trailing note from specification text.
 * @param specText - specification document text.
 * @returns table rows and the `备注` note text.
 */
export function parseSoundAlarmTable(specText: string): [SoundAlarmRow[], string] {
  const rows: SoundAlarmRow[] = []
  let note = ''
  const sectionMatch = new RegExp(
    `${escapeRegExp(SECTION_56)}[\\s\\S]*?(?=\\n### |(?![\\s\\S]))`,
  ).exec(specText)
  if (sectionMatch === null) return [rows, note]
  const section = sectionMatch[0]
  const subMatch = new RegExp(
    `${escapeRegExp(SUBSECTION_ALARM)}([\\s\\S]*?)(?=\\n#### |(?![\\s\\S]))`,
  ).exec(section)
  if (subMatch === null) return [rows, note]
  const body = subMatch[1] ?? ''
  const noteMatch = />\s*备注[：:]\s*(.+)$/m.exec(body)
  if (noteMatch !== null) note = (noteMatch[1] ?? '').trim()
  const lines = pySplitLines(body)
  let inTable = false
  for (const line of lines) {
    if (TABLE_HEADER_RE.test(line)) {
      inTable = true
      continue
    }
    if (!inTable) continue
    if (!line.trim().startsWith('|')) continue
    if (/^\|[\s\-:|]+\|$/.test(line)) continue
    if (!ROW_RE.test(line.trim())) continue
    const cols = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cols.length < 7) continue
    rows.push({
      scene: cols[0] ?? '',
      level: cols[1] ?? '',
      voice_sort: cols[2] ?? '',
      times: cols[3] ?? '',
      duration: cols[4] ?? '',
      interval: cols[5] ?? '',
      spec_name: cols[6] ?? '',
    })
  }
  return [rows, note]
}

/**
 * Load the spec-name to actual-filename mapping YAML.
 * @param mapPath - mapping YAML path.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns mapping from specification names to audio filenames.
 */
export function loadMap(mapPath: string, cwd?: string): Record<string, string> {
  const path = at(cwd, mapPath)
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = parseYamlSubset(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Malformed mapping YAML degrades to empty.
    return {}
  }
  if (!isRecord(parsed)) return {}
  const rawMapping = parsed.spec_name_to_file
  if (!isRecord(rawMapping)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawMapping)) out[key] = pyStr(value)
  return out
}

/**
 * Build the default mapping skeleton from specification names.
 * @param specRows - parsed sound-alert rows.
 * @param _files - discovered audio files (unused; retained for signature parity).
 * @returns skeleton object with empty mapped values.
 */
export function genMapSkeleton(
  specRows: readonly SoundAlarmRow[],
  _files: readonly AudioFile[],
): { version: number; spec_name_to_file: Record<string, string> } {
  const specNames = specRows.map(row => row.spec_name)
  const uniqueNames: string[] = []
  for (const name of specNames) {
    if (!uniqueNames.includes(name)) uniqueNames.push(name)
  }
  const mapping: Record<string, string> = {}
  for (const name of uniqueNames) mapping[name] = ''
  return { version: 1, spec_name_to_file: mapping }
}

/**
 * Format playback parameters as `times / duration / interval`, using `-` for empty cells.
 * @param row - sound-alert row.
 * @returns formatted playback parameters.
 */
export function renderParams(row: SoundAlarmRow): string {
  const fill = (value: string): string => (value.length > 0 ? value : '-')
  return `${fill(row.times)} / ${fill(row.duration)} / ${fill(row.interval)}`
}

/** Distinct non-empty level values of rows, joined by `/`. */
function fmtSpecLevels(rows: readonly SoundAlarmRow[]): string {
  const seen: string[] = []
  for (const row of rows) {
    if (row.level.length > 0 && !seen.includes(row.level)) seen.push(row.level)
  }
  return seen.length > 0 ? seen.join('/') : '-'
}

/**
 * Assemble the structured audio index JSON from parsed rows, files, and mapping.
 * @param specRows - parsed sound-alert rows.
 * @param files - discovered audio files.
 * @param mapping - spec-name to filename mapping.
 * @param note - sound-alert table note.
 * @returns structured audio index data.
 */
export function buildAudioJson(
  specRows: readonly SoundAlarmRow[],
  files: readonly AudioFile[],
  mapping: Record<string, string>,
  note: string,
): AudioIndexData {
  const fileMap = new Map<string, AudioFile>()
  for (const file of files) fileMap.set(file.file, file)
  const byFile = new Map<string, SoundAlarmRow[]>()
  const unmatched: SoundAlarmRow[] = []
  for (const row of specRows) {
    const target = mapping[row.spec_name] ?? ''
    if (target.length > 0 && fileMap.has(target)) {
      const list = byFile.get(target)
      if (list === undefined) byFile.set(target, [row])
      else list.push(row)
    } else {
      unmatched.push(row)
    }
  }

  const registry: AudioRegistryEntry[] = []
  for (const filename of [...fileMap.keys()].sort()) {
    const rows = byFile.get(filename) ?? []
    let scenes: string
    let level: string
    let params: string
    if (rows.length > 0) {
      scenes = rows.map(row => row.scene).join(' / ')
      level = fmtSpecLevels(rows)
      params = rows.map(row => renderParams(row)).join('；')
    } else {
      scenes = '（场景表未关联场景）'
      level = '-'
      params = '-'
    }
    const specNames: string[] = []
    for (const row of rows) {
      if (!specNames.includes(row.spec_name)) specNames.push(row.spec_name)
    }
    const file = fileMap.get(filename)
    if (file === undefined) continue
    registry.push({
      file: filename,
      format: file.format,
      size: file.size,
      sha256: file.sha256,
      scenes,
      level,
      params,
      spec_names: specNames,
    })
  }

  const quick: AudioQuickEntry[] = specRows.map(row => ({
    scene: row.scene,
    level: row.level,
    file: (mapping[row.spec_name] ?? '') || '（未映射）',
    voice_sort: row.voice_sort,
    times: row.times,
    duration: row.duration,
    interval: row.interval,
  }))

  const mappingMissing = Object.entries(mapping)
    .filter(([, file]) => !file)
    .map(([name]) => name)
    .sort()

  return {
    meta: {
      generated_at: now(),
      audio_dir: DEFAULT_AUDIO_DIR,
      spec_source: DEFAULT_PRD_SPEC,
      file_count: files.length,
      scene_count: specRows.length,
    },
    note,
    registry,
    quick,
    unmatched,
    mapping_missing: mappingMissing,
  }
}

/** Escape pipe characters for markdown table cells. */
function mdEscape(value: string): string {
  return value.replaceAll('|', '\\|')
}

/** Build the relative link from `parsed/05_audio/` to the specification source. */
function specRelLink(specSource: string): string {
  let rel = specSource
  for (const prefix of ['project/inputs/raw/', 'project/inputs/parsed/']) {
    if (rel.startsWith(prefix)) {
      rel = rel.slice(prefix.length)
      break
    }
  }
  return `../../raw/${rel}`
}

/**
 * Render `audio-index.md` from structured audio index data.
 * @param data - structured audio index data.
 * @param config - project configuration.
 * @param projectName - project display name.
 * @returns markdown document text.
 */
export function renderMd(data: AudioIndexData, config: JsonRecord, projectName: string): string {
  const specId = cfgSpecId(config)
  const fileCount = data.meta.file_count
  const sceneCount = data.meta.scene_count
  const note = data.note
  const lines: string[] = []
  lines.push('# 音频资源清单（车载 IVI 音效）')
  lines.push('')
  lines.push('## 元信息')
  lines.push('')
  lines.push(`- **spec_id**: ${specId}`)
  lines.push(`- **项目名称**：${projectName}`)
  lines.push(`- **资源目录**：\`${data.meta.audio_dir}\``)
  lines.push(`- **资源数量**：${fileCount}`)
  lines.push(`- **场景数量**：${sceneCount}（产品功能规范声音提示-声音报警表）`)
  lines.push('- **用途**：建立「产品规范序号（音频文件名称列）→ 实际文件名」与「报警场景 → 音频文件」映射，'
    + '供 SYS/SWE 系「播放音频」类需求引用')
  lines.push('- **derived_from**:')
  lines.push(`  - [${basename(data.meta.spec_source)} 声音提示-声音报警](${specRelLink(data.meta.spec_source)})`)
  lines.push(`  - [project/inputs/raw/05_audio/（${fileCount} 个音频文件）](../../raw/05_audio/)`)
  lines.push('')
  lines.push('> 本清单由 yxspec:init 流水线机械生成（audio-index 步），raw/05_audio 实际文件为资源权威，'
    + '场景表为场景权威，映射见 `project/config/audio_source_map.yaml`。')
  lines.push('')
  lines.push('## 音频登记表')
  lines.push('')
  lines.push(`| ${MD_HEADER_COLS.join(' | ')} |`)
  lines.push(`|${'---|'.repeat(MD_HEADER_COLS.length)}`)
  data.registry.forEach((entry, index) => {
    const specNames = mdEscape(entry.spec_names.join('；') || '-')
    lines.push(`| ${index + 1} | ${specNames} | `
      + `[${entry.file}](../../raw/05_audio/${entry.file}) | ${entry.format} | `
      + `${mdEscape(entry.scenes)} | ${entry.level} | ${mdEscape(entry.params)} |`)
  })
  lines.push('')
  lines.push('## 场景速查表')
  lines.push('')
  lines.push(`| ${SCENE_COLS.join(' | ')} |`)
  lines.push(`|${'---|'.repeat(SCENE_COLS.length)}`)
  for (const quick of data.quick) {
    lines.push(`| ${mdEscape(quick.scene)} | ${mdEscape(quick.level)} | ${quick.file} |`)
  }
  lines.push('')
  lines.push('## 权威来源声明')
  lines.push('')
  lines.push(`- **资源权威**：\`${data.meta.audio_dir}/\` 实际音频文件，文件名即权威资源标识`
    + `（共 ${fileCount} 个：${data.registry.map(entry => entry.file).join('、')}）。`)
  lines.push('- **场景权威**：产品功能规范「声音报警」表（场景 / Level / Voice Sort / '
    + '次数 / 单次时间 / 间隔时间 / 音频文件名称 7 列，逐字透传）。')
  lines.push('- **映射**：`project/config/audio_source_map.yaml` 中「音频文件名称列」序号 ↔ raw 实际文件名，'
    + '由 init 阶段人工确认一次。')
  lines.push('')
  lines.push('## 备注')
  lines.push('')
  if (note.length > 0) {
    lines.push(`> 场景表原文备注：${note}`)
    lines.push('')
  }
  lines.push('- **格式差异**：格式列取自 raw 实际文件后缀（如规范标注「7-1.开机音效wav」而实际资源为 '
    + '`power_on.mp3`）——以 raw 实际文件为准，产品规范标注差异属文档表述问题。')
  lines.push('')
  return lines.join('\n')
}

/**
 * Render `audio_source_map.yaml` with explanatory comments.
 * @param mapping - spec-name to filename mapping.
 * @returns YAML document text.
 */
export function renderMapYaml(mapping: Record<string, string>): string {
  const lines: string[] = [
    '# yxspec:init — 音频资源映射（唯一人工自由度）',
    '#',
    '# 键：产品功能规范「声音报警」表「音频文件名称」列原文（如 "1一键寻车"）',
    '# 值：project/inputs/raw/05_audio/ 下实际文件名（如 find_car.mp3）',
    '# 完整确认后由 audio-index --verify 校验：全部文件全覆盖 + 场景表无未映射项',
    '',
    'version: 1',
    'spec_name_to_file:',
  ]
  for (const [key, value] of Object.entries(mapping)) {
    lines.push(`  "${key}": "${value}"`)
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Generate the mapping skeleton YAML (`gen-map` subcommand).
 * @param audioDir - audio directory path.
 * @param prdSpec - specification document path.
 * @param mapOut - mapping output path.
 * @param asJson - pretty-print the emitted JSON when true.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns script result with emitted JSON payload.
 */
export function runGenMap(
  audioDir: string,
  prdSpec: string,
  mapOut: string,
  asJson: boolean,
  cwd?: string,
): ScriptResult {
  const files = scanAudioFiles(audioDir, cwd)
  const [rows] = parseSoundAlarmTable(loadSpecText(prdSpec, cwd))
  const skeleton = genMapSkeleton(rows, files)
  const target = at(cwd, mapOut)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, renderMapYaml(skeleton.spec_name_to_file), 'utf8')
  return emit({
    ok: true,
    map: displayPosix(mapOut),
    spec_names: Object.keys(skeleton.spec_name_to_file).length,
    prd_spec_found: existsSync(at(cwd, prdSpec)),
    note: '请人工填写每个序号名对应的 raw/05_audio 实际文件名后重跑 audio-index',
  }, asJson)
}

/**
 * Generate `audio-index.md` and `audio-index.json` (`index` subcommand).
 * @param audioDir - audio directory path.
 * @param prdSpec - specification document path.
 * @param mapPath - mapping YAML path.
 * @param outMd - markdown output path.
 * @param outJson - JSON output path.
 * @param asJson - pretty-print the emitted JSON when true.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns script result with emitted JSON payload.
 */
export function runIndex(
  audioDir: string,
  prdSpec: string,
  mapPath: string,
  outMd: string,
  outJson: string,
  asJson: boolean,
  cwd?: string,
): ScriptResult {
  const files = scanAudioFiles(audioDir, cwd)
  const [rows, note] = parseSoundAlarmTable(loadSpecText(prdSpec, cwd))
  const mapping = loadMap(mapPath, cwd)
  const data = buildAudioJson(rows, files, mapping, note)
  data.meta.spec_source = displayPosix(prdSpec)
  data.meta.audio_dir = displayPosix(audioDir)
  data.meta.prd_spec_found = existsSync(at(cwd, prdSpec))
  if (data.mapping_missing.length > 0) {
    return emit({
      ok: false,
      error: 'mapping_incomplete',
      missing: data.mapping_missing,
      hint: 'run audio-index gen-map 生成骨架并人工补全 project/config/audio_source_map.yaml',
    }, asJson, 1)
  }
  const config = loadProjectConfig(undefined, cwd)
  const projectName = cfgProjectName(config)
  const mdTarget = at(cwd, outMd)
  const jsonTarget = at(cwd, outJson)
  mkdirSync(dirname(mdTarget), { recursive: true })
  mkdirSync(dirname(jsonTarget), { recursive: true })
  writeFileSync(mdTarget, renderMd(data, config, projectName), 'utf8')
  writeFileSync(jsonTarget, JSON.stringify(data, null, 2), 'utf8')
  return emit({
    ok: true,
    md: displayPosix(outMd),
    json: displayPosix(outJson),
    file_count: data.meta.file_count,
    scene_count: data.meta.scene_count,
    registry_count: data.registry.length,
    unmatched_scene_count: data.unmatched.length,
    prd_spec_found: data.meta.prd_spec_found,
  }, asJson)
}

/**
 * Verify mapping completeness, file coverage, and generated artifact parity
 * (`verify` subcommand).
 * @param audioDir - audio directory path.
 * @param prdSpec - specification document path.
 * @param mapPath - mapping YAML path.
 * @param outMd - expected markdown artifact path.
 * @param outJson - expected JSON artifact path.
 * @param asJson - pretty-print the emitted JSON when true.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns script result with emitted JSON payload and gate exit code.
 */
export function runVerify(
  audioDir: string,
  prdSpec: string,
  mapPath: string,
  outMd: string,
  outJson: string,
  asJson: boolean,
  cwd?: string,
): ScriptResult {
  const errors: string[] = []
  const prdSpecFs = at(cwd, prdSpec)
  const audioDirFs = at(cwd, audioDir)
  const outMdFs = at(cwd, outMd)
  const outJsonFs = at(cwd, outJson)
  if (!existsSync(prdSpecFs)) {
    errors.push(`prd_spec_missing: ${displayPosix(prdSpec)}（用 --prd-spec 指向实际产品功能规范）`)
  }
  if (!isDirectory(audioDirFs)) errors.push(`audio_dir_missing: ${displayPosix(audioDir)}`)
  const files = scanAudioFiles(audioDir, cwd)
  const [rows, note] = parseSoundAlarmTable(loadSpecText(prdSpec, cwd))
  const mapping = loadMap(mapPath, cwd)
  const fileNames = new Set(files.map(file => file.file))

  const uniqueSpecNames: string[] = []
  for (const row of rows) {
    if (!uniqueSpecNames.includes(row.spec_name)) uniqueSpecNames.push(row.spec_name)
  }
  for (const specName of uniqueSpecNames) {
    if (!Object.hasOwn(mapping, specName)) {
      errors.push(`mapping_missing_key: ${specName}`)
    } else if (!(mapping[specName] ?? '')) {
      errors.push(`mapping_empty: ${specName}`)
    } else if (!fileNames.has(mapping[specName] ?? '')) {
      errors.push(`mapping_dangling_file: ${specName} -> ${mapping[specName] ?? ''}`)
    }
  }
  const mappedValues = new Set(Object.values(mapping))
  const extraFiles = [...fileNames].filter(name => !mappedValues.has(name)).sort()
  if (extraFiles.length > 0) errors.push(`raw_file_not_mapped: ${pyRepr(extraFiles)}`)

  if (!existsSync(outMdFs)) errors.push(`md_missing: ${displayPosix(outMd)}`)
  if (!existsSync(outJsonFs)) errors.push(`json_missing: ${displayPosix(outJson)}`)

  if (errors.length > 0) {
    return emit({ ok: false, verify: 'audio-index', errors }, asJson, 1)
  }

  const config = loadProjectConfig(undefined, cwd)
  const data = buildAudioJson(rows, files, mapping, note)
  data.meta.spec_source = displayPosix(prdSpec)
  data.meta.audio_dir = displayPosix(audioDir)
  const renderedMd = renderMd(data, config, cfgProjectName(config))
  const diskMd = readFileSync(outMdFs, 'utf8')
  if (diskMd !== renderedMd) {
    errors.push('md_drift: 落盘 audio-index.md 与当前 raw/映射重渲染不一致（raw 变更后未重跑 audio-index）')
  }
  let diskJson: unknown = null
  try {
    diskJson = JSON.parse(readFileSync(outJsonFs, 'utf8'))
  } catch (_error) {
    errors.push('json_invalid')
    diskJson = null
  }
  if (diskJson !== null && diskJson !== undefined) {
    if (!isRecord(diskJson)) throw new Error(`audio-index json root is not a JSON object: ${outJson}`)
    const quickRaw = diskJson.quick
    if (quickRaw !== undefined && !Array.isArray(quickRaw)) {
      throw new Error(`audio-index quick field is not an array: ${outJson}`)
    }
    const diskQuick = new Map<string, JsonRecord>()
    for (const item of quickRaw ?? []) {
      if (!isRecord(item)) throw new Error('audio-index quick entry is not an object')
      if (!Object.hasOwn(item, 'scene')) throw new Error('audio-index quick entry lacks scene')
      diskQuick.set(pyStr(item.scene), item)
    }
    for (const quick of data.quick) {
      const diskEntry = diskQuick.get(quick.scene)
      if (diskEntry === undefined) {
        errors.push(`scene_missing_in_md_json: ${quick.scene}`)
        continue
      }
      for (const field of ['level', 'file'] as const) {
        const diskValue = diskEntry[field]
        if (diskValue !== quick[field]) {
          errors.push(`param_drift: ${quick.scene}.${field} ${pyStr(diskValue)} != ${quick[field]}`)
        }
      }
    }
  }

  if (errors.length > 0) {
    return emit({ ok: false, verify: 'audio-index', errors }, asJson, 1)
  }
  return emit({
    ok: true,
    verify: 'audio-index',
    file_count: files.length,
    scene_count: rows.length,
    registry_count: data.registry.length,
    unmatched_scene_count: data.unmatched.length,
  }, asJson)
}
