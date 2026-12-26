/**
 * Shared runtime helpers for the converted YXSpec initialization scripts:
 * repository-root discovery, timestamps, durations, Python-compatible JSON
 * serialization and emission, and a YAML-subset parser.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/core/yxspec-common
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ScriptResult } from '../types.ts'

/** Options controlling Python-compatible JSON serialization. */
export interface PyJsonOptions {
  /** Escape non-ASCII code points like Python `ensure_ascii=True` (default false). */
  ensureAscii?: boolean
  /** Indentation width; omitted or null emits Python's single-line separators. */
  indent?: number | null
}

/** A JSON-like object record. */
export type JsonRecord = Record<string, unknown>

/**
 * Whether a value is a non-array object record.
 * @param value - value to inspect.
 * @returns true for plain object records.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python-style truthiness for JSON values.
 * @param value - value to test.
 * @returns true when Python would treat the value as truthy.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Extract a readable message from a thrown value.
 * @param error - thrown value.
 * @returns message text.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Whether a path exists as a directory.
 * @param path - filesystem path.
 * @returns true for an existing directory.
 */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/**
 * Whether a path exists as a file.
 * @param path - filesystem path.
 * @returns true for an existing regular file.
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
 * Walk up from `start` (falling back to `cwd`) to the first directory holding
 * `project/` or `.gitmodules`.
 * @param start - starting path; defaults to `cwd` when empty.
 * @param cwd - caller workspace root used when `start` is omitted.
 * @returns resolved repository root, or the starting path when none qualifies.
 */
export function findRepoRoot(start?: string, cwd?: string): string {
  const base = start !== undefined && start.length > 0 ? start : cwd
  if (base === undefined || base.length === 0) return ''
  const cur = resolve(base)
  let candidate = cur
  for (;;) {
    if (isDirectory(join(candidate, 'project')) || isFile(join(candidate, '.gitmodules'))) {
      return candidate
    }
    const parent = dirname(candidate)
    if (parent === candidate) break
    candidate = parent
  }
  return cur
}

/** Format a two-digit number with a leading zero. */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Current local timestamp in `YYYY-MM-DD HH:MM:SS` form.
 * @returns formatted timestamp.
 */
