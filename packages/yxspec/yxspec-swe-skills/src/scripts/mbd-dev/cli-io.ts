/**
 * CLI output helpers and self-contained Node primitives shared by the converted
 * MBD-dev scripts: Python-compatible JSON/number formatting, a small XML DOM,
 * ZIP archive read/write, filesystem globbing, and Python-literal config parsing.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/cli-io
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

/** A plain JSON object record. */
export type JsonRecord = Record<string, unknown>

/**
 * Extract a message from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Extract the Node error code from an unknown thrown value.
 * @param error - thrown value.
 * @returns the error code or an empty string.
 */
export function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code
    return typeof code === 'string' ? code : ''
  }
  return ''
}

/**
 * Whether a value is a plain JSON object record.
 * @param value - candidate value.
 * @returns true for non-array object records.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Coerce a value to a JSON record, returning an empty record otherwise.
 * @param value - candidate value.
 * @returns the record or an empty object.
 */
export function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/**
 * Coerce a value to an array, returning an empty array otherwise.
 * @param value - candidate value.
 * @returns the array or an empty array.
 */
export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Python-style truthiness for JSON values.
 * @param value - value to inspect.
 * @returns true when Python would treat the value as truthy.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Number.isNaN(value)) return true
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` approximation for the scalar values these scripts format.
 * @param value - value to convert.
 * @returns the string form.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  return String(value)
}

/**
 * Format a boolean the way Python f-strings render it.
 * @param value - boolean value.
 * @returns `True` or `False`.
 */
export function pyBool(value: boolean): string {
  return value ? 'True' : 'False'
}

/**
 * Python `repr()` approximation for diagnostic messages.
 * @param value - value to represent.
 * @returns the representation.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') {
    if (value.includes("'") && !value.includes('"')) return JSON.stringify(value)
    const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `'${escaped}'`
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(', ')}}`
  }
  return String(value)
}

/**
 * Python-compatible JSON serialization, optionally escaping non-ASCII code units.
 * @param value - value to serialize.
 * @param options - indentation and ASCII escaping settings.
 * @returns the JSON text.
 */
