/**
 * Unified failure-fix loop orchestrator: spawn parameter construction, round result
 * processing, stuck detection, and run-state management.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/fix-loop
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import { buildFixContext } from './build-fix-context.ts'
import { runPythonSubprocess } from './subprocess-helper.ts'

/** Supported fix-loop modes. */
export type FixMode = 'build_fix' | 'verify_fix'

/** Supported fix-loop CLI actions. */
export type FixAction = 'build-spawn-params' | 'process-results' | 'init-run-state' | 'authorize-override'

/** A parsed failure_record object. */
export type FailureRecord = Record<string, unknown>

/** Model-facing description of the fix-loop orchestrator. */
export const description = 'Unified fix-loop orchestrator helper'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  action: {
    type: 'string',
    enum: ['build-spawn-params', 'process-results', 'init-run-state', 'authorize-override'],
    required: true,
    description: 'Fix-loop action to execute.',
  },
  mode: {
    type: 'string',
    enum: ['build_fix', 'verify_fix'],
    required: true,
    description: 'Fix-loop mode; selects the default hard cap.',
  },
  failureRecordsJson: {
    type: 'string',
    description: 'Path to the failure_records JSON file.',
  },
  round: {
    type: 'integer',
    description: 'Current fix round number.',
  },
  workerResultsJson: {
    type: 'string',
    description: 'Path to worker_results JSON; required for process-results.',
  },
  indexFile: {
    type: 'string',
    description: 'Coding plan INDEX path; empty resolves the current batch INDEX.',
  },
  resultDir: {
    type: 'string',
    required: true,
    description: 'Project task result directory.',
  },
  tVerifyStart: {
    type: 'string',
    description: 'Verification start timestamp for init-run-state.',
  },
  hardCap: {
    type: 'integer',
    description: 'Override the default hard cap for init-run-state.',
  },
  what: {
    type: 'string',
    description: 'Override name for authorize-override (for example hard_cap).',
  },
  override: {
    type: 'string',
    description: 'Override value for authorize-override.',
  },
  reason: {
    type: 'string',
    description: 'Authorization reason recorded for authorize-override.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Default convergence round budgets by mode. */
export const HARD_CAP_DEFAULT: Record<FixMode, number> = { build_fix: 3, verify_fix: 8 }

const FIX_HINT_BY_CATEGORY: Record<string, string> = {
  undefined_reference: '检查 {symbol} 是否实现，或 .c 文件是否加入编译',
  implicit_declaration: '在对应 .h 补函数声明 {symbol}',
  undeclared_identifier: '检查 {symbol} 类型定义或 #include 头文件',
  argument_mismatch: '对齐函数 {symbol} 的调用与签名',
  incompatible_type: '修正类型转换或赋值兼容性',
  multiple_definition: '改重复定义 {symbol} 为声明 / 加 static',
  header_not_found: '修正 #include {symbol} 路径',
  other: '见原始 error 信息',
}

const ERROR_FORMS: readonly RegExp[] = [
  /^(?<file>.+?):(?<line>\d+):(?<col>\d+):\s*(?:fatal\s+)?error:\s*(?<msg>.*)$/,
  /^(?<file>.+?):(?<line>\d+):\s*(?:fatal\s+)?error:\s*(?<msg>.*)$/,
  /^(?:[^:]+:\s+)?(?<file>[^:\s]+(?:\/[^:\s]+)*\.[ch]\w*)(?::\(.*?\))?:\s*(?<msg>.*)$/,
]

const CATEGORY_RULES: readonly { pattern: RegExp; category: string; symbolGroup: number }[] = [
  { pattern: /undefined reference to[\s`']+([^\s`']+)/i, category: 'undefined_reference', symbolGroup: 1 },
  { pattern: /implicit declaration of function\s+['`]([^'`]+)['`]/, category: 'implicit_declaration', symbolGroup: 1 },
  { pattern: /['`]([^'`]+)['`]\s*undeclared/i, category: 'undeclared_identifier', symbolGroup: 1 },
  {
    pattern: /(?:too few arguments|too many arguments|incompatible argument|passing argument).*?(?:to function|of)\s+['`]([^'`]+)['`]/,
    category: 'argument_mismatch',
    symbolGroup: 1,
  },
  {
    pattern: /(?:incompatible types?|invalid conversion|cannot convert|assignment to .* from incompatible)/i,
    category: 'incompatible_type',
    symbolGroup: -1,
  },
  { pattern: /(?:redefinition|multiple definition) of\s+['`]([^'`]+)['`]/, category: 'multiple_definition', symbolGroup: 1 },
  { pattern: /['`<]?([^'`>:\s]+\.h)['`>]?:\s*No such file or directory/, category: 'header_not_found', symbolGroup: 1 },
  { pattern: /No such file or directory/, category: 'header_not_found', symbolGroup: -1 },
]

const INDEX_TABLE_COLS = [
  '模块ID', '模块名', '类型', 'baseline_action', 'arch_anchor',
  '计划文件', '任务数', 'blocking', 'advisory', '状态',
  'plan_start', 'plan_done_at', 'coding_start', 'coding_done_at',
  'verify_start', 'verify_done_at', '备注',
] as const

const INDEX_COL_TO_KEY: Record<string, string> = {
  '模块ID': 'module_id',
  '模块名': 'module_name',
  '类型': 'type',
  'baseline_action': 'baseline_action',
  'arch_anchor': 'arch_anchor',
  '计划文件': 'plan_file',
  '任务数': 'task_count',
  'blocking': 'blocking_unresolved',
  'advisory': 'advisory_unresolved',
  '状态': 'status',
  'plan_start': 'plan_start',
  'plan_done_at': 'plan_done_at',
  'coding_start': 'coding_start',
  'coding_done_at': 'coding_done_at',
  'verify_start': 'verify_start',
  'verify_done_at': 'verify_done_at',
  '备注': 'notes',
}

const ASSERT_SYMBOL_RE = new RegExp(
  '(ASSERT\\((?:[^()]|\\([^()]*\\))*\\)|assert\\s+failed|Assert\\s+type:\\s*\\d+'
  + '|system\\s+(?:reset|power\\s+off)\\s+now|try\\s+reset\\s+(?:modem|mpu))',
  'i',
)
const ASSERT_FILE_LINE_RE = /([\w./-]+\.(?:c|h|cpp))(?::(\d+))?/i

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return an own property value or a fallback when the key is absent. */
function fieldOf(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Return a record-valued field, treating absent or non-object values as empty. */
function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = fieldOf(record, key, {})
  return isRecord(value) ? value : {}
}

/** Format a value the way Python's str and f-string formatting do. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (Array.isArray(value) || isRecord(value)) return JSON.stringify(value)
  return ''
}

/** Coerce a value to an integer using Python int()-like semantics. */
function toInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return parseInt(trimmed, 10)
  }
  return 0
}

/** Format the local time as YYYY-MM-DD HH:MM:SS. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Escape every non-ASCII code point the way Python json.dumps(ensure_ascii=True) does. */
function escapeNonAscii(text: string): string {
  let output = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x7f) {
      output += character
    } else if (code <= 0xffff) {
      output += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      const offset = code - 0x10000
      output += `\\u${(0xd800 + (offset >> 10)).toString(16).padStart(4, '0')}`
      output += `\\u${(0xdc00 + (offset & 0x3ff)).toString(16).padStart(4, '0')}`
    }
  }
  return output
}

/** Serialize a value with Python json.dumps(indent=2) formatting. */
function jsonDumps(value: unknown, ensureAscii = false): string {
  const text = JSON.stringify(value, null, 2)
  return ensureAscii ? escapeNonAscii(text) : text
}

/** Write a UTF-8 file atomically through a temporary sibling file. */
function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    writeFileSync(temporary, content, 'utf8')
    renameSync(temporary, path)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch (_cleanupError) {
      // The temporary file may not exist; the original write error is rethrown below.
    }
    throw error
  }
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's Path.is_file().
    return false
  }
}