export function now(): string {
  const date = new Date()
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/**
 * Derive a session identifier from a timestamp.
 * @param ts - timestamp string.
 * @returns `S`-prefixed identifier with separators rewritten.
 */
export function sessionIdFrom(ts: string): string {
  return `S${ts.replaceAll('-', '').replaceAll(':', '').replaceAll(' ', '-')}`
}

/** Parse a `YYYY-MM-DD HH:MM:SS` wall-clock timestamp into milliseconds. */
function parseTimestamp(value: string): number {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(value)
  if (match === null) throw new Error(`invalid timestamp: ${value}`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const millis = Date.UTC(year, month - 1, day, hour, minute, second)
  if (Number.isNaN(millis)) throw new Error(`invalid timestamp: ${value}`)
  return millis
}

/**
 * Format the elapsed time between two timestamps as `Xh Ym Zs`, omitting
 * zero hour and minute prefixes.
 * @param tStart - starting `YYYY-MM-DD HH:MM:SS` timestamp.
 * @param tEnd - ending `YYYY-MM-DD HH:MM:SS` timestamp.
 * @returns elapsed duration text.
 */
export function duration(tStart: string, tEnd: string): string {
  const seconds = Math.trunc((parseTimestamp(tEnd) - parseTimestamp(tStart)) / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds - hours * 3600) / 60)
  const secs = seconds - Math.floor(seconds / 60) * 60
  let out = `${hours}h ${minutes}m ${secs}s`
  if (out.startsWith('0h ')) out = out.slice(3)
  if (out.startsWith('0m ')) out = out.slice(3)
  return out.length > 0 ? out : '0s'
}

/* jscpd:ignore-start -- Python-compatible string, scalar, and JSON helpers. */

/**
 * Python-style `str()` conversion for scalar and JSON values.
 * @param value - value to convert.
 * @returns Python-style string representation.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value) || isRecord(value)) return pyRepr(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name}>`
  return ''
}

/** Render one string as Python `repr` does. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let output = quote
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') output += '\\\\'
    else if (character === quote) output += `\\${quote}`
    else if (character === '\n') output += '\\n'
    else if (character === '\r') output += '\\r'
    else if (character === '\t') output += '\\t'
    else if (code < 0x20 || code === 0x7f) output += `\\x${code.toString(16).padStart(2, '0')}`
    else output += character
  }
  return `${output}${quote}`
}

/**
 * Python-style `repr()` for scalar and JSON values.
 * @param value - value to render.
 * @returns Python-style representation.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return pyReprString(value)
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${pyReprString(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name}>`
  return ''
}

/**
 * Split text with Python `str.splitlines()` semantics.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function pySplitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Python whitespace characters removed by `str.rstrip()`. */
const PY_WHITESPACE_TAIL = /[\t\n\v\f\r \x1c-\x1f\x85\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u

/**
 * Strip trailing Python whitespace from text.
 * @param text - text to trim.
 * @returns text without trailing whitespace.
 */
export function pyRstrip(text: string): string {
  return text.replace(PY_WHITESPACE_TAIL, '')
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

/** Escape every code point outside printable ASCII in serialized JSON. */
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
    const entries = Object.entries(value as JsonRecord)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${pyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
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

/**
 * Format a byte size as Python `f"{size / 1024:.1f}"` (half-even tenths).
 * @param size - size in bytes, normally an integer.
 * @returns size in kilobytes with one decimal.
 */
export function formatSizeKb(size: number): string {
  if (Number.isSafeInteger(size) && Math.abs(size) <= Math.floor(Number.MAX_SAFE_INTEGER / 10)) {
    const negative = size < 0
    const scaled = Math.abs(size) * 10
    let tenths = Math.floor(scaled / 1024)
    const remainder = scaled - tenths * 1024
    if (remainder * 2 > 1024 || (remainder * 2 === 1024 && tenths % 2 === 1)) tenths += 1
    const sign = negative && tenths !== 0 ? '-' : ''
    return `${sign}${Math.floor(tenths / 10)}.${tenths % 10}`
  }
  return size.toFixed(1)
}

/**
 * Normalize a path string to a POSIX-style display path, dropping `.` segments.
 * @param value - path string as supplied by a caller.
 * @returns normalized display path.
 */
export function displayPosix(value: string): string {
  const posix = value.replaceAll('\\', '/')
  const absolute = posix.startsWith('/')
  const out: string[] = []
  for (const part of posix.split('/')) {
    if (part === '' || part === '.') continue
    out.push(part)
  }
  if (out.length === 0) return absolute ? '/' : '.'
  const joined = out.join('/')
  return absolute ? `/${joined}` : joined
}

/** Separator used when joining display paths. */
const DISPLAY_SEP = '/'

/**
 * Join display path segments with POSIX separators.
 * @param parts - path segments.
 * @returns normalized display path.
 */
export function displayJoin(...parts: string[]): string {
  return displayPosix(parts.filter(part => part.length > 0).join(DISPLAY_SEP))
}

/**
 * Emit a single-line or pretty-printed Python-compatible JSON payload.
 * @param obj - payload object to print.
 * @param asJson - pretty-print with two-space indentation when true.
 * @param rc - process-style exit code.
 * @returns script result carrying the printed JSON and structured payload.
 */
export function emit(obj: JsonRecord, asJson = false, rc = 0): ScriptResult {
  const output = pyJsonDumps(obj, { ensureAscii: false, indent: asJson ? 2 : null })
  return { exitCode: rc, output, data: obj }
}

/* jscpd:ignore-end -- Python-compatible string, scalar, and JSON helpers. */

/* jscpd:ignore-start -- Minimal YAML subset parser for project config files. */

/** One YAML line with its indentation and comment-stripped content. */
interface YamlLine {
  raw: string
  indent: number
  content: string
  blank: boolean
}

/** Mutable cursor over parsed YAML lines. */
interface YamlState {
  index: number
}

/** Count leading spaces of a YAML line. */
function yamlIndent(raw: string): number {
  let count = 0
  while (count < raw.length && raw[count] === ' ') count += 1
  return count
}

/** Remove a YAML comment outside single/double quotes. */
function stripYamlComment(raw: string): string {
  let single = false
  let double = false
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] ?? ''
    if (single) {
      if (char === "'") {
        if (raw[index + 1] === "'") index += 1
        else single = false
      }
    } else if (double) {
      if (char === '\\') index += 1
      else if (char === '"') double = false
    } else if (char === "'") {
      single = true
    } else if (char === '"') {
      double = true
    } else if (char === '#' && (index === 0 || /\s/.test(raw[index - 1] ?? ''))) {
      return raw.slice(0, index)
    }
  }
  return raw
}

/** Split YAML text into lines retaining whitespace for block scalars. */
function splitYamlLines(text: string): YamlLine[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  const out: YamlLine[] = []
  for (const raw of normalized.split('\n')) {
    const indent = yamlIndent(raw)
    const content = stripYamlComment(raw.slice(indent)).trim()
    out.push({ raw, indent, content, blank: content.length === 0 })
  }
  return out
}

/** Advance past blank lines, comments, and document markers. */
function skipYamlIgnorable(lines: readonly YamlLine[], state: YamlState): void {
  for (;;) {
    const line = lines[state.index]
    if (line === undefined) return
    if (!line.blank) {
      if (!(line.indent === 0 && (line.content === '---' || line.content === '...'))) return
    }
    state.index += 1
  }
}

/** Parse a YAML double-quoted literal including surrounding quotes. */
function parseYamlDoubleQuoted(literal: string): string {
  const body = literal.slice(1, -1)
  let out = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] ?? ''
    if (char !== '\\') {
      out += char
      continue
    }
    index += 1
    const escaped = body[index]
    if (escaped === undefined) {
      out += '\\'
      break
    }
    if (escaped === 'n') out += '\n'
    else if (escaped === 'r') out += '\r'
    else if (escaped === 't') out += '\t'
    else if (escaped === 'b') out += '\b'
    else if (escaped === 'f') out += '\f'
    else if (escaped === 'v') out += '\v'
    else if (escaped === '0') out += '\0'
    else if (escaped === '"') out += '"'
    else if (escaped === '\\') out += '\\'
    else if (escaped === '/') out += '/'
    else if (escaped === ' ' || escaped === '_') out += ' '
    else if (escaped === 'x' || escaped === 'u' || escaped === 'U') {
      const width = escaped === 'x' ? 2 : escaped === 'u' ? 4 : 8
      const hex = body.slice(index + 1, index + 1 + width)
      if (hex.length === width && /^[0-9a-fA-F]+$/.test(hex)) {
        const code = Number.parseInt(hex, 16)
        if (code <= 0x10ffff) out += String.fromCodePoint(code)
        index += width
      } else {
        out += escaped
      }
    } else {
      out += escaped
    }
  }
  return out
}

