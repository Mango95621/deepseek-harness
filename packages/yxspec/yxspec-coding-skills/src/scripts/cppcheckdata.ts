/**
 * Access Cppcheck dump data from XML dump files.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/cppcheckdata
 */

import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

/** Process-style exit code accumulated by {@link reportError}. */
export let EXIT_CODE = 0

/** Suppressions active for the most recently parsed dump file. */
export let current_dumpfile_suppressions: Suppression[] = []

/** Minimal XML attribute source shared by parsed elements and plain records. */
export interface XmlAttributeSource {
  /**
   * Read one attribute value.
   * @param name - attribute name.
   * @returns the attribute value, or undefined when absent.
   */
  get(name: string): string | undefined
}

/** Minimal XML element with the ElementTree methods used by Cppcheck dump parsing. */
export class XmlElement implements XmlAttributeSource {
  /** Element tag name. */
  readonly tag: string
  /** Attribute values keyed by attribute name. */
  attrib: Record<string, string>
  /** Child elements in document order. */
  readonly children: XmlElement[] = []
  /** Text content before the first child element. */
  text = ''

  /**
   * Create an element from parsed tag data.
   * @param tag - element tag name.
   * @param attrib - parsed attribute map.
   */
  constructor(tag: string, attrib: Record<string, string> = {}) {
    this.tag = tag
    this.attrib = attrib
  }

  /**
   * Read one attribute.
   * @param name - attribute name.
   * @param defaultValue - value returned when the attribute is absent.
   * @returns the value, or the default when absent.
   */
  get(name: string, defaultValue?: string): string | undefined {
    return Object.hasOwn(this.attrib, name) ? this.attrib[name] : defaultValue
  }

  /**
   * Return direct children with the requested tag.
   * @param tag - child tag name.
   * @returns matching children in document order.
   */
  findall(tag: string): XmlElement[] {
    return this.children.filter(child => child.tag === tag)
  }

  /**
   * Iterate this element and all descendants in document order.
   * @param tag - optional tag filter.
   * @returns matching elements.
   */
  *iter(tag?: string): Generator<XmlElement> {
    if (tag === undefined || this.tag === tag) yield this
    for (const child of this.children) yield* child.iter(tag)
  }

  /** Drop attributes and children, matching ElementTree's `clear()`. */
  clear(): void {
    this.attrib = {}
    this.children.length = 0
    this.text = ''
  }
}

/** Error raised when a minimal XML document is malformed. */
export class XmlParseError extends Error {
  /**
   * Create a parse error with a source position description.
   * @param message - human-readable error detail.
   */
  constructor(message: string) {
    super(message)
    this.name = 'XmlParseError'
  }
}

/** Read a UTF-8 source string and parse it into a minimal XML tree. */
function parseXmlDocument(source: string): XmlElement {
  let pos = 0
  if (source.charCodeAt(0) === 0xfeff) pos = 1
  const length = source.length
  const stack: XmlElement[] = []
  let root: XmlElement | null = null

  const position = (index: number): string => {
    let line = 1
    let column = 0
    for (let i = 0; i < index && i < length; i += 1) {
      if (source[i] === '\n') {
        line += 1
        column = 0
      } else {
        column += 1
      }
    }
    return `line ${line}, column ${column}`
  }
  const fail = (message: string, index: number): never => {
    throw new XmlParseError(`syntax error: ${message}: ${position(index)}`)
  }

  const appendText = (raw: string, decode: boolean): void => {
    if (raw.length === 0) return
    const text = decode ? decodeXmlEntities(raw) : raw
    const current = stack.at(-1)
    if (current === undefined) return
    current.text += text
  }

  while (pos < length) {
    const lt = source.indexOf('<', pos)
    if (lt === -1) {
      appendText(source.slice(pos), true)
      break
    }
    if (lt > pos) appendText(source.slice(pos, lt), true)
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      if (end === -1) fail('unterminated comment', lt)
      pos = end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9)
      if (end === -1) fail('unterminated CDATA section', lt)
      appendText(source.slice(lt + 9, end), false)
      pos = end + 3
      continue
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2)
      if (end === -1) fail('unterminated processing instruction', lt)
      pos = end + 2
      continue
    }
    if (source.startsWith('<!', lt)) {
      let i = lt + 2
      let quote: string | null = null
      let bracketDepth = 0
      while (i < length) {
        const ch = source.charAt(i)
        if (quote !== null) {
          if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '[') {
          bracketDepth += 1
        } else if (ch === ']') {
          bracketDepth = Math.max(0, bracketDepth - 1)
        } else if (ch === '>' && bracketDepth === 0) {
          break
        }
        i += 1
      }
      if (i >= length) fail('unterminated declaration', lt)
      pos = i + 1
      continue
    }
    if (source.startsWith('</', lt)) {
      const gt = source.indexOf('>', lt + 2)
      if (gt === -1) fail('unterminated end tag', lt)
      const tag = source.slice(lt + 2, gt).trim()
      const current = stack.pop()
      if (current === undefined || current.tag !== tag) {
        fail(`mismatched end tag </${tag}>`, lt)
      }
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
    if (i >= length) fail('unterminated start tag', lt)
    let raw = source.slice(lt + 1, i)
    let selfClosing = false
    if (raw.endsWith('/')) {
      selfClosing = true
      raw = raw.slice(0, -1)
    }
    const { tag, attrib } = parseXmlStartTag(raw, lt, fail)
    const element = new XmlElement(tag, attrib)
    const parent = stack.at(-1)
    if (parent !== undefined) parent.children.push(element)
    else if (root === null) root = element
    else fail('multiple root elements', lt)
    if (!selfClosing) stack.push(element)
    pos = i + 1
  }
  const unclosed = stack.at(-1)
  if (unclosed !== undefined) fail(`unclosed tag <${unclosed.tag}>`, length)
  if (root === null) throw new XmlParseError(`syntax error: no root element: ${position(0)}`)
  return root
}

/** Parse one start tag body (without angle brackets) into a tag name and attributes. */
function parseXmlStartTag(
  raw: string,
  offset: number,
  fail: (message: string, index: number) => never,
): { tag: string; attrib: Record<string, string> } {
  let i = 0
  const skipSpace = (): void => {
    while (i < raw.length && /\s/.test(raw.charAt(i))) i += 1
  }
  skipSpace()
  const nameStart = i
  while (i < raw.length && !/[\s/>]/.test(raw.charAt(i))) i += 1
  const tag = raw.slice(nameStart, i)
  if (tag.length === 0) fail('missing tag name', offset)
  const attrib: Record<string, string> = {}
  for (;;) {
    skipSpace()
    if (i >= raw.length) break
    const attrStart = i
    while (i < raw.length && !/[\s=/>]/.test(raw.charAt(i))) i += 1
    const name = raw.slice(attrStart, i)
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
        if (i >= raw.length) fail('unterminated attribute value', offset + attrStart)
        value = decodeXmlEntities(raw.slice(valueStart, i))
        i += 1
      } else {
        const valueStart = i
        while (i < raw.length && !/[\s/>]/.test(raw.charAt(i))) i += 1
        value = decodeXmlEntities(raw.slice(valueStart, i))
      }
    }
    attrib[name] = value
  }
  return { tag, attrib }
}

/** Decode the five XML entities and numeric character references. */
function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
      try {
        return String.fromCodePoint(code)
      } catch (_error) {
        // Invalid code points stay literal, matching a tolerant XML reader.
        return match
      }
    }
    switch (body) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: return match
    }
  })
}

/**
 * Parse an XML document string into a minimal element tree.
 * @param source - XML text.
 * @returns the document root element.
 */
export function parseXml(source: string): XmlElement {
  return parseXmlDocument(source)
}

/**
 * Parse an XML file from disk into a minimal element tree.
 * @param filename - path to the XML file.
 * @returns the document root element.
 */
export function parseXmlFile(filename: string): XmlElement {
  return parseXmlDocument(readFileSync(filename, 'utf8'))
}

/** Event yielded while walking an XML tree like ElementTree.iterparse. */
type XmlParseEvent = 'start' | 'end'

/** Walk a parsed tree emitting start and end events in document order. */
function* iterParseEvents(element: XmlElement): Generator<[XmlParseEvent, XmlElement]> {
  yield ['start', element]
  for (const child of element.children) yield* iterParseEvents(child)
  yield ['end', element]
}

/** Convert a numeric attribute to an integer, falling back when absent or malformed. */
function toInt(value: string | undefined, fallback = 0): number {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  if (trimmed.length === 0) return fallback
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
}

/** Python truthiness for XML attribute presence: any non-empty value is true. */
function hasTruthyAttr(element: XmlElement, name: string): boolean {
  const value = element.get(name)
  return value !== undefined && value.length > 0
}

/** Normalize case and separators like Python's os.path.normcase. */
function normcase(value: string): string {
  if (process.platform === 'win32') return value.replace(/\//g, '\\').toLowerCase()
  return value
}

/** Translate one shell wildcard pattern into a JavaScript regular expression body. */
function fnmatchTranslate(pattern: string): string {
  let result = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i)
    if (ch === '*') {
      result += '.*'
      continue
    }
    if (ch === '?') {
      result += '.'
      continue
    }
    if (ch === '[') {
      let j = i + 1
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j += 1
      if (j < pattern.length && pattern[j] === ']') j += 1
      while (j < pattern.length && pattern[j] !== ']') j += 1
      if (j >= pattern.length) {
        result += '\\['
        continue
      }
      let stuff = pattern.slice(i + 1, j)
      if (stuff.startsWith('!')) stuff = `^${stuff.slice(1)}`
      else if (stuff.startsWith('^')) stuff = `\\${stuff}`
      result += `[${stuff.replace(/\\/g, '\\\\')}]`
      i = j
      continue
    }
    result += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return result
}

