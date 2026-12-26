/**
 * Mechanical SQT-TR metric counting: TR totals, status distribution, quantified
 * numerator/exemptions, D2/D3/D6/D8 keyword hits, NFR subsections, and IF
 * cmd_id baseline/coverage.
 * Converted from `quantify-tr-metrics.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-tr-analysis/quantify-tr-metrics
 */

import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const ROW_RE = /^\s*\|\s*(TR-FUNC|TR-NFR|TR-IF)-[A-Z0-9]+(-[A-Z0-9]+)?-\d{3}\s*\|/
const TYPE_RE = /non-quantized-by-design:(state-transition|enum-consistency|spec-conformance|domain-inherent)/
const TESTABLE_RE = /(?<!-)\btestable\b(?!-)/
const STATUS_KEYS = ['testable', 'non-testable', 'pending'] as const

/* jscpd:ignore-start -- Python-compatible path, glob, text, and formatting helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join a base directory and a glob pattern using Python `os.path.join` semantics. */
function joinPattern(base: string, pattern: string): string {
  return isAbsolute(pattern) ? pattern : join(base, pattern)
}

/** List one glob pattern sorted and POSIX-normalized. */
function listGlob(cwd: string, pattern: string): string[] {
  return globSync(toPosix(pattern), { cwd }).map(toPosix).sort()
}

/** Read text with universal newline normalization. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read a path resolved against the workspace root. */
function readAt(cwd: string, path: string): string {
  return readText(resolve(cwd, path))
}

/** Split text into lines like Python `str.splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Escape one literal string for use in a regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Return all full matches of a pattern. */
function allMatches(text: string, pattern: RegExp): string[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return [...text.matchAll(new RegExp(pattern.source, flags))].map(match => match[0])
}

/** Count non-overlapping literal occurrences like Python `text.count`. */
function countLiteral(text: string, needle: string): number {
  if (needle.length === 0) return text.length + 1
  let count = 0
  let index = 0
  for (;;) {
    const found = text.indexOf(needle, index)
    if (found < 0) return count
    count += 1
    index = found + needle.length
  }
}

/** Python rounding to a number of decimal places. */
function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/** Format a ratio as a whole percentage like Python `:.0%`. */
function percent0(value: number): string {
  return `${Math.round(value * 100)}%`
}