/** Parse a single- or double-quoted YAML scalar literal. */
function parseYamlQuoted(literal: string): string {
  if (literal.startsWith("'") && literal.endsWith("'") && literal.length >= 2) {
    return literal.slice(1, -1).replaceAll("''", "'")
  }
  if (literal.startsWith('"') && literal.endsWith('"') && literal.length >= 2) {
    return parseYamlDoubleQuoted(literal)
  }
  return literal
}

/** Parse a plain YAML scalar into null, boolean, number, or string. */
function parseYamlPlainScalar(text: string): unknown {
  const value = text.trim()
  if (value === '' || value === '~') return null
  const lower = value.toLowerCase()
  if (lower === 'null') return null
  if (['true', 'yes', 'y', 'on'].includes(lower)) return true
  if (['false', 'no', 'n', 'off'].includes(lower)) return false
  if (/^[+-]?(?:0|[1-9][0-9_]*)$/.test(value)) return Number.parseInt(value.replaceAll('_', ''), 10)
  if (/^0x[0-9a-fA-F_]+$/.test(value)) return Number.parseInt(value.replaceAll('_', '').slice(2), 16)
  if (/^0o[0-7_]+$/.test(value)) return Number.parseInt(value.replaceAll('_', '').slice(2), 8)
  if (/^0b[01_]+$/.test(value)) return Number.parseInt(value.replaceAll('_', '').slice(2), 2)
  if (/^[+-]?(?:(?:\d[\d_]*\.\d*|\.\d+)(?:[eE][+-]?\d+)?|\d[\d_]*[eE][+-]?\d+)$/.test(value)) {
    const parsed = Number(value.replaceAll('_', ''))
    if (!Number.isNaN(parsed)) return parsed
  }
  if (/^[+-]?\.(?:inf|Inf|INF)$/.test(value)) return value.startsWith('-') ? -Infinity : Infinity
  if (/^\.(?:nan|NaN|NAN)$/.test(value)) return Number.NaN
  return value
}

