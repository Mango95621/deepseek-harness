/**
 * swe-analysis repository conventions: spec-id derivation, PRD path derivation,
 * YAML-subset config loading, and Python-compatible scalar helpers shared by the
 * converted analysis scripts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/swr-io
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, normalize, resolve } from 'node:path'

/** Repository-level convention path for the project constitution file. */
export const YXSPEC_JSON = 'project/config/yxspec.json'

/** Stage prefix prepended to the raw project id. */
export const STAGE_PREFIX = 'SW-SRS'

/** Default pre-clarify constraint file path. */
export const PRE_CLARIFY_PATH = 'project/inputs/clarify/sw_srs/sw_srs_pre_clarify.md'

/** Clarify answers exported by the clarification step. */
export const ANSWERED_DECISIONS_PATH = 'project/inputs/clarify/answered-decisions.md'

/** Intermediate artefacts directory for this stage. */
export const EXTRACTED = 'project/inputs/extracted/swe-swr'

/** Fallback PRD-ID pattern when prd_index.json lacks one. */
export const DEFAULT_PRD_ID_PATTERN = '[A-Z]{1,5}-\\d{4,6}'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/**
 * Extract message text from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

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
 * Python-style truthiness for JSON values.
 * @param value - value to inspect.
 * @returns true for truthy values.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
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
 * Python `str.lstrip(chars)`.
 * @param text - text to trim.
 * @param chars - set of leading characters to remove.
 * @returns trimmed text.
 */
export function pyLstrip(text: string, chars: string): string {
  let start = 0
  while (start < text.length && chars.includes(text[start] ?? '')) start += 1
  return text.slice(start)
}

/**
 * Normalize a path string the way `str(Path(path))` does on this platform.
 * @param path - raw path.
 * @returns the normalized path text.
 */
export function normalizePath(path: string): string {
  return normalize(path)
}

/**
 * Convert a path string to POSIX separators (`Path.as_posix()`).
 * @param path - raw path.
 * @returns forward-slash path text.
 */
export function posixPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/**
 * Python-style `Path.name`.
 * @param path - path to inspect.
 * @returns the final path component, or empty for the current directory.
 */
export function pyName(path: string): string {
  const normalized = normalize(path)
  if (normalized === '.' || normalized === '') return ''
  const trimmed = normalized.replace(/[\\/]+$/, '')
  if (trimmed === '' || trimmed === '.') return ''
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return index >= 0 ? trimmed.slice(index + 1) : trimmed
}

/**
 * Python-style `Path.stem`.
 * @param path - path to inspect.
 * @returns the final component without its last suffix.
 */
export function pyStem(path: string): string {
  const name = pyName(path)
  if (name === '' || name === '..') return name
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name
  return name.slice(0, dot)
}

/**
 * Serialize a value as indented JSON matching `json.dumps(..., ensure_ascii=False, indent=2)`.
 * @param value - JSON value to serialize.
 * @returns indented JSON text without a trailing newline.
 */
