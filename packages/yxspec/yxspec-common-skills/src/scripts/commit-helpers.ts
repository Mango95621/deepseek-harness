/**
 * Shared helpers for the converted common-skill scripts: Python-compatible output
 * formatting, atomic writes, file locks, subprocess execution, exit codes, module ids,
 * boundary-rule lookup, and the worker watchdog check.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/commit-helpers
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import type { ScriptResult } from '../types.ts'

/** Exit-code dictionary shared by the YXSpec scripts. */
export const ExitCode = {
  SUCCESS: 0,
  INVALID_ARGS: 1,
  FILE_NOT_FOUND: 2,
  TASK_TYPE_MISMATCH: 3,
  TASKS_PENDING_ON_DONE: 4,
  IMPL_STATUS_MISSING: 5,
  SWR_COVERAGE_GAP: 6,
  BASELINE_FROZEN_VIOLATION: 7,
  BASELINE_DRIFT_VIOLATION: 8,
  FOLLOWUP_BLOCKLIST_VIOLATION: 9,
  INTEGRATION_TASK_MISSING: 10,
  UPSTREAM_APIS_MISSING: 11,
  PLAN_LINT_VIOLATION: 12,
  DONE_ASSERT_VIOLATION: 13,
} as const

/** Numeric value of one {@link ExitCode} entry. */
export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

/**
 * Build a script result for an exit code, optionally carrying a diagnostic message.
 * @param code - YXSpec exit code.
 * @param message - optional diagnostic line.
 * @returns exit code and message output.
 */
export function exitWith(code: ExitCodeValue, message?: string): ScriptResult {
  return { exitCode: code, output: message ?? '' }
}

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the converted scripts. */

/**
 * Split text using Python `str.splitlines()` rules.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Count non-overlapping occurrences of a needle in a haystack.
 * @param haystack - text to search.
 * @param needle - text to find.
 * @returns the occurrence count.
 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return haystack.length + 1
  let count = 0
  let index = 0
  for (;;) {
    const found = haystack.indexOf(needle, index)
    if (found === -1) return count
    count += 1
    index = found + needle.length
  }
}

/**
 * Python-style truthiness for JSON values.
 * @param value - value to inspect.
 * @returns true for truthy values.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python-style `len(value or [])` for JSON values.
 * @param value - value to measure.
 * @returns the length, or zero for falsy values.
 */
export function pyLenOrZero(value: unknown): number {
  if (!pyTruthy(value)) return 0
  if (Array.isArray(value)) return value.length
  if (typeof value === 'string') return value.length
  if (typeof value === 'object' && value !== null) return Object.keys(value).length
  return 0
}

/**
 * Python-style `repr` for strings, arrays, records, and scalars.
 * @param value - value to render.
 * @returns the Python-style representation.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') return pyStringRepr(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  return 'None'
}

/**
 * Python-style `repr` of a string list.
 * @param items - list items.
 * @returns the bracketed representation.
 */
