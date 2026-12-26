/**
 * Plan and coding-plan index frontmatter I/O, task/status gates, unresolved
 * resolution handling, and the shared YAML-subset/atomic-write helpers used by
 * the other core modules.
 *
 * Merged from `plan_io.py` across yxspec-swe-coding-do (base superset),
 * yxspec-swe-coding-plan (identical to base), yxspec-swe-coding-verify (older
 * subset: no short SWR id normalization, no task_blockers, simpler summary
 * truncation) and yxspec-swe-coding-verify-pc (base + `safe_subset_yaml` /
 * `read_plan_frontmatter` helpers).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/plan-io
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A parsed YAML/JSON object mapping. */
export type YamlRecord = Record<string, unknown>

/** Frozen YXSpec exit codes shared by the converted skill scripts. */
export const ExitCode = {
  SUCCESS: 0,
  INVALID_ARGS: 1,
  FILE_NOT_FOUND: 2,
  TASK_TYPE_MISMATCH: 3,
  TASKS_PENDING_ON_DONE: 4,
  IMPL_STATUS_MISSING: 5,
  SWR_COVERAGE_GAP: 6,
  BASELINE_FROZEN_VIOLATION: 7,
  BASELINE_DRIFT_VIOLATION: 8,
  FOLLOWUP_BLOCKLIST_VIOLATION: 9,
  INTEGRATION_TASK_MISSING: 10,
  UPSTREAM_APIS_MISSING: 11,
  PLAN_LINT_VIOLATION: 12,
  DONE_ASSERT_VIOLATION: 13,
} as const

/** One frozen exit-code value. */
export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

/** Base error carrying the process-style exit code used by the original script. */
export class ScriptExitError extends Error {
  /** Exit code the original script returned for this failure. */
  readonly exitCode: ExitCodeValue

  constructor(message: string, exitCode: ExitCodeValue = ExitCode.INVALID_ARGS, name = 'ScriptExitError') {
    super(message)
    this.name = name
    this.exitCode = exitCode
  }
}

/** `write-task-status` `--expect-type` disagreed with the target task type (exit 3). */
export class TaskTypeMismatch extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.TASK_TYPE_MISMATCH, 'TaskTypeMismatch') }
}

/** Writing `status=done` while plan tasks remain unfinished (exit 4). */
export class TasksPendingOnDone extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.TASKS_PENDING_ON_DONE, 'TasksPendingOnDone') }
}

/** Invalid INDEX status or illegal status transition (exit 1). */
export class InvalidIndexStatus extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INVALID_ARGS, 'InvalidIndexStatus') }
}

/** Business tasks fail to cover the plan's `swrs[]` (exit 6). */
export class SWRCoverageGap extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.SWR_COVERAGE_GAP, 'SWRCoverageGap') }
}

/** Evolve plan misses `baseline_frozen` or references no baseline symbol (exit 7). */
export class BaselineFrozenViolation extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.BASELINE_FROZEN_VIOLATION, 'BaselineFrozenViolation') }
}

/** Reverse `baseline_drift` condition is not calibrated (exit 8). */
export class BaselineDriftViolation extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.BASELINE_DRIFT_VIOLATION, 'BaselineDriftViolation') }
}

/** `done_check` hits a follow-up TODO literal blocklist entry (exit 9). */
export class FollowupBlocklistViolation extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.FOLLOWUP_BLOCKLIST_VIOLATION, 'FollowupBlocklistViolation') }
}

/** APP-layer plan lacks an integration assembly task (exit 10). */
export class IntegrationTaskMissing extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INTEGRATION_TASK_MISSING, 'IntegrationTaskMissing') }
}

/** Plan lacks `upstream_apis` and has no explicit exemption (exit 11). */
export class UpstreamApisMissing extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.UPSTREAM_APIS_MISSING, 'UpstreamApisMissing') }
}

/** `done_assert` symbols are not present in `target_files` (exit 13). */
export class DoneAssertViolation extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.DONE_ASSERT_VIOLATION, 'DoneAssertViolation') }
}

/** Write rejected a forbidden field or alias (exit 1). */
export class AliasFieldViolation extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INVALID_ARGS, 'AliasFieldViolation') }
}

/** Plan frontmatter misses schema-required fields (exit 1). */
export class PlanFrontmatterIncomplete extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INVALID_ARGS, 'PlanFrontmatterIncomplete') }
}

/** Input file missing or unreadable (exit 2). */
export class PlanFileNotFoundError extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.FILE_NOT_FOUND, 'FileNotFoundError') }
}

/** Unexpected parse/runtime failure (exit 1). */
export class PlanRuntimeError extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INVALID_ARGS, 'RuntimeError') }
}

/** Python `KeyError` stringification wraps the message in quotes (exit 1). */
export class PlanKeyError extends ScriptExitError {
  constructor(message: string) { super(pyRepr(message), ExitCode.INVALID_ARGS, 'KeyError') }
}

/** Python `ValueError` (exit 1). */
export class PlanValueError extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INVALID_ARGS, 'ValueError') }
}

/** Python `FileExistsError` (exit 1 when uncaught). */
export class PlanFileExistsError extends ScriptExitError {
  constructor(message: string) { super(message, ExitCode.INVALID_ARGS, 'FileExistsError') }
}

/**
 * Whitespace-collapsed value as Python `str(value or '').strip()` would render it.
 * @param value - value to stringify.
 * @returns Python-style string form.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch (_error) {
      // Unserializable objects have no faithful Python repr here.
      return ''
    }
  }
  return ''
}

/**
 * Python-style `repr` for the value kinds found in plan/frontmatter data.
 * @param value - value to repr.
 * @returns Python-style representation.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replace(/'/g, "\\'")}'`
  }
  return pyStr(value)
}

/**
 * Python truthiness for the values the scripts inspect.
 * @param value - value to test.
 * @returns Python truth value.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'bigint') return value !== 0n
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Whether a value is a non-array object record.
 * @param value - value to test.
 * @returns true when the value is a plain object record.
 */
export function isRecord(value: unknown): value is YamlRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Format the current local time as `YYYY-MM-DD HH:MM:SS`.
 * @returns formatted local timestamp.
 */
export function nowStr(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Context needed for path resolution in exported library helpers. */
export interface PathOptions {
  /** Base directory used to resolve relative paths; defaults to `process.cwd()`. */
  rootDir?: string
}

/** Resolve a path against an explicit root or the process working directory. */
function resolveAgainst(path: string, rootDir?: string): string {
  if (isAbsolute(path)) return path
  return resolve(rootDir ?? process.cwd(), path)
}

/** Message text from an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------------- */
/* YAML subset parser and emitter                                            */
/* ------------------------------------------------------------------------- */

/** One physical YAML line with its indentation and trimmed content. */
interface YamlLine {
  raw: string
  indent: number
  trimmed: string
}

/** Mutable cursor over the parsed YAML lines. */
interface YamlState {
  index: number
}

/** Count leading spaces on a raw line. */
function countIndent(raw: string): number {
  let i = 0
  while (raw[i] === ' ') i += 1
  return i
}

/** Whether a line is blank or a whole-line comment. */
function isIgnorable(line: YamlLine): boolean {
  return line.trimmed === '' || line.trimmed.startsWith('#')
}

/** Skip blank and comment lines. */
function skipIgnorable(lines: readonly YamlLine[], state: YamlState): void {
  while (state.index < lines.length) {
    const line = lines[state.index]
    if (line === undefined || !isIgnorable(line)) break
    state.index += 1
  }
}

/** Whether a line starts a block sequence item. */
function isSequenceStart(line: YamlLine): boolean {
  return line.trimmed === '-' || line.trimmed.startsWith('- ')
}

/** Split top-level comma-separated flow content. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (quote !== null) {
      if (quote === '"' && ch === '\\') { i += 1; continue }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '[' || ch === '{') depth += 1
    else if (ch === ']' || ch === '}') depth -= 1
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

/** Remove an unquoted ` #` inline comment. */
function stripInlineComment(input: string): string {
  let quote: string | null = null
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? ''
    if (quote !== null) {
      if (quote === '"' && ch === '\\') { i += 1; continue }
      if (ch === quote) {
        if (quote === "'" && input[i + 1] === "'") i += 1
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(input[i - 1] ?? ''))) return input.slice(0, i)
  }
  return input
}

/** Decode a JSON/YAML double-quoted scalar body. */
function unescapeDoubleQuoted(text: string): string {
  let output = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (ch !== '\\') { output += ch; continue }
    i += 1
    const escape = text[i] ?? ''
    if (escape === 'n') output += '\n'
    else if (escape === 'r') output += '\r'
    else if (escape === 't') output += '\t'
    else if (escape === 'b') output += '\b'
    else if (escape === 'f') output += '\f'
    else if (escape === '0') output += '\0'
    else if (escape === 'v') output += '\v'
    else if (escape === 'x') {
      const hex = text.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        output += String.fromCharCode(parseInt(hex, 16))
        i += 2
      } else output += 'x'
    } else if (escape === 'u') {
      const hex = text.slice(i + 1, i + 5)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        output += String.fromCharCode(parseInt(hex, 16))
        i += 4
      } else output += 'u'
    } else if (escape === 'U') {
      const hex = text.slice(i + 1, i + 9)
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        output += String.fromCodePoint(parseInt(hex, 16))
        i += 8
      } else output += 'U'
    } else if (escape === '\n') {
      // Escaped line break: the break and following indentation are ignored.
      while (text[i + 1] === ' ' || text[i + 1] === '\t') i += 1
    } else output += escape
  }
  return output
}

/** Parse a YAML scalar, inline sequence, or inline mapping. */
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
    const object: YamlRecord = {}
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
  if (/^0x[0-9a-fA-F]+$/.test(text)) return Number.parseInt(text.slice(2), 16)
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    const number = Number(text)
    if (Number.isFinite(number)) return number
  }
  return text
}

/** Split a YAML mapping line into an unquoted key and raw value text. */
function splitKeyValue(text: string): { key: string; rest: string } | undefined {
  let quote: string | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (quote !== null) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1
        else quote = null
      } else if (quote === '"' && ch === '\\') {
        i += 1
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1] ?? ''))) break
    if (ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1] ?? ''))) {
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

/** Whether a quoted flow scalar closes on this physical line. */
function quoteClosed(text: string, quote: "'" | '"'): boolean {
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (quote === '"' && ch === '\\') { i += 1; continue }
    if (ch === quote) {
      if (quote === "'" && text[i + 1] === "'") { i += 1; continue }
      return true
    }
  }
  return false
}

/** Read a scalar value, folding continued lines from PyYAML output. */
function readScalarValue(
  rest: string,
  lines: readonly YamlLine[],
  state: YamlState,
  keyIndent: number,
): unknown {
  if (rest.startsWith("'") || rest.startsWith('"')) {
    const quote = rest.startsWith("'") ? "'" : '"'
    if (!quoteClosed(rest, quote)) {
      let combined = rest
      let blankPending = false
      while (state.index < lines.length) {
        const line = lines[state.index]
        if (line === undefined) break
        state.index += 1
        if (line.trimmed === '') { blankPending = true; continue }
        combined += blankPending ? `\n${line.trimmed}` : ` ${line.trimmed}`
        blankPending = false
        if (quoteClosed(combined.slice(1), quote)) break
      }
      return parseScalar(combined)
    }
    return parseScalar(rest)
  }
  if ((rest.startsWith('[') && !rest.includes(']'))
    || (rest.startsWith('{') && !rest.includes('}'))) {
    let combined = rest
    let depth = 0
    let quote: string | null = null
    const scan = (text: string) => {
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i] ?? ''
        if (quote !== null) {
          if (quote === '"' && ch === '\\') { i += 1; continue }
          if (ch === quote) quote = null
          continue
        }
        if (ch === "'" || ch === '"') { quote = ch; continue }
        if (ch === '[' || ch === '{') depth += 1
        else if (ch === ']' || ch === '}') depth -= 1
      }
    }
    scan(rest)
    while (depth > 0 && state.index < lines.length) {
      const line = lines[state.index]
      if (line === undefined) break
      state.index += 1
      combined += ` ${line.trimmed}`
      scan(line.trimmed)
    }
    return parseScalar(combined)
  }
  // Plain scalar continuation lines (PyYAML wraps long plain scalars).
  let combined = rest
  let blankPending = false
  while (state.index < lines.length) {
    const line = lines[state.index]
    if (line === undefined) break
    if (line.trimmed === '') {
      // Look ahead: a blank line is only part of this scalar when a deeper
      // continuation follows; otherwise leave it for the block parser.
      const next = lines[state.index + 1]
      if (next === undefined || next.indent <= keyIndent || isIgnorable(next)) break
      blankPending = true
      state.index += 1
      continue
    }
    if (line.indent <= keyIndent || isSequenceStart(line)) break
    if (line.trimmed.startsWith('#')) break
    if (splitKeyValue(line.trimmed) !== undefined) break
    combined += blankPending ? `\n${line.trimmed}` : ` ${line.trimmed}`
    blankPending = false
    state.index += 1
  }
  return parseScalar(combined)
}

/** Assign one mapping entry, including nested blocks and block scalars. */
function assignKeyValue(
  object: YamlRecord,
  key: string,
  rest: string,
  lines: readonly YamlLine[],
  state: YamlState,
  keyIndent: number,
): void {
  if (rest === '') {
    skipIgnorable(lines, state)
    const next = lines[state.index]
    if (next !== undefined
      && (next.indent > keyIndent || (next.indent === keyIndent && isSequenceStart(next)))) {
      object[key] = parseBlock(lines, state, next.indent)
      return
    }
    object[key] = null
    return
  }
  if (['|', '>', '|-', '>-', '|+', '>+'].includes(rest)) {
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
    while (block.length > 0 && block[block.length - 1] === '') block.pop()
    let text: string
    if (rest.startsWith('>')) {
      text = ''
      for (const part of block) {
        if (part === '') text += '\n'
        else text += (text === '' || text.endsWith('\n') ? '' : ' ') + part
      }
    } else {
      text = block.join('\n')
    }
    if (!rest.endsWith('-') && !rest.startsWith('|-') && !rest.startsWith('>-') && text !== '') {
      text += '\n'
    }
    object[key] = text
    return
  }
  object[key] = readScalarValue(rest, lines, state, keyIndent)
}