/**
 * Match a string against a wildcard pattern using Python fnmatch semantics.
 * @param name - candidate string.
 * @param pattern - pattern with `*`, `?`, and character classes.
 * @returns true when the string matches.
 */
export function fnmatch(name: string, pattern: string): boolean {
  const translated = fnmatchTranslate(normcase(pattern))
  return new RegExp(`^${translated}$`, 's').test(normcase(name))
}

/** Source position fields shared by locations, tokens, and reported diagnostics. */
export interface LocationLike {
  /** Source file name, or null when unknown. */
  file: string | null
  /** 1-based line number. */
  linenr: number
  /** 1-based column number. */
  column: number
}

/** Plain attribute record accepted when loading a location. */
interface PlainLocationInput {
  file?: string | null
  line?: number | string | null
  linenr?: number | string | null
  column?: number | string | null
}

/** Inputs accepted when loading a location. */
export type LocationInput = XmlElement | PlainLocationInput

/** Whether a location input is a plain attribute record without a `get` method. */
function isPlainLocationInput(input: LocationInput): input is PlainLocationInput {
  return !('get' in input)
}

/** Read one location field from an XML element or a plain attribute record. */
function readLocationAttr(input: LocationInput, name: string): string | undefined {
  if (!isPlainLocationInput(input)) return input.get(name)
  if (name === 'file') return input.file === null || input.file === undefined ? undefined : input.file
  if (name === 'line') return input.line === null || input.line === undefined ? undefined : String(input.line)
  if (name === 'linenr') return input.linenr === null || input.linenr === undefined ? undefined : String(input.linenr)
  if (name === 'column') return input.column === null || input.column === undefined ? undefined : String(input.column)
  return undefined
}

/**
 * Populate a location object from an XML element or plain attribute record.
 * @param location - destination location object.
 * @param element - source element or record.
 */
export function _load_location(location: LocationLike, element: LocationInput): void {
  location.file = readLocationAttr(element, 'file') ?? null
  let line = readLocationAttr(element, 'line')
  if (line === undefined) line = readLocationAttr(element, 'linenr')
  if (line === undefined) line = '0'
  location.linenr = toInt(line, 0)
  location.column = toInt(readLocationAttr(element, 'column') ?? '0', 0)
}

/** Utility location class. */
export class Location implements LocationLike {
  /** Source file name, or null when unknown. */
  file: string | null = null
  /** 1-based line number. */
  linenr = 0
  /** 1-based column number. */
  column = 0

  /**
   * Create a location from an XML element or plain record.
   * @param element - source element or record.
   */
  constructor(element: LocationInput) {
    _load_location(this, element)
  }
}

/** Preprocessor directive information. */
export class Directive implements LocationLike {
  /** Directive text with comments removed. */
  str: string
  /** Source file name, or null when unknown. */
  file: string | null = null
  /** 1-based line number. */
  linenr = 0
  /** 1-based column number. */
  column = 0

  /**
   * Create a directive from its XML element.
   * @param element - directive element.
   */
  constructor(element: XmlElement) {
    this.str = element.get('str') ?? ''
    _load_location(this, element)
  }
}

/** Preprocessor macro usage record. */
export class MacroUsage implements LocationLike {
  /** Macro name. */
  name: string | null
  /** Definition file name. */
  file: string | null = null
  /** Definition line number. */
  linenr = 0
  /** Definition column number. */
  column = 0
  /** File where the macro is used. */
  usefile: string | null
  /** Line where the macro is used. */
  useline: string | null
  /** Legacy unused line field retained for Python attribute parity. */
  uselinenr: string | null = null
  /** Column where the macro is used. */
  usecolumn: string | null
  /** Whether the macro has a known value. */
  isKnownValue: boolean

  /**
   * Create a macro usage record.
   * @param element - macro element.
   */
  constructor(element: XmlElement) {
    this.name = element.get('name') ?? null
    _load_location(this, element)
    this.usefile = element.get('usefile') ?? null
    this.useline = element.get('useline') ?? null
    this.usecolumn = element.get('usecolumn') ?? null
    this.isKnownValue = element.get('is-known-value', 'false') === 'true'
  }
}

/** Preprocessor `#if`/`#elif` condition record. */
export class PreprocessorIfCondition implements LocationLike {
  /** Source file name, or null when unknown. */
  file: string | null = null
  /** 1-based line number. */
  linenr = 0
  /** 1-based column number. */
  column = 0
  /** Condition expression. */
  E: string | null
  /** Evaluated result. */
  result: number

  /**
   * Create a preprocessor condition record.
   * @param element - if-cond element.
   */
  constructor(element: XmlElement) {
    _load_location(this, element)
    this.E = element.get('E') ?? null
    this.result = toInt(element.get('result'), 0)
  }
}

/** Promoted type information for one token. */
export class ValueType {
  /** Canonical type name. */
  type: string | null
  /** Signedness (`signed` or `unsigned`). */
  sign: string | null
  /** Bit count for bit-fields, otherwise null. */
  bits: number | null
  /** Constness encoding. */
  constness = 0
  /** Pointer depth. */
  pointer = 0
  /** Reference kind, if any. */
  reference: string | null
  /** Type scope id. */
  typeScopeId: string | null
  /** Resolved type scope. */
  typeScope: Scope | null = null
  /** Original type name. */
  originalTypeName: string | null

  /**
   * Create value type information from a token element.
   * @param element - token element carrying valueType attributes.
   */
  constructor(element: XmlElement) {
    this.type = element.get('valueType-type') ?? null
    this.sign = element.get('valueType-sign') ?? null
    const bits = element.get('valueType-bits')
    this.bits = bits !== undefined && bits.length > 0 ? toInt(bits, 0) : null
    this.pointer = toInt(element.get('valueType-pointer'), 0)
    this.constness = toInt(element.get('valueType-constness'), 0)
    this.reference = element.get('valueType-reference') ?? null
    this.typeScopeId = element.get('valueType-typeScope') ?? null
    this.originalTypeName = element.get('valueType-originalTypeName') ?? null
  }

  /**
   * Resolve the type scope from the configuration id map.
   * @param IdMap - configuration id map.
   */
  setId(IdMap: IdMap): void {
    this.typeScope = lookupScope(IdMap, this.typeScopeId)
  }

  /**
   * Whether this is an integral type.
   * @returns true for bool, char, short, int, long, and long long.
   */
  isIntegral(): boolean {
    return this.type !== null && ['bool', 'char', 'short', 'int', 'long', 'long long'].includes(this.type)
  }

  /**
   * Whether this is a floating-point type.
   * @returns true for float, double, and long double.
   */
  isFloat(): boolean {
    return this.type !== null && ['float', 'double', 'long double'].includes(this.type)
  }

  /**
   * Whether this type refers to an enum scope.
   * @returns true when the resolved scope is an enum.
   */
  isEnum(): boolean {
    return this.typeScope !== null && this.typeScope.type === 'Enum'
  }
}

/** Value stored in a configuration id map. */
export type IdMapValue = Token | Scope | Container | Function | Variable | Value[] | null

/** Map from cppcheck XML id strings to linked configuration objects. */
export type IdMap = Map<string | null, IdMapValue>

/** Resolve a token id from the id map. */
function lookupToken(map: IdMap, id: string | null): Token | null {
  const value = map.get(id)
  return value instanceof Token ? value : null
}

/** Resolve a scope id from the id map. */
function lookupScope(map: IdMap, id: string | null): Scope | null {
  const value = map.get(id)
  return value instanceof Scope ? value : null
}

/** Resolve a function id from the id map. */
function lookupFunction(map: IdMap, id: string | null): Function | null {
  const value = map.get(id)
  return value instanceof Function ? value : null
}

/** Resolve a variable id from the id map. */
function lookupVariable(map: IdMap, id: string | null): Variable | null {
  const value = map.get(id)
  return value instanceof Variable ? value : null
}

/** Resolve a value list id from the id map. */
function lookupValues(map: IdMap, id: string | null): Value[] | null {
  const value = map.get(id)
  return Array.isArray(value) ? value : null
}

