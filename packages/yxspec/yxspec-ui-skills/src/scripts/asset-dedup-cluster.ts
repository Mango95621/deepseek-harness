/**
 * Merge duplicate assets into transitive graphic clusters, derive each
 * cluster's keep member from page-plan references, and list every reference.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-dedup-cluster
 */

import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  comparePair,
  degenerateReason,
  globPaths,
  INK_MIN,
  IOU_MIN,
  isDirectory,
  isRecord,
  loadAssets,
  MD_MAX,
  splitext,
  textOf,
  writeJsonFile,
} from './asset-metrics.ts'
import type { Asset, JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** One page plan file and its parsed operation list. */
export interface PlanFile {
  /** Page name derived from the plan filename. */
  page: string
  /** Parsed plan operations (only arrays are returned). */
  plan: unknown[]
  /** Path of the plan file as matched by the glob. */
  path: string
}

/** Reference map from asset name to `[page, componentName]` pairs. */
export type AssetRefs = Map<string, Array<[string, string]>>

/** Model-facing description of the duplicate-cluster builder. */
export const description = 'Cluster duplicate assets by transitive closure, derive each cluster keep '
  + 'member from plan references, and emit the reference table.'

/** Operation parameters mirroring the original `asset_dedup_cluster.py` flags. */
export const parameters = {
  assets: {
    type: 'string',
    required: true,
    description: 'Asset library directory.',
  },
  plans: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page plan glob patterns (repeatable; must cover every page).',
  },
  out: {
    type: 'string',
    description: 'Cluster and reference-table JSON output path.',
  },
  mdMax: {
    type: 'number',
    description: `Mean RGB difference ceiling (default ${MD_MAX}).`,
  },
  iouMin: {
    type: 'number',
    description: `Alpha IoU floor (default ${IOU_MIN}).`,
  },
  inkMin: {
    type: 'integer',
    description: `Absolute mask-intersection floor in pixels (default ${INK_MIN}).`,
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Derive a page name from a plan filename.
 * @param file - matched plan path.
 * @returns the page name without `plan_` prefix or JSON suffixes.
 */
export function planPageName(file: string): string {
  let page = basename(file)
  if (page.startsWith('plan_')) page = page.slice('plan_'.length)
  for (const suffix of ['.build.json', '.json']) {
    if (page.endsWith(suffix)) {
      page = page.slice(0, -suffix.length)
      break
    }
  }
  return page
}

/**
 * Read and parse one plan file, returning null for unreadable or non-list files.
 * @param path - plan path.
 * @returns the parsed operation array, or null.
 */
function readPlan(path: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed) ? parsed : null
  } catch (_error) {
    // Unreadable or invalid plan files are skipped.
    return null
  }
}

/**
 * Scan plan globs for operations that add an asset.
 * @param patterns - glob patterns.
 * @param cwd - directory relative patterns resolve against.
 * @returns matched plan files in sorted pattern order.
 */
export function scanPlans(patterns: readonly string[], cwd: string): PlanFile[] {
  const out: PlanFile[] = []
  for (const pattern of patterns) {
    for (const matched of globPaths(pattern, cwd)) {
      if (matched.endsWith('.orig.json')) continue
      const plan = readPlan(resolve(cwd, matched))
      if (plan === null) continue
      out.push({ page: planPageName(matched), plan, path: matched })
    }
  }
  return out
}

/**
 * Collect asset references from plan files.
 * @param patterns - plan glob patterns.
 * @param cwd - directory relative patterns resolve against.
 * @returns map of asset name to `[page, component]` reference pairs.
 */
export function collectRefs(patterns: readonly string[], cwd: string): AssetRefs {
  const refs: AssetRefs = new Map()
  for (const { page, plan } of scanPlans(patterns, cwd)) {
    for (const op of plan) {
      if (!isRecord(op) || op.op !== 'add' || typeof op.asset !== 'string' || op.asset.length === 0) continue
      const asset = op.asset
      const name = typeof op.name === 'string' ? op.name : op.name === undefined ? '' : textOf(op.name)
      const list = refs.get(asset)
      if (list === undefined) refs.set(asset, [[page, name]])
      else list.push([page, name])
    }
  }
  return refs
}

/**
 * Pick the keep member of a cluster: most referenced, then no `_vN` suffix, then name.
 * @param members - member asset names.
 * @param refs - reference map.
 * @returns the chosen keep asset name.
 */
