/**
 * Check an LVGL Pro project for unresolved references, resource-name collisions, and layout warnings.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/refcheck
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, isAbsolute } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage } from './script-utils.ts'
import { LvFont } from './label-fit.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Built-in LVGL Pro element and resource tags. */
const BUILTIN = new Set([
  'view', 'lv_obj', 'lv_label', 'lv_image', 'lv_bar', 'lv_button', 'lv_slider',
  'lv_arc', 'lv_switch', 'lv_checkbox', 'lv_spinner', 'lv_line', 'lv_spangroup',
  'lv_span', 'lv_dropdown', 'lv_roller', 'lv_textarea', 'lv_table', 'lv_chart',
  'lv_scale', 'lv_led', 'lv_list', 'lv_tabview', 'lv_menu', 'lv_keyboard',
  'lv_buttonmatrix', 'lv_calendar', 'lv_canvas', 'lv_msgbox', 'lv_win', 'lv_imagebutton',
  'style', 'styles', 'screen', 'component', 'api', 'prop', 'param', 'consts', 'subjects',
  'enumdefs', 'enumdef', 'enum', 'timeline', 'animation', 'gradients',
])

/** Label long modes that prevent wrapping or clipping checks. */
const NO_WRAP_MODES = new Set(['dots', 'clip', 'scroll', 'scroll_circular'])

/** Legal component file/tag name pattern. */
const LEGAL_NAME = /^[A-Za-z][A-Za-z0-9_]*$/

/** Parsed XML element with its attributes and child elements. */
interface XmlElement {
  tag: string
  attrib: Map<string, string>
  children: XmlElement[]
}

/** Attribute or name value that may be absent like Python's `None`. */
type MaybeName = string | null

/** Python `os.path.join` behavior for absolute second operands. */
function pythonJoin(base: string, child: string): string {
  return isAbsolute(child) ? child : join(base, child)
}

/** Whether a path exists, returning false for unreadable paths. */
function pathExists(path: string): boolean {
  try {
    return existsSync(path)
  } catch (_error) {
    // Invalid or unreadable paths are treated as absent.
    return false
  }
}

/** Check whether a character starts an XML name. */
function isNameStart(ch: string): boolean {
  return /[A-Za-z_:\u00C0-\uFFFF]/.test(ch)
}

/** Check whether a character continues an XML name. */
function isNameChar(ch: string): boolean {
  return /[A-Za-z0-9_.:\-\u00B7\u00C0-\uFFFF]/.test(ch)
}

/**
 * Parse one XML document into an element tree, rejecting malformed XML and invalid comments.
 * @param source - XML text.
 * @returns root element.
 */