/** Parse a YAML mapping block at the requested indentation. */
function parseMapping(lines: readonly YamlLine[], state: YamlState, indent: number): YamlRecord {
  const object: YamlRecord = {}
  while (true) {
    skipIgnorable(lines, state)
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
function parseSequence(lines: readonly YamlLine[], state: YamlState, indent: number): unknown[] {
  const items: unknown[] = []
  while (true) {
    skipIgnorable(lines, state)
    const line = lines[state.index]
    if (line === undefined || line.indent !== indent || !isSequenceStart(line)) break
    const rest = line.trimmed === '-' ? '' : line.trimmed.slice(2).trimStart()
    state.index += 1
    if (rest === '') {
      skipIgnorable(lines, state)
      const next = lines[state.index]
      if (next !== undefined && next.indent > indent) items.push(parseBlock(lines, state, next.indent))
      else items.push(null)
      continue
    }
    const entry = splitKeyValue(rest)
    if (entry === undefined) {
      items.push(readScalarValue(rest, lines, state, indent))
      continue
    }
    const object: YamlRecord = {}
    const keyIndent = indent + 2
    assignKeyValue(object, entry.key, entry.rest, lines, state, keyIndent)
    skipIgnorable(lines, state)
    const next = lines[state.index]
    if (next !== undefined && next.indent > indent && !isSequenceStart(next)) {
      const more = parseMapping(lines, state, next.indent)
      for (const [k, v] of Object.entries(more)) object[k] = v
    }
    items.push(object)
  }
  return items
}

/** Parse a YAML block at the requested indentation. */
function parseBlock(lines: readonly YamlLine[], state: YamlState, indent: number): unknown {
  skipIgnorable(lines, state)
  const line = lines[state.index]
  if (line === undefined || line.indent < indent) return null
  if (isSequenceStart(line)) return parseSequence(lines, state, line.indent)
  return parseMapping(lines, state, line.indent)
}

/**
 * Parse the YAML subset used by planning frontmatter, index headers, and result files.
 * @param text - YAML text.
 * @returns parsed mapping, sequence, or scalar value.
 */
export function parseYamlSubset(text: string): unknown {
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines: YamlLine[] = normalized.split('\n').map(raw => ({
    raw,
    indent: countIndent(raw),
    trimmed: raw.trim(),
  }))
  const state: YamlState = { index: 0 }
  skipIgnorable(lines, state)
  const first = lines[state.index]
  if (first === undefined) return null
  return parseBlock(lines, state, first.indent)
}

/** Quote a YAML scalar when plain style would be ambiguous. */
function yamlScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '.nan'
    if (!Number.isFinite(value)) return value > 0 ? '.inf' : '-.inf'
    return String(value)
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return quoteYamlString(value)
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch (_error) {
      return 'null'
    }
  }
  return 'null'
}

/** Render a string as a plain or double-quoted YAML scalar. */
function quoteYamlString(text: string): string {
  if (text === '') return "''"
  if (/^\s|\s$/.test(text)) return JSON.stringify(text)
  if (/[\u0000-\u001f\u007f]/.test(text)) return JSON.stringify(text)
  if (/^(?:~|null|true|false|yes|no|on|off|y|n)$/i.test(text)) return JSON.stringify(text)
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return JSON.stringify(text)
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(text)) return JSON.stringify(text)
  if (text.includes(':') || text.includes('#') || /[[\]{},]/.test(text)) return JSON.stringify(text)
  return text
}

/** Render a mapping key, quoting when needed. */
function yamlKey(key: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(key) && !/^(?:~|null|true|false|yes|no|on|off|y|n)$/i.test(key)) return key
  return JSON.stringify(key)
}

/** Dump a mapping block at the given indentation. */
function dumpMapping(object: YamlRecord, indent: number): string {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const [key, value] of Object.entries(object)) {
    const k = yamlKey(key)
    if (Array.isArray(value)) {
      if (value.length === 0) lines.push(`${pad}${k}: []`)
      else {
        lines.push(`${pad}${k}:`)
        lines.push(dumpSequence(value, indent))
      }
    } else if (isRecord(value)) {
      if (Object.keys(value).length === 0) lines.push(`${pad}${k}: {}`)
      else {
        lines.push(`${pad}${k}:`)
        lines.push(dumpMapping(value, indent + 2))
      }
    } else {
      lines.push(`${pad}${k}: ${yamlScalar(value)}`)
    }
  }
  return lines.join('\n')
}

/** Dump a sequence block at the given indentation. */
function dumpSequence(items: readonly unknown[], indent: number): string {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const item of items) {
    if (Array.isArray(item)) {
      if (item.length === 0) lines.push(`${pad}- []`)
      else {
        lines.push(`${pad}-`)
        lines.push(dumpSequence(item, indent + 2))
      }
    } else if (isRecord(item)) {
      const entries = Object.entries(item)
      if (entries.length === 0) { lines.push(`${pad}- {}`); continue }
      entries.forEach(([key, value], index) => {
        const prefix = index === 0 ? `${pad}- ` : `${pad}  `
        const k = yamlKey(key)
        if (Array.isArray(value)) {
          if (value.length === 0) lines.push(`${prefix}${k}: []`)
          else {
            lines.push(`${prefix}${k}:`)
            lines.push(dumpSequence(value, indent + 2))
          }
        } else if (isRecord(value)) {
          if (Object.keys(value).length === 0) lines.push(`${prefix}${k}: {}`)
          else {
            lines.push(`${prefix}${k}:`)
            lines.push(dumpMapping(value, indent + 4))
          }
        } else {
          lines.push(`${prefix}${k}: ${yamlScalar(value)}`)
        }
      })
    } else {
      lines.push(`${pad}- ${yamlScalar(item)}`)
    }
  }
  return lines.join('\n')
}

/**
 * Serialize a value with PyYAML-compatible block style and Unicode text.
 * @param value - value to serialize.
 * @returns block-style YAML text.
 */
export function yamlDump(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : dumpSequence(value, 0)
  if (isRecord(value)) return Object.keys(value).length === 0 ? '{}' : dumpMapping(value, 0)
  return yamlScalar(value)
}

/** Regex matching the standard `---` frontmatter block. */
const PLAN_FM_DASHED = /^---\s*\n([\s\S]*?)\n---\s*$/m
/** Regex matching a fenced ```yaml block. */
const PLAN_FM_FENCED = /```yaml\s*\n([\s\S]*?)\n```/

/** Find the frontmatter block, preferring `---` over a fenced YAML block. */
function findFrontmatterBlock(text: string): RegExpExecArray | null {
  return PLAN_FM_DASHED.exec(text) ?? PLAN_FM_FENCED.exec(text)
}

/**
 * Extract the frontmatter YAML mapping from a plan or INDEX markdown text.
 * Mirrors `extract_frontmatter_yaml`.
 * @param text - markdown or YAML text.
 * @returns parsed mapping, or null when absent/malformed or not a mapping.
 */
export function extractFrontmatterYaml(text: string): YamlRecord | null {
  const match = findFrontmatterBlock(text)
  if (match === null) return null
  try {
    const parsed = parseYamlSubset(match[1] ?? '')
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    // Malformed YAML is reported as absent, matching PyYAML error handling.
    return null
  }
}

/**
 * Parse a safe YAML subset into a mapping (`safe_subset_yaml` behavior from
 * the verify-pc variant).
 * @param text - YAML text.
 * @returns parsed mapping, or null when the root is not a mapping.
 */
export function safeSubsetYaml(text: string): YamlRecord | null {
  try {
    const parsed = parseYamlSubset(text)
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    // Malformed YAML is treated as absent.
    return null
  }
}

/**
 * Read a plan file's frontmatter mapping (`read_plan_frontmatter` behavior
 * from the verify-pc variant).
 * @param planFile - plan markdown path.
 * @param options - optional root directory for relative paths.
 * @returns frontmatter mapping, or null when absent/unreadable.
 */
export function readPlanFrontmatter(planFile: string, options?: PathOptions): YamlRecord | null {
  try {
    const text = readTextFile(resolveAgainst(planFile, options?.rootDir), planFile)
    return extractFrontmatterYaml(text)
  } catch (_error) {
    // Missing or unreadable plan files have no frontmatter.
    return null
  }
}

/* ------------------------------------------------------------------------- */
/* Atomic write and file locking                                             */
/* ------------------------------------------------------------------------- */

const RETRYABLE_RENAME = new Set(['EACCES', 'EPERM'])

/**
 * Atomically replace a UTF-8 text file through a same-directory temp file.
 * @param path - target path.
 * @param text - content to write.
 */
export function atomicWriteText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'w')
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, path)
        return
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : ''
        if (!RETRYABLE_RENAME.has(code) || attempt >= 5) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt)
      }
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch (_error) { /* descriptor already closed */ }
    }
    try { unlinkSync(tmp) } catch (_error) { /* temp file may not exist */ }
    throw error
  }
}

/**
 * Run a synchronous callback while holding the sidecar lock for `path`.
 * Lock location matches the Python helper: `<dir>/.<name>.lock`.
 * @param path - target resource path.
 * @param fn - callback protected by the lock.
 * @returns the callback result.
 */
export function withFileLock<T>(path: string, fn: () => T): T {
  const lockPath = join(dirname(path), `.${basename(path)}.lock`)
  mkdirSync(dirname(lockPath), { recursive: true })
  const acquire = (): number => {
    for (;;) {
      try {
        return openSync(lockPath, 'wx')
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : ''
        if (code !== 'EEXIST') throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
  }
  const fd = acquire()
  try {
    return fn()
  } finally {
    try { closeSync(fd) } catch (_error) { /* descriptor already closed */ }
    try { unlinkSync(lockPath) } catch (_error) { /* lock was already removed */ }
  }
}

/**
 * Whether a path exists as a regular file.
 * @param path - filesystem path.
 * @returns true when the path is a regular file.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Whether a path exists as a directory.
 * @param path - filesystem path.
 * @returns true when the path is a directory.
 */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Read a UTF-8 text file, mapping ENOENT to the script's exit code 2.
 * @param path - filesystem path to read.
 * @param displayPath - path shown in the error message.
 * @returns file text.
 */
export function readTextFile(path: string, displayPath = path): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT') {
      throw new PlanFileNotFoundError(`[Errno 2] No such file or directory: '${displayPath}'`)
    }
    throw new PlanFileNotFoundError(errorText(error))
  }
}

/* ------------------------------------------------------------------------- */
/* Plan file constants                                                       */
/* ------------------------------------------------------------------------- */

/** Task summary table header emitted in plan markdown. */
export const SUMMARY_HEADER = '| 状态 | 任务ID | 任务名称 | SWR 数 | 类型 |'
/** Task summary table separator row. */
export const SUMMARY_SEP = '|------|--------|----------|--------|------|'

/** Task-list heading matcher (emoji/status-word optional). */
const TASK_TITLE_RE = /^### (?:[⬜🔄✅❌]\s+)?(?:[A-Za-z]+\s+)?(TASK-[\p{L}\p{N}_-]+)\s+(.+?)\s*$/gmu

/** Legacy summary-table row matcher. */
const SUMMARY_ROW_RE = /^\|\s*(?:[⬜🔄✅❌]\s*)?(\w+)?\s*\|\s*(TASK-[\p{L}\p{N}_-]+)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\w+)\s*\|/gmu

/** Status-to-icon mapping used in derived markdown views. */
export const STATUS_ICON: Readonly<Record<string, string>> = {
  pending: '⬜',
  planned: '📝',
  coding: '🔄',
  partial_done: '◐',
  done: '✅',
  failed: '❌',
  blocked: '⛔',
  skipped: '⏭️',
  verified: '🏁',
}

/** Statuses accepted by `write-task-status`. */
export const VALID_TASK_STATUS = new Set(['pending', 'coding', 'done', 'failed', 'blocked'])

/** Task types accepted by `--expect-type`. */
export const VALID_TASK_TYPES = ['business'] as const

/** Statuses allowed in a coding-plan INDEX module row. */
export const INDEX_STATUS_VALUES = new Set([
  'planned', 'coding', 'partial_done', 'done',
  'done_with_blocked_tasks', 'failed', 'blocked',
  'verified', 'verify_stuck', 'review_failed', 'review_cleared',
  'archived',
])

/** Previous statuses accepted when writing `verified` / `verify_stuck`. */
export const VERIFIED_PREV_ALLOWED = new Set([
  'done', 'done_with_blocked_tasks', 'verified', 'verify_stuck',
])

/** Previous statuses accepted when archiving a module row. */
export const ARCHIVED_PREV_ALLOWED = new Set(
  [...INDEX_STATUS_VALUES].filter(status => status !== 'archived'),
)

/** Unresolved severity that blocks the plan gate. */
export const SEVERITY_BLOCKING = 'blocking'

/** Column order for the derived INDEX markdown table. */
export const INDEX_TABLE_COLS = [
  '模块ID', '模块名', '类型', 'baseline_action', 'arch_anchor',
  '计划文件', '任务数', 'blocking', 'advisory', '状态',
  'plan_start', 'plan_done_at', 'coding_start', 'coding_done_at',
  'verify_start', 'verify_done_at', '备注',
] as const

/** Index table column name to frontmatter key mapping. */
export const INDEX_COL_TO_KEY: Readonly<Record<string, string>> = {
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

/** INDEX v2 schema identifier. */
export const INDEX_SCHEMA_V2 = 'coding-plan-index/v2'
/** Plan v2 schema identifier. */
export const PLAN_SCHEMA_V2 = 'coding-plan/v2'

/**
 * Normalize a path string the way `str(Path(path))` does on this platform.
 * @param path - raw path.
 * @returns normalized path text.
 */
export function normalizePath(path: string): string {
  return normalize(path)
}

/**
 * Escape a literal string for use inside a regular expression.
 * @param text - literal text.
 * @returns regex-escaped text.
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/* ------------------------------------------------------------------------- */
/* Field alias / forbidden-field configuration                               */
/* ------------------------------------------------------------------------- */

interface AliasConfig {
  aliases: Record<string, string>
  forbidden_fields: string[]
}

/** Canonical alias configuration used when `schemas/plan_aliases.json` is absent. */
const DEFAULT_ALIAS_CONFIG: AliasConfig = {
  aliases: { common_task_refs: 'common_deps' },
  forbidden_fields: [
    'mdg_file',
    'mdg_status',
    'mdg_unresolved_summary',
    'protocol_docs_quality',
  ],
}

/** Load the alias/forbidden-field configuration from candidate schema paths. */
function loadAliasConfig(rootDir?: string): AliasConfig {
  const base = rootDir ?? process.cwd()
  const candidates = [
    resolve(base, 'schemas', 'plan_aliases.json'),
    resolve(base, 'scripts', 'schemas', 'plan_aliases.json'),
    resolve(base, 'project', 'tasks', 'coding-plan', 'schemas', 'plan_aliases.json'),
  ]
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
      if (!isRecord(parsed)) continue
      const aliases: Record<string, string> = {}
      if (isRecord(parsed.aliases)) {
        for (const [key, value] of Object.entries(parsed.aliases)) {
          if (typeof value === 'string') aliases[key] = value
        }
      }
      const forbidden = Array.isArray(parsed.forbidden_fields)
        ? parsed.forbidden_fields.filter((item): item is string => typeof item === 'string')
        : []
      return { aliases, forbidden_fields: forbidden }
    } catch (_error) {
      // Malformed config falls back to the canonical embedded configuration.
      void _error
    }
  }
  return DEFAULT_ALIAS_CONFIG
}

