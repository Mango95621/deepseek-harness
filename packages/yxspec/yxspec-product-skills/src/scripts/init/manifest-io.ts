/**
 * Raw input scanning, SHA-256 hashing, manifest persistence, and manifest
 * comparison helpers for the yxspec-init pipeline.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/manifest-io
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, join, relative } from 'node:path'
import { TextDecoder } from 'node:util'
import { isRecord, pyRstrip, type JsonRecord } from '../../core/yxspec-common.ts'

/** File kind assigned by extension classification. */
export type FileKind = 'native' | 'convert' | 'attachment' | 'audio' | 'unknown'

/** One manifest entry describing a raw input file. */
export interface ManifestEntry {
  path: string
  sha256: string
  size: number
  ext: string
  kind: string
  parse_status?: string
  [key: string]: unknown
}

/** One raw file discovered during recursive directory traversal. */
export interface RawFile {
  /** Absolute or root-relative filesystem path. */
  abs: string
  /** POSIX-style path relative to the raw root. */
  rel: string
  /** File basename. */
  name: string
  /** Lowercase extension including the leading dot. */
  ext: string
}

/** Default native input extensions. */
export const NATIVE_EXT_DEFAULTS: readonly string[] = ['.md', '.txt', '.json', '.yaml', '.yml']
/** Native text-like input extensions. */
export const NATIVE_EXTS = new Set<string>(NATIVE_EXT_DEFAULTS)
/** Default convertible document extensions. */
export const CONVERT_EXT_DEFAULTS: readonly string[] = ['.xls', '.xlsx', '.doc', '.docx', '.pdf', '.ppt', '.pptx']
/** Documents requiring conversion. */
export const CONVERT_EXTS = new Set<string>(CONVERT_EXT_DEFAULTS)
/** Default binary attachment extensions. */
export const ATTACHMENT_EXT_DEFAULTS: readonly string[] = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp']
/** Binary attachments copied without conversion. */
export const ATTACHMENT_EXTS = new Set<string>(ATTACHMENT_EXT_DEFAULTS)
/** Default audio resource extensions. */
export const AUDIO_EXT_DEFAULTS: readonly string[] = ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.wma']
/** Audio resources indexed separately. */
export const AUDIO_EXTS = new Set<string>(AUDIO_EXT_DEFAULTS)

/** Regex matching an embedded Clarification Notes section. */
export const CLARIFICATION_RE = /\n+## Clarification Notes\n[\s\S]*?(?=\n## |(?![\s\S]))/g

