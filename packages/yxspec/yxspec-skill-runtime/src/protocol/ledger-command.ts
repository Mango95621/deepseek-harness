/**
 * Ensure the project's YXSpec configuration exists before a skill command starts.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/ledger-command
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isDirectory } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const CONFIG_REL = 'project/config/yxspec.json'
const DEFAULTS = {
  schema: 'yxspec-config/v1',
  spec_id: 'spec-pending',
  naming_version: 'lowercase-paths/v1',
  product_scope: { product: '' },
  overrides: {},
}

/** Model-facing description of the command bootstrap. */
export const description = 'Ensure project/config/yxspec.json exists for a skill command, '
  + 'writing the default skeleton without overwriting an existing configuration.'

/** Operation parameters; the bootstrap takes no inputs and resolves the project from cwd. */
export const parameters = {} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Find the workspace root by walking up from `start` to the first directory holding `project/`.
 * @param start - starting directory.
 * @returns the workspace root, or `start` when no ancestor holds `project/`.
 */
function findRepoRoot(start: string): string {
  let current = resolve(start)
  for (;;) {
    if (isDirectory(join(current, 'project'))) return current
    const parent = dirname(current)
    if (parent === current) return resolve(start)
    current = parent
  }
}

/**
 * Run the configuration bootstrap.
 * @param _args - validated (empty) parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the printed line.
 */
export async function run(_args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const config = join(findRepoRoot(ctx.cwd), CONFIG_REL)
  if (existsSync(config)) {
    return { exitCode: 0, output: `config 已存在（不覆盖）: ${config.replaceAll('\\', '/')}` }
  }
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, `${JSON.stringify(DEFAULTS, null, 2)}\n`, 'utf8')
  return {
    exitCode: 0,
    output: `config 已创建: ${config.replaceAll('\\', '/')}（spec_id=${DEFAULTS.spec_id}，真实值由项目配置提供）`,
  }
}
