/**
 * Shared runtime helpers for the converted yxspec clarify scripts: repo-root discovery,
 * local timestamps, Python-compatible JSON/repr formatting, path utilities, and template
 * substitution. This is the local equivalent of `yxspec_common.py`; consolidate it under
 * `src/core/yxspec-common.ts` once a package-wide core module exists.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/yxspec-common
 */

import { statSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import type { ScriptResult } from '../../types.ts'

/**
 * Return true when `path` exists and is a directory.
 * @param path - path to test.
 * @returns true when the path is a directory.
 */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/**
 * Return true when `path` exists and is a regular file.
 * @param path - path to test.
 * @returns true when the path is a file.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/**
 * Walk upward from a starting directory to the repo root (contains `project/` or `.gitmodules`).
 * @param start - starting directory; defaults to the process working directory.
 * @returns the resolved repo root, or the resolved start when no marker is found.
 */
export function findRepoRoot(start?: string | null): string {
  const origin = resolve(start ?? process.cwd())
  let candidate = origin
  for (;;) {
    if (isDir(join(candidate, 'project')) || isFile(join(candidate, '.gitmodules'))) {
      return candidate
    }
    const parent = dirname(candidate)
    if (parent === candidate) break
    candidate = parent
  }
  return origin
}

/**
 * Format a local timestamp like Python `datetime.now().strftime("%Y-%m-%d %H:%M:%S")`.
 * @returns current local timestamp.
 */
export function now(): string {
  const date = new Date()
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Build a session id from a timestamp by removing date/time separators.
 * @param ts - timestamp in `YYYY-MM-DD HH:MM:SS` form.
 * @returns the `S...` session id.
 */
export function sessionIdFrom(ts: string): string {
  return `S${ts.replaceAll('-', '').replaceAll(':', '').replaceAll(' ', '-')}`
}

/** Parse a `YYYY-MM-DD HH:MM:SS` local timestamp, mirroring Python `datetime.strptime`. */
function parseLocalTimestamp(text: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text)
  if (match === null) throw new Error(`time data '${text}' does not match format '%Y-%m-%d %H:%M:%S'`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const date = new Date(year, month - 1, day, hour, minute, second)
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
    || date.getHours() !== hour
    || date.getMinutes() !== minute
    || date.getSeconds() !== second
  ) {
    throw new Error(`time data '${text}' does not match format '%Y-%m-%d %H:%M:%S'`)
  }
  return date
}

/**
 * Format the elapsed time between two timestamps as `h m s`, dropping zero prefixes.
 * @param tStart - start timestamp (`YYYY-MM-DD HH:MM:SS`).
 * @param tEnd - end timestamp (`YYYY-MM-DD HH:MM:SS`).
 * @returns elapsed duration such as `5m 10s` or `0s`.
 */
export function duration(tStart: string, tEnd: string): string {
  const start = parseLocalTimestamp(tStart)
  const end = parseLocalTimestamp(tEnd)
  const seconds = Math.trunc((end.getTime() - start.getTime()) / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remain = seconds % 60
  let out = `${hours}h ${minutes}m ${remain}s`
  if (out.startsWith('0h ')) out = out.slice(3)
  if (out.startsWith('0m ')) out = out.slice(3)
  return out || '0s'
}

/** Options for {@link pyJsonDumps}. */
export interface PyJsonOptions {
  /** Escape non-ASCII code points like Python `ensure_ascii=True` (default false). */
  ensureAscii?: boolean
  /** Indentation width; null or omitted emits Python's single-line separators. */
  indent?: number | null
}

/** Render a string as a Python-compatible JSON string literal. */
function pyJsonString(value: string, ensureAscii: boolean): string {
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

/** Encode one JSON value with Python `json.dumps` formatting. */
function encodeJson(value: unknown, indent: number | null, depth: number, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return pyJsonString(value, ensureAscii)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const items = value.map(item => encodeJson(item, indent, depth + 1, ensureAscii))
    if (indent === null) return `[${items.join(', ')}]`
    const pad = ' '.repeat(indent * (depth + 1))
    const closePad = ' '.repeat(indent * depth)
    return `[\n${pad}${items.join(`,\n${pad}`)}\n${closePad}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    if (entries.length === 0) return '{}'
    const encodeEntry = ([key, item]: [string, unknown]): string =>
      `${pyJsonString(key, ensureAscii)}: ${encodeJson(item, indent, depth + 1, ensureAscii)}`
    if (indent === null) {
      return `{${entries.map(entry => encodeEntry([entry[0], entry[1]])).join(', ')}}`
    }
    const pad = ' '.repeat(indent * (depth + 1))
    const closePad = ' '.repeat(indent * depth)
    const lines = entries.map(entry => `${pad}${encodeEntry([entry[0], entry[1]])}`)
    return `{\n${lines.join(',\n')}\n${closePad}}`
  }
  return 'null'
}

/**
 * Serialize a value with Python `json.dumps` formatting.
 * @param value - value to serialize.
 * @param options - indentation and ASCII-escaping options.
 * @returns the JSON text.
 */
export function pyJsonDumps(value: unknown, options: PyJsonOptions = {}): string {
  const ensureAscii = options.ensureAscii ?? false
  const indent = options.indent === undefined ? null : options.indent
  return encodeJson(value, indent, 0, ensureAscii)
}

/**
 * Emit a script payload as Python-compatible JSON, returning a structured result.
 * @param payload - JSON-compatible payload to print.
 * @param asJson - pretty-print with two-space indentation when true.
 * @param rc - process-style exit code.
 * @returns exit code, JSON output text, and the payload.
 */
export function emit(payload: Record<string, unknown>, asJson = false, rc = 0): ScriptResult {
  return {
    exitCode: rc,
    output: pyJsonDumps(payload, { ensureAscii: false, indent: asJson ? 2 : null }),
    data: payload,
  }
}

/**
 * Python-style truthiness for JSON values.
 * @param value - value to inspect.
 * @returns true for truthy values.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0) return false
  if (value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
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
 * Python-style `str()` for JSON values.
 * @param value - value to stringify.
 * @returns the Python string representation.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
    return String(value)
  }
  if (typeof value === 'bigint') return value.toString()
  return pyRepr(value)
}

/**
 * Read a record field in Python f-string style.
 * @param record - source record.
 * @param key - field name.
 * @param fallback - value used when the field is absent.
 * @returns the field text.
 */
export function getFieldText(record: Record<string, unknown>, key: string, fallback = ''): string {
  const value = record[key]
  return value === undefined ? fallback : pyStr(value)
}

/**
 * Slice the first `length` Unicode code points, matching Python string slicing.
 * @param text - input text.
 * @param length - maximum code points to keep.
 * @returns the sliced text.
 */
export function pyCharSlice(text: string, length: number): string {
  return Array.from(text).slice(0, length).join('')
}

/**
 * Round a number to `digits` decimal places with ties-to-even, like Python `round`.
 * @param value - number to round.
 * @param digits - decimal digits to keep.
 * @returns the rounded number.
 */
export function pyRound(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  let rounded: number
  if (Math.abs(diff - 0.5) < 1e-12) {
    rounded = floor % 2 === 0 ? floor : floor + 1
  } else {
    rounded = Math.round(scaled)
  }
  return rounded / factor
}

/**
 * Format a number with fixed decimal places using Python-compatible rounding.
 * @param value - number to format.
 * @param digits - decimal digits to keep.
 * @returns the fixed-point text.
 */
export function pyFormatFixed(value: number, digits: number): string {
  return pyRound(value, digits).toFixed(digits)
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
export function nodeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : ''
}

/**
 * Format a filesystem failure like Python's `OSError` text.
 * @param error - thrown value.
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
 * Compare two strings by Unicode code points, matching Python ordering.
 * @param left - first string.
 * @param right - second string.
 * @returns negative, zero, or positive ordering value.
 */
export function compareStrings(left: string, right: string): number {
  const a = Array.from(left)
  const b = Array.from(right)
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ac = a[index]?.codePointAt(0) ?? 0
    const bc = b[index]?.codePointAt(0) ?? 0
    if (ac !== bc) return ac - bc
  }
  return a.length - b.length
}

/**
 * Sort strings with Python's lexicographic ordering.
 * @param values - strings to sort.
 * @returns a new sorted array.
 */
export function sortedStrings(values: Iterable<string>): string[] {
  return [...values].sort(compareStrings)
}

/**
 * Python `str.strip(chars)` on both ends.
 * @param text - input text.
 * @param chars - characters to strip.
 * @returns the stripped text.
 */
export function stripChars(text: string, chars: string): string {
  let start = 0
  let end = text.length
  while (start < end && chars.includes(text[start] ?? '')) start += 1
  while (end > start && chars.includes(text[end - 1] ?? '')) end -= 1
  return text.slice(start, end)
}

/**
 * Count non-overlapping occurrences of a needle, matching Python `str.count`.
 * @param haystack - text to search.
 * @param needle - text to find.
 * @returns the occurrence count.
 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return Array.from(haystack).length + 1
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
 * Escape all regular-expression metacharacters in a literal string.
 * @param value - literal text.
 * @returns the escaped pattern text.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether a string contains only ASCII code points, like Python `str.isascii`.
 * @param value - text to test.
 * @returns true when every code point is ASCII.
 */
export function isAscii(value: string): boolean {
  for (const character of value) {
    if ((character.codePointAt(0) ?? 0) > 0x7f) return false
  }
  return true
}

/**
 * Last path component without trailing separators, matching Python `Path.name`.
 * @param path - path text.
 * @returns the name, or an empty string for `.` or root.
 */
export function pathName(path: string): string {
  const normalized = normalize(path)
  if (normalized === '.' || normalized === '' || /^[A-Za-z]:[\\/]?$/.test(normalized) || normalized === '/' || normalized === '\\') {
    return ''
  }
  const trimmed = normalized.replace(/[\\/]+$/, '')
  const separator = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return separator >= 0 ? trimmed.slice(separator + 1) : trimmed
}

/**
 * Python `Path.suffix`: the extension of the last path component.
 * @param path - path text.
 * @returns the suffix (including dot), or an empty string.
 */
export function pathSuffix(path: string): string {
  const name = pathName(path)
  if (name.endsWith('.')) return ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return ''
  return name.slice(dot)
}

/**
 * Python `Path.stem`: last component without its suffix.
 * @param path - path text.
 * @returns the stem.
 */
export function pathStem(path: string): string {
  const name = pathName(path)
  const suffix = pathSuffix(path)
  return suffix.length > 0 ? name.slice(0, -suffix.length) : name
}

/**
 * Replace the last path component's suffix like Python `Path.with_suffix`.
 * @param path - path text.
 * @param suffix - new suffix, including the leading dot.
 * @returns the path text with the replaced suffix.
 */
export function withSuffix(path: string, suffix: string): string {
  const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const dir = separator >= 0 ? path.slice(0, separator + 1) : ''
  const name = path.slice(separator + 1)
  const oldSuffix = pathSuffix(name)
  const stem = oldSuffix.length > 0 ? name.slice(0, -oldSuffix.length) : name
  return `${dir}${stem}${suffix}`
}

/**
 * Normalize a path string for display, preserving whether it was relative.
 * @param path - raw path.
 * @returns the normalized path text.
 */
export function displayPath(path: string): string {
  return normalize(path)
}

/**
 * Join path fragments for display while preserving the base's relative/absolute form.
 * @param base - base path text.
 * @param parts - additional path fragments.
 * @returns the normalized joined path text.
 */
export function displayJoin(base: string, ...parts: string[]): string {
  return normalize(join(base, ...parts))
}

/**
 * Resolve a path against the workspace root.
 * @param cwd - workspace root.
 * @param path - absolute or workspace-relative path.
 * @returns the absolute path.
 */
export function resolvePath(cwd: string, path: string): string {
  return resolve(cwd, path)
}

/**
 * Replace known `{name}` placeholders in a template in one pass.
 * Unknown braces are left untouched so literal template text is preserved.
 * @param template - template text.
 * @param values - placeholder values keyed by placeholder name.
 * @returns the substituted text.
 */
export function formatTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const names = Object.keys(values)
  if (names.length === 0) return template
  const pattern = new RegExp(`\\{(${names.map(escapeRegExp).join('|')})\\}`, 'g')
  return template.replace(pattern, (match, name: string) => values[name] ?? match)
}
