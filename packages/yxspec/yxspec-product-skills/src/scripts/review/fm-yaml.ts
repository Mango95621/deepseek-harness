/**
 * Minimal YAML-subset reader and block-style writer for plan frontmatter and
 * checklist files, converted from `fm_yaml.py`. Supports block mappings and
 * sequences, flow sequences/mappings on one line, quoted/plain scalars,
 * literal/folded blocks, and comments; unsupported constructs throw.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/review/fm-yaml
 */

/** A parsed YAML value. */
export type YamlValue = null | boolean | number | string | YamlValue[] | YamlRecord

/** A YAML mapping record. */
export interface YamlRecord {
  [key: string]: YamlValue | undefined
}

const INT_RE = /^[+-]?\d+$/
const FLOAT_RE = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/

/** Python-style repr for error messages. */
function pyRepr(value: unknown): string {
  if (typeof value !== 'string') return String(value)
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
  if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
  return `'${escaped.replaceAll("'", "\\'")}'`
}

/** Split text using Python `str.splitlines()` semantics. */
function splitLines(text: string): string[] {
  if (text === '') return []
  return text.split(/\r\n|\n|\r/u)
}

/** Strip an end-of-line comment while respecting quoted scalars. */
function stripComment(line: string): string {
  let quote: string | null = null
  let i = 0
  while (i < line.length) {
    const c = line[i] ?? ''
    if (quote !== null) {
      if (quote === "'" && c === "'") {
        if (i + 1 < line.length && line[i + 1] === "'") {
          i += 2
          continue
        }
        quote = null
      } else if (quote === '"' && c === '\\') {
        i += 2
        continue
      } else if (quote === '"' && c === '"') {
        quote = null
      }
    } else if (c === "'" || c === '"') {
      quote = c
    } else if (c === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i).trimEnd()
    }
    i += 1
  }
  return line.trimEnd()
}

/** Whether a quoted scalar body (without the opening quote) is closed. */
function quotedClosed(body: string, q: string): boolean {
  let i = 0
  const n = body.length
  while (i < n) {
    const c = body[i] ?? ''
    if (q === "'" && c === "'") {
      if (i + 1 < n && body[i + 1] === "'") {
        i += 2
        continue
      }
      return true
    }
    if (q === '"' && c === '\\') {
      i += 2
      continue
    }
    if (q === '"' && c === '"') return true
    i += 1
  }
  return false
}

/** Unquote a scalar token when wrapped in matching single or double quotes. */
function unquote(tok: string): string {
  if (tok.length >= 2 && tok[0] === tok[tok.length - 1] && (tok[0] === "'" || tok[0] === '"')) {
    const inner = tok.slice(1, -1)
    if (tok[0] === "'") return inner.replaceAll("''", "'")
    return inner.replace(/\\(.)/gsu, '$1')
  }
  return tok
}

/** Split a mapping line into key, separator marker, and rest. */
function splitKey(content: string): [string, string, string] {
  let quote: string | null = null
  let i = 0
  while (i < content.length) {
    const c = content[i] ?? ''
    if (quote !== null) {
      if (quote === "'" && c === "'") {
        if (i + 1 < content.length && content[i + 1] === "'") {
          i += 2
          continue
        }
        quote = null
      } else if (quote === '"' && c === '\\') {
        i += 2
        continue
      } else if (quote === '"' && c === '"') {
        quote = null
      }
    } else if (c === "'" || c === '"') {
      quote = c
    } else if (c === ':' && (i + 1 >= content.length || content[i + 1] === ' ' || content[i + 1] === '\t')) {
      const key = unquote(content.slice(0, i).trim())
      return [key, ':', content.slice(i + 1).trim()]
    }
    i += 1
  }
  return [content, '', '']
}