export function pyJsonDumps(
  value: unknown,
  options: { indent?: number; ensureAscii?: boolean } = {},
): string {
  const text = options.indent === undefined
    ? JSON.stringify(value)
    : JSON.stringify(value, null, options.indent)
  if (!options.ensureAscii) return text
  return text.replace(/[^\x00-\x7F]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Python-compatible JSON string literal.
 * @param value - string to quote.
 * @param ensureAscii - whether to escape non-ASCII code units.
 * @returns the quoted JSON string.
 */
export function pyJsonString(value: string, ensureAscii = true): string {
  const text = JSON.stringify(value)
  if (!ensureAscii) return text
  return text.replace(/[^\x00-\x7F]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Reconfigure stdio for UTF-8 output. In Node strings are already Unicode, so
 * this is retained as a no-op for API parity with `cli_io.ensure_utf8_stdio`.
 */
export function ensureUtf8Stdio(): void {
  // Node strings are Unicode; no stream reconfiguration is required.
}

/**
 * Render a JSON payload the way `cli_io.print_json` writes it (ASCII-escaped,
 * indented by two spaces, with a trailing newline).
 * @param value - payload to print.
 * @returns rendered JSON text.
 */
export function printJson(value: unknown): string {
  return `${pyJsonDumps(value, { indent: 2, ensureAscii: true })}\n`
}

/**
 * Render one human-readable output line with a trailing newline.
 * @param text - line text.
 * @returns the line with a newline.
 */
export function cliEmit(text: string): string {
  return `${text}\n`
}

/**
 * Python `round()`-style numeric rounding using half-to-even at the last digit.
 * @param value - number to round.
 * @param digits - decimal digits to retain (default 0).
 * @returns rounded number.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  let rounded: number
  if (Math.abs(diff - 0.5) < 1e-9) rounded = floor % 2 === 0 ? floor : floor + 1
  else rounded = Math.round(scaled)
  return rounded / factor
}

/**
 * Format a number like Python's `:g` format (6 significant digits, trimmed).
 * @param value - number to format.
 * @param precision - significant digits (default 6).
 * @returns formatted text.
 */
export function formatG(value: number, precision = 6): string {
  if (!Number.isFinite(value)) return String(value)
  if (value === 0) return '0'
  const absolute = Math.abs(value)
  if (absolute >= 1e-4 && absolute < 10 ** precision) {
    const fixed = value.toFixed(Math.max(0, precision - 1 - Math.floor(Math.log10(absolute))))
    return fixed.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  }
  const exp = value.toExponential(precision - 1)
  const [mantissa, exponent] = exp.split('e')
  const cleanMantissa = (mantissa ?? '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  const expNumber = Number(exponent ?? '0')
  const sign = expNumber < 0 ? '-' : '+'
  const expDigits = String(Math.abs(expNumber)).padStart(2, '0')
  return `${cleanMantissa}e${sign}${expDigits}`
}

/**
 * Resolve a path against a base directory.
 * @param cwd - base directory.
 * @param target - absolute or relative path.
 * @returns resolved absolute path.
 */
export function abspath(cwd: string, target: string): string {
  return resolve(cwd, target)
}

/**
 * Whether a path exists (file or directory).
 * @param path - path to test.
 * @returns true when the path exists.
 */
export function pathExists(path: string): boolean {
  return existsSync(path)
}

/**
 * Whether a path is an existing regular file.
 * @param path - path to test.
 * @returns true for files.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/**
 * Whether a path is an existing directory.
 * @param path - path to test.
 * @returns true for directories.
 */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/**
 * List entries in a directory (empty when missing).
 * @param dir - directory path.
 * @returns directory entry names.
 */
export function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch (_error) {
    // Missing directories list as empty.
    return []
  }
}

/**
 * Build a RegExp matching a Python `glob`-style basename pattern.
 * @param pattern - glob pattern with `*` and `?`.
 * @returns anchored regular expression.
 */
export function globPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/\\\\]*').replaceAll('?', '[^/\\\\]')
  return new RegExp(`^${escaped}$`)
}

/**
 * Expand a single-directory glob pattern.
 * @param cwd - base directory for relative patterns.
 * @param pattern - glob pattern (directory part + basename glob).
 * @returns matching paths in sorted order, preserving the input pattern's path style.
 */
export function globPaths(cwd: string, pattern: string): string[] {
  const slash = Math.max(pattern.lastIndexOf('/'), pattern.lastIndexOf('\\'))
  const dirPart = slash < 0 ? '' : pattern.slice(0, slash)
  const namePart = slash < 0 ? pattern : pattern.slice(slash + 1)
  const dir = dirPart.length === 0 ? cwd : resolve(cwd, dirPart)
  const matcher = globPatternToRegExp(namePart)
  const names = listDir(dir).filter(name => matcher.test(name)).sort()
  return names.map(name => (dirPart.length === 0 ? name : join(dirPart, name)))
}

/**
 * Recursively list files below a directory.
 * @param dir - root directory.
 * @returns absolute file paths.
 */
export function walkFiles(dir: string): string[] {
  const out: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    for (const name of listDir(current)) {
      const full = join(current, name)
      if (isDir(full)) stack.push(full)
      else if (isFile(full)) out.push(full)
    }
  }
  return out
}

/**
 * Convert an absolute path to a path relative to a base directory.
 * @param base - base directory.
 * @param target - target path.
 * @returns relative path.
 */
export function relpath(base: string, target: string): string {
  return relative(base, target)
}

/**
 * Normalize a path's separators to forward slashes.
 * @param path - input path.
 * @returns forward-slash path.
 */
export function toPosixPath(path: string): string {
  return path.split(sep).join('/').replaceAll('\\', '/')
}

/**
 * Split text into lines like Python `str.splitlines()`.
 * @param text - input text.
 * @returns lines without terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const parts = text.split(/\r\n|\n|\r/)
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return parts
}

// ---------------------------------------------------------------------------
// Minimal XML DOM (subset of xml.etree.ElementTree used by the SLX scripts)
// ---------------------------------------------------------------------------

/** One XML element node. */
export interface XmlElement {
  /** Element tag name. */
  tag: string
  /** Attribute map in insertion order. */
  attrs: Record<string, string>
  /** Child elements. */
  children: XmlElement[]
  /** Text content before the first child (or the sole text). */
  text: string | null
  /** Parent element. */
  parent: XmlElement | null
}

/** Decode the predefined XML entities and numeric character references. */
function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    if (body.startsWith('#x')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    return whole
  })
}