/** Token in the Cppcheck token list. */
export class Token implements LocationLike {
  /** Token id. */
  Id: string | null
  /** Token string. */
  str = ''
  /** Next token in the token list. */
  next: Token | null = null
  /** Previous token in the token list. */
  previous: Token | null = null
  /** Linked token id. */
  linkId: string | null = null
  /** Linked token. */
  link: Token | null = null
  /** Scope id. */
  scopeId: string | null
  /** Owning scope. */
  scope: Scope | null = null
  /** Whether this token is a name. */
  isName = false
  /** Whether this token is a number. */
  isNumber = false
  /** Whether this token is an integer literal. */
  isInt = false
  /** Whether this token is a float literal. */
  isFloat = false
  /** Whether this token is a string literal. */
  isString = false
  /** String literal length. */
  strlen: number | null = null
  /** Whether this token is a character literal. */
  isChar = false
  /** Whether this token is a boolean literal. */
  isBoolean = false
  /** Whether this token is an operator. */
  isOp = false
  /** Whether this token is an arithmetic operator. */
  isArithmeticalOp = false
  /** Whether this token is an assignment operator. */
  isAssignmentOp = false
  /** Whether this token is a comparison operator. */
  isComparisonOp = false
  /** Whether this token is a logical operator. */
  isLogicalOp = false
  /** Whether this token is a cast. */
  isCast = false
  /** Whether this token is an unsigned type. */
  isUnsigned = false
  /** Whether this token is a signed type. */
  isSigned = false
  /** Extern language annotation. */
  externLang: string | null = null
  /** Macro name this token was expanded from. */
  macroName: string | null = null
  /** Whether this token is an expanded macro. */
  isExpandedMacro = false
  /** Whether a void parameter was removed. */
  isRemovedVoidParameter = false
  /** Whether a comma was split into a semicolon. */
  isSplittedVarDeclComma = false
  /** Whether an equals sign was split into a semicolon. */
  isSplittedVarDeclEq = false
  /** Whether this token is an implicit int. */
  isImplicitInt = false
  /** Whether this token is complex. */
  isComplex = false
  /** Whether this token is restrict-qualified. */
  isRestrict = false
  /** Whether this token is attribute-exported. */
  isAttributeExport = false
  /** Whether this token is anonymous. */
  isAnonymous = false
  /** Expression id. */
  exprId: number | null = null
  /** Variable id. */
  varId: number | null = null
  /** Variable reference id. */
  variableId: string | null = null
  /** Variable information. */
  variable: Variable | null = null
  /** Function id. */
  functionId: string | null = null
  /** Function information. */
  function: Function | null = null
  /** Value list id. */
  valuesId: string | null = null
  /** Possible or known values. */
  values: Value[] | null = null
  /** Impossible values. */
  impossible_values: Value[] | null = null
  /** Value type information. */
  valueType: ValueType | null = null
  /** Type scope id. */
  typeScopeId: string | null = null
  /** Type scope. */
  typeScope: Scope | null = null
  /** Token type. */
  type: string | null
  /** AST parent id. */
  astParentId: string | null = null
  /** AST parent. */
  astParent: Token | null = null
  /** First AST operand id. */
  astOperand1Id: string | null = null
  /** First AST operand. */
  astOperand1: Token | null = null
  /** Second AST operand id. */
  astOperand2Id: string | null = null
  /** Second AST operand. */
  astOperand2: Token | null = null
  /** Original token name. */
  originalName: string | null = null
  /** Source file name. */
  file: string | null = null
  /** 1-based line number. */
  linenr = 0
  /** 1-based column number. */
  column = 0

  /**
   * Create a token from its XML element.
   * @param element - token element.
   */
  constructor(element: XmlElement) {
    this.Id = element.get('id') ?? null
    this.str = element.get('str') ?? ''
    this.scopeId = element.get('scope') ?? null
    this.type = element.get('type') ?? null
    if (this.type === 'name') {
      this.isName = true
      if (hasTruthyAttr(element, 'isUnsigned')) this.isUnsigned = true
      if (hasTruthyAttr(element, 'isSigned')) this.isSigned = true
    } else if (this.type === 'number') {
      this.isNumber = true
      if (hasTruthyAttr(element, 'isInt')) this.isInt = true
      else if (hasTruthyAttr(element, 'isFloat')) this.isFloat = true
    } else if (this.type === 'string') {
      this.isString = true
      this.strlen = toInt(element.get('strlen'), 0)
    } else if (this.type === 'char') {
      this.isChar = true
    } else if (this.type === 'boolean') {
      this.isBoolean = true
    } else if (this.type === 'op') {
      this.isOp = true
      if (hasTruthyAttr(element, 'isArithmeticalOp')) this.isArithmeticalOp = true
      else if (hasTruthyAttr(element, 'isAssignmentOp')) this.isAssignmentOp = true
      else if (hasTruthyAttr(element, 'isComparisonOp')) this.isComparisonOp = true
      else if (hasTruthyAttr(element, 'isLogicalOp')) this.isLogicalOp = true
    }
    if (hasTruthyAttr(element, 'isCast')) this.isCast = true
    this.externLang = element.get('externLang') ?? null
    this.macroName = element.get('macroName') ?? null
    if (this.macroName !== null && this.macroName.length > 0) this.isExpandedMacro = true
    if (hasTruthyAttr(element, 'isExpandedMacro')) this.isExpandedMacro = true
    if (hasTruthyAttr(element, 'isRemovedVoidParameter')) this.isRemovedVoidParameter = true
    if (hasTruthyAttr(element, 'isSplittedVarDeclComma')) this.isSplittedVarDeclComma = true
    if (hasTruthyAttr(element, 'isSplittedVarDeclEq')) this.isSplittedVarDeclEq = true
    if (hasTruthyAttr(element, 'isImplicitInt')) this.isImplicitInt = true
    if (hasTruthyAttr(element, 'isComplex')) this.isComplex = true
    if (hasTruthyAttr(element, 'isRestrict')) this.isRestrict = true
    if (hasTruthyAttr(element, 'isAttributeExport')) this.isAttributeExport = true
    if (hasTruthyAttr(element, 'isAnonymous')) this.isAnonymous = true
    this.linkId = element.get('link') ?? null
    if (hasTruthyAttr(element, 'varId')) this.varId = toInt(element.get('varId'), 0)
    if (hasTruthyAttr(element, 'exprId')) this.exprId = toInt(element.get('exprId'), 0)
    this.variableId = element.get('variable') ?? null
    this.functionId = element.get('function') ?? null
    this.valuesId = element.get('values') ?? null
    this.typeScopeId = element.get('type-scope') ?? null
    this.astParentId = element.get('astParent') ?? null
    this.astOperand1Id = element.get('astOperand1') ?? null
    this.astOperand2Id = element.get('astOperand2') ?? null
    this.originalName = element.get('originalName') ?? null
    this.valueType = element.get('valueType-type') ? new ValueType(element) : null
    _load_location(this, element)
  }

  /**
   * Resolve links to scopes, tokens, variables, functions, values, and AST nodes.
   * @param IdMap - configuration id map.
   */
  setId(IdMap: IdMap): void {
    this.scope = lookupScope(IdMap, this.scopeId)
    this.link = lookupToken(IdMap, this.linkId)
    this.variable = lookupVariable(IdMap, this.variableId)
    this.function = lookupFunction(IdMap, this.functionId)
    this.values = []
    this.impossible_values = []
    const values = lookupValues(IdMap, this.valuesId)
    if (values !== null) {
      for (const value of values) {
        if (value.isImpossible()) (this.impossible_values ??= []).push(value)
        else (this.values ??= []).push(value)
        value.setId(IdMap)
      }
    }
    this.typeScope = lookupScope(IdMap, this.typeScopeId)
    this.astParent = lookupToken(IdMap, this.astParentId)
    this.astOperand1 = lookupToken(IdMap, this.astOperand1Id)
    this.astOperand2 = lookupToken(IdMap, this.astOperand2Id)
    if (this.valueType !== null) this.valueType.setId(IdMap)
  }

  /**
   * Get the value with the requested integer value.
   * @param v - integer value to find.
   * @returns the matching value, or null.
   */
  getValue(v: number): Value | null {
    if (this.values === null) return null
    for (const value of this.values) {
      if (value.intvalue === v) return value
    }
    return null
  }

  /**
   * Return the first known integer value.
   * @returns the known integer value, or null.
   */
  getKnownIntValue(): number | null {
    if (this.values === null) return null
    for (const value of this.values) {
      if (value.valueKind === 'known') return value.intvalue
    }
    return null
  }

  /**
   * Whether this token is a unary operator with the given text.
   * @param op - operator text.
   * @returns true when the token has one operand, no second operand, and matches the text.
   */
  isUnaryOp(op: string): boolean {
    return this.astOperand1 !== null && this.astOperand2 === null && this.str === op
  }

  /**
   * Whether this token has two AST operands.
   * @returns true when both AST operands exist.
   */
  isBinaryOp(): boolean {
    return this.astOperand1 !== null && this.astOperand2 !== null
  }

  /**
   * Iterate from this token forward.
   * @param end - optional exclusive end token.
   * @returns tokens in forward order.
   */
  *forward(end: Token | null = null): Generator<Token> {
    if (end === this) return
    yield this
    let token = this.next
    while (token !== null && token !== end) {
      yield token
      token = token.next
    }
  }

  /**
   * Iterate from this token backward.
   * @param start - optional exclusive start token.
   * @returns tokens in backward order.
   */
  *backward(start: Token | null = null): Generator<Token> {
    if (start === this) return
    yield this
    let token = this.previous
    while (token !== null && token !== start) {
      yield token
      token = token.previous
    }
  }

  /**
   * Iterate over AST parents, excluding this token.
   * @returns ancestor tokens from nearest to farthest.
   */
  *astParents(): Generator<Token> {
    let parent = this.astParent
    while (parent !== null) {
      yield parent
      parent = parent.astParent
    }
  }

  /**
   * Return the highest AST ancestor.
   * @returns the top AST parent, or null when there is none.
   */
  astTop(): Token | null {
    let top: Token | null = null
    for (const parent of this.astParents()) top = parent
    return top
  }

  /**
   * Return the token at a relative offset in the token list.
   * @param n - offset; positive moves forward, negative moves backward.
   * @returns the token, or null when out of range.
   */
  tokAt(n: number): Token | null {
    if (n < 0) {
      const target = -n
      let i = 0
      for (const token of this.backward()) {
        if (i === target) return token
        i += 1
      }
      return null
    }
    let i = 0
    for (const token of this.forward()) {
      if (i === n) return token
      i += 1
    }
    return null
  }