function parseXmlDocument(source: string): XmlElement {
  const text = source.startsWith('\uFEFF') ? source.slice(1) : source
  const length = text.length
  let pos = 0

  /** Format a parse error with the current line and column. */
  const fail = (message: string, at = pos): never => {
    let line = 1
    let lastBreak = -1
    for (let i = 0; i < at && i < length; i += 1) {
      if (text[i] === '\n') {
        line += 1
        lastBreak = i
      }
    }
    const column = at - lastBreak - 1
    throw new Error(`${message}: line ${line}, column ${column}`)
  }

  /** Skip XML whitespace. */
  const skipWhitespace = (): boolean => {
    const start = pos
    while (pos < length) {
      const ch = text[pos]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') pos += 1
      else break
    }
    return pos > start
  }

  /** Read an XML name and validate its characters. */
  const readName = (): string => {
    const start = pos
    if (pos >= length || !isNameStart(text[pos] ?? '')) fail('not well-formed (invalid token)', start)
    pos += 1
    while (pos < length && isNameChar(text[pos] ?? '')) pos += 1
    return text.slice(start, pos)
  }

  /** Decode one entity or character reference beginning at `&`. */
  const decodeEntity = (): string => {
    const start = pos
    pos += 1
    const semi = text.indexOf(';', pos)
    if (semi < 0 || semi - pos > 32) fail('not well-formed (invalid token)', start)
    const body = text.slice(pos, semi)
    pos = semi + 1
    if (body.startsWith('#')) {
      const hex = body.startsWith('#x')
      const digits = hex ? body.slice(2) : body.slice(1)
      if (digits.length === 0 || (hex ? !/^[0-9A-Fa-f]+$/.test(digits) : !/^[0-9]+$/.test(digits))) {
        fail('not well-formed (invalid token)', start)
      }
      const codePoint = Number.parseInt(digits, hex ? 16 : 10)
      if (
        !Number.isFinite(codePoint)
        || codePoint <= 0
        || codePoint > 0x10ffff
        || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        fail('not well-formed (invalid token)', start)
      }
      return String.fromCodePoint(codePoint)
    }
    const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (Object.hasOwn(entities, body)) return entities[body] ?? ''
    return fail('undefined entity', start)
  }

  /** Decode entity references inside an attribute value. */
  const decodeAttribute = (raw: string, at: number): string => {
    let out = ''
    let index = 0
    while (index < raw.length) {
      const ch = raw[index]
      if (ch === '&') {
        const before = pos
        pos = at + index
        const decoded = decodeEntity()
        index = pos - at
        out += decoded
        pos = before
      } else {
        out += ch ?? ''
        index += 1
      }
    }
    return out
  }

  /** Parse a comment, rejecting `--` inside its body. */
  const parseComment = (): void => {
    pos += 4
    const end = text.indexOf('-->', pos)
    if (end < 0) fail('unclosed token', pos)
    const body = text.slice(pos, end)
    if (body.includes('--') || body.endsWith('-')) fail('not well-formed (invalid token)', pos)
    pos = end + 3
  }

  /** Parse a processing instruction or XML declaration. */
  const parseProcessingInstruction = (): void => {
    pos += 2
    const end = text.indexOf('?>', pos)
    if (end < 0) fail('unclosed token', pos)
    pos = end + 2
  }

  /** Parse a CDATA section and discard its text content. */
  const parseCdata = (): void => {
    pos += '<![CDATA['.length
    const end = text.indexOf(']]>', pos)
    if (end < 0) fail('unclosed token', pos)
    pos = end + 3
  }

  /** Parse a start tag and its attributes. */
  const parseStartTag = (): { element: XmlElement; selfClosing: boolean } => {
    pos += 1
    const tag = readName()
    const attrib = new Map<string, string>()
    let selfClosing = false
    while (true) {
      const sawWhitespace = skipWhitespace()
      if (pos >= length) fail('unclosed token')
      if (text.startsWith('/>', pos)) {
        pos += 2
        selfClosing = true
        break
      }
      if (text[pos] === '>') {
        pos += 1
        break
      }
      if (!sawWhitespace) fail('not well-formed (invalid token)')
      const attrName = readName()
      skipWhitespace()
      if (text[pos] !== '=') fail('not well-formed (invalid token)')
      pos += 1
      skipWhitespace()
      const quote = text[pos]
      if (quote !== '"' && quote !== "'") fail('not well-formed (invalid token)')
      pos += 1
      const valueStart = pos
      while (pos < length && text[pos] !== quote) {
        if (text[pos] === '<') fail('not well-formed (invalid token)')
        pos += 1
      }
      if (pos >= length) fail('unclosed token')
      const rawValue = text.slice(valueStart, pos)
      pos += 1
      if (attrib.has(attrName)) fail('not well-formed (invalid token)')
      attrib.set(attrName, decodeAttribute(rawValue, valueStart))
    }
    return { element: { tag, attrib, children: [] }, selfClosing }
  }

  /** Parse one element including its children. */
  const parseElement = (): XmlElement => {
    const tagStart = pos
    const { element, selfClosing } = parseStartTag()
    if (selfClosing) return element
    while (true) {
      if (pos >= length) fail('unclosed token', tagStart)
      const ch = text[pos]
      if (ch === '<') {
        if (text.startsWith('</', pos)) {
          pos += 2
          const closeTag = readName()
          skipWhitespace()
          if (text[pos] !== '>') fail('not well-formed (invalid token)')
          if (closeTag !== element.tag) fail('mismatched tag', tagStart)
          pos += 1
          return element
        }
        if (text.startsWith('<!--', pos)) {
          parseComment()
          continue
        }
        if (text.startsWith('<?', pos)) {
          parseProcessingInstruction()
          continue
        }
        if (text.startsWith('<![CDATA[', pos)) {
          parseCdata()
          continue
        }
        if (text.startsWith('<!', pos)) fail('not well-formed (invalid token)')
        element.children.push(parseElement())
        continue
      }
      if (ch === '&') {
        decodeEntity()
        continue
      }
      if (text.startsWith(']]>', pos)) fail('not well-formed (invalid token)')
      pos += 1
    }
  }

  skipWhitespace()
  while (pos < length) {
    if (text.startsWith('<!--', pos)) {
      parseComment()
      skipWhitespace()
    } else if (text.startsWith('<?', pos)) {
      parseProcessingInstruction()
      skipWhitespace()
    } else {
      break
    }
  }
  if (pos >= length) fail('no element found', pos)
  if (text[pos] !== '<' || text.startsWith('<!', pos)) fail('not well-formed (invalid token)', pos)
  const root = parseElement()
  while (pos < length) {
    if (!skipWhitespace() && pos < length) {
      if (text.startsWith('<!--', pos)) parseComment()
      else if (text.startsWith('<?', pos)) parseProcessingInstruction()
      else fail('junk after document element', pos)
    }
  }
  return root
}

