/**
 * Aggregate auto-test logs, historical defect reports, module candidates, and
 * deterministic classification into `def-ctx.json` (schema 2.0).
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/build-def-context
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import { probe } from './find-module-candidates.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Valid test-case priorities (SQT-TP §10). */
export const VALID_TEST_PRIORITIES: ReadonlySet<string> = new Set(['P0', 'P1', 'P2', 'P3'])

/** Valid scope tags (SQT-TP §11.5.1). */
export const VALID_SCOPE_TAGS: ReadonlySet<string> = new Set(['smoke', 'regression', 'full'])

/** Valid defect severities (sqt-strategy §0.21), independent of tc_priority. */
export const VALID_DEFECT_SEVERITIES: ReadonlySet<string> = new Set(['Critical', 'Major', 'Minor', 'Trivial'])

const TC_PRIORITY_TO_SEVERITY: Readonly<Record<string, string>> = { P0: 'Major', P1: 'Major', P2: 'Minor', P3: 'Trivial' }
const SEVERITY_TO_DEF_PRIORITY: Readonly<Record<string, string>> = {
  Critical: 'P1-Immediate',
  Major: 'P2-High',
  Minor: 'P3-Medium',
  Trivial: 'P4-Low',
}

/** Schema version written into def-ctx.json. */
const TBD = 'tbd — 待人工确认'
const VALID_FAILURE_STATUS: ReadonlySet<string> = new Set(['failed', 'errored', 'error'])
const ROOT_CAUSE_VALUES: readonly string[] = ['协议/字段问题', '业务逻辑问题', '测试环境问题', '需求/协议歧义']
const IMPACT_VALUES: readonly string[] = ['none', 'stale', 'review_required']
const RESPONSIBILITY_VALUES: readonly string[] = ['测试用例', '测试脚本', '测试环境', '编码修复', '待确定']

const APP_VER_RE = /#\s*define\s+APP_VER_STR\s+"([^"]+)"/
const APP_VER_HEADER = 'project/source/app_src/config/app_ver_if.h'
const DEF_DIR_RE = /^def-(\d{4})-(\d{4})(?:_|$)/i
const TIMEOUT_RE = /等待上报超时|wait_msg.*timeout|timeout|超时/i
const ASSERTION_RE = /断言|assert.*fail|expected|actual/i
const PARSE_RE = /协议解析|parse.*error|protocol.*fail/i
const CMD_HEX_RE = /cmd_hex[=\s]*"?(0[xX]?[0-9A-Fa-f]+)"?/
const MSG_TYPE_RE = /msg_type[=\s]*"?([A-Za-z_][A-Za-z0-9_]+)"?/

const REPORT_SECTION_ALIASES: Readonly<Record<string, readonly string[]>> = {
  summary: ['§1 缺陷摘要', '缺陷摘要', 'q1'],
  repro: ['§3 复现步骤', '§4 复现步骤', '复现步骤', 'q3', 'q4'],
  initial_location: ['§5 初步定位', '§9 初步定位', '初步定位', '修复建议', 'q5', 'q9'],
  trace_feedback: ['追溯与反馈字段', 'trace feedback', '反馈字段'],
}

/**
 * Test-case priority ordering weight (P0 highest).
 * @param value - priority value such as `P0`.
 * @returns the ordering weight, or 0 for unknown values.
 */
export function testPriorityRank(value: string): number {
  return ({ P0: 4, P1: 3, P2: 2, P3: 1 } as Record<string, number>)[value] ?? 0
}

/**
 * Defect priority ordering weight (P1-Immediate highest).
 * @param value - defect priority such as `P1-Immediate`.
 * @returns the ordering weight, or 0 for unknown values.
 */
export function defectPriorityRank(value: string): number {
  return ({ 'P1-Immediate': 4, 'P2-High': 3, 'P3-Medium': 2, 'P4-Low': 1 } as Record<string, number>)[value] ?? 0
}

/**
 * Defect severity ordering weight (Critical highest).
 * @param value - severity such as `Critical`.
 * @returns the ordering weight, or 0 for unknown values.
 */
export function defectSeverityRank(value: string): number {
  return ({ Critical: 4, Major: 3, Minor: 2, Trivial: 1 } as Record<string, number>)[value] ?? 0
}

/**
 * Derive defect severity and priority from a test-case priority.
 * @param tcPriority - test-case priority (`P0`..`P3`).
 * @param tags - feature tags; `known-fail` downgrades to Trivial/P4-Low.
 * @returns `[severity, def_priority]`.
 */
export function deriveDefectFields(tcPriority: string, tags?: ReadonlySet<string> | null): [string, string] {
  const tagSet = tags ?? new Set<string>()
  if (tagSet.has('known-fail')) return ['Trivial', 'P4-Low']
  const sev = tcPriority ? (TC_PRIORITY_TO_SEVERITY[tcPriority] ?? 'Minor') : 'Minor'
  return [sev, SEVERITY_TO_DEF_PRIORITY[sev] ?? 'P3-Medium']
}

/**
 * Fallback scope/priority extraction from feature tags.
 * @param tags - feature tags.
 * @param _historyCount - accepted for parity with the Python signature; unused.
 * @returns `[scopeTag, testPriority]`.
 */
export function computeSeverityFromTags(tags: ReadonlySet<string>, _historyCount = 0): [string, string] {
  const scope = tags.has('smoke') ? 'smoke' : (tags.has('regression') ? 'regression' : 'full')
  const prio = tags.has('P0') ? 'P0' : (tags.has('P1') ? 'P1' : (tags.has('P2') ? 'P2' : 'P3'))
  return [scope, prio]
}

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce a value to a record, returning an empty record for non-objects. */
function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/** Coerce a value to an array, returning an empty array for non-arrays. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Coerce a value to an array of record entries. */
function asRecords(value: unknown): JsonRecord[] {
  return asArray(value).filter(isRecord)
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style repr of a string, list, or scalar value. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  const entries: string[] = []
  for (const [key, item] of Object.entries(value)) entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
  return `{${entries.join(', ')}}`
}

/** Python-style stringification of a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  return pyRepr(value)
}

/** Python-style `str(value or fallback)`. */
function pyStrOr(value: unknown, fallback = ''): string {
  return pyTruthy(value) ? pyStr(value) : fallback
}

/** Python-style `int(value)`. */
function pyInt(value: unknown): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`cannot convert float ${value} to integer`)
    return Math.trunc(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    throw new Error(`invalid literal for int() with base 10: ${pyRepr(value)}`)
  }
  throw new TypeError(`int() argument must be a string or a number, not ${pyRepr(value)}`)
}

/** Python-style `float(value)`. */
function pyFloat(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const parsed = Number(trimmed)
    if (trimmed.length > 0 && !Number.isNaN(parsed)) return parsed
    throw new Error(`could not convert string to float: ${pyRepr(value)}`)
  }
  throw new TypeError(`float() argument must be a string or a real number, not ${pyRepr(value)}`)
}

/** Round a number to three decimal places. */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Split text using Python `str.splitlines()` rules. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Python-style exception class name for an unknown thrown value. */
function errorTypeName(error: unknown): string {
  if (error instanceof Error) return error.name
  return typeof error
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

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Read a UTF-8 text file, replacing invalid sequences. */
function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/** Format a date with the strftime tokens used by this module. */
function formatDate(date: Date, pattern: string): string {
  return pattern.replace(/%([YmdHMS])/g, (match: string, token: string) => {
    if (token === 'Y') return String(date.getFullYear()).padStart(4, '0')
    if (token === 'm') return String(date.getMonth() + 1).padStart(2, '0')
    if (token === 'd') return String(date.getDate()).padStart(2, '0')
    if (token === 'H') return String(date.getHours()).padStart(2, '0')
    if (token === 'M') return String(date.getMinutes()).padStart(2, '0')
    if (token === 'S') return String(date.getSeconds()).padStart(2, '0')
    return match
  })
}

/** Current local year as four digits. */
function currentYear(): string {
  return String(new Date().getFullYear()).padStart(4, '0')
}

/** Current local timestamp formatted with Python strftime tokens. */
function nowStr(pattern: string): string {
  return formatDate(new Date(), pattern)
}

/** Format a non-negative or negative integer with Python `:04d` semantics. */
function formatSeq(value: number): string {
  const sign = value < 0 ? '-' : ''
  return `${sign}${String(Math.abs(value)).padStart(4 - sign.length, '0')}`
}

/** Escape a string for literal use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Resolve a CLI path against the project root and workspace root. */
function resolvePath(projectRoot: string, value: string | null | undefined, cwd: string, defaultValue?: string): string {
  const raw = value || defaultValue || ''
  if (isAbsolute(raw)) return resolve(raw)
  const candidate = resolve(projectRoot, raw)
  if (isDir(candidate) || isFile(candidate) || raw.startsWith('project/') || raw.startsWith('project\\')) return candidate
  return resolve(cwd, raw)
}

/** Parse a comma-separated CLI value into a set. */
function parseCsv(value: string | null | undefined): Set<string> {
  if (!value) return new Set()
  return new Set(value.split(',').map(part => part.trim()).filter(part => part.length > 0))
}

/** Return a path relative to the project root using forward slashes. */
function relToProject(path: string, projectRoot: string, cwd: string): string {
  const target = resolve(cwd, path)
  const rel = relative(resolve(projectRoot), target)
  if (rel === '') return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel.replaceAll('\\', '/')
  return path.replaceAll('\\', '/')
}

/** Normalize a path to forward slashes for JSON output. */
function slashPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Read a JSON file, returning null on missing/invalid input. */
function loadJson(path: string): unknown {
  if (!isFile(path)) return null
  try {
    const parsed: unknown = JSON.parse(readText(path))
    return parsed
  } catch (_error) {
    // Missing or malformed JSON is treated as absent.
    return null
  }
}

/** Read JSONL records, skipping blank or malformed lines. */
function loadJsonl(path: string): JsonRecord[] {
  if (!isFile(path)) return []
  let text: string
  try {
    text = readText(path)
  } catch (_error) {
    // Unreadable JSONL contributes no records.
    return []
  }
  const out: JsonRecord[] = []
  for (const rawLine of splitLines(text)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) out.push(parsed)
    } catch (_error) {
      // Malformed JSONL lines are skipped.
      void _error
    }
  }
  return out
}

/** Version metadata extracted from the source tree. */
interface VersionInfo {
  app_ver_str: string | null
  branch: string | null
  commit: string | null
  build_time: unknown
  [key: string]: unknown
}

/**
 * Extract application version, git branch/commit, and build time from the project.
 * @param projectRoot - resolved project root.
 * @returns version metadata with null for unavailable fields.
 */
function extractVersion(projectRoot: string): VersionInfo {
  const info: VersionInfo = { app_ver_str: null, branch: null, commit: null, build_time: null }
  const hdr = join(projectRoot, APP_VER_HEADER)
  if (isFile(hdr)) {
    try {
      for (const line of splitLines(readText(hdr))) {
        const match = APP_VER_RE.exec(line)
        if (match) {
          info.app_ver_str = match[1] ?? null
          break
        }
      }
    } catch (_error) {
      // Unreadable version header leaves app_ver_str unset.
    }
  }

  const gitCommands: ReadonlyArray<readonly ['branch' | 'commit', readonly string[]]> = [
    ['branch', ['rev-parse', '--abbrev-ref', 'HEAD']],
    ['commit', ['rev-parse', '--short=8', 'HEAD']],
  ]
  for (const [key, gitArgs] of gitCommands) {
    const proc = spawnSync('git', [...gitArgs], { cwd: projectRoot, encoding: 'utf8', timeout: 5000 })
    if (proc.status === 0) {
      const value = proc.stdout.trim()
      info[key] = value.length > 0 ? value : null
    }
  }

  for (const metaPath of [
    join(projectRoot, 'project', 'source', 'app_src', '_build', 'build_meta.json'),
    join(projectRoot, 'project', 'source', 'app_src', '_build', 'release', 'build_meta.json'),
  ]) {
    if (!isFile(metaPath)) continue
    try {
      const parsed: unknown = JSON.parse(readText(metaPath))
      const data = asRecord(parsed)
      info.build_time = pyTruthy(data.build_time) ? data.build_time : (data.timestamp ?? null)
      break
    } catch (_error) {
      // Malformed build metadata falls through to the next candidate.
      void _error
    }
  }
  return info
}

/** Path of the concurrent DEF sequence claims file. */
function claimsPath(defectReportsRoot: string): string {
  return join(defectReportsRoot, '.def-seq.claims.json')
}

/** Path of the DEF sequence lock file. */
function lockPath(defectReportsRoot: string): string {
  return join(defectReportsRoot, '.def-seq.lock')
}

/** Read allocated DEF-id claims, returning an empty object on failure. */
function readClaims(defectReportsRoot: string): JsonRecord {
  try {
    const data: unknown = JSON.parse(readText(claimsPath(defectReportsRoot)))
    return isRecord(data) ? data : {}
  } catch (_error) {
    // Missing or malformed claims contribute no reservations.
    return {}
  }
}

/** Walk a directory recursively, returning directory and file paths matching a predicate. */
function walkPaths(root: string, onEntry: (path: string, name: string, isDirectory: boolean) => void): void {
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no entries.
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      let directory = false
      try {
        directory = entry.isDirectory() || (entry.isSymbolicLink() && statSync(full).isDirectory())
      } catch (_error) {
        // Broken links are treated as non-directories.
      }
      onEntry(full, entry.name, directory)
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full)
    }
  }
  walk(root)
}

/**
 * Scan the highest DEF sequence number already on disk or reserved in claims.
 * @param defectReportsRoot - defect-reports root directory.
 * @param year - four-digit year prefix.
 * @returns the next sequence number.
 */
function scanNextDefSeq(defectReportsRoot: string, year: string): number {
  let maxSeq = 0
  if (isDir(defectReportsRoot)) {
    walkPaths(defectReportsRoot, (_path, name, directory) => {
      if (!directory) return
      if (!name.startsWith('def-') && !name.startsWith('DEF-')) return
      const match = DEF_DIR_RE.exec(name)
      if (!match || match[1] !== year) return
      try {
        maxSeq = Math.max(maxSeq, pyInt(match[2] ?? ''))
      } catch (_error) {
        // Non-numeric suffixes are ignored.
      }
    })
  }
  const prefix = `${year}-`
  for (const key of Object.keys(readClaims(defectReportsRoot))) {
    if (!key.startsWith(prefix)) continue
    try {
      maxSeq = Math.max(maxSeq, pyInt(key.slice(prefix.length)))
    } catch (_error) {
      // Non-numeric claim suffixes are ignored.
    }
  }
  return maxSeq + 1
}

/** Sleep synchronously for a few milliseconds while waiting for the lock. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Atomically reserve a contiguous DEF-id range in the claims file.
 * @param defectReportsRoot - defect-reports root directory.
 * @param year - four-digit year prefix.
 * @param count - number of ids to reserve.
 * @param runId - run id recorded against each claim.
 * @returns the first reserved sequence number.
 */
function allocateDefSeq(defectReportsRoot: string, year: string, count: number, runId: string): number {
  mkdirSync(defectReportsRoot, { recursive: true })
  const lockFile = lockPath(defectReportsRoot)
  writeFileSync(lockFile, '', { flag: 'a' })
  const ownerDir = `${lockFile}.d`
  let locked = false
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      mkdirSync(ownerDir)
      locked = true
      break
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined
      if (code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(ownerDir).mtimeMs > 30_000) {
          rmSync(ownerDir, { recursive: true, force: true })
          continue
        }
      } catch (_error) {
        // A concurrently removed lock is retried immediately.
      }
      sleepSync(10)
    }
  }
  if (!locked) throw new Error('timed out acquiring def-seq lock')
  try {
    const claims = readClaims(defectReportsRoot)
    const nextSeq = scanNextDefSeq(defectReportsRoot, year)
    for (let i = 0; i < count; i += 1) claims[`${year}-${formatSeq(nextSeq + i)}`] = runId
    writeFileSync(claimsPath(defectReportsRoot), JSON.stringify(claims), 'utf8')
    return nextSeq
  } finally {
    rmSync(ownerDir, { recursive: true, force: true })
  }
}

/** One historical report hit for a test case. */
interface HistoryEntry {
  run_id: string
  report_path: string
  def_id: string | null
  status: string
  [key: string]: unknown
}

/**
 * Scan historical defect reports for a test-case row.
 * @param defectReportsRoot - defect-reports root directory.
 * @param tcId - test case id to search for.
 * @returns history entries sorted by run id descending.
 */
function scanHistory(defectReportsRoot: string, tcId: string): HistoryEntry[] {
  if (!isDir(defectReportsRoot) || !tcId) return []
  const pattern = new RegExp(`\\|\\s*测试用例\\s*\\|\\s*${escapeRegExp(tcId)}\\s*\\|`)
  const reportPaths: string[] = []
  walkPaths(defectReportsRoot, (path, name, directory) => {
    if (directory) return
    if (name !== 'report.md') return
    reportPaths.push(path)
  })
  reportPaths.sort()

  const results: HistoryEntry[] = []
  for (const reportPath of reportPaths) {
    let text: string
    try {
      text = readText(reportPath)
    } catch (_error) {
      // Unreadable report files are skipped.
      continue
    }
    if (!pattern.test(text)) continue
    const reportDir = dirname(reportPath)
    const runDir = dirname(reportDir)
    const runDirName = runDir.length > 0 ? basename(runDir) : 'unknown'
    let runIdHint = runDirName
    if (runDirName.includes('_')) {
      const tsPart = runDirName.split('_')[1] ?? ''
      if (tsPart.length >= 14 && /^\d{8}$/.test(tsPart.slice(0, 8))) {
        runIdHint = `${tsPart.slice(0, 4)}-${tsPart.slice(4, 6)}-${tsPart.slice(6, 8)}_${tsPart.slice(9, 11)}${tsPart.slice(11, 13)}${tsPart.slice(13, 15)}`
      }
    }
    const reportDirName = basename(reportDir)
    results.push({
      run_id: runIdHint,
      report_path: slashPath(reportPath),
      def_id: reportDirName.toLowerCase().startsWith('def-') ? reportDirName.split('_')[0]?.toLowerCase() ?? null : null,
      status: 'FAIL',
    })
  }
  results.sort((a, b) => (a.run_id < b.run_id ? 1 : (a.run_id > b.run_id ? -1 : 0)))
  return results
}

