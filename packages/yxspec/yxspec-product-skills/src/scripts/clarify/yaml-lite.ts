/**
 * A small YAML subset parser for rule files and project configuration: block mappings,
 * block sequences, flow collections, quoted/plain scalars, comments, and block scalars.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/yaml-lite
 */

/** One parsed YAML value. */
export type YamlValue = null | boolean | number | string | YamlValue[] | { [key: string]: YamlValue }

/** One parsed YAML mapping. */
export interface YamlRecord {
  [key: string]: YamlValue
}

/** One indentation-trimmed non-comment source line. */
interface YamlLine {
  indent: number
  content: string
}

/** Mutable cursor over tokenized YAML lines. */
interface ParserState {
  lines: YamlLine[]
  index: number
}

/** Tokenize YAML text into non-empty, non-comment lines with their indentation. */
function tokenizeYaml(text: string): YamlLine[] {
  const lines: YamlLine[] = []
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    let indent = 0
    while (indent < line.length && line[indent] === ' ') indent += 1
    lines.push({ indent, content: line.slice(indent) })
  }
  return lines
}

/** Remove a `#` comment that is outside quotes and preceded by whitespace or line start. */
function stripComment(value: string): string {
  let quote: string | null = null
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? ''
    if (quote !== null) {
      if (quote === '"' && character === '\\') {
        index += 1
        continue
      }
      if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '#' && (index === 0 || /\s/.test(value[index - 1] ?? ''))) {
      return value.slice(0, index).trimEnd()
    }
  }
  return value
}

/** Split a block mapping line on the first unquoted colon followed by whitespace or end. */
function splitMapping(content: string): { key: string; value: string } | null {
  let quote: string | null = null
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index] ?? ''
    if (quote !== null) {
      if (quote === '"' && character === '\\') {
        index += 1
        continue
      }
      if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === ':' && (index + 1 === content.length || /\s/.test(content[index + 1] ?? ''))) {
      return { key: content.slice(0, index).trim(), value: content.slice(index + 1).trim() }
    }
  }
  return null
}

/** Split a flow collection body on top-level commas. */
function splitFlowItems(inner: string): string[] {
  const items: string[] = []
  let buffer = ''
  let depth = 0
  let quote: string | null = null
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index] ?? ''
    if (quote !== null) {
      buffer += character
      if (quote === '"' && character === '\\') {
        const next = inner[index + 1]
        if (next !== undefined) {
          buffer += next
          index += 1
        }
        continue
      }
      if (character === quote) {
        if (quote === "'" && inner[index + 1] === "'") {
          buffer += "'"
          index += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      buffer += character
      continue
    }
    if (character === '[' || character === '{') {
      depth += 1
      buffer += character
      continue
    }
    if (character === ']' || character === '}') {
      depth -= 1
      buffer += character
      continue
    }
    if (character === ',' && depth === 0) {
      items.push(buffer)
      buffer = ''
      continue
    }
    buffer += character
  }
  if (buffer.trim().length > 0) items.push(buffer)
  return items
}

/** Decode the body of a double-quoted YAML scalar. */
function decodeDoubleQuoted(inner: string): string {
  let out = ''
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index] ?? ''
    if (character !== '\\') {
      out += character
      continue
    }
    index += 1
    const escape = inner[index] ?? ''
    if (escape === 'n') out += '\n'
    else if (escape === 'r') out += '\r'
    else if (escape === 't') out += '\t'
    else if (escape === '0') out += '\0'
    else if (escape === 'a') out += '\x07'
    else if (escape === 'b') out += '\b'
    else if (escape === 'v') out += '\v'
    else if (escape === 'f') out += '\f'
    else if (escape === 'e') out += '\x1b'
    else if (escape === 'N') out += '\u0085'
    else if (escape === '_') out += '\u00a0'
    else if (escape === 'L') out += '\u2028'
    else if (escape === 'P') out += '\u2029'
    else if (escape === 'x' || escape === 'u' || escape === 'U') {
      const width = escape === 'x' ? 2 : escape === 'u' ? 4 : 8
      const hex = inner.slice(index + 1, index + 1 + width)
      const code = Number.parseInt(hex, 16)
      if (!Number.isNaN(code)) out += String.fromCodePoint(code)
      index += width
    } else if (escape === '/' || escape === '"' || escape === '\\' || escape === ' ') {
      out += escape
    } else {
      out += escape
    }
  }
  return out
}

/** Parse one YAML scalar or flow collection. */
function parseFlowValue(raw: string): YamlValue {
  const text = stripComment(raw).trim()
  if (text.length === 0) return null
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitFlowItems(inner).map(item => parseFlowValue(item))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    const out: YamlRecord = {}
    if (inner.length === 0) return out
    for (const item of splitFlowItems(inner)) {
      const pair = splitMapping(item.trim())
      if (pair === null) continue
      out[keyText(parseFlowValue(pair.key))] = parseFlowValue(pair.value)
    }
    return out
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return decodeDoubleQuoted(text.slice(1, -1))
  }
  if (text === 'true' || text === 'True' || text === 'TRUE') return true
  if (text === 'false' || text === 'False' || text === 'FALSE') return false
  if (text === 'null' || text === 'Null' || text === 'NULL' || text === '~') return null
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number(text)
  return text
}

