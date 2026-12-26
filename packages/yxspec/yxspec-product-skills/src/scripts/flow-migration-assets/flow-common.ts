/**
 * Shared Python-compatible helpers for the converted flow-migration carrier
 * scripts: envelopes, JSON text, timestamps, strict conversions, atomic writes,
 * and the O_EXCL read-modify-write lock.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/flow-common
 */

import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  errorMessage,
  isRecord,
  pyRepr,
  pySplitLines,
  pyStr,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Delay between read retries, in seconds, matching `_READ_RETRY_SEC`. */
export const READ_RETRY_SEC = 0.02

/**
 * Build the structured `{ passed, stats, issues, auto_fixed }` envelope shared
 * by the converted flow-migration scripts.
 * @param passed - whether the operation succeeded.
 * @param stats - structured statistics payload.
 * @param issues - issue messages.
 * @param autoFixed - automatic repair hints.
 * @returns the envelope record.
 */
export function envelope(
  passed: boolean,
  stats: JsonRecord = {},
  issues: readonly string[] = [],
  autoFixed: readonly string[] = [],
): JsonRecord {
  return {
    passed,
    stats: Object.keys(stats).length > 0 ? stats : {},
    issues: issues.length > 0 ? [...issues] : [],
    auto_fixed: autoFixed.length > 0 ? [...autoFixed] : [],
  }
}

/**
 * Compute the lowercase SHA-256 hex digest of UTF-8 text.
 * @param text - text to hash.
 * @returns hexadecimal digest.
 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Build the usage-error result printed with exit code 1.
 * @param usage - usage line without trailing newline.
 * @returns failure result.
 */
export function usageFailure(usage: string): ScriptResult {
  return { exitCode: 1, output: `${usage}\n` }
}

/**
 * Build the unknown-subcommand result printed with exit code 1.
 * @param command - unrecognized command token.
 * @returns failure result.
 */
export function unknownCommandFailure(command: string): ScriptResult {
  return { exitCode: 1, output: `未知命令: ${command}\n` }
}

/**
 * Build the generic error result printed with exit code 1.
 * @param error - thrown value.
 * @returns failure result.
 */
export function errorFailure(error: unknown): ScriptResult {
  return { exitCode: 1, output: `${errorMessage(error)}\n` }
}

/**
 * Emit a JSON envelope as the tool result.
 * @param result - envelope record.
 * @param notices - diagnostic lines printed before the JSON.
 * @returns script result with exit code derived from `passed`.
 */
export function envelopeResult(result: JsonRecord, notices: readonly string[] = []): ScriptResult {
  const lines = [...notices, prettyJson(result)]
  return {
    exitCode: result.passed === true ? 0 : 1,
    output: `${lines.join('\n')}\n`,
    data: result,
  }
}

/**
 * Read the optional subcommand field from CLI arguments.
 * @param args - validated argument object.
 * @returns command token, or undefined when absent.
 */
export function cliCommand(args: { command?: string }): string | undefined {
  return args.command
}

/**
 * Run a subcommand CLI with shared cwd/command handling and generic error reporting.
 * @param args - validated arguments with an optional command field.
 * @param ctx - workspace root and cancellation.
 * @param usage - usage line used when the command is absent.
 * @param dispatch - subcommand implementation receiving the command, root, and arguments.
 * @returns script result.
 */
export async function runCli<A extends { command?: string }>(
  args: A,
  ctx: ScriptContext,
  usage: string,
  dispatch: (command: string, root: string, args: A) => ScriptResult | Promise<ScriptResult>,
): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd)
  const command = cliCommand(args)
  if (!command) return usageFailure(usage)
  try {
    return await dispatch(command, root, args)
  } catch (error) {
    return errorFailure(error)
  }
}

/**
 * Parse YAML frontmatter key/value pairs, stripping surrounding quotes from values.
 * @param text - markdown text.
 * @returns frontmatter mapping.
 */
export function parseFrontmatter(text: string): Record<string, string> {
  const meta: Record<string, string> = {}
  const lines = pySplitLines(text)
  const first = lines[0]
  if (first === undefined || first.trim() !== '---') return meta
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break
    const separator = line.indexOf(':')
    if (separator >= 0) {
      const key = line.slice(0, separator).trim()
      const value = stripPythonQuotes(line.slice(separator + 1).trim())
      meta[key] = value
    }
  }
  return meta
}

/**
 * Apply Python's `.strip().strip('"').strip("'")` sequence.
 * @param value - text to clean.
 * @returns text with surrounding whitespace and quote runs removed.
 */
export function stripPythonQuotes(value: string): string {
  return value.trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '')
}