export function jsonPretty(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/**
 * Whether a path (resolved against cwd) exists.
 * @param cwd - workspace root.
 * @param path - candidate path.
 * @returns true when the path exists.
 */
export function existsAt(cwd: string, path: string): boolean {
  try {
    return existsSync(resolve(cwd, path))
  } catch (_error) {
    // Invalid paths do not exist.
    return false
  }
}

/**
 * Whether a path (resolved against cwd) is a regular file.
 * @param cwd - workspace root.
 * @param path - candidate path.
 * @returns true when the path is a file.
 */
export function isFileAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Whether a path (resolved against cwd) is a directory.
 * @param cwd - workspace root.
 * @param path - candidate path.
 * @returns true when the path is a directory.
 */
export function isDirAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Read UTF-8 text at a path resolved against cwd.
 * @param cwd - workspace root.
 * @param path - file path.
 * @returns the file text.
 */
export function readTextAt(cwd: string, path: string): string {
  return readFileSync(resolve(cwd, path), 'utf8')
}

/** Render a string like Python `repr()` for diagnostics. */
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
 * Render a Python-style string list literal (used by warning messages).
 * @param items - list items.
 * @returns the bracketed representation.
 */
export function pyListRepr(items: readonly string[]): string {
  return `[${items.map(item => pyStringRepr(item)).join(', ')}]`
}

function readJson(pathDisplay: string, cwd: string): unknown {
  const raw: unknown = JSON.parse(readTextAt(cwd, pathDisplay))
  return raw
}

/**
 * Read the raw project id from `project/config/yxspec.json`.
 * @param cwd - workspace root.
 * @returns the project id.
 */
export function projectId(cwd: string): string {
  if (!existsAt(cwd, YXSPEC_JSON)) {
    throw new Error(`宪法文件缺失：${normalizePath(YXSPEC_JSON)} — 请先建立 ${normalizePath(YXSPEC_JSON)}`)
  }
  const data = readJson(YXSPEC_JSON, cwd)
  const value = isRecord(data) ? data.spec_id : undefined
  const pid = pyTruthy(value) ? String(value) : ''
  if (!pid) {
    throw new Error(`${normalizePath(YXSPEC_JSON)} 中 spec_id 为空，请设置项目标识`)
  }
  return pid
}

/**
 * Derive the stage spec id (`SW-SRS-<project_id>`).
 * @param cwd - workspace root.
 * @returns the full spec id.
 */
export function deriveSpecId(cwd: string): string {
  return `${STAGE_PREFIX}-${projectId(cwd)}`
}

/**
 * Derive the PRD path without config (canonical first, then legacy).
 * @param cwd - workspace root.
 * @returns normalized PRD path, relative to cwd when it exists there.
 */
export function derivePrdPath(cwd: string): string {
  const pid = projectId(cwd)
  const candidates = [
    `project/specs/prd/prd-${pid}.md`,
    `project/specs/PRD/PRD-${pid}.md`,
  ]
  for (const candidate of candidates) {
    if (existsAt(cwd, candidate)) return normalizePath(candidate)
  }
  return normalizePath(candidates[0] ?? '')
}

/** Strip matching outer single or double quotes. */
function stripQuotes(value: string): string {
  const s = value.trim()
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    return s.slice(1, -1)
  }
  return s
}

/** Strip an unquoted YAML trailing comment. */
function stripComment(value: string): string {
  let quote: string | null = null
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? ''
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || value[i - 1] === ' ' || value[i - 1] === '\t')) {
      return value.slice(0, i)
    }
  }
  return value
}