  /**
   * Return the link of the token at a relative offset.
   * @param n - offset passed to {@link tokAt}.
   * @returns the linked token, or null.
   */
  linkAt(n: number): Token | null {
    const token = this.tokAt(n)
    return token !== null ? token.link : null
  }
}

/** Lexical scope information. */
export class Scope {
  /** Scope id. */
  Id: string | null
  /** Scope body start token id. */
  bodyStartId: string | null
  /** Scope body start token. */
  bodyStart: Token | null = null
  /** Scope body end token id. */
  bodyEndId: string | null
  /** Scope body end token. */
  bodyEnd: Token | null = null
  /** Scope class or function name. */
  className: string | null
  /** Function id for function scopes. */
  functionId: string | null
  /** Function for function scopes. */
  function: Function | null = null
  /** Functions declared in this scope. */
  functions: Function[] = []
  /** Enclosing scope id. */
  nestedInId: string | null
  /** Enclosing scope. */
  nestedIn: Scope | null = null
  /** Nested scopes. */
  nestedList: Scope[] = []
  /** Scope type. */
  type: string | null
  /** Defined type name. */
  definedType: string | null
  /** Whether the scope executes code. */
  isExecutable: boolean
  /** Variable ids declared in this scope. */
  varlistId: Array<string | null> = []
  /** Variables declared in this scope. */
  varlist: Variable[] = []

  /**
   * Create a scope from its XML element.
   * @param element - scope element.
   */
  constructor(element: XmlElement) {
    this.Id = element.get('id') ?? null
    this.className = element.get('className') ?? null
    this.functionId = element.get('function') ?? null
    this.bodyStartId = element.get('bodyStart') ?? null
    this.bodyEndId = element.get('bodyEnd') ?? null
    this.nestedInId = element.get('nestedIn') ?? null
    this.type = element.get('type') ?? null
    this.definedType = element.get('definedType') ?? null
    this.isExecutable = this.type !== null && ['Function', 'If', 'Else', 'For', 'While', 'Do',
      'Switch', 'Try', 'Catch', 'Unconditional', 'Lambda'].includes(this.type)
  }

  /**
   * Resolve body, nesting, function, and variable links.
   * @param IdMap - configuration id map.
   */
  setId(IdMap: IdMap): void {
    this.bodyStart = lookupToken(IdMap, this.bodyStartId)
    this.bodyEnd = lookupToken(IdMap, this.bodyEndId)
    this.nestedIn = lookupScope(IdMap, this.nestedInId)
    if (this.nestedIn !== null) this.nestedIn.nestedList.push(this)
    this.function = lookupFunction(IdMap, this.functionId)
    for (const id of this.varlistId) {
      const value = lookupVariable(IdMap, id)
      if (value !== null) this.varlist.push(value)
    }
  }
}

/** Function information. */
export class Function {
  /** Function id. */
  Id: string | null
  /** Argument variables keyed by argument number. */
  argument: Record<number, Variable> = {}
  /** Argument variable ids keyed by argument number. */
  argumentId: Record<number, string | null> = {}
  /** Token in the function implementation. */
  token: Token | null = null
  /** Implementation token id. */
  tokenId: string | null
  /** Token in the function definition. */
  tokenDef: Token | null = null
  /** Definition token id. */
  tokenDefId: string | null
  /** Function name. */
  name: string | null
  /** Function kind. */
  type: string | null
  /** Access specifier. */
  access: string | null
  /** Whether the function is implicitly virtual. */
  isImplicitlyVirtual: boolean
  /** Whether the function has a virtual specifier. */
  hasVirtualSpecifier: boolean
  /** Whether the inline keyword is present. */
  isInlineKeyword: boolean
  /** Whether the function is static. */
  isStatic: boolean
  /** Whether the function has a noreturn attribute. */
  isAttributeNoreturn: boolean
  /** Override flag. */
  overriddenFunction: boolean
  /** Enclosing scope. */
  nestedIn: Scope | null

  /**
   * Create function information from its XML element.
   * @param element - function element.
   * @param nestedIn - enclosing scope.
   */
  constructor(element: XmlElement, nestedIn: Scope | null) {
    this.Id = element.get('id') ?? null
    this.tokenId = element.get('token') ?? null
    this.tokenDefId = element.get('tokenDef') ?? null
    this.name = element.get('name') ?? null
    this.type = element.get('type') ?? null
    this.hasVirtualSpecifier = element.get('hasVirtualSpecifier', 'false') === 'true'
    this.isImplicitlyVirtual = element.get('isImplicitlyVirtual', 'false') === 'true'
    this.access = element.get('access') ?? null
    this.isInlineKeyword = element.get('isInlineKeyword', 'false') === 'true'
    this.isStatic = element.get('isStatic', 'false') === 'true'
    this.isAttributeNoreturn = element.get('isAttributeNoreturn', 'false') === 'true'
    this.overriddenFunction = element.get('overriddenFunction', 'false') === 'true'
    this.nestedIn = nestedIn
  }

  /**
   * Resolve argument, implementation, and definition tokens.
   * @param IdMap - configuration id map.
   */
  setId(IdMap: IdMap): void {
    for (const [argnr, argid] of Object.entries(this.argumentId)) {
      const variable = lookupVariable(IdMap, argid)
      if (variable !== null) this.argument[Number(argnr)] = variable
    }
    this.token = lookupToken(IdMap, this.tokenId)
    this.tokenDef = lookupToken(IdMap, this.tokenDefId)
  }
}

/** Variable information. */
export class Variable {
  /** Variable id. */
  Id: string | null
  /** Name token id. */
  nameTokenId: string | null
  /** Name token. */
  nameToken: Token | null = null
  /** Declaration type start token id. */
  typeStartTokenId: string | null
  /** Declaration type start token. */
  typeStartToken: Token | null = null
  /** Declaration type end token id. */
  typeEndTokenId: string | null
  /** Declaration type end token. */
  typeEndToken: Token | null = null
  /** Variable access category. */
  access: string | null
  /** Owning scope id. */
  scopeId: string | null
  /** Owning scope. */
  scope: Scope | null = null
  /** Whether this is a function argument. */
  isArgument: boolean
  /** Whether this is an array. */
  isArray: boolean
  /** Whether this is a class or struct. */
  isClass: boolean
  /** Whether this is const. */
  isConst: boolean
  /** Whether this is extern. */
  isExtern: boolean
  /** Whether this is global. */
  isGlobal: boolean
  /** Whether this is local. */
  isLocal: boolean
  /** Whether this is a pointer. */
  isPointer: boolean
  /** Whether this is a reference. */
  isReference: boolean
  /** Whether this is static. */
  isStatic: boolean
  /** Whether this is volatile. */
  isVolatile: boolean
  /** Constness encoding. */
  constness: number

  /**
   * Create variable information from its XML element.
   * @param element - var element.
   */
  constructor(element: XmlElement) {
    this.Id = element.get('id') ?? null
    this.nameTokenId = element.get('nameToken') ?? null
    this.typeStartTokenId = element.get('typeStartToken') ?? null
    this.typeEndTokenId = element.get('typeEndToken') ?? null
    this.access = element.get('access') ?? null
    this.isArgument = this.access === 'Argument'
    this.isGlobal = this.access === 'Global'
    this.isLocal = this.access === 'Local'
    this.scopeId = element.get('scope') ?? null
    this.constness = toInt(element.get('constness'), 0)
    this.isArray = element.get('isArray') === 'true'
    this.isClass = element.get('isClass') === 'true'
    this.isConst = element.get('isConst') === 'true'
    this.isExtern = element.get('isExtern') === 'true'
    this.isPointer = element.get('isPointer') === 'true'
    this.isReference = element.get('isReference') === 'true'
    this.isStatic = element.get('isStatic') === 'true'
    this.isVolatile = element.get('isVolatile') === 'true'
  }

  /**
   * Resolve name, type, and scope links.
   * @param IdMap - configuration id map.
   */
  setId(IdMap: IdMap): void {
    this.nameToken = lookupToken(IdMap, this.nameTokenId)
    this.typeStartToken = lookupToken(IdMap, this.typeStartTokenId)
    this.typeEndToken = lookupToken(IdMap, this.typeEndTokenId)
    this.scope = lookupScope(IdMap, this.scopeId)
  }
}

/** Container information. */
export class Container {
  /** Container id. */
  Id: string | null
  /** Whether the container supports array-like index operations. */
  arrayLikeIndexOp: boolean
  /** Whether the container behaves like std::string. */
  stdStringLike: boolean

  /**
   * Create container information from its XML element.
   * @param element - container element.
   */
  constructor(element: XmlElement) {
    this.Id = element.get('id') ?? null
    this.arrayLikeIndexOp = element.get('array-like-index-op') === 'true'
    this.stdStringLike = element.get('std-string-like') === 'true'
  }
}

/** Typedef usage information. */
export class TypedefInfo implements LocationLike {
  /** Typedef name. */
  name: string | null
  /** Whether the typedef is used. */
  used: boolean
  /** Source file name. */
  file: string | null = null
  /** 1-based line number. */
  linenr = 0
  /** 1-based column number. */
  column = 0

