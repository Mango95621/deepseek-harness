/**
 * Converted feature-sync strategy runner: wraps the test-case sync module and
 * mechanically checks report counts, translation rate, tier queues, and
 * hand-fixed protection.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/tc-run
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  isFile,
  posixPath,
  pyFloatStr,
  readText,
  splitLines,
} from './helpers.ts'

/** Model-facing description of the feature-sync self-check runner. */
export const description = 'Run the test-case sync wrapper, count report/tier/hand-fixed self-check '
  + 'metrics, write the trace JSON, and return its pretty JSON payload.'

/** Operation parameters mirroring the original `tc_run.py` flags. */
export const parameters = {
  mode: {
    type: 'string',
    required: true,
    enum: ['sync'],
    description: 'Sync mode (only sync).',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test submodule root (cwd for delegated modules).',
  },
  module: {
    type: 'string',
    required: true,
    description: 'Business sync module name (python3 -m name).',
  },
  passThrough: {
    type: 'string',
    description: 'Pass-through argument string forwarded verbatim.',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'Delegated script timeout in seconds.',
  },
  tcDir: {
    type: 'string',
    required: true,
    description: 'SQT-TC source directory (recorded for traceability).',
  },
  report: {
    type: 'string',
    required: true,
    description: 'Sync report path (source for C1/C2/C4 extraction).',
  },
  queuesDir: {
    type: 'string',
    required: true,
    description: 'Tier queue directory (C3).',
  },
  tierFiles: {
    type: 'string',
    required: true,
    description: 'Tier queue filenames (comma separated).',
  },
  passRateMin: {
    type: 'number',
    required: true,
    description: 'C2 minimum translation rate percentage.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Self-check trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Capture a regular-expression group as text or null. */
function grab(pattern: RegExp, text: string): string | null {
  const match = pattern.exec(text)
  return match?.[1] ?? null
}

/** Display a path the way the Python `Path` expression did. */
function displayQueuePath(queuesDir: string, tierFile: string): string {
  return posixPath(join(queuesDir, tierFile))
}

/**
 * Run the test-case sync wrapper and self-checks.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const stats: Record<string, unknown> = {}
    const issues: string[] = []
    const extra = args.passThrough ? args.passThrough.split(/\s+/).filter(item => item.length > 0) : []
    stats['pass_through'] = extra

    // Converted modules never spawn Python; the delegated script reports missing.
    const res = {
      rc: 127,
      stdout: '',
      stderr: `业务脚本缺失（禁止替代实现）: ${args.module}`,
    }
    stats['sync_rc'] = res.rc
    stats['stdout_head'] = splitLines(res.stdout).slice(0, 50).join('\n')
    if (res.rc !== 0) {
      issues.push(`sync_tc rc=${res.rc}: ${(res.stderr || res.stdout).slice(0, 300)}`)
    }

    let reportText = ''
    const reportPath = resolve(ctx.cwd, args.report)
    if (isFile(reportPath)) {
      reportText = readFileSync(reportPath, 'utf8')
      stats['report'] = posixPath(args.report)
    } else {
      issues.push(`同步报告缺失: ${posixPath(args.report)}`)
    }

    for (const [name, pattern] of [
      ['rewritten', /rewritten[:\s]+(\d+)/i],
      ['created', /created[:\s]+(\d+)/i],
      ['unmatched', /unmatched[:\s]+(\d+)/i],
    ] as const) {
      const value = grab(pattern, reportText) ?? grab(pattern, res.stdout)
      stats[`c1_${name}`] = value !== null ? Number.parseInt(value, 10) : null
    }

    const rate = grab(/(\d+(?:\.\d+)?)\s*%/, reportText) ?? grab(/(\d+(?:\.\d+)?)\s*%/, res.stdout)
    if (rate !== null) {
      const numericRate = Number.parseFloat(rate)
      stats['c2_pass_rate'] = numericRate
      if (numericRate < args.passRateMin) {
        issues.push(
          `C2 翻译率 ${rate}% < ${pyFloatStr(args.passRateMin)}%：不视为完成，Tier 回流处置`,
        )
      }
    } else {
      stats['c2_pass_rate'] = null
    }

    const tiers: Record<string, number | null> = {}
    for (const tierFile of args.tierFiles.split(',').map(item => item.trim()).filter(item => item.length > 0)) {
      const queuePath = resolve(ctx.cwd, args.queuesDir, tierFile)
      if (isFile(queuePath)) {
        const lines = splitLines(readText(queuePath))
        tiers[tierFile] = lines.filter(line => line.trim().length > 0).length
      } else {
        tiers[tierFile] = null
        issues.push(`C3 Tier 队列缺失: ${displayQueuePath(args.queuesDir, tierFile)}`)
      }
    }
    stats['c3_tier_lines'] = tiers

    const prot = grab(/(?:protected|hand-?fixed)[:\s]+(\d+)/i, reportText)
      ?? grab(/(?:protected|hand-?fixed)[:\s]+(\d+)/i, res.stdout)
    stats['c4_protected'] = prot !== null ? Number.parseInt(prot, 10) : 0

    const payload: Record<string, unknown> = {
      step: 'sync-tc',
      module: args.module,
      stats,
      issues,
      ok: issues.length === 0,
      rc: issues.length > 0 ? 1 : 0,
      checked_at: formatDateTime(),
    }
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(payload, null, 2)
    writeFileSync(outPath, text, 'utf8')
    return { exitCode: issues.length > 0 ? 1 : 0, output: text, data: payload }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