/**
 * Reject writes carrying a registered alias or forbidden frontmatter field.
 * @param fields - fields being written.
 * @param source - caller name used in the error message.
 * @param options - optional root directory for schema lookup.
 */
export function enforceNoAliasOrForbidden(fields: YamlRecord, source = 'write', options?: PathOptions): void {
  const config = loadAliasConfig(options?.rootDir)
  const usedAliases = Object.keys(fields).filter(key => Object.hasOwn(config.aliases, key)).sort()
  const forbidden = new Set(config.forbidden_fields)
  const usedForbidden = Object.keys(fields).filter(key => forbidden.has(key)).sort()
  if (usedAliases.length > 0 || usedForbidden.length > 0) {
    throw new AliasFieldViolation(
      `${source} rejected: forbidden_field_or_alias `
      + `aliases=${pyRepr(usedAliases)} forbidden=${pyRepr(usedForbidden)}. `
      + '请运行 migrate_plan_aliases.py 自动迁移，'
      + '或参见 schemas/plan_aliases.json 了解当前别名表。',
    )
  }
}

/* ------------------------------------------------------------------------- */
/* Plan file loading and task status updates                                 */
/* ------------------------------------------------------------------------- */

/** Result of loading a plan file and locating its frontmatter text span. */
export interface LoadedPlan {
  /** Full file text. */
  text: string
  /** Parsed frontmatter mapping, or null when the file has no YAML block. */
  data: YamlRecord | null
  /** Start index of the YAML body in `text`, or null without frontmatter. */
  yStart: number | null
  /** End index of the YAML body in `text`, or null without frontmatter. */
  yEnd: number | null
}

/**
 * Load a plan file and locate its frontmatter YAML block.
 * @param planFile - plan markdown path.
 * @param options - optional root directory for relative paths.
 * @returns text, parsed data, and the YAML span.
 */
export function loadPlan(planFile: string, options?: PathOptions): LoadedPlan {
  const text = readTextFile(resolveAgainst(planFile, options?.rootDir), planFile)
  const match = findFrontmatterBlock(text)
  if (match === null) return { text, data: null, yStart: null, yEnd: null }
  const raw = match[1] ?? ''
  const prefix = /^(?:---|```yaml)\s*\n/.exec(match[0])?.[0].length ?? 0
  const start = match.index + prefix
  const end = start + raw.length
  let parsed: unknown
  try {
    parsed = parseYamlSubset(raw)
  } catch (error) {
    throw new PlanRuntimeError(errorText(error))
  }
  const data: YamlRecord = isRecord(parsed) ? parsed : {}
  return { text, data, yStart: start, yEnd: end }
}

/** Derive a minimal task array from a legacy markdown summary table. */
function deriveTasksFromMarkdown(text: string): YamlRecord[] {
  const tasks: YamlRecord[] = []
  SUMMARY_ROW_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SUMMARY_ROW_RE.exec(text)) !== null) {
    let status = (match[1] ?? 'pending').trim()
    if (!VALID_TASK_STATUS.has(status)) status = 'pending'
    const name = (match[3] ?? '').trim()
    tasks.push({
      task_id: match[2] ?? '',
      name,
      status,
      type: (match[5] ?? '').trim(),
      swr_count: Number.parseInt(match[4] ?? '0', 10),
    })
  }
  return tasks
}

/**
 * Read plan tasks, falling back to the legacy markdown summary table.
 * @param planFile - plan markdown path.
 * @param options - optional root directory for relative paths.
 * @returns legacy flag and task array.
 */
export function readTasks(planFile: string, options?: PathOptions): { legacy: boolean; tasks: YamlRecord[] } {
  const { text, data } = loadPlan(planFile, options)
  if (data === null) {
    throw new PlanRuntimeError(`plan file has no \`\`\`yaml frontmatter block: ${planFile}`)
  }
  const tasks = data.tasks
  if (Array.isArray(tasks) && tasks.length > 0) {
    return { legacy: false, tasks: tasks.filter(isRecord) }
  }
  return { legacy: true, tasks: deriveTasksFromMarkdown(text) }
}

/** Options for {@link writeTaskStatus}. */
export interface WriteTaskStatusOptions extends PathOptions {
  /** Timestamp to record; defaults to now. */
  ts?: string
  /** Additional fields merged into the target task. */
  extraFields?: YamlRecord
  /** Expected task type; mismatch fails with exit code 3. */
  expectType?: string
  /** Source root used for the `done_assert` gate on status `done`. */
  sourceRoot?: string
}

/**
 * Update one task's status and derived markdown views.
 * @param planFile - plan markdown path.
 * @param taskId - target task id.
 * @param status - new status.
 * @param options - timestamp, extra fields, and gate options.
 * @returns the updated task record.
 */
export function writeTaskStatus(
  planFile: string,
  taskId: string,
  status: string,
  options?: WriteTaskStatusOptions,
): YamlRecord {
  if (!VALID_TASK_STATUS.has(status)) {
    throw new PlanValueError(
      `invalid status ${pyRepr(status)}; expected one of ${pyRepr([...VALID_TASK_STATUS].sort())}`,
    )
  }
  if (options?.expectType !== undefined && !(VALID_TASK_TYPES as readonly string[]).includes(options.expectType)) {
    throw new PlanValueError(
      `invalid --expect-type ${pyRepr(options.expectType)}; expected one of ${pyRepr([...VALID_TASK_TYPES])}`,
    )
  }
  const ts = options?.ts || nowStr()

  const loaded = loadPlan(planFile, options)
  const { text, data, yStart, yEnd } = loaded
  if (data === null || yStart === null || yEnd === null) {
    throw new PlanRuntimeError(`plan file has no \`\`\`yaml frontmatter block: ${planFile}`)
  }

  if (!Array.isArray(data.tasks) || data.tasks.length === 0) {
    data.tasks = deriveTasksFromMarkdown(text)
  }
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  const target = tasks.find((item): item is YamlRecord =>
    isRecord(item) && item.task_id === taskId)
  if (target === undefined) {
    throw new PlanKeyError(`task_id ${pyRepr(taskId)} not found in ${planFile}`)
  }

  if (options?.expectType !== undefined) {
    const actualType = target.type === undefined ? 'business' : target.type
    if (actualType !== options.expectType) {
      throw new TaskTypeMismatch(
        `task_type_mismatch: task_id=${taskId} actual=${pyStr(actualType)} `
        + `expected=${options.expectType}`,
      )
    }
  }

  if (status === 'done' && options?.sourceRoot) {
    const missing = validateDoneAssert(target, options.sourceRoot, options)
    if (missing.length > 0) {
      const targetFiles = Array.isArray(target.target_files) ? target.target_files : []
      throw new DoneAssertViolation(
        `done_assert_violation: task_id=${taskId} 符号未落在 `
        + `target_files=${pyStr(targetFiles)} 源码中: ${pyStr(missing)}`,
      )
    }
  }

  target.status = status
  if (status === 'coding') {
    if (!Object.hasOwn(target, 'started_at')) target.started_at = ts
  } else if (status === 'done' || status === 'failed') {
    if (!Object.hasOwn(target, 'started_at')) target.started_at = ts
    target.finished_at = ts
  }
  if (options?.extraFields !== undefined) {
    for (const [key, value] of Object.entries(options.extraFields)) target[key] = value
  }
  data.last_updated = ts

  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  newText = refreshPlanMarkdown(newText, tasks)
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  return target
}

/**
 * Rewrite the task summary table rows and task-list heading icons.
 * @param text - plan markdown text.
 * @param tasks - task records.
 * @returns updated plan text.
 */
export function refreshPlanMarkdown(text: string, tasks: readonly YamlRecord[]): string {
  const pat = new RegExp(
    `${escapeRegExp(SUMMARY_HEADER)}\\n${escapeRegExp(SUMMARY_SEP)}\\n((?:\\|.*\\n)+)`,
  )
  const match = pat.exec(text)
  if (match !== null) {
    const rows: string[] = []
    for (const task of tasks) {
      const status = task.status === undefined ? 'pending' : pyStr(task.status)
      const icon = STATUS_ICON[status] ?? '⬜'
      const tid = task.task_id === undefined ? '' : pyStr(task.task_id)
      const name = task.name === undefined ? '' : pyStr(task.name)
      const swrN = Array.isArray(task.swr_ids)
        ? task.swr_ids.length
        : (task.swr_count === undefined ? 0 : task.swr_count)
      const type = task.type === undefined ? '' : pyStr(task.type)
      rows.push(`| ${icon} ${status} | ${tid} | ${name} | ${pyStr(swrN)} | ${type} |`)
    }
    const rowStart = match.index + match[0].indexOf(match[1] ?? '')
    const rowEnd = rowStart + (match[1] ?? '').length
    text = text.slice(0, rowStart) + rows.join('\n') + '\n' + text.slice(rowEnd)
  }

  TASK_TITLE_RE.lastIndex = 0
  text = text.replace(TASK_TITLE_RE, (whole: string, tid: string, name: string) => {
    const task = tasks.find(item => item.task_id === tid)
    if (task === undefined) return whole
    const status = task.status === undefined ? 'pending' : pyStr(task.status)
    const icon = STATUS_ICON[status] ?? '⬜'
    return `### ${icon} ${tid} ${name}`
  })
  return text
}

/* ------------------------------------------------------------------------- */
/* Task validation gates                                                     */
/* ------------------------------------------------------------------------- */

const SW_SUFFIX_RE = /(SWR-[A-Z]+-\d{4})$/

/**
 * Normalize a fully qualified SWR id to its short `SWR-…-NNNN` form.
 * @param sid - SWR id in short or fully qualified form.
 * @returns normalized id (or the original value when it does not match).
 */
export function shortSwrId(sid: unknown): unknown {
  const match = SW_SUFFIX_RE.exec(pyStr(sid))
  return match === null ? sid : (match[1] ?? sid)
}

/** Extract the plan's own SWR ids from `swrs[]`, skipping `co-impl` entries. */
function readPlanSwrSet(planData: unknown): { ids: Set<string>; error: string | null } {
  if (!isRecord(planData)) return { ids: new Set(), error: 'plan_data_not_mapping' }
  const swrs = planData.swrs
  if (!Array.isArray(swrs)) return { ids: new Set(), error: null }
  const ids = new Set<string>()
  for (const swr of swrs) {
    if (isRecord(swr)) {
      if (swr.role === 'co-impl') continue
      if (pyTruthy(swr.id)) ids.add(pyStr(swr.id))
    } else if (typeof swr === 'string') {
      ids.add(swr)
    }
  }
  return { ids, error: null }
}

/**
 * Validate gate 4: business tasks must cover the plan's `swrs[]`.
 * @param planData - parsed plan frontmatter.
 * @returns coverage status and counts.
 */
export function validateSwrCoverage(planData: unknown): YamlRecord {
  if (!isRecord(planData)) return { status: 'skipped', reason: 'no_plan_data' }
  const { ids: planSwrs, error } = readPlanSwrSet(planData)
  if (error !== null) return { status: 'skipped', reason: error }
  if (planSwrs.size === 0) return { status: 'skipped', reason: 'plan_swrs_empty', plan_total: 0 }

  const normalizedPlan = new Set([...planSwrs].map(id => pyStr(shortSwrId(id))))
  const tasks = Array.isArray(planData.tasks) ? planData.tasks : []
  const bizSwrUnion = new Set<string>()
  for (const task of tasks) {
    if (!isRecord(task)) continue
    const taskType = task.type === undefined ? 'business' : task.type
    if (taskType !== 'business') continue
    const ids = task.swr_ids ?? []
    if (!Array.isArray(ids)) continue
    for (const sid of ids) {
      if (typeof sid === 'string') bizSwrUnion.add(pyStr(shortSwrId(sid)))
    }
  }

  const gap = [...normalizedPlan].filter(id => !bizSwrUnion.has(id)).sort()
  const covered = [...normalizedPlan].filter(id => bizSwrUnion.has(id)).length
  return {
    status: gap.length > 0 ? 'gap' : 'ok',
    plan_total: normalizedPlan.size,
    covered_count: covered,
    gap_count: gap.length,
    gap_ids: gap,
  }
}

const _IDENT_RE = /^[A-Za-z_][A-Za-z_0-9]*$/

/**
 * Collect every symbol name named by `baseline_frozen`.
 * @param planData - parsed plan frontmatter.
 * @returns set of symbol names.
 */
export function collectBaselineSymbols(planData: unknown): Set<string> {
  const names = new Set<string>()
  const bf = isRecord(planData) ? planData.baseline_frozen : undefined
  if (!isRecord(bf)) return names
  const addName = (value: unknown) => {
    if (pyTruthy(value)) names.add(pyStr(value))
  }
  const listOf = (key: string): unknown[] => {
    const value = bf[key]
    return Array.isArray(value) ? value : []
  }
  for (const entry of listOf('public_apis')) {
    if (isRecord(entry)) addName(entry.name)
  }
  for (const entry of listOf('public_structs')) {
    if (!isRecord(entry)) continue
    addName(entry.name)
    const fields = Array.isArray(entry.fields) ? entry.fields : []
    for (const field of fields) if (typeof field === 'string') names.add(field)
  }
  for (const entry of listOf('public_enums')) {
    if (!isRecord(entry)) continue
    addName(entry.name)
    const values = Array.isArray(entry.values) ? entry.values : []
    for (const value of values) if (typeof value === 'string') names.add(value)
  }
  for (const entry of listOf('module_decl')) {
    if (!isRecord(entry)) continue
    for (const key of ['create_module_id_macro', 'init_fn', 'start_fn', 'uninit_fn']) {
      if (typeof entry[key] === 'string') names.add(entry[key])
    }
  }
  return names
}

/**
 * Collect baseline symbols plus contracts declared elsewhere in the plan
 * frontmatter (id contract, shared types, PP enums, cross-module/upstream APIs).
 * @param planData - parsed plan frontmatter.
 * @returns set of declared symbol names.
 */
