/**
 * Internal helpers shared by the PC verification scripts: Python-compatible JSON/YAML
 * formatting, path handling, subprocess utilities, and small type guards.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-verify-shared
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  delimiter, dirname, isAbsolute, join, normalize, resolve, sep,
} from 'node:path'

/** Lossless JSON value supported by the converted scripts. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** A JSON object with unknown values, used at parse boundaries. */
export type JsonObject = { [key: string]: unknown }

/** Result of a synchronous subprocess invocation. */
export interface SyncProcessResult {
  /** Process exit status, or null when terminated by a signal or spawn error. */
  status: number | null
  /** Decoded stdout with Python text-mode newline normalization. */
  stdout: string
  /** Decoded stderr with Python text-mode newline normalization. */
  stderr: string
  /** Spawn error when the executable could not be started. */
  error?: Error
}

/** Result of an external ui-autotune detect/diff Python command. */
export interface PythonScriptResult {
  /** Python process return code. */
  returncode: number
  /** Normalized stdout text. */
  stdout: string
  /** Normalized stderr text. */
  stderr: string
}

/**
 * Whether the current runtime is Windows.
 * @returns boolean.
 */
export function isWindows(): boolean {
  return process.platform === 'win32'
}

/**
 * Whether a path is an existing regular file.
 * @param path - Parameter.
 * @returns boolean.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

/**
 * Whether a path is an existing directory.
 * @param path - Parameter.
 * @returns boolean.
 */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    return false
  }
}

/**
 * Narrow an unknown value to a plain JSON-like record.
 * @param value - Parameter.
 * @returns value is JsonObject.
 */
export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python truthiness for values produced by JSON/YAML parsing.
 * @param value - Parameter.
 * @returns boolean.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `int()` decoding with a fallback instead of raising.
 * @param value - Parameter.
 * @param fallback - Parameter.
 * @returns number.
 */
export function pyInt(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Number.isNaN(value) ? fallback : Math.trunc(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return fallback
}

/**
 * Python `round(value, digits)` with banker's rounding near exact halves.
 * @param value - Parameter.
 * @param digits - Parameter.
 * @returns number.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const lower = Math.floor(scaled)
  const diff = scaled - lower
  if (Math.abs(diff - 0.5) < 1e-9) {
    return (lower % 2 === 0 ? lower : lower + 1) / factor
  }
  return Math.round(scaled) / factor
}

/**
 * Python `str()` formatting for values embedded in messages.
 * @param value - Parameter.
 * @returns string.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return pyRepr(value)
}

/**
 * Python `repr()` formatting for lists, dicts, and primitives used in messages.
 * @param value - Parameter.
 * @returns string.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
    return `'${escaped}'`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    return `{${entries.map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return typeof value === 'bigint' ? value.toString() : 'None'
}

/**
 * Format a float like Python's default `str(float)` (integers keep `.0`).
 * @param value - Parameter.
 * @returns string.
 */
export function pyFloatStr(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value)
}

/**
 * Python-style deep equality for enum validation.
 * @param a - Parameter.
 * @param b - Parameter.
 * @returns boolean.
 */
export function pyEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => pyEquals(item, b[index]))
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    return keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && pyEquals(a[key], b[key]))
  }
  return false
}

/**
 * Python escaping for JSON string literals.
 * @param value - Parameter.
 * @param ensureAscii - Parameter.
 * @returns string.
 */
