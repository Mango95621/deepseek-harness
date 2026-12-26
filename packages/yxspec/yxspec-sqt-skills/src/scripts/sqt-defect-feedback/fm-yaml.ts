/**
 * Minimal YAML subset reader/writer mirroring the Python `fm_yaml.py` helper
 * (plan frontmatter and checklist parsing without third-party dependencies).
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-defect-feedback/fm-yaml
 */

import { pyRepr, pyStr } from './helpers.ts'

const INT_RE = /^[+-]?\d+$/
const FLOAT_RE = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/

/**
 * Strip an end-of-line comment while respecting quoted scalars.
 * @param line - source line.
 * @returns line without its trailing comment or trailing whitespace.
 */
function stripComment(line: string): string {
  let quote: string | null = null
  let i = 0
  while (i < line.length) {
    const ch = line[i] ?? ''
    if (quote !== null) {
      if (quote === "'" && ch === "'") {
        if (i + 1 < line.length && line[i + 1] === "'") {
          i += 2
          continue
        }
        quote = null
      } else if (quote === '"' && ch === '\\') {
        i += 2
        continue
      } else if (quote === '"' && ch === '"') {
        quote = null
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || ' \t'.includes(line[i - 1] ?? ' '))) {
      return line.slice(0, i).trimEnd()
    }
    i += 1
  }
  return line.trimEnd()
}

/**
 * Decide whether a quoted scalar body is closed.
 * @param body - scalar text after the opening quote.
 * @param quote - opening quote character.
 * @returns true once a matching closing quote is found.
 */
function quotedClosed(body: string, quote: string): boolean {
  let i = 0
  while (i < body.length) {
    const ch = body[i] ?? ''
    if (quote === "'" && ch === "'") {
      if (i + 1 < body.length && body[i + 1] === "'") {
        i += 2
        continue
      }
      return true
    }
    if (quote === '"' && ch === '\\') {
      i += 2
      continue
    }
    if (quote === '"' && ch === '"') {
      return true
    }
    i += 1
  }
  return false
}

/**
 * Unquote one quoted scalar token.
 * @param token - scalar token.
 * @returns unquoted scalar text.
 */
function unquote(token: string): string {
  if (token.length >= 2 && token[0] === token.at(-1) && (token[0] === "'" || token[0] === '"')) {
    const inner = token.slice(1, -1)
    if (token[0] === "'") return inner.replaceAll("''", "'")
    return inner.replace(/\\(.)/g, '$1')
  }
  return token
}

/**
 * Split a mapping entry on its first unquoted `: ` or trailing colon.
 * @param content - trimmed line or flow-map item.
 * @returns key, separator (`:` or empty), and remaining value text.
 */