/** Escape text content for XML serialization. */
function escapeXmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Escape an attribute value for XML serialization. */
function escapeXmlAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#09;')
}

/** Index just past the closing quote of an attribute value. */
function skipQuoted(text: string, start: number, quote: string): number {
  const end = text.indexOf(quote, start)
  return end < 0 ? text.length : end + 1
}

/** Parse an opening tag's attribute list beginning just after the tag name. */
function parseAttributes(source: string, start: number, closeIndex: number): {
  attrs: Record<string, string>
  selfClosing: boolean
  end: number
} {
  const attrs: Record<string, string> = {}
  let i = start
  while (i < closeIndex) {
    while (i < closeIndex && /\s/.test(source[i] ?? '')) i++
    if (i >= closeIndex) break
    if (source[i] === '/') {
      i++
      continue
    }
    const nameStart = i
    while (i < closeIndex && !/[\s=/>]/.test(source[i] ?? '')) i++
    const name = source.slice(nameStart, i)
    while (i < closeIndex && /\s/.test(source[i] ?? '')) i++
    if (source[i] !== '=') {
      attrs[name] = ''
      continue
    }
    i++
    while (i < closeIndex && /\s/.test(source[i] ?? '')) i++
    const quote = source[i]
    if (quote !== '"' && quote !== "'") {
      const valueStart = i
      while (i < closeIndex && !/[\s/>]/.test(source[i] ?? '')) i++
      attrs[name] = decodeXmlEntities(source.slice(valueStart, i))
      continue
    }
    i++
    const valueStart = i
    const valueEnd = skipQuoted(source, i, quote)
    i = Math.min(valueEnd, closeIndex)
    attrs[name] = decodeXmlEntities(source.slice(valueStart, Math.max(valueStart, i - 1)))
  }
  const selfClosing = /\/\s*$/.test(source.slice(start, closeIndex))
  return { attrs, selfClosing, end: closeIndex + 1 }
}

/**
 * Parse an XML document into a minimal element tree.
 * @param text - XML source text.
 * @returns the root element.
 */
