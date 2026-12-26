/**
 * PyYAML-compatible YAML reader and block-style writer for the PRD analysis
 * scripts. Supports the YAML constructs used by the skill templates, rules,
 * configuration files, partial extracts, and merged documents.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/yaml-io
 */

import { pySplitLines } from './py-compat.ts'

/** A value produced by the YAML loader. */
export type YamlValue = null | boolean | number | string | YamlValue[] | { [key: string]: YamlValue }

/** Raised when YAML input cannot be parsed. */
export class YamlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'YamlError'
  }
}

/** Options controlling YAML serialization. */
export interface YamlDumpOptions {
  /** Sort mapping keys instead of preserving insertion order (default false). */
  sortKeys?: boolean
  /** Indentation width for nested blocks (default 2). */
  indent?: number
}

interface Cursor {
  lines: string[]
  index: number
}

interface LineInfo {
  raw: string
  indent: number
  content: string
}

function lineInfo(raw: string): LineInfo {
  let indent = 0
  while (indent < raw.length && raw[indent] === ' ') indent += 1
  return { raw, indent, content: raw.slice(indent).trimEnd() }
}

function isIgnorable(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.length === 0 || trimmed.startsWith('#')
}

function skipIgnorable(cursor: Cursor): void {
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index] ?? ''
    if (!isIgnorable(line)) break
    cursor.index += 1
  }
}

/** Remove a YAML inline comment outside quotes and flow collections. */
function stripInlineComment(input: string): string {
  let quote: string | null = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? ''
    if (quote !== null) {
      if (quote === '"' && escaped) {
        escaped = false
      } else if (quote === '"' && ch === '\\') {
        escaped = true
      } else if (quote === "'" && ch === "'" && input[i + 1] === "'") {
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (ch === '#' && depth === 0 && (i === 0 || /\s/.test(input[i - 1] ?? ''))) {
      return input.slice(0, i).trimEnd()
    }
  }
  return input.trimEnd()
}

/** Locate the top-level `:` separating a mapping key from its value. */
function findMappingSeparator(content: string): number {
  let quote: string | null = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i] ?? ''
    if (quote !== null) {
      if (quote === '"' && escaped) escaped = false
      else if (quote === '"' && ch === '\\') escaped = true
      else if (quote === "'" && ch === "'" && content[i + 1] === "'") i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ':' && depth === 0) {
      const next = content[i + 1]
      if (next === undefined || /\s/.test(next)) return i
    }
  }
  return -1
}

/** Decode the body of a double-quoted YAML scalar. */
function decodeDoubleQuoted(inner: string): string {
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? ''
    if (ch !== '\\') {
      out += ch
      continue
    }
    i += 1
    const esc = inner[i] ?? ''
    if (esc === 'n') out += '\n'
    else if (esc === 'r') out += '\r'
    else if (esc === 't') out += '\t'
    else if (esc === '0') out += '\0'
    else if (esc === 'a') out += '\x07'
    else if (esc === 'b') out += '\b'
    else if (esc === 'v') out += '\v'
    else if (esc === 'f') out += '\f'
    else if (esc === 'e') out += '\x1b'
    else if (esc === 'N') out += '\u0085'
    else if (esc === '_') out += '\u00a0'
    else if (esc === 'L') out += '\u2028'
    else if (esc === 'P') out += '\u2029'
    else if (esc === 'x' || esc === 'u' || esc === 'U') {
      const width = esc === 'x' ? 2 : esc === 'u' ? 4 : 8
      const hex = inner.slice(i + 1, i + 1 + width)
      const code = Number.parseInt(hex, 16)
      if (!Number.isNaN(code)) out += String.fromCodePoint(code)
      i += width
    } else if (esc === '/') out += '/'
    else if (esc === ' ' || esc === '"' || esc === '\\') out += esc
    else out += esc
  }
  return out
}

const NULL_WORDS = new Set(['null', 'Null', 'NULL', '~'])
const TRUE_WORDS = new Set(['true', 'True', 'TRUE', 'yes', 'Yes', 'YES', 'on', 'On', 'ON'])
const FALSE_WORDS = new Set(['false', 'False', 'FALSE', 'no', 'No', 'NO', 'off', 'Off', 'OFF'])

