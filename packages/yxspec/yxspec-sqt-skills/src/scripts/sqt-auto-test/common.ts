/**
 * Shared Python-compatible helpers for the converted sqt-auto-test scripts:
 * path formatting, JSON file IO, Python-style scalar formatting, subprocess
 * execution, recursive file walking, and timestamps.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/common
 */

import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ScriptResult } from '../../types.ts'

/** Plain JSON object used by the converted runner payloads. */
export type JsonObject = Record<string, unknown>

/**
 * Check whether a value is a plain JSON object.
 * @param value - candidate value.
 * @returns true when the value is a non-null, non-array object.
 */
export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a property only when it exists on the record (mirrors dict.get key presence).
 * @param record - source object.
 * @param key - property name.
 * @returns the stored value, or undefined when absent.
 */
export function ownValue(record: JsonObject, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

/**
 * Read a property with a fallback for absent keys while preserving explicit nulls.
 * @param record - source object.
 * @param key - property name.
 * @param fallback - value returned when the key is absent.
 * @returns the stored value or the fallback.
 */
export function valueOr(record: JsonObject, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/**
 * Normalize an unknown value to an array, mirroring `value or []`.
 * @param value - candidate value.
 * @returns the original array or an empty array.
 */
export function arrayOrEmpty(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Normalize an unknown value to a JSON object.
 * @param value - candidate value.
 * @returns the original object or an empty object.
 */
export function recordOrEmpty(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

/**
 * Convert leading backslashes to forward slashes (Python `_posix`).
 * @param value - path text.
 * @returns POSIX-style path text.
 */
export function pyPosix(value: string): string {
  return value.replaceAll('\\', '/')
}

/**
 * Join path segments with pathlib-like absolute override semantics and return POSIX text.
 * @param first - first segment.
 * @param rest - remaining segments.
 * @returns joined POSIX-style path.
 */
export function joinPathLike(first: string, ...rest: string[]): string {
  let result = first
  for (const part of rest) {
    if (isAbsolute(part)) result = part
    else if (result.length === 0) result = part
    else result = join(result, part)
  }
  return pyPosix(result)
}

/**
 * Resolve a path against the script workspace root.
 * @param cwd - workspace root.
 * @param path - absolute or relative path.
 * @returns absolute path.
 */
export function resolveFrom(cwd: string, path: string): string {
  return resolve(cwd, path)
}

/**
 * Read a UTF-8 text file, stripping a leading UTF-8 BOM like `utf-8-sig`.
 * @param path - absolute file path.
 * @returns decoded text without BOM.
 */
export function readTextSig(path: string): string {
  const text = readFileSync(path, 'utf8')
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

/**
 * Read a UTF-8 text file without stripping a BOM.
 * @param path - absolute file path.
 * @returns decoded text.
 */
export function readTextUtf8(path: string): string {
  return readFileSync(path, 'utf8')
}

/**
 * Load a payload JSON file, returning an empty object when missing or unparsable.
 * @param path - absolute or relative payload path.
 * @param cwd - workspace root for relative paths.
 * @returns the loaded object or `{}`.
 */
export function loadOutPayload(path: string, cwd: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(readTextUtf8(resolveFrom(cwd, path)))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Missing, unreadable, or malformed status files start from an empty payload.
    return {}
  }
}

/**
 * Ensure a payload field is an object and return it.
 * @param parent - containing payload.
 * @param key - field name.
 * @returns the existing object or a newly assigned one.
 */
export function ensureRecordField(parent: JsonObject, key: string): JsonObject {
  const existing = parent[key]
  if (isRecord(existing)) return existing
  const created: JsonObject = {}
  parent[key] = created
  return created
}

/**
 * Ensure a payload field is an array and return it.
 * @param parent - containing payload.
 * @param key - field name.
 * @returns the existing array or a newly assigned one.
 */
export function ensureArrayField(parent: JsonObject, key: string): unknown[] {
  const existing = parent[key]
  if (Array.isArray(existing)) return existing
  const created: unknown[] = []
  parent[key] = created
  return created
}

/**
 * Write pretty JSON without a trailing newline, creating parent directories.
 * @param path - absolute or relative output path.
 * @param cwd - workspace root for relative paths.
 * @param value - JSON-serializable value.
 */
export function writeJsonFile(path: string, cwd: string, value: unknown): void {
  const target = resolveFrom(cwd, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(value, null, 2), 'utf8')
}

/**
 * Serialize pretty JSON exactly as printed by the original scripts.
 * @param value - JSON-serializable value.
 * @returns indented JSON text.
 */
export function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/**
 * Python truthiness for JSON-like values.
 * @param value - value to inspect.
 * @returns true when Python `if value` would be true.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (value instanceof Set || value instanceof Map) return value.size > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Convert a JSON-like value with Python `int()` truncation semantics.
 * @param value - value to convert.
 * @param fallback - result when conversion is impossible.
 * @returns integer value.
 */
export function toInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return fallback
}

/**
 * Python-style round-half-to-even for a requested number of decimal digits.
 * @param value - number to round.
 * @param digits - decimal digits.
 * @returns rounded number.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  let rounded: number
  if (diff > 0.5) rounded = floor + 1
  else if (diff < 0.5) rounded = floor
  else rounded = floor % 2 === 0 ? floor : floor + 1
  return rounded / factor
}

/** Render one string as Python `repr` does. */
function stringRepr(value: string): string {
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
 * Python-style `repr` for JSON-compatible values.
 * @param value - value to render.
 * @returns Python repr text.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') return stringRepr(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (value instanceof Set) return pySetRepr(value)
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${stringRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  return 'None'
}

/**
 * Python-style `repr` for a set of values.
 * @param values - set values.
 * @returns Python set repr text.
 */
export function pySetRepr(values: Iterable<unknown>): string {
  const items = [...values].map(item => pyRepr(item))
  if (items.length === 0) return 'set()'
  return `{${items.join(', ')}}`
}

/**
 * Python-style `repr` for a list of strings.
 * @param items - list items.
 * @returns bracketed repr text.
 */
export function pyList(items: readonly string[]): string {
  return `[${items.map(item => stringRepr(item)).join(', ')}]`
}

/**
 * Python-style `str()` for JSON-compatible values.
 * @param value - value to stringify.
 * @returns Python string representation.
 */
export function pyStr(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value) || isRecord(value) || value instanceof Set) return pyRepr(value)
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `[Function ${value.name}]`
  return Object.prototype.toString.call(value)
}

/**
 * Python-style string formatting for float values (`3` renders as `3.0`).
 * @param value - numeric value.
 * @returns Python float text.
 */
export function pyFloatStr(value: number): string {
  if (Object.is(value, -0)) return '-0.0'
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/**
 * Escape a literal string for use inside a JavaScript regular expression.
 * @param value - literal text.
 * @returns escaped pattern text.
 */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Replace every literal occurrence without interpreting `$` replacement patterns.
 * @param text - source text.
 * @param search - literal needle.
 * @param replacement - literal replacement.
 * @returns replaced text.
 */
export function literalReplace(text: string, search: string, replacement: string): string {
  if (search.length === 0) return text
  return text.split(search).join(replacement)
}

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
 * Split text into lines preserving trailing `\n` terminators after universal-newline
 * translation, matching Python text-mode `readlines()`.
 * @param text - text to split.
 * @returns lines that retain their trailing newline when present.
 */
export function readLinesKeepEnds(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n|\r/g, '\n')
  const parts = normalized.split('\n')
  const trailing = normalized.endsWith('\n')
  if (trailing) parts.pop()
  return parts.map((part, index) => (trailing || index < parts.length - 1 ? `${part}\n` : part))
}

/**
 * Format a local timestamp as `YYYY-MM-DD HH:MM:SS`.
 * @param date - date to format.
 * @returns formatted timestamp.
 */
export function formatStamp(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Format a local timestamp as `YYMMDD-HHMMSS` for trace backups.
 * @param date - date to format.
 * @returns compact local timestamp.
 */
export function formatCompactStamp(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getFullYear() % 100)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * Format a local time as `HH:MM:SS`.
 * @param date - date to format.
 * @returns formatted time.
 */
export function formatHms(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Convert an arbitrary thrown value to a readable message.
 * @param error - caught value.
 * @returns error message text.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Check whether a path exists and is a regular file.
 * @param path - absolute path.
 * @returns true for files.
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
 * Check whether a path exists and is a directory.
 * @param path - absolute path.
 * @returns true for directories.
 */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Inspect a path's stat safely.
 * @param path - absolute path.
 * @returns stat result, or null when inaccessible.
 */
export function statOrNull(path: string): Stats | null {
  try {
    return statSync(path)
  } catch (_error) {
    // Missing or unreadable paths have no stat.
    return null
  }
}

/**
 * Recursively list files under a directory in top-down walk order.
 * @param root - root directory.
 * @returns absolute file paths.
 */
export function walkFiles(root: string): string[] {
  const files: string[] = []
  const visit = (directory: string): void => {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories are skipped like os.walk's onerror default.
      return
    }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  visit(root)
  return files
}

/**
 * Resolve the Python interpreter used for external business modules.
 * @returns interpreter command name.
 */
export function pythonCommand(): string {
  return process.env['YXSPEC_PYTHON']
    ?? process.env['PYTHON']
    ?? (process.platform === 'win32' ? 'python' : 'python3')
}

/** Options accepted by {@link runCommand}. */
export interface CommandOptions {
  /** Working directory for the child process. */
  cwd?: string
  /** Environment passed to the child process. */
  env?: NodeJS.ProcessEnv
  /** Timeout in seconds; zero or omitted means no timeout. */
  timeoutSeconds?: number
  /** Text written to stdin. */
  input?: string
}

/** Captured result of one synchronous child command. */
export interface CommandResult {
  /** Exit code, or 127/124 for spawn failure/timeout. */
  rc: number
  /** Captured stdout text. */
  stdout: string
  /** Captured stderr text. */
  stderr: string
  /** Whether the executable could not be found. */
  notFound: boolean
  /** Whether the timeout expired. */
  timedOut: boolean
  /** Spawn error text when the process could not start. */
  error: string
}

/**
 * Spawn a child process and resolve once it has started or failed.
 * @param command - executable path or name.
 * @param args - argument vector.
 * @param options - spawn options.
 * @returns spawned child process handle.
 */
export function spawnProcessReady(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): Promise<ChildProcess> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, options)
    const cleanup = (): void => {
      child.off('spawn', onSpawn)
      child.off('error', onError)
    }
    const onSpawn = (): void => {
      cleanup()
      resolvePromise(child)
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

/**
 * Executes a command synchronously with a timeout budget and UTF-8 capture.
 * @param cmd - command vector.
 * @param options - cwd, environment, timeout, and stdin options.
 * @returns captured exit code, streams, and error flags.
 */
export function runCommand(cmd: readonly string[], options: CommandOptions = {}): CommandResult {
  const executable = cmd[0] ?? ''
  if (executable.length === 0) {
    return { rc: 127, stdout: '', stderr: '', notFound: true, timedOut: false, error: 'empty command' }
  }
  const result = spawnSync(executable, cmd.slice(1), {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutSeconds === undefined || options.timeoutSeconds <= 0
      ? undefined
      : options.timeoutSeconds * 1000,
    input: options.input,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (result.error !== undefined) {
    const code = 'code' in result.error ? String(result.error.code) : ''
    if (code === 'ENOENT') {
      return { rc: 127, stdout, stderr: stderr || '命令不可执行', notFound: true, timedOut: false, error: result.error.message }
    }
    if (code === 'ETIMEDOUT') {
      return { rc: 124, stdout, stderr, notFound: false, timedOut: true, error: result.error.message }
    }
    return {
      rc: result.status ?? 1,
      stdout,
      stderr: stderr || result.error.message,
      notFound: false,
      timedOut: false,
      error: result.error.message,
    }
  }
  return {
    rc: result.status ?? -1,
    stdout,
    stderr,
    notFound: false,
    timedOut: false,
    error: '',
  }
}

/**
 * Sleep asynchronously for a duration.
 * @param milliseconds - delay duration.
 * @param signal - optional abort signal.
 * @returns promise resolved after the delay.
 */
export async function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return
  if (signal === undefined) {
    await delay(milliseconds)
    return
  }
  await delay(milliseconds, undefined, { signal })
}

/**
 * Normalize a path for case-insensitive dedupe like `os.path.normcase`.
 * @param path - path text.
 * @returns normalized path text.
 */
export function normcasePath(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('/', '\\').toLowerCase() : path
}

/** Directory entry with absolute and display paths. */
export interface SubdirectoryEntry {
  /** Absolute directory path used for IO. */
  abs: string
  /** POSIX display path derived from the caller's argument. */
  display: string
}

/**
 * Find the newest subdirectory under a root, preserving relative display paths.
 * @param rootDisplay - root directory path as supplied by the caller.
 * @param cwd - workspace root for relative resolution.
 * @returns newest directory entry, or null when none exists.
 */
export function latestSubdirectory(rootDisplay: string, cwd: string): SubdirectoryEntry | null {
  if (rootDisplay.length === 0) return null
  const rootAbs = resolve(cwd, rootDisplay)
  if (!isDirectory(rootAbs)) return null
  let entries: Array<{ name: string; isDirectory(): boolean }>
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true })
  } catch (_error) {
    return null
  }
  let chosen: { name: string; mtime: number; abs: string } | null = null
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const abs = resolve(rootAbs, entry.name)
    const stat = statOrNull(abs)
    if (stat === null) continue
    if (chosen === null || stat.mtimeMs > chosen.mtime) {
      chosen = { name: entry.name, mtime: stat.mtimeMs, abs }
    }
  }
  if (chosen === null) return null
  return { abs: chosen.abs, display: joinPathLike(rootDisplay, chosen.name) }
}

/**
 * Validate the mutually exclusive --latest/--file log selection.
 * @param latest - whether --latest was supplied.
 * @param file - optional explicit log file path.
 * @returns error message text, or null when the selection is valid.
 */
export function validateLogSelection(latest: boolean | undefined, file: string | undefined): string | null {
  if (latest === true && file !== undefined) {
    return 'error: argument --file: not allowed with argument --latest'
  }
  if (latest !== true && (file === undefined || file.length === 0)) {
    return 'error: one of the arguments --latest --file is required'
  }
  return null
}

/** Shared argument-key parameter schemas used by profile and selector-route scripts. */
export const SHARED_KEY_PARAMETER_SCHEMAS = {
  deviceKey: {
    type: 'string',
    default: 'device',
    description: 'Argument key for --device.',
  },
  imeiKey: {
    type: 'string',
    default: 'imei',
    description: 'Argument key for --imei.',
  },
  mcpBaseKey: {
    type: 'string',
    default: 'mcp_base',
    description: 'Argument key for --mcp-base.',
  },
  relayKey: {
    type: 'string',
    default: 'relay_host',
    description: 'Argument key for --relay-host.',
  },
} as const

/** Initial state for runner scripts that mutate one status payload. */
export interface StatusRunState {
  /** Loaded status payload. */
  payload: JsonObject
  /** Payload stats object. */
  stats: JsonObject
  /** Accumulated blocking issues. */
  issues: string[]
  /** Accumulated warnings. */
  warnings: string[]
}

/**
 * Load a status payload and initialize its common runner fields.
 * @param out - status JSON path as supplied by the caller.
 * @param cwd - workspace root.
 * @returns initialized payload, stats, issues, and warnings.
 */
export function initializeStatusRun(out: string, cwd: string): StatusRunState {
  const payload = loadOutPayload(out, cwd)
  return {
    payload,
    stats: ensureRecordField(payload, 'stats'),
    issues: [],
    warnings: [],
  }
}

/** Metadata written by {@link finalizeStatusRun}. */
export interface StatusRunMeta {
  /** Step identifier stored in the payload. */
  step: string
  /** Phase name stored in the payload. */
  phase: string
  /** Status output path as supplied by the caller. */
  out: string
  /** Workspace root. */
  cwd: string
}

/**
 * Write the shared runner status fields and persist the payload.
 * @param payload - mutable status payload.
 * @param issues - collected blocking issues.
 * @param warnings - collected warnings.
 * @param meta - step, phase, output path, and workspace root.
 * @returns script result with exit code, pretty JSON, and payload data.
 */
export function finalizeStatusRun(
  payload: JsonObject,
  issues: readonly string[],
  warnings: readonly string[],
  meta: StatusRunMeta,
): ScriptResult {
  const rc = issues.length > 0 ? 1 : 0
  payload['step'] = meta.step
  payload['phase'] = meta.phase
  payload['rc'] = rc
  payload['ok'] = issues.length === 0
  payload['issues'] = [...issues]
  payload['warnings'] = [...warnings]
  payload['updated_at'] = formatStamp()
  writeJsonFile(meta.out, meta.cwd, payload)
  return { exitCode: rc, output: prettyJson(payload), data: payload }
}

/** Default device_config.json template matching the checked-in skill template. */
export const DEFAULT_DEVICE_CONFIG: JsonObject = {
  _注释: {
    CHIP_MODEL: '芯片型号，用于 LogviewCmd 解码（须匹配 tools/LogviewCmd/Decode/<CHIP_MODEL>/ 目录名）',
    AT_PORT: 'AT口COM编号（如74代表COM74）。由端口自动检测模块自动更新，通常无需手动修改',
    LOG_PORT: '日志口COM编号。由端口自动检测模块自动更新，通常无需手动修改（设备日志采集技能 采集用）',
    MODEM_PORT: 'Modem口COM编号。由端口自动检测模块自动更新，通常无需手动修改',
    DOWNLOAD_TOOL: 'DownloadShell.exe 路径。首次运行自动搜索并写入，后续复用（设备烧录技能 刷写用）',
    LOG_TOOL: 'LogviewCmd.exe 路径。设备日志采集技能 已自包含于 skill tools/LogviewCmd/，通常无需手填',
    LOG_MAX_SECONDS: '日志采集最大超时秒数（仅一次性采集模式；cat_log.py 后台常驻不触发）',
    LOG_FILTERS: '日志过滤关键字列表（OR关系）。仅过滤采集模式使用；cat_log.py 全量采集、search_log.py 事后检索均不用',
    ALLBINS_DIR: '编译产物目录（含 ap_loginfo.info / loginfo.info），用于同步 LogviewCmd 解码符号文件',
    USB_PORT_MAP: 'USB设备MI接口号映射表。key格式：VID_PID（大写十六进制），value：mi_at/mi_log/mi_modem对应接口号。首次AT探测后自动写入，换电脑COM口变化后仍能自动定位',
  },
  CHIP_MODEL: '',
  AT_PORT: null,
  LOG_PORT: null,
  MODEM_PORT: null,
  DOWNLOAD_TOOL: '',
  LOG_TOOL: '',
  LOG_MAX_SECONDS: 60,
  LOG_FILTERS: ['[26]'],
  ALLBINS_DIR: '',
  USB_PORT_MAP: {},
}

/**
 * Locate a device_config.json template in the sibling or vendored flash skill.
 * @param projectRoot - resolved project root.
 * @param cwd - workspace root.
 * @returns template path, or null when no template file exists.
 */
export function findDeviceConfigTemplate(projectRoot: string, cwd: string): string | null {
  const candidates = [
    resolve(projectRoot, '..', '设备烧录技能', 'config', 'device_config.json'),
    resolve(projectRoot, '设备烧录技能', 'config', 'device_config.json'),
    resolve(projectRoot, 'vendor', '设备烧录技能', 'config', 'device_config.json'),
    resolve(cwd, 'yxspec-skills', 'yxspec', '设备烧录技能', 'config', 'device_config.json'),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return null
}