  /**
   * Create typedef information from its XML element.
   * @param element - info element.
   */
  constructor(element: XmlElement) {
    this.name = element.get('name') ?? null
    _load_location(this, element)
    this.used = element.get('used') === '1'
  }
}

/** One value-flow value. */
export class Value {
  /** Integer value. */
  intvalue: number | null
  /** Token value. */
  tokvalue: Token | null = null
  /** Floating-point value. */
  floatvalue: string | null
  /** Moved value marker. */
  movedvalue: string | null
  /** Uninitialized marker. */
  uninit: string | null
  /** Buffer size. */
  bufferSize: string | null
  /** Container size. */
  containerSize: string | null
  /** Iterator start. */
  iteratorStart: string | null
  /** Iterator end. */
  iteratorEnd: string | null
  /** Lifetime scope. */
  lifetimeScope: string | null
  /** Lifetime kind. */
  lifetimeKind: string | null
  /** Symbolic delta. */
  symbolicDelta: string | null
  /** Value bound. */
  bound: string | null
  /** Condition line number. */
  condition: number | null
  /** Value kind: known, possible, impossible, or inconclusive. */
  valueKind: string | null
  /** Value path marker. */
  path: string | null
  /** Token value id. */
  _tokvalueId: string | null
  /** Lifetime id. */
  _lifetimeId: string | null
  /** Symbolic value id. */
  _symbolicId: string | null
  /** Resolved lifetime token. */
  lifetime: Token | null = null
  /** Resolved symbolic token. */
  symbolic: Token | null = null

  /**
   * Create a value from its XML element.
   * @param element - value element.
   */
  constructor(element: XmlElement) {
    const intvalue = element.get('intvalue')
    this.intvalue = intvalue !== undefined && intvalue.length > 0 ? toInt(intvalue, 0) : null
    this._tokvalueId = element.get('tokvalue') ?? null
    this.floatvalue = element.get('floatvalue') ?? null
    this.movedvalue = element.get('movedvalue') ?? null
    this.uninit = element.get('uninit') ?? null
    this.bufferSize = element.get('buffer-size') ?? null
    this.containerSize = element.get('container-size') ?? null
    this.iteratorStart = element.get('iterator-start') ?? null
    this.iteratorEnd = element.get('iterator-end') ?? null
    this._lifetimeId = element.get('lifetime') ?? null
    this.lifetimeScope = element.get('lifetime-scope') ?? null
    this.lifetimeKind = element.get('lifetime-kind') ?? null
    this._symbolicId = element.get('symbolic') ?? null
    this.symbolicDelta = element.get('symbolic-delta') ?? null
    this.bound = element.get('bound') ?? null
    const condition = element.get('condition-line')
    this.condition = condition !== undefined && condition.length > 0 ? toInt(condition, 0) : null
    if (hasTruthyAttr(element, 'known')) this.valueKind = 'known'
    else if (hasTruthyAttr(element, 'possible')) this.valueKind = 'possible'
    else if (hasTruthyAttr(element, 'impossible')) this.valueKind = 'impossible'
    else if (hasTruthyAttr(element, 'inconclusive')) this.valueKind = 'inconclusive'
    else this.valueKind = null
    this.path = element.get('path') ?? null
  }

  /**
   * Resolve token, lifetime, and symbolic links.
   * @param IdMap - configuration id map.
   */
  setId(IdMap: IdMap): void {
    this.tokvalue = lookupToken(IdMap, this._tokvalueId)
    this.lifetime = lookupToken(IdMap, this._lifetimeId)
    this.symbolic = lookupToken(IdMap, this._symbolicId)
  }

  /**
   * Whether this value is known.
   * @returns true for valueKind `known`.
   */
  isKnown(): boolean {
    return this.valueKind === 'known'
  }

  /**
   * Whether this value is possible.
   * @returns true for valueKind `possible`.
   */
  isPossible(): boolean {
    return this.valueKind === 'possible'
  }

  /**
   * Whether this value is impossible.
   * @returns true for valueKind `impossible`.
   */
  isImpossible(): boolean {
    return this.valueKind === 'impossible'
  }

  /**
   * Whether this value is inconclusive.
   * @returns true for valueKind `inconclusive`.
   */
  isInconclusive(): boolean {
    return this.valueKind === 'inconclusive'
  }
}

/** Value-flow group. */
export class ValueFlow {
  /** Value-flow id. */
  Id: string | null
  /** Values in this group. */
  values: Value[] = []

  /**
   * Create a value-flow group from its XML element.
   * @param element - values element.
   */
  constructor(element: XmlElement) {
    this.Id = element.get('id') ?? null
  }
}

/** One suppression entry. */
export class Suppression {
  /** Suppressed error id pattern. */
  errorId: string | null
  /** Suppressed file name pattern. */
  fileName: string | null
  /** Suppressed line number. */
  lineNumber: string | null
  /** Suppressed symbol name pattern. */
  symbolName: string | null
  /** Block suppression start line. */
  lineBegin: string | null
  /** Block suppression end line. */
  lineEnd: string | null
  /** Suppression type. */
  suppressionType: string | null

  /**
   * Create a suppression from its XML element.
   * @param element - suppression element.
   */
  constructor(element: XmlElement) {
    this.errorId = element.get('errorId') ?? null
    this.fileName = element.get('fileName') ?? null
    this.lineNumber = element.get('lineNumber') ?? null
    this.symbolName = element.get('symbolName') ?? null
    this.lineBegin = element.get('lineBegin') ?? null
    this.lineEnd = element.get('lineEnd') ?? null
    this.suppressionType = element.get('type') ?? null
  }

  /**
   * Whether this suppression matches a reported diagnostic.
   * @param file - source file name.
   * @param line - line number.
   * @param message - diagnostic message.
   * @param errorId - addon-prefixed error id.
   * @returns true when the diagnostic is suppressed.
   */
  isMatch(file: string | null, line: number | string, message: string, errorId: string): boolean {
    const fileMatches = this.fileName === null || (file !== null && fnmatch(file, this.fileName))
    if (!fileMatches) return false
    const symbolMatches = this.symbolName === null || fnmatch(message, `*${this.symbolName}*`)
    const idMatches = this.errorId !== null && fnmatch(errorId, this.errorId)
    const lineNum = typeof line === 'number' ? line : toInt(line, 0)
    if (this.suppressionType === null) {
      if (this.lineNumber !== null && lineNum === toInt(this.lineNumber, 0) && symbolMatches && idMatches) return true
      return symbolMatches && idMatches
    }
    if (this.suppressionType === 'file') return symbolMatches && idMatches
    if (this.suppressionType === 'block') {
      return this.lineBegin !== null && lineNum > toInt(this.lineBegin, 0)
        && this.lineEnd !== null && lineNum < toInt(this.lineEnd, 0)
        && symbolMatches && idMatches
    }
    return false
  }
}

/** Standard versions used for the run. */
export class Standards {
  /** C standard version. */
  c = ''
  /** C++ standard version. */
  cpp = ''
  /** Whether POSIX mode was used. */
  posix = false

  /**
   * Read the C standard version.
   * @param node - c element.
   */
  set_c(node: XmlElement): void {
    this.c = node.get('version') ?? ''
  }

  /**
   * Read the C++ standard version.
   * @param node - cpp element.
   */
  set_cpp(node: XmlElement): void {
    this.cpp = node.get('version') ?? ''
  }

  /**
   * Read the POSIX flag.
   * @param node - posix element.
   */
  set_posix(node: XmlElement): void {
    this.posix = node.get('posix') !== undefined
  }
}

/** Clang warning attached to one configuration. */
export interface ClangWarning {
  /** Source file name. */
  file: string | null
  /** Line number. */
  line: number
  /** Column number. */
  column: number
  /** Warning message. */
  message: string | null
}

/** One preprocessor/configuration section of a dump file. */
export class Configuration {
  /** Configuration name. */
  name: string | null
  /** Directives. */
  directives: Directive[] = []
  /** Macro usage records. */
  macro_usage: MacroUsage[] = []
  /** Preprocessor conditions. */
  preprocessor_if_conditions: PreprocessorIfCondition[] = []
  /** Tokens. */
  tokenlist: Token[] = []
  /** Scopes. */
  scopes: Scope[] = []
  /** Containers. */
  containers: Container[] = []
  /** Functions. */
  functions: Function[] = []
  /** Variables. */
  variables: Variable[] = []
  /** Typedef information. */
  typedefInfo: TypedefInfo[] = []
  /** Value-flow groups. */
  valueflow: ValueFlow[] = []
  /** Standard versions. */
  standards: Standards = new Standards()
  /** Clang warnings. */
  clang_warnings: ClangWarning[] = []

  /**
   * Create a configuration.
   * @param name - configuration name from the dump.
   */
  constructor(name: string | null) {
    this.name = name
  }

  /** Link each token to its previous and next token. */
  set_tokens_links(): void {
    let prev: Token | null = null
    for (const token of this.tokenlist) {
      token.previous = prev
      if (prev !== null) prev.next = token
      prev = token
    }
  }

