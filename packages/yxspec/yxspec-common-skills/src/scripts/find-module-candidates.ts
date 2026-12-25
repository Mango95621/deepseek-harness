/**
 * Locate candidate SW-ARCH modules for a defect from a test command literal and
 * keywords, searching an embedded source tree.
 *
 * Module ids align with SW-ARCH §6 `MOD-xxx`. The built-in path/keyword tables
 * are an example baseline; a project overrides them through
 * `project/config/defect-module-map.json` or the SW-ARCH module catalog block.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/find-module-candidates
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Placeholder text used when a module cannot be resolved. */
export const TBD = 'tbd — 待人工确认'

/** Default SW-ARCH document path used when `--arch-doc` is not supplied. */
export const DEFAULT_ARCH_DOC = 'project/specs/sw-arch/sw-arch-tlc25-2026.md'

/** Chinese to English keyword expansion map, preserving insertion order. */
export const CN_EN_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  能力值: ['ability', 'capability', 'caps', 'IOT_ABILITY'],
  能力: ['ability', 'capability'],
  胎压: ['tpms', 'tire_pressure', 'tire'],
  域名: ['domain', 'host', 'server_addr', 'SET_GETINFO'],
  端口: ['port'],
  心跳: ['heartbeat', 'keepalive'],
  设防: ['guarded', 'arm', 'armed', 'anti_theft'],
  撤防: ['guarded', 'disarm', 'disarmed'],
  上电: ['power_on', 'ignition_on', 'key_on'],
  下电: ['power_off', 'ignition_off', 'key_off'],
  电门: ['ignition', 'ig'],
  座桶: ['seat_bucket', 'seat_lock', 'trunk'],
  寻车: ['find_car', 'find_vehicle', 'horn'],
  定位: ['gps', 'gnss', 'location'],
  登录: ['login', 'logon', 'register'],
  状态: ['status', 'state', 'upload_status'],
  车辆: ['vehicle', 'car'],
  检测: ['check', 'detect'],
  蓝牙: ['bluetooth', 'ble', 'bt'],
  一线通: ['sif', 'single_wire'],
  升级: ['ota', 'upgrade', 'firmware'],
  解绑: ['unbind'],
  绑定: ['bind'],
  锁车: ['lock', 'remote_lock'],
  控制器: ['controller', 'direct_cmd', 'DIRECT_CMD'],
  透传: ['transparent', 'direct_cmd', 'DIRECT_CMD'],
  指示灯: ['led', 'LED', 'lamp', 'indicator'],
  灯: ['led', 'LED', 'lamp', 'indicator'],
}

/** Standard SW-ARCH module metadata. */
export interface ArchModule {
  /** Module id (`MOD-xxx` or `mod-unknown`). */
  module_id: string
  /** Architecture requirement id. */
  arch_id: string
  /** Human-readable module name. */
  module_name: string
  /** Parent module id or `ROOT`. */
  parent: string
  /** Baseline action for the module. */
  baseline_action: string
  /** Responsibility description. */
  responsibility: string
  /** Parent requirement ids. */
  parent_req_ids: string[]
}

/** Module metadata with its resolved source directory. */
export interface ModuleMetadata extends ArchModule {
  /** Source directory for the module, or {@link TBD}. */
  module_path: string
}

/** One ranked candidate module returned by {@link probe}. */
export interface CandidateModule extends ModuleMetadata {
  /** Terms that matched files or keyword fallbacks. */
  hit_terms: string[]
  /** Accumulated match score, rounded to three decimals. */
  score: number
  /** Confidence bucket derived from score and hit-term count. */
  confidence: 'high' | 'medium' | 'low'
}

/** Built-in fallback module table; SW-ARCH parsing overlays on top of it. */
export const ARCH_MODULES: Readonly<Record<string, ArchModule>> = {
  'mod-unknown': {
    module_id: 'mod-unknown',
    arch_id: TBD,
    module_name: TBD,
    parent: TBD,
    baseline_action: TBD,
    responsibility: TBD,
    parent_req_ids: [],
  },
}