/** Split a comma-separated CLI argument into trimmed non-empty items. */
function splitCsv(raw: string): string[] {
  return raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/* jscpd:ignore-end */

/** Per-file metric record. */
interface FileMetrics {
  file: string
  tr_total: number
  testable: number
  non_testable: number
  pending: number
  quantified: number
  exempt_tagged: number
  exempt_invalid: number
  exempt_by_type: Record<string, number>
  exempt_ratio: number
  d2_bva: number
  d2_invalid: number
  d3_timeout: number
  d3_invalid: number
  d3_state: number
  d6_offline: number
  d8_lifecycle: number
  nfr_subsections_present?: number
  cmd_id_total?: number
  cmd_id_covered?: number
  ref_missing?: number
  ref_total?: number
}

/** Counting configuration derived from CLI arguments. */
interface CountConfig {
  tr_id_patterns: RegExp[]
  numeric_pattern: RegExp
  d2_bva_kw: string[]
  d2_invalid_kw: string[]
  d3_timeout_kw: string[]
  d3_invalid_kw: string[]
  d3_state_kw: string[]
  d6_offline_kw: string[]
  d8_lifecycle_kw: string[]
  nfr_subsections: string[]
}

/** Numeric keys summed into totals. */
type SumKey =
  | 'tr_total'
  | 'testable'
  | 'non_testable'
  | 'pending'
  | 'quantified'
  | 'exempt_tagged'
  | 'exempt_invalid'
  | 'd2_bva'
  | 'd2_invalid'
  | 'd3_timeout'
  | 'd3_invalid'
  | 'd3_state'
  | 'd6_offline'
  | 'd8_lifecycle'
  | 'nfr_subsections_present'
  | 'cmd_id_total'
  | 'cmd_id_covered'

/** Route TR files for category and optional domain. */
function routeFiles(
  cwd: string,
  trDir: string,
  category: string,
  domain: string,
  funcGlob: string,
  nfrGlob: string,
  ifGlob: string,
): string[] {
  const patterns: string[] = []
  if (category === 'FUNC' || category === 'ALL') {
    patterns.push(domain !== '' ? `sqt-tr-func-${domain}-*.md` : basename(toPosix(funcGlob)))
  }
  if (category === 'NFR' || category === 'ALL') patterns.push(basename(toPosix(nfrGlob)))
  if (category === 'IF' || category === 'ALL') patterns.push(basename(toPosix(ifGlob)))
  const hits = new Set<string>()
  for (const pattern of patterns) {
    for (const path of listGlob(cwd, joinPattern(trDir, pattern))) hits.add(path)
  }
  return [...hits].sort()
}

/** Count one TR file. */
function countFile(cwd: string, path: string, cfg: CountConfig): FileMetrics {
  const text = readAt(cwd, path)
  const low = text.toLowerCase()
  const ids = new Set<string>()
  for (const pattern of cfg.tr_id_patterns) {
    for (const match of allMatches(text, pattern)) ids.add(match)
  }
  const rowStatus: Record<string, number> = { testable: 0, 'non-testable': 0, pending: 0 }
  for (const line of splitLines(text)) {
    if (!ROW_RE.test(line)) continue
    if (line.split('|').length < 12) continue
    for (const status of STATUS_KEYS) {
      if (new RegExp(`(?<!-)\\b${status}\\b(?!-)`).test(line)) {
        rowStatus[status] = (rowStatus[status] ?? 0) + 1
        break
      }
    }
  }

  let quantified = 0
  let exemptTagged = 0
  let exemptInvalid = 0
  const exemptByType: Record<string, number> = {}
  for (const line of splitLines(text)) {
    if (!ROW_RE.test(line)) continue
    if (line.split('|').length < 12) continue
    const hasNumber = cfg.numeric_pattern.test(line)
    const tag = TYPE_RE.exec(line)
    const isTestable = TESTABLE_RE.test(line)
    if (tag) {
      exemptTagged += 1
      const type = tag[1] ?? ''
      exemptByType[type] = (exemptByType[type] ?? 0) + 1
      if (hasNumber) exemptInvalid += 1
      continue
    }
    if (isTestable && hasNumber) quantified += 1
  }

  const testable = rowStatus['testable'] ?? 0
  const m: FileMetrics = {
    file: path,
    tr_total: ids.size,
    testable,
    non_testable: rowStatus['non-testable'] ?? 0,
    pending: rowStatus['pending'] ?? 0,
    exempt_tagged: exemptTagged,
    exempt_invalid: exemptInvalid,
    quantified,
    exempt_by_type: exemptByType,
    exempt_ratio: testable !== 0 ? roundTo(exemptTagged / testable, 4) : 0.0,
    d2_bva: cfg.d2_bva_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
    d2_invalid: cfg.d2_invalid_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
    d3_timeout: cfg.d3_timeout_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
    d3_invalid: cfg.d3_invalid_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
    d3_state: cfg.d3_state_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
    d6_offline: cfg.d6_offline_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
    d8_lifecycle: cfg.d8_lifecycle_kw.reduce((sum, keyword) => sum + countLiteral(low, keyword.toLowerCase()), 0),
  }

  if (basename(path).includes('nfr')) {
    const sections = cfg.nfr_subsections.filter(section =>
      new RegExp(`^###\\s+${escapeRegex(section)}\\s`, 'm').test(text))
    m.nfr_subsections_present = sections.length
  }

  if (basename(path).startsWith('sqt-tr-if')) {
    let body34 = ''
    const m34 = /^###\s+3\.4[\s\S]*?(?=^###\s|(?![\s\S]))/m.exec(text)
    if (m34) body34 = m34[0]
    const baselineIds = new Set<string>()
    for (const match of body34.matchAll(/0x[0-9A-Fa-f]{2,8}/g)) baselineIds.add(match[0])
    const coveredIds = new Set<string>()
    for (const match of text.matchAll(/0x[0-9A-Fa-f]{2,8}/g)) coveredIds.add(match[0])
    let covered = 0
    for (const id of baselineIds) {
      if (coveredIds.has(id)) covered += 1
    }
    m.cmd_id_total = baselineIds.size
    m.cmd_id_covered = covered
    const refCells = [...text.matchAll(/\|\s*协议文档引用\s*\|/g)].length
    m.ref_missing = countLiteral(text, '|  |') + countLiteral(text, '| <!-- AI_FILL: 协议名')
    m.ref_total = Math.max(refCells, 1)
  }
  return m
}

/** Model-facing description of the TR metric counter. */
export const description = 'Count SQT-TR metrics mechanically: TR/status totals, quantified '
  + 'numerator and exemptions, D2/D3/D6/D8 keyword hits, NFR subsections, and IF cmd_id metrics.'

/** Operation parameters mirroring the original `quantify-tr-metrics.py` CLI flags. */
export const parameters = {
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR artifact directory.',
  },
  category: {
    type: 'string',
    required: true,
    enum: ['FUNC', 'NFR', 'IF', 'ALL'],
    description: 'Category to route.',
  },
  domain: {
    type: 'string',
    default: '',
    description: 'Restrict to one function-domain short code.',
  },
  funcGlob: {
    type: 'string',
    required: true,
    description: 'FUNC TR file glob.',
  },
  nfrGlob: {
    type: 'string',
    required: true,
    description: 'NFR TR file glob.',
  },
  ifGlob: {
    type: 'string',
    required: true,
    description: 'IF TR file glob.',
  },
  trIdPatterns: {
    type: 'string',
    required: true,
    description: 'Comma-separated TR-ID regular expressions.',
  },
  numericPattern: {
    type: 'string',
    default: '',
    description: 'Single-key quantified numerator regex.',
  },
  numericPatternStruct: {
    type: 'string',
    default: '',
    description: 'Structural-layer numerator regex.',
  },
  numericPatternUnits: {
    type: 'string',
    default: '',
    description: 'Domain-unit numerator regex.',
  },
  d2BvaKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D2 boundary-value keywords.',
  },
  d2InvalidKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D2 invalid-value keywords.',
  },
  d3TimeoutKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D3 timeout/retry keywords.',
  },
  d3InvalidKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D3 invalid-input keywords.',
  },
  d3StateKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D3 state-transition keywords.',
  },
  d6OfflineKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D6 offline-cache keywords.',
  },
  d8LifecycleKw: {
    type: 'string',
    required: true,
    description: 'Comma-separated D8 lifecycle keywords.',
  },
  nfrSubsections: {
    type: 'string',
    required: true,
    description: 'Comma-separated NFR subsection anchors.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Metrics trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the mechanical TR metric counter.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const domain = args.domain ?? ''
  const issues: string[] = []
  const category = args.category
  let result: Record<string, unknown>
  const files = routeFiles(
    cwd,
    args.trDir,
    category,
    domain,
    args.funcGlob,
    args.nfrGlob,
    args.ifGlob,
  )
  if (files.length === 0) {
    issues.push(`路由类别 ${category}（domain=${domain !== '' ? domain : '-'}）在 ${args.trDir} 无任何 TR 文件可计数`
      + '（--review 模式：目标类别 TR 文档不存在，请先执行生成模式）')
    result = {
      ok: false,
      rc: 1,
      stats: { files: [] },
      issues,
      warnings: [],
      category,
      domain,
      checked_at: nowStr(),
    }
  } else {
    const struct = args.numericPatternStruct ?? ''
    const units = args.numericPatternUnits ?? ''
    let numericPattern = args.numericPattern ?? ''
    if (struct !== '' || units !== '') {
      numericPattern = [struct, units].filter(part => part.length > 0).join('|')
    }
    if (numericPattern === '') {
      result = {
        ok: false,
        rc: 1,
        stats: { files: [] },
        issues: ['量化分子口径缺失：--numeric-pattern 单键与 --numeric-pattern-struct/units 双键至少传一种'],
        warnings: [],
        category,
        domain,
        checked_at: nowStr(),
      }
    } else {
      const cfg: CountConfig = {
        tr_id_patterns: splitCsv(args.trIdPatterns).map(pattern => new RegExp(pattern)),
        numeric_pattern: new RegExp(numericPattern),
        d2_bva_kw: splitCsv(args.d2BvaKw),
        d2_invalid_kw: splitCsv(args.d2InvalidKw),
        d3_timeout_kw: splitCsv(args.d3TimeoutKw),
        d3_invalid_kw: splitCsv(args.d3InvalidKw),
        d3_state_kw: splitCsv(args.d3StateKw),
        d6_offline_kw: splitCsv(args.d6OfflineKw),
        d8_lifecycle_kw: splitCsv(args.d8LifecycleKw),
        nfr_subsections: splitCsv(args.nfrSubsections),
      }
      const perFile = files.map(path => countFile(cwd, path, cfg))
      const sumKey = (key: SumKey): number =>
        perFile.reduce((sum, item) => sum + (item[key] ?? 0), 0)
      const totals: Record<string, unknown> = {
        files,
        file_count: files.length,
        tr_total: sumKey('tr_total'),
        testable: sumKey('testable'),
        non_testable: sumKey('non_testable'),
        pending: sumKey('pending'),
        quantified: sumKey('quantified'),
        exempt_tagged: sumKey('exempt_tagged'),
        exempt_invalid: sumKey('exempt_invalid'),
        d2_bva: sumKey('d2_bva'),
        d2_invalid: sumKey('d2_invalid'),
        d3_timeout: sumKey('d3_timeout'),
        d3_invalid: sumKey('d3_invalid'),
        d3_state: sumKey('d3_state'),
        d6_offline: sumKey('d6_offline'),
        d8_lifecycle: sumKey('d8_lifecycle'),
        nfr_subsections_present: sumKey('nfr_subsections_present'),
        cmd_id_total: sumKey('cmd_id_total'),
        cmd_id_covered: sumKey('cmd_id_covered'),
      }
      const testableTotal = Number(totals['testable'])
      const quantifiedTotal = Number(totals['quantified'])
      const exemptTaggedTotal = Number(totals['exempt_tagged'])
      const exemptInvalidTotal = Number(totals['exempt_invalid'])
      const cmdTotal = Number(totals['cmd_id_total'])
      const cmdCovered = Number(totals['cmd_id_covered'])
      totals['quantify_rate'] = testableTotal !== 0 ? roundTo(quantifiedTotal / testableTotal, 4) : 0.0
      const exemptOk = exemptTaggedTotal - exemptInvalidTotal
      totals['exempt_ratio'] = testableTotal !== 0 ? roundTo(exemptTaggedTotal / testableTotal, 4) : 0.0
      totals['d1_denominator'] = testableTotal - exemptOk
      const d1Denominator = Number(totals['d1_denominator'])
      totals['quantify_rate_adjusted'] = d1Denominator !== 0
        ? roundTo(quantifiedTotal / d1Denominator, 4)
        : 0.0
      const warnings: string[] = []
      const exemptRatio = Number(totals['exempt_ratio'])
      if (testableTotal !== 0 && exemptRatio > 0.30) {
        warnings.push(`豁免占比 ${percent0(exemptRatio)} >30%——worker 豁免提名超监控阈值，`
          + '请 review 核查标签理由（防语义豁免滥用）')
      }
      if (exemptInvalidTotal !== 0) {
        warnings.push(`豁免资格逃逸 ${exemptInvalidTotal} 条：挂 non-quantized-by-design 标签`
          + '但含数值断言形态——coverage-gate 将 rc=1 阻塞')
      }
      totals['completeness'] = cmdTotal !== 0 ? roundTo(cmdCovered / cmdTotal, 4) : 0.0
      result = {
        ok: true,
        rc: 0,
        stats: { totals, per_file: perFile },
        issues,
        warnings,
        category,
        domain,
        checked_at: nowStr(),
      }
    }
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  const ok = result['ok'] === true
  return { exitCode: ok ? 0 : 1, output: JSON.stringify(result, null, 2), data: result }
}
