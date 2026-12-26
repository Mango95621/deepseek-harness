/**
 * Python-compatible scalar, JSON, and path helpers shared by the converted PRD
 * analysis scripts.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/py-compat
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

/** A plain JSON object record. */
export type JsonRecord = Record<string, unknown>

/**
 * Whether a value is a plain JSON object record.
 * @param value - value to inspect.
 * @returns true for non-array object records.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Coerce a value to a JSON record, returning an empty record otherwise.
 * @param value - value to inspect.
 * @returns the record or an empty object.
 */
export function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/**
 * Coerce a value to an array, returning an empty array otherwise.
 * @param value - value to inspect.
 * @returns the array or an empty array.
 */
export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Coerce a value to an array of records, dropping non-record entries.
 * @param value - value to inspect.
 * @returns an array containing only record entries.
 */
export function asRecordArray(value: unknown): JsonRecord[] {
  return asArray(value).filter(isRecord)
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
  if (typeof value === 'number' && Number.isNaN(value)) return true
  return true
}

/**
 * Python `str()` conversion for JSON values.
 * @param value - value to convert.
 * @returns Python-style string form.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return pyRepr(value)
}

/**
 * Python `repr()` rendering for JSON values.
 * @param value - value to render.
 * @returns Python-style repr text.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = ''
    for (const ch of value) {
      const code = ch.codePointAt(0) ?? 0
      if (ch === '\\') out += '\\\\'
      else if (ch === quote) out += `\\${quote}`
      else if (ch === '\n') out += '\\n'
      else if (ch === '\r') out += '\\r'
      else if (ch === '\t') out += '\\t'
      else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
      else out += ch
    }
    return `${quote}${out}${quote}`
  }
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value as JsonRecord)
    return `{${entries.map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(', ')}}`
  }
  if (typeof value === 'symbol') return value.toString()
  return typeof value === 'function' ? '' : 'None'
}

/**
 * Split text using Python `str.splitlines()` rules.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function pySplitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Format the current local time as `YYYY-MM-DD HH:MM:SS`.
 * @returns formatted timestamp.
 */
export function nowTimestamp(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * Serialize a value like Python `json.dumps(..., ensure_ascii=False, indent=n)`.
 * @param value - value to serialize.
 * @param indent - indentation width; 1 or 2 match Python's output layout.
 * @returns JSON text.
 */
export function jsonDumps(value: unknown, indent = 2): string {
  return JSON.stringify(value, null, indent)
}

/**
 * Simulate Python `json.JSONDecoder().raw_decode(text[start:])`.
 * @param text - text containing a JSON value.
 * @param start - index where the JSON value begins (after optional whitespace).
 * @returns parsed value and the index just past the parsed value.
 */
export function rawDecodeJson(text: string, start = 0): [unknown, number] {
  let i = start
  while (i < text.length && /\s/.test(text[i] ?? '')) i += 1
  if (i >= text.length) throw new SyntaxError('raw_decode: expecting value')
  const first = text[i] ?? ''
  let end = i
  if (first === '{' || first === '[') {
    let depth = 0
    let inString = false
    let escaped = false
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j] ?? ''
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === '{' || ch === '[') {
        depth += 1
      } else if (ch === '}' || ch === ']') {
        depth -= 1
        if (depth === 0) {
          end = j + 1
          break
        }
      }
    }
    if (depth !== 0) throw new SyntaxError('raw_decode: unterminated JSON value')
    return [JSON.parse(text.slice(i, end)), end]
  }
  if (first === '"') {
    let escaped = false
    for (let j = i + 1; j < text.length; j += 1) {
      const ch = text[j] ?? ''
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') {
        end = j + 1
        break
      }
    }
    if (end === i) throw new SyntaxError('raw_decode: unterminated string')
    return [JSON.parse(text.slice(i, end)), end]
  }
  end = i
  while (end < text.length && !/[\s,\]}]/.test(text[end] ?? '')) end += 1
  const token = text.slice(i, end)
  if (token.length === 0) throw new SyntaxError('raw_decode: expecting value')
  return [JSON.parse(token), end]
}

/**
 * Python `round()` with half-to-even semantics for exact decimal halves.
 * @param value - number to round.
 * @param digits - decimal digits to keep.
 * @returns rounded number.
 */
export function pyRound(value: number, digits = 0): number {
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  let rounded: number
  if (Math.abs(diff - 0.5) < Number.EPSILON * Math.max(1, Math.abs(scaled))) {
    rounded = floor % 2 === 0 ? floor : floor + 1
  } else {
    rounded = Math.round(scaled)
  }
  return rounded / factor
}

/**
 * Format a number the way Python's `str(float)` does.
 * @param value - numeric value.
 * @returns Python-style float text.
 */
export function pyFloatStr(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  if (Number.isInteger(value) && Math.abs(value) < 1e16) return value.toFixed(1)
  return String(value)
}

/**
 * Format a number with a fixed number of decimal digits like Python's `f"{v:.Nf}"`.
 * @param value - numeric value.
 * @param digits - decimal digits.
 * @returns formatted text.
 */
export function pyFixed(value: number, digits: number): string {
  return value.toFixed(digits)
}

