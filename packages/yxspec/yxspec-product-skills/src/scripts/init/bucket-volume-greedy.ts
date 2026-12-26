/**
 * Volume-greedy bucket planning CLI: read a raw manifest and write a work
 * bucket plan JSON under per-bucket file and size limits.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/bucket-volume-greedy
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  displayPosix,
  emit,
  errorMessage,
  isRecord,
  now,
  type JsonRecord,
} from '../../core/yxspec-common.ts'
import { loadManifest, manifestEntries } from './manifest-io.ts'
import { planAll, summarize, type PlannerRef } from './bucket-planner.ts'
import { buildComponents } from './xref-scan.ts'

/** Model-facing description of the volume-greedy bucket planner. */
export const description = 'Plan raw-input work buckets with the volume-greedy strategy, '
  + 'respecting per-bucket file and size limits and optionally grouping referenced documents.'

/** Operation parameters mirroring the original `bucket-volume-greedy.py` CLI flags. */
export const parameters = {
  manifest: {
    type: 'string',
    required: true,
    description: 'Path to the raw input manifest JSON.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Destination bucket plan JSON path.',
  },
  maxFiles: {
    type: 'integer',
    description: 'Maximum files per native bucket (default 15).',
  },
  maxKb: {
    type: 'integer',
    description: 'Maximum kilobytes per native bucket (default 300).',
  },
  partitionDepth: {
    type: 'integer',
    description: 'Partition grouping depth: 1 = top-level partition, 0 = whole tree as one partition (default 1).',
  },
  xrefMap: {
    type: 'string',
    description: 'Optional xref map JSON path used to group referenced documents.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Parse the optional xref map into reference edges and components. */
function loadXrefContext(
  xrefAbs: string,
  entries: ReturnType<typeof manifestEntries>,
): { refs: PlannerRef[] | null; components: Record<string, string> | null } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(xrefAbs, 'utf8'))
    if (!isRecord(parsed)) throw new Error('xref map root is not a JSON object')
    const rawRefs = Object.hasOwn(parsed, 'refs') ? parsed.refs : []
    if (!Array.isArray(rawRefs)) throw new Error('xref map refs is not an array')
    const refs: PlannerRef[] = rawRefs.map((item, index) => {
      if (!isRecord(item) || typeof item.from !== 'string' || typeof item.to !== 'string') {
        throw new Error(`xref map ref ${index} is invalid`)
      }
      const ref: PlannerRef = { from: item.from, to: item.to }
      if (Object.hasOwn(item, 'hint')) ref.hint = typeof item.hint === 'string' ? item.hint : String(item.hint)
      if (Object.hasOwn(item, 'line')) ref.line = typeof item.line === 'number' ? item.line : Number(item.line)
      return ref
    })
    const docPaths = entries.filter(entry => entry.kind === 'native').map(entry => entry.path)
    return { refs, components: buildComponents(docPaths, refs) }
  } catch (_error) {
    // Unreadable or malformed xref maps degrade to no component grouping.
    return { refs: null, components: null }
  }
}

/**
 * Run the volume-greedy bucket planner.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const maxFiles = args.maxFiles ?? 15
    const maxKb = args.maxKb ?? 300
    const partitionDepth = args.partitionDepth ?? 1
    const manifestAbs = resolve(ctx.cwd, args.manifest)
    if (!existsSync(manifestAbs)) {
      return emit({ ok: false, error: 'manifest_missing' }, args.json === true, 2)
    }
    const data = loadManifest(manifestAbs)
    const entries = manifestEntries(data)

    let refs: PlannerRef[] | null = null
    let components: Record<string, string> | null = null
    if (args.xrefMap !== undefined && args.xrefMap.length > 0) {
      const xrefAbs = resolve(ctx.cwd, args.xrefMap)
      if (existsSync(xrefAbs)) {
        const loaded = loadXrefContext(xrefAbs, entries)
        refs = loaded.refs
        components = loaded.components
      }
    }

    const buckets = planAll(entries, maxFiles, maxKb, refs, components, partitionDepth)
    const outAbs = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outAbs), { recursive: true })
    const payload: JsonRecord = {
      created_at: now(),
      max_files_per_bucket: maxFiles,
      max_kb_per_bucket: maxKb,
      partition_depth: partitionDepth,
      summary: summarize(buckets),
      buckets,
    }
    writeFileSync(outAbs, JSON.stringify(payload, null, 2), 'utf8')
    return emit({
      ok: true,
      plan: displayPosix(args.out),
      effective: {
        max_files: maxFiles,
        max_kb: maxKb,
        partition_depth: partitionDepth,
      },
      summary: summarize(buckets),
    }, args.json === true)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
