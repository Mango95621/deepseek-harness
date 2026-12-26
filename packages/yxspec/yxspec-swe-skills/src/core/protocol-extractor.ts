/**
 * Extract protocol facts (topics, commands, field-table anchors, codec notes)
 * from a Markdown protocol document.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/protocol-extractor
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const TOPIC_RE = /TL_[AS]\/[A-Z][A-Z0-9_]*(?:\/[\w$%]+)?/g
const CMD_TABLE_ROW_RE = /^\|\s*(?:\*\*)?(0x[0-9A-Fa-f]{2,4})(?:\*\*)?\s*\|\s*([^|]+?)\s*\|/gm
const CMD_HTML_ROW_RE = new RegExp(
  '<tr[^>]*>\\s*(?:<t[dh][^>]*>\\s*)*(?:\\*\\*)?(0x[0-9a-f]{2,4})(?:\\*\\*)?'
  + '(?:\\s*</t[dh]>)\\s*<t[dh][^>]*>\\s*([^<]{1,80}?)\\s*</t[dh]>',
  'gi',
)
const ANCHOR_HEADING_RE = /^(#{1,6})\s+(.+?(?:字段表|字段说明|帧结构|帧格式|报文格式|报文结构|Topic|TL_[AS]\/|0x[0-9A-Fa-f]{2,4}).+?)$/gm
const ALL_HEADINGS_RE = /^(#{1,6})\s+(.+)$/gm
const CODEC_KEYWORDS = [
  'CRC', 'XOR', 'checksum', 'Checksum', 'BCD',
  'Intel_LSB', 'Big-Endian', 'Little-Endian',
  'MD5', 'SHA', 'AES', 'DES', 'HMAC',
  '大端', '小端', '字节序',
  '校验和', '和校验', '异或', '累加和', '校验码',
  '加密', '解密', '鉴权', '签名',
  '加密算法', '数据加密', '完整性校验',
]

/** One extracted topic fact. */
export interface TopicFact {
  /** Topic string. */
  value: string
  /** 1-based source line. */
  line: number
  /** Source line context (up to 140 chars). */
  context: string
  /** Keyword relevance. */
  relevance: 'high' | 'low'
}

/** One extracted command fact. */
export interface CmdFact {
  /** Command token as written. */
  value: string
  /** Command name (up to 60 chars). */
  name: string
  /** 1-based source line. */
  line: number
  /** Source line context or HTML marker. */
  context_line: string
  /** Keyword relevance. */
  relevance: 'high' | 'low'
}

/** One extracted field-table/frame-format anchor. */
export interface AnchorFact {
  /** Heading title. */
  title: string
  /** 1-based source line. */
  line: number
  /** Heading level. */
  level: number
  /** Next same-or-higher heading line, or document length + 1. */
  next_section_line: number
  /** Keyword relevance. */
  relevance: 'high' | 'low'
}

/** One extracted codec note. */
export interface CodecFact {
  /** Matched codec keyword. */
  keyword: string
  /** 1-based source line. */
  line: number
  /** Source line context (up to 140 chars). */
  context: string
  /** Keyword relevance. */
  relevance: 'high' | 'low'
}

/** Warning emitted when tables exist but no commands/anchors were recognized. */
export interface TableVariantSuspected {
  /** Count of pipe-table lines. */
  pipe_table_lines: number
  /** Whether an HTML table exists. */
  html_table: boolean
  /** Guidance note for the worker. */
  note: string
}

/** Facts extracted from one protocol document. */
export interface ProtocolFacts {
  /** Topic facts (at most 80). */
  topics: TopicFact[]
  /** Command facts (at most 200). */
  cmds: CmdFact[]
  /** Field-table anchors (at most 150). */
  field_table_anchors: AnchorFact[]
  /** Codec notes (at most 60). */
  codec_notes: CodecFact[]
  /** Present when tables exist without recognized commands or anchors. */
  table_variant_suspected?: TableVariantSuspected
}

/** Full CLI result payload. */
export interface ProtocolResult extends ProtocolFacts {
  /** Display path of the source document. */
  doc_file: string
  /** First 12 hex characters of the document's MD5 hash. */
  doc_md5: string
  /** Effective keyword filter. */
  module_keywords: string[]
  /** Whether all facts are treated as high relevance. */
  extract_all: boolean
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

/** Serialize a value with Python `json.dumps(..., ensure_ascii=False)` rules. */
function pyJsonDumps(value: unknown, pretty: boolean): string {
  if (pretty) return JSON.stringify(value, null, 2)
  return encodePyJson(value, false)
}

/* jscpd:ignore-end */

/** Escape a literal string for use inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Count newlines before an offset for 1-based line numbers. */
function lineNoAt(text: string, offset: number): number {
  let line = 1
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') line += 1
  }
  return line
}

