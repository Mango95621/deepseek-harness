/**
 * Deterministic eight-dimension TR scoring engine.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/score-tr-engine
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One scored check item. */
interface CheckScore {
  score: number | null
  note: string
}

/** Check scores grouped by dimension and check id. */
type ScoreMap = Record<string, Record<string, CheckScore>>

/** One dimension check definition. */
interface DimCheckDef {
  sev: number
  name: string
}

/** One detail row in a dimension scorecard. */
interface DetailItem {
  cid: string
  name: string
  sev: number
  score: number | null
  note: string
}

/** Computed score for one dimension. */
interface DimComputation {
  score: number | null
  scoreIsInt: boolean
  avg: number | null
  worst: number
  detail: DetailItem[]
}

/** Computed score row with its dimension letter. */
interface DimRow extends DimComputation {
  dim: string
}

/** Machine-readable summary returned by {@link compute}. */
export interface TrScoreSummary {
  tr_file: string
  tr_count: number
  total: number | null
  band: string
  completeness: string
  scored_dims: number
  semantic_facts: boolean
  dims: Record<string, { score: number | null; avg: number | null; worst_deduct: number }>
}

/** Scorecard markdown and summary returned by {@link compute}. */
export interface TrScoreResult {
  card: string
  summary: TrScoreSummary
}

/** One parsed TR table row. */
interface TrRow {
  id: string
  prd: string
  sem: string
  weapon: string
  vp: string
  status: string
  note: string
  prio: string
}

/** One parsed markdown table. */
interface Table {
  header: string[]
  data: string[][]
}

const DIM_CHECKS: Record<string, Record<string, DimCheckDef>> = {
  A: {
    '001': { sev: 3, name: '显式全覆盖' },
    '002': { sev: 2, name: '隐含覆盖' },
    '003': { sev: 2, name: '负向覆盖' },
    '004': { sev: 2, name: '无超范围' },
    '005': { sev: 2, name: '分布健康' },
    '006': { sev: 2, name: '领域强制' },
  },
  B: {
    '007': { sev: 2, name: '激励明确' },
    '008': { sev: 2, name: '观测明确' },
    '009': { sev: 3, name: '判据明确' },
    '010': { sev: 2, name: '可执行' },
    '011': { sev: 2, name: 'non-testable 替代' },
  },
  C: {
    '012': { sev: 3, name: '量化覆盖率' },
    '013': { sev: 2, name: '零模糊词' },
    '014': { sev: 2, name: '量化保真' },
  },
  D: {
    '015': { sev: 2, name: '单断言' },
    '016': { sev: 2, name: '复合拆分' },
    '017': { sev: 1, name: '无过度拆分' },
    '018': { sev: 1, name: '粒度一致' },
  },
  E: {
    '019': { sev: 3, name: '来源真实' },
    '020': { sev: 2, name: '语义对应' },
    '021': { sev: 2, name: '双向追溯' },
    '022': { sev: 1, name: 'TR→TC 预留' },
  },
  F: {
    '023': { sev: 2, name: '无矛盾' },
    '024': { sev: 2, name: '上游合规' },
    '025': { sev: 2, name: '无重复' },
    '026': { sev: 1, name: '编号规范' },
  },
  G: {
    '027': { sev: 2, name: '风险分级' },
    '028': { sev: 2, name: '高风险强度' },
    '029': { sev: 2, name: '安全法规标注' },
  },
  H: {
    '030': { sev: 1, name: '元信息' },
    '031': { sev: 2, name: '诊断自洽' },
    '032': { sev: 1, name: '待澄清项' },
    '033': { sev: 1, name: '变更履历' },
  },
}

const DIM_WEIGHT = 0.125
const FUZZY_WORDS = ['正常', '正确', '及时', '适当', '若干', '一段时间', '合理'] as const
const THRESHOLD = { negative: 0.10, bva: 0.10, state: 0.10, quant: 0.90 } as const

const DEDUCT: Record<string, number> = {
  no_conflict: 50,
  quant_matches_upstream: 50,
  trace_real: 60,
  semantic_match: 60,
  has_judgment: 40,
  observation_external: 20,
  reachable: 20,
  has_stimulus: 20,
  no_duplicate: 10,
  is_single_assertion: 10,
  composite_split: 10,
  no_over_split: 10,
  granularity_consistent: 10,
  implicit_covered: 10,
  no_over_scope: 10,
  mandatory_scenario: 10,
  bidirectional: 10,
  upstream_compliant: 10,
  high_risk_intensity: 10,
}