/**
 * Format a ratio as a Python-style percentage.
 * @param value - ratio value (`0.6` → `60%`).
 * @param digits - decimal digits in the percent form.
 * @returns percentage text including `%`.
 */
export function pyPercent(value: number, digits = 0): string {
  return `${(value * 100).toFixed(digits)}%`
}

const PY_WORD_BOUNDARY = '(?:(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_])|(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_]))'

/**
 * Compile a Python-flavored regex with Unicode-aware `\b`, `\w`, and `\W` semantics.
 * @param pattern - regex source written for Python `re`.
 * @param flags - JS regex flags (the `u` flag is added automatically).
 * @returns compiled regular expression.
 */
export function pyRegExp(pattern: string, flags = ''): RegExp {
  const transformed = pattern
    .replace(/\\b/g, PY_WORD_BOUNDARY)
    .replace(/\[\\w/g, '[\\p{L}\\p{N}_')
    .replace(/\[\\W/g, '[^\\p{L}\\p{N}_')
    .replace(/\\w/g, '[\\p{L}\\p{N}_]')
    .replace(/\\W/g, '[^\\p{L}\\p{N}_]')
    .replace(/\\-/g, '\\x2d')
  const finalFlags = flags.includes('u') ? flags : `${flags}u`
  return new RegExp(transformed, finalFlags)
}

/**
 * Extract the message text from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a UTF-8 text file with Python universal-newline translation.
 * @param path - file path.
 * @param ignoreErrors - drop invalid UTF-8 sequences instead of replacing them.
 * @returns file text with `\n` line endings.
 */
export function readUtf8(path: string, ignoreErrors = false): string {
  const buffer = readFileSync(path)
  let text: string
  if (ignoreErrors) {
    text = new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  } else {
    text = buffer.toString('utf8')
  }
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Convert Windows separators to forward slashes.
 * @param value - path text.
 * @returns normalized path text.
 */
export function normalizePath(value: string): string {
  return value.replaceAll('\\', '/')
}

/**
 * Python `os.path.basename` for either separator style.
 * @param value - path text.
 * @returns final path segment.
 */
export function posixBasename(value: string): string {
  return basename(normalizePath(value))
}

/**
 * Decode percent escapes the way Python `urllib.parse.unquote` does.
 * @param text - encoded text.
 * @returns decoded text.
 */
export function pyUnquote(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (chunk) => {
    const bytes = Buffer.from(chunk.replaceAll('%', ''), 'hex')
    return bytes.toString('utf8')
  })
}

/**
 * Python `str.strip()` for the common whitespace set.
 * @param text - text to trim.
 * @returns trimmed text.
 */
export function pyStrip(text: string): string {
  return text.trim()
}

/**
 * Python `int()`-style parsing for numeric values.
 * @param value - value to coerce.
 * @param fallback - fallback when conversion fails.
 * @returns parsed integer.
 */
export function toInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return fallback
}

/**
 * Python `float()`-style parsing for numeric values.
 * @param value - value to coerce.
 * @param fallback - fallback when conversion fails.
 * @returns parsed number.
 */
export function toFloat(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

/**
 * Python `int(x)` erroring conversion used where original code expects failures.
 * @param value - value to coerce.
 * @returns numeric integer.
 */
export function pyInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  }
  throw new Error(`invalid literal for int(): ${pyRepr(value)}`)
}

/** Alias of {@link pyInt} used by converted helpers expecting a strict integer parser. */
export const pyIntStrict = pyInt

/**
 * Python `float(x)` erroring conversion.
 * @param value - value to coerce.
 * @returns number.
 */
export function pyFloat(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const parsed = Number(value.trim())
    if (!Number.isNaN(parsed)) return parsed
  }
  throw new Error(`could not convert string to float: ${pyRepr(value)}`)
}

/**
 * Python `dict.pop(key, default)` helper that preserves insertion order.
 * @param record - record to mutate.
 * @param key - key to remove.
 * @param fallback - value returned when absent.
 * @returns removed value or fallback.
 */
export function pyPop(record: JsonRecord, key: string, fallback?: unknown): unknown {
  if (Object.hasOwn(record, key)) {
    const value = record[key]
    Reflect.deleteProperty(record, key)
    return value
  }
  return fallback
}

/**
 * Format a Python-style `or` chain over records.
 * @param value - possibly missing value.
 * @param fallback - replacement value.
 * @returns fallback when the value is falsy.
 */
export function orDefault(value: unknown, fallback: unknown): unknown {
  return pyTruthy(value) ? value : fallback
}

/**
 * Slice by Unicode code points like Python string indexing.
 * @param text - source text.
 * @param start - start code point.
 * @param end - optional end code point (exclusive).
 * @returns sliced text.
 */
export function pySlice(text: string, start: number, end?: number): string {
  return Array.from(text).slice(start, end).join('')
}

/**
 * Count code points like Python `len(str)`.
 * @param text - source text.
 * @returns code point length.
 */
export function pyLen(text: string): number {
  return Array.from(text).length
}

/**
 * Python `str.format` for simple `{name}` placeholders with safe fallback.
 * @param template - template text.
 * @param values - placeholder values.
 * @returns rendered text; unknown placeholders are left untouched.
 */
export function pyFormat(template: string, values: JsonRecord): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    if (!Object.hasOwn(values, key)) return match
    return pyStr(values[key])
  })
}