const OUTLINE_SUFFIX_RE = /\s*--\s*@\d+(?:\.\d+)*\s*$/

/**
 * Strip behave Scenario Outline ` -- @N.M` suffixes from a case title.
 * @param title - raw case title.
 * @returns the cleaned title.
 */
function cleanCaseTitle(title: unknown): string {
  const raw = title === null || title === undefined ? '' : pyStr(title)
  return raw.replace(OUTLINE_SUFFIX_RE, '').trim()
}

/**
 * Derive a stable error signature from a case error and its assertions.
 * @param testCase - run.json case record.
 * @param assertions - parsed assertions list.
 * @returns the error signature string.
 */
function extractErrorSignature(testCase: JsonRecord, assertions: readonly JsonRecord[]): string {
  const error = pyStrOr(testCase.error, '').trim()
  let failingStep: string | null = null
  let failingPrevStep: string | null = null
  let prev: JsonRecord | null = null
  for (const st of assertions) {
    if (st.status === 20 || st.status === 21) {
      const name = st.name
      failingStep = name === undefined || name === null ? '' : pyStr(name)
      failingPrevStep = prev === null ? '' : pyStrOr(prev.name, '')
      break
    }
    prev = st
  }

  if (TIMEOUT_RE.test(error) || (failingStep !== null && failingStep.length > 0 && failingStep.includes('等待上报'))) {
    let match = MSG_TYPE_RE.exec(failingPrevStep ?? '')
    if (match) return `TIMEOUT_NO_MSG/${match[1] ?? ''}`
    match = MSG_TYPE_RE.exec(error)
    if (match) return `TIMEOUT_NO_MSG/${match[1] ?? ''}`
    return 'TIMEOUT_NO_MSG/UNKNOWN'
  }

  if (PARSE_RE.test(error) || (failingStep !== null && failingStep.length > 0 && failingStep.includes('协议解析'))) {
    const match = MSG_TYPE_RE.exec(failingStep ?? '')
    if (match) return `PROTOCOL_PARSE_ERR/${match[1] ?? ''}`
    return 'PROTOCOL_PARSE_ERR/UNKNOWN'
  }

  if (ASSERTION_RE.test(error) || (failingStep !== null && failingStep.length > 0 && `${failingStep}${failingPrevStep ?? ''}`.includes('断言'))) {
    const step = failingStep !== null && failingStep.length > 0 ? failingStep.slice(0, 30) : 'UNKNOWN'
    return `ASSERTION_FAIL/${step.replaceAll(' ', '_')}`
  }

  if (error.includes('Exception') || error.includes('Error')) {
    const match = /([A-Z][A-Za-z]+(?:Exception|Error))/.exec(error)
    if (match) return `RUNTIME_ERROR/${match[1] ?? ''}`
  }
  return 'UNKNOWN'
}

/** Convert a value to a string array for Python-style joins. */
function asStringArray(value: unknown): string[] {
  return asArray(value).map(item => pyStr(item))
}

/**
 * Classify a failure into a coarse family key used for summary-only clustering.
 * @param failure - failure record.
 * @returns the failure family key.
 */
function failureFamilyKey(failure: JsonRecord): string {
  const text = evidenceText(failure).toLowerCase()
  const signature = pyStrOr(failure.error_signature, '')
  if (hasDeviceInfoDisconnectInconsistent(failure)
    || ['设备未连接', 'not connected', 'http 400', '强制断开'].some(term => text.includes(term))) {
    return 'test_env_device_link'
  }
  if (hasParamQueryNoReply(failure)
    || ['domain_name', 'port', 'n_set_getinfo', 'param_query', 'set_getinfo', '参数查询'].some(term => text.includes(term))) {
    return 'uncertain_param_query_timeout'
  }
  if (text.includes('bms')) return 'uncertain_bms_timeout'
  if (signature.includes('TIMEOUT_NO_MSG')
    || ['timeout', 'no valid', '等待设备上报', 'timeout_no_msg'].some(term => text.includes(term))) {
    return 'uncertain_downlink_timeout'
  }
  if (hasLogExtractOnlyFailure(failure)) return 'test_script_log_extract'
  if (hasPayloadAssertionFailure(failure)) return 'payload_field_assertion'
  const prefix = signature.split('/')[0] ?? ''
  return `${prefix || 'UNKNOWN'}::${pyStrOr(failure.scenario_file, '')}`
}

/** One summary-only failure cluster. */
interface ClusterRecord {
  cluster_id: string
  tc_ids: unknown[]
  common_signature_prefix: string
  classification_family: string
  scenario_file: string
  involved_msg_types: string[]
  umbrella_def_id_suggestion: null
  child_def_ids: unknown[]
  member_count: number
  same_rule_family_reason: string
  summary_only: boolean
  [key: string]: unknown
}

/**
 * Group failures by family for summary-only clusters and assign DEF ids.
 * @param failures - mutable failure records.
 * @param nextDefSeq - first DEF sequence number.
 * @returns clusters and a tc-keyed def-id map.
 */
function clusterFailures(failures: JsonRecord[], nextDefSeq: number): { clusters: ClusterRecord[]; defIdMap: Record<string, string> } {
  const year = currentYear()
  const groups = new Map<string, JsonRecord[]>()
  for (const failure of failures) {
    const key = failureFamilyKey(failure)
    const members = groups.get(key)
    if (members === undefined) groups.set(key, [failure])
    else members.push(failure)
  }

  const clusters: ClusterRecord[] = []
  const defIdMap: Record<string, string> = {}
  let nextSeq = nextDefSeq
  let clusterIdx = 0

  for (const [idx, failure] of failures.entries()) {
    const defId = `def-${year}-${formatSeq(nextSeq)}`
    failure.def_id = defId
    defIdMap[`${pyStrOr(failure.tc_id, '')}::${pyStrOr(failure.tc_dir_name, '')}::${idx}`] = defId
    nextSeq += 1
  }

  for (const [familyKey, members] of groups) {
    if (members.length < 2) {
      for (const member of members) member.cluster_id = null
      continue
    }
    clusterIdx += 1
    const clusterId = `CL-${clusterIdx}`
    const childIds: unknown[] = []
    for (const member of members) {
      childIds.push(member.def_id)
      member.cluster_id = clusterId
    }
    const msgTypes = new Set<string>()
    for (const member of members) {
      const sig = pyStr(member.error_signature)
      if (sig.includes('/')) msgTypes.add(sig.slice(sig.indexOf('/') + 1))
    }
    const scenarioFiles = [...new Set(members
      .map(member => member.scenario_file)
      .filter(pyTruthy)
      .map(item => pyStr(item)))].sort()
    clusters.push({
      cluster_id: clusterId,
      tc_ids: members.map(member => member.tc_id ?? null),
      common_signature_prefix: familyKey,
      classification_family: familyKey,
      scenario_file: scenarioFiles.join(','),
      involved_msg_types: [...msgTypes].sort(),
      umbrella_def_id_suggestion: null,
      child_def_ids: childIds,
      member_count: members.length,
      same_rule_family_reason: '按执行边界、payload 状态和责任分类证据族合并；不生成伞 DEF',
      summary_only: true,
    })
  }
  return { clusters, defIdMap }
}

/** Console slice result. */
interface ConsoleSlice {
  available: boolean
  path: string
  slice: string
  reason: string
  [key: string]: unknown
}

/**
 * Slice the console log window around a test-case marker.
 * @param consoleLog - resolved console.log path.
 * @param tcId - test case id.
 * @param maxLines - maximum slice lines.
 * @returns the console slice and availability metadata.
 */
function sliceConsole(consoleLog: string, tcId: string, maxLines = 30): ConsoleSlice {
  const pathText = slashPath(consoleLog)
  if (!isFile(consoleLog)) return { available: false, path: pathText, slice: '', reason: 'console.log 不存在' }
  let lines: string[]
  try {
    lines = splitLines(readText(consoleLog))
  } catch (_error) {
    return { available: false, path: pathText, slice: '', reason: 'console.log 读取失败' }
  }
  let startIdx = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.includes(tcId) && line.includes('@TC-')) {
      startIdx = i
      break
    }
  }
  if (startIdx < 0) {
    for (let i = 0; i < lines.length; i += 1) {
      if ((lines[i] ?? '').includes(tcId)) {
        startIdx = Math.max(0, i - 2)
        break
      }
    }
  }
  if (startIdx < 0) {
    return { available: false, path: pathText, slice: '', reason: `未找到 ${tcId} 对应控制台片段` }
  }
  let endIdx = lines.length
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const line = lines[j] ?? ''
    if (line.includes('@TC-') || line.startsWith('='.repeat(10))) {
      endIdx = j
      break
    }
  }
  endIdx = Math.min(endIdx, startIdx + maxLines)
  return {
    available: true,
    path: pathText,
    slice: lines.slice(startIdx, endIdx).join('\n'),
    reason: 'matched_tc_window',
  }
}

/** Text-file slice result. */
interface TextSlice {
  available: boolean
  path: string
  slice: string | null
  error_lines: string[]
  reason?: string
  total_lines?: number
  [key: string]: unknown
}

/**
 * Slice a text log file and collect error-looking lines.
 * @param path - resolved file path.
 * @param maxLines - maximum slice lines.
 * @returns slice metadata.
 */
function sliceTextFile(path: string, maxLines = 80): TextSlice {
  const pathText = slashPath(path)
  if (!isFile(path)) {
    return { available: false, path: pathText, slice: null, error_lines: [], reason: `${basename(path)} 不存在` }
  }
  let lines: string[]
  try {
    lines = splitLines(readText(path))
  } catch (_error) {
    return { available: false, path: pathText, slice: null, error_lines: [], reason: `${basename(path)} 读取失败` }
  }
  const errorLines = lines.filter(line => /fail|error|timeout|异常|失败|超时|断言/i.test(line))
  return {
    available: true,
    path: pathText,
    slice: lines.slice(0, maxLines).join('\n'),
    error_lines: errorLines.slice(0, 20),
    total_lines: lines.length,
  }
}

/** Return the report section key matching a markdown heading line. */
function sectionKey(title: string): string | null {
  const titleL = title.toLowerCase()
  for (const [key, aliases] of Object.entries(REPORT_SECTION_ALIASES)) {
    if (aliases.some(alias => titleL.includes(alias.toLowerCase()))) return key
  }
  return null
}

/** Extract the known report sections from report markdown. */
function extractReportSections(text: string): Record<string, string> {
  const sections: Record<string, string> = {}
  for (const key of Object.keys(REPORT_SECTION_ALIASES)) sections[key] = ''
  let current: string | null = null
  let buf: string[] = []
  for (const line of splitLines(text)) {
    if (line.startsWith('##')) {
      if (current !== null && buf.length > 0) sections[current] = buf.join('\n').trim()
      current = sectionKey(line)
      buf = []
      continue
    }
    if (current !== null) buf.push(line)
  }
  if (current !== null && buf.length > 0) sections[current] = buf.join('\n').trim()
  return sections
}

/** Whether any term appears in the lowercased text. */
function hintAny(textL: string, terms: readonly string[]): boolean {
  return terms.some(term => textL.includes(term.toLowerCase()))
}

/** Derive classification hints from report text. */
function reportClassificationHints(text: string): Record<string, boolean> {
  const textL = text.toLowerCase()
  return {
    mentions_app_code: hintAny(textL, [
      'app_code', 'app_src', '应用侧', 'app 侧', '代码', '命令分发', '业务响应触发',
      'mqtt 上报', '上报组包', '未触发上报', '设备未上报', '未产生输出',
      'n_set_getinfo 上报', '参数响应上行', '目标 msg_type 上报',
    ]),
    mentions_test_env: hintAny(textL, [
      'test_env', 'http 400', 'http 500', '设备未连接', '设备离线', 'offline',
      '平台状态不一致', '下行未发出', '连接态异常',
    ]),
    mentions_test_script: hintAny(textL, [
      'test_script', '正则', 'regex', 'parser', '等待窗口', '脚本断言', '提取失败',
    ]),
    mentions_test_case: hintAny(textL, [
      'test_case', '需求不明确', '期望与需求不一致', '验收标准不清', 'tc 期望', '前置条件错误',
    ]),
    mentions_device_online: hintAny(textL, ['设备在线', 'device_info', 'online', '前置条件']),
    mentions_downlink_sent: hintAny(textL, [
      'downlink_sent', 'downlink_result', '下行已发送', '下行已发出', '平台已下发',
      'mcp 已下发', 'param_query', 'n_set_get 已下发', '发送下行指令',
    ]),
    mentions_no_target_upload: hintAny(textL, [
      '未收到目标上报', '等待设备上报', 'timeout', '超时', 'no valid', 'reply_msg_type',
      'reply_raw_hex', 'logs=[]', 'n_set_getinfo', '目标响应', '目标日志为空',
    ]),
  }
}

/** Report sections loaded from an existing DEF report. */
interface DefReportSections {
  available: boolean
  path: string
  reason?: string
  summary?: string
  repro?: string
  initial_location?: string
  fix_suggestion?: string
  trace_feedback?: string
  classification_hints?: Record<string, boolean>
  [key: string]: unknown
}

/**
 * Load and slice sections from an existing DEF report.
 * @param reportPath - report.md path.
 * @param projectRoot - project root used to relativize the path.
 * @param cwd - workspace root.
 * @returns loaded section metadata.
 */
function loadDefReportSections(reportPath: string, projectRoot: string | null, cwd: string): DefReportSections {
  if (!isFile(reportPath)) return { available: false, path: slashPath(reportPath), reason: 'report.md 不存在' }
  let text: string
  try {
    text = readText(reportPath)
  } catch (_error) {
    return { available: false, path: slashPath(reportPath), reason: 'report.md 读取失败' }
  }
  const sections = extractReportSections(text)
  const relevant = Object.values(sections).join('\n') || text
  return {
    available: true,
    path: projectRoot ? relToProject(reportPath, projectRoot, cwd) : slashPath(reportPath),
    summary: sections.summary ?? '',
    repro: sections.repro ?? '',
    initial_location: sections.initial_location ?? '',
    fix_suggestion: sections.initial_location ?? '',
    trace_feedback: sections.trace_feedback ?? '',
    classification_hints: reportClassificationHints(relevant),
  }
}

/**
 * Find an existing DEF report for a failure.
 * @param failure - failure record.
 * @param defectReportsRoot - resolved defect-reports root.
 * @returns the matching report path, or null.
 */
function findDefReportPath(failure: JsonRecord, defectReportsRoot: string): string | null {
  const did = pyStrOr(failure.def_id, '').trim()
  if (did) {
    const candidates = new Set([did, did.toLowerCase(), did.toUpperCase()])
    const matches: string[] = []
    walkPaths(defectReportsRoot, (path, name, directory) => {
      if (directory) return
      if (name !== 'report.md') return
      const parentName = basename(dirname(path))
      for (const candidate of candidates) {
        if (parentName.startsWith(`${candidate}_`)) {
          matches.push(path)
          break
        }
      }
    })
    const sorted = [...new Set(matches)].sort()
    if (sorted.length > 0) return sorted[0] ?? null
  }
  const tc = pyStrOr(failure.tc_id, '').trim()
  if (tc) {
    const reportPaths: string[] = []
    walkPaths(defectReportsRoot, (path, name, directory) => {
      if (directory || name !== 'report.md') return
      const parentName = basename(dirname(path))
      if (parentName.startsWith('def-') || parentName.startsWith('DEF-')) reportPaths.push(path)
    })
    const sorted = [...new Set(reportPaths)].sort()
    for (const path of sorted) {
      try {
        if (readText(path).includes(tc)) return path
      } catch (_error) {
        // Unreadable reports are skipped.
        continue
      }
    }
  }
  return null
}

/**
 * Attach matching DEF report sections to a failure and its evidence.
 * @param failure - mutable failure record.
 * @param defectReportsRoot - resolved defect-reports root.
 * @param projectRoot - resolved project root.
 * @param cwd - workspace root.
 */
function attachDefReportSections(failure: JsonRecord, defectReportsRoot: string, projectRoot: string, cwd: string): void {
  const reportPath = findDefReportPath(failure, defectReportsRoot)
  const report: DefReportSections = reportPath
    ? loadDefReportSections(reportPath, projectRoot, cwd)
    : { available: false, path: 'missing_report_path', reason: '未找到匹配 def report.md' }
  failure.def_report = report
  if (!isRecord(failure.evidence)) failure.evidence = {}
  const evidence = failure.evidence as JsonRecord
  evidence.def_report_sections = report
}

/** Per-run or per-case device ASR slice metadata. */
interface AsrSlice {
  available?: boolean
  path?: string
  paths?: string[]
  slice?: string | null
  reason?: string
  slice_strategy?: string
  total_lines?: number
  size_bytes?: number
  started?: unknown
  finished?: unknown
  scope?: string
  tc_slice_status?: AsrSlice
  [key: string]: unknown
}

/**
 * Slice a device ASR log from its head.
 * @param asrLog - device_asr.log path.
 * @param started - run start timestamp.
 * @param finished - run finish timestamp.
 * @param maxLines - maximum slice lines.
 * @returns ASR slice metadata.
 */
function sliceDeviceAsr(asrLog: string, started: unknown, finished: unknown, maxLines = 30): AsrSlice {
  const pathText = slashPath(asrLog)
  if (!isFile(asrLog)) {
    return { available: false, slice: null, reason: 'device_asr.log 不存在', slice_strategy: 'unavailable', path: pathText }
  }
  let size: number
  try {
    size = statSync(asrLog).size
  } catch (_error) {
    return { available: false, slice: null, reason: 'device_asr.log 不可读', slice_strategy: 'unavailable', path: pathText }
  }
  if (size === 0) {
    return {
      available: false,
      slice: null,
      reason: 'device_asr.log 为空（ASR listener 可能未启动）',
      slice_strategy: 'unavailable',
      size_bytes: 0,
      path: pathText,
    }
  }
  let lines: string[]
  try {
    lines = splitLines(readText(asrLog))
  } catch (_error) {
    return { available: false, slice: null, reason: 'device_asr.log 读取失败', slice_strategy: 'unavailable', path: pathText }
  }
  return {
    available: true,
    path: pathText,
    slice: lines.slice(0, maxLines).join('\n'),
    slice_strategy: 'fallback_head',
    reason: 'case started/finished 时间窗暂不可精确匹配，使用文件头部切片',
    total_lines: lines.length,
    size_bytes: size,
    started,
    finished,
  }
}