/** Convert a parsed YAML value into a mapping key string. */
function keyText(value: YamlValue): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return ''
  return JSON.stringify(value)
}

/** Parse the value following `key:` in a block mapping. */
function parseValueAfterKey(state: ParserState, rawValue: string, keyIndent: number): YamlValue {
  const valueText = stripComment(rawValue).trim()
  if (valueText.length > 0) {
    if (/^[|>][+-]?$/.test(valueText)) {
      const collected: string[] = []
      while (state.index < state.lines.length) {
        const next = state.lines[state.index]
        if (next === undefined || next.indent <= keyIndent) break
        collected.push(next.content)
        state.index += 1
      }
      return valueText.startsWith('>') ? collected.join(' ') : collected.join('\n')
    }
    let combined = valueText
    while (state.index < state.lines.length) {
      const next = state.lines[state.index]
      if (next === undefined || next.indent <= keyIndent) break
      combined += ` ${next.content.trim()}`
      state.index += 1
    }
    return parseFlowValue(combined)
  }
  const next = state.lines[state.index]
  if (next === undefined || next.indent < keyIndent) return null
  if (next.indent === keyIndent) {
    if (next.content === '-' || next.content.startsWith('- ')) {
      return parseSequence(state, next.indent)
    }
    return null
  }
  if (next.content === '-' || next.content.startsWith('- ')) {
    return parseSequence(state, next.indent)
  }
  return parseMapping(state, next.indent)
}

/** Parse consecutive mapping keys into an existing record. */
function parseMappingInto(state: ParserState, indent: number, out: YamlRecord): void {
  while (state.index < state.lines.length) {
    const line = state.lines[state.index]
    if (line === undefined || line.indent !== indent) break
    if (line.content === '-' || line.content.startsWith('- ')) break
    const pair = splitMapping(line.content)
    if (pair === null) {
      state.index += 1
      continue
    }
    state.index += 1
    out[keyText(parseFlowValue(pair.key))] = parseValueAfterKey(state, pair.value, indent)
  }
}

/** Parse a YAML block mapping. */
function parseMapping(state: ParserState, indent: number): YamlRecord {
  const out: YamlRecord = {}
  parseMappingInto(state, indent, out)
  return out
}

/** Parse a YAML block sequence. */
function parseSequence(state: ParserState, indent: number): YamlValue[] {
  const out: YamlValue[] = []
  while (state.index < state.lines.length) {
    const line = state.lines[state.index]
    if (line === undefined || line.indent !== indent) break
    if (!(line.content === '-' || line.content.startsWith('- '))) break
    const afterDash = line.content.slice(1)
    const trimmed = afterDash.trimStart()
    const prefixLen = line.content.length - trimmed.length
    state.index += 1
    if (trimmed.length === 0) {
      const next = state.lines[state.index]
      if (next !== undefined && next.indent > indent) {
        out.push(parseBlock(state, next.indent))
      } else {
        out.push(null)
      }
      continue
    }
    const pair = splitMapping(trimmed)
    if (pair !== null) {
      const itemIndent = indent + prefixLen
      const entry: YamlRecord = {}
      entry[keyText(parseFlowValue(pair.key))] = parseValueAfterKey(state, pair.value, itemIndent)
      parseMappingInto(state, itemIndent, entry)
      out.push(entry)
      continue
    }
    if (/^[|>][+-]?$/.test(trimmed)) {
      const collected: string[] = []
      while (state.index < state.lines.length) {
        const next = state.lines[state.index]
        if (next === undefined || next.indent <= indent) break
        collected.push(next.content)
        state.index += 1
      }
      out.push(trimmed.startsWith('>') ? collected.join(' ') : collected.join('\n'))
      continue
    }
    let combined = trimmed
    while (state.index < state.lines.length) {
      const next = state.lines[state.index]
      if (next === undefined || next.indent <= indent) break
      combined += ` ${next.content.trim()}`
      state.index += 1
    }
    out.push(parseFlowValue(combined))
  }
  return out
}

/** Parse either a block mapping or block sequence at one indentation level. */
function parseBlock(state: ParserState, indent: number): YamlValue {
  const line = state.lines[state.index]
  if (line === undefined) return null
  if (line.content === '-' || line.content.startsWith('- ')) return parseSequence(state, indent)
  return parseMapping(state, indent)
}

/**
 * Parse a YAML document using the supported block and flow subset.
 * @param text - YAML text without document markers.
 * @returns the parsed value, or null when the document has no content.
 */
export function parseYamlDocument(text: string): YamlValue {
  const lines = tokenizeYaml(text)
  if (lines.length === 0) return null
  const state: ParserState = { lines, index: 0 }
  const first = lines[0]
  return parseBlock(state, first?.indent ?? 0)
}

/**
 * Whether a parsed YAML value is a mapping record.
 * @param value - parsed YAML value.
 * @returns true for a mapping object.
 */
export function isYamlRecord(value: YamlValue | undefined): value is YamlRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