interface YamlLine {
  raw: string
  indent: number
  trimmed: string
}

interface ParseState {
  index: number
}

/** Count leading spaces in a YAML line. */
function countIndent(line: string): number {
  let count = 0
  while (count < line.length && line[count] === ' ') count += 1
  return count
}

/** Whether a YAML line carries no structural content. */
function isIgnorableLine(line: YamlLine): boolean {
  return line.trimmed === ''
    || line.trimmed.startsWith('#')
    || line.trimmed === '---'
    || line.trimmed === '...'
}

/** Advance past blank and comment-only YAML lines. */
function skipIgnorableLines(lines: readonly YamlLine[], state: ParseState): void {
  while (state.index < lines.length) {
    const line = lines[state.index]
    if (line === undefined || !isIgnorableLine(line)) break
    state.index += 1
  }
}

/** Whether a YAML line starts a block sequence item. */
function isSequenceStart(line: YamlLine): boolean {
  return line.trimmed === '-' || line.trimmed.startsWith('- ')
}

/** Remove an unquoted trailing YAML comment. */
function stripInlineComment(input: string): string {
  let quote: string | null = null
  for (let i = 0; i < input.length; i += 1) {
    const character = input[i] ?? ''
    if (quote !== null) {
      if (character === quote) {
        if (quote === "'" && input[i + 1] === "'") i += 1
        else quote = null
      } else if (quote === '"' && character === '\\') {
        i += 1
      }
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (character === '#' && (i === 0 || /\s/.test(input[i - 1] ?? ''))) return input.slice(0, i)
  }
  return input
}

/** Split top-level comma-separated YAML flow items. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let start = 0
  let quote: string | null = null
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] ?? ''
    if (quote !== null) {
      if (character === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1
        else quote = null
      } else if (quote === '"' && character === '\\') {
        i += 1
      }
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
    } else if (character === '[' || character === '{') {
      depth += 1
    } else if (character === ']' || character === '}') {
      depth -= 1
    } else if (character === separator && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

/** Decode a YAML double-quoted string body. */
function unescapeDoubleQuoted(text: string): string {
  let output = ''
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] ?? ''
    if (character !== '\\') {
      output += character
      continue
    }
    i += 1
    const escape = text[i]
    if (escape === undefined) break
    if (escape === 'n') output += '\n'
    else if (escape === 'r') output += '\r'
    else if (escape === 't') output += '\t'
    else if (escape === 'b') output += '\b'
    else if (escape === 'f') output += '\f'
    else if (escape === '\\') output += '\\'
    else if (escape === '"') output += '"'
    else if (escape === '/') output += '/'
    else if (escape === 'u') {
      const hex = text.slice(i + 1, i + 5)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        output += String.fromCharCode(parseInt(hex, 16))
        i += 4
      } else {
        output += 'u'
      }
    } else {
      output += escape
    }
  }
  return output
}

/** Parse a YAML scalar, inline array, or inline object. */
function parseScalar(input: string): unknown {
  const text = stripInlineComment(input).trim()
  if (text === '') return null
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return unescapeDoubleQuoted(text.slice(1, -1))
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    return splitTopLevel(inner, ',').map(part => parseScalar(part.trim()))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return {}
    const object: Record<string, unknown> = {}
    for (const part of splitTopLevel(inner, ',')) {
      const entry = splitKeyValue(part.trim())
      if (entry === undefined) continue
      object[entry.key] = entry.rest === '' ? null : parseScalar(entry.rest)
    }
    return object
  }
  const lower = text.toLowerCase()
  if (lower === 'null' || text === '~') return null
  if (lower === 'true' || lower === 'yes' || lower === 'on') return true
  if (lower === 'false' || lower === 'no' || lower === 'off') return false
  if (/^[+-]?\d+$/.test(text)) {
    const number = Number(text)
    if (Number.isSafeInteger(number)) return number
  }
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    const number = Number(text)
    if (Number.isFinite(number)) return number
  }
  return text
}

/** Split a YAML mapping line into an unquoted key and its raw value text. */
function splitKeyValue(text: string): { key: string; rest: string } | undefined {
  let quote: string | null = null
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] ?? ''
    if (quote !== null) {
      if (character === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1
        else quote = null
      } else if (quote === '"' && character === '\\') {
        i += 1
      }
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (character === '#' && (i === 0 || /\s/.test(text[i - 1] ?? ''))) break
    if (character === ':' && (i + 1 === text.length || /\s/.test(text[i + 1] ?? ''))) {
      const rawKey = text.slice(0, i).trim()
      if (rawKey === '') return undefined
      const key = rawKey.startsWith("'") || rawKey.startsWith('"')
        ? String(parseScalar(rawKey))
        : rawKey
      return { key, rest: text.slice(i + 1).trim() }
    }
  }
  return undefined
}

/** Assign one YAML mapping entry, including nested blocks and block scalars. */
function assignKeyValue(
  object: Record<string, unknown>,
  key: string,
  rest: string,
  lines: readonly YamlLine[],
  state: ParseState,
  keyIndent: number,
): void {
  if (rest === '') {
    skipIgnorableLines(lines, state)
    const next = lines[state.index]
    if (next !== undefined
      && (next.indent > keyIndent || (next.indent === keyIndent && isSequenceStart(next)))) {
      object[key] = parseBlock(lines, state, next.indent)
      return
    }
    object[key] = null
    return
  }
  if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-' || rest === '|+' || rest === '>+') {
    const block: string[] = []
    while (state.index < lines.length) {
      const next = lines[state.index]
      if (next === undefined) break
      if (next.trimmed === '') {
        block.push('')
        state.index += 1
        continue
      }
      if (next.indent <= keyIndent) break
      block.push(next.raw.slice(Math.min(next.raw.length, keyIndent + 2)))
      state.index += 1
    }
    object[key] = block.join('\n').replace(/\n+$/, '')
    return
  }
  object[key] = parseScalar(rest)
}

/** Parse a YAML mapping block at the requested indentation. */
function parseMapping(lines: readonly YamlLine[], state: ParseState, indent: number): Record<string, unknown> {
  const object: Record<string, unknown> = {}
  while (true) {
    skipIgnorableLines(lines, state)
    const line = lines[state.index]
    if (line === undefined || line.indent !== indent || isSequenceStart(line)) break
    const entry = splitKeyValue(line.trimmed)
    if (entry === undefined) {
      state.index += 1
      continue
    }
    state.index += 1
    assignKeyValue(object, entry.key, entry.rest, lines, state, indent)
  }
  return object
}

/** Parse a YAML sequence block at the requested indentation. */
function parseSequence(lines: readonly YamlLine[], state: ParseState, indent: number): unknown[] {
  const items: unknown[] = []
  while (true) {
    skipIgnorableLines(lines, state)
    const line = lines[state.index]
    if (line === undefined || line.indent !== indent || !isSequenceStart(line)) break
    const rest = line.trimmed === '-' ? '' : line.trimmed.slice(2).trimStart()
    state.index += 1
    if (rest === '') {
      skipIgnorableLines(lines, state)
      const next = lines[state.index]
      if (next !== undefined && next.indent > indent) items.push(parseBlock(lines, state, next.indent))
      else items.push(null)
      continue
    }
    const entry = splitKeyValue(rest)
    if (entry === undefined) {
      items.push(parseScalar(rest))
      continue
    }
    const object: Record<string, unknown> = {}
    const keyIndent = indent + 2
    assignKeyValue(object, entry.key, entry.rest, lines, state, keyIndent)
    skipIgnorableLines(lines, state)
    const next = lines[state.index]
    if (next !== undefined && next.indent > indent && !isSequenceStart(next)) {
      Object.assign(object, parseMapping(lines, state, next.indent))
    }
    items.push(object)
  }
  return items
}