/**
 * Slice a per-TC ASR log, falling back to the run-level ASR slice.
 * @param logsDir - resolved logs directory.
 * @param tcDirName - TC log directory name.
 * @param runAsr - run-level ASR slice.
 * @param started - run start timestamp.
 * @param finished - run finish timestamp.
 * @param maxLines - maximum slice lines.
 * @returns the chosen ASR slice with its scope.
 */
function sliceFailureDeviceAsr(
  logsDir: string,
  tcDirName: string,
  runAsr: AsrSlice,
  started: unknown,
  finished: unknown,
  maxLines = 30,
): AsrSlice {
  const tcAsr = join(logsDir, tcDirName || '', 'device_asr.log')
  const sliced = sliceDeviceAsr(tcAsr, started, finished, maxLines)
  if (sliced.available) {
    sliced.scope = 'tc'
    return sliced
  }
  if (runAsr.available) {
    const fallback: AsrSlice = { ...runAsr }
    fallback.scope = 'run'
    fallback.tc_slice_status = sliced
    return fallback
  }
  sliced.scope = 'tc'
  return sliced
}

/**
 * Aggregate failed-TC ASR logs when no run-level ASR log is available.
 * @param logsDir - resolved logs directory.
 * @param failures - failure records.
 * @param runAsr - run-level ASR slice.
 * @param maxLines - maximum aggregated slice lines.
 * @returns the aggregate ASR status.
 */
function aggregateAsrStatusFromFailures(logsDir: string, failures: readonly JsonRecord[], runAsr: AsrSlice, maxLines = 15): AsrSlice {
  if (runAsr.available) {
    const status: AsrSlice = { ...runAsr }
    status.scope = 'run'
    return status
  }
  const collected: string[] = []
  const paths: string[] = []
  let sizeBytes = 0
  let totalLines = 0
  for (const failure of failures) {
    const tcDirName = pyStrOr(failure.tc_dir_name, '')
    const tcAsr = join(logsDir, tcDirName, 'device_asr.log')
    if (!isFile(tcAsr)) continue
    let lines: string[]
    let stat
    try {
      lines = splitLines(readText(tcAsr))
      stat = statSync(tcAsr)
    } catch (_error) {
      // Unreadable TC ASR logs are skipped.
      continue
    }
    if (lines.length === 0 && stat.size === 0) continue
    paths.push(slashPath(tcAsr))
    sizeBytes += stat.size
    totalLines += lines.length
    if (collected.length < maxLines) {
      collected.push(...lines.slice(0, maxLines - collected.length))
    }
  }
  if (paths.length > 0) {
    return {
      available: true,
      scope: 'tc_aggregate',
      path: paths[0] ?? '',
      paths,
      slice: collected.join('\n'),
      slice_strategy: 'failed_tc_device_asr_head',
      reason: 'run 级 device_asr.log 不存在，已聚合 failed TC 子目录 device_asr.log',
      total_lines: totalLines,
      size_bytes: sizeBytes,
    }
  }
  const status: AsrSlice = { ...runAsr }
  if (!Object.hasOwn(status, 'scope')) status.scope = 'unavailable'
  return status
}

/** One Gherkin scenario step. */
interface ScenarioStep {
  line: number
  keyword: string
  name: string
  [key: string]: unknown
}

/** Scenario extraction result. */
interface ScenarioInfo {
  scenario_file: string
  scenario_line: number
  scenario_name: string
  scenario_steps: ScenarioStep[]
  tags: string[]
  [key: string]: unknown
}

const STEP_RE = /^\s*(Given|When|Then|And|But)\s+(.+?)\s*$/
const SCENARIO_RE = /^\s*Scenario(?: Outline)?:\s*(.+?)\s*$/

/** List immediate files in a directory matching a predicate, sorted. */
function immediateFiles(dir: string, predicate: (name: string) => boolean): string[] {
  if (!isDir(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directories contribute no files.
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    if (!predicate(entry.name)) continue
    const full = join(dir, entry.name)
    if (isFile(full)) files.push(full)
  }
  files.sort()
  return files
}

/** List files recursively matching a predicate, sorted. */
function recursiveFiles(dir: string, predicate: (name: string) => boolean): string[] {
  const files: string[] = []
  walkPaths(dir, (path, name, directory) => {
    if (!directory && predicate(name) && isFile(path)) files.push(path)
  })
  files.sort()
  return files
}

/** Extract a scenario's name, steps, and end line from feature lines. */
function extractScenarioSteps(
  lines: readonly string[],
  scenarioIdx: number,
): { scenarioName: string; steps: ScenarioStep[]; endLine: number } {
  let scenarioName = ''
  const steps: ScenarioStep[] = []
  const header = scenarioIdx >= 0 && scenarioIdx < lines.length ? SCENARIO_RE.exec(lines[scenarioIdx] ?? '') : null
  if (header) scenarioName = (header[1] ?? '').trim()
  let endLine = lines.length
  for (let k = scenarioIdx + 1; k < lines.length; k += 1) {
    const line = lines[k] ?? ''
    const stripped = line.trim()
    if (k > scenarioIdx + 1 && (stripped.startsWith('@') || SCENARIO_RE.test(line))) {
      endLine = k
      break
    }
    const stepMatch = STEP_RE.exec(line)
    if (stepMatch) {
      steps.push({ line: k + 1, keyword: stepMatch[1] ?? '', name: (stepMatch[2] ?? '').trim() })
    }
  }
  return { scenarioName, steps, endLine }
}

/**
 * Find the feature scenario associated with a test case.
 * @param logsDir - resolved logs directory.
 * @param projectTestsDir - project tests directory.
 * @param tcId - test case id.
 * @param tcDirName - TC log directory name.
 * @param title - cleaned case title.
 * @param cwd - workspace root.
 * @returns the matching scenario metadata, or an empty result.
 */
function findScenarioInFeatures(
  logsDir: string,
  projectTestsDir: string,
  tcId: string,
  tcDirName = '',
  title = '',
  cwd = '',
): ScenarioInfo {
  const result: ScenarioInfo = { scenario_file: '', scenario_line: 0, scenario_name: '', scenario_steps: [], tags: [] }
  const candidates: string[] = []
  candidates.push(...immediateFiles(logsDir, name => name.endsWith('.feature')))
  if (projectTestsDir) {
    candidates.push(...recursiveFiles(join(projectTestsDir, 'auto_test', 'features'), name => name.endsWith('.feature')))
  }
  candidates.push(...recursiveFiles(resolve(logsDir, '..', '..', 'features'), name => name.endsWith('.feature')))
  const targetTag = `@${tcId}`
  const titleNorm = (title || '').replace(/\s+/g, '')
  const dirNorm = (tcDirName || '').replace(/\s+/g, '')
  const seen = new Set<string>()
  let fallback: ScenarioInfo | null = null
  for (const fp of candidates) {
    if (seen.has(fp) || !isFile(fp)) continue
    seen.add(fp)
    let lines: string[]
    try {
      lines = splitLines(readText(fp))
    } catch (_error) {
      // Unreadable feature files are skipped.
      continue
    }
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (!line.includes(targetTag)) continue
      const tags = [...line.matchAll(/@(\S+)/g)].map(match => match[1] ?? '')
      let scenIdx = -1
      for (let j = i; j < Math.min(i + 8, lines.length); j += 1) {
        if (SCENARIO_RE.test(lines[j] ?? '')) {
          scenIdx = j
          break
        }
      }
      if (scenIdx < 0) continue
      const extracted = extractScenarioSteps(lines, scenIdx)
      const current: ScenarioInfo = {
        scenario_file: isAbsolute(fp) ? relToProject(fp, cwd, cwd) : slashPath(fp),
        scenario_line: scenIdx + 1,
        scenario_name: extracted.scenarioName,
        scenario_steps: extracted.steps,
        tags,
      }
      const scenNorm = extracted.scenarioName.replace(/\s+/g, '')
      if (titleNorm && scenNorm.includes(titleNorm)) return current
      if (dirNorm && scenNorm && dirNorm.includes(scenNorm)) return current
      if (fallback === null) fallback = current
    }
  }
  return fallback ?? result
}

/**
 * Extract probe keywords and a command literal from API calls, assertions, and the title.
 * @param apiCalls - per-TC API call records.
 * @param assertions - parsed assertions list.
 * @param title - cleaned case title.
 * @returns `[cmdHex, keywords]`.
 */
function extractProbeKeywords(
  apiCalls: readonly JsonRecord[],
  assertions: readonly JsonRecord[],
  title: string,
): [string | null, string[]] {
  let cmdHex: string | null = null
  const keywords: string[] = []

  const addKw = (value: unknown): void => {
    if (value === null || value === undefined) return
    let normalized = value
    if (Array.isArray(value) || isRecord(value)) normalized = JSON.stringify(value)
    const text = pyStr(normalized).trim()
    if (text.length > 0 && !keywords.includes(text)) keywords.push(text)
  }

  const addDomainKeywords = (text: string): void => {
    const low = text.toLowerCase()
    if (['tl_mqtt', 'mqtt', 'func-tsp', 'tsp', 'mqtt_config'].some(item => low.includes(item))) {
      for (const kw of ['TSP', 'MQTT', 'tsp_mqtt']) addKw(kw)
    }
    if (['keepalive', 'heart', 'ping', 'mqtt_config', '心跳', '保活'].some(item => low.includes(item))) {
      for (const kw of ['keepalive', 'heartbeat', 'MQTT']) addKw(kw)
    }
    if (['disconnect', 'reconnect', '断开', '重连'].some(item => low.includes(item))) {
      for (const kw of ['disconnect', 'reconnect', 'MQTT']) addKw(kw)
    }
    if (['param_set', 'set_getinfo', 'domain', 'server', 'port', '域名', '端口', '参数', '回读'].some(item => low.includes(item))) {
      for (const kw of ['SET_GETINFO', 'param_set', 'domain', 'server_addr', 'MQTT']) addKw(kw)
    }
  }

  addKw(title)
  addDomainKeywords(title)
  for (const call of apiCalls) {
    const path = pyStrOr(call.path, '')
    const service = pyStrOr(call.service, '')
    const req = asRecord(call.req)
    const resp = asRecord(call.resp)
    addKw(service)
    addKw(path)
    addDomainKeywords(`${service} ${path} ${pyStr(req)} ${pyStr(resp)}`)
    if (!cmdHex && typeof req.cmd_hex === 'string') {
      const ch = req.cmd_hex
      cmdHex = ch.toLowerCase().startsWith('0x') ? ch : `0x${ch}`
    }
    if (typeof req.msg_type === 'string') addKw(req.msg_type)
    if (typeof req.expected_msg_type === 'string') addKw(req.expected_msg_type)
    for (const [key, value] of Object.entries(req)) {
      addKw(key)
      if (typeof value === 'string') addKw(value)
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (isRecord(item)) {
            addKw(item.name)
            addKw(item.value)
          }
        }
      }
    }
  }
  for (const st of assertions) {
    const name = pyStrOr(st.name, '')
    addKw(name)
    addDomainKeywords(name)
    const err = pyStrOr(st.error, '')
    addDomainKeywords(err)
    if (!cmdHex) {
      const match = CMD_HEX_RE.exec(name)
      if (match) {
        const ch = match[1] ?? ''
        cmdHex = ch.toLowerCase().startsWith('0x') ? ch : `0x${ch}`
      }
    }
    const msgMatch = MSG_TYPE_RE.exec(name)
    if (msgMatch) addKw(msgMatch[1] ?? '')
  }
  return [cmdHex, keywords]
}

const SYS_REQ_HEADING_RE = /^#{3,6}\s+(SYS-[A-Z]+-\d+)\s*(.*)$/
const SYS_REQ_TOKEN_RE = /[A-Za-z0-9_+.-]+|[一-鿿]{2,}/g

/** One SYS-REQ index entry. */
interface SysReqEntry {
  id: unknown
  title: unknown
  artifact: unknown
  text?: unknown
  [key: string]: unknown
}

/**
 * Build a lightweight SYS-REQ index for traceability fallback.
 * @param projectRoot - resolved project root.
 * @param sysReqDoc - explicit SYS-REQ document path.
 * @param cwd - workspace root.
 * @returns parsed SYS-REQ entries.
 */
function loadSysReqIndex(projectRoot: string, sysReqDoc: string | null | undefined, cwd: string): SysReqEntry[] {
  let docs: string[] = []
  if (sysReqDoc) {
    const p = resolvePath(projectRoot, sysReqDoc, cwd)
    if (isFile(p)) docs.push(p)
  }
  if (docs.length === 0) {
    docs = immediateFiles(join(projectRoot, 'project', 'specs', 'sys'), name => name.startsWith('sys-req-') && name.endsWith('.md'))
  }

  const index: SysReqEntry[] = []
  let current: SysReqEntry | null = null
  let body: string[] = []
  for (const doc of docs) {
    let lines: string[]
    try {
      lines = splitLines(readText(doc))
    } catch (_error) {
      // Unreadable SYS-REQ documents are skipped.
      continue
    }
    current = null
    body = []
    for (const line of lines) {
      const match = SYS_REQ_HEADING_RE.exec(line.trim())
      if (match) {
        if (current !== null) {
          current.text = body.join('\n').trim()
          index.push(current)
        }
        if (match[1] === 'SYS-END') {
          current = null
          body = []
          continue
        }
        current = {
          id: match[1] ?? '',
          title: (match[2] ?? '').trim(),
          artifact: relToProject(doc, projectRoot, cwd),
        }
        body = [line]
      } else if (current !== null) {
        body.push(line)
      }
    }
  }
  if (current !== null) {
    current.text = body.join('\n').trim()
    index.push(current)
  }
  return index
}

/** Tokenize text for SYS-REQ matching with domain aliases. */
function tokenizeReqMatchText(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const match of (text || '').matchAll(SYS_REQ_TOKEN_RE)) {
    const token = match[0]
    if (token.trim().length >= 2) tokens.add(token.toLowerCase())
  }
  const aliases = new Set<string>(tokens)
  for (const token of tokens) {
    if (token === '心跳') {
      for (const alias of ['保活', 'keepalive', 'heartbeat', 'pingreq', 'ping', '120']) aliases.add(alias)
    } else if (token === '保活') {
      for (const alias of ['心跳', 'keepalive', 'heartbeat', 'pingreq', 'ping', '120']) aliases.add(alias)
    } else if (['keepalive', 'heartbeat', 'pingreq', 'ping'].includes(token)) {
      for (const alias of ['心跳', '保活', '120']) aliases.add(alias)
    } else if (token === 'mqtt') {
      aliases.add('mqtt')
    }
  }
  return aliases
}

/** One scored SYS-REQ match. */
interface SysReqMatch {
  id: unknown
  title: unknown
  artifact: unknown
  score: number
  matched_terms: string[]
}

/**
 * Match a failure against the SYS-REQ index by title, tags, assertions, and errors.
 * @param failure - failure record.
 * @param sysReqIndex - SYS-REQ index entries.
 * @param limit - maximum matches to return.
 * @returns high-scoring SYS-REQ matches.
 */
function inferSysReqMatches(failure: JsonRecord, sysReqIndex: readonly SysReqEntry[], limit = 3): SysReqMatch[] {
  if (sysReqIndex.length === 0) return []
  const evidence = asRecord(failure.evidence)
  const assertions = asRecords(evidence.assertions)
  const assertionText = assertions.map(st => pyStrOr(st.name, '')).join(' ')
  const probeText = [
    pyStrOr(failure.tc_id, ''),
    pyStrOr(failure.title, ''),
    asStringArray(failure.tags).join(' '),
    asStringArray(failure.extracted_keywords).join(' '),
    pyStrOr(failure.error, ''),
    pyStrOr(evidence.failing_step_name, ''),
    assertionText,
  ].join(' ')
  const probeTokens = tokenizeReqMatchText(probeText)
  if (probeTokens.size === 0) return []

  const scored: SysReqMatch[] = []
  for (const req of sysReqIndex) {
    const reqText = `${pyStrOr(req.id, '')} ${pyStrOr(req.title, '')} ${pyStrOr(req.text, '')}`
    const reqTokens = tokenizeReqMatchText(reqText)
    const overlap = [...probeTokens].filter(token => reqTokens.has(token))
    let score = overlap.length
    const title = pyStrOr(req.title, '')
    const full = reqText.toLowerCase()
    if (probeTokens.has('mqtt') && full.includes('mqtt')) score += 3.0
    if (['心跳', '保活', 'keepalive', 'heartbeat', 'pingreq', 'ping'].some(token => probeTokens.has(token))) {
      if (['心跳', '保活', 'keep-alive', 'keepalive', 'pingreq', 'pingresp'].some(term => full.includes(term))) score += 8.0
    }
    if (probeTokens.has('120') && full.includes('120')) score += 4.0
    if (title && (title.includes('心跳') || title.includes('保活'))) score += 4.0
    if (score <= 0) continue
    scored.push({
      id: req.id ?? null,
      title: req.title ?? null,
      artifact: req.artifact ?? null,
      score: round3(score),
      matched_terms: overlap.sort().slice(0, 20),
    })
  }
  scored.sort((a, b) => b.score - a.score)
  if (scored.length === 0) return []
  const topScore = scored[0]?.score ?? 0.0
  return scored.slice(0, limit).filter(item => item.score >= Math.max(5.0, topScore - 3.0))
}