  /**
   * Build the id map and resolve every object link.
   * @param arguments_ - function argument variables.
   */
  set_id_map(arguments_: Variable[]): void {
    const IdMap: IdMap = new Map<string | null, IdMapValue>([
      [null, null],
      ['0', null],
      ['00000000', null],
      ['0000000000000000', null],
      ['0x0', null],
    ])
    for (const token of this.tokenlist) IdMap.set(token.Id, token)
    for (const scope of this.scopes) IdMap.set(scope.Id, scope)
    for (const container of this.containers) IdMap.set(container.Id, container)
    for (const func of this.functions) IdMap.set(func.Id, func)
    for (const variable of this.variables) IdMap.set(variable.Id, variable)
    for (const variable of arguments_) IdMap.set(variable.Id, variable)
    for (const values of this.valueflow) IdMap.set(values.Id, values.values)
    for (const token of this.tokenlist) token.setId(IdMap)
    for (const scope of this.scopes) scope.setId(IdMap)
    for (const func of this.functions) func.setId(IdMap)
    for (const variable of this.variables) variable.setId(IdMap)
    for (const variable of arguments_) variable.setId(IdMap)
  }

  /**
   * Link tokens and resolve object relationships.
   * @param functions_arguments - function argument variables.
   */
  setIdMap(functions_arguments: Variable[]): void {
    this.set_tokens_links()
    this.set_id_map(functions_arguments)
  }
}

/** Platform type sizes. */
export class Platform {
  /** Platform name. */
  name: string | null
  /** CHAR_BIT value. */
  char_bit: number
  /** SHORT_BIT value. */
  short_bit: number
  /** INT_BIT value. */
  int_bit: number
  /** LONG_BIT value. */
  long_bit: number
  /** LONG_LONG_BIT value. */
  long_long_bit: number
  /** POINTER_BIT value. */
  pointer_bit: number

  /**
   * Create platform information from its XML element.
   * @param platformnode - platform element.
   */
  constructor(platformnode: XmlElement) {
    this.name = platformnode.get('name') ?? null
    this.char_bit = toInt(platformnode.get('char_bit'), 0)
    this.short_bit = toInt(platformnode.get('short_bit'), 0)
    this.int_bit = toInt(platformnode.get('int_bit'), 0)
    this.long_bit = toInt(platformnode.get('long_bit'), 0)
    this.long_long_bit = toInt(platformnode.get('long_long_bit'), 0)
    this.pointer_bit = toInt(platformnode.get('pointer_bit'), 0)
  }
}

/** Parsed Cppcheck dump file. */
export class CppcheckData {
  /** Language of the dump. */
  language: string | null = null
  /** Path to the dump file. */
  filename: string
  /** Raw tokens from the rawtokens section. */
  rawTokens: Token[] = []
  /** Platform information. */
  platform: Platform | null = null
  /** Suppressions declared by the dump. */
  suppressions: Suppression[] = []
  /** Source files referenced by raw tokens. */
  files: string[] = []

  /**
   * Parse the general configuration sections of a dump file.
   * @param filename - path to the dump file.
   */
  constructor(filename: string) {
    this.filename = filename
    let platformDone = false
    let rawtokensDone = false
    let suppressionsDone = false
    const root = parseXmlFile(filename)
    for (const [event, node] of iterParseEvents(root)) {
      if (platformDone && rawtokensDone && suppressionsDone) break
      if (node.tag === 'dumps') this.language = node.get('language') ?? null
      if (node.tag === 'platform' && event === 'start') {
        this.platform = new Platform(node)
        platformDone = true
      } else if (node.tag === 'rawtokens' && event === 'end') {
        for (const rawtokensNode of node.children) {
          if (rawtokensNode.tag === 'file') {
            this.files.push(rawtokensNode.get('name') ?? '')
          } else if (rawtokensNode.tag === 'tok') {
            const tok = new Token(rawtokensNode)
            const fileIndex = toInt(rawtokensNode.get('fileIndex'), 0)
            tok.file = this.files[fileIndex] ?? null
            this.rawTokens.push(tok)
          }
        }
        rawtokensDone = true
      } else if (node.tag === 'suppressions' && event === 'end') {
        for (const suppressionsNode of node.children) {
          this.suppressions.push(new Suppression(suppressionsNode))
        }
        suppressionsDone = true
      }
    }
    current_dumpfile_suppressions = this.suppressions
    for (let i = 0; i + 1 < this.rawTokens.length; i += 1) {
      const current = this.rawTokens[i]
      const next = this.rawTokens[i + 1]
      if (current === undefined || next === undefined) continue
      next.previous = current
      current.next = next
    }
  }

  /** All available configurations in document order. */
  get configurations(): Configuration[] {
    return [...this.iterconfigurations()]
  }

  /**
   * Iterate configurations in document order.
   * @returns parsed configuration objects.
   */
  *iterconfigurations(): Generator<Configuration> {
    let cfg: Configuration | null = null
    let cfgArguments: Variable[] = []
    let cfgFunction: Function | null = null
    let cfgValueflow: ValueFlow | null = null
    let iterScopeVarlist = false
    let iterTypedefInfo = false
    let iterDirective = false
    const root = parseXmlFile(this.filename)
    for (const [event, node] of iterParseEvents(root)) {
      if (node.tag === 'dump') {
        if (event === 'start') {
          cfg = new Configuration(node.get('cfg') ?? null)
          continue
        }
        if (cfg !== null) {
          cfg.setIdMap(cfgArguments)
          yield cfg
          cfg = null
          cfgArguments = []
        }
        continue
      }
      if (cfg === null) continue
      if (node.tag === 'clang-warning' && event === 'start') {
        cfg.clang_warnings.push({
          file: node.get('file') ?? null,
          line: toInt(node.get('line'), 0),
          column: toInt(node.get('column'), 0),
          message: node.get('message') ?? null,
        })
      } else if (node.tag === 'standards' && event === 'start') {
        continue
      } else if (node.tag === 'c' && event === 'start') {
        cfg.standards.set_c(node)
      } else if (node.tag === 'cpp' && event === 'start') {
        cfg.standards.set_cpp(node)
      } else if (node.tag === 'posix' && event === 'start') {
        cfg.standards.set_posix(node)
      } else if (node.tag === 'directive') {
        if (event === 'start') {
          cfg.directives.push(new Directive(node))
          iterDirective = true
        } else {
          iterDirective = false
        }
      } else if (node.tag === 'macro' && event === 'start') {
        cfg.macro_usage.push(new MacroUsage(node))
      } else if (node.tag === 'if-cond' && event === 'start') {
        cfg.preprocessor_if_conditions.push(new PreprocessorIfCondition(node))
      } else if (node.tag === 'tokenlist' && event === 'start') {
        continue
      } else if (node.tag === 'token' && event === 'start' && !iterDirective && !iterTypedefInfo) {
        cfg.tokenlist.push(new Token(node))
      } else if (node.tag === 'scopes' && event === 'start') {
        continue
      } else if (node.tag === 'scope' && event === 'start') {
        cfg.scopes.push(new Scope(node))
      } else if (node.tag === 'varlist') {
        if (event === 'start') iterScopeVarlist = true
        else iterScopeVarlist = false
      } else if (node.tag === 'functionList' && event === 'start') {
        continue
      } else if (node.tag === 'function') {
        if (event === 'start') {
          cfgFunction = new Function(node, cfg.scopes.at(-1) ?? null)
          continue
        }
        if (cfgFunction !== null) {
          cfg.functions.push(cfgFunction)
          cfgFunction = null
        }
      } else if (node.tag === 'arg' && event === 'start') {
        if (cfgFunction !== null) {
          const argNr = toInt(node.get('nr'), 0)
          cfgFunction.argumentId[argNr] = node.get('variable') ?? null
        }
      } else if (node.tag === 'var' && event === 'start') {
        if (iterScopeVarlist) {
          const scope = cfg.scopes.at(-1)
          if (scope !== undefined) scope.varlistId.push(node.get('id') ?? null)
        } else {
          const variable = new Variable(node)
          if (variable.nameTokenId !== null && variable.nameTokenId.length > 0) {
            cfg.variables.push(variable)
          } else {
            cfgArguments.push(variable)
          }
        }
      } else if (node.tag === 'containers' && event === 'start') {
        continue
      } else if (node.tag === 'container' && event === 'start') {
        cfg.containers.push(new Container(node))
      } else if (node.tag === 'typedef-info') {
        iterTypedefInfo = event === 'start'
      } else if (iterTypedefInfo && node.tag === 'info' && event === 'start') {
        cfg.typedefInfo.push(new TypedefInfo(node))
      } else if (node.tag === 'valueflow' && event === 'start') {
        continue
      } else if (node.tag === 'values') {
        if (event === 'start') {
          cfgValueflow = new ValueFlow(node)
          continue
        }
        if (cfgValueflow !== null) {
          cfg.valueflow.push(cfgValueflow)
          cfgValueflow = null
        }
      } else if (node.tag === 'value' && event === 'start') {
        if (cfgValueflow !== null) cfgValueflow.values.push(new Value(node))
      }
    }
  }
}

/**
 * Collect function-call arguments recursively from an AST operand.
 * @param tok - AST operand token.
 * @param arguments_ - destination argument list.
 */
export function getArgumentsRecursive(tok: Token | null, arguments_: Token[]): void {
  if (tok === null) return
  if (tok.str === ',') {
    getArgumentsRecursive(tok.astOperand1, arguments_)
    getArgumentsRecursive(tok.astOperand2, arguments_)
  } else {
    arguments_.push(tok)
  }
}

/**
 * Return the argument tokens of a function call.
 * @param ftok - function name token.
 * @returns argument tokens, or null when the token is not a call.
 */
export function getArguments(ftok: Token | null): Token[] | null {
  if (ftok === null || !ftok.isName || ftok.next === null || ftok.next.str !== '(') return null
  const args: Token[] = []
  getArgumentsRecursive(ftok.next.astOperand2, args)
  return args
}