/** Parse a YAML block at the requested indentation. */
function parseBlock(lines: readonly YamlLine[], state: ParseState, indent: number): unknown {
  skipIgnorableLines(lines, state)
  const line = lines[state.index]
  if (line === undefined || line.indent < indent) return null
  if (isSequenceStart(line)) return parseSequence(lines, state, line.indent)
  return parseMapping(lines, state, line.indent)
}

/** Parse the YAML subset used by YXSpec frontmatter, index headers, and result files. */
function parseYamlSubset(text: string): unknown {
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n').map(raw => ({
    raw,
    indent: countIndent(raw),
    trimmed: raw.trim(),
  }))
  const state: ParseState = { index: 0 }
  skipIgnorableLines(lines, state)
  const first = lines[state.index]
  if (first === undefined) return {}
  return parseBlock(lines, state, first.indent)
}

/** Extract a dashed or fenced YAML frontmatter block. */
function extractFrontmatterYaml(text: string): Record<string, unknown> | null {
  const dashed = /^---\s*\n([\s\S]*?)\n---\s*$/m.exec(text)
  const block = dashed ?? /```yaml\s*\n([\s\S]*?)\n```/.exec(text)
  if (block === null) return null
  try {
    const data = parseYamlSubset(block[1] ?? '')
    return isRecord(data) ? data : null
  } catch (_error) {
    // Malformed frontmatter is treated as absent, matching extract_frontmatter_yaml.
    return null
  }
}

/** Strip leading markdown prose from a bare YAML result file. */
function stripMdIntro(text: string): string {
  const lines = text.split('\n')
  let yamlStart = 0
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('#') || trimmed.startsWith('>') || trimmed.startsWith('-')) continue
    if (/^[A-Za-z_]\w*\s*:/.test(trimmed)) {
      yamlStart = i
      break
    }
  }
  return lines.slice(yamlStart).join('\n')
}

/** Read a result markdown file's YAML metadata. */
function loadResultYaml(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    // Unreadable result files count as absent.
    return null
  }
  const fromBlock = extractFrontmatterYaml(text)
  if (fromBlock !== null && Object.keys(fromBlock).length > 0) return fromBlock
  const frontmatter = /^---\s*\n([\s\S]*?)\n---\s*\n/.exec(text)
  if (frontmatter !== null) {
    try {
      const data = parseYamlSubset(frontmatter[1] ?? '')
      if (isRecord(data)) return data
    } catch (_error) {
      // Fall through to the bare-YAML reader.
      void _error
    }
  }
  try {
    const data = parseYamlSubset(stripMdIntro(text))
    if (isRecord(data)) return data
  } catch (_error) {
    // Malformed result YAML is ignored, matching load_result_yaml.
    void _error
  }
  return null
}

/** Return the header region before the first markdown level-two heading. */
function indexHeaderText(text: string): string {
  const match = /^## /m.exec(text)
  return match?.index === undefined ? text : text.slice(0, match.index)
}

/** Convert a plan_io index header into parseable YAML. */
function yamlTextForPlanIo(headerText: string): string {
  const output: string[] = []
  let inModulesBlock = false
  for (const line of headerText.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') {
      output.push(line)
      continue
    }
    if (trimmed.startsWith('#') && !inModulesBlock) continue
    if (trimmed.startsWith('|')) continue
    output.push(line)
    if (line.startsWith('modules:')) inModulesBlock = true
    else if (line !== '' && !line.startsWith(' ') && !line.startsWith('-')) inModulesBlock = false
  }
  return output.join('\n')
}

/** Derive module rows from the human-readable markdown table. */
function deriveIndexFromTable(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  let inTable = false
  for (const line of text.split('\n')) {
    if (line.startsWith('| 模块ID')) {
      inTable = true
      continue
    }
    if (inTable && line.startsWith('|-')) continue
    if (inTable) {
      if (!line.startsWith('|')) {
        inTable = false
        continue
      }
      const cells = line.replace(/^\|+/, '').replace(/\|+$/, '').split('|').map(cell => cell.trim())
      if (cells.length < INDEX_TABLE_COLS.length) continue
      const row: Record<string, unknown> = {}
      for (let i = 0; i < INDEX_TABLE_COLS.length; i += 1) {
        const column = INDEX_TABLE_COLS[i]
        if (column === undefined) continue
        const key = INDEX_COL_TO_KEY[column]
        if (key === undefined) continue
        row[key] = cells[i] ?? ''
      }
      rows.push(row)
    }
  }
  return rows
}

/** Read index modules using pipeline_state.load_index semantics. */
function readIndexModulesForClassify(indexFile: string): Record<string, unknown>[] {
  try {
    const text = readFileSync(indexFile, 'utf8')
    const headerText = indexHeaderText(text)
    const yamlLines = headerText.split('\n').filter(line => !line.trim().startsWith('#'))
    const data = parseYamlSubset(yamlLines.join('\n'))
    if (!isRecord(data)) return []
    return arrayOf(data['modules']).filter(isRecord)
  } catch (_error) {
    // Missing or malformed indexes leave classify-fix without module metadata.
    return []
  }
}

/** Read index modules using plan_io.read_index semantics, with table fallback. */
function readIndexModulesForInfer(indexFile: string): Record<string, unknown>[] {
  const text = readFileSync(indexFile, 'utf8')
  const headerText = indexHeaderText(text)
  let headerData: Record<string, unknown> = {}
  try {
    const parsed = parseYamlSubset(yamlTextForPlanIo(headerText))
    if (isRecord(parsed)) headerData = parsed
  } catch (_error) {
    // Malformed YAML falls back to the markdown table below.
    headerData = {}
  }
  const modules = arrayOf(headerData['modules'])
  if (modules.length > 0) return modules.filter(isRecord)
  return deriveIndexFromTable(text)
}

/** Scan project/tasks for the latest coding batch token. */
function currentBatch(root: string): string {
  const tasksDir = join(root, 'project', 'tasks')
  let entries: Dirent[]
  try {
    entries = readdirSync(tasksDir, { withFileTypes: true })
  } catch (_error) {
    // A project without a tasks directory has no active batch.
    return ''
  }
  let maxSeq = 0
  let maxDate = ''
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const match = /^coding-(\d{8})-(\d{3})$/.exec(entry.name)
    if (match === null) continue
    const seq = parseInt(match[2] ?? '0', 10)
    if (seq > maxSeq) {
      maxSeq = seq
      maxDate = match[1] ?? ''
    }
  }
  return maxSeq === 0 ? '' : `${maxDate}-${String(maxSeq).padStart(3, '0')}`
}

/** Resolve the coding plan INDEX file for a project root. */
function resolveIndexFile(root: string, given = ''): string {
  if (given !== '') return resolve(root, given)
  const batch = currentBatch(root)
  if (batch !== '') {
    const batchIndex = join(root, 'project', 'tasks', `coding-${batch}`, 'coding-plan-index.md')
    if (existsSync(batchIndex)) return batchIndex
  }
  const canonical = join(root, 'project', 'tasks', 'coding-plan', 'coding-plan-index.md')
  if (existsSync(canonical)) return canonical
  const legacy = join(root, 'project', 'tasks', 'coding-plan', 'coding-plan-INDEX.md')
  if (existsSync(legacy)) return legacy
  return canonical
}

/** Resolve the batch-scoped pipeline_state.json path for writes. */
function resolveStateFileForWrite(root: string): string {
  const batch = currentBatch(root)
  if (batch === '') {
    throw new Error("no active coding batch; pipeline_state.json is batch-scoped (F' 顶层不保留)")
  }
  return join(root, 'project', 'tasks', `coding-${batch}`, 'pipeline_state.json')
}

interface ParsedError {
  file: string
  line: number
  col: number
  msg: string
}

/** Parse a GCC-style error signature into file, line, column, and message. */
function parseError(errorString: string): ParsedError | null {
  const trimmed = errorString.trim()
  for (const pattern of ERROR_FORMS) {
    const match = pattern.exec(trimmed)
    if (match === null) continue
    const groups = match.groups ?? {}
    return {
      file: (groups['file'] ?? '').trim(),
      line: toInt(groups['line']),
      col: toInt(groups['col']),
      msg: (groups['msg'] ?? '').trim(),
    }
  }
  return null
}