/** Path fragment to module id table; longer fragments appear first. */
export const PATH_TO_MODULE: ReadonlyArray<readonly [string, string]> = [
  ['features/tsp/ota', 'MOD-003'],
  ['features/ota_link', 'MOD-003'],
  ['features/tsp_mqtt', 'MOD-004'],
  ['features/tl_mqtt', 'MOD-004'],
  ['features/tsp', 'MOD-001'],
  ['features/eb_link', 'MOD-002'],
  ['features/bms', 'MOD-005'],
  ['features/bt_app', 'MOD-008'],
  ['features/vcs', 'MOD-006'],
  ['features/led_ctrl', 'MOD-015'],
  ['features/led', 'MOD-015'],
  ['features/sensor_hit', 'MOD-022'],
  ['features/sensor_hit', 'MOD-022'],
  ['features/gnss', 'MOD-017'],
  ['features/lbs', 'MOD-017'],
  ['features/alarm', 'MOD-007'],
  ['features/storemgr', 'MOD-012'],
  ['features/power', 'MOD-020'],
  ['features/proto_485', 'MOD-013'],
  ['features/proto_sif', 'MOD-014'],
  ['features/proto', 'MOD-014'],
  ['features/net', 'MOD-018'],
  ['features/net', 'MOD-018'],
  ['features/wifi', 'MOD-018'],
  ['features/m2m', 'MOD-019'],
  ['features/odometer', 'MOD-021'],
  ['features/drv_record', 'MOD-011'],
  ['features/factorytool', 'MOD-010'],
  ['features/its', 'MOD-009'],
  ['features/comm/uart', 'MOD-023'],
  ['features/comm/sif', 'MOD-024'],
  ['features/comm/rs485', 'MOD-025'],
  ['features/comm/usb', 'MOD-026'],
  ['common/gsm', 'MOD-027'],
  ['common/filesys', 'MOD-028'],
  ['common/core', 'MOD-030'],
  ['common/pe_io', 'MOD-033'],
  ['common/pe_io', 'MOD-033'],
  ['common/dsc', 'MOD-031'],
  ['common/parser', 'MOD-029'],
  ['common/timer', 'MOD-032'],
  ['common/storage', 'MOD-034'],
  ['common/system', 'MOD-035'],
  ['common/crypto', 'MOD-036'],
  ['al/c/adc', 'MOD-037'],
  ['al/c/can', 'MOD-038'],
  ['al/c/crypto', 'MOD-039'],
  ['al/c/mqtt', 'MOD-048'],
  ['al/c/http', 'MOD-044'],
  ['al/c/fota', 'MOD-040'],
  ['al/c/gprs', 'MOD-043'],
  ['al/c/i2c', 'MOD-045'],
  ['al/c/lbs', 'MOD-047'],
  ['al/c/nad', 'MOD-049'],
  ['al/c/power', 'MOD-050'],
  ['al/c/socket', 'MOD-053'],
  ['al/c/sif_rev_uart', 'MOD-052'],
  ['al/c/sif', 'MOD-051'],
  ['al/c/system', 'MOD-054'],
  ['al/c/uart', 'MOD-055'],
  ['al/c/usb', 'MOD-056'],
  ['al/c/gpio', 'MOD-042'],
  ['al/c/fs', 'MOD-041'],
  ['al/c/usernv', 'MOD-057'],
]

/** Keyword to module id fallback table. */
export const KEYWORD_TO_MODULE: ReadonlyArray<readonly [string, string]> = [
  ['IOT_ABILITY', 'MOD-004'],
  ['TL_MQTT', 'MOD-004'],
  ['tsp_mqtt', 'MOD-004'],
  ['keepalive', 'MOD-004'],
  ['heartbeat', 'MOD-004'],
  ['reconnect', 'MOD-004'],
  ['disconnect', 'MOD-004'],
  ['mqtt_config', 'MOD-004'],
  ['param_set', 'MOD-004'],
  ['domain', 'MOD-004'],
  ['server_addr', 'MOD-004'],
  ['TL_A', 'MOD-004'],
  ['TL_S', 'MOD-004'],
  ['MQTT', 'MOD-004'],
  ['SET_GETINFO', 'MOD-012'],
  ['TPMS', 'MOD-004'],
  ['OTA', 'MOD-003'],
  ['DIRECT_CMD', 'MOD-004'],
  ['BMS', 'MOD-005'],
  ['SOC', 'MOD-005'],
  ['guarded', 'MOD-006'],
  ['upload_status', 'MOD-006'],
  ['GNSS', 'MOD-017'],
  ['GPS', 'MOD-017'],
  ['RS485', 'MOD-025'],
  ['SIF', 'MOD-024'],
  ['USB', 'MOD-026'],
  ['UART', 'MOD-023'],
  ['GPRS', 'MOD-027'],
  ['GSM', 'MOD-027'],
  ['GPIO', 'MOD-042'],
  ['ADC', 'MOD-037'],
  ['LED', 'MOD-015'],
  ['LAMP', 'MOD-015'],
  ['INDICATOR', 'MOD-015'],
]

