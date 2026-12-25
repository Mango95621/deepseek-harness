/**
 * Translate Cppcheck HTML reports into Chinese.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/translator
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(SCRIPT_DIR, '..', '..')
const CONFIGS_DIR = join(PACKAGE_ROOT, 'configs')

/** Model-facing description of the HTML report translator. */
export const description = 'Cppcheck HTML 报告中文翻译'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  htmlDir: {
    type: 'string',
    required: true,
    description: '英文 HTML 报告目录（round-N/html/）',
  },
  outputDir: {
    type: 'string',
    required: true,
    description: '中文报告输出目录（round-N/html_zh/）',
  },
  misraCsv: {
    type: 'string',
    description: 'misra.csv 路径（可选）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Node in the minimal HTML DOM. */
type HtmlNode = HtmlText | HtmlComment | HtmlDoctype | HtmlElement

/** Parent of a DOM node. */
type HtmlParent = HtmlDocument | HtmlElement

/** Text node. */
class HtmlText {
  parent: HtmlParent | null = null
  data: string

  /**
   * Create a text node.
   * @param data - decoded text content.
   */
  constructor(data: string) {
    this.data = data
  }
}

/** Comment node. */
class HtmlComment {
  parent: HtmlParent | null = null
  data: string

  /**
   * Create a comment node.
   * @param data - comment body.
   */
  constructor(data: string) {
    this.data = data
  }
}

/** Doctype node. */
class HtmlDoctype {
  parent: HtmlParent | null = null
  raw: string

  /**
   * Create a doctype node.
   * @param raw - declaration text after `<!`.
   */
  constructor(raw: string) {
    this.raw = raw
  }
}

/** Element matching criteria mirroring BeautifulSoup find options. */
interface FindOptions {
  class?: string
  id?: string
  string?: string
  attrs?: Record<string, string>
}

/** HTML element node. */
class HtmlElement {
  tag: string
  attrs: Record<string, string>
  children: HtmlNode[] = []
  parent: HtmlParent | null = null

  /**
   * Create an element.
   * @param tag - lowercase tag name.
   * @param attrs - attribute map.
   */
  constructor(tag: string, attrs: Record<string, string>) {
    this.tag = tag
    this.attrs = attrs
  }

  /**
   * Remove all children.
   */
  clear(): void {
    for (const child of this.children) child.parent = null
    this.children.length = 0
  }

  /**
   * Append a node or text.
   * @param node - node or text to append.
   */
  append(node: HtmlNode | string): void {
    const child = typeof node === 'string' ? new HtmlText(node) : node
    if (child.parent !== null) {
      const siblings = child.parent.children
      const index = siblings.indexOf(child)
      if (index !== -1) siblings.splice(index, 1)
    }
    child.parent = this
    this.children.push(child)
  }

  /**
   * Return the single text child, matching BeautifulSoup's Tag.string.
   * @returns the text, or null when the element has no single text child.
   */
  getString(): string | null {
    if (this.children.length !== 1) return null
    const child = this.children[0]
    return child instanceof HtmlText ? child.data : null
  }

  /**
   * Replace all children with one text node.
   * @param value - new text content.
   */
  setString(value: string): void {
    this.clear()
    if (value.length > 0) this.append(new HtmlText(value))
  }

  /**
   * Return concatenated descendant text.
   * @param strip - whether to trim each text node.
   * @returns concatenated text.
   */
  getText(strip = false): string {
    const parts: string[] = []
    const visit = (node: HtmlNode): void => {
      if (node instanceof HtmlText) {
        const value = strip ? node.data.trim() : node.data
        if (value.length > 0) parts.push(value)
      } else if (node instanceof HtmlElement) {
        for (const child of node.children) visit(child)
      }
    }
    for (const child of this.children) visit(child)
    return parts.join('')
  }

  /**
   * Serialize the inner HTML of this element.
   * @returns inner HTML string.
   */
  decodeContents(): string {
    return serializeChildren(this)
  }

  /**
   * Find the first descendant matching tag and options.
   * @param tag - optional tag name.
   * @param options - attribute and string filters.
   * @returns matching element, or null.
   */
  find(tag?: string, options: FindOptions = {}): HtmlElement | null {
    return this.findAll(tag, options)[0] ?? null
  }

  /**
   * Find all descendant elements matching tag and options.
   * @param tag - optional tag name.
   * @param options - attribute and string filters.
   * @returns matching elements in document order.
   */
  findAll(tag?: string, options: FindOptions = {}): HtmlElement[] {
    const out: HtmlElement[] = []
    const visit = (node: HtmlElement): void => {
      for (const child of node.children) {
        if (!(child instanceof HtmlElement)) continue
        if (elementMatches(child, tag, options)) out.push(child)
        visit(child)
      }
    }
    visit(this)
    return out
  }

  /**
   * Find the first matching element after this node in document order.
   * @param tag - optional tag name.
   * @param options - attribute and string filters.
   * @returns matching element, or null.
   */
  findNext(tag?: string, options: FindOptions = {}): HtmlElement | null {
    let root: HtmlParent | null = this.parent
    while (root !== null && root.parent !== null) root = root.parent
    const all = root === null
      ? collectElementsFrom(this)
      : root instanceof HtmlDocument ? root.allElements() : collectElementsFrom(root)
    const start = all.indexOf(this)
    for (let i = start + 1; i < all.length; i += 1) {
      const candidate = all[i]
      if (candidate === undefined) continue
      if (elementMatches(candidate, tag, options)) return candidate
    }
    return null
  }

  /**
   * Find the nearest ancestor matching tag and options.
   * @param tag - optional tag name.
   * @param options - attribute and string filters.
   * @returns matching ancestor, or null.
   */
  findParent(tag?: string, options: FindOptions = {}): HtmlElement | null {
    let current: HtmlParent | null = this.parent
    while (current !== null) {
      if (current instanceof HtmlElement && elementMatches(current, tag, options)) return current
      current = current.parent
    }
    return null
  }
}

/** HTML document root. */
class HtmlDocument {
  parent: HtmlParent | null = null
  children: HtmlNode[] = []

  /**
   * Create an unattached element.
   * @param tag - tag name.
   * @param attrs - attribute map.
   * @returns the new element.
   */
  newTag(tag: string, attrs: Record<string, string> = {}): HtmlElement {
    return new HtmlElement(tag, attrs)
  }

  /**
   * Find the first descendant matching tag and options.
   * @param tag - optional tag name.
   * @param options - attribute and string filters.
   * @returns matching element, or null.
   */
  find(tag?: string, options: FindOptions = {}): HtmlElement | null {
    return this.findAll(tag, options)[0] ?? null
  }

  /**
   * Find all descendant elements matching tag and options.
   * @param tag - optional tag name.
   * @param options - attribute and string filters.
   * @returns matching elements in document order.
   */
  findAll(tag?: string, options: FindOptions = {}): HtmlElement[] {
    const out: HtmlElement[] = []
    const visit = (children: HtmlNode[]): void => {
      for (const child of children) {
        if (!(child instanceof HtmlElement)) continue
        if (elementMatches(child, tag, options)) out.push(child)
        visit(child.children)
      }
    }
    visit(this.children)
    return out
  }

  /**
   * Return all elements in document order.
   * @returns elements in pre-order.
   */
  allElements(): HtmlElement[] {
    const out: HtmlElement[] = []
    for (const child of this.children) {
      if (child instanceof HtmlElement) out.push(...collectElementsFrom(child))
    }
    return out
  }
}

/** Collect all elements starting at an element in pre-order. */
function collectElementsFrom(root: HtmlElement): HtmlElement[] {
  const out: HtmlElement[] = [root]
  const visit = (children: HtmlNode[]): void => {
    for (const child of children) {
      if (!(child instanceof HtmlElement)) continue
      out.push(child)
      visit(child.children)
    }
  }
  visit(root.children)
  return out
}

/** Whether an element matches tag and options. */
function elementMatches(element: HtmlElement, tag: string | undefined, options: FindOptions): boolean {
  if (tag !== undefined && element.tag !== tag) return false
  if (options.class !== undefined) {
    const classAttr = element.attrs.class
    if (classAttr === undefined || !classAttr.split(/\s+/).includes(options.class)) return false
  }
  if (options.id !== undefined && element.attrs.id !== options.id) return false
  if (options.attrs !== undefined) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (element.attrs[name] !== value) return false
    }
  }
  if (options.string !== undefined && element.getString() !== options.string) return false
  return true
}