/** Extract a (category, symbol) pair from a compiler error message. */
function classifyMsg(msg: string): [string, string] {
  for (const rule of CATEGORY_RULES) {
    const match = rule.pattern.exec(msg)
    if (match === null) continue
    return [rule.category, rule.symbolGroup > 0 ? (match[rule.symbolGroup] ?? '') : '']
  }
  return ['other', '']
}

/** Reverse-map a source file path to a module id using index source_files and names. */
function fileToModule(filePath: string, modules: readonly Record<string, unknown>[]): string | null {
  if (filePath === '' || modules.length === 0) return null
  const normalized = filePath.replaceAll('\\', '/')
  const base = normalized.split('/').pop() ?? ''
  for (const module of modules) {
    const sourceFiles = arrayOf(fieldOf(module, 'source_files', []))
    for (const sourceFile of sourceFiles) {
      const normalizedSource = String(sourceFile).replaceAll('\\', '/')
      if (normalizedSource === normalized
        || (normalizedSource.endsWith(`/${base}`) && (normalizedSource.split('/').pop() ?? '') === base)) {
        const moduleId = fieldOf(module, 'module_id', null)
        return typeof moduleId === 'string' ? moduleId : null
      }
    }
  }
  const byName: unknown[] = []
  for (const module of modules) {
    const sourceFiles = arrayOf(fieldOf(module, 'source_files', []))
    for (const sourceFile of sourceFiles) {
      const normalizedSource = String(sourceFile).replaceAll('\\', '/')
      if ((normalizedSource.split('/').pop() ?? '') === base) {
        byName.push(fieldOf(module, 'module_id', null))
        break
      }
    }
  }
  if (byName.length === 1 && typeof byName[0] === 'string') return byName[0]
  for (const module of modules) {
    const moduleNameRaw = fieldOf(module, 'module_name', '')
    const moduleName = typeof moduleNameRaw === 'string' ? moduleNameRaw.trim() : ''
    if (moduleName !== '' && `/${normalized}`.includes(`/${moduleName}/`)) {
      const moduleId = fieldOf(module, 'module_id', null)
      if (typeof moduleId === 'string') return moduleId
    }
  }
  return null
}

/** Find modules whose headers declare the given symbol. */
function grepSymbolInModuleHeaders(
  symbol: string,
  modules: readonly Record<string, unknown>[],
  repoRoot: string,
): string[] {
  if (symbol === '' || modules.length === 0) return []
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`\\b${escaped}\\b`)
  const hits: string[] = []
  for (const module of modules) {
    const moduleIdRaw = fieldOf(module, 'module_id', null)
    if (typeof moduleIdRaw !== 'string' || moduleIdRaw === '') continue
    const sourceFiles = arrayOf(fieldOf(module, 'source_files', []))
    for (const sourceFile of sourceFiles) {
      const fileName = String(sourceFile)
      if (!fileName.endsWith('.h')) continue
      const path = resolve(repoRoot, fileName)
      if (!existsSync(path)) continue
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch (_error) {
        // Unreadable headers are skipped.
        continue
      }
      if (pattern.test(text)) {
        if (!hits.includes(moduleIdRaw)) hits.push(moduleIdRaw)
        break
      }
    }
  }
  return hits
}

/** Compute classify-fix confidence from category, candidates, and parsed location. */
function deriveFixConfidence(category: string, candidates: readonly string[], parsed: ParsedError): string {
  if (category === 'other') return 'low'
  const hasLocation = parsed.file !== '' && parsed.line > 0
  if (candidates.length === 0) return hasLocation ? 'medium' : 'low'
  if (candidates.length === 1 && hasLocation) return 'high'
  return 'medium'
}

/**
 * Classify one compiler error into category, confidence, candidate modules, and hint.
 * @param error - GCC-style error signature.
 * @param indexFile - optional coding plan INDEX path.
 * @param cwd - workspace root used for relative path resolution.
 * @returns the classify-fix result object.
 */
export function classifyFix(error: string, indexFile?: string, cwd = '.'): Record<string, unknown> {
  const parsed = parseError(error)
  if (parsed === null || parsed.msg === '') {
    const [category, symbol] = classifyMsg(error)
    const hint = FIX_HINT_BY_CATEGORY[category] ?? FIX_HINT_BY_CATEGORY['other'] ?? ''
    const result: Record<string, unknown> = {
      category,
      confidence: 'low',
      candidate_modules: [],
      fix_hint: hint.replaceAll('{symbol}', symbol !== '' ? symbol : '<symbol>'),
      symbol,
      file: '',
      line: 0,
      col: 0,
      msg: error,
      note: 'unable to parse file:line; confidence downgraded to low',
    }
    if ((category === 'undefined_reference' || category === 'implicit_declaration') && symbol !== '') {
      const root = resolve(cwd)
      const indexArg = resolveIndexFile(root, indexFile ?? '')
      if (existsSync(indexArg)) {
        const modules = readIndexModulesForClassify(indexArg)
        const hits = grepSymbolInModuleHeaders(symbol, modules, root)
        if (hits.length > 0) result['candidate_modules'] = hits
      }
    }
    return result
  }

  const [category, symbol] = classifyMsg(parsed.msg)
  const root = resolve(cwd)
  const indexArg = resolveIndexFile(root, indexFile ?? '')
  const modules = existsSync(indexArg) ? readIndexModulesForClassify(indexArg) : []
  const errorModule = modules.length > 0 ? fileToModule(parsed.file, modules) : null
  const candidates: string[] = []

  if ((category === 'undefined_reference' || category === 'implicit_declaration') && symbol !== '') {
    for (const hit of grepSymbolInModuleHeaders(symbol, modules, root)) {
      if (!candidates.includes(hit)) candidates.push(hit)
    }
    if (errorModule !== null && !candidates.includes(errorModule)) candidates.push(errorModule)
  } else if (category === 'undeclared_identifier') {
    if (errorModule !== null) candidates.push(errorModule)
    if (symbol !== '') {
      for (const hit of grepSymbolInModuleHeaders(symbol, modules, root)) {
        if (!candidates.includes(hit)) candidates.push(hit)
      }
    }
  } else if (category === 'header_not_found' && symbol !== '') {
    const base = symbol.split('/').pop() ?? ''
    for (const module of modules) {
      const sourceFiles = arrayOf(fieldOf(module, 'source_files', []))
      for (const sourceFile of sourceFiles) {
        const normalized = String(sourceFile).replaceAll('\\', '/')
        if (normalized.endsWith(`/${base}`) || (normalized.split('/').pop() ?? '') === base) {
          const moduleId = fieldOf(module, 'module_id', null)
          if (typeof moduleId === 'string' && !candidates.includes(moduleId)) candidates.push(moduleId)
          break
        }
      }
    }
    if (errorModule !== null && !candidates.includes(errorModule)) candidates.push(errorModule)
  } else if (errorModule !== null) {
    candidates.push(errorModule)
  }

  const confidence = deriveFixConfidence(category, candidates, parsed)
  const hint = FIX_HINT_BY_CATEGORY[category] ?? FIX_HINT_BY_CATEGORY['other'] ?? ''
  return {
    category,
    confidence,
    candidate_modules: candidates,
    fix_hint: hint.replaceAll('{symbol}', symbol !== '' ? symbol : '<symbol>'),
    symbol,
    file: parsed.file,
    line: parsed.line,
    col: parsed.col,
    msg: parsed.msg,
  }
}