/** Split comma-separated flow items while respecting quotes and nesting. */
function splitFlow(inner: string): string[] {
  const parts: string[] = []
  let quote: string | null = null
  let depth = 0
  let cur: string[] = []
  let i = 0
  while (i < inner.length) {
    const c = inner[i] ?? ''
    if (quote !== null) {
      cur.push(c)
      if (quote === "'" && c === "'") {
        quote = null
      } else if (quote === '"' && c === '\\' && i + 1 < inner.length) {
        cur.push(inner[i + 1] ?? '')
        i += 2
        continue
      } else if (quote === '"' && c === '"') {
        quote = null
      }
    } else if (c === "'" || c === '"') {
      quote = c
      cur.push(c)
    } else if (c === '[' || c === '{') {
      depth += 1
      cur.push(c)
    } else if (c === ']' || c === '}') {
      depth -= 1
      cur.push(c)
    } else if (c === ',' && depth === 0) {
      parts.push(cur.join('').trim())
      cur = []
    } else {
      cur.push(c)
    }
    i += 1
  }
  if (cur.length > 0) parts.push(cur.join('').trim())
  return parts.filter(part => part.length > 0)
}

/** Parse one scalar token, including single-line flow collections. */
function parseScalar(tok: string): YamlValue {
  const text = tok.trim()
  if (text === '') return null
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    return splitFlow(inner).map(part => parseScalar(part))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    const out: YamlRecord = {}
    if (inner === '') return out
    for (const part of splitFlow(inner)) {
      const [key, sep, value] = splitKey(part)
      if (sep === '') throw new Error(`fm_yaml: 流式映射项缺少 ':': ${pyRepr(part)}`)
      out[key] = parseScalar(value)
    }
    return out
  }
  if (text[0] === "'" || text[0] === '"') return unquote(text)
  const low = text.toLowerCase()
  if (low === 'null' || low === '~') return null
  if (low === 'true') return true
  if (low === 'false') return false
  if (low === 'yes') return true
  if (low === 'no') return false
  if (INT_RE.test(text)) return Number.parseInt(text, 10)
  if (FLOAT_RE.test(text) && /[.eE]/.test(text)) return Number.parseFloat(text)
  return text
}

/** Whether the scalar segment of a line starts a multi-line quoted scalar. */
function lineOpensQuoted(raw: string): boolean {
  let content = raw.trimStart()
  if (content.startsWith('- ')) content = content.slice(2).trimStart()
  const [, sep, rest] = splitKey(content)
  if (sep !== '') content = rest
  content = content.trim()
  if (content === '' || (content[0] !== "'" && content[0] !== '"')) return false
  const q = content.charAt(0)
  return !quotedClosed(content.slice(1), q)
}

class Loader {
  private readonly lines: string[]
  private i = 0
  private inQuotedCont = false

  constructor(text: string) {
    this.lines = splitLines(text.replaceAll('\t', '    '))
  }

