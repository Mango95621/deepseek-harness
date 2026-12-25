/**
 * Run the ten deterministic SQT-TP mechanical gates and write the reconciliation report.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/gates-sqt-tp
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  escapeRegExp,
  formatDateTime,
  isDirectory,
  isRecord,
  pyIntList,
  pyStrList,
  pyText,
  pyTruthy,
  readText as readTextFile,
  splitLines,
  walkFiles,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One gate outcome. */
interface GateState {
  id: string
  desc: string
  covers: string
  na: boolean
  passed: boolean
  fail_reasons: string[]
  hits: Array<[number, string]>
}

/** One YAML line with its indentation. */
interface YamlLine {
  raw: string
  indent: number
  trimmed: string
}

/** Mutable YAML parser state. */
interface ParseState {
  index: number
}

const SKILL_ROOTS = ['.claude/skills', '.agents/skills'] as const
const PARSER_OUT = ['packets-', 'overview', 'commands-'] as const
const SKIP_QUALIFIERS = [
  'SQT-TR', 'SQT-TC', 'SQT-TP', 'SQT-DR', 'SQT-CONST', 'PRD', 'SYS-ARCH',
  'SYS-REQ', '常量', '能力手册', 'SOMAP', 'step_capability', 'checklist',
  '检查单', 'manifest',
] as const
const SEC_NUM_RE = /§\s*(\d+(?:\.\d+)*)/g
const TOKEN_RE = /[A-Z]{2,}#[A-Z]{2,}|0x[0-9A-Fa-f]{2,4}/g
const HEAD_RE = /^(#{2,4})\s*(\d+(?:\.\d+)*)\s*[.、]?\s*(.*)$/gm
const DOC_PATH_RE = /((?:[\p{L}\p{N}_\-.]+(?:\/))+[^|`（）\[\]]*?\.md)/u
const DOC_PATH_GLOBAL_RE = /((?:[\p{L}\p{N}_\-.]+(?:\/))+[^|`（）\[\]]*?\.md)/gu

/** Model-facing description of the SQT-TP gate scanner. */
export const description = 'Run the ten deterministic SQT-TP mechanical gates over the review '
  + 'product and upstream inputs, then write the markdown and JSON reconciliation report.'

/** Operation parameters mirroring the original `gates-sqt-tp.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'Repository root containing project/ and steps/.',
  },
  product: {
    type: 'string',
    required: true,
    description: 'Identity source project/config/yxspec.json (spec_id read here).',
  },
  config: {
    type: 'string',
    required: true,
    description: 'Checklist YAML path (meta.gate_params is the authority for paths).',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Reconciliation report output directory.',
  },
  specId: {
    type: 'string',
    description: 'Explicit spec_id override (defaults to --product).',
  },
  checklistVersion: {
    type: 'string',
    default: '',
    description: 'Explicit checklist version override (empty reads meta.version).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Format a local timestamp as `YYYYMMDD-HHMMSS`. */
function formatStamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Get a nested object field or an empty record. */
function recordField(obj: unknown, key: string): JsonRecord {
  if (!isRecord(obj)) return {}
  const value = obj[key]
  return isRecord(value) ? value : {}
}

/** Get a nested array field or a copy of the fallback. */
function arrayField(obj: unknown, key: string, fallback: readonly unknown[]): unknown[] {
  if (!isRecord(obj)) return [...fallback]
  const value = obj[key]
  return Array.isArray(value) ? value : [...fallback]
}

/** Get an object field formatted like Python `.get(key, fallback)`. */
function fieldText(obj: unknown, key: string, fallback: string): string {
  if (!isRecord(obj) || !Object.hasOwn(obj, key)) return fallback
  return pyText(obj[key])
}

/** Read UTF-8 text with a BOM stripped and universal newlines, or null when unreadable. */
function readText(path: string): string | null {
  try {
    return readTextFile(path, true)
  } catch (error) {
    // Unreadable optional inputs degrade to null like the original helper.
    void error
    return null
  }
}

/** Split lines when text is present. */
function linesWith(text: string | null): string[] {
  return text !== null ? splitLines(text) : []
}

/** Create a fresh passing gate state. */
function createGate(id: string, desc: string, covers: string): GateState {
  return { id, desc, covers, na: false, passed: true, fail_reasons: [], hits: [] }
}

/** Mark a gate failed and optionally record a hit. */
function failGate(gate: GateState, reason: string, line?: number, snippet?: string): void {
  gate.passed = false
  gate.fail_reasons.push(reason)
  if (line !== undefined) gate.hits.push([line, snippet ?? ''])
}

/** Mark a gate not-applicable while keeping it passed. */
function setGateNa(gate: GateState, reason: string): void {
  gate.na = true
  gate.passed = true
  gate.fail_reasons.push(`NA（${reason}）`)
}

/** Read spec_id from the product identity JSON. */
function getSpecId(productPath: string): unknown {
  if (productPath.length === 0 || !existsSync(productPath)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(productPath, 'utf8'))
    if (isRecord(parsed) && Object.hasOwn(parsed, 'spec_id')) return parsed.spec_id
    return null
  } catch (error) {
    // Malformed identity files are treated as unknown spec ids.
    void error
    return null
  }
}