/** Decode a buffer as strict UTF-8 while preserving a leading BOM. */
function readUtf8Strict(path: string): string {
  const bytes = readFileSync(path)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

/** Hash UTF-8 text with SHA-256. */
function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Classify an extension into its manifest kind.
 * @param ext - file extension, with or without leading dot.
 * @returns the manifest kind name.
 */
export function classify(ext: string): FileKind {
  const lower = ext.toLowerCase()
  if (NATIVE_EXTS.has(lower)) return 'native'
  if (CONVERT_EXTS.has(lower)) return 'convert'
  if (ATTACHMENT_EXTS.has(lower)) return 'attachment'
  if (AUDIO_EXTS.has(lower)) return 'audio'
  return 'unknown'
}

/**
 * Compute the SHA-256 digest of a file's raw bytes.
 * @param path - file path.
 * @param chunk - read buffer size in bytes.
 * @returns lowercase hexadecimal digest.
 */
export function sha256Of(path: string, chunk = 65536): string {
  const hash = createHash('sha256')
  const descriptor = openSync(path, 'r')
  try {
    if (chunk <= 0) return hash.digest('hex')
    const buffer = Buffer.allocUnsafe(chunk)
    for (;;) {
      const bytes = readSync(descriptor, buffer, 0, chunk, null)
      if (bytes <= 0) break
      hash.update(buffer.subarray(0, bytes))
    }
  } finally {
    closeSync(descriptor)
  }
  return hash.digest('hex')
}

/**
 * Compute the normalized SHA-256 of a markdown file's content: embedded
 * Clarification Notes are stripped and trailing whitespace collapses to one
 * newline before hashing; non-markdown files hash raw bytes.
 * @param path - file path.
 * @returns lowercase hexadecimal digest.
 */
export function sha256OfContent(path: string): string {
  if (extname(path).toLowerCase() !== '.md') return sha256Of(path)
  let text: string
  try {
    text = readUtf8Strict(path)
  } catch (_error) {
    // Undecodable markdown files fall back to the raw-byte digest.
    return sha256Of(path)
  }
  const stripped = `${pyRstrip(text.replace(CLARIFICATION_RE, ''))}\n`
  return sha256Text(stripped)
}

/** Normalize one relative path by trimming whitespace and surrounding slashes. */
function normalizeRelPrefix(value: string): string {
  return value.trim().replace(/^\/+|\/+$/g, '')
}

/**
 * Whether a raw-relative path matches any ignore prefix (`rel == prefix` or
 * `rel` is nested under it).
 * @param relPath - path relative to the raw root.
 * @param ignorePaths - ignore prefixes, or empty/absent for no filtering.
 * @returns true when the path is ignored.
 */
export function isIgnored(relPath: string, ignorePaths: readonly string[] | null | undefined): boolean {
  if (ignorePaths === null || ignorePaths === undefined || ignorePaths.length === 0) return false
  for (const prefix of ignorePaths) {
    const normalized = normalizeRelPrefix(prefix)
    if (normalized.length === 0) continue
    if (relPath === normalized || relPath.startsWith(`${normalized}/`)) return true
  }
  return false
}

/**
 * Filter manifest entries against ignore prefixes.
 * @param entries - manifest entries.
 * @param ignorePaths - ignore prefixes, or empty/absent to keep all entries.
 * @returns filtered entries.
 */
export function filterIgnored<T extends { path: string }>(
  entries: readonly T[],
  ignorePaths: readonly string[] | null | undefined,
): T[] {
  if (ignorePaths === null || ignorePaths === undefined || ignorePaths.length === 0) return [...entries]
  return entries.filter(entry => !isIgnored(entry.path, ignorePaths))
}

/**
 * Recursively list raw files under a root, skipping dot-files and broken
 * symlinks, sorted by relative path.
 * @param rawRoot - raw input root directory.
 * @returns discovered files with absolute and relative paths.
 */
export function listRawFiles(rawRoot: string): RawFile[] {
  const files: RawFile[] = []
  const add = (abs: string, name: string): void => {
    if (name.startsWith('.')) return
    const rel = relative(rawRoot, abs).replaceAll('\\', '/')
    files.push({ abs, rel, name, ext: extname(name).toLowerCase() })
  }
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // A missing or unreadable directory contributes no files.
      return
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
      } else if (entry.isFile()) {
        add(abs, entry.name)
      } else if (entry.isSymbolicLink()) {
        try {
          if (statSync(abs).isFile()) add(abs, entry.name)
        } catch (_error) {
          // Broken symlinks are skipped.
        }
      }
    }
  }
  walk(rawRoot)
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0))
  return files
}

/**
 * Scan a raw input directory into manifest entries.
 * @param rawRoot - raw input root directory.
 * @param ignorePaths - optional ignore prefixes relative to `rawRoot`.
 * @returns manifest entries with SHA-256, size, extension, kind, and parse status.
 */
export function scanRaw(rawRoot: string, ignorePaths?: readonly string[] | null): ManifestEntry[] {
  return scanEntries(rawRoot, classify, ignorePaths)
}

/**
 * Scan raw files into manifest entries using the supplied classifier.
 * @param rawRoot - raw input root directory.
 * @param classifyFn - extension-to-kind classifier.
 * @param ignorePaths - optional ignore prefixes relative to `rawRoot`.
 * @returns manifest entries with SHA-256, size, extension, kind, and parse status.
 */
export function scanEntries(
  rawRoot: string,
  classifyFn: (ext: string) => string,
  ignorePaths?: readonly string[] | null,
): ManifestEntry[] {
  const entries: ManifestEntry[] = []
  for (const file of listRawFiles(rawRoot)) {
    if (isIgnored(file.rel, ignorePaths)) continue
    const sha256 = sha256Of(file.abs)
    const size = statSync(file.abs).size
    entries.push({
      path: file.rel,
      sha256,
      size,
      ext: file.ext,
      kind: classifyFn(file.ext),
      parse_status: 'pending',
    })
  }
  return entries
}

/**
 * Count manifest entries for each requested kind.
 * @param entries - manifest entries.
 * @param kinds - kind names to count, in output order.
 * @returns counts keyed by kind name.
 */
