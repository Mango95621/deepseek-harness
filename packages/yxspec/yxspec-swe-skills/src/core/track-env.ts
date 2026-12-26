/**
 * Resolve the SWE.4 coding track and all path environment variables from one
 * source, emitting shell `export` lines plus a diagnostic summary.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/track-env
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const TRACK_MAP = 'project/config/swe-track-map.json'
const YXSPEC_CFG = 'project/config/yxspec.json'
const RUNTIME_CODING = 'project/runtime/swe-coding/track_current'
const RUNTIME_ARCH = 'project/runtime/swe-arch/track_current'
const TRACK_DOMAIN: Record<string, string> = { mpu: 'cpp-mpu', mcu: 'c-mcu' }
const TRACK_BUILD: Record<string, [string, string]> = {
  mpu: ['build_check', ''],
  mcu: ['keil_remote', ''],
}
const SKIP_DIRS = new Set(['.git', 'out', 'build', 'backup', '3th', 'third_party', 'node_modules', '_build'])

/* jscpd:ignore-start -- Python-compatible quoting and repr helpers. */

/** Render a value like Python `repr` for diagnostics. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = ''
    for (const character of value) {
      const code = character.codePointAt(0) ?? 0
      if (character === '\\') out += '\\\\'
      else if (character === quote) out += `\\${quote}`
      else if (character === '\n') out += '\\n'
      else if (character === '\r') out += '\\r'
      else if (character === '\t') out += '\\t'
      else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
      else out += character
    }
    return `${quote}${out}${quote}`
  }
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return ''
}

/** Render a string list with Python repr formatting. */
function pyList(values: readonly unknown[]): string {
  return `[${values.map(value => pyRepr(value)).join(', ')}]`
}

/** Quote a value like Python `shlex.quote` for POSIX shell evaluation. */
function shlexQuote(value: string): string {
  if (value.length === 0) return "''"
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replaceAll("'", "'\"'\"'")}'`
}

/* jscpd:ignore-end */

/** Filesystem path resolution against a working directory. */
function isFile(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/** Whether a path exists as a directory. */
function isDirectory(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/** Read a UTF-8 file, stripping surrounding whitespace and carriage returns. */
function readText(cwd: string, path: string): string {
  try {
    return readFileSync(resolve(cwd, path), 'utf8').replaceAll('\r', '').trim()
  } catch (_error) {
    // Missing or unreadable state files act as absent.
    return ''
  }
}

/** Convert a truthy JSON value to its string form like Python `str(x or '')`. */
function truthyString(value: unknown): string {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
}

/** Parse a small YAML scalar from an index header line. */
function parseHeaderScalar(raw: string): unknown {
  const value = raw.trim()
  if (value.length === 0) return null
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value)
      return parsed
    } catch (_error) {
      // Hand-written YAML may use escapes JSON rejects; keep the payload literal.
      return value.slice(1, -1)
    }
  }
  const lower = value.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (value === 'null' || value === 'Null' || value === 'NULL' || value === '~') return null
  return value
}

/** Convert the index markdown header into parseable YAML text. */
function indexHeaderToYaml(headerText: string): string {
  const out: string[] = []
  let inModulesBlock = false
  for (const line of headerText.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      out.push(line)
      continue
    }
    if (trimmed.startsWith('#') && !inModulesBlock) continue
    if (trimmed.startsWith('|')) continue
    out.push(line)
    if (line.startsWith('modules:')) {
      inModulesBlock = true
    } else if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('-')) {
      inModulesBlock = false
    }
  }
  return out.join('\n')
}

/** Parse top-level scalar fields from the index header YAML. */
function parseIndexHeader(yamlText: string): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const line of yamlText.split('\n')) {
    if (line.length === 0 || line.startsWith(' ') || line.startsWith('\t') || line.startsWith('-')) continue
    if (line.trim().startsWith('#')) continue
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1] ?? ''
    const value = match[2] ?? ''
    data[key] = value.trim().length === 0 ? null : parseHeaderScalar(value)
  }
  return data
}

