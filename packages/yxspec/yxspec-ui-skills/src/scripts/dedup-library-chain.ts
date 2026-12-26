/**
 * Wrapper for the post-import asset-library dedup chain: index, scan, cross,
 * cluster, usage, and plan through the individual script modules, with an
 * accumulating report file and protocol JSON summary.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/dedup-library-chain
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatDateTime,
  globPaths,
  isDirectory,
  isFile,
  isRecord,
  pyJsonDumps,
  writeJsonFile,
} from './asset-metrics.ts'
import * as assetIndexRegen from './asset-index-regen.ts'
import * as assetDedupScan from './asset-dedup-scan.ts'
import * as assetDedupCross from './asset-dedup-cross.ts'
import * as assetDedupCluster from './asset-dedup-cluster.ts'
import * as assetDedupUsage from './asset-dedup-usage.ts'
import * as assetDedupPlan from './asset-dedup-plan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const EXIT_OK = 0
const EXIT_INPUT = 2
const OPS = ['index', 'scan', 'cross', 'cluster', 'usage', 'plan'] as const

/** Model-facing description of the asset-library dedup chain wrapper. */
export const description = 'Run the post-import asset-library dedup chain: index, scan, cross, cluster, '
  + 'usage, or plan; accumulates step reports and emits a protocol summary.'

/** Operation parameters mirroring the original `dedup-library-chain.py` flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run.',
  },
  assets: {
    type: 'string',
    description: 'Asset library directory (required for index/scan/cross/cluster).',
  },
  cluster: {
    type: 'string',
    description: 'Cluster JSON path (required for usage/plan).',
  },
  out: {
    type: 'string',
    description: 'Result JSON output path (required for index/plan).',
  },
  quiet: {
    type: 'boolean',
    description: 'Report only summary counts for index.',
  },
  mdMax: {
    type: 'number',
    description: 'Mean RGB difference ceiling (default 2.0 for scan/cluster, 4.0 for cross).',
  },
  iouMin: {
    type: 'number',
    description: 'Alpha IoU floor (default 0.85 for scan/cluster, 0.90 for cross).',
  },
  inkMin: {
    type: 'integer',
    description: 'Mask-intersection floor in pixels (default 20 for scan/cluster, 8 for cross).',
  },
  plans: {
    type: 'string',
    description: 'Page plan glob pattern (required for cluster/usage/plan).',
  },
  pageIdMap: {
    type: 'string',
    description: 'Optional page-name to page-id JSON mapping for plan.',
  },
  report: {
    type: 'string',
    description: 'Cumulative step report output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit only the protocol JSON on success (human log on failure).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Validate required arguments per subcommand. */
function validateArgs(args: Args): string | undefined {
  const missing: string[] = []
  if (args.op === 'index' || args.op === 'scan' || args.op === 'cross' || args.op === 'cluster') {
    if (args.assets === undefined) missing.push('--assets')
  }
  if (args.op === 'index' || args.op === 'plan') {
    if (args.out === undefined) missing.push('--out')
  }
  if (args.op === 'cluster' || args.op === 'usage' || args.op === 'plan') {
    if (args.plans === undefined) missing.push('--plans')
  }
  if (args.op === 'usage' || args.op === 'plan') {
    if (args.cluster === undefined) missing.push('--cluster')
  }
  if (missing.length > 0) return `ERROR: the following arguments are required: ${missing.join(', ')}`
  return undefined
}

/** Emit one single-line protocol record. */
function emit(payload: Record<string, unknown>): string {
  return pyJsonDumps(payload)
}

/** Type guard preserving an unknown array element type. */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

/** Return the length of a parsed JSON value like Python `len()`. */
function pyLen(value: unknown): number {
  if (Array.isArray(value)) return value.length
  if (isRecord(value)) return Object.keys(value).length
  if (typeof value === 'string') return value.length
  return 0
}

/** Expand one plan glob pattern. */
function expandPlans(pattern: string | undefined, cwd: string): string[] {
  return pattern ? globPaths(pattern, cwd) : []
}

/** Write the accumulating report and emit the wrapper summary. */
function finish(
  op: string,
  rc: number,
  out: string,
  args: Args,
  extra: Record<string, unknown>,
  ctx: ScriptContext,
): ScriptResult {
  const asJson = args.json === true
  const lines: string[] = []
  if (out.trim().length > 0 && (!asJson || rc !== EXIT_OK)) lines.push(out)
  const entry = { generated: formatDateTime(), op, rc, ...extra }
  const report: Record<string, unknown> = {
    schema: 'yxspec.mastergo-asset-refine/1',
    last_op: op,
    last_rc: rc,
    steps: [entry],
    note: '去重顺序不可换：改指向 → 全库扫引用复核 → 备份 move → 重出图复核；备份不硬删。'
      + '完整判据/阈值/三个坑见 references/asset-dedup.md。',
  }
  const reportArg = args.report ?? ''
  if (reportArg.length > 0) {
    const reportPath = resolve(ctx.cwd, reportArg)
    if (isFile(reportPath)) {
      try {
        const prev: unknown = JSON.parse(readFileSync(reportPath, 'utf8'))
        if (isRecord(prev) && isUnknownArray(prev.steps)) {
          report.steps = [...prev.steps, entry]
        }
      } catch (_error) {
        // Unreadable previous reports are replaced by the current step only.
        void _error
      }
    }
    writeJsonFile(reportPath, report, 1)
  }
  const payload = { ok: rc === EXIT_OK, rc, op, report: reportArg, ...extra }
  lines.push(emit(payload))
  return { exitCode: rc, output: lines.join('\n'), data: payload }
}