export function parseXml(text: string): XmlElement {
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0
  const length = text.length
  let root: XmlElement | null = null
  const stack: XmlElement[] = []
  while (i < length) {
    const lt = text.indexOf('<', i)
    if (lt < 0) {
      if (stack.length > 0) {
        const top = stack[stack.length - 1]
        if (top !== undefined && top.text === null) top.text = decodeXmlEntities(text.slice(i))
      }
      break
    }
    if (lt > i && stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top !== undefined && top.text === null) {
        top.text = decodeXmlEntities(text.slice(i, lt))
      }
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4)
      i = end < 0 ? length : end + 3
      continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9)
      const content = text.slice(lt + 9, end < 0 ? length : end)
      const top = stack[stack.length - 1]
      if (top !== undefined) top.text = (top.text ?? '') + content
      i = end < 0 ? length : end + 3
      continue
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2)
      i = end < 0 ? length : end + 2
      continue
    }
    if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt + 2)
      i = end < 0 ? length : end + 1
      continue
    }
    if (text.startsWith('</', lt)) {
      const end = text.indexOf('>', lt + 2)
      const tag = text.slice(lt + 2, end < 0 ? length : end).trim()
      i = end < 0 ? length : end + 1
      if (stack.length > 0 && stack[stack.length - 1]?.tag === tag) stack.pop()
      continue
    }
    let gt = lt + 1
    let quote: string | null = null
    while (gt < length) {
      const ch = text[gt] ?? ''
      if (quote !== null) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      gt++
    }
    if (gt >= length) break
    const inside = text.slice(lt + 1, gt)
    const selfClosing = /\/\s*$/.test(inside)
    const nameMatch = /^([^\s/>]+)/.exec(inside)
    const tag = nameMatch?.[1] ?? ''
    const nameEnd = lt + 1 + tag.length
    const parsed = parseAttributes(text, nameEnd, gt)
    void selfClosing
    const element: XmlElement = {
      tag,
      attrs: parsed.attrs,
      children: [],
      text: null,
      parent: stack[stack.length - 1] ?? null,
    }
    const parent = element.parent
    if (parent !== null) parent.children.push(element)
    else if (root === null) root = element
    if (!parsed.selfClosing) stack.push(element)
    i = gt + 1
  }
  if (root === null) throw new Error('XML 解析失败：缺少根元素')
  return root
}

/**
 * Serialize an element tree like `xml.etree.ElementTree`.
 * @param root - root element.
 * @param declaration - whether to prepend an XML declaration.
 * @returns serialized XML text.
 */
export function serializeXml(root: XmlElement, declaration = false): string {
  const parts: string[] = []
  const visit = (element: XmlElement): void => {
    const attrs = Object.entries(element.attrs)
      .map(([key, value]) => ` ${key}="${escapeXmlAttr(value)}"`)
      .join('')
    if (element.children.length === 0 && (element.text === null || element.text === '')) {
      parts.push(`<${element.tag}${attrs} />`)
      return
    }
    parts.push(`<${element.tag}${attrs}>`)
    if (element.text !== null) parts.push(escapeXmlText(element.text))
    for (const child of element.children) visit(child)
    parts.push(`</${element.tag}>`)
  }
  visit(root)
  const body = parts.join('')
  return declaration ? `<?xml version='1.0' encoding='utf-8'?>\n${body}` : body
}

/**
 * Find direct child elements with a tag.
 * @param element - parent element.
 * @param tag - child tag.
 * @returns matching children.
 */
export function xmlChildren(element: XmlElement, tag: string): XmlElement[] {
  return element.children.filter(child => child.tag === tag)
}

/**
 * Find direct child parameters (`P` elements) by Name, matching ElementTree's
 * `find("P[@Name='...']")` behavior.
 * @param element - parent element.
 * @param name - `Name` attribute value.
 * @returns the first matching element or null.
 */
export function getP(element: XmlElement, name: string): XmlElement | null {
  for (const child of element.children) {
    if (child.tag === 'P' && child.attrs.Name === name) return child
  }
  return null
}

/**
 * Set a direct child parameter's text, creating the element when absent.
 * @param element - parent element.
 * @param name - `Name` attribute value.
 * @param text - new text content.
 */
export function setP(element: XmlElement, name: string, text: string): void {
  let child = getP(element, name)
  if (child === null) {
    child = subElement(element, 'P')
    child.attrs.Name = name
  }
  child.text = text
}

/**
 * Create and append a child element.
 * @param parent - parent element.
 * @param tag - child tag.
 * @param attrs - initial attribute map.
 * @returns the created child.
 */
export function subElement(parent: XmlElement, tag: string, attrs: Record<string, string> = {}): XmlElement {
  const child: XmlElement = {
    tag,
    attrs: { ...attrs },
    children: [],
    text: null,
    parent,
  }
  parent.children.push(child)
  return child
}

/**
 * Remove a child element from its parent.
 * @param parent - parent element.
 * @param child - child to remove.
 */