export function collectPlanDeclaredSymbols(planData: unknown): Set<string> {
  const names = collectBaselineSymbols(planData)
  if (!isRecord(planData)) return names
  const records = (key: string): YamlRecord[] => {
    const value = planData[key]
    return Array.isArray(value) ? value.filter(isRecord) : []
  }
  for (const entry of records('id_contract')) {
    const macro = entry.module_id_macro
    if (typeof macro === 'string' && _IDENT_RE.test(macro)) names.add(macro)
  }
  for (const entry of records('shared_type_contract')) {
    const raw = entry.name
    if (typeof raw !== 'string') continue
    for (const part of raw.split(/\s*\/\s*/)) {
      const token = part.trim()
      if (token !== '' && _IDENT_RE.test(token)) names.add(token)
    }
  }
  for (const entry of records('pp_additions')) {
    const value = entry.enum_name
    if (typeof value === 'string' && _IDENT_RE.test(value)) names.add(value)
  }
  for (const entry of records('cross_module_api_contract')) {
    const fn = entry.function
    if (typeof fn === 'string') {
      const trimmed = fn.trim()
      if (trimmed !== '' && _IDENT_RE.test(trimmed)) names.add(trimmed)
    }
  }
  for (const entry of records('upstream_apis')) {
    const fn = entry.function
    if (typeof fn === 'string') {
      const trimmed = fn.trim()
      if (trimmed !== '' && _IDENT_RE.test(trimmed)) names.add(trimmed)
    }
  }
  return names
}

/**
 * Verify that every `done_assert` symbol appears in the task's `target_files`.
 * @param task - task record with `done_assert` and `target_files`.
 * @param sourceRoot - source root the target files are relative to.
 * @param options - optional root directory for relative paths.
 * @returns missing symbol names (empty when all are present or skipped).
 */
export function validateDoneAssert(task: unknown, sourceRoot: string | null | undefined, options?: PathOptions): string[] {
  if (!sourceRoot || !isRecord(task)) return []
  const asserts = task.done_assert
  if (!Array.isArray(asserts) || asserts.length === 0) return []
  const targets = task.target_files
  if (!Array.isArray(targets) || targets.length === 0) return []

  const contents: Array<string | null> = []
  for (const rel of targets) {
    if (typeof rel !== 'string' || rel.trim() === '') continue
    try {
      contents.push(readFileSync(resolveAgainst(join(sourceRoot, rel.trim()), options?.rootDir), 'utf8'))
    } catch (_error) {
      // Missing/unreadable target files count as absent content.
      contents.push(null)
    }
  }

  const missing: string[] = []
  for (const sym of asserts) {
    if (typeof sym !== 'string' || sym.trim() === '') continue
    const clean = sym.trim()
    const escaped = escapeRegExp(clean)
    const pattern = new RegExp(
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)
        ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
        : `(?<![A-Za-z0-9_])${escaped}`,
    )
    if (!contents.some(content => content !== null && pattern.test(content))) missing.push(clean)
  }
  return missing
}

/**
 * Whether the plan describes an evolve module.
 * @param planData - parsed plan frontmatter.
 * @returns true for evolve / evolve_from_drift plans.
 */
export function isEvolvePlan(planData: unknown): boolean {
  if (!isRecord(planData)) return false
  const actual = planData.baseline_action_actual
  if (pyTruthy(actual)) {
    return ['evolve', 'evolve_from_drift'].includes(pyStr(actual).trim())
  }
  const arch = planData.baseline_action_arch
  return pyStr(arch ?? '').trim() === 'evolve'
}

/** Whether baseline drift rules skip the evolve baseline gate for this plan. */
function baselineDriftSkip(planData: unknown): boolean {
  if (!isRecord(planData)) return false
  const actual = pyStr(planData.baseline_action_actual ?? '').trim()
  const arch = pyStr(planData.baseline_action_arch ?? '').trim()
  if (actual === 'evolve_from_drift') return false
  if (arch === 'evolve' && actual !== '' && !['evolve', 'evolve_from_drift'].includes(actual)) return true
  const cs = planData.current_state
  if (isRecord(cs) && cs.module_dir_exists === false) return true
  return false
}

/**
 * Validate reverse `baseline_drift` calibration.
 * @param planData - parsed plan frontmatter.
 * @returns status, reason, and violations.
 */
export function validateBaselineDrift(planData: unknown): YamlRecord {
  if (!isRecord(planData)) return { status: 'skipped', reason: 'plan_data_invalid' }
  const arch = pyStr(planData.baseline_action_arch ?? '').trim()
  const cs = planData.current_state
  const dirExists = isRecord(cs) && cs.module_dir_exists === true
  if (arch !== 'new' || !dirExists) return { status: 'skipped', reason: 'no_reverse_drift_condition' }

  const actual = pyStr(planData.baseline_action_actual ?? '').trim()
  const violations: string[] = []
  if (actual !== 'evolve_from_drift') {
    violations.push(
      `baseline_action_actual=${pyRepr(actual)} 但触发反向 drift 条件 `
      + '(arch=new + module_dir_exists=true)；必须设为 \'evolve_from_drift\'',
    )
  }
  const bf = planData.baseline_frozen
  const hasBaseline = isRecord(bf)
    && ['public_apis', 'public_structs', 'public_enums', 'module_decl']
      .some(key => pyTruthy(bf[key]))
  if (!hasBaseline) {
    violations.push('baseline_frozen 缺失或全部子字段为空；反向 drift 必须按 evolve 路径填充')
  }
  const unresolved = Array.isArray(planData.unresolved) ? planData.unresolved : []
  const driftFound = unresolved.some((item) => {
    if (!isRecord(item)) return false
    const topic = pyStr(item.topic ?? '')
    const severity = pyStr(item.severity ?? '')
    return topic.includes('baseline_drift') && severity.startsWith('blocking_for_TASK')
  })
  if (!driftFound) {
    violations.push(
      'unresolved[] 缺少 baseline_drift 阻断项 '
      + "(topic 含 'baseline_drift' 且 severity 形如 'blocking_for_TASK-XXX')",
    )
  }
  if (violations.length > 0) {
    return { status: 'violation', reason: 'reverse_baseline_drift_misconfig', violations }
  }
  return { status: 'ok' }
}

const FOLLOWUP_BLOCKLIST_PATTERNS: readonly RegExp[] = [
  /TODO-FOLLOWUP-/,
  /除\s*follow[-\s]?up\s*TODO\s*外/,
  /除\s*[^零]*?\s*外其它零容忍/,
  /占位\s*(?:常量|FALSE|TRUE|0|1\b)/,
  /TODO-FOLLOWUP-\*\s*注释允许保留/,
]

/**
 * Validate gate 9: forbid follow-up TODO literal fallbacks in `done_check[]`.
 * @param planData - parsed plan frontmatter.
 * @returns status, reason, and violations.
 */
export function validateFollowupBlocklist(planData: unknown): YamlRecord {
  if (!isRecord(planData)) return { status: 'skipped', reason: 'plan_data_invalid' }
  const tasks = planData.tasks
  if (!Array.isArray(tasks) || tasks.length === 0) return { status: 'skipped', reason: 'tasks_empty' }

  const violations: string[] = []
  for (const task of tasks) {
    if (!isRecord(task)) continue
    const tid = task.task_id === undefined ? '?' : pyStr(task.task_id)
    const rawItems: unknown = task.done_check ?? []
    if (!Array.isArray(rawItems)) continue
    const items = rawItems as unknown[]
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      if (typeof item !== 'string') continue
      for (const pattern of FOLLOWUP_BLOCKLIST_PATTERNS) {
        const match = pattern.exec(item)
        if (match === null) continue
        const snippet = item.length <= 100 ? item : `${item.slice(0, 100)}…`
        violations.push(
          `${tid}.done_check[${index}] 命中字面黑名单 ${pyRepr(match[0])}：`
          + `${pyRepr(snippet)}（应通过 §W6-X2 升级为 blocking_for_TASK 走决议路径）`,
        )
        break
      }
    }
  }
  if (violations.length > 0) {
    return { status: 'violation', reason: 'followup_blocklist_hit', violations }
  }
  return { status: 'ok' }
}

const INTEGRATION_TASK_SENTINEL = '集成装配'

/**
 * Validate gate 10: APP-layer modules with business behavior need an
 * integration assembly task.
 * @param planData - parsed plan frontmatter.
 * @returns status, reason, and diagnostic details.
 */
export function validateIntegrationTask(planData: unknown): YamlRecord {
  if (!isRecord(planData)) return { status: 'skipped', reason: 'plan_data_invalid' }
  const layer = pyStr(planData.layer ?? '').trim().toUpperCase()
  if (layer !== 'APP') return { status: 'skipped', reason: 'not_app_layer' }
  const tasks = planData.tasks
  if (!Array.isArray(tasks) || tasks.length === 0) return { status: 'skipped', reason: 'tasks_empty' }

  const business = tasks.filter((task): task is YamlRecord => {
    if (!isRecord(task)) return false
    const taskType = task.type === undefined ? 'business' : task.type
    return taskType === 'business'
  })
  const hasBehavior = business.some(task => Array.isArray(task.swr_ids) && task.swr_ids.length > 0)
  if (!hasBehavior) return { status: 'skipped', reason: 'no_business_behavior' }
  const hasIntegration = business.some(task =>
    typeof task.description === 'string' && task.description.includes(INTEGRATION_TASK_SENTINEL))
  if (hasIntegration) return { status: 'ok' }
  return {
    status: 'violation',
    reason: 'integration_task_missing',
    layer,
    business_task_count: business.length,
    hint: 'APP 层模块有业务实现 task 但缺少集成装配 task：'
      + `必须新增一个 business task，description 含「${INTEGRATION_TASK_SENTINEL}」，`
      + '负责把 pub_*/handle_* 等业务函数接入运行期驱动源'
      + '（周期上报→tick，订阅 topic→dispatch→handler，事件→上报调用点），'
      + '否则这些函数将成死代码（见 W7 M-X13）',
  }
}

/**
 * Validate gate 11: `upstream_apis[]` must be populated or explicitly exempted.
 * @param planData - parsed plan frontmatter.
 * @returns status, count/exempt flag, or violation hint.
 */
export function validateUpstreamApis(planData: unknown): YamlRecord {
  if (!isRecord(planData)) return { status: 'skipped', reason: 'plan_data_invalid' }
  const apis = planData.upstream_apis
  if (Array.isArray(apis) && apis.length > 0) return { status: 'ok', count: apis.length }
  if (planData.upstream_apis_exempt === true) return { status: 'ok', exempt: true }
  return {
    status: 'violation',
    reason: 'upstream_apis_missing',
    hint: 'plan frontmatter 缺 upstream_apis[] 或为空。'
      + '必须满足其一：(a) 在 upstream_apis[] 列实上游 API '
      + '（plan 阶段已 grep 校验 function/signature/header:line/verified 标记）；'
      + '(b) 显式标注 upstream_apis_exempt: true 并在 notes 写明理由 '
      + '（如 SW-IF-MOD 无对外 API,常见于 evolve 模块且 SW-IF 切片空）。'
      + '否则 worker 无 API 边界可守,易臆造未声明符号。',
  }
}

const EVOLVE_REQUIRED_TASK_IDS = ['TASK-001', 'TASK-002', 'TASK-evolve'] as const

/**
 * Validate gate 7 (M-X10): evolve plans need `baseline_frozen` and at least
 * one baseline symbol reference in required task `done_check[]`.
 * @param planData - parsed plan frontmatter.
 * @returns status, inspected task ids, and violations.
 */
export function validateBaselineFrozen(planData: unknown): YamlRecord {
  if (!isEvolvePlan(planData)) return { status: 'skipped', reason: 'not_evolve' }
  if (baselineDriftSkip(planData)) return { status: 'skipped', reason: 'baseline_drift' }
  const record = isRecord(planData) ? planData : {}
  const bf = record.baseline_frozen
  const hasBaseline = isRecord(bf)
    && ['public_apis', 'public_structs', 'public_enums', 'module_decl']
      .some(key => pyTruthy(bf[key]))
  if (!hasBaseline) {
    return {
      status: 'violation',
      reason: 'baseline_frozen_missing_or_empty',
      violations: ['frontmatter.baseline_frozen 缺失或全部子字段为空 '
        + '（evolve 模块必须由 W1 probe --extract-baseline-symbols 填充）'],
    }
  }
  const symbols = collectBaselineSymbols(record)
  if (symbols.size === 0) {
    return {
      status: 'violation',
      reason: 'baseline_symbols_empty',
      violations: ['baseline_frozen 各子字段均无可引用符号名（抽取失败？）'],
    }
  }
  const tasks = Array.isArray(record.tasks) ? record.tasks : []
  const tasksById = new Map<string, YamlRecord>()
  for (const task of tasks) {
    if (isRecord(task) && pyTruthy(task.task_id)) tasksById.set(pyStr(task.task_id), task)
  }
  const businessCount = tasks.filter((task) => {
    if (!isRecord(task)) return false
    const taskType = task.type === undefined ? 'business' : task.type
    return taskType === 'business'
  }).length
  const violations: string[] = []
  const checkedIds: string[] = []
  for (const reqId of EVOLVE_REQUIRED_TASK_IDS) {
    const task = tasksById.get(reqId)
    if (task === undefined) {
      if (reqId === 'TASK-evolve') continue
      if (reqId === 'TASK-002' && businessCount < 2) continue
      violations.push(`${reqId}: 缺失（evolve 模块固定 TASK 必须存在）`)
      continue
    }
    checkedIds.push(reqId)
    const dc = task.done_check ?? []
    if (!Array.isArray(dc)) {
      violations.push(`${reqId}: done_check 必须为数组`)
      continue
    }
    const joined = dc.filter((item): item is string => typeof item === 'string').join(' ')
    const hit = [...symbols].some(sym => sym.length >= 3 && joined.includes(sym))
    if (!hit) {
      violations.push(
        `${reqId}: done_check 未引用 baseline_frozen 中任何符号名 `
        + '（必须显式命名 public_apis/structs/enums/module_decl 中至少一个标识符）',
      )
    }
  }
  if (violations.length > 0) {
    return {
      status: 'violation',
      reason: 'done_check_no_symbol_ref',
      violations,
      checked_task_ids: checkedIds,
      baseline_symbol_count: symbols.size,
    }
  }
  return { status: 'ok', checked_task_ids: checkedIds, baseline_symbol_count: symbols.size }
}

/* ------------------------------------------------------------------------- */
/* Index file reading and writing                                            */
/* ------------------------------------------------------------------------- */

/** Strip markdown headings/comments and table rows from the INDEX header. */
function indexHeaderToYaml(headerText: string): string {
  const out: string[] = []
  let inModulesBlock = false
  for (const line of headerText.split('\n')) {
    const stripped = line.trim()
    if (stripped === '') {
      out.push(line)
      continue
    }
    if (stripped.startsWith('#') && !inModulesBlock) continue
    if (stripped.startsWith('|')) continue
    out.push(line)
    if (line.startsWith('modules:')) inModulesBlock = true
    else if (line !== '' && !line.startsWith(' ') && !line.startsWith('-')) inModulesBlock = false
  }
  return out.join('\n')
}