/** Elements serialized with XHTML-style self-closing syntax. */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param',
  'source', 'track', 'wbr',
])

/** Elements whose text content is raw and never entity-escaped. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style'])

/** Common HTML named entities. */
const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  copy: '\u00a9',
  reg: '\u00ae',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  times: '\u00d7',
  middot: '\u00b7',
  bull: '\u2022',
  laquo: '\u00ab',
  raquo: '\u00bb',
  deg: '\u00b0',
  plusmn: '\u00b1',
  frac12: '\u00bd',
}

/** Decode HTML character references in text and attribute values. */
function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
      try {
        return String.fromCodePoint(code)
      } catch (_error) {
        // Invalid code points remain literal.
        return match
      }
    }
    return HTML_ENTITIES[body] ?? match
  })
}

/** Parse one start tag body into a lowercase tag and attribute map. */
function parseHtmlStartTag(raw: string): { tag: string; attrs: Record<string, string> } | null {
  let i = 0
  const skipSpace = (): void => {
    while (i < raw.length && /\s/.test(raw.charAt(i))) i += 1
  }
  skipSpace()
  const nameStart = i
  while (i < raw.length && !/[\s/>]/.test(raw.charAt(i))) i += 1
  const tag = raw.slice(nameStart, i).toLowerCase()
  if (tag.length === 0) return null
  const attrs: Record<string, string> = {}
  for (;;) {
    skipSpace()
    if (i >= raw.length) break
    if (raw[i] === '/') {
      i += 1
      continue
    }
    const attrStart = i
    while (i < raw.length && !/[\s=/>]/.test(raw.charAt(i))) i += 1
    const name = raw.slice(attrStart, i).toLowerCase()
    if (name.length === 0) {
      i += 1
      continue
    }
    skipSpace()
    let value = ''
    if (raw[i] === '=') {
      i += 1
      skipSpace()
      const quote = raw[i]
      if (quote === '"' || quote === "'") {
        i += 1
        const valueStart = i
        while (i < raw.length && raw[i] !== quote) i += 1
        value = decodeHtmlEntities(raw.slice(valueStart, i))
        if (i < raw.length) i += 1
      } else {
        const valueStart = i
        while (i < raw.length && !/[\s>]/.test(raw.charAt(i))) i += 1
        value = decodeHtmlEntities(raw.slice(valueStart, i))
      }
    }
    attrs[name] = value
  }
  return { tag, attrs }
}