/**
 * Format JSON with Python `json.dumps` default separators (no indentation).
 * @param value - value to serialize.
 * @returns compact JSON text with trailing spaces after separators.
 */
export function pyJsonDefault(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => pyJsonDefault(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}: ${pyJsonDefault(item)}`).join(', ')}}`
  }
  return JSON.stringify(pyStr(value))
}

/**
 * Format JSON like `json.dumps(value, ensure_ascii=False, indent=2)`.
 * @param value - value to serialize.
 * @returns indented JSON text.
 */
export function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/**
 * Format a scalar like Python's `print()` for `prd_config get`.
 * @param value - scalar value.
 * @returns Python-style scalar text.
 */
export function pyScalarText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyStr(value)
}

/**
 * Sleep synchronously for a number of milliseconds.
 * @param milliseconds - delay in milliseconds.
 */
export function sleepSync(milliseconds: number): void {
  if (milliseconds <= 0) return
  const slot = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(slot, 0, 0, milliseconds)
}

/**
 * Read a UTF-8 file with Python universal-newline translation.
 * @param path - file path.
 * @returns file text, or an empty string on read failure.
 */
export function readTextSafe(path: string): string {
  try {
    const buffer = readFileSync(path)
    const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(buffer)
    return text.replace(/\r\n?/g, '\n')
  } catch (_error) {
    // Missing or unreadable files degrade to empty text in the original scripts.
    return ''
  }
}

/**
 * Read a file as strict UTF-8, throwing on invalid byte sequences and preserving BOM.
 * @param path - file path.
 * @returns decoded text.
 */
export function readUtf8Strict(path: string): string {
  const buffer = readFileSync(path)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
}

/**
 * Extract the error code string from a Node filesystem error.
 * @param error - thrown value.
 * @returns error code, or undefined for non-filesystem errors.
 */
export function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * Whether a thrown value is a Node filesystem error with a string code.
 * @param error - thrown value.
 * @returns true for filesystem errors.
 */
export function isFsError(error: unknown): boolean {
  return fsErrorCode(error) !== undefined
}

/**
 * Map an error to the Python exception class name used in catch-all reports.
 * @param error - thrown value.
 * @returns Python-style exception type name.
 */
export function pythonErrorName(error: unknown): string {
  if (isFsError(error)) return 'OSError'
  if (error instanceof TypeError) return 'TypeError'
  if (error instanceof RangeError) return 'ValueError'
  if (error instanceof Error) return error.name
  return typeof error
}

/**
 * Convert a value with Python `int()` semantics and Python-style error text.
 * @param value - value to convert.
 * @returns truncated integer value.
 */
export function pyIntStrict(value: unknown): number {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) throw new Error('cannot convert float NaN to integer')
    if (!Number.isFinite(value)) throw new Error(`cannot convert float ${value > 0 ? 'inf' : '-inf'} to integer`)
    return Math.trunc(value)
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    throw new Error(`invalid literal for int() with base 10: ${pyRepr(value)}`)
  }
  const typeName = value === null || value === undefined ? 'NoneType' : typeof value
  throw new Error(`int() argument must be a string, a bytes-like object or a real number, not '${typeName}'`)
}

/**
 * Convert a value with Python `float()` semantics and Python-style error text.
 * @param value - value to convert.
 * @returns numeric value.
 */
export function pyFloatStrict(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length > 0) {
      const parsed = Number(trimmed)
      if (!Number.isNaN(parsed)) return parsed
    }
    throw new Error(`could not convert string to float: ${pyRepr(value)}`)
  }
  const typeName = value === null || value === undefined ? 'NoneType' : typeof value
  throw new Error(`float() argument must be a string or a real number, not '${typeName}'`)
}

/**
 * Read an own property with a fallback only when the key is absent.
 * @param record - source record.
 * @param key - property name.
 * @param fallback - value used when the key is absent.
 * @returns stored value or fallback.
 */
export function getDefault(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/**
 * Read an own property as a JSON value, mapping absence to null.
 * @param record - source record.
 * @param key - property name.
 * @returns stored value or null.
 */
export function fieldOrNull(record: JsonRecord, key: string): unknown {
  if (!Object.hasOwn(record, key)) return null
  const value = record[key]
  return value === undefined ? null : value
}

/**
 * Replace a target file with a temporary file using retries on Windows locks.
 * @param tmp - temporary file path.
 * @param path - destination path.
 * @param failurePrefix - message prefix used when replacement still fails.
 */
export function atomicReplace(tmp: string, path: string, failurePrefix: string): void {
  let last: unknown = new Error('unknown error')
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(tmp, path)
      return
    } catch (error) {
      last = error
      const code = fsErrorCode(error)
      if (code === 'EPERM' || code === 'EACCES') {
        sleepSync(READ_RETRY_SEC * 1000 * (attempt + 1))
        continue
      }
      break
    }
  }
  try {
    unlinkSync(tmp)
  } catch (_error) {
    // Best-effort cleanup of the temporary file before reporting the write failure.
  }
  throw new Error(`${failurePrefix}（${errorMessage(last)}）`)
}