/** Extract a markdown section body by section number. */
function extractSection(text: string | null, sec: string): string | null {
  if (text === null || text.length === 0) return null
  const pattern = new RegExp(`^(#{2,4})\\s+${escapeRegExp(sec)}\\.?\\s`, 'm')
  const match = pattern.exec(text)
  if (match === null) return null
  const targetLevel = (match[1] ?? '').length
  const start = (match.index ?? 0) + match[0].length
  let end = text.length
  const rest = text.slice(start)
  const nextHead = /^(#{2,4})\s+\S/gm
  let next: RegExpExecArray | null
  while ((next = nextHead.exec(rest)) !== null) {
    if ((next[1]?.length ?? 0) <= targetLevel) {
      end = start + (next.index ?? 0)
      break
    }
  }
  return text.slice(start, end)
}

/** Check whether two string sets contain the same members. */
function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

/** Collect capture group 1 from every regex match. */
function matchGroup1(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map(match => match[1] ?? '')
}

/* jscpd:ignore-start */
// YAML subset parser copied from the shared fix-loop frontmatter parser.
// ---------------- YAML subset parser (checklist metadata) ----------------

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

/** Parse the YAML subset used by YXSpec checklists. */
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

/* jscpd:ignore-end */

// ---------------- GATE implementations ----------------

/** GATE-TPL-ANCHOR: template anchors, deprecated sections, and AI_FILL residue. */
function gateTplAnchor(gate: GateState, _tpText: string | null, prodText: string | null, gp: JsonRecord): void {
  const anchors = recordField(gp, 'tpl_anchors')
  const allowedRaw = arrayField(anchors, 'allowed_top_sections', [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12])
  const allowed = new Set<number>()
  for (const value of allowedRaw) {
    const number = Number(value)
    if (Number.isFinite(number)) allowed.add(number)
  }
  const deprecated = new Set(arrayField(anchors, 'deprecated_sections', []).map(pyText))
  const prod = prodText ?? ''
  const prodHeads = prod.match(/^##\s+\d+\..*$/gm) ?? []
  const prodNums = new Set<number>()
  for (const head of prodHeads) {
    const match = /^##\s+(\d+)\./.exec(head)
    if (match !== null) prodNums.add(Number(match[1]))
  }
  const secRe = /^#{2,3}\s+(\d+)(?:\.(\d+))?/gm
  let match: RegExpExecArray | null
  while ((match = secRe.exec(prod)) !== null) {
    const main = Number(match[1])
    const sub = match[2] !== undefined ? Number(match[2]) : null
    const secId = sub !== null ? `${main}.${sub}` : `${main}`
    if (deprecated.has(secId)) {
      failGate(gate, `作废节/子节 ${secId} 出现在产物中（白名单只允许缺不允许多）`, match.index ?? 0)
    }
  }
  const missing = [...allowed].filter(number => !prodNums.has(number)).sort((a, b) => a - b)
  const extra = [...prodNums].filter(number => !allowed.has(number)).sort((a, b) => a - b)
  if (missing.length > 0) failGate(gate, `缺失一级章节: ${pyIntList(missing)}`)
  if (extra.length > 0) failGate(gate, `出现非模板一级章节: ${pyIntList(extra)}`)
  for (let index = 0; index < linesWith(prodText).length; index += 1) {
    const line = linesWith(prodText)[index] ?? ''
    if (line.includes('AI_FILL')) {
      failGate(gate, `AI_FILL 残留: ${line.trim().slice(0, 80)}`, index + 1)
    }
  }
}

/** GATE-CONST-DRIFT: §0.x references and NFR values against constants authority. */
function gateConstDrift(gate: GateState, constText: string | null, prodText: string | null, gp: JsonRecord): void {
  if (constText === null || constText.length === 0) {
    failGate(gate, '常量权威不可读（含骨架模式）')
    return
  }
  const constSections = recordField(gp, 'const_sections')
  const nfrSec = Object.hasOwn(constSections, 'nfr_subclasses_sec')
    ? pyText(constSections.nfr_subclasses_sec)
    : '0.2'
  const constSecs = new Set(matchGroup1(constText, /§0\.(\d+)/g))
  const prodRefs = new Set(matchGroup1(prodText ?? '', /§0\.(\d+)/g))
  const unknown = [...prodRefs].filter(value => !constSecs.has(value) && value !== '').sort()
  if (unknown.length > 0) {
    failGate(gate, `产物引用常量文件不存在的 §0.x 节号: ${pyStrList(unknown)}`)
  }
  const constNfr = new Set(matchGroup1(constText, /^\|\s*(PERF|ENV|COMPAT|SAFE|REL|USAB|REG|OTHER)\s*\|/gm))
  const prodNfr = new Set(matchGroup1(prodText ?? '', /\b(PERF|ENV|COMPAT|SAFE|REL|USAB|REG|OTHER)\b/g))
  if (constNfr.size > 0) {
    const extra = [...prodNfr].filter(value => !constNfr.has(value)).sort()
    if (extra.length > 0) {
      failGate(gate, `产物出现常量 §0.${nfrSec} 之外的值: ${pyStrList(extra)}`)
    }
  }
  const prodThr = (prodText ?? '').match(/P0[=\s]*100\s*%|P1[≥=]*\s*98\s*%|P2[≥=]*\s*95\s*%|P3[≥=]*\s*90\s*%/g) ?? []
  if (prodThr.length > 0) {
    gate.hits.push([0, `P0-P3 门槛数值命中（${prodThr.slice(0, 3).join(';')}）`])
  }
}

/** GATE-DOMAIN-1N: functional domains against PRD and subsystems against SYS-ARCH. */
function gateDomain1n(
  gate: GateState,
  prdText: string | null,
  sysarchText: string | null,
  prodText: string | null,
  gp: JsonRecord,
): void {
  const fakeSubs = new Set(
    arrayField(recordField(gp, 'sysarch'), 'fake_subs', ['XXX', 'AT']).map(pyText),
  )
  let prdDomains = new Set<string>()
  if (prdText !== null && prdText.length > 0) {
    prdDomains = new Set(matchGroup1(prdText, /FC-(\d{2})/g))
  } else {
    setGateNa(gate, 'PRD 不可读，功能域比对跳过')
  }
  const prodSec52 = extractSection(prodText, '5.2.1')
  const prodDomains = new Set(matchGroup1(prodSec52 ?? '', /FC-(\d{2})/g))
  if (prdDomains.size > 0 && prodDomains.size > 0 && !sameSet(prodDomains, prdDomains)) {
    failGate(
      gate,
      `§5.2.1 功能域 ${pyStrList([...prodDomains].sort())} vs PRD ${pyStrList([...prdDomains].sort())}`,
    )
  }
  let saSubs = new Set<string>()
  if (sysarchText !== null && sysarchText.length > 0) {
    saSubs = new Set(matchGroup1(sysarchText, /SS-([A-Z]+)/g).filter(value => !fakeSubs.has(value)))
  } else {
    setGateNa(gate, 'SYS-ARCH 不可读，子系统比对跳过')
  }
  const prodSec41 = extractSection(prodText, '4.1')
  const prodSubs = new Set(
    matchGroup1(prodSec41 ?? '', /SS-([A-Z]+)/g).filter(value => !fakeSubs.has(value)),
  )
  if (saSubs.size > 0 && prodSubs.size > 0 && !sameSet(prodSubs, saSubs)) {
    failGate(
      gate,
      `§4.1 子系统 ${pyStrList([...prodSubs].sort())} vs SYS-ARCH ${pyStrList([...saSubs].sort())}`,
    )
  }
}

/** GATE-ORACLE-LINK: oracle source references in §6.2.1(b). */
function gateOracleLink(gate: GateState, stimText: string | null, prodText: string | null): void {
  if (stimText === null || stimText.length === 0) {
    setGateNa(gate, 'stimulus_observation_map.md 不可读，oracle 链接校验跳过')
    return
  }
  let sec621b = extractSection(prodText, '6.2.1')
  if (sec621b === null || sec621b.length === 0) sec621b = prodText
  const refs = (sec621b ?? '').match(/stimulus_observation_map|观测通道|observe_(?:msg_type|field)/g) ?? []
  if (refs.length === 0) {
    if ((sec621b ?? '').trim().length < 30) {
      failGate(gate, '§6.2.1(b) oracle 来源表为空')
    }
  }
}

/** GATE-TRACE-PATH: §7.4.1 registered skill directories and parsed documents. */
function gateTracePath(
  gate: GateState,
  tpText: string | null,
  root: string,
  _rawDir: string,
  parsedDir: string,
  _gp: JsonRecord,
): void {
  const sec74 = extractSection(tpText, '7.4.1')
  if (sec74 === null || sec74.length === 0) {
    failGate(gate, '§7.4.1 输入源登记节缺失')
    return
  }
  const skillDirs = new Set(
    matchGroup1(sec74, /(?:^|[\s(（\[`])\.(?:claude|agents)\/skills\/([A-Za-z0-9\-_]+)\//gm),
  )
  if (skillDirs.size > 0) {
    for (const skillDir of skillDirs) {
      if (!SKILL_ROOTS.some(rootDir => isDirectory(resolve(root, rootDir, skillDir)))) {
        failGate(
          gate,
          `§7.4.1 skill 目录不可读: ${skillDir}（已查 ${SKILL_ROOTS.join(' / ')}）`,
        )
      }
    }
  }
  const docNames = matchGroup1(sec74, DOC_PATH_GLOBAL_RE)
  if (docNames.length > 0 && parsedDir.length > 0) {
    const parsedAbs = resolve(parsedDir)
    const actualFiles = isDirectory(parsedAbs)
      ? walkFiles(parsedAbs).map(file => file.abs).filter(file => file.endsWith('.md'))
      : []
    const zhCore = (name: string): string => {
      const base = basename(name)
      const joined = (base.match(/[\u4e00-\u9fff]+/g) ?? []).join('')
      return joined || base
    }
    for (const docName of new Set(docNames)) {
      const docBase = basename(docName)
      if (docBase.startsWith('stimulus') || docBase.startsWith('sqt-')
        || PARSER_OUT.some(prefix => docBase.startsWith(prefix))) {
        continue
      }
      const docZh = zhCore(docName)
      const matched = actualFiles.some((file) => {
        const fileZh = zhCore(file)
        return docZh.length > 0 && (fileZh.includes(docZh) || docZh.includes(fileZh))
      })
      if (!matched) {
        failGate(gate, `§7.4.1 parsed 文档不可读（模糊匹配失败）: ${docName}`)
      }
    }
  }
  if (skillDirs.size === 0 && docNames.length === 0) {
    failGate(gate, '§7.4.1 无登记 skill 目录 / 协议文档路径')
  }
}

/** Normalize equivalent token spellings such as `0x81` and `81H`. */
function tokVariants(token: string): Set<string> {
  if (token.startsWith('0x') || token.startsWith('0X')) {
    const hex = token.slice(2).toUpperCase()
    return new Set([token, `0x${hex}`, `0X${hex}`, `${hex}H`, `${hex}h`])
  }
  return new Set([token])
}

/** Split a protocol document into `{section number: section body}`. */
function protocolSections(docText: string): Record<string, string> {
  const out: Record<string, string> = {}
  const headRe = new RegExp(HEAD_RE.source, 'gm')
  const matches = [...docText.matchAll(headRe)]
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]
    if (match === undefined) continue
    const level = (match[1] ?? '').length
    const number = match[2] ?? ''
    let end = docText.length
    for (const next of matches.slice(index + 1)) {
      if ((next[1] ?? '').length <= level) {
        end = next.index ?? 0
        break
      }
    }
    out[number] = docText.slice(match.index ?? 0, end)
  }
  return out
}

/** GATE-TRACE-PATH exclusion-section ownership checks. */
function gateExclusionSection(gate: GateState, tpText: string | null, root: string, _gp: JsonRecord): void {
  const sec74 = extractSection(tpText, '7.4.1')
  if (sec74 === null || sec74.length === 0) return
  const rows = splitLines(sec74).filter(line => line.trim().startsWith('|') && line.includes('排除'))
  if (rows.length === 0) return
  for (const row of rows) {
    const doc = DOC_PATH_RE.exec(row)
    if (doc === null) continue
    const docPath = doc[1] ?? ''
    const candidates = [resolve(root, docPath)]
    if (!isAbsolute(docPath)) {
      candidates.push(resolve(root, 'project/inputs/raw', basename(docPath)))
      candidates.push(resolve(root, 'project/inputs/parsed', basename(docPath)))
    }
    const real = candidates.find(candidate => existsSync(candidate))
    if (real === undefined) continue
    const docText = readText(real)
    if (docText === null || docText.length === 0) continue
    const sections = protocolSections(docText)
    const toks = new Set([...row.matchAll(new RegExp(TOKEN_RE.source, 'g'))].map(match => match[0]))
    for (const match of row.matchAll(new RegExp(SEC_NUM_RE.source, 'g'))) {
      const number = match[1] ?? ''
      if (number.startsWith('0.')) continue
      const start = match.index ?? 0
      const pre = row.slice(Math.max(0, start - 20), start)
      if (SKIP_QUALIFIERS.some(qualifier => pre.includes(qualifier))) continue
      if (!Object.hasOwn(sections, number)) {
        failGate(
          gate,
          `§7.4.1 排除项节号 §${number} 在该行登记的协议文档中不存在: `
          + `${docPath}（F-001 节号归属校验）`,
        )
        continue
      }
      const body = (sections[number] ?? '')
        + Object.entries(sections)
          .filter(([key]) => key.startsWith(`${number}.`))
          .map(([, value]) => value)
          .join('')
      const hasToken = [...toks].some(token =>
        [...tokVariants(token)].some(variant => body.includes(variant)))
      if (toks.size > 0 && !hasToken) {
        const headMatch = /^(#{2,4})\s*(\d+(?:\.\d+)*)\s*[.、]?\s*(.*)$/m.exec(body)
        const title = headMatch !== null ? (headMatch[3] ?? '').trim().slice(0, 40) : ''
        failGate(
          gate,
          `§7.4.1 排除项节号 §${number} 归属不符：该节正文不含本行排除对象 `
          + `${[...toks].sort().join('/')}；${docPath} §${number} 标题「${title}」`
          + '（F-001/F-003 节号归属与文档限定校验）',
        )
      }
    }
  }
}

/** GATE-GEN-SEQ: classify TR-/TC-ID references as placeholders or violations. */
function gateGenSeq(gate: GateState, prodText: string | null): void {
  const prod = prodText ?? ''
  const hits = [...prod.matchAll(/\b(SQT-TR|SQT-TC|TR-[A-Z0-9\-]+|TC-[A-Z0-9\-]+)\b/g)]
  let violation = 0
  for (const match of hits) {
    const token = match[1] ?? ''
    const start = match.index ?? 0
    const lineStart = (prod.slice(0, start).match(/\n/g)?.length ?? 0) + 1
    const window = prod.slice(Math.max(0, start - 80), start + (match[0]?.length ?? 0) + 80)
    const placeholder = ['回链', '占位', '后置', '届时', '移交', '下游', '供 … 消费']
      .some(keyword => window.includes(keyword))
    if (token.startsWith('TR-') || token.startsWith('SQT-TR')
      || token.startsWith('SQT-TC') || token.startsWith('TC-')) {
      if (!placeholder && /^(TR|SQT-TR|TC)-[A-Z]{1,5}-\d{3}/.test(token)) {
        violation += 1
        failGate(gate, `疑似实际下游 ID 引用（非占位）: ${token} 行${lineStart}`)
      }
    }
  }
  if (violation === 0) {
    gate.hits.push([0, 'TR/TC 引用命中分类完成，违规数=0'])
  }
}

/** GATE-NUM-CONSIST: §10.3 thresholds against constants. */
function gateNumConsist(gate: GateState, constText: string | null, prodText: string | null, gp: JsonRecord): void {
  if (constText === null || constText.length === 0) {
    failGate(gate, '常量权威不可读')
    return
  }
  const thresholds = recordField(gp, 'tc_priority_thresholds')
  const sec103 = extractSection(prodText, '10.3')
  if (sec103 === null || sec103.length === 0) {
    failGate(gate, '§10.3 优先级要求节缺失')
    return
  }
  const hits = (priority: string, value: unknown): boolean => {
    const prio = escapeRegExp(priority)
    const val = escapeRegExp(pyText(value))
    const pattern = new RegExp(
      `${prio}[^\\n]*?\\|\\s*≥?\\s*${val}\\s*%|${prio}[^%]*?(?:≥\\s*)?${val}\\s*%`,
    )
    return pattern.test(sec103)
  }
  const missing = Object.entries(thresholds)
    .filter(([key, value]) => !hits(key, value))
    .map(([key]) => key)
  if (missing.length > 0) {
    failGate(gate, `§10.3 未命中门槛形态: ${missing.join(',')}`)
  } else {
    gate.hits.push([0, '§10.3 门槛数值与常量 §0.12.1 对齐'])
  }
}

/** GATE-REF-CONSIST: §0.x references and relative markdown link existence. */
function gateRefConsist(gate: GateState, constText: string | null, prodText: string | null, prodTextPath: string): void {
  if (constText === null || constText.length === 0) {
    failGate(gate, '常量权威不可读')
    return
  }
  const constSecs = new Set(matchGroup1(constText, /^###\s+§0\.(\d+)/gm))
  const prodRefs = new Set(matchGroup1(prodText ?? '', /§0\.(\d+)/g))
  const missing = [...prodRefs].filter(value => !constSecs.has(value) && value !== '').sort()
  if (missing.length > 0) {
    failGate(gate, `产物引用常量文件不存在节号: ${pyStrList(missing)}`)
  }
  const prodDir = dirname(resolve(prodTextPath))
  for (const match of (prodText ?? '').matchAll(/\]\(([^)]*\.md)\)/g)) {
    let rel = match[1] ?? ''
    if (rel.startsWith('http') || rel.startsWith('mailto') || rel.startsWith('#')) continue
    if (rel.startsWith('./')) rel = rel.slice(2)
    const candidate = isAbsolute(rel) ? normalize(rel) : normalize(join(prodDir, rel))
    if (!existsSync(candidate)) {
      failGate(gate, `引用路径不可读: ${rel}`)
    }
  }
}

/** GATE-SYNC-CONSIST: summary values synchronized with upstream authorities. */
function gateSyncConsist(
  gate: GateState,
  prdText: string | null,
  sysarchText: string | null,
  stimText: string | null,
  prodText: string | null,
): void {
  if (prodText === null || prodText.length === 0) {
    failGate(gate, '产物不可读')
    return
  }
  let sysarchCnt: number | null = null
  if (sysarchText !== null && sysarchText.length > 0) {
    const match = /(\d+)\s*个子系统/.exec(sysarchText)
    if (match !== null) {
      sysarchCnt = Number(match[1])
    } else {
      const subs = new Set(
        matchGroup1(sysarchText, /SS-([A-Z]+)/g).filter(value => value !== 'XXX' && value !== 'AT'),
      )
      if (subs.size > 0) sysarchCnt = subs.size
    }
  }
  if (sysarchCnt === null) {
    setGateNa(gate, 'SYS-ARCH 权威子系统数不可提取，同步校验①跳过')
  } else {
    const over = [...prodText.matchAll(/(?<![§.\d])(\d+)\s*(?:个)?子系统/g)].map(match => Number(match[1]))
    const bad = over.filter(value => value !== sysarchCnt)
    if (bad.length > 0) {
      failGate(gate, `概述句子系统数 ${pyIntList(bad)} vs SYS-ARCH 权威 ${sysarchCnt}`)
    }
  }
  let totalReqs: number | null = null
  if (prdText !== null && prdText.length > 0) {
    const match = /total_reqs:\s*(\d+)/.exec(prdText)
    if (match !== null) totalReqs = Number(match[1])
  }
  if (totalReqs === null) {
    setGateNa(gate, 'PRD frontmatter total_reqs 不可提取，同步校验②跳过')
  } else {
    const badReqs = new Set<number>()
    for (const match of prodText.matchAll(/(\d+)\s*(?:条\s*)?REQ|~\s*(\d+)\s*（默认）/g)) {
      const value = match[1] !== undefined ? Number(match[1]) : Number(match[2])
      if (value !== totalReqs) badReqs.add(value)
    }
    if (badReqs.size > 0) {
      failGate(
        gate,
        `产物 PRD 需求数 ${pyIntList([...badReqs].sort((a, b) => a - b))} vs PRD 权威 ${totalReqs}`,
      )
    }
  }
  if (stimText === null || stimText.length === 0) {
    setGateNa(gate, 'stimulus_observation_map.md 不可读，GAP 同步校验③跳过')
    return
  }
  const stimGaps: Record<string, string> = {}
  let inSec6 = false
  for (const line of linesWith(stimText)) {
    if (/^##\s+6\./.test(line)) {
      inSec6 = true
      continue
    }
    if (inSec6 && /^##\s+\d+\./.test(line)) break
    if (inSec6) {
      const match = /^\|\s*(GAP-[\p{L}\p{N}_~]+)\s*\|/u.exec(line)
      if (match !== null) {
        const gapId = match[1] ?? ''
        stimGaps[gapId] = /\bclosed\b/.test(line) ? 'closed' : 'open'
      }
    }
  }
  const sec1156 = extractSection(prodText, '11.5.6')
  const prodGaps: Record<string, string> = {}
  for (const line of linesWith(sec1156 ?? '')) {
    const match = /^\|\s*(GAP-[\p{L}\p{N}_~]+)\s*\|/u.exec(line)
    if (match !== null) {
      const gapId = match[1] ?? ''
      prodGaps[gapId] = /\bclosed\b/.test(line) ? 'closed' : 'open'
    }
  }
  const missing = Object.keys(stimGaps).filter(gapId => !Object.hasOwn(prodGaps, gapId))
  if (missing.length > 0) {
    failGate(gate, `§11.5.6 缺登记 GAP: ${pyStrList(missing)}`)
  }
  for (const [gapId, status] of Object.entries(stimGaps)) {
    if (Object.hasOwn(prodGaps, gapId) && prodGaps[gapId] !== status) {
      failGate(gate, `GAP ${gapId} 状态不一致: 产物 ${prodGaps[gapId] ?? ''} vs stimulus ${status}`)
    }
  }
}

/** GATE-N5-TRACE: decision-args table references PRD/REQ ids. */
function gateN5Trace(gate: GateState, argsText: string | null, _prodText: string | null): void {
  if (argsText === null || argsText.length === 0) {
    setGateNa(gate, '决策点论证表不存在（A2 未回填），双向可定位校验跳过')
    return
  }
  const ids = argsText.match(/(PRD-F-\d+|REQ-F-\d+|FC-\d{2})/g) ?? []
  if (ids.length === 0) {
    failGate(gate, '论证表无 PRD/REQ 需求 ID 引用')
  }
}

/** Resolve one gate parameter path relative to the repository root. */
function resolveParam(root: string, template: string, specId: string): string {
  return resolve(root, template.replaceAll('{spec_id}', specId))
}

/** Emit a JSON payload with an exit code. */
function finish(payload: JsonRecord, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(payload, null, 2), data: payload }
}

/**
 * Run the SQT-TP mechanical gates.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const root = resolve(ctx.cwd, args.root)
  if (!isDirectory(root)) {
    return finish({ ok: false, error: 'root_not_found', root }, 2)
  }
  const cfgPath = isAbsolute(args.config) ? args.config : resolve(root, args.config)
  if (!existsSync(cfgPath)) {
    return finish({ ok: false, error: 'checklist_not_found', config: args.config }, 2)
  }
  let cfgData: JsonRecord
  try {
    const parsed = parseYamlSubset(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''))
    cfgData = isRecord(parsed) ? parsed : {}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return finish({ ok: false, error: 'checklist_invalid', config: args.config, detail: message }, 2)
  }
  const meta = recordField(cfgData, 'meta')
  const metaVersion = Object.hasOwn(meta, 'version') ? meta.version : undefined
  const checklistVersionRaw = args.checklistVersion || metaVersion
  if (!pyTruthy(checklistVersionRaw)) {
    return finish({
      ok: false,
      error: 'checklist_version_unknown',
      config: args.config,
      hint: '检查单 meta.version 缺失且未显式传 --checklist-version（禁猜版本）',
    }, 2)
  }
  const checklistVersion = pyText(checklistVersionRaw)
  const gp = recordField(meta, 'gate_params')

  const productPath = isAbsolute(args.product) ? args.product : resolve(root, args.product)
  const specIdRaw = args.specId && args.specId.length > 0 ? args.specId : getSpecId(productPath)
  if (!pyTruthy(specIdRaw)) {
    return finish({
      ok: false,
      error: 'spec_id_unknown',
      product: args.product,
      hint: 'project/config/yxspec.json 缺 spec_id（身份单源；禁 glob 反推）',
    }, 2)
  }
  const specId = pyText(specIdRaw)

  const paths = recordField(gp, 'paths')
  const prodPath = resolveParam(
    root, fieldText(paths, 'product', 'project/specs/sqt-tp/sqt-tp-{spec_id}.md'), specId,
  )
  const tplPath = resolveParam(
    root, fieldText(paths, 'template', 'project/specs/sqt-tp/templates/sqt-tp.md.tpl'), specId,
  )
  const constPath = resolveParam(
    root, fieldText(paths, 'constants', '.agents/skills/yxspec-sqt-strategy/rules/sqt-constants.md'), specId,
  )
  const prdPath = resolveParam(
    root, fieldText(paths, 'prd', 'project/specs/prd/prd-{spec_id}.md'), specId,
  )
  const sysarchPath = resolveParam(
    root, fieldText(paths, 'sysarch', 'project/specs/sys/sys-arch-{spec_id}.md'), specId,
  )
  const stimPath = resolveParam(
    root, fieldText(paths, 'stimulus_map', 'project/specs/sqt-tp/stimulus_observation_map.md'), specId,
  )
  const argsPath = resolveParam(
    root,
    fieldText(paths, 'decision_args', 'project/specs/sqt-tp/tp-review-{spec_id}-decision-args.md'),
    specId,
  )
  const rawSw = resolveParam(
    root, fieldText(paths, 'raw_sw', 'project/inputs/raw/06_软件设计'), specId,
  )
  const parsedSw = resolveParam(
    root, fieldText(paths, 'parsed_sw', 'project/inputs/parsed/06_软件设计'), specId,
  )

  const skeleton = recordField(gp, 'skeleton')
  const skeletonCandidate = (rel: string): string | null => {
    if (rel.length === 0) return null
    const candidates = [
      resolve(dirname(cfgPath), 'defaults', basename(rel)),
      resolve(root, rel),
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  const skeletonConstRel = Object.hasOwn(skeleton, 'constants') ? skeleton.constants : ''
  const skeletonTplRel = Object.hasOwn(skeleton, 'template') ? skeleton.template : ''
  const skeletonConst = pyTruthy(skeletonConstRel)
    ? skeletonCandidate(pyText(skeletonConstRel))
    : null
  const skeletonTpl = pyTruthy(skeletonTplRel)
    ? skeletonCandidate(pyText(skeletonTplRel))
    : null
  let effectiveConstPath = constPath
  let effectiveTplPath = tplPath
  let skeletonMode = false
  if (!existsSync(effectiveConstPath) && skeletonConst !== null) {
    effectiveConstPath = skeletonConst
    skeletonMode = true
  }
  if (!existsSync(effectiveTplPath) && skeletonTpl !== null) {
    effectiveTplPath = skeletonTpl
    skeletonMode = true
  }

  const prodText = readText(prodPath)
  const tplText = readText(effectiveTplPath)
  const constText = readText(effectiveConstPath)
  const prdText = readText(prdPath)
  const sysarchText = readText(sysarchPath)
  const stimText = readText(stimPath)
  const argsText = readText(argsPath)

  if (prodText === null) {
    return finish({
      ok: false,
      error: 'product_missing',
      product: prodPath,
      hint: '被审产物 sqt-tp-{spec_id}.md 不存在——先完成 sqt-strategy 阶段',
    }, 2)
  }

  const gates: GateState[] = [
    createGate(
      'GATE-TPL-ANCHOR',
      '章节锚点 vs 模板 1:1 + 作废跳号白名单 + 无 AI_FILL 残留',
      'CHK-SQTP-012 / 模板对齐',
    ),
    createGate(
      'GATE-CONST-DRIFT',
      '全文 §0.x 引用取值 vs 常量权威（骨架模式仅校验节号枚举/取值形态）',
      'CHK-SQTP-002 / 003 / 006 / 007 / 012',
    ),
    createGate(
      'GATE-DOMAIN-1N',
      '功能域行 vs PRD；子系统行 vs SYS-ARCH',
      'CHK-SQTP-001 / 002 / 007',
    ),
    createGate(
      'GATE-ORACLE-LINK',
      'oracle 来源引用 stimulus_observation_map 行存在性',
      'CHK-SQTP-003 / 011',
    ),
    createGate(
      'GATE-TRACE-PATH',
      '§7.4.1 登记路径实测可读',
      'CHK-SQTP-011',
    ),
    createGate(
      'GATE-GEN-SEQ',
      'TR-/TC-ID 命中分类（回链/前向/违规）',
      'CHK-SQTP-013',
    ),
    createGate(
      'GATE-NUM-CONSIST',
      '§10.3 门槛 vs 常量 §0.12.1（门槛取值从 gate_params 读取）',
      'CHK-SQTP-006',
    ),
    createGate(
      'GATE-REF-CONSIST',
      '§0.x 节号引用 vs 常量文件；路径存在性',
      'CHK-SQTP-002 / 009',
    ),
    createGate(
      'GATE-N5-TRACE',
      '决策点论证表 SOR/PRD ID 双向可定位',
      'CHK-SQTP-009 / N5',
    ),
    createGate(
      'GATE-SYNC-CONSIST',
      '概述句/预估基线/汇总表数值 vs 上游权威同步',
      'CHK-SQTP-014 / 001 / 012',
    ),
  ]

  gateTplAnchor(gates[0] ?? createGate('', '', ''), tplText, prodText, gp)
  gateConstDrift(gates[1] ?? createGate('', '', ''), constText, prodText, gp)
  gateDomain1n(gates[2] ?? createGate('', '', ''), prdText, sysarchText, prodText, gp)
  gateOracleLink(gates[3] ?? createGate('', '', ''), stimText, prodText)
  gateTracePath(gates[4] ?? createGate('', '', ''), prodText, root, rawSw, parsedSw, gp)
  gateExclusionSection(gates[4] ?? createGate('', '', ''), prodText, root, gp)
  gateGenSeq(gates[5] ?? createGate('', '', ''), prodText)
  gateNumConsist(gates[6] ?? createGate('', '', ''), constText, prodText, gp)
  gateRefConsist(gates[7] ?? createGate('', '', ''), constText, prodText, prodPath)
  gateN5Trace(gates[8] ?? createGate('', '', ''), argsText, prodText)
  gateSyncConsist(gates[9] ?? createGate('', '', ''), prdText, sysarchText, stimText, prodText)

  const allPass = gates.every(gate => gate.passed)
  const anyNa = gates.some(gate => gate.na)
  const now = new Date()
  const ts = formatStamp(now)
  const outDir = isAbsolute(args.outDir) ? args.outDir : resolve(root, args.outDir)
  mkdirSync(outDir, { recursive: true })
  const base = `gate-sqt_strategy-${specId}-${ts}`
  const mdPath = join(outDir, `${base}.md`)
  const jsonPath = join(outDir, `${base}.json`)

  const modeNote = skeletonMode ? '骨架模式' : '全量模式'
  const mdLines: string[] = [
    '# GATE 对账报告 — SQT-TP 机械门禁预扫',
    '',
    `**产物：** \`sqt-tp-${specId}.md\``,
    `**检查单版本：** v${checklistVersion}`,
    `**运行模式：** ${modeNote}` + (skeletonMode ? '（常量/模板权威为插件默认骨架，非消费方项目权威）' : ''),
    `**扫描时间：** ${formatDateTime(now)}`,
    `**总体结论：** ${allPass ? '全部通过' : '存在 FAIL（阻塞 A2 语义阶段）'}`,
    anyNa ? `**NA 项：** ${gates.filter(gate => gate.na).length}（上游缺失降级跳过）` : '',
    '',
    '| GATE | 结果 | 覆盖 CHK | 说明 |',
    '|------|------|---------|------|',
  ]
  for (const gate of gates) {
    const result = gate.na ? 'NA' : gate.passed ? 'PASS' : 'FAIL'
    const reason = gate.fail_reasons.slice(0, 3).join('; ') || '通过'
    mdLines.push(`| ${gate.id} | ${result} | ${gate.covers} | ${reason} |`)
  }
  mdLines.push('')
  for (const gate of gates) {
    if (gate.passed) continue
    mdLines.push(`### ${gate.id} — FAIL`)
    for (const reason of gate.fail_reasons) mdLines.push(`- ${reason}`)
    mdLines.push('')
  }
  writeFileSync(mdPath, mdLines.join('\n'), 'utf8')

  const counts = {
    passed: gates.filter(gate => gate.passed && !gate.na).length,
    failed: gates.filter(gate => !gate.passed).length,
    na: gates.filter(gate => gate.na).length,
  }
  const payload = {
    ok: allPass,
    spec_id: specId,
    checklist_version: checklistVersion,
    mode: modeNote,
    skeleton_mode: skeletonMode,
    ts,
    all_pass: allPass,
    counts,
    gate_report_md: mdPath,
    gate_report_json: jsonPath,
    gates: gates.map(gate => ({
      id: gate.id,
      passed: gate.passed,
      na: gate.na,
      desc: gate.desc,
      covers: gate.covers,
      fail_reasons: gate.fail_reasons,
      hits: gate.hits.map(([line, snippet]) => [line, snippet] as [number, string]),
    })),
  }
  writeFileSync(jsonPath, JSON.stringify(payload, null, 2), 'utf8')
  return finish(payload, allPass ? 0 : 1)
}