const MECH_DEDUCT: Record<string, Record<string, number>> = {
  A: { '001': 40, '003': 40, '005': 40 },
  B: { '011': 10 },
  C: { '012': 40, '013': 10 },
  E: { '019': 60 },
  F: { '026': 10 },
  G: { '027': 10, '029': 10 },
  H: { '030': 10, '031': 10, '032': 10, '033': 10 },
}

const SEMANTIC_KEY: Record<string, Record<string, string>> = {
  A: { '002': 'implicit_covered', '004': 'no_over_scope', '006': 'mandatory_scenario' },
  B: {
    '007': 'has_stimulus',
    '008': 'observation_external',
    '009': 'has_judgment',
    '010': 'reachable',
  },
  C: { '014': 'quant_matches_upstream' },
  D: {
    '015': 'is_single_assertion',
    '016': 'composite_split',
    '017': 'no_over_split',
    '018': 'granularity_consistent',
  },
  E: { '020': 'semantic_match', '021': 'bidirectional' },
  F: { '023': 'no_conflict', '024': 'upstream_compliant', '025': 'no_duplicate' },
  G: { '028': 'high_risk_intensity' },
}

const TRID_PAT = /^TR-[A-Z0-9]+(?:-[A-Z0-9]+)*-\d+/
const REQ_RE = /REQ-[A-Z]+-\d+/
const REQ_RANGE_RE = /REQ-[A-Z]+-\d+~\s*REQ-[A-Z]+-\d+/
const DIM_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const

/** Model-facing description of the TR scoring engine. */
export const description = 'Score one TR markdown file across eight weighted dimensions using '
  + 'deterministic mechanical checks and optional semantic facts JSON.'