/** Parse an HTML document into the minimal DOM used by translation. */
function parseHtml(source: string): HtmlDocument {
  const doc = new HtmlDocument()
  const stack: HtmlElement[] = []
  let pos = 0
  const length = source.length

  const appendNode = (node: HtmlNode): void => {
    const parent: HtmlParent = stack.at(-1) ?? doc
    node.parent = parent
    parent.children.push(node)
  }

  const appendText = (raw: string, decode = true): void => {
    if (raw.length === 0) return
    const text = decode ? decodeHtmlEntities(raw) : raw
    if (text.length === 0) return
    const parent: HtmlParent = stack.at(-1) ?? doc
    const last = parent.children.at(-1)
    if (last instanceof HtmlText) {
      last.data += text
      return
    }
    appendNode(new HtmlText(text))
  }

  const closeTag = (tag: string): void => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i]?.tag === tag) {
        stack.length = i
        return
      }
    }
  }

  const autoClose = (tag: string): void => {
    const current = stack.at(-1)
    if (current === undefined) return
    if (tag === 'p' && current.tag === 'p') stack.pop()
    else if (tag === 'li' && current.tag === 'li') stack.pop()
    else if ((tag === 'td' || tag === 'th') && (current.tag === 'td' || current.tag === 'th')) stack.pop()
    else if (tag === 'tr' && ['tr', 'td', 'th'].includes(current.tag)) {
      while (stack.length > 0) {
        const top = stack.at(-1)
        if (top === undefined || !['tr', 'td', 'th'].includes(top.tag)) break
        stack.pop()
      }
    } else if ((tag === 'dt' || tag === 'dd') && (current.tag === 'dt' || current.tag === 'dd')) stack.pop()
    else if (tag === 'option' && current.tag === 'option') stack.pop()
  }

  while (pos < length) {
    const lt = source.indexOf('<', pos)
    if (lt === -1) {
      appendText(source.slice(pos))
      break
    }
    if (lt > pos) appendText(source.slice(pos, lt))
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      if (end === -1) {
        appendText(source.slice(lt))
        break
      }
      appendNode(new HtmlComment(source.slice(lt + 4, end)))
      pos = end + 3
      continue
    }
    if (source.slice(lt, lt + 9).toLowerCase() === '<!doctype') {
      const gt = source.indexOf('>', lt + 2)
      if (gt === -1) {
        appendText(source.slice(lt))
        break
      }
      appendNode(new HtmlDoctype(source.slice(lt + 2, gt)))
      pos = gt + 1
      continue
    }
    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const gt = source.indexOf('>', lt + 2)
      if (gt === -1) {
        appendText(source.slice(lt))
        break
      }
      pos = gt + 1
      continue
    }
    if (source.startsWith('</', lt)) {
      const gt = source.indexOf('>', lt + 2)
      if (gt === -1) {
        appendText(source.slice(lt))
        break
      }
      closeTag(source.slice(lt + 2, gt).trim().toLowerCase())
      pos = gt + 1
      continue
    }
    let i = lt + 1
    let quote: string | null = null
    while (i < length) {
      const ch = source.charAt(i)
      if (quote !== null) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      i += 1
    }
    if (i >= length) {
      appendText(source.slice(lt))
      break
    }
    let raw = source.slice(lt + 1, i)
    let selfClosing = false
    if (raw.endsWith('/')) {
      selfClosing = true
      raw = raw.slice(0, -1)
    }
    const parsed = parseHtmlStartTag(raw)
    if (parsed === null) {
      appendText(source.slice(lt, i + 1))
      pos = i + 1
      continue
    }
    autoClose(parsed.tag)
    const element = new HtmlElement(parsed.tag, parsed.attrs)
    appendNode(element)
    pos = i + 1
    if (RAW_TEXT_ELEMENTS.has(parsed.tag) && !selfClosing) {
      const match = new RegExp(`</${parsed.tag}\\s*>`, 'i').exec(source.slice(pos))
      if (match !== null) {
        const rawText = source.slice(pos, pos + match.index)
        if (rawText.length > 0) {
          const text = new HtmlText(rawText)
          text.parent = element
          element.children.push(text)
        }
        pos += match.index + match[0].length
        continue
      }
    }
    if (!selfClosing && !VOID_ELEMENTS.has(parsed.tag)) stack.push(element)
  }
  return doc
}

