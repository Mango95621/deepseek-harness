/**
 * SWE.3 gate: assert the interface contract freeze, modules, and cross-module section.
 * Converted from `if_contract_assert.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/if-contract-assert
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Default contract path. */
const DEFAULT = 'project/inputs/extracted/swe-arch/sw-arch-if-contract.json'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Model-facing description of the contract assertion. */
export const description = 'Assert that the interface contract is frozen, has modules, and declares '
  + 'cross_module_contract; exit 1 on assertion failure.'

/** Operation parameters mirroring the original `if_contract_assert.py` CLI flags. */
export const parameters = {
  contract: {
    type: 'string',
    description: 'Path to sw-arch-if-contract.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the contract assertion.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and diagnostic line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const requested = args.contract || DEFAULT
  const path = resolve(ctx.cwd, requested)
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { exitCode: 2, output: `FAIL:missing ${requested}` }
  }
  let data: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    data = isRecord(parsed) ? parsed : {}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `FAIL:cmd=contract-assert 读取失败 ${message}` }
  }
  const errors: string[] = []
  const freeze = isRecord(data.freeze) ? data.freeze : {}
  if (freeze.confirmed !== true) errors.push('freeze.confirmed != True')
  if (!data.modules) errors.push('modules 为空')
  if (!data.cross_module_contract) errors.push('cross_module_contract 缺失')
  if (errors.length > 0) {
    const list = `[${errors.map(item => `'${item}'`).join(', ')}]`
    return {
      exitCode: 1,
      output: `FAIL:cmd=contract-assert rc=1 ${list}`,
      data: { errors },
    }
  }
  return { exitCode: 0, output: '✓ contract-assert pass' }
}