export function pyJsonString(value: string, ensureAscii = true): string {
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
      if (code > 0xffff) {
        const offset = code - 0x10000
        const high = 0xd800 + (offset >> 10)
        const low = 0xdc00 + (offset & 0x3ff)
        out += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`
      } else {
        out += `\\u${code.toString(16).padStart(4, '0')}`
      }
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Options controlling Python-compatible JSON serialization. */
export interface PyJsonOptions {
  /** Escape non-ASCII characters as `\uXXXX` (Python default). */
  ensureAscii?: boolean
  /** Indent width matching `json.dumps(..., indent=N)`. */
  indent?: number
}

/**
 * Serialize a value with Python `json.dumps` spacing and escaping semantics.
 * @param value - Parameter.
 * @param options - Parameter.
 * @returns string.
 */
export function pyJsonDumps(value: unknown, options: PyJsonOptions = {}): string {
  const ensureAscii = options.ensureAscii ?? true
  const indent = options.indent
  const encode = (node: unknown, level: number): string => {
    if (node === null || node === undefined) return 'null'
    if (typeof node === 'string') return pyJsonString(node, ensureAscii)
    if (typeof node === 'boolean') return node ? 'true' : 'false'
    if (typeof node === 'number') {
      if (Number.isNaN(node)) return 'NaN'
      if (node === Infinity) return 'Infinity'
      if (node === -Infinity) return '-Infinity'
      return String(node)
    }
    const pad = indent === undefined ? '' : ' '.repeat(indent * (level + 1))
    const closePad = indent === undefined ? '' : ' '.repeat(indent * level)
    if (Array.isArray(node)) {
      if (node.length === 0) return '[]'
      if (indent === undefined) return `[${node.map(item => encode(item, level)).join(', ')}]`
      return `[\n${node.map(item => `${pad}${encode(item, level + 1)}`).join(',\n')}\n${closePad}]`
    }
    if (typeof node === 'object') {
      const entries = Object.entries(node as JsonObject).filter(([, item]) => item !== undefined)
      if (entries.length === 0) return '{}'
      const pair = (key: string, item: unknown, childLevel: number): string =>
        `${pyJsonString(key, ensureAscii)}: ${encode(item, childLevel)}`
      if (indent === undefined) {
        return `{${entries.map(([key, item]) => pair(key, item, level)).join(', ')}}`
      }
      return `{\n${entries.map(([key, item]) => `${pad}${pair(key, item, level + 1)}`).join(',\n')}\n${closePad}}`
    }
    return 'null'
  }
  return encode(value, 0)
}

/**
 * Python `str.splitlines()` splitting without a trailing empty line.
 * @param text - Parameter.
 * @returns string[].
 */
export function pySplitLines(text: string): string[] {
  if (text === '') return []
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x0d && index + 1 < text.length && text.charCodeAt(index + 1) === 0x0a) {
      parts.push(text.slice(start, index))
      index += 1
      start = index + 1
    } else if (
      code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c
      || (code >= 0x1c && code <= 0x1e) || code === 0x85
      || code === 0x2028 || code === 0x2029
    ) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

/**
 * Normalize CRLF/CR newlines like Python text-mode reads.
 * @param text - Parameter.
 * @returns string.
 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * Read a UTF-8 text file with Python universal-newline translation.
 * @param path - Parameter.
 * @param options - Parameter.
 * @returns string.
 */
export function pyReadText(path: string, options: { utf8Sig?: boolean } = {}): string {
  let text = readFileSync(path).toString('utf8')
  if (options.utf8Sig === true && text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return normalizeNewlines(text)
}

/**
 * Remove characters in `chars` from both ends, matching Python `str.strip(chars)`.
 * @param value - Parameter.
 * @param chars - Parameter.
 * @returns string.
 */
export function trimChars(value: string, chars: string): string {
  let start = 0
  let end = value.length
  while (start < end && chars.includes(value[start] ?? '')) start += 1
  while (end > start && chars.includes(value[end - 1] ?? '')) end -= 1
  return value.slice(start, end)
}

/**
 * Match Python `.strip().strip('"').strip("'")` used by YAML line parsers.
 * @param value - Parameter.
 * @returns string.
 */
export function stripQuotes(value: string): string {
  return trimChars(trimChars(value.trim(), '"'), "'")
}

/**
 * Expand a leading `~` like Python `os.path.expanduser`.
 * @param path - Parameter.
 * @returns string.
 */
export function expandUser(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Resolve a path against a workspace root, never process.cwd().
 * @param cwd - Parameter.
 * @param path - Parameter.
 * @returns string.
 */
export function resolveFrom(cwd: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path)
}

/**
 * Walk upward from `start` looking for a directory containing `project/`.
 * @param start - Parameter.
 * @param maxLevels - Parameter.
 * @returns string.
 */
export function findProjectRoot(start: string, maxLevels = 6): string {
  let current = resolve(start)
  for (let level = 0; level < maxLevels; level += 1) {
    if (isDir(join(current, 'project'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(start)
}

/**
 * Convert a Windows drive path to `/mnt/<drive>/...` for WSL bash.
 * @param path - Parameter.
 * @param windows - Parameter.
 * @returns string.
 */
export function wslPath(path: string, windows = isWindows()): string {
  if (!path) return path
  const value = normalize(path)
  if (!windows) return value.replace(/\\/g, '/')
  if (value.startsWith('/')) return value.replace(/\\/g, '/')
  const match = /^([A-Za-z]):(.*)$/.exec(value)
  if (!match) return value.replace(/\\/g, '/')
  const drive = match[1] ?? ''
  const rest = match[2] ?? ''
  return `/mnt/${drive.toLowerCase()}${rest.replace(/\\/g, '/')}`
}

/**
 * POSIX shell quoting matching Python `shlex.quote`.
 * @param value - Parameter.
 * @returns string.
 */
export function shlexQuote(value: string): string {
  if (value === '') return "''"
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\"'\"'")}'`
}

/**
 * Parse an integer environment variable with a fallback default.
 * @param name - Parameter.
 * @param fallback - Parameter.
 * @returns number.
 */
export function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? fallback : parsed
}