/**
 * Parse a Cppcheck dump file.
 * @param filename - path to the dump file.
 * @returns parsed dump data.
 */
export function parsedump(filename: string): CppcheckData {
  return new CppcheckData(filename)
}

/**
 * Check whether an AST node has a floating-point type.
 * @param token - AST node.
 * @returns true for float or double expressions and literals.
 */
export function astIsFloat(token: Token | null): boolean {
  if (token === null) return false
  if (token.str === '.') return astIsFloat(token.astOperand2)
  if ('+-*/%'.includes(token.str)) return astIsFloat(token.astOperand1) || astIsFloat(token.astOperand2)
  if (token.variable === null) {
    const first = token.str[0]
    if (first !== undefined && /[0-9]/.test(first)) {
      for (const ch of token.str) {
        if (ch === 'f' || ch === '.' || ch === 'E') return true
      }
    }
    return false
  }
  let typeToken: Token | null = token.variable.typeStartToken
  const endToken = token.variable.typeEndToken
  while (typeToken !== null && typeToken !== endToken) {
    if (typeToken.str === 'float' || typeToken.str === 'double') return true
    typeToken = typeToken.next
  }
  return typeToken !== null && (typeToken.str === 'float' || typeToken.str === 'double')
}

/** Minimal formatter placeholder matching CppCheckFormatter's multiline help behavior. */
export class CppCheckFormatter {
  /**
   * Split help text into lines, honoring the `R|` raw-text prefix.
   * @param text - help text.
   * @param width - maximum line width.
   * @returns help lines.
   */
  _split_lines(text: string, width: number): string[] {
    if (text.startsWith('R|')) return text.slice(2).split(/\r?\n/)
    const words = text.split(/\s+/).filter(word => word.length > 0)
    const lines: string[] = []
    let current = ''
    for (const word of words) {
      if (current.length === 0) current = word
      else if (current.length + 1 + word.length <= width) current += ` ${word}`
      else {
        lines.push(current)
        current = word
      }
    }
    if (current.length > 0) lines.push(current)
    return lines
  }
}

/** Options accepted by the minimal argparse-compatible argument parser. */
interface ArgumentOptions {
  default?: string | number | boolean | string[] | null
  action?: string
  nargs?: string
  type?: string
  required?: boolean
  help?: string
  metavar?: string
}

/** One registered argument definition. */
interface ArgumentDefinition {
  flags: string[]
  dest: string
  nargs?: string
  defaultValue: string | number | boolean | string[] | null
  action?: string
  type?: string
  required: boolean
}

/** Parsed argument values exposed to cppcheck addon scripts. */
interface ParsedArguments {
  dumpfile: string[]
  file_list: string | null
  cli: boolean
  quiet: boolean
  template: string
  [key: string]: string | boolean | string[] | number | null | undefined
}

/** Minimal argparse-compatible parser for cppcheck addon scripts. */
class CppcheckArgumentParser {
  private readonly definitions: ArgumentDefinition[] = []

  /**
   * Register one option or positional argument.
   * @param flags - option flags or positional name.
   * @param options - argument options.
   */
  add_argument(...args: Array<string | string[] | ArgumentOptions>): void {
    const last = args.at(-1)
    const options: ArgumentOptions = typeof last === 'object' && !Array.isArray(last) ? last : {}
    const list: string[] = []
    for (const arg of args) {
      if (typeof arg === 'string') list.push(arg)
      else if (Array.isArray(arg)) list.push(...arg)
    }
    const longFlag = list.find(flag => flag.startsWith('--'))
    const firstFlag = longFlag ?? list[0] ?? ''
    const dest = firstFlag.replace(/^-+/, '').replaceAll('-', '_')
    const positional = !firstFlag.startsWith('-')
    const defaultValue = options.default !== undefined
      ? options.default
      : options.action === 'store_true'
        ? false
        : options.nargs === '*'
          ? []
          : positional ? [] : null
    this.definitions.push({
      flags: list,
      dest,
      ...(options.nargs !== undefined ? { nargs: options.nargs } : {}),
      defaultValue,
      ...(options.action !== undefined ? { action: options.action } : {}),
      ...(options.type !== undefined ? { type: options.type } : {}),
      required: options.required ?? false,
    })
  }

  /**
   * Parse command-line arguments.
   * @param argv - argument list; defaults to process.argv.slice(2).
   * @returns parsed values keyed by destination name.
   */
  parse_args(argv: string[] = process.argv.slice(2)): ParsedArguments {
    const result: ParsedArguments = {
      dumpfile: [],
      file_list: null,
      cli: false,
      quiet: false,
      template: '',
    }
    for (const definition of this.definitions) {
      result[definition.dest] = Array.isArray(definition.defaultValue)
        ? [...definition.defaultValue]
        : definition.defaultValue
    }
    const byFlag = new Map<string, ArgumentDefinition>()
    for (const definition of this.definitions) {
      for (const flag of definition.flags) byFlag.set(flag, definition)
    }
    const positional = this.definitions.find(definition => !(definition.flags[0] ?? '').startsWith('-'))
    const positionals: string[] = []
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] ?? ''
      if (arg === '--') {
        positionals.push(...argv.slice(i + 1))
        break
      }
      if (arg.startsWith('-')) {
        const eq = arg.indexOf('=')
        const flag = eq === -1 ? arg : arg.slice(0, eq)
        const definition = byFlag.get(flag)
        if (definition === undefined) throw new Error(`unrecognized arguments: ${arg}`)
        if (definition.action === 'store_true') {
          result[definition.dest] = true
          continue
        }
        let value: string | undefined
        if (eq !== -1) value = arg.slice(eq + 1)
        else {
          value = argv[i + 1]
          if (value === undefined) throw new Error(`argument ${flag}: expected one argument`)
          i += 1
        }
        result[definition.dest] = definition.type === 'int' ? toInt(value, 0) : value
        continue
      }
      positionals.push(arg)
    }
    if (positional !== undefined) {
      if (positional.nargs === '*') result[positional.dest] = positionals
      else if (positionals.length > 0) result[positional.dest] = positionals[0]
    }
    for (const definition of this.definitions) {
      if (definition.required && (result[definition.dest] === null || result[definition.dest] === undefined)) {
        throw new Error(`the following arguments are required: ${definition.flags.join('/')}`)
      }
    }
    return result
  }
}

/**
 * Create an argument parser with the shared `-t/--template` and dump-file arguments.
 * @returns a parser mirroring cppcheckdata.ArgumentParser().
 */
export function ArgumentParser(): CppcheckArgumentParser {
  const parser = new CppcheckArgumentParser()
  parser.add_argument(['-t', '--template'], {
    default: '{callstack}: ({severity}) {message}',
    metavar: '<text>',
    help: "R|Format the error messages. E.g.\n'{file}:{line},{severity},{id},{message}' or\n"
      + "'{file}({line}):({severity}) {message}' or\n'{callstack} {message}'\n"
      + 'Pre-defined templates: gcc, vs, edit',
  })
  parser.add_argument('dumpfile', { nargs: '*' })
  parser.add_argument('--cli', { action: 'store_true' })
  parser.add_argument('--file-list', { default: null, metavar: '<text>' })
  parser.add_argument(['-q', '--quiet'], { action: 'store_true' })
  return parser
}

/**
 * Split positional and `--file-list` inputs into dump and ctu-info files.
 * @param args - parsed arguments with `dumpfile` and optional `file_list`.
 * @returns dump files and ctu-info files.
 */
export function get_files(args: { dumpfile: string[]; file_list?: string | null }): [string[], string[]] {
  const allFiles = args.dumpfile
  if (args.file_list !== undefined && args.file_list !== null && args.file_list.length > 0) {
    const content = readFileSync(args.file_list, 'utf8')
    const lines = content.split(/\r\n|\r|\n/)
    if (lines.at(-1) === '') lines.pop()
    for (const line of lines) allFiles.push(line.trimEnd())
  }
  const dumpFiles: string[] = []
  const ctuInfoFiles: string[] = []
  for (const file of allFiles) {
    if (file.endsWith('.ctu-info')) ctuInfoFiles.push(file)
    else dumpFiles.push(file)
  }
  return [dumpFiles, ctuInfoFiles]
}

/**
 * Match a token list against a space-separated token pattern.
 * @param token - first token.
 * @param pattern - space-separated token texts.
 * @returns true when every pattern token matches consecutively.
 */
export function simpleMatch(token: Token | null, pattern: string): boolean {
  let current = token
  for (const part of pattern.split(' ')) {
    if (current === null || current.str !== part) return false
    current = current.next
  }
  return true
}

/** Pattern handlers used by {@link match_atom}. */
export const patterns: Record<string, (tok: Token) => Token | null> = {
  '%any%': tok => tok,
  '%assign%': tok => (tok.isAssignmentOp ? tok : null),
  '%comp%': tok => (tok.isComparisonOp ? tok : null),
  '%name%': tok => (tok.isName ? tok : null),
  '%op%': tok => (tok.isOp ? tok : null),
  '%or%': tok => (tok.str === '|' ? tok : null),
  '%oror%': tok => (tok.str === '||' ? tok : null),
  '%var%': tok => (tok.variable !== null ? tok : null),
  '(*)': tok => (tok.str === '(' ? tok.link : null),
  '[*]': tok => (tok.str === '[' ? tok.link : null),
  '{*}': tok => (tok.str === '{' ? tok.link : null),
  '<*>': tok => (tok.str === '<' && tok.link !== null ? tok.link : null),
}

