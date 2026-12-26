/**
 * List which pages reference each duplicate asset to decide what can be moved
 * and what must be rewired first.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-dedup-usage
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord, textOf, writeJsonFile } from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import { scanPlans } from './asset-dedup-cluster.ts'
import type { AssetRefs } from './asset-dedup-cluster.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the duplicate-usage report. */
export const description = 'Report which pages reference each duplicate asset, listing keep/drop '
  + 'references and whether rewiring is required before deleting files.'

/** Operation parameters mirroring the original `asset_dedup_usage.py` flags. */
export const parameters = {
  cluster: {
    type: 'string',
    required: true,
    description: 'Cluster JSON produced by asset_dedup_cluster.',
  },
  plans: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page plan glob patterns; when given, live rescan overrides embedded references.',
  },
  json: {
    type: 'string',
    description: 'Optional JSON output path for the decision table.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Rescan plan references.
 * @param patterns - plan glob patterns.
 * @param cwd - directory relative patterns resolve against.
 * @returns map of asset name to `[page, component]` pairs.
 */
export function rescanRefs(patterns: readonly string[], cwd: string): AssetRefs {
  const refs: AssetRefs = new Map()
  for (const { page, plan } of scanPlans(patterns, cwd)) {
    for (const op of plan) {
      if (!isRecord(op) || op.op !== 'add' || typeof op.asset !== 'string' || op.asset.length === 0) continue
      const name = typeof op.name === 'string' ? op.name : ''
      const list = refs.get(op.asset)
      if (list === undefined) refs.set(op.asset, [[page, name]])
      else list.push([page, name])
    }
  }
  return refs
}

/** Normalize an embedded reference list into `[page, component]` string pairs. */
function toPairs(value: unknown): Array<[string, string]> {
  if (!Array.isArray(value)) return []
  const out: Array<[string, string]> = []
  for (const pair of value) {
    if (!Array.isArray(pair)) continue
    out.push([String(pair[0] ?? ''), String(pair[1] ?? '')])
  }
  return out
}

/**
 * Run the usage report.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and the decision payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const clusterPath = resolve(ctx.cwd, args.cluster)
  if (!isFile(clusterPath)) {
    return { exitCode: 2, output: `簇文件不存在: ${args.cluster}` }
  }
  let data: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(clusterPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('cluster JSON top level is not an object')
    data = parsed
  } catch (error) {
    return { exitCode: 1, output: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
  }
  const clusters = Array.isArray(data.clusters) ? data.clusters : []
  const lines: string[] = []
  const live = args.plans !== undefined && args.plans.length > 0 ? rescanRefs(args.plans, ctx.cwd) : null
  if (live !== null) lines.push('（引用表按 --plans 实时重扫，未用 JSON 内嵌值）', '')

  lines.push(
    `${'簇'.padEnd(12)} ${'保留件'.padEnd(34)} ${'用它的页'.padEnd(46)} | ${'待删件'.padEnd(34)} 用它的页`,
    '-'.repeat(170),
  )
  const decision: JsonRecord[] = []
  let index = 0
  for (const cluster of clusters) {
    if (!isRecord(cluster)) continue
    index++
    const keep = textOf(cluster.keep)
    const drops = Array.isArray(cluster.drop) ? cluster.drop : []
    const clusterRefs = isRecord(cluster.refs) ? cluster.refs : {}
    for (const rawDrop of drops) {
      const drop = String(rawDrop)
      const keepRefs = live !== null ? (live.get(keep) ?? []) : toPairs(clusterRefs[keep])
      const dropRefs = live !== null ? (live.get(drop) ?? []) : toPairs(clusterRefs[drop])
      const keepPages = [...new Set(keepRefs.map(pair => pair[0]))].sort()
      const dropPages = [...new Set(dropRefs.map(pair => pair[0]))].sort()
      lines.push(
        `${`#${index}`.padEnd(12)} ${keep.padEnd(34)} ${(keepPages.join(',') || '(无人用)').padEnd(46)} | `
        + `${drop.padEnd(34)} ${dropPages.join(',') || '(无人用)'}`,
      )
      decision.push({
        cluster: index,
        keep,
        drop,
        keep_refs: keepRefs.map(pair => [pair[0], pair[1]]),
        drop_refs: dropRefs.map(pair => [pair[0], pair[1]]),
        action: dropRefs.length === 0 ? '仅删文件' : `先改指向 ${dropRefs.length} 处，再删文件`,
      })
    }
  }

  const needRewire = decision.filter(item => Array.isArray(item.drop_refs) && item.drop_refs.length > 0)
  const orphan = decision.filter(item => !Array.isArray(item.drop_refs) || item.drop_refs.length === 0)
  lines.push('')
  lines.push(`合计：待删 ${decision.length} 件 —— 其中 ${needRewire.length} 件有页面在用（**须先改指向**）、${orphan.length} 件无人引用（可直接移备份）`)
  lines.push('⚠ 顺序铁律：先改指向、再删文件（契约 §3.1）。删前确认 --plans 覆盖全部页面（契约 §3.2）。')
  if (orphan.length > 0) {
    lines.push('', '无人引用的待删件（可直接 shutil.move 到 .staging/_deleted/）：')
    for (const item of orphan) lines.push(`    ${String(item.drop)}`)
  }

  const payload = { decision, need_rewire: needRewire.length, orphan: orphan.length }
  if (args.json !== undefined && args.json.length > 0) {
    writeJsonFile(resolve(ctx.cwd, args.json), payload, 1)
    lines.push('', `写出: ${args.json}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: payload }
}