/** Summarize a JSON value for compact API call records. */
function summarizeData(data: unknown): string {
  if (data === null || data === undefined) return 'null'
  if (typeof data === 'boolean') return pyStr(data)
  if (typeof data === 'number' || typeof data === 'string') {
    const s = pyStr(data)
    return s.slice(0, 80) + (s.length > 80 ? '…' : '')
  }
  if (Array.isArray(data)) return `[list len=${data.length}]`
  if (isRecord(data)) {
    const keys = Object.keys(data).slice(0, 5)
    const suffix = Object.keys(data).length > 5 ? '…' : ''
    return `{${keys.join(', ')}${suffix}}`
  }
  return typeof data
}

/** Return the first failing assertion's name. */
function findFailingStep(assertions: readonly JsonRecord[]): string | null {
  for (const st of assertions) {
    if (st.status === 20 || st.status === 21) {
      const name = st.name
      return name === undefined || name === null ? null : pyStr(name)
    }
  }
  return null
}

/** Scenario execution boundary summary. */
interface ExecutionBoundary {
  failing_step_name: string | null
  first_failed_step_index: number
  failure_phase: string
  executed_step_names: string[]
  pending_scenario_steps: ScenarioStep[]
  scenario_completed: boolean
  [key: string]: unknown
}

/**
 * Derive the execution boundary from assertions and scenario steps.
 * @param assertions - parsed assertions list.
 * @param scenarioSteps - scenario steps.
 * @returns execution boundary metadata.
 */
function scenarioExecutionBoundary(assertions: readonly JsonRecord[], scenarioSteps: readonly ScenarioStep[]): ExecutionBoundary {
  const failingStep = findFailingStep(assertions)
  const executedNames = assertions.filter(st => pyTruthy(st.name)).map(st => pyStr(st.name))
  let pendingSteps: ScenarioStep[] = []
  let failurePhase = 'unknown'
  let firstFailedIndex = -1
  for (let idx = 0; idx < assertions.length; idx += 1) {
    const st = assertions[idx]
    if (st && (st.status === 20 || st.status === 21)) {
      firstFailedIndex = idx
      break
    }
  }
  if (firstFailedIndex >= 0) {
    let keyword = ''
    if (firstFailedIndex < scenarioSteps.length) {
      keyword = pyStrOr(scenarioSteps[firstFailedIndex]?.keyword, '')
      pendingSteps = scenarioSteps.slice(firstFailedIndex + 1)
    }
    const nameL = (failingStep ?? '').toLowerCase()
    if (keyword === 'Given') {
      failurePhase = 'precondition'
    } else if (keyword === 'When' || ['断开', '发送', '设置', '请求', 'disconnect', 'cmd'].some(x => nameL.includes(x))) {
      failurePhase = 'action'
    } else if (keyword === 'Then' || keyword === 'And' || keyword === 'But') {
      failurePhase = 'assertion'
    }
  }
  return {
    failing_step_name: failingStep,
    first_failed_step_index: firstFailedIndex,
    failure_phase: failurePhase,
    executed_step_names: executedNames,
    pending_scenario_steps: pendingSteps,
    scenario_completed: pendingSteps.length === 0 && firstFailedIndex < 0,
  }
}

/** Decode `\uXXXX` escapes in text for response substring matching. */
function decodeUnicodeEscapes(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_match: string, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

/** Build a lowercase response text for one API call, decoding Unicode escapes when present. */
function apiResponseText(call: JsonRecord): string {
  const payload: JsonRecord = {
    message: call.resp_message ?? null,
    data: call.resp_data ?? null,
    success: call.resp_success ?? null,
    summary: call.resp_data_summary ?? null,
  }
  if (pyTruthy(call.resp)) payload.raw = call.resp
  let text = JSON.stringify(payload).toLowerCase()
  if (text.includes('\\u')) {
    try {
      const escaped = text.replaceAll('\\\\u', '\\u')
      text += `\n${decodeUnicodeEscapes(escaped).toLowerCase()}`
    } catch (_error) {
      // Undecodable escapes leave the original text only.
      void _error
    }
  }
  return text
}

/** Evidence record of a failure. */
function evidenceOf(failure: JsonRecord): JsonRecord {
  return asRecord(failure.evidence)
}

/** API call records of a failure. */
function apiCallsOf(failure: JsonRecord): JsonRecord[] {
  return asRecords(evidenceOf(failure).api_calls)
}

/** Whether the failure's device ASR evidence is available. */
function isDeviceAsrAvailable(failure: JsonRecord): boolean {
  return asRecord(evidenceOf(failure).device_asr).available === true
}

/** Whether the failure's protocol check evidence is available. */
function isProtocolCheckAvailable(failure: JsonRecord): boolean {
  const protocol = asRecord(evidenceOf(failure).protocol_check)
  if (protocol.available === true) return true
  if (pyTruthy(protocol.slice) || pyTruthy(protocol.error_lines)) return true
  const reason = pyStrOr(protocol.reason, '').toLowerCase()
  return Boolean(reason && !reason.includes('不存在') && !reason.includes('not found') && !reason.includes('未提供'))
}

/**
 * Whether API evidence proves the downlink/precondition failed.
 * @param failure - failure record.
 * @returns true when the downlink API failed.
 */
function hasFailedDownlinkApi(failure: JsonRecord): boolean {
  for (const call of apiCallsOf(failure)) {
    const path = pyStrOr(call.path, '').toLowerCase()
    const req = asRecord(call.req)
    if (!(path.includes('/cmd') || path.includes('param_query') || pyTruthy(req.cmd_hex) || pyTruthy(req.expected_msg_type))) continue
    const httpStatus = call.http_status
    if (typeof httpStatus === 'number' && httpStatus >= 400) return true
    const data = asRecord(call.resp_data)
    const downlinkResult = asRecord(data.downlink_result)
    if (downlinkResult.success === true || data.downlink_sent === true) continue
    if (downlinkResult.success === false) return true
    const resp = asRecord(call.resp)
    const message = apiResponseText(call)
    if ((call.resp_success === false || resp.success === false) && [
      '设备未连接', 'device not connected', 'device offline', 'not online', 'connect failed',
      'connection refused', 'network unreachable', 'service unavailable', '下行发送失败',
    ].some(term => message.includes(term))) {
      return true
    }
  }
  return false
}

/** Whether a successful device_info call proves platform-side online state. */
function hasSuccessfulDeviceOnline(failure: JsonRecord): boolean {
  for (const call of apiCallsOf(failure)) {
    const path = pyStrOr(call.path, '').toLowerCase()
    if (path.includes('device_info') && call.resp_success === true) return true
  }
  return false
}

/** Whether any API call observed a downlink command. */
function hasDownlinkCommand(failure: JsonRecord): boolean {
  for (const call of apiCallsOf(failure)) {
    const path = pyStrOr(call.path, '').toLowerCase()
    const req = asRecord(call.req)
    if (path.includes('/cmd') && (pyTruthy(req.cmd_hex) || pyTruthy(failure.cmd_hex))) return true
    if (['direct_cmd', 'param_query', 'param_set', 'send_battery_code', 'send_public'].some(endpoint => path.includes(endpoint))) {
      return call.resp_success === true || pyTruthy(req)
    }
  }
  return false
}

/** Whether any API call expects a wait_msg or specific msg_type. */
function hasWaitMsgExpectation(failure: JsonRecord): boolean {
  for (const call of apiCallsOf(failure)) {
    const path = pyStrOr(call.path, '').toLowerCase()
    const req = asRecord(call.req)
    if (path.includes('wait_msg') && pyTruthy(req.msg_type)) return true
    if (pyTruthy(req.expected_msg_type)) return true
  }
  return false
}

/** Whether evidence text looks like a payload field assertion failure. */
function hasPayloadAssertionFailure(failure: JsonRecord): boolean {
  const textL = evidenceText(failure).toLowerCase()
  return /expected|actual|期望|实际|字段|value|range|不在 \[|缺少字段|missing field|正则|regex/.test(textL)
}

/** Whether device_info online state conflicts with disconnect_device not-connected state. */
function hasDeviceInfoDisconnectInconsistent(failure: JsonRecord): boolean {
  const calls = apiCallsOf(failure)
  let sawOnline = false
  let sawDisconnectNotConnected = false
  const assertions = asRecords(evidenceOf(failure).assertions)
  for (const st of assertions) {
    const name = pyStrOr(st.name, '')
    if (name.includes('设备在线') && st.status !== 20 && st.status !== 21) sawOnline = true
  }
  for (const call of calls) {
    const path = pyStrOr(call.path, '').toLowerCase()
    let data = asRecord(call.resp_data)
    if (!pyTruthy(data)) {
      const rawData = asRecord(asRecord(call.resp).data)
      data = rawData
    }
    if (path.includes('device_info') && (call.resp_success === true || asRecord(call.resp).success === true)) {
      sawOnline = true
    }
    if (path.includes('disconnect_device')) {
      const responseText = apiResponseText(call)
      if (responseText.includes('设备未连接') || responseText.includes('not connected') || responseText.includes('not_connect')) {
        sawDisconnectNotConnected = true
      }
    }
  }
  return sawOnline && sawDisconnectNotConnected
}

/** Whether execution stopped before business verification. */
function failureStoppedBeforeBusinessVerification(failure: JsonRecord): boolean {
  const boundary = asRecord(evidenceOf(failure).execution_boundary)
  const pending = asRecords(boundary.pending_scenario_steps)
  const failing = pyStrOr(boundary.failing_step_name, '')
  if (pending.some(step => pyStrOr(step.name, '').includes('等待设备上报') || pyStrOr(step.name, '').includes('发送下行指令'))) {
    return true
  }
  return failing.includes('强制断开') || failing.toLowerCase().includes('disconnect')
}

/**
 * Normalize a TC id across feature-tag and SQT-TC Meta formats.
 * @param tcId - raw test case id.
 * @returns the common TC suffix.
 */
function normalizeTcId(tcId: string): string {
  const match = /(?:SQT-TC-\d{4}-\d{3}-|tlc25-\d{4}-)(.+)$/.exec(tcId)
  if (match) return match[1] ?? tcId
  if (/^TC-[A-Z0-9]+(-[A-Z0-9]+)*-\d+$/.test(tcId)) return tcId
  return tcId
}

/**
 * Write tc_priority, scope, severity, and def_priority fields on a failure.
 * @param failure - mutable failure record.
 * @param tcMetaMap - SQT-TC Meta map keyed by TC id.
 */
function suggestSeverity(failure: JsonRecord, tcMetaMap: Record<string, JsonRecord> | null): void {
  const tcId = pyTruthy(failure.tc_id)
    ? failure.tc_id
    : (pyTruthy(failure.tc_ids) ? asArray(failure.tc_ids)[0] : null)
  const tags = new Set(asStringArray(failure.tags))

  let tp = ''
  let scope = 'regression'
  if (tcMetaMap && pyTruthy(tcId)) {
    const tcIdStr = pyStr(tcId)
    const normalized = normalizeTcId(tcIdStr)
    let meta: JsonRecord | undefined
    if (Object.hasOwn(tcMetaMap, tcIdStr)) {
      meta = tcMetaMap[tcIdStr]
    } else if (normalized !== tcIdStr) {
      for (const [key, val] of Object.entries(tcMetaMap)) {
        if (normalizeTcId(key) === normalized) {
          meta = val
          break
        }
      }
    }
    if (meta && pyTruthy(meta)) {
      tp = meta.priority === undefined ? '' : pyStr(meta.priority)
      scope = meta.scope_tag === undefined ? 'regression' : pyStr(meta.scope_tag)
    }
  }

  if (!VALID_TEST_PRIORITIES.has(tp)) {
    const [scopeFb, prioFb] = computeSeverityFromTags(tags, pyTruthy(failure.history_count) ? pyInt(failure.history_count) : 0)
    tp = prioFb
    if (!VALID_SCOPE_TAGS.has(scope)) scope = scopeFb
  }

  failure.tc_priority = tp
  failure.scope = scope
  const [severity, defPriority] = deriveDefectFields(tp, tags)
  failure.severity = severity
  failure.def_priority = defPriority
}

/**
 * Parse SQT-TC Meta tables and Gherkin scopes into a TC-id map.
 * @param tcDir - SQT-TC directory path.
 * @returns TC metadata keyed by TC id.
 */
function parseSqtTcMeta(tcDir: string | null | undefined): Record<string, JsonRecord> {
  if (!tcDir) return {}
  if (!isDir(tcDir)) return {}
  const metaMap: Record<string, JsonRecord> = {}
  const mdFiles: string[] = []
  for (const sub of ['func', 'if', 'nfr']) {
    mdFiles.push(...immediateFiles(join(tcDir, sub), name => name.endsWith('.md')))
  }
  for (const mdFile of mdFiles) {
    let lines: string[]
    try {
      lines = splitLines(readText(mdFile))
    } catch (_error) {
      // Unreadable TC documents are skipped.
      continue
    }
    const entries = parseMetaTables(lines)
    attachGherkinScopes(lines, entries)
    for (const [tcId, entry] of Object.entries(entries)) {
      if (tcId && tcId.includes('TC-')) {
        entry.scope_tag = inferScopeTag(entry)
        entry._source = mdFile
        metaMap[tcId] = entry
      }
    }
  }
  return metaMap
}

const META_FIELD_MAP: Readonly<Record<string, string>> = {
  用例ID: 'tc_id',
  标题: 'title',
  需求追溯: 'tr_id',
  '关联 TC-FUNC': 'related_tc',
  优先级: 'priority',
  测试方法: 'test_method',
  测试层级: 'test_level',
  'Step 依赖': 'step_dep',
  测试意图: 'test_intent',
  测试观察角色: 'observation_role',
  主判定证据: 'primary_evidence',
  '协议/接口依据': 'protocol_ref',
  环境依赖: 'env_dep',
  自动化覆盖等级: 'automation_level',
  能力缺口ID: 'capability_gap_id',
}

/** Parse all two-column Meta tables from markdown lines. */
function parseMetaTables(lines: readonly string[]): Record<string, JsonRecord> {
  const entries: Record<string, JsonRecord> = {}
  let inMeta = false
  let currentEntry: JsonRecord = {}

  const saveCurrent = (): void => {
    const tcId = pyStrOr(currentEntry.tc_id, '')
    if (tcId) entries[tcId] = currentEntry
  }

  for (const line of lines) {
    const stripped = line.trim()
    if (!stripped.startsWith('|')) {
      if (inMeta && Object.keys(currentEntry).length > 0) {
        saveCurrent()
        currentEntry = {}
        inMeta = false
      }
      continue
    }
    const cells = stripped.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length >= 2 && cells[0] === '字段' && cells[1] === '值') {
      if (Object.keys(currentEntry).length > 0) saveCurrent()
      currentEntry = {}
      inMeta = true
      continue
    }
    if (inMeta && cells.every(cell => cell.replaceAll('-', '').replaceAll(' ', '') === '')) continue
    if (inMeta && cells.length >= 2) {
      const key0 = cells[0] ?? ''
      const val1 = cells[1] ?? ''
      const fieldKey = META_FIELD_MAP[key0]
      if (fieldKey) currentEntry[fieldKey] = val1
      else currentEntry[key0] = val1
    }
  }
  if (inMeta && Object.keys(currentEntry).length > 0) saveCurrent()
  return entries
}

/** Attach Gherkin scope tags to parsed Meta entries. */
function attachGherkinScopes(lines: readonly string[], entries: Record<string, JsonRecord>): void {
  const scopeRe = /@(smoke|regression|full)\b/
  const tcIdRe = /@?(tlc25-\d{4}-TC-(?:FUNC|IF|NFR)-\w+-\d+)/gi
  let inGherkin = false
  let gherkinLines: string[] = []
  for (const line of lines) {
    const stripped = line.trim()
    if (stripped.startsWith('```gherkin') || stripped === '```gherkin') {
      inGherkin = true
      gherkinLines = []
      continue
    }
    if (inGherkin && stripped.startsWith('```')) {
      inGherkin = false
      let scopeMatch: RegExpExecArray | null = null
      const tcIds: string[] = []
      for (const gl of gherkinLines) {
        if (scopeMatch === null) scopeMatch = scopeRe.exec(gl)
        for (const match of gl.matchAll(tcIdRe)) tcIds.push(match[1] ?? '')
      }
      if (scopeMatch && tcIds.length > 0) {
        const gherkinScope = scopeMatch[1] ?? ''
        for (const tid of tcIds) {
          if (Object.hasOwn(entries, tid)) {
            const entry = entries[tid]
            if (entry) entry._gherkin_scope = gherkinScope
          }
        }
      }
      gherkinLines = []
      continue
    }
    if (inGherkin) gherkinLines.push(stripped)
  }
}

/** Infer a scope tag from Meta fields when Gherkin did not provide one. */
function inferScopeTag(meta: JsonRecord): string {
  if (pyTruthy(meta._gherkin_scope)) return pyStr(meta._gherkin_scope)
  const intent = pyStrOr(meta.test_intent, '').toLowerCase()
  const priority = pyStrOr(meta.priority, '').toUpperCase()
  const autoLevel = pyStrOr(meta.automation_level, '').toLowerCase()
  if (intent.includes('functional_positive') && priority === 'P0') return 'smoke'
  if (intent.includes('protocol_connect_positive') && priority === 'P0') return 'smoke'
  if (intent.includes('positive') && priority === 'P0') return 'smoke'
  if (autoLevel.includes('full-auto') && priority === 'P0') return 'smoke'
  return 'regression'
}

/**
 * Probe candidate modules for one failure via the shared module-candidate finder.
 * @param sourceRoot - resolved source root.
 * @param cmdHex - command literal or null.
 * @param keywords - probe keywords.
 * @param top - maximum candidates.
 * @param archDoc - resolved SW-ARCH document path.
 * @param cwd - workspace root.
 * @returns candidate module records.
 */
function probeModules(
  sourceRoot: string,
  cmdHex: string | null,
  keywords: readonly string[],
  top: number,
  archDoc: string | null,
  cwd: string,
): JsonRecord[] {
  try {
    const results = probe(sourceRoot, { cmdHex, keywords, top, archDoc, cwd })
    return results.map(item => ({ ...item }))
  } catch (_error) {
    // A failing probe degrades to no candidates.
    return []
  }
}

/**
 * Select the primary module record for a failure.
 * @param candidateModules - candidate module records.
 * @returns the primary module record, falling back to `mod-unknown`.
 */
function selectPrimaryModule(candidateModules: readonly unknown[]): JsonRecord {
  const first = candidateModules.find(isRecord)
  if (first) {
    const module: JsonRecord = { ...first }
    if (!Object.hasOwn(module, 'module_path')) module.module_path = inferModulePathFromCandidate(module)
    return module
  }
  return {
    module_id: 'mod-unknown',
    module_name: TBD,
    arch_id: TBD,
    parent: TBD,
    baseline_action: TBD,
    responsibility: TBD,
    parent_req_ids: [],
    module_path: TBD,
    hit_terms: [],
    score: 0.0,
    confidence: 'low',
  }
}

/**
 * Resolve a module source path from candidate metadata.
 * @param module - candidate module record.
 * @returns the module path, a derived feature path, or {@link TBD}.
 */
function inferModulePathFromCandidate(module: JsonRecord): string {
  const path = pyStrOr(module.module_path, '').trim()
  if (path) return path
  const name = pyStrOr(module.module_name, '').trim()
  if (name && name !== TBD) return `project/source/app_src/features/${name}/`
  return TBD
}

/** Infer the module path for a failure from its primary module. */
function inferModulePath(_failure: JsonRecord, primaryModule: JsonRecord, _responsibilityClass = 'uncertain'): string {
  return inferModulePathFromCandidate(primaryModule)
}

/** Traceability chain record. */
interface TraceChain {
  def_id: unknown
  tc_id: unknown
  sys_req_ids: string[]
  sys_req_matches: SysReqMatch[]
  swr_ids: string[]
  derived_requirements: unknown[]
  module_id: unknown
  module_name: unknown
  module_path: string
  [key: string]: unknown
}

/**
 * Build the traceability chain for a failure.
 * @param failure - failure record.
 * @param primaryModule - selected primary module.
 * @param sysReqMatches - matched SYS-REQ entries.
 * @returns the traceability chain.
 */
function buildTraceChain(failure: JsonRecord, primaryModule: JsonRecord, sysReqMatches?: readonly SysReqMatch[]): TraceChain {
  const rawReqIds = primaryModule.parent_req_ids
  const reqIds: unknown[] = Array.isArray(rawReqIds) ? rawReqIds : []
  const swrIds = reqIds.filter((rid): rid is string => typeof rid === 'string' && rid.startsWith('SWR-'))
  const sysReqIds = reqIds.filter((rid): rid is string => typeof rid === 'string' && rid.startsWith('SYS-'))
  const matches = [...(sysReqMatches ?? [])]
  for (const match of matches) {
    const mid = match.id
    if (typeof mid === 'string' && mid.startsWith('SYS-') && !sysReqIds.includes(mid)) sysReqIds.push(mid)
  }
  return {
    def_id: pyTruthy(failure.def_id) ? failure.def_id : TBD,
    tc_id: pyTruthy(failure.tc_id) ? failure.tc_id : TBD,
    sys_req_ids: sysReqIds,
    sys_req_matches: matches,
    swr_ids: swrIds,
    derived_requirements: reqIds,
    module_id: pyTruthy(primaryModule.module_id) ? primaryModule.module_id : 'mod-unknown',
    module_name: pyTruthy(primaryModule.module_name) ? primaryModule.module_name : TBD,
    module_path: inferModulePathFromCandidate(primaryModule),
  }
}

/**
 * Classify trace completeness.
 * @param traceChain - traceability chain.
 * @returns `[traceStatus, traceGapReason]`.
 */
function classifyTraceStatus(traceChain: TraceChain): [string, string] {
  const hasTc = pyTruthy(traceChain.tc_id) && traceChain.tc_id !== TBD
  const hasReq = pyTruthy(traceChain.sys_req_ids) || pyTruthy(traceChain.swr_ids) || pyTruthy(traceChain.derived_requirements)
  const hasModule = pyTruthy(traceChain.module_id) && traceChain.module_id !== 'mod-unknown'
  const gaps: string[] = []
  if (!hasReq) gaps.push('未从 SW-ARCH parent_req_ids 获得明确需求 ID')
  if (!hasModule) gaps.push('未定位到 SW-ARCH 标准模块')
  if (hasTc && hasReq && hasModule) return ['complete', '']
  if (hasTc && (hasReq || hasModule)) return ['partial', gaps.length > 0 ? gaps.join('；') : '部分追溯字段待人工确认']
  return ['missing', gaps.length > 0 ? gaps.join('；') : '缺少可用追溯信息']
}

/**
 * Collect all textual evidence associated with a failure.
 * @param failure - failure record.
 * @returns the joined evidence text.
 */
function evidenceText(failure: JsonRecord): string {
  const evidence = evidenceOf(failure)
  const report = pyTruthy(failure.def_report)
    ? asRecord(failure.def_report)
    : asRecord(evidence.def_report_sections)
  const protocol = asRecord(evidence.protocol_check)
  const parts = [
    pyStrOr(failure.error, ''),
    pyStrOr(failure.error_signature, ''),
    pyStrOr(failure.title, ''),
    pyStrOr(failure.cmd_hex, ''),
    asStringArray(failure.extracted_keywords).join(' '),
    pyStrOr(evidence.console_slice, ''),
    pyStrOr(evidence.failing_step_name, ''),
    pyStrOr(protocol.slice, ''),
    asStringArray(protocol.error_lines).join(' '),
    pyStrOr(report.summary, ''),
    pyStrOr(report.repro, ''),
    pyStrOr(report.initial_location, ''),
    pyStrOr(report.fix_suggestion, ''),
    pyStrOr(report.trace_feedback, ''),
  ]
  return parts.join('\n')
}

const FIELD_ALIAS_EQUIVALENTS: Readonly<Record<string, ReadonlySet<string>>> = {
  gps_satellites: new Set(['satellite_count']),
  fw_4g_version: new Set(['sw_4gver']),
}

/** Extract asserted field names from failing assertion messages. */
function extractAssertedFieldNames(failure: JsonRecord): Set<string> {
  const fields = new Set<string>()
  const evidence = evidenceOf(failure)
  const patterns = [
    /不包含字段\s*['"]([^'"]+)['"]/gi,
    /包含字段\s*['"]([^'"]+)['"]/gi,
    /字段\s*['"]([^'"]+)['"]\s*值/gi,
    /field\s*['"]([^'"]+)['"]/gi,
  ]
  for (const st of asRecords(evidence.assertions)) {
    if (st.status !== 20 && st.status !== 21) continue
    const text = [pyStrOr(st.name, ''), pyStrOr(st.error, '')].join(' ')
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const value = match[1]
        if (value) fields.add(value.trim())
      }
    }
  }
  return fields
}

