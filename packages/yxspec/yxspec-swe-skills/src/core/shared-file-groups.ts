/**
 * Find files touched by two or more module plans and report the conflicting
 * module groups that must not be spawned in the same batch.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/shared-file-groups
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Scalar value produced by the plan-frontmatter YAML subset parser. */
export type YamlScalar = string | number | boolean | null

/** Value produced by the plan-frontmatter YAML subset parser. */
export type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue }

const INDEX_TABLE_COLS = [
  '模块ID', '模块名', '类型', 'baseline_action', 'arch_anchor',
  '计划文件', '任务数', 'blocking', 'advisory', '状态',
  'plan_start', 'plan_done_at', 'coding_start', 'coding_done_at',
  'verify_start', 'verify_done_at', '备注',
]
const INDEX_COL_TO_KEY: Record<string, string> = {
  模块ID: 'module_id',
  模块名: 'module_name',
  类型: 'type',
  baseline_action: 'baseline_action',
  arch_anchor: 'arch_anchor',
  计划文件: 'plan_file',
  任务数: 'task_count',
  blocking: 'blocking_unresolved',
  advisory: 'advisory_unresolved',
  状态: 'status',
  plan_start: 'plan_start',
  plan_done_at: 'plan_done_at',
  coding_start: 'coding_start',
  coding_done_at: 'coding_done_at',
  verify_start: 'verify_start',
  verify_done_at: 'verify_done_at',
  备注: 'notes',
}

/** Frontmatter fields read from a coding-plan index. */
export interface IndexDocument {
  /** Top-level `spec_id`. */
  spec_id: unknown
  /** Top-level `arch_file`. */
  arch_file: unknown
  /** Top-level `srs_file`. */
  srs_file: unknown
  /** Top-level `if_file`. */
  if_file: unknown
  /** Top-level `project_path`. */
  project_path: unknown
  /** Top-level `current_coding_batch`. */
  current_coding_batch: unknown
  /** Top-level `current_cr_id`. */
  current_cr_id: unknown
  /** Module rows from frontmatter or the Markdown table fallback. */
  modules: Record<string, YamlValue>[]
}

/** One tokenized YAML line. */
interface YamlLine {
  indent: number
  content: string
}

/** Mutable parser cursor. */
interface ParserState {
  lines: YamlLine[]
  index: number
}

/* jscpd:ignore-start -- Python-compatible repr helper. */

/** Render a string as Python `repr` does. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = ''
    for (const character of value) {
      const code = character.codePointAt(0) ?? 0
      if (character === '\\') out += '\\\\'
      else if (character === quote) out += `\\${quote}`
      else if (character === '\n') out += '\\n'
      else if (character === '\r') out += '\\r'
      else if (character === '\t') out += '\\t'
      else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
      else out += character
    }
    return `${quote}${out}${quote}`
  }
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return ''
}

/* jscpd:ignore-end */

/** Tokenize YAML text into indentation-trimmed non-comment lines. */
function tokenizeYaml(text: string): YamlLine[] {
  const lines: YamlLine[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const indentMatch = /^ */.exec(line)
    const indent = indentMatch === null ? 0 : indentMatch[0].length
    lines.push({ indent, content: line.slice(indent) })
  }
  return lines
}

/** Remove a YAML inline comment outside quotes. */
function stripInlineComment(value: string): string {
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

/** Split a mapping line into key and value at the first top-level `: `. */
function splitKeyValue(content: string): { key: string; value: string } | null {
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

/** Split flow-collection content at top-level commas. */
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

/** Decode a double-quoted YAML scalar body. */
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
    } else if (escape === '/') out += '/'
    else if (escape === '"' || escape === '\\' || escape === ' ') out += escape
    else out += escape
  }
  return out
}

/** Parse one YAML scalar or flow value. */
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
      const pair = splitKeyValue(item.trim())
      if (pair === null) continue
      const key = yamlKeyText(parseFlowValue(pair.key))
      out[key] = parseFlowValue(pair.value)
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

/** Convert a parsed YAML keyside value into key text. */
function yamlKeyText(value: YamlValue): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return ''
  return JSON.stringify(value)
}

