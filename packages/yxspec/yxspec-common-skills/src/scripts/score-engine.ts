/**
 * Aggregate deterministic per-file TR scorecards into one central scorecard.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/score-engine
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  compute,
  displayPosix,
  emitJson,
  isRecord,
  joinPathDisplay,
  pyFloat,
  pyRound,
  pyText,
  pyTruthy,
} from './score-tr-engine.ts'
import type { TrScoreSummary } from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Model-facing description of the central TR scorecard builder. */
export const description = 'Score every TR file in scope with the deterministic eight-dimension '
  + 'engine and write one central scorecard markdown plus per-file summary JSON.'

/** Operation parameters mirroring the original `score-engine.py` CLI flags. */
export const parameters = {
  scope: {
    type: 'string',
    required: true,
    description: 'Review scope manifest scope.json (target file list).',
  },
  factsDir: {
    type: 'string',
    required: true,
    description: 'Directory holding semantic facts files.',
  },
  factsSuffix: {
    type: 'string',
    required: true,
    description: 'Semantic facts filename suffix.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Central scorecard markdown output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit indented JSON (stdout is always JSON).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the central TR scorecard builder.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const scopeAbs = resolve(ctx.cwd, args.scope)
    const parsed: unknown = JSON.parse(readFileSync(scopeAbs, 'utf8'))
    const scope: JsonRecord = isRecord(parsed) ? parsed : {}
    const targetsRaw = Array.isArray(scope.targets) ? scope.targets : []
    const targets: string[] = []
    for (const item of targetsRaw) {
      if (!isRecord(item)) continue
      const pathValue = item.path
      if (pyTruthy(pathValue)) targets.push(pyText(pathValue))
    }
    if (targets.length === 0) {
      return emitJson({ ok: false, error: 'no_targets_in_scope', scope: args.scope }, args.json === true, 2)
    }

    const parts: string[] = [
      '# TR 八维加权评分卡（集中）',
      '',
      `> 覆盖 ${targets.length} 个被审文件；逐文件评分由确定性引擎完成（无 LLM、同输入必同输出）。`,
      '> **评分管健康画像，门控管放行**——任一 Blocking 门控不过即 rejected，即使总分 ≥90。',
      '',
      '| 文件 | TR 数 | 八维总分 | 分档 | 已评维度 | 语义事实 |',
      '|---|---|---|---|---|---|',
    ]
    const perFile: TrScoreSummary[] = []
    for (const trFile of targets) {
      const stem = basename(trFile, extname(trFile))
      const factsName = `${stem}${args.factsSuffix}`
      const factsAbs = resolve(ctx.cwd, args.factsDir, factsName)
      const factsDisplay = joinPathDisplay(args.factsDir, factsName)
      const { card, summary } = compute(
        trFile,
        existsSync(factsAbs) ? factsDisplay : null,
        ctx.cwd,
      )
      perFile.push(summary)
      const totalText = summary.total === null ? 'None' : pyFloat(summary.total)
      parts.push(
        `| ${basename(trFile)} | ${summary.tr_count} | ${totalText} | `
        + `${summary.band} | ${summary.scored_dims}/8 | `
        + `${summary.semantic_facts ? '是' : '否（机械模式）'} |`,
      )
      parts.push('', '---', '', card, '')
    }

    const totals: number[] = []
    for (const summary of perFile) {
      if (summary.total !== null) totals.push(summary.total)
    }
    const avg = totals.length > 0
      ? pyRound(totals.reduce((sum, value) => sum + value, 0) / totals.length, 1)
      : null
    const mechanicalCount = perFile.filter(summary => !summary.semantic_facts).length
    const avgText = avg === null ? 'None' : pyFloat(avg)
    parts.push(
      '',
      '## 集中汇总',
      '',
      `- 被审文件 ${perFile.length} 个；八维总分均值 **${avgText}**`
      + `（${totals.length}/${perFile.length} 个文件可评分）`,
      `- 机械模式文件（缺 facts）：${mechanicalCount} 个`,
      '',
    )

    const outAbs = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, parts.join('\n'), 'utf8')

    return emitJson({
      ok: true,
      scorecard: displayPosix(args.out),
      files: perFile.length,
      scored_files: totals.length,
      avg_total: avg,
      per_file: perFile.map(summary => ({
        file: summary.tr_file,
        tr_count: summary.tr_count,
        total: summary.total,
        band: summary.band,
        scored_dims: summary.scored_dims,
        semantic_facts: summary.semantic_facts,
      })),
    }, args.json === true, 0)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
}
