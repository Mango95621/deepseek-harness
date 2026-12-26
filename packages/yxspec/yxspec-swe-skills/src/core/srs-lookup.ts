/**
 * Batch SWR lookup in a SW-SRS or implicit-SRS document: extract title, anchor,
 * summary, derived-from, status, TBD flags, window text, and section lines.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/srs-lookup
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/**
 * Heading pattern for SW-SRS entries and implicit `IMP-<track>-SWR-...` entries.
 * Supports legacy numeric specs and newer spec IDs.
 */
const SRS_HEADING_PATTERN = '^####\\s+'
  + '(?:SW-SRS-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*?-|(?=IMP-))'
  + '((?:IMP-[A-Za-z0-9]+-)?SWR-(?:FUN|SAF|PERF|RES|IF)-\\d{4})'
  + '\\s*[：:]\\s*(.+)$'
const FIELD_LINE_RE = /^\s*-\s*\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/
const TBD_FLAG_PATTERN = '\\[TBD[^\\]]*\\]|\\?{2,}'

/** One parsed SWR heading entry. */
interface HeadingEntry {
  lineNo: number
  title: string
  matchStart: number
  matchEnd: number
}

/** One looked-up SWR record. */
export interface SrsLookupEntry {
  /** Requested SWR ID. */
  id: string
  /** `filename:L<line>` anchor, or empty when the heading is missing. */
  srs_anchor: string
  /** Heading title. */
  title: string
  /** First-sentence functional summary. */
  summary: string
  /** Upstream trace reference, or null when absent. */
  derived_from: string | null
  /** Status field, or null when absent. */
  status: string | null
  /** TBD context flags (up to 8). */
  tbd_flags: string[]
  /** Heading-anchored window text. */
  window_text: string
  /** Whether the heading anchor or window was missing. */
  anchor_miss: boolean
  /** Inclusive start and exclusive end line numbers. */
  section_lines: [number, number]
}

/** Result of {@link lookup}. */
export interface LookupResult {
  /** Looked-up entries in request order. */
  swrs: SrsLookupEntry[]
  /** Requested IDs whose heading was not found. */
  notFound: string[]
}

/* jscpd:ignore-start -- Python-compatible JSON output helpers. */

