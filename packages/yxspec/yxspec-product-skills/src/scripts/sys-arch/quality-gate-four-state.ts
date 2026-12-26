/**
 * SYS.3 arch-verify four-state independent quality gate: run deterministic AQ
 * checks, map results to GREEN/YELLOW/RED/escalated, and write the QA report.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-arch/quality-gate-four-state
 */

import { existsSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { runChecks } from './aq-verify.ts'
import type { AqCheck } from './aq-verify.ts'
import {
  errorMessage,
  failureResult,
  globPaths,
  nowStamp,
  pyList,
  pyStr,
  readSpecIdConfig,
  readText,
  toPosix,
} from './helpers.ts'
import type { JsonRecord } from './helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Extract the Worker self-reported quality rating from the architecture document. */
function workerRating(archText: string): string {
  const match = /^\s*(?:综合评级|overall|status)\s*[:：]\s*(\S+)/m.exec(archText)
    ?? /^\|\s*\**(?:综合评级|overall|status)[^|]*\|\s*\**([A-Za-z_]+)/m.exec(archText)
  return match?.[1] ?? 'unparsable'
}

/** Write the independent QA report Markdown file. */
function writeQa(
  cwd: string,
  qaOut: string,
  specId: string,
  docDisplay: string,
  workerRatingValue: string,
  checks: readonly AqCheck[],
  blockingFail: readonly string[],
  warnings: readonly string[],
  verdict: string,
  issues: readonly string[],
): void {
  const docName = basename(docDisplay)
  const suffix = verdict === 'RED'
    ? '——回退 arch-spawn 重派'
    : verdict === 'escalated'
      ? '——停步人工介入'
      : '——放行收口'
  const lines = [
    '---',
    `spec_id: ${specId}`,
    `generated_at: ${nowStamp()}`,
    `arch_doc: ${docName}`,
    `worker_self_gate: ${workerRatingValue}`,
    `independent_verdict: ${verdict}`,
    `blocking_fail: ${blockingFail.length}`,
    `warnings: ${warnings.length}`,
    '---',
    '',
    `# SYS.3 质量门独立复核报告 — sys-arch-qa-${specId}`,
    '',
    `> 复核对象: \`${toPosix(docDisplay)}\`；规则单源与 Worker 自检同源（SYS-AQ-rules.yaml）。`,
    `> 四态判定: **${verdict}**${suffix}`,
    '',
    '## 逐项复核',
    '',
    '| AQ 项 | 严重度 | 结果 | 说明 |',
    '|---|---|---|---|',
  ]
  for (const check of checks) {
    lines.push(`| ${check.id} | ${check.severity} | ${check.pass ? 'PASS' : 'FAIL'} | ${check.detail} |`)
  }
  if (blockingFail.length > 0) {
    lines.push('', '## RED 项清单（retry_fix_context）', '')
    for (const check of checks) {
      if (check.severity === 'blocking' && !check.pass) {
        lines.push(`- ${check.id}: ${check.detail}`)
      }
    }
  }
  if (issues.length > 0) {
    lines.push('', '## 处置', '')
    for (const issue of issues) lines.push(`- ${issue}`)
  }
  lines.push('')
  writeFileSync(resolve(cwd, qaOut), lines.join('\n'), 'utf8')
}

/** Run the independent quality-gate verification. */
function runVerify(
  cwd: string,
  specConfig: string,
  archDocDir: string,
  aqRules: string,
  binding: string,
  sysReqDir: string,
  clqDir: string,
  qaOutArg: string,
  redBlockMax: number,
  yellowWarnMax: number,
  attempt: number,
  retryLimit: number,
): { result: JsonRecord; rc: number } {
  const stats: JsonRecord = {}
  const issues: string[] = []
  const result: JsonRecord = { ok: true, stats, issues }
  const specId = readSpecIdConfig(cwd, specConfig)
  const specIdText = pyStr(specId)
  const qaOut = qaOutArg.endsWith('.md') ? qaOutArg : `${qaOutArg}.md`
  let docDisplay: string | null = null
  const exact = join(archDocDir, `sys-arch-${specIdText}.md`)
  if (existsSync(resolve(cwd, exact))) {
    docDisplay = exact
  } else {
    const hits = globPaths(join(archDocDir, 'sys-arch-*.md'), cwd)
      .filter(file => !basename(file).includes('.bak'))
      .sort()
    docDisplay = hits.at(-1) ?? null
  }
  if (docDisplay === null) {
    return {
      result: {
        ok: false,
        error: `arch_doc_missing: ${archDocDir}/sys-arch-${specIdText}.md`,
        issues: ['架构产物缺失——arch-spawn 未完成，不得复核'],
      },
      rc: 3,
    }
  }

  const archText = readText(resolve(cwd, docDisplay))
  const rating = workerRating(archText)
  if (rating.toUpperCase().includes('ESCALATED')) {
    stats.worker_rating = rating
    result.ok = false
    result.stop = 'escalated'
    issues.push('Worker 自检上报 escalated——停步输出人工介入点')
    return { result, rc: 4 }
  }

  const checks = runChecks(docDisplay, archText, {
    aqRules: resolve(cwd, aqRules),
    binding: binding.length > 0 ? resolve(cwd, binding) : '',
    sysReqDir: sysReqDir.length > 0 ? resolve(cwd, sysReqDir) : '',
    clqDir: clqDir.length > 0 ? resolve(cwd, clqDir) : '',
  })
  const blockingFail = checks.filter(check => check.severity === 'blocking' && !check.pass)
    .map(check => check.id)
  const warnings = checks.filter(check => check.severity === 'advisory' && !check.pass)
    .map(check => check.id)

  stats.spec_id = specId
  stats.arch_doc = basename(docDisplay)
  stats.worker_rating = rating
  stats.independent = {
    blocking_fail: blockingFail,
    warnings,
    checks_total: checks.length,
    checks_pass: checks.filter(check => check.pass).length,
  }
  stats.attempt = attempt

  if (blockingFail.length > redBlockMax || warnings.length > yellowWarnMax) {
    if (attempt >= retryLimit) {
      result.ok = false
      result.stop = 'retry_exhausted'
      issues.push(
        `独立复核 RED（blocking=${pyList(blockingFail)} warnings=${pyList(warnings)}）且回退已达上限`
        + `（${retryLimit} 轮）——标记 escalated，停步人工`,
      )
      writeQa(cwd, qaOut, specIdText, docDisplay, rating, checks, blockingFail,
        warnings, 'escalated', issues)
      return { result, rc: 4 }
    }
    result.ok = false
    result.stop = 'red_retry'
    issues.push(
      `独立复核 RED：blocking 违例 ${pyList(blockingFail)}；advisory 超阈 ${pyList(warnings)}`
      + `——--goto arch-spawn 回退重派（attempt ${attempt + 1}/${retryLimit}）`,
    )
    writeQa(cwd, qaOut, specIdText, docDisplay, rating, checks, blockingFail,
      warnings, 'RED', issues)
    return { result, rc: 1 }
  }

  const verdict = warnings.length > 0 ? 'YELLOW' : 'GREEN'
  writeQa(cwd, qaOut, specIdText, docDisplay, rating, checks, blockingFail, warnings, verdict, [])
  stats.verdict = verdict
  stats.qa_report = qaOut
  if (warnings.length > 0) {
    issues.push(`YELLOW 放行：advisory 警告 ${pyList(warnings)}（已记录复核报告）`)
  }
  return { result, rc: warnings.length > 0 ? 2 : 0 }
}

/** Model-facing description of the SYS.3 arch-verify quality gate. */
export const description = 'SYS.3 arch-verify: run deterministic AQ checks over the architecture document, '
  + 'map results to GREEN/YELLOW/RED/escalated, and write the independent QA report.'

/** Operation parameters mirroring the original `quality-gate-four-state.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['verify'],
    required: true,
    description: 'Operation mode (only verify).',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'yxspec.json path (source of spec_id).',
  },
  archDocDir: {
    type: 'string',
    required: true,
    description: 'Architecture artifact directory (sys-arch-{spec_id}.md).',
  },
  aqRules: {
    type: 'string',
    required: true,
    description: 'SYS-AQ-rules.yaml path (same source as arch-spawn).',
  },
  binding: {
    type: 'string',
    required: true,
    description: 'sys-baseline-binding.md path (AQ-00 data-source gate).',
  },
  sysReqDir: {
    type: 'string',
    required: true,
    description: 'sys-req directory (AQ-05/18 coverage comparison).',
  },
  clqDir: {
    type: 'string',
    required: true,
    description: 'CLQ Matrix directory (AQ-23 TBD correspondence check).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'QA report output path (sys-arch-qa-{spec_id}.md).',
  },
  redBlockMax: {
    type: 'integer',
    required: true,
    description: 'Blocking violation RED threshold (exceeding maps to RED).',
  },
  yellowWarnMax: {
    type: 'integer',
    required: true,
    description: 'Advisory warning YELLOW threshold (exceeding is treated as RED).',
  },
  attempt: {
    type: 'integer',
    required: true,
    description: 'Current attempt count (RED retry rounds).',
  },
  retryLimit: {
    type: 'integer',
    required: true,
    description: 'Maximum retry dispatches.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the four-state quality-gate verification.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const outcome = runVerify(
      ctx.cwd,
      args.specConfig,
      args.archDocDir,
      args.aqRules,
      args.binding,
      args.sysReqDir,
      args.clqDir,
      args.out,
      args.redBlockMax,
      args.yellowWarnMax,
      args.attempt,
      args.retryLimit,
    )
    const output = JSON.stringify(outcome.result, null, 2)
    return { exitCode: outcome.rc, output, data: outcome.result }
  } catch (error) {
    return failureResult({ ok: false, error: errorMessage(error) })
  }
}