function splitKey(content: string): [string, string, string] {
  let quote: string | null = null
  let i = 0
  while (i < content.length) {
    const ch = content[i] ?? ''
    if (quote !== null) {
      if (quote === "'" && ch === "'") {
        if (i + 1 < content.length && content[i + 1] === "'") {
          i += 2
          continue
        }
        quote = null
      } else if (quote === '"' && ch === '\\') {
        i += 2
        continue
      } else if (quote === '"' && ch === '"') {
        quote = null
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === ':' && (i + 1 >= content.length || ' \t'.includes(content[i + 1] ?? ''))) {
      const key = unquote(content.slice(0, i).trim())
      return [key, ':', content.slice(i + 1).trim()]
    }
    i += 1
  }
  return [content, '', '']
}

/**
 * Split flow sequence/map items on top-level commas.
 * @param inner - text inside `[]` or `{}`.
 * @returns trimmed non-empty item strings.
 */
function splitFlow(inner: string): string[] {
  const parts: string[] = []
  let quote: string | null = null
  let depth = 0
  let current = ''
  let i = 0
  while (i < inner.length) {
    const ch = inner[i] ?? ''
    if (quote !== null) {
      current += ch
      if (quote === "'" && ch === "'") {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        current += inner[i + 1] ?? ''
        i += 2
        continue
      } else if (quote === '"' && ch === '"') {
        quote = null
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
      current += ch
    } else if (ch === ']' || ch === '}') {
      depth -= 1
      current += ch
    } else if (ch === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
    } else {
      current += ch
    }
    i += 1
  }
  if (current) parts.push(current.trim())
  return parts.filter(part => part.length > 0)
}

/**
 * Parse one YAML scalar token.
 * @param token - raw scalar text.
 * @returns parsed scalar, array, or flow map.
 */
export function parseScalar(token: string): unknown {
  const trimmed = token.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return splitFlow(inner).map(part => parseScalar(part))
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim()
    const out: Record<string, unknown> = {}
    if (!inner) return out
    for (const part of splitFlow(inner)) {
      const [key, sep, value] = splitKey(part)
      if (!sep) throw new Error(`fm_yaml: 流式映射项缺少 ':': ${pyRepr(part)}`)
      out[key] = parseScalar(value)
    }
    return out
  }
  if (trimmed[0] === "'" || trimmed[0] === '"') return unquote(trimmed)
  const low = trimmed.toLowerCase()
  if (low === 'null' || low === '~') return null
  if (low === 'true') return true
  if (low === 'false') return false
  if (low === 'yes') return true
  if (low === 'no') return false
  if (INT_RE.test(trimmed)) return Number.parseInt(trimmed, 10)
  if (FLOAT_RE.test(trimmed) && /[.eE]/.test(trimmed)) return Number.parseFloat(trimmed)
  return trimmed
}

/** Decide whether a line opens a quoted scalar spanning multiple lines. */
function lineOpensQuoted(raw: string): boolean {
  let content = raw.replace(/^ +/, '')
  if (content.startsWith('- ')) content = content.slice(2).replace(/^ +/, '')
  const [, sep, rest] = splitKey(content)
  if (sep) content = rest
  content = content.trim()
  if (!content || (content[0] !== "'" && content[0] !== '"')) return false
  const quote = content[0]
  return !quotedClosed(content.slice(1), quote)
}

/** Line-oriented YAML subset parser mirroring the Python loader state machine. */
class Loader {
  private readonly lines: string[]
  private index = 0
  private inQuotedCont = false

  constructor(text: string) {
    this.lines = text.replaceAll('\t', '    ').split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
    if (this.lines.at(-1) === '') this.lines.pop()
  }

  /** Return the next meaningful line's indentation and trimmed content. */
  private peek(): [number, string] | null {
    while (this.index < this.lines.length) {
      const raw = this.lines[this.index] ?? ''
      const stripped = this.inQuotedCont || lineOpensQuoted(raw) ? raw : stripComment(raw)
      if (!stripped.trim()) {
        this.index += 1
        continue
      }
      const indent = stripped.length - stripped.replace(/^ +/, '').length
      return [indent, stripped.trim()]
    }
    return null
  }

  /** Parse the document root. */
  load(): unknown {
    const next = this.peek()
    if (next === null) return null
    const value = this.parseBlock(next[0])
    if (this.peek() !== null) {
      throw new Error('fm_yaml: 不支持多文档或顶层多余内容（--- 分隔多份请拆开解析）')
    }
    return value
  }

  /** Parse one nested block. */
  private parseBlock(indent: number): unknown {
    const next = this.peek()
    if (next === null) throw new Error('fm_yaml: internal empty block')
    const [currentIndent, content] = next
    if (currentIndent < indent) {
      throw new Error(`fm_yaml: 缩进异常（期望 ≥${indent}，实际 ${currentIndent}）: ${pyRepr(content)}`)
    }
    if (content.startsWith('- ') || content === '-') return this.parseList(currentIndent)
    return this.parseMap(currentIndent)
  }

  /** Parse a block mapping. */
  private parseMap(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (;;) {
      const next = this.peek()
      if (next === null || next[0] < indent) return out
      const [currentIndent, content] = next
      if (currentIndent > indent) {
        throw new Error(`fm_yaml: 映射键缩进过深: ${pyRepr(content)}`)
      }
      if (content.startsWith('- ')) {
        throw new Error(`fm_yaml: 映射位置出现序列项: ${pyRepr(content)}`)
      }
      const [key, sep, restRaw] = splitKey(content)
      if (!sep) {
        throw new Error(`fm_yaml: 行缺少 ': ' 分隔: ${pyRepr(content)}`)
      }
      this.index += 1
      const rest = restRaw.trim()
      if (!rest) {
        const next2 = this.peek()
        if (next2 !== null && next2[0] > indent) {
          out[key] = this.parseBlock(next2[0])
        } else if (
          next2 !== null && next2[0] === indent
          && (next2[1].startsWith('- ') || next2[1] === '-')
        ) {
          out[key] = this.parseList(indent)
        } else {
          out[key] = null
        }
      } else if (['|', '|-', '|+', '>', '>-', '>+'].includes(rest)) {
        out[key] = this.parseLiteral(rest, indent)
      } else if (rest[0] === "'" || rest[0] === '"') {
        out[key] = parseScalar(this.foldQuoted(rest, indent))
      } else {
        out[key] = parseScalar(this.foldPlain(rest, indent))
      }
    }
  }

  /** Fold continuation lines of a plain scalar. */
  private foldPlain(rest: string, keyIndent: number): string {
    let value = rest
    for (;;) {
      const next = this.peek()
      if (next === null || next[0] <= keyIndent) break
      value = `${value} ${next[1]}`
      this.index += 1
    }
    return value
  }

  /** Parse a block sequence. */
  private parseList(indent: number): unknown[] {
    const out: unknown[] = []
    for (;;) {
      const next = this.peek()
      if (next === null || next[0] < indent) return out
      const [currentIndent, content] = next
      if (currentIndent > indent) {
        throw new Error(`fm_yaml: 序列项缩进过深: ${pyRepr(content)}`)
      }
      if (!(content.startsWith('- ') || content === '-')) return out
      if (content === '-') {
        this.index += 1
        const next2 = this.peek()
        if (next2 !== null && next2[0] > indent) out.push(this.parseBlock(next2[0]))
        else out.push(null)
        continue
      }
      const item = content.slice(2).trim()
      if (item[0] === "'" || item[0] === '"') {
        this.index += 1
        out.push(parseScalar(this.foldQuoted(item, indent)))
        continue
      }
      const [key, sep, rest] = splitKey(item)
      if (sep) {
        const after = content.slice(2)
        const itemIndent = currentIndent + 2 + (after.length - after.replace(/^ +/, '').length)
        this.index += 1
        out.push(this.parseInlineMapEntry(key, rest, itemIndent, indent))
      } else {
        this.index += 1
        out.push(parseScalar(this.foldPlain(item, indent)))
      }
    }
  }

  /** Parse a quoted scalar, folding continuation lines. */
  private foldQuoted(token: string, floorIndent: number): string {
    const quote = token[0] ?? "'"
    const body = token.slice(1)
    if (quotedClosed(body, quote)) return quote + body
    this.inQuotedCont = true
    try {
      return this.foldQuotedCont(quote, body, floorIndent)
    } finally {
      this.inQuotedCont = false
    }
  }

  /** Continue reading a multi-line quoted scalar after an unclosed first line. */
  private foldQuotedCont(quote: string, body: string, floorIndent: number): string {
    let value = body
    for (;;) {
      const next = this.peek()
      if (next === null) throw new Error('fm_yaml: 引号标量未闭合')
      if (next[0] <= floorIndent) {
        throw new Error(`fm_yaml: 引号标量未闭合（行 ${this.index + 1}）`)
      }
      value += ` ${next[1]}`
      this.index += 1
      if (quotedClosed(value, quote)) return quote + value
    }
  }

  /** Parse a `- key: value` list item and its following same-indent keys. */
  private parseInlineMapEntry(
    firstKey: string,
    firstRestRaw: string,
    itemIndent: number,
    listIndent: number,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    let firstRest = firstRestRaw.trim()
    if (firstRest && (firstRest[0] === "'" || firstRest[0] === '"')) {
      firstRest = this.foldQuoted(firstRest, itemIndent)
    } else if (
      firstRest
      && !['|', '|-', '|+', '>', '>-', '>+'].includes(firstRest)
    ) {
      firstRest = this.foldPlain(firstRest, itemIndent)
    }
    if (!firstRest) {
      const next2 = this.peek()
      if (next2 !== null && next2[0] > listIndent) out[firstKey] = this.parseBlock(next2[0])
      else if (
        next2 !== null && next2[0] === itemIndent
        && (next2[1].startsWith('- ') || next2[1] === '-')
      ) out[firstKey] = this.parseList(itemIndent)
      else out[firstKey] = null
    } else if (['|', '|-', '|+', '>', '>-', '>+'].includes(firstRest)) {
      out[firstKey] = this.parseLiteral(firstRest, itemIndent)
    } else {
      out[firstKey] = parseScalar(firstRest)
    }
    for (;;) {
      const next = this.peek()
      if (next === null || next[0] !== itemIndent) return out
      const content = next[1]
      if (content.startsWith('- ')) return out
      const [key, sep, restRaw] = splitKey(content)
      if (!sep) return out
      this.index += 1
      const rest = restRaw.trim()
      if (!rest) {
        const next2 = this.peek()
        if (next2 !== null && next2[0] > itemIndent) out[key] = this.parseBlock(next2[0])
        else if (
          next2 !== null && next2[0] === itemIndent
          && (next2[1].startsWith('- ') || next2[1] === '-')
        ) out[key] = this.parseList(itemIndent)
        else out[key] = null
      } else if (['|', '|-', '|+', '>', '>-', '>+'].includes(rest)) {
        out[key] = this.parseLiteral(rest, itemIndent)
      } else if (rest[0] === "'" || rest[0] === '"') {
        out[key] = parseScalar(this.foldQuoted(rest, itemIndent))
      } else {
        out[key] = parseScalar(this.foldPlain(rest, itemIndent))
      }
    }
  }

  /** Parse a `|` or `>` literal/folded block scalar. */
  private parseLiteral(style: string, parentIndent: number): string {
    const folded = style.startsWith('>')
    const strip = style.endsWith('-')
    const block: string[] = []
    let base: number | null = null
    while (this.index < this.lines.length) {
      const raw = this.lines[this.index] ?? ''
      if (!raw.trim()) {
        block.push('')
        this.index += 1
        continue
      }
      const curIndent = raw.length - raw.replace(/^ +/, '').length
      if (curIndent <= parentIndent) break
      if (base === null) base = curIndent
      block.push(raw.length >= base ? raw.slice(base) : raw.replace(/^ +/, ''))
      this.index += 1
    }
    while (block.length > 0 && block.at(-1) === '') block.pop()
    let text: string
    if (folded) {
      text = block.filter(part => part.trim().length > 0).map(part => part.trim()).join(' ')
    } else {
      text = block.join('\n')
    }
    if (!strip) text += '\n'
    return text
  }
}

/**
 * Parse one YAML subset document with PyYAML-like semantics for the supported constructs.
 * @param text - YAML source text.
 * @returns parsed value (null for an empty document).
 */
export function safeLoad(text: string | null | undefined): unknown {
  if (text === null || text === undefined) return null
  return new Loader(text).load()
}

// oxlint-disable-next-line @stylistic/max-len
const NEEDS_QUOTE_RE = /^(?:null|Null|NULL|~|true|True|TRUE|false|False|FALSE|yes|no|Yes|No|[+-]?\d[\d_]*|\d+\.\d*|[-?:,\[\]{}#&*!|>'"%@`]\S*)/

/**
 * Quote one string scalar when PyYAML's block style would need quotes.
 * @param value - string value.
 * @returns plain or single-quoted YAML scalar.
 */
function quoteIfNeeded(value: string): string {
  if (value === '') return "''"
  if (
    value !== value.trim()
    || value.includes('\n')
    || NEEDS_QUOTE_RE.test(value)
    || value.includes(' #')
    || value.includes('\t#')
    || value.startsWith('#')
    || value.includes(': ')
    || value.endsWith(':')
  ) {
    return `'${value.replaceAll("'", "''")}'`
  }
  return value
}

/** Dump one scalar value in block style. */
function dumpScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (value === true) return 'true'
  if (value === false) return 'false'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return `[${value.map(item => dumpFlowItem(item)).join(', ')}]`
  }
  if (isObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return '{}'
    return `{${entries.map(([key, item]) => `${dumpFlowItem(key)}: ${dumpFlowItem(item)}`).join(', ')}}`
  }
  return quoteIfNeeded(pyStr(value))
}

/** Whether a value is a non-null object (not an array). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Dump an item nested inside a flow `[]` or `{}`. */
function dumpFlowItem(value: unknown): string {
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
  return dumpScalar(value)
}

/** Build a literal block for a multiline string. */
function literalBlock(text: string, indent: number): string[] {
  const style = text.endsWith('\n') ? '|' : '|-'
  let lines = text.split('\n')
  if (style === '|') lines = lines.slice(0, -1)
  const body = lines.map(line => (line ? `${' '.repeat(indent + 2)}${line}` : ''))
  return [`${' '.repeat(indent)}${style}`, ...body]
}

/** Build scalar value lines with an optional leading key. */
function scalarValueLines(key: string, value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent)
  if (typeof value === 'string' && value.includes('\n')) {
    const lines = literalBlock(value, indent)
    return [`${pad}${key}: ${(lines[0] ?? '').trim()}`, ...lines.slice(1)]
  }
  return [`${pad}${key}: ${dumpScalar(value)}`]
}

