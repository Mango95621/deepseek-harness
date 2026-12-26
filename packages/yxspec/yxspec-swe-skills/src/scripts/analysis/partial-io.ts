/**
 * Shared partial-file parsing utilities plus Python-compatible helpers reused
 * by the converted analysis scripts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/partial-io
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  CAT_DIVIDER_RE,
  DEFAULT_PRD_ID_PATTERN,
  NUMERIC_UNIT_ALTS,
  PRE_CLARIFY_PATH,
  SWR_FIELDS,
  SWR_FIELDS_WITH_RELATED,
  SUMMARY_SPLIT_RE,
  aliasMatch,
  resolveDocPath,
  splitDocName,
} from './verify-swr-audit-partial-io.ts'
import type { SwrBlock } from './verify-swr-audit-partial-io.ts'
import {
  ANSWERED_DECISIONS_PATH,
  asArray,
  asRecord,
  autoAttachPreClarify,
  derivePrdPath,
  deriveSpecId,
  errorMessage,
  existsAt,
  isDirAt,
  isFileAt,
  isRecord,
  jsonPretty,
  loadConfig,
  loadYamlSubset,
  normalizePath,
  posixPath,
  projectId,
  pyListRepr,
  pySplitLines,
  pyStem,
  pyTruthy,
  pyUnquote,
  readTextAt,
  resolvePrdPath,
} from './swr-io.ts'
import type { JsonRecord } from './swr-io.ts'

export {
  ANSWERED_DECISIONS_PATH,
  CAT_DIVIDER_RE,
  DEFAULT_PRD_ID_PATTERN,
  NUMERIC_UNIT_ALTS,
  PRE_CLARIFY_PATH,
  SUMMARY_SPLIT_RE,
  SWR_FIELDS,
  SWR_FIELDS_WITH_RELATED,
  aliasMatch,
  asArray,
  asRecord,
  autoAttachPreClarify,
  derivePrdPath,
  deriveSpecId,
  errorMessage,
  existsAt,
  isDirAt,
  isFileAt,
  isRecord,
  jsonPretty,
  loadConfig,
  loadYamlSubset,
  normalizePath,
  posixPath,
  projectId,
  pyListRepr,
  pySplitLines,
  pyStem,
  pyTruthy,
  pyUnquote,
  readTextAt,
  resolveDocPath,
  resolvePrdPath,
  splitDocName,
}
export type { JsonRecord, SwrBlock }


/** SWR block header: `### {temp_id}：{title}` through `#### {temp_id}：{title}`. */
export const SWR_HEADER_RE = /^#{2,4} ((?:[Dd][0-9A-Za-z]+-SWR)-(?:FUN|PERF|SAF|IF|RES)-T\d{1,4})\s*[：:]\s*(.+?)\s*$/m

/**
 * Read a partial file, cutting everything from §SUMMARY onward.
 * @param path - partial file path.
 * @param cwd - workspace root for relative paths.
 * @returns normalized partial text.
 */
export function loadPartialText(path: string, cwd: string): string {
  const text = readTextAt(cwd, path)
  const match = new RegExp(SUMMARY_SPLIT_RE.source, SUMMARY_SPLIT_RE.flags).exec(text)
  const cut = match ? text.slice(0, match.index) : text
  return `${cut.replace(/\s+$/, '')}\n`
}

/**
 * Extract SWR blocks from a partial's text.
 * @param shardId - domain shard id.
 * @param text - partial text.
 * @returns extracted SWR blocks.
 */
/* jscpd:ignore-start -- mirrors the vendored partial_io.py extractor beside verify-swr-audit-partial-io.ts. */
export function extractSwrs(shardId: string, text: string): SwrBlock[] {
  const headerRe = new RegExp(SWR_HEADER_RE.source, `${SWR_HEADER_RE.flags}g`)
  const headers = [...text.matchAll(headerRe)]
  const swrs: SwrBlock[] = []
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index]
    if (header === undefined) continue
    const start = (header.index ?? 0) + header[0].length
    const next = headers[index + 1]
    const end = next === undefined ? text.length : (next.index ?? text.length)
    const body = `${text.slice(start, end).replace(/\s+$/, '')}\n`
    const tempId = header[1] ?? ''
    const title = (header[2] ?? '').trim()
    const catMatch = /-SWR-(FUN|PERF|SAF|IF|RES)-T/.exec(tempId)
    if (!catMatch) continue
    const seqMatch = /-T(\d+)$/.exec(tempId)
    swrs.push({
      shard_id: shardId,
      temp_id: tempId,
      cat: catMatch[1] ?? '',
      seq: seqMatch ? Number.parseInt(seqMatch[1] ?? '0', 10) : 0,
      title,
      body,
    })
  }
  return swrs
}
/* jscpd:ignore-end */