/** Escape HTML text nodes. */
function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Escape HTML attribute values. */
function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Serialize one DOM node. */
function serializeNode(node: HtmlNode, parentTag: string | null): string {
  if (node instanceof HtmlText) {
    if (parentTag === 'script' || parentTag === 'style') return node.data
    return escapeHtmlText(node.data)
  }
  if (node instanceof HtmlComment) return `<!--${node.data}-->`
  if (node instanceof HtmlDoctype) return `<!DOCTYPE${node.raw.slice(7)}>`
  let result = `<${node.tag}`
  for (const [name, value] of Object.entries(node.attrs)) {
    result += ` ${name}="${escapeHtmlAttr(value)}"`
  }
  if (VOID_ELEMENTS.has(node.tag)) return `${result}/>`
  result += '>'
  for (const child of node.children) result += serializeNode(child, node.tag)
  result += `</${node.tag}>`
  return result
}

/** Serialize all children of a document or element. */
function serializeChildren(parent: HtmlDocument | HtmlElement): string {
  const parentTag = parent instanceof HtmlElement ? parent.tag : null
  let out = ''
  for (const child of parent.children) out += serializeNode(child, parentTag)
  return out
}

/** Parse CSV text with Python csv.reader semantics. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  const pushRow = (): void => {
    row.push(field)
    field = ''
    rows.push(row)
    row = []
  }
  while (i < text.length) {
    const ch = text.charAt(i)
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      field += ch
      i += 1
      continue
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true
      i += 1
      continue
    }
    if (ch === ',') {
      row.push(field)
      field = ''
      i += 1
      continue
    }
    if (ch === '\n') {
      pushRow()
      i += 1
      continue
    }
    field += ch
    i += 1
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** Pick the first existing misra.csv candidate, or the primary default path. */
function defaultMisraCsvPath(cwd: string): string {
  const candidates = [
    join(CONFIGS_DIR, 'misra.csv'),
    join(cwd, 'configs', 'misra.csv'),
    join(cwd, 'project', 'traceability', 'mounts', 'assets', 'translate-html-zh', 'misra.csv'),
    join(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'assets', 'translate-html-zh', 'misra.csv'),
    join(cwd, 'assets', 'translate-html-zh', 'misra.csv'),
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[0] ?? ''
}

/** Translate one Cppcheck HTML report directory. */
class ReportTranslator {
  private readonly htmlDir: string
  private readonly outputDir: string
  private readonly htmlDisplay: string
  private readonly outputDisplay: string
  private readonly misraCsvPath: string
  private readonly misraDict = new Map<string, string>()
  readonly lines: string[] = []
  private readonly replacements: Record<string, string> = {
    invalidscanf: '无效的scanf',
    normalCheckLevelMaxBranches: '普通检查级别最大分支',
    total: '总计',
    unsignedLessThanZero: '无符号小于零',
    syntaxError: '语法错误',
    badBitmaskCheck: '坏位掩码校验',
    missingInclude: '缺少头文件',
    knownConditionTrueFalse: '已知条件为真或假',
    duplicateConditionalAssign: '重复的条件赋值',
    nullPointerRedundantCheck: '无用的空指针检查',
    checkersReport: '检查报告',
    'misra-config': 'misra-配置',
    missingIncludeSystem: '缺少系统头文件',
    variableScope: '变量作用域',
    unreadVariable: '未读变量',
    redundantAssignment: '冗余分配',
    bufferAccessOutOfBounds: '缓冲区访问越界',
    constParameterPointer: 'const形参指针',
    constVariablePointer: 'const变量指针',
    constParameterCallback: 'const参数回调',
    shadowFunction: '影子函数',
    shadowVariable: '影子变量',
    missingReturn: '缺失返回值',
    invalidPrintfArgType_sint: '无效的Printf格式化字符串类型',
    invalidPrintfArgType_uint: '无效的Printf格式化字符串类型',
    invalidScanfArgType_int: '无效的scanf格式化字符串类型',
    compareValueOutOfTypeRangeError: '比较值超出范围错误',
    legacyUninitvar: '遗留未初始化的变量',
    unusedStructMember: '未使用的结构体成员',
    unusedLabel: '未使用的标签',
    arrayIndexOutOfBounds: '数组索引越界',
    identicalConditionAfterEarlyExit: '提前退出后的状态相同',
    selfAssignment: '自赋值',
    unusedVariable: '未使用的变量',
    toomanyconfigs: '配置过多',
    constParameter: 'const参数',
    constVariable: 'const变量',
    nullPointer: '空指针',
    multiCondition: '多重条件',
    memleak: '内存泄漏',
  }

  /**
   * Create a report translator.
   * @param htmlDir - source report directory.
   * @param outputDir - translated report directory.
   * @param htmlDisplay - source directory text for log output.
   * @param outputDisplay - output directory text for log output.
   * @param misraCsvPath - MISRA rule translation CSV path.
   */
  constructor(
    htmlDir: string,
    outputDir: string,
    htmlDisplay: string,
    outputDisplay: string,
    misraCsvPath: string,
  ) {
    this.htmlDir = htmlDir
    this.outputDir = outputDir
    this.htmlDisplay = htmlDisplay
    this.outputDisplay = outputDisplay
    this.misraCsvPath = misraCsvPath
  }

  /** Run translation over the whole report directory. */
  run(): void {
    this.translationReport()
  }

  /** Copy auxiliary files and translate index and numbered pages. */
  private translationReport(): void {
    const src = this.htmlDir
    const dst = this.outputDir
    mkdirSync(dst, { recursive: true })
    this.lines.push(`源目录: ${this.htmlDisplay}`)
    this.lines.push(`输出目录: ${this.outputDisplay}`)

    const csvText = readFileSync(this.misraCsvPath, 'utf8').replace(/\r\n?/g, '\n')
    for (const row of parseCsv(csvText)) {
      if (row.length < 7) continue
      const ruleId = row[1]
      const kind = row[2]
      const text = row[6]
      if (ruleId === undefined || kind === undefined || text === undefined) continue
      this.misraDict.set(ruleId, kind.length > 0 ? `[${kind}] ${text}` : text)
    }

    const filesToCopy = ['style.css', 'stats.html', 'analysis.xml', 'h_filelist.txt', 'c_filelist.txt']
    for (const fileName of filesToCopy) {
      const sourceFile = join(src, fileName)
      if (existsSync(sourceFile)) {
        copyFileSync(sourceFile, join(dst, fileName))
        this.lines.push(`复制: ${fileName}`)
      } else {
        this.lines.push(`跳过（不存在）: ${fileName}`)
      }
    }

    const matchedFiles = readdirSync(src)
      .filter(file => file.endsWith('.html') && file !== 'index.html' && file !== 'stats.html')
    const sortKey = (file: string): number => {
      const stem = file.replaceAll('.html', '')
      return /^\d+$/.test(stem) ? Number.parseInt(stem, 10) : 0
    }
    matchedFiles.sort((a, b) => sortKey(a) - sortKey(b))
    const filesCount = matchedFiles.length

    const indexSrc = join(src, 'index.html')
    if (existsSync(indexSrc)) {
      this.lines.push(`[1/${filesCount + 1}] 转译 index.html`)
      try {
        const soup = parseHtml(readFileSync(indexSrc, 'utf8'))
        this.translationSoupIndex(soup)
        writeFileSync(join(dst, 'index.html'), serializeChildren(soup), 'utf8')
      } catch (error) {
        this.lines.push(`  警告: index.html 转译失败: ${errorMessage(error)}`)
      }
    } else {
      this.lines.push('  警告: index.html 不存在，跳过')
    }

    if (matchedFiles.length === 0) {
      this.lines.push('没有找到数字命名的 HTML 文件')
    } else {
      for (let index = 0; index < matchedFiles.length; index += 1) {
        const filename = matchedFiles[index]
        if (filename === undefined) continue
        this.lines.push(`[${index + 2}/${filesCount + 1}] 转译 ${filename}`)
        try {
          const soup = parseHtml(readFileSync(join(src, filename), 'utf8'))
          this.translationSoupOther(soup)
          writeFileSync(join(dst, filename), serializeChildren(soup), 'utf8')
        } catch (error) {
          this.lines.push(`  警告: ${filename} 转译失败: ${errorMessage(error)}`)
        }
      }
    }
    this.lines.push('转译完成')
  }

  /**
   * Translate one diagnostic message based on its rule.
   * @param rule - translated rule label.
   * @param message - original English message.
   * @returns translated message.
   */
  private replaceStrings(rule: string, message: string): string {
    let replace = message
    if (rule === '缺少头文件' && message.includes('Include file:') && message.includes('not found')) {
      const start = message.indexOf('Include file:') + 'Include file:'.length
      const end = message.indexOf('not found')
      replace = `没有找到头文件${message.slice(start, end).trim()}！`
    } else if (rule === '已知条件为真或假') {
      if (message.includes('Condition') && message.includes('is always')) {
        const start1 = message.indexOf('Condition') + 'Condition'.length
        const end1 = message.indexOf('is always')
        const variable = message.slice(start1, end1).trim()
        if (message.includes('is always true')) replace = `条件${variable}总是为真!`
        else if (message.includes('is always false')) replace = `条件${variable}总是为假!`
      } else if (message.includes('The comparison') && message.includes('is always')) {
        const start1 = message.indexOf('comparison') + 'comparison'.length
        const end1 = message.indexOf('is always')
        const variable = message.slice(start1, end1).trim()
        if (message.includes('is always true')) replace = `比较${variable}总是为真!`
        else if (message.includes('is always false')) replace = `比较${variable}总是为假!`
      }
    } else if (rule === '重复的条件赋值') {
      if (message.includes('Assignment') && message.includes('is redundant with condition')) {
        const start1 = message.indexOf('Assignment') + 'Assignment'.length
        const end1 = message.indexOf('is redundant with condition')
        const variable = message.slice(start1, end1).trim()
        const start2 = message.indexOf('is redundant with condition') + 'is redundant with condition'.length
        const end2 = message.indexOf("'.")
        replace = `赋值${variable}在条件${message.slice(start2, end2).trim()}中是冗余的`
      }
    } else if (rule === '无用的空指针检查') {
      if (message.includes('Either the condition') && message.includes('is possible null pointer')) {
        const start = message.indexOf('the condition') + 'the condition'.length
        const end = message.indexOf('is redundant or')
        replace = `条件${message.slice(start, end).trim()}是多余的，或者可能存在空指针解引用`
      }
    } else if (rule === '检查报告' && message.includes('Active checkers:') && message.includes('(use')) {
      const start = message.indexOf('Active checkers:') + 'Active checkers:'.length
      const end = message.indexOf('(use')
      replace = `活动检查器:${message.slice(start, end).trim()}(使用--checkers-report=<filename>查看详细信息)`
    } else if (rule === 'const参数' && message.includes('Parameter') && message.includes('can be declared')) {
      const start = message.indexOf('Parameter') + 'Parameter'.length
      const end = message.indexOf('can be declared')
      replace = `参数${message.slice(start, end).trim()}可以声明为const数组`
    } else if (rule === 'const变量' && message.includes('Variable') && message.includes('can be declared')) {
      const start = message.indexOf('Variable') + 'Variable'.length
      const end = message.indexOf('can be declared')
      replace = `变量${message.slice(start, end).trim()}可以声明为const变量`
    } else if (rule === 'misra-配置') {
      if (message.includes('Variable') && message.includes('is unknown')) {
        const start = message.indexOf('Variable') + 'Variable'.length
        const end = message.indexOf('is unknown')
        replace = `由于缺少配置,misra检查不完整,可能会出现假阴性结果！变量${message.slice(start, end).trim()}未知！`
      }
    } else if (rule === '缺少系统头文件' && message.includes('Include file:') && message.includes('not found')) {
      const start = message.indexOf('Include file:') + 'Include file:'.length
      const end = message.indexOf('not found')
      replace = `没有找到头文件:${message.slice(start, end).trim()}！请注意：Cppcheck不需要标准库头文件来获得正确的结果`
    } else if (rule === '变量作用域' && message.includes('variable') && message.includes('can')) {
      const start = message.indexOf('variable') + 'variable'.length
      const end = message.indexOf('can')
      replace = `变量${message.slice(start, end).trim()}的作用域可以缩小`
    } else if (rule === '未使用的结构体成员') {
      if (message.includes('struct member') && message.includes('is never')) {
        const start = message.indexOf('member') + 'member'.length
        const end = message.indexOf('is never')
        replace = `从未使用的结构体成员${message.slice(start, end).trim()}`
      } else if (message.includes('union member') && message.includes('is never')) {
        const start = message.indexOf('member') + 'member'.length
        const end = message.indexOf('is never')
        replace = `从未使用的联合成员${message.slice(start, end).trim()}`
      }
    } else if (rule === '未读变量' && message.includes('Variable') && message.includes('is')) {
      const start = message.indexOf('Variable') + 'Variable'.length
      const end = message.indexOf('is')
      replace = `变量${message.slice(start, end).trim()}被赋了一个永远不会使用的值`
    } else if (rule === '自赋值' && message.includes('assignment of') && message.includes('to itself')) {
      const start = message.indexOf('assignment of') + 'assignment of'.length
      const end = message.indexOf('to itself')
      replace = `${message.slice(start, end).trim()}对自身的冗余赋值。`
    } else if (rule === '比较值超出范围错误' && message.includes('of type') && message.includes('against value')) {
      const start1 = message.indexOf('of type') + 'of type'.length
      const end1 = message.indexOf('against value')
      const variable = message.slice(start1, end1).trim()
      const start2 = message.indexOf('against value') + 'against value'.length
      const end2 = message.indexOf('. Condition')
      replace = `与值${message.slice(start2, end2).trim()}比较${variable}类型的表达式,条件总是为假。`
    } else if (rule === '配置过多' && message.includes('many') && message.includes('only checks')) {
      const start1 = message.indexOf('many') + 'many'.length
      const end1 = message.indexOf('configurations - ')
      const variable = message.slice(start1, end1).trim()
      const start2 = message.indexOf('only checks') + 'only checks'.length
      const end2 = message.indexOf('configurations.')
      replace = `${variable}配置太多,cppcheck只检查了其中的(${message.slice(start2, end2).trim()}),使用--force检查所有配置`
    } else if (rule === '无效的Printf格式化字符串类型' && message.includes('in format') && message.includes('argument type')) {
      const end = message.indexOf('in format')
      const variable = message.slice(0, end).trim()
      const start2 = message.indexOf('requires') + 'requires'.length
      const end2 = message.indexOf('but the argument')
      const required = message.slice(start2, end2).trim()
      const start3 = message.indexOf("type is '") + "type is '".length
      const end3 = message.indexOf("'.")
      replace = `${variable}在格式字符串需要${required},但参数类型是${message.slice(start3, end3).trim()}`
    } else if (rule === '冗余分配') {
      if (message.includes('Variable') && message.includes('is')) {
        const start = message.indexOf('Variable') + 'Variable'.length
        const end = message.indexOf('is')
        replace = `变量${message.slice(start, end).trim()}在旧值被使用之前被重新赋值`
      } else if (message.includes('is overwritten')) {
        const end = message.indexOf('is')
        replace = `${message.slice(0, end).trim()}被覆盖`
      }
    } else if (rule === '空指针') {
      if (message.includes('Null pointer dereference')) {
        replace = '空指针解引用'
      } else if (message.includes('Possible null pointer dereference')) {
        replace = `可能的空指针解引用:${colonTail(message)}`
      }
    } else if (rule === '遗留未初始化的变量') {
      if (message.includes(':')) replace = `未初始化变量:${colonTail(message)}`
    } else if (rule === '未使用的变量') {
      if (message.includes(':')) replace = `未使用的变量:${colonTail(message)}`
    } else if (rule === '缓冲区访问越界') {
      if (message.includes(':')) replace = `缓冲区被越界访问:${colonTail(message)}`
      else if (message.includes('Buffer overrun')) replace = '缓冲区溢出'
    } else if (rule === '影子函数') {
      if (message.includes('Local variable') && message.includes('shadows')) {
        const start = message.indexOf('Local variable') + 'Local variable'.length
        const end = message.indexOf('shadows')
        replace = `局部变量${message.slice(start, end).trim()}遮蔽了外部函数`
      }
    } else if (rule === '影子变量') {
      if (message.includes('Local variable') && message.includes('shadows')) {
        const start = message.indexOf('Local variable') + 'Local variable'.length
        const end = message.indexOf('shadows')
        replace = `局部变量${message.slice(start, end).trim()}遮蔽了外部变量`
      }
    } else if (rule === 'const形参指针' && message.includes('Parameter') && message.includes('can be declared')) {
      const start = message.indexOf('Parameter') + 'Parameter'.length
      const end = message.indexOf('can be declared')
      replace = `形参${message.slice(start, end).trim()}可以声明为指向const的指针`
    } else if (rule === 'const变量指针' && message.includes('Variable') && message.includes('can be declared')) {
      const start = message.indexOf('Variable') + 'Variable'.length
      const end = message.indexOf('can be declared')
      replace = `变量${message.slice(start, end).trim()}可以声明为指向const的指针`
    } else if (rule === 'const参数回调') {
      if (message.includes('Parameter') && message.includes('can be declared') && message.includes('seems that')) {
        const start1 = message.indexOf('Parameter') + 'Parameter'.length
        const end1 = message.indexOf('can be declared')
        const variable = message.slice(start1, end1).trim()
        const start2 = message.indexOf('seems that') + 'seems that'.length
        const end2 = message.indexOf('is a callback')
        replace = `形参${variable}可以声明为指向const的指针。然而,似乎${message.slice(start2, end2).trim()}是一个回调函数`
      } else if (message.includes('Parameter') && !message.includes('seems that')) {
        const start1 = message.indexOf('Parameter') + 'Parameter'.length
        const end1 = message.indexOf('can be declared')
        replace = `形参${message.slice(start1, end1).trim()}可以声明为指向const的指针`
      }
    } else if (this.misraDict.has(rule)) {
      const entry = this.misraDict.get(rule)
      if (entry !== undefined) replace = entry
    } else if (rule.slice(0, 11) === 'misra-c2012') {
      replace = `在提供的规则文本文件中没有规则${rule}的文本`
    } else if (!['无效的scanf', '普通检查级别最大分支', '提前退出后的状态相同'].includes(rule)) {
      this.lines.push(`  未处理规则: ${rule}`)
    }
    return replace
  }

  /**
   * Replace the report footer with the translated attribution.
   * @param doc - parsed HTML document.
   */
  private replaceFooter(doc: HtmlDocument): void {
    const footer = doc.find('div', { class: 'footer' })
    if (footer === null) return
    for (const paragraph of footer.findAll('p')) paragraph.clear()
    const paragraph = footer.find('p')
    if (paragraph === null) throw new Error('footer has no <p>')
    paragraph.append('Created by Cppcheck Skill and Powered by Cppcheck (')
    const sourceforgeLink = doc.newTag('a', { href: 'https://cppcheck.sourceforge.io' })
    sourceforgeLink.setString('Sourceforge')
    paragraph.append(sourceforgeLink)
    paragraph.append(')')
  }

  /**
   * Translate the index page.
   * @param doc - parsed HTML document.
   * @returns the same document after translation.
   */
  private translationSoupIndex(doc: HtmlDocument): HtmlDocument {
    this.replaceFooter(doc)
    const h1 = doc.find('h1')
    if (h1 !== null && h1.getText().includes('Cppcheck report')) {
      h1.setString(h1.getText().replaceAll('Cppcheck report', 'Cppcheck报告'))
    }
    const headerTranslations: Array<[string, string]> = [
      ['Defect ID', '缺陷ID'],
      ['Severity', '严重程度'],
      ['Message', '信息'],
    ]
    for (const [key, value] of headerTranslations) {
      const tag = doc.find('th', { string: key })
      if (tag !== null) tag.setString(value)
    }
    for (const anchor of doc.findAll('a', { string: 'Statistics' })) anchor.setString('统计信息')
    for (const anchor of doc.findAll('a', { string: 'Defect summary' })) anchor.setString('缺陷总结')
    for (const td of doc.findAll('td')) {
      const content = td.getText(true)
      const replacement = this.replacements[content]
      if (replacement !== undefined) td.setString(replacement)
    }
    for (const label of doc.findAll('label')) {
      for (const child of label.children) {
        if (!(child instanceof HtmlText)) continue
        child.data = child.data
          .replaceAll('File: ', '文件: ')
          .replaceAll('Filter: ', '过滤: ')
          .replaceAll('Toggle all', '切换所有')
      }
    }
    for (const tr of doc.findAll('tr')) {
      if (tr.attrs.class === undefined) continue
      const tds = tr.findAll('td')
      if (tds.length >= 5) {
        const second = tds[1]
        const fifth = tds[4]
        if (second !== undefined && fifth !== undefined) {
          fifth.setString(this.replaceStrings(second.getString() ?? '', fifth.getString() ?? ''))
        }
      }
    }
    return doc
  }

  /**
   * Translate one numbered source detail page.
   * @param doc - parsed HTML document.
   * @returns the same document after translation.
   */
  private translationSoupOther(doc: HtmlDocument): HtmlDocument {
    this.replaceFooter(doc)
    const h1 = doc.find('h1')
    if (h1 !== null && h1.getText().includes('Cppcheck report')) {
      h1.setString(h1.getText().replaceAll('Cppcheck report', 'Cppcheck报告'))
    }
    for (const anchor of doc.findAll('a', { string: 'Defects:' })) anchor.setString('缺陷:')
    const menu = doc.find('div', { id: 'menu' })
    const lineCounts = new Map<string, string[]>()
    if (menu !== null) {
      for (const link of menu.findAll('a')) {
        const contentWithLine = link.getText(true)
        if (!contentWithLine.includes(' ')) continue
        const split = contentWithLine.lastIndexOf(' ')
        const content = contentWithLine.slice(0, split)
        const line = contentWithLine.slice(split + 1).trim()
        const newContent = this.replacements[content] ?? content
        if (newContent !== content) link.setString(` ${newContent} ${line}`)
        const existing = lineCounts.get(line)
        if (existing === undefined) lineCounts.set(line, [newContent])
        else existing.push(newContent)
      }
    }
    for (const [line, contents] of lineCounts) {
      const tdCode = doc.find('td', { class: 'code' })
      if (tdCode === null || !/^\d+$/.test(line) || Number.parseInt(line, 10) === 0) continue
      const lineAnchor = tdCode.find('a', { attrs: { id: `line-${line}`, name: `line-${line}` } })
      if (lineAnchor === null) continue
      if (contents.length > 1) {
        const hllSpan = lineAnchor.findNext('span', { class: 'hll' })
        if (hllSpan === null) continue
        const errorSpans = hllSpan.findAll('span', { class: 'error2' })
          .filter(span => span.findParent('div', { class: 'content' }) === null)
        for (let index = 0; index < errorSpans.length; index += 1) {
          const errorSpan = errorSpans[index]
          if (errorSpan === undefined) continue
          const errorInfo = errorSpan.decodeContents().replace(/<[^>]+>/g, '').trim()
          const content = contents[index]
          if (content !== undefined) {
            errorSpan.setString(`<---${this.replaceStrings(content, errorInfo)}`)
          }
        }
      } else {
        const errorSpan = lineAnchor.findNext('span', { class: 'error2' })
        if (errorSpan !== null) {
          const errorInfo = errorSpan.decodeContents().replace(/<[^>]+>/g, '').trim()
          errorSpan.setString(`<---${this.replaceStrings(contents[0] ?? '', errorInfo)}`)
        }
      }
    }
    return doc
  }
}

/** Return the trimmed second colon-separated field of a message. */
function colonTail(message: string): string {
  const part = message.split(':')[1]
  return part === undefined ? '' : part.trim()
}

/** Extract a readable message from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Translate a Cppcheck HTML report directory into Chinese.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and output lines.
 */
export function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const htmlAbs = resolve(ctx.cwd, args.htmlDir)
  const outputAbs = resolve(ctx.cwd, args.outputDir)
  const htmlDisplay = normalize(args.htmlDir)
  const outputDisplay = normalize(args.outputDir)
  const misraCsvAbs = args.misraCsv !== undefined && args.misraCsv.length > 0
    ? resolve(ctx.cwd, args.misraCsv)
    : defaultMisraCsvPath(ctx.cwd)
  const translator = new ReportTranslator(htmlAbs, outputAbs, htmlDisplay, outputDisplay, misraCsvAbs)
  try {
    translator.run()
    return Promise.resolve({ exitCode: 0, output: translator.lines.join('\n') })
  } catch (error) {
    translator.lines.push(errorMessage(error))
    return Promise.resolve({ exitCode: 1, output: translator.lines.join('\n') })
  }
}
