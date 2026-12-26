/**
 * Shared Python-compatibility, path, JSON, and subprocess helpers for the
 * converted sqt-script-gen scripts.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/helpers
 */

/* jscpd:ignore-start */

import { createHash } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  type Dirent,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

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
 * Python-style dict/list repr using the original insertion order.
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
 * Python-style `json.dumps(value, ensure_ascii=False)` separators.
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
 * Python-style `str(float)` for messages such as `90.0`.
 * @param value - value input.
 * @returns The result.
 */
export function pyFloatStr(value: number): string {
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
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
 * Python `" ".join(text.split())` whitespace collapse.
 * @param text - text input.
 * @returns The result.
 */
export function collapseWhitespace(text: string): string {
  return text.trim().split(/\s+/u).join(' ')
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
  throw new TypeError(`invalid literal for int(): ${pyRepr(value)}`)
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
 * Join path segments and normalize to posix separators.
 * @param parts - parts input.
 * @returns The result.
 */
export function posixJoin(...parts: string[]): string {
  return posixPath(join(...parts))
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
 * Resolve a possibly relative path against a base directory.
 * @param cwd - cwd input.
 * @param path - path input.
 * @returns The result.
 */
export function resolveAgainst(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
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
 * Read a file's SHA-256 digest as lowercase hex.
 * @param text - text input.
 * @returns The result.
 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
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
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? ''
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
        // `**` matches zero or more directory levels.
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
  const matches: string[] = []
  for (const state of states) {
    if (!pathExists(state.dir)) continue
    if (absolute) {
      matches.push(posixPath(state.dir))
    } else {
      matches.push(posixPath(relative(cwd, state.dir)))
    }
  }
  return matches.sort()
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

/** Result of one external command invocation. */
export interface SpawnOutcome {
  /** Process exit code, 127 when executable is missing, or 124 on timeout. */
  rc: number
  /** Captured stdout decoded as UTF-8. */
  stdout: string
  /** Captured stderr decoded as UTF-8. */
  stderr: string
  /** Whether the executable was missing. */
  missing: boolean
  /** Whether the timeout elapsed. */
  timedOut: boolean
}

/**
 * Run one external command synchronously with a timeout in seconds.
 * @param argv - command and arguments; an empty vector reports a missing executable.
 * @param cwd - working directory.
 * @param timeout - timeout in seconds.
 * @param missingMessage - optional message template for a missing executable.
 * @returns captured outcome with Python-compatible 127/124 codes.
 */
export function spawnCommand(
  argv: readonly string[],
  cwd: string,
  timeout: number,
  missingMessage?: (command: string) => string,
): SpawnOutcome {
  const command = argv[0] ?? ''
  if (command.length === 0) {
    return {
      rc: 127,
      stdout: '',
      stderr: missingMessage ? missingMessage(command) : `可执行缺失（禁止替代实现）: ${command}`,
      missing: true,
      timedOut: false,
    }
  }
  const result = spawnSync(command, argv.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: timeout * 1000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
  if (result.error !== undefined) {
    if (errorCode === 'ENOENT') {
      return {
        rc: 127,
        stdout: '',
        stderr: missingMessage ? missingMessage(command) : `可执行缺失（禁止替代实现）: ${command}`,
        missing: true,
        timedOut: false,
      }
    }
    if (errorCode === 'ETIMEDOUT') {
      return {
        rc: 124,
        stdout: '',
        stderr: `超时（>${timeout}s）: ${argv.join(' ')}`,
        missing: false,
        timedOut: true,
      }
    }
    return {
      rc: 1,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: result.error.message,
      missing: false,
      timedOut: false,
    }
  }
  return {
    rc: result.status ?? -1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    missing: false,
    timedOut: false,
  }
}

/**
 * Return the base name of a path without platform surprises.
 * @param path - path input.
 * @returns The result.
 */
export function baseName(path: string): string {
  return basename(path.replaceAll('\\', '/'))
}

/**
 * Join a path and return the separator used by the platform.
 * @param parts - parts input.
 * @returns The result.
 */
export function platformJoin(...parts: string[]): string {
  return sep === '/' ? parts.join('/') : join(...parts)
}
/* jscpd:ignore-end */