export function pickKeep(members: readonly string[], refs: AssetRefs): string {
  const key = (name: string): [number, number, string] => {
    const [base] = splitext(name)
    const index = base.lastIndexOf('_')
    const last = index >= 0 ? base.slice(index + 1) : base
    const digits = last.startsWith('v') ? last.slice(1) : ''
    const hasV = last.startsWith('v') && /^\d+$/.test(digits) ? 1 : 0
    return [-(refs.get(name)?.length ?? 0), hasV, name]
  }
  const sorted = [...members].sort((a, b) => {
    const ka = key(a)
    const kb = key(b)
    if (ka[0] !== kb[0]) return ka[0] - kb[0]
    if (ka[1] !== kb[1]) return ka[1] - kb[1]
    return ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0
  })
  return sorted[0] ?? ''
}

/** Union-find over asset names. */
class UnionFind {
  private readonly parent = new Map<string, string>()

  /** Register one name. */
  add(name: string): void {
    if (!this.parent.has(name)) this.parent.set(name, name)
  }

  /**
   * Find the representative for a name.
   * @param value - asset name.
   * @returns representative name.
   */
  find(value: string): string {
    let current = value
    while (this.parent.get(current) !== current) {
      const next = this.parent.get(current) ?? current
      const compressed = this.parent.get(next) ?? next
      this.parent.set(current, compressed)
      current = compressed
    }
    return current
  }

  /**
   * Merge two names' sets.
   * @param a - first name.
   * @param b - second name.
   */
  union(a: string, b: string): void {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) this.parent.set(rb, ra)
  }
}