  private peek(): [number, string] | null {
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i] ?? ''
      const stripped = this.inQuotedCont || lineOpensQuoted(raw) ? raw : stripComment(raw)
      if (stripped.trim() === '') {
        this.i += 1
        continue
      }
      const indent = stripped.length - stripped.trimStart().length
      return [indent, stripped.trim()]
    }
    return null
  }

  load(): YamlValue {
    const nxt = this.peek()
    if (nxt === null) return null
    const val = this.parseBlock(nxt[0])
    if (this.peek() !== null) {
      throw new Error('fm_yaml: 不支持多文档或顶层多余内容（--- 分隔多份请拆开解析）')
    }
    return val
  }

  private parseBlock(indent: number): YamlValue {
    const nxt = this.peek()
    if (nxt === null) return null
    const [curIndent, content] = nxt
    if (curIndent < indent) {
      throw new Error(`fm_yaml: 缩进异常（期望 ≥${indent}，实际 ${curIndent}）: ${pyRepr(content)}`)
    }
    if (content.startsWith('- ') || content === '-') return this.parseList(curIndent)
    return this.parseMap(curIndent)
  }

  private parseMap(indent: number): YamlRecord {
    const out: YamlRecord = {}
    while (true) {
      const nxt = this.peek()
      if (nxt === null || nxt[0] < indent) return out
      const [curIndent, content] = nxt
      if (curIndent > indent) throw new Error(`fm_yaml: 映射键缩进过深: ${pyRepr(content)}`)
      if (content.startsWith('- ')) throw new Error(`fm_yaml: 映射位置出现序列项: ${pyRepr(content)}`)
      const [key, sep, restRaw] = splitKey(content)
      if (sep === '') throw new Error(`fm_yaml: 行缺少 ': ' 分隔: ${pyRepr(content)}`)
      this.i += 1
      const rest = restRaw.trim()
      if (rest === '') {
        const nxt2 = this.peek()
        if (nxt2 !== null && nxt2[0] > indent) {
          out[key] = this.parseBlock(nxt2[0])
        } else if (nxt2 !== null && nxt2[0] === indent && (nxt2[1].startsWith('- ') || nxt2[1] === '-')) {
          out[key] = this.parseList(indent)
        } else {
          out[key] = null
        }
      } else if (rest === '|' || rest === '|-' || rest === '|+' || rest === '>' || rest === '>-' || rest === '>+') {
        out[key] = this.parseLiteral(rest, indent)
      } else if (rest[0] === "'" || rest[0] === '"') {
        out[key] = parseScalar(this.foldQuoted(rest, indent))
      } else {
        out[key] = parseScalar(this.foldPlain(rest, indent))
      }
    }
  }

  private foldPlain(rest: string, keyIndent: number): string {
    let text = rest
    while (true) {
      const nxt = this.peek()
      if (nxt === null || nxt[0] <= keyIndent) break
      text = `${text} ${nxt[1]}`
      this.i += 1
    }
    return text
  }

  private parseList(indent: number): YamlValue[] {
    const out: YamlValue[] = []
    while (true) {
      const nxt = this.peek()
      if (nxt === null || nxt[0] < indent) return out
      const [curIndent, content] = nxt
      if (curIndent > indent) throw new Error(`fm_yaml: 序列项缩进过深: ${pyRepr(content)}`)
      if (!(content.startsWith('- ') || content === '-')) return out
      if (content === '-') {
        this.i += 1
        const nxt2 = this.peek()
        if (nxt2 !== null && nxt2[0] > indent) out.push(this.parseBlock(nxt2[0]))
        else out.push(null)
        continue
      }
      const item = content.slice(2).trim()
      if (item[0] === "'" || item[0] === '"') {
        this.i += 1
        out.push(parseScalar(this.foldQuoted(item, indent)))
        continue
      }
      const [key, sep, rest] = splitKey(item)
      if (sep !== '') {
        const after = content.slice(2)
        const itemIndent = curIndent + 2 + (after.length - after.trimStart().length)
        this.i += 1
        out.push(this.parseInlineMapEntry(key, rest, itemIndent, indent))
      } else {
        this.i += 1
        out.push(parseScalar(this.foldPlain(item, indent)))
      }
    }
  }

  private foldQuoted(tok: string, floorIndent: number): string {
    const q = tok[0] ?? "'"
    const body = tok.slice(1)
    if (quotedClosed(body, q)) return q + body
    this.inQuotedCont = true
    try {
      return this.foldQuotedCont(q, body, floorIndent)
    } finally {
      this.inQuotedCont = false
    }
  }

  private foldQuotedCont(q: string, body: string, floorIndent: number): string {
    let text = body
    while (true) {
      const nxt = this.peek()
      if (nxt === null) throw new Error('fm_yaml: 引号标量未闭合')
      if (nxt[0] <= floorIndent) {
        throw new Error(`fm_yaml: 引号标量未闭合（行 ${this.i + 1}）`)
      }
      text = `${text} ${nxt[1]}`
      this.i += 1
      if (quotedClosed(text, q)) return q + text
    }
  }

  private parseInlineMapEntry(
    firstKey: string,
    firstRestRaw: string,
    itemIndent: number,
    listIndent: number,
  ): YamlRecord {
    const out: YamlRecord = {}
    let firstRest = firstRestRaw.trim()
    const isBlockStyle = (value: string) =>
      value === '|' || value === '|-' || value === '|+' || value === '>' || value === '>-' || value === '>+'
    if (firstRest !== '' && (firstRest[0] === "'" || firstRest[0] === '"')) {
      firstRest = this.foldQuoted(firstRest, itemIndent)
    } else if (firstRest !== '' && !isBlockStyle(firstRest)) {
      firstRest = this.foldPlain(firstRest, itemIndent)
    }
    if (firstRest === '') {
      const nxt2 = this.peek()
      if (nxt2 !== null && nxt2[0] > listIndent) {
        out[firstKey] = this.parseBlock(nxt2[0])
      } else if (nxt2 !== null && nxt2[0] === itemIndent && (nxt2[1].startsWith('- ') || nxt2[1] === '-')) {
        out[firstKey] = this.parseList(itemIndent)
      } else {
        out[firstKey] = null
      }
    } else if (isBlockStyle(firstRest)) {
      out[firstKey] = this.parseLiteral(firstRest, itemIndent)
    } else {
      out[firstKey] = parseScalar(firstRest)
    }

    while (true) {
      const nxt = this.peek()
      if (nxt === null || nxt[0] !== itemIndent) return out
      const [, content] = nxt
      if (content.startsWith('- ')) return out
      const [key, sep, restRaw] = splitKey(content)
      if (sep === '') return out
      this.i += 1
      const rest = restRaw.trim()
      if (rest === '') {
        const nxt2 = this.peek()
        if (nxt2 !== null && nxt2[0] > itemIndent) {
          out[key] = this.parseBlock(nxt2[0])
        } else if (nxt2 !== null && nxt2[0] === itemIndent && (nxt2[1].startsWith('- ') || nxt2[1] === '-')) {
          out[key] = this.parseList(itemIndent)
        } else {
          out[key] = null
        }
      } else if (isBlockStyle(rest)) {
        out[key] = this.parseLiteral(rest, itemIndent)
      } else if (rest[0] === "'" || rest[0] === '"') {
        out[key] = parseScalar(this.foldQuoted(rest, itemIndent))
      } else {
        out[key] = parseScalar(this.foldPlain(rest, itemIndent))
      }
    }
  }

  private parseLiteral(style: string, parentIndent: number): string {
    const folded = style.startsWith('>')
    const strip = style.endsWith('-')
    const block: string[] = []
    let base: number | null = null
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i] ?? ''
      if (raw.trim() === '') {
        block.push('')
        this.i += 1
        continue
      }
      const curIndent = raw.length - raw.trimStart().length
      if (curIndent <= parentIndent) break
      if (base === null) base = curIndent
      block.push(raw.length >= base ? raw.slice(base) : raw.trimStart())
      this.i += 1
    }
    while (block.length > 0 && block[block.length - 1] === '') block.pop()
    let text = folded
      ? block.filter(part => part.trim() !== '').map(part => part.trim()).join(' ')
      : block.join('\n')
    if (!strip) text += '\n'
    return text
  }
}