function parsePlainScalar(raw: string): YamlValue {
  const text = raw.trim()
  if (text.length === 0) return null
  if (NULL_WORDS.has(text)) return null
  if (TRUE_WORDS.has(text)) return true
  if (FALSE_WORDS.has(text)) return false
  if (/^[+-]?0x[0-9a-fA-F]+$/.test(text)) return Number.parseInt(text.replace(/^\+/, ''), 16)
  if (/^[+-]?0o[0-7]+$/.test(text)) return Number.parseInt(text.replace(/^[+-]?0o/, ''), 8)
  if (/^[+-]?(?:0|[1-9][0-9_]*)$/.test(text)) return Number.parseInt(text.replaceAll('_', ''), 10)
  if (/^[+-]?(?:[0-9][0-9_]*)?\.[0-9_]+(?:[eE][+-]?[0-9]+)?$/.test(text)
    || /^[+-]?[0-9][0-9_]*[eE][+-]?[0-9]+$/.test(text)) {
    return Number.parseFloat(text.replaceAll('_', ''))
  }
  if (/^[+-]?\.(?:inf|Inf|INF)$/.test(text)) return text.startsWith('-') ? -Infinity : Infinity
  if (/^\.(?:nan|NaN|NAN)$/.test(text)) return Number.NaN
  return text
}

function parseQuotedScalar(raw: string): string | null {
  const text = raw.trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return decodeDoubleQuoted(text.slice(1, -1))
  }
  if (text.startsWith("'") || text.startsWith('"')) {
    const quote = text[0]
    if (quote === "'") {
      const match = /^'(.*)'$/.exec(text)
      return match === null ? null : (match[1] ?? '').replaceAll("''", "'")
    }
    const match = /^"((?:[^"\\]|\\.)*)"$/.exec(text)
    return match === null ? null : decodeDoubleQuoted(match[1] ?? '')
  }
  return null
}

function splitFlowItems(inner: string): string[] {
  const items: string[] = []
  let buffer = ''
  let depth = 0
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? ''
    if (quote !== null) {
      buffer += ch
      if (quote === '"' && escaped) escaped = false
      else if (quote === '"' && ch === '\\') escaped = true
      else if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        buffer += "'"
        i += 1
      } else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buffer += ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
      buffer += ch
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
      buffer += ch
    } else if (ch === ',' && depth === 0) {
      items.push(buffer)
      buffer = ''
    } else {
      buffer += ch
    }
  }
  if (buffer.trim().length > 0) items.push(buffer)
  return items
}

function parseFlowValue(raw: string): YamlValue {
  const text = stripInlineComment(raw).trim()
  if (text.length === 0) return null
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitFlowItems(inner).map(item => parseFlowValue(item))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    const out: Record<string, YamlValue> = {}
    if (inner.length === 0) return out
    for (const item of splitFlowItems(inner)) {
      const trimmed = item.trim()
      if (trimmed.length === 0) continue
      const sep = findMappingSeparator(trimmed)
      if (sep < 0) {
        out[parseKeyText(trimmed)] = null
        continue
      }
      const key = parseKeyText(trimmed.slice(0, sep).trim())
      out[key] = parseFlowValue(trimmed.slice(sep + 1))
    }
    return out
  }
  const quoted = parseQuotedScalar(text)
  if (quoted !== null) return quoted
  return parsePlainScalar(text)
}

function parseKeyText(raw: string): string {
  const text = raw.trim()
  const quoted = parseQuotedScalar(text)
  if (quoted !== null) return quoted
  if (text.startsWith('!!')) {
    const space = text.indexOf(' ')
    if (space >= 0) return parseKeyText(text.slice(space + 1))
  }
  return text
}

/** Track whether flow brackets are balanced outside quotes. */
function flowBalance(text: string): number {
  let balance = 0
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (quote !== null) {
      if (quote === '"' && escaped) escaped = false
      else if (quote === '"' && ch === '\\') escaped = true
      else if (quote === "'" && ch === "'" && text[i + 1] === "'") i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '[' || ch === '{') balance += 1
    else if (ch === ']' || ch === '}') balance -= 1
  }
  return balance
}

/** Track whether a quoted scalar has a closing quote. */
function quoteClosed(text: string): boolean {
  const quote = text[0]
  if (quote !== '"' && quote !== "'") return true
  if (text.length < 2) return false
  let escaped = false
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (quote === '"' && escaped) {
      escaped = false
      continue
    }
    if (quote === '"' && ch === '\\') {
      escaped = true
      continue
    }
    if (quote === "'" && ch === "'" && text[i + 1] === "'") {
      i += 1
      continue
    }
    if (ch === quote) {
      const rest = text.slice(i + 1).trim()
      return rest.length === 0 || rest.startsWith('#')
    }
  }
  return false
}