/** Infer a module id from the file path embedded in an error signature. */
function inferModuleIdFromError(errorSignature: string, indexFile: string | undefined, cwd: string): string | null {
  if (errorSignature === '') return null
  const cleaned = errorSignature.replace(/^[A-Za-z]:[/\\]/, '')
  let match = /^([^:]+):\d+:\d+:/.exec(cleaned)
  if (match === null) match = /^(\S+)/.exec(cleaned)
  if (match === null) return null
  const filePath = (match[1] ?? '').replaceAll('\\', '/').replace(/\/+$/, '')
  try {
    const root = resolve(cwd)
    const indexPath = indexFile !== undefined && indexFile !== ''
      ? resolve(root, indexFile)
      : resolveIndexFile(root)
    const modules = readIndexModulesForInfer(indexPath)
    const dirToModule = new Map<string, string>()
    for (const module of modules) {
      const planFileRaw = fieldOf(module, 'plan_file', '')
      const moduleIdRaw = fieldOf(module, 'module_id', '')
      if (typeof planFileRaw !== 'string' || planFileRaw === '') continue
      if (typeof moduleIdRaw !== 'string' || moduleIdRaw === '') continue
      try {
        const planText = readFileSync(resolve(root, planFileRaw), 'utf8')
        let frontmatterText = planText
        if (planText.startsWith('---')) {
          const parts = planText.split('---', 2)
          frontmatterText = parts[1] ?? ''
        }
        const parsedPlan = parseYamlSubset(frontmatterText)
        const planData = isRecord(parsedPlan) ? parsedPlan : {}
        const moduleDirRaw = planData['module_dir']
        const moduleDir = typeof moduleDirRaw === 'string' ? moduleDirRaw : ''
        const dirPath = (moduleDir.split(' ')[0] ?? '').replace(/\/+$/, '').replaceAll('\\', '/')
        if (dirPath !== '') {
          const segments = dirPath.split('/')
          const base = segments[segments.length - 1] ?? ''
          if (base !== '') dirToModule.set(base, moduleIdRaw)
        }
      } catch (_error) {
        // Unreadable plan files are skipped while building the directory map.
        continue
      }
    }
    const parts = filePath.split('/')
    const featuresIndex = parts.indexOf('features')
    if (featuresIndex < 0) return null
    const candidates: string[] = []
    for (let i = featuresIndex + 1; i < parts.length; i += 1) {
      const part = parts[i] ?? ''
      candidates.push(part)
      if (part.includes('.')) {
        const dot = part.lastIndexOf('.')
        if (dot >= 0) candidates.push(part.slice(0, dot))
      }
    }
    for (const candidate of candidates) {
      const found = dirToModule.get(candidate)
      if (found !== undefined) return found
    }
    return null
  } catch (_error) {
    // Missing index or plan data leaves the record unattributed.
    return null
  }
}

/** Infer a module id for any failure type, using source_file as a non-compile fallback. */
function inferModuleIdForRecord(failureRecord: FailureRecord, cwd: string): string | null {
  const signatureRaw = fieldOf(failureRecord, 'error_signature', '')
  const signature = typeof signatureRaw === 'string' ? signatureRaw : ''
  const indexRaw = fieldOf(failureRecord, 'index_file', undefined)
  const indexFile = typeof indexRaw === 'string' ? indexRaw : undefined
  const inferred = inferModuleIdFromError(signature, indexFile, cwd)
  if (inferred !== null) return inferred
  if (failureRecord['failure_type'] === 'compile_error') return null
  const extraContext = recordField(failureRecord, 'extra_context')
  const sourceFileRaw = fieldOf(extraContext, 'source_file', '')
  const sourceFile = typeof sourceFileRaw === 'string' ? sourceFileRaw : ''
  if (sourceFile !== '') return inferModuleIdFromError(sourceFile, indexFile, cwd)
  return null
}

/** Return the (category, symbol) fingerprint used for errors-json and same-type stuck checks. */
function failureFingerprintParts(failureRecord: FailureRecord): [string, string] {
  const failureTypeRaw = fieldOf(failureRecord, 'failure_type', '')
  const failureType = typeof failureTypeRaw === 'string' ? failureTypeRaw : pyText(failureTypeRaw)
  if (failureType === 'protocol_compliance') {
    const extraContext = recordField(failureRecord, 'extra_context')
    const caseId = fieldOf(extraContext, 'case_id', '')
    const field = fieldOf(extraContext, 'field', '')
    const symbol = `${pyText(caseId)}/${pyText(field)}`.replace(/^\/+|\/+$/g, '')
    return ['protocol_compliance', symbol]
  }
  return [failureType, '']
}

/** Build one errors-json entry consumed by mark-fix-round. */
function buildErrorEntry(failureRecord: FailureRecord): Record<string, unknown> {
  const [category, symbol] = failureFingerprintParts(failureRecord)
  const entry: Record<string, unknown> = {
    category,
    candidate_modules: fieldOf(failureRecord, 'candidate_modules', []),
    evidence: fieldOf(failureRecord, 'evidence_files', []),
  }
  const failureTypeRaw = fieldOf(failureRecord, 'failure_type', '')
  const failureType = typeof failureTypeRaw === 'string' ? failureTypeRaw : ''
  if (failureType === 'compile_error') {
    const signatureRaw = fieldOf(failureRecord, 'error_signature', '')
    const signature = typeof signatureRaw === 'string' ? signatureRaw : ''
    entry['file'] = signature.split(':')[0] ?? ''
  } else if (failureType === 'protocol_compliance') {
    const extraContext = recordField(failureRecord, 'extra_context')
    entry['file'] = fieldOf(extraContext, 'source_file', '')
    entry['symbol'] = symbol
  } else {
    entry['file'] = ''
  }
  return entry
}

/** Parse one assertion log line into file, symbol, and line number. */
function parseAssertEvidence(
  assertLine: string,
  involvedFiles: readonly unknown[],
): { file: unknown; symbol: string; line: number } {
  const symbolMatch = ASSERT_SYMBOL_RE.exec(assertLine)
  const fileMatch = ASSERT_FILE_LINE_RE.exec(assertLine)
  const firstInvolved = involvedFiles.length > 0 ? involvedFiles[0] : ''
  if (symbolMatch !== null || fileMatch !== null) {
    const file = fileMatch !== null ? (fileMatch[1] ?? '') : firstInvolved
    const rawSymbol = symbolMatch !== null ? (symbolMatch[1] ?? '') : ''
    const symbol = rawSymbol.trim() || 'assert'
    const line = fileMatch !== null && fileMatch[2] !== undefined ? parseInt(fileMatch[2], 10) : 0
    return { file, symbol, line }
  }
  return { file: firstInvolved, symbol: 'assert', line: 0 }
}

/**
 * Translate an S1 stability JSON file into an errors-json array.
 * @param s1Json - path to s1_stability.json.
 * @param involvedFiles - fallback involved source files.
 * @param output - path of the errors-json file to write.
 * @param cwd - workspace root used for relative path resolution.
 * @returns a summary object, or an `exit_code` object when the input cannot be read.
 */