/** Raised when the O_EXCL read-modify-write lock cannot be acquired in time. */
export class LockTimeoutError extends Error {
  constructor() {
    super('LOCK_TIMEOUT')
    this.name = 'LockTimeoutError'
  }
}

function tryUnlink(path: string): boolean {
  try {
    unlinkSync(path)
    return true
  } catch (_error) {
    // A missing or transiently locked file is left for the caller's retry logic.
    return false
  }
}

/** Timeouts and polling intervals for {@link withFileLock}. */
export interface FileLockOptions {
  /** Maximum seconds to wait for the lock. */
  waitSec: number
  /** Seconds between lock acquisition attempts. */
  pollSec: number
  /** Seconds after which an abandoned lock file is considered stale. */
  staleSec: number
}

/**
 * Run a synchronous read-modify-write action while holding an O_EXCL lock file.
 * @param lockPath - lock file path.
 * @param options - wait, poll, and stale thresholds.
 * @param action - critical section to run while holding the lock.
 * @returns the action result.
 */
export function withFileLock<T>(lockPath: string, options: FileLockOptions, action: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + options.waitSec * 1000
  let fd = -1
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      break
    } catch (error) {
      const code = fsErrorCode(error)
      if (code !== 'EEXIST') throw error
      let stale = false
      try {
        stale = (Date.now() - statSync(lockPath).mtimeMs) / 1000 > options.staleSec
      } catch (_error) {
        // A concurrent release or transient stat failure leaves the retry loop intact.
      }
      if (stale && tryUnlink(lockPath)) continue
      if (Date.now() >= deadline) throw new LockTimeoutError()
      sleepSync(options.pollSec * 1000)
    }
  }
  try {
    return action()
  } finally {
    try {
      closeSync(fd)
    } catch (_error) {
      // Closing an already-invalid handle must not mask the command result.
    }
    try {
      unlinkSync(lockPath)
    } catch (_error) {
      // The lock file may already be gone after a concurrent stale cleanup.
    }
  }
}

/**
 * Parse a `YYYY-MM-DD HH:MM:SS` timestamp as wall-clock milliseconds.
 * @param value - timestamp text.
 * @returns UTC-based wall-clock milliseconds, or null when invalid.
 */
export function parseLocalTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(value)
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const ms = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(ms)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day
    || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) {
    return null
  }
  return ms
}

/**
 * Compute the age in whole seconds of a `YYYY-MM-DD HH:MM:SS` timestamp.
 * @param timestamp - timestamp text.
 * @returns truncated age in seconds, or null when invalid.
 */
export function ageSeconds(timestamp: unknown): number | null {
  const parsed = parseLocalTimestampMs(timestamp)
  if (parsed === null) return null
  const now = new Date()
  const nowWallMs = Date.UTC(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
    now.getMilliseconds(),
  )
  return Math.trunc((nowWallMs - parsed) / 1000)
}

/**
 * Format the elapsed duration between two `YYYY-MM-DD HH:MM:SS` timestamps.
 * @param start - start timestamp text.
 * @param end - end timestamp text.
 * @returns compact duration text, or an empty string when timestamps are invalid or reversed.
 */
export function durationText(start: unknown, end: unknown): string {
  const startMs = parseLocalTimestampMs(start)
  const endMs = parseLocalTimestampMs(end)
  if (startMs === null || endMs === null) return ''
  const seconds = Math.trunc((endMs - startMs) / 1000)
  if (seconds < 0) return ''
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = seconds % 60
  return (hours ? `${hours}h ` : '') + (hours || minutes ? `${minutes}m ` : '') + `${secs}s`
}

/**
 * Read `spec_id` from `project/config/yxspec.json`, defaulting to `unknown`.
 * @param root - workspace root.
 * @returns configured spec id text.
 */
export function readSpecId(root: string): string {
  const configPath = join(root, 'project', 'config', 'yxspec.json')
  let text: string
  try {
    text = readUtf8Strict(configPath)
  } catch (error) {
    if (isFsError(error)) return 'unknown'
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    // Missing or malformed constitution files fall back to the unknown spec id.
    return 'unknown'
  }
  if (!isRecord(parsed)) return 'unknown'
  return Object.hasOwn(parsed, 'spec_id') ? pyStr(parsed.spec_id) : 'unknown'
}