function parseBlockScalar(indicator: string, parentIndent: number, cursor: Cursor): string {
  const folded = indicator.startsWith('>')
  const chomp = indicator.includes('-') ? 'strip' : indicator.includes('+') ? 'keep' : 'clip'
  const digitMatch = /[1-9]/.exec(indicator)
  const explicitIndent = digitMatch === null ? null : Number.parseInt(digitMatch[0], 10)
  const collected: string[] = []
  let contentIndent: number | null = explicitIndent === null ? null : parentIndent + explicitIndent
  while (cursor.index < cursor.lines.length) {
    const raw = cursor.lines[cursor.index] ?? ''
    if (raw.trim().length === 0) {
      collected.push('')
      cursor.index += 1
      continue
    }
    const info = lineInfo(raw)
    if (info.indent <= parentIndent) break
    if (contentIndent === null) contentIndent = info.indent
    if (info.indent < contentIndent) break
    collected.push(raw.slice(contentIndent))
    cursor.index += 1
  }
  // Drop leading blank lines that PyYAML discards only when indentation is discovered later.
  const trailingBlanks: string[] = []
  while (collected.length > 0 && (collected.at(-1) ?? '') === '') {
    const value = collected.pop()
    if (value !== undefined) trailingBlanks.push(value)
  }
  let body: string
  if (folded) {
    let out = ''
    for (let i = 0; i < collected.length; i += 1) {
      const line = collected[i] ?? ''
      if (line.length === 0) {
        out += '\n'
      } else if (out.length > 0 && !out.endsWith('\n')) {
        out += ` ${line}`
      } else {
        out += line
      }
    }
    body = out
  } else {
    body = collected.join('\n')
  }
  if (body.length === 0) {
    if (chomp === 'keep' && trailingBlanks.length > 0) return '\n'.repeat(trailingBlanks.length)
    return ''
  }
  if (chomp === 'strip') return body
  if (chomp === 'clip') return `${body}\n`
  return `${body}\n${'\n'.repeat(trailingBlanks.length)}`
}

function looksLikeMapping(content: string): boolean {
  if (content.length === 0) return false
  if (content.startsWith('- ') || content === '-') return false
  return findMappingSeparator(content) >= 0
}

function readFlowOrQuoted(first: string, cursor: Cursor): YamlValue {
  let combined = first
  const trimmed = first.trim()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    while (flowBalance(combined) > 0) {
      if (cursor.index >= cursor.lines.length) throw new YamlError('unexpected end of flow collection')
      const raw = cursor.lines[cursor.index] ?? ''
      cursor.index += 1
      combined += `\n${raw}`
    }
    return parseFlowValue(combined)
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    while (!quoteClosed(combined)) {
      if (cursor.index >= cursor.lines.length) throw new YamlError('unterminated quoted scalar')
      const raw = cursor.lines[cursor.index] ?? ''
      cursor.index += 1
      combined += ` ${raw.trim()}`
    }
    return parseFlowValue(combined)
  }
  return parseFlowValue(combined)
}

function parseValueForEntry(valueRaw: string, entryIndent: number, cursor: Cursor): YamlValue {
  const cleaned = stripInlineComment(valueRaw).trim()
  if (cleaned.length === 0) {
    skipIgnorable(cursor)
    const next = cursor.index < cursor.lines.length ? lineInfo(cursor.lines[cursor.index] ?? '') : null
    if (next === null) return null
    if (next.indent > entryIndent) {
      return parseBlock(cursor, next.indent)
    }
    if (next.indent === entryIndent && (next.content === '-' || next.content.startsWith('- '))) {
      return parseSequence(cursor, entryIndent)
    }
    return null
  }
  if (/^[|>](?:[+-]?[1-9]?|[1-9][+-]?)?$/.test(cleaned)) {
    return parseBlockScalar(cleaned, entryIndent, cursor)
  }
  const value = readFlowOrQuoted(cleaned, cursor)
  if (typeof value !== 'string' || cleaned.startsWith('"') || cleaned.startsWith("'")
    || cleaned.startsWith('[') || cleaned.startsWith('{') || cleaned.startsWith('!')) {
    return value
  }
  // Fold plain-scalar continuation lines.
  let combined = cleaned
  for (;;) {
    const nextIndex = cursor.index
    let j = nextIndex
    while (j < cursor.lines.length && isIgnorable(cursor.lines[j] ?? '')) j += 1
    if (j >= cursor.lines.length) break
    const info = lineInfo(cursor.lines[j] ?? '')
    if (info.indent <= entryIndent) break
    if (looksLikeMapping(info.content) || info.content.startsWith('- ') || info.content === '-') break
    combined += ` ${stripInlineComment(info.content).trim()}`
    cursor.index = j + 1
  }
  return parseFlowValue(combined)
}

