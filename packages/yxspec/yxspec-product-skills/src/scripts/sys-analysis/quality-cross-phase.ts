/**
 * SYS.2 cross-phase quality aggregation: combine Phase 1 worker batch reports
 * with the Phase 2 quality-gate rating into a four-state verdict and summary.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-analysis/quality-cross-phase
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  globPaths,
  nowStamp,
  readText,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const STATUS_RE = /^\s*(?:[-*]\s*)?(?:status|状态)\s*[:：]\s*(\w+)/m
const BATCH_RE = /quality-report-batch([^.]+)\.md$/

/** Extract the status from a worker batch quality report. */
function readStatus(path: string): string {
  let text: string
  try {
    text = readFileSync(path, 'utf8').slice(0, 8192)
  } catch (_error) {
    // Missing or unreadable reports are surfaced as unreadable.
    return 'unreadable'
  }
  const match = STATUS_RE.exec(text)
  if (match !== null) return (match[1] ?? '').toLowerCase()
  if (/^status:\s*done\s*$/im.test(text)) return 'done'
  return 'unknown'
}

/** Extract the Phase 2 quality-gate rating from the sys-req gate table or rating line. */
function readGateRating(sysReqFile: string): string {
  let text: string
  try {
    text = readFileSync(sysReqFile, 'utf8')
  } catch (_error) {
    // Missing sys-req files surface as missing.
    return 'missing'
  }
  const gateVerdicts: string[] = []
  for (const match of text.matchAll(/^\|\s*G(\d+)\b/gm)) {
    const start = match.index
    const newline = text.indexOf('\n', start)
    const line = text.slice(start, newline === -1 ? text.length : newline)
    const cells = line.trim().replace(/^\|+/, '').replace(/\|+$/, '').split('|').map(cell => cell.trim())
    const verdict = (cells.at(-1) ?? '').toUpperCase()
    if (verdict === 'GREEN' || verdict === 'YELLOW' || verdict === 'RED') gateVerdicts.push(verdict)
  }
  if (gateVerdicts.some(verdict => verdict === 'RED')) return 'red'
  if (gateVerdicts.some(verdict => verdict === 'YELLOW')) return 'yellow'
  if (gateVerdicts.length > 0) return 'green'
  const fallback = /(?:综合评级|final_rating)\s*[:：]\s*(completed_with_warnings|completed|blocked)/i.exec(text)
  if (fallback !== null) {
    const rating = (fallback[1] ?? '').toLowerCase()
    if (rating === 'completed') return 'green'
    if (rating === 'completed_with_warnings') return 'yellow'
    if (rating === 'blocked') return 'red'
    return 'unknown'
  }
  return 'unknown'
}

/** Model-facing description of the cross-phase quality verdict. */
export const description = 'SYS.2 cross-phase quality check: aggregate worker batch report statuses '
  + 'and the Phase 2 quality-gate rating into a GREEN/YELLOW/RED/escalated verdict and summary.'