/** Emit an input error without writing a report. */
function inputError(message: string): ScriptResult {
  const payload = { ok: false, rc: EXIT_INPUT, error: message }
  return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
}

/**
 * Run one dedup-chain subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const invalid = validateArgs(args)
  if (invalid !== undefined) return { exitCode: EXIT_INPUT, output: invalid }
  switch (args.op) {
    case 'index': {
      const assets = args.assets ?? ''
      if (!isDirectory(resolve(ctx.cwd, assets))) return inputError(`assets_dir_not_found: ${assets}`)
      const outArg = args.out ?? ''
      const child = await assetIndexRegen.run({
        assets,
        out: outArg,
        quiet: args.quiet === true,
      }, ctx)
      let count = 0
      const outPath = resolve(ctx.cwd, outArg)
      if (isFile(outPath)) {
        try {
          count = pyLen(JSON.parse(readFileSync(outPath, 'utf8')))
        } catch (_error) {
          count = 0
        }
      }
      return finish('index', child.exitCode, child.output, args, { assets, index: outArg, entry_count: count }, ctx)
    }
    case 'scan':
    case 'cross': {
      const assets = args.assets ?? ''
      if (!isDirectory(resolve(ctx.cwd, assets))) return inputError(`assets_dir_not_found: ${assets}`)
      const mdMax = args.mdMax ?? (args.op === 'cross' ? 4.0 : 2.0)
      const iouMin = args.iouMin ?? (args.op === 'cross' ? 0.90 : 0.85)
      const inkMin = args.inkMin ?? (args.op === 'cross' ? 8 : 20)
      const outArg = args.out ?? ''
      let child: ScriptResult
      if (args.op === 'scan') {
        child = await assetDedupScan.run({
          assets,
          mdMax,
          iouMin,
          inkMin,
          ...(outArg.length > 0 ? { json: outArg } : {}),
        }, ctx)
      } else {
        child = await assetDedupCross.run({
          assets,
          mdMax,
          iouMin,
          inkMin,
          ...(outArg.length > 0 ? { json: outArg } : {}),
        }, ctx)
      }
      return finish(args.op, child.exitCode, child.output, args, { assets, out: outArg }, ctx)
    }
    case 'cluster': {
      const assets = args.assets ?? ''
      if (!isDirectory(resolve(ctx.cwd, assets))) return inputError(`assets_dir_not_found: ${assets}`)
      const plans = expandPlans(args.plans, ctx.cwd)
      if (plans.length === 0) {
        return inputError(
          `plans_not_found: ${args.plans ?? ''}（引用表必须基于**全量**页面 plan，`
          + '否则会漏掉别的页对已删素材的引用）',
        )
      }
      const outArg = args.out ?? ''
      const child = await assetDedupCluster.run({
        assets,
        plans,
        mdMax: args.mdMax ?? 2.0,
        iouMin: args.iouMin ?? 0.85,
        inkMin: args.inkMin ?? 20,
        ...(outArg.length > 0 ? { out: outArg } : {}),
      }, ctx)
      return finish('cluster', child.exitCode, child.output, args, {
        assets,
        plan_count: plans.length,
        out: outArg,
      }, ctx)
    }
    case 'usage': {
      const cluster = args.cluster ?? ''
      if (!isFile(resolve(ctx.cwd, cluster))) return inputError(`cluster_not_found: ${cluster}`)
      const plans = expandPlans(args.plans, ctx.cwd)
      const outArg = args.out ?? ''
      const child = await assetDedupUsage.run({
        cluster,
        plans,
        ...(outArg.length > 0 ? { json: outArg } : {}),
      }, ctx)
      return finish('usage', child.exitCode, child.output, args, { cluster, out: outArg }, ctx)
    }
    case 'plan': {
      const cluster = args.cluster ?? ''
      if (!isFile(resolve(ctx.cwd, cluster))) return inputError(`cluster_not_found: ${cluster}`)
      const plans = expandPlans(args.plans, ctx.cwd)
      if (plans.length === 0) return inputError(`plans_not_found: ${args.plans ?? ''}`)
      const outArg = args.out ?? ''
      const child = await assetDedupPlan.run({
        cluster,
        plans,
        ...(args.pageIdMap !== undefined && args.pageIdMap.length > 0 ? { pageIdMap: args.pageIdMap } : {}),
        json: outArg,
      }, ctx)
      return finish('plan', child.exitCode, child.output, args, {
        cluster,
        plan_count: plans.length,
        plan_out: outArg,
      }, ctx)
    }
    default:
      return { exitCode: EXIT_INPUT, output: emit({ ok: false, rc: EXIT_INPUT, error: 'invalid subcommand' }) }
  }
}