/** Find the index of the next YAML key/value colon outside quotes. */
function yamlKeyColon(content: string): number {
  let single = false
  let double = false
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index] ?? ''
    if (single) {
      if (char === "'") {
        if (content[index + 1] === "'") index += 1
        else single = false
      }
    } else if (double) {
      if (char === '\\') index += 1
      else if (char === '"') double = false
    } else if (char === "'") {
      single = true
    } else if (char === '"') {
      double = true
    } else if (char === ':' && (index + 1 === content.length || /\s/.test(content[index + 1] ?? ''))) {
      return index
    }
  }
  return -1
}

/** Split a YAML mapping line into key and raw value. */
function splitYamlKeyValue(content: string): { key: string; rest: string } | null {
  const colon = yamlKeyColon(content)
  if (colon === -1) return null
  const keyText = content.slice(0, colon).trim()
  let key = keyText
  if (keyText.length >= 2 && ((keyText.startsWith("'") && keyText.endsWith("'"))
    || (keyText.startsWith('"') && keyText.endsWith('"')))) {
    key = parseYamlQuoted(keyText)
  }
  return { key, rest: content.slice(colon + 1).trim() }
}

/** Whether a YAML content line begins a block sequence item. */
function isYamlSequenceStart(content: string): boolean {
  return content === '-' || content.startsWith('- ')
}

/** Whether double quotes are balanced inside a literal. */
function doubleQuoteClosed(literal: string): boolean {
  let closed = false
  for (let index = 1; index < literal.length; index += 1) {
    const char = literal[index] ?? ''
    if (char === '\\') index += 1
    else if (char === '"' && index === literal.length - 1) closed = true
  }
  return closed
}

/** Whether single quotes are balanced inside a literal. */
function singleQuoteClosed(literal: string): boolean {
  const body = literal.slice(1)
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] !== "'") continue
    if (body[index + 1] === "'") {
      index += 1
      continue
    }
    return index === body.length - 1
  }
  return false
}

/** Parse a flow collection or scalar starting at the cursor. */
function parseYamlFlow(text: string, start = 0): unknown {
  let index = start
  const skip = (): void => {
    while (index < text.length && /\s/.test(text[index] ?? '')) index += 1
  }
  const readQuoted = (): string => {
    const quote = text[index] ?? ''
    const begin = index
    index += 1
    for (; index < text.length; index += 1) {
      const char = text[index] ?? ''
      if (quote === '"' && char === '\\') {
        index += 1
        continue
      }
      if (char === quote) {
        if (quote === "'" && text[index + 1] === "'") {
          index += 1
          continue
        }
        index += 1
        break
      }
    }
    return parseYamlQuoted(text.slice(begin, index))
  }
  const parseValue = (): unknown => {
    skip()
    const char = text[index]
    if (char === '[') {
      index += 1
      const items: unknown[] = []
      skip()
      if (text[index] === ']') {
        index += 1
        return items
      }
      for (;;) {
        items.push(parseValue())
        skip()
        const delimiter = text[index]
        if (delimiter === ',') {
          index += 1
          continue
        }
        if (delimiter === ']') {
          index += 1
          break
        }
        break
      }
      return items
    }
    if (char === '{') {
      index += 1
      const object: JsonRecord = {}
      skip()
      if (text[index] === '}') {
        index += 1
        return object
      }
      for (;;) {
        skip()
        let key: string
        if (text[index] === "'" || text[index] === '"') {
          key = readQuoted()
        } else {
          const begin = index
          while (index < text.length) {
            const current = text[index] ?? ''
            if (current === ':' || current === ',' || current === '}') break
            index += 1
          }
          key = text.slice(begin, index).trim()
        }
        skip()
        if (text[index] === ':') index += 1
        const value = parseValue()
        object[key] = value
        skip()
        const delimiter = text[index]
        if (delimiter === ',') {
          index += 1
          continue
        }
        if (delimiter === '}') {
          index += 1
          break
        }
        break
      }
      return object
    }
    if (char === "'" || char === '"') return readQuoted()
    const begin = index
    while (index < text.length) {
      const current = text[index] ?? ''
      if (current === ',' || current === ']' || current === '}') break
      index += 1
    }
    return parseYamlPlainScalar(text.slice(begin, index))
  }
  return parseValue()
}

