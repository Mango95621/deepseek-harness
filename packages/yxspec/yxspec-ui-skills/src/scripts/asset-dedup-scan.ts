/**
 * In-library duplicate detection: byte-identical groups (file md5) and
 * same-size visual duplicates (alpha IoU + masked mean RGB difference).
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-dedup-scan
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  Asset,
  comparePair,
  degenerateReason,
  INK_MIN,
  IOU_MIN,
  isDirectory,
  loadAssets,
  MD_MAX,
  pyFloatRepr,
  writeJsonFile,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the in-library duplicate scan. */
export const description = 'Scan an asset library for byte-identical and same-size visually identical '
  + 'duplicates (alpha IoU plus three-channel mean RGB difference), flagging degenerate pairs.'

/** Operation parameters mirroring the original `asset_dedup_scan.py` flags. */
export const parameters = {
  assets: {
    type: 'string',
    required: true,
    description: 'Asset library directory.',
  },
  mdMax: {
    type: 'number',
    description: `Mean RGB difference ceiling inside the mask intersection (default ${MD_MAX}; do not raise to 3.0).`,
  },
  iouMin: {
    type: 'number',
    description: `Alpha IoU floor (default ${IOU_MIN}).`,
  },
  inkMin: {
    type: 'integer',
    description: `Absolute mask-intersection floor in pixels (default ${INK_MIN}).`,
  },
  json: {
    type: 'string',
    description: 'Optional JSON output path for downstream cluster tooling.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the in-library duplicate scan.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and the scan payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const mdMax = args.mdMax ?? MD_MAX
  const iouMin = args.iouMin ?? IOU_MIN
  const inkMin = args.inkMin ?? INK_MIN
  if (!isDirectory(resolve(ctx.cwd, args.assets))) {
    return { exitCode: 2, output: `素材目录不存在: ${args.assets}` }
  }
  const assets = await loadAssets(resolve(ctx.cwd, args.assets))
  const lines: string[] = [`库内共 ${assets.length} 件`, '']

  const byMd5 = new Map<string, string[]>()
  for (const asset of assets) {
    const group = byMd5.get(asset.md5)
    if (group === undefined) byMd5.set(asset.md5, [asset.name])
    else group.push(asset.name)
  }
  const mdDups = [...byMd5.values()].filter(group => group.length > 1).map(group => [...group].sort())
  lines.push(`=== A) 逐字节完全相同：${mdDups.length} 组 ===`)
  for (const group of mdDups) lines.push(`    ${group.join('  ==  ')}`)

  const bySize = new Map<string, { w: number; h: number; items: Asset[] }>()
  for (const asset of assets) {
    const key = `${asset.w},${asset.h}`
    const entry = bySize.get(key)
    if (entry === undefined) bySize.set(key, { w: asset.w, h: asset.h, items: [asset] })
    else entry.items.push(asset)
  }
  const sizes = [...bySize.values()].sort((a, b) => (a.w - b.w) || (a.h - b.h))
  const hits: JsonRecord[] = []
  const degenerateHits: JsonRecord[] = []
  for (const { w, h, items } of sizes) {
    if (items.length < 2) continue
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]
        const b = items[j]
        if (a === undefined || b === undefined) continue
        const result = comparePair(a, b, { iouMin, mdMax, inkMin })
        if (result === null) continue
        const record: JsonRecord = { a: a.name, b: b.name, size: [w, h], ...result }
        const why = degenerateReason(a) ?? degenerateReason(b)
        if (why !== null) {
          record.degenerate_reason = why
          degenerateHits.push(record)
        } else {
          hits.push(record)
        }
      }
    }
  }

  lines.push('')
  lines.push(`=== B) 同尺寸且视觉同一（IoU>${iouMin.toFixed(2)} 且 均差<${mdMax.toFixed(1)}）：${hits.length} 对 ===`)
  const sortedHits = [...hits].sort((a, b) => Number(a.md) - Number(b.md))
  for (const r of sortedHits) {
    const size = Array.isArray(r.size) ? r.size : [0, 0]
    lines.push(`    ${String(r.a).padEnd(34)} == ${String(r.b).padEnd(34)}  md=${pyFloatRepr(Number(r.md))}  iou=${pyFloatRepr(Number(r.iou))}  size=${String(size[0])}x${String(size[1])}`)
  }

  if (degenerateHits.length > 0) {
    lines.push('')
    lines.push(`⚠ 其中 ${degenerateHits.length} 对涉及**退化件**：掩码均差不可作判据，须改用尺寸保真 tiebreak（契约 §2.2）`)
    const sortedDegenerate = [...degenerateHits].sort((a, b) => Number(a.md) - Number(b.md))
    for (const r of sortedDegenerate) {
      lines.push(`    ${String(r.a).padEnd(34)} == ${String(r.b).padEnd(34)}  md=${pyFloatRepr(Number(r.md))}  iou=${pyFloatRepr(Number(r.iou))}   退化原因: ${String(r.degenerate_reason)}`)
    }
  }

  const payload = {
    assets_dir: resolve(ctx.cwd, args.assets),
    asset_count: assets.length,
    md_max: mdMax,
    iou_min: iouMin,
    ink_min: inkMin,
    byte_identical: mdDups,
    visual_same: hits,
    degenerate_pairs: degenerateHits,
  }
  if (args.json !== undefined && args.json.length > 0) {
    writeJsonFile(resolve(ctx.cwd, args.json), payload, 1)
    lines.push('', `写出: ${args.json}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: payload }
}
