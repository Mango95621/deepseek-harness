/**
 * Shared Python-compatibility, path, JSON, file-lock, and glob helpers for the
 * converted sqt-defect-feedback scripts.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-defect-feedback/helpers
 */

/* jscpd:ignore-start */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>


/**
 * Whether a value is a plain JSON object record.
 * @param value - value input.
 * @returns The result.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Coerce a value to a record, returning an empty record for non-objects.
 * @param value - value input.
 * @returns The result.
 */
export function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/**
 * Coerce a value to an array.
 * @param value - value input.
 * @returns The result.
 */
export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Coerce a value to an array of record entries.
 * @param value - value input.
 * @returns The result.
 */
export function asRecords(value: unknown): JsonRecord[] {
  return asArray(value).filter(isRecord)
}

/**
 * Python-style truthiness for JSON values.
 * @param value - value input.
 * @returns The result.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python-style repr of a scalar, list, or object.
 * @param value - value input.
 * @returns The result.
 */
export function pyRepr(value: unknown): string {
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
  if (isRecord(value)) {
    const entries: string[] = []
    for (const [key, item] of Object.entries(value)) entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  return JSON.stringify(value)
}

/**
 * Python-style stringification of a value.
 * @param value - value input.
 * @returns The result.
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
 * Python-style `str(value or fallback)`.
 * @param value - value input.
 * @param fallback - fallback input.
 * @returns The result.
 */
export function pyStrOr(value: unknown, fallback = ''): string {
  return pyTruthy(value) ? pyStr(value) : fallback
}

/**
 * Python-style `int(value)` for JSON scalars.
 * @param value - value input.
 * @returns The result.
 */
export function pyInt(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  }
  throw new TypeError(`int() argument must be a string or a number, not ${pyRepr(value)}`)
}

/**
 * Python-style `json.dumps(value, ensure_ascii=False)` with default separators.
 * @param value - value input.
 * @returns The result.
 */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => pyJsonDumps(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries: string[] = []
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      entries.push(`${JSON.stringify(key)}: ${pyJsonDumps(item)}`)
    }
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/**
 * Python-style `json.dumps(..., ensure_ascii=False, separators=(",", ":"))`.
 * @param value - value input.
 * @returns The result.
 */