export function buildS1Errors(
  s1Json: string,
  involvedFiles: readonly string[],
  output: string,
  cwd = '.',
): Record<string, unknown> {
  const s1Path = resolve(cwd, s1Json)
  if (!existsSync(s1Path)) return { exit_code: 2 }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(s1Path, 'utf8'))
  } catch (_error) {
    return { exit_code: 1 }
  }
  if (!isRecord(parsed)) return { exit_code: 1 }

  const crash = recordField(parsed, 'crash')
  const fatal = recordField(parsed, 'fatal')
  const assertHits = arrayOf(fieldOf(parsed, 'assert_hits', []))
  const signatureRaw = fieldOf(crash, 'first_signature', '')
  const signature = typeof signatureRaw === 'string' ? signatureRaw : ''
  const firstLines = arrayOf(fieldOf(fatal, 'first_lines', []))
  const fatalFirst = firstLines.length > 0 ? firstLines[0] : null
  const involvedArg = involvedFiles.join(',')
  const s1Involved = arrayOf(fieldOf(parsed, 'involved_files', []))
  const involved: unknown[] = involvedArg !== '' ? involvedArg.split(',') : s1Involved

  let category = 'stability'
  let lineNo = 0
  let file: unknown
  let symbol: unknown
  const pipeIndex = signature.indexOf('|')
  if (signature !== '' && pipeIndex >= 0) {
    file = signature.slice(0, pipeIndex).trim()
    symbol = signature.slice(pipeIndex + 1).trim()
  } else if (fatalFirst) {
    file = involved.length > 0 ? involved[0] : ''
    symbol = isRecord(fatalFirst) ? fieldOf(fatalFirst, 'keyword', '') : pyText(fatalFirst)
  } else if (assertHits.length > 0) {
    const firstAssert = assertHits[0]
    const assertLineRaw = typeof firstAssert === 'string'
      ? firstAssert
      : isRecord(firstAssert)
        ? fieldOf(firstAssert, 'line', '')
        : pyText(firstAssert)
    const assertLine = typeof assertLineRaw === 'string' ? assertLineRaw : pyText(assertLineRaw)
    const evidence = parseAssertEvidence(assertLine, involved)
    file = evidence.file
    symbol = evidence.symbol
    lineNo = evidence.line
    category = 'assert'
  } else {
    file = involved.length > 0 ? involved[0] : ''
    symbol = 'reset_no_signature'
  }

  const reasons = arrayOf(fieldOf(parsed, 'reasons', []))
  const message = reasons.length > 0
    ? `S1 unstable: ${reasons.map(reason => pyText(reason)).join(',')}`
    : 'S1 unstable'
  const errorsJson = [{ file, line: category === 'assert' ? lineNo : 0, symbol, category, message }]
  const outputPath = resolve(cwd, output)
  mkdirSync(dirname(outputPath), { recursive: true })
  atomicWrite(outputPath, `${jsonDumps(errorsJson, false)}\n`)
  return {
    output,
    errors_count: errorsJson.length,
    file,
    symbol,
    category,
  }
}

/** Load pipeline_state.json, returning an empty ledger when absent or corrupt. */
function loadPipelineState(statePath: string): Record<string, unknown> {
  if (!existsSync(statePath)) {
    return {
      schema: 'pipeline-state/v1',
      generated_at: nowStr(),
      spec_id: '',
      modules: {},
      drift: [],
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`failed to parse ${statePath}: ${message}`)
  }
  if (!isRecord(parsed)) throw new Error(`failed to parse ${statePath}: expected JSON object`)
  return parsed
}

/** Persist pipeline_state.json atomically with a refreshed generated_at timestamp. */
function savePipelineState(statePath: string, state: Record<string, unknown>): void {
  state['generated_at'] = nowStr()
  atomicWrite(statePath, `${jsonDumps(state, false)}\n`)
}

/** Return sorted (file, symbol, category) keys for one fix_history error list. */
function stuckKeys(errors: unknown): string[] {
  const list = arrayOf(errors)
  const keys = new Set<string>()
  for (const error of list) {
    if (!isRecord(error)) continue
    const file = fieldOf(error, 'file', '')
    const symbol = fieldOf(error, 'symbol', '')
    const category = fieldOf(error, 'category', '')
    keys.add(JSON.stringify([file, symbol, category]))
  }
  return [...keys].sort()
}

/**
 * Append one fix round to pipeline_state.json and detect repeated error triples.
 * @param moduleId - module whose fix history is updated.
 * @param roundNum - current fix round number.
 * @param errorsJson - path to the round errors-json file.
 * @param resultFile - path to the worker result markdown file.
 * @param cwd - workspace root used to resolve the batch state file.
 * @returns the mark-fix-round result object, or an `exit_code` object on failure.
 */
export function markFixRound(
  moduleId: string,
  roundNum: number,
  errorsJson: string,
  resultFile: string,
  cwd = '.',
): Record<string, unknown> {
  const root = resolve(cwd)
  let statePath: string
  try {
    statePath = resolveStateFileForWrite(root)
  } catch (_error) {
    // pipeline_state.py reports a missing active batch as exit code 2.
    return { exit_code: 2 }
  }
  const errorsPath = resolve(root, errorsJson)
  if (!existsSync(errorsPath)) return { exit_code: 2 }
  let errorsData: unknown
  try {
    errorsData = JSON.parse(readFileSync(errorsPath, 'utf8'))
  } catch (_error) {
    return { exit_code: 1 }
  }
  let errorsRaw: unknown[]
  if (Array.isArray(errorsData)) {
    errorsRaw = arrayOf(errorsData)
  } else if (isRecord(errorsData)) {
    const nested = errorsData['errors']
    errorsRaw = Array.isArray(nested) ? arrayOf(nested) : [errorsData]
  } else {
    return { exit_code: 1 }
  }
  const normalizedErrors = errorsRaw.filter(isRecord).map(error => ({
    file: fieldOf(error, 'file', ''),
    line: toInt(fieldOf(error, 'line', 0)),
    symbol: fieldOf(error, 'symbol', ''),
    category: fieldOf(error, 'category', 'other'),
  }))

  const resultPath = resultFile === '' ? '' : resolve(root, resultFile)
  const result = resultPath !== '' && existsSync(resultPath) && isFile(resultPath)
    ? loadResultYaml(resultPath)
    : null
  const triggerVp = result !== null ? (result['trigger_vp'] || result['vp_id'] || '') : ''
  const verdict = result !== null ? (result['self_check'] || 'unknown') : 'unknown'

  let state: Record<string, unknown>
  try {
    state = loadPipelineState(statePath)
  } catch (_error) {
    return { exit_code: 1 }
  }
  const rawModules = state['modules']
  const modulesValue: Record<string, unknown> = isRecord(rawModules) ? rawModules : {}
  state['modules'] = modulesValue
  const existing = modulesValue[moduleId]
  if (!isRecord(existing) || Object.keys(existing).length === 0) {
    return {
      module: moduleId,
      error: 'mark-fix-round 拒绝:模块在 state 中不存在,不能凭空创建',
      state_file: statePath,
    }
  }
  const record = existing
  const fixHistory = arrayOf(record['fix_history'])
  const newEntry = {
    round: roundNum,
    trigger_vp: triggerVp,
    errors: normalizedErrors,
    verdict,
    result_file: resultFile === '' ? '.' : normalize(resultFile),
  }
  fixHistory.push(newEntry)
  record['fix_history'] = fixHistory

  let stuck = false
  if (fixHistory.length >= 2) {
    const previous = fixHistory[fixHistory.length - 2]
    const current = fixHistory[fixHistory.length - 1]
    const previousKeys = stuckKeys(isRecord(previous) ? previous['errors'] : [])
    const currentKeys = stuckKeys(isRecord(current) ? current['errors'] : [])
    if (previousKeys.length > 0
      && previousKeys.length === currentKeys.length
      && previousKeys.every((key, index) => key === currentKeys[index])) {
      stuck = true
      record['status'] = 'verify_stuck'
      const warnings = arrayOf(record['warnings'])
      const previousRound = isRecord(previous) ? previous['round'] : ''
      warnings.push(
        `verify_stuck: round ${roundNum} errors identical to round ${pyText(previousRound)} `
        + '(by file+symbol+category)',
      )
      record['warnings'] = warnings
    }
  }
  modulesValue[moduleId] = record
  try {
    savePipelineState(statePath, state)
  } catch (_error) {
    return { exit_code: 1 }
  }
  return {
    module: moduleId,
    round: roundNum,
    errors_count: normalizedErrors.length,
    verdict,
    trigger_vp: triggerVp,
    fix_history_len: fixHistory.length,
    verify_stuck: stuck,
    state_file: statePath,
  }
}

/** Path of the per-result-directory run_state.json file. */
function runStatePath(resultDir: string, cwd: string): string {
  const trimmed = resultDir.replace(/\/+$/, '')
  return resolve(cwd, trimmed, '.spawn', 'run_state.json')
}

/**
 * Read the fix-loop run_state.json, returning an empty object when absent or corrupt.
 * @param resultDir - project task result directory.
 * @param cwd - workspace root used for relative path resolution.
 * @returns the parsed run state object.
 */
