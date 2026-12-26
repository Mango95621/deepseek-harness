/**
 * Cross-size duplicate candidate detection (candidates only, never an
 * equivalence decision): normalize both assets to the smaller size and report
 * pairs that resemble each other.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-dedup-cross
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  compareCross,
  degenerateReason,
  INK_MIN_CROSS,
  isDirectory,
  loadAssets,
  MD_MAX_CROSS,
  pyFloatRepr,
  textOf,
  writeJsonFile,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the cross-size candidate scan. */
export const description = 'Find cross-size duplicate CANDIDATES by normalizing assets to the smaller '
  + 'size; output is advisory only and cannot prove equivalence.'

/** Operation parameters mirroring the original `asset_dedup_cross.py` flags. */
export const parameters = {
  assets: {
    type: 'string',
    required: true,
    description: 'Asset library directory.',
  },
  mdMax: {
    type: 'number',
    description: `Normalized masked mean RGB difference ceiling (default ${MD_MAX_CROSS}).`,
  },
  iouMin: {
    type: 'number',
    description: 'Normalized alpha IoU floor (default 0.90).',
  },
  inkMin: {
    type: 'integer',
    description: `Absolute mask-intersection floor in pixels (default ${INK_MIN_CROSS}).`,
  },
  json: {
    type: 'string',
    description: 'Optional JSON output path for candidates.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Format a `[width, height]` tuple as `WxH`. */
function sizeText(value: unknown): string {
  if (!Array.isArray(value)) return '0x0'
  return `${String(value[0])}x${String(value[1])}`
}

/**
 * Run the cross-size candidate scan.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and the candidate payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const mdMax = args.mdMax ?? MD_MAX_CROSS
  const iouMin = args.iouMin ?? 0.90
  const inkMin = args.inkMin ?? INK_MIN_CROSS
  if (!isDirectory(resolve(ctx.cwd, args.assets))) {
    return { exitCode: 2, output: `素材目录不存在: ${args.assets}` }
  }
  const assets = await loadAssets(resolve(ctx.cwd, args.assets))
  const candidates: JsonRecord[] = []
  const degenerate: JsonRecord[] = []
  for (let i = 0; i < assets.length; i++) {
    for (let j = i + 1; j < assets.length; j++) {
      const a = assets[i]
      const b = assets[j]
      if (a === undefined || b === undefined) continue
      const result = await compareCross(a, b, { iouMin, mdMax, inkMin })
      if (result === null) continue
      const record: JsonRecord = { a: a.name, b: b.name, ...result }
      const why = degenerateReason(a) ?? degenerateReason(b)
      if (why !== null) {
        record.degenerate_reason = why
        degenerate.push(record)
      } else {
        candidates.push(record)
      }
    }
  }

  const lines: string[] = [
    '⚠ 以下均为**候选**，判等价请走 asset_dedup_scan.py 的同尺寸判据（契约 §2.2）',
    '',
    `跨尺寸候选（非退化件）：${candidates.length} 对`,
  ]
  const sortedCandidates = [...candidates].sort((a, b) => Number(a.md) - Number(b.md))
  for (const r of sortedCandidates) {
    lines.push(
      `    ${textOf(r.a).padEnd(30)} ${sizeText(r.size_a).padEnd(12)} == `
      + `${textOf(r.b).padEnd(30)} ${sizeText(r.size_b).padEnd(12)}  `
      + `md=${pyFloatRepr(Number(r.md))} iou=${pyFloatRepr(Number(r.iou))}`,
    )
  }
  if (degenerate.length > 0) {
    lines.push('', `⚠ 退化件候选：${degenerate.length} 对 —— **一律不可采信**，改用尺寸保真 tiebreak`)
    const sortedDegenerate = [...degenerate].sort((a, b) => Number(a.md) - Number(b.md))
    for (const r of sortedDegenerate) {
      lines.push(
        `    ${textOf(r.a).padEnd(30)} ${sizeText(r.size_a).padEnd(12)} == `
        + `${textOf(r.b).padEnd(30)} ${sizeText(r.size_b).padEnd(12)}  `
        + `md=${pyFloatRepr(Number(r.md))} iou=${pyFloatRepr(Number(r.iou))}   `
        + `退化原因: ${textOf(r.degenerate_reason)}`,
      )
    }
  }

  const payload = {
    candidates,
    degenerate_candidates: degenerate,
    note: '仅候选，不可判等价；判据见 references/asset-dedup.md §2.2',
  }
  if (args.json !== undefined && args.json.length > 0) {
    writeJsonFile(resolve(ctx.cwd, args.json), payload, 1)
    lines.push('', `写出: ${args.json}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: payload }
}