/** Collect field names recursively from a payload value. */
function collectPayloadFieldNames(value: unknown): Set<string> {
  const fields = new Set<string>()
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      const keyS = key.trim()
      if (keyS) fields.add(keyS)
      if (['field', 'field_name', 'name', 'key'].includes(keyS.toLowerCase()) && typeof child === 'string') {
        fields.add(child.trim())
      }
      for (const nested of collectPayloadFieldNames(child)) fields.add(nested)
    }
  } else if (Array.isArray(value)) {
    for (const child of value) {
      for (const nested of collectPayloadFieldNames(child)) fields.add(nested)
    }
  }
  return new Set([...fields].filter(field => field.length > 0))
}

/** Collect response payload field names from API calls. */
function payloadFieldNames(failure: JsonRecord): Set<string> {
  const fields = new Set<string>()
  for (const call of apiCallsOf(failure)) {
    const data = isRecord(call.resp_data) ? call.resp_data : {}
    for (const field of collectPayloadFieldNames(data)) fields.add(field)
  }
  return fields
}

/** Whether the failure is a test-script field-alias mismatch. */
function hasTestScriptFieldAliasMismatch(failure: JsonRecord): boolean {
  const asserted = extractAssertedFieldNames(failure)
  if (asserted.size === 0 || !hasTargetPayloadReceived(failure)) return false
  const payloadFields = payloadFieldNames(failure)
  if (payloadFields.size === 0) return false
  const payloadL = new Set([...payloadFields].map(field => field.toLowerCase()))
  for (const field of asserted) {
    const fieldL = field.toLowerCase()
    if (payloadL.has(fieldL)) continue
    const aliases = FIELD_ALIAS_EQUIVALENTS[fieldL] ?? new Set<string>()
    if (aliases.size > 0 && [...aliases].some(alias => payloadL.has(alias.toLowerCase()))) return true
  }
  return false
}

/** Build the field-alias mismatch reason. */
function testScriptFieldAliasReason(failure: JsonRecord): string {
  const asserted = [...extractAssertedFieldNames(failure)].sort()
  const payloadFields = [...payloadFieldNames(failure)].sort()
  const assertedDisplay = asserted.length > 0 ? asserted : ['unknown']
  return '已收到目标 payload，但失败点为字段存在/取值断言；'
    + `BDD 断言字段=${pyRepr(assertedDisplay)}，TL_MQTT 解析字段包含=${pyRepr(payloadFields.slice(0, 20))}，`
    + '命中业务字段别名不一致，责任归测试脚本/解析适配而非 app 代码'
}

/** Whether the failure is only a log-extraction failure. */
function hasLogExtractOnlyFailure(failure: JsonRecord): boolean {
  const textL = evidenceText(failure).toLowerCase()
  const scriptTerms = ['正则', 'regex', 'pattern', '未匹配', '提取失败', 'extract', 'mqtt_config', 'asr 日志']
  return scriptTerms.some(term => textL.includes(term))
    && !(hasDownlinkCommand(failure) || hasWaitMsgExpectation(failure) || pyTruthy(failure.cmd_hex))
}

/** Whether a parameter query was sent without a reply. */
function hasParamQueryNoReply(failure: JsonRecord): boolean {
  let sawParamQuery = false
  let sawExpectedGetinfo = false
  let noReply = false
  let emptyGetinfoLogs = false
  for (const call of apiCallsOf(failure)) {
    const path = pyStrOr(call.path, '').toLowerCase()
    const req = asRecord(call.req)
    const msg = apiResponseText(call)
    const data = asRecord(call.resp_data)
    if (path.includes('param_query')) {
      sawParamQuery = true
      sawExpectedGetinfo = req.expected_msg_type === 'N_SET_GETINFO' || msg.includes('n_set_getinfo')
      noReply = (msg.includes('data_null_reason') && msg.includes('timeout'))
        || data.reply_msg_type === null || data.reply_msg_type === undefined
        || data.reply_raw_hex === null || data.reply_raw_hex === undefined
    }
    if (path.includes('/logs') && (req.msg_type === 'N_SET_GETINFO' || msg.includes('n_set_getinfo'))) {
      const logs = data.logs
      emptyGetinfoLogs = (Array.isArray(logs) && logs.length === 0) || data.count === 0
    }
  }
  return sawParamQuery && sawExpectedGetinfo && noReply && emptyGetinfoLogs
}

/** Whether a target payload was received. */
function hasTargetPayloadReceived(failure: JsonRecord): boolean {
  for (const call of apiCallsOf(failure)) {
    const data = asRecord(call.resp_data)
    if (pyTruthy(data.reply_msg_type) || pyTruthy(data.reply_raw_hex)) return true
    if (pyTruthy(data.msg_type) && (pyTruthy(data.raw_hex) || data.parse_success === true || isRecord(data.fields))) return true
    const logs = data.logs
    if (Array.isArray(logs) && logs.length > 0) return true
  }
  return false
}

/** Whether the platform observed device output. */
function hasPlatformObservedDeviceOutput(failure: JsonRecord): boolean {
  return hasTargetPayloadReceived(failure)
}

/** Whether device-side receive evidence is proven. */
function hasDeviceSideReceiveProven(failure: JsonRecord): boolean {
  const textL = evidenceText(failure).toLowerCase()
  if ([
    '收到下行', '设备收到', 'mqtt recv', 'mqtt receive', 'rx topic', '进入命令分发',
    '命令分发', 'device received', 'recv downlink', 'handle n_set_get', 'dispatch cmd',
  ].some(term => textL.includes(term))) {
    return true
  }
  const asr = asRecord(evidenceOf(failure).device_asr)
  if (pyTruthy(asr.available) && ['recv', 'receive', 'downlink', 'tl_s/', 'cmd'].some(term => pyStrOr(asr.slice, '').toLowerCase().includes(term))) {
    return true
  }
  return false
}

/** Whether only a downlink happened with no reply. */
function hasDownlinkOnlyNoReply(failure: JsonRecord): boolean {
  if (!(hasDownlinkCommand(failure) || hasWaitMsgExpectation(failure) || pyTruthy(failure.cmd_hex))) return false
  if (hasTargetPayloadReceived(failure)) return false
  const textL = evidenceText(failure).toLowerCase()
  const signature = pyStrOr(failure.error_signature, '')
  const timeoutSeen = signature.includes('TIMEOUT_NO_MSG')
    || ['timeout', 'no valid', '等待设备上报', 'data_null_reason', '未收到'].some(term => textL.includes(term))
  if (timeoutSeen) return true
  for (const call of apiCallsOf(failure)) {
    const data = asRecord(call.resp_data)
    const logs = data.logs
    if (data.data_null_reason === 'timeout' || (Array.isArray(logs) && logs.length === 0)) return true
  }
  return false
}

/** Whether evidence indicates a transport failure. */
function hasTransportFailure(failure: JsonRecord): boolean {
  const textL = evidenceText(failure).toLowerCase()
  const transportTerms = [
    'device offline', 'not online', 'connection refused', 'connect failed',
    'network unreachable', 'mqtt offline', 'service unavailable', 'http_status 5',
    '设备离线', '设备未连接', '连接失败', '网络不可达', '工具异常', '服务不可用',
  ]
  return transportTerms.some(term => textL.includes(term))
}

/** Classification hints attached to the failure's DEF report. */
function reportHints(failure: JsonRecord): JsonRecord {
  const report = pyTruthy(failure.def_report)
    ? asRecord(failure.def_report)
    : asRecord(evidenceOf(failure).def_report_sections)
  return asRecord(report.classification_hints)
}

/** Whether a successful downlink result was observed. */
function hasSuccessfulDownlinkResult(failure: JsonRecord): boolean {
  for (const call of apiCallsOf(failure)) {
    const path = pyStrOr(call.path, '').toLowerCase()
    const req = asRecord(call.req)
    if (!(path.includes('/cmd') || path.includes('param_query') || pyTruthy(req.cmd_hex) || pyTruthy(req.expected_msg_type))) continue
    const data = asRecord(call.resp_data)
    const downlinkResult = asRecord(data.downlink_result)
    if (data.downlink_sent === true || downlinkResult.success === true) return true
    if (path.includes('param_query') && call.resp_success === true) return true
  }
  return false
}

/** Whether any API call returned HTTP 400 or higher. */
function hasHttpError(failure: JsonRecord): boolean {
  return apiCallsOf(failure).some(call => typeof call.http_status === 'number' && call.http_status >= 400)
}

/** Whether app-code no-upload evidence is complete. */
function hasAppCodeNoUploadEvidence(failure: JsonRecord): boolean {
  const hints = reportHints(failure)
  const deviceOnline = hasSuccessfulDeviceOnline(failure) || hints.mentions_device_online === true
  const downlinkSent = hasDownlinkCommand(failure) || hasSuccessfulDownlinkResult(failure) || hints.mentions_downlink_sent === true
  const noTargetUpload = hasDownlinkOnlyNoReply(failure) || hasParamQueryNoReply(failure) || hints.mentions_no_target_upload === true
  const platformOk = !(
    hasFailedDownlinkApi(failure)
    || hasTransportFailure(failure)
    || hasHttpError(failure)
    || hasDeviceInfoDisconnectInconsistent(failure)
    || hints.mentions_test_env === true
  )
  const reportPointsToApp = hints.mentions_app_code === true
  return deviceOnline && downlinkSent && noTargetUpload && platformOk && reportPointsToApp
}

/** Whether a retest-blocking evidence gap exists. */
function hasRetestBlockingEvidenceGap(failure: JsonRecord): boolean {
  const calls = apiCallsOf(failure)
  if (calls.length === 0) return true
  if (hasTargetPayloadReceived(failure) || hasDeviceSideReceiveProven(failure)) return false
  return hasFailedDownlinkApi(failure)
}

/** One failure's root-cause classification. */
interface FailureClassification {
  target_root_cause: string
  confidence: string
  reason: string
  signals: JsonRecord
  recommended_next_action: string
  [key: string]: unknown
}

/**
 * Classify a failure's root cause, confidence, signals, and next action.
 * @param failure - failure record.
 * @param traceStatus - trace completeness status.
 * @returns the classification result.
 */