export function pyList(items: readonly string[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/** Render one string as Python `repr` does. */
function pyStringRepr(value: string): string {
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

/**
 * Serialize a string as a Python `json.dumps` string literal.
 * @param value - string to encode.
 * @param ensureAscii - escape every code point outside printable ASCII.
 * @returns the JSON string literal.
 */
export function pyJsonString(value: string, ensureAscii: boolean): string {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') out += '\\"'
    else if (character === '\\') out += '\\\\'
    else if (character === '\b') out += '\\b'
    else if (character === '\f') out += '\\f'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (ensureAscii && code >= 0x7f)) {
      if (code <= 0xffff) {
        out += `\\u${code.toString(16).padStart(4, '0')}`
      } else {
        const offset = code - 0x10000
        const high = 0xd800 + (offset >> 10)
        const low = 0xdc00 + (offset & 0x3ff)
        out += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`
      }
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Options for {@link pyJsonDumps}. */
export interface PyJsonOptions {
  /** Escape non-ASCII code points like Python `ensure_ascii=True` (default false). */
  ensureAscii?: boolean
  /** Indentation width; omitted or null emits Python's single-line separators. */
  indent?: number | null
}

/**
 * Serialize a value with Python `json.dumps` formatting.
 * @param value - value to serialize.
 * @param options - ASCII escaping and indentation options.
 * @returns the JSON text.
 */
export function pyJsonDumps(value: unknown, options: PyJsonOptions = {}): string {
  const ensureAscii = options.ensureAscii ?? false
  const indent = options.indent
  if (indent !== undefined && indent !== null) {
    const text = JSON.stringify(value, null, indent)
    return ensureAscii ? escapeNonAscii(text) : text
  }
  return encodePyJson(value, ensureAscii)
}

/** Escape every code point outside printable ASCII in already-serialized JSON. */
function escapeNonAscii(text: string): string {
  let output = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x7e) {
      output += character
    } else if (code <= 0xffff) {
      output += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      const offset = code - 0x10000
      output += `\\u${(0xd800 + (offset >> 10)).toString(16).padStart(4, '0')}`
      output += `\\u${(0xdc00 + (offset & 0x3ff)).toString(16).padStart(4, '0')}`
    }
  }
  return output
}

/** Encode one value with Python's default single-line JSON separators. */
function encodePyJson(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return pyJsonString(value, ensureAscii)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) {
    return `[${value.map(item => encodePyJson(item, ensureAscii)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .map(([key, item]) => `${pyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/* jscpd:ignore-end */

/**
 * Message text from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a Node error code without assuming the thrown value's shape.
 * @param error - thrown value.
 * @returns the error code, or an empty string.
 */
function nodeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : ''
}

/**
 * Format a filesystem failure like Python's `OSError` text.
 * @param error - thrown error.
 * @param path - path named in the message.
 * @returns the Python-compatible error text.
 */
export function osErrorText(error: unknown, path: string): string {
  const code = nodeErrorCode(error)
  if (code === 'ENOENT') return `[Errno 2] No such file or directory: ${pyRepr(path)}`
  if (code === 'EACCES' || code === 'EPERM') return `[Errno 13] Permission denied: ${pyRepr(path)}`
  if (code === 'EISDIR') return `[Errno 21] Is a directory: ${pyRepr(path)}`
  if (code === 'ENOTDIR') return `[Errno 20] Not a directory: ${pyRepr(path)}`
  return errorMessage(error)
}

/**
 * Whether a value is a plain JSON object record.
 * @param value - value to inspect.
 * @returns true for a non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a path names an existing regular file.
 * @param path - path to test.
 * @returns true when the path is a file.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Normalize a path string the way `str(Path(path))` does on this platform.
 * @param path - raw path.
 * @returns the normalized path text.
 */
export function normalizePath(path: string): string {
  return normalize(path)
}

/**
 * Sleep synchronously for a number of milliseconds.
 * @param milliseconds - delay duration.
 */
export function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/**
 * Resolve the project-bootstrap `boundary_rules.json` for a workspace.
 * @param cwd - workspace root.
 * @returns the existing rule path, or the primary candidate path when missing.
 */
export function resolveBoundaryRulesPath(cwd: string): string {
  const primary = resolve(cwd, 'yxspec-skills', 'common', 'project-bootstrap', 'references', 'boundary_rules.json')
  const candidates = [
    primary,
    resolve(cwd, '.claude', 'skills', 'project-bootstrap', 'references', 'boundary_rules.json'),
    resolve(cwd, '.agents', 'skills', 'project-bootstrap', 'references', 'boundary_rules.json'),
    resolve(cwd, 'project', 'traceability', 'mounts', 'references', 'boundary_rules.json'),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return primary
}

/**
 * Read and parse a JSON file, reporting I/O and syntax errors instead of throwing.
 * @param path - JSON file path.
 * @returns parsed value on success or the error message.
 */
export function readJsonFile(path: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/**
 * Convert a Python truthy `start_ts` value into an integer.
 * @param value - raw JSON value.
 * @returns the integer timestamp.
 */
function pyInt(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  }
  throw new Error(`invalid literal for int(): ${pyRepr(value)}`)
}

/** Outcome of a worker watchdog check. */
export interface WatchdogCheckResult {
  /** Process-style exit code. */
  exitCode: number
  /** JSON payload printed by the check. */
  payload: Record<string, unknown>
}

/**
 * Check the last recorded worker start timestamp against a timeout.
 * @param cwd - workspace root.
 * @param spawnDir - spawn directory relative to cwd or absolute.
 * @param groupId - worker group id.
 * @param timeout - timeout in seconds.
 * @returns exit code and JSON payload.
 */
export function checkWorkerWatchdog(
  cwd: string,
  spawnDir: string,
  groupId: string,
  timeout: number,
): WatchdogCheckResult {
  const timeline = join(resolve(cwd, spawnDir), 'worker_timeouts.jsonl')
  if (!isFile(timeline)) {
    return { exitCode: 1, payload: { ok: false, error: 'worker_timeouts.jsonl_missing' } }
  }
  let startTs: number | null = null
  for (const rawLine of splitLines(readFileSync(timeline, 'utf8'))) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch (_error) {
      // Malformed timeline lines are skipped like the Python JSONDecodeError handler.
      continue
    }
    if (!isRecord(record)) continue
    if (record['group_id'] === groupId && pyTruthy(record['start_ts'])) {
      startTs = pyInt(record['start_ts'])
    }
  }
  if (startTs === null) {
    return { exitCode: 1, payload: { ok: false, error: 'start_ts_not_found', group_id: groupId } }
  }
  const elapsed = Math.trunc(Date.now() / 1000) - startTs
  if (elapsed > timeout) {
    return {
      exitCode: 1,
      payload: {
        ok: false,
        error: 'watchdog_timeout',
        group_id: groupId,
        elapsed_s: elapsed,
        timeout_s: timeout,
      },
    }
  }
  return {
    exitCode: 0,
    payload: { ok: true, group_id: groupId, elapsed_s: elapsed, timeout_s: timeout },
  }
}

/* ---------- shared collect-check helpers ---------- */

/**
 * Emit one single-line Python-compatible JSON payload.
 * @param payload - JSON object to print.
 * @param exitCode - process-style exit code.
 * @returns exit code, printed JSON, and structured payload.
 */
export function emitJson(payload: Record<string, unknown>, exitCode: number): ScriptResult {
  return { exitCode, output: pyJsonDumps(payload), data: payload }
}

/**
 * Extract the text between the first start marker and the following end marker.
 * @param text - source text.
 * @param start - opening marker.
 * @param end - closing marker.
 * @returns the enclosed text.
 */
export function between(text: string, start: string, end: string): string {
  const startIndex = text.indexOf(start)
  const afterStart = startIndex === -1 ? 0 : startIndex + start.length
  const endIndex = text.indexOf(end, afterStart)
  return endIndex === -1 ? text.slice(afterStart) : text.slice(afterStart, endIndex)
}

/**
 * Read a required string-list field from a JSON record.
 * @param record - source record.
 * @param key - field name.
 * @param label - diagnostic label used in error messages.
 * @returns the string entries.
 */
export function requireStringList(
  record: Record<string, unknown>,
  key: string,
  label = 'boundary_rules',
): string[] {
  const value = record[key]
  if (!Array.isArray(value)) throw new Error(`${label} ${key} is not a list`)
  return value.filter((item): item is string => typeof item === 'string')
}

/** Outcome of reading a required JSON file for a check command. */
export type JsonFileCheckResult =
  | { ok: true; value: unknown }
  | { ok: false; exitCode: number; error: Record<string, unknown> }

/**
 * Load the workspace project-bootstrap boundary rules for a report check.
 * @param cwd - workspace root.
 * @returns loaded rules or the error payload.
 */
export function loadBoundaryRules(cwd: string): BoundaryRulesLoad {
  const rulesPath = resolveBoundaryRulesPath(cwd)
  if (!isFile(rulesPath)) {
    return {
      ok: false,
      exitCode: 5,
      error: {
        ok: false,
        error: 'boundary_rules_not_found',
        path: rulesPath,
        hint: '规则文件随 skill 分发；其它项目使用前需按机制画像适配',
      },
    }
  }
  const loaded = readJsonFile(rulesPath)
  if (!loaded.ok) {
    return {
      ok: false,
      exitCode: 5,
      error: { ok: false, error: 'boundary_rules_invalid_json', detail: loaded.error },
    }
  }
  if (!isRecord(loaded.value)) throw new Error('boundary_rules root is not a JSON object')
  return { ok: true, rules: loaded.value }
}

/** Outcome of loading the project-bootstrap boundary rules. */
export type BoundaryRulesLoad =
  | { ok: true; rules: Record<string, unknown> }
  | { ok: false; exitCode: 5; error: Record<string, unknown> }

/**
 * Read and parse a required JSON file, emitting the check error payload on failure.
 * @param path - resolved file path.
 * @param displayPath - path text reported when the file is missing.
 * @param notFoundError - error code for a missing file.
 * @param invalidError - error code for unreadable or malformed JSON.
 * @param exitCode - exit code used for both failures.
 * @returns parsed value or the error payload.
 */
export function readCheckJsonFile(
  path: string,
  displayPath: string,
  notFoundError: string,
  invalidError: string,
  exitCode: number,
): JsonFileCheckResult {
  if (!isFile(path)) {
    return { ok: false, exitCode, error: { ok: false, error: notFoundError, path: displayPath } }
  }
  const loaded = readJsonFile(path)
  if (!loaded.ok) {
    return { ok: false, exitCode, error: { ok: false, error: invalidError, detail: loaded.error } }
  }
  return { ok: true, value: loaded.value }
}

/** Outcome of validating a worker decision JSON file. */
export type DecisionFileCheck =
  | { exitCode: 0; decision: Record<string, unknown>; status: 'done' | 'failed' | 'blocked' }
  | { exitCode: 1 | 2; error: Record<string, unknown> }

/**
 * Validate a worker decision JSON file's presence, fields, group id, and status.
 * @param cwd - workspace root.
 * @param spawnDir - spawn directory relative to cwd or absolute.
 * @param groupId - expected group id.
 * @param fields - required decision fields.
 * @returns the validation outcome.
 */
export function validateDecisionFile(
  cwd: string,
  spawnDir: string,
  groupId: string,
  fields: readonly string[],
): DecisionFileCheck {
  const decisionPath = join(resolve(cwd, spawnDir), `${groupId}.decision.json`)
  if (!isFile(decisionPath)) {
    return { exitCode: 1, error: { ok: false, error: 'decision_file_not_landed', group_id: groupId } }
  }
  const loaded = readJsonFile(decisionPath)
  if (!loaded.ok) {
    return { exitCode: 2, error: { ok: false, error: 'decision_schema_invalid', detail: loaded.error } }
  }
  const decision = loaded.value
  if (!isRecord(decision)) {
    return {
      exitCode: 2,
      error: {
        ok: false,
        error: 'decision_schema_invalid',
        missing: [...fields],
        group_id_mismatch: null,
      },
    }
  }
  const missing = fields.filter(field => !Object.hasOwn(decision, field))
  const groupIdMismatch = Object.hasOwn(decision, 'group_id') ? decision['group_id'] : null
  if (missing.length > 0 || decision['group_id'] !== groupId) {
    return {
      exitCode: 2,
      error: {
        ok: false,
        error: 'decision_schema_invalid',
        missing,
        group_id_mismatch: groupIdMismatch,
      },
    }
  }
  const status = Object.hasOwn(decision, 'status') ? decision['status'] : null
  if (status !== 'done' && status !== 'failed' && status !== 'blocked') {
    return { exitCode: 2, error: { ok: false, error: 'decision_schema_invalid', bad_status: status } }
  }
  return { exitCode: 0, decision, status }
}

/**
 * Validate a decision file and build its success payload.
 * @param cwd - workspace root.
 * @param spawnDir - spawn directory relative to cwd or absolute.
 * @param groupId - expected group id.
 * @param fields - required decision fields.
 * @param summarize - build the success payload from the decision and status.
 * @returns exit code, JSON output, and structured payload.
 */
export function checkDecisionFile(
  cwd: string,
  spawnDir: string,
  groupId: string,
  fields: readonly string[],
  summarize: (
    decision: Record<string, unknown>,
    status: 'done' | 'failed' | 'blocked',
  ) => Record<string, unknown>,
): ScriptResult {
  const checked = validateDecisionFile(cwd, spawnDir, groupId, fields)
  if (checked.exitCode !== 0) return emitJson(checked.error, checked.exitCode)
  return emitJson(summarize(checked.decision, checked.status), 0)
}

/**
 * Dispatch the shared group-scoped watchdog, decision, and fragment checks.
 * @param cwd - workspace root.
 * @param check - selected check kind.
 * @param groupId - worker group id.
 * @param spawnDir - spawn directory relative to cwd or absolute.
 * @param timeout - watchdog timeout in seconds.
 * @param decision - decision check handler.
 * @param fragment - fragment check handler.
 * @returns the selected check result.
 */
export function dispatchGroupCheck(
  cwd: string,
  check: string,
  groupId: string | undefined,
  spawnDir: string | undefined,
  timeout: number | undefined,
  decision: (cwd: string, spawnDir: string, groupId: string) => ScriptResult,
  fragment: (cwd: string, spawnDir: string, groupId: string) => ScriptResult,
): ScriptResult {
  if (!groupId || !spawnDir) {
    return emitJson({ ok: false, error: '--group-id and --spawn-dir required' }, 2)
  }
  if (check === 'watchdog') {
    const result = checkWorkerWatchdog(cwd, spawnDir, groupId, timeout ?? 1800)
    return emitJson(result.payload, result.exitCode)
  }
  if (check === 'decision') return decision(cwd, spawnDir, groupId)
  return fragment(cwd, spawnDir, groupId)
}

/** Outcome of reading a worker fragment's marker pairs. */
export type FragmentFileCheck =
  | { exitCode: 0; text: string; blocks: [string, string] }
  | { exitCode: 1 | 3; error: Record<string, unknown> }

/**
 * Read a worker fragment and extract two marker-delimited blocks.
 * @param cwd - workspace root.
 * @param spawnDir - spawn directory relative to cwd or absolute.
 * @param groupId - worker group id.
 * @param firstKind - marker kind for the first block (for example `FUN`).
 * @param secondKind - marker kind for the second block (for example `IF`).
 * @returns the fragment check outcome.
 */
export function readFragmentBlocks(
  cwd: string,
  spawnDir: string,
  groupId: string,
  firstKind: string,
  secondKind: string,
): FragmentFileCheck {
  const fragmentPath = join(resolve(cwd, spawnDir), `${groupId}.fragment.md`)
  if (!isFile(fragmentPath)) {
    return { exitCode: 1, error: { ok: false, error: 'fragment_missing', group_id: groupId } }
  }
  const text = readFileSync(fragmentPath, 'utf8')
  const firstStart = `<!-- FRAGMENT:${firstKind}:${groupId} -->`
  const firstEnd = `<!-- /FRAGMENT:${firstKind}:${groupId} -->`
  const secondStart = `<!-- FRAGMENT:${secondKind}:${groupId} -->`
  const secondEnd = `<!-- /FRAGMENT:${secondKind}:${groupId} -->`
  const missing = [firstStart, firstEnd, secondStart, secondEnd].filter(marker => !text.includes(marker))
  if (missing.length > 0) {
    return { exitCode: 3, error: { ok: false, error: 'fragment_markers_incomplete', missing } }
  }
  return {
    exitCode: 0,
    text,
    blocks: [between(text, firstStart, firstEnd), between(text, secondStart, secondEnd)],
  }
}

/* ---------- atomic writes (helpers/atomic_write.py) ---------- */

const RENAME_RETRY_CODES = new Set(['EACCES', 'EPERM'])

/** Rename a temporary file onto its target with Windows permission retries. */
function replaceWithRetry(temporary: string, target: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temporary, target)
      return
    } catch (error) {
      if (!RENAME_RETRY_CODES.has(nodeErrorCode(error)) || attempt >= 5) throw error
      sleepSync(20 * 2 ** attempt)
    }
  }
}

/** Write text or bytes through a same-directory temp file, fsync, and rename. */
function atomicWrite(path: string, data: string | Uint8Array, encoding: BufferEncoding): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true })
  const temporary = join(directory, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
  let descriptor: number | undefined
  try {
    descriptor = openSync(temporary, 'wx', 0o644)
    if (typeof data === 'string') writeFileSync(descriptor, data, encoding)
    else writeFileSync(descriptor, data)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    replaceWithRetry(temporary, path)
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch (_closeError) {
        // Ignore close failure while unwinding a write error.
      }
    }
    try {
      unlinkSync(temporary)
    } catch (_unlinkError) {
      // Ignore missing temp cleanup; the original write error is rethrown.
    }
    throw error
  }
}

/**
 * Atomically write UTF-8 or encoded text to a path, creating parent directories.
 * @param path - target file path.
 * @param text - text content.
 * @param encoding - text encoding (default utf-8).
 */
export function atomicWriteText(path: string, text: string, encoding: BufferEncoding = 'utf8'): void {
  atomicWrite(path, text, encoding)
}

/**
 * Atomically write binary data to a path, creating parent directories.
 * @param path - target file path.
 * @param data - binary content.
 */
export function atomicWriteBytes(path: string, data: Uint8Array): void {
  atomicWrite(path, data, 'utf8')
}

/** Options for {@link atomicWriteJson}. */
export interface AtomicWriteJsonOptions {
  /** Indentation width; null emits single-line JSON (default 2). */
  indent?: number | null
  /** Escape non-ASCII code points (default false). */
  ensureAscii?: boolean
  /** File text encoding (default utf-8). */
  encoding?: BufferEncoding
}

/**
 * Atomically write JSON using Python-compatible formatting.
 * @param path - target JSON path.
 * @param value - value to serialize.
 * @param options - indentation, ASCII escaping, and encoding options.
 */
export function atomicWriteJson(path: string, value: unknown, options: AtomicWriteJsonOptions = {}): void {
  const indent = options.indent === undefined ? 2 : options.indent
  const ensureAscii = options.ensureAscii ?? false
  const encoding = options.encoding ?? 'utf8'
  atomicWriteText(path, pyJsonDumps(value, { ensureAscii, indent }), encoding)
}

/* ---------- file locks (helpers/file_lock.py) ---------- */

/** Non-blocking lock acquisition failure mirroring Python `BlockingIOError`. */
export class BlockingIOError extends Error {
  /**
   * Create a non-blocking lock failure.
   * @param message - diagnostic text.
   */
  constructor(message: string) {
    super(message)
    this.name = 'BlockingIOError'
  }
}

/** Options for {@link withFileLock}. */
export interface FileLockOptions {
  /** Wait for the lock instead of failing immediately (default true). */
  blocking?: boolean
  /** Poll interval while waiting, in milliseconds (default 50). */
  pollMs?: number
}

/** Acquire a sidecar lock file through exclusive creation. */
function acquireLockFile(lockPath: string, blocking: boolean, pollMs: number): number {
  for (;;) {
    try {
      return openSync(lockPath, 'wx', 0o644)
    } catch (error) {
      if (nodeErrorCode(error) !== 'EEXIST') throw error
      if (!blocking) throw new BlockingIOError(`file_lock: ${lockPath} is locked by another process`)
      sleepSync(pollMs)
    }
  }
}

/**
 * Hold an exclusive sidecar lock while running a callback.
 * @param path - target file path; the lock file is `.{name}.lock` in the same directory.
 * @param callback - critical section executed while the lock is held.
 * @param options - blocking and polling options.
 * @returns the callback's return value.
 */
export function withFileLock<T>(path: string, callback: () => T, options: FileLockOptions = {}): T {
  const target = normalizePath(path)
  const lockPath = join(dirname(target), `.${basename(target)}.lock`)
  mkdirSync(dirname(lockPath), { recursive: true })
  const descriptor = acquireLockFile(lockPath, options.blocking ?? true, options.pollMs ?? 50)
  try {
    return callback()
  } finally {
    try {
      closeSync(descriptor)
    } catch (_closeError) {
      // Ignore close failure while releasing the lock.
    }
    try {
      unlinkSync(lockPath)
    } catch (_unlinkError) {
      // Ignore a missing lock file while releasing the lock.
    }
  }
}

/* ---------- module ids (helpers/module_id.py) ---------- */

/** Full-match module id pattern (`MOD-NNN`). */
export const MODULE_ID_RE = /^MOD-\d{3}$/

/** Substring module id pattern used to extract annotations from prose. */
export const MODULE_ID_SEARCH_RE = /MOD-\d{3}/

/**
 * Whether a value is a module id (`MOD-NNN`).
 * @param value - value to test.
 * @returns true for a module id string.
 */
export function isModuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && MODULE_ID_RE.test(value)
}

/* ---------- subprocess (helpers/subprocess.py) ---------- */

/** Timeout wrapper carrying the command vector and effective budget. */
export class SubprocessTimeoutError extends Error {
  /** Executed command vector. */
  readonly cmd: string[]
  /** Timeout in seconds. */
  readonly timeoutSeconds: number

  /**
   * Create a timeout error for a timed-out command.
   * @param cmd - executed command vector.
   * @param timeoutSeconds - effective timeout in seconds.
   */
  constructor(cmd: readonly string[], timeoutSeconds: number) {
    super(`subprocess timeout after ${timeoutSeconds}s: cmd=${pyRepr([...cmd])}`)
    this.name = 'SubprocessTimeoutError'
    this.cmd = [...cmd]
    this.timeoutSeconds = timeoutSeconds
  }
}

/** Fixed result fields for one timed command. */
export interface RunResult {
  /** Process exit code, or -1 when it did not finish normally. */
  rc: number
  /** Captured stdout decoded as UTF-8. */
  stdout: string
  /** Captured stderr decoded as UTF-8. */
  stderr: string
  /** Executed command vector. */
  cmd: string[]
  /** Effective timeout in seconds. */
  timeout: number
  /** Whether the timeout fired. */
  timedOut: boolean
}

/** Options for {@link runWithTimeout} and {@link runPythonSubprocess}. */
export interface RunOptions {
  /** Working directory; inherits the current one when omitted. */
  cwd?: string
  /** Environment passed to the child process. */
  env?: NodeJS.ProcessEnv
  /** Throw when the exit code is non-zero. */
  check?: boolean
  /** Text written to the child's stdin. */
  input?: string
  /** Python executable used by {@link runPythonSubprocess}. */
  python?: string
}

/**
 * Execute a command with a timeout budget and UTF-8 output capture.
 * @param cmd - command vector.
 * @param timeout - timeout in seconds; must be positive.
 * @param options - working directory, environment, check, input, and python options.
 * @returns the captured result.
 */
export function runWithTimeout(cmd: readonly string[], timeout = 60, options: RunOptions = {}): RunResult {
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`timeout must be > 0, got ${pyRepr(timeout)}`)
  }
  const vector = [...cmd]
  const result = spawnSync(vector[0] ?? '', vector.slice(1), {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: timeout * 1000,
    input: options.input,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) {
    if (nodeErrorCode(result.error) === 'ETIMEDOUT') {
      throw new SubprocessTimeoutError(vector, timeout)
    }
    throw result.error
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  const run: RunResult = {
    rc: result.status ?? -1,
    stdout,
    stderr,
    cmd: vector,
    timeout,
    timedOut: false,
  }
  if (options.check === true && run.rc !== 0) {
    throw new Error(
      `subprocess failed rc=${run.rc}: cmd=${pyRepr(vector)}\n`
      + `stdout=${stdout.slice(0, 500)}\nstderr=${stderr.slice(0, 500)}`,
    )
  }
  return run
}

/**
 * Execute a Python script and its arguments through the configured interpreter.
 * @param args - script path and arguments passed to the interpreter.
 * @param timeout - timeout in seconds.
 * @param options - working directory, environment, check, input, and python options.
 * @returns the captured result.
 */
export function runPythonSubprocess(args: readonly string[], timeout = 60, options: RunOptions = {}): RunResult {
  const python = options.python
    ?? process.env['YXSPEC_PYTHON']
    ?? process.env['PYTHON']
    ?? (process.platform === 'win32' ? 'python' : 'python3')
  return runWithTimeout([python, ...args], timeout, options)
}