export function countKinds(
  entries: readonly ManifestEntry[],
  kinds: readonly string[],
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const kind of kinds) counts[kind] = entries.filter(entry => entry.kind === kind).length
  return counts
}

/**
 * Build the persisted manifest JSON payload.
 * @param entries - manifest entries.
 * @param rawRoot - raw root label stored in the manifest.
 * @param kinds - kind names included in the summary counts.
 * @returns manifest payload record.
 */
export function buildManifestPayload(
  entries: readonly ManifestEntry[],
  rawRoot: string,
  kinds: readonly string[],
): JsonRecord {
  return {
    raw_root: rawRoot,
    entry_count: entries.length,
    kinds: countKinds(entries, kinds),
    entries,
  }
}

/**
 * Persist a manifest JSON file with kind counts and optional ignore prefixes.
 * @param entries - manifest entries to write.
 * @param outPath - destination manifest path.
 * @param rawRoot - raw root label stored in the manifest.
 * @param ignorePaths - optional ignore prefixes to record.
 */
export function saveManifest(
  entries: readonly ManifestEntry[],
  outPath: string,
  rawRoot = 'project/inputs/raw/',
  ignorePaths?: readonly string[] | null,
): void {
  mkdirSync(dirname(outPath), { recursive: true })
  const ignoredSet = new Set<string>()
  for (const value of ignorePaths ?? []) {
    if (value.length === 0) continue
    if (normalizeRelPrefix(value).length === 0) continue
    ignoredSet.add(value.replace(/^\/+|\/+$/g, ''))
  }
  const ignored = [...ignoredSet].sort()
  const payload = buildManifestPayload(
    entries,
    rawRoot,
    ['native', 'convert', 'attachment', 'audio', 'unknown'],
  )
  if (ignored.length > 0) payload.ignored_paths = ignored
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
}

/**
 * Read and parse a manifest JSON file.
 * @param path - manifest path.
 * @returns parsed manifest root record.
 */
export function loadManifest(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed)) throw new Error(`manifest root is not a JSON object: ${path}`)
  return parsed
}

/** Type guard for one manifest entry. */
function isManifestEntry(value: unknown): value is ManifestEntry {
  if (!isRecord(value)) return false
  return typeof value.path === 'string'
    && typeof value.sha256 === 'string'
    && typeof value.size === 'number'
    && typeof value.ext === 'string'
    && typeof value.kind === 'string'
}

/**
 * Read and validate the entries array of a parsed manifest.
 * @param data - parsed manifest root.
 * @returns manifest entries.
 */
export function manifestEntries(data: JsonRecord): ManifestEntry[] {
  const raw = data.entries
  if (!Array.isArray(raw)) throw new Error('manifest entries must be an array')
  return raw.map((item, index) => {
    if (!isManifestEntry(item)) throw new Error(`manifest entry ${index} is invalid`)
    return item
  })
}

/**
 * Compare two manifest entry lists by path and SHA-256.
 * @param prev - previous entries.
 * @param curr - current entries.
 * @returns sorted added, modified, deleted, and unchanged path lists.
 */
export function diffManifests(
  prev: readonly { path: string; sha256: string }[],
  curr: readonly { path: string; sha256: string }[],
): { added: string[]; modified: string[]; deleted: string[]; unchanged: string[] } {
  const prevMap = new Map<string, string>()
  for (const entry of prev) prevMap.set(entry.path, entry.sha256)
  const currMap = new Map<string, string>()
  for (const entry of curr) currMap.set(entry.path, entry.sha256)
  const added = [...currMap.keys()].filter(path => !prevMap.has(path)).sort()
  const deleted = [...prevMap.keys()].filter(path => !currMap.has(path)).sort()
  const common = [...prevMap.keys()].filter(path => currMap.has(path))
  const modified = common.filter(path => prevMap.get(path) !== currMap.get(path)).sort()
  const unchanged = common.filter(path => prevMap.get(path) === currMap.get(path)).sort()
  return { added, modified, deleted, unchanged }
}

/**
 * Filter entries to one kind.
 * @param entries - manifest entries.
 * @param kind - kind name to retain.
 * @returns matching entries.
 */
export function filterByKind<T extends { kind: string }>(entries: readonly T[], kind: string): T[] {
  return entries.filter(entry => entry.kind === kind)
}