/** Encode one JSON string literal with Python escaping rules. */
function pyJsonString(value: string, ensureAscii: boolean): string {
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
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Serialize a value with Python `json.dumps` default separators. */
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
  if (Array.isArray(value)) {
    return `[${value.map(item => encodePyJson(item, ensureAscii)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${pyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/** Serialize a value with Python `json.dumps` indentation rules. */
function pyJsonDumps(value: unknown, pretty: boolean): string {
  if (pretty) return JSON.stringify(value, null, 2)
  return encodePyJson(value, false)
}

/* jscpd:ignore-end */

/** Count newline characters in a slice of text. */
function countNewlines(text: string, endOffset: number): number {
  let count = 0
  for (let index = 0; index < endOffset && index < text.length; index += 1) {
    if (text[index] === '\n') count += 1
  }
  return count
}

/** Build the first-occurrence heading index. */
function buildHeadingIndex(text: string): Map<string, HeadingEntry> {
  const out = new Map<string, HeadingEntry>()
  for (const match of text.matchAll(new RegExp(SRS_HEADING_PATTERN, 'gm'))) {
    const swrId = match[1] ?? ''
    const title = (match[2] ?? '').trim()
    if (out.has(swrId)) continue
    out.set(swrId, {
      lineNo: countNewlines(text, match.index) + 1,
      title,
      matchStart: match.index,
      matchEnd: match.index + match[0].length,
    })
  }
  return out
}

/** Find the next SWR heading or level-2 section heading after an offset. */
function nextHeadingPos(text: string, startOffset: number): number {
  const swrRe = new RegExp(SRS_HEADING_PATTERN, 'gm')
  swrRe.lastIndex = startOffset
  const swrMatch = swrRe.exec(text)
  const nextSwrPos = swrMatch === null ? text.length : swrMatch.index
  const sectionMatch = /^##\s+\d+/m.exec(text.slice(startOffset))
  const nextSectionPos = sectionMatch === null ? text.length : startOffset + sectionMatch.index
  if (nextSwrPos < nextSectionPos) return nextSwrPos
  if (nextSectionPos < text.length) return nextSectionPos
  return text.length
}

/** Extract `- **field**: value` attributes from a section body. */
function parseFieldsInSection(sectionText: string): Map<string, string> {
  const fields = new Map<string, string>()
  for (const line of sectionText.split('\n')) {
    const match = FIELD_LINE_RE.exec(line)
    if (match === null) continue
    const key = (match[1] ?? '').trim()
    const value = (match[2] ?? '').trim()
    if (fields.has(key)) continue
    fields.set(key, value)
  }
  return fields
}

/** Extract the first-sentence functional summary. */
function extractSummary(fields: Map<string, string>): string {
  for (const key of ['功能描述', '处理规则', 'Functional Description']) {
    if (!fields.has(key)) continue
    const text = fields.get(key) ?? ''
    const match = /^(.+?)(?:[。\n]|$)/.exec(text)
    const sentence = (match === null ? text : match[1] ?? '').trim()
    return sentence.slice(0, 200)
  }
  return ''
}

/** Extract the short upstream trace reference. */
function extractDerivedFrom(fields: Map<string, string>): string | null {
  for (const key of ['上层追溯', '需求来源']) {
    if (!fields.has(key)) continue
    const raw = fields.get(key) ?? ''
    const link = /\[([^\]]+)\]\([^)]+\)/.exec(raw)
    if (link !== null) return (link[1] ?? '').trim().slice(0, 120)
    const first = raw.split('；')[0]?.split(';')[0] ?? ''
    return first.slice(0, 120)
  }
  return null
}

/** Collect TBD flag context phrases from a section body. */
function extractTbdFlags(sectionText: string): string[] {
  const flags: string[] = []
  for (const match of sectionText.matchAll(new RegExp(TBD_FLAG_PATTERN, 'gi'))) {
    const start = Math.max(0, match.index - 30)
    const end = Math.min(sectionText.length, match.index + match[0].length + 30)
    const context = sectionText.slice(start, end).replaceAll('\n', ' ').trim()
    flags.push(context)
  }
  return flags.slice(0, 8)
}

/** Extract the status field, falling back from Chinese to English keys. */
function extractStatus(fields: Map<string, string>): string | null {
  return fields.get('状态') || fields.get('Status') || null
}

/** Build the heading-anchored window text. */
function buildWindow(
  lines: readonly string[],
  headingLineNo: number,
  windowLines: number,
  sectionEndLine?: number,
): string {
  const heading = headingLineNo - 1
  const endLimit = sectionEndLine === undefined || sectionEndLine === 0 ? lines.length : sectionEndLine
  const bodyEnd = Math.min(lines.length, endLimit, heading + 1 + windowLines)
  if (bodyEnd <= heading) return ''
  return lines.slice(heading, bodyEnd).join('\n')
}

/**
 * Look up SWR entries by ID.
 * @param srsText - SW-SRS document text.
 * @param srsFilename - filename used in `srs_anchor`.
 * @param swrIds - SWR IDs to look up.
 * @param windowLines - lines included in each heading window.
 * @returns lookup result, or null when the document has no SWR headings.
 */
export function lookup(
  srsText: string,
  srsFilename: string,
  swrIds: readonly string[],
  windowLines = 20,
): LookupResult | null {
  const index = buildHeadingIndex(srsText)
  if (index.size === 0) return null
  const headingLines = [...index.values()].map(entry => entry.lineNo).sort((a, b) => a - b)
  const lines = srsText.split('\n')
  const swrs: SrsLookupEntry[] = []
  const notFound: string[] = []
  for (const id of swrIds) {
    const entry = index.get(id)
    if (entry === undefined) {
      notFound.push(id)
      swrs.push({
        id,
        srs_anchor: '',
        title: '',
        summary: '',
        derived_from: '',
        status: '',
        tbd_flags: [],
        window_text: '',
        anchor_miss: true,
        section_lines: [0, 0],
      })
      continue
    }
    const endPos = nextHeadingPos(srsText, entry.matchEnd)
    const sectionText = srsText.slice(entry.matchStart, endPos)
    const fields = parseFieldsInSection(sectionText)
    const sectionEndLine = countNewlines(srsText, endPos) + 1
    const position = headingLines.findIndex(line => line >= entry.lineNo)
    const previousLine = position > 0 ? headingLines[position - 1] ?? 1 : 1
    void previousLine
    const window = buildWindow(lines, entry.lineNo, windowLines, sectionEndLine)
    swrs.push({
      id,
      srs_anchor: `${srsFilename}:L${entry.lineNo}`,
      title: entry.title,
      summary: extractSummary(fields),
      derived_from: extractDerivedFrom(fields),
      status: extractStatus(fields),
      tbd_flags: extractTbdFlags(sectionText),
      window_text: window,
      anchor_miss: window.length === 0,
      section_lines: [entry.lineNo, sectionEndLine],
    })
  }
  return { swrs, notFound }
}

/** Model-facing description of the SWR lookup tool. */
export const description = 'Batch-look up SWR entries in a SW-SRS or implicit-SRS document, returning '
  + 'each entry\'s heading anchor, summary, derived-from source, status, TBD flags, window text, '
  + 'and section line range.'

/** Operation parameters mirroring the original `srs_lookup.py` CLI flags. */
export const parameters = {
  srsFile: {
    type: 'string',
    required: true,
    description: 'SW-SRS Markdown file path.',
  },
  swrIds: {
    type: 'string',
    required: true,
    description: 'Comma-separated SWR IDs (for example SWR-FUN-0100,SWR-FUN-0101).',
  },
  windowLines: {
    type: 'integer',
    default: 20,
    description: 'Number of lines in the heading window (default 20).',
  },
  out: {
    type: 'string',
    description: 'Output JSON path; prints to stdout when omitted.',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print JSON with two-space indentation.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Build a fatal diagnostic result. */
function fatal(message: string, exitCode: number): ScriptResult {
  return { exitCode, output: message, data: { error: message } }
}

/**
 * Look up requested SWR IDs and emit or write the JSON result.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON/summary output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const srsDisplay = normalize(args.srsFile)
  const srsPath = resolve(ctx.cwd, args.srsFile)
  if (!existsSync(srsPath)) {
    return fatal(`FATAL: SW-SRS not found: ${srsDisplay}`, 3)
  }

  const swrIds = args.swrIds.split(/[,，;；]/).map(item => item.trim()).filter(item => item.length > 0)
  if (swrIds.length === 0) return fatal('FATAL: --swr-ids is empty', 3)

  let srsText: string
  try {
    srsText = readFileSync(srsPath, 'utf8').replace(/\r\n?/g, '\n')
  } catch (error) {
    return fatal(`FATAL: ${error instanceof Error ? error.message : String(error)}`, 3)
  }
  const srsFilename = srsDisplay.split(/[\\/]/).pop() ?? srsDisplay
  const windowLines = args.windowLines ?? 20
  const lookupResult = lookup(srsText, srsFilename, swrIds, windowLines)
  if (lookupResult === null) {
    return fatal('FATAL: SW-SRS 解析失败：未发现任何 #### SW-SRS-... 标题', 2)
  }
  const result = {
    srs_file: srsDisplay,
    swr_count: lookupResult.swrs.length,
    swrs: lookupResult.swrs,
    not_found: lookupResult.notFound,
  }
  const output = pyJsonDumps(result, args.pretty === true)
  if (args.out !== undefined && args.out !== '') {
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, output, 'utf8')
    const message = `✓ srs_lookup: ${lookupResult.swrs.length} found, `
      + `${lookupResult.notFound.length} not_found → ${args.out}`
    return { exitCode: 0, output: message, data: result }
  }
  return { exitCode: 0, output, data: result }
}