/** Parse a mapping value that follows `key:` in a block. */
function parseValueAfterKey(state: ParserState, rawValue: string, keyIndent: number): YamlValue {
  const valueText = stripInlineComment(rawValue).trim()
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

/** Parse consecutive mapping keys into an existing object. */
function parseMappingInto(state: ParserState, indent: number, out: Record<string, YamlValue>): void {
  while (state.index < state.lines.length) {
    const line = state.lines[state.index]
    if (line === undefined || line.indent !== indent) break
    if (line.content === '-' || line.content.startsWith('- ')) break
    const pair = splitKeyValue(line.content)
    if (pair === null) {
      state.index += 1
      continue
    }
    state.index += 1
    const key = yamlKeyText(parseFlowValue(pair.key))
    out[key] = parseValueAfterKey(state, pair.value, indent)
  }
}

/** Parse a YAML block mapping. */
function parseMapping(state: ParserState, indent: number): Record<string, YamlValue> {
  const out: Record<string, YamlValue> = {}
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
    const pair = splitKeyValue(trimmed)
    if (pair !== null) {
      const itemIndent = indent + prefixLen
      const entry: Record<string, YamlValue> = {}
      const key = yamlKeyText(parseFlowValue(pair.key))
      entry[key] = parseValueAfterKey(state, pair.value, itemIndent)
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

/** Parse either a block mapping or sequence at one indentation level. */
function parseBlock(state: ParserState, indent: number): YamlValue {
  const line = state.lines[state.index]
  if (line === undefined) return null
  if (line.content === '-' || line.content.startsWith('- ')) return parseSequence(state, indent)
  return parseMapping(state, indent)
}

/**
 * Parse the YAML subset used by coding-plan frontmatter and index headers.
 * @param text - YAML text without `---` delimiters.
 * @returns parsed mapping, sequence, scalar, or null when empty.
 */
export function parseYamlDocument(text: string): YamlValue {
  const lines = tokenizeYaml(text)
  if (lines.length === 0) return null
  const state: ParserState = { lines, index: 0 }
  const first = lines[0]
  return parseBlock(state, first?.indent ?? 0)
}

/**
 * Type guard for a parsed YAML mapping.
 * @param value - parsed YAML value.
 * @returns true when the value is a mapping record.
 */
export function isYamlRecord(value: YamlValue | undefined): value is Record<string, YamlValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert the index markdown header into parseable YAML text. */
function indexHeaderToYaml(headerText: string): string {
  const out: string[] = []
  let inModulesBlock = false
  for (const line of headerText.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      out.push(line)
      continue
    }
    if (trimmed.startsWith('#') && !inModulesBlock) continue
    if (trimmed.startsWith('|')) continue
    out.push(line)
    if (line.startsWith('modules:')) {
      inModulesBlock = true
    } else if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('-')) {
      inModulesBlock = false
    }
  }
  return out.join('\n')
}

/** Derive module rows from the legacy Markdown module table. */
function deriveIndexFromTable(text: string): Record<string, YamlValue>[] {
  const rows: Record<string, YamlValue>[] = []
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
      const cells = line.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
      if (cells.length < INDEX_TABLE_COLS.length) continue
      const row: Record<string, YamlValue> = {}
      INDEX_TABLE_COLS.forEach((column, index) => {
        const key = INDEX_COL_TO_KEY[column] ?? column
        row[key] = cells[index] ?? ''
      })
      rows.push(row)
    }
  }
  return rows
}

/**
 * Parse a coding-plan index document into frontmatter fields and module rows.
 * @param text - index Markdown text.
 * @returns parsed index document.
 */
export function parseIndexDocument(text: string): IndexDocument {
  const normalized = text.replace(/\r\n?/g, '\n')
  const marker = /^## /m.exec(normalized)
  const headerText = marker === null ? normalized : normalized.slice(0, marker.index)
  const parsed = parseYamlDocument(indexHeaderToYaml(headerText))
  const data = isYamlRecord(parsed) ? parsed : {}
  const modulesValue = data['modules']
  let modules: Record<string, YamlValue>[] = []
  if (Array.isArray(modulesValue) && modulesValue.length > 0) {
    modules = modulesValue.filter((item): item is Record<string, YamlValue> => isYamlRecord(item))
  } else {
    modules = deriveIndexFromTable(normalized)
  }
  return {
    spec_id: data['spec_id'],
    arch_file: data['arch_file'],
    srs_file: data['srs_file'],
    if_file: data['if_file'],
    project_path: data['project_path'],
    current_coding_batch: data['current_coding_batch'],
    current_cr_id: data['current_cr_id'],
    modules,
  }
}

/** Fallback regex extraction of `target_files` block-list items. */
function loadTargetFilesRegex(fm: string): Set<string> {
  const files = new Set<string>()
  let inTargetFiles = false
  for (const line of fm.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('target_files:')) {
      inTargetFiles = true
      continue
    }
    if (!inTargetFiles) continue
    if (trimmed.startsWith('- ')) {
      const value = trimmed.slice(2).trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '')
      if (value.length > 0) files.add(value)
    } else if (trimmed.length > 0 && !trimmed.startsWith('-')) {
      inTargetFiles = false
    }
  }
  return files
}