/** Operation parameters mirroring the original `score_tr_engine.py` CLI flags. */
export const parameters = {
  trFile: {
    type: 'string',
    required: true,
    description: 'TR markdown file to score.',
  },
  facts: {
    type: 'string',
    description: 'Optional semantic facts JSON path.',
  },
  out: {
    type: 'string',
    description: 'Optional scorecard markdown output path.',
  },
  json: {
    type: 'boolean',
    description: 'Print only the machine-readable summary JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Test whether a value is a plain JSON object.
 * @param value - value to inspect.
 * @returns true when the value is a non-array object.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python truthiness for JSON values.
 * @param value - value to test.
 * @returns Python-style boolean truthiness.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` for scalar values used in string interpolation.
 * @param value - value to render.
 * @returns Python-style string.
 */
export function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return String(value)
}

/**
 * Python-style repr of a string list.
 * @param items - strings to render.
 * @returns list repr such as `['a', 'b']`.
 */
export function pyStrList(items: readonly string[]): string {
  return `[${items.map((item) => {
    if (!item.includes("'")) return `'${item}'`
    if (!item.includes('"')) return `"${item}"`
    return `'${item.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
  }).join(', ')}]`
}

/**
 * Python-style repr of an integer list.
 * @param items - integers to render.
 * @returns list repr such as `[1, 2]`.
 */
export function pyIntList(items: readonly number[]): string {
  return `[${items.join(', ')}]`
}

/**
 * Format a Python float for card text (`100.0` rather than `100`).
 * @param value - numeric value.
 * @returns formatted number text.
 */
export function pyFloat(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/**
 * Python round-half-even rounding.
 * @param value - number to round.
 * @param digits - decimal digits to keep.
 * @returns rounded number.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const lower = Math.floor(scaled)
  const diff = scaled - lower
  if (Math.abs(diff - 0.5) < 1e-9) {
    const rounded = lower % 2 === 0 ? lower : lower + 1
    return rounded / factor
  }
  return Math.round(scaled) / factor
}

/**
 * Format a number like Python `f"{value:.{digits}f}"`.
 * @param value - number to format.
 * @param digits - decimal digits to keep.
 * @returns fixed-point text.
 */
export function pyFixed(value: number, digits: number): string {
  return pyRound(value, digits).toFixed(digits)
}

/**
 * Strip any characters from the provided set at both ends of a string.
 * @param value - input text.
 * @param chars - characters to strip.
 * @returns trimmed text.
 */
export function stripChars(value: string, chars: string): string {
  const set = new Set(chars)
  let start = 0
  let end = value.length
  while (start < end && set.has(value[start] ?? '')) start += 1
  while (end > start && set.has(value[end - 1] ?? '')) end -= 1
  return value.slice(start, end)
}

/**
 * Split a markdown table row into trimmed cells.
 * @param line - raw table line.
 * @returns trimmed cells.
 */
export function splitRow(line: string): string[] {
  return stripChars(line.trim(), '|').split('|').map(cell => cell.trim())
}

/**
 * Escape regular-expression metacharacters.
 * @param value - literal text.
 * @returns escaped pattern text.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Split text using Python `str.splitlines()` rules.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Convert a path to forward slashes like Python `Path.as_posix()`.
 * @param value - path text.
 * @returns forward-slash path text.
 */
function toPosix(value: string): string {
  return process.platform === 'win32' ? value.replaceAll('\\', '/') : value
}

/**
 * Normalize a path for display as a POSIX path.
 * @param value - path text.
 * @returns normalized POSIX path.
 */
export function displayPosix(value: string): string {
  const posix = toPosix(value)
  const absolute = posix.startsWith('/')
  const out: string[] = []
  for (const part of posix.split('/')) {
    if (part === '' || part === '.') continue
    out.push(part)
  }
  if (out.length === 0) return absolute ? '/' : '.'
  const joined = out.join('/')
  return absolute ? `/${joined}` : joined
}

/**
 * Join a display path with a relative path, honoring absolute overrides.
 * @param base - base display path.
 * @param child - child path.
 * @returns joined POSIX display path.
 */
export function joinPathDisplay(base: string, child: string): string {
  if (isAbsolute(child) || child.startsWith('/') || /^[A-Za-z]:[\\/]/.test(child)) {
    return displayPosix(child)
  }
  const basePosix = displayPosix(base)
  const childPosix = displayPosix(child)
  if (basePosix === '.') return childPosix
  return `${basePosix.replace(/\/+$/, '')}/${childPosix}`
}

/**
 * Serialize a JSON value with Python's default single-line separators.
 * @param value - JSON-compatible value.
 * @returns single-line JSON text.
 */
export function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NaN'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return JSON.stringify(String(value))
}

/**
 * Serialize a payload as pretty or Python-compact JSON and attach it as data.
 * @param payload - structured result payload.
 * @param asJson - whether to emit indented JSON.
 * @param exitCode - process-style exit code.
 * @returns script result with JSON output and structured data.
 */
export function emitJson(payload: JsonRecord, asJson: boolean, exitCode: number): ScriptResult {
  const output = asJson ? JSON.stringify(payload, null, 2) : pyJsonCompact(payload)
  return { exitCode, output, data: payload }
}

/**
 * Group TR ids by their non-numeric prefix and numeric suffix.
 * @param ids - TR ids to group.
 * @returns prefix to numeric suffixes in input order.
 */
export function collectIdGroups(ids: readonly string[]): Map<string, number[]> {
  const groups = new Map<string, number[]>()
  for (const id of ids) {
    const match = /^(.*?)(\d+)$/.exec(id)
    if (match === null) continue
    const prefix = match[1] ?? ''
    const value = Number(match[2])
    const list = groups.get(prefix)
    if (list === undefined) groups.set(prefix, [value])
    else list.push(value)
  }
  return groups
}

/**
 * Format a local timestamp as `YYYY-MM-DD HH:mm:ss`.
 * @param date - date to format.
 * @returns formatted local timestamp.
 */
export function formatDateTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Read UTF-8 text with universal newlines, optionally stripping a BOM.
 * @param path - file path.
 * @param stripBom - whether to remove a leading BOM (Python `utf-8-sig`).
 * @returns normalized text.
 */
export function readText(path: string, stripBom = false): string {
  let text = readFileSync(path, 'utf8')
  if (stripBom) text = text.replace(/^\uFEFF/, '')
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Test whether a path names an existing regular file.
 * @param path - path to inspect.
 * @returns true for a readable regular file.
 */
export function isFile(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    return statSync(path).isFile()
  } catch (error) {
    // A path that cannot be stat'd is not a usable file.
    void error
    return false
  }
}

/**
 * Test whether a path names an existing directory.
 * @param path - path to inspect.
 * @returns true for a readable directory.
 */
export function isDirectory(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    // A path that cannot be stat'd is not a usable directory.
    void error
    return false
  }
}

/**
 * List files under a directory, sorted by relative POSIX path.
 * @param rootAbs - directory to walk.
 * @returns absolute and relative POSIX paths for every file.
 */
export function walkFiles(rootAbs: string): Array<{ abs: string; rel: string }> {
  const out: Array<{ abs: string; rel: string }> = []
  const visit = (dirAbs: string, relDir: string): void => {
    const names = readdirSync(dirAbs).sort()
    for (const name of names) {
      const abs = join(dirAbs, name)
      const rel = relDir.length > 0 ? `${relDir}/${name}` : name
      let info
      try {
        info = statSync(abs)
      } catch (error) {
        // Unreadable entries behave like a failed Path.is_file() check.
        void error
        continue
      }
      if (info.isDirectory()) visit(abs, rel)
      else if (info.isFile()) out.push({ abs, rel })
    }
  }
  visit(rootAbs, '')
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

/** Parse TR frontmatter key-value lines. */
function parseFrontmatter(text: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---/.exec(text)
  const data: Record<string, string> = {}
  if (match === null) return data
  for (const line of (match[1] ?? '').split('\n')) {
    const index = line.indexOf(':')
    if (index === -1) continue
    const key = line.slice(0, index).trim()
    const value = stripChars(line.slice(index + 1).trim(), '"\'')
    data[key] = value
  }
  return data
}

/** Parse every markdown table into header and data rows. */
function parseTables(text: string): Table[] {
  const rows: string[][] = []
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('|')) {
      rows.push(splitRow(line))
    }
  }
  const tables: Table[] = []
  let index = 0
  while (index < rows.length) {
    const row = rows[index] ?? []
    const first = row[0] ?? ''
    if (first.length > 0 && TRID_PAT.test(first)) {
      index += 1
      continue
    }
    const isHeader = row.length > 0
      && row.some(cell => cell.toLowerCase().includes('tr-id') || cell.toLowerCase().includes('prd-id'))
    if (isHeader) {
      const header = row
      let cursor = index + 1
      const data: string[][] = []
      while (cursor < rows.length) {
        const candidate = rows[cursor] ?? []
        if (candidate.length === 0) break
        if (candidate.some(cell => cell.toLowerCase().includes('tr-id') || cell.toLowerCase().includes('prd-id'))) break
        data.push(candidate)
        cursor += 1
      }
      tables.push({ header, data })
      index = cursor
    } else {
      index += 1
    }
  }
  return tables
}

/** Find a column index whose header contains one of the requested names. */
function colIdx(header: string[], names: readonly string[]): number | null {
  for (const name of names) {
    for (let index = 0; index < header.length; index += 1) {
      const cell = header[index] ?? ''
      if (cell.length > 0 && cell.toLowerCase().includes(name.toLowerCase())) return index
    }
  }
  return null
}

/** Compute deterministic mechanical check scores. */
function mechanicalScores(text: string, fm: Record<string, string>): {
  mech: ScoreMap
  trCount: number
} {
  const trRows: TrRow[] = []
  let iSem: number | null = null
  let iW: number | null = null
  let iVp: number | null = null
  for (const table of parseTables(text)) {
    const iTr = colIdx(table.header, ['TR-ID'])
    const iPrd = colIdx(table.header, ['PRD-ID'])
    if (iTr === null || iPrd === null) continue
    iSem = colIdx(table.header, ['语义维度'])
    iW = colIdx(table.header, ['主武器'])
    iVp = colIdx(table.header, ['验证点'])
    const iSt = colIdx(table.header, ['TR-STATUS'])
    const iNt = colIdx(table.header, ['备注'])
    const iPr = colIdx(table.header, ['优先级'])
    for (const row of table.data) {
      const first = row[iTr] ?? ''
      if (row.length <= iTr || !/^TR-/.test(first)) continue
      const pick = (index: number | null): string =>
        index !== null && row.length > index ? (row[index] ?? '') : ''
      trRows.push({
        id: first,
        prd: pick(iPrd),
        sem: pick(iSem),
        weapon: pick(iW),
        vp: pick(iVp),
        status: pick(iSt),
        note: pick(iNt),
        prio: pick(iPr),
      })
    }
  }

  const seen = new Set<string>()
  const deduped = trRows.filter((row) => {
    if (seen.has(row.id)) return false
    seen.add(row.id)
    return true
  })
  trRows.length = 0
  trRows.push(...deduped)
  const testable = trRows.filter(row => !row.status.includes('non-testable'))
  const nTestable = testable.length || 1

  let prdRange = Object.hasOwn(fm, 'PRD 范围') ? (fm['PRD 范围'] ?? '') : ''
  if (!REQ_RANGE_RE.test(prdRange)) {
    const match = REQ_RANGE_RE.exec(text)
    if (match !== null) prdRange = match[0]
  }
  let expected = 0
  const rangeMatch = REQ_RANGE_RE.exec(prdRange)
  if (rangeMatch !== null) {
    const [a, b] = rangeMatch[0].split('~')
    const anMatch = /(\d+)$/.exec(a ?? '')
    const bnMatch = /(\d+)$/.exec(b ?? '')
    const an = Number(anMatch?.[1] ?? NaN)
    const bn = Number(bnMatch?.[1] ?? NaN)
    expected = bn - an + 1
  }
  const coveredSet = new Set<string>()
  for (const row of trRows) {
    const match = REQ_RE.exec(row.prd)
    if (match !== null) coveredSet.add(match[0])
  }
  const covered = coveredSet.size
  const a001 = expected !== 0 ? Math.min(100.0, pyRound(covered * 100.0 / expected, 1)) : null

  let a003: number | null
  let a005: number | null
  let a003Note: string
  let a005Note: string
  if (iSem !== null && iW !== null) {
    const neg = testable.filter(row => row.sem.includes('V3') || row.sem.includes('异常')).length / nTestable
    const bva = testable.filter(row => row.sem.includes('V2') || row.weapon.includes('BVA')).length / nTestable
    const stt = testable.filter(row => row.weapon.includes('STT') || row.sem.includes('V5')).length / nTestable
    a003 = neg < THRESHOLD.negative
      ? Math.min(100.0, pyRound(neg * 100 / THRESHOLD.negative, 1))
      : 100.0
    a005 = Math.min(100.0, pyRound(Math.min(
      bva / THRESHOLD.bva,
      neg / THRESHOLD.negative,
      stt / THRESHOLD.state,
    ) * 100, 1))
    a003Note = `负向占比 ${pyFixed(neg * 100, 1)}%`
    a005Note = `BVA ${pyFixed(bva * 100, 0)}%/异常 ${pyFixed(neg * 100, 0)}%/状态 ${pyFixed(stt * 100, 0)}%`
  } else {
    a003 = null
    a005 = null
    a003Note = 'N/A（文件无 语义维度/主武器 列，非 FUNC 结构）'
    a005Note = 'N/A（文件无 语义维度/主武器 列，非 FUNC 结构）'
  }

  const ntRows = trRows.filter(row => row.status.includes('non-testable'))
  const hasAlt = (row: TrRow): boolean =>
    row.note.includes('替代') || row.note.includes('验证') || row.note.includes('审查')
  let b011: number
  if (ntRows.every(hasAlt)) b011 = 100.0
  else if (ntRows.length > 0) b011 = 100.0 - 20 * ntRows.filter(row => !hasAlt(row)).length
  else b011 = 100.0

  let c012: number | null
  let c013: number | null
  let c012Note: string
  let c013Note: string
  if (iVp !== null) {
    const q = testable.filter(row => /\d/.test(row.vp)).length
    c012 = Math.min(100.0, pyRound(q * 100.0 / nTestable, 1))
    const fz = testable.filter(row => FUZZY_WORDS.some(word => row.vp.includes(word))).length
    c013 = Math.max(0.0, 100.0 - 20 * fz)
    c012Note = `量化覆盖率 ${q}/${nTestable}`
    c013Note = `模糊词 ${fz}`
  } else {
    c012 = null
    c013 = null
    c012Note = 'N/A（文件无 验证点 列）'
    c013Note = 'N/A（文件无 验证点 列）'
  }

  const anyReq = trRows.some(row => REQ_RE.test(row.prd))
  let e019: number | null
  let e019Note: string
  if (anyReq) {
    const e019Bad = trRows.filter(row => !REQ_RE.test(row.prd)).length
    e019 = Math.max(0.0, 100.0 - 20 * e019Bad)
    e019Note = `来源泛指/缺 REQ ${e019Bad}`
  } else {
    e019 = null
    e019Note = 'N/A（PRD-ID 列无 REQ-ID，协议派生/IF 结构，需协议引用口径评分）'
  }

  const e022 = /TR→TC|对应TC|TC-ID|对应TC/.test(text) ? 100.0 : 60.0

  const groups = collectIdGroups(trRows.map(row => row.id))
  let gaps = 0
  for (const nums of groups.values()) {
    for (let index = 1; index < nums.length; index += 1) {
      if (nums[index] !== (nums[index - 1] ?? 0) + 1) gaps += 1
    }
  }
  const f026 = Math.max(0.0, 100.0 - 15 * gaps)

  const prioBands = new Set<string>()
  for (const row of trRows) {
    const match = /P\d/.exec(row.prio)
    if (match !== null) prioBands.add(match[0])
  }
  const g027 = prioBands.size >= 2 ? 100.0 : 50.0

  const g029 = /ASIL|GB\s*17761|GB17761|法规|标准条款|SAFE|REG/.test(text) ? 100.0 : 60.0

  const metaFields = ['文档编号', '版本', '日期', '状态']
  let metaHits = 0
  for (const field of metaFields) {
    if (new RegExp(`\\|\\s*${escapeRegExp(field)}\\s*\\|`).test(text)) metaHits += 1
  }
  const h030 = 100.0 * metaHits / metaFields.length
  let h031: number | null
  let h031Note: string
  const mQ = /量化覆盖率[^\n]*?=\s*([\d.]+)%/.exec(text)
  if (mQ !== null && c012 !== null) {
    h031 = Math.abs(Number(mQ[1]) - c012) <= 1.5 ? 100.0 : 60.0
    h031Note = `§5 声称 ${mQ[1]}% vs 实测 ${pyFloat(c012)}`
  } else {
    h031 = null
    h031Note = 'N/A（未找到可比的量化覆盖率声称）'
  }
  const h032 = /待澄清|澄清项|Q-\d/.test(text) ? 100.0 : 50.0
  const h033 = /变更履历|变更历史|修订/.test(text) ? 100.0 : 50.0

  const mech: ScoreMap = {
    A: {
      '001': { score: a001, note: `显式覆盖 ${covered}/${expected !== 0 ? expected : '?'}` },
      '003': { score: a003, note: a003Note },
      '005': { score: a005, note: a005Note },
    },
    B: {
      '011': { score: b011, note: `non-testable ${ntRows.length} 替代验证` },
    },
    C: {
      '012': { score: c012, note: c012Note },
      '013': { score: c013, note: c013Note },
    },
    E: {
      '019': { score: e019, note: e019Note },
      '022': { score: e022, note: 'TR→TC 矩阵' },
    },
    F: {
      '026': { score: f026, note: `编号跳号 ${gaps}` },
    },
    G: {
      '027': { score: g027, note: `优先级档 ${pyStrList([...prioBands].sort())}` },
      '029': { score: g029, note: '安全/法规标注' },
    },
    H: {
      '030': { score: h030, note: '元信息' },
      '031': { score: h031, note: h031Note },
      '032': { score: h032, note: '待澄清' },
      '033': { score: h033, note: '变更履历' },
    },
  }
  return { mech, trCount: trRows.length }
}

/** Compute semantic check scores from binary facts. */
function semanticScores(facts: JsonRecord | null, dimSemantic: Record<string, string[]>): ScoreMap {
  const out: ScoreMap = {}
  const perTrRaw = facts !== null && isRecord(facts.per_tr) ? facts.per_tr : {}
  for (const [dim, checks] of Object.entries(dimSemantic)) {
    const dimOut: Record<string, CheckScore> = {}
    out[dim] = dimOut
    for (const cid of checks) {
      const key = SEMANTIC_KEY[dim]?.[cid] ?? cid
      const vals: number[] = []
      for (const entry of Object.values(perTrRaw)) {
        if (!isRecord(entry)) continue
        const dimRaw = entry[dim]
        const dimFacts: JsonRecord = isRecord(dimRaw) ? dimRaw : {}
        if (!Object.hasOwn(dimFacts, key)) continue
        const value = dimFacts[key]
        if (value === null || value === undefined) continue
        vals.push(pyTruthy(value) ? 1 : 0)
      }
      if (vals.length > 0) {
        const passed = vals.reduce((sum, value) => sum + value, 0)
        dimOut[cid] = {
          score: pyRound(passed * 100.0 / vals.length, 1),
          note: `${key} 通过 ${passed}/${vals.length}`,
        }
      } else {
        dimOut[cid] = { score: null, note: `${key} 未评分（facts.json 缺失该事实）` }
      }
    }
  }
  return out
}

/** Aggregate one dimension with its worst-defect floor. */
function dimScore(mech: ScoreMap, sem: ScoreMap, dim: string, worst: number): DimComputation {
  const checks = DIM_CHECKS[dim] ?? {}
  let num = 0
  let den = 0
  const detail: DetailItem[] = []
  for (const [cid, def] of Object.entries(checks)) {
    let score: number | null = null
    let note = ''
    const mechanical = mech[dim]?.[cid]
    if (mechanical !== undefined) {
      score = mechanical.score
      note = mechanical.note
    } else {
      const semantic = sem[dim]?.[cid]
      if (semantic !== undefined) {
        score = semantic.score
        note = semantic.note
      }
    }
    if (score === null) {
      detail.push({ cid, name: def.name, sev: def.sev, score: null, note: note || 'N/A（未评分）' })
      continue
    }
    num += def.sev * score
    den += def.sev
    detail.push({ cid, name: def.name, sev: def.sev, score, note })
  }
  if (den === 0) return { score: null, scoreIsInt: false, avg: null, worst, detail }
  const avg = pyRound(num / den, 1)
  const floor = 100 - worst
  let score = avg
  let scoreIsInt = false
  if (worst && floor < avg) {
    score = floor
    scoreIsInt = true
  }
  return { score, scoreIsInt, avg, worst, detail }
}

/** Format one dimension score for card text. */
function scoreText(row: DimRow): string {
  if (row.score === null) return 'None'
  return row.scoreIsInt ? String(row.score) : pyFloat(row.score)
}

/**
 * Score one TR file deterministically.
 * @param trFile - TR markdown path, relative to `cwd` or absolute.
 * @param factsPath - optional facts JSON path, relative to `cwd` or absolute.
 * @param cwd - workspace root used to resolve relative paths.
 * @returns the scorecard markdown and machine-readable summary.
 */
export function compute(trFile: string, factsPath: string | null, cwd: string): TrScoreResult {
  const text = readFileSync(resolve(cwd, trFile), 'utf8').replace(/\r\n?/g, '\n')
  const fm = parseFrontmatter(text)
  const { mech, trCount } = mechanicalScores(text, fm)

  let facts: JsonRecord | null = null
  if (factsPath !== null && factsPath.length > 0) {
    const factsAbs = resolve(cwd, factsPath)
    if (existsSync(factsAbs)) {
      const parsed: unknown = JSON.parse(readFileSync(factsAbs, 'utf8'))
      facts = isRecord(parsed) ? parsed : null
    }
  }
  const dimSemantic: Record<string, string[]> = {}
  for (const [dim, checks] of Object.entries(DIM_CHECKS)) {
    dimSemantic[dim] = Object.keys(checks)
  }
  const sem = semanticScores(facts, dimSemantic)

  const worstPerDim: Record<string, number> = {}
  const perTrRaw = facts !== null && isRecord(facts.per_tr) ? facts.per_tr : {}
  for (const dim of DIM_ORDER) {
    let worst = 0
    for (const entry of Object.values(perTrRaw)) {
      if (!isRecord(entry)) continue
      const dimRaw = entry[dim]
      const dimFacts: JsonRecord = isRecord(dimRaw) ? dimRaw : {}
      if (Object.hasOwn(dimFacts, 'worst_deduct')) {
        const value = Number(dimFacts.worst_deduct)
        if (Number.isFinite(value)) worst = Math.max(worst, Math.trunc(value))
      } else {
        for (const [key, value] of Object.entries(dimFacts)) {
          if (value === false && Object.hasOwn(DEDUCT, key)) {
            worst = Math.max(worst, DEDUCT[key] ?? 0)
          }
        }
      }
    }
    for (const [cid, deduct] of Object.entries(MECH_DEDUCT[dim] ?? {})) {
      const entry = mech[dim]?.[cid]
      if (entry === undefined) continue
      const score = entry.score
      if (score === null) continue
      if (cid === '012' && score >= THRESHOLD.quant * 100) continue
      if (score < 100) worst = Math.max(worst, deduct)
    }
    worstPerDim[dim] = worst
  }

  const rows: DimRow[] = []
  let totalSum = 0
  let scoredDims = 0
  for (const dim of DIM_ORDER) {
    const computed = dimScore(mech, sem, dim, worstPerDim[dim] ?? 0)
    const row: DimRow = { dim, ...computed }
    rows.push(row)
    if (row.score === null) continue
    totalSum += row.score * DIM_WEIGHT
    scoredDims += 1
  }

  let total: number | null
  let completeness: string
  if (scoredDims < 8) {
    total = scoredDims > 0 ? pyRound(totalSum / (scoredDims * DIM_WEIGHT), 1) : null
    completeness = `（仅 ${scoredDims}/8 维已评分；未评分维度需 facts.json 补齐语义事实）`
  } else {
    total = pyRound(totalSum, 1)
    completeness = ''
  }
  const bandScore = total ?? 0
  const band = bandScore >= 90
    ? 'approved（≥90，可放行）'
    : bandScore >= 80
      ? 'conditional（80~89，附条件）'
      : 'rejected（<80，需修正）'

  const out: string[] = []
  out.push(`# TR 八维加权评分卡 — ${basename(trFile)}`)
  out.push('')
  out.push('> 评分口径：总分 100；8 维等权重 **0.125**；每维 0~100；维度内按检查项严重度加权（B=3/M=2/Min=1）。')
  out.push(`> 引擎：score_tr_engine.py（确定性，无 LLM，同输入必同输出）｜ TR 总数 ${trCount}｜ 语义事实：${pyTruthy(facts) ? 'facts.json' : '未提供'}`)
  out.push('')
  out.push('| 维度 | 维度分(0~100) | 总分贡献(×0.125) | 关键检查项子分 |')
  out.push('|------|--------------|-----------------|---------------|')
  for (const row of rows) {
    const score = row.score
    if (score === null) {
      const subs = row.detail.map(item => `${item.cid}:N/A`).join('；')
      out.push(`| ${row.dim} | **N/A**（未评分） | — | ${subs} |`)
      continue
    }
    const subs = row.detail
      .map(item => `${item.cid}:${item.score === null ? 'None' : pyFloat(item.score)}`)
      .join('；')
    const avg = row.avg ?? 0
    const floorTag = row.worst
      ? `（均值${pyFloat(avg)}，地板${100 - row.worst}）`
      : `（均值${pyFloat(avg)}）`
    out.push(
      `| ${row.dim} | **${scoreText(row)}**${floorTag} | `
      + `${pyFloat(pyRound(score * DIM_WEIGHT, 1))} | ${subs} |`,
    )
  }
  out.push(`| **总分** | **${total === null ? 'None' : pyFloat(total)}** | **100** | — |`)
  out.push('')
  out.push(`**分档：${band}**${completeness}`)
  out.push('')
  out.push('### 检查项明细')
  for (const row of rows) {
    const headerScore = row.score === null ? 'N/A' : row.scoreIsInt ? String(row.score) : pyFloat(row.score)
    const floorPart = row.worst ? `，最坏扣分 ${row.worst}（地板 ${100 - row.worst}）` : ''
    out.push(`#### 维度 ${row.dim}（${headerScore}${floorPart}）`)
    out.push('')
    out.push('| 检查项 | 严重度权重 | 子分 | 说明 |')
    out.push('|--------|-----------|------|------|')
    for (const item of row.detail) {
      out.push(
        `| ${item.cid} ${item.name} | ${item.sev} | `
        + `${item.score === null ? 'N/A' : pyFloat(item.score)} | ${item.note} |`,
      )
    }
    out.push('')
  }
  out.push('> 门控说明：评分卡为健康画像；4 条 Blocking 门控仍为放行开关（任一不过即 rejected，即使总分 ≥90）。')

  const dimsSummary: TrScoreSummary['dims'] = {}
  for (const row of rows) {
    dimsSummary[row.dim] = {
      score: row.score,
      avg: row.avg,
      worst_deduct: row.worst,
    }
  }
  return {
    card: out.join('\n'),
    summary: {
      tr_file: displayPosix(trFile),
      tr_count: trCount,
      total,
      band,
      completeness,
      scored_dims: scoredDims,
      semantic_facts: pyTruthy(facts),
      dims: dimsSummary,
    },
  }
}

/**
 * Run the TR scoring engine CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed scorecard or JSON, and structured summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const factsPath = args.facts !== undefined && args.facts.length > 0 ? args.facts : null
    const { card, summary } = compute(args.trFile, factsPath, ctx.cwd)
    if (args.json === true) {
      const payload = { ok: true, ...summary }
      return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
    }
    let output = card
    if (args.out !== undefined && args.out.length > 0) {
      const outAbs = resolve(ctx.cwd, args.out)
      writeFileSync(outAbs, card, 'utf8')
      output += `\n\n[OK] 评分卡已写入 ${args.out}`
    }
    return { exitCode: 0, output, data: summary }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
}
