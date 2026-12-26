/**
 * Shared Python-compatibility helpers for the converted product-skill scripts:
 * filesystem, globbing, path containment, timestamp, array, and JSON/repr formatting.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-arch/helpers
 */

import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  errorMessage as sharedErrorMessage,
  isRecord as sharedIsRecord,
  pyJsonDumps as sharedPyJsonDumps,
  pyRepr as sharedPyRepr,
  pySplitLines,
  pyStr as sharedPyStr,
  pyTruthy as sharedPyTruthy,
} from '../../core/yxspec-common.ts'
import type { JsonRecord } from '../../core/yxspec-common.ts'
import type { ScriptResult } from '../../types.ts'

export type { JsonRecord }

/**
 * Message text from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return sharedErrorMessage(error)
}

/**
 * Whether a value is a non-array object record.
 * @param value - value to inspect.
 * @returns true for a plain record.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return sharedIsRecord(value)
}

/**
 * Python-style truthiness for parsed JSON and frontmatter values.
 * @param value - value to inspect.
 * @returns true when Python would treat the value as truthy.
 */
export function pyTruthy(value: unknown): boolean {
  return sharedPyTruthy(value)
}

/**
 * Python-style `repr` for strings, arrays, records, and scalars.
 * @param value - value to render.
 * @returns the Python repr text.
 */
export function pyRepr(value: unknown): string {
  return sharedPyRepr(value)
}

/**
 * Python-style `str` for scalars and containers.
 * @param value - value to stringify.
 * @returns the Python string form.
 */
export function pyStr(value: unknown): string {
  return sharedPyStr(value)
}

/**
 * Render a boolean as Python's `True`/`False`.
 * @param value - boolean to render.
 * @returns the Python boolean text.
 */
export function pyBool(value: boolean): string {
  return value ? 'True' : 'False'
}

/**
 * Render a list as Python's bracketed repr.
 * @param items - list items.
 * @returns the Python list text.
 */
export function pyList(items: readonly unknown[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/**
 * Render a tuple as Python's parenthesized repr.
 * @param items - tuple items.
 * @returns the Python tuple text.
 */
export function pyTuple(items: readonly unknown[]): string {
  const body = items.map(item => pyRepr(item)).join(', ')
  return items.length === 1 ? `(${body},)` : `(${body})`
}

/**
 * Serialize a value like `json.dumps(value, ensure_ascii=False)`.
 * @param value - value to serialize.
 * @param indent - indentation width; omit for Python's compact separators.
 * @returns the JSON text.
 */
export function pyJsonDumps(value: unknown, indent?: number): string {
  return sharedPyJsonDumps(value, indent === undefined ? {} : { indent })
}

/**
 * Whether a path exists and is a regular file.
 * @param path - path to test.
 * @returns true for an existing file.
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
 * Whether a path exists and is a directory.
 * @param path - path to test.
 * @returns true for an existing directory.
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
 * Read a file as UTF-8 text.
 * @param path - file path.
 * @returns the file text.
 */
export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/**
 * Write UTF-8 text, creating parent directories as needed.
 * @param path - destination path.
 * @param text - text to write.
 */
export function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/**
 * Match a glob pattern, mirroring `glob.glob`.
 * @param pattern - glob pattern, relative to cwd or absolute.
 * @param cwd - directory for relative patterns.
 * @returns matching paths in sorted order.
 */
export function globPaths(pattern: string, cwd?: string): string[] {
  if (pattern.length === 0) return []
  const useCwd = cwd !== undefined && !isAbsolute(pattern)
  if (!/[*?[]/.test(pattern)) {
    const target = useCwd ? resolve(cwd, pattern) : pattern
    return existsSync(target) ? [pattern] : []
  }
  try {
    const found = useCwd ? globSync(pattern, { cwd }) : globSync(pattern)
    return [...found].sort()
  } catch (_error) {
    // Invalid or inaccessible patterns match nothing.
    return []
  }
}

/**
 * Recursively list regular files below a directory.
 * @param root - directory to walk.
 * @returns sorted absolute file paths.
 */
export function walkFiles(root: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Missing or unreadable directories contribute no files.
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!entry.isSymbolicLink()) visit(full)
        continue
      }
      if (entry.isFile()) out.push(full)
    }
  }
  visit(root)
  return out.sort()
}