/** Return the text of a 1-based line, or empty outside range. */
function lineTextAt(text: string, lineNo: number): string {
  const lines = text.split('\n')
  if (lineNo >= 1 && lineNo <= lines.length) return lines[lineNo - 1] ?? ''
  return ''
}

/** Classify relevance from keyword hits. */
function isRelevant(textOrTitle: string, keywords: readonly string[]): 'high' | 'low' {
  if (keywords.length === 0) return 'high'
  const lower = textOrTitle.toLowerCase()
  return keywords.some(keyword => lower.includes(keyword.toLowerCase())) ? 'high' : 'low'
}

/** Sort facts by relevance then line number. */
function sortFacts<T extends { relevance: 'high' | 'low'; line: number }>(items: T[]): T[] {
  return items.sort((left, right) => {
    const leftRank = left.relevance === 'high' ? 0 : 1
    const rightRank = right.relevance === 'high' ? 0 : 1
    if (leftRank !== rightRank) return leftRank - rightRank
    return left.line - right.line
  })
}

/**
 * Extract protocol facts from document text.
 * @param docText - protocol Markdown text.
 * @param keywords - module keywords used for relevance classification.
 * @returns extracted facts.
 */
export function extract(docText: string, keywords: readonly string[]): ProtocolFacts {
  const topicsOut: TopicFact[] = []
  const seenTopics = new Set<string>()
  for (const match of docText.matchAll(new RegExp(TOPIC_RE.source, 'g'))) {
    const value = match[0]
    const topicMain = value.replace(/(\/\$\w+)+$/, '')
    if (seenTopics.has(topicMain)) continue
    seenTopics.add(topicMain)
    const line = lineNoAt(docText, match.index)
    topicsOut.push({
      value: topicMain,
      line,
      context: lineTextAt(docText, line).slice(0, 140),
      relevance: isRelevant(topicMain, keywords),
    })
  }

  const cmdsOut: CmdFact[] = []
  const seenCmds = new Set<string>()
  for (const match of docText.matchAll(new RegExp(CMD_TABLE_ROW_RE.source, 'gm'))) {
    const rawValue = match[1] ?? ''
    const cmdName = (match[2] ?? '').trim()
    const key = `${rawValue.toLowerCase()}\u0000${cmdName}`
    if (seenCmds.has(key)) continue
    seenCmds.add(key)
    const line = lineNoAt(docText, match.index)
    const lineText = lineTextAt(docText, line)
    cmdsOut.push({
      value: rawValue,
      name: cmdName.slice(0, 60),
      line,
      context_line: lineText.slice(0, 160),
      relevance: isRelevant(lineText, keywords),
    })
  }
  for (const match of docText.matchAll(new RegExp(CMD_HTML_ROW_RE.source, 'gi'))) {
    const rawValue = match[1] ?? ''
    const cmdName = (match[2] ?? '').replace(/<[^>]+>/g, '').trim()
    const key = `${rawValue.toLowerCase()}\u0000${cmdName}`
    if (seenCmds.has(key)) continue
    seenCmds.add(key)
    const line = lineNoAt(docText, match.index)
    cmdsOut.push({
      value: rawValue,
      name: cmdName.slice(0, 60),
      line,
      context_line: 'HTML table row',
      relevance: isRelevant(cmdName, keywords),
    })
  }

  const anchorsOut: AnchorFact[] = []
  const allHeadings: { start: number; level: number; title: string }[] = []
  for (const match of docText.matchAll(new RegExp(ALL_HEADINGS_RE.source, 'gm'))) {
    allHeadings.push({
      start: match.index,
      level: (match[1] ?? '').length,
      title: (match[2] ?? '').trim(),
    })
  }
  const lineCount = docText.split('\n').length
  for (const match of docText.matchAll(new RegExp(ANCHOR_HEADING_RE.source, 'gm'))) {
    const level = (match[1] ?? '').length
    const title = (match[2] ?? '').trim()
    const line = lineNoAt(docText, match.index)
    let nextLine = lineCount + 1
    for (const heading of allHeadings) {
      const headingLine = lineNoAt(docText, heading.start)
      if (headingLine > line && heading.level <= level) {
        nextLine = headingLine
        break
      }
    }
    anchorsOut.push({
      title,
      line,
      level,
      next_section_line: nextLine,
      relevance: isRelevant(title, keywords),
    })
  }

  const codecOut: CodecFact[] = []
  const seenCodec = new Set<string>()
  for (const keyword of CODEC_KEYWORDS) {
    const ascii = /^[\x00-\x7f]*$/.test(keyword)
    const pattern = ascii ? `\\b${escapeRegExp(keyword)}\\b` : escapeRegExp(keyword)
    for (const match of docText.matchAll(new RegExp(pattern, 'g'))) {
      const line = lineNoAt(docText, match.index)
      const signature = `${keyword}\u0000${line}`
      if (seenCodec.has(signature)) continue
      seenCodec.add(signature)
      const lineText = lineTextAt(docText, line)
      if (lineText.trim().length < 4) continue
      codecOut.push({
        keyword,
        line,
        context: lineText.slice(0, 140).trim(),
        relevance: isRelevant(lineText, keywords),
      })
      if (codecOut.length > 60) break
    }
  }

  sortFacts(topicsOut)
  sortFacts(cmdsOut)
  sortFacts(anchorsOut)
  sortFacts(codecOut)

  const facts: ProtocolFacts = {
    topics: topicsOut.slice(0, 80),
    cmds: cmdsOut.slice(0, 200),
    field_table_anchors: anchorsOut.slice(0, 150),
    codec_notes: codecOut.slice(0, 60),
  }
  if (cmdsOut.length === 0 && anchorsOut.length === 0) {
    const pipeLines = docText.split('\n').filter(line => line.trimStart().startsWith('|')).length
    const htmlTable = docText.toLowerCase().includes('<table')
    if (pipeLines >= 3 || htmlTable) {
      facts.table_variant_suspected = {
        pipe_table_lines: pipeLines,
        html_table: htmlTable,
        note: '文档含表格但 cmds/field_table_anchors 均空——疑似 markdown 变体'
          + '表格/非 0x CMD 形态（如 URL API/十进制 CMD），worker 须按 M-X3 '
          + '手工 grep 固化锚点，勿视作文档无表格',
      }
    }
  }
  return facts
}