/** Split an inline YAML container on top-level commas. */
function splitInline(value: string): string[] {
  const parts: string[] = []
  let buf = ''
  let depth = 0
  let quote: string | null = null
  for (const ch of value) {
    if (quote !== null) {
      buf += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buf += ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
      buf += ch
    } else if (ch === ']' || ch === '}') {
      depth -= 1
      buf += ch
    } else if (ch === ',' && depth === 0) {
      parts.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  if (buf) parts.push(buf)
  return parts.map(part => part.trim()).filter(part => part !== '')
}

/** Parse an inline YAML scalar. */
function parseScalar(raw: string): unknown {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true' || s === 'True') return true
  if (s === 'false' || s === 'False') return false
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    return inner === '' ? [] : inner.split(',').map(item => parseScalar(item))
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim()
    const out: JsonRecord = {}
    if (inner) {
      for (const part of splitInline(inner)) {
        const index = part.indexOf(':')
        const key = index >= 0 ? part.slice(0, index) : part
        const value = index >= 0 ? part.slice(index + 1) : ''
        out[stripQuotes(key)] = parseScalar(value)
      }
    }
    return out
  }
  return stripQuotes(s)
}

const KEY_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/

function lineIndent(line: string): number {
  return line.length - line.replace(/^ +/, '').length
}

function skipBlank(lines: readonly string[], start: number): number {
  let i = start
  while (i < lines.length) {
    const s = (lines[i] ?? '').trim()
    if (s && !s.startsWith('#')) break
    i += 1
  }
  return i
}

const BLOCK_SCALAR_TOKENS = new Set(['|', '|-', '|+', '>', '>-', '>+'])

function foldBlock(block: readonly string[]): string {
  const paragraphs: string[][] = []
  let current: string[] = []
  for (const line of block) {
    if (line.trim()) {
      current.push(line.trim())
    } else if (current.length > 0) {
      paragraphs.push(current)
      current = []
    }
  }
  if (current.length > 0) paragraphs.push(current)
  return paragraphs.map(paragraph => paragraph.join(' ')).join('\n')
}

type ParseResult = [unknown, number]

function parseBlock(lines: string[], start: number, indent: number): ParseResult {
  const i = skipBlank(lines, start)
  if (i >= lines.length || lineIndent(lines[i] ?? '') < indent) return [null, i]
  const first = lines[i] ?? ''
  if (first.trimStart().startsWith('- ')) return parseSeq(lines, i, lineIndent(first))
  if (KEY_RE.test(first.trim())) return parseMap(lines, i, indent)
  const bare = stripQuotes(stripComment(first.trim()).trim())
  return [bare, i + 1]
}

function parseSeq(lines: string[], start: number, indent: number): ParseResult {
  const items: unknown[] = []
  let i = start
  while (i < lines.length) {
    i = skipBlank(lines, i)
    if (i >= lines.length || lineIndent(lines[i] ?? '') !== indent) break
    const currentLine = lines[i] ?? ''
    if (!currentLine.trimStart().startsWith('- ')) break
    const content = stripComment(currentLine.trimStart().slice(2)).trim()
    let value: unknown
    if (content) {
      const j = skipBlank(lines, i + 1)
      const childIndent = j < lines.length && lineIndent(lines[j] ?? '') > indent
        ? lineIndent(lines[j] ?? '')
        : indent + 2
      lines[i] = ' '.repeat(childIndent) + content
      ;[value, i] = parseBlock(lines, i, childIndent)
    } else {
      const j = skipBlank(lines, i + 1)
      ;[value, i] = parseBlock(lines, j, indent + 1)
    }
    items.push(value)
  }
  return [items, i]
}

function parseMap(lines: string[], start: number, indent: number): ParseResult {
  const out: JsonRecord = {}
  let i = start
  while (i < lines.length) {
    i = skipBlank(lines, i)
    if (i >= lines.length || lineIndent(lines[i] ?? '') < indent) break
    const line = lines[i] ?? ''
    if (lineIndent(line) > indent) {
      throw new Error(`意外的更深缩进行（YAML 子集外）: ${pyStringRepr(line)}`)
    }
    const s = line.trim()
    if (s.startsWith('- ')) break
    const match = KEY_RE.exec(s)
    if (!match) {
      throw new Error(`无法解析的行（YAML 子集外）: ${pyStringRepr(line)}`)
    }
    const key = match[1] ?? ''
    const rest = stripComment(match[2] ?? '').trim()
    if (BLOCK_SCALAR_TOKENS.has(rest)) {
      const folded = rest.startsWith('>')
      i += 1
      const block: string[] = []
      let stripAt: number | null = null
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (!cur.trim()) {
          block.push('')
          i += 1
          continue
        }
        const ind = lineIndent(cur)
        if (ind <= indent) break
        if (stripAt === null) stripAt = ind
        block.push(cur.length >= stripAt ? cur.slice(stripAt) : cur.trimStart())
        i += 1
      }
      while (block.length > 0 && !block[block.length - 1]) block.pop()
      out[key] = folded ? foldBlock(block) : block.join('\n')
      continue
    }
    if (rest === '') {
      const j = skipBlank(lines, i + 1)
      const next = j < lines.length ? lines[j] ?? '' : ''
      if (j < lines.length && (lineIndent(next) > indent
        || (lineIndent(next) === indent && next.trimStart().startsWith('- ')))) {
        let value: unknown
        ;[value, i] = parseBlock(lines, j, lineIndent(next))
        out[key] = value
      } else {
        out[key] = null
        i = j
      }
      continue
    }
    out[key] = parseScalar(rest)
    i += 1
  }
  return [out, i]
}