/** Derive module rows from the legacy INDEX markdown table. */
function deriveIndexFromTable(text: string): YamlRecord[] {
  const rows: YamlRecord[] = []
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
      const row: YamlRecord = {}
      INDEX_TABLE_COLS.forEach((column, index) => {
        const key = INDEX_COL_TO_KEY[column]
        if (key !== undefined) row[key] = cells[index] ?? ''
      })
      rows.push(row)
    }
  }
  return rows
}

/** Load the INDEX header, tolerating malformed YAML as an empty mapping. */
function loadIndexHeader(indexFile: string, options?: PathOptions): { text: string; headerData: YamlRecord } {
  const text = readTextFile(resolveAgainst(indexFile, options?.rootDir), indexFile)
  const match = /^## /m.exec(text)
  const headerText = match?.index === undefined ? text : text.slice(0, match.index)
  try {
    const parsed = parseYamlSubset(indexHeaderToYaml(headerText))
    return { text, headerData: isRecord(parsed) ? parsed : {} }
  } catch (_error) {
    // Malformed index headers degrade to an empty mapping, matching plan_io.
    return { text, headerData: {} }
  }
}

/**
 * Read the coding-plan INDEX frontmatter and module rows.
 * @param indexFile - INDEX markdown path.
 * @param options - optional root directory for relative paths.
 * @returns legacy flag, top-level header fields, and module rows.
 */
export function readIndex(indexFile: string, options?: PathOptions): YamlRecord {
  const { text, headerData } = loadIndexHeader(indexFile, options)
  const base: YamlRecord = {
    spec_id: headerData.spec_id ?? null,
    arch_file: headerData.arch_file ?? null,
    srs_file: headerData.srs_file ?? null,
    if_file: headerData.if_file ?? null,
    project_path: headerData.project_path ?? null,
    current_coding_batch: headerData.current_coding_batch ?? null,
    current_cr_id: headerData.current_cr_id ?? null,
  }
  const modules = headerData.modules
  if (Array.isArray(modules) && modules.length > 0) {
    return { legacy: false, ...base, modules }
  }
  return { legacy: true, ...base, modules: deriveIndexFromTable(text) }
}

/** Extract the leading markdown heading/comment block before YAML fields. */
function extractMdHead(text: string): string {
  const headLines: string[] = []
  for (const line of text.split('\n')) {
    const stripped = line.trim()
    if (line.startsWith('## ')) break
    if (line.startsWith('#') || stripped.startsWith('#')) headLines.push(line)
    else if (stripped === '') headLines.push(line)
    else break
  }
  return headLines.join('\n')
}

/** Render the derived INDEX markdown table from module rows. */
function renderIndexTable(modules: readonly unknown[]): string {
  const rows = [
    '| ' + INDEX_TABLE_COLS.join(' | ') + ' |',
    '|' + INDEX_TABLE_COLS.map(() => '------').join('|') + '|',
  ]
  for (const item of modules) {
    const module = isRecord(item) ? item : {}
    const cells: string[] = []
    for (const column of INDEX_TABLE_COLS) {
      const key = INDEX_COL_TO_KEY[column] ?? column
      const value = Object.hasOwn(module, key) ? module[key] : '-'
      cells.push(value === null || value === undefined || value === '' ? '-' : pyStr(value))
    }
    rows.push('| ' + cells.join(' | ') + ' |')
  }
  return rows.join('\n')
}

/** Render the complete INDEX markdown from text and header data. */
function renderIndexText(text: string, headerData: YamlRecord): string {
  const modules = Array.isArray(headerData.modules) ? headerData.modules : []
  const headKept = extractMdHead(text)
  const mainData: YamlRecord = {}
  for (const [key, value] of Object.entries(headerData)) {
    if (key !== 'modules') mainData[key] = value
  }
  const mainYaml = yamlDump(mainData)
  const modulesYaml = yamlDump({ modules })
  const derivedTable = renderIndexTable(modules)
  return `${headKept.replace(/\n+$/, '')}\n\n${mainYaml}\n\n${modulesYaml}`
    + `\n\n## 模块列表\n\n${derivedTable}\n`
}

/**
 * Update or insert one module row in the INDEX file.
 * @param indexFile - INDEX markdown path.
 * @param moduleId - target module id.
 * @param fields - fields to write on the row.
 * @param options - optional root directory for relative paths.
 * @returns the updated module row.
 */
export function writeIndexRow(
  indexFile: string,
  moduleId: string,
  fields: YamlRecord,
  options?: PathOptions,
): YamlRecord {
  const normalizedId = pyStr(moduleId).trim()
  enforceNoAliasOrForbidden(fields, 'write_index_row', options)
  const cleanFields: YamlRecord = {}
  for (const [key, value] of Object.entries(fields)) {
    cleanFields[key] = typeof value === 'string' ? value.replace(/[\r\n]+$/, '') : value
  }
  if (Object.hasOwn(cleanFields, 'status')) {
    const status = cleanFields.status
    if (typeof status !== 'string' || !INDEX_STATUS_VALUES.has(status)) {
      throw new InvalidIndexStatus(
        `write_index_row rejected: invalid INDEX status ${pyRepr(status ?? null)}; `
        + `expected one of ${pyRepr([...INDEX_STATUS_VALUES].sort())}`,
      )
    }
  }
  const resolvedIndex = resolveAgainst(indexFile, options?.rootDir)
  return withFileLock(resolvedIndex, () => {
    const { text, headerData } = loadIndexHeader(indexFile, options)
    const rawModules = headerData.modules
    const modules: unknown[] = Array.isArray(rawModules) && rawModules.length > 0
      ? rawModules
      : deriveIndexFromTable(text)
    const target = modules.find((row): row is YamlRecord =>
      isRecord(row) && pyStr(row.module_id ?? '').toUpperCase() === normalizedId.toUpperCase()) ?? null
    const targetStatus = Object.hasOwn(cleanFields, 'status') ? cleanFields.status : null

    if (targetStatus === 'done' || targetStatus === 'done_with_blocked_tasks') {
      let planFilePath: unknown = target?.plan_file
      if (!pyTruthy(planFilePath)) planFilePath = cleanFields.plan_file
      if (typeof planFilePath === 'string' && planFilePath !== ''
        && isFile(resolveAgainst(planFilePath, options?.rootDir))) {
        let tasksInfo: { tasks: YamlRecord[] } | null = null
        try {
          tasksInfo = readTasks(planFilePath, options)
        } catch (error) {
          if (!(error instanceof PlanRuntimeError)) throw error
        }
        if (tasksInfo !== null && tasksInfo.tasks.length > 0) {
          if (targetStatus === 'done') {
            const pending = tasksInfo.tasks
              .filter(task => task.status !== 'done')
              .map(task => pyStr(Object.hasOwn(task, 'task_id') ? task.task_id : '<no-id>'))
            if (pending.length > 0) {
              throw new TasksPendingOnDone(
                `tasks_pending_on_done: module_id=${normalizedId} `
                + `plan_file=${planFilePath} pending=[${pending.join(',')}]`,
              )
            }
          } else {
            const unfinished = tasksInfo.tasks
              .filter(task => task.status !== 'done' && task.status !== 'blocked')
              .map(task => pyStr(Object.hasOwn(task, 'task_id') ? task.task_id : '<no-id>'))
            if (unfinished.length > 0) {
              throw new TasksPendingOnDone(
                `tasks_pending_on_done_with_blocked: module_id=${normalizedId} `
                + `plan_file=${planFilePath} unfinished=[${unfinished.join(',')}]`,
              )
            }
          }
        }
      }
    } else if (targetStatus === 'verified' || targetStatus === 'verify_stuck') {
      if (target === null) {
        throw new InvalidIndexStatus(
          `write_index_row rejected: ${targetStatus} 要求模块已存在且前置合法,`
          + '但 INDEX 中无此模块',
        )
      }
      const prev = target.status
      if (typeof prev !== 'string' || !VERIFIED_PREV_ALLOWED.has(prev)) {
        throw new InvalidIndexStatus(
          `write_index_row rejected: ${targetStatus} 要求前置状态 ∈ `
          + `${pyRepr([...VERIFIED_PREV_ALLOWED].sort())},实际为 ${pyRepr(prev ?? null)}`,
        )
      }
    }

    if (targetStatus !== null && target !== null) {
      const prevStatus = target.status
      if (prevStatus === 'archived') {
        if (targetStatus !== 'archived' && targetStatus !== 'planned') {
          throw new InvalidIndexStatus(
            'write_index_row rejected: archived 终态只允许 '
            + `archived（幂等）或 planned（复活），实际 target=${pyRepr(targetStatus)}`,
          )
        }
      }
    }

    let row: YamlRecord
    if (target === null) {
      row = { module_id: normalizedId }
      modules.push(row)
    } else {
      row = target
    }
    for (const [key, value] of Object.entries(cleanFields)) row[key] = value
    headerData.modules = modules
    headerData.last_updated = nowStr()

    const newText = renderIndexText(text, headerData)
    mkdirSync(dirname(resolvedIndex), { recursive: true })
    atomicWriteText(resolvedIndex, newText)
    return row
  })
}

/**
 * Create a fresh v2 INDEX file.
 * @param indexFile - target INDEX markdown path.
 * @param specId - specification id.
 * @param archFile - SW-ARCH markdown path.
 * @param srsFile - optional SW-SRS markdown path.
 * @param ifFile - optional SW-IF path.
 * @param projectPath - project source root recorded in frontmatter.
 * @param modules - optional initial module rows.
 * @param options - optional root directory for relative paths.
 * @returns the header mapping written to the file.
 */
export function initIndex(
  indexFile: string,
  specId: string,
  archFile: string,
  srsFile?: string | null,
  ifFile?: string | null,
  projectPath = 'project/source/app_src',
  modules?: YamlRecord[],
  options?: PathOptions,
): YamlRecord {
  const resolved = resolveAgainst(indexFile, options?.rootDir)
  if (existsSync(resolved)) throw new PlanFileExistsError(`index already exists: ${indexFile}`)
  if (modules !== undefined) {
    for (const module of modules) {
      if (isRecord(module)) enforceNoAliasOrForbidden(module, 'init_index', options)
    }
  }
  const now = nowStr()
  const header: YamlRecord = {
    schema: INDEX_SCHEMA_V2,
    spec_id: specId,
    arch_file: archFile,
    srs_file: srsFile ?? null,
    if_file: ifFile ?? null,
    project_path: projectPath,
    created: now,
    last_updated: now,
  }
  const initialModules = modules ?? []
  const mainYaml = yamlDump(header)
  const modulesYaml = yamlDump({ modules: initialModules })
  const derivedTable = renderIndexTable(initialModules)
  const newText = '# 编码计划总索引（ARCH 驱动）\n'
    + `# schema: ${INDEX_SCHEMA_V2}\n`
    + '# 状态体系：planned → coding → partial_done → done | failed | blocked\n\n'
    + `${mainYaml}\n\n`
    + `${modulesYaml}\n\n`
    + `## 模块列表\n\n${derivedTable}\n`
  mkdirSync(dirname(resolved), { recursive: true })
  atomicWriteText(resolved, newText)
  return header
}

/**
 * Write one top-level INDEX frontmatter field.
 * @param indexFile - INDEX markdown path.
 * @param key - field name; `modules` is reserved.
 * @param value - value to store.
 * @param options - optional root directory for relative paths.
 * @returns the written value.
 */
export function setIndexField(indexFile: string, key: string, value: unknown, options?: PathOptions): unknown {
  if (key === 'modules') {
    throw new PlanValueError(
      "set_index_field refused: 'modules' 是保留字段，请用 write-index-row 改模块行",
    )
  }
  const resolved = resolveAgainst(indexFile, options?.rootDir)
  return withFileLock(resolved, () => {
    const { text, headerData } = loadIndexHeader(indexFile, options)
    headerData[key] = value
    headerData.last_updated = nowStr()
    const newText = renderIndexText(text, headerData)
    mkdirSync(dirname(resolved), { recursive: true })
    atomicWriteText(resolved, newText)
    return value
  })
}

/**
 * Read one field from a module row in the INDEX file.
 * @param indexFile - INDEX markdown path.
 * @param moduleId - target module id (case-insensitive).
 * @param field - row field name.
 * @param options - optional root directory for relative paths.
 * @returns the field value.
 */
export function readIndexModule(
  indexFile: string,
  moduleId: string,
  field: string,
  options?: PathOptions,
): unknown {
  const data = readIndex(indexFile, options)
  const modules = Array.isArray(data.modules) ? data.modules : []
  const target = modules.find((row): row is YamlRecord =>
    isRecord(row) && pyStr(row.module_id ?? '').toUpperCase() === pyStr(moduleId).toUpperCase())
  if (target === undefined) {
    throw new PlanValueError(`module ${pyRepr(moduleId)} not found in INDEX`)
  }
  if (!Object.hasOwn(target, field)) {
    throw new PlanValueError(`field ${pyRepr(field)} not found in module ${pyRepr(moduleId)}`)
  }
  return target[field]
}

/* ------------------------------------------------------------------------- */
/* Unresolved resolution handling                                            */
/* ------------------------------------------------------------------------- */

/** Recompute `blocking_unresolved` on the INDEX row from plan frontmatter. */
function syncBlockingUnresolvedToIndex(
  planFile: string,
  indexFile: string,
  moduleId: string,
  options?: PathOptions,
): void {
  const { data } = loadPlan(planFile, options)
  if (data === null) return
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const resolutionIds = new Set(
    (Array.isArray(data.resolution) ? data.resolution : [])
      .filter(isRecord)
      .map(item => item.id),
  )
  const blockingCount = unresolved.filter((item) => {
    if (!isRecord(item)) return false
    return item.severity === SEVERITY_BLOCKING
      && item.status !== 'resolved'
      && !resolutionIds.has(item.id)
  }).length
  writeIndexRow(indexFile, moduleId, { blocking_unresolved: blockingCount }, options)
}

/** Options for resolution writers that optionally sync the INDEX row. */
export interface ResolutionSyncOptions extends PathOptions {
  /** Whether to rewrite `blocking_unresolved` on the INDEX row. */
  syncIndex?: boolean
  /** INDEX file path used when syncing. */
  indexFile?: string | null
  /** Module id used when syncing. */
  moduleId?: string | null
}

/**
 * Write a decision for one unresolved item and mark it resolved.
 * @param planFile - plan markdown path.
 * @param unresolvedId - target unresolved id.
 * @param resolutionDict - decision fields.
 * @param options - optional INDEX sync and path options.
 * @returns the updated resolution entry and unresolved item.
 */