export function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => pyJsonCompact(item)).join(',')}]`
  if (isRecord(value)) {
    const entries: string[] = []
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      entries.push(`${JSON.stringify(key)}:${pyJsonCompact(item)}`)
    }
    return `{${entries.join(',')}}`
  }
  return 'null'
}

/**
 * Python-style `json.dumps(..., ensure_ascii=False, sort_keys=True)`.
 * @param value - value input.
 * @returns The result.
 */
export function pyJsonDumpsSorted(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => pyJsonDumpsSorted(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries: string[] = []
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item === undefined) continue
      entries.push(`${JSON.stringify(key)}: ${pyJsonDumpsSorted(item)}`)
    }
    return `{${entries.join(', ')}}`
  }
  return pyJsonDumps(value)
}

/**
 * Format a number with Python's round-half-even fixed-point semantics.
 * @param value - numeric value to format.
 * @param digits - fractional digit count.
 * @returns formatted decimal text.
 */
export function formatFixedPy(value: number, digits: number): string {
  if (!Number.isFinite(value)) return String(value)
  const negative = value < 0
  const abs = Math.abs(value)
  const precision = Math.min(100, Math.max(digits + 25, 25))
  const exact = abs.toFixed(precision)
  const dot = exact.indexOf('.')
  let intPart = dot === -1 ? exact : exact.slice(0, dot)
  const frac = dot === -1 ? '' : exact.slice(dot + 1)
  let kept = frac.slice(0, digits)
  const rest = frac.slice(digits)
  let roundUp = false
  if (rest.length > 0) {
    const first = rest[0] ?? '0'
    if (first > '5') {
      roundUp = true
    } else if (first === '5') {
      if (/[1-9]/.test(rest.slice(1))
        || Number.parseInt(kept.at(-1) ?? '0', 10) % 2 === 1) {
        roundUp = true
      }
    }
  }
  if (roundUp) {
    const chars = [...(intPart + kept)]
    let index = chars.length - 1
    while (index >= 0) {
      const digit = Number.parseInt(chars[index] ?? '0', 10) + 1
      if (digit === 10) {
        chars[index] = '0'
        index -= 1
      } else {
        chars[index] = String(digit)
        break
      }
    }
    if (index < 0) chars.unshift('1')
    const combined = chars.join('')
    intPart = combined.slice(0, combined.length - digits)
    kept = combined.slice(combined.length - digits)
  }
  if (digits > 0) kept = kept.padEnd(digits, '0')
  const body = digits > 0 ? `${intPart || '0'}.${kept}` : (intPart || '0')
  return negative && Number(body) !== 0 ? `-${body}` : body
}

/**
 * Message text from an unknown thrown value.
 * @param error - error input.
 * @returns The result.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Python `str.splitlines()` for CRLF and common Unicode separators.
 * @param text - text input.
 * @returns The result.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Python `str.splitlines()` that keeps a trailing empty line when text ends with a separator.
 * @param text - text input.
 * @returns The result.
 */
export function splitLinesKeepTrailing(text: string): string[] {
  if (text.length === 0) return []
  return text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
}

/**
 * Count non-overlapping occurrences of a substring.
 * @param haystack - haystack input.
 * @param needle - needle input.
 * @returns The result.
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
 * Replace backslashes with forward slashes.
 * @param path - path input.
 * @returns The result.
 */
export function posixPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/**
 * Format a local time as `YYYY-MM-DD HH:MM:SS`.
 * @param date - date input.
 * @returns The result.
 */
export function formatDateTime(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Whether a path exists as a regular file.
 * @param path - path input.
 * @returns The result.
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
 * Whether a path exists as a directory.
 * @param path - path input.
 * @returns The result.
 */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Whether a path exists (file, directory, or other).
 * @param path - path input.
 * @returns The result.
 */
export function pathExists(path: string): boolean {
  return existsSync(path)
}

/**
 * Resolve a path against a base directory unless already absolute.
 * @param cwd - cwd input.
 * @param path - path input.
 * @returns The result.
 */
export function resolveAgainst(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/**
 * File modification time in whole seconds, matching `int(st_mtime)`.
 * @param path - path input.
 * @returns The result.
 */
export function mtimeSeconds(path: string): number {
  return Math.trunc(statSync(path).mtimeMs / 1000)
}

/**
 * Read UTF-8 text, optionally stripping a BOM.
 * @param path - path input.
 * @param stripBom - strip bom input.
 * @returns The result.
 */
export function readText(path: string, stripBom = false): string {
  const raw = readFileSync(path, 'utf8')
  const text = raw.replace(/\r\n?/g, '\n')
  return stripBom && text.startsWith('\uFEFF') ? text.slice(1) : text
}

/**
 * Read UTF-8 text, throwing on invalid byte sequences like Python's default codec.
 * @param path - path input.
 * @returns The result.
 */
export function readTextStrict(path: string): string {
  const buffer = readFileSync(path)
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\r\n?/g, '\n')
}

/**
 * Replace one file atomically through a temporary file in the same directory.
 * @param path - path input.
 * @param text - text input.
 */
export function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = join(
    dirname(path),
    `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

/** Sleep synchronously for lock retry backoff. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/**
 * Run a callback while holding an exclusive lock file.
 * @param lockPath - lock file path.
 * @param action - critical section callback.
 * @returns the callback result.
 */
export function withFileLock<T>(lockPath: string, action: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true })
  let fd = -1
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      sleepSync(10)
    }
  }
  try {
    return action()
  } finally {
    try {
      closeSync(fd)
    } catch (_error) {
      // Closing an already-closed lock descriptor is a no-op.
    }
    try {
      unlinkSync(lockPath)
    } catch (_error) {
      // A concurrently removed lock file is already released.
    }
  }
}

/**
 * Relative posix path under a root, falling back to the posix path string.
 * @param path - target path.
 * @param root - base workspace root.
 * @param cwd - base for relative path/root values.
 * @returns the relative posix path or original posix path when outside root.
 */
export function relativePosix(path: string, root: string, cwd: string): string {
  const absPath = resolveAgainst(cwd, path)
  const absRoot = resolveAgainst(cwd, root)
  const rel = relative(absRoot, absPath)
  if (rel === '') return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return posixPath(rel)
  return posixPath(path)
}

/**
 * Path stem (basename without its final extension), matching `Path.stem`.
 * @param path - path input.
 * @returns The result.
 */
export function pathStem(path: string): string {
  const name = basename(path.replaceAll('\\', '/'))
  const extension = extname(name)
  return extension.length > 0 ? name.slice(0, -extension.length) : name
}

