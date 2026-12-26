/**
 * Golden-set functional recall smoke test for the generated PRD.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/recall-check
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  nowTimestamp,
  pyFloatStr,
  pyRound,
  pyStr,
  pyTruthy,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'

const TYPE_CHAPTER_PATTERNS: Record<string, string> = {
  F: '^#\\s*第3章',
  P: '^#\\s*第4章',
  H: '^#\\s*第5章',
  M: '^#\\s*第6章',
  T: '^#\\s*第7章',
  R: '^#\\s*第8章',
}

const CHAPTER_SPLIT_RE = /^#\s*第\d+章.*$/gm

/** Model-facing description of the golden-set recall check. */
export const description = 'Run the golden-set PRD recall check (W8) against golden-claims YAML and write a JSON report.'

/** Operation parameters mirroring the original `recall_check.py` CLI flags. */
export const parameters = {
  prd: {
    type: 'string',
    required: true,
    description: 'Path to the generated PRD markdown file.',
  },
  claims: {
    type: 'string',
    description: 'Golden claims YAML path (default project/config/golden-claims.yaml).',
  },
  report: {
    type: 'string',
    description: 'Report JSON output path (default project/inputs/extracted/prd/recall-report.json).',
  },
  noStrict: {
    type: 'boolean',
    description: 'Do not return a non-zero exit code when misses are present.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function pyListRepr(values: readonly string[]): string {
  return `[${values.map(v => `'${v.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`).join(', ')}]`
}

/**
 * Split the PRD text into chapter windows keyed by requirement type code.
 * @param prdText - full PRD markdown.
 * @returns window map with `_full` plus one entry per type chapter.
 */
export function splitTypeWindows(prdText: string): Record<string, string> {
  const windows: Record<string, string> = { _full: prdText }
  const marks = [...prdText.matchAll(CHAPTER_SPLIT_RE)]
  if (marks.length === 0) return windows
  const segments: string[] = []
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i]?.index ?? 0
    const end = i + 1 < marks.length ? (marks[i + 1]?.index ?? prdText.length) : prdText.length
    segments.push(prdText.slice(start, end))
  }
  for (const [tc, pat] of Object.entries(TYPE_CHAPTER_PATTERNS)) {
    const pattern = new RegExp(pat)
    for (const seg of segments) {
      const firstLine = seg.trim().split('\n', 1)[0] ?? ''
      if (pattern.test(firstLine) || new RegExp(pat).test(seg.slice(0, 60))) {
        windows[tc] = seg
        break
      }
    }
  }
  return windows
}

function keywordList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(v => pyStr(v))
  if (typeof value === 'string') return Array.from(value).map(v => pyStr(v))
  return []
}

/**
 * Evaluate one golden claim against the PRD chapter windows.
 * @param claim - claim record.
 * @param windows - chapter windows from {@link splitTypeWindows}.
 * @returns per-claim result record.
 */
export function checkClaim(claim: JsonRecord, windows: Record<string, string>): JsonRecord {
  const cid = pyStr(claim.id ?? '?')
  const desc = pyStr(claim.desc ?? '')
  const expectType = pyStr(claim.expect_type ?? '').trim().toUpperCase()
  const kwAny = keywordList(claim.expect_keywords_any)
  const kwAll = keywordList(claim.expect_keywords_all)
  const severity = pyStr(claim.severity ?? 'P2')
  const result: JsonRecord = {
    id: cid,
    desc,
    severity,
    expect_type: expectType || 'ANY',
    status: 'SKIP',
    hit_at: '',
    detail: '',
  }
  if (pyTruthy(claim.waived)) {
    result.status = 'WAIVED'
    result.detail = `人工豁免: ${pyStr(claim.waiver_reason ?? '')}`
    return result
  }
  if (kwAny.length === 0 && kwAll.length === 0) {
    result.detail = '断言无关键词（expect_keywords_any/all 至少一项）'
    return result
  }
  let window: string
  let scope: string
  if (Object.hasOwn(TYPE_CHAPTER_PATTERNS, expectType) && Object.hasOwn(windows, expectType)) {
    window = windows[expectType] ?? ''
    scope = `第${TYPE_CHAPTER_PATTERNS[expectType] ?? ''}`
  } else {
    window = windows._full ?? ''
    scope = '全文'
  }
  const caseSensitive = Boolean(claim.case_sensitive)
  const find = (kw: string): number | null => {
    try {
      const re = new RegExp(escapeRegExp(kw), caseSensitive ? '' : 'i')
      const m = re.exec(window)
      return m === null ? null : m.index
    } catch (_error) {
      // Invalid patterns count as misses.
      return null
    }
  }
  const hits: string[] = []
  const misses: string[] = []
  for (const kw of (kwAny.length > 0 ? kwAny : kwAll)) {
    const pos = find(kw)
    if (pos !== null) hits.push(kw)
    else misses.push(kw)
  }
  const ok = kwAll.length > 0 ? misses.length === 0 : hits.length > 0
  if (ok) {
    result.status = 'HIT'
    result.hit_at = hits.slice(0, 3).join(',')
    result.detail = `${scope} 命中: ${pyListRepr(hits.slice(0, 3))}`
  } else {
    result.status = 'MISS'
    result.detail = `${scope} 未命中: ${pyListRepr(misses.slice(0, 3))}`
  }
  return result
}