export function writeResolution(
  planFile: string,
  unresolvedId: string,
  resolutionDict: YamlRecord,
  options?: ResolutionSyncOptions,
): { resolution: YamlRecord; unresolved: YamlRecord } {
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    throw new PlanRuntimeError(`plan has no \`\`\`yaml frontmatter: ${planFile}`)
  }
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const targetU = unresolved.find((item): item is YamlRecord =>
    isRecord(item) && item.id === unresolvedId)
  if (targetU === undefined) throw new PlanKeyError(`unresolved id not found: ${unresolvedId}`)

  const now = nowStr()
  targetU.status = 'resolved'
  targetU.closed_at = now

  const resolution = Array.isArray(data.resolution) ? data.resolution : []
  let targetR = resolution.find((item): item is YamlRecord =>
    isRecord(item) && item.id === unresolvedId)
  if (targetR === undefined) {
    targetR = { id: unresolvedId }
    resolution.push(targetR)
  }
  targetR.decision = resolutionDict.decision ?? ''
  targetR.decision_type = resolutionDict.decision_type ?? 'accept_default'
  targetR.decided_at = resolutionDict.decided_at || now
  targetR.decided_by = resolutionDict.decided_by ?? 'user'
  targetR.action = resolutionDict.action ?? ''
  targetR.followup = resolutionDict.followup ?? ''
  targetR.followup_arch_update = pyTruthy(resolutionDict.followup_arch_update ?? false)

  data.unresolved = unresolved
  data.resolution = resolution
  data.last_updated = now

  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  if (pyTruthy(data.tasks)) {
    const tasks = Array.isArray(data.tasks) ? data.tasks.filter(isRecord) : []
    newText = refreshPlanMarkdown(newText, tasks)
  }
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  if (options?.syncIndex && options.indexFile && options.moduleId) {
    syncBlockingUnresolvedToIndex(planFile, options.indexFile, options.moduleId, options)
  }
  return { resolution: targetR, unresolved: targetU }
}

/**
 * Read `resolution[]`, pending unresolved items, and per-task blockers.
 * @param planFile - plan markdown path.
 * @param options - optional root directory for relative paths.
 * @returns resolution list, pending unresolved items, and task blockers.
 */
export function readResolution(planFile: string, options?: PathOptions): YamlRecord {
  const { data } = loadPlan(planFile, options)
  if (data === null) {
    return { resolution: [], unresolved_pending: [], task_blockers: {} }
  }
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const resolution = Array.isArray(data.resolution) ? data.resolution : []
  const resolvedIds = new Set(resolution.filter(isRecord).map(item => item.id))
  const pending: YamlRecord[] = []
  for (const item of unresolved) {
    if (!isRecord(item)) continue
    if (item.severity === 'resolved') continue
    if (resolvedIds.has(item.id)) continue
    pending.push(item)
  }
  const pendingIds = new Set(pending.map(item => item.id))
  const blockers = new Map<string, Set<string>>()
  for (const item of pending) {
    const match = /^blocking_for_(TASK-\d+)$/.exec(pyStr(item.severity ?? ''))
    if (match !== null && pyTruthy(item.id)) {
      const tid = match[1] ?? ''
      const set = blockers.get(tid) ?? new Set<string>()
      set.add(pyStr(item.id))
      blockers.set(tid, set)
    }
  }
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  for (const task of tasks) {
    if (!isRecord(task)) continue
    const tid = task.task_id
    const blockedBy = Array.isArray(task.blocked_by_unresolved) ? task.blocked_by_unresolved : []
    for (const uid of blockedBy) {
      if (pyTruthy(tid) && pendingIds.has(uid)) {
        const set = blockers.get(pyStr(tid)) ?? new Set<string>()
        set.add(pyStr(uid))
        blockers.set(pyStr(tid), set)
      }
    }
  }
  const taskBlockers: YamlRecord = {}
  for (const tid of [...blockers.keys()].sort()) {
    taskBlockers[tid] = [...(blockers.get(tid) ?? new Set<string>())].sort()
  }
  return { resolution, unresolved_pending: pending, task_blockers: taskBlockers }
}

const TASK_REF_RE = /TASK-(?:[A-Z]?\d+|evolve)/g

/**
 * Extract referenced task ids from text, preserving first-seen order.
 * @param text - decision or proposed-default text.
 * @returns referenced task ids.
 */
export function extractTaskIdsFromText(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  TASK_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TASK_REF_RE.exec(text)) !== null) {
    const tid = match[0]
    if (!seen.has(tid)) {
      seen.add(tid)
      out.push(tid)
    }
  }
  return out
}

/**
 * Truncate decision text at a sentence or word boundary for `done_check`.
 * @param text - decision text.
 * @param maxChars - maximum summary length.
 * @returns truncated summary.
 */
export function truncateDecisionSummary(text: unknown, maxChars = 80): string {
  if (typeof text !== 'string' || text === '') return ''
  const trimmed = text.trim()
  for (const sep of ['。', '；', ';', '\n']) {
    const index = trimmed.indexOf(sep)
    if (index > 0 && index <= maxChars) return trimmed.slice(0, index).trim()
  }
  if (trimmed.length <= maxChars) return trimmed
  let head = trimmed.slice(0, maxChars)
  const candidates = [' ', '、', '，', '（', '(', '/'].map(ch => head.lastIndexOf(ch))
  const boundary = Math.max(...candidates)
  if (boundary >= Math.floor(maxChars / 2)) {
    head = head.slice(0, boundary)
  } else {
    const stripped = head.replace(/[A-Za-z0-9_]+$/, '').trimEnd()
    if (stripped !== '') head = stripped
  }
  return `${head.replace(/[ /、，,(]+$/, '').trimEnd()} …（完整决议见 resolution[] 同 id 项）`
}

/**
 * Inject a resolution anchor into the `done_check[]` of referenced tasks.
 * @param planFile - plan markdown path.
 * @param unresolvedId - unresolved id used in the anchor prefix.
 * @param decisionText - decision/proposed-default text referencing task ids.
 * @param options - optional root directory for relative paths.
 * @returns injection counts and targets.
 */
export function injectDoneCheckForResolution(
  planFile: string,
  unresolvedId: string,
  decisionText: string,
  options?: PathOptions,
): YamlRecord {
  const attempted = extractTaskIdsFromText(decisionText)
  if (attempted.length === 0) {
    return {
      injected: 0,
      targets: [],
      attempted_targets: [],
      skipped_reason: 'no_task_id_in_decision_text',
    }
  }
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    return {
      injected: 0,
      targets: [],
      attempted_targets: attempted,
      skipped_reason: 'plan_no_yaml_frontmatter',
    }
  }
  const tasks = data.tasks
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return {
      injected: 0,
      targets: [],
      attempted_targets: attempted,
      skipped_reason: 'tasks_empty',
    }
  }
  const summary = truncateDecisionSummary(decisionText)
  const bizLine = summary !== ''
    ? `[${unresolvedId} 决议落地] ${summary}`
    : `[${unresolvedId} 决议落地] 按 resolution[].decision 字段执行`
  const tasksById = new Map<string, YamlRecord>()
  for (const task of tasks) {
    if (isRecord(task) && pyTruthy(task.task_id)) tasksById.set(pyStr(task.task_id), task)
  }
  const injected: string[] = []
  for (const tid of attempted) {
    const task = tasksById.get(tid)
    if (task === undefined) continue
    const rawDoneCheck = task.done_check
    const doneCheck: unknown[] = Array.isArray(rawDoneCheck)
      ? rawDoneCheck
      : (pyTruthy(rawDoneCheck) ? [rawDoneCheck] : [])
    task.done_check = doneCheck
    if (!doneCheck.includes(bizLine)) doneCheck.push(bizLine)
    injected.push(tid)
  }
  if (injected.length === 0) {
    return {
      injected: 0,
      targets: [],
      attempted_targets: attempted,
      skipped_reason: 'task_id_not_found_in_plan_tasks',
    }
  }
  data.last_updated = nowStr()
  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  newText = refreshPlanMarkdown(newText, tasks.filter(isRecord))
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  return { injected: injected.length, targets: injected, attempted_targets: attempted, skipped_reason: null }
}

/**
 * Downgrade an unresolved item from `blocking` to `blocking_for_TASK-*`.
 * @param planFile - plan markdown path.
 * @param unresolvedId - target unresolved id.
 * @param newSeverity - new severity matching `blocking_for_TASK-*`.
 * @param affectedTasks - task ids that reference the unresolved item.
 * @param options - optional INDEX sync and path options.
 * @returns the downgraded unresolved item and updated task ids.
 */
export function downgradeUnresolved(
  planFile: string,
  unresolvedId: string,
  newSeverity: string,
  affectedTasks?: string[] | null,
  options?: ResolutionSyncOptions,
): { unresolved: YamlRecord; affected_tasks_updated: string[] } {
  if (!/^blocking_for_TASK-[\w-]+$/.test(newSeverity)) {
    throw new PlanValueError(
      `invalid new_severity ${pyRepr(newSeverity)}; `
      + "expected 'blocking_for_TASK-<task_id_suffix>'",
    )
  }
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    throw new PlanRuntimeError(`plan has no \`\`\`yaml frontmatter: ${planFile}`)
  }
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const targetU = unresolved.find((item): item is YamlRecord =>
    isRecord(item) && item.id === unresolvedId)
  if (targetU === undefined) throw new PlanKeyError(`unresolved id not found: ${unresolvedId}`)

  const currentSeverity = targetU.severity ?? ''
  if (currentSeverity !== SEVERITY_BLOCKING) {
    throw new PlanValueError(
      `cannot downgrade: current severity is ${pyRepr(currentSeverity)}, `
      + `only ${pyRepr(SEVERITY_BLOCKING)} is allowed to be downgraded`,
    )
  }
  targetU.severity = newSeverity
  targetU.downgraded_at = nowStr()
  targetU.downgraded_from = currentSeverity

  const affectedUpdated: string[] = []
  if (affectedTasks !== undefined && affectedTasks !== null && affectedTasks.length > 0) {
    const tasks = Array.isArray(data.tasks) ? data.tasks : []
    for (const taskId of affectedTasks) {
      const task = tasks.find((item): item is YamlRecord =>
        isRecord(item) && item.task_id === taskId)
      if (task === undefined) {
        throw new PlanValueError(`affected_task ${pyRepr(taskId)} not found in plan.tasks[]`)
      }
      const bbu = Array.isArray(task.blocked_by_unresolved) ? task.blocked_by_unresolved : []
      if (!bbu.includes(unresolvedId)) {
        bbu.push(unresolvedId)
        task.blocked_by_unresolved = bbu
        affectedUpdated.push(taskId)
      }
    }
  }
  data.unresolved = unresolved
  data.last_updated = nowStr()
  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  if (pyTruthy(data.tasks)) {
    const tasks = Array.isArray(data.tasks) ? data.tasks.filter(isRecord) : []
    newText = refreshPlanMarkdown(newText, tasks)
  }
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  if (options?.syncIndex && options.indexFile && options.moduleId) {
    syncBlockingUnresolvedToIndex(planFile, options.indexFile, options.moduleId, options)
  }
  return { unresolved: targetU, affected_tasks_updated: affectedUpdated }
}

/** Allocate the next `U-NNN` id from existing unresolved items. */
function nextUnresolvedId(unresolvedList: readonly unknown[]): string {
  let maxN = 0
  for (const item of unresolvedList) {
    if (!isRecord(item)) continue
    const match = /^U-(\d{3,})$/.exec(pyStr(item.id ?? ''))
    if (match !== null) maxN = Math.max(maxN, Number.parseInt(match[1] ?? '0', 10))
  }
  return `U-${String(maxN + 1).padStart(3, '0')}`
}

/** Build and validate one new unresolved entry. */
function buildUnresolvedEntry(
  unresolved: unknown[],
  unresolvedDict: YamlRecord,
  autoId: boolean,
  now: string,
): YamlRecord {
  let newId: unknown = unresolvedDict.id
  if (!pyTruthy(newId)) {
    if (!autoId) throw new PlanValueError('unresolved_dict missing "id" and auto_id=False')
    newId = nextUnresolvedId(unresolved)
  } else if (unresolved.some(item => isRecord(item) && item.id === newId)) {
    throw new PlanKeyError(`unresolved id already exists: ${pyStr(newId)}`)
  }
  const entry: YamlRecord = {
    id: newId,
    topic: unresolvedDict.topic ?? '',
    why: unresolvedDict.why ?? '',
    severity: unresolvedDict.severity ?? 'advisory',
    source_anchors: unresolvedDict.source_anchors ?? [],
    proposed_default: unresolvedDict.proposed_default ?? '',
    followup_arch_update: pyTruthy(unresolvedDict.followup_arch_update ?? false),
    created_at: now,
  }
  const meta = unresolvedDict.msgbus_conflict_metadata
  if (pyTruthy(meta)) entry.msgbus_conflict_metadata = meta
  return entry
}

/**
 * Append one unresolved item to the plan frontmatter.
 * @param planFile - plan markdown path.
 * @param unresolvedDict - unresolved fields.
 * @param autoId - whether to allocate an id when missing.
 * @param options - optional root directory for relative paths.
 * @returns appended item and plan path.
 */
export function appendUnresolved(
  planFile: string,
  unresolvedDict: YamlRecord,
  autoId = true,
  options?: PathOptions,
): { unresolved: YamlRecord; plan_file: string } {
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    throw new PlanRuntimeError(`plan has no \`\`\`yaml frontmatter: ${planFile}`)
  }
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const now = nowStr()
  const entry = buildUnresolvedEntry(unresolved, unresolvedDict, autoId, now)
  unresolved.push(entry)
  data.unresolved = unresolved
  data.last_updated = now
  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  if (pyTruthy(data.tasks)) {
    const tasks = Array.isArray(data.tasks) ? data.tasks.filter(isRecord) : []
    newText = refreshPlanMarkdown(newText, tasks)
  }
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  return { unresolved: entry, plan_file: planFile }
}

/**
 * Append multiple unresolved items in one read-modify-write cycle.
 * @param planFile - plan markdown path.
 * @param unresolvedList - unresolved field mappings.
 * @param autoId - whether to allocate ids when missing.
 * @param options - optional root directory for relative paths.
 * @returns appended items in input order.
 */
