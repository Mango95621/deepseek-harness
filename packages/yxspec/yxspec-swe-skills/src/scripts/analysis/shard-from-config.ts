/**
 * swe-analysis shard plan strategy: materialize config domains as shard_plan.json.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/shard-from-config
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  jsonPretty,
  loadConfig,
  normalizePath,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the shard planner. */
export const description = 'swe-analysis shard-plan（旧 shard-from-config）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'swe-swr-config.yaml 路径（= 本步 io.inputs.config）',
  },
  out: {
    type: 'string',
    required: true,
    description: 'shard_plan.json 输出路径（= io.outputs.shard_plan）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Write shard_plan.json from the config domains.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  const finish = (exitCode: number): ScriptResult => ({
    exitCode,
    output: jsonPretty(result),
    data: result,
  })
  let cfg: JsonRecord
  try {
    cfg = loadConfig(args.config, cwd)
  } catch (error) {
    result.issues.push(`config 装载失败: ${errorMessage(error)}`)
    return finish(1)
  }
  const domains = asArray(cfg.domains)
  if (domains.length === 0) {
    result.issues.push('config 无 domains——无法生成分片方案（先修 gen-config 或手工精调 config）')
    return finish(1)
  }
  const summary = {
    domain_count: domains.length,
    total_prd_ids: domains.reduce<number>(
      (sum, item) => sum + asArray(asRecord(item).prd_ids).length,
      0,
    ),
  }
  const plan = {
    source: 'project_config',
    spec_id: cfg.spec_id,
    domains,
    summary,
  }
  const out = normalizePath(args.out)
  mkdirSync(resolve(cwd, dirname(out)), { recursive: true })
  writeFileSync(resolve(cwd, out), JSON.stringify(plan, null, 2), 'utf8')
  result.ok = true
  result.stats = { out, ...summary }
  return finish(0)
}