export function removeElement(parent: XmlElement, child: XmlElement): void {
  const index = parent.children.indexOf(child)
  if (index >= 0) parent.children.splice(index, 1)
  child.parent = null
}

/**
 * Clear an element's children, attributes, and text (ElementTree `clear()`).
 * @param element - element to clear.
 */
export function clearElement(element: XmlElement): void {
  element.children = []
  element.attrs = {}
  element.text = null
}

/**
 * Iterate an element tree in document order, optionally filtering by tag.
 * @param element - root element.
 * @param tag - optional tag filter.
 * @returns matching elements (including the root).
 */
export function iterElements(element: XmlElement, tag?: string): XmlElement[] {
  const out: XmlElement[] = []
  const stack: XmlElement[] = [element]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    if (tag === undefined || current.tag === tag) out.push(current)
    for (let i = current.children.length - 1; i >= 0; i--) {
      const child = current.children[i]
      if (child !== undefined) stack.push(child)
    }
  }
  return out
}

/**
 * Write an XML tree to disk with a declaration.
 * @param path - output path.
 * @param root - root element.
 */
export function writeXml(path: string, root: XmlElement): void {
  writeFileSync(path, serializeXml(root, true), 'utf8')
}

// ---------------------------------------------------------------------------
// Minimal ZIP archive reader/writer (stored + deflate)
// ---------------------------------------------------------------------------

/** One ZIP archive entry. */
export interface ZipEntry {
  /** Entry name (forward slashes). */
  name: string
  /** ZIP compression method (0 stored, 8 deflate). */
  method: number
  /** Uncompressed bytes. */
  data: Buffer
}

/** Precomputed CRC-32 table. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/**
 * Compute the ZIP CRC-32 of a byte buffer.
 * @param data - input bytes.
 * @returns unsigned CRC-32 value.
 */
export function crc32(data: Uint8Array): number {
  let crc = 0xFFFFFFFF
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xFF] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

/** Read all entries from a ZIP archive. */
function readZipDirectory(source: Buffer): ZipEntry[] {
  const findSignatureBackwards = (signature: number): number => {
    for (let i = source.length - 22; i >= 0; i--) {
      if (source.readUInt32LE(i) === signature) return i
    }
    return -1
  }
  const eocd = findSignatureBackwards(0x06054B50)
  if (eocd < 0) throw new Error('ZIP 文件损坏：找不到中央目录结尾')
  const total = source.readUInt16LE(eocd + 10)
  const cdOffset = source.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []
  let offset = cdOffset
  for (let n = 0; n < total; n++) {
    if (source.readUInt32LE(offset) !== 0x02014B50) break
    const method = source.readUInt16LE(offset + 10)
    const compressedSize = source.readUInt32LE(offset + 20)
    const nameLen = source.readUInt16LE(offset + 28)
    const extraLen = source.readUInt16LE(offset + 30)
    const commentLen = source.readUInt16LE(offset + 32)
    const localOffset = source.readUInt32LE(offset + 42)
    const name = source.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen
    const localNameLen = source.readUInt16LE(localOffset + 26)
    const localExtraLen = source.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = source.subarray(dataStart, dataStart + compressedSize)
    let data: Buffer
    if (method === 8) data = inflateRawSync(compressed)
    else data = Buffer.from(compressed)
    entries.push({ name, method, data })
  }
  return entries
}

/**
 * Read all entries from a ZIP archive.
 * @param path - archive path.
 * @returns parsed entries and their data.
 */
export function readZipEntries(path: string): ZipEntry[] {
  return readZipDirectory(readFileSync(path))
}

/**
 * Read a single entry's uncompressed bytes.
 * @param path - archive path.
 * @param name - entry name.
 * @returns entry bytes.
 */
export function readZipEntry(path: string, name: string): Buffer {
  const entry = readZipEntries(path).find(item => item.name === name)
  if (entry === undefined) throw new Error(`ZIP 中找不到条目: ${name}`)
  return entry.data
}