export function appendUnresolvedBatch(
  planFile: string,
  unresolvedList: readonly YamlRecord[],
  autoId = true,
  options?: PathOptions,
): Array<{ unresolved: YamlRecord; plan_file: string }> {
  if (unresolvedList.length === 0) return []
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    throw new PlanRuntimeError(`plan has no \`\`\`yaml frontmatter: ${planFile}`)
  }
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const now = nowStr()
  const appended: YamlRecord[] = []
  for (const input of unresolvedList) {
    const entry = buildUnresolvedEntry(unresolved, input, autoId, now)
    unresolved.push(entry)
    appended.push(entry)
  }
  data.unresolved = unresolved
  data.last_updated = now
  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  if (pyTruthy(data.tasks)) {
    const tasks = Array.isArray(data.tasks) ? data.tasks.filter(isRecord) : []
    newText = refreshPlanMarkdown(newText, tasks)
  }
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  return appended.map(entry => ({ unresolved: entry, plan_file: planFile }))
}

/** Valid msg/dsc entry field names for {@link updateMsgbusEntry}. */
export const MSGBUS_ENTRY_FIELDS = ['msg_subscribes', 'msg_publishes', 'dsc_subscribes', 'dsc_publishes'] as const

/**
 * Update matching entries in `msg_subscribes` / `msg_publishes` / `dsc_*`.
 * @param planFile - plan markdown path.
 * @param fieldName - one of {@link MSGBUS_ENTRY_FIELDS}.
 * @param mid - message id for `msg_*` entries.
 * @param sid - signal id for `msg_*`, or publisher/module name for `dsc_*`.
 * @param updates - fields merged into each matching entry.
 * @param options - optional root directory for relative paths.
 * @returns matched count and plan path.
 */
export function updateMsgbusEntry(
  planFile: string,
  fieldName: string,
  mid: string,
  sid: string,
  updates: YamlRecord,
  options?: PathOptions,
): { matched: number; plan_file: string } {
  if (!(MSGBUS_ENTRY_FIELDS as readonly string[]).includes(fieldName)) {
    throw new PlanValueError(`field_name must be one of ${pyRepr([...MSGBUS_ENTRY_FIELDS])}`)
  }
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    throw new PlanRuntimeError(`plan has no \`\`\`yaml frontmatter: ${planFile}`)
  }
  const entries = Array.isArray(data[fieldName]) ? data[fieldName] : []
  let matched = 0
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (fieldName.startsWith('msg_')) {
      const entryMid = pyStr(entry.mid ?? '')
      const rawSid = entry.sid ?? ''
      let sidMatch = false
      if (Array.isArray(rawSid)) {
        sidMatch = rawSid.map(item => pyStr(item).trim()).includes(sid)
      } else if (typeof rawSid === 'string') {
        sidMatch = rawSid.trim() === sid
      }
      if (entryMid.trim() === mid && sidMatch) {
        for (const [key, value] of Object.entries(updates)) entry[key] = value
        matched += 1
      }
    } else {
      const keyVal = fieldName === 'dsc_publishes'
        ? (entry.mod_id ?? entry.target ?? '')
        : (entry.publisher_module ?? '')
      if (pyStr(keyVal).trim().toLowerCase() === pyStr(sid).trim().toLowerCase()) {
        for (const [key, value] of Object.entries(updates)) entry[key] = value
        matched += 1
      }
    }
  }
  if (matched === 0) return { matched: 0, plan_file: planFile }
  data[fieldName] = entries
  data.last_updated = nowStr()
  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  if (pyTruthy(data.tasks)) {
    const tasks = Array.isArray(data.tasks) ? data.tasks.filter(isRecord) : []
    newText = refreshPlanMarkdown(newText, tasks)
  }
  atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  return { matched, plan_file: planFile }
}

/* ------------------------------------------------------------------------- */
/* Context pack / backfill / params validation                               */
/* ------------------------------------------------------------------------- */

const DEFAULT_CONTEXT_FIELDS = [
  'upstream_apis', 'swrs', 'protocol_docs', 'protocol_field_anchors',
  'unresolved', 'resolution', 'assembly', 'pin_mapping', 'pp_additions',
  'msg_subscribes', 'msg_publishes', 'dsc_subscribes', 'dsc_publishes',
  'repo_interfaces_file',
  'cross_module_api_contract',
  'msgbus_contract',
  'dsc_contract',
  'id_contract',
  'resource_contract',
  'shared_type_contract',
  'recsave_additions',
]

/** Fallback required fields from `schemas/coding-plan.schema.json`. */
const DEFAULT_PLAN_REQUIRED = [
  'module_id', 'module_name', 'module_type', 'baseline_action_arch',
  'baseline_action_actual', 'arch_anchor', 'source_files', 'repo_interfaces_file',
  'swrs', 'upstream_apis', 'assembly', 'tasks',
]

/** Load required plan frontmatter fields from candidate schema paths. */
function loadPlanRequiredFields(options?: PathOptions): Set<string> {
  const base = options?.rootDir ?? process.cwd()
  const candidates = [
    resolve(base, 'schemas', 'coding-plan.schema.json'),
    resolve(base, 'scripts', 'schemas', 'coding-plan.schema.json'),
    resolve(base, 'project', 'tasks', 'coding-plan', 'schemas', 'coding-plan.schema.json'),
  ]
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
      if (isRecord(parsed) && Array.isArray(parsed.required)) {
        const required = parsed.required.filter((item): item is string => typeof item === 'string')
        if (required.length > 0) return new Set(required)
      }
    } catch (_error) {
      // Malformed schema behaves like a missing schema.
      void _error
    }
  }
  return new Set(DEFAULT_PLAN_REQUIRED)
}

/** Attach `window_text` from the sibling spawn lookup file when available. */
function enrichSwrsWindowText(
  swrs: unknown,
  planFile: string,
  fm: YamlRecord,
  options?: PathOptions,
): void {
  if (!Array.isArray(swrs) || swrs.length === 0) return
  const moduleId = fm.module_id
  if (!pyTruthy(moduleId)) return
  const lookupPath = resolveAgainst(
    join(dirname(planFile), '.spawn', `srs_lookup_${pyStr(moduleId)}.json`),
    options?.rootDir,
  )
  if (!isFile(lookupPath)) return
  let lookup: unknown
  try {
    lookup = JSON.parse(readFileSync(lookupPath, 'utf8'))
  } catch (_error) {
    // Missing or malformed lookup data is tolerated.
    return
  }
  if (!isRecord(lookup)) return
  const wtMap = new Map<string, unknown>()
  const entries = Array.isArray(lookup.swrs) ? lookup.swrs : []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (pyTruthy(entry.id) && entry.window_text !== null && entry.window_text !== undefined) {
      wtMap.set(pyStr(entry.id), entry.window_text)
    }
  }
  for (const swr of swrs) {
    if (!isRecord(swr)) continue
    if (wtMap.has(pyStr(swr.id)) && !Object.hasOwn(swr, 'window_text')) {
      swr.window_text = wtMap.get(pyStr(swr.id))
    }
  }
}

/**
 * Extract a selected subset of plan frontmatter into a context pack mapping.
 * @param planFile - plan markdown path.
 * @param fields - field names to copy; defaults to the standard pack.
 * @param options - optional root directory for relative paths.
 * @returns context pack mapping.
 */
export function extractContextPack(planFile: string, fields?: string[], options?: PathOptions): YamlRecord {
  const loaded = loadPlan(planFile, options)
  const fm: YamlRecord = loaded.data ?? {}
  const required = loadPlanRequiredFields(options)
  if (required.size > 0) {
    const missing = [...required].filter(key => !Object.hasOwn(fm, key)).sort()
    if (missing.length > 0) {
      const hardMissing = missing.filter(field => field !== 'assembly')
      if (hardMissing.length > 0) {
        throw new PlanFrontmatterIncomplete(
          `plan frontmatter 缺失必填字段 ${pyRepr(hardMissing)}`
          + '（来源 schemas/coding-plan.schema.json）。'
          + '请回到 plan 阶段补齐后再提取 context pack。',
        )
      }
    }
  }
  const selected = fields ?? DEFAULT_CONTEXT_FIELDS
  const context: YamlRecord = {}
  for (const field of selected) {
    if (Object.hasOwn(fm, field)) context[field] = fm[field]
  }
  enrichSwrsWindowText(context.swrs, planFile, fm, options)
  return context
}

/**
 * Backfill the `assembly` field from `module_name` when absent.
 * @param planFile - plan markdown path.
 * @param options - optional root directory for relative paths.
 * @param pretty - pretty-print the JSON output.
 * @returns exit code, JSON output, and structured payload.
 */
export function backfillPlanAssembly(
  planFile: string,
  options?: PathOptions,
  pretty = false,
): ScriptResult {
  const emit = (payload: YamlRecord, exitCode: number): ScriptResult => {
    const output = JSON.stringify(payload, null, pretty ? 2 : undefined)
    return { exitCode, output, data: payload }
  }
  const { text, data, yStart, yEnd } = loadPlan(planFile, options)
  if (data === null || yStart === null || yEnd === null) {
    return emit({
      ok: false, plan_file: planFile, module_id: '', action: 'failed', reason: 'plan_frontmatter_missing',
    }, ExitCode.FILE_NOT_FOUND)
  }
  const moduleId = data.module_id ?? ''
  const moduleName = data.module_name ?? ''
  if (!pyTruthy(moduleId) || !pyTruthy(moduleName)) {
    return emit({
      ok: false, plan_file: planFile, module_id: moduleId, action: 'failed',
      reason: 'missing_module_id_or_name',
    }, ExitCode.INVALID_ARGS)
  }
  const existingAssembly = data.assembly
  if (pyTruthy(existingAssembly) && isRecord(existingAssembly) && Object.keys(existingAssembly).length > 0) {
    return emit({
      ok: true, plan_file: planFile, module_id: moduleId,
      action: 'skip', reason: 'assembly 已存在，不覆盖',
    }, ExitCode.SUCCESS)
  }
  const moduleIdMacro = `APP_MODULE_ID_${pyStr(moduleName).toUpperCase()}`
  data.assembly = {
    create_module: { name: moduleName, module_id_macro: moduleIdMacro },
    reg_module: { name: moduleName },
  }
  data.last_updated = nowStr()
  const newYaml = yamlDump(data)
  let newText = text.slice(0, yStart) + newYaml + text.slice(yEnd)
  if (pyTruthy(data.tasks)) {
    const tasks = Array.isArray(data.tasks) ? data.tasks.filter(isRecord) : []
    newText = refreshPlanMarkdown(newText, tasks)
  }
  try {
    atomicWriteText(resolveAgainst(planFile, options?.rootDir), newText)
  } catch (error) {
    return emit({
      ok: false, plan_file: planFile, module_id: moduleId,
      action: 'failed', reason: `write_failed: ${errorText(error)}`,
    }, ExitCode.INVALID_ARGS)
  }
  return emit({
    ok: true, plan_file: planFile, module_id: moduleId,
    action: 'backfilled', module_id_macro: moduleIdMacro,
    source_files_backfilled: false,
    note: 'source_files 未 backfill（plan 阶段必须强写，避免 module_dir 命名约定隐式依赖）',
  }, ExitCode.SUCCESS)
}

/**
 * Validate a spawn params JSON file's existence and required fields/slices.
 * @param paramsFile - params JSON path.
 * @param options - optional root directory for relative paths.
 * @param pretty - pretty-print the JSON output.
 * @returns exit code, JSON output, and structured payload.
 */
export function validateParamsRef(paramsFile: string, options?: PathOptions, pretty = false): ScriptResult {
  const emit = (payload: YamlRecord, exitCode: number): ScriptResult => {
    const output = JSON.stringify(payload, null, pretty ? 2 : undefined)
    return { exitCode, output, data: payload }
  }
  const out: YamlRecord = {
    schema: 'yxspec.validate-params-ref/v1',
    ok: false,
    params_file: paramsFile,
  }
  const resolved = resolveAgainst(paramsFile, options?.rootDir)
  if (!isFile(resolved)) {
    out.reason = `params_file 不存在: ${paramsFile}`
    return emit(out, ExitCode.FILE_NOT_FOUND)
  }
  let params: unknown
  try {
    params = JSON.parse(readFileSync(resolved, 'utf8'))
  } catch (error) {
    out.reason = `params_file JSON 解析失败: ${errorText(error)}`
    return emit(out, ExitCode.FILE_NOT_FOUND)
  }
  const record = isRecord(params) ? params : {}
  const requiredFields = [
    'module_id', 'module_name', 'baseline_action', 'module_type',
    'layer', 'arch_file', 'srs_file', 'spec_id',
  ]
  const requiredSlices = [
    'cross_module_api_contract', 'msgbus_contract', 'dsc_contract',
    'shared_type_contract', 'id_contract',
  ]
  const missing = requiredFields.filter(field => !Object.hasOwn(record, field))
  const missingSlices = requiredSlices.filter(field => !Object.hasOwn(record, field))
  if (missing.length > 0 || missingSlices.length > 0) {
    out.reason = `params_file 缺失必填字段: fields=${pyRepr(missing)} slices=${pyRepr(missingSlices)}`
    return emit(out, ExitCode.BASELINE_FROZEN_VIOLATION)
  }
  out.ok = true
  out.module_id = record.module_id
  return emit(out, ExitCode.SUCCESS)
}

/* ------------------------------------------------------------------------- */
/* CLI contract                                                              */
/* ------------------------------------------------------------------------- */

const PLAN_IO_COMMANDS = [
  'read-tasks', 'write-task-status', 'validate-tasks', 'read-index',
  'read-index-module', 'write-index-row', 'init-index', 'set-index-field',
  'write-resolution', 'read-resolution', 'downgrade-unresolved',
  'extract-context-pack', 'backfill-plan-assembly', 'validate-params-ref',
] as const

/** Model-facing description of the plan/index frontmatter operation. */
export const description = 'Read and write YXSpec plan frontmatter tasks, statuses, gates, '
  + 'resolutions, context packs, and the coding-plan INDEX (read-index, write-index-row, '
  + 'init-index, set-index-field, validate-tasks, validate-params-ref, ...).'

