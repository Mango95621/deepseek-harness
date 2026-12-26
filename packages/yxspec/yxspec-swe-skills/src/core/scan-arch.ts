/**
 * Merged SW-ARCH scan, validation, registry, gate-check, and task-ledger operations.
 *
 * Consolidates the near-identical `scan_arch.py` family from `yxspec-swe-arch`,
 * `yxspec-swe-arch-if`, `yxspec-swe-coding-do`, and `yxspec-swe-coding-plan`.
 * Variant-specific differences are selected with the optional `variant` parameter;
 * the default (`canonical`) matches `yxspec-swe-arch/scripts/scan_arch.py` plus the
 * additive `mapping_shard_parallel` layer inference.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/scan-arch
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** JSON object record with dynamic keys. */
type JsonRecord = Record<string, unknown>

/** Supported script-family variants. */
const VARIANTS = [
  'canonical', 'swe-arch', 'docgen', 'judge', 'freeze', 'mapping-shard',
  'coding-do', 'coding-plan', 'arch-if', 'swe-arch-if',
] as const

/** Top-level subcommands. */
const COMMANDS = [
  'task', 'parse-baseline-modules', 'code-inventory', 'coverage-gap',
  'mapping-build-skeleton', 'describe', 'mapping-validate', 'mapping-crosscheck',
  'analyze-impl-status', 'impl-recall', 'quality-decisions-table',
  'mapping-preview-render', 'mapping-review-render', 'mapping-divergence',
  'contract-evidence-prescan', 'arch-if-contract-build', 'contract-registry-build',
  'registry-consistency-check', 'arch-if-consistency-check', 'contract-slice',
  'api-id-plan', 'api-id-validate', 'sw-if-plan-validate', 'shared-types-classify',
  'shared-types-validate', 'list-modules', 'extract-common', 'layout-check',
  'assemble-plan', 'freeze-interfaces', 'gate-check',
] as const

/** Task-ledger subcommands. */
const TASK_COMMANDS = [
  'session-open', 'session-close', 'row-add', 'row-update', 'plan-record', 'integrity-check',
] as const

/** Model-facing description of the merged scan-arch operation. */
export const description = 'SW-ARCH mapping/contract validation, code inventory, registry build, '
  + 'architecture-interface consistency checks, gate checks, and task-ledger management; '
  + 'select the subcommand with `command` and the source family with `variant`.'

/** Operation parameters mirroring the union of the scan_arch.py CLI flags across variants. */
export const parameters = {
  command: {
    type: 'string',
    enum: COMMANDS,
    required: true,
    description: 'Subcommand to run.',
  },
  variant: {
    type: 'string',
    enum: VARIANTS,
    description: 'Source script family variant; defaults to canonical swe-arch behavior.',
  },
  taskCommand: {
    type: 'string',
    enum: TASK_COMMANDS,
    description: 'Nested task subcommand when command=task.',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
  json: {
    oneOf: [{ type: 'string' }, { type: 'boolean' }],
    description: 'Boolean JSON-output switch, or the JSON path argument for describe.',
  },
  out: {
    type: 'string',
    description: 'Output file path.',
  },
  file: {
    type: 'string',
    description: 'Task ledger markdown file (task subcommands).',
  },
  baselineDoc: { type: 'string', description: 'Baseline SW-ARCH document path.' },
  sourceRoot: { type: 'string', description: 'Application source root.' },
  featuresDir: {
    type: 'array',
    items: { type: 'string' },
    description: 'Features source directory (repeatable in canonical variants).',
  },
  commonDir: {
    type: 'array',
    items: { type: 'string' },
    description: 'Common source directory (repeatable in canonical variants).',
  },
  sdkDir: {
    type: 'array',
    items: { type: 'string' },
    description: 'Prebuilt SDK/framework header directory (repeatable).',
  },
  sdkModule: {
    type: 'array',
    items: { type: 'string' },
    description: 'Explicit SDK module NAME=PATH entries (repeatable).',
  },
  baselineModulesJson: { type: 'string', description: 'Baseline modules JSON path.' },
  codeInventoryJson: { type: 'string', description: 'Code inventory JSON path.' },
  root: { type: 'string', description: 'Repository root for relative paths.' },
  srs: { type: 'string', description: 'SW-SRS document path.' },
  baselineArch: { type: 'string', description: 'Baseline SW-ARCH document path.' },
  force: { type: 'boolean', description: 'Overwrite existing output files.' },
  mapping: { type: 'string', description: 'mod-swr-mapping.json path.' },
  thresholdConfidence: { type: 'number', description: 'Confidence warning threshold.' },
  fix: { type: 'boolean', description: 'Auto-fix module_action values in mapping.' },
  requireImplStatus: { type: 'boolean', description: 'Hard-gate missing impl_status.' },
  requireArchComplete: { type: 'boolean', description: 'Hard-gate incomplete architecture fields.' },
  arch: { type: 'string', description: 'SW-ARCH document path.' },
  codeInventory: { type: 'string', description: 'code-module-inventory.json path.' },
  termsFile: { type: 'string', description: 'Custom tech-term YAML path.' },
  thresholdExisting: { type: 'number', description: 'Implementation coverage threshold for existing.' },
  thresholdPartial: { type: 'number', description: 'Implementation coverage threshold for partial.' },
  symbolsJson: { type: 'string', description: 'Symbol index cache JSON path.' },
  symbolsOut: { type: 'string', description: 'Write symbol index cache to this path.' },
  baselineSwArch: { type: 'string', description: 'Baseline SW-ARCH document for evidence prescan.' },
  srcRoot: { type: 'string', description: 'Application source root for scanning.' },
  swArch: { type: 'string', description: 'SW-ARCH document path.' },
  frameworkPreview: { type: 'string', description: 'framework-preview markdown path.' },
  specId: { type: 'string', description: 'Project spec id.' },
  confirmedAt: { type: 'string', description: 'Freeze confirmation timestamp.' },
  baseContract: { type: 'string', description: 'Existing contract JSON for merge input.' },
  archIfContract: { type: 'string', description: 'sw-arch-if-contract.json path.' },
  archModulesJson: { type: 'string', description: 'sw-arch-modules.json path.' },
  archModules: { type: 'string', description: '.arch_modules.json path.' },
  ifIndex: { type: 'string', description: 'SW-IF INDEX path.' },
  ifDir: { type: 'string', description: 'SW-IF-MOD directory path.' },
  appSrcDir: { type: 'string', description: 'Application source root for header probing.' },
  sharedTypes: { type: 'string', description: 'sw-shared-types.md path.' },
  sharedTypesClassify: { type: 'string', description: 'sw-shared-types-classify.json path.' },
  uiBusinessContract: { type: 'string', description: 'UI business contract JSON path.' },
  workspaceRoot: { type: 'string', description: 'Workspace root for UI contract path resolution.' },
  registry: { type: 'string', description: 'sw-contract-registry JSON path.' },
  swifDir: { type: 'string', description: 'SW-IF directory path.' },
  modules: { type: 'string', description: 'Module list string or JSON file path depending on command.' },
  moduleId: { type: 'string', description: 'Target module id (MOD-NNN).' },
  module: { type: 'string', description: 'Alias module id or single SW-IF filename.' },
  archFile: { type: 'string', description: 'SW-ARCH main document path.' },
  srsFile: { type: 'string', description: 'SW-SRS main document path.' },
  implicitSwrSrs: { type: 'string', description: 'Implicit software SRS document path.' },
  ifFile: { type: 'string', description: 'SW-IF INDEX path.' },
  projectPath: { type: 'string', description: 'Project source path.' },
  archCommon: { type: 'string', description: '.arch_common.json path.' },
  outDir: { type: 'string', description: 'Output directory.' },
  modulesJson: { type: 'string', description: 'Module list JSON path or output JSON path.' },
  start: { type: 'number', description: 'Explicit starting API number.' },
  blockSize: { type: 'number', description: 'Reserved API id block size per module.' },
  allocationJson: { type: 'string', description: 'API id allocation JSON path.' },
  swIfPlan: { type: 'string', description: 'sw-if-plan.json path.' },
  plan: { type: 'string', description: 'sw-if-plan.json path.' },
  contract: { type: 'string', description: 'Contract JSON path.' },
  moduleAction: { type: 'string', description: 'Module action filter (comma separated).' },
  includeSection14Coimpl: { type: 'boolean', description: 'Include section 14 co-impl modules.' },
  spec: { type: 'string', description: 'Spec id override.' },
  phase: { type: 'string', enum: ['pre', 'post-arch', 'post-if', 'full'], description: 'layout-check phase.' },
  allowNoIfMod: { type: 'boolean', description: 'Allow missing IF-MOD files in layout-check.' },
  strict: { type: 'boolean', description: 'Accepted layout-check strict flag.' },
  decisionFile: { type: 'string', description: 'assemble-plan decision JSON path.' },
  paramsFile: { type: 'string', description: 'assemble-plan params JSON path.' },
  action: { type: 'string', description: 'Task action or freeze action.' },
  dryRun: { type: 'boolean', description: 'Freeze interfaces dry-run mode.' },
  noIntegrate: { type: 'boolean', description: 'Skip Freeze new-module integration.' },
  planDir: { type: 'string', description: 'Coding plan directory.' },
  swSrs: { type: 'string', description: 'SW-SRS glob pattern.' },
  sweReview: { type: 'string', description: 'SWE.1 review report glob pattern.' },
  includeSharedTypes: { type: 'boolean', description: 'Enable G6 shared-types gate.' },
  swSharedTypes: { type: 'string', description: 'sw-shared-types.md path.' },
  swSharedTypesClassify: { type: 'string', description: 'classify JSON path.' },
  stage: { type: 'string', description: 'Task stage description.' },
  title: { type: 'string', description: 'Task stage title.' },
  orchestrationCommand: { type: 'string', description: 'Task session command label.' },
  codeBaseline: { type: 'string', description: 'Session code baseline.' },
  moduleScope: { type: 'string', description: 'Session module scope.' },
  sessionId: { type: 'string', description: 'Task session id.' },
  result: { type: 'string', description: 'Task session result.' },
  planned: { type: 'string', description: 'Session planned modules.' },
  done: { type: 'string', description: 'Session done modules.' },
  skipped: { type: 'string', description: 'Session skipped modules.' },
  failed: { type: 'string', description: 'Session failed modules.' },
  notes: { type: 'string', description: 'Task notes.' },
  id: { type: 'string', description: 'Task row id.' },
  name: { type: 'string', description: 'Task row name.' },
  type: { type: 'string', description: 'Task row type.' },
  verify: { type: 'string', description: 'Task row verification method.' },
  model: { type: 'string', description: 'Task row model.' },
  startedAt: { type: 'string', description: 'Start timestamp.' },
  finishedAt: { type: 'string', description: 'Finish timestamp.' },
  status: { type: 'string', enum: ['done', 'in_progress', 'skipped', 'failed'], description: 'Task row status.' },
  batchId: { type: 'string', description: 'Planning batch id.' },
  slotCount: { type: 'string', description: 'Planning slot count.' },
  modelMix: { type: 'string', description: 'Planning model mix.' },
  plannedAt: { type: 'string', description: 'Planning timestamp.' },
  planDuration: { type: 'string', description: 'Planning duration label.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Effective script variant after alias resolution. */
type Variant = 'canonical' | 'freeze' | 'mapping-shard' | 'coding-do' | 'coding-plan' | 'arch-if'

/** Per-run execution context with collected output lines. */
interface Runtime {
  readonly cwd: string
  readonly variant: Variant
  readonly lines: string[]
  data?: unknown
}

/** Exit codes mirroring the original script's contract. */
const EXIT = {
  SUCCESS: 0,
  INVALID_ARGS: 1,
  FILE_NOT_FOUND: 2,
  IMPL_STATUS_MISSING: 5,
  BASELINE_FROZEN_VIOLATION: 7,
} as const

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce a value to a JSON object record, defaulting to an empty object. */
function rec(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/** Coerce a value to an array, defaulting to an empty array. */
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Python truthiness for JSON-like values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === true) return true
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Python str() rendering for output messages. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return pyRepr(value)
}

/** Python repr() rendering for output messages. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    const escaped = value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    return `'${escaped}'`
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, entry]) => `${pyRepr(key)}: ${pyRepr(entry)}`).join(', ')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** String coercion matching Python's `str(value)` for report formatting. */
function strv(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return pyStr(value)
  return fallback
}

/** Extract a trimmed string field from a record. */
function text(record: JsonRecord, key: string, fallback = ''): string {
  const value = record[key]
  return value === null || value === undefined ? fallback : strv(value, fallback)
}

/** Extract an object field from a record. */
function obj(record: JsonRecord, key: string): JsonRecord {
  return rec(record[key])
}

/** Strip given characters from both ends of a string (Python str.strip(chars)). */
function stripChars(value: string, chars: string): string {
  let start = 0
  let end = value.length
  while (start < end && chars.includes(value[start] ?? '')) start += 1
  while (end > start && chars.includes(value[end - 1] ?? '')) end -= 1
  return value.slice(start, end)
}

/** Escape regex metacharacters (Python re.escape equivalent). */
function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Splits text into lines like Python str.splitlines(). */
function pySplitLines(value: string): string[] {
  if (value.length === 0) return []
  const parts = value.split(/\r\n|\r|\n/)
  if (value.endsWith('\n') || value.endsWith('\r')) parts.pop()
  return parts
}

/** Sort strings by Python default code-point ordering. */
function sortStrings(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Number formatting with Python's `%` style fixed decimals. */
function fixed(value: number, digits: number): string {
  return value.toFixed(digits)
}

/** Python round() approximation (half away from zero for the common positive cases). */
function pyRound(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/** Current local timestamp formatted as `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Derive a session id from a timestamp. */
function sessionIdFrom(ts: string): string {
  return 'S' + ts.replace(/-/g, '').replace(/:/g, '').replace(/ /g, '-')
}

/** Parse a `YYYY-MM-DD HH:mm:ss` timestamp in local time. */
function parseTimestamp(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim())
  if (match === null) throw new Error(`time data '${value}' does not match format '%Y-%m-%d %H:%M:%S'`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  return new Date(year, month - 1, day, hour, minute, second).getTime()
}

/** Human-readable duration between two timestamps. */
function duration(start: string, end: string): string {
  const seconds = Math.trunc((parseTimestamp(end) - parseTimestamp(start)) / 1000)
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const sec = seconds % 60
  let out = `${h}h ${m}m ${sec}s`
  if (out.startsWith('0h ')) out = out.slice(3)
  if (out.startsWith('0m ')) out = out.slice(3)
  return out || '0s'
}

/** Serialize JSON-compatible values with Python's compact separators. */
function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Serialize JSON with Python's indent=2 formatting when pretty is requested. */
function jsonText(value: unknown, pretty = false): string {
  return pretty ? JSON.stringify(value, null, 2) : pyJsonCompact(value)
}

/** Append one printed line to runtime output. */
function printLine(rt: Runtime, line: string): void {
  rt.lines.push(line)
}

/** Append one stderr line to runtime output. */
function printErr(rt: Runtime, line: string): void {
  rt.lines.push(line)
}

/** Emit a task result JSON payload and return its exit code. */
function emitTask(rt: Runtime, payload: JsonRecord, asJson = false, rc: number = EXIT.SUCCESS): number {
  printLine(rt, jsonText(payload, asJson))
  rt.data = payload
  return rc
}

/** Resolve a path argument against the runtime working directory. */
function resolvePath(cwd: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path)
}

/** Convert a path to POSIX display text. */
function posixPath(path: string): string {
  return path.replace(/\\/g, '/')
}

/** Normalize path display text like Python `Path` stringification. */
function normPathText(path: string): string {
  return posixPath(path)
}

/** Atomic UTF-8 text write with a same-directory temporary file. */
function atomicWriteText(cwd: string, targetPath: string, content: string): void {
  const target = resolvePath(cwd, targetPath)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch (_cleanupError) {
      // Best-effort cleanup; rethrow the original write error.
    }
    throw error
  }
}

/** Read a UTF-8 text file if it exists, else return null. */
function readTextIfExists(cwd: string, path: string): string | null {
  const abs = resolvePath(cwd, path)
  if (!existsSync(abs)) return null
  return readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read and parse a JSON file, returning null on missing/unreadable input. */
function readJsonFile(cwd: string, path: string | null | undefined): unknown {
  if (!path) return null
  const abs = resolvePath(cwd, path)
  if (!existsSync(abs)) return null
  const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'))
  return parsed
}

/** Check whether a path exists. */
function pathExists(cwd: string, path: string): boolean {
  return path.length > 0 && existsSync(resolvePath(cwd, path))
}

/** Check whether a path is a directory. */
function pathIsDir(cwd: string, path: string): boolean {
  try {
    return statSync(resolvePath(cwd, path)).isDirectory()
  } catch (_error) {
    return false
  }
}

/** Check whether a path is a file. */
function pathIsFile(cwd: string, path: string): boolean {
  if (path.length === 0) return false
  try {
    return statSync(resolvePath(cwd, path)).isFile()
  } catch (_error) {
    return false
  }
}

/** Read directory entries sorted by name, or return an empty list on failure. */
function readDirSorted(absDir: string): string[] {
  try {
    return sortStrings(readdirSync(absDir))
  } catch (_error) {
    return []
  }
}

/** Convert a glob pattern containing `*`, `?`, `[...]` to a RegExp. */
function globToRegExp(pattern: string): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*'
        i += 1
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close === -1) {
        out += '\\['
      } else {
        const cls = pattern.slice(i + 1, close)
        out += `[${cls.startsWith('!') ? `^${cls.slice(1)}` : cls}]`
        i = close
      }
    } else {
      out += escapeRe(ch)
    }
  }
  return new RegExp(`${out}$`)
}

/**
 * List paths matching a glob pattern relative to the working directory.
 * Supports wildcards in each path segment and `**` across segments.
 * @param cwd - workspace root.
 * @param pattern - POSIX-style glob pattern.
 * @returns matching display paths sorted lexicographically.
 */
function globPaths(cwd: string, pattern: string): string[] {
  if (!pattern) return []
  const absolute = isAbsolute(pattern)
  const normalized = posixPath(absolute ? pattern : pattern.replace(/^\.\//, ''))
  const segments = normalized.split('/').filter(segment => segment.length > 0)
  const results: string[] = []

  const walk = (absDir: string, displayParts: string[], index: number): void => {
    if (index >= segments.length) {
      results.push((absolute ? '/' : '') + displayParts.join('/'))
      return
    }
    const segment = segments[index] ?? ''
    if (segment === '**') {
      const entries = readDirSorted(absDir)
      for (const name of entries) {
        const childAbs = join(absDir, name)
        if (pathIsDir(cwd, childAbs)) {
          walk(childAbs, [...displayParts, name], index)
        }
      }
      walk(absDir, displayParts, index + 1)
      return
    }
    if (!/[*?[]/.test(segment)) {
      const childAbs = join(absDir, segment)
      if (existsSync(childAbs)) walk(childAbs, [...displayParts, segment], index + 1)
      return
    }
    const matcher = globToRegExp(segment)
    for (const name of readDirSorted(absDir)) {
      if (matcher.test(name)) {
        walk(join(absDir, name), [...displayParts, name], index + 1)
      }
    }
  }

  walk(absolute ? '/' : cwd, [], 0)
  return sortStrings(results)
}

/** Recursively list all paths under an absolute directory, sorted lexicographically. */
function rglobEntries(absDir: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const name of readDirSorted(dir)) {
      const child = join(dir, name)
      let isDir = false
      try {
        isDir = statSync(child).isDirectory()
      } catch (_error) {
        continue
      }
      out.push(child)
      if (isDir) visit(child)
    }
  }
  visit(absDir)
  return sortStrings(out)
}

/** Recursively collect files whose basename matches a glob pattern. */
function rglobFiles(cwd: string, dir: string, pattern: string = '*'): string[] {
  const absDir = resolvePath(cwd, dir)
  if (!pathIsDir(cwd, absDir)) return []
  const matcher = globToRegExp(pattern)
  return rglobEntries(absDir).filter((entry) => {
    if (!pathIsFile(cwd, entry)) return false
    return matcher.test(basename(entry))
  })
}

/** Fetch a match object at index 1 or later with an empty-string fallback. */
function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? ''
}

/** Run `re.search` semantics against a fresh copy of the regex. */
function regexSearch(pattern: RegExp, value: string): RegExpExecArray | null {
  return new RegExp(pattern.source, pattern.flags.replace(/g/g, '')).exec(value)
}

/** Run `re.match` semantics (anchored at position 0). */
function regexMatch(pattern: RegExp, value: string): RegExpExecArray | null {
  const flags = pattern.flags.replace(/g/g, '')
  const anchored = new RegExp(`^(?:${pattern.source})`, flags)
  return anchored.exec(value)
}

/** Run `re.finditer` semantics and return all matches. */
function regexFindAll(pattern: RegExp, value: string): RegExpExecArray[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return [...value.matchAll(new RegExp(pattern.source, flags))]
}

/** Count newlines before an index and return a 1-based line number. */
function lineAt(textValue: string, index: number): number {
  let count = 1
  for (let i = 0; i < index && i < textValue.length; i += 1) {
    if (textValue[i] === '\n') count += 1
  }
  return count
}

/** Join markdown cell stripping helper matching Python `_clean_md_cell`. */
function cleanMdCell(value: unknown): string {
  let out = strv(value).trim()
  out = stripChars(out, '*').trim()
  out = stripChars(out, '`').trim()
  return out
}

/** Split one markdown table row into cleaned cells; separator rows return empty. */
function splitMdRow(line: string): string[] {
  const stripped = line.trim()
  if (!stripped.startsWith('|') || !stripped.endsWith('|')) return []
  const cells = stripChars(stripped, '|').split('|').map(cleanMdCell)
  if (cells.length > 0 && cells.filter(cell => cell.length > 0).every(cell => /^[-\s]*$/.test(cell))) {
    return []
  }
  return cells
}

/** Parse markdown table rows keyed by lowercased headers. */
function parseMarkdownTableRows(tableText: string): JsonRecord[] {
  const rows: JsonRecord[] = []
  let headers: string[] | null = null
  for (const raw of pySplitLines(tableText)) {
    const cells = splitMdRow(raw)
    if (cells.length === 0) continue
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell.trim()))) continue
    if (headers === null) {
      headers = cells.map(cell => cell.trim().toLowerCase())
      continue
    }
    while (cells.length < headers.length) cells.push('')
    const row: JsonRecord = {}
    for (let i = 0; i < headers.length; i += 1) row[headers[i] ?? ''] = cells[i] ?? ''
    rows.push(row)
  }
  return rows
}

/** Extract a `yxspec:block` semantic block body. */
function extractSemanticBlock(textValue: string, blockName: string): string {
  const pattern = new RegExp(
    `<!--\\s*yxspec:block:${escapeRe(blockName)}\\s*-->(.*?)<!--\\s*yxspec:endblock:${escapeRe(blockName)}\\s*-->`,
    'is',
  )
  const match = pattern.exec(textValue)
  return match === null ? '' : group(match, 1)
}

/** Extract a `yxspec:table` table body after its marker. */
function extractTableAfterMarker(textValue: string, tableName: string): string {
  const pattern = new RegExp(
    `<!--\\s*yxspec:table:${escapeRe(tableName)}\\s*-->(.*?)(?=<!--\\s*yxspec:(?:table:|endblock:)|$)`,
    'is',
  )
  const match = pattern.exec(textValue)
  return match === null ? '' : group(match, 1)
}

/** Add reverse dependency edges for each caller entry. */
function withReverseDeps(deps: Record<string, JsonRecord[]>): [Record<string, JsonRecord[]>, Record<string, JsonRecord[]>] {
  const rev: Record<string, JsonRecord[]> = {}
  for (const caller of Object.keys(deps)) {
    for (const item of deps[caller] ?? []) {
      const callee = text(item, 'callee_id')
      const list = rev[callee] ?? (rev[callee] = [])
      list.push({ caller_id: caller, kind: text(item, 'kind') })
    }
  }
  return [deps, rev]
}

/** Build module entries from an arch-if contract. */
function contractModules(contract: unknown): Record<string, JsonRecord> {
  const mods: Record<string, JsonRecord> = {}
  if (!isRecord(contract)) return mods
  for (const raw of arr(contract.modules)) {
    const item = rec(raw)
    const mid = text(item, 'module_id') || text(item, 'id')
    if (!mid) continue
    const action = text(item, 'module_action') || text(item, 'baseline_action') || text(item, 'action')
    const derivedRaw = item.primary_swrs
    let parentReq = '无'
    if (typeof derivedRaw === 'string') parentReq = derivedRaw || '无'
    else if (Array.isArray(derivedRaw)) parentReq = derivedRaw.map(pyStr).join(', ') || '无'
    mods[mid] = {
      id: mid,
      name: text(item, 'module_name') || text(item, 'name'),
      parent: text(item, 'parent_module') || text(item, 'parent') || '无',
      baseline_action: action,
      duty: text(item, 'responsibility') || text(item, 'one_liner') || text(item, 'action_reason'),
      parent_req: parentReq,
      layer: text(item, 'layer') || modLayer(mid),
    }
  }
  return mods
}

/** Build dependency entries from an arch-if contract. */
function contractDeps(contract: unknown): [Record<string, JsonRecord[]>, Record<string, JsonRecord[]>] {
  const deps: Record<string, JsonRecord[]> = {}
  if (!isRecord(contract)) return [{}, {}]
  const cmc = obj(contract, 'cross_module_contract')
  for (const raw of arr(cmc.dependencies)) {
    const item = rec(raw)
    const caller = text(item, 'caller_module') || text(item, 'caller') || text(item, 'caller_id')
    const callee = text(item, 'callee_module') || text(item, 'callee') || text(item, 'callee_id')
    if (!caller || !callee) continue
    const key = caller.trim()
    const list = deps[key] ?? (deps[key] = [])
    list.push({
      callee_id: callee.trim(),
      callee_name: text(item, 'callee_name'),
      kind: text(item, 'type') || text(item, 'kind') || 'API',
      note: text(item, 'reason') || text(item, 'note'),
      derived_from: item.derived_from ?? [],
    })
  }
  return withReverseDeps(deps)
}

/** Parse module rows from the `module_catalog` semantic block. */
function semanticModules(archText: string): Record<string, JsonRecord> {
  const block = extractSemanticBlock(archText, 'module_catalog')
  if (!block) return {}
  const table = extractTableAfterMarker(block, 'module_catalog') || block
  const mods: Record<string, JsonRecord> = {}
  for (const row of parseMarkdownTableRows(table)) {
    const midRaw = text(row, 'module_id') || text(row, '模块id')
    const midMatch = /MOD-\d{3}/.exec(midRaw)
    if (!midMatch) continue
    const mid = midMatch[0]
    if (mid in mods) continue
    let parent: string | null = text(row, 'parent') || text(row, 'parent_module') || text(row, '父模块')
    if (!parent || parent === '—' || parent === '-' || parent === '–' || parent === '无') parent = null
    mods[mid] = {
      id: mid,
      name: text(row, 'module_name') || text(row, '模块名称') || text(row, '模块名'),
      parent,
      baseline_action: text(row, 'module_action') || text(row, 'baseline_action'),
      duty: text(row, 'responsibility') || text(row, '职责'),
      parent_req: text(row, '父需求 id') || text(row, 'derived_from') || text(row, 'parent_req'),
      layer: text(row, 'layer') || text(row, '层级') || modLayer(mid),
    }
  }
  return mods
}

/** Parse dependencies from the `cross_module_contract` semantic block. */
function semanticDeps(archText: string): [Record<string, JsonRecord[]>, Record<string, JsonRecord[]>] {
  const block = extractSemanticBlock(archText, 'cross_module_contract')
  if (!block) return [{}, {}]
  const table = extractTableAfterMarker(block, 'dependencies') || block
  const col = (row: JsonRecord, ...substrs: string[]): string => {
    for (const key of Object.keys(row)) {
      const lower = key.trim().toLowerCase()
      for (const sub of substrs) {
        if (lower.includes(sub)) {
          const value = strv(row[key]).trim()
          if (value) return value
        }
      }
    }
    return ''
  }
  const deps: Record<string, JsonRecord[]> = {}
  for (const row of parseMarkdownTableRows(table)) {
    const caller = col(row, 'caller', '调用方')
    const callee = col(row, 'callee', '被调用方')
    if (!caller || !callee) continue
    const callerMatch = /MOD-\d{3}/.exec(caller)
    const calleeMatch = /MOD-\d{3}/.exec(callee)
    if (!callerMatch || !calleeMatch) continue
    const key = callerMatch[0]
    const list = deps[key] ?? (deps[key] = [])
    list.push({
      callee_id: calleeMatch[0],
      callee_name: '',
      kind: col(row, 'type', '接口类型', '类型') || 'API',
      note: col(row, 'reason', '依赖说明', '说明'),
      derived_from: col(row, 'derived_from'),
    })
  }
  return withReverseDeps(deps)
}

/** Parse dependency tables identified by header aliases. */
function tableDepsByHeaders(archText: string): [Record<string, JsonRecord[]>, Record<string, JsonRecord[]>] {
  const deps: Record<string, JsonRecord[]> = {}
  const lines = pySplitLines(archText)
  let i = 0
  while (i < lines.length) {
    const cells = splitMdRow(lines[i] ?? '')
    const headerLower = cells.map(cell => cell.toLowerCase())
    if (cells.length > 0
      && headerLower.some(h => ['调用方模块id', '调用方', 'caller_module', 'caller'].includes(h))
      && headerLower.some(h => ['被调用方模块id', '被调用方', 'callee_module', 'callee'].includes(h))) {
      const headers = headerLower
      let j = i + 1
      if (j < lines.length && splitMdRow(lines[j] ?? '').length === 0) j += 1
      while (j < lines.length) {
        const rowCells = splitMdRow(lines[j] ?? '')
        if (rowCells.length === 0) break
        while (rowCells.length < headers.length) rowCells.push('')
        const row: JsonRecord = {}
        for (let k = 0; k < headers.length; k += 1) row[headers[k] ?? ''] = rowCells[k] ?? ''
        const caller = text(row, '调用方模块id') || text(row, '调用方') || text(row, 'caller_module') || text(row, 'caller')
        const callee = text(row, '被调用方模块id') || text(row, '被调用方') || text(row, 'callee_module') || text(row, 'callee')
        const callerMatch = /MOD-\d{3}/.exec(caller)
        const calleeMatch = /MOD-\d{3}/.exec(callee)
        if (callerMatch && calleeMatch) {
          const key = callerMatch[0]
          const list = deps[key] ?? (deps[key] = [])
          list.push({
            callee_id: calleeMatch[0],
            callee_name: '',
            kind: text(row, '接口类型') || text(row, 'type') || text(row, 'kind') || 'API',
            note: text(row, '依赖说明') || text(row, 'reason') || text(row, 'note'),
          })
        }
        j += 1
      }
      i = j
    } else {
      i += 1
    }
  }
  return withReverseDeps(deps)
}

/**
 * Parse modules from contract, semantic block, then baseline tables.
 * @param archText - SW-ARCH markdown text.
 * @param contract - optional arch-if contract.
 * @param shard - enable mapping-shard layer inference.
 * @returns parsed module map and source label.
 */
function parseModulesSemantic(
  archText: string,
  contract?: unknown,
  shard = false,
): [Record<string, JsonRecord>, string] {
  let mods = contractModules(contract)
  if (Object.keys(mods).length > 0) return [mods, 'contract']
  mods = semanticModules(archText)
  if (Object.keys(mods).length > 0) return [mods, 'semantic_block']
  const parsed = parseBaselineModulesSemantic(archText, shard)
  if (Object.keys(parsed[0]).length > 0) return [parsed[0], 'table_headers']
  return [{}, 'none']
}

/** Parse dependencies from contract, semantic block, then header-driven tables. */
function parseDepsSemantic(archText: string, contract?: unknown): [Record<string, JsonRecord[]>, Record<string, JsonRecord[]>, string] {
  let [deps, rev] = contractDeps(contract)
  if (Object.keys(deps).length > 0) return [deps, rev, 'contract']
  const semantic = semanticDeps(archText)
  deps = semantic[0]
  rev = semantic[1]
  if (Object.keys(deps).length > 0) return [deps, rev, 'semantic_block']
  const headerDeps = tableDepsByHeaders(archText)
  deps = headerDeps[0]
  rev = headerDeps[1]
  if (Object.keys(deps).length > 0) return [deps, rev, 'table_headers']
  return [{}, {}, 'none']
}

/**
 * Derive layer from MOD-NNN range.
 * @param modId - module id.
 * @returns logical layer or empty/UNKNOWN value.
 */
export function modLayer(modId: string): string {
  const parts = modId.split('-')
  const n = Number(parts[1])
  if (!Number.isFinite(n)) return ''
  for (const [lo, hi, layer] of LAYER_BY_RANGE) {
    if (n >= lo && n <= hi) return layer
  }
  return 'UNKNOWN'
}

/** SWR heading regex. */
const SPEC_TOK = '[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*?'
const DEP_ROW_RE = new RegExp(
  `^\\|\\s*(?:SW-ARCH-${SPEC_TOK}-)?(MOD-\\d{3})\\s+([^\\|]+?)\\s*\\|\\s*(?:SW-ARCH-${SPEC_TOK}-)?(MOD-\\d{3})\\s+([^\\|]+?)\\s*\\|`
  + '\\s*([^\\|]+?)\\s*\\|\\s*([^\\|]+?)\\s*\\|',
  'm',
)
const IF_INDEX_ROW_RE = new RegExp(
  `^\\|\\s*(?:\\*\\*)?(?:SW-IF-${SPEC_TOK}-IF-)?API(\\d{3,4})(?:\\*\\*)?\\s*\\|`
  + '\\s*(?:\\*\\*)?(?:~~)?([A-Za-z_][A-Za-z0-9_]*)(?:~~)?(?:\\*\\*)?\\s*\\|'
  + '\\s*[^\\|]+?\\s*\\|'
  + '\\s*(?:\\*\\*)?(MOD-\\d{3})(?:\\*\\*)?\\s*\\|',
  'm',
)
const LAYER_BY_RANGE: Array<[number, number, string]> = [
  [1, 26, 'APP'],
  [27, 36, 'SRV'],
  [37, 57, 'HAL_DRV'],
  [58, 58, 'BSP'],
]
const SRS_HEADING_RE = new RegExp(
  `^####\\s+SW-SRS-${SPEC_TOK}-(SWR-(?:FUN|SAF|PERF|RES|IF)-\\d{4})\\s*[：:]\\s*(.+)$`,
  'm',
)
const SRS_DOMAIN_RE = /^##\s+[45]\.\d+\s+(.+)$/
const FC_ID_RE = /(FC-\d+)/
const RANGE_NOTATION_RE = /SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4}\s*[~～-]\s*\d{4}/g
const SWR_ID_RE = /SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4}/
const CAT_ORDER: Record<string, number> = { FUN: 0, SAF: 1, PERF: 2, RES: 3, IF: 4 }
const SECTION_6X_RE = /^###\s+6\.([1-4])\s+([A-Z/]+)/gm
const MODULE_ID_RE = /^MOD-\d{3}$/

/** Extract module catalog from baseline tables using heading/header semantics. */
function buildLayerFromAssembly(archText: string): Record<string, string> {
  const layerMap: Record<string, string> = {}
  let asm: Record<string, JsonRecord>
  try {
    asm = parseAssemblySequence(archText)
  } catch (_error) {
    return layerMap
  }
  for (const name of arr(obj(asm, 'fw_main').order)) layerMap[strv(name)] = 'SRV'
  for (const name of arr(obj(asm, 'app_main').order)) layerMap[strv(name)] = 'APP'
  return layerMap
}

/**
 * Parse SW-ARCH §5.1.3 assembly sequence.
 * @param archText - SW-ARCH markdown text.
 * @returns app_main and fw_main assembly sequence records.
 */
export function parseAssemblySequence(archText: string): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {
    app_main: { file: '', function: '', order: [] },
    fw_main: { file: '', function: '', order: [] },
  }
  const start = regexSearch(/^####\s+5\.1\.3\s/m, archText)
  if (start === null) return out
  const tail = archText.slice(start.index + start[0].length)
  const endMatch = regexSearch(/^####\s+5\.1\.[4-9]\s/m, tail)
  const end = start.index + start[0].length + (endMatch === null ? tail.length : endMatch.index)
  const section = archText.slice(start.index, end)

  const func = regexSearch(/FUNC\s+装配序列\s*[（(]([^）)]+)[）)]\s*[:：]\s*\n(.+?)(?=APP\s+装配序列|^```|$)/ms, section)
  if (func !== null) {
    const loc = group(func, 1).trim()
    if (loc.includes('::')) {
      const first = loc.split('::')[0] ?? ''
      const rest = loc.slice(loc.indexOf('::') + 2)
      obj(out, 'fw_main').file = first.trim()
      obj(out, 'fw_main').function = rest.trim()
    }
    const fwOrder = arr(obj(out, 'fw_main').order)
    for (const m of regexFindAll(/#\d+\s+(\w+)/g, group(func, 2))) {
      fwOrder.push(group(m, 1))
    }
  }
  const app = regexSearch(/APP\s+装配序列\s*[（(]([^）)]+)[）)]\s*[:：]\s*\n(.+?)(?=^```|^\*\*顺序约束|^###|$)/ms, section)
  if (app !== null) {
    const loc = group(app, 1).trim()
    if (loc.includes('::')) {
      const first = loc.split('::')[0] ?? ''
      const rest = loc.slice(loc.indexOf('::') + 2)
      obj(out, 'app_main').file = first.trim()
      obj(out, 'app_main').function = rest.trim()
    }
    const appOrder = arr(obj(out, 'app_main').order)
    for (const m of regexFindAll(/#\d+\s+(\w+)/g, group(app, 2))) {
      appOrder.push(group(m, 1))
    }
  }
  return out
}

/**
 * Expand SWR range notation into ordered unique SWR ids.
 * @param value - text containing SWR ids or ranges.
 * @returns ordered unique SWR ids.
 */
export function expandSwrRange(value: string): string[] {
  const out: string[] = []
  for (const m of regexFindAll(/SWR-(FUN|SAF|PERF|RES|IF)-(\d{4})\s*[~～-]\s*(\d{4})/g, value)) {
    const cat = group(m, 1)
    const a = Number(group(m, 2))
    const b = Number(group(m, 3))
    for (let i = a; i <= b; i += 1) out.push(`SWR-${cat}-${String(i).padStart(4, '0')}`)
  }
  for (const m of regexFindAll(/SWR-(FUN|SAF|PERF|RES|IF)-(\d{4})(?!\s*[~～-]\s*\d)/g, value)) {
    out.push(`SWR-${group(m, 1)}-${group(m, 2)}`)
  }
  const seen = new Set<string>()
  const res: string[] = []
  for (const sid of out) {
    if (!seen.has(sid)) {
      seen.add(sid)
      res.push(sid)
    }
  }
  return res
}

/** Parse §6.x module rows with parent requirement references. */
function parseArchSection6x(archText: string): Record<string, JsonRecord[]> {
  const result: Record<string, JsonRecord[]> = {}
  const mStart = regexSearch(/^##\s+6\.\s/m, archText)
  const mEnd = regexSearch(/^##\s+7\.\s/m, archText)
  if (mStart === null || mEnd === null) return result
  const section = archText.slice(mStart.index, mEnd.index)
  const headings = regexFindAll(SECTION_6X_RE, section)
  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i]
    if (h === undefined) continue
    const subIdx = group(h, 1)
    const layer = group(h, 2)
    const label = `6.${subIdx} ${layer}`
    const s = h.index + h[0].length
    const e = i + 1 < headings.length ? (headings[i + 1]?.index ?? section.length) : section.length
    const sub = section.slice(s, e)
    const rows: JsonRecord[] = []
    let preqIdx: number | null = null
    for (const line of sub.split('\n')) {
      const lineS = line.trim()
      if (!lineS.startsWith('|')) continue
      const cells = lineS.split('|').map(cell => cell.trim())
      if (cells.length < 3) continue
      if (cells.filter(cell => cell).every(cell => /^:?-{2,}:?$/.test(cell))) continue
      if (preqIdx === null && cells.some(cell =>
        cell.includes('父需求') || cell.toLowerCase().includes('parent_req') || cell.toLowerCase().includes('derived_from'))) {
        for (let ci = 0; ci < cells.length; ci += 1) {
          const cell = cells[ci] ?? ''
          if (cell.includes('父需求') || cell.toLowerCase().includes('parent_req') || cell.toLowerCase().includes('derived_from')) {
            preqIdx = ci
            break
          }
        }
        continue
      }
      const firstCell = cells[1] ?? ''
      const modMatch = /(MOD-\d{3})/.exec(firstCell)
      if (!modMatch) continue
      const modId = modMatch[1] ?? ''
      const parentReq = preqIdx !== null && preqIdx < cells.length
        ? cells[preqIdx] ?? ''
        : cells[cells.length - 2] ?? ''
      const truncated = /\(共\s*\d+\s*条\)/.test(parentReq)
      const ids = new Set(expandSwrRange(parentReq))
      rows.push({
        mod_id: modId,
        parent_req_raw: parentReq,
        swr_ids: [...ids],
        truncated,
        line: lineS,
      })
    }
    if (rows.length > 0) result[label] = rows
  }
  return result
}

/**
 * Allocate the lowest unused MOD-NNN id.
 * @param usedIds - already used module ids.
 * @returns next free module id.
 */
export function allocateNextModId(usedIds: Iterable<string>): string {
  const used = new Set<number>()
  for (const mid of usedIds) {
    if (MODULE_ID_RE.test(mid)) used.add(Number(mid.split('-')[1]))
  }
  let n = 1
  while (used.has(n)) n += 1
  return `MOD-${String(n).padStart(3, '0')}`
}

/** Sort module ids by trailing numeric suffix. */
function sortModIds(ids: Iterable<string>): string[] {
  return sortStrings(new Set(ids)).sort((a, b) => {
    const ma = /(\d+)$/.exec(a)
    const mb = /(\d+)$/.exec(b)
    if (ma && mb) return Number(ma[1]) - Number(mb[1])
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/** Extract dependency rows from the legacy §7.3 section. */
const DEP_ROW_RE_FALLBACK = DEP_ROW_RE

/** Check whether a line is a markdown heading. */
function isHeading(line: string): [number, string] | null {
  const match = regexMatch(/^(#{1,6})\s+(.+?)\s*$/, line.trim())
  if (match === null) return null
  return [group(match, 1).length, group(match, 2).trim()]
}

/** Check whether text contains any term (case-insensitive). */
function hasAnyTerm(value: string, terms: readonly string[]): boolean {
  const lower = (value || '').toLowerCase()
  return terms.some(term => lower.includes(term.toLowerCase()))
}

/** Whether a row is a markdown table separator. */
function isSeparatorRow(cells: readonly string[]): boolean {
  if (cells.length === 0) return false
  for (const cell of cells) {
    const compact = (cell || '').replace(/ /g, '').replace(/:/g, '')
    if (!compact || /[^-=]/.test(compact)) return false
  }
  return true
}

/** One markdown table block with heading context. */
interface MarkdownTable {
  start_line: number
  end_line: number
  heading: string
  heading_level: number
  header: string[]
  rows: string[][]
  text: string
}

/** Iterate markdown tables with their enclosing heading and line ranges. */
function iterMarkdownTables(value: string): MarkdownTable[] {
  const lines = pySplitLines(value)
  const tables: MarkdownTable[] = []
  let currentHeading = ''
  let currentHeadingLevel = 0
  let i = 0
  while (i < lines.length) {
    const heading = isHeading(lines[i] ?? '')
    if (heading !== null) {
      currentHeadingLevel = heading[0]
      currentHeading = heading[1]
      i += 1
      continue
    }
    if (!(lines[i] ?? '').trim().startsWith('|')) {
      i += 1
      continue
    }
    const start = i
    const tableLines: string[] = []
    while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) {
      tableLines.push(lines[i] ?? '')
      i += 1
    }
    let parsedRows = tableLines.map(splitMdRow)
    parsedRows = parsedRows.filter(row => row.length > 0)
    if (parsedRows.length === 0) continue
    const header = parsedRows[0] ?? []
    const rows = parsedRows.slice(1).filter(row => !isSeparatorRow(row))
    tables.push({
      start_line: start,
      end_line: i,
      heading: currentHeading,
      heading_level: currentHeadingLevel,
      header,
      rows,
      text: tableLines.join('\n'),
    })
  }
  return tables
}

/** Locate the module-id column in a header row. */
function moduleIdColumn(header: readonly string[]): number | null {
  for (let idx = 0; idx < header.length; idx += 1) {
    const h = (header[idx] ?? '').trim().toLowerCase().replace(/ /g, '').replace(/_/g, '').replace(/-/g, '')
    if (['模块id', 'moduleid', 'modid', 'mod'].includes(h)) return idx
    if ((h.includes('模块') && h.includes('id')) || (h.includes('module') && h.includes('id'))) return idx
  }
  return null
}

/** Find the first header index matching any predicate. */
function findHeaderIndex(header: readonly string[], predicates: Array<(h: string) => boolean>): number | null {
  for (let idx = 0; idx < header.length; idx += 1) {
    const h = (header[idx] ?? '').trim().toLowerCase()
    if (predicates.some(pred => pred(h))) return idx
  }
  return null
}

/** Whether a header row has a module-name column (mapping-shard also accepts 模块名). */
function headerHasModuleName(header: readonly string[], shard: boolean): boolean {
  const predicates: Array<(h: string) => boolean> = [
    h => h.includes('名称'),
    h => h.includes('name'),
  ]
  if (shard) predicates.unshift(h => h.includes('模块名'))
  return findHeaderIndex(header, predicates) !== null
}

/** Whether a header row has module-catalog fields. */
function headerHasModuleCatalogFields(header: readonly string[]): boolean {
  return findHeaderIndex(header, [
    h => h.includes('baseline'),
    h => h.includes('action'),
    h => h.includes('职责'),
    h => h.includes('duty'),
    h => h.includes('responsibil'),
  ]) !== null
}

const MODULE_CATALOG_HEADING_TERMS = [
  '模块清单', '模块列表', '模块表', 'module list', 'module catalog', 'module table',
  'software module list', 'software module catalog',
]
const MODULE_NON_CATALOG_HEADING_TERMS = [
  'allocation', 'status', 'reserved', 'reservation', '分配', '预留', '占用',
]
const REFERENCE_HEADING_TERMS = ['依赖', 'dependency', '追溯', 'trace', '装配', 'assembly']
const REFERENCE_EXCLUDED_HEADING_TERMS = ['sw-ddd', 'detail design', 'detailed design', '详细设计']
const MODULE_TABLE_ACTIONS = new Set(['retain', 'evolve', 'new', 'deprecated', 'reuse', 'remove'])
const MOD_ID_TOKEN_RE = /\bMOD-\d{3}\b/g
const MOD_ID_RANGE_RE = /\bMOD-(\d{3})\s*(?:~|～|-)\s*(?:MOD-)?(\d{3})\b/g

/** Whether a markdown table is a module catalog table. */
function isModuleCatalogTable(table: MarkdownTable, shard: boolean): boolean {
  if (hasAnyTerm(table.heading, REFERENCE_HEADING_TERMS)) return false
  if (hasAnyTerm(table.heading, MODULE_NON_CATALOG_HEADING_TERMS)) return false
  const modCol = moduleIdColumn(table.header)
  const hasCatalogHeading = hasAnyTerm(table.heading, MODULE_CATALOG_HEADING_TERMS)
  const hasCatalogHeader = headerHasModuleName(table.header, shard)
    && headerHasModuleCatalogFields(table.header)
  if (modCol === null) return false
  return hasCatalogHeading || hasCatalogHeader
}

/** Extract all MOD-NNN ids including range notation. */
function extractModIdsWithRanges(value: string): Set<string> {
  const ids = new Set<string>()
  for (const match of regexFindAll(MOD_ID_TOKEN_RE, value || '')) ids.add(match[0])
  for (const match of regexFindAll(MOD_ID_RANGE_RE, value || '')) {
    const start = Number(group(match, 1))
    const end = Number(group(match, 2))
    if (start > end) continue
    for (let n = start; n <= end; n += 1) ids.add(`MOD-${String(n).padStart(3, '0')}`)
  }
  return ids
}

/**
 * Whether a table is a legacy module table.
 * @param table - parsed markdown table.
 * @param shard - whether mapping-shard header aliases are enabled.
 * @returns true for legacy module tables.
 */
export function isLegacyModuleTable(table: MarkdownTable, shard: boolean): boolean {
  if (hasAnyTerm(table.heading, REFERENCE_HEADING_TERMS)) return false
  if (hasAnyTerm(table.heading, MODULE_CATALOG_HEADING_TERMS)) return true
  return moduleIdColumn(table.header) !== null
    && headerHasModuleName(table.header, shard)
    && headerHasModuleCatalogFields(table.header)
}

/** Infer layer from a markdown heading. */
function layerFromHeading(heading: string): string {
  const lower = (heading || '').toLowerCase()
  const tokens = new Set(lower.split(/[^a-z0-9]+/).filter(token => token.length > 0))
  if (tokens.has('app')) return 'APP'
  if (tokens.has('srv') || tokens.has('func')) return 'SRV'
  if (tokens.has('hal') || tokens.has('drv') || tokens.has('driver')) return 'HAL_DRV'
  if (tokens.has('bsp')) return 'BSP'
  if ((heading || '').includes('应用')) return 'APP'
  if ((heading || '').includes('服务') || (heading || '').includes('功能')) return 'SRV'
  if ((heading || '').includes('驱动')) return 'HAL_DRV'
  return 'UNKNOWN'
}

/** Normalize a baseline layer/ownership cell value (mapping-shard variant). */
function normLayerValue(raw: unknown): string {
  const value = strv(raw).trim()
  if (!value || ['—', '-', '–', '无', '/'].includes(value)) return ''
  const seg = (value.split('/').pop() ?? '').trim().toLowerCase()
  if (!seg) return ''
  const alias: Record<string, string> = {
    app: 'APP', application: 'APP',
    framework: 'SRV', func: 'SRV', srv: 'SRV', service: 'SRV',
    dal: 'HAL_DRV', hal: 'HAL_DRV', drv: 'HAL_DRV', driver: 'HAL_DRV',
    hal_drv: 'HAL_DRV', 硬件抽象: 'HAL_DRV', 驱动: 'HAL_DRV',
    bsp: 'BSP', aclib: 'BSP', '3th': 'BSP', 板级支持包: 'BSP',
  }
  if (seg in alias) return alias[seg] ?? ''
  if (seg.includes('app') || seg.includes('应用')) return 'APP'
  if (seg.includes('framework') || seg.includes('srv') || seg.includes('func') || seg.includes('服务')) return 'SRV'
  if (seg.includes('hal') || seg.includes('drv') || seg.includes('dal') || seg.includes('驱动')) return 'HAL_DRV'
  if (seg.includes('bsp') || seg.includes('aclib') || seg.includes('3th')) return 'BSP'
  return ''
}

/** Parse baseline module catalog tables into module entries and table line ranges. */
function parseBaselineModulesSemantic(archText: string, shard = false): [Record<string, JsonRecord>, Array<[number, number]>] {
  const asmLayers = buildLayerFromAssembly(archText)
  const mods: Record<string, JsonRecord> = {}
  const moduleTableRanges: Array<[number, number]> = []
  for (const table of iterMarkdownTables(archText)) {
    if (!isModuleCatalogTable(table, shard)) continue
    moduleTableRanges.push([table.start_line, table.end_line])
    const header = table.header
    let modIdx = moduleIdColumn(header)
    if (modIdx === null) modIdx = 0
    const nameIdx = findHeaderIndex(header, [h => h.includes('名称'), h => h.includes('name')])
    const parentIdx = findHeaderIndex(header, [
      h => h.includes('父模块'),
      h => h.includes('parent') && !h.includes('requirement') && !h.includes('req'),
    ])
    const actionIdx = findHeaderIndex(header, [
      h => h.includes('baseline'),
      h => h.includes('status'),
      h => h.includes('action'),
      h => h.includes('状态'),
    ])
    const dutyIdx = findHeaderIndex(header, [
      h => h.includes('职责'),
      h => h.includes('duty'),
      h => h.includes('responsibil'),
    ])
    const parentReqIdx = findHeaderIndex(header, [
      h => h.includes('父需求'),
      h => h.includes('parent requirement'),
      h => h.includes('parent_req'),
      h => h.includes('derived_from'),
    ])
    const layerIdx = shard
      ? findHeaderIndex(header, [
        h => h.includes('所属侧'),
        h => h === '层' || h === '层级' || h === '架构层级',
        h => h.includes('layer'),
      ])
      : null

    for (const cells of table.rows) {
      if (modIdx >= cells.length) continue
      const midMatch = regexSearch(MOD_ID_TOKEN_RE, cells[modIdx] ?? '')
      if (midMatch === null) continue
      const mid = midMatch[0]
      if (mid in mods) continue
      const cell = (idx: number | null, fallback = ''): string =>
        (idx !== null && idx < cells.length ? (cells[idx] ?? '').trim() : fallback)
      let name = cell(nameIdx)
      if (!name && modIdx === 0 && cells.length > 1) name = (cells[1] ?? '').trim()
      if (!name) name = mid
      const col3 = cells.length > 2 ? (cells[2] ?? '').trim() : ''
      let parent: string | null = parentIdx === null ? null : cell(parentIdx, '')
      let action = cell(actionIdx)
      let duty = cell(dutyIdx)
      let preq = cell(parentReqIdx)
      if (!action) action = MODULE_TABLE_ACTIONS.has(col3) ? col3 : ''
      if (parent === null && cells.length >= 6 && !MODULE_TABLE_ACTIONS.has(col3)) {
        parent = col3
      }
      if (parent === '—' || parent === '-' || parent === '–' || parent === '') parent = null
      if (!duty) {
        if (MODULE_TABLE_ACTIONS.has(col3) && cells.length > 3) duty = (cells[3] ?? '').trim()
        else if (cells.length > 4) duty = (cells[4] ?? '').trim()
      }
      if (!preq) {
        if (MODULE_TABLE_ACTIONS.has(col3) && cells.length > 4) preq = (cells[4] ?? '').trim()
        else if (cells.length > 5) preq = (cells[5] ?? '').trim()
      }
      const layer = asmLayers[name]
        || (shard ? normLayerValue(cell(layerIdx)) : '')
        || layerFromHeading(table.heading)
      mods[mid] = {
        id: mid,
        name,
        parent,
        baseline_action: action,
        duty,
        parent_req: preq,
        layer,
      }
    }
  }
  return [mods, moduleTableRanges]
}

/**
 * Extract module rows from semantic blocks or §6 tables.
 * @param archText - SW-ARCH markdown text.
 * @param _shard - accepted for variant parity; module fallback parsing is unchanged.
 * @returns module records keyed by MOD-NNN.
 */
export function parseModules(archText: string, _shard = false): Record<string, JsonRecord> {
  const semMods = semanticModules(archText)
  if (Object.keys(semMods).length > 0) {
    const asmLayers = buildLayerFromAssembly(archText)
    for (const mid of Object.keys(semMods)) {
      const mod = semMods[mid] ?? {}
      const name = text(mod, 'name')
      mod.layer = asmLayers[name] || text(mod, 'layer') || modLayer(mid)
    }
    return semMods
  }
  const mStart = regexSearch(/^##\s+6\.\s/m, archText)
  const mEnd = regexSearch(/^##\s+7\.\s/m, archText)
  if (mStart === null || mEnd === null) throw new Error('SW-ARCH 找不到 §6 或 §7 边界')
  const section = archText.slice(mStart.index, mEnd.index)
  const asmLayers = buildLayerFromAssembly(archText)
  const midKeys = ['模块id', 'module_id']
  const nameKeys = ['模块名', 'module_name', '模块名称']
  const actionKeys = ['module_action', 'baseline_action', '动作']
  const parentKeys = ['parent_module', 'parent', '父模块']
  const dutyKeys = ['职责', 'responsibility', 'duty']
  const preqKeys = ['父需求 id', 'derived_from', 'parent_req']
  const layerKeys = ['层级', 'layer', '架构层级']
  const cellOf = (row: JsonRecord, keys: readonly string[]): string => {
    for (const key of keys) {
      const value = text(row, key).trim()
      if (value) return value
    }
    return ''
  }
  const mods: Record<string, JsonRecord> = {}
  for (const tableInfo of iterMarkdownTables(section)) {
    const dictRows = parseMarkdownTableRows(tableInfo.text)
    if (dictRows.length === 0) continue
    if (!cellOf(dictRows[0] ?? {}, midKeys)) continue
    for (const row of dictRows) {
      const midRaw = cellOf(row, midKeys)
      if (!midRaw) continue
      const midMatch = /MOD-\d{3}/.exec(midRaw)
      if (!midMatch) continue
      const mid = midMatch[0]
      const name = cellOf(row, nameKeys)
      if (!name || name === '模块名称' || name === 'Module Name') continue
      let parent: string | null = cellOf(row, parentKeys)
      if (parent === '—' || parent === '-' || parent === '–' || parent === '无' || parent === '') parent = null
      if (mid in mods) continue
      const layer = asmLayers[name] || cellOf(row, layerKeys) || modLayer(mid)
      mods[mid] = {
        id: mid,
        name,
        parent,
        baseline_action: cellOf(row, actionKeys),
        duty: cellOf(row, dutyKeys),
        parent_req: cellOf(row, preqKeys),
        layer,
      }
    }
  }
  return mods
}

/**
 * Extract dependencies from the semantic block or legacy §7.3 fallback.
 * @param archText - SW-ARCH markdown text.
 * @returns forward and reverse dependency maps.
 */
export function parseDeps(archText: string): [Record<string, JsonRecord[]>, Record<string, JsonRecord[]>] {
  const [semantic, semanticRev] = semanticDeps(archText)
  if (Object.keys(semantic).length > 0) return [semantic, semanticRev]
  const mStart = regexSearch(/^###\s+7\.3\s/m, archText)
  if (mStart === null) return [{}, {}]
  const mEnd = regexSearch(/^###\s+7\.[4-9]\s/m, archText.slice(mStart.index + mStart[0].length))
  const end = mStart.index + mStart[0].length + (mEnd === null ? archText.length - (mStart.index + mStart[0].length) : mEnd.index)
  const section = archText.slice(mStart.index, end)
  const deps: Record<string, JsonRecord[]> = {}
  for (const m of regexFindAll(DEP_ROW_RE_FALLBACK, section)) {
    const callerId = group(m, 1).trim()
    const callerName = group(m, 2).trim()
    const calleeId = group(m, 3).trim()
    const calleeName = group(m, 4).trim()
    const kind = group(m, 5).trim()
    const note = group(m, 6).trim()
    void callerName
    const list = deps[callerId] ?? (deps[callerId] = [])
    list.push({ callee_id: calleeId, callee_name: calleeName, kind, note })
  }
  return withReverseDeps(deps)
}

/**
 * Count API rows per module in an IF INDEX.
 * @param ifIndexText - SW-IF INDEX markdown text.
 * @returns per-module API count, prefixes, and functions.
 */
export function parseIfIndex(ifIndexText: string): Record<string, JsonRecord> {
  const perMod: Record<string, { count: number; prefixes: Set<string>; apis: string[] }> = {}
  const add = (midRaw: unknown, fnRaw: unknown): void => {
    const mid = strv(midRaw).trim()
    const fn = strv(fnRaw)
    if (!mid || !fn) return
    const entry = perMod[mid] ?? (perMod[mid] = { count: 0, prefixes: new Set(), apis: [] })
    if (entry.apis.includes(fn)) return
    entry.count += 1
    entry.apis.push(fn)
    const pfxMatch = /^([a-z][a-z0-9]*_[a-z0-9]+_)/.exec(fn)
    if (pfxMatch) entry.prefixes.add(pfxMatch[1] ?? '')
  }
  for (const m of regexFindAll(IF_INDEX_ROW_RE, ifIndexText)) {
    add(group(m, 3), group(m, 2))
  }
  try {
    for (const row of parseApiTableRows(ifIndexText, 'sw-if-index')) {
      add(row.module_id, row.function)
    }
  } catch (_error) {
    // Legacy parse failures are ignored, matching the original try/except.
  }
  const out: Record<string, JsonRecord> = {}
  for (const mid of Object.keys(perMod)) {
    const entry = perMod[mid]
    if (entry === undefined) continue
    out[mid] = { count: entry.count, prefixes: sortStrings(entry.prefixes), apis: entry.apis }
  }
  return out
}

/** Load a JSON payload, returning an empty object on missing/null input. */
function loadJsonPayload(cwd: string, pathValue: string | null | undefined): unknown {
  if (!pathValue) return {}
  const parsed: unknown = JSON.parse(readFileSync(resolvePath(cwd, pathValue), 'utf8'))
  return parsed
}

/** Unwrap a payload's `modules` map or return the payload itself. */
function jsonModules(payload: unknown): unknown {
  if (isRecord(payload) && 'modules' in payload) return payload.modules
  return payload
}

/**
 * Load module entries from a JSON payload path.
 * @param cwd - workspace root.
 * @param pathValue - JSON path.
 * @returns module record.
 */
export function loadJsonModules(cwd: string, pathValue: string | null | undefined): JsonRecord {
  return rec(jsonModules(loadJsonPayload(cwd, pathValue)))
}

/** Load an existing module catalog from a mapping file. */
function loadExistingModuleCatalog(cwd: string, pathValue: string | null | undefined): JsonRecord {
  if (!pathValue) return {}
  const abs = resolvePath(cwd, pathValue)
  if (!existsSync(abs)) return {}
  try {
    const payload: unknown = JSON.parse(readFileSync(abs, 'utf8'))
    const catalog = isRecord(payload) ? payload.module_catalog : {}
    return rec(catalog)
  } catch (_error) {
    return {}
  }
}

/** Compute reserved MOD ids from baseline payload and existing catalog. */
function reservedModIdsFromPayloads(baselinePayload: unknown, existingCatalog: unknown): Set<string> {
  const baselineModules = rec(jsonModules(baselinePayload))
  const reserved = new Set<string>(Object.keys(baselineModules))
  for (const key of ['referenced_mod_ids', 'reserved_mod_ids']) {
    const values = isRecord(baselinePayload) ? baselinePayload[key] : []
    if (Array.isArray(values)) {
      for (const v of values) {
        if (MODULE_ID_RE.test(String(v))) reserved.add(String(v))
      }
    }
  }
  if (isRecord(existingCatalog)) {
    for (const mid of Object.keys(existingCatalog)) {
      if (MODULE_ID_RE.test(mid)) reserved.add(mid)
    }
    for (const entry of Object.values(existingCatalog)) {
      if (isRecord(entry) && MODULE_ID_RE.test(strv(entry.id))) reserved.add(strv(entry.id))
    }
  }
  return reserved
}

/** Build a module catalog merging baseline modules, code inventory, and existing catalog. */
function buildModuleCatalog(
  baselinePayload: unknown,
  codeInventoryPayload: unknown,
  existingCatalog?: JsonRecord | null,
): JsonRecord {
  const baselineModules = rec(jsonModules(baselinePayload))
  const codeInventory = rec(jsonModules(codeInventoryPayload))
  const catalog: JsonRecord = {}
  for (const [mid, entry] of Object.entries(existingCatalog ?? {})) {
    if (MODULE_ID_RE.test(mid) && isRecord(entry)) catalog[mid] = { ...entry }
  }
  const usedIds = reservedModIdsFromPayloads(baselinePayload, catalog)
  const existingCodeTypes = new Set(['independent', 'submodule', 'common_srv'])
  for (const mid of Object.keys(baselineModules).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))) {
    const mod = rec(baselineModules[mid])
    const inv = rec(codeInventory[mid])
    const codeType = text(inv, 'type')
    const codeIdentity = text(inv, 'code_identity')
    const meaningfulCodeIdentity = ['existing_mod', 'reserved_macro_only', 'internal_component'].includes(codeIdentity)
      ? codeIdentity : null
    const parentModule = mod.parent || inv.parent_module
    const entry: JsonRecord = {
      id: mid,
      name: text(mod, 'name'),
      layer: text(mod, 'layer') || modLayer(mid),
      parent_module: parentModule ?? null,
      module_action: 'retain',
      id_source: 'baseline',
      code_status: meaningfulCodeIdentity
        ?? (existingCodeTypes.has(codeType) ? 'existing_mod' : (codeType || 'unknown')),
      source_dir: inv.dir ?? null,
      duty: text(mod, 'duty'),
    }
    if (codeIdentity) {
      entry.code_identity = codeIdentity
      entry.identity_evidence = inv.identity_evidence ?? {}
    }
    if (mod.module_id_macro) entry.module_id_macro = mod.module_id_macro
    if (entry.parent_module === '—' || entry.parent_module === '-' || entry.parent_module === '–' || entry.parent_module === '') {
      entry.parent_module = null
    }
    catalog[mid] = entry
    usedIds.add(mid)
  }
  const candidates = Object.keys(codeInventory).sort()
    .map(key => ({ key, item: rec(codeInventory[key]) }))
    .filter(({ key, item }) => key.startsWith('CANDIDATE:') && text(item, 'type') === 'candidate_new_module')
  for (const { item: cand } of candidates) {
    const mid = allocateNextModId(usedIds)
    usedIds.add(mid)
    catalog[mid] = {
      id: mid,
      name: text(cand, 'name'),
      layer: text(cand, 'layer') || 'APP',
      parent_module: cand.parent_module ?? null,
      module_action: 'new',
      new_type: text(cand, 'new_type') || 'split_from_parent',
      id_source: 'allocated_gap',
      code_status: 'internal_component',
      capability: cand.capability ?? null,
      reuse_source: cand.reuse_source ?? [],
      evidence: cand.evidence ?? [],
      duty: text(cand, 'duty'),
    }
  }
  return catalog
}

/** Resolve a variant alias to its behavioral mode. */
function resolveVariant(raw: string | undefined): Variant {
  switch (raw) {
    case 'freeze':
      return 'freeze'
    case 'mapping-shard':
      return 'mapping-shard'
    case 'coding-do':
      return 'coding-do'
    case 'coding-plan':
      return 'coding-plan'
    case 'arch-if':
    case 'swe-arch-if':
      return 'arch-if'
    default:
      return 'canonical'
  }
}

/** Whether the variant matches the older coding-do/coding-plan copies. */
function isLegacyCoding(variant: Variant): boolean {
  return variant === 'coding-do' || variant === 'coding-plan'
}

/** Whether the variant is the arch-if copy. */
function isArchIf(variant: Variant): boolean {
  return variant === 'arch-if'
}

/** Whether the variant is the mapping-shard parallel copy. */
function isMappingShard(variant: Variant): boolean {
  return variant === 'mapping-shard'
}

/** Whether the variant is the freeze-user-confirm copy. */
function isFreeze(variant: Variant): boolean {
  return variant === 'freeze'
}

/** Title markers that mark an SWR as skipped. */
const SKIP_TITLE_MARKERS = [
  '(无需实现)', '（无需实现）', '无需实现]', '(已废弃)', '（已废弃）',
  '软件不实现]', '(本项目不实现)', '(skip)', '(skipped)',
]

/** Command: mapping-build-skeleton. */
function cmdMappingBuildSkeleton(rt: Runtime, args: Args): number {
  const srsPath = args.srs ?? ''
  const outPath = args.out ?? ''
  if (!pathExists(rt.cwd, srsPath)) {
    printErr(rt, `FATAL: SW-SRS not found: ${srsPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  if (pathExists(rt.cwd, outPath) && !args.force) {
    printErr(rt, `FATAL: ${outPath} 已存在，--force 覆盖`)
    return EXIT.FILE_NOT_FOUND
  }
  const srsText = readTextIfExists(rt.cwd, srsPath) ?? ''
  const swrs: Record<string, JsonRecord> = {}
  for (const m of regexFindAll(SRS_HEADING_RE, srsText)) {
    const sid = group(m, 1)
    const title = group(m, 2).trim()
    if (sid in swrs) continue
    const skipped = SKIP_TITLE_MARKERS.some(marker => title.includes(marker))
    swrs[sid] = { title, primary: null, secondary: [], skipped, rationale: '' }
  }
  const sortKey = (sid: string): [number, number] => {
    const parts = sid.split('-')
    const cat = parts[1] ?? ''
    const num = Number(parts[2])
    return [CAT_ORDER[cat] ?? 9, num]
  }
  const ordered: Record<string, JsonRecord> = {}
  for (const sid of Object.keys(swrs).sort((a, b) => {
    const [ca, na] = sortKey(a)
    const [cb, nb] = sortKey(b)
    return ca === cb ? na - nb : ca - cb
  })) {
    ordered[sid] = swrs[sid] ?? {}
  }
  const orderedValues = Object.values(ordered)
  const payload: JsonRecord = {
    _meta: {
      schema: 'yxspec.swe-arch.mod-swr-mapping/v1',
      source_srs: srsPath,
      generated_at: now(),
      total_swr: orderedValues.length,
      skipped_count: orderedValues.filter(v => pyTruthy(v.skipped)).length,
      rules: [
        'primary 必须形如 MOD-NNN；每个 SWR 只能有一个 primary（单父原则）',
        'skipped=true 的 SWR primary 必须保持 null（跳过清单不得分配模块）',
        'secondary 可填 0~N 个 MOD-NNN，仅作辅助引用，不会被 SW-ARCH §6.x 写入',
        'Step 3 用户确认后此文件视为冻结契约，Step 6.2 写 §6.x 时倒查 primary',
        'module_catalog 内置模块身份目录；不生成独立 module-registry.json',
        'new 表示原代码无独立 MOD 身份；evolve 表示已有独立 MOD 承接新需求',
        'primary 为 null 是预期行为，请 LLM 逐条根据 SWR 语义和模块职责手动分配',
      ],
    },
    modules: ordered,
  }
  const baselinePayload = loadJsonPayload(rt.cwd, args.baselineModulesJson)
  const codeInventoryPayload = loadJsonPayload(rt.cwd, args.codeInventoryJson)
  const existingCatalog = args.force ? null : loadExistingModuleCatalog(rt.cwd, outPath)
  const hasExistingCatalog = existingCatalog !== null && Object.keys(existingCatalog).length > 0
  if (pyTruthy(baselinePayload) || pyTruthy(codeInventoryPayload) || hasExistingCatalog) {
    payload.module_catalog = buildModuleCatalog(baselinePayload, codeInventoryPayload, existingCatalog)
    obj(payload, '_meta').reserved_mod_ids = sortModIds(reservedModIdsFromPayloads(baselinePayload, existingCatalog))
  }
  atomicWriteText(rt.cwd, outPath, JSON.stringify(payload, null, 2))
  printLine(rt, `✓ mapping skeleton generated: ${outPath}`)
  printLine(rt, `  total_swr: ${orderedValues.length}; skipped: ${strv(obj(payload, '_meta').skipped_count)}`)
  printLine(rt, '  下一步：在 framework-preview 用户确认前，由 LLM 逐条填 primary')
  rt.data = payload
  return EXIT.SUCCESS
}

/** Command: describe. */
function cmdDescribe(rt: Runtime, args: Args): number {
  const target = typeof args.json === 'string' ? args.json : ''
  if (!pathExists(rt.cwd, target)) {
    printErr(rt, `FATAL: ${target} 不存在`)
    return EXIT.FILE_NOT_FOUND
  }
  let data: unknown
  try {
    data = JSON.parse(readTextIfExists(rt.cwd, target) ?? '')
  } catch (error) {
    printErr(rt, `FATAL: 解析失败 ${target}: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT.FILE_NOT_FOUND
  }
  const typeName = (value: unknown): string => {
    if (typeof value === 'boolean') return `bool=${value}`
    if (isRecord(value)) return `dict(${Object.keys(value).length})`
    if (Array.isArray(value)) return `list(${value.length})`
    if (typeof value === 'string') return `str(len=${value.length})`
    if (typeof value === 'number') return `${Number.isInteger(value) ? 'int' : 'float'}=${value}`
    if (value === null || value === undefined) return 'null'
    return typeof value
  }
  const sampleStr = (value: unknown, limit = 80): string => {
    const textValue = pyJsonCompact(value)
    return textValue.length <= limit ? textValue : `${textValue.slice(0, limit)}…`
  }
  printLine(rt, `describe: ${target}`)
  if (isRecord(data)) {
    for (const key of sortStrings(Object.keys(data))) {
      const value = data[key]
      let line = `  ${key.padEnd(28)} ${typeName(value)}`
      if (isRecord(value)) {
        const firstKey = Object.keys(value)[0]
        if (firstKey !== undefined) line += `  样例[${firstKey}]=${sampleStr(value[firstKey])}`
      } else if (Array.isArray(value) && value.length > 0) {
        line += `  样例[0]=${sampleStr(value[0])}`
      } else if (!isRecord(value) && !Array.isArray(value)) {
        line += `  = ${sampleStr(value)}`
      }
      printLine(rt, line)
    }
  } else if (Array.isArray(data)) {
    printLine(rt, `  list(${data.length})`)
    if (data.length > 0) printLine(rt, `  样例[0]=${sampleStr(data[0])}`)
  } else {
    printLine(rt, `  标量: ${sampleStr(data)}`)
  }
  return EXIT.SUCCESS
}

const CHINESE_CHAR_RE = /^[一-鿿]+/
const ALPHANUM_RE = /^[a-zA-Z0-9_]+/
const WEAK_CN_WORDS = new Set([
  '的', '与', '和', '及', '或', '等', '支持', '进行', '实现', '使用',
  '通过', '提供', '用于', '处理', '完成', '功能', '相关', '包含', '包括',
])

const YAML_QUOTES = "'\""

/** Parse a minimal YAML mapping of language-term keys to string lists. */
function parseTermYaml(content: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  let currentKey: string | null = null
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/#.*$/, '')
    if (!line.trim()) continue
    const inline = /^\s*([^:\s][^:]*):\s*\[(.*)\]\s*$/.exec(line)
    if (inline) {
      const key = (inline[1] ?? '').trim()
      const values = (inline[2] ?? '').split(',').map(w => stripChars(w.trim(), YAML_QUOTES).trim().toLowerCase()).filter(Boolean)
      out[key] = values
      currentKey = null
      continue
    }
    const keyOnly = /^\s*([^:\s][^:]*):\s*$/.exec(line)
    if (keyOnly) {
      currentKey = (keyOnly[1] ?? '').trim()
      out[currentKey] = []
      continue
    }
    const item = /^\s*-\s*(.+?)\s*$/.exec(line)
    if (item && currentKey !== null) {
      const current = out[currentKey] ?? (out[currentKey] = [])
      current.push(stripChars((item[1] ?? '').trim(), YAML_QUOTES).toLowerCase())
      continue
    }
    const scalar = /^\s*([^:\s][^:]*):\s*(.+?)\s*$/.exec(line)
    if (scalar) {
      currentKey = null
      out[(scalar[1] ?? '').trim()] = [(scalar[2] ?? '').replace(/^['"]|['"]$/g, '').trim().toLowerCase()]
    }
  }
  return out
}

/** Load the Chinese/English technology term table. */
function loadTechTerms(cwd: string, termsFile: string | null | undefined): Record<string, string[]> {
  const candidates: string[] = []
  if (termsFile) {
    candidates.push(termsFile)
  } else {
    candidates.push(
      'templates/rules/swe-arch/tech_terms_cn_en.yaml',
      'rules/tech_terms_cn_en.yaml',
      'yxspec-skills/yxspec/yxspec-swe-arch/templates/rules/swe-arch/tech_terms_cn_en.yaml',
      'yxspec-skills/yxspec/yxspec-swe-arch/rules/tech_terms_cn_en.yaml',
    )
  }
  for (const candidate of candidates) {
    const content = readTextIfExists(cwd, candidate)
    if (content !== null) return parseTermYaml(content)
  }
  return {}
}

/** Split a SWR title into matching tokens. */
function tokenizeTitle(titleValue: string, terms: Record<string, string[]>): string[] {
  const tokens: string[] = []
  const keys = sortStrings(Object.keys(terms)).sort((a, b) => b.length - a.length)
  let pos = 0
  while (pos < titleValue.length) {
    const rest = titleValue.slice(pos)
    const en = ALPHANUM_RE.exec(rest)
    if (en) {
      tokens.push(en[0].toLowerCase())
      pos += en[0].length
      continue
    }
    const cn = CHINESE_CHAR_RE.exec(rest)
    if (cn) {
      const chunk = cn[0]
      const matchedPositions: Array<[number, number]> = []
      for (const kw of keys) {
        if (chunk.includes(kw) && !WEAK_CN_WORDS.has(kw)) {
          const start = chunk.indexOf(kw)
          const end = start + kw.length
          if (!matchedPositions.some(([s, e]) => s < end && e > start)) {
            tokens.push(kw)
            matchedPositions.push([start, end])
          }
        }
      }
      pos += cn[0].length
    } else {
      pos += 1
    }
  }
  return tokens
}

const C_FN_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'return', 'do', 'case', 'default',
  'break', 'continue', 'goto', 'sizeof', 'void', 'int', 'char', 'short',
  'long', 'unsigned', 'signed', 'static', 'const',
])
const C_FN_MATCH_RE = /(?:\w+\s+\*?\s*)+(\w+)\s*\(/g
const C_TYPEDEF_RE = /typedef\s+struct\s*(?:\w+\s*)?\{[^}]*\}\s*(\w+)\s*;/gs
const C_DEFINE_RE = /#define\s+(\w+)/g

/** Recursively walk a source directory, excluding resolved directories. */
function walkSourceFiles(cwd: string, srcDir: string, exclude: Set<string>): string[] {
  const rootAbs = resolvePath(cwd, srcDir)
  if (!pathIsDir(cwd, rootAbs)) return []
  const files: string[] = []
  const visit = (dirAbs: string): void => {
    if (exclude.has(resolve(dirAbs))) return
    for (const name of readDirSorted(dirAbs)) {
      const child = join(dirAbs, name)
      let isDir = false
      try {
        isDir = statSync(child).isDirectory()
      } catch (_error) {
        continue
      }
      if (isDir) {
        if (!exclude.has(resolve(child))) visit(child)
      } else if (name.endsWith('.c') || name.endsWith('.h')) {
        files.push(child)
      }
    }
  }
  visit(rootAbs)
  return files
}

/** Collect lowercased code symbols from a module source directory. */
function collectCodeSymbols(cwd: string, srcDir: string, exclude: Set<string> = new Set()): Set<string> {
  const symbols = new Set<string>()
  for (const file of walkSourceFiles(cwd, srcDir, exclude)) {
    let content: string
    try {
      content = readFileSync(file, 'utf8')
    } catch (_error) {
      continue
    }
    for (const m of regexFindAll(C_FN_MATCH_RE, content)) {
      const name = group(m, 1).toLowerCase()
      if (!C_FN_KEYWORDS.has(name)) symbols.add(name)
    }
    for (const m of regexFindAll(C_TYPEDEF_RE, content)) symbols.add(group(m, 1).toLowerCase())
    for (const m of regexFindAll(C_DEFINE_RE, content)) symbols.add(group(m, 1).toLowerCase())
  }
  return symbols
}

/** One source symbol with file/line location. */
interface SymbolHit {
  name: string
  kind: string
  file: string
  line: number
  weak: boolean
}

/** Scan a module source directory into located function/typedef/define symbols. */
function scanModuleSymbols(cwd: string, srcDir: string, exclude: Set<string> = new Set()): SymbolHit[] {
  const index: SymbolHit[] = []
  for (const file of walkSourceFiles(cwd, srcDir, exclude)) {
    let content: string
    try {
      content = readFileSync(file, 'utf8')
    } catch (_error) {
      continue
    }
    const fpath = displayUnderRoot(cwd, file, srcDir)
    for (const m of regexFindAll(C_FN_MATCH_RE, content)) {
      const name = group(m, 1)
      if (C_FN_KEYWORDS.has(name.toLowerCase())) continue
      index.push({ name, kind: 'function', file: fpath, line: lineAt(content, m.index), weak: false })
    }
    for (const m of regexFindAll(C_TYPEDEF_RE, content)) {
      index.push({ name: group(m, 1), kind: 'typedef', file: fpath, line: lineAt(content, m.index), weak: false })
    }
    for (const m of regexFindAll(C_DEFINE_RE, content)) {
      index.push({ name: group(m, 1), kind: 'define', file: fpath, line: lineAt(content, m.index), weak: false })
    }
  }
  return index
}

/** Select symbol hits whose name contains any token. */
function selectCandidatesByTokens(symbolIndex: readonly SymbolHit[], tokens: readonly string[]): SymbolHit[] {
  if (tokens.length === 0) return []
  const out: SymbolHit[] = []
  for (const sym of symbolIndex) {
    const lower = sym.name.toLowerCase()
    if (tokens.some(tok => tok && lower.includes(tok))) out.push(sym)
  }
  return out
}

/** Resolve a module source directory from inventory/catalog with cycle protection. */
function getModuleSrcDir(
  modId: string,
  catalog: JsonRecord,
  codeInventory: JsonRecord,
  visited: Set<string> = new Set(),
): string | null {
  if (visited.has(modId)) return null
  visited.add(modId)
  const entry = rec(codeInventory[modId])
  const catEntry = rec(catalog[modId])
  const dir = text(entry, 'dir') || text(catEntry, 'source_dir')
  if (dir) return dir
  const parent = text(catEntry, 'parent_module')
  if (parent && text(catEntry, 'new_type') === 'split_from_parent') {
    return getModuleSrcDir(parent, catalog, codeInventory, visited)
  }
  return null
}

/** Extract SWR category segment from an SWR id. */
function swrCat(swrId: string | null | undefined): string | null {
  const match = regexSearch(SWR_ID_RE, swrId ?? '')
  if (match === null) return null
  return (swrId ?? '').split('-')[1] ?? null
}

const IMPL_REVIEW_CONFIG = {
  batch_limit: 50,
  token_cap: 50000,
  type_review_map: { IF: true, SAF: true, FUN: false, PERF: false, RES: false } as Record<string, boolean>,
  protocol_module_types: ['protocol', 'mixed'] as string[],
  threshold_review: null as number | null,
}

/** Determine whether an impl status requires AI review. */
function needsAiReview(
  swrType: string | null,
  implStatus: string,
  confidence: number | null = null,
  moduleType: string | null = null,
  config?: typeof IMPL_REVIEW_CONFIG,
): boolean {
  const cfg = config ?? IMPL_REVIEW_CONFIG
  if (moduleType && cfg.protocol_module_types.includes(moduleType)) return true
  if (cfg.type_review_map[swrType ?? ''] ?? false) return true
  const threshold = cfg.threshold_review
  if (threshold !== null && implStatus === 'partial' && confidence !== null && confidence < threshold) return true
  return false
}

/**
 * Stable SRS fingerprint (first 12 hex chars of SHA-256).
 * @param srsText - SRS anchor text.
 * @returns short fingerprint.
 */
export function srsFingerprint(srsText: string): string {
  return createHash('sha256').update(srsText || '', 'utf8').digest('hex').slice(0, 12)
}

/**
 * Whether a stored impl version is stale against the current fingerprint.
 * @param storedVersion - stored impl fingerprint.
 * @param currentFingerprint - current SRS fingerprint.
 * @returns true when both exist and differ.
 */
export function isImplStale(storedVersion: unknown, currentFingerprint: unknown): boolean {
  if (!pyTruthy(storedVersion) || !pyTruthy(currentFingerprint)) return false
  return storedVersion !== currentFingerprint
}

/**
 * Auto-decide retain/evolve/new from the layered action matrix.
 * @param catalogEntry - module catalog entry.
 * @param business - business primary SWR count.
 * @param iface - interface primary SWR count.
 * @param noBaseline - whether the project has no baseline identity.
 * @returns action value or null for unknown layer.
 */
export function autoModuleAction(
  catalogEntry: JsonRecord,
  business: number,
  iface: number,
  noBaseline = false,
): string | null {
  const layer = text(catalogEntry, 'layer').toUpperCase()
  if (!layer || layer === 'UNKNOWN') return null
  const hasSwr = business + iface > 0
  const hasIdentity = text(catalogEntry, 'id_source') === 'baseline'
    || text(catalogEntry, 'code_status') === 'existing_mod'
    || text(catalogEntry, 'code_identity') === 'existing_mod'
  if (!hasIdentity) {
    if (noBaseline) return 'new'
    return hasSwr ? 'new' : 'retain'
  }
  if (!hasSwr) return 'retain'
  if (layer === 'APP') return 'evolve'
  const grant = catalogEntry.primary_allowed === true
  const rationale = (text(catalogEntry, 'primary_allowed_rationale')
    || text(catalogEntry, 'primary_allowed_reason')).trim()
  return grant && rationale ? 'evolve' : 'retain'
}

/** Cross-check derived preview/review documents against the mapping counts. */
function crossCheckDerivedDocs(cwd: string, mapping: JsonRecord): string[] {
  const issues: string[] = []
  const previewPath = 'project/inputs/extracted/swe-arch/sw-arch-framework-preview.md'
  const preview = readTextIfExists(cwd, previewPath)
  if (preview !== null) {
    const catalog = obj(mapping, 'module_catalog')
    const totalMatch = /(?:共|合计)\s*(\d+)\s*(?:个)?模块/.exec(preview)
    if (totalMatch) {
      const previewTotal = Number(group(totalMatch, 1))
      const actualTotal = Object.keys(catalog).length
      if (previewTotal !== actualTotal) {
        issues.push(`framework-preview 模块总数 ${previewTotal} ≠ mapping ${actualTotal}`)
      }
    }
  } else {
    issues.push('sw-arch-framework-preview.md 缺失，请生成')
  }
  const reviewPath = 'project/inputs/extracted/swe-arch/sw-arch-mapping-review.md'
  if (!pathExists(cwd, reviewPath)) issues.push('sw-arch-mapping-review.md 缺失，请重新生成')
  return issues
}

/** Wait-free atomic write helper used by commands that preserve a path string. */
function writeJsonFile(cwd: string, pathValue: string, payload: unknown, indent = 2): void {
  atomicWriteText(cwd, pathValue, JSON.stringify(payload, null, indent))
}

/** Command: mapping-validate. */
function cmdMappingValidate(rt: Runtime, args: Args): number {
  const mpPath = args.mapping ?? ''
  if (!pathExists(rt.cwd, mpPath)) {
    printErr(rt, `FATAL: mapping not found: ${mpPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = JSON.parse(readTextIfExists(rt.cwd, mpPath) ?? '{}') as JsonRecord
  const mods = rec(payload.modules)
  const catalog = rec(payload.module_catalog)
  const errors: string[] = []
  const legacy = isLegacyCoding(rt.variant)
  if (!isRecord(payload.module_catalog) || Object.keys(catalog).length === 0) {
    errors.push('module_catalog 缺失或为空；必须内嵌冻结模块身份目录')
  }
  const primaryCounter: Record<string, string> = {}
  for (const sid of Object.keys(mods)) {
    const entry = rec(mods[sid])
    for (const field of ['title', 'primary', 'secondary', 'skipped']) {
      if (!Object.hasOwn(entry, field)) errors.push(`${sid}: 缺字段 ${field}`)
    }
    if (pyTruthy(entry.skipped) && entry.primary !== null && entry.primary !== undefined) {
      errors.push(`${sid}: skipped=true 但 primary=${pyStr(entry.primary)} 不为 null`)
    }
    const prim = entry.primary
    if (prim !== null && prim !== undefined) {
      if (!MODULE_ID_RE.test(pyStr(prim))) {
        errors.push(`${sid}: primary='${pyStr(prim)}' 格式错误，应为 MOD-NNN`)
      } else if (Object.keys(catalog).length > 0 && !(pyStr(prim) in catalog)) {
        errors.push(`${sid}: primary='${pyStr(prim)}' 未出现在 module_catalog`)
      } else if (Object.keys(catalog).length > 0) {
        const primaryEntry = rec(catalog[pyStr(prim)])
        const layer = text(primaryEntry, 'layer').toUpperCase()
        const primaryAllowed = primaryEntry.primary_allowed === true
        if (layer && layer !== 'APP' && !primaryAllowed) {
          errors.push(
            `${sid}: ${pyStr(prim)} 非 APP 层模块作为 primary 必须显式 primary_allowed=true`
            + '（请确认该模块是「功能能力型」→设 primary_allowed=true + primary_allowed_rationale'
            + '注明 SRV-primary-exception；或「业务编排型」→ primary 上移到 APP 层模块）',
          )
        }
      }
      if (!(sid in primaryCounter)) primaryCounter[sid] = pyStr(prim)
    }
    const sec = entry.secondary ?? []
    if (!Array.isArray(sec)) {
      errors.push(`${sid}: secondary 必须为列表`)
    } else {
      for (const item of sec) {
        if (!MODULE_ID_RE.test(pyStr(item))) {
          errors.push(`${sid}: secondary 项 '${pyStr(item)}' 格式错误，应为 MOD-NNN`)
        } else if (Object.keys(catalog).length > 0 && !(pyStr(item) in catalog)) {
          errors.push(`${sid}: secondary='${pyStr(item)}' 未出现在 module_catalog`)
        }
      }
    }
  }
  const validCatalogActions = new Set(['retain', 'new', 'evolve', 'reuse', 'deprecated', 'remove'])
  for (const mid of Object.keys(catalog)) {
    const entry = rec(catalog[mid])
    if (!MODULE_ID_RE.test(mid)) {
      errors.push(`module_catalog: key '${mid}' 格式错误，应为 MOD-NNN`)
      continue
    }
    if (entry.id && entry.id !== mid) errors.push(`module_catalog.${mid}: id 字段与 key 不一致`)
    const action = text(entry, 'module_action')
    if (!validCatalogActions.has(action)) errors.push(`module_catalog.${mid}: module_action 非法: ${pyStr(entry.module_action)}`)
    const codeStatus = text(entry, 'code_status')
    const codeIdentity = text(entry, 'code_identity')
    const hasExistingIdentity = codeStatus === 'existing_mod' || codeIdentity === 'existing_mod'
    const hasBaselineIdentity = text(entry, 'id_source') === 'baseline'
    if (action === 'new' && hasExistingIdentity) errors.push(`module_catalog.${mid}: new 不能对应 existing_mod`)
    if (action === 'evolve' && !(hasExistingIdentity || hasBaselineIdentity)) {
      errors.push(`module_catalog.${mid}: evolve 必须复用已有 MOD 身份`)
    }
    if (action === 'new' && hasBaselineIdentity && !hasExistingIdentity) {
      errors.push(`module_catalog.${mid}: baseline 模块标记为 new 但代码未找到 —— 应为 retain（沿用基线）或确认模块身份真实不存在`)
    }
    if (text(entry, 'new_type') === 'split_from_parent') {
      if (!pyTruthy(entry.parent_module)) errors.push(`module_catalog.${mid}: split_from_parent 缺 parent_module`)
      if (!pyTruthy(entry.reuse_source)) errors.push(`module_catalog.${mid}: split_from_parent 缺 reuse_source`)
    }
  }
  if (args.requireArchComplete === true) {
    const qdDims = ['C1', 'C2', 'C3', 'C4', 'C5']
    for (const mid of Object.keys(catalog)) {
      const entry = rec(catalog[mid])
      const action = text(entry, 'module_action')
      if (action === 'new' || action === 'evolve') {
        const qd = entry.quality_decisions
        if (!isRecord(qd) || Object.keys(qd).length === 0) {
          errors.push(legacy
            ? `module_catalog.${mid}: ${action} 模块缺 quality_decisions（new/evolve 必填，见 swe-arch 任务 7.3）`
            : `module_catalog.${mid}: ${action} 模块缺 quality_decisions（new/evolve 必填，见 swe-arch 任务 7.3；canonical 样例见 rules/freeze/preview-format.md §模块质量决策初判表）`)
        } else {
          for (const dim of qdDims) {
            const d = rec(qd[dim])
            if (!isRecord(qd[dim]) || !pyTruthy(d.answer)) {
              errors.push(legacy
                ? `module_catalog.${mid}: quality_decisions.${dim} 缺失或无 answer（C1~C5 必齐全）`
                : `module_catalog.${mid}: quality_decisions.${dim} 缺失或无 answer（C1~C5 必齐全，键名须为裸编号 C1~C5；样例见 rules/freeze/preview-format.md）`)
            } else if (!['是', '否'].includes(pyStr(d.answer).trim())) {
              errors.push(`module_catalog.${mid}: quality_decisions.${dim}.answer 非法 '${pyStr(d.answer)}'（须 是|否）`)
            }
          }
        }
      }
      if (action === 'new' && !text(entry, 'duty').trim()) {
        errors.push(`module_catalog.${mid}: new 模块缺 duty 职责描述（new 无基线兜底，catalog.duty 为唯一源）`)
      }
    }
  }
  if (!legacy) {
    const cmc = payload.cross_module_contract
    if (isRecord(cmc)) {
      for (const raw of arr(cmc.dsc_items)) {
        const d = rec(raw)
        const t = d.type
        if (t !== null && t !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(pyStr(t))) {
          errors.push(
            `cross_module_contract.dsc_items[${pyStr(d.name ?? '?')}]: type='${pyStr(t)}' 非法`
            + '（须 C 标识符 ^[A-Za-z_][A-Za-z0-9_]*$；中文/自然语言描述放 desc，见 rules/contract/contract-schema.md）',
          )
        }
      }
    }
  }
  const unassigned = Object.keys(mods).filter((sid) => {
    const e = rec(mods[sid])
    return !pyTruthy(e.skipped) && (e.primary === null || e.primary === undefined)
  })
  const primCounts = new Map<string, number>()
  for (const sid of Object.keys(mods)) {
    const e = rec(mods[sid])
    const p = e.primary
    if (pyTruthy(p) && !pyTruthy(e.skipped)) {
      const key = pyStr(p)
      primCounts.set(key, (primCounts.get(key) ?? 0) + 1)
    }
  }
  const loadWarnings: string[] = []
  for (const [mid, cnt] of [...primCounts.entries()].sort((a, b) => b[1] - a[1])) {
    if (cnt > 20) loadWarnings.push(`${mid}: 承载 ${cnt} 条 primary SWR，实现时建议拆分为多个 .c 文件以控制单文件规模`)
  }
  const usedNums = new Set<number>()
  for (const mid of Object.keys(catalog)) if (MODULE_ID_RE.test(mid)) usedNums.add(Number(mid.split('-')[1]))
  const newMods = Object.keys(catalog).filter(mid => rec(catalog[mid]).module_action === 'new' && MODULE_ID_RE.test(mid))
    .map(mid => [mid, rec(catalog[mid])] as const)
  if (newMods.length > 0 && usedNums.size > 0) {
    const maxUsed = Math.max(...usedNums)
    const holes: number[] = []
    for (let n = 1; n <= maxUsed + newMods.length; n += 1) if (!usedNums.has(n)) holes.push(n)
    for (const [mid] of newMods) {
      const modNum = Number(mid.split('-')[1])
      if (holes.length > 0 && modNum > (holes[0] ?? 0)) {
        loadWarnings.push(`${mid}: 编号 ${mid} 跳过了可用空洞 ${pyRepr(holes.slice(0, 5))}, 建议改为 MOD-${String(holes[0]).padStart(3, '0')}（最低可用空洞）`)
      }
    }
  }
  if (!legacy) {
    for (const mid of Object.keys(catalog)) {
      const entry = rec(catalog[mid])
      const macro = text(entry, 'module_id_macro')
      const name = text(entry, 'name').trim()
      if (!macro || !name) continue
      const tail = macro.split('_').pop()?.toUpperCase() ?? ''
      const nameTokens = new Set(name.split(/[_-]+/).filter(t => t.length > 0).map(t => t.toUpperCase()))
      if (!nameTokens.has(tail) && !name.toUpperCase().replace(/-/g, '_').includes(tail)) {
        loadWarnings.push(
          `module_catalog.${mid}: 模块名 '${name}' 与注册宏 '${macro}' 尾部词不一致`
          + '（历史命名漂移常见，如 core_msg→CORE / system→SYS）；宏名为 MODULE_CREATE 实测提取值即权威，如需覆盖语义请在条目备注',
        )
      }
    }
  }
  const hasImplStatus = Object.keys(mods).some(sid => Object.hasOwn(rec(mods[sid]), 'impl_status'))
  if (hasImplStatus) {
    const modImpl: Record<string, { existing: number; partial: number; new: number; total: number }> = {}
    for (const sid of Object.keys(mods)) {
      const entry = rec(mods[sid])
      const p = pyStr(entry.primary)
      const st = text(entry, 'impl_status', 'unknown')
      if (pyTruthy(entry.primary) && ['existing', 'partial', 'new'].includes(st)) {
        const slot = modImpl[p] ?? (modImpl[p] = { existing: 0, partial: 0, new: 0, total: 0 })
        if (st === 'existing') slot.existing += 1
        else if (st === 'partial') slot.partial += 1
        else slot.new += 1
        slot.total += 1
      }
    }
    for (const mid of Object.keys(modImpl)) {
      const counts = modImpl[mid]
      if (counts === undefined || counts.total === 0) continue
      const catEntry = rec(catalog[mid])
      const action = text(catEntry, 'module_action')
      if (counts.existing === counts.total && counts.total > 0 && action !== 'retain') {
        loadWarnings.push(`${mid}: ${counts.total} 条 SWR 全部已有实现, 建议 module_action 从 ${action} 改为 retain（仅供参考，module_action 以分层判定矩阵为准）`)
      }
      if (counts.new > 0 && action === 'retain') {
        loadWarnings.push(`${mid}: impl_status 估计有 ${counts.new} 条未实现 SWR 但 action=retain（impl_status 基于关键词匹配，仅供参考；module_action 以分层判定矩阵为准）`)
      }
    }
    const threshold = args.thresholdConfidence ?? 0.3
    for (const mid of Object.keys(modImpl)) {
      const counts = modImpl[mid]
      if (counts === undefined || counts.total === 0) continue
      const coverages: number[] = []
      for (const sid of Object.keys(mods)) {
        const entry = rec(mods[sid])
        if (entry.primary === mid && Number(entry.impl_total ?? 0) > 0) {
          coverages.push(Number(entry.impl_matched ?? 0) / Number(entry.impl_total))
        }
      }
      if (coverages.length === 0) continue
      const confidence = coverages.reduce((sum, v) => sum + v, 0) / coverages.length
      if (confidence < threshold) {
        loadWarnings.push(`${mid}: 匹配置信度 ${fixed(confidence * 100, 1)}%（<${fixed(threshold * 100, 0)}%），建议人工审查 impl_status 标记是否准确`)
      }
    }
  }
  if (args.requireImplStatus === true) {
    const missingImpl = Object.keys(mods).filter((sid) => {
      const e = rec(mods[sid])
      return !pyTruthy(e.skipped) && (!Object.hasOwn(e, 'impl_status') || (pyTruthy(e.needs_ai_review) && !Object.hasOwn(e, 'impl_confidence')))
    })
    if (missingImpl.length > 0) {
      const sample = missingImpl.slice(0, 5).join(', ')
      const more = missingImpl.length > 5 ? ` 等 ${missingImpl.length} 条` : ''
      errors.push(
        `--require-impl-status: ${missingImpl.length} 条非 skipped SWR 缺 impl_status`
        + '（含 needs_ai_review=true 但缺 impl_confidence 字段，未走 ARCH-IMPL / 任务 5 精判）'
        + `（示例: ${sample}${more}）。须回 ARCH-IMPL / 任务 5 派发 yxspec-swe-arch-impl`,
      )
    }
  }
  const bizCnt: Record<string, number> = {}
  const ifaceCnt: Record<string, number> = {}
  for (const sid of Object.keys(mods)) {
    const e = rec(mods[sid])
    const p = pyStr(e.primary)
    if (!pyTruthy(e.primary) || pyTruthy(e.skipped)) continue
    const cat = swrCat(sid)
    if (cat === 'IF') ifaceCnt[p] = (ifaceCnt[p] ?? 0) + 1
    else bizCnt[p] = (bizCnt[p] ?? 0) + 1
  }
  const actionFixed: string[] = []
  const doFix = args.fix === true
  const noBaseline = !Object.values(catalog).some(e =>
    isRecord(e) && (text(e, 'id_source') === 'baseline' || text(e, 'code_status') === 'existing_mod' || text(e, 'code_identity') === 'existing_mod'))
  for (const mid of Object.keys(catalog)) {
    const catEntry = rec(catalog[mid])
    const expected = autoModuleAction(catEntry, bizCnt[mid] ?? 0, ifaceCnt[mid] ?? 0, noBaseline)
    if (expected === null) {
      errors.push(`module_catalog.${mid}: 层级未知（layer=${pyStr(catEntry.layer)}），无法判定 module_action，请补全 layer 字段`)
      continue
    }
    const actual = text(catEntry, 'module_action')
    if (actual !== expected) {
      if (doFix) {
        catEntry.module_action = expected
        actionFixed.push(`${mid}: ${actual} → ${expected}`)
      } else {
        errors.push(
          `module_catalog.${mid}: module_action=${actual} 与分层判定矩阵不符，应为 ${expected}`
          + `（layer=${pyStr(catEntry.layer)}, business=${bizCnt[mid] ?? 0}, iface=${ifaceCnt[mid] ?? 0}）。可用 mapping-validate --fix 自动回填`,
        )
      }
    }
    if (text(catEntry, 'layer').toUpperCase() === 'SRV' && (bizCnt[mid] ?? 0) > 0) {
      loadWarnings.push(`${mid}(${text(catEntry, 'name')}): SRV 层承载 ${bizCnt[mid]} 条业务 primary，按 B 节规则业务需求宜落 APP 层，请人工确认 primary_allowed 理由`)
    }
  }
  if (doFix && actionFixed.length > 0) writeJsonFile(rt.cwd, mpPath, payload, 2)
  if (legacy) {
    if (errors.length > 0) {
      printLine(rt, '✗ mapping-validate FAIL:')
      for (const er of errors) printLine(rt, `  - ${er}`)
      return errors.some(e => e.includes('--require-impl-status')) ? EXIT.IMPL_STATUS_MISSING : EXIT.INVALID_ARGS
    }
    printLine(rt, '✓ mapping-validate PASS')
    printLine(rt, `  total_swr: ${Object.keys(mods).length}`)
    printLine(rt, `  primary 已分配: ${Object.values(mods).filter(e => pyTruthy(rec(e).primary)).length}`)
    printLine(rt, `  skipped: ${Object.values(mods).filter(e => pyTruthy(rec(e).skipped)).length}`)
    printLine(rt, `  未分配 primary 的 active SWR: ${unassigned.length}`)
    if (unassigned.length > 0) {
      printLine(rt, `    示例: ${unassigned.slice(0, 10).join(', ')}${unassigned.length > 10 ? '...' : ''}`)
    }
    if (doFix && actionFixed.length > 0) {
      printLine(rt, `  ✎ module_action 已回填 ${actionFixed.length} 处:`)
      for (const fixedItem of actionFixed) printLine(rt, `    ${fixedItem}`)
    }
    if (loadWarnings.length > 0) {
      printLine(rt, '  ⚠ 模块负载提示（>20 SWR，建议 .c 文件拆分）:')
      for (const warning of loadWarnings) printLine(rt, `    ${warning}`)
    }
    const crossIssues = crossCheckDerivedDocs(rt.cwd, payload)
    if (crossIssues.length > 0) {
      printLine(rt, `  ⚠ 衍生文档一致性检查 — ${crossIssues.length} 个不一致:`)
      for (const issue of crossIssues) printLine(rt, `    ${issue}`)
    }
    return EXIT.SUCCESS
  }
  const typePats: Array<[string, string]> = [
    ['primary_allowed', '非 APP 层模块作为 primary'],
    ['quality_decisions', 'quality_decisions'],
    ['module_action', 'module_action'],
    ['impl_status', '--require-impl-status'],
    ['field_missing', '缺字段'],
    ['format', '格式错误'],
  ]
  const etype = (e: string): string => {
    for (const [t, pat] of typePats) if (e.includes(pat)) return t
    return 'other'
  }
  const byType: Record<string, number> = {}
  for (const e of errors) {
    const t = etype(e)
    byType[t] = (byType[t] ?? 0) + 1
  }
  const result: JsonRecord = {
    command: 'mapping-validate',
    ok: errors.length === 0,
    mapping: mpPath,
    summary: { violations: errors.length, by_type: byType },
    total_swr: Object.keys(mods).length,
    primary_assigned: Object.values(mods).filter(e => pyTruthy(rec(e).primary)).length,
    skipped: Object.values(mods).filter(e => pyTruthy(rec(e).skipped)).length,
    unassigned_active: unassigned.length,
  }
  if (unassigned.length > 0) result.unassigned_sample = unassigned.slice(0, 10)
  if (doFix && actionFixed.length > 0) result.module_action_fixed = actionFixed
  if (loadWarnings.length > 0) result.load_warnings = loadWarnings
  if (errors.length > 0) result.errors = errors
  else {
    const crossIssues = crossCheckDerivedDocs(rt.cwd, payload)
    if (crossIssues.length > 0) result.cross_issues = crossIssues
  }
  printLine(rt, jsonText(result, args.pretty === true))
  rt.data = result
  if (errors.length > 0) {
    return errors.some(e => e.includes('--require-impl-status')) ? EXIT.IMPL_STATUS_MISSING : EXIT.INVALID_ARGS
  }
  return EXIT.SUCCESS
}

/**
 * Aggregate SWR impl status counts per primary module.
 * @param modulesInput - mapping object or modules map.
 * @returns per-module existing/partial/new/total counts.
 */
export function aggregateImplLoad(modulesInput: unknown): Record<string, JsonRecord> {
  let modules = modulesInput
  if (isRecord(modules) && isRecord(modules.modules)) modules = modules.modules
  const load: Record<string, JsonRecord> = {}
  if (!isRecord(modules)) return load
  for (const value of Object.values(modules)) {
    const entry = rec(value)
    const primary = entry.primary
    if (!pyTruthy(primary)) continue
    const key = pyStr(primary)
    const slot = load[key] ?? (load[key] = { total: 0, existing: 0, partial: 0, new: 0 })
    slot.total = Number(slot.total) + 1
    const status = text(entry, 'impl_status', 'new')
    if (status === 'existing') slot.existing = Number(slot.existing) + 1
    else if (status === 'partial') slot.partial = Number(slot.partial) + 1
    else slot.new = Number(slot.new) + 1
  }
  return load
}

/** Command: analyze-impl-status. */
function cmdAnalyzeImplStatus(rt: Runtime, args: Args): number {
  const mpPath = args.mapping ?? ''
  const ciPath = args.codeInventory ?? ''
  if (!pathExists(rt.cwd, mpPath)) {
    printErr(rt, `FATAL: mapping not found: ${mpPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  if (!pathExists(rt.cwd, ciPath)) {
    printErr(rt, `FATAL: code-inventory not found: ${ciPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = JSON.parse(readTextIfExists(rt.cwd, mpPath) ?? '{}') as JsonRecord
  const codeInv = JSON.parse(readTextIfExists(rt.cwd, ciPath) ?? '{}') as JsonRecord
  const swrItems = rec(payload.modules)
  const catalog = rec(payload.module_catalog)
  const terms = loadTechTerms(rt.cwd, args.termsFile)
  const thExisting = args.thresholdExisting ?? 0.8
  const thPartial = args.thresholdPartial ?? 0.4
  let modSymbols: Record<string, Set<string>> = {}
  const symbolsJson = args.symbolsJson
  if (symbolsJson && pathExists(rt.cwd, symbolsJson)) {
    try {
      const cached = JSON.parse(readTextIfExists(rt.cwd, symbolsJson) ?? '{}') as JsonRecord
      for (const modId of Object.keys(cached)) {
        modSymbols[modId] = new Set(arr(cached[modId]).map(item => text(rec(item), 'name').toLowerCase()))
      }
      printLine(rt, `analyze-impl-status: 复用符号缓存 ${symbolsJson}（${Object.keys(modSymbols).length} 模块），跳过源码重扫`)
    } catch (error) {
      printErr(rt, `analyze-impl-status: 符号缓存解析失败(${error instanceof Error ? error.message : String(error)})，回退全量扫描`)
      modSymbols = {}
    }
  }
  if (Object.keys(modSymbols).length === 0) {
    for (const modId of Object.keys(catalog)) {
      const srcDir = getModuleSrcDir(modId, catalog, codeInv)
      if (!srcDir) continue
      const invEntry = rec(codeInv[modId])
      const exclude = new Set<string>()
      for (const subInfo of Object.values(rec(invEntry.submodules))) {
        const sd = text(rec(subInfo), 'dir')
        if (sd) exclude.add(resolvePath(rt.cwd, sd))
      }
      modSymbols[modId] = collectCodeSymbols(rt.cwd, srcDir, exclude)
    }
  }
  const stats = { existing: 0, partial: 0, new: 0 }
  for (const swrId of Object.keys(swrItems)) {
    const entry = rec(swrItems[swrId])
    const primary = text(entry, 'primary')
    if (!primary || !(primary in modSymbols)) {
      entry.impl_status = 'unknown'
      entry.needs_ai_review = needsAiReview(swrCat(swrId), 'unknown', null)
      continue
    }
    const symbols = modSymbols[primary] ?? new Set<string>()
    const tokens = tokenizeTitle(text(entry, 'title'), terms)
    if (tokens.length === 0) {
      entry.impl_status = 'new'
      entry.impl_matched = 0
      entry.impl_total = 0
      entry.needs_ai_review = needsAiReview(swrCat(swrId), 'new', null)
      stats.new += 1
      continue
    }
    let matched = 0
    for (const tok of tokens) {
      const cands = [tok]
      if (/[一-鿿]/.test(tok)) {
        cands.length = 0
        for (const word of terms[tok] ?? []) cands.push(word)
        cands.push(tok)
      }
      if (cands.some(c => [...symbols].some(sym => sym.includes(c)))) matched += 1
    }
    entry.impl_matched = matched
    entry.impl_total = tokens.length
    const coverage = matched / tokens.length
    let statusValue: string
    if (coverage >= thExisting) {
      statusValue = 'existing'
      stats.existing += 1
    } else if (coverage >= thPartial) {
      statusValue = 'partial'
      stats.partial += 1
    } else {
      statusValue = 'new'
      stats.new += 1
    }
    entry.impl_status = statusValue
    entry.needs_ai_review = needsAiReview(swrCat(swrId), statusValue, coverage)
  }
  writeJsonFile(rt.cwd, mpPath, payload, 2)
  printLine(rt, `analyze-impl-status: ${Object.keys(swrItems).length} SWRs analyzed`)
  printLine(rt, `  existing: ${stats.existing}  partial: ${stats.partial}  new: ${stats.new}`)
  return EXIT.SUCCESS
}

/** Command: impl-recall. */
function cmdImplRecall(rt: Runtime, args: Args): number {
  const mpPath = args.mapping ?? ''
  const ciPath = args.codeInventory ?? ''
  if (!pathExists(rt.cwd, mpPath)) {
    printErr(rt, `FATAL: mapping not found: ${mpPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  if (!pathExists(rt.cwd, ciPath)) {
    printErr(rt, `FATAL: code-inventory not found: ${ciPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = JSON.parse(readTextIfExists(rt.cwd, mpPath) ?? '{}') as JsonRecord
  const codeInv = JSON.parse(readTextIfExists(rt.cwd, ciPath) ?? '{}') as JsonRecord
  const swrItems = rec(payload.modules)
  const catalog = rec(payload.module_catalog)
  const terms = loadTechTerms(rt.cwd, args.termsFile)
  const modIndex: Record<string, SymbolHit[]> = {}
  for (const modId of Object.keys(catalog)) {
    const srcDir = getModuleSrcDir(modId, catalog, codeInv)
    if (!srcDir) continue
    const exclude = new Set<string>()
    for (const subInfo of Object.values(rec(rec(codeInv[modId]).submodules))) {
      const sd = text(rec(subInfo), 'dir')
      if (sd) exclude.add(resolvePath(rt.cwd, sd))
    }
    modIndex[modId] = scanModuleSymbols(rt.cwd, srcDir, exclude)
  }
  const symbolsOut = args.symbolsOut
  if (symbolsOut) {
    atomicWriteText(rt.cwd, symbolsOut, JSON.stringify(modIndex, null, 2))
  }
  const out: Record<string, JsonRecord> = {}
  for (const swrId of Object.keys(swrItems)) {
    const entry = rec(swrItems[swrId])
    const primary = text(entry, 'primary')
    const titleValue = text(entry, 'title')
    if (!primary || !(primary in modIndex)) {
      out[swrId] = { primary: entry.primary ?? null, title: titleValue, candidate_symbols: [], candidate_count: 0 }
      continue
    }
    const tokens = tokenizeTitle(titleValue, terms)
    const candidates = selectCandidatesByTokens(modIndex[primary] ?? [], tokens)
    out[swrId] = {
      primary,
      title: titleValue,
      tokens,
      candidate_symbols: candidates.map(c => ({ name: c.name, kind: c.kind, file: c.file, line: c.line })),
      candidate_count: candidates.length,
    }
  }
  const outPath = args.out ?? ''
  writeJsonFile(rt.cwd, outPath, out, 2)
  const withCand = Object.values(out).filter(v => Number(v.candidate_count) > 0).length
  printLine(rt, `impl-recall: ${Object.keys(swrItems).length} SWRs analyzed, ${withCand} with candidates`)
  rt.data = out
  return EXIT.SUCCESS
}

/** Command: mapping-crosscheck. */
function cmdMappingCrosscheck(rt: Runtime, args: Args): number {
  const mpPath = args.mapping ?? ''
  const archPath = args.arch ?? ''
  const outPath = args.out ?? ''
  if (!pathExists(rt.cwd, mpPath)) {
    printErr(rt, `FATAL: mapping not found: ${mpPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  if (!pathExists(rt.cwd, archPath)) {
    printErr(rt, `FATAL: SW-ARCH not found: ${archPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = JSON.parse(readTextIfExists(rt.cwd, mpPath) ?? '{}') as JsonRecord
  const modsSwr = rec(payload.modules)
  const archText = readTextIfExists(rt.cwd, archPath) ?? ''
  const rev: Record<string, { primary: Set<string>; secondary: Set<string> }> = {}
  const skippedSet = new Set<string>()
  for (const sid of Object.keys(modsSwr)) {
    const e = rec(modsSwr[sid])
    if (pyTruthy(e.skipped)) skippedSet.add(sid)
    const prim = pyStr(e.primary)
    if (pyTruthy(e.primary)) {
      const slot = rev[prim] ?? (rev[prim] = { primary: new Set(), secondary: new Set() })
      slot.primary.add(sid)
    }
    for (const s of arr(e.secondary)) {
      const slot = rev[pyStr(s)] ?? (rev[pyStr(s)] = { primary: new Set(), secondary: new Set() })
      slot.secondary.add(sid)
    }
  }
  const sections = parseArchSection6x(archText)
  if (Object.keys(sections).length === 0) {
    printErr(rt, 'FATAL: SW-ARCH §6 模块表解析失败')
    return EXIT.FILE_NOT_FOUND
  }
  const swrTitles: Record<string, string> = {}
  for (const sid of Object.keys(modsSwr)) swrTitles[sid] = text(rec(modsSwr[sid]), 'title')
  const violations: Record<'C25_mismatch' | 'C26_range' | 'C27_skipped', JsonRecord[]> = {
    C25_mismatch: [],
    C26_range: [],
    C27_skipped: [],
  }
  const lines: string[] = [
    '# SW-ARCH §6 父需求 ID 对账文件',
    '',
    `> 由 \`scan_arch.py mapping-crosscheck\` 生成于 ${now()}`,
    '> 用途：人工/LLM 1 秒发现「模块职责 vs SWR 标题」语义错配。',
    '',
    '## 0. 检查项',
    '- C25 §6.x 行的 SWR 集合 == mapping primary 倒查的该模块 SWR 集合',
    '- C26 禁用范围记法（必须逐个枚举 SWR ID）',
    '- C27 skipped=true 的 SWR 不得作为父需求出现',
    '',
  ]
  for (const label of Object.keys(sections)) {
    lines.push(`## ${label}`, '')
    for (const row of sections[label] ?? []) {
      const modId = text(row, 'mod_id')
      const archSet = new Set(arr(row.swr_ids).map(pyStr))
      const parentRaw = text(row, 'parent_req_raw')
      lines.push(`### ${modId}`, '')
      const rangeHits = regexFindAll(RANGE_NOTATION_RE, parentRaw).map(m => m[0])
      if (rangeHits.length > 0) {
        violations.C26_range.push({ module: modId, section: label, raw: parentRaw, ranges: rangeHits })
      }
      const skHits = sortStrings([...archSet].filter(sid => skippedSet.has(sid)))
      if (skHits.length > 0) {
        violations.C27_skipped.push({ module: modId, section: label, skipped_swr: skHits })
      }
      const mappingSet = rev[modId]?.primary ?? new Set<string>()
      const extraInArch = sortStrings([...archSet].filter(sid => !mappingSet.has(sid)))
      const missingInArch = sortStrings([...mappingSet].filter(sid => !archSet.has(sid)))
      const truncated = pyTruthy(row.truncated)
      if (extraInArch.length > 0) {
        violations.C25_mismatch.push({
          module: modId, section: label, extra_in_arch: extraInArch,
          missing_in_arch: missingInArch, note: '§6 行存在 mapping primary 之外的 SWR（真错配）',
        })
      } else if (missingInArch.length > 0 && !truncated) {
        violations.C25_mismatch.push({
          module: modId, section: label, extra_in_arch: [],
          missing_in_arch: missingInArch, note: 'mapping primary 在 §6 行缺失（非截断）',
        })
      }
      if (archSet.size > 0) {
        lines.push('| SWR | 标题 | mapping primary | 评估 |', '|-----|------|----------------|------|')
        for (const sid of sortStrings(archSet)) {
          const titleValue = swrTitles[sid] ?? '[未在 SW-SRS 中找到]'
          const prim = pyStr(rec(modsSwr[sid]).primary) || '—'
          const evalNote: string[] = []
          if (skippedSet.has(sid)) evalNote.push('⚠ skipped=true')
          if (prim !== modId && prim !== '—') evalNote.push(`⚠ primary=${prim} 与本行不符`)
          else if (prim === '—') evalNote.push('⚠ mapping 中未分配 primary')
          else evalNote.push('✓')
          lines.push(`| ${sid} | ${titleValue} | ${prim} | ${evalNote.join(' / ')} |`)
        }
      } else {
        lines.push('- （父需求 ID 列为空）')
      }
      lines.push('')
    }
  }
  lines.push('---', '', '## 1. 违规汇总', '')
  const totalV = violations.C25_mismatch.length + violations.C26_range.length + violations.C27_skipped.length
  lines.push(`- C25 mismatch: ${violations.C25_mismatch.length} 例`)
  lines.push(`- C26 range  : ${violations.C26_range.length} 例`)
  lines.push(`- C27 skipped: ${violations.C27_skipped.length} 例`)
  lines.push(`- 合计       : ${totalV} 例`, '')
  if (violations.C25_mismatch.length > 0) {
    lines.push('### C25 mismatch 详情', '')
    for (const v of violations.C25_mismatch) {
      lines.push(`- **${pyStr(v.module)}** (${pyStr(v.section)})`)
      const extra = arr(v.extra_in_arch)
      if (extra.length > 0) lines.push(`  - SW-ARCH 多出（mapping primary 不指向本模块）: ${extra.map(pyStr).join(', ')}`)
      const missing = arr(v.missing_in_arch)
      if (missing.length > 0) lines.push(`  - mapping 应出现但 SW-ARCH 缺失: ${missing.map(pyStr).join(', ')}`)
    }
    lines.push('')
  }
  if (violations.C26_range.length > 0) {
    lines.push('### C26 range 详情', '')
    for (const v of violations.C26_range) {
      lines.push(`- **${pyStr(v.module)}** (${pyStr(v.section)}) raw=\`${pyStr(v.raw)}\` ranges=${pyRepr(v.ranges)}`)
    }
    lines.push('')
  }
  if (violations.C27_skipped.length > 0) {
    lines.push('### C27 skipped 详情', '')
    for (const v of violations.C27_skipped) {
      lines.push(`- **${pyStr(v.module)}** (${pyStr(v.section)}) skipped_swr=${arr(v.skipped_swr).map(pyStr).join(', ')}`)
    }
    lines.push('')
  }
  atomicWriteText(rt.cwd, outPath, `${lines.join('\n')}\n`)
  printLine(rt, `crosscheck written: ${outPath}`)
  printLine(rt, `  C25 mismatch: ${violations.C25_mismatch.length}`)
  printLine(rt, `  C26 range   : ${violations.C26_range.length}`)
  printLine(rt, `  C27 skipped : ${violations.C27_skipped.length}`)
  if (totalV > 0) {
    printLine(rt, '✗ FAIL — 详见 crosscheck 文件「违规汇总」节')
    return EXIT.INVALID_ARGS
  }
  printLine(rt, '✓ PASS')
  return EXIT.SUCCESS
}

/** Load a mapping JSON as an object record. */
function loadMapping(cwd: string, pathValue: string | null | undefined): JsonRecord {
  const data = readJsonFile(cwd, pathValue)
  return isRecord(data) ? data : {}
}

/** Command: quality-decisions-table. */
function cmdQualityDecisionsTable(rt: Runtime, args: Args): number {
  const mp = args.mapping ?? ''
  if (!pathExists(rt.cwd, mp)) {
    printErr(rt, `✗ mapping not found: ${mp}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = loadMapping(rt.cwd, mp)
  const catalog = rec(payload.module_catalog)
  const dims: Array<[string, string]> = [
    ['C1', 'C1 共享数据'], ['C2', 'C2 事件即时性'], ['C3', 'C3 外部依赖失效'],
    ['C4', 'C4 资源生命周期'], ['C5', 'C5 协议数据来源'],
  ]
  const cell = (qd: JsonRecord, key: string): string => {
    const d = rec(qd[key])
    const ans = text(d, 'answer').trim()
    const design = text(d, 'design').trim()
    if (ans === '是' && design) return `是：${design.replace(/\|/g, '/').replace(/\n/g, ' ')}`
    return ans || '-'
  }
  const lines = [
    `| 模块 | MOD-ID | ${dims.map(([, h]) => h).join(' | ')} |`,
    `|------|--------|${dims.map(() => '------------').join('|')}|`,
  ]
  let missing = 0
  let exemptRows = 0
  const legacy = isLegacyCoding(rt.variant)
  for (const mid of sortStrings(Object.keys(catalog))) {
    const info = rec(catalog[mid])
    const action = text(info, 'module_action')
    const qd = rec(info.quality_decisions)
    const name = text(info, 'name', '-') || '-'
    const hasQd = Object.keys(qd).length > 0
    if (legacy || action === 'new' || action === 'evolve') {
      if (!hasQd) missing += 1
      lines.push(`| ${name} | ${mid} | ${dims.map(([k]) => cell(qd, k)).join(' | ')} |`)
    } else if (!hasQd) {
      exemptRows += 1
      lines.push(`| ${name} | ${mid} | ${dims.map(() => '不适用').join(' | ')} |`)
    } else {
      lines.push(`| ${name} | ${mid} | ${dims.map(([k]) => cell(qd, k)).join(' | ')} |`)
    }
  }
  if (missing > 0) {
    lines.push('')
    lines.push(legacy
      ? `> ⚠ ${missing} 个模块 quality_decisions 缺失（JSON 单源未写入，见 swe-arch 任务 7.3；mapping-validate --require-arch-complete 可硬校验）`
      : `> ⚠ ${missing} 个 new/evolve 模块 quality_decisions 缺失（JSON 单源未写入，见 swe-arch 任务 7.3；mapping-validate --require-arch-complete 可硬校验）`)
  }
  if (exemptRows > 0) {
    lines.push('')
    lines.push(`> 注：${exemptRows} 个 retain/reuse/deprecated/remove 模块无质量决策要求（无基线演进），单元格标「不适用」。`)
  }
  printLine(rt, lines.join('\n'))
  return EXIT.SUCCESS
}

const ARCH_LAYER_ORDER = ['APP', 'SRV', 'HAL_DRV', 'BSP', 'HAL', 'DRV']
const LOAD_TH_M = 10
const LOAD_TH_H = 20
const LOAD_TH_U_SPREAD = 15

/** Command: mapping-preview-render. */
function cmdMappingPreviewRender(rt: Runtime, args: Args): number {
  const mp = args.mapping ?? ''
  if (!pathExists(rt.cwd, mp)) {
    printErr(rt, `✗ mapping not found: ${mp}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = loadMapping(rt.cwd, mp)
  const catalog = rec(payload.module_catalog)
  const implLoad = aggregateImplLoad(payload)
  const pendOf = (mid: string): [number, number, number] => {
    const ld = implLoad[mid] ?? { existing: 0, partial: 0, new: 0, total: 0 }
    return [Number(ld.partial ?? 0) + Number(ld.new ?? 0), Number(ld.existing ?? 0), Number(ld.total ?? 0)]
  }
  const loadOf = (pend: number): string => (pend > LOAD_TH_H ? 'H' : pend > LOAD_TH_M ? 'M' : 'N')
  const pendings: Record<string, number> = {}
  for (const mid of Object.keys(catalog)) pendings[mid] = pendOf(mid)[0]
  const values = Object.values(pendings)
  const pmax = values.length > 0 ? Math.max(...values) : 0
  const pmin = values.length > 0 ? Math.min(...values) : 0
  const uFlag = pmax - pmin > LOAD_TH_U_SPREAD
  const lines = [
    '## 模块清单表（机械渲染，与 SW-ARCH §6 同源）', '',
    '| 模块ID | 模块名 | 层级 | module_action | 承载需求数 | 已实现 | 待执行 | 负载 | source_of_truth | parent_link | 职责 |',
    '|--------|--------|------|---------------|-----------|--------|--------|------|-----------------|-------------|------|',
  ]
  for (const layer of ARCH_LAYER_ORDER) {
    const mods = sortStrings(Object.keys(catalog)).filter(mid => text(rec(catalog[mid]), 'layer') === layer)
    for (const mid of mods) {
      const info = rec(catalog[mid])
      const [pend, exist, total] = pendOf(mid)
      let dutyValue = text(info, 'duty').replace(/\n/g, ' ').replace(/\|/g, '/').slice(0, 80)
      if (!dutyValue.trim()) dutyValue = '⚠ 缺职责描述'
      const pm = info.parent_module
      let plink = '<!-- AI: 父链路管理模块 -->'
      if (pyTruthy(pm)) plink = `<!-- AI: parent_module=${pyStr(pm)} -->`
      lines.push(`| ${mid} | ${text(info, 'name', '-') || '-'} | ${layer} | **${text(info, 'module_action', '-') || '-'}** | ${total} | ${exist} | ${pend} | ${loadOf(pend)} | <!-- AI --> | ${plink} | ${dutyValue} |`)
    }
  }
  lines.push('', '> source_of_truth / parent_link 为语义列（catalog 不存），由冻结点 AI 填；其余列机械派生。', '', '## 负载分布建议（机械）', '')
  const hMods = Object.keys(catalog).filter(mid => (pendings[mid] ?? 0) > LOAD_TH_H)
    .map(mid => [mid, pendings[mid] ?? 0] as const)
    .sort((a, b) => b[1] - a[1])
  if (hMods.length > 0) {
    lines.push('**H（待执行 >20，建议拆 .c）：**')
    for (const [mid, pn] of hMods) {
      const info = rec(catalog[mid])
      const nm = 'name' in info && info.name !== null && info.name !== undefined ? pyStr(info.name) : mid
      lines.push(`- \`${mid}\` 待执行 ${pn} 条 → <!-- AI: 拆分方案，如 ${nm}_core.c + ${nm}_xxx.c -->`)
    }
  }
  if (uFlag) {
    lines.push('')
    lines.push(`**U（模块间待执行极差 >${LOAD_TH_U_SPREAD}，max=${pmax}/min=${pmin}）：** <!-- AI: 点名两端模块 -->`)
  }
  if (hMods.length === 0 && !uFlag) {
    lines.push('> 无 H/U 模块，负载分布正常。')
  }
  printLine(rt, lines.join('\n'))
  return EXIT.SUCCESS
}

/** Command: mapping-review-render. */
function cmdMappingReviewRender(rt: Runtime, args: Args): number {
  const mp = args.mapping ?? ''
  if (!pathExists(rt.cwd, mp)) {
    printErr(rt, `✗ mapping not found: ${mp}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = loadMapping(rt.cwd, mp)
  const catalog = rec(payload.module_catalog)
  const modules = rec(payload.modules)
  const swrByP: Record<string, Array<[string, string]>> = {}
  let skipped = 0
  let noPrimary = 0
  for (const sid of sortStrings(Object.keys(modules))) {
    const info = rec(modules[sid])
    if (pyTruthy(info.skipped)) {
      skipped += 1
      continue
    }
    const p = text(info, 'primary')
    if (!p) {
      noPrimary += 1
      continue
    }
    const swrGroup = swrByP[p] ?? (swrByP[p] = [])
    swrGroup.push([sid, text(info, 'title')])
  }
  const lines = ['## SWR 映射审核清单（机械渲染，按 primary 分组）', '']
  for (const mid of sortStrings(Object.keys(swrByP))) {
    const info = rec(catalog[mid])
    const action = text(info, 'module_action', '-') || '-'
    const isNew = ['new', 'evolve'].includes(action) ? '是' : '否'
    const swrs = swrByP[mid] ?? []
    lines.push(`### ${mid} ${text(info, 'name', '-') || '-'}（层级 ${text(info, 'layer', '-') || '-'} / module_action ${action} / 是否新增 ${isNew} / 需求数 ${swrs.length}）`)
    lines.push('', '| SWR-ID | 标题 |', '|--------|------|')
    for (const [sid, titleValue] of swrs) {
      lines.push(`| ${sid} | ${titleValue.replace(/\|/g, '/').replace(/\n/g, ' ')} |`)
    }
    lines.push('')
  }
  if (skipped > 0) lines.push(`> 跳过(skipped) SWR ${skipped} 条（未列入分组）。`)
  if (noPrimary > 0) lines.push(`> ⚠ ${noPrimary} 条 SWR 无 primary 归属（mapping-validate 应已告警）。`)
  printLine(rt, lines.join('\n'))
  return EXIT.SUCCESS
}

/** Command: mapping-divergence. */
function cmdMappingDivergence(rt: Runtime, args: Args): number {
  const mp = args.mapping ?? ''
  if (!pathExists(rt.cwd, mp)) {
    printErr(rt, `✗ mapping not found: ${mp}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = loadMapping(rt.cwd, mp)
  const catalog = rec(payload.module_catalog)
  const modules = rec(payload.modules)
  const ciPath = args.codeInventory ?? ''
  const codeInv = pathExists(rt.cwd, ciPath)
    ? JSON.parse(readTextIfExists(rt.cwd, ciPath) ?? '{}') as JsonRecord : {}
  const terms = loadTechTerms(rt.cwd, args.termsFile)
  let modSymbols: Record<string, Set<string>> = {}
  const symbolsJson = args.symbolsJson
  if (symbolsJson && pathExists(rt.cwd, symbolsJson)) {
    try {
      const cached = JSON.parse(readTextIfExists(rt.cwd, symbolsJson) ?? '{}') as JsonRecord
      for (const mid of Object.keys(cached)) {
        modSymbols[mid] = new Set(arr(cached[mid]).map(item => text(rec(item), 'name').toLowerCase()))
      }
    } catch (_error) {
      modSymbols = {}
    }
  }
  if (Object.keys(modSymbols).length === 0) {
    for (const mid of Object.keys(catalog)) {
      const srcDir = getModuleSrcDir(mid, catalog, codeInv)
      if (!srcDir) continue
      const exclude = new Set<string>()
      for (const subInfo of Object.values(rec(rec(codeInv[mid]).submodules))) {
        const sd = text(rec(subInfo), 'dir')
        if (sd) exclude.add(resolvePath(rt.cwd, sd))
      }
      modSymbols[mid] = collectCodeSymbols(rt.cwd, srcDir, exclude)
    }
  }
  const coverageFor = (tokens: readonly string[], syms: Set<string>): number => {
    if (tokens.length === 0 || syms.size === 0) return 0
    let matched = 0
    for (const tok of tokens) {
      const cands = [tok]
      if (/[一-鿿]/.test(tok)) {
        cands.length = 0
        for (const word of terms[tok] ?? []) cands.push(word)
        cands.push(tok)
      }
      if (cands.some(c => [...syms].some(sym => sym.includes(c)))) matched += 1
    }
    return matched / tokens.length
  }
  const divergences: Array<[string, string, string, string, number, number]> = []
  let checked = 0
  for (const sid of sortStrings(Object.keys(modules))) {
    const info = rec(modules[sid])
    const primary = text(info, 'primary')
    const titleValue = text(info, 'title')
    if (!primary) continue
    const tokens = tokenizeTitle(titleValue, terms)
    if (tokens.length === 0) continue
    checked += 1
    let bestMid: string | null = null
    let bestCov = 0
    for (const mid of Object.keys(modSymbols)) {
      const cov = coverageFor(tokens, modSymbols[mid] ?? new Set())
      if (cov > bestCov) {
        bestMid = mid
        bestCov = cov
      }
    }
    if (bestMid && bestMid !== primary && bestCov > 0) {
      const priCov = coverageFor(tokens, modSymbols[primary] ?? new Set())
      if (bestCov > priCov) {
        divergences.push([sid, titleValue, primary, bestMid, pyRound(bestCov, 2), pyRound(priCov, 2)])
      }
    }
  }
  const lines = [
    '## mapping-divergence 事后交叉核验（机械审计，非预填）', '',
    '> AI 映射完成后由脚本独立计算符号覆盖最高模块；与 AI primary 不一致且覆盖>0 的条目供冻结点人工重点审。不修改 mapping。', '',
  ]
  if (divergences.length === 0) {
    lines.push(`> 已核 ${checked} 条 SWR，无符号覆盖层面的 primary 分歧。`)
  } else {
    lines.push(`已核 ${checked} 条，发现 ${divergences.length} 条符号覆盖层面与 AI primary 分歧：`)
    lines.push('', '| SWR-ID | 标题 | AI primary | 机械 top-1 | top-1 覆盖 | primary 覆盖 |', '|--------|------|-----------|------------|------------|--------------|')
    for (const [sid, titleValue, primary, bestMid, bc, pc] of divergences) {
      lines.push(`| ${sid} | ${titleValue.replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 40)} | ${primary} | **${bestMid}** | ${fixed(bc, 2)} | ${fixed(pc, 2)} |`)
    }
    lines.push('')
    lines.push('> 冻结点：对上述条目核对 primary 归属（机械 top-1 仅为符号层面提示，协议内聚/跨模块语义仍以人工判断为准）。')
  }
  printLine(rt, lines.join('\n'))
  return EXIT.SUCCESS
}

/** Extract a `## N.` markdown section body. */
function extractMdSection(textValue: string, sectionNum: number): string {
  const lines = pySplitLines(textValue)
  let start: number | null = null
  for (let i = 0; i < lines.length; i += 1) {
    if (new RegExp(`^##\\s*${sectionNum}[\\.\\s、]`).test(lines[i] ?? '')) {
      start = i
      break
    }
  }
  if (start === null) return ''
  const out: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^##\s*\d/.test(line)) break
    out.push(line)
  }
  return out.join('\n').trim()
}

/** Build a relative display path from an absolute path. */
function relativeDisplay(cwd: string, target: string): string {
  const abs = isAbsolute(target) ? target : resolve(cwd, target)
  const rel = relative(cwd, abs)
  return posixPath(rel || '.')
}

/** Command: contract-evidence-prescan. */
function cmdContractEvidencePrescan(rt: Runtime, args: Args): number {
  const mpPath = args.mapping ?? ''
  if (!pathExists(rt.cwd, mpPath)) {
    printErr(rt, `✗ mapping not found: ${mpPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const payload = loadMapping(rt.cwd, mpPath)
  const catalog = rec(payload.module_catalog)
  const ciPath = args.codeInventory ?? ''
  const codeInv = pathExists(rt.cwd, ciPath)
    ? JSON.parse(readTextIfExists(rt.cwd, ciPath) ?? '{}') as JsonRecord : {}
  const fingerprint = createHash('sha256').update(readFileSync(resolvePath(rt.cwd, mpPath))).digest('hex').slice(0, 16)
  const baselineSections: JsonRecord = {}
  if (args.baselineSwArch && pathExists(rt.cwd, args.baselineSwArch)) {
    const btext = readTextIfExists(rt.cwd, args.baselineSwArch) ?? ''
    for (const [sec, key] of [[7, 'dependencies_s7'], [8, 'interaction_s8']] as Array<[number, string]>) {
      baselineSections[key] = extractMdSection(btext, sec)
    }
  }
  const moduleApis: Record<string, JsonRecord> = {}
  for (const mid of Object.keys(catalog)) {
    const srcDir = getModuleSrcDir(mid, catalog, codeInv)
    if (!srcDir) continue
    const [hdrs, apis] = publicApiEvidence(rt.cwd, srcDir)
    if (hdrs.length > 0 || apis.length > 0) {
      moduleApis[mid] = {
        headers: hdrs,
        api_count: apis.length,
        apis: apis.map(a => ({ name: text(a, 'name'), signature: text(a, 'signature'), source: text(a, 'source') })),
      }
    }
  }
  const msgEvidence: JsonRecord[] = []
  const srcRoot = args.srcRoot
  if (srcRoot && pathIsDir(rt.cwd, srcRoot)) {
    const pattern = /\b(msg_bus_\w+|dsc_\w+)\s*\(/g
    const files = rglobFiles(rt.cwd, srcRoot, '*.[ch]')
    for (const fileAbs of files) {
      if (posixPath(fileAbs).includes('/.git/')) continue
      let txt: string
      try {
        txt = readFileSync(fileAbs, 'utf8')
      } catch (_error) {
        continue
      }
      const display = posixPath(displayUnderRoot(rt.cwd, fileAbs, srcRoot))
      const splitNeedle = isFreeze(rt.variant) ? '/source/' : '/app_src/'
      for (const m of regexFindAll(pattern, txt)) {
        const ln = lineAt(txt, m.index)
        const parts = display.split(splitNeedle)
        msgEvidence.push({ file: parts[parts.length - 1] ?? display, line: ln, symbol: group(m, 1) })
        if (msgEvidence.length >= 300) break
      }
      if (msgEvidence.length >= 300) break
    }
  }
  const out = {
    schema: 'yxspec.swe-arch.contract_evidence/v1',
    mapping_fingerprint: fingerprint,
    baseline_sections: baselineSections,
    module_apis: moduleApis,
    message_bus_evidence_count: msgEvidence.length,
    message_bus_evidence: msgEvidence,
  }
  const outPath = args.out ?? ''
  writeJsonFile(rt.cwd, outPath, out, 2)
  printLine(rt, `contract-evidence-prescan: ${outPath}（指纹 ${fingerprint}，${Object.keys(moduleApis).length} 模块 API，${msgEvidence.length} msg 证据，基线 §7=${strv(baselineSections.dependencies_s7).length} §8=${strv(baselineSections.interaction_s8).length} 字节）`)
  rt.data = out
  return EXIT.SUCCESS
}

/** Extract public API prototypes from one C header file. */
function extractPublicApiPrototypes(cwd: string, headerPath: string): JsonRecord[] {
  const textValue = (readTextIfExists(cwd, headerPath) ?? '').replace(/\r\n?/g, '\n')
  const apis: JsonRecord[] = []
  const pattern = /^\s*([A-Za-z_][\w\s*]*?\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*;)/gm
  for (const match of regexFindAll(pattern, textValue)) {
    const signature = group(match, 1).split(/\s+/).join(' ').replace(/;$/, '')
    const name = group(match, 2)
    const line = lineAt(textValue, match.index)
    const source = posixPath(headerPath)
    apis.push({ name, signature, source: `${source}:${line}` })
  }
  return apis
}

/** Extract public API prototypes from a source file or directory. */
function publicApiEvidence(cwd: string, sourcePath: string | null | undefined): [string[], JsonRecord[]] {
  const sourceHeaders: string[] = []
  const existingPublicApis: JsonRecord[] = []
  if (!sourcePath) return [sourceHeaders, existingPublicApis]
  const abs = resolvePath(cwd, sourcePath)
  if (!existsSync(abs)) return [sourceHeaders, existingPublicApis]
  const headers: string[] = []
  let isFile = false
  try {
    isFile = statSync(abs).isFile()
  } catch (_error) {
    isFile = false
  }
  if (isFile && (abs.endsWith('_if.h') || abs.endsWith('_api.h'))) {
    headers.push(sourcePath)
  } else if (pathIsDir(cwd, abs)) {
    for (const pattern of ['*_if.h', '*_api.h']) {
      for (const fileAbs of rglobFiles(cwd, abs, pattern)) {
        const rel = relative(abs, fileAbs)
        headers.push(posixPath(join(sourcePath, rel)))
      }
    }
  }
  const unique = new Map<string, string>()
  for (const header of headers) {
    const resolved = resolvePath(cwd, header)
    if (!unique.has(resolved)) unique.set(resolved, header)
  }
  const entries = [...unique.entries()].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  for (const [, header] of entries) {
    sourceHeaders.push(posixPath(header))
    existingPublicApis.push(...extractPublicApiPrototypes(cwd, header))
  }
  return [sourceHeaders, existingPublicApis]
}

/** Map module ids to their primary SWR ids. */
function primarySwrsByModule(mapping: JsonRecord): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const swrId of Object.keys(rec(mapping.modules))) {
    const item = rec(rec(mapping.modules)[swrId])
    if (pyTruthy(item.skipped)) continue
    const primary = text(item, 'primary')
    if (primary) (out[primary] ??= []).push(swrId)
  }
  return out
}

const PROTO_DECL_RE = /^\s*([A-Za-z_][\w\s*]*?\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*;)/gm

/** Scan all `.h` files under app_src and index function declarations. */
function buildSymbolHeaderIndex(cwd: string, appSrcDir: string | null | undefined): Record<string, string> {
  if (!appSrcDir) return {}
  const rootAbs = resolvePath(cwd, appSrcDir)
  if (!pathIsDir(cwd, rootAbs)) return {}
  const index: Record<string, string> = {}
  for (const fileAbs of rglobFiles(cwd, rootAbs, '*.h')) {
    let textValue: string
    try {
      textValue = readFileSync(fileAbs, 'utf8')
    } catch (_error) {
      continue
    }
    for (const m of regexFindAll(PROTO_DECL_RE, textValue)) {
      const name = group(m, 2)
      if (C_FN_KEYWORDS.has(name)) continue
      if (!(name in index)) index[name] = posixPath(relative(rootAbs, fileAbs))
    }
  }
  return index
}

/**
 * Build contract module entries from parsed modules and mapping.
 * @param cwd - workspace root.
 * @param mods - parsed module records.
 * @param mapping - mapping payload.
 * @returns contract module entries.
 */
export function contractModuleEntries(cwd: string, mods: JsonRecord, mapping: JsonRecord): JsonRecord[] {
  const catalog = rec(mapping.module_catalog)
  const swrsByMod = primarySwrsByModule(mapping)
  const entries: JsonRecord[] = []
  for (const mid of sortStrings(Object.keys(mods))) {
    const mod = rec(mods[mid])
    const cat = rec(catalog[mid])
    const primarySwrs = swrsByMod[mid] ?? []
    const evidenceRefs: unknown[] = []
    if (primarySwrs.length > 0) evidenceRefs.push(...primarySwrs)
    if (pyTruthy(cat.source_dir)) evidenceRefs.push(cat.source_dir)
    const [sourceHeaders, existingApis] = publicApiEvidence(cwd, text(cat, 'source_dir'))
    const reuseSource = arr(cat.reuse_source)
    const action = text(cat, 'module_action') || text(mod, 'baseline_action')
    entries.push({
      module_id: mid,
      module_name: text(mod, 'name') || text(cat, 'name'),
      layer: text(mod, 'layer') || text(cat, 'layer') || modLayer(mid),
      module_action: action,
      parent_module: cat.parent_module ?? mod.parent ?? null,
      responsibility: text(mod, 'duty'),
      source_path: cat.source_dir ?? null,
      baseline_if_ref: cat.baseline_if_ref ?? null,
      source_headers: sourceHeaders,
      existing_public_apis: existingApis,
      reuse_source: reuseSource,
      interface_evidence_status: sourceHeaders.length > 0 || existingApis.length > 0 || reuseSource.length > 0 ? 'strong' : 'weak',
      primary_swrs: primarySwrs,
      secondary_refs: [],
      protocol_refs: [],
      dependency_refs: [],
      dsc_refs: [],
      interface_impact_hint: action === 'evolve' || action === 'new' ? 'generate_if_mod' : 'baseline_reference',
      action_reason: text(cat, 'rationale') || text(cat, 'primary_allowed_reason') || text(mod, 'duty'),
      evidence_refs: evidenceRefs,
      derived_from: primarySwrs,
    })
  }
  return entries
}

/**
 * Build contract dependency entries from dependency map.
 * @param deps - caller to dependency records map.
 * @returns contract dependency entries.
 */
export function contractDependencyEntries(deps: Record<string, JsonRecord[]>): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const caller of sortStrings(Object.keys(deps))) {
    for (const item of deps[caller] ?? []) {
      let derived: unknown[] = []
      const derivedRaw = item.derived_from
      if (typeof derivedRaw === 'string') derived = derivedRaw ? [derivedRaw] : []
      else if (Array.isArray(derivedRaw)) derived = derivedRaw.slice()
      out.push({
        caller_module: caller,
        callee_module: item.callee_id ?? null,
        type: text(item, 'kind') || 'API',
        reason: text(item, 'note'),
        derived_from: derived.length > 0 ? derived : [caller, item.callee_id],
      })
    }
  }
  return out
}

/** Parse DSC data items from SW-ARCH semantic tables. */
function parseDscContractFromArch(archText: string): JsonRecord[] {
  const block = extractSemanticBlock(archText, 'cross_module_contract')
  const table = block ? extractTableAfterMarker(block, 'dsc') : ''
  const rows = parseMarkdownTableRows(table)
  const out: JsonRecord[] = []
  for (const row of rows) {
    const share = text(row, 'dsc 数据项') || text(row, 'share_data') || text(row, 'data_item')
    if (!share) continue
    const writerRaw = text(row, '写方模块') || text(row, 'publisher') || text(row, 'writer')
    const readersRaw = text(row, '读方模块') || text(row, 'subscribers') || text(row, 'readers')
    const writerModules = regexFindAll(/MOD-\d{3}/g, writerRaw).map(m => m[0])
    const readerModules = regexFindAll(/MOD-\d{3}/g, readersRaw).map(m => m[0])
    out.push({
      share_data: share,
      share_data_type: text(row, '类型') || text(row, 'type'),
      publisher_modules: writerModules,
      subscriber_modules: readerModules,
      sync: text(row, '同步机制') || text(row, 'sync'),
      description: text(row, '说明') || text(row, 'description'),
      derived_from: text(row, 'derived_from') || 'SW-ARCH',
    })
  }
  return out
}

/** Parse message-bus rows from SW-ARCH semantic tables. */
function parseMessageBusFromArch(archText: string): JsonRecord[] {
  const block = extractSemanticBlock(archText, 'cross_module_contract')
  const table = block ? extractTableAfterMarker(block, 'message_bus') : ''
  const rows = parseMarkdownTableRows(table)
  const out: JsonRecord[] = []
  for (const row of rows) {
    const msg = text(row, '消息 id') || text(row, '消息id') || text(row, 'message_id')
      || text(row, 'msg_id') || text(row, '消息')
    if (!msg || msg === '-') continue
    const pubRaw = text(row, '发布方模块') || text(row, '发布方') || text(row, 'publisher')
    const subRaw = text(row, '订阅方模块') || text(row, '订阅方') || text(row, 'subscribers')
    const pubMods = regexFindAll(/MOD-\d{3}/g, pubRaw).map(m => m[0])
    const subMods = regexFindAll(/MOD-\d{3}/g, subRaw).map(m => m[0])
    if (pubMods.length === 0 && subMods.length === 0) continue
    out.push({
      message_id: msg,
      publisher_modules: pubMods,
      subscriber_modules: subMods,
      payload_type: text(row, 'payload 结构体') || text(row, 'payload') || text(row, '载荷'),
      description: text(row, '说明') || text(row, 'description'),
      derived_from: text(row, 'derived_from') || 'SW-ARCH',
    })
  }
  return out
}

/** Load `.arch_modules.json` keyed by module id. */
function archModulesIndex(cwd: string, pathValue: string | null | undefined): Record<string, JsonRecord> {
  if (!pathValue) return {}
  const data = readJsonFile(cwd, pathValue)
  if (!isRecord(data)) return {}
  const out: Record<string, JsonRecord> = {}
  for (const item of arr(data.modules)) {
    const record = rec(item)
    const mid = text(record, 'module_id')
    if (mid) out[mid] = record
  }
  return out
}

/** Build module catalog entries from contract modules with arch-module fallback data. */
function moduleCatalogFromContract(contract: unknown, archModules: Record<string, JsonRecord> = {}): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {}
  if (!isRecord(contract)) return out
  for (const raw of arr(contract.modules)) {
    const item = rec(raw)
    const mid = text(item, 'module_id')
    if (!mid) continue
    const archItem = rec(archModules[mid])
    out[mid] = {
      module_id: mid,
      module_name: text(item, 'module_name') || text(item, 'name') || text(archItem, 'module_name'),
      module_action: text(item, 'module_action'),
      module_type: text(item, 'module_type') || text(item, 'type') || text(archItem, 'module_type'),
      layer: text(item, 'layer'),
      parent_module: text(item, 'parent_module'),
      responsibility: text(item, 'responsibility'),
      source_path: text(item, 'source_path'),
      arch_anchor: text(archItem, 'arch_anchor'),
      arch_anchor_line: Number(archItem.arch_anchor_line ?? 0),
      assembly_hint: archItem.assembly_hint ?? {},
      primary_swrs: item.primary_swrs ?? [],
      dependency_refs: item.dependency_refs ?? [],
      derived_from: item.derived_from ?? item.primary_swrs ?? [],
      quality_decisions: item.quality_decisions ?? {},
    }
  }
  return out
}

/** Build the SWR ownership index from a mapping. */
function swrOwnershipFromMapping(mapping: JsonRecord): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {}
  for (const swrId of Object.keys(rec(mapping.modules))) {
    const item = rec(rec(mapping.modules)[swrId])
    out[swrId] = {
      title: text(item, 'title'),
      primary_module: item.primary ?? null,
      secondary_modules: item.secondary ?? [],
      skipped: pyTruthy(item.skipped),
      derived_from: item.derived_from ?? swrId,
      impl_status: text(item, 'impl_status'),
    }
  }
  return out
}

/** Map SWR ids to impl_status for one module's primary SWRs. */
function swrImplForModule(registry: JsonRecord, moduleId: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const swrId of Object.keys(rec(registry.swr_ownership))) {
    const owner = rec(rec(registry.swr_ownership)[swrId])
    if (text(owner, 'primary_module') === moduleId) out[swrId] = text(owner, 'impl_status')
  }
  return out
}

/** Split free-form module names from an assembly sequence text. */
function splitModuleNames(raw: string): string[] {
  return regexFindAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, raw || '')
    .map(m => m[0])
    .filter(x => !/^(?:MOD|APP|FUNC|REG|CREATE)/.test(x))
}

/**
 * Parse assembly sequence, falling back to free-form sequence lines.
 * @param archText - SW-ARCH markdown text.
 * @returns app_main and fw_main assembly sequence records.
 */
export function parseAssemblySequenceFlexible(archText: string): Record<string, JsonRecord> {
  const assembly = parseAssemblySequence(archText)
  if (arr(obj(assembly, 'app_main').order).length > 0 || arr(obj(assembly, 'fw_main').order).length > 0) {
    return assembly
  }
  const out: Record<string, JsonRecord> = {
    app_main: { file: '', function: '', order: [] },
    fw_main: { file: '', function: '', order: [] },
  }
  const endLook = '(?:APP\\s+装配序列|^#{1,6}\\s|(?![\\s\\S]))'
  const funcMatch = regexSearch(new RegExp(
    'FUNC\\s+装配序列\\s*(?:（|\\()([^）)]+)(?:）|\\))\\s*[:：]\\s*\\n(.+?)(?=' + endLook + ')', 'ms',
  ), archText)
  const appMatch = regexSearch(new RegExp(
    'APP\\s+装配序列\\s*(?:（|\\()([^）)]+)(?:）|\\))\\s*[:：]\\s*\\n(.+?)(?=(?:FUNC\\s+装配序列|^#{1,6}\\s|(?![\\s\\S])))', 'ms',
  ), archText)
  const fill = (match: RegExpExecArray | null, key: string): void => {
    if (match === null) return
    const loc = group(match, 1).trim()
    if (loc.includes('::')) {
      const idx = loc.indexOf('::')
      obj(out, key).file = loc.slice(0, idx).trim()
      obj(out, key).function = loc.slice(idx + 2).trim()
    }
    const seq = group(match, 2)
    const ordered = regexFindAll(/#\d+\s+([A-Za-z_][A-Za-z0-9_]*)/g, seq).map(m => group(m, 1))
    obj(out, key).order = ordered.length > 0 ? ordered : splitModuleNames(seq)
  }
  fill(funcMatch, 'fw_main')
  fill(appMatch, 'app_main')
  return out
}

/** Parse IF-MOD API details keyed by module and function. */
function parseIfModDetails(cwd: string, ifDir: string): Record<string, Record<string, JsonRecord>> {
  const details: Record<string, Record<string, JsonRecord>> = {}
  if (!pathExists(cwd, ifDir)) return details
  for (const pathAbs of collectIfModFiles(cwd, ifDir)) {
    const textValue = (readTextIfExists(cwd, pathAbs) ?? '').replace(/\r\n?/g, '\n')
    const moduleId = moduleFromIfMod(pathAbs, textValue)
    if (!moduleId) continue
    const headerMatch = /\*\*头文件[：:]\*\*\s*`?([^`\n]+?)`?\s*$/m.exec(textValue)
    const headerPath = headerMatch ? group(headerMatch, 1).trim() : ''
    const prototypes: Record<string, string> = {}
    for (const proto of regexFindAll(/```c\s*\n\s*([^;\n]+?\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]+?\);)\s*\n```/gs, textValue)) {
      prototypes[group(proto, 2)] = group(proto, 1).split(/\s+/).join(' ')
    }
    const apiRows = parseApiTableRows(textValue, displayUnderRoot(cwd, pathAbs, ifDir), moduleId)
    for (const row of apiRows) {
      const fn = row.function
      const modDetails = details[moduleId] ?? (details[moduleId] = {})
      modDetails[fn] = {
        api_id: row.api_id,
        function: fn,
        header_path: headerPath,
        signature: prototypes[fn] ?? '',
        source: row.source,
        line: row.line,
      }
    }
  }
  return details
}

/** Calculate API call-quality classification. */
function apiQuality(fn: string, signature: string, dependencyCallers: readonly string[]): JsonRecord {
  const nameStatus = /_api(?:_\d+)?$/.test(fn || '') ? 'placeholder_like' : 'stable'
  const signatureStatus = /const\s+void\s*\*\s*request/.test(signature || '') ? 'generic_request_status' : 'specific'
  let callPermission = 'allowed'
  if (nameStatus === 'placeholder_like' || signatureStatus === 'generic_request_status') {
    callPermission = dependencyCallers.length > 0 ? 'needs_review' : 'provider_only'
  }
  return { name_status: nameStatus, signature_status: signatureStatus, call_permission: callPermission }
}

/** Build the interface_contract registry subsection. */
function buildInterfaceContract(
  cwd: string,
  ifIndex: string,
  ifDir: string,
  dependencies: JsonRecord[],
  appSrcDir: string | null | undefined,
): Record<string, JsonRecord[]> {
  const details = parseIfModDetails(cwd, ifDir)
  const [indexRows] = loadAllApiRows(cwd, ifIndex, null)
  const symbolHeaders = buildSymbolHeaderIndex(cwd, appSrcDir)
  const callersByProvider: Record<string, Set<string>> = {}
  for (const dep of dependencies) {
    const caller = text(dep, 'caller_module') || text(dep, 'caller')
    const callee = text(dep, 'callee_module') || text(dep, 'callee')
    if (caller && callee) (callersByProvider[callee] ??= new Set()).add(caller)
  }
  const out: Record<string, JsonRecord[]> = {}
  for (const row of indexRows) {
    const mid = text(row, 'module_id')
    if (!mid) continue
    const fn = text(row, 'function')
    const detail = rec(rec(details[mid])[fn])
    const signature = text(detail, 'signature')
    const callers = sortStrings(callersByProvider[mid] ?? new Set())
    let headerPath: string
    let headerSource: string
    if (fn && fn in symbolHeaders) {
      headerPath = symbolHeaders[fn] ?? ''
      headerSource = 'verified'
    } else {
      headerPath = text(detail, 'header_path')
      headerSource = 'planned'
    }
    const midEntries = out[mid] ?? (out[mid] = [])
    midEntries.push({
      api_id: row.api_id,
      provider_module: mid,
      function: fn,
      interface_action: text(row, 'interface_action'),
      signature,
      header_path: headerPath,
      header_path_source: headerSource,
      callers,
      derived_from: [],
      quality: apiQuality(fn, signature, callers),
    })
  }
  for (const callee of Object.keys(callersByProvider)) {
    if (callee in out) continue
    const retainEntries = out[callee] ?? (out[callee] = [])
    retainEntries.push({
      api_id: '',
      provider_module: callee,
      function: '',
      interface_action: 'retain',
      signature: '',
      header_path: '',
      header_path_source: 'planned',
      callers: sortStrings(callersByProvider[callee] ?? new Set()),
      derived_from: ['sw-arch-dependency-table'],
      quality: { name_status: 'stable', signature_status: 'specific', call_permission: 'allowed' },
    })
  }
  return out
}

/** Validate interface_contract provider entries and count header sources. */
function interfaceContractValidation(interfaceContract: Record<string, JsonRecord[]>): [JsonRecord[], JsonRecord] {
  const errors: JsonRecord[] = []
  let verified = 0
  let planned = 0
  const plannedFunctions: string[] = []
  for (const mid of Object.keys(interfaceContract)) {
    for (const e of interfaceContract[mid] ?? []) {
      if (text(e, 'header_path_source', 'planned') === 'verified') verified += 1
      else {
        planned += 1
        if (text(e, 'function')) plannedFunctions.push(`${mid}/${text(e, 'function')}`)
      }
      if (!text(e, 'function') && text(e, 'interface_action') !== 'retain') {
        errors.push({
          type: 'interface_contract_empty_function',
          message: `${mid}: interface_action=${text(e, 'interface_action') || '空'} 的 provider 条目 function 为空`,
        })
      }
    }
  }
  return [errors, { verified, planned, planned_functions: plannedFunctions.slice(0, 20) }]
}

/** Build shared_type_contract entries from sw-shared-types markdown. */
function sharedTypeContractFromMarkdown(cwd: string, pathValue: string | null | undefined): JsonRecord[] {
  if (!pathValue || !pathExists(cwd, pathValue)) return []
  const textValue = readTextIfExists(cwd, pathValue) ?? ''
  const out: JsonRecord[] = []
  for (const line of pySplitLines(textValue)) {
    if (!line.trim().startsWith('|') || !line.includes('|')) continue
    const cells = stripChars(stripChars(line.trim(), '|'), ' ').split('|')
      .map(cell => stripChars(cell.trim(), '`'))
    if (cells.length >= 3 && (cells[0] ?? '') && !['类型名', '名称'].includes(cells[0] ?? '')) {
      if (/\b(?:enum|struct|typedef|)\b/.test(line)) {
        out.push({
          name: cells[0],
          definition: cells[1] ?? '',
          defined_in: cells[2] ?? '',
          raw: line.trim(),
        })
      }
    }
  }
  return out
}

/** Build shared_type_contract entries from a classify JSON file. */
function sharedTypeContractFromClassify(cwd: string, classifyPath: string | null | undefined): JsonRecord[] {
  if (!classifyPath || !pathExists(cwd, classifyPath)) return []
  const classify = readJsonFile(cwd, classifyPath)
  if (!isRecord(classify)) return []
  const out: JsonRecord[] = []
  for (const section of ['new_definitions', 'existing_shared_types']) {
    for (const raw of arr(classify[section])) {
      const item = rec(raw)
      if (!isRecord(raw) || !pyTruthy(item.name)) continue
      const entry: JsonRecord = {
        name: item.name,
        kind: text(item, 'kind'),
        definition_status: text(item, 'definition_status') || (section === 'existing_shared_types' ? 'existing' : 'new'),
        defined_in: text(item, 'definition_at'),
        ref_modules: item.ref_modules ?? [],
        origin: text(item, 'origin'),
      }
      for (const opt of ['type_name', 'publisher_modules', 'subscriber_modules', 'suggested_header', 'description', 'message_id', 'derived_from']) {
        if (pyTruthy(item[opt])) entry[opt] = item[opt]
      }
      out.push(entry)
    }
  }
  return out
}

/** Validate contract modules/freeze against mapping module catalog. */
function registryValidation(contract: JsonRecord, mapping: JsonRecord): JsonRecord {
  const errors: JsonRecord[] = []
  const contractIds = new Set<string>()
  for (const raw of arr(contract.modules)) {
    const mid = text(rec(raw), 'module_id')
    if (mid) contractIds.add(mid)
  }
  const mappingIds = new Set(Object.keys(rec(mapping.module_catalog)))
  if (contractIds.size !== mappingIds.size || [...contractIds].some(id => !mappingIds.has(id))) {
    errors.push({
      type: 'module_set_mismatch',
      message: 'contract.modules 与 mapping.module_catalog 模块集合不一致',
      missing_in_mapping: sortStrings([...contractIds].filter(id => !mappingIds.has(id))),
      extra_in_mapping: sortStrings([...mappingIds].filter(id => !contractIds.has(id))),
    })
  }
  if (!pyTruthy(obj(contract, 'freeze').confirmed)) {
    errors.push({ type: 'contract_not_confirmed', message: 'sw-arch-if-contract.freeze.confirmed 必须为 true' })
  }
  return { status: errors.length === 0 ? 'pass' : 'fail', errors }
}

// -------------------- UI business contract (arch-if variant) --------------------

const UI_BUSINESS_CONTRACT_SCHEMA = 'yxspec.ui-business-contract/v1'
const UI_ENDPOINT_KINDS = new Set(['hmi_message', 'ipc_publish', 'ipc_subscribe', 'public_api', 'internal_state'])
const UI_ENDPOINT_STATUSES = new Set(['existing_retain', 'implementation_only', 'unresolved', 'designed_new', 'pending_source'])
const UI_BINDING_KINDS = new Set(['command_feedback', 'state_only', 'local'])
const UI_BINDING_ENDPOINT_FIELDS = [
  'request_endpoint', 'command_endpoint', 'feedback_endpoint', 'display_endpoint', 'state_endpoint',
]

/** Compute a file SHA-256 hash. */
function uiSha256(cwd: string, file: string): string {
  return createHash('sha256').update(readFileSync(resolvePath(cwd, file))).digest('hex')
}

/** Compute a workspace-relative POSIX path. */
function uiRelpath(cwd: string, pathValue: string, workspaceRoot: string): string {
  try {
    return posixPath(relative(workspaceRoot, resolvePath(cwd, pathValue)))
  } catch (_error) {
    return posixPath(pathValue)
  }
}

/** Resolve a UI contract endpoint source reference. */
function uiSourcePath(_cwd: string, relPath: unknown, sourceRoot: unknown, workspaceRoot: string): string | null {
  const raw = strv(relPath).replace(/:\d[\d,-]*\s*$/, '').trim()
  if (!raw) return null
  if (isAbsolute(raw)) return raw
  const posix = raw.replace(/\\/g, '/')
  const root = strv(sourceRoot).replace(/^\/+|\/+$/g, '')
  const base = workspaceRoot
  if (root && (posix === root || posix.startsWith(`${root}/`))) return resolve(base, posix)
  return root ? resolve(base, root, posix) : resolve(base, posix)
}

/** Collect module references from one UI endpoint. */
function uiModuleRefs(endpoint: JsonRecord): Set<string> {
  const out = new Set<string>()
  for (const side of ['provider', 'consumer']) {
    const object = rec(endpoint[side])
    if (isRecord(endpoint[side])) {
      if (pyTruthy(object.module_id)) out.add(pyStr(object.module_id))
      for (const key of ['co_provider_module_id', 'co_consumer_module_id']) {
        if (pyTruthy(object[key])) out.add(pyStr(object[key]))
      }
    }
  }
  for (const key of ['co_provider_module_id', 'co_consumer_module_id']) {
    if (pyTruthy(endpoint[key])) out.add(pyStr(endpoint[key]))
  }
  return out
}

/** Collect module references across a UI binding's endpoints. */
function uiBindingModuleRefs(binding: JsonRecord, endpointById: Record<string, JsonRecord>): Set<string> {
  const out = new Set<string>()
  for (const field of UI_BINDING_ENDPOINT_FIELDS) {
    const ep = endpointById[pyStr(binding[field])]
    if (ep) {
      for (const ref of uiModuleRefs(ep)) out.add(ref)
    }
  }
  return out
}

/** Validate a UI business contract and compute module consumption eligibility. */
function uiValidateContract(
  cwd: string,
  contract: JsonRecord,
  moduleIds: Set<string>,
  ifIndexText: string,
  workspaceRoot: string,
  publicApiCounts?: { if_index_action_rows?: number; allowed_apis?: number },
  contractPath?: string | null,
): JsonRecord {
  const errors: JsonRecord[] = []
  const sourceRoot = text(contract, 'source_root')
  const contractModules = arr(contract.modules).filter(isRecord)
  const contractModuleIds = new Set<string>()
  for (const m of contractModules) {
    const mid = text(m, 'module_id')
    if (mid) contractModuleIds.add(mid)
  }
  const endpoints = arr(contract.endpoints).filter(isRecord)
  const bindings = arr(contract.bindings).filter(isRecord)
  const endpointById: Record<string, JsonRecord> = {}
  const bindingById: Record<string, JsonRecord> = {}
  const textCache = new Map<string, string | null>()
  const err = (
    etype: string, message: string, modules?: Iterable<string> | null,
    endpoint?: string, binding?: string,
  ): void => {
    const item: JsonRecord = { type: etype, message }
    if (modules) {
      const values = sortStrings(new Set(modules))
      if (values.length > 0) item.modules = values
    }
    if (endpoint) item.endpoint = endpoint
    if (binding) item.binding = binding
    errors.push(item)
  }
  const read = (pathAbs: string): string | null => {
    if (!textCache.has(pathAbs)) {
      try {
        textCache.set(pathAbs, readFileSync(pathAbs, 'utf8'))
      } catch (_error) {
        textCache.set(pathAbs, null)
      }
    }
    return textCache.get(pathAbs) ?? null
  }
  const checkTokens = (
    pathAbs: string, tokens: string[], modules: Iterable<string> | null,
    etype: string, endpointId: string, label: string,
  ): boolean => {
    const textValue = read(pathAbs)
    if (textValue === null) {
      err('ui_endpoint_source_missing', `${endpointId}: ${label} 文件不存在 ${pathAbs}`, modules, endpointId)
      return false
    }
    const missing = tokens.filter(t => t && !textValue.includes(t))
    if (missing.length > 0) {
      err(etype, `${endpointId}: ${label} 中缺少符号 ${pyRepr(missing)}`, modules, endpointId)
      return false
    }
    return true
  }
  const defaultModules = contractModuleIds.size > 0 ? contractModuleIds : moduleIds
  if (!sourceRoot) err('ui_contract_source_root_missing', 'source_root 缺失', defaultModules)
  if (endpoints.length === 0) err('ui_contract_endpoints_empty', 'endpoints 为空', defaultModules)
  if (bindings.length === 0) err('ui_contract_bindings_empty', 'bindings 为空', defaultModules)
  for (const mid of sortStrings(contractModuleIds)) {
    if (!moduleIds.has(mid)) err('ui_contract_module_unknown', `契约模块 ${mid} 不在 registry.module_catalog`, [mid])
  }
  for (const module of contractModules) {
    const mid = text(module, 'module_id')
    if (mid && moduleIds.has(mid) && !(module.public_api_impact === null || module.public_api_impact === undefined || module.public_api_impact === 'none')) {
      err('ui_contract_public_api_impact', `${mid} 声明 public_api_impact=${pyStr(module.public_api_impact)}；UI 业务契约不得增加 public API`, [mid])
    }
  }
  const scope = rec(contract.scope)
  if (!(scope.public_api_impact === null || scope.public_api_impact === undefined || scope.public_api_impact === 'none')) {
    err('ui_contract_public_api_scope', 'scope.public_api_impact 必须为 none', defaultModules)
  }
  const counts = publicApiCounts ?? {}
  const ifIndexRows = counts.if_index_action_rows
  const allowedApis = counts.allowed_apis
  if (ifIndexRows !== undefined && allowedApis !== undefined && ifIndexRows !== allowedApis) {
    err('ui_public_api_count_mismatch', `public API 白名单 ${allowedApis} != IF-INDEX 动作行 ${ifIndexRows}；内部消息不得进入 public API 计数`, defaultModules)
  }
  const declaredChanged = scope.changed_interface_count
  const countMatch = /本次变更接口数\s*\|\s*(\d+)/.exec(ifIndexText || '')
  if (countMatch && declaredChanged !== undefined && declaredChanged !== null && Number(declaredChanged) !== Number(group(countMatch, 1))) {
    err('ui_public_api_count_mismatch', `契约 changed_interface_count=${pyStr(declaredChanged)} != IF-INDEX ${group(countMatch, 1)}`, defaultModules)
  }
  for (let idx = 0; idx < endpoints.length; idx += 1) {
    const ep = endpoints[idx] ?? {}
    const eid = text(ep, 'id') || `<endpoint#${idx}>`
    if (!pyTruthy(ep.id)) {
      err('ui_endpoint_id_missing', `endpoints[${idx}] 缺 id`, defaultModules)
    } else if (eid in endpointById) {
      err('ui_endpoint_id_duplicate', `端点 id 重复: ${eid}`, uiModuleRefs(ep), eid)
    }
    endpointById[eid] = ep
    const kind = ep.kind
    const status = ep.status
    const mods = uiModuleRefs(ep)
    if (!UI_ENDPOINT_KINDS.has(pyStr(kind))) err('ui_endpoint_kind_invalid', `${eid}: kind=${pyStr(kind)} 不受支持`, mods, eid)
    if (!UI_ENDPOINT_STATUSES.has(pyStr(status))) err('ui_endpoint_status_invalid', `${eid}: status=${pyStr(status)} 不受支持`, mods, eid)
    for (const mid of sortStrings(mods)) {
      if (!moduleIds.has(mid)) err('ui_endpoint_module_unknown', `${eid}: 模块 ${mid} 不在 registry.module_catalog`, [mid], eid)
    }
    if (pyTruthy(ep.api_id) && kind !== 'public_api') {
      err('ui_endpoint_api_id_forbidden', `${eid}: 非 public_api 端点不得声明 api_id`, mods, eid)
    }
    const apiId = ep.api_id
    if (pyTruthy(apiId) && !new RegExp(`\\b${escapeRe(pyStr(apiId))}\\b`).test(ifIndexText || '')) {
      err('ui_endpoint_api_id_unresolved', `${eid}: api_id ${pyStr(apiId)} 不在 IF-INDEX`, mods, eid)
    }
    const pending = status === 'designed_new' || status === 'pending_source'
    if (kind === 'hmi_message') {
      const msg = rec(ep.message)
      if (Object.keys(msg).length === 0) {
        err('ui_endpoint_message_missing', `${eid}: 缺 message 定义`, mods, eid)
        continue
      }
      const definedIn = msg.defined_in
      const pathValue = uiSourcePath(cwd, definedIn, sourceRoot, workspaceRoot)
      if (!pyTruthy(definedIn) || pathValue === null || !pathIsFile(cwd, pathValue)) {
        if (!pending) err('ui_endpoint_source_missing', `${eid}: message.defined_in 不存在 ${pyStr(definedIn)}`, mods, eid)
        continue
      }
      const tokens: string[] = []
      const nameConstant = strv(msg.name_constant).split('::').pop() ?? ''
      const payloadType = strv(msg.payload_type).split('::').pop() ?? ''
      tokens.push(nameConstant, payloadType)
      if (msg.payload_field) tokens.push(pyStr(msg.payload_field))
      for (const a of arr(msg.accessors)) if (a) tokens.push(pyStr(a))
      checkTokens(pathValue, tokens, mods, 'ui_endpoint_source_token_missing', eid, 'message')
    } else if (kind === 'ipc_publish' || kind === 'ipc_subscribe') {
      const iface = rec(ep.interface)
      const name = strv(iface.name).split('::').pop() ?? ''
      const definedIn = iface.defined_in
      const pathValue = uiSourcePath(cwd, definedIn, sourceRoot, workspaceRoot)
      if (!name || !pyTruthy(definedIn) || pathValue === null || !pathIsFile(cwd, pathValue)) {
        if (!pending) err('ui_endpoint_interface_missing', `${eid}: interface 定义或头文件缺失`, mods, eid)
        continue
      }
      checkTokens(pathValue, [name], mods, 'ui_endpoint_interface_token_missing', eid, 'interface')
      for (const key of ['registration', 'subscription']) {
        const ref = iface[key]
        if (pyTruthy(ref)) {
          const refPath = uiSourcePath(cwd, ref, sourceRoot, workspaceRoot)
          if (refPath === null || !pathIsFile(cwd, refPath)) {
            if (!pending) err('ui_endpoint_registration_missing', `${eid}: interface.${key} 文件不存在 ${pyStr(ref)}`, mods, eid)
          }
        }
      }
      const handler = iface.handler
      const handlerPath = uiSourcePath(cwd, iface.handler_defined_in, sourceRoot, workspaceRoot)
      if (pyTruthy(handler) && handlerPath !== null && pathIsFile(cwd, handlerPath)) {
        checkTokens(handlerPath, [pyStr(handler)], mods, 'ui_endpoint_handler_missing', eid, 'handler')
      } else if (pyTruthy(handler) && !pending) {
        err('ui_endpoint_handler_missing', `${eid}: handler 定义位置不存在`, mods, eid)
      }
    }
  }
  for (let idx = 0; idx < bindings.length; idx += 1) {
    const binding = bindings[idx] ?? {}
    const bid = text(binding, 'id') || `<binding#${idx}>`
    if (!pyTruthy(binding.id)) {
      err('ui_binding_id_missing', `bindings[${idx}] 缺 id`, defaultModules)
    } else if (bid in bindingById) {
      err('ui_binding_id_duplicate', `绑定 id 重复: ${bid}`, uiBindingModuleRefs(binding, endpointById), undefined, bid)
    }
    bindingById[bid] = binding
    const kind = binding.kind
    const bindingMods = uiBindingModuleRefs(binding, endpointById)
    const fallbackModules = bindingMods.size > 0 ? bindingMods : defaultModules
    if (!UI_BINDING_KINDS.has(pyStr(kind))) {
      err('ui_binding_kind_invalid', `${bid}: kind=${pyStr(kind)} 不受支持`, fallbackModules, undefined, bid)
    }
    for (const field of UI_BINDING_ENDPOINT_FIELDS) {
      const ref = binding[field]
      if (pyTruthy(ref) && !(pyStr(ref) in endpointById)) {
        err('ui_binding_endpoint_unresolved', `${bid}: ${field}=${pyStr(ref)} 无法解析`, fallbackModules, undefined, bid)
      }
    }
    if (kind === 'command_feedback') {
      for (const required of ['request_endpoint', 'command_endpoint', 'feedback_endpoint', 'display_endpoint']) {
        if (!pyTruthy(binding[required])) {
          err('ui_binding_chain_incomplete', `${bid}: command_feedback 缺 ${required}`, fallbackModules, undefined, bid)
        }
      }
      const fb = endpointById[pyStr(binding.feedback_endpoint)]
      if (!fb) {
        err('ui_binding_missing_feedback', `${bid}: 反馈端点不存在或未声明`, fallbackModules, undefined, bid)
      } else {
        const cs = rec(fb.confirmation_semantics)
        if (cs.is_confirmation_source !== true) {
          err('ui_binding_feedback_not_confirmation', `${bid}: 反馈端点 ${pyStr(fb.id)} 未声明 is_confirmation_source=true`, new Set([...uiModuleRefs(fb), ...bindingMods]), undefined, bid)
        }
      }
    }
    for (const field of UI_BINDING_ENDPOINT_FIELDS) {
      const ref = pyStr(binding[field])
      const ep = endpointById[ref]
      if (ep && (ep.status === 'unresolved' || ep.status === 'implementation_only')) {
        err('ui_binding_endpoint_not_bindable', `${bid}: ${field}=${ref} 状态为 ${pyStr(ep.status)}，不能进入验收绑定`, new Set([...uiModuleRefs(ep), ...bindingMods]), undefined, bid)
      }
    }
  }
  const contractFilename = contractPath ? basename(contractPath) : ''
  for (const docKey of ['owner_if_mod', 'index_document']) {
    const docPath = contract[docKey]
    const pathValue = uiSourcePath(cwd, docPath, '', workspaceRoot)
    if (!pyTruthy(docPath) || pathValue === null || !pathIsFile(cwd, pathValue)) {
      err(`ui_contract_${docKey}_missing`, `${docKey} 不存在: ${pyStr(docPath)}`, defaultModules)
      continue
    }
    if (contractFilename && !(read(pathValue) ?? '').includes(contractFilename)) {
      err(`ui_contract_${docKey}_backlink_missing`, `${docKey} 未引用 ${contractFilename}`, defaultModules)
    }
  }
  const blocked: Record<string, string[]> = {}
  for (const error of errors) {
    const targets = Array.isArray(error.modules)
      ? error.modules.map(pyStr)
      : (contractModuleIds.size > 0 ? sortStrings(contractModuleIds) : sortStrings(moduleIds))
    for (const mid of targets) {
      (blocked[mid] ??= []).push(`${pyStr(error.type)}: ${pyStr(error.message)}`)
    }
  }
  const eligibility: Record<string, JsonRecord> = {}
  for (const module of contractModules) {
    const mid = text(module, 'module_id')
    if (!mid) continue
    const modEndpoints = sortStrings(Object.keys(endpointById).filter(eid => uiModuleRefs(rec(endpointById[eid])).has(mid)))
    const modBindings = sortStrings(Object.keys(bindingById).filter(bid =>
      uiBindingModuleRefs(rec(bindingById[bid]), endpointById).has(mid)))
    const pendingEps = sortStrings(modEndpoints.filter(eid => ['designed_new', 'pending_source'].includes(pyStr(rec(endpointById[eid]).status))))
    const reasons = blocked[mid] ?? []
    eligibility[mid] = {
      status: reasons.length > 0 ? 'blocked' : 'eligible',
      role: text(module, 'role'),
      public_api_impact: text(module, 'public_api_impact') || 'none',
      bindings: modBindings,
      endpoints: modEndpoints,
      pending_source_endpoints: pendingEps,
      block_reasons: reasons,
    }
  }
  const allBlocked = Object.keys(eligibility).length > 0 && Object.values(eligibility).every(v => v.status === 'blocked')
  const statusValues = sortStrings(new Set(endpoints.map(e => pyStr(e.status)).filter(s => s && s !== 'None')))
  const endpointStatus: Record<string, string[]> = {}
  for (const s of statusValues) endpointStatus[s] = sortStrings(endpoints.filter(e => pyStr(e.status) === s).map(e => pyStr(e.id)))
  const semantic: JsonRecord = {
    contract_modules: contractModuleIds.size,
    endpoints: endpoints.length,
    bindings: bindings.length,
    endpoint_status: endpointStatus,
    pending_source_endpoints: sortStrings(endpoints.filter(e => ['designed_new', 'pending_source'].includes(pyStr(e.status))).map(e => pyStr(e.id))),
    public_api_whitelist: allowedApis ?? null,
    if_index_action_rows: ifIndexRows ?? null,
    contract_changed_interface_count: declaredChanged ?? null,
  }
  return {
    status: errors.length === 0 ? 'pass' : 'fail',
    errors,
    semantic,
    module_eligibility: eligibility,
    module_eligibility_status: allBlocked ? 'blocked' : (Object.values(eligibility).some(v => v.status === 'blocked') ? 'partial' : 'eligible'),
  }
}

/** Build a registry reference for a UI business contract. */
function uiContractRef(cwd: string, contractPath: string, contract: JsonRecord, uiResult: JsonRecord, workspaceRoot: string): JsonRecord {
  return {
    path: uiRelpath(cwd, contractPath, workspaceRoot),
    schema: text(contract, 'schema'),
    sha256: uiSha256(cwd, contractPath),
    spec_id: text(contract, 'spec_id'),
    status: text(contract, 'status'),
    frozen: ['frozen', 'approved'].includes(text(contract, 'status')),
    source_root: text(contract, 'source_root'),
    owner_if_mod: text(contract, 'owner_if_mod'),
    validation_status: text(uiResult, 'status') || 'fail',
    module_eligibility_status: text(uiResult, 'module_eligibility_status') || 'blocked',
    checked_at: now(),
    endpoint_count: arr(contract.endpoints).length,
    binding_count: arr(contract.bindings).length,
  }
}

/** Count IF-INDEX action rows for UI public API reconciliation. */
function countIfIndexActionRows(ifIndexText: string): number {
  return regexFindAll(/^\|\s*\S+\s*\|\s*(?:[A-Z]+-)?MOD-\d+\s*\|\s*(retain|evolve|new)\s*\|/gm, ifIndexText || '').length
}

/** Command: contract-registry-build. */
function cmdContractRegistryBuild(rt: Runtime, args: Args): number {
  const archPath = args.swArch ?? ''
  const mappingPath = args.mapping ?? ''
  const contractPath = args.archIfContract ?? ''
  const ifIndexPath = args.ifIndex ?? ''
  const ifDir = args.ifDir ?? ''
  const outPath = args.out ?? ''
  for (const [pth, label] of [[archPath, 'SW-ARCH'], [mappingPath, 'mapping'], [contractPath, 'arch-if-contract'], [ifIndexPath, 'IF-INDEX']] as Array<[string, string]>) {
    if (!pathExists(rt.cwd, pth)) {
      printLine(rt, pyJsonCompact({ ok: false, error: `${label} not found: ${pth}` }))
      return EXIT.FILE_NOT_FOUND
    }
  }
  if (!pathExists(rt.cwd, ifDir)) {
    printLine(rt, pyJsonCompact({ ok: false, error: `IF dir not found: ${ifDir}` }))
    return EXIT.FILE_NOT_FOUND
  }
  let archText: string
  let mapping: JsonRecord
  let contract: JsonRecord
  try {
    archText = readTextIfExists(rt.cwd, archPath) ?? ''
    mapping = loadMapping(rt.cwd, mappingPath)
    contract = rec(readJsonFile(rt.cwd, contractPath))
  } catch (error) {
    printLine(rt, pyJsonCompact({ ok: false, error: `contract_registry_build load error: ${error instanceof Error ? error.message : String(error)}` }))
    return EXIT.FILE_NOT_FOUND
  }
  const validation = registryValidation(contract, mapping)
  const archModules = archModulesIndex(rt.cwd, args.archModulesJson)
  const classifyArg = args.sharedTypesClassify
  let sharedTypeContract = classifyArg ? sharedTypeContractFromClassify(rt.cwd, classifyArg) : []
  const sharedTypeSource = sharedTypeContract.length > 0 ? 'classify' : (args.sharedTypes ? 'md' : 'none')
  if (sharedTypeContract.length === 0) sharedTypeContract = sharedTypeContractFromMarkdown(rt.cwd, args.sharedTypes)
  const deps = arr(rec(contract.cross_module_contract).dependencies).map(rec)
  const interfaceContract = buildInterfaceContract(rt.cwd, ifIndexPath, ifDir, deps, args.appSrcDir)
  const [icErrors, semantic] = interfaceContractValidation(interfaceContract)
  const validationErrors = arr(validation.errors)
  validation.errors = [...validationErrors, ...icErrors]
  validation.semantic = semantic
  validation.status = arr(validation.errors).length === 0 ? 'pass' : 'fail'
  const moduleCatalog = moduleCatalogFromContract(contract, archModules)
  const mapCat = rec(mapping.module_catalog)
  const swrOwnership = swrOwnershipFromMapping(mapping)
  const swrsByModule: Record<string, string[]> = {}
  for (const sid of Object.keys(swrOwnership)) {
    const o = rec(swrOwnership[sid])
    const pm = text(o, 'primary_module')
    if (pm) (swrsByModule[pm] ??= []).push(sid)
  }
  for (const mid of Object.keys(moduleCatalog)) {
    const entry = rec(moduleCatalog[mid])
    const mapEntry = rec(mapCat[mid])
    if (!pyTruthy(entry.quality_decisions) && pyTruthy(mapEntry.quality_decisions)) entry.quality_decisions = mapEntry.quality_decisions
    if (!pyTruthy(entry.responsibility) && pyTruthy(mapEntry.duty)) entry.responsibility = mapEntry.duty
    if (!pyTruthy(entry.primary_swrs)) {
      const swrs = sortStrings(swrsByModule[mid] ?? [])
      if (swrs.length > 0) entry.primary_swrs = swrs
    }
  }
  let uiResult: JsonRecord | null = null
  let uiRef: JsonRecord | null = null
  const uiContractPath = args.uiBusinessContract
  if (uiContractPath) {
    const uiPath = resolvePath(rt.cwd, uiContractPath)
    if (!pathIsFile(rt.cwd, uiPath)) {
      printLine(rt, pyJsonCompact({ ok: false, error: `UI business contract not found: ${uiContractPath}` }))
      return EXIT.FILE_NOT_FOUND
    }
    let uiContract: unknown
    try {
      uiContract = JSON.parse(readFileSync(uiPath, 'utf8'))
    } catch (_error) {
      printLine(rt, pyJsonCompact({ ok: false, error: `UI business contract JSON invalid: ${uiContractPath}` }))
      return EXIT.INVALID_ARGS
    }
    if (!isRecord(uiContract)) {
      printLine(rt, pyJsonCompact({ ok: false, error: `UI business contract JSON invalid: ${uiContractPath}` }))
      return EXIT.INVALID_ARGS
    }
    if (text(uiContract, 'schema') !== UI_BUSINESS_CONTRACT_SCHEMA) {
      printLine(rt, pyJsonCompact({ ok: false, error: `UI business contract schema must be ${UI_BUSINESS_CONTRACT_SCHEMA}` }))
      return EXIT.INVALID_ARGS
    }
    const workspaceRoot = resolvePath(rt.cwd, args.workspaceRoot || '.')
    const idxText = (readTextIfExists(rt.cwd, ifIndexPath) ?? '').replace(/\r\n?/g, '\n')
    let allowedCount = 0
    for (const entries of Object.values(interfaceContract)) {
      for (const entry of entries) {
        if (text(entry, 'function') && text(rec(entry.quality), 'call_permission') === 'allowed') allowedCount += 1
      }
    }
    uiResult = uiValidateContract(
      rt.cwd, uiContract, new Set(Object.keys(moduleCatalog)), idxText, workspaceRoot,
      { if_index_action_rows: countIfIndexActionRows(idxText), allowed_apis: allowedCount },
      uiContractPath,
    )
    uiRef = uiContractRef(rt.cwd, uiContractPath, uiContract, uiResult, workspaceRoot)
    for (const mid of Object.keys(rec(uiResult.module_eligibility))) {
      if (mid in moduleCatalog) rec(moduleCatalog[mid]).ui_consumption_eligibility = rec(uiResult.module_eligibility)[mid]
    }
    validation.ui_business_contract = {
      status: text(uiResult, 'status'),
      contract: text(uiRef, 'path'),
      errors: uiResult.errors ?? [],
      semantic: uiResult.semantic ?? {},
      module_eligibility_status: text(uiResult, 'module_eligibility_status'),
    }
  } else if (isArchIf(rt.variant)) {
    validation.ui_business_contract = {
      status: 'not_configured', contract: null, errors: [], semantic: {},
      module_eligibility_status: 'not_configured',
    }
  }
  const registry: JsonRecord = {
    schema: 'yxspec.sw-contract-registry/v1',
    spec_id: args.specId ?? null,
    generated_at: now(),
    source_stage: ['swe-arch', 'swe-arch-if'],
    sources: {
      sw_arch: archPath,
      mapping: mappingPath,
      arch_if_contract: contractPath,
      if_index: ifIndexPath,
      if_dir: ifDir,
      shared_types: args.sharedTypes ?? '',
      shared_types_classify: args.sharedTypesClassify ?? '',
      shared_type_source: sharedTypeSource,
      ...(isArchIf(rt.variant) ? { ui_business_contract: uiContractPath ?? '' } : {}),
    },
    ...(isArchIf(rt.variant) ? { ui_business_contract_ref: uiRef } : {}),
    validation,
    module_catalog: moduleCatalog,
    swr_ownership: swrOwnership,
    assembly_contract: parseAssemblySequenceFlexible(archText),
    dependency_contract: deps,
    dsc_contract: parseDscContractFromArch(archText),
    msgbus_contract: parseMessageBusFromArch(archText),
    interface_contract: interfaceContract,
    shared_type_contract: sharedTypeContract,
    known_overrides: contract.known_overrides ?? [],
  }
  const payload: JsonRecord = {
    ok: validation.status === 'pass',
    validation,
    ...(isArchIf(rt.variant) ? { ui_validation_status: text(uiResult ?? {}, 'status') || 'not_configured' } : {}),
    out: outPath,
  }
  printLine(rt, jsonText(payload, args.pretty === true))
  rt.data = payload
  if (validation.status !== 'pass') return EXIT.INVALID_ARGS
  atomicWriteText(rt.cwd, outPath, `${JSON.stringify(registry, null, 2)}\n`)
  return EXIT.SUCCESS
}

/** Find an IF-MOD markdown file for a module id in a directory. */
function findIfmodFile(rt: Runtime, swifDir: string, moduleId: string): string | null {
  const rootAbs = resolvePath(rt.cwd, swifDir)
  if (!pathIsDir(rt.cwd, rootAbs)) return null
  const num = (moduleId || '').replace(/\D/g, '')
  if (!num) return null
  const pattern = new RegExp(`^sw-if-.*-if-mod-?(?:mod-)?0*${Number(num)}\\.md$`, 'i')
  const dirEntries = readDirSorted(rootAbs)
  for (const name of dirEntries) {
    const abs = join(rootAbs, name)
    if (pathIsFile(rt.cwd, abs) && pattern.test(name)) {
      if (!isLegacyCoding(rt.variant) && /-if-mod-mod-\d/i.test(name)) {
        printErr(rt, `⚠ IF-MOD-NAME-IRREGULAR: ${name}（双 mod 段历史命名；规范名 = sw-if-<spec>-if-mod-<nnn>.md，nnn=三位模块编号，请 git mv 规范化后重建 INDEX/registry）`)
      }
      return abs
    }
  }
  return null
}

/** Registry consistency note text varying by source variant. */
function registryDriftNote(variant: Variant): string {
  if (variant === 'coding-do') return 'plan 范围内模块未在 registry，疑似 SW-ARCH 与 registry 漂移，请重跑 软件接口规范流程'
  if (variant === 'coding-plan') return 'plan 范围内模块未在 registry，疑似 SW-ARCH 与 registry 漂移，请重跑 /yxspec:swe-arch-if'
  return 'plan 范围内模块未在 registry，疑似 SW-ARCH 与 registry 漂移，请重跑 swe-arch-if 接口设计流程'
}

/** IF-MOD coverage note text varying by source variant. */
function ifmodGapNote(variant: Variant): string {
  if (variant === 'coding-do') return '含非 retain 接口增量的模块缺 IF-MOD——真上游缺口，重跑 软件接口规范流程（阶段2 ifmod）补齐'
  if (variant === 'coding-plan') return '含非 retain 接口增量的模块缺 IF-MOD——真上游缺口，重跑 /yxspec:swe-arch-if（阶段2 ifmod）补齐'
  return '含非 retain 接口增量的模块缺 IF-MOD——真上游缺口，重跑 swe-arch-if 接口设计流程（阶段2 ifmod）补齐'
}

/** Command: registry-consistency-check. */
function cmdRegistryConsistencyCheck(rt: Runtime, args: Args): number {
  const registryPath = args.registry ?? ''
  const registry = readJsonFile(rt.cwd, registryPath)
  if (!isRecord(registry) || Object.keys(registry).length === 0) {
    printLine(rt, pyJsonCompact({ status: 'fail', error: `registry not readable: ${registryPath}` }))
    return EXIT.FILE_NOT_FOUND
  }
  const catalogRaw = registry.module_catalog
  const regMods: Record<string, string | null> = {}
  if (Array.isArray(catalogRaw)) {
    for (const raw of catalogRaw) {
      const m = rec(raw)
      const mid = text(m, 'module_id')
      if (mid) regMods[mid] = text(m, 'module_action') || text(m, 'baseline_action') || null
    }
  } else if (isRecord(catalogRaw)) {
    for (const [mid, raw] of Object.entries(catalogRaw)) {
      if (isRecord(raw)) regMods[mid] = text(raw, 'module_action') || text(raw, 'baseline_action') || null
    }
  }
  const checks: JsonRecord[] = []
  const conflicts: JsonRecord[] = []
  const archModulesPath = args.archModules
  if (!archModulesPath || !pathExists(rt.cwd, archModulesPath)) {
    checks.push({ name: 'module_set', status: 'skipped', reason: `arch_modules not found: ${pyStr(archModulesPath)}` })
    checks.push({ name: 'baseline_action', status: 'skipped' })
    printLine(rt, jsonText({ status: 'pass', checks, conflicts }, args.pretty === true))
    return EXIT.SUCCESS
  }
  const archData = rec(readJsonFile(rt.cwd, archModulesPath))
  const archMods: Record<string, string | null> = {}
  for (const raw of arr(archData.modules)) {
    const m = rec(raw)
    const mid = text(m, 'module_id')
    if (mid) archMods[mid] = text(m, 'module_action') || text(m, 'baseline_action') || null
  }
  const regIds = new Set(Object.keys(regMods))
  const archIds = new Set(Object.keys(archMods))
  const missingInRegistry = sortStrings([...archIds].filter(id => !regIds.has(id)))
  const registryOnly = sortStrings([...regIds].filter(id => !archIds.has(id)))
  if (missingInRegistry.length === 0) {
    checks.push({ name: 'module_set', status: 'pass', arch_count: archIds.size, registry_only_count: registryOnly.length })
  } else {
    checks.push({ name: 'module_set', status: 'fail', missing_in_registry: missingInRegistry })
    conflicts.push({ type: 'module_set_mismatch', missing_in_registry: missingInRegistry, note: registryDriftNote(rt.variant) })
  }
  const actionDiffs: JsonRecord[] = []
  for (const mid of sortStrings([...regIds].filter(id => archIds.has(id)))) {
    const regAct = regMods[mid]
    const archAct = archMods[mid]
    if (regAct && archAct && regAct !== archAct) {
      actionDiffs.push({ module_id: mid, registry: regAct, arch_modules: archAct })
    }
  }
  if (actionDiffs.length > 0) checks.push({ name: 'baseline_action', status: 'warn', diffs: actionDiffs })
  else checks.push({ name: 'baseline_action', status: 'pass' })
  let swifDir = args.swifDir ?? null
  if (!swifDir) {
    const defaultSwif = 'project/specs/sw-arch/sw-if'
    swifDir = pathIsDir(rt.cwd, defaultSwif) ? defaultSwif : null
  }
  if (!swifDir) {
    checks.push({
      name: 'ifmod_coverage', status: 'skipped',
      reason: 'SW-IF 目录不可用（未传 --swif-dir 且约定路径 project/specs/sw-arch/sw-if 不存在）',
    })
  } else {
    const ic = rec(registry.interface_contract)
    const need: string[] = []
    for (const mid of Object.keys(ic)) {
      const entries = ic[mid]
      if (!Array.isArray(entries)) continue
      const hasNew = entries.some((raw) => {
        const e = rec(raw)
        const action = e.interface_action
        return !(action === null || action === undefined || action === '' || action === 'retain')
          && (pyTruthy(e.function) || pyTruthy(e.api_id))
      })
      if (hasNew) need.push(mid)
    }
    const missing = sortStrings(need.filter(mid => findIfmodFile(rt, swifDir, mid) === null))
    if (missing.length > 0) {
      checks.push({ name: 'ifmod_coverage', status: 'fail', missing })
      conflicts.push({ type: 'ifmod_missing_for_new_api', modules: missing, note: ifmodGapNote(rt.variant) })
    } else {
      checks.push({ name: 'ifmod_coverage', status: 'pass', required: need.length })
    }
  }
  const failNames = new Set(['module_set', 'ifmod_coverage'])
  const status = checks.some(c => failNames.has(pyStr(c.name)) && c.status === 'fail') ? 'fail' : 'pass'
  const result = { status, checks, conflicts }
  printLine(rt, jsonText(result, args.pretty === true))
  rt.data = result
  return status === 'fail' ? EXIT.INVALID_ARGS : EXIT.SUCCESS
}

/** Extract module ids from contract/modules/mapping payload forms. */
function collectModuleIds(payload: unknown): Set<string> {
  if (!isRecord(payload)) return new Set()
  const mods = payload.modules
  if (Array.isArray(mods)) {
    const out = new Set<string>()
    for (const raw of mods) {
      const mid = text(rec(raw), 'module_id')
      if (mid) out.add(mid)
    }
    return out
  }
  const catalog = payload.module_catalog
  if (Array.isArray(catalog)) {
    const out = new Set<string>()
    for (const raw of catalog) {
      const mid = text(rec(raw), 'module_id')
      if (mid) out.add(mid)
    }
    return out
  }
  if (isRecord(catalog)) return new Set(Object.keys(catalog).filter(Boolean))
  return new Set()
}

/** Command: arch-if-consistency-check. */
function cmdArchIfConsistencyCheck(rt: Runtime, args: Args): number {
  const checks: JsonRecord[] = []
  const conflicts: JsonRecord[] = []
  const contractPath = args.contract ?? ''
  const contract = readJsonFile(rt.cwd, contractPath)
  if (!isRecord(contract) || Object.keys(contract).length === 0) {
    printLine(rt, pyJsonCompact({ status: 'fail', error: `contract not readable: ${contractPath}` }))
    return EXIT.FILE_NOT_FOUND
  }
  const contractIds = collectModuleIds(contract)
  if (contractIds.size === 0) {
    checks.push({ name: 'contract_modules', status: 'fail', reason: 'contract.modules or contract.module_catalog 缺失或为空' })
    conflicts.push({ type: 'contract_empty', note: 'sw-arch-if-contract.json 不含有效 modules 字段' })
    const result = { status: 'fail', checks, conflicts }
    printLine(rt, jsonText(result, args.pretty === true))
    return EXIT.INVALID_ARGS
  }
  const freeze = rec(contract.freeze)
  if (freeze.confirmed === true) {
    checks.push({ name: 'freeze_confirmed', status: 'pass', confirmed_at: freeze.confirmed_at ?? null })
  } else {
    checks.push({ name: 'freeze_confirmed', status: 'fail', reason: 'contract.freeze.confirmed != True' })
    conflicts.push({ type: 'freeze_unconfirmed', note: '请先在 swe-arch 冻结点（任务 8）完成用户确认' })
  }
  for (const [label, pathValue] of [['modules', args.modules], ['mapping', args.mapping]] as Array<[string, string | undefined]>) {
    if (!pathValue) {
      checks.push({ name: `module_set_${label}`, status: 'skipped', reason: `--${label} 未提供` })
      continue
    }
    const payload = readJsonFile(rt.cwd, pathValue)
    if (!isRecord(payload) || Object.keys(payload).length === 0) {
      checks.push({ name: `module_set_${label}`, status: 'fail', reason: `file not readable: ${pathValue}` })
      conflicts.push({ type: 'missing_payload', source: label, path: pathValue })
      continue
    }
    const ids = collectModuleIds(payload)
    const diffMissing = sortStrings([...contractIds].filter(id => !ids.has(id)))
    const diffExtra = sortStrings([...ids].filter(id => !contractIds.has(id)))
    if (diffMissing.length === 0 && diffExtra.length === 0) {
      checks.push({ name: `module_set_${label}`, status: 'pass', count: ids.size })
    } else {
      checks.push({ name: `module_set_${label}`, status: 'fail', missing_in_source: diffMissing, extra_in_source: diffExtra })
      conflicts.push({ type: 'module_set_mismatch', source: label, missing: diffMissing, extra: diffExtra })
    }
  }
  const payloadFail = checks.some(c => c.name === 'contract_modules' && c.status === 'fail')
  const moduleSetFail = checks.some(c => pyStr(c.name).startsWith('module_set_') && c.status === 'fail')
  const freezeFail = checks.some(c => c.name === 'freeze_confirmed' && c.status === 'fail')
  const status = payloadFail || moduleSetFail || freezeFail ? 'fail' : 'pass'
  const result = { status, checks, conflicts, modules_count: contractIds.size }
  printLine(rt, jsonText(result, args.pretty === true))
  rt.data = result
  return status === 'fail' ? EXIT.INVALID_ARGS : EXIT.SUCCESS
}

/** Require a registry validation status of pass or pass_with_override. */
function registryRequirePass(registry: JsonRecord): void {
  const validation = rec(registry.validation)
  const status = text(validation, 'status')
  if (status !== 'pass' && status !== 'pass_with_override') {
    throw new Error('contract registry validation status must be pass or pass_with_override')
  }
}

/** Select allowed API contract entries for one module or its callers. */
function sliceApisForModule(registry: JsonRecord, moduleId: string): JsonRecord[] {
  const out: JsonRecord[] = []
  const ic = registry.interface_contract
  if (isRecord(ic)) {
    for (const provider of Object.keys(ic)) {
      for (const raw of arr(ic[provider])) {
        const api = rec(raw)
        if (text(rec(api.quality), 'call_permission') !== 'allowed') continue
        const callers = arr(api.callers).map(pyStr)
        if (provider === moduleId || callers.includes(moduleId)) out.push(api)
      }
    }
  } else if (Array.isArray(ic)) {
    for (const raw of ic) {
      const api = rec(raw)
      if (text(rec(api.quality), 'call_permission') !== 'allowed') continue
      const provider = text(api, 'module_id')
      const callers = arr(api.callers).map(pyStr)
      if (provider === moduleId || callers.includes(moduleId)) out.push(api)
    }
  }
  return out
}

/** Select DSC contract items involving a module. */
function sliceDscForModule(registry: JsonRecord, moduleId: string): JsonRecord[] {
  return arr(registry.dsc_contract).map(rec).filter(item =>
    arr(item.publisher_modules).map(pyStr).includes(moduleId)
    || arr(item.subscriber_modules).map(pyStr).includes(moduleId))
}

/** Select message-bus contract items involving a module. */
function sliceMsgbusForModule(registry: JsonRecord, moduleId: string): JsonRecord[] {
  return arr(registry.msgbus_contract).map(rec).filter(item =>
    arr(item.publisher_modules).map(pyStr).includes(moduleId)
    || arr(item.subscriber_modules).map(pyStr).includes(moduleId))
}

/** Select dependency contract entries involving a module. */
function sliceDependenciesForModule(registry: JsonRecord, moduleId: string): JsonRecord[] {
  return arr(registry.dependency_contract).map(rec).filter((item) => {
    const caller = text(item, 'caller_module') || text(item, 'caller')
    const callee = text(item, 'callee_module') || text(item, 'callee')
    return caller === moduleId || callee === moduleId
  })
}

/** Collect SWRs where the module participates as secondary co-implementer. */
function coimplSwrsForModule(registry: JsonRecord, moduleId: string): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const swrId of Object.keys(rec(registry.swr_ownership))) {
    const item = rec(rec(registry.swr_ownership)[swrId])
    if (!isRecord(rec(registry.swr_ownership)[swrId])) continue
    if (text(item, 'primary_module') === moduleId) continue
    if (arr(item.secondary_modules).map(pyStr).includes(moduleId)) {
      out.push({ id: swrId, primary_mod: text(item, 'primary_module'), title: text(item, 'title') })
    }
  }
  return out
}

const PROBE_CANDIDATE_DIRS = ['features', 'common', 'app', 'al/api', 'al/c', 'osdrv']
const PROBE_MODULE_CREATE_RE = /MODULE_CREATE\s*\(\s*(\w+)\s*,\s*(\w+)\s*,\s*([^,]+),\s*(\w+)\s*,\s*(\w+)\s*,\s*(\w+)\s*\)/

/** Remove C comments preserving newlines. */
function stripCComments(textValue: string): string {
  let out = textValue.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
  out = out.replace(/\/\/[^\n\r]*/g, m => ' '.repeat(m.length))
  return out
}

/** Short module name without ia_/app_ prefix. */
function shortModuleName(name: string): string {
  for (const prefix of ['ia_', 'app_', '']) {
    if (name.startsWith(prefix)) {
      const short = name.slice(prefix.length)
      if (short) return short
    }
  }
  return name
}

/** Find a module source directory using probe candidate layouts. */
function findProbeModuleDir(sourceRootAbs: string, moduleName: string, parentModule: string | null): string | null {
  const short = shortModuleName(moduleName)
  const check = (pathValue: string): string | null => (pathIsDir('.', pathValue) ? pathValue : null)
  if (parentModule) {
    for (const sub of PROBE_CANDIDATE_DIRS) {
      const direct = check(join(sourceRootAbs, sub, parentModule, moduleName))
      if (direct) return direct
      if (short !== moduleName) {
        const shortHit = check(join(sourceRootAbs, sub, parentModule, short))
        if (shortHit) return shortHit
      }
    }
  }
  for (const sub of PROBE_CANDIDATE_DIRS) {
    const base = join(sourceRootAbs, sub)
    const flat = check(join(base, moduleName))
    if (flat) return flat
    for (const childName of readDirSorted(base)) {
      const child = join(base, childName)
      if (!pathIsDir('.', child)) continue
      const nested = check(join(child, moduleName))
      if (nested) return nested
    }
    if (short !== moduleName) {
      const shortFlat = check(join(base, short))
      if (shortFlat) return shortFlat
      for (const childName of readDirSorted(base)) {
        const child = join(base, childName)
        if (!pathIsDir('.', child)) continue
        const nestedShort = check(join(child, short))
        if (nestedShort) return nestedShort
      }
    }
  }
  const targets = new Set<string>()
  for (const name of [moduleName, short]) {
    if (name) {
      targets.add(`${name}.c`)
      targets.add(`${name}.h`)
    }
  }
  for (const sub of PROBE_CANDIDATE_DIRS) {
    const base = join(sourceRootAbs, sub)
    if (!pathIsDir('.', base)) continue
    for (const target of targets) {
      for (const fileAbs of rglobFiles('.', base, target)) {
        const depth = relative(base, fileAbs).split(/[\/]/).filter(part => part.length > 0).length
        if (depth <= 3) return dirname(fileAbs)
      }
    }
  }
  return null
}

/** Probe the baseline MODULE_CREATE macro for an evolve module. */
function probeBaselineModuleIdMacro(
  cwd: string,
  sourceRoot: string,
  module: JsonRecord,
  parentDirChain: string | null,
): string | null {
  try {
    const rootAbs = resolvePath(cwd, sourceRoot)
    if (!pathIsDir(cwd, rootAbs)) return null
    const moduleName = text(module, 'module_name')
    const modDir = findProbeModuleDir(rootAbs, moduleName, parentDirChain)
    if (!modDir) return null
    for (const name of readDirSorted(modDir)) {
      if (!name.endsWith('.c')) continue
      const fileAbs = join(modDir, name)
      let raw: string
      try {
        raw = readFileSync(fileAbs, 'utf8')
      } catch (_error) {
        continue
      }
      const clean = stripCComments(raw)
      for (const m of regexFindAll(PROBE_MODULE_CREATE_RE, clean)) {
        return group(m, 2)
      }
    }
    return null
  } catch (_error) {
    return null
  }
}

/** Build assembly_hint for a module from the registry assembly contract. */
function moduleAssemblyHint(registry: JsonRecord, module: JsonRecord): JsonRecord {
  const layer = text(module, 'layer')
  const name = text(module, 'module_name')
  const assembly = rec(registry.assembly_contract)
  const key = layer === 'APP' ? 'app_main' : 'fw_main'
  const order = arr(obj(assembly, key).order).map(pyStr)
  let predecessors: string[] = []
  if (order.includes(name)) predecessors = order.slice(0, order.indexOf(name))
  return {
    layer,
    reg_macro: layer === 'APP' ? 'MODULE_REGISTER' : 'MODULE_FUNC_REGISTER',
    module_id_macro: guessModuleIdMacro(name, layer === 'APP' ? 'APP' : 'FUNC'),
    predecessors_required: predecessors,
  }
}

/** Whether a value is a canonical MOD-NNN id. */
function isModuleId(value: unknown): boolean {
  return typeof value === 'string' && /^MOD-\d{3}$/.test(value)
}

/** Resolve parent_module ids into a far-to-near directory-name chain. */
function resolveParentDirChain(
  catalog: JsonRecord,
  moduleId: string,
  maxDepth = 8,
): [string | null, string | null] {
  if (!isRecord(catalog)) return [null, null]
  const nearToFar: string[] = []
  const visited = new Set<string>([moduleId])
  let curParent: unknown = moduleId in catalog ? rec(catalog[moduleId]).parent_module : null
  if (!isModuleId(curParent)) return [null, null]
  let depth = 0
  while (curParent) {
    if (depth >= maxDepth) return [null, `parent chain exceeds max_depth ${maxDepth} (possible cycle or runaway)`]
    const curId = pyStr(curParent)
    if (visited.has(curId)) return [null, `parent chain cycle detected at ${curId}`]
    visited.add(curId)
    const parentMod = catalog[curId]
    if (!isRecord(parentMod)) return [null, `parent module_id '${curId}' not found in catalog`]
    const parentName = text(parentMod, 'module_name')
    if (!parentName) return [null, `parent module_id '${curId}' has no module_name`]
    nearToFar.push(parentName)
    const nxt = parentMod.parent_module
    curParent = isModuleId(nxt) ? nxt : null
    depth += 1
  }
  if (nearToFar.length === 0) return [null, null]
  return [nearToFar.reverse().join('/'), null]
}

/** Build a module's coding-plan params from the contract registry. */
function buildParamsFromRegistry(
  rt: Runtime,
  registry: JsonRecord,
  moduleId: string,
  args: Args,
): JsonRecord {
  registryRequirePass(registry)
  const catalogRaw = registry.module_catalog
  let catalog: JsonRecord = {}
  if (Array.isArray(catalogRaw)) {
    for (const raw of catalogRaw) {
      const m = rec(raw)
      const mid = text(m, 'module_id')
      if (mid) catalog[mid] = m
    }
  } else {
    catalog = rec(catalogRaw)
  }
  if (!(moduleId in catalog)) throw new Error(`'module not found in registry: ${moduleId}'`)
  const module = rec(catalog[moduleId])
  const primarySwrs = arr(module.primary_swrs)
  let upstreamHint: unknown[] = []
  if (args.archModules) {
    try {
      const data = JSON.parse(readTextIfExists(rt.cwd, args.archModules) ?? '{}') as JsonRecord
      for (const raw of arr(data.modules)) {
        const m = rec(raw)
        if (text(m, 'module_id') === moduleId) {
          upstreamHint = arr(m.upstream_modules_hint).slice()
          break
        }
      }
    } catch (_error) {
      // Optional hint file failures are ignored, matching the original script.
      void _error
    }
  }
  const [parentDirChain, chainErr] = resolveParentDirChain(catalog, moduleId)
  if (chainErr !== null) throw new Error(`'module ${moduleId} parent_dir_chain resolve failed: ${chainErr}'`)
  const outDir = args.outDir ?? 'project/tasks/coding-plan/.spawn'
  const outDirPosix = posixPath(outDir)
  const parentDir = posixPath(dirname(outDirPosix))
  const srsFileKey: Record<string, unknown> = {}
  if (rt.variant === 'coding-plan' || args.implicitSwrSrs !== undefined) {
    srsFileKey.implicit_swr_srs_file = args.implicitSwrSrs ?? ''
  }
  const params: JsonRecord = {
    schema: 'yxspec.coding-plan.params/v1',
    spec_id: registry.spec_id ?? null,
    module_id: moduleId,
    module_name: text(module, 'module_name'),
    baseline_action: text(module, 'module_action'),
    module_type: text(module, 'module_type') || 'plain_logic',
    layer: text(module, 'layer'),
    parent_module: pyTruthy(module.parent_module) ? module.parent_module : null,
    parent_dir_chain: parentDirChain,
    source_path: text(module, 'source_path'),
    upstream_modules_hint: upstreamHint,
    arch_file: args.archFile ?? null,
    arch_anchor_line: Number(module.arch_anchor_line ?? 0),
    arch_anchor_content: text(module, 'responsibility'),
    srs_file: args.srsFile ?? null,
    ...srsFileKey,
    if_file: args.ifFile ?? null,
    project_path: args.projectPath ?? 'project/source/app_src',
    repo_interfaces_out: `${parentDir}/repo-interfaces-mod-${(moduleId.split('-')[1] ?? '')}.json`,
    swrs_primary_ids: primarySwrs.slice(),
    swrs_coimpl: coimplSwrsForModule(registry, moduleId),
    swr_impl: swrImplForModule(registry, moduleId),
    assembly_hint: moduleAssemblyHint(registry, module),
    dependency_contract: sliceDependenciesForModule(registry, moduleId),
    cross_module_api_contract: sliceApisForModule(registry, moduleId),
    msgbus_contract: sliceMsgbusForModule(registry, moduleId),
    dsc_contract: sliceDscForModule(registry, moduleId),
    quality_decisions: module.quality_decisions ?? {},
    shared_type_contract: registry.shared_type_contract ?? [],
    id_contract: [{
      module_id: moduleId,
      module_id_macro: text(module, 'module_id_macro') || guessModuleIdMacro(
        text(module, 'module_name'),
        text(module, 'layer') === 'APP' ? 'APP' : 'FUNC',
      ),
    }],
    known_overrides: registry.known_overrides ?? [],
    contract_registry: args.registry ?? null,
  }
  if (args.archCommon) {
    try {
      const archCommon = JSON.parse(readTextIfExists(rt.cwd, args.archCommon) ?? '{}') as JsonRecord
      const anchors = arr(archCommon.protocol_doc_anchors).map(rec)
      let docKeywords: unknown[] | null = null
      for (const a of anchors) {
        if (text(a, 'module_id') === moduleId) {
          docKeywords = arr(a.doc_keywords)
          break
        }
      }
      if (docKeywords && docKeywords.length > 0) {
        let searchTerms: string[] = []
        for (const kwRaw of docKeywords) {
          const kw = pyStr(kwRaw)
          for (const partRaw of kw.split('/')) {
            const part = partRaw.trim()
            if (part.length >= 2) searchTerms.push(part.toLowerCase())
          }
          const prefixMatch = /^([A-Z]{2,})/.exec(kw)
          if (prefixMatch) searchTerms.push(group(prefixMatch, 1).toLowerCase())
        }
        searchTerms = [...new Set(searchTerms)]
        const inputsDir = resolvePath(rt.cwd, 'project/inputs')
        const resolved: string[] = []
        if (pathIsDir(rt.cwd, inputsDir)) {
          for (const fileAbs of rglobFiles(rt.cwd, inputsDir, '*.md')) {
            const pathStr = posixPath(relativeDisplay(rt.cwd, fileAbs)).toLowerCase()
            if (!pathStr.includes('协议') && !pathStr.includes('protocol')) continue
            try {
              const head = (readFileSync(fileAbs, 'utf8').replace(/\r\n?/g, '\n')).slice(0, 2048)
              if (searchTerms.some(term => head.toLowerCase().includes(term))) {
                resolved.push(relativeDisplay(rt.cwd, fileAbs))
              }
            } catch (_error) {
              // Unreadable protocol documents are skipped as in the original script.
              void _error
            }
          }
        }
        params.protocol_doc_candidates = resolved.length > 0 ? resolved : docKeywords
      }
    } catch (_error) {
      // Optional arch-common parsing failures are ignored.
      void _error
    }
  }
  if (!('protocol_doc_candidates' in params)) params.protocol_doc_candidates = []
  if (text(module, 'module_action') === 'evolve' || text(module, 'module_action') === 'evolve_from_drift') {
    const probed = probeBaselineModuleIdMacro(
      rt.cwd, args.projectPath ?? 'project/source/app_src', module, parentDirChain,
    )
    if (probed) {
      obj(params, 'assembly_hint').module_id_macro = probed
      const idContract = arr(params.id_contract)
      if (isRecord(idContract[0])) idContract[0].module_id_macro = probed
    }
  }
  return params
}

/** Command: contract-slice. */
function cmdContractSlice(rt: Runtime, args: Args): number {
  const registryPath = args.registry ?? ''
  if (!pathExists(rt.cwd, registryPath)) {
    printLine(rt, pyJsonCompact({ ok: false, error: `registry not found: ${registryPath}` }))
    return EXIT.FILE_NOT_FOUND
  }
  const moduleId = args.moduleId ?? args.module ?? ''
  let params: JsonRecord
  try {
    const registry = JSON.parse(readTextIfExists(rt.cwd, registryPath) ?? '{}') as JsonRecord
    params = buildParamsFromRegistry(rt, registry, moduleId, args)
  } catch (error) {
    printLine(rt, jsonText({ ok: false, error: error instanceof Error ? error.message : String(error) }, args.pretty === true))
    return EXIT.FILE_NOT_FOUND
  }
  const outDir = args.outDir ?? 'project/tasks/coding-plan/.spawn'
  const outPath = posixPath(join(outDir, `${moduleId}.params.json`))
  atomicWriteText(rt.cwd, outPath, `${JSON.stringify(params, null, 2)}\n`)
  const result = { ok: true, out: outPath, module_id: moduleId }
  printLine(rt, jsonText(result, args.pretty === true))
  rt.data = result
  return EXIT.SUCCESS
}

/**
 * Determine whether an architecture freeze has been confirmed.
 * @param contract - optional upstream contract object.
 * @param previewText - framework preview markdown text.
 * @returns true when confirmed by any supported signal.
 */
export function contractConfirmed(contract: unknown, previewText: string): boolean {
  if (isRecord(contract)) {
    const freeze = rec(contract.freeze)
    if (freeze.confirmed === true) return true
    const status = (text(freeze, 'status') || text(freeze, 'freeze_status')).toLowerCase()
    if (status === 'confirmed' || status === 'approved') return true
  }
  if (/freeze_status:\s*confirmed/i.test(previewText || '')) return true
  return /冻结点.*(?:确认|通过|OK)|冻结.*(?:确认|完成|通过)|freeze\s*(?:point|status)?\s*(?:confirmed|approved|done)/i.test(previewText || '')
}

/** Command: arch-if-contract-build. */
function cmdArchIfContractBuild(rt: Runtime, args: Args): number {
  const archPath = args.swArch ?? ''
  const mappingPath = args.mapping ?? ''
  const previewPath = args.frameworkPreview ?? ''
  const outPath = args.out ?? ''
  if (!pathExists(rt.cwd, archPath)) {
    printErr(rt, `FATAL: SW-ARCH not found: ${archPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  if (!pathExists(rt.cwd, mappingPath)) {
    printErr(rt, `FATAL: mapping not found: ${mappingPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const mapping = loadMapping(rt.cwd, mappingPath)
  const previewText = readTextIfExists(rt.cwd, previewPath) ?? ''
  const upstreamContract = args.baseContract ? readJsonFile(rt.cwd, args.baseContract) : null
  const moduleEntries: JsonRecord[] = []
  const catalog = rec(mapping.module_catalog)
  const mappingModules = rec(mapping.modules)
  for (const mid of sortStrings(Object.keys(catalog))) {
    const mod = rec(catalog[mid])
    const primarySwrs = Object.keys(mappingModules).filter(sid => rec(mappingModules[sid]).primary === mid)
    const entry: JsonRecord = {
      module_id: mid,
      module_name: text(mod, 'name'),
      layer: text(mod, 'layer'),
      module_action: text(mod, 'module_action', 'retain') || 'retain',
      primary_swrs: primarySwrs,
      swr_count: primarySwrs.length,
      source_dir: mod.source_dir ?? null,
      parent_module: mod.parent_module ?? null,
    }
    if (pyTruthy(mod.duty)) entry.duty = text(mod, 'duty').slice(0, 200)
    if (pyTruthy(mod.primary_allowed)) {
      entry.primary_allowed = true
      entry.primary_allowed_rationale = mod.primary_allowed_rationale ?? ''
    }
    if (pyTruthy(mod.quality_decisions)) entry.quality_decisions = mod.quality_decisions
    moduleEntries.push(entry)
  }
  const contractData = rec(mapping.cross_module_contract)
  const jsonDeps = arr(contractData.dependencies).map(rec)
  const depsForContract = jsonDeps.map(d => ({
    caller: text(d, 'caller'),
    callee: text(d, 'callee'),
    type: text(d, 'type'),
    description: text(d, 'desc'),
  }))
  const confirmed = contractConfirmed(upstreamContract, previewText)
  const archText = readTextIfExists(rt.cwd, archPath) ?? ''
  const contract: JsonRecord = {
    schema: 'yxspec.sw_arch_if_contract/v1',
    spec_id: args.specId ?? null,
    generated_at: now(),
    freeze: {
      confirmed,
      confirmed_at: args.confirmedAt ?? '',
      confirmed_scope: ['module_catalog', 'module_action', 'swr_primary_mapping', 'cross_module_contract'],
    },
    sources: {
      sw_arch: archPath,
      mapping: mappingPath,
      framework_preview: previewPath,
      module_source: 'mod-swr-mapping.json (direct JSON)',
      dependency_source: 'mod-swr-mapping.json.cross_module_contract (direct JSON)',
    },
    modules: moduleEntries,
    cross_module_contract: {
      dependencies: depsForContract,
      message_bus: pyTruthy(contractData.message_bus) ? contractData.message_bus : parseMessageBusFromArch(archText),
      dsc: contractData.dsc_items ?? [],
    },
  }
  atomicWriteText(rt.cwd, outPath, `${JSON.stringify(contract, null, 2)}\n`)
  const result = {
    ok: true,
    out: outPath,
    modules: moduleEntries.length,
    dependencies: depsForContract.length,
    confirmed,
  }
  printLine(rt, jsonText(result, args.pretty === true))
  rt.data = result
  return EXIT.SUCCESS
}

const API_ID_RE = new RegExp(`(?:SW-IF-${SPEC_TOK}-IF-)?API(\\d{3,4})`, 'i')
const IF_MOD_FILE_RE = /SW-IF-.*-IF-(MOD-?\d{3})\.md$/i
const IF_MOD_HEADER_RE = /\*\*模块ID[：:]\*\*\s*(MOD-?\d{3})/
const VALID_INTERFACE_ACTIONS = new Set(['retain', 'evolve', 'new'])

/** One parsed API table row. */
type ApiRow = JsonRecord & {
  api_id: string
  api_num: number | null
  function: string
  module_id: string | null
  interface_action: string
  source: string
  line: number
  raw: string
}

/** Print a JSON payload in compact or pretty form. */
function emitJsonPayload(rt: Runtime, payload: JsonRecord, pretty: boolean): void {
  printLine(rt, jsonText(payload, pretty))
  rt.data = payload
}

/** Construct a structured quality error record. */
function qualityError(
  errType: string,
  pathValue: string,
  message: string,
  severity = 'P0',
  extra: JsonRecord = {},
): JsonRecord {
  return { type: errType, path: pathValue, message, severity, ...extra }
}

/** Convert errors into pass/fail status. */
function qualityStatus(errors: readonly unknown[]): string {
  return errors.length > 0 ? 'fail' : 'pass'
}

/** Convert errors into an exit code. */
function qualityRc(errors: readonly unknown[]): number {
  return errors.length > 0 ? EXIT.INVALID_ARGS : EXIT.SUCCESS
}

/** Normalize an id-like string to MOD-NNN. */
function normalModId(value: unknown): string {
  if (!pyTruthy(value)) return ''
  const match = /MOD-?(\d{3})/.exec(pyStr(value))
  return match ? `MOD-${group(match, 1)}` : pyStr(value).trim()
}

/** Format a numeric API id. */
function apiId(value: number): string {
  return `API${String(Math.trunc(value)).padStart(3, '0')}`
}

/** Parse an API id into its numeric value. */
function apiNum(value: unknown): number {
  if (typeof value === 'number') return value
  const match = regexSearch(API_ID_RE, pyStr(value))
  if (match === null) throw new Error(`invalid API id: ${pyStr(value)}`)
  return Number(group(match, 1))
}

/** Parse API rows from markdown tables that carry an API id or function-name column. */
function parseApiTableRows(textValue: string, source: string, defaultModule: string | null = null, archIf = false): ApiRow[] {
  const rows: ApiRow[] = []
  let headers: string[] | null = null
  const lines = pySplitLines(textValue)
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? ''
    const lineNo = idx + 1
    const stripped = line.trim()
    if (!stripped.startsWith('|')) {
      headers = null
      continue
    }
    const cells = stripChars(stripped, '|').split('|')
      .map(c => stripChars(stripChars(c.trim(), '*'), '`'))
    if (cells.length < 2 || cells.every(c => /^:?-{3,}:?$/.test(c.trim()))) continue
    const lowered = cells.map(c => c.toLowerCase())
    if (lowered.some(c => ['接口id', 'api id', 'api_id', '接口名称', '接口名称（函数名）', 'function'].includes(c))) {
      headers = lowered
      continue
    }
    if (!stripped.includes('API') && !headers) continue
    let apiIdValue: string
    let apiNumber: number | null
    let fnValue: string
    const idMatch = regexSearch(API_ID_RE, cells[0] ?? '')
    if (idMatch !== null) {
      apiIdValue = apiId(Number(group(idMatch, 1)))
      apiNumber = Number(group(idMatch, 1))
      const second = cells[1] ?? ''
      fnValue = archIf ? second.trim() : stripChars(stripChars(second, '~'), ' ').trim()
    } else if (headers && (headers.includes('接口名称（函数名）') || headers.includes('接口名称') || headers.includes('function'))) {
      const row: JsonRecord = {}
      for (let k = 0; k < headers.length; k += 1) row[headers[k] ?? ''] = cells[k] ?? ''
      const rawFn = text(row, '接口名称（函数名）') || text(row, '接口名称') || text(row, 'function')
      fnValue = archIf ? rawFn.trim() : stripChars(stripChars(rawFn, '~'), ' ').trim()
      const fnPattern = archIf
        ? /^~?[A-Za-z_][A-Za-z0-9_]*(?:::[~]?[A-Za-z_][A-Za-z0-9_]*)*$/
        : /^[a-z][a-z0-9_]*$/
      if (!fnPattern.test(fnValue) || fnValue.endsWith('_t') || fnValue.endsWith('_e')) continue
      apiIdValue = fnValue
      apiNumber = null
    } else {
      continue
    }
    let moduleId: string | null = defaultModule
    if (cells.length >= 2 && /^MOD-\d{3}$/.test((cells[1] ?? '').trim())) {
      moduleId = normalModId((cells[1] ?? '').trim())
    } else if (!moduleId) {
      for (const cell of cells.slice(2)) {
        const modMatch = /MOD-?\d{3}/.exec(cell)
        if (modMatch) {
          moduleId = normalModId(modMatch[0])
          break
        }
      }
    }
    let interfaceAction = ''
    if (headers && headers.length === cells.length) {
      const row: JsonRecord = {}
      for (let k = 0; k < headers.length; k += 1) row[headers[k] ?? ''] = cells[k] ?? ''
      interfaceAction = (text(row, 'interface_action') || text(row, '接口动作') || text(row, '接口决策')).trim().toLowerCase()
    }
    rows.push({
      api_id: apiIdValue,
      api_num: apiNumber,
      function: fnValue,
      module_id: moduleId,
      interface_action: interfaceAction,
      source,
      line: lineNo,
      raw: line,
    })
  }
  return rows
}

/** Derive a module id from an IF-MOD document header or filename. */
function moduleFromIfMod(pathValue: string, textValue: string): string | null {
  const match = regexSearch(IF_MOD_HEADER_RE, textValue)
  if (match) return normalModId(group(match, 1))
  const fileMatch = regexSearch(IF_MOD_FILE_RE, basename(pathValue))
  if (fileMatch) return normalModId(group(fileMatch, 1))
  return null
}

/** Whether a path is under the canonical (and optionally dual-track) sw-if layout. */
function isNewSwIfPath(pathValue: string, archIf = false): boolean {
  const textValue = normPathText(pathValue).replace(/\/+$/, '').toLowerCase()
  const needles = archIf
    ? ['project/specs/sw-arch/sw-if', 'project/specs/sw-arch/mpu/sw-if', 'project/specs/sw-arch/mcu/sw-if']
    : ['project/specs/sw-arch/sw-if']
  return needles.some(needle =>
    textValue === needle || `/${textValue}/`.includes(`/${needle}/`) || textValue.startsWith(`${needle}/`))
}

/** Construct a layout quality error. */
function layoutError(code: string, pathValue: string, detail: string): JsonRecord {
  return qualityError(code, pathValue, detail, 'P0')
}

/** Validate that a layout path lives under project/specs/sw-arch/sw-if. */
function validateSwIfLayoutPath(pathValue: string, kind: string, archIf: boolean): void {
  if (!pathValue) throw new Error(`${kind} is required`)
  const textValue = normPathText(pathValue)
  if (!isNewSwIfPath(textValue, archIf)) {
    throw new Error(`invalid_sw_if_layout: ${kind} must be under project/specs/sw-arch/sw-if: ${textValue}`)
  }
}

/** Display a discovered path relative to the caller-supplied root style. */
function displayUnderRoot(cwd: string, absPath: string, rootArg: string): string {
  if (isAbsolute(rootArg)) return posixPath(absPath)
  return posixPath(relative(cwd, absPath))
}

/** Collect IF-MOD markdown files (canonical lowercase and legacy uppercase). */
function collectIfModFiles(cwd: string, ifDir: string): string[] {
  const rootAbs = resolvePath(cwd, ifDir)
  if (!existsSync(rootAbs)) return []
  const seen = new Map<string, string>()
  const patterns = [/^sw-if-.*-if-mod.*\.md$/i, /^SW-IF-.*-IF-MOD.*\.md$/].map(re => new RegExp(re.source, re.flags.replace('i', '')))
  for (const name of readDirSorted(rootAbs)) {
    const abs = join(rootAbs, name)
    if (!pathIsFile(cwd, abs)) continue
    if (patterns.some(p => p.test(name))) seen.set(abs.toLowerCase(), abs)
  }
  return [...seen.values()].sort((a, b) => {
    const da = displayUnderRoot(cwd, a, ifDir)
    const db = displayUnderRoot(cwd, b, ifDir)
    return da < db ? -1 : da > db ? 1 : 0
  })
}

/** Load API rows from an IF INDEX and/or IF-MOD directory. */
function loadAllApiRows(cwd: string, ifIndex: string | null | undefined, ifDir: string | null | undefined): [ApiRow[], ApiRow[]] {
  const indexRows: ApiRow[] = []
  const modRows: ApiRow[] = []
  if (ifIndex) {
    const textValue = (readTextIfExists(cwd, ifIndex) ?? '').replace(/\r\n?/g, '\n')
    indexRows.push(...parseApiTableRows(textValue, normPathText(ifIndex)))
  }
  if (ifDir) {
    for (const pathAbs of collectIfModFiles(cwd, ifDir)) {
      const textValue = (readTextIfExists(cwd, pathAbs) ?? '').replace(/\r\n?/g, '\n')
      const moduleId = moduleFromIfMod(pathAbs, textValue)
      modRows.push(...parseApiTableRows(textValue, displayUnderRoot(cwd, pathAbs, ifDir), moduleId))
    }
  }
  return [indexRows, modRows]
}

/** Parse function signatures from IF-MOD C code blocks. */
function parseFunctionSignatures(textValue: string): Record<string, string> {
  const signatures: Record<string, string> = {}
  const pattern = /^\s*([A-Za-z_][\w\s*]*?\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*;)/gm
  for (const match of regexFindAll(pattern, textValue || '')) {
    signatures[group(match, 2)] = group(match, 1).split(/\s+/).join(' ')
  }
  return signatures
}

/** Key for (module id, function) tuples in maps. */
function sigKey(moduleId: string | null | undefined, fn: string): string {
  return `${moduleId ?? ''}\u0000${fn}`
}

/** Load parsed signatures keyed by (module id, function). */
function loadIfModSignatures(cwd: string, ifDir: string): Map<string, JsonRecord> {
  const out = new Map<string, JsonRecord>()
  for (const pathAbs of collectIfModFiles(cwd, ifDir)) {
    const textValue = readTextIfExists(cwd, pathAbs) ?? ''
    const moduleId = moduleFromIfMod(pathAbs, textValue)
    for (const [fn, signature] of Object.entries(parseFunctionSignatures(textValue))) {
      out.set(sigKey(moduleId, fn), { signature, source: displayUnderRoot(cwd, pathAbs, ifDir) })
    }
  }
  return out
}

/** Load API allocation ranges from api-id-plan output. */
function loadAllocationRanges(cwd: string, pathValue: string | null | undefined): Record<string, [number, number]> {
  if (!pathValue) return {}
  const data = JSON.parse(readTextIfExists(cwd, pathValue) ?? '{}') as JsonRecord
  const ranges: Record<string, [number, number]> = {}
  for (const raw of arr(data.modules)) {
    const item = rec(raw)
    const mid = normalModId(item.module_id)
    if (!mid) continue
    ranges[mid] = [apiNum(item.id_range_start), apiNum(item.id_range_end)]
  }
  return ranges
}

/** Detect the default sw-if-plan.json path relative to a project ancestor. */
function detectSwIfPlanPath(cwd: string, ifIndex: string | null | undefined): string | null {
  if (!ifIndex) return null
  const abs = resolvePath(cwd, ifIndex)
  let current = dirname(abs)
  while (true) {
    if (basename(current).toLowerCase() === 'project') {
      const candidate = join(current, 'inputs', 'extracted', 'swe-arch', 'sw-if-plan.json')
      return existsSync(candidate) ? candidate : null
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Load per-API action decisions from sw-if-plan.json. */
function loadSwIfPlanActions(cwd: string, pathValue: string | null | undefined): Map<string, JsonRecord> {
  const actions = new Map<string, JsonRecord>()
  if (!pathValue) return actions
  const data = readJsonFile(cwd, pathValue)
  if (!isRecord(data) || Object.keys(data).length === 0) return actions
  const modules = pyTruthy(data.modules) ? data.modules : (pyTruthy(data.interface_plan) ? data.interface_plan : [])
  for (const raw of arr(modules)) {
    const mod = rec(raw)
    const moduleId = normalModId(mod.module_id)
    for (const itemRaw of arr(mod.public_api_decisions)) {
      const item = rec(itemRaw)
      const apiName = text(item, 'api_name') || text(item, 'name')
      const decision = text(item, 'decision').trim().toLowerCase()
      if (moduleId && apiName) {
        actions.set(sigKey(moduleId, apiName), {
          interface_action: decision,
          source: normPathText(pathValue),
        })
      }
    }
  }
  return actions
}

/** Validate sw-if-plan.json quality rules. */
function swIfPlanQualityResult(plan: JsonRecord, legacyCoding: boolean): JsonRecord {
  const errors: JsonRecord[] = []
  const warnings: unknown[] = []
  const modules = pyTruthy(plan.modules) ? plan.modules : (pyTruthy(plan.interface_plan) ? plan.interface_plan : [])
  let totalSwrs = 0
  let totalNewDecisions = 0
  for (const raw of arr(modules)) {
    const mod = rec(raw)
    const moduleId = text(mod, 'module_id')
    const primarySwrs = arr(mod.primary_swrs)
    const publicDecisions = arr(mod.public_api_decisions)
    const legacyDecisions = arr(mod.interface_decisions)
    const decisions = publicDecisions.length > 0 ? publicDecisions : legacyDecisions
    totalSwrs += primarySwrs.length
    totalNewDecisions += decisions.filter(d => text(rec(d), 'decision') === 'new').length
    if (!legacyCoding) {
      for (const cRaw of arr(mod.shared_type_candidates)) {
        const c = rec(cRaw)
        const tn = c.type_name
        if (pyTruthy(tn) && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(pyStr(tn))) {
          errors.push(qualityError(
            'shared_type_candidate_type_name', moduleId,
            `type_name='${pyStr(tn)}' 非 C 标识符（^[A-Za-z_][A-Za-z0-9_]*$）；解释性内容放 category/derived_from（见 rules/plan-schema.md）`,
            'P1', { module_id: moduleId },
          ))
        }
      }
    }
    if (text(mod, 'public_api_delta') === 'generated_from_primary_swrs') {
      errors.push(qualityError('generated_from_primary_swrs', moduleId, 'sw-if-plan 不允许按 primary SWR 生成 public API', 'P0', { module_id: moduleId }))
    }
    if (legacyDecisions.length > 0 && publicDecisions.length === 0) {
      errors.push(qualityError(
        'legacy_interface_decisions', moduleId,
        'sw-if-plan 必须使用 public_api_decisions[]，不得继续使用 interface_decisions[] 作为正式输入',
        'P0', { module_id: moduleId },
      ))
    }
    for (const itemRaw of decisions) {
      const item = rec(itemRaw)
      const decision = item.decision
      const apiName = text(item, 'api_name')
      if (!VALID_INTERFACE_ACTIONS.has(pyStr(decision))) {
        errors.push(qualityError(
          'invalid_interface_action', moduleId,
          'public_api_decisions[].decision 只允许 retain / evolve / new', 'P0',
          { module_id: moduleId, function: apiName, actual: decision ?? null, allowed: sortStrings(VALID_INTERFACE_ACTIONS) },
        ))
      }
      if (/_api(?:_\d+)?$/.test(apiName)) {
        errors.push(qualityError('placeholder_api_name', moduleId, 'public API 规划不允许使用 *_api / *_api_N 占位式函数名', 'P0', { module_id: moduleId, function: apiName }))
      }
      if (apiName.endsWith('_t') || apiName.endsWith('_e') || apiName.endsWith('_E')) {
        errors.push(qualityError('type_name_in_public_api_decisions', moduleId, 'public_api_decisions 中不允许出现类型名（以 _t/_e/_E 结尾），请移入 shared_type_candidates', 'P0', { module_id: moduleId, function: apiName }))
      }
      if (decision === 'new' && !pyTruthy(item.no_existing_api_reason)) {
        errors.push(qualityError('new_api_missing_no_existing_api_reason', moduleId, '新增 public API 必须说明既有 API 不足原因', 'P0', { module_id: moduleId, function: apiName }))
      }
    }
  }
  const ratio = totalSwrs > 0 ? totalNewDecisions / totalSwrs : 0
  if (totalSwrs > 0 && ratio > 0.7 && !pyTruthy(plan.semantic_merge_summary)) {
    errors.push(qualityError(
      'suspicious_one_swr_one_api_ratio', 'sw-if-plan',
      'new public API 决策数量与 primary SWR 数量比例过高，疑似一需一接口（只统计 decision=new）',
      'P0', { primary_swrs_count: totalSwrs, new_api_decisions_count: totalNewDecisions, ratio: pyRound(ratio, 3) },
    ))
  }
  return {
    ok: errors.length === 0,
    status: qualityStatus(errors),
    module_count: arr(modules).length,
    primary_swrs_count: totalSwrs,
    new_api_decisions_count: totalNewDecisions,
    errors,
    warnings,
  }
}

/** Command: sw-if-plan-validate. */
function cmdSwIfPlanValidate(rt: Runtime, args: Args): number {
  const planPath = args.plan ?? ''
  let payload: JsonRecord
  try {
    const plan = readJsonFile(rt.cwd, planPath)
    if (!isRecord(plan)) throw new Error(`plan not found: ${planPath}`)
    payload = swIfPlanQualityResult(plan, isLegacyCoding(rt.variant))
  } catch (error) {
    emitJsonPayload(rt, {
      ok: false, status: 'error',
      errors: [qualityError('load_error', planPath, error instanceof Error ? error.message : String(error), 'P0')],
    }, args.pretty === true)
    return EXIT.FILE_NOT_FOUND
  }
  emitJsonPayload(rt, payload, args.pretty === true)
  return qualityRc(arr(payload.errors))
}

/** Load all `.h` header texts under a source root (excluding toolchain SDK trees). */
function loadAppSrcHeaders(cwd: string, srcRoot: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!srcRoot || !pathExists(cwd, srcRoot)) return headers
  const rootAbs = resolvePath(cwd, srcRoot)
  const visit = (dirAbs: string): void => {
    const norm = posixPath(dirAbs)
    const skipFiles = norm.includes('/sdk/') && norm.includes('/toolchain/')
    for (const name of readDirSorted(dirAbs)) {
      const child = join(dirAbs, name)
      let isDir = false
      try {
        isDir = statSync(child).isDirectory()
      } catch (_error) {
        continue
      }
      if (isDir) {
        visit(child)
      } else if (!skipFiles && name.endsWith('.h')) {
        try {
          headers[displayUnderRoot(cwd, child, srcRoot)] = readFileSync(child, 'utf8')
        } catch (_error) {
          // Unreadable headers are skipped.
        }
      }
    }
  }
  visit(rootAbs)
  return headers
}

const DEF_BASE_TYPES = new Set([
  'void', 'char', 'int', 'long', 'short', 'float', 'double', 'unsigned', 'signed',
  'INT8U', 'INT16U', 'INT32U', 'INT8S', 'INT16S', 'INT32S', 'BOOLEAN', 'VOID',
  'CHAR', 'BYTE', 'WORD', 'DWORD', 'UINT8', 'UINT16', 'UINT32', 'size_t', 'bool',
])

/** Find a type definition location across collected headers. */
function findTypeDefinition(typeName: string, headers: Record<string, string>, archIf = false): string | null {
  let bare = typeName.replace(/\*/g, '').trim()
  for (const keyword of ['struct ', 'enum ', 'union ']) {
    if (bare.startsWith(keyword)) {
      bare = bare.slice(keyword.length).trim()
      break
    }
  }
  if (DEF_BASE_TYPES.has(bare)) return 'platform_base_type'
  const base = archIf ? (bare.split('::').pop() ?? bare) : bare
  const pats = archIf
    ? [
      new RegExp(`}\\s*${escapeRe(base)}\\s*;`),
      new RegExp(`typedef[\\s\\S]{0,240}?\\b${escapeRe(base)}\\s*;`),
      new RegExp(`\\benum\\s+(?:class\\s+)?${escapeRe(base)}\\b`),
      new RegExp(`\\bstruct\\s+${escapeRe(base)}\\b\\s*(?::[^{;]*)?\\{`),
      new RegExp(`\\bclass\\s+${escapeRe(base)}\\b\\s*(?::[^{;]*)?\\{`),
      new RegExp(`INTERFACE_BEGIN\\s*\\(\\s*${escapeRe(base)}\\s*\\)`),
      new RegExp(`#\\s*define\\s+${escapeRe(base)}\\b`),
    ]
    : [
      new RegExp(`}\\s*${escapeRe(bare)}\\s*;`),
      new RegExp(`typedef[\\s\\S]{0,240}?\\b${escapeRe(bare)}\\s*;`),
      new RegExp(`\\benum\\s+${escapeRe(bare)}\\b`),
      new RegExp(`\\bstruct\\s+${escapeRe(bare)}\\b`),
      new RegExp(`#\\s*define\\s+${escapeRe(bare)}\\b`),
    ]
  for (const pathValue of Object.keys(headers)) {
    const textValue = headers[pathValue] ?? ''
    for (const pat of pats) {
      const match = pat.exec(textValue)
      if (match) return `${pathValue}:${lineAt(textValue, match.index)}`
    }
  }
  return null
}

/** Candidate type record built from plan / IF-MOD signatures. */
interface TypeCandidate {
  category: string
  mods: Set<string>
  from: Set<string>
}

/** Collect shared type candidates from sw-if-plan modules. */
function collectPlanCandidates(plan: JsonRecord): Record<string, TypeCandidate> {
  const cands: Record<string, TypeCandidate> = {}
  for (const raw of arr(plan.modules)) {
    const m = rec(raw)
    const mid = text(m, 'module_id')
    for (const cRaw of arr(m.shared_type_candidates)) {
      const c = rec(cRaw)
      const tn = text(c, 'type_name')
      if (!tn) continue
      const ent = cands[tn] ?? (cands[tn] = { category: text(c, 'category'), mods: new Set(), from: new Set() })
      ent.mods.add(mid)
      const df = c.derived_from
      if (pyTruthy(df)) {
        if (Array.isArray(df)) {
          for (const item of df) ent.from.add(pyStr(item))
        } else {
          ent.from.add(pyStr(df))
        }
      }
    }
  }
  return cands
}

const IFMOD_PRIMITIVES = new Set([
  'void', 'bool', 'int', 'char', 'unsigned', 'long', 'short', 'double', 'float',
  'const', 'static', 'struct', 'enum', 'class', 'NULL', 'nullptr', 'true', 'false',
  'size_t', 'ssize_t', 'string', 'vector', 'array', 'map', 'function', 'shared_ptr',
  'unique_ptr', 'pair', 'optional',
])
const IFMOD_TOKEN = /[A-Za-z_]\w*(?:::\w+)*/g

/** Collect signature types from IF-MOD parameter and return tables (arch-if variant). */
function collectIfmodSignatureTypes(cwd: string, ifDir: string | null | undefined): Record<string, TypeCandidate> {
  const cands: Record<string, TypeCandidate> = {}
  if (!ifDir || !pathIsDir(cwd, ifDir)) return cands
  const rootAbs = resolvePath(cwd, ifDir)
  const files = readDirSorted(rootAbs).filter(name => /^sw-if-.*-if-mod-.*\.md$/.test(name))
  for (const name of files) {
    const fileAbs = join(rootAbs, name)
    if (!pathIsFile(cwd, fileAbs)) continue
    const match = /if-mod-(\d{3})\.md$/.exec(name)
    const mid = match ? `MOD-${group(match, 1)}` : ''
    let inRet = false
    for (const ln of (readTextIfExists(cwd, fileAbs) ?? '').split('\n')) {
      if (ln.startsWith('| 返回值 | 含义') || ln.startsWith('| 返回值 |')) {
        inRet = true
        continue
      }
      if (!ln.startsWith('|')) {
        inRet = false
        continue
      }
      const cells = stripChars(ln.trim(), '|').split('|').map(c => c.trim())
      let typeCell: string
      if (inRet) typeCell = cells[0] ?? ''
      else if (cells.length >= 3 && ['IN', 'OUT', 'IN/OUT', 'INOUT'].includes(cells[2] ?? '')) typeCell = cells[1] ?? ''
      else continue
      for (const tok of typeCell.replace(/`/g, '').match(IFMOD_TOKEN) ?? []) {
        if (tok.startsWith('std::')) continue
        const base = tok.split('::').pop() ?? tok
        if (IFMOD_PRIMITIVES.has(base) || /^(u?int)\d+_t$/.test(base)) continue
        if (!(/^[A-Z]/.test(base[0] ?? '') || base.endsWith('_t') || tok.includes('::'))) continue
        const ent = cands[tok] ?? (cands[tok] = { category: '', mods: new Set(), from: new Set() })
        ent.mods.add(mid)
        ent.from.add(name)
      }
    }
  }
  return cands
}

/** Classify shared-type registration exemptions (arch-if variant). */
function classifyExempt(tn: string): string | null {
  if (tn.startsWith('lv_') || tn.startsWith('RTN_')) return 'external_or_macro'
  if (tn.startsWith('VIEW_BASE_STA_')) return 'enum_member'
  if (['State_END', 'Ptr', 'MenuItem'].includes(tn)) return 'sentinel_or_bare_alias'
  if (tn.endsWith('::Ptr')) return 'nested_alias'
  return null
}

/** Command: shared-types-classify. */
function cmdSharedTypesClassify(rt: Runtime, args: Args): number {
  const planPath = args.plan ?? ''
  let plan: unknown
  let contract: unknown
  try {
    plan = readJsonFile(rt.cwd, planPath)
    contract = args.contract ? readJsonFile(rt.cwd, args.contract) : {}
  } catch (error) {
    emitJsonPayload(rt, {
      ok: false, status: 'error',
      errors: [qualityError('load_error', planPath, error instanceof Error ? error.message : String(error), 'P0')],
    }, args.pretty === true)
    return EXIT.FILE_NOT_FOUND
  }
  if (!isRecord(plan) || Object.keys(plan).length === 0) {
    printLine(rt, pyJsonCompact({ ok: false, error: `plan not found: ${planPath}` }))
    return EXIT.FILE_NOT_FOUND
  }
  if (!isLegacyCoding(rt.variant) && pyTruthy(contract) && !(
    isRecord(contract)
    && Array.isArray(contract.modules)
    && pyStr(contract.schema).startsWith('yxspec')
    && 'freeze' in contract
  )) {
    const schema = isRecord(contract) ? pyStr(contract.schema) : (Array.isArray(contract) ? 'list' : typeof contract)
    printLine(rt, pyJsonCompact({
      ok: false,
      error: `contract file is not a sw-arch-if-contract (schema=${schema}; --contract 应传 sw-arch-if-contract.json，勿传 mod-swr-mapping.json)`,
    }))
    return EXIT.FILE_NOT_FOUND
  }
  const headers = loadAppSrcHeaders(rt.cwd, args.srcRoot ?? 'project/source/app_src')
  let cmc = isRecord(contract) ? rec(contract.cross_module_contract) : {}
  if (!isRecord(contract) || !isRecord(contract.cross_module_contract)) cmc = {}
  const modSrc: Record<string, [string, string]> = {}
  if (isRecord(contract)) {
    for (const raw of arr(contract.modules)) {
      const m = rec(raw)
      const mid = text(m, 'module_id')
      if (mid && pyTruthy(m.source_dir)) modSrc[mid] = [strv(m.source_dir), text(m, 'module_name')]
    }
  }
  const suggestDscHeader = (publishers: unknown[]): string => {
    for (const pub of publishers) {
      const src = modSrc[pyStr(pub)]
      if (src && src[0] && src[1]) return `${src[0]}/${src[1]}_if.h`
    }
    return ''
  }
  const newDefs: JsonRecord[] = []
  const existingDefs: JsonRecord[] = []
  const cands = collectPlanCandidates(plan)
  if (isArchIf(rt.variant)) {
    for (const [tn, info] of Object.entries(collectIfmodSignatureTypes(rt.cwd, args.ifDir))) {
      if (!(tn in cands)) cands[tn] = info
    }
  }
  for (const tn of sortStrings(Object.keys(cands))) {
    if (isArchIf(rt.variant) && classifyExempt(tn)) continue
    const info = cands[tn]
    if (info === undefined) continue
    const loc = findTypeDefinition(tn, headers, isArchIf(rt.variant))
    const record: JsonRecord = {
      name: tn,
      kind: info.category,
      origin: 'if_signature',
      ref_modules: sortStrings(info.mods),
      derived_from: sortStrings(info.from),
    }
    if (loc === null) {
      record.definition_status = 'new'
      record.suggested_header = ''
      newDefs.push(record)
    } else if (loc === 'platform_base_type') {
      continue
    } else {
      record.definition_status = 'existing'
      record.definition_at = loc
      existingDefs.push(record)
    }
  }
  for (const raw of arr(cmc.dsc)) {
    const d = rec(raw)
    const dataItem = text(d, 'share_data') || text(d, 'name')
    if (!dataItem) continue
    const typeName = text(d, 'share_data_type') || text(d, 'type')
    if (!isLegacyCoding(rt.variant) && typeName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(typeName)) {
      printErr(rt, `⚠ DSC-TYPE-IRREGULAR: ${dataItem} type='${typeName}' 非 C 标识符，跳过该条 dsc_table 提取（先修 mapping dsc_items[].type）`)
      continue
    }
    let publishers: unknown[]
    if (d.publisher_modules === null || d.publisher_modules === undefined) {
      const w = d.writer
      publishers = typeof w === 'string' ? [w] : arr(w)
    } else publishers = arr(d.publisher_modules)
    let subscribers: unknown[]
    if (d.subscriber_modules === null || d.subscriber_modules === undefined) subscribers = arr(d.readers)
    else subscribers = arr(d.subscriber_modules)
    const probe = typeName || dataItem
    const loc = findTypeDefinition(probe, headers, isArchIf(rt.variant))
    const mods = sortStrings(new Set([...publishers, ...subscribers].map(pyStr)))
    const record: JsonRecord = {
      name: dataItem,
      type_name: typeName,
      kind: `dsc_block(${typeName || '结构体'})`,
      origin: 'dsc_table',
      ref_modules: mods,
      publisher_modules: publishers,
      subscriber_modules: subscribers,
      description: text(d, 'description') || text(d, 'desc'),
    }
    if (loc && loc !== 'platform_base_type') {
      record.definition_status = 'existing'
      record.definition_at = loc
      existingDefs.push(record)
    } else {
      record.definition_status = 'new'
      record.suggested_header = suggestDscHeader(publishers)
      newDefs.push(record)
    }
  }
  const mb = arr(cmc.message_bus)
  const upstreamGaps: JsonRecord[] = []
  if (mb.length === 0) {
    upstreamGaps.push({
      item: 'message_bus',
      status: 'upstream_missing',
      reason: isLegacyCoding(rt.variant)
        ? 'SW-ARCH 未生成 yxspec:table:message_bus 语义表；消息总线公共定义需上游 SWE.2 (yxspec:swe-arch) 补充。'
        : 'SW-ARCH 未生成 yxspec:table:message_bus 语义表；消息总线公共定义需上游 SWE.2（软件架构设计）阶段补充。',
    })
  } else {
    const undeclaredPayloadIds: string[] = []
    for (const raw of mb) {
      const m = rec(raw)
      const payload = text(m, 'payload_type').trim()
      if (!payload || payload === '-') {
        const mid = text(m, 'message_id') || text(m, 'id') || '?'
        undeclaredPayloadIds.push(mid)
        continue
      }
      const name = payload
      const loc = findTypeDefinition(name, headers, isArchIf(rt.variant))
      const record: JsonRecord = {
        name,
        kind: 'message_payload',
        origin: 'message_bus_table',
        message_id: m.message_id ?? null,
        ref_modules: sortStrings(new Set([...arr(m.publisher_modules), ...arr(m.subscriber_modules)].map(pyStr))),
      }
      if (loc && loc !== 'platform_base_type') {
        record.definition_status = 'existing'
        record.definition_at = loc
        existingDefs.push(record)
      } else {
        record.definition_status = 'new'
        newDefs.push(record)
      }
    }
    if (undeclaredPayloadIds.length > 0) {
      upstreamGaps.push({
        item: 'message_bus_payload',
        status: 'payload_undeclared',
        reason: '以下消息未声明 payload 结构体，需上游确认「真无 payload」或回填类型：' + undeclaredPayloadIds.join(', '),
      })
    }
  }
  const result: JsonRecord = {
    schema: 'yxspec.sw-shared-types-classify/v1',
    spec_id: args.specId ?? null,
    generated_at: now(),
    sources: {
      plan: planPath,
      contract: args.contract ? args.contract : '',
      src_root: args.srcRoot ?? 'project/source/app_src',
      headers_scanned: Object.keys(headers).length,
    },
    summary: {
      new_count: newDefs.length,
      existing_count: existingDefs.length,
      upstream_gap_count: upstreamGaps.length,
    },
    new_definitions: newDefs,
    existing_shared_types: existingDefs,
    upstream_gaps: upstreamGaps,
  }
  if (args.out) {
    atomicWriteText(rt.cwd, args.out, `${JSON.stringify(result, null, 2)}\n`)
    const compact = { ok: true, out: args.out, summary: result.summary }
    printLine(rt, jsonText(compact, args.pretty === true))
    rt.data = compact
  } else {
    printLine(rt, jsonText(result, args.pretty === true))
    rt.data = result
  }
  return EXIT.SUCCESS
}

const PLATFORM_BASE_TYPES = new Set([
  'INT8U', 'INT16U', 'INT32U', 'INT8S', 'INT16S', 'INT32S',
  'UINT8', 'UINT16', 'UINT32', 'BOOLEAN', 'VOID', 'FLOAT', 'DOUBLE',
])

/** Validate sw-shared-types.md against classify JSON across the three zones. */
function validateSharedTypesThreeZones(
  cwd: string,
  mdPath: string,
  classifyPath: string,
  archIf = false,
): [string, JsonRecord] {
  if (!pathExists(cwd, classifyPath)) return ['error', { error: `classify JSON 不存在: ${classifyPath}` }]
  if (!pathExists(cwd, mdPath)) return ['error', { error: `sw-shared-types.md 不存在: ${mdPath}` }]
  const classify = JSON.parse(readTextIfExists(cwd, classifyPath) ?? '{}') as JsonRecord
  const mdText = readTextIfExists(cwd, mdPath) ?? ''
  const mdTypes = new Set<string>()
  for (const line of pySplitLines(mdText)) {
    if (!line.trim().startsWith('|')) continue
    if (archIf) {
      const firstCell = stripChars(line.trim(), '|').split('|')[0] ?? ''
      for (const m of regexFindAll(/`([a-zA-Z_][a-zA-Z0-9_/ .(),\-:]*)`/g, firstCell)) mdTypes.add(group(m, 1))
    } else {
      for (const m of regexFindAll(/`([a-zA-Z_][a-zA-Z0-9_/ .(),\-]*)`/g, line)) mdTypes.add(group(m, 1))
    }
  }
  const classifyTypes = new Set<string>()
  for (const itemRaw of arr(classify.new_definitions)) {
    if (isRecord(itemRaw)) {
      const t = text(itemRaw, 'type_name') || text(itemRaw, 'name')
      if (t) classifyTypes.add(t)
    }
  }
  for (const itemRaw of arr(classify.existing_shared_types)) {
    if (isRecord(itemRaw)) {
      const t = text(itemRaw, 'type_name') || text(itemRaw, 'name')
      if (t) classifyTypes.add(t)
    }
  }
  for (const itemRaw of arr(classify.upstream_gaps)) {
    if (isRecord(itemRaw) && 'item' in itemRaw) classifyTypes.add(pyStr(itemRaw.item))
  }
  const violations: JsonRecord[] = []
  const spurious = sortStrings([...mdTypes].filter(t => !classifyTypes.has(t)))
  if (spurious.length > 0) {
    violations.push({ type: 'spurious_types_in_md', types: spurious, fix: '删除 md 中的手工臆造类型，全部类型必须来自 classify JSON' })
  }
  const missing = sortStrings([...classifyTypes].filter(t => !mdTypes.has(t)))
  if (missing.length > 0) {
    violations.push({ type: 'missing_types_in_md', types: missing, fix: '重跑 sw-shared-types.md 三区渲染' })
  }
  const leaked = sortStrings([...mdTypes].filter(t => PLATFORM_BASE_TYPES.has(t)))
  if (leaked.length > 0) {
    violations.push({ type: 'platform_types_in_md', types: leaked, fix: '平台基础类型不应纳入 sw-shared-types 索引' })
  }
  const status = violations.length === 0 ? 'pass' : 'fail'
  return [status, {
    violations,
    summary: { md_types: mdTypes.size, classify_types: classifyTypes.size, violations_count: violations.length },
  }]
}

/** Command: shared-types-validate. */
function cmdSharedTypesValidate(rt: Runtime, args: Args): number {
  const mdPath = args.swSharedTypes ?? ''
  const classifyPath = args.swSharedTypesClassify ?? ''
  const [status, payload] = validateSharedTypesThreeZones(rt.cwd, mdPath, classifyPath, isArchIf(rt.variant))
  if (status === 'error') {
    const out = { schema: 'yxspec.shared-types-validate/v1', ok: false, status: 'error', error: payload.error }
    printLine(rt, jsonText(out, args.pretty === true))
    rt.data = out
    return EXIT.FILE_NOT_FOUND
  }
  const out = {
    schema: 'yxspec.shared-types-validate/v1',
    ok: status === 'pass',
    status,
    violations: payload.violations,
    summary: payload.summary,
  }
  printLine(rt, jsonText(out, args.pretty === true))
  rt.data = out
  return status === 'pass' ? EXIT.SUCCESS : EXIT.INVALID_ARGS
}

/** List matching files directly inside a directory, preserving root display style. */
function globDir(cwd: string, dirPath: string, pattern: string): string[] {
  const absDir = resolvePath(cwd, dirPath)
  if (!pathIsDir(cwd, absDir)) return []
  const matcher = globToRegExp(pattern)
  const out: string[] = []
  for (const name of readDirSorted(absDir)) {
    const abs = join(absDir, name)
    if (!matcher.test(name) || !pathIsFile(cwd, abs)) continue
    out.push(isAbsolute(dirPath) ? posixPath(abs) : posixPath(join(dirPath, name)))
  }
  return sortStrings(out)
}

/** Parse the --modules / --modules-json argument forms. */
function parseModulesArg(cwd: string, args: Args): Array<{ module_id: string; module_name: string }> {
  const values: string[] = []
  if (args.modules) {
    for (const part of args.modules.split(',')) {
      const trimmed = part.trim()
      if (trimmed) values.push(trimmed)
    }
  }
  if (args.modulesJson) {
    const data = JSON.parse(readTextIfExists(cwd, args.modulesJson) ?? '') as JsonRecord
    for (const raw of arr(data.modules)) {
      const item = rec(raw)
      const mid = text(item, 'module_id') || text(item, 'id')
      const name = text(item, 'module_name') || text(item, 'name')
      if (mid) values.push(name ? `${mid}:${name}` : mid)
    }
  }
  const modules: Array<{ module_id: string; module_name: string }> = []
  for (const raw of values) {
    const idx = raw.indexOf(':')
    const midRaw = idx >= 0 ? raw.slice(0, idx) : raw
    const name = idx >= 0 ? raw.slice(idx + 1) : ''
    const mid = normalModId(midRaw)
    if (mid) modules.push({ module_id: mid, module_name: name.trim() })
  }
  const sorted = modules.sort((a, b) => (a.module_id < b.module_id ? -1 : a.module_id > b.module_id ? 1 : 0))
  const seen = new Set<string>()
  const uniq: Array<{ module_id: string; module_name: string }> = []
  for (const item of sorted) {
    if (!seen.has(item.module_id)) {
      uniq.push(item)
      seen.add(item.module_id)
    }
  }
  return uniq
}

/** Build the api-id-plan result payload. */
function apiIdPlanResult(rt: Runtime, args: Args): JsonRecord {
  validateSwIfLayoutPath(args.ifIndex ?? '', 'if_index', isArchIf(rt.variant))
  const warnings: string[] = []
  let rows: ApiRow[] = []
  if (!pathExists(rt.cwd, args.ifIndex ?? '')) {
    warnings.push('if_index_not_found_first_generation')
  } else {
    rows = loadAllApiRows(rt.cwd, args.ifIndex ?? '', null)[0]
  }
  const used = new Set<number>()
  for (const row of rows) if (row.api_num !== null) used.add(row.api_num)
  const maxExisting = used.size > 0 ? Math.max(...used) : 0
  let start = args.start !== undefined ? args.start : maxExisting + 1
  while (used.has(start)) start += 1
  const modules = parseModulesArg(rt.cwd, args)
  const blockSize = args.blockSize ?? 100
  const planned: JsonRecord[] = []
  let cursor = start
  for (const item of modules) {
    planned.push({
      module_id: item.module_id,
      module_name: item.module_name,
      id_range_start: apiId(cursor),
      id_range_end: apiId(cursor + blockSize - 1),
    })
    cursor += blockSize
  }
  return {
    ok: true,
    status: 'pass',
    max_existing_api: maxExisting ? apiId(maxExisting) : null,
    start: apiId(start),
    block_size: blockSize,
    modules: planned,
    warnings,
  }
}

/** Command: api-id-plan. */
function cmdApiIdPlan(rt: Runtime, args: Args): number {
  let payload: JsonRecord
  try {
    payload = apiIdPlanResult(rt, args)
  } catch (error) {
    emitJsonPayload(rt, {
      ok: false, status: 'error',
      errors: [qualityError('load_error', 'api-id-plan', error instanceof Error ? error.message : String(error), 'P0')],
    }, args.pretty === true)
    return EXIT.FILE_NOT_FOUND
  }
  if (args.out) writeJsonFile(rt.cwd, args.out, payload, 2)
  emitJsonPayload(rt, payload, args.pretty === true)
  return EXIT.SUCCESS
}

/** Build the api-id-validate result payload. */
function apiIdValidateResult(rt: Runtime, args: Args): JsonRecord {
  const archIf = isArchIf(rt.variant)
  validateSwIfLayoutPath(args.ifIndex ?? '', 'if_index', archIf)
  validateSwIfLayoutPath(args.ifDir ?? '', 'if_dir', archIf)
  const [indexRows, modRows] = loadAllApiRows(rt.cwd, args.ifIndex ?? '', args.ifDir ?? '')
  const signatures = loadIfModSignatures(rt.cwd, args.ifDir ?? '')
  const errors: JsonRecord[] = []
  const warnings: JsonRecord[] = []
  if (archIf) {
    const byKey = new Map<string, ApiRow[]>()
    for (const row of indexRows) {
      const key = `${row.module_id ?? ''}\u0000${row.api_id}`
      let rowsList = byKey.get(key)
      if (rowsList === undefined) {
        rowsList = []
        byKey.set(key, rowsList)
      }
      rowsList.push(row)
    }
    for (const key of sortStrings([...byKey.keys()])) {
      const rows = byKey.get(key) ?? []
      if (rows.length > 1) {
        const apiIdValue = key.split('\u0000')[1] ?? ''
        errors.push(qualityError(
          'duplicate_api_id', apiIdValue, 'SW-IF INDEX 中 API ID 重复（同模块内）',
          'P0',
          { rows: rows.map(r => ({ source: r.source, line: r.line, module_id: r.module_id, function: r.function })) },
        ))
      }
    }
  } else {
    const byIndexId = new Map<string, ApiRow[]>()
    for (const row of indexRows) {
      const list = byIndexId.get(row.api_id)
      if (list) list.push(row)
      else byIndexId.set(row.api_id, [row])
    }
    for (const apiIdValue of sortStrings([...byIndexId.keys()])) {
      const rows = byIndexId.get(apiIdValue) ?? []
      if (rows.length > 1) {
        errors.push(qualityError(
          'duplicate_api_id', apiIdValue, 'SW-IF INDEX 中 API ID 重复',
          'P0',
          { rows: rows.map(r => ({ source: r.source, line: r.line, module_id: r.module_id, function: r.function })) },
        ))
      }
    }
  }
  const modKeyMap = new Map<string, [string, string, string]>()
  for (const row of modRows) {
    if (!row.module_id) continue
    const key = `${row.module_id}\u0000${row.api_id}\u0000${row.function}`
    modKeyMap.set(key, [row.module_id, row.api_id, row.function])
  }
  const indexKeyMap = new Map<string, [string, string, string]>()
  for (const row of indexRows) {
    if (!row.module_id) continue
    const key = `${row.module_id}\u0000${row.api_id}\u0000${row.function}`
    indexKeyMap.set(key, [row.module_id, row.api_id, row.function])
  }
  for (const key of sortStrings([...modKeyMap.keys()].filter(k => !indexKeyMap.has(k)))) {
    const [moduleId, apiIdValue, fn] = modKeyMap.get(key) ?? ['', '', '']
    warnings.push(qualityError('if_mod_api_missing_from_index', apiIdValue, 'IF-MOD API 未在 INDEX 中找到', 'P1', { module_id: moduleId, function: fn }))
  }
  const modModuleIds = new Set(modRows.map(r => r.module_id))
  for (const key of sortStrings([...indexKeyMap.keys()].filter(k => !modKeyMap.has(k)))) {
    const [moduleId, apiIdValue, fn] = indexKeyMap.get(key) ?? ['', '', '']
    if (moduleId && modModuleIds.has(moduleId)) {
      errors.push(qualityError('index_api_missing_from_if_mod', apiIdValue, 'INDEX API 未在对应 IF-MOD 中找到', 'P0', { module_id: moduleId, function: fn }))
    }
  }
  const planPath = args.swIfPlan || detectSwIfPlanPath(rt.cwd, args.ifIndex)
  const planActions = loadSwIfPlanActions(rt.cwd, planPath)
  const modActionByKey = new Map<string, ApiRow>()
  for (const row of modRows) modActionByKey.set(sigKey(row.module_id, row.function), row)
  for (const row of [...indexRows, ...modRows]) {
    const action = row.interface_action.trim().toLowerCase()
    if (action && !VALID_INTERFACE_ACTIONS.has(action)) {
      errors.push(qualityError(
        'invalid_interface_action', row.api_id || row.source,
        '接口级状态只允许 retain / evolve / new', 'P0',
        {
          module_id: row.module_id ?? null, function: row.function, actual: action,
          allowed: sortStrings(VALID_INTERFACE_ACTIONS), source: row.source, line: row.line,
        },
      ))
    }
  }
  for (const row of indexRows) {
    const key = sigKey(row.module_id, row.function)
    const indexAction = row.interface_action.trim().toLowerCase()
    const modAction = text(modActionByKey.get(key) ?? {}, 'interface_action').trim().toLowerCase()
    const planAction = text(planActions.get(key) ?? {}, 'interface_action').trim().toLowerCase()
    const observed: Record<string, string> = {}
    if (indexAction) observed['SW-IF-INDEX'] = indexAction
    if (modAction) observed.IF_MOD = modAction
    if (planAction) observed['sw-if-plan'] = planAction
    if (new Set(Object.values(observed)).size > 1) {
      errors.push(qualityError(
        'interface_action_mismatch', row.api_id || row.source,
        '同一 API 的接口级状态在 SW-IF-INDEX / IF-MOD / sw-if-plan 中不一致', 'P0',
        {
          module_id: row.module_id ?? null, function: row.function,
          actions: observed, source: row.source, line: row.line,
        },
      ))
    }
  }
  for (const row of modRows) {
    const fn = row.function
    if (/_api(?:_\d+)?$/.test(fn)) {
      errors.push(qualityError('placeholder_api_name', row.api_id, '正式 SW-IF 不允许使用 *_api / *_api_N 占位式函数名', 'P0', {
        module_id: row.module_id ?? null, function: fn, source: row.source, line: row.line,
      }))
    }
    const sigRecord = signatures.get(sigKey(row.module_id, fn)) ?? {}
    const sig = text(sigRecord, 'signature')
    if (/const\s+void\s*\*\s*request/.test(sig)) {
      errors.push(qualityError('generic_request_signature', row.api_id, '正式 SW-IF 不允许使用 const void *request 泛型请求参数', 'P0', {
        module_id: row.module_id ?? null, function: fn, signature: sig,
        source: text(sigRecord, 'source') || row.source, line: row.line,
      }))
    }
  }
  const ranges = loadAllocationRanges(rt.cwd, args.allocationJson)
  if (Object.keys(ranges).length > 0) {
    for (const row of modRows) {
      if (row.api_num === null) continue
      const moduleId = row.module_id ?? ''
      const range = ranges[moduleId]
      if (!range) {
        warnings.push(qualityError('missing_api_allocation', row.api_id, '模块缺少 API 分配范围', 'P1', { module_id: moduleId }))
        continue
      }
      const [lo, hi] = range
      if (!(lo <= row.api_num && row.api_num <= hi)) {
        errors.push(qualityError(
          'api_id_out_of_range', row.api_id, 'API ID 超出 orchestrator 分配范围',
          'P0',
          {
            module_id: moduleId, expected: `${apiId(lo)}~${apiId(hi)}`,
            actual: row.api_id, source: row.source, line: row.line,
          },
        ))
      }
    }
  }
  return {
    ok: errors.length === 0,
    status: qualityStatus(errors),
    index_api_count: indexRows.length,
    if_mod_api_count: modRows.length,
    errors,
    warnings,
  }
}

/** Command: api-id-validate. */
function cmdApiIdValidate(rt: Runtime, args: Args): number {
  let payload: JsonRecord
  try {
    payload = apiIdValidateResult(rt, args)
  } catch (error) {
    emitJsonPayload(rt, {
      ok: false, status: 'error',
      errors: [qualityError('load_error', 'api-id-validate', error instanceof Error ? error.message : String(error), 'P0')],
    }, args.pretty === true)
    return EXIT.FILE_NOT_FOUND
  }
  emitJsonPayload(rt, payload, args.pretty === true)
  return qualityRc(arr(payload.errors))
}

/** Command: layout-check. */
function cmdLayoutCheck(rt: Runtime, args: Args): number {
  const archIf = isArchIf(rt.variant)
  const rootArg = args.root ?? '.'
  const spec = args.spec ?? ''
  const phase = args.phase ?? 'full'
  const archDir = join(rootArg, 'project', 'specs', 'sw-arch')
  const ifDir = join(archDir, 'sw-if')
  const legacyArchDir = join(rootArg, 'project', 'specs', 'SW-ARCH')
  const legacyIfDir = join(legacyArchDir, 'SW-IF')
  const extractedArchDir = join(rootArg, 'project', 'inputs', 'extracted', 'swe-arch')
  const errors: JsonRecord[] = []
  const required: string[] = []
  const requireAny = (code: string, detail: string, ...candidates: string[]): void => {
    let resolved: string | null = null
    for (const candidate of candidates) {
      if (pathExists(rt.cwd, candidate)) {
        resolved = candidate
        break
      }
    }
    const expected = candidates[0] ?? ''
    required.push(normPathText(resolved || expected))
    if (resolved === null) errors.push(layoutError(code, normPathText(expected), detail))
  }
  if (phase === 'post-arch' || phase === 'full') {
    requireAny(
      'missing_sw_arch_file', 'swe-arch 完成后必须存在 SW-ARCH 主文档',
      join(archDir, `sw-arch-${spec}.md`),
      join(archDir, 'mcu', `sw-arch-${spec}-mcu.md`),
      join(archDir, 'mpu', `sw-arch-${spec}-mpu.md`),
      join(legacyArchDir, `SW-ARCH-${spec}.md`),
    )
    requireAny(
      'missing_arch_mapping', 'swe-arch 完成后必须存在冻结的 mod-swr-mapping.json',
      join(extractedArchDir, 'mod-swr-mapping.json'),
      join(extractedArchDir, 'mcu', 'mod-swr-mapping.json'),
      join(extractedArchDir, 'mpu', 'mod-swr-mapping.json'),
    )
    requireAny(
      'missing_arch_framework_preview', 'swe-arch 完成后必须存在架构框架预览',
      join(extractedArchDir, 'sw-arch-framework-preview.md'),
      join(extractedArchDir, 'mcu', 'sw-arch-framework-preview.md'),
      join(extractedArchDir, 'mpu', 'sw-arch-framework-preview.md'),
    )
  }
  if (phase === 'post-if' || phase === 'full') {
    const sharedCandidates = [join(archDir, 'sw-shared-types.md')]
    if (archIf) sharedCandidates.push(join(archDir, 'mpu', 'sw-shared-types.md'), join(archDir, 'mcu', 'sw-shared-types.md'))
    sharedCandidates.push(join(legacyArchDir, 'SW-SHARED-TYPES.md'))
    requireAny('missing_shared_types', 'swe-arch-if 完成后必须存在 sw-shared-types.md', ...sharedCandidates)
    const indexCandidates = [join(ifDir, `sw-if-${spec}-index.md`)]
    if (archIf) {
      indexCandidates.push(
        join(archDir, 'mpu', 'sw-if', `sw-if-${spec}-index.md`),
        join(archDir, 'mcu', 'sw-if', `sw-if-${spec}-index.md`),
      )
    }
    indexCandidates.push(join(legacyIfDir, `SW-IF-${spec}-INDEX.md`))
    requireAny('missing_if_index', 'swe-arch-if 完成后必须存在 SW-IF INDEX', ...indexCandidates)
    if (archIf) {
      const ifDirs = [ifDir, join(archDir, 'mpu', 'sw-if'), join(archDir, 'mcu', 'sw-if')]
      const ifModFiles = ifDirs.flatMap(dir => globDir(rt.cwd, dir, `sw-if-${spec}-if-mod-*.md`))
      const legacyIfModFiles = globDir(rt.cwd, legacyIfDir, `SW-IF-${spec}-IF-MOD*.md`)
      const ifModGlobDir = ifDirs.find(dir => globDir(rt.cwd, dir, `sw-if-${spec}-if-mod-*.md`).length > 0) ?? ifDir
      required.push(normPathText(ifModFiles[0] ?? join(ifModGlobDir, `sw-if-${spec}-if-mod-*.md`)))
      if (ifModFiles.length === 0 && legacyIfModFiles.length === 0 && !args.allowNoIfMod) {
        errors.push(layoutError(
          'missing_if_mod_files', normPathText(join(ifModGlobDir, `sw-if-${spec}-if-mod-*.md`)),
          'swe-arch-if 完成后至少应存在一个 IF-MOD 文档；若无 evolve/new 模块，请传 --allow-no-if-mod 并在任务记录中说明 retain-only',
        ))
      }
    } else {
      const ifModFiles = globDir(rt.cwd, ifDir, `sw-if-${spec}-if-mod-*.md`)
      const legacyIfModFiles = globDir(rt.cwd, legacyIfDir, `SW-IF-${spec}-IF-MOD*.md`)
      required.push(normPathText(ifModFiles[0] ?? join(ifDir, `sw-if-${spec}-if-mod-*.md`)))
      if (ifModFiles.length === 0 && legacyIfModFiles.length === 0 && !args.allowNoIfMod) {
        errors.push(layoutError(
          'missing_if_mod_files', normPathText(join(ifDir, `sw-if-${spec}-if-mod-*.md`)),
          'swe-arch-if 完成后至少应存在一个 IF-MOD 文档；若无 evolve/new 模块，请传 --allow-no-if-mod 并在任务记录中说明 retain-only',
        ))
      }
    }
  }
  const specsDir = join(rootArg, 'project', 'specs')
  const allLegacy = new Set<string>()
  for (const pat of [`SW-IF-${spec}*.md`, `sw-if-${spec}*.md`]) {
    for (const pathValue of globDir(rt.cwd, specsDir, pat)) allLegacy.add(pathValue)
  }
  const legacyTopDir = join(specsDir, 'SW-IF')
  const legacyLowerDir = join(specsDir, 'sw-if')
  for (const pathValue of sortStrings(allLegacy)) {
    errors.push(layoutError('legacy_sw_if_file', normPathText(pathValue), '禁止旧顶层 SW-IF 文件'))
  }
  if (pathIsDir(rt.cwd, legacyTopDir) && globDir(rt.cwd, legacyTopDir, '*.md').length > 0) {
    errors.push(layoutError('legacy_sw_if_dir', normPathText(legacyTopDir), '禁止旧 project/specs/SW-IF 目录继续承载文档'))
  }
  if (pathIsDir(rt.cwd, legacyLowerDir) && globDir(rt.cwd, legacyLowerDir, '*.md').length > 0) {
    errors.push(layoutError('legacy_sw_if_dir', normPathText(legacyLowerDir), '禁止旧 project/specs/sw-if 目录继续承载文档'))
  }
  const payload: JsonRecord = {
    ok: errors.length === 0,
    status: errors.length === 0 ? 'pass' : 'fail',
    phase,
    spec,
    root: normPathText(rootArg),
    required,
    errors,
  }
  emitJsonPayload(rt, payload, args.pretty === true)
  return errors.length === 0 ? EXIT.SUCCESS : EXIT.BASELINE_FROZEN_VIOLATION
}

/**
 * Extract §14 reverse traceability rows.
 * @param archText - SW-ARCH markdown text.
 * @returns SWR id to primary/secondary module and title records.
 */
export function parseSection14Reverse(archText: string): Record<string, JsonRecord> {
  const mStart = regexSearch(/^##\s+14\.\s/m, archText)
  if (mStart === null) return {}
  const tail = archText.slice(mStart.index + mStart[0].length)
  const mEnd = regexSearch(/^##\s+15\.\s/m, tail)
  const end = mStart.index + mStart[0].length + (mEnd === null ? tail.length : mEnd.index)
  const section = archText.slice(mStart.index, end)
  const out: Record<string, JsonRecord> = {}
  for (const line of section.split('\n')) {
    const lineS = line.trim()
    if (!lineS.startsWith('|') || !lineS.includes('SWR-')) continue
    const cells = lineS.split('|').map(cell => cell.trim())
    if (cells.length < 5) continue
    const mId = /(SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4})/.exec(cells[1] ?? '')
    if (!mId) continue
    const swrId = mId[1] ?? ''
    const title = cells[2] ?? ''
    const modulesCell = cells[3] ?? ''
    const implCell = cells[4] ?? ''
    let modPairs = regexFindAll(/(MOD-\d{3})(?:\s+([A-Za-z_][\w]*))?(?=[\s,，]|$)/g, modulesCell)
      .map(m => [group(m, 1), group(m, 2)] as [string, string])
    if (modPairs.length === 0) {
      modPairs = regexFindAll(/MOD-\d{3}/g, modulesCell).map(m => [m[0], ''] as [string, string])
    }
    const primaryMatch = /实现\s*[（(]([^）)]+)[）)]/.exec(implCell)
    const primaryModName = primaryMatch ? group(primaryMatch, 1).trim() : null
    let primaryModId: string | null = null
    if (primaryModName) {
      for (const [mid, mname] of modPairs) {
        if (mname === primaryModName) {
          primaryModId = mid
          break
        }
      }
      if (!primaryModId && modPairs.length > 0) primaryModId = modPairs[0]?.[0] ?? null
    }
    const secondary = modPairs.map(([mid]) => mid).filter(mid => mid !== primaryModId)
    out[swrId] = { primary_mod: primaryModId, secondary_mods: secondary, title }
  }
  return out
}

/**
 * Parse §5.3.3 PP/RECSAVE summary rows.
 * @param archText - SW-ARCH markdown text.
 * @returns PP/RECSAVE addition rows.
 */
export function parsePpRecsaveSummary(archText: string): JsonRecord[] {
  const mStart = regexSearch(/^####\s+5\.3\.3\s/m, archText)
  if (mStart === null) return []
  const tail = archText.slice(mStart.index + mStart[0].length)
  const mEnd = regexSearch(/^####\s+5\.3\.[4-9]\s/m, tail)
  const end = mStart.index + mStart[0].length + (mEnd === null ? tail.length : mEnd.index)
  const section = archText.slice(mStart.index, end)
  const out: JsonRecord[] = []
  for (const line of section.split('\n')) {
    const lineS = line.trim()
    if (!lineS.startsWith('|') || !lineS.includes('MOD-')) continue
    const cells = lineS.split('|').map(cell => cell.trim())
    if (cells.length < 5) continue
    const mMod = /^MOD-(\d{3})\s*[（(]?([^)）]*)[）)]?/.exec(cells[1] ?? '')
    if (!mMod) continue
    const ownerModule = `MOD-${group(mMod, 1)}`
    const ownerName = group(mMod, 2).trim()
    const ppText = cells[2] ?? ''
    const recsaveText = cells[3] ?? ''
    const firstInt = (s: string): number => {
      const match = /(\d+)/.exec(s || '')
      return match ? Number(group(match, 1)) : 0
    }
    let ppCount = firstInt(ppText)
    if (/^\s*(0|无|—|-)\s*$/.test(ppText || '')) ppCount = 0
    let recsaveCount = firstInt(recsaveText)
    if (/^\s*(0|无|—|-)\s*$/.test(recsaveText || '')) recsaveCount = 0
    out.push({
      owner_module: ownerModule, owner_name: ownerName,
      pp_count: ppCount, pp_hint: ppText,
      recsave_count: recsaveCount, recsave_hint: recsaveText,
    })
  }
  return out
}

/**
 * Infer module type from duty/protocol signals.
 * @param mod - module record.
 * @param protoAnchorKeywords - protocol keywords harvested from anchors.
 * @param protocolSignal - structured protocol signal from catalog C5.
 * @returns module type label.
 */
export function inferModuleType(mod: JsonRecord, protoAnchorKeywords: unknown, protocolSignal: boolean): string {
  const duty = text(mod, 'duty')
  if (pyTruthy(protoAnchorKeywords) || protocolSignal) return 'mixed'
  if (duty.includes('PP') && (duty.includes('参数') || duty.includes('RECSAVE'))) return 'pp_user'
  return 'plain_logic'
}

/** Extract per-module protocol signal from catalog quality_decisions.C5. */
function protocolSignalFromCatalog(catalog: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!isRecord(catalog)) return out
  for (const mid of Object.keys(catalog)) {
    const entry = catalog[mid]
    if (!isRecord(entry)) continue
    const c5 = rec(rec(entry.quality_decisions).C5)
    out[mid] = c5.answer === '是'
  }
  return out
}

/** Locate the first line mentioning a module id in the module catalog table. */
function findArchAnchorLine(archText: string, moduleId: string): number {
  const lines = archText.split('\n')
  const startRe = /<!--\s*yxspec:block:module_catalog\s*-->/i
  const endRe = /<!--\s*yxspec:endblock:module_catalog\s*-->/i
  let inBlock = false
  let blockSeen = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (startRe.test(line)) {
      inBlock = true
      blockSeen = true
      continue
    }
    if (endRe.test(line)) {
      inBlock = false
      continue
    }
    if (inBlock && line.includes(moduleId) && line.includes('|')) return i + 1
  }
  if (blockSeen) return 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.includes(moduleId) && line.includes('|')) return i + 1
  }
  return 0
}

/**
 * Guess a MODULE_ID macro name from module name and layer.
 * @param modName - module name.
 * @param layer - APP or FUNC layer.
 * @returns guessed MODULE_ID macro.
 */
export function guessModuleIdMacro(modName: string, layer: string): string {
  const nameUpper = (modName || '').toUpperCase()
  if (layer === 'APP') return `APP_MODULE_ID_${nameUpper}`
  return `FUNC_MODULE_ID_${nameUpper}`
}

/** Harvest protocol command-code keywords from text. */
function harvestProtoKeywords(textValue: string): string[] {
  const keywords: string[] = []
  for (const m of regexFindAll(/\b[A-Z][A-Z0-9_]{1,}(?:\/[A-Z0-9_]+)+\b/g, textValue)) keywords.push(m[0])
  for (const m of regexFindAll(/0x[0-9A-Fa-f]{2,4}/g, textValue)) keywords.push(m[0])
  for (const m of regexFindAll(/([A-Z]{2,}[一-鿿]*(?:协议|报文|[包帧]))/g, textValue)) {
    const kw = group(m, 1).trim()
    if (kw.length >= 2 && kw.length <= 30) keywords.push(kw)
  }
  return keywords
}

/** Extract protocol doc anchors for modules from duty and SWR titles. */
function parseProtocolDocAnchorsInSection6(
  mods: Record<string, JsonRecord>,
  swrTitlesByMod: Record<string, string[]> = {},
): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const mid of Object.keys(mods)) {
    const mod = rec(mods[mid])
    const duty = text(mod, 'duty')
    const keywords = harvestProtoKeywords(duty)
    const titleBlob = (swrTitlesByMod[mid] ?? []).join(' ')
    if (titleBlob) keywords.push(...harvestProtoKeywords(titleBlob))
    if (keywords.length > 0) {
      const seen = new Set<string>()
      const dedup: string[] = []
      for (const k of keywords) {
        if (!seen.has(k)) {
          seen.add(k)
          dedup.push(k)
        }
      }
      out.push({ module_id: mid, module_name: mod.name ?? null, doc_keywords: dedup.slice(0, 15) })
    }
  }
  return out
}

/** Emit list-modules / extract-common JSON with optional out-file behavior. */
function emitJsonResult(rt: Runtime, result: JsonRecord, args: Args): void {
  const output = jsonText(result, args.pretty === true)
  if (args.out) {
    atomicWriteText(rt.cwd, args.out, output)
    if (args.pretty === true) return
  }
  printLine(rt, output)
  rt.data = result
}

/** Derive spec id from an arch filename or override. */
function specIdFromArch(archFile: string, override: string | null | undefined): string {
  if (override) return override
  const match = /sw-arch-(.+)\.md$/i.exec(basename(archFile))
  return match ? group(match, 1) : ''
}

/** Command: list-modules. */
function cmdListModules(rt: Runtime, args: Args): number {
  const archFile = args.archFile ?? ''
  if (!pathExists(rt.cwd, archFile)) {
    printErr(rt, `FATAL: SW-ARCH not found: ${archFile}`)
    return EXIT.FILE_NOT_FOUND
  }
  const archText = readTextIfExists(rt.cwd, archFile) ?? ''
  let mods: Record<string, JsonRecord>
  let deps: Record<string, JsonRecord[]>
  let revDeps: Record<string, JsonRecord[]>
  let assembly: Record<string, JsonRecord>
  let section14: Record<string, JsonRecord>
  try {
    mods = parseModules(archText, isMappingShard(rt.variant))
    const parsedDeps = parseDepsSemantic(archText)
    deps = parsedDeps[0]
    revDeps = parsedDeps[1]
    if (Object.keys(deps).length === 0) {
      const fallback = parseDeps(archText)
      deps = fallback[0]
      revDeps = fallback[1]
    }
    assembly = parseAssemblySequenceFlexible(archText)
    section14 = args.includeSection14Coimpl ? parseSection14Reverse(archText) : {}
  } catch (error) {
    printErr(rt, `FATAL: parse error: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT.FILE_NOT_FOUND
  }
  const moduleAction = args.moduleAction ?? 'new,evolve'
  let targets: Set<string> | null = null
  if (moduleAction && moduleAction.toLowerCase() !== 'all') targets = new Set(moduleAction.split(','))
  const protoAnchors = parseProtocolDocAnchorsInSection6(mods)
  const protoKwMap: Record<string, unknown> = {}
  for (const a of protoAnchors) protoKwMap[text(a, 'module_id')] = a.doc_keywords ?? []
  const mappingData = rec(readJsonFile(rt.cwd, args.mapping))
  const catalogSignalMap = protocolSignalFromCatalog(mappingData.module_catalog)
  const outModules: JsonRecord[] = []
  const specId = specIdFromArch(archFile, args.spec)
  for (const mid of Object.keys(mods)) {
    const mod = rec(mods[mid])
    const action = text(mod, 'baseline_action')
    if (targets && !targets.has(action)) continue
    const layer = text(mod, 'layer')
    const primarySwrs = expandSwrRange(text(mod, 'parent_req'))
    const coimpl: JsonRecord[] = []
    for (const sid of Object.keys(section14)) {
      if (primarySwrs.includes(sid)) continue
      const info = rec(section14[sid])
      if (arr(info.secondary_mods).map(pyStr).includes(mid)) {
        coimpl.push({ id: sid, primary_mod: info.primary_mod ?? null, title: info.title ?? null })
      }
    }
    const upstreamMods = sortStrings(new Set((deps[mid] ?? [])
      .filter(d => pyTruthy(d.callee_id) && pyStr(d.callee_id) in mods)
      .map(d => text(rec(mods[pyStr(d.callee_id)]), 'name'))))
    const downstreamCallers = sortStrings(new Set((revDeps[mid] ?? [])
      .filter(d => pyTruthy(d.caller_id) && pyStr(d.caller_id) in mods)
      .map(d => text(rec(mods[pyStr(d.caller_id)]), 'name'))))
    const archAnchor = `sw-arch-${specId}.md module_catalog:${mid}`
    const anchorLine = findArchAnchorLine(archText, mid)
    const macroLayer = layer === 'APP' ? 'APP' : 'FUNC'
    const macroName = guessModuleIdMacro(text(mod, 'name'), macroLayer)
    const asmKey = layer === 'APP' ? 'app_main' : 'fw_main'
    const asmOrder = arr(obj(assembly, asmKey).order).map(pyStr)
    const modName = text(mod, 'name')
    const assemblyPredecessors = asmOrder.includes(modName) ? asmOrder.slice(0, asmOrder.indexOf(modName)) : []
    outModules.push({
      module_id: mid,
      module_name: modName,
      module_action: action,
      module_type: inferModuleType(mod, protoKwMap[mid], catalogSignalMap[mid] ?? false),
      layer,
      parent_module: mod.parent ?? null,
      arch_anchor: archAnchor,
      arch_anchor_line: anchorLine,
      responsibility_oneliner: text(mod, 'duty'),
      swrs_primary: primarySwrs.map(s => ({ id: s })),
      swrs_coimpl: coimpl,
      upstream_modules_hint: upstreamMods,
      downstream_callers_hint: downstreamCallers,
      assembly_hint: {
        layer,
        reg_macro: layer === 'APP' ? 'MODULE_REGISTER' : 'MODULE_FUNC_REGISTER',
        module_id_macro: macroName,
        predecessors_required: assemblyPredecessors,
      },
    })
  }
  const result = {
    spec_id: specId,
    arch_file: archFile,
    module_count: outModules.length,
    modules: outModules,
  }
  emitJsonResult(rt, result, args)
  if (args.out && args.pretty !== true) {
    printLine(rt, `✓ list-modules: ${outModules.length} modules → ${args.out}`)
  }
  return EXIT.SUCCESS
}

/** Command: extract-common. */
function cmdExtractCommon(rt: Runtime, args: Args): number {
  const archFile = args.archFile ?? ''
  if (!pathExists(rt.cwd, archFile)) {
    printErr(rt, `FATAL: SW-ARCH not found: ${archFile}`)
    return EXIT.FILE_NOT_FOUND
  }
  const archText = readTextIfExists(rt.cwd, archFile) ?? ''
  let mods: Record<string, JsonRecord>
  let assembly: Record<string, JsonRecord>
  let ppSummary: JsonRecord[]
  let protoAnchors: JsonRecord[]
  try {
    mods = parseModules(archText, isMappingShard(rt.variant))
    assembly = parseAssemblySequence(archText)
    ppSummary = parsePpRecsaveSummary(archText)
    protoAnchors = parseProtocolDocAnchorsInSection6(mods)
  } catch (error) {
    printErr(rt, `FATAL: parse error: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT.FILE_NOT_FOUND
  }
  const lineOf = (pattern: RegExp): number => {
    const lines = archText.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (regexMatch(pattern, lines[i] ?? '') !== null) return i + 1
    }
    return 0
  }
  const sectionAnchors: JsonRecord = {
    section_5_1_line: lineOf(/###\s+5\.1\s/),
    section_5_1_3_line: lineOf(/####\s+5\.1\.3\s/),
    section_5_3_line: lineOf(/###\s+5\.3\s/),
    section_5_3_3_line: lineOf(/####\s+5\.3\.3\s/),
    section_6_line: lineOf(/##\s+6\.\s/),
    section_6_1_line: lineOf(/###\s+6\.1\s/),
    section_7_3_line: lineOf(/###\s+7\.3\s/),
    section_9_5_line: lineOf(/###\s+9\.5\s/),
    section_14_line: lineOf(/##\s+14\.\s/),
  }
  const moduleIdAdditions: JsonRecord[] = []
  for (const mid of Object.keys(mods)) {
    const mod = rec(mods[mid])
    const action = text(mod, 'baseline_action')
    if (action !== 'new' && action !== 'evolve') continue
    const layer = text(mod, 'layer')
    const macro = guessModuleIdMacro(text(mod, 'name'), layer === 'APP' ? 'APP' : 'FUNC')
    const targetFile = layer === 'APP' ? 'app_src/app/app_module_id_def.h' : 'app_src/common/module_id_def.h'
    moduleIdAdditions.push({
      module_id: mid, module_name: text(mod, 'name'), layer,
      macro_name_guess: macro, target_file: targetFile, baseline_action: action,
    })
  }
  const ppAdditions = ppSummary.filter(item => Number(item.pp_count ?? 0) > 0)
    .map((item) => { const out: JsonRecord = {}; for (const k of ['owner_module', 'owner_name', 'pp_count', 'pp_hint']) if (k in item) out[k] = item[k]; return out })
  const recsaveAdditions = ppSummary.filter(item => Number(item.recsave_count ?? 0) > 0)
    .map((item) => { const out: JsonRecord = {}; for (const k of ['owner_module', 'owner_name', 'recsave_count', 'recsave_hint']) if (k in item) out[k] = item[k]; return out })
  const result = {
    spec_id: specIdFromArch(archFile, args.spec),
    arch_file: archFile,
    section_anchors: sectionAnchors,
    assembly_sequence: assembly,
    module_id_additions: moduleIdAdditions,
    pp_additions_summary: ppAdditions,
    recsave_additions_summary: recsaveAdditions,
    baseline_extensions_candidates: [],
    protocol_doc_anchors: protoAnchors,
  }
  emitJsonResult(rt, result, args)
  if (args.out && args.pretty !== true) {
    printLine(rt, `✓ extract-common: ${moduleIdAdditions.length} module_id_additions, ${ppAdditions.length} pp, ${recsaveAdditions.length} recsave, ${protoAnchors.length} protocol_anchors → ${args.out}`)
  }
  return EXIT.SUCCESS
}

const INTERNAL_CAP_CONST_RE = new RegExp(
  '\\b(?:LINK_TYPE|PROTOCOL_TYPE|PROTO_TYPE|TRANSPORT_TYPE|CHANNEL_TYPE|'
  + 'CLIENT_TYPE|SERVICE_TYPE|SESSION_TYPE)_([A-Z][A-Z0-9]{2,})\\b',
  'g',
)
const INTERNAL_CAP_FAMILY_RE = /\b[A-Za-z][A-Za-z0-9]*_(?:link|proto|protocol|client|transport)_([a-z][a-z0-9]{2,})_[A-Za-z0-9_]*\s*\(/g
const INTERNAL_CAP_VERB_RE = new RegExp(
  '\\b([a-z][a-z0-9]{2,})_(?:connect|disconnect|publish|subscribe|pack|unpack|'
  + 'encode|decode|login|logout|send|recv|receive)\\s*\\(',
  'g',
)
const GENERIC_NAME_PREFIX_STOPWORDS = new Set(['ia', 'app', 'srv', 'mod', 'core', 'comm', 'link', 'proto', 'protocol'])
const MODULE_ID_DEFINE_RE = /^\s*#\s*define\s+((?:APP_MODULE_ID|FUNC_MODULE_ID)_[A-Z][A-Z0-9_]*)(?:\s+([^\s/]+))?/gm
const MODULE_CREATE_RE = /\bMODULE_CREATE\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*((?:APP_MODULE_ID|FUNC_MODULE_ID)_[A-Z][A-Z0-9_]*)/gm
const MODULE_DECLARE_RE = /\bMODULE_DECLARE\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/gm
const REGISTER_MODULE_RE = /\b(REG_([A-Z0-9_]+)_MODULE)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/gm
const MODULE_MACRO_PREFIX_RE = /^(?:APP_MODULE_ID|FUNC_MODULE_ID)_/

/** Identity-scan facts collected from source trees. */
interface IdentityFacts {
  macros_by_full: Record<string, JsonRecord>
  macros_by_name: Record<string, JsonRecord[]>
  creates_by_symbol: Record<string, JsonRecord[]>
  declares_by_symbol: Record<string, JsonRecord[]>
  registrations_by_symbol: Record<string, JsonRecord[]>
}

/** Compute a path relative to a root, falling back to POSIX display text. */
function safeRelPath(cwd: string, pathValue: string, rootArg: string): string {
  try {
    return posixPath(relative(resolvePath(cwd, rootArg), resolvePath(cwd, pathValue)))
  } catch (_error) {
    return posixPath(pathValue)
  }
}

/** Normalize a macro name into an identity lookup key. */
function identityKey(value: unknown): string {
  let out = strv(value).replace(MODULE_MACRO_PREFIX_RE, '')
  out = out.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return out.toLowerCase()
}

/** Build an identity evidence record. */
function identityEvidence(pathValue: string, line: number, extra: JsonRecord = {}): JsonRecord {
  return { file: pathValue, line, ...extra }
}

/** Replace every non-newline character with a space. */
function blankPreserveNewlines(value: string): string {
  let out = ''
  for (const ch of value) out += ch === '\n' ? '\n' : ' '
  return out
}

/** Strip `#if 0` disabled blocks while preserving newlines. */
function stripIfZeroBlocks(value: string): string {
  interface IfFrame {
    if0: boolean
    disabled: boolean
    parent_disabled: boolean
    branch_taken: boolean
  }
  const stack: IfFrame[] = []
  const out: string[] = []
  const lines: string[] = []
  const lineRe = /[^\n]*\n|[^\n]+$/g
  for (const m of regexFindAll(lineRe, value)) lines.push(m[0])
  for (const line of lines) {
    const stripped = line.replace(/^\s+/, '')
    const startsIfZero = /^#\s*if\s+0\b/.exec(stripped)
    const startsIf = /^#\s*if\b/.exec(stripped)
    const startsElse = /^#\s*else\b/.exec(stripped)
    const startsElif = /^#\s*elif\s+([0-9]+)\b/.exec(stripped)
    const endsIf = /^#\s*endif\b/.exec(stripped)
    const disabled = stack.some(frame => frame.disabled)
    if (startsIfZero) {
      stack.push({ if0: true, disabled: true, parent_disabled: disabled, branch_taken: false })
      out.push(blankPreserveNewlines(line))
      continue
    }
    if (startsIf) {
      stack.push({ if0: false, disabled, parent_disabled: disabled, branch_taken: false })
      out.push(blankPreserveNewlines(line))
      continue
    }
    if (startsElse || startsElif) {
      if (stack.length > 0) {
        const frame = stack[stack.length - 1]
        if (frame && frame.if0) {
          if (startsElse) {
            frame.disabled = frame.parent_disabled || frame.branch_taken
            frame.branch_taken = true
          } else {
            const truthy = startsElif ? Number(startsElif[1] ?? '0') !== 0 : false
            frame.disabled = frame.parent_disabled || frame.branch_taken || !truthy
            if (truthy) frame.branch_taken = true
          }
        } else if (frame) {
          frame.disabled = true
        }
      }
      out.push(blankPreserveNewlines(line))
      continue
    }
    if (endsIf) {
      if (stack.length > 0) stack.pop()
      out.push(blankPreserveNewlines(line))
      continue
    }
    if (disabled) {
      out.push(blankPreserveNewlines(line))
      continue
    }
    out.push(line)
  }
  return out.join('')
}

/** Clean C source (comments and #if 0 blocks) for identity scanning. */
function cleanSourceForIdentityScan(textValue: string): string {
  return stripIfZeroBlocks(stripCComments(textValue))
}

/** Determine the macro kind from its prefix. */
function moduleMacroKind(macro: unknown): string | null {
  if (strv(macro).startsWith('APP_MODULE_ID_')) return 'APP'
  if (strv(macro).startsWith('FUNC_MODULE_ID_')) return 'FUNC'
  return null
}

/** Preferred identity macro kind for a logical layer. */
function preferredIdentityKind(layer: string): string | null {
  if (layer === 'APP') return 'APP'
  if (['SRV', 'HAL_DRV', 'BSP'].includes(layer)) return 'FUNC'
  return null
}

/** Scan source trees for module identity evidence. */
function scanSourceModuleIdentity(cwd: string, sourceRoot: string, rootArg: string): IdentityFacts {
  const facts: IdentityFacts = {
    macros_by_full: {},
    macros_by_name: {},
    creates_by_symbol: {},
    declares_by_symbol: {},
    registrations_by_symbol: {},
  }
  const sourceRootAbs = resolvePath(cwd, sourceRoot)
  if (!pathIsDir(cwd, sourceRootAbs)) return facts
  for (const pathAbs of rglobEntries(sourceRootAbs)) {
    if (!pathIsFile(cwd, pathAbs)) continue
    const lower = pathAbs.toLowerCase()
    if (!lower.endsWith('.c') && !lower.endsWith('.h')) continue
    if (basename(pathAbs) === 'base_module.h') continue
    const rel = safeRelPath(cwd, pathAbs, rootArg)
    let textValue: string
    try {
      textValue = readFileSync(pathAbs, 'utf8')
    } catch (_error) {
      continue
    }
    const clean = cleanSourceForIdentityScan(textValue.replace(/\r\n?/g, '\n'))
    for (const m of regexFindAll(MODULE_ID_DEFINE_RE, clean)) {
      const macro = group(m, 1)
      const value = group(m, 2)
      const evidence = identityEvidence(rel, lineAt(clean, m.index), {
        name: macro, value: value || '', kind: moduleMacroKind(macro),
      })
      if (!(macro in facts.macros_by_full)) facts.macros_by_full[macro] = evidence
      const macroKey = identityKey(macro)
      const macroList = facts.macros_by_name[macroKey] ?? (facts.macros_by_name[macroKey] = [])
      macroList.push(evidence)
    }
    for (const m of regexFindAll(MODULE_CREATE_RE, clean)) {
      const symbol = group(m, 1)
      const macro = group(m, 2)
      const creates = facts.creates_by_symbol[symbol] ?? (facts.creates_by_symbol[symbol] = [])
      creates.push(identityEvidence(
        rel, lineAt(clean, m.index), {
          symbol, module_id_macro: macro, kind: moduleMacroKind(macro),
          dir: posixPath(dirname(rel) || '.'),
        },
      ))
    }
    for (const m of regexFindAll(MODULE_DECLARE_RE, clean)) {
      const symbol = group(m, 1)
      const declares = facts.declares_by_symbol[symbol] ?? (facts.declares_by_symbol[symbol] = [])
      declares.push(identityEvidence(rel, lineAt(clean, m.index), { symbol }))
    }
    for (const m of regexFindAll(REGISTER_MODULE_RE, clean)) {
      const macro = group(m, 1)
      const kind = group(m, 2)
      const symbol = group(m, 3)
      const registrations = facts.registrations_by_symbol[symbol] ?? (facts.registrations_by_symbol[symbol] = [])
      registrations.push(identityEvidence(
        rel, lineAt(clean, m.index), {
          symbol, macro, kind,
          layer: kind === 'APP' ? 'APP' : (kind === 'FUNC' ? 'FUNC' : kind),
        },
      ))
    }
  }
  return facts
}

/** Select the preferred-kind evidence item, requiring uniqueness when no kind matches. */
function preferByKind(items: readonly JsonRecord[], preferredKind: string | null): JsonRecord | null {
  if (items.length === 0) return null
  if (preferredKind) {
    for (const item of items) if (item.kind === preferredKind) return item
  }
  return items.length === 1 ? items[0] ?? null : null
}

/** Determine code identity and evidence for a module. */
function identityForModule(name: string, layer: string, facts: IdentityFacts): [string, JsonRecord] {
  const key = identityKey(name)
  const preferredKind = preferredIdentityKind(layer)
  const create = preferByKind(facts.creates_by_symbol[name] ?? [], preferredKind)
  const declare = preferByKind(facts.declares_by_symbol[name] ?? [], preferredKind)
  const registration = preferByKind(facts.registrations_by_symbol[name] ?? [], preferredKind)
  let macro = preferByKind(facts.macros_by_name[key] ?? [], preferredKind)
  if (create && !macro) macro = facts.macros_by_full[text(create, 'module_id_macro')] ?? null
  const fullEvidence: JsonRecord = {
    module_id_macro: macro, create_module: create, declare_module: declare, registration,
  }
  if (registration && create && registration.symbol === create.symbol) return ['existing_mod', fullEvidence]
  if ((create || declare) && !registration) return ['internal_component', fullEvidence]
  if (macro && !create && !declare && !registration) return ['reserved_macro_only', fullEvidence]
  return ['none', {}]
}

/** Whether child is strictly under parent path. */
function pathIsUnder(child: string, parent: string): boolean {
  const childP = posixPath(child).replace(/^\/+|\/+$/g, '')
  const parentP = posixPath(parent).replace(/^\/+|\/+$/g, '')
  return childP !== parentP && childP.startsWith(`${parentP.replace(/\/+$/, '')}/`)
}

/** Count `.c` and `.h` files under a relative directory. */
function countSourceFiles(cwd: string, rootArg: string, relDir: string): number {
  const dirAbs = resolvePath(cwd, join(rootArg, relDir))
  if (!pathIsDir(cwd, dirAbs)) return 0
  return rglobFiles(cwd, dirAbs, '*.c').length + rglobFiles(cwd, dirAbs, '*.h').length
}

/** Apply MODULE_CREATE-derived directories to the inventory. */
function applyCreateModulePaths(
  cwd: string,
  inventory: JsonRecord,
  baselineModules: JsonRecord,
  identityFacts: IdentityFacts,
  rootArg: string,
): void {
  const matched: Record<string, string> = {}
  for (const mid of Object.keys(baselineModules)) {
    const modInfo = rec(baselineModules[mid])
    const name = text(modInfo, 'name')
    const layer = text(modInfo, 'layer')
    const create = preferByKind(identityFacts.creates_by_symbol[name] ?? [], preferredIdentityKind(layer))
    if (!create || !pyTruthy(create.dir)) continue
    const relDir = posixPath(text(create, 'dir'))
    matched[mid] = relDir
    inventory[mid] = {
      type: 'independent',
      dir: relDir,
      files: countSourceFiles(cwd, rootArg, relDir),
      submodules: {},
    }
  }
  for (const mid of Object.keys(matched)) {
    const relDir = matched[mid] ?? ''
    let parentMid: string | null = null
    let parentDir: string | null = null
    for (const candMid of Object.keys(matched)) {
      if (candMid === mid) continue
      const candDir = matched[candMid] ?? ''
      if (pathIsUnder(relDir, candDir)) {
        if (parentDir === null || candDir.length > parentDir.length) {
          parentMid = candMid
          parentDir = candDir
        }
      }
    }
    if (parentMid) {
      const info = rec(inventory[mid])
      info.type = 'submodule'
      info.parent_module = parentMid
      delete info.submodules
      const parentInfo = rec(inventory[parentMid])
      const submodules = rec(parentInfo.submodules)
      parentInfo.submodules = submodules
      submodules[mid] = { dir: relDir, files: info.files }
    }
  }
}

/** Normalize a parent reference to a MOD-NNN id when possible. */
function normalParentRef(value: unknown): string {
  if (!pyTruthy(value)) return ''
  const match = /MOD-\d{3}/.exec(pyStr(value))
  return match ? match[0] : pyStr(value).trim()
}

/** Whether an existing baseline module already covers a capability name. */
function existingModuleHasCapability(baselineModules: JsonRecord, capability: string): boolean {
  const cap = capability.toLowerCase()
  for (const mod of Object.values(baselineModules)) {
    if (!['APP', 'SRV'].includes(text(rec(mod), 'layer'))) continue
    const name = text(rec(mod), 'name').toLowerCase()
    const parts = new Set(name.split('_'))
    if (name === cap || parts.has(cap)) return true
  }
  return false
}

/** Infer a naming-family prefix for new child modules under a parent. */
function candidatePrefixForParent(
  parentMid: string,
  parentName: string,
  baselineModules: JsonRecord,
  inventory: JsonRecord,
): string {
  const prefixes: string[] = []
  for (const mid of Object.keys(baselineModules)) {
    if (mid === parentMid) continue
    const mod = rec(baselineModules[mid])
    const name = text(mod, 'name')
    const parent = normalParentRef(mod.parent)
    const invParent = normalParentRef(rec(inventory[mid]).parent_module)
    if (![parentMid, parentName].includes(parent) && invParent !== parentMid) continue
    if (!name.includes('_')) continue
    const idx = name.indexOf('_')
    const prefix = name.slice(0, idx).toLowerCase()
    const suffix = name.slice(idx + 1).toLowerCase()
    if (!['protocol', 'proto', 'codec', 'client', 'transport'].includes(suffix)) continue
    if (prefix && !GENERIC_NAME_PREFIX_STOPWORDS.has(prefix)) prefixes.push(prefix)
  }
  if (prefixes.length > 0) {
    const counts = new Map<string, number>()
    for (const p of prefixes) counts.set(p, (counts.get(p) ?? 0) + 1)
    return sortStrings(new Set(prefixes)).sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0))[0] ?? prefixes[0] ?? ''
  }
  return (parentName || 'mod').toLowerCase()
}

/** Extract internal interface capability names from combined source text. */
function extractInternalCapabilities(textValue: string): Record<string, string[]> {
  const constHits = new Set(regexFindAll(INTERNAL_CAP_CONST_RE, textValue).map(m => group(m, 1).toLowerCase()))
  const familyHits = new Set(regexFindAll(INTERNAL_CAP_FAMILY_RE, textValue).map(m => group(m, 1).toLowerCase()))
  const verbHits = new Set(regexFindAll(INTERNAL_CAP_VERB_RE, textValue).map(m => group(m, 1).toLowerCase()))
  const out: Record<string, string[]> = {}
  for (const cap of sortStrings(new Set([...constHits, ...familyHits, ...verbHits]))) {
    const evidence: string[] = []
    if (constHits.has(cap)) {
      const matches = regexFindAll(INTERNAL_CAP_CONST_RE, textValue)
        .filter(m => group(m, 1).toLowerCase() === cap).map(m => m[0])
      evidence.push(...sortStrings(new Set(matches)))
    }
    if (familyHits.has(cap)) {
      const matches = regexFindAll(INTERNAL_CAP_FAMILY_RE, textValue)
        .filter(m => group(m, 1).toLowerCase() === cap).map(m => m[0].split('(')[0] ?? '')
      evidence.push(...sortStrings(new Set(matches)))
    }
    if (verbHits.has(cap)) {
      const matches = regexFindAll(INTERNAL_CAP_VERB_RE, textValue)
        .filter(m => group(m, 1).toLowerCase() === cap).map(m => m[0].split('(')[0] ?? '')
      evidence.push(...sortStrings(new Set(matches)))
    }
    if (constHits.has(cap) && (familyHits.has(cap) || verbHits.has(cap))) out[cap] = evidence.slice(0, 8)
  }
  return out
}

/** Add candidate new submodules for capabilities found in parent source dirs. */
function addInternalSplitCandidates(
  cwd: string,
  inventory: JsonRecord,
  baselineModules: JsonRecord,
  rootArg: string,
): void {
  const rootAbs = resolvePath(cwd, rootArg)
  const snapshot = Object.keys(inventory).map(key => [key, rec(inventory[key])] as const)
  for (const [parentMid, parentInfo] of snapshot) {
    if (!MODULE_ID_RE.test(parentMid)) continue
    if (!['independent', 'common_srv'].includes(text(parentInfo, 'type'))) continue
    const parentDir = text(parentInfo, 'dir')
    if (!parentDir) continue
    const parentAbs = resolvePath(cwd, join(rootArg, parentDir))
    if (!pathIsDir(cwd, parentAbs)) continue
    const parentMod = rec(baselineModules[parentMid])
    const parentName = text(parentMod, 'name') || basename(parentDir)
    const prefix = candidatePrefixForParent(parentMid, parentName, baselineModules, inventory)
    const stemGroups: Record<string, string[]> = {}
    for (const name of readDirSorted(parentAbs)) {
      const abs = join(parentAbs, name)
      if (!pathIsFile(cwd, abs)) continue
      if (!name.endsWith('.c') && !name.endsWith('.h')) continue
      const stem = name.replace(/\.[^.]+$/, '')
      if (stem === parentName || name.endsWith('_if.h')) continue
      const stemList = stemGroups[stem] ?? (stemGroups[stem] = [])
      stemList.push(abs)
    }
    for (const stem of Object.keys(stemGroups)) {
      const paths = (stemGroups[stem] ?? []).sort()
      let combined = ''
      for (const pathAbs of paths) {
        combined += '\n' + (readTextIfExists(cwd, pathAbs) ?? '')
      }
      if (/\b(?:MODULE_CREATE|REG_[A-Z0-9_]*_MODULE)\s*\(/.test(combined)) continue
      for (const [capability, evidence] of Object.entries(extractInternalCapabilities(combined))) {
        if (existingModuleHasCapability(baselineModules, capability)) continue
        const candidateName = `${prefix}_${capability}`
        const key = `CANDIDATE:${candidateName}`
        if (key in inventory) continue
        const relPaths = paths.map(pathAbs => posixPath(relative(rootAbs, pathAbs)))
        inventory[key] = {
          type: 'candidate_new_module',
          name: candidateName,
          layer: text(parentMod, 'layer') || 'APP',
          module_action: 'new',
          new_type: 'split_from_parent',
          parent_module: parentMid,
          parent_name: parentName,
          capability,
          duty: `${capability} 能力子模块（split_from_parent from ${parentName}，复用 ${relPaths.slice(0, 2).map(p => p.split('/').pop() ?? '').join(', ')}）`,
          reuse_source: relPaths,
          evidence,
        }
      }
    }
  }
}

/** Extract referenced MOD ids outside module tables. */
function extractReferencedModIds(archText: string, moduleTableRanges: Array<[number, number]>): string[] {
  const refs = new Set<string>()
  const lines = pySplitLines(archText)
  let activeRefLevel: number | null = null
  let excludedLevel: number | null = null
  const lineInRanges = (lineNo: number): boolean => moduleTableRanges.some(([start, end]) => start <= lineNo && lineNo < end)
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo] ?? ''
    const heading = isHeading(line)
    if (heading) {
      const [level, title] = heading
      if (excludedLevel !== null && level <= excludedLevel) excludedLevel = null
      if (activeRefLevel !== null && level <= activeRefLevel) activeRefLevel = null
      if (hasAnyTerm(title, REFERENCE_EXCLUDED_HEADING_TERMS)) {
        excludedLevel = level
        activeRefLevel = null
      } else if (excludedLevel === null && hasAnyTerm(title, REFERENCE_HEADING_TERMS)) {
        activeRefLevel = level
      }
    }
    if (activeRefLevel !== null && excludedLevel === null && !lineInRanges(lineNo)) {
      for (const id of extractModIdsWithRanges(line)) refs.add(id)
    }
  }
  for (const table of iterMarkdownTables(archText)) {
    if (lineInRanges(table.start_line)) continue
    const semanticText = `${table.heading} ${table.header.join(' ')}`
    if (hasAnyTerm(semanticText, REFERENCE_HEADING_TERMS) && !hasAnyTerm(semanticText, REFERENCE_EXCLUDED_HEADING_TERMS)) {
      for (const row of table.rows) {
        for (const id of extractModIdsWithRanges(row.join(' | '))) refs.add(id)
      }
    }
  }
  return sortModIds(refs)
}

/** Command: parse-baseline-modules. */
function cmdParseBaselineModules(rt: Runtime, args: Args): number {
  const baselineDoc = args.baselineDoc ?? ''
  if (!pathExists(rt.cwd, baselineDoc)) {
    return emitTask(rt, { ok: false, error: 'baseline_doc_not_found', path: baselineDoc }, args.json === true || args.pretty === true, 3)
  }
  const textValue = readTextIfExists(rt.cwd, baselineDoc) ?? ''
  const [mods, moduleTableRanges] = parseBaselineModulesSemantic(textValue, isMappingShard(rt.variant))
  if (Object.keys(mods).length === 0) {
    return emitTask(rt, {
      ok: false, error: 'no_modules_found',
      hint: '未找到任何语义模块表行（表头含 MOD-ID / 模块ID / Module ID）',
    }, args.json === true || args.pretty === true, 2)
  }
  const referencedModIds = extractReferencedModIds(textValue, moduleTableRanges)
  const reservedModIds = sortModIds([...Object.keys(mods), ...referencedModIds])
  const missingFromModuleTable = sortModIds(referencedModIds.filter(mid => !(mid in mods)))
  if (!isLegacyCoding(rt.variant)) {
    const srcRoot = args.sourceRoot || 'project/source/app_src'
    if (pathExists(rt.cwd, srcRoot)) {
      for (const mid of Object.keys(mods)) {
        const mod = rec(mods[mid])
        mod.module_id_macro = probeBaselineModuleIdMacro(rt.cwd, srcRoot, {
          module_name: mod.name ?? null, module_id: mid, layer: mod.layer ?? null,
        }, null)
      }
    }
  }
  const result: JsonRecord = {
    ok: missingFromModuleTable.length === 0,
    source: baselineDoc,
    extracted_at: now(),
    total_modules: Object.keys(mods).length,
    modules: mods,
    referenced_mod_ids: referencedModIds,
    reserved_mod_ids: reservedModIds,
    missing_from_module_table: missingFromModuleTable,
  }
  if (missingFromModuleTable.length > 0) result.error = 'referenced_mod_ids_missing_from_module_table'
  if (args.out) {
    atomicWriteText(rt.cwd, args.out, jsonText(result, args.pretty === true))
  }
  return emitTask(rt, result, args.json === true || args.pretty === true, missingFromModuleTable.length > 0 ? 1 : 0)
}

/** Whether an unknown value is an array of strings. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/**
 * First directory argument from an array-or-string parameter.
 * @param value - raw parameter value.
 * @returns first non-empty directory, or null.
 */
function firstPathArg(value: unknown): string | null {
  if (isStringArray(value)) return value[0] || null
  if (typeof value === 'string' && value) return value
  return null
}

/** List directory arguments from an array-or-string parameter. */
function pathArgList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  if (typeof value === 'string' && value) return [value]
  return []
}

/** Command: code-inventory. */
function cmdCodeInventory(rt: Runtime, args: Args): number {
  const canonical = !isLegacyCoding(rt.variant) && !isArchIf(rt.variant)
  const featuresDirs = canonical ? pathArgList(args.featuresDir) : [firstPathArg(args.featuresDir)].filter((v): v is string => v !== null)
  const commonDirs = canonical ? pathArgList(args.commonDir) : [firstPathArg(args.commonDir)].filter((v): v is string => v !== null)
  const sdkDirs = canonical ? pathArgList(args.sdkDir) : []
  const featuresDir = featuresDirs[0] ?? null
  const commonDir = commonDirs[0] ?? null
  const rootArg = args.root || '.'
  let sourceRoot: string | null = null
  for (const candidate of [featuresDir, commonDir]) {
    if (candidate && pathIsDir(rt.cwd, candidate) && ['features', 'common'].includes(basename(candidate))) {
      sourceRoot = dirname(resolvePath(rt.cwd, candidate))
      break
    }
  }
  let baselineModules: JsonRecord = {}
  if (args.baselineModulesJson) {
    const raw: unknown = JSON.parse(readTextIfExists(rt.cwd, args.baselineModulesJson) ?? '')
    if (isRecord(raw) && 'modules' in raw) baselineModules = rec(raw.modules)
    else baselineModules = rec(raw)
  }
  const nameToMid: Record<string, string> = {}
  for (const mid of Object.keys(baselineModules)) {
    const name = text(rec(baselineModules[mid]), 'name')
    if (name) nameToMid[name] = mid
  }
  let identityFacts: IdentityFacts | null = sourceRoot && pathIsDir(rt.cwd, sourceRoot)
    ? scanSourceModuleIdentity(rt.cwd, sourceRoot, rootArg) : null
  const dirMap: Record<string, JsonRecord> = {}
  const srcExts = new Set(['.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cxx'])
  const srcFileCount = (absDir: string): number => {
    if (canonical) {
      return rglobEntries(absDir).filter((entry) => {
        if (!pathIsFile(rt.cwd, entry)) return false
        const lower = basename(entry).toLowerCase()
        const dot = lower.lastIndexOf('.')
        return dot >= 0 && srcExts.has(lower.slice(dot))
      }).length
    }
    return rglobFiles(rt.cwd, absDir, '*.c').length + rglobFiles(rt.cwd, absDir, '*.h').length
  }
  const scanDir = (base: string | null): void => {
    if (!base || !pathIsDir(rt.cwd, base)) return
    const baseAbs = resolvePath(rt.cwd, base)
    for (const name of readDirSorted(baseAbs)) {
      const entryAbs = join(baseAbs, name)
      if (name.startsWith('.') || !pathIsDir(rt.cwd, entryAbs)) continue
      const rel = safeRelPath(rt.cwd, entryAbs, rootArg)
      dirMap[name] = { path: rel, files: srcFileCount(entryAbs), parent: null }
      for (const subName of readDirSorted(entryAbs)) {
        const subAbs = join(entryAbs, subName)
        if (subName.startsWith('.') || !pathIsDir(rt.cwd, subAbs)) continue
        dirMap[subName] = {
          path: safeRelPath(rt.cwd, subAbs, rootArg),
          files: srcFileCount(subAbs),
          parent: name,
        }
      }
    }
  }
  for (const dir of [...featuresDirs, ...commonDirs]) scanDir(dir)
  const sdkIndex: Record<string, string> = {}
  if (canonical) {
    for (const sd of sdkDirs) {
      if (!pathIsDir(rt.cwd, sd)) continue
      const sdAbs = resolvePath(rt.cwd, sd)
      for (const pathAbs of rglobEntries(sdAbs)) {
        let key: string | null = null
        if (pathIsFile(rt.cwd, pathAbs) && ['.h', '.hpp'].includes(pathAbs.slice(pathAbs.lastIndexOf('.')).toLowerCase())) {
          key = basename(pathAbs).replace(/\.[^.]+$/, '').toLowerCase()
        } else if (pathIsDir(rt.cwd, pathAbs)) {
          key = basename(pathAbs).toLowerCase()
        }
        if (key === null) continue
        if (!(key in sdkIndex)) sdkIndex[key] = safeRelPath(rt.cwd, pathAbs, rootArg)
      }
    }
    for (const spec of pathArgList(args.sdkModule)) {
      const eq = spec.indexOf('=')
      if (eq < 0) continue
      const mname = spec.slice(0, eq)
      const mpath = spec.slice(eq + 1)
      if (mname && mpath) sdkIndex[mname.trim().toLowerCase()] = mpath.trim()
    }
  }
  const inventory: Record<string, JsonRecord> = {}
  if (identityFacts) applyCreateModulePaths(rt.cwd, inventory, baselineModules, identityFacts, rootArg)
  for (const mid of Object.keys(baselineModules)) {
    if (mid in inventory) continue
    const modInfo = rec(baselineModules[mid])
    const name = text(modInfo, 'name')
    const layer = text(modInfo, 'layer')
    const dirEntry = dirMap[name]
    if (dirEntry !== undefined) {
      const pname = dirEntry.parent
      if (pyTruthy(pname)) {
        inventory[mid] = { type: 'submodule', dir: dirEntry.path, files: dirEntry.files, parent_module: null, parent_dir: pname }
      } else {
        inventory[mid] = { type: 'independent', dir: dirEntry.path, files: dirEntry.files, submodules: {} }
      }
      continue
    }
    if (canonical && name.includes('-')) {
      const idx = name.lastIndexOf('-')
      const parentPart = name.slice(0, idx)
      const child = name.slice(idx + 1)
      const entry = dirMap[child]
      if (entry && entry.parent === (parentPart.split('-').pop() ?? '')) {
        inventory[mid] = { type: 'submodule', dir: entry.path, files: entry.files, parent_module: null, parent_dir: entry.parent }
        continue
      }
    }
    if (canonical) {
      const sdkHit = sdkIndex[name.toLowerCase()]
      if (sdkHit) {
        inventory[mid] = { type: 'sdk_drv', dir: sdkHit, files: 0, sdk_lib: true }
        continue
      }
    }
    if (layer === 'HAL_DRV' || layer === 'BSP') inventory[mid] = { type: 'sdk_drv', dir: null, files: 0 }
    else inventory[mid] = { type: 'none', dir: null, files: 0 }
  }
  const matchedDirs = new Set<string>()
  for (const info of Object.values(inventory)) {
    const dir = text(rec(info), 'dir')
    if (dir) matchedDirs.add(posixPath(dir))
  }
  for (const dname of Object.keys(dirMap)) {
    const dentry = rec(dirMap[dname])
    const dpath = posixPath(text(dentry, 'path'))
    if (matchedDirs.has(dpath) || dname in nameToMid) continue
    if (pyTruthy(dentry.parent)) continue
    inventory[`UNMATCHED:${dname}`] = { type: 'unmatched_feature', dir: dentry.path, files: dentry.files }
  }
  for (const mid of Object.keys(inventory)) {
    const info = rec(inventory[mid])
    if (pyTruthy(info.parent_dir) && !pyTruthy(info.parent_module)) {
      const pdir = pyStr(info.parent_dir)
      for (const pmid of Object.keys(inventory)) {
        const pinfo = rec(inventory[pmid])
        if (pyTruthy(pinfo.dir) && basename(pyStr(pinfo.dir)) === pdir) {
          info.parent_module = pmid
          const submodules = rec(pinfo.submodules)
          pinfo.submodules = submodules
          submodules[mid] = { dir: info.dir, files: info.files }
          break
        }
      }
    }
  }
  for (const info of Object.values(inventory)) delete rec(info).parent_dir
  if (sourceRoot && pathIsDir(rt.cwd, sourceRoot)) {
    identityFacts = scanSourceModuleIdentity(rt.cwd, sourceRoot, rootArg)
    for (const mid of Object.keys(baselineModules)) {
      const modInfo = rec(baselineModules[mid])
      const info = inventory[mid] ?? (inventory[mid] = { type: 'none', dir: null, files: 0 })
      const [codeIdentity, evidence] = identityForModule(text(modInfo, 'name'), text(modInfo, 'layer'), identityFacts)
      info.code_identity = codeIdentity
      info.identity_evidence = evidence
    }
  }
  addInternalSplitCandidates(rt.cwd, inventory, baselineModules, rootArg)
  if (args.out) {
    atomicWriteText(rt.cwd, args.out, JSON.stringify(inventory, null, 2))
    printLine(rt, `code-inventory: ${Object.keys(inventory).length} entries -> ${args.out}`)
  } else if (args.pretty === true) {
    printLine(rt, JSON.stringify(inventory, null, 2))
  } else {
    printLine(rt, JSON.stringify(inventory))
  }
  rt.data = inventory
  return EXIT.SUCCESS
}

const NEGATION_CONTEXT_RE = /(?:无|没有|不存在|不含|未发现|零|no|none)\s*(?:TBD|TODO|待补充|待确认|占位符|未完成|placeholder)/i

/**
 * Parse SWR titles and functional domains from SW-SRS.
 * @param srsText - SW-SRS markdown text.
 * @returns SWR id to title/domain records.
 */
export function parseSrsDomains(srsText: string): Record<string, JsonRecord> {
  const swrs: Record<string, JsonRecord> = {}
  let currentDomain: string | null = null
  for (const line of srsText.split('\n')) {
    const dm = regexMatch(SRS_DOMAIN_RE, line)
    if (dm) {
      const label = group(dm, 1).trim()
      const fc = regexSearch(FC_ID_RE, label)
      currentDomain = fc ? group(fc, 1) : label
      continue
    }
    const sm = regexMatch(SRS_HEADING_RE, line)
    if (sm) {
      const swrId = group(sm, 1)
      const title = group(sm, 2).trim()
      swrs[swrId] = { title, domain: currentDomain || 'unknown' }
    }
  }
  return swrs
}

/** Command: coverage-gap (deprecated). */
function cmdCoverageGap(rt: Runtime, args: Args): number {
  printLine(rt, '⚠️  WARNING: coverage-gap 命令已废弃（2026-06-03）')
  printLine(rt, '   原因：纯 ID 匹配无法处理语义，产生的统计数据不可靠')
  printLine(rt, '   替代：直接使用 LLM 语义映射 SWR → 模块')
  printLine(rt, '   详见：project/analysis/coverage-gap-fundamental-redesign.md')
  printLine(rt, '')
  printLine(rt, '   继续执行（仅供调试）...')
  printLine(rt, '')
  const srsPath = args.srs ?? ''
  const baselineArchPath = args.baselineArch ?? ''
  const outPath = args.out ?? ''
  if (!pathExists(rt.cwd, srsPath)) {
    printErr(rt, `FATAL: SW-SRS not found: ${srsPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  if (!pathExists(rt.cwd, baselineArchPath)) {
    printErr(rt, `FATAL: baseline SW-ARCH not found: ${baselineArchPath}`)
    return EXIT.FILE_NOT_FOUND
  }
  const srsText = readTextIfExists(rt.cwd, srsPath) ?? ''
  const baselineText = readTextIfExists(rt.cwd, baselineArchPath) ?? ''
  const srsSwrs = parseSrsDomains(srsText)
  const allSwrIds = new Set(Object.keys(srsSwrs))
  const mStart = regexSearch(/^##\s+6\.\s/m, baselineText)
  const mEnd = regexSearch(/^##\s+7\.\s/m, baselineText)
  if (mStart === null || mEnd === null) {
    printErr(rt, 'FATAL: baseline SW-ARCH §6/§7 边界缺失')
    return EXIT.FILE_NOT_FOUND
  }
  const section = baselineText.slice(mStart.index, mEnd.index)
  const baselineModRe = new RegExp(
    `^\\|\\s*(?:SW-ARCH-${SPEC_TOK}-)?(MOD-\\d{3})\\s*\\|\\s*([A-Za-z_][\\w]*)\\s*\\|\\s*([a-z_]+)\\s*\\|\\s*([^\\|]+?)\\s*\\|\\s*([^\\|]*?)\\s*\\|`,
    'm',
  )
  const section6xBaseline = /^###\s+6\.([1-4])\s+(.+?)层/m
  const layerMap: Record<string, string> = {}
  let currentLayer: string | null = null
  for (const line of section.split('\n')) {
    const sm = regexMatch(section6xBaseline, line)
    if (sm) {
      const layerLabel = group(sm, 2).trim()
      if (layerLabel.includes('APP')) currentLayer = 'APP'
      else if (layerLabel.includes('SRV')) currentLayer = 'SRV'
      else if (layerLabel.includes('HAL') || layerLabel.includes('DRV')) currentLayer = 'HAL_DRV'
      else if (layerLabel.includes('BSP')) currentLayer = 'BSP'
    }
    const bm = regexMatch(baselineModRe, line)
    if (bm && currentLayer) layerMap[group(bm, 2).trim()] = currentLayer
  }
  const baselineMods: Record<string, JsonRecord> = {}
  for (const m of regexFindAll(baselineModRe, section)) {
    const mid = group(m, 1).trim()
    const name = group(m, 2).trim()
    const layer = layerMap[name] || modLayer(mid)
    baselineMods[mid] = {
      id: mid, name, baseline_status: group(m, 3).trim(),
      duty: group(m, 4).trim(), parent_req: group(m, 5).trim(), layer,
    }
  }
  const results: JsonRecord[] = []
  const coveredOverall = new Set<string>()
  for (const mid of Object.keys(baselineMods).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))) {
    const mod = rec(baselineMods[mid])
    const reqText = text(mod, 'parent_req')
    const baselineReqs = reqText.trim() ? new Set(expandSwrRange(reqText)) : new Set<string>()
    const covered = new Set([...baselineReqs].filter(id => allSwrIds.has(id)))
    const dropped = new Set([...baselineReqs].filter(id => !allSwrIds.has(id)))
    const coveragePct = baselineReqs.size > 0 ? pyRound((covered.size / baselineReqs.size) * 100, 1) : null
    for (const id of covered) coveredOverall.add(id)
    let suggested: string
    if (coveragePct === null) suggested = 'retain'
    else if (coveragePct >= 80 && dropped.size <= 2) suggested = 'retain'
    else if (coveragePct >= 40) suggested = 'evolve'
    else if (baselineReqs.size > 0) suggested = 'review'
    else suggested = 'retain'
    results.push({
      module_id: mid,
      module_name: text(mod, 'name'),
      layer: text(mod, 'layer'),
      baseline_status: text(mod, 'baseline_status'),
      duty: text(mod, 'duty'),
      baseline_parent_req_count: baselineReqs.size,
      covered_count: covered.size,
      dropped_count: dropped.size,
      coverage_pct: coveragePct,
      suggested_action: suggested,
      dropped_swrs: sortStrings(dropped).slice(0, 20),
      covered_swrs: sortStrings(covered).slice(0, 50),
    })
  }
  const uncovered = sortStrings([...allSwrIds].filter(id => !coveredOverall.has(id)))
  const byDomain: Record<string, JsonRecord[]> = {}
  for (const swrId of uncovered) {
    const info = rec(srsSwrs[swrId])
    const domain = text(info, 'domain')
    const domainList = byDomain[domain] ?? (byDomain[domain] = [])
    domainList.push({ id: swrId, title: text(info, 'title') })
  }
  const newCandidates: JsonRecord[] = []
  for (const domain of Object.keys(byDomain).sort((a, b) => (byDomain[b]?.length ?? 0) - (byDomain[a]?.length ?? 0))) {
    const swrs = byDomain[domain] ?? []
    if (swrs.length >= 3) {
      newCandidates.push({
        domain,
        swr_count: swrs.length,
        swrs: swrs.map(s => text(s, 'id')),
        titles: swrs.slice(0, 10).map(s => text(s, 'title').slice(0, 80)),
      })
    }
  }
  const payload: JsonRecord = {
    _meta: {
      schema: 'yxspec.swe-arch.coverage-gap/v1',
      source_srs: srsPath,
      source_baseline_arch: baselineArchPath,
      generated_at: now(),
    },
    summary: {
      total_swr: allSwrIds.size,
      covered_by_baseline: coveredOverall.size,
      uncovered: uncovered.length,
      baseline_modules_total: Object.keys(baselineMods).length,
      baseline_modules_with_parent_reqs: results.filter(m => Number(m.baseline_parent_req_count) > 0).length,
      suggested_retain: results.filter(m => m.suggested_action === 'retain').length,
      suggested_evolve: results.filter(m => m.suggested_action === 'evolve').length,
      suggested_review: results.filter(m => m.suggested_action === 'review').length,
    },
    baseline_modules: results,
    uncovered_swrs_by_domain: byDomain,
    new_module_candidates: newCandidates,
  }
  atomicWriteText(rt.cwd, outPath, JSON.stringify(payload, null, 2))
  const s = rec(payload.summary)
  printLine(rt, `✓ coverage-gap generated: ${outPath}`)
  printLine(rt, `  total_swr=${pyStr(s.total_swr)}  covered=${pyStr(s.covered_by_baseline)}  uncovered=${pyStr(s.uncovered)}`)
  printLine(rt, `  baseline modules: ${pyStr(s.baseline_modules_total)}  (with parent_reqs: ${pyStr(s.baseline_modules_with_parent_reqs)})`)
  printLine(rt, `  suggested: retain=${pyStr(s.suggested_retain)}  evolve=${pyStr(s.suggested_evolve)}  review=${pyStr(s.suggested_review)}`)
  printLine(rt, `  new_module_candidates: ${newCandidates.length}`)
  for (const nc of newCandidates) printLine(rt, `    ${pyStr(nc.domain)}: ${pyStr(nc.swr_count)} SWRs`)
  rt.data = payload
  return EXIT.SUCCESS
}

const VALID_MODULE_ACTIONS = new Set(['retain', 'new', 'evolve', 'reuse', 'deprecated', 'remove'])

/** Mark a gate result as failed with a message. */
function failGate(result: JsonRecord, message: string): void {
  result.pass = false
  result.msg = message
}

/** Count placeholder markers, excluding negation contexts. */
function countPlaceholders(textValue: string, legacyCoding: boolean): [number, string[]] {
  const placeholderRe = legacyCoding
    ? /\b(TBD|TODO|待补充|待确认)\b/gi
    : /\b(TBD|TODO|待补充|待确认|AI_FILL)\b/gi
  const aiCommentRe = /<!--\s*(AI:|待填)/g
  const matches: string[] = []
  const lines = textValue.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (NEGATION_CONTEXT_RE.test(line)) continue
    for (const m of regexFindAll(placeholderRe, line)) matches.push(`L${i + 1}: ${group(m, 1)}`)
    if (!legacyCoding) {
      for (const m of regexFindAll(aiCommentRe, line)) matches.push(`L${i + 1}: <!--${group(m, 1)}`)
    }
  }
  return [matches.length, matches]
}

/** Whether an arch document contains a semantic block/table. */
function hasSemanticTable(archText: string, blockName: string, tableName?: string): boolean {
  const block = extractSemanticBlock(archText, blockName)
  if (!block) return false
  if (!tableName) return true
  return pyTruthy(extractTableAfterMarker(block, tableName))
}

/** Resolve the SW-SRS glob with the dual-probe bare-name fallback. */
function resolveSrsGlob(rt: Runtime, pattern: string | undefined): [string[], string[]] {
  const files = pattern ? globPaths(rt.cwd, pattern) : []
  const probed = pattern ? [pattern] : []
  if (files.length > 0) return [files, probed]
  let specId = ''
  try {
    const cfg = JSON.parse(readTextIfExists(rt.cwd, 'project/config/yxspec.json') ?? '{}') as JsonRecord
    specId = text(cfg, 'spec_id').trim()
  } catch (_error) {
    specId = ''
  }
  if (specId) {
    const bare = `project/specs/sw-srs/${specId}.md`
    probed.push(bare)
    if (pathIsFile(rt.cwd, bare)) return [[bare], probed]
  }
  return [[], probed]
}

/** Command: gate-check. */
function cmdGateCheck(rt: Runtime, args: Args): number {
  const legacy = isLegacyCoding(rt.variant)
  const results: JsonRecord = {}
  let rc = 0
  let contract: unknown = null
  let contractSource = 'none'
  try {
    contract = readJsonFile(rt.cwd, args.archIfContract)
    if (pyTruthy(contract)) contractSource = 'contract'
  } catch (error) {
    contractSource = `invalid:${error instanceof Error ? error.message : String(error)}`
  }
  void contractSource
  let swSrsFiles: string[] = []
  let srsProbed: string[] = [args.swSrs ?? '']
  let reviewFiles: string[] = []
  if (!legacy) {
    try {
      const resolvedSrs = resolveSrsGlob(rt, args.swSrs)
      swSrsFiles = resolvedSrs[0]
      srsProbed = resolvedSrs[1]
      reviewFiles = globPaths(rt.cwd, args.sweReview ?? '')
    } catch (_error) {
      swSrsFiles = []
      srsProbed = [args.swSrs ?? '']
      reviewFiles = []
    }
  } else {
    try {
      swSrsFiles = args.swSrs ? globPaths(rt.cwd, args.swSrs) : []
      reviewFiles = args.sweReview ? globPaths(rt.cwd, args.sweReview) : []
    } catch (_error) {
      swSrsFiles = []
      reviewFiles = []
    }
  }
  const g1: JsonRecord = {
    pass: swSrsFiles.length > 0 && reviewFiles.length > 0,
    srs_count: swSrsFiles.length,
    review_count: reviewFiles.length,
    msg: `SW-SRS: ${swSrsFiles.length}, REVIEW: ${reviewFiles.length}`,
  }
  if (!legacy && swSrsFiles.length === 0) {
    g1.srs_probed = srsProbed
    g1.errors = [`SW-SRS 探测路径均无命中: ${srsProbed.join(', ')}（glob 与 SI-19 裸名 specs/sw-srs/{spec_id}.md 均未找到；检查 project/config/yxspec.json spec_id）`]
  }
  if (pyTruthy(contract)) g1.contract = 'present'
  if (!g1.pass) rc = 1
  results.G1 = g1
  const r2: JsonRecord = { pass: true, errors: [], module_count: 0 }
  try {
    const archPath = args.swArch ?? ''
    if (pathExists(rt.cwd, archPath)) {
      const [mods, modSource] = parseModulesSemantic(readTextIfExists(rt.cwd, archPath) ?? '', contract, isMappingShard(rt.variant))
      const seen = new Set<string>()
      for (const mid of Object.keys(mods)) {
        if (seen.has(mid)) (arr(r2.errors) as string[]).push(`模块ID重复: ${mid}`)
        seen.add(mid)
        const action = text(rec(mods[mid]), 'baseline_action')
        if (!VALID_MODULE_ACTIONS.has(action)) {
          (arr(r2.errors) as string[]).push(`${mid} module_action 非法: ${action}`)
        }
      }
      if (Object.keys(mods).length === 0) (arr(r2.errors) as string[]).push('未解析到模块清单：缺少 contract 或语义模块表')
      r2.module_count = Object.keys(mods).length
      r2.module_source = modSource
      r2.pass = (arr(r2.errors) as string[]).length === 0
      r2.msg = `共 ${Object.keys(mods).length} 个模块, ${(arr(r2.errors) as string[]).length} 个错误`
    } else {
      failGate(r2, `SW-ARCH 文件不存在: ${archPath}`)
    }
  } catch (error) {
    failGate(r2, error instanceof Error ? error.message : String(error))
  }
  results.G2 = r2
  if (!r2.pass) rc = 1
  if (args.ifDir) {
    if (pathIsDir(rt.cwd, args.ifDir)) {
      for (const ifModPath of globDir(rt.cwd, args.ifDir, 'sw-if-*-if-mod-*.md')) {
        try {
          const head = (readTextIfExists(rt.cwd, ifModPath) ?? '').slice(0, 2000)
          if (!head.includes('generated_by') && !head.includes('generated_by:')) {
            const warnings = arr(r2.warnings)
            r2.warnings = warnings
            warnings.push(`IG8: ${basename(ifModPath)} 缺少 generated_by 溯源标记`)
          }
        } catch (_error) {
          // Unreadable IF-MOD files are skipped for IG8 warnings.
          void _error
        }
      }
    }
  }
  const r3: JsonRecord = { pass: true, errors: [], api_count: 0 }
  try {
    if (pathExists(rt.cwd, args.ifIndex ?? '')) {
      const textValue = readTextIfExists(rt.cwd, args.ifIndex ?? '') ?? ''
      const apiIds = regexFindAll(IF_INDEX_ROW_RE, textValue).map(m => Number(group(m, 1)))
      if (apiIds.length > 0) {
        const uniqueDupes = [...new Set(apiIds.filter(id => apiIds.filter(x => x === id).length > 1))].sort((a, b) => a - b)
        if (uniqueDupes.length > 0) (arr(r3.errors) as string[]).push(`API ID 重复: ${pyRepr(uniqueDupes)}`)
        const srt = [...apiIds].sort((a, b) => a - b)
        const gaps: string[] = []
        for (let i = 0; i < srt.length - 1; i += 1) {
          const a = srt[i] ?? 0
          const b = srt[i + 1] ?? 0
          if (b - a > 1) gaps.push(`${a}→${b} (间隔 ${b - a})`)
        }
        Object.assign(r3, {
          pass: uniqueDupes.length === 0,
          api_count: apiIds.length,
          min: srt[0] ?? null,
          max: srt[srt.length - 1] ?? null,
          gaps,
          msg: `共 ${apiIds.length} 个 API, ${gaps.length} 个间隔`,
        })
      } else {
        r3.msg = '无 API ID'
      }
    } else {
      failGate(r3, `IF-INDEX 文件不存在: ${args.ifIndex ?? ''}`)
    }
  } catch (error) {
    failGate(r3, error instanceof Error ? error.message : String(error))
  }
  results.G3 = r3
  if (!r3.pass) rc = 1
  const r4: JsonRecord = { pass: true, errors: [], placeholder_count: 0 }
  try {
    if (!legacy) {
      for (const target of ['swArch', 'ifIndex'] as const) {
        const pathValue = args[target] ?? ''
        if (!pathExists(rt.cwd, pathValue)) {
          if (target === 'swArch') failGate(r4, `SW-ARCH 文件不存在: ${args.swArch ?? ''}`)
          continue
        }
        const textValue = readTextIfExists(rt.cwd, pathValue) ?? ''
        const [n, detail] = countPlaceholders(textValue, false)
        r4.placeholder_count = Number(r4.placeholder_count) + n
        if (n > 0) {
          (arr(r4.errors) as string[]).push(`${basename(pathValue)}: 发现 ${n} 个占位符: ${detail.slice(0, 5).join('; ')}${detail.length > 5 ? '...' : ''}`)
        }
      }
      r4.pass = pyTruthy(r4.pass) && Number(r4.placeholder_count) === 0
      r4.msg = Number(r4.placeholder_count) > 0 ? `${pyStr(r4.placeholder_count)} 个占位符残留` : '无占位符残留'
    } else {
      const swArch = args.swArch ?? ''
      if (pathExists(rt.cwd, swArch)) {
        const textValue = readTextIfExists(rt.cwd, swArch) ?? ''
        const [n, detail] = countPlaceholders(textValue, true)
        r4.placeholder_count = n
        if (n > 0) {
          (arr(r4.errors) as string[]).push(`发现 ${n} 个占位符: ${detail.slice(0, 5).join('; ')}${detail.length > 5 ? '...' : ''}`)
        }
        r4.pass = n === 0
        r4.msg = n > 0 ? `${n} 个占位符残留` : '无占位符残留'
      } else {
        failGate(r4, `SW-ARCH 文件不存在: ${swArch}`)
      }
    }
  } catch (error) {
    failGate(r4, error instanceof Error ? error.message : String(error))
  }
  results.G4 = r4
  if (!r4.pass) rc = 1
  const r5: JsonRecord = { pass: true, errors: [], warnings: [], framework_preview: 'missing' }
  try {
    const archPath = args.swArch ?? ''
    if (pathExists(rt.cwd, archPath)) {
      const textValue = readTextIfExists(rt.cwd, archPath) ?? ''
      const fwp = args.frameworkPreview ?? ''
      r5.framework_preview = pathExists(rt.cwd, fwp) ? 'present' : 'missing'
      const previewText = pathExists(rt.cwd, fwp) ? (readTextIfExists(rt.cwd, fwp) ?? '') : ''
      if (!pathExists(rt.cwd, fwp)) (arr(r5.errors) as string[]).push('framework-preview 文件不存在')
      if (!contractConfirmed(contract, previewText)) (arr(r5.errors) as string[]).push('架构预览/contract 未确认冻结')
      if (pyTruthy(contract) && isRecord(contract)) {
        r5.contract_source = 'contract'
        const mods = contractModules(contract)
        if (Object.keys(mods).length > 0 && args.mapping) {
          let swrsByMod: Record<string, string[]> = {}
          try {
            swrsByMod = primarySwrsByModule(rec(readJsonFile(rt.cwd, args.mapping)))
          } catch (_error) {
            swrsByMod = {}
          }
          for (const mid of Object.keys(mods)) {
            const mod = rec(mods[mid])
            if (['', '无', '-', '—'].includes(text(mod, 'parent_req').trim())) {
              const swrs = swrsByMod[mid] ?? []
              if (swrs.length > 0) mod.parent_req = swrs.join(', ')
            }
          }
        }
        if (Object.keys(mods).length === 0) (arr(r5.errors) as string[]).push('contract 缺少 module_catalog/modules')
        const evolveNewMissing = Object.keys(mods).filter((mid) => {
          const mod = rec(mods[mid])
          return ['evolve', 'new'].includes(text(mod, 'baseline_action'))
            && ['', '无', '-', '—'].includes(text(mod, 'parent_req').trim())
        })
        if (evolveNewMissing.length > 0) {
          (arr(r5.errors) as string[]).push(`evolve/new 模块缺少 primary SWR: ${evolveNewMissing.join(', ')}`)
        }
        const rawCmc = contract.cross_module_contract
        if (!isRecord(rawCmc) || Object.keys(rawCmc).length === 0) {
          (arr(r5.errors) as string[]).push('contract 缺少 cross_module_contract')
        }
        if (isRecord(rawCmc)) {
          if (!pyTruthy(rawCmc.message_bus)) {
            (arr(r5.warnings) as string[]).push('contract.cross_module_contract.message_bus 为空：SW-ARCH 缺 yxspec:table:message_bus 语义表（见 UF-20260604-003），跨模块消息公共定义无法识别')
          }
          if (!pyTruthy(rawCmc.dsc)) {
            (arr(r5.warnings) as string[]).push('contract.cross_module_contract.dsc 为空：SW-ARCH 缺 yxspec:table:dsc 语义表或提取失败')
          }
        }
      } else {
        const hasModBlock = hasSemanticTable(textValue, 'module_catalog')
        const hasContractBlock = hasSemanticTable(textValue, 'cross_module_contract')
        if (!hasSemanticTable(textValue, 'cross_module_contract', 'message_bus')) {
          (arr(r5.warnings) as string[]).push('SW-ARCH 缺 yxspec:table:message_bus 语义表（见 UF-20260604-003）：跨模块消息公共定义无法被下游识别')
        }
        if (!hasSemanticTable(textValue, 'cross_module_contract', 'dsc')) {
          (arr(r5.warnings) as string[]).push('SW-ARCH 缺 yxspec:table:dsc 语义表：跨模块共享数据块无法被下游识别')
        }
        const [fallbackMods, fallbackModSource] = parseModulesSemantic(textValue, undefined, isMappingShard(rt.variant))
        const [, , fallbackDepSource] = parseDepsSemantic(textValue)
        const hasModTable = Object.keys(fallbackMods).length > 0
        const fallbackDeps = parseDepsSemantic(textValue)[0]
        const hasDepTable = Object.keys(fallbackDeps).length > 0
        r5.contract_source = (hasModBlock || hasContractBlock) ? 'semantic_block' : ((hasModTable || hasDepTable) ? 'table_headers' : 'none')
        r5.module_source = fallbackModSource
        r5.dep_source = fallbackDepSource
        if (!(hasModBlock || hasModTable) && !/features|业务归属|APP层模块/i.test(textValue)) {
          (arr(r5.errors) as string[]).push('缺少 module_catalog 语义块或 L1 业务归属信息')
        }
        if (!(hasContractBlock || hasDepTable) && !/接口契约|跨模块契约|Cross[- ]Module Contract/i.test(textValue)) {
          (arr(r5.errors) as string[]).push('缺少 cross_module_contract 语义块或 L2 契约信息')
        }
      }
      r5.pass = (arr(r5.errors) as string[]).length === 0
      r5.msg = `IA 合规: ${(arr(r5.errors) as string[]).length} 缺失`
    } else {
      failGate(r5, `SW-ARCH 文件不存在: ${archPath}`)
    }
  } catch (error) {
    failGate(r5, error instanceof Error ? error.message : String(error))
  }
  results.G5 = r5
  if (!r5.pass) rc = 1
  if (args.includeSharedTypes === true) {
    const r6: JsonRecord = { pass: true, errors: [] }
    try {
      const [status, payload] = validateSharedTypesThreeZones(
        rt.cwd, args.swSharedTypes ?? '', args.swSharedTypesClassify ?? '', isArchIf(rt.variant),
      )
      if (status === 'error') {
        r6.pass = false
        const r6Errors = arr(r6.errors) as string[]
        r6Errors.push(pyStr(payload.error))
        r6.msg = pyStr(payload.error)
      } else {
        const violations = arr(payload.violations)
        if (violations.length > 0) {
          r6.pass = false
          for (const v of violations) {
            const vr = rec(v)
            const r6Errors = arr(r6.errors) as string[]
            r6Errors.push(`${pyStr(vr.type)}: ${arr(vr.types).map(pyStr).join(', ')}`)
          }
        }
        const summary = rec(payload.summary)
        r6.msg = `md_types=${pyStr(summary.md_types)}, classify_types=${pyStr(summary.classify_types)}, violations=${pyStr(summary.violations_count)}`
      }
    } catch (error) {
      failGate(r6, error instanceof Error ? error.message : String(error))
    }
    results.G6 = r6
    if (!r6.pass) rc = 1
  }
  printLine(rt, jsonText(results, args.pretty === true))
  rt.data = results
  return rc
}

const DEFAULT_TASK_FILE = 'project/tasks/task_sw_arch.md'

const TASK_HEADER_TEMPLATE = `# {stage_title} — 阶段任务

**阶段**：{stage_desc}
**编排命令**：\`/{command}\`
**创建时间**：{created_at}

---

## 会话日志（每次命令调用各占一行；按时间倒序，最新在上）

| session_id | started_at | finished_at | duration | code_baseline | module_scope | result | notes |
|------------|------------|-------------|----------|---------------|--------------|--------|-------|

---

## 规划节点（每个 batch 一行，记录批次规划耗时）

| session_id | batch_id | modules | slot_count | model_mix | planned_at | confirmed_at | plan_duration | notes |
|------------|----------|---------|-----------|-----------|------------|--------------|---------------|-------|

---

## 任务表

<!-- TASK_ROWS_START -->
| id | name | type | module | action | verify | done | started_at | finished_at | duration | model | notes |
|----|------|------|--------|--------|--------|------|------------|-------------|----------|-------|-------|
<!-- TASK_ROWS_END -->

---

## 规划 vs 实际（每个 session 关闭时追加一行）

| session_id | planned_modules | done_modules | skipped_modules | failed_modules | total_duration | notes |
|------------|-----------------|--------------|-----------------|----------------|----------------|-------|
`

/** Substitute task template placeholders. */
function formatTaskHeader(stageTitle: string, stageDesc: string, command: string, createdAt: string): string {
  return TASK_HEADER_TEMPLATE
    .replace('{stage_title}', stageTitle)
    .replace('{stage_desc}', stageDesc)
    .replace('{command}', command)
    .replace('{created_at}', createdAt)
}

/** Command: task session-open. */
function cmdTaskSessionOpen(rt: Runtime, args: Args): number {
  const p = args.file || DEFAULT_TASK_FILE
  const startedAt = now()
  const sessionId = args.sessionId || sessionIdFrom(startedAt)
  if (!pathExists(rt.cwd, p)) {
    const defaultCommand = isLegacyCoding(rt.variant) ? 'yxspec:swe-arch' : 'swe-arch'
    atomicWriteText(rt.cwd, p, formatTaskHeader(
      args.title || 'SW-ARCH 阶段任务',
      args.stage || 'SWE.2/SWE.3 软件架构 + 接口规范',
      args.orchestrationCommand || defaultCommand,
      startedAt,
    ))
  }
  let textValue = readTextIfExists(rt.cwd, p) ?? ''
  const staleClosed: JsonRecord[] = []
  if (!isLegacyCoding(rt.variant)) {
    const staleRe = /^(\| )(S\d{8}-\d{6} \| )([0-9\- :]+?)( \| )— \| — \|([^|]*)\|([^|]*)\| running \|([^|]*)\|/gm
    for (const m of regexFindAll(staleRe, textValue)) {
      if (group(m, 2).trim() === sessionId) continue
      const sStarted = group(m, 3)
      const dur = duration(sStarted, startedAt)
      const newRow = `${group(m, 1)}${group(m, 2)}${sStarted}${group(m, 4)}${startedAt} | ${dur} |`
        + `${group(m, 5)}|${group(m, 6)}| interrupted |`
        + `${group(m, 7)} [auto-closed by session-open ${sessionId}: stale running 残留自动收口] |`
      textValue = textValue.slice(0, m.index) + newRow + textValue.slice(m.index + m[0].length)
      staleClosed.push({
        session_id: group(m, 2).trim().replace(/[ |]+$/, ''),
        closed_as: 'interrupted',
        duration: dur,
      })
    }
  }
  const row = `| ${sessionId} | ${startedAt} | — | — | ${args.codeBaseline || 'filesystem'} | ${args.moduleScope || 'all'} | running | session 启动；待 Gate Check |\n`
  const headerRe = /(\| session_id .*?\n\|[-\| ]+\|\n)/s
  const headerMatch = headerRe.exec(textValue)
  if (headerMatch === null) {
    return emitTask(rt, { ok: false, error: 'session_row_insert_failed' }, args.json === true, 3)
  }
  const newText = textValue.slice(0, headerMatch.index) + headerMatch[0] + row + textValue.slice(headerMatch.index + headerMatch[0].length)
  atomicWriteText(rt.cwd, p, newText)
  const payload: JsonRecord = { ok: true, session_id: sessionId, started_at: startedAt, file: p }
  if (staleClosed.length > 0) payload.stale_sessions_auto_closed = staleClosed
  return emitTask(rt, payload, args.json === true)
}

/** Command: task session-close. */
function cmdTaskSessionClose(rt: Runtime, args: Args): number {
  const p = args.file || DEFAULT_TASK_FILE
  if (!pathExists(rt.cwd, p)) {
    return emitTask(rt, { ok: false, error: 'task_file_not_found' }, args.json === true, 3)
  }
  const finishedAt = now()
  const textValue = readTextIfExists(rt.cwd, p) ?? ''
  const sid = escapeRe(args.sessionId ?? '')
  const rowRe = new RegExp(`^(\\| ${sid} \\| )([0-9\\- :]+?)( \\| )— \\| — \\|([^|]*)\\|([^|]*)\\| running \\|([^|]*)\\|`, 'm')
  const m = rowRe.exec(textValue)
  if (m === null) {
    return emitTask(rt, { ok: false, error: 'session_row_not_found' }, args.json === true, 2)
  }
  const startedAt = group(m, 2)
  const dur = duration(startedAt, finishedAt)
  const newRow = `${group(m, 1)}${startedAt}${group(m, 3)}${finishedAt} | ${dur} |`
    + `${group(m, 4)}|${group(m, 5)}| ${args.result ?? ''} |${group(m, 6)}|`
  let newText = textValue.slice(0, m.index) + newRow + textValue.slice(m.index + m[0].length)
  const summary = `| ${args.sessionId ?? ''} | ${args.planned || '—'} | ${args.done || '—'} | ${args.skipped || '—'} | ${args.failed || '—'} | ${dur} | ${args.notes || ''} |\n`
  const summaryRe = /(## 规划 vs 实际.*?\|[-\| ]+\|\n)/s
  const summaryMatch = summaryRe.exec(newText)
  if (summaryMatch !== null) {
    newText = newText.slice(0, summaryMatch.index) + summaryMatch[0] + summary + newText.slice(summaryMatch.index + summaryMatch[0].length)
  }
  atomicWriteText(rt.cwd, p, newText)
  return emitTask(rt, {
    ok: true, session_id: args.sessionId ?? '', finished_at: finishedAt,
    duration: dur, result: args.result ?? '',
  }, args.json === true)
}

/** Command: task row-add. */
function cmdTaskRowAdd(rt: Runtime, args: Args): number {
  const p = args.file || DEFAULT_TASK_FILE
  if (!pathExists(rt.cwd, p)) {
    return emitTask(rt, { ok: false, error: 'task_file_not_found' }, args.json === true, 3)
  }
  const textValue = readTextIfExists(rt.cwd, p) ?? ''
  const startedAt = args.startedAt || '—'
  const row = `| ${args.id ?? ''} | ${args.name ?? ''} | ${args.type ?? ''} | ${args.module || '—'} | `
    + `${args.action || ''} | ${args.verify || ''} | false | ${startedAt} | `
    + `— | — | ${args.model || '—'} | ${args.notes || ''} |\n`
  const markerRe = /(<!-- TASK_ROWS_START -->\n)(.*?)(<!-- TASK_ROWS_END -->)/s
  const m = markerRe.exec(textValue)
  if (m === null) {
    return emitTask(rt, { ok: false, error: 'task_rows_markers_not_found' }, args.json === true, 2)
  }
  const end1 = m.index + group(m, 1).length
  const start3 = end1 + group(m, 2).length
  const newText = textValue.slice(0, end1) + group(m, 2) + row + textValue.slice(start3)
  atomicWriteText(rt.cwd, p, newText)
  return emitTask(rt, { ok: true, id: args.id ?? '' }, args.json === true)
}

/** Command: task row-update. */
function cmdTaskRowUpdate(rt: Runtime, args: Args): number {
  const p = args.file || DEFAULT_TASK_FILE
  if (!pathExists(rt.cwd, p)) {
    return emitTask(rt, { ok: false, error: 'task_file_not_found' }, args.json === true, 3)
  }
  const textValue = readTextIfExists(rt.cwd, p) ?? ''
  const rid = escapeRe(args.id ?? '')
  const rowRe = new RegExp(`^\\| ${rid} \\|.*?\\|\\n`, 'm')
  const m = rowRe.exec(textValue)
  if (m === null) {
    return emitTask(rt, { ok: false, error: `task_row_not_found: ${args.id ?? ''}` }, args.json === true, 2)
  }
  const row = m[0]
  const cols = stripChars(row.trim(), '|').split('|').map(cell => cell.trim())
  if (cols.length < 12) return emitTask(rt, { ok: false, error: 'malformed_row' }, args.json === true, 2)
  const finishedAt = args.finishedAt || now()
  if (args.status === 'done') {
    cols[6] = 'true'
    if (['—', '', '-'].includes(cols[7] ?? '')) cols[7] = finishedAt
    cols[8] = finishedAt
    try {
      cols[9] = cols[7] !== '—' ? duration(cols[7] ?? '', finishedAt) : '—'
    } catch (_error) {
      cols[9] = '—'
    }
  } else if (args.status === 'in_progress') {
    cols[6] = 'false'
    cols[7] = args.startedAt || now()
  } else if (args.status === 'skipped' || args.status === 'failed') {
    cols[6] = 'false'
    cols[8] = finishedAt
    if (cols[7] && !['—', ''].includes(cols[7])) cols[9] = duration(cols[7], finishedAt)
    cols[11] = cols[11] ? `${cols[11]} [${args.status}]` : args.status
  }
  if (args.notes) cols[11] = args.notes
  const newRow = `| ${cols.join(' | ')} |\n`
  const newText = textValue.slice(0, m.index) + newRow + textValue.slice(m.index + m[0].length)
  atomicWriteText(rt.cwd, p, newText)
  return emitTask(rt, { ok: true, id: args.id ?? '', status: args.status ?? null }, args.json === true)
}

/** Command: task plan-record. */
function cmdTaskPlanRecord(rt: Runtime, args: Args): number {
  const p = args.file || DEFAULT_TASK_FILE
  if (!pathExists(rt.cwd, p)) {
    return emitTask(rt, { ok: false, error: 'task_file_not_found' }, args.json === true, 3)
  }
  const textValue = readTextIfExists(rt.cwd, p) ?? ''
  const plannedAt = args.plannedAt || now()
  const row = `| ${args.sessionId ?? ''} | ${args.batchId ?? ''} | ${args.modules ?? ''} | `
    + `${args.slotCount ?? ''} | ${args.modelMix ?? ''} | ${plannedAt} | `
    + `${args.confirmedAt || '—'} | ${args.planDuration || '—'} | `
    + `${args.notes || ''} |\n`
  const planHeaderRe = /(## 规划节点.*?\|[-\| ]+\|\n)/s
  const m = planHeaderRe.exec(textValue)
  if (m === null) {
    return emitTask(rt, { ok: false, error: 'plan_table_not_found' }, args.json === true, 2)
  }
  const newText = textValue.slice(0, m.index) + m[0] + row + textValue.slice(m.index + m[0].length)
  atomicWriteText(rt.cwd, p, newText)
  return emitTask(rt, { ok: true, batch_id: args.batchId ?? '' }, args.json === true)
}

/** Command: task integrity-check. */
function cmdTaskIntegrityCheck(rt: Runtime, args: Args): number {
  const p = args.file || DEFAULT_TASK_FILE
  if (!pathExists(rt.cwd, p)) {
    return emitTask(rt, { ok: false, error: 'task_file_not_found' }, args.json === true, 3)
  }
  const textValue = readTextIfExists(rt.cwd, p) ?? ''
  const failures: string[] = []
  for (const table of ['## 会话日志', '## 规划节点', '## 任务表', '## 规划 vs 实际']) {
    if (!textValue.includes(table)) failures.push(`missing_table:${table}`)
  }
  if (/^\| S\d{8}-\d{6} \|.*\| running \|/m.test(textValue)) failures.push('open_session_running')
  for (const row of regexFindAll(/^\| [^|]+ \|[^\n]*\| true \|[^\n]*$/gm, textValue).map(m => m[0])) {
    const cols = stripChars(row.trim(), '|').split('|').map(cell => cell.trim())
    if (cols.length >= 10 && [7, 8, 9].some(index => ['', '—', '-'].includes(cols[index] ?? ''))) {
      failures.push(`done_row_missing_time:${cols[0] ?? ''}`)
    }
  }
  return emitTask(rt, { ok: failures.length === 0, failures }, args.json === true, failures.length === 0 ? 0 : 1)
}

/** Command: assemble-plan (external forwarding target not available here). */
function cmdAssemblePlan(rt: Runtime, args: Args): number {
  void args
  printLine(rt, pyJsonCompact({ ok: false, error: 'assemble-plan forwarding to assemble_plan.py is not available in the TypeScript core module' }))
  return EXIT.INVALID_ARGS
}

/** Command: freeze-interfaces (external forwarding target not available here). */
function cmdFreezeInterfaces(rt: Runtime, args: Args): number {
  void args
  printLine(rt, pyJsonCompact({ ok: false, error: 'freeze-interfaces forwarding to freeze_interfaces.py is not available in the TypeScript core module' }))
  return EXIT.INVALID_ARGS
}

/**
 * Run one scan-arch subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation context.
 * @returns exit code, collected printed lines, and optional structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const variant = resolveVariant(args.variant)
  const rt: Runtime = { cwd: ctx.cwd, variant, lines: [] }
  let exitCode: number
  try {
    switch (args.command) {
      case 'task': {
        switch (args.taskCommand) {
          case 'session-open':
            exitCode = cmdTaskSessionOpen(rt, args)
            break
          case 'session-close':
            exitCode = cmdTaskSessionClose(rt, args)
            break
          case 'row-add':
            exitCode = cmdTaskRowAdd(rt, args)
            break
          case 'row-update':
            exitCode = cmdTaskRowUpdate(rt, args)
            break
          case 'plan-record':
            exitCode = cmdTaskPlanRecord(rt, args)
            break
          case 'integrity-check':
            exitCode = cmdTaskIntegrityCheck(rt, args)
            break
          default:
            printLine(rt, pyJsonCompact({ ok: false, error: `unknown task subcommand: ${pyStr(args.taskCommand)}` }))
            exitCode = EXIT.FILE_NOT_FOUND
            break
        }
        break
      }
      case 'parse-baseline-modules':
        exitCode = cmdParseBaselineModules(rt, args)
        break
      case 'code-inventory':
        exitCode = cmdCodeInventory(rt, args)
        break
      case 'coverage-gap':
        exitCode = cmdCoverageGap(rt, args)
        break
      case 'mapping-build-skeleton':
        exitCode = cmdMappingBuildSkeleton(rt, args)
        break
      case 'describe':
        exitCode = cmdDescribe(rt, args)
        break
      case 'mapping-validate':
        exitCode = cmdMappingValidate(rt, args)
        break
      case 'mapping-crosscheck':
        exitCode = cmdMappingCrosscheck(rt, args)
        break
      case 'analyze-impl-status':
        exitCode = cmdAnalyzeImplStatus(rt, args)
        break
      case 'impl-recall':
        exitCode = cmdImplRecall(rt, args)
        break
      case 'quality-decisions-table':
        exitCode = cmdQualityDecisionsTable(rt, args)
        break
      case 'mapping-preview-render':
        exitCode = cmdMappingPreviewRender(rt, args)
        break
      case 'mapping-review-render':
        exitCode = cmdMappingReviewRender(rt, args)
        break
      case 'mapping-divergence':
        exitCode = cmdMappingDivergence(rt, args)
        break
      case 'contract-evidence-prescan':
        exitCode = cmdContractEvidencePrescan(rt, args)
        break
      case 'arch-if-contract-build':
        exitCode = cmdArchIfContractBuild(rt, args)
        break
      case 'contract-registry-build':
        exitCode = cmdContractRegistryBuild(rt, args)
        break
      case 'registry-consistency-check':
        exitCode = cmdRegistryConsistencyCheck(rt, args)
        break
      case 'arch-if-consistency-check':
        exitCode = cmdArchIfConsistencyCheck(rt, args)
        break
      case 'contract-slice':
        exitCode = cmdContractSlice(rt, args)
        break
      case 'api-id-plan':
        exitCode = cmdApiIdPlan(rt, args)
        break
      case 'api-id-validate':
        exitCode = cmdApiIdValidate(rt, args)
        break
      case 'sw-if-plan-validate':
        exitCode = cmdSwIfPlanValidate(rt, args)
        break
      case 'shared-types-classify':
        exitCode = cmdSharedTypesClassify(rt, args)
        break
      case 'shared-types-validate':
        exitCode = cmdSharedTypesValidate(rt, args)
        break
      case 'list-modules':
        exitCode = cmdListModules(rt, args)
        break
      case 'extract-common':
        exitCode = cmdExtractCommon(rt, args)
        break
      case 'layout-check':
        exitCode = cmdLayoutCheck(rt, args)
        break
      case 'assemble-plan':
        exitCode = cmdAssemblePlan(rt, args)
        break
      case 'freeze-interfaces':
        exitCode = cmdFreezeInterfaces(rt, args)
        break
      case 'gate-check':
        exitCode = cmdGateCheck(rt, args)
        break
      default:
        printLine(rt, pyJsonCompact({ ok: false, error: `unknown command: ${pyStr(args.command)}` }))
        exitCode = EXIT.FILE_NOT_FOUND
        break
    }
  } catch (error) {
    printErr(rt, error instanceof Error ? error.message : String(error))
    exitCode = EXIT.INVALID_ARGS
  }
  const result: ScriptResult = { exitCode, output: rt.lines.join('\n') }
  if (rt.data !== undefined) result.data = rt.data
  return result
}

// __EXPORTS__