/**
 * Extract every archive entry below a directory.
 * @param path - archive path.
 * @param destDir - extraction root.
 */
export function extractZip(path: string, destDir: string): void {
  for (const entry of readZipEntries(path)) {
    const target = resolve(destDir, entry.name)
    if (entry.name.endsWith('/')) {
      mkdirSync(target, { recursive: true })
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, entry.data)
  }
}

/** Convert a JS date to a DOS time/date pair. */
function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear())
  return {
    time: ((date.getHours() & 0x1F) << 11) | ((date.getMinutes() & 0x3F) << 5) | ((date.getSeconds() >> 1) & 0x1F),
    date: (((year - 1980) & 0x7F) << 9) | (((date.getMonth() + 1) & 0x0F) << 5) | (date.getDate() & 0x1F),
  }
}

/**
 * Write a ZIP archive while preserving each entry's compression method.
 * @param path - output archive path.
 * @param entries - entries in archive order.
 */
export function writeZip(path: string, entries: ZipEntry[]): void {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  const now = dosDateTime(new Date())
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const method = entry.method === 8 ? 8 : 0
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data
    const crc = crc32(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(now.time, 10)
    local.writeUInt16LE(now.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBytes, compressed)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014B50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt16LE(now.time, 12)
    header.writeUInt16LE(now.date, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(compressed.length, 20)
    header.writeUInt32LE(entry.data.length, 24)
    header.writeUInt16LE(nameBytes.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054B50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  const output = Buffer.concat([...chunks, ...central, end])
  writeFileSync(path, output)
}

// ---------------------------------------------------------------------------
// Python-literal assignment parser (for `tools/bcm_layout.py` configs)
// ---------------------------------------------------------------------------

/** Token kinds returned by the Python literal tokenizer. */
type PyToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'punct'; value: string }
  | { kind: 'newline' }

/** Whether a character can start a Python identifier. */
function isIdentStart(ch: string): boolean {
  return /[\p{L}_]/u.test(ch)
}

/** Whether a character can continue a Python identifier. */
function isIdentPart(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch)
}

/** Parse one Python string literal starting at `start` (quote character). */
function readPyString(source: string, start: number): { value: string; end: number } {
  const quote = source[start] ?? '"'
  const triple = source.startsWith(quote.repeat(3), start)
  const delimiter = triple ? quote.repeat(3) : quote
  let i = start + delimiter.length
  let out = ''
  while (i < source.length) {
    if (source.startsWith(delimiter, i)) return { value: out, end: i + delimiter.length }
    const ch = source[i] ?? ''
    if (ch === '\\') {
      const next = source[i + 1] ?? ''
      i += 2
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '\\') out += '\\'
      else if (next === "'") out += "'"
      else if (next === '"') out += '"'
      else if (next === 'u') {
        out += String.fromCodePoint(Number.parseInt(source.slice(i, i + 4), 16))
        i += 4
      } else if (next === 'x') {
        out += String.fromCodePoint(Number.parseInt(source.slice(i, i + 2), 16))
        i += 2
      } else if (next === '\n') {
        // Line continuation inside string literal.
      } else out += next
      continue
    }
    out += ch
    i++
  }
  throw new Error('Python 字符串字面量未闭合')
}

/** Tokenize Python source into literals/punctuation. */
function tokenizePython(source: string): PyToken[] {
  const tokens: PyToken[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i] ?? ''
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (ch === '\n') {
      tokens.push({ kind: 'newline' })
      i++
      continue
    }
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      const { value, end } = readPyString(source, i)
      tokens.push({ kind: 'string', value })
      i = end
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      const match = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)/.exec(source.slice(i)) ?? null
      const text = match?.[0] ?? ch
      tokens.push({ kind: 'number', value: Number(text) })
      i += text.length
      continue
    }
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < source.length && isIdentPart(source[end] ?? '')) end++
      tokens.push({ kind: 'ident', value: source.slice(i, end) })
      i = end
      continue
    }
    if ('[]{}(),:+-='.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch })
      i++
      continue
    }
    i++
  }
  return tokens
}