/**
 * Locate an executable on PATH, mirroring Python `shutil.which`.
 * @param command - Parameter.
 * @param envPath - Parameter.
 * @returns string | null.
 */
export function which(command: string, envPath: string | undefined = process.env.PATH): string | null {
  if (!command) return null
  const searchPath = envPath ?? ''
  const directories = searchPath.split(delimiter).map(entry => (entry === '' ? '.' : entry))
  const candidates: string[] = []
  if (isWindows()) {
    const pathExt = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => ext.length > 0)
    const hasExtension = /\.[^\\/]+$/.test(command)
    if (hasExtension) candidates.push(command)
    for (const extension of pathExt) candidates.push(command + extension)
    if (!hasExtension) candidates.push(command)
  } else {
    candidates.push(command)
  }
  for (const directory of directories) {
    for (const candidate of candidates) {
      const full = join(directory, candidate)
      try {
        const stat = statSync(full)
        if (!stat.isFile()) continue
        if (isWindows() || (stat.mode & 0o111) !== 0) return full
      } catch (_error) {
        // Candidate is missing or unreadable; try the next PATH entry.
        continue
      }
    }
  }
  return null
}

/**
 * Decide the Python interpreter used for external ui-autotune engine scripts.
 * @returns string.
 */
export function pythonExecutable(): string {
  const configured = process.env.PYTHON
  if (configured) return configured
  const names = isWindows() ? ['python', 'python3'] : ['python3', 'python']
  for (const name of names) {
    const found = which(name)
    if (found) return found
  }
  return names[0] ?? 'python3'
}

/**
 * Run an external ui-autotune Python script synchronously with UTF-8 output.
 * @param scriptPath - Parameter.
 * @param args - Parameter.
 * @param cwd - Parameter.
 * @returns PythonScriptResult.
 */
export function runPythonScriptSync(
  scriptPath: string,
  args: readonly string[],
  cwd?: string,
): PythonScriptResult {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' }
  const result = spawnSync(pythonExecutable(), [scriptPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const stdout = normalizeNewlines(result.stdout)
  const stderr = normalizeNewlines(result.stderr)
  if (result.error !== undefined) {
    return { returncode: 127, stdout, stderr: result.error.message }
  }
  if (result.status !== null) return { returncode: result.status, stdout, stderr }
  return { returncode: -1, stdout, stderr }
}

/**
 * Run a command synchronously and normalize its text output.
 * @param command - Executable path or shell string.
 * @param args - Arguments.
 * @param options - Spawn options.
 * @returns Status and normalized output.
 */
export function spawnSyncCapture(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeout?: number
    shell?: boolean
  } = {},
): SyncProcessResult {
  const result = spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout,
    shell: options.shell,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: normalizeNewlines(result.stdout),
    stderr: normalizeNewlines(result.stderr),
    ...(result.error === undefined ? {} : { error: result.error }),
  }
}

