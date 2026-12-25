/**
 * Locate candidate TR files, run the mechanical pre-scan, and write scope.json.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/target-scan
 */

import { globSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  collectIdGroups,
  displayPosix,
  emitJson,
  isFile,
  pyRound,
  readText,
  splitRow,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** One parsed TR table row. */
interface TrRow {
  line: number
  header: string[]
  cells: string[]
}

/** One fuzzy-word hit. */
interface FuzzyHit {
  tr_id: string
  line: number
  word: string
  columns: string[]
}

/** One TR-ID sequence gap. */
interface IdGap {
  prefix: string
  from: number
  to: number
}

/** One non-testable row lacking an alternative-verification note. */
interface MissingAlt {
  tr_id: string
  line: number
}

/** One TR-ID that does not match the configured prefix. */
interface OffPrefix {
  tr_id: string
  line: number
}

/** Mechanical pre-scan result for one TR file. */
interface ScanResult {
  path: string
  tr_count: number
  testable_count: number
  tr_ids_head: string[]
  sections_present: number[]
  sections_missing: number[]
  id_gaps: IdGap[]
  off_prefix_ids: OffPrefix[]
  fuzzy_hits: FuzzyHit[]
  quant_coverage_pct: number | null
  nontestable_count: number
  nontestable_missing_alt: MissingAlt[]
  has_tr_table: boolean
}

/** Candidate file resolved and displayed. */
interface Candidate {
  abs: string
  display: string
  raw: string
}

const TRID_RE = /^TR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+/
const SEC_RE = /^#{2,3}\s*(\d+)\s*[.、:：]?\s*\S/

/** Model-facing description of the TR target scanner. */
export const description = 'Locate candidate TR files from explicit targets and a glob, run the '
  + 'mechanical pre-scan, and write the review scope manifest scope.json.'

/** Operation parameters mirroring the original `target-scan.py` CLI flags. */
export const parameters = {
  target: {
    type: 'array',
    items: { type: 'string' },
    description: 'Files confirmed for review (repeatable); defaults to every glob candidate.',
  },
  targetGlob: {
    type: 'string',
    required: true,
    description: 'Candidate TR file glob.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Review scope manifest scope.json output path.',
  },
  idPrefix: {
    type: 'string',
    required: true,
    description: 'TR-ID prefix.',
  },
  sectionRange: {
    type: 'string',
    required: true,
    description: 'Required section range (e.g. 4-6 or 4,5,6).',
  },
  fuzzyWords: {
    type: 'string',
    required: true,
    description: 'Comma-separated fuzzy word list.',
  },
  mode: {
    type: 'string',
    enum: ['A', 'B', 'C'],
    description: 'Confirmed review mode; omitted means only suggest a mode.',
  },
  confirmScope: {
    type: 'boolean',
    default: false,
    description: 'Whether the user confirmed scope and mode.',
  },
  modeAMax: {
    type: 'integer',
    required: true,
    description: 'Maximum TR count for mode A.',
  },
  modeBMax: {
    type: 'integer',
    required: true,
    description: 'Maximum TR count for mode B.',
  },
  modeCMin: {
    type: 'integer',
    required: true,
    description: 'Minimum TR count for mode C.',
  },
  quantWarnPct: {
    type: 'number',
    required: true,
    description: 'Quantitative coverage warning threshold.',
  },
  json: {
    type: 'boolean',
    description: 'Emit indented JSON (stdout is always JSON).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Parse data rows of TR tables inside a section. */
function parseTrRows(text: string, section = '4'): TrRow[] {
  const lines = text.split('\n')
  const rows: TrRow[] = []
  let current = ''
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const match = /^##\s*(\d+)/.exec(line)
    if (match !== null) current = match[1] ?? ''
    if (!line.trim().startsWith('|')) {
      index += 1
      continue
    }
    const block: Array<{ line: number; raw: string }> = []
    const blockSection = current
    while (index < lines.length && (lines[index] ?? '').trim().startsWith('|')) {
      block.push({ line: index + 1, raw: lines[index] ?? '' })
      index += 1
    }
    if (section && blockSection !== section) continue
    let header: string[] | null = null
    let headerAt: number | null = null
    for (let cursor = 0; cursor < block.length; cursor += 1) {
      const raw = block[cursor]?.raw ?? ''
      const cells = splitRow(raw)
      if (cells.some(cell => cell.toLowerCase().includes('tr-id'))) {
        header = cells
        headerAt = cursor
        break
      }
    }
    if (header === null || headerAt === null) continue
    for (const entry of block.slice(headerAt + 1)) {
      const cells = splitRow(entry.raw)
      if (cells.length === 0 || !TRID_RE.test(cells[0] ?? '')) continue
      rows.push({ line: entry.line, header, cells })
    }
  }
  return rows
}

/** Read one cell by matching header names case-insensitively. */
function cell(rec: TrRow, ...names: string[]): string {
  for (const name of names) {
    for (let index = 0; index < rec.header.length; index += 1) {
      const header = rec.header[index] ?? ''
      if (header.length > 0
        && header.toLowerCase().includes(name.toLowerCase())
        && index < rec.cells.length) {
        return rec.cells[index] ?? ''
      }
    }
  }
  return ''
}

/** Scan one TR file mechanically. */
function scanFile(
  absPath: string,
  displayPath: string,
  idPrefix: string,
  sections: number[],
  fuzzy: string[],
): ScanResult {
  const text = readText(absPath)
  const rows = parseTrRows(text)

  const seen = new Set<string>()
  const trIds: string[] = []
  for (const row of rows) {
    const tid = cell(row, 'TR-ID') || (row.cells[0] ?? '')
    if (!seen.has(tid)) {
      seen.add(tid)
      trIds.push(tid)
    }
  }

  const testable = rows.filter(row => !cell(row, 'TR-STATUS').toLowerCase().includes('non-testable'))
  const nTestable = testable.length

  const fuzzyHits: FuzzyHit[] = []
  for (const row of rows) {
    const tid = cell(row, 'TR-ID') || (row.cells[0] ?? '')
    for (const word of fuzzy) {
      const columns: string[] = []
      for (let index = 0; index < row.header.length; index += 1) {
        if (index < row.cells.length && (row.cells[index] ?? '').includes(word)) {
          columns.push(row.header[index] ?? '')
        }
      }
      if (columns.length > 0) {
        fuzzyHits.push({ tr_id: tid, line: row.line, word, columns })
        break
      }
    }
  }

  const hitSections = new Set<number>()
  for (const line of text.split('\n')) {
    const match = SEC_RE.exec(line)
    if (match !== null) hitSections.add(Number(match[1]))
  }
  const sectionsMissing = sections.filter(section => !hitSections.has(section))

  const groups = collectIdGroups(trIds)
  const idGaps: IdGap[] = []
  for (const [prefix, nums] of groups) {
    for (let index = 1; index < nums.length; index += 1) {
      const previous = nums[index - 1] ?? 0
      const current = nums[index] ?? 0
      if (current !== previous + 1) idGaps.push({ prefix, from: previous, to: current })
    }
  }

  const quant = testable.filter(row => /\d/.test(cell(row, '验证点', '期望结果', '量化指标')))
  const quantPct = nTestable > 0 ? pyRound(quant.length * 100.0 / nTestable, 1) : null

  const ntRows = rows.filter(row => cell(row, 'TR-STATUS').toLowerCase().includes('non-testable'))
  const ntMissingAlt: MissingAlt[] = ntRows
    .filter(row => !/替代|验证|审查/.test(row.cells.slice(1).join(' ')))
    .map(row => ({ tr_id: cell(row, 'TR-ID') || (row.cells[0] ?? ''), line: row.line }))

  const offPrefix: OffPrefix[] = []
  for (const row of rows) {
    const tid = cell(row, 'TR-ID') || (row.cells[0] ?? '')
    if (idPrefix.length > 0 && !tid.startsWith(idPrefix)) {
      offPrefix.push({ tr_id: tid, line: row.line })
    }
  }

  return {
    path: displayPath,
    tr_count: trIds.length,
    testable_count: nTestable,
    tr_ids_head: trIds.slice(0, 5),
    sections_present: [...hitSections].sort((a, b) => a - b),
    sections_missing: sectionsMissing,
    id_gaps: idGaps.slice(0, 20),
    off_prefix_ids: offPrefix.slice(0, 20),
    fuzzy_hits: fuzzyHits.slice(0, 50),
    quant_coverage_pct: quantPct,
    nontestable_count: ntRows.length,
    nontestable_missing_alt: ntMissingAlt,
    has_tr_table: rows.length > 0,
  }
}

/**
 * Run the TR target scanner.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const jsonOut = args.json === true
  const explicit: Candidate[] = (args.target ?? []).map(target => ({
    abs: resolve(ctx.cwd, target),
    display: displayPosix(target),
    raw: target,
  }))
  const missing = explicit.filter(entry => !isFile(entry.abs)).map(entry => normalize(entry.raw))
  if (missing.length > 0) {
    return emitJson({ ok: false, error: 'target_not_found', missing }, jsonOut, 3)
  }

  const candidates: Candidate[] = []
  let globbed: string[] = []
  try {
    globbed = globSync(args.targetGlob, { cwd: ctx.cwd })
  } catch (error) {
    // Invalid or inaccessible globs match nothing.
    void error
    globbed = []
  }
  for (const found of [...globbed].sort()) {
    const abs = resolve(ctx.cwd, found)
    if (isFile(abs)) candidates.push({ abs, display: displayPosix(found), raw: found })
  }
  const candidateAbs = new Set(candidates.map(candidate => candidate.abs))
  for (const entry of explicit) {
    if (!candidateAbs.has(entry.abs)) {
      candidates.push(entry)
      candidateAbs.add(entry.abs)
    }
  }
  if (candidates.length === 0) {
    return emitJson({
      ok: false,
      error: 'no_candidate_tr_files',
      target_glob: args.targetGlob,
      hint: '告知「未找到 {路径}」并列出候选请用户重选；用户坚持 → 以用户提供的 TR 文本片段为对象手工写 scope.json',
    }, jsonOut, 2)
  }

  let sections: number[]
  if ((args.sectionRange.match(/-/g)?.length ?? 0) === 1) {
    const [startText, endText] = args.sectionRange.split('-')
    const start = Number(startText ?? '')
    const end = Number(endText ?? '')
    sections = []
    for (let value = start; value <= end; value += 1) sections.push(value)
  } else {
    sections = args.sectionRange.split(',')
      .filter(item => item.trim().length > 0)
      .map(item => Number(item))
  }
  const fuzzy = args.fuzzyWords.split(',').map(item => item.trim()).filter(item => item.length > 0)

  const scanned = new Map<string, ScanResult>()
  for (const candidate of candidates) {
    scanned.set(candidate.abs, scanFile(candidate.abs, candidate.display, args.idPrefix, sections, fuzzy))
  }
  const chosen = explicit.length > 0 ? explicit : candidates
  const files: ScanResult[] = []
  for (const entry of chosen) {
    const result = scanned.get(entry.abs)
    if (result !== undefined) files.push(result)
  }
  const chosenAbs = new Set(chosen.map(entry => entry.abs))
  const allFiles = candidates
    .filter(candidate => !chosenAbs.has(candidate.abs))
    .map(candidate => ({
      path: candidate.display,
      tr_count: scanned.get(candidate.abs)?.tr_count ?? 0,
    }))
  const trTotal = files.reduce((sum, file) => sum + file.tr_count, 0)

  let suggested: 'A' | 'B' | 'C'
  if (candidates.length > 1 || trTotal >= args.modeCMin) suggested = 'C'
  else if (trTotal >= args.modeAMax) suggested = 'B'
  else suggested = 'A'

  const quantWarnSet = new Set<string>()
  for (const file of files) {
    if (file.quant_coverage_pct !== null && file.quant_coverage_pct < args.quantWarnPct) {
      quantWarnSet.add(file.path)
    }
  }
  const quantWarn = [...quantWarnSet].sort()
  const mode = args.mode ?? null

  const scope = {
    ok: true,
    scope_version: '1.0',
    mode,
    mode_suggested: suggested,
    mode_basis: {
      files: files.length,
      tr_total: trTotal,
      mode_a_max: args.modeAMax,
      mode_b_max: args.modeBMax,
      mode_c_min: args.modeCMin,
    },
    scope_confirmed: args.confirmScope === true,
    workspace_cwd: displayPosix(resolve(ctx.cwd)),
    target_glob: args.targetGlob,
    targets: files,
    not_covered: allFiles,
    totals: {
      files: files.length,
      tr_total: trTotal,
      testable_total: files.reduce((sum, file) => sum + file.testable_count, 0),
      fuzzy_hit_total: files.reduce((sum, file) => sum + file.fuzzy_hits.length, 0),
      sections_missing_total: files.reduce((sum, file) => sum + file.sections_missing.length, 0),
      id_gap_total: files.reduce((sum, file) => sum + file.id_gaps.length, 0),
      off_prefix_total: files.reduce((sum, file) => sum + file.off_prefix_ids.length, 0),
      nontestable_missing_alt_total: files.reduce(
        (sum, file) => sum + file.nontestable_missing_alt.length,
        0,
      ),
      quant_warn_files: quantWarn,
    },
    framework_note: files.every(file => file.has_tr_table)
      ? ''
      : '候选文件中存在无 TR 表结构的文件——审查框架面向测试需求（TR），'
        + '确认对象是否为 TR 产物；用户确认继续则按 8 维近似套用并在报告注明',
  }
  const outAbs = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, JSON.stringify(scope, null, 2), 'utf8')
  return emitJson({
    ok: true,
    scope: displayPosix(args.out),
    mode,
    mode_suggested: suggested,
    scope_confirmed: args.confirmScope === true,
    file_count: files.length,
    tr_total: trTotal,
    fuzzy_hit_total: scope.totals.fuzzy_hit_total,
    not_covered_count: allFiles.length,
    quant_warn_files: quantWarn.length,
  }, jsonOut, 0)
}