/**
 * Match one token against one pattern atom.
 * @param token - current token.
 * @param p - pattern atom.
 * @returns the matched token, or null.
 */
export function match_atom(token: Token | null, p: string): Token | null {
  if (token === null) return null
  if (p.length === 0) return null
  if (token.str === p) return token
  if (['!', '|', '||', '%', '!=', '*'].includes(p)) return null
  if (Object.hasOwn(patterns, p)) {
    const handler = patterns[p]
    return handler !== undefined ? handler(token) : null
  }
  if (p.includes('|')) {
    for (const part of p.split('|')) {
      const matched = match_atom(token, part)
      if (matched !== null) return matched
    }
  } else if (p.startsWith('!!')) {
    const matched = match_atom(token, p.slice(2))
    if (matched === null) return token
  } else if (p.startsWith('**')) {
    const rest = p.slice(2)
    let current: Token | null = token
    while (current !== null) {
      if (match_atom(current, rest) !== null) return current
      if (current.link !== null && ['(', '[', '<', '{'].includes(current.str)) current = current.link
      current = current.next
    }
  }
  return null
}

/** Result of matching a token list against a pattern. */
export class MatchResult {
  /** Whether the pattern matched. */
  readonly matches: boolean
  /** Python-compatible matches flag. */
  readonly _matches: boolean
  /** Binding names declared by the pattern. */
  readonly _keys: string[]
  /** Bound tokens keyed by name. */
  readonly bindings: Record<string, Token | null>
  /** Final matched token, or null when the match failed. */
  readonly end: Token | null
  /** Dynamic bindings exposed as properties, matching Python's `__dict__` update. */
  [key: string]: unknown

  /**
   * Create a match result.
   * @param matches - whether the match succeeded.
   * @param bindings - bound tokens keyed by name.
   * @param keys - binding names declared by the pattern.
   */
  constructor(matches: boolean, bindings: Record<string, Token | null> = {}, keys: string[] = []) {
    this.matches = matches
    this._matches = matches
    this._keys = keys
    this.bindings = bindings
    this.end = bindings.end ?? null
    for (const key of keys) {
      if (!Object.hasOwn(bindings, key)) this[key] = null
    }
    for (const [key, value] of Object.entries(bindings)) this[key] = value
  }

  /**
   * Python truthiness hook returning the match flag.
   * @returns whether the pattern matched.
   */
  __bool__(): boolean {
    return this.matches
  }

  /**
   * Python 2 truthiness hook returning the match flag.
   * @returns whether the pattern matched.
   */
  __nonzero__(): boolean {
    return this.matches
  }
}

/**
 * Split one pattern word into its atom and optional binding name.
 * @param s - pattern word.
 * @returns atom and binding name, or null when unbound.
 */
export function bind_split(s: string): [string, string | null] {
  const index = s.indexOf('@')
  if (index !== -1) return [s.slice(0, index), s.slice(index + 1)]
  return [s, null]
}

/**
 * Match a token sequence against a pattern with optional bindings.
 * @param token - first token.
 * @param pattern - space-separated pattern atoms.
 * @returns a match result carrying bindings.
 */
export function match(token: Token | null, pattern: string): MatchResult {
  if (pattern.length === 0) return new MatchResult(false)
  const words = pattern.trim().length === 0 ? [] : pattern.trim().split(/\s+/).map(bind_split)
  const keys = [...words.map(([, binding]) => binding), 'end']
    .filter((key): key is string => key !== null && key.length > 0)
  const bindings: Record<string, Token | null> = {}
  let current = token
  let end: Token | null = null
  for (const [atom, binding] of words) {
    const matched = match_atom(current, atom)
    if (binding !== null && binding.length > 0) bindings[binding] = current
    if (matched === null) return new MatchResult(false, {}, keys)
    end = matched
    current = matched.next
  }
  bindings.end = end
  return new MatchResult(true, bindings)
}

/**
 * Return the name and argument tokens of a function call.
 * @param token - candidate function name token.
 * @returns function name and argument tokens, or nulls when not a call.
 */
export function get_function_call_name_args(token: Token | null): [string | null, Token[] | null] {
  if (token === null) return [null, null]
  if (!token.isName || token.scope === null || !token.scope.isExecutable) return [null, null]
  if (!simpleMatch(token.next, '(')) return [null, null]
  let name: string
  if (token.function !== null) {
    let nametok = token.function.token ?? token.function.tokenDef
    if (nametok === null) return [null, null]
    if (token === token.function.token || token === token.function.tokenDef) return [null, null]
    name = nametok.str
    while (nametok.previous !== null && nametok.previous.previous !== null
      && nametok.previous.str === '::' && nametok.previous.previous.isName) {
      name = `${nametok.previous.previous.str}::${name}`
      nametok = nametok.previous.previous
    }
    let scope = token.function.nestedIn
    while (scope !== null) {
      if (scope.className !== null && scope.className.length > 0) name = `${scope.className}::${name}`
      scope = scope.nestedIn
    }
  } else {
    let nametok = token
    name = nametok.str
    while (nametok.previous !== null && nametok.previous.previous !== null
      && nametok.previous.str === '::' && nametok.previous.previous.isName) {
      name = `${nametok.previous.previous.str}::${name}`
      nametok = nametok.previous.previous
    }
  }
  return [name, getArguments(token)]
}

/**
 * Check whether a diagnostic is suppressed by the current dump's suppressions.
 * @param location - diagnostic location.
 * @param message - diagnostic message.
 * @param errorId - addon-prefixed error id.
 * @returns true when suppressed.
 */
export function is_suppressed(location: LocationLike, message: string, errorId: string): boolean {
  for (const suppression of current_dumpfile_suppressions) {
    if (suppression.isMatch(location.file, location.linenr, message, errorId)) return true
  }
  return false
}

/** Whether the process is running as a cppcheck addon CLI. */
function isCliMode(): boolean {
  return process.argv.includes('--cli')
}

/**
 * Emit a checker progress log line in addon CLI mode.
 * @param message - log message.
 * @param addon - addon name.
 */
export function log_checker(message: string, addon: string): void {
  if (!isCliMode()) return
  const msg = { addon, severity: 'none', message, errorId: 'logChecker' }
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

/**
 * Report one diagnostic in addon CLI mode or through stderr.
 * @param location - diagnostic location.
 * @param severity - diagnostic severity.
 * @param message - diagnostic message.
 * @param addon - addon name.
 * @param errorId - addon-local error id.
 * @param extra - optional extra detail appended to stderr output.
 * @param columnOverride - optional column override.
 */
export function reportError(
  location: LocationLike,
  severity: string,
  message: string,
  addon: string,
  errorId: string,
  extra = '',
  columnOverride?: number | null,
): void {
  if (isCliMode()) {
    const msg = {
      file: location.file,
      linenr: location.linenr,
      column: columnOverride === null || columnOverride === undefined ? location.column : columnOverride,
      severity,
      message,
      addon,
      errorId,
      extra,
    }
    process.stdout.write(`${JSON.stringify(msg)}\n`)
    return
  }
  if (is_suppressed(location, message, `${addon}-${errorId}`)) return
  const loc = `[${location.file ?? 'None'}:${location.linenr}]`
  let text = message
  if (extra.length > 0) text += ` (${extra})`
  process.stderr.write(`${loc} (${severity}) ${text} [${addon}-${errorId}]\n`)
  EXIT_CODE = 1
}

/**
 * Report one summary record to stdout or the dump's ctu-info file.
 * @param dumpfile - dump file path.
 * @param summary_type - summary kind.
 * @param summary_data - summary payload.
 */
export function reportSummary(dumpfile: string, summary_type: string, summary_data: unknown): void {
  const msg = { summary: summary_type, data: summary_data }
  if (isCliMode()) {
    process.stdout.write(`${JSON.stringify(msg)}\n`)
    return
  }
  const ctuInfoFile = `${dumpfile.slice(0, -4)}ctu-info`
  appendFileSync(ctuInfoFile, `${JSON.stringify(msg)}\n`, 'utf8')
}

/**
 * Locate the cppcheck premium addon next to a sibling cppcheck executable.
 * @returns path to the premium addon, or null when absent.
 */
export function get_path_premium_addon(): string | null {
  const p = dirname(dirname(process.argv[0] ?? ''))
  for (const ext of ['.exe', '']) {
    const p1 = join(p, `premiumaddon${ext}`)
    const p2 = join(p, `cppcheck${ext}`)
    try {
      if (statSync(p1).isFile() && statSync(p2).isFile()) return p1
    } catch (_error) {
      // Missing files simply fail this candidate.
    }
  }
  return null
}

/**
 * Run a command and return its decoded output, preferring stderr on exit code 1.
 * @param cmd - command and arguments.
 * @returns UTF-8 decoded command output.
 */
export function cmd_output(cmd: string[]): string {
  const command = cmd[0]
  if (command === undefined) throw new Error('cmd_output requires a command')
  const result = spawnSync(command, cmd.slice(1), {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  const stdout = result.stdout instanceof Buffer ? result.stdout : Buffer.alloc(0)
  const stderr = result.stderr instanceof Buffer ? result.stderr : Buffer.alloc(0)
  const rc = result.status ?? 0
  const out = rc === 1 && stderr.length > 2 ? stderr : stdout
  return out.toString('utf8')
}