function classifyFailure(failure: JsonRecord, traceStatus: string): FailureClassification {
  const text = evidenceText(failure)
  const textL = text.toLowerCase()
  const signature = pyStrOr(failure.error_signature, '')
  const hasCmd = pyTruthy(failure.cmd_hex) || hasDownlinkCommand(failure)
  const hasWaitMsg = hasWaitMsgExpectation(failure)
  const deviceOnline = hasSuccessfulDeviceOnline(failure)
  const transportFailed = hasTransportFailure(failure)
  const hasProtocolTerms = [
    'protocol', '协议', 'msg_type', 'cmd_hex', 'field', 'crc', 'payload', 'tlv', 'hex', '报文',
    'iot_ability', 'status', 'bms_tlvinfo', 'bms_serialinfo', 'gps', 'tpms', 'ota', 'direct_cmd', 'guarded',
  ].some(term => textL.includes(term))
  const hasValueAssert = hasPayloadAssertionFailure(failure)
  const hasSpecGap = [
    'spec mismatch', '需求冲突', '协议冲突', '不一致', '需求缺失', '验收标准不清', 'ambiguous',
  ].some(term => textL.includes(term))

  const targetPayloadReceived = hasTargetPayloadReceived(failure)
  const deviceSideReceiveProven = hasDeviceSideReceiveProven(failure)
  const platformOutputObserved = hasPlatformObservedDeviceOutput(failure)
  const downlinkOnlyNoReply = hasDownlinkOnlyNoReply(failure)
  const boundary = asRecord(evidenceOf(failure).execution_boundary)
  const signals: JsonRecord = {
    device_online_confirmed: deviceOnline,
    downlink_command_observed: hasDownlinkCommand(failure),
    wait_msg_expectation_observed: hasWaitMsg,
    cmd_hex_present: pyTruthy(failure.cmd_hex),
    transport_failure_observed: transportFailed,
    failed_downlink_api: hasFailedDownlinkApi(failure),
    device_asr_available: isDeviceAsrAvailable(failure),
    protocol_check_available: isProtocolCheckAvailable(failure),
    evidence_gap_requires_retest: hasRetestBlockingEvidenceGap(failure),
    device_info_disconnect_inconsistent: hasDeviceInfoDisconnectInconsistent(failure),
    param_query_no_reply: hasParamQueryNoReply(failure),
    target_payload_received: targetPayloadReceived,
    device_side_receive_proven: deviceSideReceiveProven,
    platform_observed_device_output: platformOutputObserved,
    downlink_only_no_reply: downlinkOnlyNoReply,
    app_code_no_upload_evidence: hasAppCodeNoUploadEvidence(failure),
    test_script_field_alias_mismatch: hasTestScriptFieldAliasMismatch(failure),
    stopped_before_business_verification: failureStoppedBeforeBusinessVerification(failure),
    failure_phase: Object.hasOwn(boundary, 'failure_phase') ? boundary.failure_phase : 'unknown',
    first_failed_step: boundary.failing_step_name ?? null,
    entered_business_verification: boundary.failure_phase === 'assertion',
    protocol_source_required: hasCmd || hasWaitMsg || hasProtocolTerms,
    protocol_terms_observed: hasProtocolTerms,
    value_assertion_observed: hasValueAssert,
    spec_gap_observed: hasSpecGap,
    trace_status: traceStatus,
  }

  if (hasDeviceInfoDisconnectInconsistent(failure)) {
    return {
      target_root_cause: '测试环境问题',
      confidence: 'high',
      reason: 'feature 执行在强制断开步骤失败，device_info 显示在线但 disconnect_device/broker 返回设备未连接，未进入 30 秒重连和 STATUS 业务验证',
      signals,
      recommended_next_action: '先校准 TL_MQTT 平台在线态、broker client_id、disconnect_device 默认 IMEI 与 last_seen/new message 时间差后复测；复测仍失败再转编码定位',
    }
  }

  if (hasRetestBlockingEvidenceGap(failure)) {
    return {
      target_root_cause: '测试环境问题',
      confidence: hasFailedDownlinkApi(failure) ? 'high' : 'medium',
      reason: 'auto-test 失败时 def 级证据链不完整或平台下行前置失败：缺少本 DEF 的 api_calls/assertions，或 API 证据证明下行未发出/设备未连接，无法支持代码归因',
      signals,
      recommended_next_action: '先修复 auto-test 日志采集和平台下行证据链，补齐 device_asr.log、protocol_check.log、api_calls 失败原因后复测；复测仍能证明设备收到下行但不上报时再转 app_code',
    }
  }

  if (hasTestScriptFieldAliasMismatch(failure)) {
    return {
      target_root_cause: '协议/字段问题',
      confidence: 'high',
      reason: testScriptFieldAliasReason(failure),
      signals: { ...signals, test_script_field_alias_mismatch: true },
      recommended_next_action: '发起 sqt_script_gen/test_script 修复：补充字段别名映射或脚本解析适配后复测，不进入 app-coding',
    }
  }

  if (hasAppCodeNoUploadEvidence(failure)) {
    return {
      target_root_cause: '协议/字段问题',
      confidence: textL.includes('app_src') ? 'high' : 'medium',
      reason: '设备在线且 MCP/平台下行已发出或成功，但目标 msg_type/N_SET_GETINFO 未上报；def report §5/trace feedback 指向 app 侧命令处理或上报链路未产生输出',
      signals,
      recommended_next_action: '进入 app-coding：检查 MQTT 下行解析、命令分发、业务响应触发和目标 msg_type/N_SET_GETINFO 上报组包',
    }
  }

  if (hasParamQueryNoReply(failure)) {
    return {
      target_root_cause: '协议/字段问题',
      confidence: deviceOnline ? 'high' : 'medium',
      reason: 'TL_S/N_SET_GET 参数查询已下发，但 15s 内未收到 TL_A/N_SET_GETINFO，且报文日志为空；当前是协议交互闭环未形成，不是已收到响应后的字段缺失',
      signals,
      recommended_next_action: '补设备侧 MQTT 收包、N_SET_GET 分发、配置读取和 N_SET_GETINFO 上报日志；确认设备收到但不回再转 app_code，确认未收到则查平台/broker/topic/连接态',
    }
  }

  if (downlinkOnlyNoReply && !hasParamQueryNoReply(failure)) {
    return {
      target_root_cause: '协议/字段问题',
      confidence: deviceOnline ? 'high' : 'medium',
      reason: '平台已下发或已进入等待目标 msg_type，但未观测到 reply_msg_type/reply_raw_hex/目标日志；当前是协议交互闭环未形成，不是字段缺失或字段映射错误',
      signals,
      recommended_next_action: '补设备侧 MQTT 收包、命令分发和目标上报日志；确认设备收到但不回再转 app_code，确认未收到则查平台/broker/topic/连接态',
    }
  }

  if (hasSpecGap) {
    return {
      target_root_cause: '需求/协议歧义',
      confidence: 'high',
      reason: '证据出现需求/协议冲突、缺失或验收标准不清信号，应先澄清上游定义',
      signals,
      recommended_next_action: '发起上游反馈，澄清需求/协议期望后再决定是否修改代码',
    }
  }

  if (transportFailed || (!deviceOnline && signature.includes('TIMEOUT') && !hasCmd)) {
    return {
      target_root_cause: '测试环境问题',
      confidence: transportFailed ? 'medium' : 'low',
      reason: '失败证据指向设备在线/网络/服务可达性问题，未形成稳定协议闭环证据',
      signals,
      recommended_next_action: '先复测环境、设备在线状态、网络和测试工具链，再进入代码修复',
    }
  }

  if (deviceOnline && (hasCmd || hasWaitMsg) && hasValueAssert && targetPayloadReceived) {
    return {
      target_root_cause: '协议/字段问题',
      confidence: 'high',
      reason: '已收到目标 payload，且字段存在性、字段映射、状态或数值断言失败，进入协议字段/实现定位',
      signals,
      recommended_next_action: '进入模块实现定位：检查协议字段映射、业务数据模型、状态刷新和 MQTT 上报组包',
    }
  }

  if (hasLogExtractOnlyFailure(failure)) {
    return {
      target_root_cause: '业务逻辑问题',
      confidence: 'low',
      reason: '失败集中在日志提取/正则/日志窗口，未形成明确协议 payload 或字段断言证据',
      signals,
      recommended_next_action: '先修复或复核测试脚本提取规则；必要时补充日志可观测性证据后再转编码定位',
    }
  }

  if (signature.startsWith('PROTOCOL_PARSE_ERR') || (signature.includes('TIMEOUT_NO_MSG') && hasCmd && hasWaitMsg) || hasProtocolTerms) {
    const confidence = deviceOnline && hasCmd && hasWaitMsg ? 'high' : 'medium'
    let nextAction = '先闭合协议链路：确认命令字、msg_type、上下行时序和模块归属；补设备侧收包/上报证据后再决定是否进入模块实现定位'
    if (targetPayloadReceived || deviceSideReceiveProven) {
      nextAction = '进入模块实现定位：检查命令字、msg_type、上下行时序、响应触发和 MQTT 上报组包'
    }
    return {
      target_root_cause: '协议/字段问题',
      confidence,
      reason: '存在明确 cmd_hex/msg_type/协议期望，失败点是协议交互闭环或解析异常；责任归属需由 payload/设备侧证据决定',
      signals,
      recommended_next_action: nextAction,
    }
  }

  if (traceStatus === 'missing' || !pyTruthy(asRecord(failure.trace_chain).derived_requirements)) {
    return {
      target_root_cause: '需求/协议歧义',
      confidence: 'medium',
      reason: '缺少可用需求/协议追溯，无法证明测试期望来自已批准需求',
      signals,
      recommended_next_action: '补齐需求/SWR/协议锚点，确认测试期望有效性',
    }
  }

  if (hasValueAssert) {
    const root = targetPayloadReceived ? '协议/字段问题' : '业务逻辑问题'
    const reason = targetPayloadReceived
      ? '已收到目标 payload 后出现期望值与实际值不一致，进入协议字段或实现逻辑定位'
      : '证据表现为期望值与实际值不一致，但尚未证明目标 payload 已形成，需先补证据再判定实现问题'
    return {
      target_root_cause: root,
      confidence: 'medium',
      reason,
      signals,
      recommended_next_action: targetPayloadReceived
        ? '定位候选模块目录，检查条件判断、状态机和字段转换逻辑'
        : '补 reply_raw_hex/目标日志/protocol_check 后复核是否为字段或实现逻辑问题',
    }
  }

  return {
    target_root_cause: traceStatus !== 'complete' ? '需求/协议歧义' : '业务逻辑问题',
    confidence: 'low',
    reason: '未发现明确协议/环境/需求歧义证据，且缺少足够设备侧证据，需补充日志和协议锚点后复核分类',
    signals,
    recommended_next_action: '补充日志和模块定位证据后复核分类',
  }
}

/** One failure's responsibility classification. */
interface ResponsibilityClassification {
  class: string
  confidence: string
  reason: string
}

/**
 * Classify a failure's responsibility owner.
 * @param failure - failure record.
 * @param targetRootCause - root-cause label.
 * @param traceStatus - trace completeness status.
 * @returns responsibility class, confidence, and reason.
 */
function classifyResponsibilityClass(failure: JsonRecord, targetRootCause: string, traceStatus: string): ResponsibilityClassification {
  const textL = evidenceText(failure).toLowerCase()
  const title = pyStrOr(failure.title, '')
  const hasValueAssert = hasPayloadAssertionFailure(failure)
  const targetPayloadReceived = hasTargetPayloadReceived(failure)
  const deviceSideReceiveProven = hasDeviceSideReceiveProven(failure)
  const platformOutputObserved = hasPlatformObservedDeviceOutput(failure)
  const downlinkOnlyNoReply = hasDownlinkOnlyNoReply(failure)
  const appEvidenceReady = deviceSideReceiveProven || platformOutputObserved
  const failurePhase = asRecord(evidenceOf(failure).execution_boundary).failure_phase
  const hasScriptSignal = [
    '正则', 'regex', 'pattern', '未匹配', '提取失败', 'extract', 'parse json', 'parser', 'assertions.json', 'after_ts',
  ].some(term => textL.includes(term))
  const hasEnvSignal = hasTransportFailure(failure) || [
    '设备未连接', 'device not connected', 'device offline', 'not online', '串口', 'serial', 'asr 日志缺失', '日志缺失',
    'http 400', 'http 500', 'service unavailable', '网络不可达', '连接失败',
  ].some(term => textL.includes(term))
  const hasCaseSignal = [
    '需求冲突', '协议冲突', '验收标准不清', '期望无法', 'expected mismatch', 'spec mismatch', 'ambiguous',
  ].some(term => textL.includes(term))

  if (hasDeviceInfoDisconnectInconsistent(failure) || failurePhase === 'precondition') {
    return {
      class: '测试环境',
      confidence: 'high',
      reason: 'feature 未执行到重连后下行和 STATUS 验证；device_info 在线态与 disconnect_device/broker 当前连接态冲突，优先按测试平台/连接池状态不一致复测',
    }
  }
  if (hasRetestBlockingEvidenceGap(failure)) {
    return {
      class: '测试环境',
      confidence: hasFailedDownlinkApi(failure) ? 'high' : 'medium',
      reason: 'def 级 api_calls/assertions 缺失，或 API 证据证明下行未发出/设备未连接；当前只能判为测试环境/证据链问题，需补本 DEF 证据后复测',
    }
  }
  if (hasTestScriptFieldAliasMismatch(failure)) {
    return { class: '测试脚本', confidence: 'high', reason: testScriptFieldAliasReason(failure) }
  }
  if (hasAppCodeNoUploadEvidence(failure)) {
    return {
      class: '编码修复',
      confidence: textL.includes('app_src') ? 'high' : 'medium',
      reason: '设备在线且 MCP/平台下行已发出或成功，但目标 msg_type/N_SET_GETINFO 未上报；def report §5/trace feedback 指向 app 侧命令处理或上报链路，进入编码修复',
    }
  }
  if (hasParamQueryNoReply(failure)) {
    return {
      class: '待确定',
      confidence: 'medium',
      reason: '参数查询 TL_S/N_SET_GET 已下发但未收到 N_SET_GETINFO；缺少设备侧收包/分发/上报证据，保持 uncertain，禁止直接派发 app_code',
    }
  }
  if (downlinkOnlyNoReply) {
    return {
      class: '待确定',
      confidence: 'medium',
      reason: '仅证明平台下行或等待目标 msg_type，未观测到 reply_msg_type/reply_raw_hex/目标日志；目标 payload 未形成，禁止按字段缺失或 app_code 处理',
    }
  }
  if (hasEnvSignal) {
    return {
      class: '测试环境',
      confidence: hasTransportFailure(failure) ? 'high' : 'medium',
      reason: '证据指向设备在线、网络、平台接口、日志采集或外部依赖异常，应先按测试环境问题复测',
    }
  }
  if (hasCaseSignal || targetRootCause === '需求/协议歧义' || traceStatus === 'partial' || traceStatus === 'missing') {
    return {
      class: '测试用例',
      confidence: 'medium',
      reason: '测试期望、需求/协议依据或追溯链存在不确定性，应先反馈测试用例/需求口径',
    }
  }
  if (hasScriptSignal && !targetPayloadReceived) {
    return {
      class: '测试脚本',
      confidence: 'medium',
      reason: '失败集中在日志/字段提取、正则、parser 或等待窗口，且未形成目标 payload，优先按测试脚本问题处理',
    }
  }
  if (appEvidenceReady && (hasValueAssert || targetRootCause === '协议/字段问题' || targetRootCause === '业务逻辑问题')) {
    return {
      class: '编码修复',
      confidence: targetPayloadReceived && hasValueAssert ? 'high' : 'medium',
      reason: '已证明设备收到输入或平台收到设备输出，失败发生在设备处理/输出内容，可进入编码修复',
    }
  }
  if (title.toLowerCase().includes('keepalive') || title.includes('心跳')) {
    return {
      class: '待确定',
      confidence: 'low',
      reason: '当前证据可能是日志可观测性、脚本匹配或实现问题，需补充真实配置/日志证据后再分流',
    }
  }
  return {
    class: '待确定',
    confidence: 'low',
    reason: '现有证据不足以区分测试资产、测试环境或编码实现问题，需要人工 triage',
  }
}

/**
 * Build requirement-impact metadata for a failure.
 * @param failure - failure record.
 * @param targetRootCause - root-cause label.
 * @param traceStatus - trace completeness status.
 * @returns requirement impact fields.
 */
function buildRequirementImpact(failure: JsonRecord, targetRootCause: string, traceStatus: string): JsonRecord {
  const textL = evidenceText(failure).toLowerCase()
  let action: string
  let reason: string
  if (['stale', 'spec mismatch', '需求冲突', '不一致', '过期', '冲突'].some(term => textL.includes(term))) {
    action = 'stale'
    reason = '证据中出现需求/规格不一致或 stale 信号'
  } else if (targetRootCause === '需求/协议歧义') {
    action = 'review_required'
    reason = '根因分类为需求歧义，需要上游需求评审'
  } else if (targetRootCause === '协议/字段问题' && traceStatus !== 'complete') {
    action = 'review_required'
    reason = '协议相关缺陷追溯链未完整闭合，需要确认需求/协议锚点'
  } else {
    action = 'none'
    reason = '未识别到需求 stale 或 review_required 信号'
  }
  return {
    action,
    reason,
    upstream_stage: action !== 'none' ? 'swe_analysis' : 'none',
    feedback_candidate_required: action !== 'none',
    feedback_command_hint: action !== 'none' ? '/yxspec-feedback create ...' : 'none',
  }
}

/**
 * Build the CI regression seed for a failure.
 * @param failure - failure record.
 * @param targetRootCause - root-cause label.
 * @returns `[ciRegressionRequired, reason, regressionTcIds]`.
 */
function buildCiRegressionSeed(failure: JsonRecord, targetRootCause: string): [string, string, string[]] {
  const tcId = pyStrOr(failure.tc_id, '')
  const asr = asRecord(evidenceOf(failure).device_asr)
  if (targetRootCause === '测试环境问题' && !pyTruthy(asr.available)) {
    return ['not_required', '疑似环境/日志采集问题，需人工确认后再纳入 ci', tcId ? [tcId] : []]
  }
  return ['required', '自动化失败用例可复现，修复验证通过后应纳入 ci 回归候选', tcId ? [tcId] : []]
}

/** Seed closure-evidence fields for a new DEF. */
function closureEvidenceSeed(): JsonRecord {
  return {
    fix_evidence: 'tbd — 待缺陷修复阶段补充',
    verification_evidence: 'tbd — 待回归验证阶段补充',
    close_condition: '失败 tc 重新执行通过，且关联 ci 回归集通过',
  }
}

/** Return the non-DEF reason for a case status. */
function nonDefReason(status: string): string {
  const statusL = (status || '').toLowerCase()
  if (statusL === 'passed' || statusL === 'pass') return '用例通过，不生成 DEF'
  if (statusL === 'skipped' || statusL === 'skip') return '用例跳过，未形成 failed/errored 缺陷实例'
  if (statusL === 'untested' || statusL === 'undefined' || statusL === 'manual') return '未执行或手工用例状态，需单独评估，不进入自动 DEF 计数'
  return '状态不是 failed/errored，不纳入本批正式 DEF'
}

/**
 * Build the non-DEF case list from all run cases.
 * @param casesAll - run.json case records.
 * @returns non-DEF case records.
 */