function parseMappingInto(cursor: Cursor, indent: number, out: Record<string, YamlValue>): void {
  for (;;) {
    skipIgnorable(cursor)
    if (cursor.index >= cursor.lines.length) break
    const info = lineInfo(cursor.lines[cursor.index] ?? '')
    if (info.indent < indent) break
    if (info.indent > indent) throw new YamlError(`unexpected indentation: ${info.content}`)
    if (info.content === '-' || info.content.startsWith('- ')) break
    const sep = findMappingSeparator(info.content)
    if (sep < 0) throw new YamlError(`could not find expected ':' in line: ${info.content}`)
    const key = parseKeyText(info.content.slice(0, sep))
    const valueRaw = info.content.slice(sep + 1)
    cursor.index += 1
    out[key] = parseValueForEntry(valueRaw, indent, cursor)
  }
}

function parseMapping(cursor: Cursor, indent: number): Record<string, YamlValue> {
  const out: Record<string, YamlValue> = {}
  parseMappingInto(cursor, indent, out)
  return out
}

function parseSequenceItemMap(
  cursor: Cursor,
  itemIndent: number,
  content: string,
): Record<string, YamlValue> {
  const sep = findMappingSeparator(content)
  if (sep < 0) throw new YamlError(`invalid sequence mapping entry: ${content}`)
  const out: Record<string, YamlValue> = {}
  const key = parseKeyText(content.slice(0, sep))
  const valueRaw = content.slice(sep + 1)
  out[key] = parseValueForEntry(valueRaw, itemIndent, cursor)
  parseMappingInto(cursor, itemIndent, out)
  return out
}

function parseSequence(cursor: Cursor, indent: number): YamlValue[] {
  const items: YamlValue[] = []
  for (;;) {
    skipIgnorable(cursor)
    if (cursor.index >= cursor.lines.length) break
    const info = lineInfo(cursor.lines[cursor.index] ?? '')
    if (info.indent < indent) break
    if (info.indent > indent) throw new YamlError(`unexpected indentation in sequence: ${info.content}`)
    if (!(info.content === '-' || info.content.startsWith('- '))) break
    const afterDash = info.content.slice(1)
    const leading = afterDash.length - afterDash.trimStart().length
    const rest = afterDash.trimStart()
    const itemIndent = indent + 1 + leading
    cursor.index += 1
    if (rest.length === 0) {
      skipIgnorable(cursor)
      const next = cursor.index < cursor.lines.length ? lineInfo(cursor.lines[cursor.index] ?? '') : null
      if (next !== null && next.indent > indent) {
        items.push(parseBlock(cursor, next.indent))
      } else {
        items.push(null)
      }
      continue
    }
    const restNoComment = stripInlineComment(rest).trim()
    if (/^[|>](?:[+-]?[1-9]?|[1-9][+-]?)?$/.test(restNoComment)) {
      items.push(parseBlockScalar(restNoComment, indent, cursor))
      continue
    }
    const startsFlowOrQuote = restNoComment.startsWith('[') || restNoComment.startsWith('{')
      || restNoComment.startsWith('"') || restNoComment.startsWith("'")
    if (!startsFlowOrQuote && looksLikeMapping(restNoComment)) {
      items.push(parseSequenceItemMap(cursor, itemIndent, restNoComment))
      continue
    }
    const value = readFlowOrQuoted(restNoComment, cursor)
    if (typeof value === 'string' && !startsFlowOrQuote) {
      // Fold sequence plain-scalar continuation lines.
      let combined = value
      for (;;) {
        let j = cursor.index
        while (j < cursor.lines.length && isIgnorable(cursor.lines[j] ?? '')) j += 1
        if (j >= cursor.lines.length) break
        const next = lineInfo(cursor.lines[j] ?? '')
        if (next.indent <= indent) break
        combined += ` ${stripInlineComment(next.content).trim()}`
        cursor.index = j + 1
      }
      items.push(parseFlowValue(combined))
    } else {
      items.push(value)
    }
  }
  return items
}