/** Read the index frontmatter fields used for track resolution. */
function readIndex(cwd: string, indexPath: string): Record<string, unknown> {
  let text: string
  try {
    text = readFileSync(resolve(cwd, indexPath), 'utf8').replace(/\r\n?/g, '\n')
  } catch (_error) {
    // An unreadable index contributes no fields, matching an empty read_index.
    return {}
  }
  const marker = /^## /m.exec(text)
  const headerText = marker === null ? text : text.slice(0, marker.index)
  return parseIndexHeader(indexHeaderToYaml(headerText))
}

/** Read declared tracks from the track map, returning an empty list on error. */
function tracksDeclared(cwd: string): string[] {
  if (!isFile(cwd, TRACK_MAP)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, TRACK_MAP), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
    const tracks = (parsed as Record<string, unknown>)['tracks']
    if (Array.isArray(tracks)) return tracks.map(item => String(item))
    if (typeof tracks === 'string') return Array.from(tracks)
    return []
  } catch (_error) {
    // Malformed or unreadable track maps declare no tracks.
    return []
  }
}

/** Infer the track from index scalar fields (`arch_file` then `project_path`). */
function trackFromIndex(
  cwd: string,
  indexPath: string,
): [string, Record<string, unknown>] {
  const data = readIndex(cwd, indexPath)
  const candidates: [string, RegExp][] = [
    ['arch_file', /\/sw-arch\/([a-z0-9_-]+)\/sw-arch-/],
    ['project_path', /project\/source\/([a-z0-9_-]+)\/app\b/],
  ]
  for (const [key, pattern] of candidates) {
    const text = truthyString(data[key]).replaceAll('\\', '/')
    const match = pattern.exec(text)
    if (match !== null) return [match[1] ?? '', data]
  }
  return ['', data]
}

/** Whether a source tree contains `base_module.h` within the depth limit. */
function hasBaseModuleH(cwd: string, root: string, maxDepth = 4): boolean {
  if (!isDirectory(cwd, root)) return false
  const queue: [string, number][] = [[resolve(cwd, root), 0]]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    const [directory, depth] = current
    let entries: Dirent[] = []
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories are skipped like os.walk's error-free traversal.
      continue
    }
    if (entries.some(entry => entry.isFile() && entry.name === 'base_module.h')) return true
    if (depth >= maxDepth) continue
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
        queue.push([join(directory, entry.name), depth + 1])
      }
    }
  }
  return false
}

/** Read `spec_id` from `project/config/yxspec.json`, or empty on failure. */
function readConfigSpecId(cwd: string): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, YXSPEC_CFG), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return ''
    return truthyString((parsed as Record<string, unknown>)['spec_id'])
  } catch (_error) {
    // Missing or malformed config has no spec_id.
    return ''
  }
}

/** Return the first existing file candidate, or the first candidate when none exist. */
function firstExisting(cwd: string, ...candidates: string[]): string {
  for (const candidate of candidates) {
    if (candidate.length > 0 && isFile(cwd, candidate)) return candidate
  }
  return candidates[0] ?? ''
}

/** Build the failure result printed on stderr in the Python script. */
function fail(message: string): ScriptResult {
  const output = `track_env: ${message}`
  return { exitCode: 2, output, data: { error: message } }
}

/** List registry filenames in sorted order. */
function listRegistries(cwd: string, directory: string): string[] {
  try {
    return readdirSync(resolve(cwd, directory))
      .filter(name => name.startsWith('sw-contract-registry-') && name.endsWith('.json'))
      .sort()
  } catch (_error) {
    // Missing registry directories contribute no candidates.
    return []
  }
}

/** Model-facing description of the track/path resolver. */
export const description = 'Resolve the SWE.4 coding track and emit shell `export` lines for '
  + 'SPEC_ID, architecture, SRS, interface, mapping, project-path, domain, freeze, and build variables.'