function buildNonDefCases(casesAll: readonly JsonRecord[]): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const testCase of casesAll) {
    const status = pyTruthy(testCase.status) ? testCase.status : 'unknown'
    if (typeof status === 'string' && VALID_FAILURE_STATUS.has(status)) continue
    out.push({
      tc_id: pyTruthy(testCase.tc_id) ? testCase.tc_id : (pyTruthy(testCase.case_id) ? testCase.case_id : ''),
      tc_dir_name: pyTruthy(testCase.tc_dir_name) ? testCase.tc_dir_name : (pyTruthy(testCase.log_dir) ? testCase.log_dir : ''),
      status,
      title: cleanCaseTitle(testCase.title),
      reason: nonDefReason(pyStr(status)),
    })
  }
  return out
}

/**
 * Enrich a failure with traceability, root cause, responsibility, and feedback fields.
 * @param failure - mutable failure record.
 * @param sysReqIndex - optional SYS-REQ index.
 */
function enrichFailureForFeedback(failure: JsonRecord, sysReqIndex?: readonly SysReqEntry[]): void {
  const primaryModule = selectPrimaryModule(asArray(failure.candidate_modules))
  const sysReqMatches = inferSysReqMatches(failure, sysReqIndex ?? [])
  failure.primary_module = primaryModule
  failure.sys_req_matches = sysReqMatches
  const traceChain = buildTraceChain(failure, primaryModule, sysReqMatches)
  const [traceStatus, traceGapReason] = classifyTraceStatus(traceChain)
  failure.trace_chain = traceChain
  failure.trace_status = traceStatus
  failure.trace_gap_reason = traceGapReason
  const classification = classifyFailure(failure, traceStatus)
  const root = classification.target_root_cause
  failure.target_root_cause = root
  failure.root_cause_confidence = classification.confidence
  failure.root_cause_reason = classification.reason
  failure.root_cause_signals = classification.signals
  failure.recommended_next_action = classification.recommended_next_action
  const responsibility = classifyResponsibilityClass(failure, root, traceStatus)
  failure.responsibility_class = responsibility.class
  failure.responsibility_confidence = responsibility.confidence
  failure.responsibility_reason = responsibility.reason
  const modulePath = inferModulePath(failure, primaryModule, responsibility.class)
  failure.module_path = modulePath
  traceChain.module_path = modulePath
  failure.requirement_impact = buildRequirementImpact(failure, root, traceStatus)
  const ciSeed = buildCiRegressionSeed(failure, root)
  failure.ci_regression_required = ciSeed[0]
  failure.regression_tcs = ciSeed[2]
  failure.closure_evidence = closureEvidenceSeed()
  failure.module_responsibility = pyTruthy(primaryModule.responsibility) ? primaryModule.responsibility : TBD
  failure.derived_requirements = pyTruthy(primaryModule.parent_req_ids) ? primaryModule.parent_req_ids : []
  Object.assign(failure, buildClassificationEvidenceFields(failure))
  const tagSet = new Set(asStringArray(failure.tags))
  failure.expected_failure = tagSet.has('known-fail')
  failure.manual_excluded = tagSet.has('manual')
}

/**
 * Merge candidate modules across failures, summing scores and deduplicating hit terms.
 * @param failures - failure records.
 * @returns merged candidate module records sorted by score descending.
 */
function mergeCandidateModules(failures: readonly JsonRecord[]): JsonRecord[] {
  const acc: Record<string, JsonRecord> = {}
  for (const failure of failures) {
    for (const module of asRecords(failure.candidate_modules)) {
      const mid = pyTruthy(module.module_id) ? pyStr(module.module_id) : 'mod-unknown'
      let entry = acc[mid]
      if (entry === undefined) {
        entry = { ...module, hit_terms: [], score: 0.0 }
        acc[mid] = entry
      }
      const add = pyFloat(pyTruthy(module.score) ? module.score : 0.0)
      entry.score = pyFloat(pyTruthy(entry.score) ? entry.score : 0.0) + add
      if (pyTruthy(module.module_path)) entry.module_path = module.module_path
      const hits = Array.isArray(entry.hit_terms) ? entry.hit_terms : []
      for (const term of asArray(module.hit_terms)) {
        if (!hits.includes(term)) hits.push(term)
      }
      entry.hit_terms = hits
    }
  }
  const results = Object.values(acc)
  results.sort((a, b) => pyFloat(pyTruthy(b.score) ? b.score : 0.0) - pyFloat(pyTruthy(a.score) ? a.score : 0.0))
  for (const item of results) {
    item.score = round3(pyFloat(pyTruthy(item.score) ? item.score : 0.0))
    item.module_path = pyTruthy(item.module_path) ? item.module_path : inferModulePathFromCandidate(item)
    item.hit_terms = asStringArray(item.hit_terms).sort()
  }
  return results
}

/**
 * Combine multiple trace statuses into one batch status.
 * @param statuses - individual trace statuses.
 * @returns `complete`, `partial`, or `missing`.
 */
export function combineTraceStatus(statuses: readonly string[]): string {
  if (statuses.length === 0) return 'missing'
  if (statuses.every(status => status === 'complete')) return 'complete'
  if (statuses.some(status => status === 'complete' || status === 'partial')) return 'partial'
  return 'missing'
}

/**
 * Choose a canonical root-cause label for a cluster.
 * @param roots - root-cause labels.
 * @returns the preferred label.
 */
export function chooseRoot(roots: readonly string[]): string {
  if (roots.length === 0) return 'requirement_ambiguous'
  const counts = new Map<string, number>()
  for (const root of roots) counts.set(root, (counts.get(root) ?? 0) + 1)
  for (const preferred of ['protocol', 'requirement_ambiguous', 'logic', 'environment']) {
    if (counts.get(preferred)) return preferred
  }
  return roots[0] ?? 'requirement_ambiguous'
}

/**
 * Choose the strongest requirement impact across a cluster.
 * @param impacts - requirement impact records.
 * @returns the chosen impact record.
 */
export function chooseImpact(impacts: readonly JsonRecord[]): JsonRecord {
  const actions = impacts.filter(pyTruthy).map(impact => impact.action)
  if (actions.includes('stale')) {
    return {
      action: 'stale',
      reason: 'cluster 内至少一个缺陷要求需求 stale 标记',
      feedback_candidate_required: true,
      feedback_command_hint: '/yxspec-feedback create ...',
    }
  }
  if (actions.includes('review_required')) {
    return {
      action: 'review_required',
      reason: 'cluster 内至少一个缺陷要求需求评审',
      feedback_candidate_required: true,
      feedback_command_hint: '/yxspec-feedback create ...',
    }
  }
  return {
    action: 'none',
    reason: 'cluster 内未识别到需求影响',
    feedback_candidate_required: false,
    feedback_command_hint: 'none',
  }
}

/** Clusters are summary-only hints; no additional enrichment is required. */
function enrichClusters(_clusters: readonly ClusterRecord[], _failures: readonly JsonRecord[]): void {
  // Intentionally empty: per-DEF classification fields live on defects[]/failures[].
}

/**
 * Build payload/device proof status and classification basis for a failure.
 * @param failure - failure record.
 * @returns payload status, device proof status, and classification basis.
 */
function buildClassificationEvidenceFields(failure: JsonRecord): JsonRecord {
  const signals = asRecord(failure.root_cause_signals)
  return {
    payload_status: pyTruthy(signals.target_payload_received)
      ? 'received'
      : (pyTruthy(signals.downlink_only_no_reply) ? 'not_received' : 'unknown'),
    device_proof_status: pyTruthy(signals.device_side_receive_proven)
      ? 'device_receive_proven'
      : (pyTruthy(signals.platform_observed_device_output) ? 'platform_output_observed' : 'missing_device_side_evidence'),
    classification_basis: buildDefLogClassificationBasis(failure),
  }
}

/** Normalize inline text to a single line and truncate it. */
function cleanInline(text: unknown, limit = 160): string {
  let raw = pyStrOr(text, '').replaceAll('\r', ' ').replaceAll('\n', ' ').replaceAll('|', '/')
  raw = raw.replace(/\s+/g, ' ').trim()
  return raw.slice(0, limit) + (raw.length > limit ? '…' : '')
}

/**
 * Build a concise per-DEF classification basis from API calls and assertions.
 * @param failure - failure record.
 * @returns the classification basis text.
 */
function buildDefLogClassificationBasis(failure: JsonRecord): string {
  const ev = evidenceOf(failure)
  const calls = asRecords(ev.api_calls)
  const assertions = asRecords(ev.assertions)
  const boundary = asRecord(ev.execution_boundary)
  const signals = asRecord(failure.root_cause_signals)

  const onlineOk = calls.some(call => pyStrOr(call.path, '').toLowerCase().includes('device_info') && call.resp_success === true)
    || assertions.some(st => pyStrOr(st.name, '').includes('设备在线') && st.status !== 20 && st.status !== 21)

  let keyCall: JsonRecord | null = null
  for (const call of calls) {
    const path = pyStrOr(call.path, '').toLowerCase()
    if (['disconnect_device', '/cmd', 'param_query', 'wait_msg'].some(x => path.includes(x))) {
      keyCall = call
      if (call.resp_success === false) break
    }
  }

  const waitCall = calls.find(call => pyStrOr(call.path, '').toLowerCase().includes('wait_msg')) ?? null
  const failedAssert = assertions.find(st => st.status === 20 || st.status === 21) ?? null
  const pending = asRecords(boundary.pending_scenario_steps)
    .filter(step => pyTruthy(step.name))
    .map(step => pyStr(step.name))

  const parts: string[] = []
  if (onlineOk) {
    parts.push('获取设备信息/在线前置成功')
  } else if (calls.length > 0 || assertions.length > 0) {
    parts.push('未确认设备在线前置成功')
  } else {
    parts.push('本 DEF 缺少 api_calls/assertions 结构化证据')
  }

  if (pyTruthy(signals.device_info_disconnect_inconsistent)) {
    parts.push('强制断开接口返回设备未连接/HTTP 400，断开动作未成功')
  } else if (pyTruthy(signals.param_query_no_reply)) {
    const queryName = extractParamQueryName(calls, assertions)
    parts.push(`参数查询 ${queryName || 'N_SET_GET'} 已下发，但未收到 N_SET_GETINFO 响应`)
    if (pyTruthy(signals.app_code_no_upload_evidence)) {
      parts.push('def report §5/trace feedback 指向 app 侧参数处理或 N_SET_GETINFO 上报链路未产生输出')
    }
  } else if (pyTruthy(signals.downlink_only_no_reply)) {
    const cmdHex = extractCmdHexFromFailure(failure, calls, assertions)
    const msgType = extractExpectedMsgType(failure, calls, assertions)
    const sent = downlinkSentSummary(calls)
    parts.push(`下行指令 ${cmdHex || 'cmd'} ${sent}，但未收到 ${msgType || '目标 msg_type'} 上报`)
    if (pyTruthy(signals.app_code_no_upload_evidence)) {
      parts.push('def report §5/trace feedback 指向 app 侧命令处理或目标上报链路未产生输出')
    }
  } else if (keyCall) {
    const path = cleanInline(keyCall.path, 60)
    const success = pyStr(keyCall.resp_success ?? null)
    const msg = cleanInline(keyCall.resp_message, 80)
    parts.push(`关键接口 ${path} success=${success}${msg ? `，${msg}` : ''}`)
  }

  if (waitCall && !pyTruthy(signals.param_query_no_reply)) {
    const data = isRecord(waitCall.resp_data) ? waitCall.resp_data : {}
    const msgType = pyTruthy(data.reply_msg_type)
      ? data.reply_msg_type
      : extractExpectedMsgType(failure, calls, assertions)
    parts.push(`wait_msg 超时，reply_msg_type/reply_raw_hex 为空${msgType ? `（目标 ${pyStr(msgType)}）` : ''}`)
  }

  if (failedAssert) {
    parts.push(`失败断言：${cleanInline(failedAssert.name, 80)}`)
  }

  if (pending.length > 0) {
    parts.push(`后续步骤未执行：${pending.slice(0, 3).map(p => cleanInline(p, 32)).join('、')}`)
  }

  parts.push(conciseRouteConclusion(failure, signals))
  return parts.join('；')
}

/** Build the routing conclusion sentence. */
function conciseRouteConclusion(failure: JsonRecord, signals: JsonRecord): string {
  const resp = pyStrOr(failure.responsibility_class, 'uncertain')
  const root = pyStrOr(failure.target_root_cause, 'logic')
  let reason: string
  if (pyTruthy(signals.device_info_disconnect_inconsistent)) {
    reason = '先复测平台在线态与 broker 连接态'
  } else if (pyTruthy(signals.app_code_no_upload_evidence)) {
    reason = 'report 指向 app 侧命令处理/上报链路未产生目标输出，进入代码定位'
  } else if (pyTruthy(signals.param_query_no_reply)) {
    reason = '需补设备侧参数查询收包/分发/N_SET_GETINFO上报证据'
  } else if (pyTruthy(signals.downlink_only_no_reply)) {
    reason = '需补设备侧收包/命令分发/目标上报证据'
  } else if (resp === 'app_code') {
    reason = '可进入代码定位'
  } else if (resp === 'test_env') {
    reason = '先环境复测或补齐平台前置证据'
  } else {
    reason = '证据不足，先补证据再分流'
  }
  return `结论：${resp}/${root}，${reason}`
}

/** Extract a command literal from a failure, API requests, or assertion names. */
function extractCmdHexFromFailure(failure: JsonRecord, calls: readonly JsonRecord[], assertions: readonly JsonRecord[]): string | null {
  if (pyTruthy(failure.cmd_hex)) return pyStr(failure.cmd_hex)
  for (const call of calls) {
    const req = asRecord(call.req)
    if (pyTruthy(req.cmd_hex)) return pyStr(req.cmd_hex)
  }
  const text = assertions.map(st => pyStrOr(st.name, '')).join(' ')
  const match = CMD_HEX_RE.exec(text)
  return match ? (match[1] ?? null) : null
}

/** Extract the expected msg_type from API requests, response data, or assertions. */
function extractExpectedMsgType(failure: JsonRecord, calls: readonly JsonRecord[], assertions: readonly JsonRecord[]): string | null {
  for (const call of calls) {
    const req = asRecord(call.req)
    if (pyTruthy(req.expected_msg_type)) return pyStr(req.expected_msg_type)
    if (pyTruthy(req.msg_type)) return pyStr(req.msg_type)
    const data = asRecord(call.resp_data)
    if (pyTruthy(data.expected_msg_type)) return pyStr(data.expected_msg_type)
  }
  const text = [pyStrOr(failure.error, ''), ...assertions.map(st => pyStrOr(st.name, ''))].join(' ')
  const msgMatch = MSG_TYPE_RE.exec(text)
  if (msgMatch) return msgMatch[1] ?? null
  const noValid = /no valid\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(text)
  return noValid ? (noValid[1] ?? null) : null
}

/** Extract the parameter-query name from API requests or assertion names. */
function extractParamQueryName(calls: readonly JsonRecord[], assertions: readonly JsonRecord[]): string | null {
  for (const call of calls) {
    if (!pyStrOr(call.path, '').toLowerCase().includes('param_query')) continue
    const req = asRecord(call.req)
    for (const key of ['name', 'param', 'param_name', 'item', 'field']) {
      if (pyTruthy(req[key])) return pyStr(req[key])
    }
    if (pyTruthy(req)) {
      for (const value of Object.values(req)) {
        if (typeof value === 'string' && value.length > 0) return value
      }
    }
  }
  const text = assertions.map(st => pyStrOr(st.name, '')).join(' ')
  const match = /["']([^"']+)["']/.exec(text)
  return match ? (match[1] ?? null) : null
}

/** Summarize whether a downlink call succeeded. */
function downlinkSentSummary(calls: readonly JsonRecord[]): string {
  for (const call of calls) {
    const path = pyStrOr(call.path, '').toLowerCase()
    if (!path.includes('/cmd') && !path.includes('param_query')) continue
    const data = asRecord(call.resp_data)
    const downlink = asRecord(data.downlink_result)
    if (data.downlink_sent === true || downlink.success === true) return '已下发成功'
    if (call.resp_success === false) return '下发接口返回失败'
  }
  return '已触发'
}

/**
 * Build the canonical DEF table from failures.
 * @param failures - enriched failure records.
 * @param _clusters - summary-only clusters (unused; DEFs are per failure).
 * @returns DEF records.
 */
function buildDefects(failures: readonly JsonRecord[], _clusters: readonly ClusterRecord[]): JsonRecord[] {
  const defects: JsonRecord[] = []
  for (const failure of failures) {
    const evidenceFields = buildClassificationEvidenceFields(failure)
    defects.push({
      def_id: failure.def_id ?? null,
      cluster_id: failure.cluster_id ?? null,
      tc_ids: [failure.tc_id ?? null],
      title: failure.title ?? null,
      status: 'open',
      severity: failure.severity ?? null,
      def_priority: failure.def_priority ?? null,
      candidate_modules: pyTruthy(failure.candidate_modules) ? failure.candidate_modules : [],
      module_path: pyTruthy(failure.module_path) ? failure.module_path : TBD,
      responsibility_class: pyTruthy(failure.responsibility_class) ? failure.responsibility_class : 'uncertain',
      responsibility_confidence: pyTruthy(failure.responsibility_confidence) ? failure.responsibility_confidence : 'low',
      responsibility_reason: pyTruthy(failure.responsibility_reason) ? failure.responsibility_reason : TBD,
      trace_chain: pyTruthy(failure.trace_chain) ? failure.trace_chain : {},
      trace_status: failure.trace_status ?? null,
      trace_gap_reason: failure.trace_gap_reason ?? null,
      target_root_cause: failure.target_root_cause ?? null,
      requirement_impact: failure.requirement_impact ?? null,
      ci_regression_required: failure.ci_regression_required ?? null,
      regression_tcs: pyTruthy(failure.regression_tcs) ? failure.regression_tcs : [],
      closure_evidence: pyTruthy(failure.closure_evidence) ? failure.closure_evidence : closureEvidenceSeed(),
      payload_status: evidenceFields.payload_status,
      device_proof_status: evidenceFields.device_proof_status,
      classification_basis: evidenceFields.classification_basis,
      evidence: pyTruthy(failure.evidence) ? failure.evidence : {},
      history: pyTruthy(failure.history) ? failure.history : [],
      expected_failure: Object.hasOwn(failure, 'expected_failure') ? failure.expected_failure : false,
      manual_excluded: Object.hasOwn(failure, 'manual_excluded') ? failure.manual_excluded : false,
      tags: pyTruthy(failure.tags) ? failure.tags : [],
    })
  }
  return defects
}