/**
 * Load and extract SWRs from every `swe-swr-partial-{shard_id}.md`.
 * @param partialDir - directory containing partial files.
 * @param shardIds - shard ids in config order.
 * @param cwd - workspace root for relative paths.
 * @returns all extracted SWR blocks.
 */
export function loadAllPartials(
  partialDir: string,
  shardIds: readonly string[],
  cwd: string,
): SwrBlock[] {
  const allSwrs: SwrBlock[] = []
  for (const sid of shardIds) {
    const partial = `${partialDir.replace(/[\\/]+$/, '')}/swe-swr-partial-${sid}.md`
    if (!existsAt(cwd, partial)) throw new Error(`Partial not found: ${partial}`)
    const text = loadPartialText(partial, cwd)
    allSwrs.push(...extractSwrs(sid, text))
  }
  return allSwrs
}

const SWR_FIELD_RE = /-\s*\*\*([^*]+?)\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\n<a |\n## |\n---|(?![\s\S]))/s

/* jscpd:ignore-start -- parity copy of the partial_io.py field parser. */
/**
 * Extract `- **字段名**: value` fields from a SWR body.
 * @param body - SWR body markdown.
 * @returns field name to stripped value mapping.
 */
export function extractSwrFields(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of body.matchAll(new RegExp(SWR_FIELD_RE.source, 'gs'))) {
    out[(match[1] ?? '').trim()] = (match[2] ?? '').trim()
  }
  return out
}

/**
 * Split a SWR body into the 需求来源 value and the remaining field text.
 * @param body - SWR body markdown.
 * @returns 需求来源 value and body text excluding traceability fields.
 */
export function splitSwrForProto(body: string): [string, string] {
  const fields = extractSwrFields(body)
  const src = fields['需求来源'] ?? ''
  const rest = Object.entries(fields)
    .filter(([key]) => key !== '需求来源' && key !== '上层追溯')
    .map(([, value]) => value)
    .join('\n')
  return [src, rest]
}
/* jscpd:ignore-end */

/** Regex matching arbitrary markdown heading lines inside a SWR body. */
export const TITLE_LINE_RE = /^#{1,6}\s+.*$/gm

/**
 * Strip category dividers and stray markdown heading lines from a SWR body.
 * @param body - SWR body markdown.
 * @returns cleaned body with blank runs collapsed.
 */
export function stripCategoryDividers(body: string): string {
  const dividerRe = new RegExp(CAT_DIVIDER_RE.source, 'gm')
  let cleaned = body.replace(dividerRe, '')
  const titleRe = new RegExp(TITLE_LINE_RE.source, 'gm')
  cleaned = cleaned.replace(titleRe, '').replace(/\n{3,}/g, '\n\n')
  return `${cleaned.replace(/\s+$/, '')}\n`
}

/**
 * Whether a value is a finite number.
 * @param value - value to inspect.
 * @returns true for finite numbers.
 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/* jscpd:ignore-start -- Python repr parity shared with swr-io.ts. */
/**
 * Escape a string for Python-style `repr()`.
 * @param value - string to represent.
 * @returns quoted string literal.
 */