/** Operation parameters mirroring the original `track_env.py` CLI flags. */
export const parameters = {
  track: {
    type: 'string',
    description: 'Explicit inherited track (mcu or mpu).',
  },
  index: {
    type: 'string',
    description: 'Coding-plan INDEX whose frontmatter is authoritative for the track.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Resolve the coding track and path variables.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, export/summary lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const trackArg = args.track ?? ''
  const envTrack = process.env['YXSPEC_TRACK'] ?? ''

  const declared = tracksDeclared(cwd)
  const explicitRaw = trackArg !== '' ? trackArg : envTrack !== '' ? envTrack : readText(cwd, RUNTIME_CODING)
  const explicit = explicitRaw.trim()
  const explicitSrc = trackArg !== ''
    ? '--track'
    : envTrack !== ''
      ? 'env:YXSPEC_TRACK'
      : explicit !== ''
        ? RUNTIME_CODING
        : ''

  let indexData: Record<string, unknown> = {}
  let track: string
  let trackSrc: string
  const indexPath = args.index ?? ''
  if (indexPath !== '') {
    if (!isFile(cwd, indexPath)) return fail(`批次 INDEX 不存在: ${indexPath}`)
    const [idxTrack, data] = trackFromIndex(cwd, indexPath)
    indexData = data
    if (explicit !== '' && idxTrack !== '' && explicit !== idxTrack) {
      return fail(
        `承接轨不一致：${explicitSrc}=${explicit}，但当前批次 ${indexPath} 属 ${idxTrack} 轨`
        + `（coding_batch current-batch 取的是全局最新批次）——先对 ${explicit} 轨跑 `
        + `/yxspec-swe-coding-plan 生成该轨批次，或改承接轨为 ${idxTrack}`,
      )
    }
    track = idxTrack !== '' ? idxTrack : explicit
    trackSrc = idxTrack !== '' ? `index:${indexPath}` : explicitSrc
  } else {
    track = explicit
    trackSrc = explicitSrc
    if (track === '') {
      track = readText(cwd, RUNTIME_ARCH)
      trackSrc = track !== '' ? RUNTIME_ARCH : ''
    }
  }

  if (declared.length > 0) {
    if (track === '') {
      const parent = 'project/runtime/swe-coding'
      return fail(
        `双轨项目（${TRACK_MAP} tracks=${pyList(declared)}）必须先确定承接轨：`
        + `mkdir -p ${parent} && printf mpu > ${RUNTIME_CODING}（或 --track）`,
      )
    }
    if (!declared.includes(track)) {
      return fail(
        `承接轨 ${pyRepr(track)}（来源 ${trackSrc}）不在 ${TRACK_MAP} tracks=${pyList(declared)}`,
      )
    }
  }

  const sfx = track !== '' ? `/${track}` : ''
  const sdir = `project/specs/sw-arch${sfx}`
  const ex = `project/inputs/extracted/swe-arch${sfx}`

  const registries = listRegistries(cwd, sdir)
  if (registries.length > 1) {
    return fail(
      `${sdir} 下 registry 不唯一（${pyList(registries)}），禁止模糊择一——清理残留后重跑`,
    )
  }
  const registryName = registries[0] ?? ''
  const registry = registryName !== '' ? `${sdir}/${registryName}` : ''
  let specId = truthyString(indexData['spec_id']).trim()
  if (specId === '' && registryName !== '') {
    specId = registryName.replace(/^sw-contract-registry-|\.json$/g, '')
  }
  if (specId === '') specId = readConfigSpecId(cwd)
  if (specId === '') {
    return fail(`无法确定 SPEC_ID（${sdir} 无 registry，${YXSPEC_CFG} 无 spec_id）`)
  }
  if (track !== '' && specId.endsWith(`-${track}`)) {
    specId = specId.slice(0, -track.length - 1)
  }

  const tsfx = track !== '' ? `-${track}` : ''
  const archFile = truthyString(indexData['arch_file']) !== ''
    ? truthyString(indexData['arch_file'])
    : firstExisting(
      cwd,
      `${sdir}/sw-arch-${specId}${tsfx}.md`,
      `${sdir}/sw-arch-${specId}.md`,
    )
  let srsDir = `project/specs/sw-srs${sfx}`
  if (track !== '' && !isDirectory(cwd, srsDir)) srsDir = 'project/specs/sw-srs'
  const srsFile = truthyString(indexData['srs_file']) !== ''
    ? truthyString(indexData['srs_file'])
    : firstExisting(
      cwd,
      `${srsDir}/sw-srs-${specId}${tsfx}.md`,
      `${srsDir}/sw-srs-${specId}.md`,
      `project/specs/sw-srs/sw-srs-${specId}.md`,
    )
  let implicit = track !== '' ? `project/inputs/baselines/${track}-implicit-swr_srs.md` : ''
  if (implicit !== '' && !isFile(cwd, implicit)) implicit = ''

  let projectPath = truthyString(indexData['project_path']).trim()
  if (projectPath === '') {
    const candidate = track !== '' ? `project/source/${track}/app` : ''
    projectPath = candidate !== '' && isDirectory(cwd, candidate)
      ? candidate
      : 'project/source/app_src'
  }

  const domain = hasBaseModuleH(cwd, projectPath)
    ? 'c-basic'
    : TRACK_DOMAIN[track] ?? 'unknown'
  const freezeMode = domain === 'c-basic' ? 'full' : 'skip'

  const [buildRoute, buildPlatformDefault] = TRACK_BUILD[track] ?? ['build_check', '']
  const envPlatform = process.env['YXSPEC_BUILD_PLATFORM']
  const buildPlatform = envPlatform === undefined ? buildPlatformDefault : envPlatform
  let mapGlob: string
  if (buildRoute === 'keil_remote') mapGlob = `${projectPath}/project/**/*.map`
  else if (track !== '') mapGlob = `${projectPath}/out/**/*.map`
  else mapGlob = '**/out/image/*.map'

  const env: Record<string, string> = {
    TRACK: track,
    TRACK_SRC: trackSrc,
    SPEC_ID: specId,
    SDIR: sdir,
    EX: ex,
    REGISTRY: registry,
    ARCH_FILE: archFile,
    SRS_DIR: srsDir,
    SRS_FILE: srsFile,
    SWIF_DIR: `${sdir}/sw-if`,
    IF_INDEX: `${sdir}/sw-if/sw-if-${specId}-index.md`,
    SHARED_TYPES: `${sdir}/sw-shared-types.md`,
    MAPPING: `${ex}/mod-swr-mapping.json`,
    IMPLICIT_SWR_SRS: implicit,
    PROJECT_PATH: projectPath,
    CODE_DOMAIN: domain,
    FREEZE_MODE: freezeMode,
    BUILD_ROUTE: buildRoute,
    BUILD_PLATFORM: buildPlatform,
    MAP_GLOB: mapGlob,
  }

  const exports = Object.entries(env).map(([key, value]) => `export ${key}=${shlexQuote(value)}`)
  const summary = `track_env: track=${track !== '' ? track : '<单轨>'}(${trackSrc !== '' ? trackSrc : '-'}) `
    + `spec=${specId} domain=${domain} project_path=${projectPath} freeze=${freezeMode} `
    + `build=${buildRoute}:${buildPlatform !== '' ? buildPlatform : 'auto'} `
    + `srs=${srsFile}${isFile(cwd, srsFile) ? '' : ' [缺失]'} `
    + `registry=${registry !== '' ? registry : '<缺失>'}`
  const output = [...exports, summary].join('\n')
  return { exitCode: 0, output, data: { env, summary } }
}