/** Count stringified values. */
function countValues(values: readonly unknown[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) {
    const key = typeof value === 'string' ? value : pyStr(value)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

/** Pick the item with the highest rank, preserving first occurrence on ties. */
function maxByRank(items: readonly unknown[], rank: (value: string) => number, fallback: string): unknown {
  if (items.length === 0) return fallback
  let best: unknown = items[0]
  let bestRank = rank(typeof best === 'string' ? best : '')
  for (let i = 1; i < items.length; i += 1) {
    const item = items[i]
    const itemRank = rank(typeof item === 'string' ? item : '')
    if (itemRank > bestRank) {
      bestRank = itemRank
      best = item
    }
  }
  return best ?? null
}

/** Build the batch summary section consumed by def-ctx.json. */
function buildBatchSummary(
  failures: readonly JsonRecord[],
  clusters: readonly ClusterRecord[],
  logsDir: string,
  runInfo: JsonRecord,
  projectRoot: string,
  asrStatus: AsrSlice | null | undefined,
  cwd: string,
): JsonRecord {
  const asr = asrStatus ?? {}
  const traceCounts = countValues(failures.map(f => f.trace_status))
  const rootCounts = countValues(failures.map(f => f.target_root_cause))
  const impactCounts = countValues(failures.map((f) => {
    const impact = pyTruthy(f.requirement_impact) ? asRecord(f.requirement_impact) : {}
    return impact.action
  }))
  const requiredSet = new Set<string>()
  const notRequiredSet = new Set<string>()
  for (const failure of failures) {
    if (failure.ci_regression_required === 'required') {
      for (const tc of asArray(failure.regression_tcs)) requiredSet.add(pyStr(tc))
    }
    if (failure.ci_regression_required === 'not_required') {
      for (const tc of asArray(failure.regression_tcs)) notRequiredSet.add(pyStr(tc))
    }
  }
  const requiredTcIds = [...requiredSet].sort()
  const notRequiredTcIds = [...notRequiredSet].sort()
  const historyByTc: JsonRecord = {}
  for (const failure of failures) {
    const key = failure.tc_id === null || failure.tc_id === undefined ? 'null' : pyStr(failure.tc_id)
    historyByTc[key] = pyTruthy(failure.history) ? failure.history : []
  }
  const responsibilityCounts = countValues(failures.map(f =>
    pyTruthy(f.responsibility_class) ? f.responsibility_class : '待确定'))
  const modulePaths = [...new Set(failures
    .map(f => f.module_path)
    .filter(pyTruthy)
    .map(p => pyStr(p)))].sort()

  const targetRootCauseDistribution: JsonRecord = {}
  for (const key of ROOT_CAUSE_VALUES) targetRootCauseDistribution[key] = rootCounts.get(key) ?? 0
  const requirementImpactDistribution: JsonRecord = {}
  for (const key of IMPACT_VALUES) requirementImpactDistribution[key] = impactCounts.get(key) ?? 0
  const responsibilityDistribution: JsonRecord = {}
  for (const key of RESPONSIBILITY_VALUES) responsibilityDistribution[key] = responsibilityCounts.get(key) ?? 0

  return {
    candidate_modules: mergeCandidateModules(failures),
    module_paths: modulePaths,
    responsibility_distribution: responsibilityDistribution,
    evidence: {
      run_json: relToProject(join(logsDir, 'run.json'), projectRoot, cwd),
      console_log: relToProject(join(logsDir, 'console.log'), projectRoot, cwd),
      console_log_status: sliceTextFile(join(logsDir, 'console.log'), 0),
      device_asr_log: relToProject(
        pyTruthy(asr.path) ? pyStr(asr.path) : join(logsDir, 'device_asr.log'),
        projectRoot,
        cwd,
      ),
      device_asr_paths: asArray(asr.paths).map(p => relToProject(pyStr(p), projectRoot, cwd)),
      failure_count: failures.length,
      errored_count: failures.filter(f => f.status === 'errored' || f.status === 'error').length,
      failure_evidence_refs: failures.map((failure) => {
        const tcDirName = pyStrOr(failure.tc_dir_name, '')
        return {
          tc_id: failure.tc_id ?? null,
          api_calls: relToProject(join(logsDir, tcDirName, 'api_calls.jsonl'), projectRoot, cwd),
          assertions: relToProject(join(logsDir, tcDirName, 'assertions.json'), projectRoot, cwd),
          protocol_check: relToProject(join(logsDir, tcDirName, 'protocol_check.log'), projectRoot, cwd),
        }
      }),
    },
    history: {
      total_history_hits: Object.values(historyByTc).reduce<number>((sum, value) => sum + asArray(value).length, 0),
      by_tc: historyByTc,
    },
    severity: maxByRank(failures.map(f => f.severity), defectSeverityRank, 'Minor'),
    def_priority: maxByRank(failures.map(f => f.def_priority), defectPriorityRank, 'P3-Medium'),
    trace_summary: {
      complete: traceCounts.get('complete') ?? 0,
      partial: traceCounts.get('partial') ?? 0,
      missing: traceCounts.get('missing') ?? 0,
    },
    target_root_cause_distribution: targetRootCauseDistribution,
    requirement_impact_distribution: requirementImpactDistribution,
    ci_regression_plan: {
      target_file: 'project/specs/sqt-dr/sqt-dr-2026-001.md',
      target_section: '## 6. ci 回归计划',
      required_tc_ids: requiredTcIds,
      not_required_tc_ids: notRequiredTcIds,
      skipped_reason: requiredTcIds.length > 0 ? null : '未发现可直接纳入 CI 的自动化失败用例',
    },
    kpi_seed: {
      def_total: failures.length,
      trace_complete_count: traceCounts.get('complete') ?? 0,
      trace_partial_count: traceCounts.get('partial') ?? 0,
      trace_missing_count: traceCounts.get('missing') ?? 0,
      target_root_cause_filled_count: failures.filter(f => typeof f.target_root_cause === 'string' && ROOT_CAUSE_VALUES.includes(f.target_root_cause)).length,
      requirement_impact_filled_count: failures.filter((f) => {
        const action = isRecord(f.requirement_impact) ? f.requirement_impact.action : undefined
        return typeof action === 'string' && IMPACT_VALUES.includes(action)
      }).length,
      ci_regression_required_count: requiredTcIds.length,
      closure_ready_count: 0,
      clusters_count: clusters.length,
      run_total: runInfo.total ?? null,
      run_failed: runInfo.failed ?? null,
      run_errored: runInfo.errored ?? null,
    },
  }
}

/** Raised to reproduce `sys.exit(1)` for a missing or unreadable run.json. */
class BuildExitError extends Error {
  readonly exitCode: number
  constructor(exitCode: number, message: string) {
    super(message)
    this.name = 'BuildExitError'
    this.exitCode = exitCode
  }
}

/** Model-facing description of the def-context builder. */
export const description = 'Aggregate auto-test logs, historical defect reports, module candidates, '
  + 'and deterministic classification into def-ctx.json (schema 2.0).'

/** Operation parameters mirroring the original `build_def_context.py` CLI flags. */
export const parameters = {
  logsDir: {
    type: 'string',
    required: true,
    description: 'auto_test/logs/<run_id>/ directory.',
  },
  projectRoot: {
    type: 'string',
    description: 'Project root containing project/ (default .).',
  },
  defectReportsRoot: {
    type: 'string',
    description: 'Historical defect-reports root (default project/tests/defect-reports).',
  },
  sourceRoot: {
    type: 'string',
    description: 'Embedded source root (default project/source/app_src).',
  },
  archDoc: {
    type: 'string',
    description: 'SW-ARCH document path used to record the module mapping source.',
  },
  sysReqDoc: {
    type: 'string',
    description: 'SYS-REQ document path for DEF → TC → SYS-REQ traceability.',
  },
  tc: {
    type: 'string',
    description: 'Comma-separated TC ids to process; empty processes all failed/errored cases.',
  },
  startDefSeq: {
    type: 'integer',
    description: 'Override DEF start sequence; 0 scans history automatically.',
  },
  sqtTcDir: {
    type: 'string',
    description: 'SQT-TC document directory for Meta-table priorities (default project/specs/sqt-tc).',
  },
  sqtTpPath: {
    type: 'string',
    description: 'SQT-TP document path (accepted for CLI parity; unused).',
  },
  out: {
    type: 'string',
    description: 'Output JSON file path; "-" writes to stdout (default -).',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print the JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Build the def-ctx payload. */
function buildContextData(args: Args, cwd: string): JsonRecord {
  const projectRoot = resolve(cwd, args.projectRoot ?? '.')
  const logsDir = resolvePath(projectRoot, args.logsDir, cwd)
  const defectReportsRoot = resolvePath(projectRoot, args.defectReportsRoot ?? 'project/tests/defect-reports', cwd)
  const sourceRoot = resolvePath(projectRoot, args.sourceRoot ?? 'project/source/app_src', cwd)
  const archDoc = resolvePath(projectRoot, args.archDoc ?? 'project/specs/sw-arch/sw-arch-tlc25-2026.md', cwd)
  const sysReqIndex = loadSysReqIndex(projectRoot, args.sysReqDoc ?? '', cwd)
  const tcFilter = parseCsv(args.tc ?? '')

  const sqtTcDir = args.sqtTcDir || 'project/specs/sqt-tc'
  const tcMetaMap = parseSqtTcMeta(resolvePath(projectRoot, sqtTcDir, cwd))

  const runJsonPath = join(logsDir, 'run.json')
  const runData = loadJson(runJsonPath)
  if (!pyTruthy(runData)) throw new BuildExitError(1, `ERROR: run.json 不存在或不可读: ${runJsonPath}`)
  if (!isRecord(runData)) throw new TypeError(`'${errorTypeName(runData)}' object has no attribute 'get'`)

  const casesAll = asArray(runData.cases).filter(isRecord)
  let imei: unknown = pyTruthy(runData.imei) ? runData.imei : ''
  let productKey: unknown = pyTruthy(runData.product_key) ? runData.product_key : ''
  for (const testCase of casesAll) {
    const tcDirName = pyTruthy(testCase.tc_dir_name)
      ? pyStr(testCase.tc_dir_name)
      : (pyTruthy(testCase.log_dir) ? pyStr(testCase.log_dir) : '')
    if (!tcDirName) continue
    const apiCalls = loadJsonl(join(logsDir, tcDirName, 'api_calls.jsonl'))
    for (const call of apiCalls) {
      const req = asRecord(call.req)
      const resp = asRecord(call.resp)
      const data = asRecord(resp.data)
      if (pyTruthy(data)) {
        if (!pyTruthy(imei) && pyTruthy(data.imei)) imei = data.imei
        if (!pyTruthy(productKey) && pyTruthy(data.product_key)) productKey = data.product_key
      }
      if (pyTruthy(req) && !pyTruthy(imei) && pyTruthy(req.imei)) imei = req.imei
      if (pyTruthy(imei) && pyTruthy(productKey)) break
    }
    if (pyTruthy(imei) && pyTruthy(productKey)) break
  }

  const runInfo: JsonRecord = {
    run_id: runData.run_id ?? null,
    started: runData.started ?? null,
    finished: runData.finished ?? null,
    duration: runData.duration ?? null,
    imei,
    product_key: productKey,
    total: runData.total ?? null,
    passed: runData.passed ?? null,
    failed: runData.failed ?? null,
    errored: runData.errored ?? null,
    skipped: runData.skipped ?? null,
  }

  const versionInfo = extractVersion(projectRoot)
  const year = currentYear()
  const runAsrStatus = sliceDeviceAsr(join(logsDir, 'device_asr.log'), runInfo.started, runInfo.finished, 15)

  const failures: JsonRecord[] = []
  const nonDefCases = buildNonDefCases(casesAll)
  const consoleLogPath = join(logsDir, 'console.log')
  for (const testCase of casesAll) {
    const status = testCase.status
    if (!(typeof status === 'string' && VALID_FAILURE_STATUS.has(status))) continue
    const tcId = pyTruthy(testCase.tc_id)
      ? pyStr(testCase.tc_id)
      : (pyTruthy(testCase.case_id) ? pyStr(testCase.case_id) : '')
    if (tcFilter.size > 0 && !tcFilter.has(tcId)) continue
    const tcDirName = pyTruthy(testCase.tc_dir_name)
      ? pyStr(testCase.tc_dir_name)
      : (pyTruthy(testCase.log_dir) ? pyStr(testCase.log_dir) : '')
    const tcDir = join(logsDir, tcDirName)
    const apiCalls = loadJsonl(join(tcDir, 'api_calls.jsonl'))
    const assertionsRaw = loadJson(join(tcDir, 'assertions.json'))
    const assertions = Array.isArray(assertionsRaw) ? assertionsRaw.filter(isRecord) : []
    const titleClean = cleanCaseTitle(testCase.title)
    const [cmdHex, kws] = extractProbeKeywords(apiCalls, assertions, titleClean)
    const candidates = probeModules(sourceRoot, cmdHex, kws, 5, archDoc, cwd)
    const signature = extractErrorSignature(testCase, assertions)
    const history = scanHistory(defectReportsRoot, tcId)
    const scen = findScenarioInFeatures(
      logsDir,
      join(projectRoot, 'project', 'tests'),
      tcId,
      tcDirName,
      titleClean,
      cwd,
    )
    const consoleInfo = sliceConsole(consoleLogPath, tcId, 25)
    const protocolCheck = sliceTextFile(join(tcDir, 'protocol_check.log'), 80)
    const executionBoundary = scenarioExecutionBoundary(assertions, scen.scenario_steps)
    const compactCalls = apiCalls.map((call) => {
      const resp = asRecord(call.resp)
      return {
        seq: call.seq ?? null,
        ts: call.ts ?? null,
        service: call.service ?? null,
        method: call.method ?? null,
        path: call.path ?? null,
        req: call.req ?? null,
        resp_success: resp.success ?? null,
        resp_message: resp.message ?? null,
        resp_data: isRecord(resp.data) ? resp.data : null,
        resp_data_summary: summarizeData(resp.data ?? null),
        latency_ms: call.latency_ms ?? null,
        http_status: call.http_status ?? null,
      }
    })
    failures.push({
      tc_id: tcId,
      tc_dir_name: tcDirName,
      status,
      title: titleClean,
      duration: testCase.duration ?? null,
      error: Object.hasOwn(testCase, 'error') ? (testCase.error ?? null) : '',
      scenario_file: scen.scenario_file,
      scenario_line: scen.scenario_line,
      scenario_name: scen.scenario_name,
      scenario_steps: scen.scenario_steps,
      tags: scen.tags,
      cmd_hex: cmdHex ?? null,
      extracted_keywords: kws,
      evidence: {
        console_slice: pyTruthy(consoleInfo.slice) ? consoleInfo.slice : '',
        console_log_status: consoleInfo,
        api_calls: compactCalls,
        assertions,
        failing_step_name: executionBoundary.failing_step_name ?? null,
        execution_boundary: executionBoundary,
        protocol_check: protocolCheck,
        device_asr: sliceFailureDeviceAsr(
          logsDir,
          tcDirName,
          runAsrStatus,
          runInfo.started,
          runInfo.finished,
          30,
        ),
      },
      history,
      history_count: history.length,
      candidate_modules: candidates,
      error_signature: signature,
      cluster_id: null,
    })
  }

  const startDefSeqArg = args.startDefSeq ?? 0
  const nextDefSeq = pyTruthy(startDefSeqArg)
    ? pyInt(args.startDefSeq)
    : allocateDefSeq(defectReportsRoot, year, failures.length, pyStrOr(runInfo.run_id, 'unknown'))
  const { clusters, defIdMap } = clusterFailures(failures, nextDefSeq)
  for (const failure of failures) {
    if (!pyTruthy(failure.def_id)) failure.def_id = defIdMap[pyStrOr(failure.tc_id, '')] ?? ''
    attachDefReportSections(failure, defectReportsRoot, projectRoot, cwd)
    suggestSeverity(failure, tcMetaMap)
    enrichFailureForFeedback(failure, sysReqIndex)
  }
  enrichClusters(clusters, failures)
  const asrStatus = aggregateAsrStatusFromFailures(logsDir, failures, runAsrStatus, 15)
  const defects = buildDefects(failures, clusters)
  const batch = buildBatchSummary(failures, clusters, logsDir, runInfo, projectRoot, asrStatus, cwd)

  return {
    generated_at: nowStr('%Y-%m-%d %H:%M:%S'),
    run: runInfo,
    version: versionInfo,
    asr_log_status: asrStatus,
    candidate_modules: batch.candidate_modules,
    evidence: batch.evidence,
    non_def_cases: nonDefCases,
    failures,
    clusters,
    defects,
  }
}

/**
 * Run the def-context builder.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output or status line, and structured context.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  let contextData: JsonRecord
  try {
    contextData = buildContextData(args, cwd)
  } catch (error) {
    if (error instanceof BuildExitError) return { exitCode: error.exitCode, output: error.message }
    return { exitCode: 2, output: `ERROR: 构建上下文异常: ${errorTypeName(error)}: ${errorMessage(error)}` }
  }
  const payload = JSON.stringify(contextData, null, args.pretty === true ? 2 : undefined)
  const out = args.out ?? '-'
  if (out === '-') return { exitCode: 0, output: payload, data: contextData }
  try {
    const outPath = resolve(cwd, out)
    writeFileSync(outPath, `${payload}\n`, 'utf8')
    const failures = asArray(contextData.failures)
    const clusters = asArray(contextData.clusters)
    const defects = asArray(contextData.defects)
    return {
      exitCode: 0,
      output: `def-ctx written: ${outPath}  (failures=${failures.length}, clusters=${clusters.length}, defects=${defects.length})`,
      data: contextData,
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