/** Operation parameters mirroring the original `quality-cross-phase.py` CLI flags. */
export const parameters = {
  extractDir: {
    type: 'string',
    required: true,
    description: 'Directory holding quality-report-batch*.md files.',
  },
  specsDir: {
    type: 'string',
    required: true,
    description: 'SYS specs directory (sys-req-*.md).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'quality-summary.md output path.',
  },
  redFallbackLimit: {
    type: 'integer',
    required: true,
    description: 'Maximum RED repair retry rounds.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Aggregate cross-phase quality facts and write the summary report.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const issues: string[] = []
    const routes: JsonRecord[] = []

    const reports = globPaths(join(args.extractDir, 'quality-report-batch*.md'), cwd).sort()
    const batches: JsonRecord[] = []
    for (const reportPath of reports) {
      const reportName = basename(reportPath)
      const batchMatch = BATCH_RE.exec(reportName)
      batches.push({
        batch_id: batchMatch?.[1] ?? reportName,
        report: reportName,
        status: readStatus(resolve(cwd, reportPath)),
      })
    }
    const failed = batches.filter(batch => batch.status !== 'done')
    if (failed.length > 0) {
      issues.push('worker batch 未全部 done: '
        + failed.map(batch => `${String(batch.batch_id)}=${String(batch.status)}`).join(', '))
    }

    const sysReqs = globPaths(join(args.specsDir, 'sys-req-*.md'), cwd)
      .filter(file => !file.includes('.bak'))
    let gateRating: string
    if (sysReqs.length === 0) {
      gateRating = 'missing'
      issues.push('sys-req-*.md 不存在（Phase 2 finalizer 未完成装配）')
    } else {
      gateRating = readGateRating(resolve(cwd, [...sysReqs].sort().at(-1) ?? ''))
    }

    const fallbacks = globPaths(join(args.extractDir, '*FALLBACK*'), cwd).map(file => basename(file))

    let verdict: string
    if (gateRating === 'escalated' || batches.some(batch => batch.status === 'escalated')) {
      verdict = 'escalated'
    } else if (gateRating === 'missing' || gateRating === 'unknown' || batches.length === 0) {
      verdict = 'escalated'
      issues.push('质量报告不完整或不可解析——缺失输入、坏报告不得合成成功')
    } else if (gateRating === 'red' || failed.length > 0) {
      verdict = 'red'
    } else {
      verdict = gateRating === 'green' ? 'green' : 'yellow'
    }

    if (verdict === 'red') {
      if (failed.length > 0) {
        routes.push({
          root_cause: 'worker batch failed',
          target: 'worker-spawn',
          action: '删除对应 sys-extract-batch{id}-checked.md + quality-report-batch{id}.md 后重跑 worker-spawn',
        })
      }
      if (gateRating === 'red') {
        const lastSysReq = [...sysReqs].sort().at(-1) ?? ''
        const gIssues = lastSysReq.length > 0
          ? [...readText(resolve(cwd, lastSysReq)).matchAll(/\[G\d+[^\]]*\]/g)].map(match => match[0])
          : []
        routes.push({
          root_cause: 'A.3 质量门 RED（blocking 门失败：编号连续/覆盖率/颗粒度/PRD-ID/锚定率/格式净化）',
          target: 'finalizer-merge',
          action: '删 sys-req-*.md 后 --goto finalizer-merge 重跑 4d（或按 G 项根因删 sys-partition-*.yaml 重跑 4b 起）；'
            + `回退轮数 ≤ ${args.redFallbackLimit}`,
          blocking_gates_found: [...new Set(gIssues)].sort().slice(0, 20),
        })
      }
    }

    const lines = [
      '# SYS.2 跨 Phase 质量汇总',
      '',
      `- 判定时间：${nowStamp()}`,
      `- 综合判定：**${verdict.toUpperCase()}**`,
      `- Phase 1 worker batches：${batches.length} 个（done=${batches.length - failed.length}，failed=${failed.length}）`,
      `- Phase 2 质量门评级：${gateRating ? gateRating.toUpperCase() : '—'}`,
      `- [FALLBACK] 降级章节：${fallbacks.length} 个`,
      '',
    ]
    if (issues.length > 0) {
      lines.push('## 问题清单', '', ...issues.map(issue => `- ${issue}`), '')
    }
    if (routes.length > 0) {
      lines.push('## RED 根因路由（--goto 回退）', '',
        '| 根因 | 目标步 | 动作 |', '|---|---|---|')
      for (const route of routes) {
        lines.push(`| ${String(route.root_cause)} | ${String(route.target)} | ${String(route.action)} |`)
      }
      lines.push('')
    }
    const outPath = resolve(cwd, args.out)
    mkdirSync(dirname(outPath) || '.', { recursive: true })
    writeFileSync(outPath, lines.join('\n'), 'utf8')

    const result = {
      verdict,
      worker_batches: batches,
      gate_rating: gateRating,
      fallbacks,
      issues,
      routes,
      summary: args.out,
    }
    const output = JSON.stringify(result, null, 2)
    const exitCode = verdict === 'escalated' ? 1 : (verdict === 'red' ? 2 : 0)
    return { exitCode, output, data: result }
  } catch (error) {
    return failureResult({ ok: false, error: errorMessage(error) })
  }
}