/** Read the sorted union of `tasks[].target_files` from a plan frontmatter. */
function loadTargetFiles(planPath: string): string[] {
  if (!existsSync(planPath)) return []
  let text: string
  try {
    text = readFileSync(planPath, 'utf8').replace(/\r\n?/g, '\n')
  } catch (_error) {
    // Unreadable plans contribute no target files.
    return []
  }
  let fm = ''
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3)
    fm = end === -1 ? '' : text.slice(3, end)
  }
  if (fm.length === 0) return []
  try {
    const parsed = parseYamlDocument(fm)
    if (!isYamlRecord(parsed)) return []
    const files = new Set<string>()
    const tasks = parsed['tasks']
    if (Array.isArray(tasks)) {
      for (const task of tasks) {
        if (!isYamlRecord(task)) continue
        const targetFiles = task['target_files']
        if (!Array.isArray(targetFiles)) continue
        for (const file of targetFiles) {
          if (typeof file === 'string' && file.trim().length > 0) files.add(file.trim())
        }
      }
    }
    return [...files].sort()
  } catch (_error) {
    // Malformed YAML falls back to the regex target_files scanner.
    return [...loadTargetFilesRegex(fm)].sort()
  }
}

/** Model-facing description of the shared-file group scanner. */
export const description = 'Scan module-plan target_files and report files shared by two or more '
  + 'modules together with the conflicting module set that must not be spawned in one batch.'

/** Operation parameters mirroring the original `shared_file_groups.py` CLI flags. */
export const parameters = {
  indexFile: {
    type: 'string',
    description: 'Coding-plan INDEX path (default project/tasks/coding-plan/coding-plan-index.md).',
  },
  modules: {
    type: 'array',
    items: { type: 'string' },
    description: 'Module IDs to inspect; comma-separated tokens are also accepted.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Scan module plans and emit shared-file conflict groups as JSON.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, optional warning plus JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const indexFile = args.indexFile === undefined || args.indexFile === ''
    ? 'project/tasks/coding-plan/coding-plan-index.md'
    : args.indexFile
  const indexPath = resolve(cwd, indexFile)
  let indexText: string
  try {
    indexText = readFileSync(indexPath, 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message, data: { error: message } }
  }
  const index = parseIndexDocument(indexText)
  const planByMid = new Map<string, string | undefined>()
  for (const module of index.modules) {
    const mid = module['module_id']
    if (typeof mid !== 'string') continue
    const plan = module['plan_file']
    planByMid.set(mid, typeof plan === 'string' ? plan : undefined)
  }

  const modFiles = new Map<string, string[]>()
  const unknownModules: string[] = []
  for (const token of args.modules ?? []) {
    for (const part of token.split(',')) {
      const mid = part.trim()
      if (mid.length === 0) continue
      const planFile = planByMid.get(mid)
      if (planFile === undefined || planFile === '' || !existsSync(resolve(cwd, planFile))) {
        unknownModules.push(mid)
        continue
      }
      const files = loadTargetFiles(resolve(cwd, planFile))
      if (files.length > 0) modFiles.set(mid, files)
    }
  }

  const warning = unknownModules.length > 0
    ? `warning: modules not in INDEX or plan_file missing: ${pyRepr([...new Set(unknownModules)].sort())}`
    : ''

  const fileToMods = new Map<string, Set<string>>()
  for (const [mid, files] of modFiles) {
    for (const file of files) {
      let bucket = fileToMods.get(file)
      if (bucket === undefined) {
        bucket = new Set<string>()
        fileToMods.set(file, bucket)
      }
      bucket.add(mid)
    }
  }

  const sharedEntries: [string, string[]][] = []
  const conflictSet = new Set<string>()
  for (const [file, mods] of fileToMods) {
    if (mods.size < 2) continue
    const sortedMods = [...mods].sort()
    sharedEntries.push([file, sortedMods])
    for (const mod of sortedMods) conflictSet.add(mod)
  }
  const result = {
    shared_files: Object.fromEntries(sharedEntries),
    unknown_modules: [...new Set(unknownModules)].sort(),
    conflict_modules: [...conflictSet].sort(),
    hint: 'conflict_modules 内共享同一文件的模块不得同批并行 spawn（见 SKILL.md 7.7）',
  }
  const json = JSON.stringify(result, null, 2)
  const output = warning.length > 0 ? `${warning}\n${json}` : json
  return { exitCode: 0, output, data: result }
}