/** Recursive-descent parser for Python literal values. */
class PyLiteralParser {
  private readonly tokens: PyToken[]
  private index = 0

  constructor(source: string) {
    this.tokens = tokenizePython(source)
  }

  /** Peek the current token. */
  peek(): PyToken | undefined {
    return this.tokens[this.index]
  }

  /** Consume and return the current token. */
  next(): PyToken | undefined {
    const token = this.tokens[this.index]
    this.index++
    return token
  }

  /** Skip newlines. */
  skipNewlines(): void {
    while (this.peek()?.kind === 'newline') this.next()
  }

  /** Parse a single value from the current token stream. */
  parseValue(): unknown {
    this.skipNewlines()
    const token = this.next()
    if (token === undefined) throw new Error('字典/列表字面量提前结束')
    if (token.kind === 'string' || token.kind === 'number') return token.value
    if (token.kind === 'ident') {
      if (token.value === 'True') return true
      if (token.value === 'False') return false
      if (token.value === 'None') return null
      throw new Error(`不支持的 Python 表达式标识符: ${token.value}`)
    }
    if (token.kind === 'punct' && (token.value === '-' || token.value === '+')) {
      const inner = this.parseValue()
      if (typeof inner !== 'number') throw new Error('一元运算符需要数值')
      return token.value === '-' ? -inner : inner
    }
    if (token.kind === 'punct' && token.value === '[') return this.parseList(']')
    if (token.kind === 'punct' && token.value === '(') return this.parseParen()
    if (token.kind === 'punct' && token.value === '{') return this.parseDict()
    throw new Error(`不支持的 Python 字面量片段: ${JSON.stringify(token)}`)
  }

  /** Parse a list literal after `[`. */
  parseList(close: string): unknown[] {
    const out: unknown[] = []
    for (;;) {
      this.skipNewlines()
      const token = this.peek()
      if (token === undefined) throw new Error('列表字面量未闭合')
      if (token.kind === 'punct' && token.value === close) {
        this.next()
        return out
      }
      out.push(this.parseValue())
      this.skipNewlines()
      const sep = this.peek()
      if (sep?.kind === 'punct' && sep.value === ',') this.next()
    }
  }

  /** Parse a parenthesized tuple/value after `(`. */
  parseParen(): unknown {
    this.skipNewlines()
    const first = this.peek()
    if (first?.kind === 'punct' && first.value === ')') {
      this.next()
      return []
    }
    const items: unknown[] = []
    let sawComma = false
    for (;;) {
      this.skipNewlines()
      const token = this.peek()
      if (token === undefined) throw new Error('元组字面量未闭合')
      if (token.kind === 'punct' && token.value === ')') {
        this.next()
        break
      }
      items.push(this.parseValue())
      this.skipNewlines()
      const sep = this.peek()
      if (sep?.kind === 'punct' && sep.value === ',') {
        sawComma = true
        this.next()
      }
    }
    if (items.length === 1 && !sawComma) return items[0]
    return items
  }