/**
 * Sleep for a number of milliseconds; an aborted signal ends the sleep early.
 * @param milliseconds - Parameter.
 * @param signal - Parameter.
 */
export function sleepMs(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, milliseconds)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolvePromise()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Sleep for a number of seconds; an aborted signal ends the sleep early.
 * @param seconds - Parameter.
 * @param signal - Parameter.
 */
export function sleepSeconds(seconds: number, signal?: AbortSignal): Promise<void> {
  return sleepMs(seconds * 1000, signal)
}

/**
 * Strip a YAML inline comment outside single/double quotes.
 * @param line - Parameter.
 * @returns string.
 */
export function stripYamlComment(line: string): string {
  let quote: string | null = null
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? ''
    if (quote !== null) {
      if (character === '\\' && quote === '"') {
        index += 1
      } else if (character === quote) {
        quote = null
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '#' && (index === 0 || /\s/.test(line[index - 1] ?? ''))) {
      return line.slice(0, index)
    }
  }
  return line
}

/** Split inline YAML text on top-level commas. */
function splitInlineYaml(text: string): string[] {
  const items: string[] = []
  let depth = 0
  let quote: string | null = null
  let current = ''
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? ''
    if (quote !== null) {
      current += character
      if (character === '\\' && quote === '"') {
        const next = text[index + 1]
        if (next !== undefined) {
          current += next
          index += 1
        }
      } else if (character === quote) {
        quote = null
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      current += character
    } else if (character === '[' || character === '{' || character === '(') {
      depth += 1
      current += character
    } else if (character === ']' || character === '}' || character === ')') {
      depth -= 1
      current += character
    } else if (character === ',' && depth === 0) {
      items.push(current.trim())
      current = ''
    } else {
      current += character
    }
  }
  if (current.trim().length > 0 || text.endsWith(',')) items.push(current.trim())
  return items.filter(item => item.length > 0 || text.trim().length === 0)
}

/** Parse one inline YAML scalar or flow collection. */
function parseInlineYaml(raw: string): unknown {
  const value = raw.trim()
  if (value === '') return null
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner === '') return []
    return splitInlineYaml(inner).map(item => parseInlineYaml(item))
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const inner = value.slice(1, -1).trim()
    if (inner === '') return {}
    const out: JsonObject = {}
    for (const pair of splitInlineYaml(inner)) {
      const colon = findYamlColon(pair)
      if (colon === -1) continue
      const key = unquoteYamlKey(pair.slice(0, colon))
      out[key] = parseInlineYaml(pair.slice(colon + 1))
    }
    return out
  }
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    if (value.startsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
    try {
      return JSON.parse(value)
    } catch (_error) {
      return value.slice(1, -1)
    }
  }
  const lower = value.toLowerCase()
  if (['true', 'yes', 'on'].includes(lower)) return true
  if (['false', 'no', 'off'].includes(lower)) return false
  if (['null', '~'].includes(lower)) return null
  if (/^[+-]?\d+$/.test(value)) return Number.parseInt(value, 10)
  if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || /^[+-]?\d+[eE][+-]?\d+$/.test(value)) {
    return Number(value)
  }
  return value
}

/** Find the first unquoted top-level colon in a YAML mapping entry. */
function findYamlColon(text: string): number {
  let quote: string | null = null
  let depth = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? ''
    if (quote !== null) {
      if (character === '\\' && quote === '"') index += 1
      else if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") quote = character
    else if (character === '[' || character === '{' || character === '(') depth += 1
    else if (character === ']' || character === '}' || character === ')') depth -= 1
    else if (character === ':' && depth === 0) return index
  }
  return -1
}

/** Normalize a YAML mapping key. */
function unquoteYamlKey(raw: string): string {
  const value = raw.trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return String(parseInlineYaml(value))
  }
  return value
}

interface YamlLine {
  indent: number
  text: string
}

/** Parse a block node starting at `index` and return the value plus next index. */
function parseYamlBlock(lines: readonly YamlLine[], index: number, indent: number): [unknown, number] {
  const first = lines[index]
  if (first === undefined) return [null, index]
  if (first.text.startsWith('- ') || first.text === '-') return parseYamlSequence(lines, index, indent)
  return parseYamlMapping(lines, index, indent)
}