/** Operation parameters mirroring `plan_io.py` subcommands and flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...PLAN_IO_COMMANDS],
    required: true,
    description: 'plan_io subcommand to run.',
  },
  planFile: {
    type: 'string',
    description: 'Plan markdown path (read-tasks, write-task-status, validate-tasks, read-resolution, ...).',
  },
  taskId: {
    type: 'string',
    description: 'Target task id for write-task-status.',
  },
  status: {
    type: 'string',
    enum: ['pending', 'coding', 'done', 'failed', 'blocked'],
    description: 'New task status for write-task-status.',
  },
  ts: {
    type: 'string',
    description: 'Timestamp recorded by write-task-status.',
  },
  field: {
    type: 'array',
    items: { type: 'string' },
    description: 'Repeatable key=value field flags (or the single value for read-index / read-index-module).',
  },
  expectType: {
    type: 'string',
    enum: ['business'],
    description: 'Expected task type for write-task-status.',
  },
  sourceRoot: {
    type: 'string',
    description: 'Source root used for write-task-status done_assert validation.',
  },
  indexFile: {
    type: 'string',
    description: 'Coding-plan INDEX markdown path.',
  },
  module: {
    type: 'string',
    description: 'Module id for read-index-module.',
  },
  moduleId: {
    type: 'string',
    description: 'Module id for write-index-row.',
  },
  specId: {
    type: 'string',
    description: 'Spec id for init-index.',
  },
  archFile: {
    type: 'string',
    description: 'SW-ARCH path for init-index.',
  },
  srsFile: {
    type: 'string',
    description: 'SW-SRS path for init-index.',
  },
  ifFile: {
    type: 'string',
    description: 'SW-IF path for init-index.',
  },
  projectPath: {
    type: 'string',
    description: 'Project source root recorded by init-index.',
  },
  unresolvedId: {
    type: 'string',
    description: 'Unresolved id for write-resolution / downgrade-unresolved.',
  },
  newSeverity: {
    type: 'string',
    description: 'New severity for downgrade-unresolved.',
  },
  affectedTasks: {
    type: 'string',
    description: 'Comma-separated task ids for downgrade-unresolved.',
  },
  indexModuleId: {
    type: 'string',
    description: 'Module id used to sync blocking_unresolved on the INDEX row.',
  },
  followupArchUpdate: {
    type: 'boolean',
    description: 'Mark the resolution for a follow-up architecture update.',
  },
  output: {
    type: 'string',
    description: 'Output path for extract-context-pack.',
  },
  fields: {
    type: 'string',
    description: 'Comma-separated context-pack fields for extract-context-pack.',
  },
  paramsFile: {
    type: 'string',
    description: 'Params JSON path for validate-params-ref.',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Parse repeated `key=value` field flags.
 * @param items - raw flag values.
 * @returns mapping of trimmed keys to trimmed values.
 */
export function parseKeyValueFields(items?: readonly string[]): YamlRecord {
  const out: YamlRecord = {}
  for (const item of items ?? []) {
    if (!item.includes('=')) {
      throw new PlanValueError(`invalid --field ${pyRepr(item)}; expected key=value`)
    }
    const index = item.indexOf('=')
    const key = item.slice(0, index).trim()
    const value = item.slice(index + 1).trim()
    out[key] = value
  }
  return out
}

/** Build an error result from a thrown value using the script's exit code. */
function errorResult(error: unknown, pretty: boolean): ScriptResult {
  const exitCode = error instanceof ScriptExitError ? error.exitCode : ExitCode.INVALID_ARGS
  const message = errorText(error)
  const output = JSON.stringify({ error: message }, null, pretty ? 2 : undefined)
  return { exitCode, output, data: { error: message } }
}

/** Emit JSON for a successful subcommand result. */
function jsonResult(payload: unknown, pretty: boolean, exitCode: number = ExitCode.SUCCESS): ScriptResult {
  const output = JSON.stringify(payload, null, pretty ? 2 : undefined)
  return { exitCode, output, data: payload }
}

/** Require a string argument, reporting a usage error with exit code 2. */
function requireString(value: string | undefined, name: string, pretty: boolean): string | ScriptResult {
  if (value === undefined || value === '') {
    return jsonResult({ error: `missing required argument: ${name}` }, pretty, ExitCode.FILE_NOT_FOUND)
  }
  return value
}

/** Execute one `plan_io` subcommand. */
function execute(args: Args, ctx: ScriptContext): ScriptResult {
  const pretty = Boolean(args.pretty)
  const options: PathOptions = { rootDir: ctx.cwd }
  const fieldArgs = args.field ?? []
  try {
    switch (args.command) {
      case 'read-tasks': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        return jsonResult(readTasks(planFile, options), pretty)
      }
      case 'write-task-status': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        const taskId = requireString(args.taskId, 'task_id', pretty)
        if (typeof taskId !== 'string') return taskId
        const status = requireString(args.status, 'status', pretty)
        if (typeof status !== 'string') return status
        const extra = parseKeyValueFields(fieldArgs)
        const writeOptions: WriteTaskStatusOptions = { rootDir: ctx.cwd, extraFields: extra }
        if (args.ts !== undefined) writeOptions.ts = args.ts
        if (args.expectType !== undefined) writeOptions.expectType = args.expectType
        if (args.sourceRoot !== undefined) writeOptions.sourceRoot = args.sourceRoot
        const res = writeTaskStatus(planFile, taskId, status, writeOptions)
        return jsonResult({ updated_task: res }, pretty)
      }
      case 'validate-tasks': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        const planData = loadPlan(planFile, options).data
        const coverage = validateSwrCoverage(planData)
        const baselineFrozen = validateBaselineFrozen(planData)
        const baselineDrift = validateBaselineDrift(planData)
        const followup = validateFollowupBlocklist(planData)
        const integration = validateIntegrationTask(planData)
        const upstream = validateUpstreamApis(planData)
        const out: YamlRecord = {
          validation: 'ok',
          swr_coverage: coverage,
          baseline_frozen: baselineFrozen,
          baseline_drift: baselineDrift,
          followup_blocklist: followup,
          integration_task: integration,
          upstream_apis: upstream,
        }
        const outJson = JSON.stringify(out, null, pretty ? 2 : undefined)
        const fail = (message: string, exitCode: ExitCodeValue): ScriptResult => {
          const errorJson = JSON.stringify({ error: message }, null, pretty ? 2 : undefined)
          return { exitCode, output: `${outJson}\n${errorJson}`, data: out }
        }
        if (coverage.status === 'gap') {
          return fail(
            `swr_coverage_gap: plan_total=${pyStr(coverage.plan_total ?? null)} `
            + `covered=${pyStr(coverage.covered_count ?? null)} `
            + `gap_ids=${pyStr(coverage.gap_ids ?? null)}`,
            ExitCode.SWR_COVERAGE_GAP,
          )
        }
        if (baselineFrozen.status === 'violation') {
          return fail(
            `baseline_frozen_violation: reason=${pyStr(baselineFrozen.reason ?? null)} `
            + `violations=${pyStr(baselineFrozen.violations ?? null)}`,
            ExitCode.BASELINE_FROZEN_VIOLATION,
          )
        }
        if (baselineDrift.status === 'violation') {
          return fail(
            `baseline_drift_violation: reason=${pyStr(baselineDrift.reason ?? null)} `
            + `violations=${pyStr(baselineDrift.violations ?? null)}`,
            ExitCode.BASELINE_DRIFT_VIOLATION,
          )
        }
        if (followup.status === 'violation') {
          return fail(
            `followup_blocklist_violation: reason=${pyStr(followup.reason ?? null)} `
            + `violations=${pyStr(followup.violations ?? null)}`,
            ExitCode.FOLLOWUP_BLOCKLIST_VIOLATION,
          )
        }
        if (integration.status === 'violation') {
          return fail(
            `integration_task_missing: layer=${pyStr(integration.layer ?? null)} `
            + `business_task_count=${pyStr(integration.business_task_count ?? null)} `
            + `hint=${pyStr(integration.hint ?? null)}`,
            ExitCode.INTEGRATION_TASK_MISSING,
          )
        }
        if (upstream.status === 'violation') {
          return fail(
            `upstream_apis_missing: reason=${pyStr(upstream.reason ?? null)} `
            + `hint=${pyStr(upstream.hint ?? null)}`,
            ExitCode.UPSTREAM_APIS_MISSING,
          )
        }
        return jsonResult(out, pretty)
      }
      case 'read-index': {
        const indexFile = requireString(args.indexFile, 'index_file', pretty)
        if (typeof indexFile !== 'string') return indexFile
        const data = readIndex(indexFile, options)
        if (fieldArgs.length > 0) {
          const field = fieldArgs[0] ?? ''
          const value = Object.hasOwn(data, field) ? data[field] : null
          if (value === null || value === undefined) {
            return {
              exitCode: ExitCode.INVALID_ARGS,
              output: `ERROR: field '${field}' not found in INDEX frontmatter`,
            }
          }
          return { exitCode: ExitCode.SUCCESS, output: pyStr(value), data: { [field]: value } }
        }
        return jsonResult(data, pretty)
      }
      case 'read-index-module': {
        const indexFile = requireString(args.indexFile, 'index_file', pretty)
        if (typeof indexFile !== 'string') return indexFile
        const module = requireString(args.module, 'module', pretty)
        if (typeof module !== 'string') return module
        if (fieldArgs.length === 0 || fieldArgs[0] === undefined || fieldArgs[0] === '') {
          return {
            exitCode: ExitCode.FILE_NOT_FOUND,
            output: JSON.stringify({ error: 'missing required argument: field' }),
          }
        }
        const field = fieldArgs[0]
        try {
          const value = readIndexModule(indexFile, module, field, options)
          return { exitCode: ExitCode.SUCCESS, output: pyStr(value), data: { value } }
        } catch (error) {
          if (error instanceof ScriptExitError) {
            return { exitCode: ExitCode.INVALID_ARGS, output: `ERROR: ${error.message}` }
          }
          throw error
        }
      }
      case 'write-index-row': {
        const indexFile = requireString(args.indexFile, 'index_file', pretty)
        if (typeof indexFile !== 'string') return indexFile
        const moduleId = requireString(args.moduleId, 'module_id', pretty)
        if (typeof moduleId !== 'string') return moduleId
        const fields = parseKeyValueFields(fieldArgs)
        const res = writeIndexRow(indexFile, moduleId, fields, options)
        return jsonResult({ updated_module: res }, pretty)
      }
      case 'init-index': {
        const indexFile = requireString(args.indexFile, 'index_file', pretty)
        if (typeof indexFile !== 'string') return indexFile
        const specId = requireString(args.specId, 'spec_id', pretty)
        if (typeof specId !== 'string') return specId
        const archFile = requireString(args.archFile, 'arch_file', pretty)
        if (typeof archFile !== 'string') return archFile
        const header = initIndex(
          indexFile,
          specId,
          archFile,
          args.srsFile ?? null,
          args.ifFile ?? null,
          args.projectPath ?? 'project/source/app_src',
          [],
          options,
        )
        return jsonResult({
          ok: true, index_file: indexFile, schema: header.schema,
        }, pretty)
      }
      case 'set-index-field': {
        const indexFile = requireString(args.indexFile, 'index_file', pretty)
        if (typeof indexFile !== 'string') return indexFile
        if (fieldArgs.length !== 1) {
          return {
            exitCode: ExitCode.INVALID_ARGS,
            output: JSON.stringify({ error: 'set-index-field 仅接受单个 --field key=value' }),
          }
        }
        const fields = parseKeyValueFields(fieldArgs)
        const keys = Object.keys(fields)
        if (keys.length !== 1) {
          return {
            exitCode: ExitCode.INVALID_ARGS,
            output: JSON.stringify({ error: 'set-index-field 仅接受单个 --field key=value' }),
          }
        }
        const key = keys[0] ?? ''
        const value = fields[key]
        setIndexField(indexFile, key, value, options)
        return jsonResult({ ok: true, index_file: indexFile, key, value }, pretty)
      }
      case 'write-resolution': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        const unresolvedId = requireString(args.unresolvedId, 'unresolved_id', pretty)
        if (typeof unresolvedId !== 'string') return unresolvedId
        const resDict = parseKeyValueFields(fieldArgs)
        if (!Object.hasOwn(resDict, 'decision')) {
          return {
            exitCode: ExitCode.INVALID_ARGS,
            output: JSON.stringify({ error: 'missing --field decision=...' }),
          }
        }
        if (args.followupArchUpdate) resDict.followup_arch_update = true
        const syncIndex = Boolean(args.indexFile) && Boolean(args.indexModuleId)
        const out = writeResolution(planFile, unresolvedId, resDict, {
          rootDir: ctx.cwd,
          syncIndex,
          indexFile: args.indexFile ?? null,
          moduleId: args.indexModuleId ?? null,
        })
        return jsonResult({ ok: true, ...out }, pretty)
      }
      case 'read-resolution': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        return jsonResult(readResolution(planFile, options), pretty)
      }
      case 'downgrade-unresolved': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        const unresolvedId = requireString(args.unresolvedId, 'unresolved_id', pretty)
        if (typeof unresolvedId !== 'string') return unresolvedId
        const newSeverity = requireString(args.newSeverity, 'new_severity', pretty)
        if (typeof newSeverity !== 'string') return newSeverity
        const affected = args.affectedTasks
          ? args.affectedTasks.split(',').map(item => item.trim()).filter(item => item.length > 0)
          : null
        const syncIndex = Boolean(args.indexFile) && Boolean(args.indexModuleId)
        try {
          const res = downgradeUnresolved(planFile, unresolvedId, newSeverity, affected, {
            rootDir: ctx.cwd,
            syncIndex,
            indexFile: args.indexFile ?? null,
            moduleId: args.indexModuleId ?? null,
          })
          return jsonResult({ ok: true, ...res }, pretty)
        } catch (error) {
          if (error instanceof PlanValueError) {
            return {
              exitCode: ExitCode.INVALID_ARGS,
              output: JSON.stringify({ error: error.message }),
            }
          }
          throw error
        }
      }
      case 'extract-context-pack': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        const output = requireString(args.output, 'output', pretty)
        if (typeof output !== 'string') return output
        const fields = args.fields
          ? args.fields.split(',').map(item => item.trim()).filter(item => item.length > 0)
          : undefined
        try {
          const context = extractContextPack(planFile, fields, options)
          writeFileSync(resolve(ctx.cwd, output), JSON.stringify(context, null, 2), 'utf8')
          return jsonResult({
            ok: true,
            output,
            fields_extracted: Object.keys(context),
            field_count: Object.keys(context).length,
          }, pretty)
        } catch (error) {
          return {
            exitCode: ExitCode.INVALID_ARGS,
            output: JSON.stringify({ error: errorText(error) }),
          }
        }
      }
      case 'backfill-plan-assembly': {
        const planFile = requireString(args.planFile, 'plan_file', pretty)
        if (typeof planFile !== 'string') return planFile
        return backfillPlanAssembly(planFile, options, pretty)
      }
      case 'validate-params-ref': {
        const paramsFile = requireString(args.paramsFile, 'params_file', pretty)
        if (typeof paramsFile !== 'string') return paramsFile
        return validateParamsRef(paramsFile, options, pretty)
      }
      default:
        return jsonResult({ error: `unknown command: ${String(args.command)}` }, pretty,
          ExitCode.FILE_NOT_FOUND)
    }
  } catch (error) {
    return errorResult(error, pretty)
  }
}

/**
 * Run one `plan_io` operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return execute(args, ctx)
}