/**
 * Parse the supported YAML subset, equivalent to `yaml.safe_load`.
 * @param text - YAML text to parse; null/undefined parse to null.
 * @returns parsed value, or null for an empty document.
 */
export function safeLoad(text: string | null | undefined): YamlValue {
  if (text === null || text === undefined) return null
  return new Loader(text).load()
}

const NEEDS_QUOTE_RE = new RegExp(
  '^(?:null|Null|NULL|~|true|True|TRUE|false|False|FALSE|yes|no|Yes|No|'
  + '[+-]?\\d[\\d_]*|\\d+\\.\\d*|[-?:,[\\]{}#&*!|>\'"%@`]\\S*)',
)

/** Quote a string scalar when YAML round-tripping requires single quotes. */
function quoteIfNeeded(s: string): string {
  if (s === '') return "''"
  if (s !== s.trim() || s.includes('\n') || NEEDS_QUOTE_RE.test(s)
    || s.includes(' #') || s.includes('\t#') || s.startsWith('#')
    || s.includes(': ') || s.endsWith(':')) {
    return `'${s.replaceAll("'", "''")}'`
  }
  return s
}

/** Serialize a flow-position value; strings are always single-quoted. */
function dumpFlowItem(value: YamlValue): string {
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
  return dumpScalar(value)
}