/** Parse a YAML sequence at the given indentation. */
function parseYamlSequence(lines: readonly YamlLine[], startIndex: number, indent: number): [unknown[], number] {
  const items: unknown[] = []
  let index = startIndex
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined || line.indent !== indent) break
    if (!(line.text.startsWith('- ') || line.text === '-')) break
    const afterDash = line.text.slice(1)
    const rest = afterDash.trimStart()
    const keyOffset = 1 + (afterDash.length - rest.length)
    index += 1
    if (rest === '') {
      const next = lines[index]
      if (next !== undefined && next.indent > indent) {
        const [value, nextIndex] = parseYamlBlock(lines, index, next.indent)
        items.push(value)
        index = nextIndex
      } else {
        items.push(null)
      }
      continue
    }
    const colon = findYamlColon(rest)
    if (colon !== -1) {
      const keyIndent = indent + keyOffset
      const item: JsonObject = {}
      const [nextIndex, value] = parseYamlEntryValue(lines, index, keyIndent, rest.slice(colon + 1))
      item[unquoteYamlKey(rest.slice(0, colon))] = value
      index = nextIndex
      while (index < lines.length) {
        const continuation = lines[index]
        if (continuation === undefined || continuation.indent !== keyIndent) break
        if (continuation.text.startsWith('- ') || continuation.text === '-') break
        const continuationColon = findYamlColon(continuation.text)
        if (continuationColon === -1) {
          index += 1
          continue
        }
        const [continuationNext, continuationValue] = parseYamlEntryValue(
          lines,
          index + 1,
          keyIndent,
          continuation.text.slice(continuationColon + 1),
        )
        item[unquoteYamlKey(continuation.text.slice(0, continuationColon))] = continuationValue
        index = continuationNext
      }
      items.push(item)
      continue
    }
    items.push(parseInlineYaml(rest))
  }
  return [items, index]
}

/** Parse a value after `key:` and advance past nested lines when needed. */
function parseYamlEntryValue(
  lines: readonly YamlLine[],
  nextIndex: number,
  keyIndent: number,
  rawValue: string,
): [number, unknown] {
  const value = rawValue.trim()
  if (value !== '') return [nextIndex, parseInlineYaml(value)]
  const next = lines[nextIndex]
  if (next !== undefined && next.indent > keyIndent) {
    const [nested, afterNested] = parseYamlBlock(lines, nextIndex, next.indent)
    return [afterNested, nested]
  }
  return [nextIndex, null]
}

/** Parse a YAML mapping at the given indentation. */
function parseYamlMapping(lines: readonly YamlLine[], startIndex: number, indent: number): [JsonObject, number] {
  const out: JsonObject = {}
  let index = startIndex
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined || line.indent !== indent) break
    if (line.text.startsWith('- ') || line.text === '-') break
    const colon = findYamlColon(line.text)
    if (colon === -1) {
      index += 1
      continue
    }
    const key = unquoteYamlKey(line.text.slice(0, colon))
    const [nextIndex, value] = parseYamlEntryValue(lines, index + 1, indent, line.text.slice(colon + 1))
    out[key] = value
    index = nextIndex
  }
  return [out, index]
}

/**
 * Parse the YAML subset used by visual_spec checklists and mask files.
 * @param text - Parameter.
 * @returns unknown.
 */
export function parseSimpleYaml(text: string): unknown {
  const rawLines = pySplitLines(text)
  const lines: YamlLine[] = []
  for (const raw of rawLines) {
    const withoutComment = stripYamlComment(raw).trimEnd()
    if (withoutComment.trim() === '') continue
    if (withoutComment.trimStart().startsWith('---')) continue
    const indent = withoutComment.length - withoutComment.trimStart().length
    lines.push({ indent, text: withoutComment.trim() })
  }
  if (lines.length === 0) return null
  const first = lines[0]
  if (first === undefined) return null
  const [value] = parseYamlBlock(lines, 0, first.indent)
  return value
}

/**
 * Prefix a directory separator if needed (kept for symmetry with path helpers).
 * @returns string.
 */
export function pathSeparator(): string {
  return sep
}