/**
 * Run the full recall check and optionally write a JSON report.
 * @param prdPath - PRD path (resolved against `cwd`).
 * @param claimsPath - golden-claims YAML path (resolved against `cwd`).
 * @param reportPath - optional report JSON output path.
 * @param cwd - workspace root.
 * @param outputLines - optional collector for the printed report lines.
 * @returns summary record.
 */
export function runRecallCheck(
  prdPath: string,
  claimsPath: string,
  reportPath: string | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const prdAbs = resolve(cwd, prdPath)
  const claimsAbs = resolve(cwd, claimsPath)
  if (!existsSync(prdAbs)) throw new Error(`PRD 不存在: ${prdPath}`)
  if (!existsSync(claimsAbs)) {
    throw new Error(`golden-claims 不存在: ${claimsPath} — 首轮项目请先建断言集（见 recall_check.py 模块注释）`)
  }
  const prdText = readUtf8(prdAbs, true)
  const claimsDoc = asRecord(loadYaml(readUtf8(claimsAbs)))
  const claims = asArray(claimsDoc.claims).filter(isRecord)
  const windows = splitTypeWindows(prdText)
  const degraded = Object.keys(windows).length === 1
  const results = claims.map(c => checkClaim(c, windows))
  const miss = results.filter(r => r.status === 'MISS')
  const hit = results.filter(r => r.status === 'HIT').length
  const waived = results.filter(r => r.status === 'WAIVED').length
  const skip = results.filter(r => r.status === 'SKIP').length
  const summary: JsonRecord = {
    generated_at: nowTimestamp(),
    prd_path: prdPath,
    claims_path: claimsPath,
    claims_total: claims.length,
    hit,
    miss: miss.length,
    waived,
    skip,
    recall_rate: claims.length > 0 ? pyRound((hit / claims.length) * 100, 1) : 0.0,
    window_degraded: degraded,
    misses: miss.map(m => ({
      id: m.id,
      desc: m.desc,
      severity: m.severity,
      expect_type: m.expect_type,
      detail: m.detail,
    })),
    results,
  }
  const lines = outputLines ?? []
  lines.push('='.repeat(60))
  lines.push('PRD Recall Check (golden set) — W8')
  lines.push('='.repeat(60))
  lines.push(`  PRD: ${prdPath}`)
  lines.push(`  claims: ${claims.length}  HIT ${hit} / MISS ${miss.length} / WAIVED ${waived} / SKIP ${skip}`)
  lines.push(`  recall rate: ${pyFloatStr(Number(summary.recall_rate))}%${degraded ? '  [窗口降级:全文匹配]' : ''}`)
  if (miss.length > 0) {
    lines.push('  !! MISS 清单:')
    for (const m of miss) {
      lines.push(`    [${pyStr(m.severity)}] ${pyStr(m.id)} ${pyStr(m.desc).slice(0, 60)} (${pyStr(m.detail).slice(0, 60)})`)
    }
  }
  if (reportPath) {
    const reportAbs = resolve(cwd, reportPath)
    mkdirSync(dirname(reportAbs), { recursive: true })
    writeFileSync(reportAbs, jsonDumps(summary, 2), 'utf8')
    lines.push(`  → report: ${reportPath}`)
  }
  return summary
}

/**
 * Run the recall-check CLI operation.
 * @param args - validated arguments.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and the summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const report = args.report || 'project/inputs/extracted/prd/recall-report.json'
    const claims = args.claims || 'project/config/golden-claims.yaml'
    const lines: string[] = []
    const summary = runRecallCheck(args.prd, claims, report, ctx.cwd, lines)
    const misses = asArray(summary.misses)
    if (misses.length > 0 && !args.noStrict) {
      lines.push('')
      lines.push(`[RECALL] ${misses.length} 条断言 MISS — 召回不达标（可裁决后 waived 或修复）`)
      return { exitCode: 1, output: `${lines.join('\n')}\n`, data: summary }
    }
    lines.push('')
    lines.push('[RECALL] OK')
    return { exitCode: 0, output: `${lines.join('\n')}\n`, data: summary }
  } catch (error) {
    return { exitCode: 1, output: `${errorMessage(error)}\n` }
  }
}

/** Alias of {@link splitTypeWindows} using the original script name. */
export const split_type_windows = splitTypeWindows

/** Alias of {@link checkClaim} using the original script name. */
export const check_claim = checkClaim

/** Alias of {@link runRecallCheck} using the original script name. */
export const run_recall_check = runRecallCheck