/** Convert one glob segment into an anchored regular expression. */
function segmentRegex(segment: string): RegExp {
  let out = '^'
  let i = 0
  while (i < segment.length) {
    const ch = segment[i] ?? ''
    if (ch === '*') {
      out += '[^/]*'
      i += 1
    } else if (ch === '?') {
      out += '[^/]'
      i += 1
    } else if (ch === '[') {
      const close = segment.indexOf(']', i + 1)
      if (close === -1) {
        out += '\\['
        i += 1
      } else {
        let body = segment.slice(i + 1, close)
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body.replaceAll('\\', '\\\\')}]`
        i = close + 1
      }
    } else {
      out += ch.replace(/[.+^${}()|\\]/g, '\\$&')
      i += 1
    }
  }
  out += '$'
  return new RegExp(out)
}

/** Whether a path segment contains glob syntax. */
function hasGlobMagic(segment: string): boolean {
  return /[*?\[]/.test(segment)
}

/** Recursively walk one glob pattern from an absolute base, returning relative matches. */
function walkSegments(base: string, segments: readonly string[]): { dir: string; rel: string[] }[] {
  type State = { dir: string; rel: string[] }
  let states: State[] = [{ dir: base, rel: [] }]
  for (const segment of segments) {
    const next: State[] = []
    for (const state of states) {
      if (segment === '') continue
      if (segment === '..') {
        next.push({ dir: dirname(state.dir), rel: [...state.rel, '..'] })
        continue
      }
      if (segment === '.') {
        next.push(state)
        continue
      }
      if (segment === '**') {
        const queue: State[] = [state]
        while (queue.length > 0) {
          const current = queue.shift()
          if (current === undefined) break
          next.push(current)
          let entries: Dirent[] = []
          try {
            entries = readdirSync(current.dir, { withFileTypes: true })
          } catch (_error) {
            // Unreadable directories produce no matches.
            continue
          }
          for (const entry of entries) {
            if (entry.isDirectory()) {
              queue.push({ dir: join(current.dir, entry.name), rel: [...current.rel, entry.name] })
            }
          }
        }
        continue
      }
      if (!hasGlobMagic(segment)) {
        const candidate = join(state.dir, segment)
        if (pathExists(candidate)) next.push({ dir: candidate, rel: [...state.rel, segment] })
        continue
      }
      let entries: Dirent[] = []
      try {
        entries = readdirSync(state.dir, { withFileTypes: true })
      } catch (_error) {
        // Non-directories have no matching children.
        continue
      }
      const matcher = segmentRegex(segment)
      for (const entry of entries) {
        if (matcher.test(entry.name)) {
          next.push({ dir: join(state.dir, entry.name), rel: [...state.rel, entry.name] })
        }
      }
    }
    states = next
  }
  return states
}

/** Split a glob pattern into clean path segments. */
function patternSegments(pattern: string): string[] {
  return pattern.replaceAll('\\', '/').split('/').filter(part => part.length > 0 && part !== '.')
}

/**
 * Expand a Python-style glob pattern relative to `cwd`.
 * @param pattern - absolute or relative glob pattern.
 * @param cwd - base directory for relative patterns.
 * @returns sorted matches as posix paths (relative if the pattern is relative).
 */
export function globPaths(pattern: string, cwd: string): string[] {
  const normalized = posixPath(pattern)
  const absolute = isAbsolute(pattern) || /^\/|^[A-Za-z]:\//.test(normalized)
  let base: string
  let rest: string[]
  if (absolute) {
    const root = normalized.startsWith('/') ? '/' : `${normalized.slice(0, 2)}/`
    base = root
    rest = patternSegments(normalized.slice(root.length))
  } else {
    base = cwd
    rest = patternSegments(normalized)
  }
  const states = walkSegments(base, rest)
  return states
    .filter(state => pathExists(state.dir))
    .map(state => (absolute ? posixPath(state.dir) : posixPath(relative(cwd, state.dir))))
    .sort()
}

/**
 * Expand a glob pattern beneath a base path, preserving the base prefix.
 * @param baseRaw - base directory as supplied by the caller.
 * @param pattern - relative pattern (supports `**`).
 * @param cwd - base for relative `baseRaw` values.
 * @returns sorted matches as posix paths shaped like `baseRaw/pattern-match`.
 */
export function globUnder(baseRaw: string, pattern: string, cwd: string): string[] {
  const baseAbsolute = resolveAgainst(cwd, baseRaw)
  const states = walkSegments(baseAbsolute, patternSegments(pattern))
  const matches: string[] = []
  for (const state of states) {
    if (!pathExists(state.dir)) continue
    const rel = relative(baseAbsolute, state.dir)
    const displayBase = baseRaw === '.' ? '' : posixPath(baseRaw).replace(/\/+$/, '')
    if (rel === '') matches.push(displayBase || '.')
    else matches.push(displayBase ? `${displayBase}/${posixPath(rel)}` : posixPath(rel))
  }
  return matches.sort()
}

/**
 * Recursively match files under a base path (Python `Path.rglob`).
 * @param baseRaw - base directory as supplied by the caller.
 * @param pattern - relative file pattern.
 * @param cwd - base for relative `baseRaw` values.
 * @returns sorted matches as posix paths.
 */
export function rglobUnder(baseRaw: string, pattern: string, cwd: string): string[] {
  const prefix = pattern.replaceAll('\\', '/').startsWith('**/') ? '' : '**/'
  return globUnder(baseRaw, `${prefix}${pattern}`, cwd)
}
/* jscpd:ignore-end */
