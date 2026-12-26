/**
 * Merge mapping shard fragments back into mod-swr-mapping.json.
 * Converted from `mapping_shard_merge.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/mapping-shard-merge
 */

import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style repr of a list of strings. */
function pyList(items: string[]): string {
  const repr = (value: string): string => {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  return `[${items.map(item => repr(item)).join(', ')}]`
}

/** Normalize a proposal name for cross-shard clustering. */
function normName(value: unknown): string {
  return String(value || '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_')
}

/** Model-facing description of the shard merger. */
export const description = 'Merge map-frag-*.json shard fragments into mod-swr-mapping.json, filling primary/'
  + 'secondary/rationale, reporting duplicate or missing SWRs, and persisting clustered proposals.'

/** Operation parameters mirroring the original `mapping_shard_merge.py` CLI flags. */
export const parameters = {
  fragmentsDir: {
    type: 'string',
    required: true,
    description: 'Directory containing map-frag-*.json files.',
  },
  mapping: {
    type: 'string',
    required: true,
    description: 'Skeleton mod-swr-mapping.json to fill.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output mod-swr-mapping.json path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Merge shard fragments.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, summary, and warnings.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const payloadRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.mapping), 'utf8'))
  const payload = isRecord(payloadRaw) ? payloadRaw : {}
  const modulesRaw = payload.modules
  const modules = isRecord(modulesRaw) ? modulesRaw : {}

  const fragMappings = new Map<string, { primary: unknown; secondary: unknown; rationale: unknown }>()
  const dupSwrs: string[] = []
  const proposals: unknown[] = []
  let fragCount = 0
  const fragmentsDir = resolve(ctx.cwd, args.fragmentsDir)
  const fragmentFiles = existsSync(fragmentsDir)
    ? globSync('map-frag-*.json', { cwd: fragmentsDir })
      .map(item => item.replaceAll('\\', '/'))
      .sort()
    : []
  for (const file of fragmentFiles) {
    let data: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(resolve(fragmentsDir, file), 'utf8'))
      data = isRecord(parsed) ? parsed : {}
    } catch (_error) {
      // Malformed or unreadable fragments are skipped.
      continue
    }
    fragCount += 1
    const mappings = Array.isArray(data.mappings) ? data.mappings : []
    for (const rawMapping of mappings) {
      const mapping = isRecord(rawMapping) ? rawMapping : {}
      const sid = mapping.swr_id
      if (!sid) continue
      const key = String(sid)
      if (fragMappings.has(key)) dupSwrs.push(key)
      fragMappings.set(key, {
        primary: mapping.primary ?? null,
        secondary: Array.isArray(mapping.secondary) ? mapping.secondary : [],
        rationale: mapping.rationale ?? '',
      })
    }
    if (Array.isArray(data.proposals)) for (const proposal of data.proposals) proposals.push(proposal)
  }

  let filled = 0
  for (const [sid, rawEntry] of Object.entries(modules)) {
    if (!isRecord(rawEntry) || rawEntry.skipped) continue
    const mapped = fragMappings.get(sid)
    if (mapped) {
      rawEntry.primary = mapped.primary
      rawEntry.secondary = mapped.secondary
      rawEntry.rationale = mapped.rationale
      filled += 1
    }
  }

  const expected = new Set<string>()
  for (const [sid, rawEntry] of Object.entries(modules)) {
    if (isRecord(rawEntry) && rawEntry.skipped) continue
    expected.add(sid)
  }
  const missing = [...expected].filter(sid => !fragMappings.has(sid)).sort()

  const clusters = new Map<string, JsonRecord[]>()
  for (const rawProposal of proposals) {
    const proposal = isRecord(rawProposal) ? rawProposal : {}
    const key = normName(proposal.proposal_name)
    const items = clusters.get(key) ?? []
    items.push(proposal)
    clusters.set(key, items)
  }
  const dupProposals = [...clusters.entries()].filter(([, items]) => items.length > 1)

  const metaProposals: JsonRecord[] = []
  for (const [key, items] of clusters) {
    const first = items[0] ?? {}
    const swrIds = new Set<string>()
    for (const item of items) {
      if (!Array.isArray(item.swr_ids)) continue
      for (const sid of item.swr_ids) swrIds.add(String(sid))
    }
    const srcShards = new Set<string>()
    for (const item of items) {
      const raw = item.shard || item.src_shard || ''
      const shard = String(raw)
      if (shard) srcShards.add(shard)
    }
    metaProposals.push({
      name: first.proposal_name || key,
      layer: first.layer ?? null,
      swr_ids: [...swrIds].sort(),
      src_shards: [...srcShards].sort(),
      duty_hint: first.duty_hint || first.duty || '',
      assigned_mod_id: null,
    })
  }
  const meta = isRecord(payload._meta) ? payload._meta : {}
  meta.proposals = metaProposals
  payload._meta = meta

  const outPath = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')

  const lines: string[] = [
    `mapping_shard_merge: ${fragCount} 片段，回填 ${filled}/${expected.size} SWR → ${args.out}`,
  ]
  if (dupSwrs.length > 0) {
    lines.push(`⚠ 重复归属 SWR ${dupSwrs.length} 个：${pyList(dupSwrs.slice(0, 10))}`)
  }
  if (missing.length > 0) {
    lines.push(`⚠ 未覆盖 SWR ${missing.length} 个：${pyList(missing.slice(0, 10))}（回退主会话串行填充 + UF）`)
  }
  if (proposals.length > 0) {
    lines.push(`ℹ proposal ${proposals.length} 个（跨片聚类后 ${clusters.size} 个唯一候选）→ 已写入 `
      + `${args.out}._meta.proposals，主会话裁决后回填 assigned_mod_id 与对应 SWR.primary`)
    for (const [name, items] of dupProposals) {
      lines.push(`  ⚠ 跨片同名 proposal '${name}' 出现 ${items.length} 次（去重合并）`)
    }
  }
  const rc = dupSwrs.length > 0 || missing.length > 0 ? 1 : 0
  return {
    exitCode: rc,
    output: lines.join('\n'),
    data: {
      ok: rc === 0,
      fragments: fragCount,
      filled,
      expected: expected.size,
      duplicate_swrs: dupSwrs,
      missing_swrs: missing,
      proposals: proposals.length,
    },
  }
}