/** Read a YAML scalar value possibly spanning continuation lines. */
function readYamlScalarValue(
  rest: string,
  lines: readonly YamlLine[],
  state: YamlState,
  keyIndent: number,
): unknown {
  if (rest.startsWith("'") || rest.startsWith('"')) {
    const quote = rest.startsWith("'") ? "'" : '"'
    let literal = rest
    for (;;) {
      const closed = quote === "'" ? singleQuoteClosed(literal) : doubleQuoteClosed(literal)
      if (closed || state.index >= lines.length) break
      const next = lines[state.index]
      if (next === undefined) break
      state.index += 1
      literal += ` ${next.content}`
    }
    return parseYamlQuoted(literal)
  }
  if (rest.startsWith('[') || rest.startsWith('{')) {
    let combined = rest
    let depth = 0
    const scan = (text: string): void => {
      let quote: string | null = null
      let single = false
      for (let index = 0; index < text.length; index += 1) {
        const char = text[index] ?? ''
        if (single) {
          if (char === "'") {
            if (text[index + 1] === "'") index += 1
            else single = false
          }
          continue
        }
        if (quote !== null) {
          if (quote === '"' && char === '\\') index += 1
          else if (char === quote) quote = null
          continue
        }
        if (char === "'") {
          single = true
          continue
        }
        if (char === '"') {
          quote = char
          continue
        }
        if (char === '[' || char === '{') depth += 1
        else if (char === ']' || char === '}') depth -= 1
      }
    }
    scan(rest)
    while (depth > 0 && state.index < lines.length) {
      const next = lines[state.index]
      if (next === undefined) break
      state.index += 1
      combined += ` ${next.content}`
      scan(` ${next.content}`)
    }
    return parseYamlFlow(combined)
  }
  let combined = rest
  let blankPending = false
  while (state.index < lines.length) {
    const next = lines[state.index]
    if (next === undefined) break
    if (next.blank) {
      const after = lines[state.index + 1]
      if (after === undefined || after.blank || after.indent <= keyIndent) break
      blankPending = true
      state.index += 1
      continue
    }
    if (next.indent <= keyIndent || isYamlSequenceStart(next.content)) break
    if (next.content.startsWith('-') && next.content.length > 1 && !next.content.startsWith('- ')) break
    if (splitYamlKeyValue(next.content) !== null) break
    combined += blankPending ? `\n${next.content}` : ` ${next.content}`
    blankPending = false
    state.index += 1
  }
  return parseYamlPlainScalar(combined)
}

/** Read a literal or folded block scalar following a mapping key. */
function readYamlBlockScalar(
  indicator: string,
  lines: readonly YamlLine[],
  state: YamlState,
  keyIndent: number,
): string {
  const block: string[] = []
  let baseIndent = Number.POSITIVE_INFINITY
  while (state.index < lines.length) {
    const line = lines[state.index]
    if (line === undefined) break
    if (line.raw.trim() === '') {
      block.push('')
      state.index += 1
      continue
    }
    if (line.indent <= keyIndent) break
    baseIndent = Math.min(baseIndent, line.indent)
    block.push(line.raw)
    state.index += 1
  }
  while (block.length > 0 && (block.at(-1) ?? '').trim() === '') block.pop()
  if (!Number.isFinite(baseIndent)) baseIndent = keyIndent + 1
  const contentLines = block.map(line => (line.trim() === '' ? '' : line.slice(Math.min(line.length, baseIndent))))
  let text = ''
  if (indicator.startsWith('>')) {
    for (const part of contentLines) {
      if (part === '') text += '\n'
      else text += (text === '' || text.endsWith('\n') ? '' : ' ') + part
    }
  } else {
    text = contentLines.join('\n')
  }
  if (!indicator.endsWith('-') && text !== '') text += '\n'
  return text
}