/** Excluded directory names mirroring grep `--exclude-dir`. */
const EXCLUDED_DIRS = new Set(['_build', '_temp', '.git'])

/** Mutable current module table, refreshed by {@link configureArchModules}. */
let currentArchModules: Record<string, ArchModule> = cloneModuleTable(ARCH_MODULES)

/** Shallow-copy a module table so callers never mutate shared entries. */
function cloneModuleTable(table: Readonly<Record<string, ArchModule>>): Record<string, ArchModule> {
  const copy: Record<string, ArchModule> = {}
  for (const [key, value] of Object.entries(table)) copy[key] = { ...value, parent_req_ids: [...value.parent_req_ids] }
  return copy
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Resolve the SW-ARCH document path from the cwd, source tree parents, and the supplied path.
 * @param sourceRoot - resolved embedded source root.
 * @param archDoc - configured arch document path or null.
 * @param cwd - workspace root used for relative paths.
 * @returns the first existing candidate, or the cwd-relative candidate when none exists.
 */
function resolveArchDoc(sourceRoot: string, archDoc: string | null | undefined, cwd: string): string {
  const raw = archDoc || DEFAULT_ARCH_DOC
  if (isAbsolute(raw)) return raw
  const candidates = [
    resolve(cwd, raw),
    resolve(sourceRoot, '..', '..', '..', raw),
    resolve(sourceRoot, '..', '..', raw),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return candidates[0] as string
}

/**
 * Parse parent requirement ids from a module-table cell.
 * @param raw - raw cell text.
 * @param moduleAction - module baseline action used for the synthetic fallback id.
 * @returns extracted requirement ids.
 */
function parseReqIds(raw: string, moduleAction: string): string[] {
  const reqIds = [...raw.matchAll(/(?:SYS|SWR)-[A-Z]+-\d+/g)].map(match => match[0])
  if (reqIds.length > 0) return reqIds
  if (raw.trim() === '-' || raw.trim().length === 0) return [`baseline-${moduleAction}`]
  return raw.split(',').map(part => part.trim()).filter(part => part.length > 0)
}

/**
 * Normalize a module id cell to `MOD-xxx`.
 * @param raw - raw module id cell.
 * @returns the normalized module id, or null when the cell is not a module id.
 */
function normalizeModuleId(raw: string): string | null {
  const text = raw.trim()
  if (/^MOD-\d{3}$/.test(text)) return text
  const match = /(MOD-\d{3})$/.exec(text)
  return match?.[1] ?? null
}

/**
 * Parse the SW-ARCH §6 `module_catalog` block into standard module metadata.
 * @param archDoc - resolved SW-ARCH document path.
 * @returns a module table seeded from the current table; unreadable documents keep the seed.
 */
export function loadArchModules(archDoc: string): Record<string, ArchModule> {
  const modules = cloneModuleTable(currentArchModules)
  if (!isFile(archDoc)) return modules

  let lines: string[]
  try {
    lines = readFileSync(archDoc, 'utf8').split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  } catch (_error) {
    // Unreadable architecture documents keep the fallback table.
    return modules
  }

  let inBlock = false
  for (const line of lines) {
    const stripped = line.trim()
    if (stripped === '<!-- yxspec:block:module_catalog -->') {
      inBlock = true
      continue
    }
    if (inBlock && stripped === '<!-- yxspec:endblock:module_catalog -->') break
    if (!inBlock || !stripped.startsWith('|')) continue
    if (stripped.includes('module_id') || /^\|[-| :]+\|$/.test(stripped)) continue

    const cells = stripped.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length < 6) continue
    const rawModuleId = cells[0] ?? ''
    const moduleName = cells[1] ?? ''
    const moduleAction = cells[3] ?? ''
    const responsibility = cells[4] ?? ''
    const parentReqRaw = cells[5] ?? ''
    const moduleId = normalizeModuleId(rawModuleId)
    if (moduleId === null) continue

    modules[moduleId] = {
      module_id: moduleId,
      arch_id: `SW-ARCH-tlc25-2026-${moduleId}`,
      module_name: moduleName,
      parent: moduleId === 'MOD-002' || moduleId === 'MOD-003' || moduleId === 'MOD-004' ? 'MOD-001' : 'ROOT',
      baseline_action: moduleAction,
      responsibility,
      parent_req_ids: parseReqIds(parentReqRaw, moduleAction),
    }
  }
  return modules
}

/**
 * Refresh the process-wide module table from the SW-ARCH document.
 * @param sourceRoot - resolved embedded source root.
 * @param archDoc - configured arch document path or null.
 * @param cwd - workspace root used for relative paths.
 */
export function configureArchModules(sourceRoot: string, archDoc: string | null | undefined, cwd: string): void {
  currentArchModules = loadArchModules(resolveArchDoc(sourceRoot, archDoc, cwd))
}

/**
 * Return the default source directory for a module id.
 * @param moduleId - module id such as `MOD-004`.
 * @returns the first matching source directory, or {@link TBD}.
 */
export function defaultModulePath(moduleId: string): string {
  for (const [frag, mid] of PATH_TO_MODULE) {
    if (mid === moduleId) return `project/source/app_src/${frag}`
  }
  return TBD
}

/**
 * Return module metadata with its source directory.
 * @param moduleId - module id to look up.
 * @returns a copy of the module metadata, falling back to `mod-unknown`.
 */
export function moduleMetadata(moduleId: string): ModuleMetadata {
  const known = Object.hasOwn(currentArchModules, moduleId)
  const source = known ? (currentArchModules[moduleId] as ArchModule) : (currentArchModules['mod-unknown'] as ArchModule)
  return {
    ...source,
    module_id: known ? moduleId : 'mod-unknown',
    module_path: defaultModulePath(known ? moduleId : 'mod-unknown'),
  }
}

/**
 * Infer the module id and directory from a relative source path.
 * @param relPath - source path relative to the workspace or source tree.
 * @returns `[moduleId, modulePath]`, falling back to `mod-unknown` and {@link TBD}.
 */
export function inferModuleMatch(relPath: string): [string, string] {
  const norm = relPath.replaceAll('\\', '/')
  for (const [frag, mod] of PATH_TO_MODULE) {
    if (norm.includes(frag)) return [mod, `project/source/app_src/${frag}`]
  }
  return ['mod-unknown', TBD]
}

/**
 * Infer only the module id from a relative source path.
 * @param relPath - source path relative to the workspace or source tree.
 * @returns the inferred module id.
 */
export function inferModuleId(relPath: string): string {
  return inferModuleMatch(relPath)[0]
}

/**
 * Expand a command literal into the source spellings that may appear in code.
 * @param cmdHex - command literal such as `0x0A00`.
 * @returns candidate literal strings.
 */
export function cmdHexVariants(cmdHex: string): string[] {
  const s = cmdHex.trim()
  const bare = s.toLowerCase().replaceAll('0x', '').replace(/^0+/, '') || '0'
  const bareUpper = bare.toUpperCase()
  if (bare.length <= 2) return [`0x${bareUpper}`, `0x${bare}`, bareUpper, bare]
  const full4 = bare.padStart(4, '0').toUpperCase()
  const full4L = full4.toLowerCase()
  const short = bareUpper.replace(/^0+/, '')
  return [
    `0x${full4}`,
    `0x${full4L}`,
    `0x${short}`,
    `0x${short.toLowerCase()}`,
    full4,
    full4L,
    `0x${full4.slice(0, 2)}, 0x${full4.slice(2, 4)}`,
    `0x${full4L.slice(0, 2)}, 0x${full4L.slice(2, 4)}`,
  ]
}

/**
 * Expand keywords, keeping originals and mapping Chinese terms to English equivalents.
 * @param rawKws - raw keyword strings.
 * @returns deduplicated expanded keywords in discovery order.
 */
export function expandKeywords(rawKws: Iterable<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawKw of rawKws) {
    const kw = rawKw.trim()
    if (kw.length === 0 || seen.has(kw)) continue
    seen.add(kw)
    out.push(kw)
    for (const [cn, enList] of Object.entries(CN_EN_KEYWORDS)) {
      if (!kw.includes(cn)) continue
      for (const en of enList) {
        if (!seen.has(en)) {
          seen.add(en)
          out.push(en)
        }
      }
    }
  }
  return out
}