/** Append block-style lines for a value. */
function dumpBlock(obj: unknown, indent: number, out: string[]): void {
  const pad = ' '.repeat(indent)
  if (isObject(obj)) {
    for (const [rawKey, value] of Object.entries(obj)) {
      const key = quoteIfNeeded(rawKey)
      if (isObject(value) && Object.keys(value).length > 0) {
        out.push(`${pad}${key}:`)
        dumpBlock(value, indent + 2, out)
      } else if (Array.isArray(value) && value.length > 0) {
        out.push(`${pad}${key}:`)
        dumpBlock(value, indent, out)
      } else {
        out.push(...scalarValueLines(key, value, indent))
      }
    }
  } else if (Array.isArray(obj)) {
    for (const item of obj) {
      if (isObject(item) && Object.keys(item).length > 0) {
        const sub: string[] = []
        let first = true
        dumpBlock(item, 0, sub)
        for (const line of sub) {
          if (first) {
            out.push(`${pad}- ${line}`)
            first = false
          } else {
            out.push(`${pad}  ${line}`)
          }
        }
      } else if (Array.isArray(item) && item.length > 0) {
        out.push(`${pad}-`)
        dumpBlock(item, indent + 2, out)
      } else if (typeof item === 'string' && item.includes('\n')) {
        out.push(...literalBlock(item, indent))
      } else {
        out.push(`${pad}- ${dumpScalar(item)}`)
      }
    }
  } else {
    out.push(`${pad}${dumpScalar(obj)}`)
  }
}

/**
 * Dump a value in YAML block style matching `fm_yaml.dump`.
 * @param obj - value to serialize.
 * @param allowUnicode - accepted for Python parity; output always keeps unicode.
 * @param sortKeys - sort top-level mapping keys when true.
 * @param defaultFlowStyle - accepted for Python parity; block style is always used.
 * @returns YAML text ending with a newline when non-empty.
 */
export function dump(
  obj: unknown,
  allowUnicode = true,
  sortKeys = true,
  defaultFlowStyle = true,
): string {
  void allowUnicode
  void defaultFlowStyle
  let value = obj
  if (isObject(value) && sortKeys) {
    const sorted = Object.entries(value).sort((a, b) => {
      const left = pyStr(a[0])
      const right = pyStr(b[0])
      return left < right ? -1 : left > right ? 1 : 0
    })
    value = Object.fromEntries(sorted)
  }
  const out: string[] = []
  dumpBlock(value, 0, out)
  return out.join('\n') + (out.length > 0 ? '\n' : '')
}