/** Serialize a scalar or non-empty collection inline. */
function dumpScalar(value: YamlValue | undefined): string {
  if (value === null || value === undefined) return 'null'
  if (value === true) return 'true'
  if (value === false) return 'false'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return `[${value.map(item => dumpFlowItem(item)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 0) return '{}'
    return `{${entries.map(([key, item]) => `${dumpFlowItem(key)}: ${dumpFlowItem(item ?? null)}`).join(', ')}}`
  }
  return quoteIfNeeded(value)
}

/** Render a multi-line string as a literal block with matching chomp style. */
function literalBlock(text: string, indent: number): string[] {
  const style = text.endsWith('\n') ? '|' : '|-'
  const lines = text.split('\n')
  if (style === '|') lines.pop()
  const body = lines.map(line => (line !== '' ? `${' '.repeat(indent + 2)}${line}` : ''))
  return [`${' '.repeat(indent)}${style}`, ...body]
}

/** Render one mapping key/value pair, using a literal block for multi-line strings. */
function scalarValueLines(key: string, value: YamlValue | undefined, indent: number): string[] {
  const pad = ' '.repeat(indent)
  if (typeof value === 'string' && value.includes('\n')) {
    const lines = literalBlock(value, indent)
    return [`${pad}${key}: ${(lines[0] ?? '').trim()}`, ...lines.slice(1)]
  }
  return [`${pad}${key}: ${dumpScalar(value)}`]
}

/** Recursively append block-style lines for a value. */
function dumpBlock(obj: YamlValue | undefined, indent: number, out: string[]): void {
  const pad = ' '.repeat(indent)
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length > 0) {
        const subOut: string[] = []
        dumpBlock(item, 0, subOut)
        subOut.forEach((line, index) => {
          out.push(index === 0 ? `${pad}- ${line}` : `${pad}  ${line}`)
        })
      } else if (Array.isArray(item) && item.length > 0) {
        out.push(`${pad}-`)
        dumpBlock(item, indent + 2, out)
      } else if (typeof item === 'string' && item.includes('\n')) {
        out.push(...literalBlock(item, indent))
      } else {
        out.push(`${pad}- ${dumpScalar(item)}`)
      }
    }
  } else if (obj !== null && obj !== undefined && typeof obj === 'object') {
    for (const [rawKey, value] of Object.entries(obj)) {
      const key = quoteIfNeeded(rawKey)
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
        out.push(`${pad}${key}:`)
        dumpBlock(value, indent + 2, out)
      } else if (Array.isArray(value) && value.length > 0) {
        out.push(`${pad}${key}:`)
        dumpBlock(value, indent, out)
      } else {
        out.push(...scalarValueLines(key, value, indent))
      }
    }
  } else {
    out.push(`${pad}${dumpScalar(obj)}`)
  }
}

/**
 * Serialize a value in block style, matching `yaml.dump` for the supported subset.
 * @param obj - value to serialize.
 * @param allowUnicode - retained for signature compatibility; Unicode is always emitted.
 * @param sortKeys - sort mapping keys when true (insertion order when false).
 * @param defaultFlowStyle - retained for signature compatibility; block style is always used.
 * @returns YAML text ending with a newline unless empty.
 */
export function dump(
  obj: YamlValue | undefined,
  allowUnicode = true,
  sortKeys = true,
  defaultFlowStyle = true,
): string {
  void allowUnicode
  void defaultFlowStyle
  let value = obj
  if (value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value) && sortKeys) {
    const sorted: YamlRecord = {}
    for (const key of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      sorted[key] = value[key]
    }
    value = sorted
  }
  const out: string[] = []
  dumpBlock(value, 0, out)
  return out.join('\n') + (out.length > 0 ? '\n' : '')
}