/**
 * Parse the handwritten YAML subset used by swe-swr-config.yaml.
 * @param path - YAML file path.
 * @param cwd - workspace root for relative paths.
 * @returns the parsed mapping (empty when the root is not a mapping).
 */
export function loadYamlSubset(path: string, cwd: string): JsonRecord {
  const lines = pySplitLines(readTextAt(cwd, path))
  const [value] = parseBlock(lines, 0, 0)
  return isRecord(value) ? value : {}
}

/**
 * Resolve `config.prd_file` tolerating prd/PRD directory and filename case.
 * @param cfg - loaded config.
 * @param cwd - workspace root.
 * @returns normalized PRD path.
 */
export function resolvePrdPath(cfg: JsonRecord, cwd: string): string {
  const rawValue = pyTruthy(cfg.prd_file) ? String(cfg.prd_file) : derivePrdPath(cwd)
  const raw = normalizePath(rawValue)
  if (existsAt(cwd, raw)) return raw
  const s = raw.replaceAll('\\', '/')
  const candidates = [
    s.replaceAll('/specs/PRD/', '/specs/prd/').replaceAll('/PRD-', '/prd-'),
    s.replaceAll('/specs/prd/', '/specs/PRD/').replaceAll('/prd-', '/PRD-'),
  ]
  for (const candidate of candidates) {
    if (candidate !== s && existsAt(cwd, candidate)) return normalizePath(candidate)
  }
  return raw
}

/**
 * Attach the pre-clarify constraint file when it exists.
 * @param cfg - loaded config, mutated in place.
 * @param cwd - workspace root.
 * @returns true when the constraint file was newly appended.
 */
export function autoAttachPreClarify(cfg: JsonRecord, cwd: string): boolean {
  const present = existsAt(cwd, PRE_CLARIFY_PATH)
  cfg._pre_clarify_present = present
  if (!present) return false
  cfg._pre_clarify_path = normalizePath(PRE_CLARIFY_PATH)
  const rawConstraintFiles = cfg.constraint_files
  let list: unknown[]
  if (Array.isArray(rawConstraintFiles)) {
    list = rawConstraintFiles
  } else {
    list = []
    cfg.constraint_files = list
  }
  const displayPath = normalizePath(PRE_CLARIFY_PATH)
  if (!list.includes(displayPath)) {
    list.push(displayPath)
    return true
  }
  return false
}

/**
 * Load swe-swr-config.yaml with spec_id derived from yxspec.json and domain ids lowercased.
 * @param path - YAML file path.
 * @param cwd - workspace root.
 * @returns the loaded config mapping.
 */
export function loadConfig(path: string, cwd: string): JsonRecord {
  const cfg = loadYamlSubset(path, cwd)
  cfg.spec_id = deriveSpecId(cwd)
  const trackRaw = pyTruthy(cfg.track) ? cfg.track : ''
  const track = String(trackRaw).trim()
  if (track) cfg.spec_id = `${String(cfg.spec_id)}-${track}`
  for (const dom of asArray(cfg.domains)) {
    if (isRecord(dom) && pyTruthy(dom.id)) {
      dom.id = String(dom.id).toLowerCase()
    }
  }
  return cfg
}

/**
 * Resolve a config-relative document path to an existing path.
 * @param parsed - configured relative path.
 * @param cwd - workspace root.
 * @returns existing normalized path, or null.
 */
export function resolveDocPath(parsed: string, cwd: string): string | null {
  if (!parsed) return null
  const real = pyLstrip(pyLstrip(parsed, './'), '../')
  if (existsAt(cwd, real)) return normalizePath(real)
  const alt = normalizePath(join('project', pyLstrip(parsed, './').replace('../', '')))
  return existsAt(cwd, alt) ? alt : null
}

/**
 * Decode percent escapes the way Python's `urllib.parse.unquote` does.
 * @param text - encoded text.
 * @returns decoded text.
 */
export function pyUnquote(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (chunk) => {
    const bytes = Buffer.from(chunk.replaceAll('%', ''), 'hex')
    return bytes.toString('utf8')
  })
}
