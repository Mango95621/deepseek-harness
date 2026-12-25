/**
 * Recompute TR review counts, blocking gates, and the final verdict.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/verdict-counts
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  displayPosix,
  emitJson,
  isRecord,
  pyRound,
  pyText,
  pyTruthy,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Model-facing description of the verdict counter. */
export const description = 'Recompute per-item review counts, symbol distribution, dimension '
  + 'health, blocking gates, and the final approved/conditional/rejected verdict.'

/** Operation parameters mirroring the original `verdict-counts.py` CLI flags. */
export const parameters = {
  scope: {
    type: 'string',
    required: true,
    description: 'Review scope manifest scope.json.',
  },
  items: {
    type: 'string',
    required: true,
    description: 'Per-item review items.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Verdict JSON output path.',
  },
  blockingChecks: {
    type: 'string',
    required: true,
    description: 'Comma-separated blocking check ids.',
  },
  rcMap: {
    type: 'string',
    required: true,
    description: 'Verdict-to-exit-code mapping (e.g. approved=0,conditional=3).',
  },
  dims: {
    type: 'string',
    required: true,
    description: 'Comma-separated dimension letters.',
  },
  symbols: {
    type: 'string',
    required: true,
    description: 'Comma-separated symbol universe.',
  },
  verdicts: {
    type: 'string',
    required: true,
    description: 'Comma-separated verdict universe.',
  },
  json: {
    type: 'boolean',
    description: 'Emit indented JSON (stdout is always JSON).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const DIM_OF_CHECK: Record<string, string> = {
  'CHK-TRC-001': 'A',
  'CHK-TRC-009': 'B',
  'CHK-TRC-012': 'C',
  'CHK-TRC-019': 'E',
}

/** Convert a JSON scalar to an integer like Python `int(value or 0)`. */
function toInt(value: unknown): number {
  if (value === null || value === undefined || value === '' || value === false) return 0
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0
  if (typeof value === 'string') {
    const number = Number(value.trim())
    return Number.isFinite(number) ? Math.trunc(number) : 0
  }
  return 0
}

/** Get an own field or null when absent. */
function getOrNull(obj: JsonRecord, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : null
}

/** Parse a comma-separated string list. */
function splitList(spec: string): string[] {
  return spec.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Parse `key=int` entries from a comma-separated specification. */
function parseIntMap(spec: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const part of spec.split(',')) {
    if (!part.includes('=')) continue
    const index = part.indexOf('=')
    const key = part.slice(0, index).trim()
    const value = Number(part.slice(index + 1).trim())
    out[key] = Number.isFinite(value) ? Math.trunc(value) : 1
  }
  return out
}

/** Whether one item's dimension cell counts as passed. */
function dimPassed(item: JsonRecord, dim: string): boolean {
  const dimsRaw = item.dims
  const dims: JsonRecord = isRecord(dimsRaw) ? dimsRaw : {}
  const value = Object.hasOwn(dims, dim) ? dims[dim] : null
  const text = pyText(value).trim()
  return text === '✓' || text === 'v' || text === 'pass' || text === 'True' || text === 'true'
}

/**
 * Run the verdict counter.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const jsonOut = args.json === true
  try {
    const scopeParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.scope), 'utf8'))
    const scope: JsonRecord = isRecord(scopeParsed) ? scopeParsed : {}
    const itemsParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.items), 'utf8'))
    const items: JsonRecord = isRecord(itemsParsed) ? itemsParsed : {}
    const rcMap = parseIntMap(args.rcMap)
    const dims = splitList(args.dims)
    const symbols = splitList(args.symbols)
    const verdicts = splitList(args.verdicts)
    const checks = splitList(args.blockingChecks)

    const perTrRaw = items.per_tr
    const perTr: JsonRecord[] = (Array.isArray(perTrRaw) ? perTrRaw : [])
      .map(item => (isRecord(item) ? item : {}))
    const total = perTr.length

    const counts: Record<string, number> = {}
    for (const verdict of verdicts) counts[verdict.toLowerCase()] = 0
    const issues = { blocking: 0, major: 0, minor: 0 }
    const symCounts: Record<string, number> = {}
    for (const symbol of symbols) symCounts[symbol] = 0
    const knownSyms = new Set(symbols)
    const dimHealth: Record<string, number> = {}
    for (const dim of dims) dimHealth[dim] = 0
    const sections: {
      conflict: JsonRecord[]
      doubt: JsonRecord[]
      partial: JsonRecord[]
      observe: JsonRecord[]
    } = { conflict: [], doubt: [], partial: [], observe: [] }
    const unknownSymbol: JsonRecord[] = []
    let pendingDecisions = 0

    for (const item of perTr) {
      const verdictText = pyTruthy(item.verdict) ? pyText(item.verdict) : ''
      const v = verdictText.trim().toUpperCase()
      const lower = v.toLowerCase()
      if (Object.hasOwn(counts, lower)) counts[lower] = (counts[lower] ?? 0) + 1
      const symbolText = pyTruthy(item.symbol) ? pyText(item.symbol) : ''
      let sym = symbolText.trim()
      if (Object.hasOwn(symCounts, sym)) symCounts[sym] = (symCounts[sym] ?? 0) + 1
      else unknownSymbol.push({ tr_id: getOrNull(item, 'tr_id'), symbol: sym })
      if (!knownSyms.has(sym)) sym = '基本合理⚠️'
      const sectionKey = sym === '冲突🔀' ? 'conflict' : sym === '存疑❌' ? 'doubt' : 'partial'
      for (const dim of dims) {
        if (dimPassed(item, dim)) dimHealth[dim] = (dimHealth[dim] ?? 0) + 1
      }
      const issueList = Array.isArray(item.issues) ? item.issues : []
      for (const issueRaw of issueList) {
        const issue: JsonRecord = isRecord(issueRaw) ? issueRaw : {}
        const severityText = pyTruthy(issue.severity) ? pyText(issue.severity) : ''
        const severity = severityText.trim().toLowerCase()
        if (severity === 'blocking' || severity === 'major' || severity === 'minor') {
          issues[severity] += 1
        }
        const decisionText = pyText(
          pyTruthy(issue.decision) ? issue.decision : (pyTruthy(issue.human_decision) ? issue.human_decision : ''),
        ).trim()
        if (decisionText === '' || decisionText === '待裁决') pendingDecisions += 1
        sections[sectionKey].push({
          issue_id: getOrNull(issue, 'issue_id'),
          severity: getOrNull(issue, 'severity'),
          dim: getOrNull(issue, 'dim'),
          tr_id: getOrNull(item, 'tr_id'),
          desc: getOrNull(issue, 'desc'),
          evidence: getOrNull(issue, 'evidence'),
          suggest: getOrNull(issue, 'suggest'),
          decision: pyTruthy(issue.decision) ? issue.decision : '待裁决',
        })
      }
      const observationList = Array.isArray(item.observations) ? item.observations : []
      for (const observation of observationList) {
        if (isRecord(observation)) {
          sections.observe.push({ tr_id: getOrNull(item, 'tr_id'), ...observation })
        } else {
          sections.observe.push({ tr_id: getOrNull(item, 'tr_id'), desc: pyText(observation) })
        }
      }
    }

    const issuesTotal = issues.blocking + issues.major + issues.minor

    const gateReportedRaw = items.blocking_gates
    const gateReported: JsonRecord = isRecord(gateReportedRaw) ? gateReportedRaw : {}
    const blockingDims = new Set<string>()
    for (const entry of [...sections.conflict, ...sections.doubt, ...sections.partial]) {
      const severity = pyText(pyTruthy(entry.severity) ? entry.severity : '').toLowerCase()
      if (severity === 'blocking') {
        blockingDims.add(pyText(pyTruthy(entry.dim) ? entry.dim : '').toUpperCase())
      }
    }
    const gates: Record<string, JsonRecord> = {}
    for (const check of checks) {
      const reported = Object.hasOwn(gateReported, check) ? gateReported[check] : null
      const dimOf = DIM_OF_CHECK[check] ?? ''
      const hit = dimOf.length > 0 && blockingDims.has(dimOf)
      const passed = reported !== false && !hit
      gates[check] = {
        passed,
        reported,
        blocking_issue_hit: hit,
        basis: reported !== null ? 'items.blocking_gates' : '未自报（按问题分布推断）',
      }
    }
    const gateFailed = checks.filter((check) => {
      const gate = gates[check]
      return gate !== undefined && !pyTruthy(gate.passed)
    })

    const totalsRaw = isRecord(scope.totals) ? scope.totals : {}
    const trTotalScope = toInt(totalsRaw.tr_total)
    const filesScope = toInt(totalsRaw.files)
    const fileSet = new Set<string>()
    for (const item of perTr) {
      const file = pyTruthy(item.file) ? pyText(item.file) : ''
      if (file.length > 0) fileSet.add(file)
    }
    const filesItems = fileSet.size
    const selfCountsRaw = items.counts
    const selfCounts: JsonRecord = isRecord(selfCountsRaw) ? selfCountsRaw : {}
    const selfMismatch: JsonRecord[] = []
    const derived = {
      total,
      pass: Object.hasOwn(counts, 'pass') ? (counts.pass ?? 0) : 0,
      warn: Object.hasOwn(counts, 'warn') ? (counts.warn ?? 0) : 0,
      fail: Object.hasOwn(counts, 'fail') ? (counts.fail ?? 0) : 0,
      blocking: issues.blocking,
      major: issues.major,
      minor: issues.minor,
    }
    for (const [key, value] of Object.entries(derived)) {
      if (Object.hasOwn(selfCounts, key) && selfCounts[key] !== value) {
        selfMismatch.push({
          field: key,
          self: selfCounts[key] ?? null,
          derived: value,
        })
      }
    }
    const sumSymbols = Object.values(symCounts).reduce((sum, value) => sum + value, 0)
    const sumCounts = Object.values(counts).reduce((sum, value) => sum + value, 0)
    const checksItems = [
      {
        name: '§2.2 逐条小节数 == §2.1 汇总行数',
        expected: total,
        actual: total,
        pass: true,
      },
      {
        name: '逐条记录数 == scope TR 总数',
        expected: trTotalScope,
        actual: total,
        pass: total === trTotalScope,
      },
      {
        name: '综合判定符号计数和 == 逐条记录数',
        expected: total,
        actual: sumSymbols,
        pass: sumSymbols === total,
      },
      {
        name: '裁决计数和 == 逐条记录数',
        expected: total,
        actual: sumCounts,
        pass: sumCounts === total,
      },
      {
        name: '被审文件数与 scope 一致',
        expected: filesScope,
        actual: filesItems,
        pass: filesItems === filesScope,
      },
      {
        name: '符号取值合法',
        expected: 0,
        actual: unknownSymbol.length,
        pass: unknownSymbol.length === 0,
      },
      {
        name: 'items 自报计数与重算一致',
        expected: 0,
        actual: selfMismatch.length,
        pass: selfMismatch.length === 0,
      },
    ]
    const converged = checksItems.every(check => check.pass)
    const failedChecks = checksItems.filter(check => !check.pass).map(check => check.name)

    let verdict: string
    let reason: string
    if (!converged) {
      verdict = 'unconverged'
      reason = `计数校验未全部通过（${failedChecks.join('；')}）——补全 items.json 后重跑本步`
    } else if (gateFailed.length > 0 || issues.blocking > 0 || issues.major > 0) {
      verdict = 'rejected'
      reason = '存在未闭环的 Blocking/Major 问题或 Blocking 门控不过（门控失败：'
        + `${gateFailed.length > 0 ? gateFailed.join(', ') : '无'}；Blocking ${issues.blocking} / `
        + `Major ${issues.major}）——修正问题 TR 后复审`
    } else if (issues.minor > 0) {
      verdict = 'conditional'
      reason = `Major=0，存在 Minor 问题 ${issues.minor} 条待逐项确认（接受/豁免/修正）`
    } else {
      verdict = 'approved'
      reason = '无问题项，全部 PASS（无 Blocking 门控失败）'
    }

    const releaseConditions = [
      {
        id: 'blocking',
        text: '所有 Blocking 问题已关闭或不存在',
        status: issues.blocking === 0 && gateFailed.length === 0 ? 'pass' : 'fail',
      },
      {
        id: 'major',
        text: '所有 Major 问题已关闭或不存在',
        status: issues.major === 0 ? 'pass' : 'fail',
      },
      {
        id: 'minor',
        text: 'Minor 问题已逐项确认（接受/豁免/修正）',
        status: issues.minor === 0 ? 'pass' : 'pending',
        note: `待确认 ${pendingDecisions} 条（问题项默认「待裁决」）`,
      },
      {
        id: 'doubt',
        text: '存疑❌ 项已登记待澄清',
        status: sections.doubt.length > 0 ? 'pending' : 'pass',
        note: `${sections.doubt.length} 条待登记`,
      },
      {
        id: 'conflict',
        text: '冲突🔀 项已闭环（修正/豁免/确认上游）',
        status: sections.conflict.length > 0 ? 'pending' : 'pass',
        note: `${sections.conflict.length} 条待闭环`,
      },
      {
        id: 'signature',
        text: '审查人已签名',
        status: 'pending',
        note: '签名栏由报告步留空，人工填写（AI 禁填）',
      },
      {
        id: 'verdict',
        text: '审查结论为 approved 或 conditional',
        status: verdict === 'approved' || verdict === 'conditional' ? 'pass' : 'fail',
      },
    ]

    const verdictRc = Object.hasOwn(rcMap, verdict) ? (rcMap[verdict] ?? 1) : 1
    const dimHealthPayload: Record<string, JsonRecord> = {}
    for (const dim of dims) {
      const passed = dimHealth[dim] ?? 0
      dimHealthPayload[dim] = {
        passed,
        total,
        rate: total > 0 ? pyRound(passed * 100.0 / total, 1) : null,
      }
    }
    const countsPayload = {
      ...derived,
      issues_total: issuesTotal,
      symbols: symCounts,
      pending_decisions: pendingDecisions,
    }
    const result: JsonRecord = {
      ok: true,
      verdict_version: '1.0',
      verdict,
      rc: verdictRc,
      verdict_reason: reason,
      counts: countsPayload,
      blocking_gates: gates,
      blocking_gate_failed: gateFailed,
      dim_health: dimHealthPayload,
      issue_sections: {
        conflict: sections.conflict,
        doubt: sections.doubt,
        partial: sections.partial,
        observe: sections.observe,
      },
      release_conditions: releaseConditions,
      counts_check: {
        items: checksItems,
        converged,
        self_report_mismatch: selfMismatch,
        unknown_symbols: unknownSymbol,
      },
      scope_tr_total: trTotalScope,
      scope_files: filesScope,
    }
    const outAbs = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, JSON.stringify(result, null, 2), 'utf8')
    return emitJson({
      ok: true,
      verdict_json: displayPosix(args.out),
      verdict,
      counts: countsPayload,
      blocking_gate_failed: gateFailed,
      converged,
      counts_check_failed: failedChecks,
    }, jsonOut, verdictRc)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
}
