/**
 * Merge sw-if-plan fragments into sw-if-plan.json with contract coverage accounting.
 * Converted from `plan_shard_merge.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/plan-shard-merge
 */

import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Output plan schema identifier. */
const SCHEMA = 'yxspec.swe-arch-if.plan/v1'

/** Fields every plan fragment must declare. */
const REQUIRED_FIELDS = [
  'module_id', 'module_name', 'module_action', 'primary_swrs',
  'existing_public_apis', 'public_api_delta', 'public_api_decisions',
  'non_public_swr_coverage', 'shared_type_candidates', 'retain_refs',
]

/** Fields plan fragments must not declare. */
const FORBIDDEN_FIELDS = ['generated_from_primary_swrs']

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

/** Python-style list repr for string items. */
function pyList(items: string[]): string {
  const repr = (value: string): string => {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  return `[${items.map(item => repr(item)).join(', ')}]`
}

/** Model-facing description of the plan shard merger. */
export const description = 'Merge plan-frag-*.json fragments into sw-if-plan.json, validate required/forbidden '
  + 'fields, and report evolve/new modules missing a fragment.'

/** Operation parameters mirroring the original `plan_shard_merge.py` CLI flags. */
export const parameters = {
  fragmentsDir: {
    type: 'string',
    required: true,
    description: 'Directory containing plan-frag-*.json files.',
  },
  contract: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-if-contract.json.',
  },
  spec: {
    type: 'string',
    required: true,
    description: 'Spec ID.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output sw-if-plan.json path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Merge plan fragments.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and diagnostics.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const contractRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.contract), 'utf8'))
  const contract = isRecord(contractRaw) ? contractRaw : {}
  const contractModules = Array.isArray(contract.modules) ? contract.modules : []
  const needed = new Set<string>()
  for (const rawModule of contractModules) {
    const module = isRecord(rawModule) ? rawModule : {}
    if ((module.module_action === 'evolve' || module.module_action === 'new')
      && typeof module.module_id === 'string') {
      needed.add(module.module_id)
    }
  }

  const fragmentFiles = existsSync(resolve(ctx.cwd, args.fragmentsDir))
    ? globSync('plan-frag-*.json', { cwd: resolve(ctx.cwd, args.fragmentsDir) })
      .map(item => item.replaceAll('\\', '/'))
      .sort()
    : []
  const frags: JsonRecord[] = []
  const invalid: string[] = []
  for (const file of fragmentFiles) {
    let data: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.fragmentsDir, file), 'utf8'))
      data = isRecord(parsed) ? parsed : {}
    } catch (error) {
      invalid.push(`${basename(file)}: ${errorMessage(error)}`)
      continue
    }
    const miss = REQUIRED_FIELDS.filter(key => !(key in data))
    const bad = FORBIDDEN_FIELDS.filter(key => key in data)
    if (miss.length > 0 || bad.length > 0) {
      invalid.push(`${basename(file)}: 缺字段${pyList(miss)} / 禁字段${pyList(bad)}`)
      continue
    }
    frags.push(data)
  }

  const covered = new Set<string>()
  for (const frag of frags) {
    if (typeof frag.module_id === 'string') covered.add(frag.module_id)
  }
  const missing = [...needed].filter(item => !covered.has(item)).sort()

  const plan = {
    schema: SCHEMA,
    spec_id: args.spec,
    contract_source: args.contract.replaceAll('\\', '/'),
    modules: [...frags].sort((a, b) => {
      const left = String(a.module_id ?? '')
      const right = String(b.module_id ?? '')
      return left < right ? -1 : left > right ? 1 : 0
    }),
  }
  const outPath = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(plan, null, 2), 'utf8')
  const lines = [`plan_shard_merge: ${frags.length} 片段合并 → ${args.out}（需 ${needed.size}，缺 ${missing.length}）`]
  if (invalid.length > 0) {
    lines.push(`⚠ 无效片段 ${invalid.length} 个：`)
    for (const item of invalid.slice(0, 10)) lines.push(`  ${item}`)
  }
  if (missing.length > 0) {
    lines.push(`⚠ 缺失模块片段：${missing.join(', ')}（回退主会话串行规划 + UF）`)
    return { exitCode: 1, output: lines.join('\n'), data: { fragments: frags.length, missing } }
  }
  return { exitCode: 0, output: lines.join('\n'), data: { fragments: frags.length, missing } }
}