/** Yield elements in document preorder like ElementTree `root.iter()`. */
function* iterElements(root: XmlElement): Generator<XmlElement> {
  const stack: XmlElement[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    yield current
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      const child = current.children[i]
      if (child !== undefined) stack.push(child)
    }
  }
}

/** Return direct child elements of a named globals section. */
function section(root: XmlElement, name: string): XmlElement[] {
  for (const child of root.children) {
    if (child.tag === name) return child.children
  }
  return []
}

/** List files ending in `.xml` under a directory, recursively for components. */
function listXmlFiles(dir: string, recursive: boolean): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(current)
    } catch (_error) {
      // Missing or unreadable directories contribute no files.
      return
    }
    for (const entry of entries) {
      const full = join(current, entry)
      let isDir = false
      try {
        isDir = statSync(full).isDirectory()
      } catch (_error) {
        // Unreadable entries are skipped.
        continue
      }
      if (isDir) {
        if (recursive) walk(full)
        continue
      }
      if (entry.endsWith('.xml')) out.push(full)
    }
  }
  walk(dir)
  out.sort()
  return out
}

/** Display an attribute value like Python f-string interpolation. */
function displayName(value: MaybeName): string {
  return value === null ? 'None' : value
}

/** Model-facing description of the LVGL Pro project reference checker. */
export const description = 'Check an LVGL Pro project for XML errors, undefined resources, name collisions, '
  + 'missing asset files, and layout warnings before asking the editor to build.'