  /** Parse a dict/set literal after `{`. */
  parseDict(): unknown {
    this.skipNewlines()
    const firstToken = this.peek()
    if (firstToken?.kind === 'punct' && firstToken.value === '}') {
      this.next()
      return {}
    }
    const entries: Array<[unknown, unknown]> = []
    const setItems: unknown[] = []
    let isDict: boolean | null = null
    for (;;) {
      this.skipNewlines()
      const token = this.peek()
      if (token === undefined) throw new Error('字典/集合字面量未闭合')
      if (token.kind === 'punct' && token.value === '}') {
        this.next()
        break
      }
      const first = this.parseValue()
      this.skipNewlines()
      const next = this.next()
      if (next?.kind === 'punct' && next.value === ':') {
        if (isDict === false) throw new Error('混合的字典/集合字面量')
        isDict = true
        const value = this.parseValue()
        entries.push([first, value])
        this.skipNewlines()
        const sep = this.peek()
        if (sep?.kind === 'punct' && sep.value === ',') {
          this.next()
          continue
        }
        if (sep?.kind === 'punct' && sep.value === '}') {
          this.next()
          break
        }
        throw new Error('字典项缺少分隔符')
      }
      if (isDict === true) throw new Error('字典键缺少冒号')
      isDict = false
      setItems.push(first)
      if (next?.kind === 'punct' && next.value === '}') break
      if (next?.kind === 'punct' && next.value === ',') continue
      throw new Error('集合项缺少分隔符')
    }
    if (isDict === false) return setItems
    const out: Record<string, unknown> = {}
    for (const [key, value] of entries) out[pyKey(key)] = value
    return out
  }

  /** Parse top-level assignments. */
  parseAssignments(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (;;) {
      this.skipNewlines()
      const token = this.peek()
      if (token === undefined) break
      if (token.kind === 'ident') {
        const name = token.value
        this.next()
        const assign = this.peek()
        if (assign?.kind === 'punct' && assign.value === '=') {
          this.next()
          out[name] = this.parseValue()
          continue
        }
      }
      // Skip unsupported statement/comment until the next line.
      while (this.peek() !== undefined && this.peek()?.kind !== 'newline') this.next()
    }
    return out
  }
}

/**
 * Encode a Python mapping key into a string property name. Tuples/lists use
 * JSON encoding so tuple keys `(name, w, h)` remain distinct from strings.
 * @param key - key value.
 * @returns string key.
 */
export function pyKey(key: unknown): string {
  if (typeof key === 'string') return key
  if (Array.isArray(key)) return JSON.stringify(key)
  if (key === null || key === undefined) return 'None'
  if (key === true) return 'True'
  if (key === false) return 'False'
  return String(key)
}

/**
 * Parse top-level literal assignments from a Python config module.
 * @param source - Python source text.
 * @returns assignment map.
 */
export function parsePythonAssignments(source: string): Record<string, unknown> {
  return new PyLiteralParser(source).parseAssignments()
}

/**
 * Build a normalized relative path with forward slashes.
 * @param base - base directory.
 * @param target - target path.
 * @returns normalized relative path.
 */
export function relativePosix(base: string, target: string): string {
  return toPosixPath(relative(base, target))
}

/**
 * Normalize a path without resolving symlinks.
 * @param path - input path.
 * @returns normalized path.
 */
export function normpath(path: string): string {
  return normalize(path)
}

/**
 * Join path segments.
 * @param segments - path segments.
 * @returns joined path.
 */
export function pjoin(...segments: string[]): string {
  return join(...segments)
}

/**
 * Return the final path component (Python `os.path.basename`).
 * @param path - input path.
 * @returns basename.
 */
export function pbasename(path: string): string {
  return basename(path)
}

/**
 * Return the directory component (Python `os.path.dirname`).
 * @param path - input path.
 * @returns dirname.
 */
export function pdirname(path: string): string {
  return dirname(path)
}

/**
 * Touch a directory, creating parents.
 * @param path - directory path.
 */
export function mkdirAll(path: string): void {
  mkdirSync(path, { recursive: true })
}

/**
 * Open a file for exclusive creation and write text (ZIP/lock-style helper).
 * @param path - target path.
 * @param text - text to write.
 * @returns true on success, false when the file already exists.
 */
export function createExclusive(path: string, text: string): boolean {
  mkdirSync(dirname(path), { recursive: true })
  try {
    const fd = openSync(path, 'wx')
    try {
      writeFileSync(fd, text, 'utf8')
    } finally {
      closeSync(fd)
    }
    return true
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false
    throw error
  }
}
