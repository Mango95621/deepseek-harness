/**
 * IF-plan entry gate plus contract semantic assertion.
 * Converted from `plan-shard-parallel.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/plan-shard-parallel
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Emit a payload only when `--json` is set. */
function emit(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/** Model-facing description of the if-plan gate. */
export const description = 'Check that the interface contract exists, is frozen, declares modules and '
  + 'cross_module_contract, and emit module counts.'

/** Operation parameters mirroring the original `plan-shard-parallel.py` CLI flags. */
export const parameters = {
  contract: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-if-contract.json.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the if-plan gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const path = resolve(ctx.cwd, args.contract)
  if (!existsSync(path) || !statSync(path).isFile()) {
    return {
      exitCode: 2,
      output: `[if-plan] BLOCK：前置产物缺失 ${args.contract.replaceAll('\\', '/')}（先执行 swe-arch SWE.2 生成契约）`,
    }
  }
  let data: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    data = isRecord(parsed) ? parsed : {}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[if-plan] BLOCK：契约文件解析失败 ${message}` }
  }
  const freeze = isRecord(data.freeze) ? data.freeze : {}
  if (freeze.confirmed !== true) {
    return {
      exitCode: 1,
      output: '[if-plan] BLOCK：sw-arch-if-contract.json freeze.confirmed != True'
        + '（架构未定版禁止提取接口；先完成 swe-arch freeze/contract 双冻结）',
    }
  }
  const modules = Array.isArray(data.modules) ? data.modules : []
  const errors: string[] = []
  if (modules.length === 0) errors.push('modules 为空')
  if (!data.cross_module_contract) errors.push('cross_module_contract 缺失')
  if (errors.length > 0) {
    return {
      exitCode: 1,
      output: `[if-plan] BLOCK：契约语义断言失败 ${errors.join('; ')}`,
      data: { errors },
    }
  }
  const en = modules.filter(item => isRecord(item)
    && (item.module_action === 'evolve' || item.module_action === 'new'))
  return emit({
    ok: true,
    mode: 'entry',
    module_total: modules.length,
    evolve_new: en.length,
    retain: modules.length - en.length,
    freeze_confirmed: true,
  }, Boolean(args.json))
}
