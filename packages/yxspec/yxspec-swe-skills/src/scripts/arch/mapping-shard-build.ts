/**
 * Split mapping SWRs into contiguous shard briefs with catalog summary and constraints.
 * Converted from `mapping_shard_build.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/mapping-shard-build
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Duty-empty ratio health threshold. */
const DUTY_HEALTH_THRESHOLD = 0.3

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Python-style list repr for numbers. */
function pyNumberList(items: number[]): string {
  return `[${items.join(', ')}]`
}

/** Slim the catalog to the fields needed for primary selection. */
function slimCatalog(catalog: JsonRecord): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {}
  for (const mid of Object.keys(catalog).sort()) {
    const raw = catalog[mid]
    const info = isRecord(raw) ? raw : {}
    out[mid] = {
      name: info.name ?? '',
      layer: info.layer ?? '',
      module_action: info.module_action ?? '',
      duty: String(info.duty || '').slice(0, 200),
      parent_module: info.parent_module ?? null,
    }
  }
  return out
}

/**
 * Split an ordered sequence into up to n contiguous near-equal chunks.
 * @param seq - ordered sequence.
 * @param n - requested chunk count.
 * @returns non-empty chunks.
 */
function contiguousChunks<T>(seq: T[], n: number): T[][] {
  if (n <= 0 || seq.length === 0) return []
  const k = Math.floor(seq.length / n)
  const m = seq.length % n
  const chunks: T[][] = []
  let start = 0
  for (let i = 0; i < n; i += 1) {
    const size = k + (i < m ? 1 : 0)
    if (size === 0) break
    chunks.push(seq.slice(start, start + size))
    start += size
  }
  return chunks
}

/** Model-facing description of the shard brief builder. */
export const description = 'Split mapping SWRs into contiguous shard brief JSON files containing the SWR slice, '
  + 'slimmed module catalog, mapping rules, and optional orchestrator constraints.'

/** Operation parameters mirroring the original `mapping_shard_build.py` CLI flags. */
export const parameters = {
  mapping: {
    type: 'string',
    required: true,
    description: 'Path to skeleton mod-swr-mapping.json.',
  },
  shards: {
    type: 'integer',
    description: 'Number of shards (default 5).',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Brief output directory.',
  },
  constraintsFile: {
    type: 'string',
    description: 'Optional JSON array file of orchestrator constraints.',
  },
  requireDuty: {
    type: 'boolean',
    description: 'Enable the duty health gate (rc=13 when exceeding the threshold).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Build mapping shard brief files.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and summary output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const payloadRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.mapping), 'utf8'))
  const payload = isRecord(payloadRaw) ? payloadRaw : {}
  const modulesRaw = payload.modules
  const modules = isRecord(modulesRaw) ? modulesRaw : {}
  const catalogRaw = payload.module_catalog
  const catalog = isRecord(catalogRaw) ? catalogRaw : {}
  const slim = slimCatalog(catalog)
  const meta = isRecord(payload._meta) ? payload._meta : {}
  const rules = Array.isArray(meta.rules) ? meta.rules : []

  const nCat = Object.keys(slim).length
  const nEmptyDuty = Object.values(slim).filter(info => !String(info.duty || '').trim()).length
  const dutyStat = nCat > 0 ? `duty_empty=${nEmptyDuty}/${nCat}` : 'duty_empty=0/0'
  if (args.requireDuty && nCat > 0 && nEmptyDuty / nCat > DUTY_HEALTH_THRESHOLD) {
    return {
      exitCode: 13,
      output: 'mapping_shard_build: ⚠ duty 健康门未过（' + dutyStat + '，超阈值 '
        + `${Math.round(DUTY_HEALTH_THRESHOLD * 100)}%）。`
        + 'catalog duty 大面积为空通常是 build_module_catalog 未拷基线 duty 的回归，'
        + '请先修数据源而非降级主会话。',
    }
  }

  const lines: string[] = []
  let constraints: string[] = []
  if (args.constraintsFile) {
    const cpath = resolve(ctx.cwd, args.constraintsFile)
    if (existsSync(cpath) && statSync(cpath).isFile()) {
      try {
        const loaded: unknown = JSON.parse(readFileSync(cpath, 'utf8'))
        if (Array.isArray(loaded)) constraints = loaded.map(item => String(item))
      } catch (error) {
        lines.push(`mapping_shard_build: ⚠ --constraints-file 解析失败(${errorMessage(error)})，跳过约束注入`)
      }
    }
  }

  const swrIds = Object.keys(modules)
    .filter((sid) => {
      const entry = modules[sid]
      return !(isRecord(entry) && entry.skipped)
    })
    .sort()
  const n = Math.max(1, args.shards ?? 5)
  const chunks = contiguousChunks(swrIds, n)
  const outDir = resolve(ctx.cwd, args.outDir)
  mkdirSync(outDir, { recursive: true })
  const written: { brief: string; swr_count: number }[] = []
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i] ?? []
    const brief: JsonRecord = {
      shard_id: `shard-${String(i + 1).padStart(2, '0')}`,
      swrs: chunk.map((sid) => {
        const entry = modules[sid]
        return {
          swr_id: sid,
          title: isRecord(entry) ? (entry.title ?? '') : '',
        }
      }),
      module_catalog: slim,
      mapping_rules_digest: rules,
    }
    if (constraints.length > 0) brief.orchestrator_constraints = constraints
    const name = `map-brief-${String(i + 1).padStart(2, '0')}.json`
    writeFileSync(join(outDir, name), JSON.stringify(brief, null, 2), 'utf8')
    written.push({ brief: name, swr_count: chunk.length })
  }
  lines.push(`mapping_shard_build: ${swrIds.length} SWR → ${written.length} 片（每片 `
    + `${pyNumberList(written.map(item => item.swr_count))}，${dutyStat}，`
    + `constraints=${constraints.length}）→ ${args.outDir}`)
  return {
    exitCode: 0,
    output: lines.join('\n'),
    data: { swr_total: swrIds.length, shards: written, constraints: constraints.length, duty_stat: dutyStat },
  }
}