function parseBlock(cursor: Cursor, indent: number): YamlValue {
  skipIgnorable(cursor)
  if (cursor.index >= cursor.lines.length) return null
  const info = lineInfo(cursor.lines[cursor.index] ?? '')
  if (info.indent < indent) return null
  if (info.content === '-' || info.content.startsWith('- ')) return parseSequence(cursor, info.indent)
  return parseMapping(cursor, info.indent)
}

function stripDirectiveLines(lines: string[]): string[] {
  const out = lines.filter(line => !line.trimStart().startsWith('%'))
  return out
}

function splitDocuments(text: string): string[][] {
  const rawLines = pySplitLines(text.replace(/^\uFEFF/, ''))
  const documents: string[][] = []
  let current: string[] = []
  for (const line of stripDirectiveLines(rawLines)) {
    if (/^---\s*(?:#.*)?$/.test(line)) {
      documents.push(current)
      current = []
      continue
    }
    if (/^\.\.\.\s*(?:#.*)?$/.test(line)) {
      documents.push(current)
      current = []
      continue
    }
    current.push(line)
  }
  documents.push(current)
  return documents
}

function parseDocumentLines(lines: string[]): YamlValue {
  const cursor: Cursor = { lines, index: 0 }
  skipIgnorable(cursor)
  if (cursor.index >= cursor.lines.length) return null
  const first = lineInfo(cursor.lines[cursor.index] ?? '')
  const value = parseBlock(cursor, first.indent)
  skipIgnorable(cursor)
  if (cursor.index < cursor.lines.length) {
    throw new YamlError(`unexpected trailing content: ${cursor.lines[cursor.index] ?? ''}`)
  }
  return value
}

function documentHasContent(lines: string[]): boolean {
  return lines.some(line => !isIgnorable(line) && !/^---|^\.\.\./.test(line.trim()))
}

/**
 * Parse all YAML documents in a stream, mirroring `yaml.safe_load_all`.
 * @param text - YAML source text.
 * @returns parsed documents in order.
 */
export function loadYamlAll(text: string): YamlValue[] {
  const docs = splitDocuments(text).filter(documentHasContent)
  return docs.map(parseDocumentLines)
}

/**
 * Parse one YAML document, mirroring `yaml.safe_load`.
 * @param text - YAML source text.
 * @returns parsed value, or null for an empty document.
 */
export function loadYaml(text: string): YamlValue {
  const docs = splitDocuments(text).filter(documentHasContent)
  if (docs.length === 0) return null
  if (docs.length > 1) {
    throw new YamlError('expected a single document in the stream, but found another document')
  }
  return parseDocumentLines(docs[0] ?? [])
}

/**
 * Parse only the first document without rejecting subsequent documents.
 * @param text - YAML source text.
 * @returns parsed first YAML document.
 */
export function loadFirstYamlDocument(text: string): YamlValue {
  const docs = splitDocuments(text).filter(documentHasContent)
  if (docs.length === 0) return null
  return parseDocumentLines(docs[0] ?? [])
}

const SPECIAL_START = /^[\-?:,\[\]{}#&*!|>'"%@`]/
const NUMBER_LIKE = /^[+-]?(?:0x[0-9a-fA-F]+|0o[0-7]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.(?:inf|Inf|INF|nan|NaN|NAN))$/

function scalarNeedsQuoting(text: string): boolean {
  if (text.length === 0) return true
  if (text !== text.trim()) return true
  if (/[\x00-\x1f\x7f]/.test(text)) return true
  if (NULL_WORDS.has(text) || TRUE_WORDS.has(text) || FALSE_WORDS.has(text)) return true
  if (NUMBER_LIKE.test(text)) return true
  if (SPECIAL_START.test(text)) return true
  if (text.includes(': ') || text.endsWith(':')) return true
  if (text.includes(' #')) return true
  if (/[\[\]{}]/.test(text)) return true
  if (text.includes(',') && text.startsWith('')) {
    // Commas only require quoting at flow start; keep plain commas readable.
  }
  return false
}

function quoteString(text: string): string {
  if (text.includes("'") && !text.includes('"') && !/[\x00-\x1f\x7f]/.test(text)) {
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`
  }
  return `'${text.replaceAll("'", "''")}'`
}

function scalarText(value: YamlValue): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '.nan'
    if (value === Infinity) return '.inf'
    if (value === -Infinity) return '-.inf'
    return String(value)
  }
  if (typeof value !== 'string') return 'null'
  const text = value
  if (text.includes('\n')) return text
  return scalarNeedsQuoting(text) ? quoteString(text) : text
}

function isMultilineString(value: YamlValue): value is string {
  return typeof value === 'string' && value.includes('\n')
}

function emitBlockScalar(value: string, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const trailingNewlines = /\n*$/.exec(value)?.[0].length ?? 0
  const body = value.slice(0, value.length - trailingNewlines)
  const header = trailingNewlines === 0 ? '|-' : trailingNewlines > 1 ? '|+' : '|'
  const lines = body.split('\n').map(line => (line.length > 0 ? `${pad}${line}` : ''))
  return [` ${header}`, ...lines]
}

function isYamlMap(value: YamlValue): value is { [key: string]: YamlValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dumpBlock(value: YamlValue, indent: number, options: Required<YamlDumpOptions>): string[] {
  if (isYamlMap(value)) return dumpMapping(value, indent, options)
  if (Array.isArray(value)) return dumpSequence(value, indent, options)
  return [`${' '.repeat(indent)}${scalarText(value)}`]
}

function dumpMapping(
  value: { [key: string]: YamlValue },
  indent: number,
  options: Required<YamlDumpOptions>,
): string[] {
  let keys = Object.keys(value)
  if (options.sortKeys) keys = keys.sort()
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const key of keys) {
    const item = value[key] ?? null
    const keyText = scalarNeedsQuoting(key) ? quoteString(key) : key
    if (isMultilineString(item)) {
      const scalar = emitBlockScalar(item, indent + options.indent)
      const [header, ...body] = scalar
      lines.push(`${pad}${keyText}:${header ?? ' |-'}`)
      lines.push(...body)
    } else if (Array.isArray(item)) {
      if (item.length === 0) {
        lines.push(`${pad}${keyText}: []`)
      } else {
        lines.push(`${pad}${keyText}:`)
        lines.push(...dumpSequence(item, indent + options.indent, options))
      }
    } else if (isYamlMap(item)) {
      if (Object.keys(item).length === 0) {
        lines.push(`${pad}${keyText}: {}`)
      } else {
        lines.push(`${pad}${keyText}:`)
        lines.push(...dumpMapping(item, indent + options.indent, options))
      }
    } else {
      lines.push(`${pad}${keyText}: ${scalarText(item)}`)
    }
  }
  return lines
}

function dumpSequence(
  value: YamlValue[],
  indent: number,
  options: Required<YamlDumpOptions>,
): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const item of value) {
    if (isMultilineString(item)) {
      const scalar = emitBlockScalar(item, indent + options.indent + 2)
      lines.push(`${pad}-${scalar[0] ?? ' |-'}`)
      lines.push(...scalar.slice(1))
    } else if (Array.isArray(item)) {
      if (item.length === 0) {
        lines.push(`${pad}- []`)
      } else {
        lines.push(`${pad}-`)
        lines.push(...dumpSequence(item, indent + options.indent, options))
      }
    } else if (isYamlMap(item)) {
      if (Object.keys(item).length === 0) {
        lines.push(`${pad}- {}`)
      } else {
        const mapLines = dumpMapping(item, indent + 2, options)
        const first = mapLines[0] ?? ''
        lines.push(`${pad}- ${first.slice(indent + 2)}`)
        lines.push(...mapLines.slice(1))
      }
    } else if (item === null || item === undefined) {
      lines.push(`${pad}- null`)
    } else {
      lines.push(`${pad}- ${scalarText(item)}`)
    }
  }
  return lines
}

/**
 * Serialize a value in PyYAML block style.
 * @param value - value to serialize.
 * @param options - sorting and indentation options.
 * @returns YAML text ending with a newline.
 */
export function dumpYaml(value: unknown, options: YamlDumpOptions = {}): string {
  const resolved: Required<YamlDumpOptions> = {
    sortKeys: options.sortKeys === true,
    indent: options.indent ?? 2,
  }
  const typed = value as YamlValue
  if (isYamlMap(typed) && Object.keys(typed).length === 0) return '{}\n'
  if (Array.isArray(typed) && typed.length === 0) return '[]\n'
  return `${dumpBlock(typed, 0, resolved).join('\n')}\n`
}

/**
 * Check whether a raw YAML stream contains more than one non-empty document.
 * @param text - YAML source text.
 * @returns true when multiple documents are present.
 */
export function hasMultipleYamlDocuments(text: string): boolean {
  return splitDocuments(text).filter(documentHasContent).length > 1
}