/** Operation parameters mirroring the original `refcheck.py` positional argument. */
export const parameters = {
  ui: {
    type: 'string',
    default: 'ui',
    description: 'LVGL Pro project UI directory (default ui).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run LVGL Pro project reference and layout checks.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 when errors exist), report lines, and structured error/warning lists.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const ui = resolve(ctx.cwd, args.ui ?? 'ui')
  const errors: string[] = []
  const warnings: string[] = []

  /** Format a path relative to the UI root. */
  const rel = (path: string): string => relative(ui, path)

  /** Parse an XML file, recording a parse error on failure. */
  const parse = (path: string): XmlElement | null => {
    try {
      const root = parseXmlDocument(readFileSync(path, 'utf8'))
      return root
    } catch (error) {
      errors.push(`${rel(path)}: XML does not parse (${errorMessage(error)}). An XML comment must not contain '--'.`)
      return null
    }
  }

  const globals = parse(join(ui, 'globals.xml'))
  if (globals === null) {
    return {
      exitCode: 1,
      output: errors.map(error => `ERROR ${error}`).join('\n'),
      data: { errors, warnings },
    }
  }

  const consts = new Set<MaybeName>(section(globals, 'consts').map(e => e.attrib.get('name') ?? null))
  const subjects = new Set<MaybeName>(section(globals, 'subjects').map(e => e.attrib.get('name') ?? null))
  const images = new Map<MaybeName, MaybeName>()
  for (const e of section(globals, 'images')) {
    images.set(e.attrib.get('name') ?? null, e.attrib.get('src_path') ?? null)
  }
  const fonts = new Map<MaybeName, [MaybeName, MaybeName]>()
  for (const e of section(globals, 'fonts')) {
    fonts.set(e.attrib.get('name') ?? null, [
      e.attrib.get('src_path') ?? null,
      e.attrib.get('size') ?? null,
    ])
  }
  const styles = new Map<MaybeName, Map<string, string>>()
  for (const e of section(globals, 'styles')) {
    const props = new Map<string, string>()
    for (const [key, value] of e.attrib) {
      if (key !== 'name' && key !== 'help') props.set(key, value)
    }
    styles.set(e.attrib.get('name') ?? null, props)
  }
  const compFiles = listXmlFiles(join(ui, 'components'), true)
  const screenFiles = listXmlFiles(join(ui, 'screens'), false)
  const comps = new Set(compFiles.map(file => basename(file).slice(0, -4)))
  const screens = new Set(screenFiles.map(file => basename(file).slice(0, -4)))

  // ---- the same name for two kinds of resources ----
  const kinds = new Map<string, string[]>()
  const addKind = (kind: string, names: Iterable<MaybeName>): void => {
    for (const name of names) {
      if (name === null || name.length === 0) continue
      const list = kinds.get(name)
      if (list === undefined) kinds.set(name, [kind])
      else list.push(kind)
    }
  }
  addKind('color/const', consts)
  addKind('subject', subjects)
  addKind('image', images.keys())
  addKind('font', fonts.keys())
  addKind('style', styles.keys())
  addKind('component', comps)
  addKind('screen', screens)
  for (const name of [...kinds.keys()].sort()) {
    const used = kinds.get(name)
    if (used !== undefined && used.length > 1) {
      errors.push(`globals.xml: name '${name}' is used by ${used.join(' and ')}: rename one of them`)
    }
  }

  // ---- files listed in globals.xml ----
  for (const [name, path] of images) {
    if (path !== null && path.length > 0 && !pathExists(pythonJoin(ui, path))) {
      errors.push(`globals.xml: image '${displayName(name)}' file ${path} does not exist`)
    }
  }
  for (const [name, entry] of fonts) {
    const path = entry[0]
    if (path !== null && path.length > 0 && !pathExists(pythonJoin(ui, path))) {
      errors.push(`globals.xml: font '${displayName(name)}' file ${path} does not exist`)
    }
  }

  // ---- label metrics helpers ----
  const fontCache = new Map<string, LvFont | null>()

  /** Resolve and cache an LvFont for a globals font resource name. */
  const lvFont = (fontName: string): LvFont | null => {
    if (!fonts.has(fontName)) return null
    const entry = fonts.get(fontName)
    if (entry === undefined) return null
    const [path, size] = entry
    if (path === null || path.length === 0 || size === null || !/^\d+$/.test(size)) return null
    const pixelSize = Number.parseInt(size, 10)
    const key = `${path}\u0000${pixelSize}`
    if (!fontCache.has(key)) {
      try {
        fontCache.set(key, new LvFont(pythonJoin(ui, path), pixelSize))
      } catch (_error) {
        fontCache.set(key, null)
      }
    }
    return fontCache.get(key) ?? null
  }

  /** Value of a style property: inline style_<prop>, else the last child <style> setting it. */
  const styleValue = (element: XmlElement, prop: string): string | undefined => {
    const inline = element.attrib.get(`style_${prop}`)
    if (inline !== undefined) return inline
    let value: string | undefined
    for (const child of element.children) {
      if (child.tag !== 'style') continue
      const styleName = child.attrib.get('name') ?? null
      if (!styles.has(styleName)) continue
      const styleProps = styles.get(styleName)
      if (styleProps !== undefined && styleProps.has(prop)) value = styleProps.get(prop)
    }
    return value
  }

  /** Check one screen or component XML file. */
  const checkFile = (path: string): void => {
    const root = parse(path)
    if (root === null) return
    const name = rel(path)
    const containerNames = new Set<MaybeName>()
    for (const element of iterElements(root)) {
      if (element.tag !== 'styles') continue
      for (const child of element.children) containerNames.add(child.attrib.get('name') ?? null)
    }
    const localStyles = new Set<MaybeName>()
    for (const element of iterElements(root)) {
      if (element.tag !== 'style') continue
      const styleName = element.attrib.get('name') ?? null
      if (styleName !== null && styleName.length > 0 && containerNames.has(styleName)) {
        localStyles.add(styleName)
      }
    }
    const bad = new Set<string>()
    for (const element of iterElements(root)) {
      const tag = element.tag
      if (tag.startsWith('bind_') || tag.endsWith('_event')) {
        const subject = element.attrib.get('subject')
        if (subject && !subject.startsWith('$') && !subjects.has(subject)) {
          bad.add(`subject ${subject}`)
        }
        if (tag === 'bind_style') {
          const styleName = element.attrib.get('name') ?? null
          const local = styleName !== null && localStyles.has(styleName)
          if (!styles.has(styleName) && !local) bad.add(`style ${displayName(styleName)}`)
        }
        continue
      }
      if (tag === 'style') {
        const styleName = element.attrib.get('name') ?? null
        const local = styleName !== null && localStyles.has(styleName)
        if (!styles.has(styleName) && !local) bad.add(`style ${displayName(styleName)}`)
      }
      if (!BUILTIN.has(tag) && !comps.has(tag)) bad.add(`element ${tag}`)
      if (!BUILTIN.has(tag) && !LEGAL_NAME.test(tag)) {
        bad.add(`component name '${tag}' (路径/名只允许字母数字下划线, 字母开头)`)
      }
      for (const [key, value] of element.attrib) {
        if (key === 'bind_text' || key === 'bind_value' || key === 'bind_checked') {
          if (!value.startsWith('$') && !subjects.has(value)) bad.add(`subject ${value}`)
        }
        if (key === 'src' && !value.startsWith('$') && !images.has(value)) bad.add(`image ${value}`)
        const colorMatch = /^#([\p{L}\p{N}_]+)$/u.exec(value)
        if (colorMatch !== null && !consts.has(colorMatch[1] ?? '')) bad.add(`const ${colorMatch[1] ?? ''}`)
      }

      // inline property that silently overrides a bound style
      for (const child of element.children) {
        if (child.tag !== 'bind_style') continue
        const styleName = child.attrib.get('name') ?? null
        if (!styles.has(styleName)) continue
        const styleProps = styles.get(styleName)
        if (styleProps === undefined) continue
        for (const prop of styleProps.keys()) {
          if (element.attrib.get(`style_${prop}`) !== undefined) {
            warnings.push(
              `${name}: <${tag}> sets style_${prop} inline, so <bind_style name="${displayName(styleName)}">`
              + ` can never change ${prop}: move it into a <style>`,
            )
          }
        }
      }

      const widgetChildren = element.children.filter(child => !(
        child.tag.startsWith('bind_')
        || child.tag.endsWith('_event')
        || child.tag === 'style'
        || child.tag === 'styles'
      ))
      const borderWidth = element.attrib.get('style_border_width')
      if (
        borderWidth !== undefined
        && borderWidth.length > 0
        && /^\d+$/.test(borderWidth)
        && Number.parseInt(borderWidth, 10) > 0
        && widgetChildren.length > 0
      ) {
        warnings.push(
          `${name}: <${tag}> has style_border_width="${borderWidth}" and child widgets: their x/y are `
          + 'offset by the border width; put them next to the bordered object instead',
        )
      }
      if (element.attrib.get('style_layout') === 'flex') {
        for (const child of widgetChildren) {
          if (child.attrib.has('x') || child.attrib.has('y')) {
            warnings.push(`${name}: <${child.tag}> in a flex container has x/y: the flex layout ignores them`)
          }
        }
      }

      // label clipped / wrapped
      if (tag === 'lv_label') {
        const font = lvFont(styleValue(element, 'text_font') || '')
        const height = element.attrib.get('height')
        const width = element.attrib.get('width')
        const text = element.attrib.get('text')
        if (font !== null && height !== undefined && /^\d+$/.test(height) && Number.parseInt(height, 10) < font.lineHeight) {
          const rawLabel = text !== undefined && text.length > 0 ? text : element.attrib.get('bind_text')
          const shown = rawLabel === undefined ? 'None' : rawLabel
          warnings.push(
            `${name}: lv_label '${shown}' height ${height} < line height `
            + `${font.lineHeight} of its font: the text is clipped`,
          )
        }
        if (
          font !== null
          && width !== undefined
          && /^\d+$/.test(width)
          && text !== undefined
          && text.length > 0
          && !NO_WRAP_MODES.has(element.attrib.get('long_mode') ?? '')
        ) {
          const ls = styleValue(element, 'text_letter_space')
          const letterSpace = ls !== undefined && /^-?\d+$/.test(ls) ? Number.parseInt(ls, 10) : 0
          const need = font.advance(text, letterSpace)
          if (Number.parseInt(width, 10) < need) {
            warnings.push(`${name}: lv_label '${text}' width ${width} < text width ${need}: it wraps`)
          }
        }
      }
    }
    for (const item of [...bad].sort()) {
      errors.push(`${name}: ${item} is used but not defined`)
    }
  }

  for (const file of [...screenFiles, ...compFiles]) checkFile(file)

  const lines: string[] = []
  for (const error of errors) lines.push(`ERROR   ${error}`)
  for (const warning of warnings) lines.push(`WARNING ${warning}`)
  if (errors.length === 0 && warnings.length === 0) lines.push('ok: no problems found')
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    output: lines.join('\n'),
    data: { errors, warnings },
  }
}