/** Model-facing description of the protocol fact extractor. */
export const description = 'Extract protocol facts from a Markdown document: topics, 0x commands '
  + '(Markdown/HTML tables), field-table anchors, and codec notes with keyword relevance.'

/** Operation parameters mirroring the original `protocol_extractor.py` CLI flags. */
export const parameters = {
  docFile: {
    type: 'string',
    required: true,
    description: 'Protocol Markdown file path.',
  },
  moduleKeywords: {
    type: 'string',
    description: 'Comma-separated module keywords used to rank relevance.',
  },
  extractAll: {
    type: 'boolean',
    description: 'Extract everything without keyword filtering (preprocessed cache mode).',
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
 * Extract protocol facts and emit or write the JSON result.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON/summary output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const docDisplay = normalize(args.docFile)
  const docPath = resolve(ctx.cwd, args.docFile)
  if (!existsSync(docPath)) return fatal(`FATAL: doc file not found: ${docDisplay}`, 3)

  let docText: string
  try {
    docText = readFileSync(docPath, 'utf8').replace(/\r\n?/g, '\n')
  } catch (error) {
    return fatal(`FATAL: read error: ${error instanceof Error ? error.message : String(error)}`, 3)
  }

  const extractAll = args.extractAll === true
  const keywords: string[] = []
  if (args.moduleKeywords !== undefined && args.moduleKeywords !== '' && !extractAll) {
    keywords.push(...args.moduleKeywords.split(',').map(item => item.trim()).filter(item => item.length > 0))
  }
  const facts = extract(docText, keywords)
  const docMd5 = createHash('md5').update(docText, 'utf8').digest('hex').slice(0, 12)
  const result: ProtocolResult = {
    doc_file: docDisplay,
    doc_md5: docMd5,
    module_keywords: keywords,
    extract_all: extractAll,
    ...facts,
  }
  const output = pyJsonDumps(result, args.pretty === true)
  if (args.out !== undefined && args.out !== '') {
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, output, 'utf8')
    const message = `✓ protocol_extractor: topics=${facts.topics.length} `
      + `cmds=${facts.cmds.length} anchors=${facts.field_table_anchors.length} `
      + `codec=${facts.codec_notes.length} → ${args.out}`
    return { exitCode: 0, output: message, data: result }
  }
  return { exitCode: 0, output, data: result }
}