function reprString(value: string): string {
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
/* jscpd:ignore-end */

/**
 * Render a JSON value the way Python `repr()` renders lists, dicts and scalars.
 * @param value - value to render.
 * @returns Python-style textual representation.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return reprString(value)
  if (isFiniteNumber(value)) return String(value)
  if (typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([key, entry]) => `${pyRepr(key)}: ${pyRepr(entry)}`)
    return `{${entries.join(', ')}}`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([key, entry]) => `${reprString(key)}: ${pyRepr(entry)}`)
    return `{${entries.join(', ')}}`
  }
  return reprString(String(value))
}

/**
 * Convert a value with Python `str()` semantics, using `pyRepr` for containers.
 * @param value - value to stringify.
 * @returns string representation.
 */
export function pyStrValue(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value) || typeof value === 'object') return pyRepr(value)
  return String(value)
}

/**
 * Serialize a value like Python `json.dumps(..., ensure_ascii=False)`.
 * @param value - JSON-compatible value.
 * @returns compact JSON text with Python separators.
 */
export function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NaN'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return JSON.stringify(String(value))
}

/**
 * Format a local timestamp as `YYYY-MM-DD HH:MM:SS`.
 * @param date - date to format.
 * @returns formatted timestamp.
 */
export function formatLocalDateTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Count non-overlapping occurrences of a substring.
 * @param text - text to search.
 * @param needle - substring to count.
 * @returns occurrence count.
 */
export function countOccurrences(text: string, needle: string): number {
  if (needle.length === 0) return text.length + 1
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

/**
 * Slice a string by Unicode code points like Python `text[:n]`.
 * @param text - text to slice.
 * @param limit - maximum number of code points.
 * @returns sliced text.
 */
export function sliceChars(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join('')
}

/**
 * Escape regular-expression metacharacters.
 * @param value - literal text.
 * @returns escaped pattern.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Translate a Python `fnmatch` pattern into a regular expression.
 * @param pattern - glob pattern.
 * @returns compiled regular expression.
 */
function fnmatchRegex(pattern: string): RegExp {
  let out = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index] ?? ''
    if (ch === '*') {
      out += '.*'
    } else if (ch === '?') {
      out += '.'
    } else if (ch === '[') {
      let j = index + 1
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j += 1
      if (j < pattern.length && pattern[j] === ']') j += 1
      while (j < pattern.length && pattern[j] !== ']') j += 1
      if (j >= pattern.length) {
        out += '\\['
      } else {
        let stuff = pattern.slice(index + 1, j).replaceAll('\\', '\\\\')
        if (stuff.startsWith('!')) stuff = `^${stuff.slice(1)}`
        else if (stuff.startsWith('^') || stuff.startsWith('[')) stuff = `\\${stuff}`
        out += `[${stuff}]`
        index = j
      }
    } else {
      out += escapeRegExp(ch)
    }
  }
  return new RegExp(`^${out}$`, 'su')
}

/**
 * Python `fnmatch.fnmatchcase` (case-sensitive wildcard matching).
 * @param name - candidate name.
 * @param pattern - glob pattern.
 * @returns true when the name matches.
 */
export function fnmatchCase(name: string, pattern: string): boolean {
  return fnmatchRegex(pattern).test(name)
}

/**
 * Join path parts with POSIX display separators.
 * @param parts - path parts.
 * @returns joined display path.
 */
export function joinDisplay(...parts: readonly string[]): string {
  let out = ''
  for (const part of parts) {
    if (part === undefined || part === '') continue
    const normalized = part.replaceAll('\\', '/')
    if (/^(?:\/|[A-Za-z]:\/)/.test(normalized)) {
      out = normalized
    } else if (out === '' || out === '.') {
      out = normalized
    } else {
      out = `${out.replace(/\/+$/, '')}/${normalized.replace(/^\/+/, '')}`
    }
  }
  out = out.replace(/\/{2,}/g, '/')
  if (out === '.') return ''
  return out.replace(/^\.\//, '')
}

/**
 * Join a child onto the parent directory of a file path.
 * @param filePath - reference path.
 * @param child - child path entry.
 * @returns joined display path.
 */
export function parentJoin(filePath: string, child: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  const dir = slash >= 0 ? normalized.slice(0, slash) : ''
  return joinDisplay(dir, child)
}

/**
 * Ensure the parent directory of a file exists.
 * @param absolutePath - target file path.
 */
export function ensureParentDir(absolutePath: string): void {
  mkdirSync(dirname(absolutePath), { recursive: true })
}