export function loadRunState(resultDir: string, cwd = '.'): Record<string, unknown> {
  const path = runStatePath(resultDir, cwd)
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Missing or corrupt run state is treated as empty, matching load_run_state.
    return {}
  }
}

/**
 * Write the fix-loop run_state.json.
 * @param resultDir - project task result directory.
 * @param state - run state object to persist.
 * @param cwd - workspace root used for relative path resolution.
 */
export function saveRunState(resultDir: string, state: Record<string, unknown>, cwd = '.'): void {
  const path = runStatePath(resultDir, cwd)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, jsonDumps(state, false), 'utf8')
}

/**
 * Initialize run_state.json at verification start.
 * @param resultDir - project task result directory.
 * @param tVerifyStart - verification start timestamp.
 * @param mode - fix-loop mode selecting the default hard cap.
 * @param hardCap - optional explicit hard cap override.
 * @param cwd - workspace root used for relative path resolution.
 * @returns the initialized run state object.
 */
export function initRunState(
  resultDir: string,
  tVerifyStart: string,
  mode: FixMode,
  hardCap?: number,
  cwd = '.',
): Record<string, unknown> {
  const cap = hardCap !== undefined ? hardCap : HARD_CAP_DEFAULT[mode]
  const state: Record<string, unknown> = {
    t_verify_start: tVerifyStart,
    mode,
    hard_cap: cap,
    current_round: 0,
    firmware_stale: false,
    user_overrides: [],
  }
  saveRunState(resultDir, state, cwd)
  return state
}

/**
 * Record a user-authorized override in run_state.json and apply it.
 * @param resultDir - project task result directory.
 * @param what - overridden setting name.
 * @param defaultValue - current/default value before the override.
 * @param overrideValue - authorized replacement value.
 * @param reason - authorization reason recorded for audit.
 * @param cwd - workspace root used for relative path resolution.
 * @returns the updated run state object.
 */
export function authorizeOverride(
  resultDir: string,
  what: string,
  defaultValue: unknown,
  overrideValue: unknown,
  reason = '',
  cwd = '.',
): Record<string, unknown> {
  const state = loadRunState(resultDir, cwd)
  const overrides = arrayOf(state['user_overrides'])
  state['user_overrides'] = overrides
  overrides.push({
    what,
    default: defaultValue === undefined ? null : defaultValue,
    override: overrideValue,
    reason,
    authorized_at: nowStr(),
    scope: 'this_run',
  })
  if (what === 'hard_cap') state['hard_cap'] = overrideValue
  saveRunState(resultDir, state, cwd)
  return state
}

/** Convert a CLI override string to an integer when possible. */
function coerceOverride(value: string): number | string {
  const trimmed = value.trim()
  if (/^[+-]?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed)
    if (Number.isSafeInteger(parsed)) return parsed
  }
  return value
}

/** Build one prompt_params object for a spawn entry. */
function promptParamsFor(
  failureRecord: FailureRecord,
  fixContext: Record<string, unknown>,
  roundNum: number,
  mode: FixMode,
): Record<string, unknown> {
  return {
    fix_context: fixContext,
    previous_failures: fieldOf(failureRecord, 'evidence_files', []),
    baseline_action: 'evolve',
    max_tasks: 1,
    fix_round: roundNum,
    mode,
  }
}

/**
 * Build Agent-tool spawn parameters for every failure record.
 * @param failureRecords - failure records for the current round.
 * @param mode - fix-loop mode.
 * @param roundNum - current fix round number.
 * @param cwd - workspace root used for relative path resolution.
 * @returns one spawn parameter object per candidate module, or an unattributed record.
 */
export function buildSpawnParams(
  failureRecords: readonly FailureRecord[],
  mode: FixMode,
  roundNum: number,
  cwd = '.',
): Record<string, unknown>[] {
  const spawnList: Record<string, unknown>[] = []
  for (const failureRecord of failureRecords) {
    const fixContext = buildFixContext(failureRecord)
    if (failureRecord['failure_type'] === 'compile_error') {
      const signatureRaw = fieldOf(failureRecord, 'error_signature', '')
      const signature = typeof signatureRaw === 'string' ? signatureRaw : ''
      const indexRaw = fieldOf(failureRecord, 'index_file', undefined)
      const indexFile = typeof indexRaw === 'string' ? indexRaw : undefined
      const classifyResult = classifyFix(signature, indexFile, cwd)
      if (Object.hasOwn(classifyResult, 'confidence')) {
        fixContext['confidence'] = classifyResult['confidence']
      }
    }

    let candidateModules = arrayOf(failureRecord['candidate_modules'])
      .filter((item): item is string => typeof item === 'string')
    if (candidateModules.length === 0) {
      const inferred = inferModuleIdForRecord(failureRecord, cwd)
      if (inferred !== null) candidateModules = [inferred]
    }

    if (candidateModules.length > 0) {
      for (const moduleId of candidateModules) {
        spawnList.push({
          module_id: moduleId,
          subagent_type: 'yxspec-coding-worker',
          description: `fix ${moduleId} round ${roundNum}`,
          prompt_params: promptParamsFor(failureRecord, fixContext, roundNum, mode),
        })
      }
    } else {
      spawnList.push({
        module_id: null,
        subagent_type: 'yxspec-coding-worker',
        description: `fix <unattributed> round ${roundNum}`,
        attribution_failed: true,
        failure_type: fieldOf(failureRecord, 'failure_type', ''),
        error_signature: fieldOf(failureRecord, 'error_signature', ''),
        prompt_params: promptParamsFor(failureRecord, fixContext, roundNum, mode),
      })
    }
  }
  return spawnList
}

/**
 * Process one round of worker results: write errors-json, mark fix rounds, and decide next action.
 * @param workerResults - worker result objects from the round.
 * @param failureRecords - failure records that produced the round.
 * @param roundNum - current fix round number.
 * @param _indexFile - current coding plan INDEX path (retained for API compatibility).
 * @param resultDir - project task result directory.
 * @param mode - fix-loop mode.
 * @param cwd - workspace root used for relative path resolution.
 * @returns passed/failed/stuck modules, same-type stuck markers, next action, and run-state summary.
 */