/** Assign one mapping entry, reading nested blocks or scalars. */
function assignYamlKeyValue(
  object: JsonRecord,
  key: string,
  rest: string,
  lines: readonly YamlLine[],
  state: YamlState,
  keyIndent: number,
): void {
  if (rest === '') {
    skipYamlIgnorable(lines, state)
    const next = lines[state.index]
    if (next !== undefined
      && (next.indent > keyIndent || (next.indent === keyIndent && isYamlSequenceStart(next.content)))) {
      object[key] = parseYamlBlock(lines, state, next.indent)
      return
    }
    object[key] = null
    return
  }
  if (/^[|>][+-]?$/.test(rest)) {
    object[key] = readYamlBlockScalar(rest, lines, state, keyIndent)
    return
  }
  object[key] = readYamlScalarValue(rest, lines, state, keyIndent)
}

/** Parse a YAML mapping block at the requested indentation. */
function parseYamlMapping(lines: readonly YamlLine[], state: YamlState, indent: number): JsonRecord {
  const object: JsonRecord = {}
  for (;;) {
    skipYamlIgnorable(lines, state)
    const line = lines[state.index]
    if (line === undefined || line.indent !== indent || isYamlSequenceStart(line.content)) break
    const entry = splitYamlKeyValue(line.content)
    if (entry === null) throw new Error(`invalid YAML mapping line: ${line.raw}`)
    state.index += 1
    assignYamlKeyValue(object, entry.key, entry.rest, lines, state, indent)
  }
  return object
}

/** Parse a YAML sequence block at the requested indentation. */
function parseYamlSequence(lines: readonly YamlLine[], state: YamlState, indent: number): unknown[] {
  const items: unknown[] = []
  for (;;) {
    skipYamlIgnorable(lines, state)
    const line = lines[state.index]
    if (line === undefined || line.indent !== indent || !isYamlSequenceStart(line.content)) break
    const afterDash = line.content.slice(1)
    const leadingSpaces = afterDash.length - afterDash.trimStart().length
    const rest = afterDash.trimStart()
    const itemIndent = indent + 1 + leadingSpaces
    state.index += 1
    if (rest === '') {
      skipYamlIgnorable(lines, state)
      const next = lines[state.index]
      if (next !== undefined && next.indent > indent) items.push(parseYamlBlock(lines, state, next.indent))
      else items.push(null)
      continue
    }
    const entry = splitYamlKeyValue(rest)
    if (entry === null) {
      items.push(readYamlScalarValue(rest, lines, state, indent))
      continue
    }
    const object: JsonRecord = {}
    assignYamlKeyValue(object, entry.key, entry.rest, lines, state, itemIndent)
    skipYamlIgnorable(lines, state)
    const next = lines[state.index]
    if (next !== undefined && next.indent > indent && !isYamlSequenceStart(next.content)) {
      const more = parseYamlMapping(lines, state, next.indent)
      for (const [moreKey, moreValue] of Object.entries(more)) object[moreKey] = moreValue
    }
    items.push(object)
  }
  return items
}

/** Parse a YAML block at the current line indentation. */
function parseYamlBlock(lines: readonly YamlLine[], state: YamlState, indent: number): unknown {
  skipYamlIgnorable(lines, state)
  const line = lines[state.index]
  if (line === undefined || line.indent < indent) return null
  if (isYamlSequenceStart(line.content)) return parseYamlSequence(lines, state, line.indent)
  return parseYamlMapping(lines, state, line.indent)
}

/**
 * Parse a YAML subset covering block mappings, sequences, flow collections,
 * quoted scalars, and block scalars.
 * @param text - YAML source text.
 * @returns parsed mapping, sequence, scalar, or null.
 */
export function parseYamlSubset(text: string): unknown {
  const lines = splitYamlLines(text)
  const state: YamlState = { index: 0 }
  skipYamlIgnorable(lines, state)
  const first = lines[state.index]
  if (first === undefined) return null
  return parseYamlBlock(lines, state, first.indent)
}

/**
 * Read and parse a YAML file into a record, returning null when missing,
 * unreadable, malformed, or not a mapping.
 * @param path - YAML file path.
 * @returns parsed mapping, or null.
 */
export function readYamlRecord(path: string): JsonRecord | null {
  if (!existsSync(path)) return null
  try {
    const parsed = parseYamlSubset(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    // Malformed YAML degrades to absent configuration.
    return null
  }
}

/* jscpd:ignore-end -- Minimal YAML subset parser for project config files. */