/**
 * Run cluster discovery.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and the cluster payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const mdMax = args.mdMax ?? MD_MAX
  const iouMin = args.iouMin ?? IOU_MIN
  const inkMin = args.inkMin ?? INK_MIN
  if (!isDirectory(resolve(ctx.cwd, args.assets))) {
    return { exitCode: 2, output: `素材目录不存在: ${args.assets}` }
  }
  const assets = await loadAssets(resolve(ctx.cwd, args.assets))
  const byName = new Map<string, Asset>(assets.map(asset => [asset.name, asset]))
  const refs: AssetRefs = args.plans !== undefined && args.plans.length > 0
    ? collectRefs(args.plans, ctx.cwd)
    : new Map<string, Array<[string, string]>>()

  const uf = new UnionFind()
  for (const asset of assets) uf.add(asset.name)

  const bySize = new Map<string, { w: number; h: number; items: Asset[] }>()
  for (const asset of assets) {
    const key = `${asset.w},${asset.h}`
    const entry = bySize.get(key)
    if (entry === undefined) bySize.set(key, { w: asset.w, h: asset.h, items: [asset] })
    else entry.items.push(asset)
  }
  const degenerateAssets: Record<string, string> = {}
  for (const asset of assets) {
    const why = degenerateReason(asset)
    if (why !== null) degenerateAssets[asset.name] = why
  }
  const sizes = [...bySize.values()].sort((a, b) => (a.w - b.w) || (a.h - b.h))
  for (const { items } of sizes) {
    if (items.length < 2) continue
    for (let i = 0; i < items.length; i++) {
      const a = items[i]
      if (a === undefined) continue
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j]
        if (b === undefined) continue
        if (a.md5 === b.md5) {
          uf.union(a.name, b.name)
          continue
        }
        if (Object.hasOwn(degenerateAssets, a.name) || Object.hasOwn(degenerateAssets, b.name)) continue
        if (comparePair(a, b, { iouMin, mdMax, inkMin }) !== null) uf.union(a.name, b.name)
      }
    }
  }

  const groups = new Map<string, string[]>()
  for (const asset of assets) {
    const root = uf.find(asset.name)
    const members = groups.get(root)
    if (members === undefined) groups.set(root, [asset.name])
    else members.push(asset.name)
  }
  const clusters: JsonRecord[] = []
  const sortedGroups = [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  for (const [, rawMembers] of sortedGroups) {
    if (rawMembers.length < 2) continue
    const members = [...rawMembers].sort()
    const keep = pickKeep(members, refs)
    const drop = members.filter(member => member !== keep)
    const clusterRefs: Record<string, Array<[string, string]>> = {}
    const refCount: Record<string, number> = {}
    for (const member of members) {
      const list = refs.get(member) ?? []
      clusterRefs[member] = list.map(pair => [pair[0], pair[1]])
      refCount[member] = list.length
    }
    clusters.push({
      members,
      keep,
      drop,
      sizes: [...new Set(members.map((member) => {
        const asset = byName.get(member)
        return `${asset?.w ?? 0}x${asset?.h ?? 0}`
      }))].sort(),
      refs: clusterRefs,
      ref_count: refCount,
    })
  }
  const countOf = (cluster: JsonRecord): number => {
    const map = cluster.ref_count
    if (!isRecord(map)) return 0
    let total = 0
    for (const value of Object.values(map)) total += typeof value === 'number' ? value : 0
    return total
  }
  clusters.sort((a, b) => countOf(b) - countOf(a))

  const lines: string[] = [`发现 ${clusters.length} 个「同一图形但多份文件」的簇`, '']
  let totalDrop = 0
  for (const cluster of clusters) {
    const sizesText = Array.isArray(cluster.sizes) ? cluster.sizes.map(String).join('/') : ''
    const members = Array.isArray(cluster.members) ? cluster.members.map(String) : []
    const keep = textOf(cluster.keep)
    const clusterRefs = isRecord(cluster.refs) ? cluster.refs : {}
    const refCount = isRecord(cluster.ref_count) ? cluster.ref_count : {}
    lines.push(`簇（${sizesText}）：${members.join('  |  ')}`)
    for (const member of members) {
      const tag = member === keep ? '  ←保留' : ''
      const rawUse = clusterRefs[member]
      const use = Array.isArray(rawUse) ? rawUse : []
      let shown = use.slice(0, 6).map((pair) => {
        if (!Array.isArray(pair)) return ''
        return `${textOf(pair[0])}:${textOf(pair[1])}`
      }).join(', ')
      if (use.length > 6) shown += ` …共${use.length}处`
      const count = typeof refCount[member] === 'number' ? refCount[member] : use.length
      lines.push(`    ${member.padEnd(34)} 被 ${String(count).padStart(2)} 处引用${shown.length > 0 ? `：${shown}` : '（无人引用）'}${tag}`)
    }
    const drop = Array.isArray(cluster.drop) ? cluster.drop : []
    totalDrop += drop.length
    lines.push('')
  }
  let rewire = 0
  for (const cluster of clusters) {
    const refCount = isRecord(cluster.ref_count) ? cluster.ref_count : {}
    const drop = Array.isArray(cluster.drop) ? cluster.drop : []
    for (const item of drop) {
      const count = refCount[String(item)]
      rewire += typeof count === 'number' ? count : 0
    }
  }
  lines.push(`合计 ${clusters.length} 个簇，可删 ${totalDrop} 件；需改指向 ${rewire} 处（由 asset_dedup_plan.py 生成清单）`)

  if (Object.keys(degenerateAssets).length > 0) {
    const buckets = new Map<string, string[]>()
    for (const [name, why] of Object.entries(degenerateAssets)) {
      const kind = why.split('(')[0] ?? why
      const list = buckets.get(kind)
      if (list === undefined) buckets.set(kind, [name])
      else list.push(name)
    }
    lines.push('', `⚠ 退化件 ${Object.keys(degenerateAssets).length}/${assets.length} 件已排除自动成簇（掩码判据对其不可信，契约 §2.2/§2.4）：`)
    for (const kind of [...buckets.keys()].sort()) {
      const names = [...(buckets.get(kind) ?? [])].sort()
      lines.push(`    ${kind.padEnd(14)} ${String(names.length).padStart(2)} 件  ${names.slice(0, 10).join(', ')}${names.length > 10 ? '…' : ''}`)
    }
    lines.push('    → 须按元素表**声明尺寸 1:1 映射**由人裁决；逐字节相同者仍已被 md5 分支合并。')
  }

  const payload = {
    assets_dir: resolve(ctx.cwd, args.assets),
    asset_count: assets.length,
    clusters,
    degenerate_assets: degenerateAssets,
    thresholds: { md_max: mdMax, iou_min: iouMin, ink_min: inkMin },
  }
  if (args.out !== undefined && args.out.length > 0) {
    writeJsonFile(resolve(ctx.cwd, args.out), payload, 1)
    lines.push('', `写出: ${args.out}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: payload }
}
