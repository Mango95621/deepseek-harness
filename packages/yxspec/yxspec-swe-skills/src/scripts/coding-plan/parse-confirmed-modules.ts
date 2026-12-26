/**
 * Resolve a user scope expression (`all`, `new`, `evolve`, or a 1-based index
 * list) into the confirmed module-id list and optionally write it to a file.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/parse-confirmed-modules
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord, normalizePath } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One architecture module entry. */
interface ArchModule {
  module_id?: unknown
  module_action?: unknown
}

/**
 * Read a module id list from a space-separated string or a line-delimited file.
 * @param modules - space-separated module ids, when provided.
 * @param modulesFile - line-delimited module id file path.
 * @param cwd - workspace root for relative paths.
 * @returns module ids in input order.
 */
export function readModuleList(
  modules: string | undefined,
  modulesFile: string | undefined,
  cwd: string,
): string[] {
  if (modules) return modules.split(/\s+/).filter(token => token !== '')
  return readFileSync(resolve(cwd, modulesFile ?? ''), 'utf8')
    .split(/\r\n|[\n\r]/)
    .map(line => line.trim())
    .filter(line => line !== '')
}

/**
 * Filter architecture modules by a scope expression.
 * @param modules - parsed modules array.
 * @param scope - `all`, `new`, `evolve`, or comma-separated 1-based indices.
 * @returns selected module ids.
 */
export function parseScope(modules: readonly unknown[], scope: string): string[] {
  const entries: ArchModule[] = modules.filter(isRecord).map(entry => ({
    module_id: entry.module_id,
    module_action: entry.module_action,
  }))
  const ui = (scope || 'all').trim().toLowerCase()
  if (ui === '' || ui === 'all') {
    return entries.map(module => String(module.module_id ?? ''))
  }
  if (ui === 'evolve') {
    return entries.filter(module => module.module_action === 'evolve')
      .map(module => String(module.module_id ?? ''))
  }
  if (ui === 'new') {
    return entries.filter(module => module.module_action === 'new')
      .map(module => String(module.module_id ?? ''))
  }
  const indices = ui.split(',')
    .map(token => token.trim())
    .filter(token => /^\d+$/.test(token))
    .map(token => Number.parseInt(token, 10) - 1)
  const ids: string[] = []
  for (const index of indices) {
    if (index >= 0 && index < modules.length) {
      const entry = modules[index]
      if (isRecord(entry)) ids.push(String(entry.module_id ?? ''))
    }
  }
  return ids
}

/** Model-facing description of the module-scope parser. */
export const description = 'Parse a coding-plan module scope (all/new/evolve or comma-separated 1-based '
  + 'indices) into a space-separated confirmed module id list and optional line-delimited file.'

/** Operation parameters mirroring the original `parse_confirmed_modules.py` CLI flags. */
export const parameters = {
  archModules: {
    type: 'string',
    required: true,
    description: 'Path to .arch_modules.json (scan_arch list-modules output).',
  },
  scope: {
    type: 'string',
    description: 'all | new | evolve | comma-separated indices (default all).',
  },
  out: {
    type: 'string',
    description: 'Optional output path receiving one module id per line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Parse the module scope and print/write the confirmed module ids.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and selected ids.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const src = resolve(ctx.cwd, args.archModules)
  if (!isFile(src)) {
    return { exitCode: 1, output: `[error] arch_modules 文件不存在: ${normalizePath(args.archModules)}` }
  }
  let modules: unknown
  try {
    const parsed: unknown = JSON.parse(readFileSync(src, 'utf8'))
    modules = isRecord(parsed) ? parsed.modules : undefined
    if (!Array.isArray(modules)) throw new Error('missing modules array')
  } catch (error) {
    return {
      exitCode: 1,
      output: `[error] arch_modules 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const scope = args.scope ?? 'all'
  const ids = parseScope(modules, scope)
  if (ids.length === 0) {
    return { exitCode: 1, output: `[error] 范围 "${scope}" 未匹配任何模块` }
  }
  if (args.out) {
    const out = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(out), { recursive: true })
    // Force LF so downstream shell loops do not read a trailing carriage return.
    writeFileSync(out, `${ids.join('\n')}\n`, 'utf8')
  }
  return { exitCode: 0, output: ids.join(' '), data: { modules: ids } }
}
