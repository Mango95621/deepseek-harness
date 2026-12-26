/**
 * Rebuild the asset library index snapshot (required before each domain) and
 * run the degenerate-asset census.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-index-regen
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  degenerateReason,
  errorMessage,
  isDirectory,
  isFile,
  isRecord,
  loadAssets,
  pyListRepr,
  splitext,
  writeJsonFile,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the asset index rebuild. */
export const description = 'Rebuild the asset library index JSON (md5, pixel md5, alpha max, ink, bytes) '
  + 'with incremental add/remove reporting and a degenerate-asset census.'

/** Operation parameters mirroring the original `asset_index_regen.py` flags. */
export const parameters = {
  assets: {
    type: 'string',
    required: true,
    description: 'Asset library directory (Designer project assets).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output JSON path; required so the project index is never overwritten implicitly.',
  },
  quiet: {
    type: 'boolean',
    description: 'Report only summary counts, not per-item details.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run index regeneration.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and the index entries.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const assetsDir = resolve(ctx.cwd, args.assets)
  if (!isDirectory(assetsDir)) {
    return { exitCode: 2, output: `素材目录不存在: ${args.assets}` }
  }
  const assets = await loadAssets(assetsDir)
  const out: JsonRecord[] = []
  for (const asset of assets) {
    let alphaMax = -1
    if (asset.alpha !== null) {
      let max = 0
      for (let index = 0; index < asset.alpha.length; index++) {
        const value = asset.alpha[index] ?? 0
        if (value > max) max = value
      }
      alphaMax = Math.trunc(max)
    }
    out.push({
      file: asset.name,
      name: splitext(asset.name)[0],
      w: asset.w,
      h: asset.h,
      md5: asset.md5,
      md5_px: asset.md5Px,
      alpha_max: alphaMax,
      ink: asset.ink,
      bytes: asset.bytes,
    })
  }

  const lines: string[] = []
  const outPath = resolve(ctx.cwd, args.out)
  if (isFile(outPath)) {
    try {
      const parsedOld: unknown = JSON.parse(readFileSync(outPath, 'utf8'))
      if (!Array.isArray(parsedOld)) throw new Error('old index is not a list')
      const oldNames = new Set<string>()
      for (const entry of parsedOld) {
        if (!isRecord(entry)) throw new Error('old index entry is not an object')
        oldNames.add(String(entry.file))
      }
      const newNames = new Set(out.map(entry => String(entry.file)))
      const added = [...newNames].filter(name => !oldNames.has(name)).sort()
      const removed = [...oldNames].filter(name => !newNames.has(name)).sort()
      const diffMsg = `  新增 ${added.length} 件 / 移除 ${removed.length} 件`
      if (args.quiet !== true && (added.length > 0 || removed.length > 0)) {
        if (added.length > 0) lines.push(`  新增: ${pyListRepr(added)}`)
        if (removed.length > 0) lines.push(`  移除（已删/改名）: ${pyListRepr(removed)}`)
      }
      lines.push(`索引重建：${parsedOld.length} -> ${out.length} 件${diffMsg}`)
    } catch (error) {
      lines.push(`索引重建：${out.length} 件（旧索引不可读，未比对：${errorMessage(error)}）`)
    }
  } else {
    lines.push(`索引重建：${out.length} 件（新建）`)
  }

  writeJsonFile(outPath, out, 1)
  lines.push(`写出: ${args.out}`)

  const buckets = new Map<string, string[]>()
  for (const asset of assets) {
    const why = degenerateReason(asset)
    if (why === null) continue
    const kind = why.split('(')[0] ?? why
    const names = buckets.get(kind)
    if (names === undefined) buckets.set(kind, [asset.name])
    else names.push(asset.name)
  }
  if (buckets.size > 0) {
    lines.push('', '⚠ 退化件（掩码均差对其不可作判据，见契约 §2.2）：')
    for (const kind of [...buckets.keys()].sort()) {
      const names = [...(buckets.get(kind) ?? [])].sort()
      const detail = args.quiet === true
        ? ''
        : `  ${names.slice(0, 8).join(', ')}${names.length > 8 ? '…' : ''}`
      lines.push(`    ${kind.padEnd(14)} ${String(names.length).padStart(2)} 件${detail}`)
    }
    lines.push('    → 这些件必须按元素表**声明尺寸 1:1 映射**裁决，不得靠掩码均差合并。')
  }
  return { exitCode: 0, output: lines.join('\n'), data: out }
}