export function processRoundResults(
  workerResults: readonly Record<string, unknown>[],
  failureRecords: readonly FailureRecord[],
  roundNum: number,
  _indexFile: string,
  resultDir: string,
  mode: FixMode,
  cwd = '.',
): Record<string, unknown> {
  const passed: string[] = []
  const failed: string[] = []
  const stuck: string[] = []
  const errorsJsonPath = `${resultDir.replace(/\/+$/, '')}/round${roundNum}_errors.json`
  const errorsJsonResolved = resolve(cwd, errorsJsonPath)
  const hasS1 = mode === 'verify_fix'
    && failureRecords.some(failureRecord => failureRecord['failure_type'] === 's1_unstable')
  if (hasS1) {
    for (const failureRecord of failureRecords) {
      if (failureRecord['failure_type'] !== 's1_unstable') continue
      const evidence = arrayOf(failureRecord['evidence_files'])
      if (evidence.length === 0) {
        throw new Error('s1_unstable failure_record requires evidence_files')
      }
      const firstEvidence = evidence[0]
      const s1Json = typeof firstEvidence === 'string' ? firstEvidence : String(firstEvidence)
      const extraContext = recordField(failureRecord, 'extra_context')
      const involvedFiles = arrayOf(fieldOf(extraContext, 'involved_files', []))
        .filter((item): item is string => typeof item === 'string')
      buildS1Errors(s1Json, involvedFiles, errorsJsonPath, cwd)
    }
  } else {
    const errorsArray = failureRecords.map(failureRecord => buildErrorEntry(failureRecord))
    writeFileSync(errorsJsonResolved, jsonDumps(errorsArray, true), 'utf8')
  }

  for (const workerResult of workerResults) {
    const moduleIdRaw = workerResult['module_id']
    if (typeof moduleIdRaw !== 'string') throw new Error('worker result missing module_id')
    const moduleId = moduleIdRaw
    if (workerResult['self_check'] === 'passed') passed.push(moduleId)
    else failed.push(moduleId)
    const resultFileRaw = fieldOf(workerResult, 'result_file', '')
    const resultFile = typeof resultFileRaw === 'string' ? resultFileRaw : ''
    const markResult = markFixRound(moduleId, roundNum, errorsJsonPath, resultFile, cwd)
    if (markResult['verify_stuck'] === true) stuck.push(moduleId)
  }

  let sameTypeStuck: string[] = []
  if (roundNum >= 2 && resultDir !== '') {
    const previousRound = roundNum - 1
    const previousErrorsPath = resolve(
      cwd,
      resultDir.replace(/\/+$/, ''),
      `round${previousRound}_errors.json`,
    )
    if (existsSync(previousErrorsPath)) {
      try {
        const previousData: unknown = JSON.parse(readFileSync(previousErrorsPath, 'utf8'))
        if (Array.isArray(previousData)) {
          const previousPairs = new Map<string, [string, string]>()
          for (const entry of arrayOf(previousData)) {
            if (!isRecord(entry)) continue
            const categoryRaw = entry['category']
            if (!categoryRaw) continue
            const category = pyText(categoryRaw)
            const symbol = pyText(fieldOf(entry, 'symbol', ''))
            const key = JSON.stringify([category, symbol])
            if (!previousPairs.has(key)) previousPairs.set(key, [category, symbol])
          }
          const currentKeys = new Set<string>()
          for (const failureRecord of failureRecords) {
            if (!failureRecord['failure_type']) continue
            const [category, symbol] = failureFingerprintParts(failureRecord)
            currentKeys.add(JSON.stringify([category, symbol]))
          }
          if (previousPairs.size > 0
            && [...previousPairs.keys()].every(key => currentKeys.has(key))) {
            sameTypeStuck = [...previousPairs.values()]
              .map(([category, symbol]) => (symbol !== '' ? `${category}/${symbol}` : category))
              .sort()
          }
        }
      } catch (_error) {
        // Malformed or unreadable previous errors files are ignored.
        void _error
      }
    }
  }

  const runState = loadRunState(resultDir, cwd)
  const storedCap = runState['hard_cap']
  const hardCap = typeof storedCap === 'number' && storedCap !== 0
    ? storedCap
    : HARD_CAP_DEFAULT[mode]
  runState['current_round'] = roundNum
  saveRunState(resultDir, runState, cwd)

  let nextAction: string
  if (sameTypeStuck.length > 0) nextAction = 'halt_stuck_same_type'
  else if (stuck.length > 0) nextAction = 'halt_stuck'
  else if (failed.length === 0) nextAction = 'all_passed'
  else if (roundNum >= hardCap) nextAction = 'halt_max_rounds'
  else nextAction = 'continue'

  return {
    passed_modules: passed,
    failed_modules: failed,
    stuck_modules: stuck,
    same_type_stuck: sameTypeStuck,
    next_action: nextAction,
    hard_cap: hardCap,
    user_overrides: fieldOf(runState, 'user_overrides', []),
    errors_json_path: errorsJsonPath,
  }
}

/**
 * Write module state by invoking the coding-state-transition skill script.
 * @param moduleId - module whose state transitions.
 * @param status - target status.
 * @param kwargs - transition flags forwarded as CLI arguments.
 * @param cwd - workspace root used to locate the transition script and resolve paths.
 * @returns the transition script exit code.
 */
export function writeStateViaB(
  moduleId: string,
  status: string,
  kwargs: Record<string, unknown>,
  cwd = '.',
): number {
  const root = resolve(cwd)
  const candidates = [
    resolve(root, '.claude', 'skills', 'coding-state-transition', 'scripts', 'transition.py'),
    resolve(root, 'project', 'traceability', 'mounts', 'scripts', 'transition.py'),
    resolve(root, '.agents', 'skills', 'coding-state-transition', 'scripts', 'transition.py'),
  ]
  const script = candidates.find(candidate => existsSync(candidate)) ?? candidates[0] ?? ''
  const command = [script, '--module', moduleId, '--to', status]
  for (const [key, value] of Object.entries(kwargs)) {
    if (key === 'commit_files') command.push('--commit-files', String(value))
    else if (key === 'commit_prefix') command.push('--commit-prefix', String(value))
    else if (key === 'commit_message_body') command.push('--commit-message-body', String(value))
    else if (key === 'mark_success' && value) command.push('--mark-success')
    else if (key === 'mark_verified' && value) command.push('--mark-verified')
    else if (key === 'mark_review_failed' && value) command.push('--mark-review-failed')
    else if (key === 'mark_review_cleared' && value) command.push('--mark-review-cleared')
    else if (key === 'enable_review_gate' && value) command.push('--enable-review-gate')
    else if (key === 'source_files') command.push('--source-files', String(value))
    else if (key === 'no_time_stamp' && value) command.push('--no-time-stamp')
    else if (key === 'index_file') command.push('--index-file', String(value))
    else command.push('--extra-field', `${key}=${String(value)}`)
  }
  return runPythonSubprocess(command, 120, { cwd: root }).rc
}

/**
 * Run the CLI-compatible fix-loop orchestrator action.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON or error lines, and structured result data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const cwd = resolve(ctx.cwd)
  try {
    const mode = args.mode
    let indexFile = args.indexFile ?? ''
    if (indexFile === '') indexFile = resolveIndexFile(cwd)

    if (args.action === 'init-run-state') {
      if (!args.tVerifyStart) {
        lines.push('ERROR: --t-verify-start required for init-run-state')
        return { exitCode: 1, output: lines.join('\n') }
      }
      const state = initRunState(args.resultDir, args.tVerifyStart, mode, args.hardCap, cwd)
      return { exitCode: 0, output: jsonDumps(state, false), data: state }
    }

    if (args.action === 'authorize-override') {
      if (!args.what || args.override === undefined) {
        lines.push('ERROR: --what and --override required for authorize-override')
        return { exitCode: 1, output: lines.join('\n') }
      }
      const current = loadRunState(args.resultDir, cwd)[args.what]
      const state = authorizeOverride(
        args.resultDir,
        args.what,
        current,
        coerceOverride(args.override),
        args.reason ?? '',
        cwd,
      )
      return { exitCode: 0, output: jsonDumps(state, false), data: state }
    }

    if (!args.failureRecordsJson) {
      lines.push('ERROR: --failure-records-json required for this action')
      return { exitCode: 1, output: lines.join('\n') }
    }
    if (args.round === undefined) {
      lines.push('ERROR: --round required for this action')
      return { exitCode: 1, output: lines.join('\n') }
    }
    const failureRecordsRaw: unknown = JSON.parse(
      readFileSync(resolve(cwd, args.failureRecordsJson), 'utf8'),
    )
    if (!Array.isArray(failureRecordsRaw)) throw new Error('failure_records must be a JSON array')
    const failureRecords = arrayOf(failureRecordsRaw).filter(isRecord)

    if (args.action === 'build-spawn-params') {
      const spawnList = buildSpawnParams(failureRecords, mode, args.round, cwd)
      return { exitCode: 0, output: jsonDumps(spawnList, false), data: spawnList }
    }

    if (!args.workerResultsJson) {
      lines.push('ERROR: --worker-results-json required for process-results')
      return { exitCode: 1, output: lines.join('\n') }
    }
    const workerResultsRaw: unknown = JSON.parse(
      readFileSync(resolve(cwd, args.workerResultsJson), 'utf8'),
    )
    if (!Array.isArray(workerResultsRaw)) throw new Error('worker_results must be a JSON array')
    const workerResults = arrayOf(workerResultsRaw).filter(isRecord)
    const result = processRoundResults(
      workerResults,
      failureRecords,
      args.round,
      indexFile,
      args.resultDir,
      mode,
      cwd,
    )
    return { exitCode: 0, output: jsonDumps(result, false), data: result }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(`ERROR: ${message}`)
    return { exitCode: 1, output: lines.join('\n') }
  }
}
