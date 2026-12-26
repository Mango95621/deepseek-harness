/**
 * Python-compatibility helpers shared by the converted ui-visual,
 * ui-asset-dedupe, and ui-family scripts: JSON serialization, timestamps,
 * path joining, and Python-style number and string formatting.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-visual/py-compat
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/** A number that serializes with Python float formatting such as `1.0`. */
export class PyFloatValue {
  /** Numeric value. */
  readonly value: number

  /**
   * Wrap a JS number so JSON serialization keeps Python's float spelling.
   * @param value - number to serialize as a Python float.
   */
  constructor(value: number) {
    this.value = value
  }

  /**
   * Format the value like Python's `json.dumps`.
   * @returns the JSON number literal.
   */
  toJsonNumber(): string {
    if (!Number.isFinite(this.value)) return 'null'
    return Number.isInteger(this.value) ? `${this.value}.0` : String(this.value)
  }
}

/**
 * Whether a value is a plain JSON object record.
 * @param value - value to test.
 * @returns true when the value is a non-null, non-array object.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read and parse a JSON file at the file boundary.
 * @param path - JSON file path.
 * @returns the parsed untyped JSON value.
 */
export function readJsonFile(path: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return parsed
}

/**
 * Require a JSON object root from a boundary value.
 * @param value - parsed JSON value.
 * @param label - artifact label used in the error message.
 * @returns the object record.
 */
export function requireJsonRecord(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`${label} 根不是 JSON 对象`)
  return value
}

/**
 * Read a readable message from an unknown thrown value.
 * @param error - caught error value.
 * @returns the error message or its string form.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Python truthiness for JSON values.
 * @param value - value to test.
 * @returns true when Python `if value` would take the true branch.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` for scalar JSON values used in messages.
 * @param value - value to format.
 * @returns the formatted text.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch (_error) {
    // Cyclic or otherwise unprintable values fall back to String().
    return String(value)
  }
}

/**
 * Format a local timestamp as `YYYY-MM-DD HH:MM:SS`.
 * @param date - date to format; defaults to now.
 * @returns the formatted local timestamp.
 */
export function formatTimestamp(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Join a path, discarding the base when the child is absolute (Python `os.path.join`).
 * @param base - base path.
 * @param child - child path.
 * @returns the joined path.
 */
export function pyJoin(base: string, child: string): string {
  return isAbsolute(child) ? child : join(base, child)
}

/**
 * Split the last extension like Python `os.path.splitext`.
 * @param path - file name or path.
 * @returns the stem and extension including the dot.
 */
export function splitext(path: string): [string, string] {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const tail = path.slice(slash + 1)
  const dot = tail.lastIndexOf('.')
  if (dot <= 0) return [path, '']
  const cut = slash + 1 + dot
  return [path.slice(0, cut), path.slice(cut)]
}

/**
 * Compare two strings by Unicode code point, matching Python string ordering.
 * @param left - first string.
 * @param right - second string.
 * @returns negative, zero, or positive according to lexicographic order.
 */
export function compareStrings(left: string, right: string): number {
  const a = Array.from(left)
  const b = Array.from(right)
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ca = a[index]?.codePointAt(0) ?? 0
    const cb = b[index]?.codePointAt(0) ?? 0
    if (ca !== cb) return ca - cb
  }
  return a.length - b.length
}

/**
 * Python round-half-even rounding.
 * @param value - value to round.
 * @param digits - decimal digits to keep.
 * @returns the rounded number.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const lower = Math.floor(scaled)
  const diff = scaled - lower
  if (Math.abs(diff - 0.5) < 1e-9) {
    const rounded = lower % 2 === 0 ? lower : lower + 1
    return rounded / factor
  }
  return Math.round(scaled) / factor
}

/**
 * Format a number like Python `f"{value:.{digits}f}"`.
 * @param value - number to format.
 * @param digits - decimal digits to print.
 * @returns the fixed-point string.
 */
export function formatFixed(value: number, digits: number): string {
  return pyRound(value, digits).toFixed(digits)
}

/**
 * Format a ratio like Python `f"{value:.{digits}%}"`.
 * @param value - ratio to format.
 * @param digits - decimal digits after the percent sign.
 * @returns the percentage string.
 */
export function formatPercent(value: number, digits = 0): string {
  return `${formatFixed(value * 100, digits)}%`
}

/**
 * Serialize a JSON scalar, returning undefined for arrays and objects.
 * @param value - JSON-compatible value.
 * @returns the JSON literal or undefined for containers.
 */
function jsonScalar(value: unknown): string | undefined {
  if (value instanceof PyFloatValue) return value.toJsonNumber()
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return undefined
}

/**
 * Serialize a value like Python `json.dumps(value, ensure_ascii=False)` with default separators.
 * @param value - JSON-compatible value; bigint values serialize as JSON numbers.
 * @returns the single-line JSON text.
 */
export function pyJsonDumps(value: unknown): string {
  const scalar = jsonScalar(value)
  if (scalar !== undefined) return scalar
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value
    return `[${items.map(item => pyJsonDumps(item)).join(', ')}]`
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
    const body = entries.map(([key, item]) => `${JSON.stringify(key)}: ${pyJsonDumps(item)}`).join(', ')
    return `{${body}}`
  }
  return 'null'
}

/**
 * Serialize a value like Python `json.dumps(value, ensure_ascii=False, indent=N)`.
 * @param value - JSON-compatible value; bigint values serialize as JSON numbers.
 * @param indent - indentation width; defaults to 2.
 * @returns the pretty-printed JSON text.
 */
export function stringifyJson(value: unknown, indent = 2): string {
  return indentJson(value, indent, 0)
}

/** Recursive worker for {@link stringifyJson}. */
function indentJson(value: unknown, indent: number, depth: number): string {
  const scalar = jsonScalar(value)
  if (scalar !== undefined) return scalar
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value
    if (items.length === 0) return '[]'
    const pad = ' '.repeat(indent * (depth + 1))
    const close = ' '.repeat(indent * depth)
    const body = items.map(item => `${pad}${indentJson(item, indent, depth + 1)}`).join(',\n')
    return `[\n${body}\n${close}]`
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    if (entries.length === 0) return '{}'
    const pad = ' '.repeat(indent * (depth + 1))
    const close = ' '.repeat(indent * depth)
    const body = entries
      .map(([key, item]) => `${pad}${JSON.stringify(key)}: ${indentJson(item, indent, depth + 1)}`)
      .join(',\n')
    return `{\n${body}\n${close}}`
  }
  return 'null'
}
