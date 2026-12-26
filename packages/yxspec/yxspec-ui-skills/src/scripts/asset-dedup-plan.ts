/**
 * Generate the per-page rewire list for duplicate assets: which component
 * `img_path` values must point at the cluster keep asset before files move.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-dedup-plan
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord, pyStr, writeJsonFile } from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import { scanPlans } from './asset-dedup-cluster.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** One component rewire instruction. */
export interface RewireItem {
  /** Designer component name. */
  component: string
  /** Duplicate asset currently referenced. */
  from: string
  /** Keep asset that must be referenced instead. */
  to: string
}

/** Model-facing description of the rewire-plan generator. */
export const description = 'Generate the per-page component img_path rewire list from clusters and page '
  + 'plans; run MCP rewire and verify references before moving files.'

/** Operation parameters mirroring the original `asset_dedup_plan.py` flags. */
export const parameters = {
  cluster: {
    type: 'string',
    required: true,
    description: 'Cluster JSON produced by asset_dedup_cluster.',
  },
  plans: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Page plan glob patterns (repeatable).',
  },
  pageIdMap: {
    type: 'string',
    description: 'Optional JSON mapping page name to Designer page id.',
  },
  json: {
    type: 'string',
    description: 'Optional JSON output path for the rewire list.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run rewiring-plan generation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and the rewire payload.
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
  const keepOf = new Map<string, string>()
  const clusters = Array.isArray(data.clusters) ? data.clusters : []
  for (const cluster of clusters) {
    if (!isRecord(cluster)) continue
    const keep = cluster.keep
    if (typeof keep !== 'string') continue
    const drop = Array.isArray(cluster.drop) ? cluster.drop : []
    for (const item of drop) {
      if (typeof item === 'string') keepOf.set(item, keep)
    }
  }

  let pid: JsonRecord = {}
  if (args.pageIdMap !== undefined && args.pageIdMap.length > 0) {
    const mapPath = resolve(ctx.cwd, args.pageIdMap)
    if (!isFile(mapPath)) {
      return { exitCode: 2, output: `页码映射不存在: ${args.pageIdMap}` }
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(mapPath, 'utf8'))
      pid = isRecord(parsed) ? parsed : {}
    } catch (error) {
      return { exitCode: 1, output: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
    }
  }

  const perPage = new Map<string, RewireItem[]>()
  for (const { page, plan } of scanPlans(args.plans, ctx.cwd)) {
    for (const op of plan) {
      if (!isRecord(op) || op.op !== 'add') continue
      const asset = op.asset
      if (typeof asset !== 'string') continue
      const target = keepOf.get(asset)
      if (target === undefined) continue
      const component = typeof op.name === 'string' ? op.name : ''
      const list = perPage.get(page)
      const item: RewireItem = { component, from: asset, to: target }
      if (list === undefined) perPage.set(page, [item])
      else list.push(item)
    }
  }

  const lines: string[] = []
  let total = 0
  const pages = [...perPage.keys()].sort()
  for (const page of pages) {
    const items = perPage.get(page) ?? []
    const tag = Object.hasOwn(pid, page) ? `  (${pyStr(pid[page])})` : ''
    lines.push(`=== ${page}${tag}  ${items.length} 处 ===`)
    for (const item of items) {
      lines.push(`    ${item.component.padEnd(20)}  ${item.from.padEnd(34)} -> ${item.to}`)
    }
    total += items.length
    lines.push('')
  }
  lines.push(
    `合计 ${total} 处改指向，涉及 ${perPage.size} 页；改完可移走 ${keepOf.size} 个文件`,
    '',
    '执行顺序（不可反，契约 §3.1）:',
    '  ① MCP update_component{img_path} 按上表逐处改（一次一个页面）',
    '  ② asset_dedup_usage.py 复核：确认待删件引用数归零',
    '  ③ shutil.move 待删件 -> <工程>/.staging/_deleted/  （备份，不硬删）',
    '  ④ 重出图复核，横比用 300x176 原生口径（契约 §5）',
  )

  const payload = {
    per_page: Object.fromEntries(pages.map(page => [page, perPage.get(page) ?? []])),
    total_rewire: total,
    pages: perPage.size,
    files_removable: keepOf.size,
    order: ['update_component', 'verify_refs_zero', 'move_to_staging_deleted', 're_render_check'],
  }
  if (args.json !== undefined && args.json.length > 0) {
    writeJsonFile(resolve(ctx.cwd, args.json), payload, 1)
    lines.push('', `写出: ${args.json}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: payload }
}