/** Cached source file text: `null` marks binary/unreadable files skipped by grep `-I`. */
type FileText = string | null

/**
 * Collect candidate `.c`/`.h` files under a source tree, skipping grep-excluded directories.
 * @param sourceRoot - resolved source root.
 * @returns absolute candidate file paths in sorted order.
 */
function collectSourceFiles(sourceRoot: string): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no files.
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      if (!entry.name.endsWith('.c') && !entry.name.endsWith('.h')) continue
      files.push(full)
    }
  }
  walk(sourceRoot)
  files.sort()
  return files
}

/**
 * Read a source file as UTF-8 text, returning null when grep `-I` would skip it.
 * @param path - file path.
 * @returns decoded text, or null for binary/unreadable files.
 */
function readSourceText(path: string): FileText {
  let buffer: Buffer
  try {
    buffer = readFileSync(path)
  } catch (_error) {
    // Unreadable files are skipped.
    return null
  }
  if (buffer.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch (_error) {
    // Invalid UTF-8 is treated as binary, matching grep -I.
    return null
  }
}

/**
 * Search a prepared file list for a fixed literal, caching decoded file text.
 * @param files - candidate file paths.
 * @param textCache - decoded text cache keyed by path.
 * @param term - fixed literal to search for.
 * @returns matching file paths.
 */
function grepPrepared(files: readonly string[], textCache: Map<string, FileText>, term: string): string[] {
  if (term.length === 0) return []
  const hits: string[] = []
  for (const path of files) {
    let text = textCache.get(path)
    if (text === undefined) {
      text = readSourceText(path)
      textCache.set(path, text)
    }
    if (text !== null && text.includes(term)) hits.push(path)
  }
  return hits
}

/**
 * Search a source tree for a fixed literal in `.c`/`.h` files.
 * @param sourceRoot - resolved source root.
 * @param term - fixed literal to search for.
 * @returns matching absolute file paths.
 */
export function grepTerm(sourceRoot: string, term: string): string[] {
  if (term.length === 0) return []
  return grepPrepared(collectSourceFiles(sourceRoot), new Map<string, FileText>(), term)
}

/** Internal accumulator for one module candidate. */
interface ModuleAccumulator extends ModuleMetadata {
  hit_terms: Set<string>
  score: number
}

/**
 * Add keyword fallback hits for modules whose keywords appear in the probe terms.
 * @param moduleAcc - module accumulator keyed by module id.
 * @param weightedTerms - probe terms with their weights.
 */
function addKeywordFallback(moduleAcc: Record<string, ModuleAccumulator>, weightedTerms: ReadonlyArray<readonly [string, number]>): void {
  const joined = weightedTerms.map(([term]) => term).join(',').toUpperCase()
  for (const [keyword, moduleId] of KEYWORD_TO_MODULE) {
    if (!joined.includes(keyword.toUpperCase())) continue
    let entry = moduleAcc[moduleId]
    if (entry === undefined) {
      entry = { ...moduleMetadata(moduleId), hit_terms: new Set(), score: 0 }
      moduleAcc[moduleId] = entry
    }
    if (!Object.hasOwn(entry, 'module_path')) entry.module_path = defaultModulePath(moduleId)
    entry.hit_terms.add(keyword)
    entry.score += 0.35
  }
}

/** Round to three decimal places. */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Options accepted by {@link probe}. */
export interface ProbeOptions {
  /** Test command literal such as `0x0A00`. */
  cmdHex?: string | null
  /** Raw test keywords (Chinese and English). */
  keywords?: readonly string[] | null
  /** Maximum number of candidates to return. */
  top?: number
  /** SW-ARCH document path used to parse the module catalog. */
  archDoc?: string | null
  /** Workspace root used to resolve relative paths. */
  cwd: string
}

/**
 * Rank candidate modules for one test case.
 * @param sourceRoot - resolved embedded source root.
 * @param options - probe inputs and workspace root.
 * @returns top candidates ordered by descending score.
 */
export function probe(sourceRoot: string, options: ProbeOptions): CandidateModule[] {
  if (!isDir(sourceRoot)) return []

  const cwd = resolve(options.cwd)
  configureArchModules(sourceRoot, options.archDoc ?? null, cwd)

  const weightedTerms: Array<[string, number]> = []
  if (options.cmdHex) {
    for (const variant of cmdHexVariants(options.cmdHex)) weightedTerms.push([variant, 1.5])
  }
  if (options.keywords && options.keywords.length > 0) {
    for (const kw of expandKeywords(options.keywords)) {
      const isCn = /[\u4e00-\u9fff]/.test(kw)
      weightedTerms.push([kw, isCn ? 0.5 : 1.0])
    }
  }

  const fileScore = new Map<string, number>()
  const fileTerms = new Map<string, Set<string>>()
  const textCache = new Map<string, FileText>()
  const sourceFiles = collectSourceFiles(sourceRoot)
  for (const [term, weight] of weightedTerms) {
    for (const hitPath of grepPrepared(sourceFiles, textCache, term)) {
      fileScore.set(hitPath, (fileScore.get(hitPath) ?? 0) + weight)
      let terms = fileTerms.get(hitPath)
      if (terms === undefined) {
        terms = new Set()
        fileTerms.set(hitPath, terms)
      }
      terms.add(term)
    }
  }

  const moduleAcc: Record<string, ModuleAccumulator> = {}
  const sourceUp3 = resolve(sourceRoot, '..', '..', '..')
  for (const [path, rawScore] of fileScore) {
    let rel = relative(cwd, path)
    if (rel.length === 0) rel = '.'
    rel = rel.replaceAll('\\', '/')
    let sourceRel = relative(sourceUp3, path).replaceAll('\\', '/')
    if (sourceRel.startsWith('..') || isAbsolute(sourceRel)) sourceRel = rel
    const depth = Math.max(1, rel.split('/').length - 1)
    const normScore = rawScore / depth
    let [modId, modulePath] = inferModuleMatch(rel)
    if (modId === 'mod-unknown') [modId, modulePath] = inferModuleMatch(sourceRel)
    let entry = moduleAcc[modId]
    if (entry === undefined) {
      entry = { ...moduleMetadata(modId), hit_terms: new Set(), score: 0 }
      moduleAcc[modId] = entry
    }
    if (modulePath !== TBD) entry.module_path = modulePath
    for (const term of fileTerms.get(path) ?? []) entry.hit_terms.add(term)
    entry.score += normScore
  }

  addKeywordFallback(moduleAcc, weightedTerms)

  const values = Object.values(moduleAcc)
  if (values.length === 0) return []
  values.sort((a, b) => b.score - a.score)
  const limited = values.slice(0, options.top ?? 3)
  return limited.map((entry) => {
    const score = round3(entry.score)
    const hitTerms = [...entry.hit_terms].sort()
    const modulePath = entry.module_path.length > 0 ? entry.module_path : defaultModulePath(entry.module_id || 'mod-unknown')
    let confidence: CandidateModule['confidence'] = 'low'
    if (score >= 2.0 && hitTerms.length >= 2) confidence = 'high'
    else if (score >= 0.8) confidence = 'medium'
    return {
      module_id: entry.module_id,
      arch_id: entry.arch_id,
      module_name: entry.module_name,
      parent: entry.parent,
      baseline_action: entry.baseline_action,
      responsibility: entry.responsibility,
      parent_req_ids: [...entry.parent_req_ids],
      module_path: modulePath,
      hit_terms: hitTerms,
      score,
      confidence,
    }
  })
}

/** Model-facing description of the module candidate finder. */
export const description = 'Locate candidate SW-ARCH MOD-xxx modules for a test case from a '
  + 'command literal and keywords by searching the embedded source tree.'

/** Operation parameters mirroring the original `find_module_candidates.py` CLI flags. */
export const parameters = {
  sourceRoot: {
    type: 'string',
    required: true,
    description: 'Embedded source root (for example project/source/app_src).',
  },
  cmdHex: {
    type: 'string',
    description: 'Test command literal (for example 0x0A00).',
  },
  keywords: {
    type: 'string',
    description: 'Comma-separated keywords (Chinese and English).',
  },
  top: {
    type: 'integer',
    description: 'Maximum number of candidate modules to return (default 3).',
  },
  archDoc: {
    type: 'string',
    description: 'SW-ARCH document path used to parse the §6 standard module list.',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print the JSON output (compact by default).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the module candidate finder.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured candidate list.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const kws = (args.keywords ?? '').split(',').map(k => k.trim()).filter(k => k.length > 0)
  const sourceRoot = resolve(cwd, args.sourceRoot)
  const results = probe(sourceRoot, {
    cmdHex: args.cmdHex ?? null,
    keywords: kws,
    top: args.top ?? 3,
    archDoc: args.archDoc || DEFAULT_ARCH_DOC,
    cwd,
  })
  const output = JSON.stringify(results, null, args.pretty ? 2 : undefined)
  return { exitCode: 0, output, data: results }
}