/**
 * Format local time as `YYYY-MM-DD HH:MM:SS`.
 * @returns the formatted timestamp.
 */
export function nowStamp(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/**
 * Convert backslashes to forward slashes.
 * @param path - path text.
 * @returns POSIX-style path text.
 */
export function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/**
 * Lexical `Path.is_relative_to` check.
 * @param path - candidate path.
 * @param root - root path.
 * @returns true when path is root or below it.
 */
export function isBelow(path: string | null, root: string | null): boolean {
  if (path === null || root === null) return false
  const rel = relative(root, path)
  return rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
}

/**
 * Whether two paths are equal or one contains the other.
 * @param left - first path.
 * @param right - second path.
 * @returns true when the paths overlap.
 */
export function pathsOverlap(left: string, right: string): boolean {
  return left === right || isBelow(left, right) || isBelow(right, left)
}

/**
 * Strip matching outer quote characters like Python `str.strip("\"'")`.
 * @param value - quoted text.
 * @returns the unquoted text.
 */
export function stripQuotes(value: string): string {
  return value.replace(/^["']+/, '').replace(/["']+$/, '')
}

/**
 * Split text using Python `str.splitlines()` rules.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function splitLines(text: string): string[] {
  return pySplitLines(text)
}

/**
 * Split text using Python `str.splitlines(keepends=True)` rules.
 * @param text - text to split.
 * @returns lines with their line terminators retained.
 */
export function splitLinesKeepEnds(text: string): string[] {
  const out: string[] = []
  let start = 0
  let index = 0
  while (index < text.length) {
    const character = text[index]
    if (character === '\r') {
      index += text[index + 1] === '\n' ? 2 : 1
      out.push(text.slice(start, index))
      start = index
      continue
    }
    if (character !== undefined && '\n\v\f\x1c\x1d\x1e\x85\u2028\u2029'.includes(character)) {
      index += 1
      out.push(text.slice(start, index))
      start = index
      continue
    }
    index += 1
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

/**
 * Read an object field with Python `.get(key, fallback)` semantics for missing keys.
 * @param obj - object to read.
 * @param key - field name.
 * @param fallback - value used only when the key is absent.
 * @returns the stored value or the fallback.
 */
export function getDefault(obj: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : fallback
}

/**
 * Basename without the final extension, matching `Path(name).stem`.
 * @param name - file name or path.
 * @returns the stem.
 */
export function pathStem(name: string): string {
  const base = basename(name)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return base
  return base.slice(0, dot)
}

/**
 * Copy a JSON array into a typed `unknown[]` without spreading `any`.
 * @param value - value that may be an array.
 * @returns a shallow copy of the array, or an empty array.
 */
export function toUnknownArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  return value.map((item: unknown) => item)
}

/**
 * Build a failed script result with Python-compact JSON output.
 * @param payload - structured failure payload.
 * @param exitCode - process-style exit code.
 * @returns script result with JSON output and data.
 */
export function failureResult(payload: unknown, exitCode = 1): ScriptResult {
  return { exitCode, output: pyJsonDumps(payload), data: payload }
}

/**
 * Read `spec_id` from a yxspec.json config file, defaulting to `unknown`.
 * @param cwd - workspace root.
 * @param specConfig - config path relative to the workspace or absolute.
 * @returns the raw spec_id value or `unknown`.
 */
export function readSpecIdConfig(cwd: string, specConfig: string): unknown {
  const parsed: unknown = JSON.parse(readText(resolve(cwd, specConfig)))
  return isRecord(parsed) ? getDefault(parsed, 'spec_id', 'unknown') : 'unknown'
}

/**
 * Run the cr-close stub probe and write cr-close-status.json.
 * @param specsDir - specs directory as provided by the caller.
 * @param out - status JSON output path.
 * @param cwd - workspace root.
 * @param includeArchDocs - whether to include architecture document paths.
 * @returns script result carrying the probe summary.
 */
export function runStubProbe(
  specsDir: string,
  out: string,
  cwd: string,
  includeArchDocs: boolean,
): ScriptResult {
  const scan = scanImpactStubs(specsDir, cwd, includeArchDocs)
  const skip = scan.pending.length === 0
  const base = {
    pending: scan.pending,
    pending_count: scan.pending.length,
    done_count: scan.done.length,
    skip,
  }
  const result = includeArchDocs ? { ...base, arch_docs: scan.archDocs } : base
  const outPath = resolve(cwd, out)
  mkdirSync(dirname(outPath) || '.', { recursive: true })
  writeFileSync(outPath, JSON.stringify({ ...result, checked_at: nowStamp() }, null, 2), 'utf8')
  return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Find the anchor-template YAML in the first configured directory that has one.
 * @param anchorDirs - discovery directories in priority order.
 * @param anchorPrefix - preferred filename prefix (empty selects the first sorted hit).
 * @param cwd - workspace root for relative paths.
 * @returns the selected template path, or an empty string when none matches.
 */
export function findAnchorTemplate(
  anchorDirs: readonly string[],
  anchorPrefix: string,
  cwd: string,
): string {
  const prefix = anchorPrefix.trim()
  for (const directory of anchorDirs) {
    if (!directory || !isDir(resolve(cwd, directory))) continue
    const hits = globPaths(join(directory, '*-anchor-template.yaml'), cwd)
      .filter(file => !file.includes('.bak') && !basename(file).startsWith('_'))
      .sort()
    if (hits.length > 0) {
      const preferred = prefix.length > 0
        ? hits.find(file => basename(file).startsWith(prefix))
        : undefined
      return preferred ?? hits[0] ?? ''
    }
  }
  return ''
}

/** Read frontmatter `status` from a stub, defaulting to `pending` on failure. */
function readFrontmatterStatus(path: string): string {
  let head: string
  try {
    head = readFileSync(path, 'utf8').slice(0, 2048)
  } catch (_error) {
    // Missing or unreadable stubs are treated as pending so nothing is skipped.
    return 'pending'
  }
  if (!head.startsWith('---')) return 'pending'
  const end = head.indexOf('\n---', 3)
  const block = head.slice(3, end > 0 ? end : head.length)
  for (const line of splitLines(block)) {
    if (line.trim().startsWith('status:')) {
      const value = stripQuotes(line.slice(line.indexOf(':') + 1).trim())
      return value || 'pending'
    }
  }
  return 'pending'
}

/** One pending or done impact stub descriptor. */
export interface ImpactStubEntry {
  /** Stub path relative to the workspace. */
  path: string
  /** Frontmatter status from the stub. */
  status: string
}

/** Result of scanning CR impact stubs under a specs directory. */
export interface ImpactStubScan {
  /** Stubs still pending. */
  pending: ImpactStubEntry[]
  /** Stubs already done or carrying another status. */
  done: ImpactStubEntry[]
  /** Architecture documents when requested. */
  archDocs: string[]
}

/**
 * Scan CR impact stubs and optionally architecture documents under a specs directory.
 * @param specsDirDisplay - specs directory as provided by the caller.
 * @param cwd - workspace root for relative paths.
 * @param includeArchDocs - whether to list `sys-arch-*.md` documents.
 * @returns pending/done stub descriptors and optional architecture docs.
 */
export function scanImpactStubs(
  specsDirDisplay: string,
  cwd: string,
  includeArchDocs: boolean,
): ImpactStubScan {
  const stubs = globPaths(join(specsDirDisplay, 'cr-*', 'cr-*-impact.md'), cwd).sort()
  const pending: ImpactStubEntry[] = []
  const done: ImpactStubEntry[] = []
  for (const stub of stubs) {
    const status = readFrontmatterStatus(resolve(cwd, stub))
    const record = { path: stub.split(sep).join('/'), status }
    if (status === 'pending') pending.push(record)
    else done.push(record)
  }
  const archDocs = includeArchDocs
    ? globPaths(join(specsDirDisplay, 'sys-arch-*.md'), cwd)
      .filter(file => !file.includes('.bak'))
      .sort()
      .map(file => file.split(sep).join('/'))
    : []
  return { pending, done, archDocs }
}
