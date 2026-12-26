/**
 * Validate each confirmed module's `.params.json` existence and 9-field schema,
 * writing failed modules to step4_blocked.json and rewriting the surviving list.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/check-params-schema
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord } from '../../core/plan-io.ts'
import { readModuleList } from './parse-confirmed-modules.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Required params keys (values may be empty). */
export const REQUIRED_KEYS = [
  'module_id', 'swrs_primary_ids', 'dependency_contract',
  'cross_module_api_contract', 'msgbus_contract', 'dsc_contract',
  'shared_type_contract', 'id_contract',
] as const

/** Optional params key whose presence is still required. */
export const OPTIONAL_KEYS = ['protocol_doc_candidates'] as const

/** One blocked module record. */
export interface BlockedModule {
  module_id: string
  reason: string
}

/**
 * Validate one module's params file.
 * @param spawnDir - resolved `.spawn` directory.
 * @param moduleId - module id to check.
 * @returns pass flag and failure reason.
 */
export function checkOne(spawnDir: string, moduleId: string): { ok: boolean; reason: string } {
  const paramsFile = join(spawnDir, `${moduleId}.params.json`)
  if (!isFile(paramsFile)) {
    return { ok: false, reason: 'params 文件缺失（contract-slice 生成失败）' }
  }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(paramsFile, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      reason: `params JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!isRecord(data)) {
    return { ok: false, reason: 'params JSON 解析失败: root is not an object' }
  }
  const missing: string[] = []
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(data, key)) missing.push(key)
  }
  for (const key of OPTIONAL_KEYS) {
    if (!Object.hasOwn(data, key)) missing.push(`${key}(key 缺失)`)
  }
  if (missing.length > 0) {
    return { ok: false, reason: `schema 缺失字段: ${missing.join(',')}` }
  }
  return { ok: true, reason: '' }
}

/** Model-facing description of the params-schema gate. */
export const description = 'Verify confirmed module .params.json files exist and contain the 9 required '
  + 'fields; failed modules are written to step4_blocked.json and removed from the confirmed list.'

/** Operation parameters mirroring the original `check_params_schema.py` CLI flags. */
export const parameters = {
  spawnDir: {
    type: 'string',
    required: true,
    description: 'Path to the .spawn directory.',
  },
  modules: {
    type: 'string',
    description: 'Space-separated module id list (mutually exclusive with modulesFile).',
  },
  modulesFile: {
    type: 'string',
    description: 'File with one module id per line (mutually exclusive with modules).',
  },
  blockedOut: {
    type: 'string',
    description: 'Blocked list output path (default <spawn-dir>/step4_blocked.json).',
  },
  confirmedOut: {
    type: 'string',
    description: 'Surviving module list output path (default rewrites --modules-file).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Check every module's params slice and write the blocked/surviving lists.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const spawnDir = resolve(ctx.cwd, args.spawnDir)
  if (Boolean(args.modules) === Boolean(args.modulesFile)) {
    return {
      exitCode: 2,
      output: 'usage: check_params_schema.py [-h] --spawn-dir SPAWN_DIR (--modules MODULES | --modules-file MODULES_FILE)\n'
        + 'error: one of the arguments --modules --modules-file is required',
    }
  }
  let modules: string[]
  try {
    modules = readModuleList(args.modules, args.modulesFile, ctx.cwd)
  } catch (error) {
    return {
      exitCode: 1,
      output: `[error] modules 清单读取失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const okModules: string[] = []
  const blocked: BlockedModule[] = []
  for (const mid of modules) {
    const result = checkOne(spawnDir, mid)
    if (result.ok) okModules.push(mid)
    else {
      blocked.push({
        module_id: mid,
        reason: `params 生成/schema 失败（contract-slice）: ${result.reason}，待 UF 闭环`,
      })
    }
  }

  const lines: string[] = []
  const blockedOut = args.blockedOut ? resolve(ctx.cwd, args.blockedOut) : join(spawnDir, 'step4_blocked.json')
  if (blocked.length > 0) {
    mkdirSync(dirname(blockedOut), { recursive: true })
    writeFileSync(blockedOut, JSON.stringify(blocked, null, 2), 'utf8')
    for (const item of blocked) lines.push(`[warn] ${item.module_id}: ${item.reason}`)
  }

  let confirmedOut: string | null = null
  if (okModules.length > 0) {
    if (args.confirmedOut) confirmedOut = resolve(ctx.cwd, args.confirmedOut)
    else if (args.modulesFile) confirmedOut = resolve(ctx.cwd, args.modulesFile)
    if (confirmedOut) {
      mkdirSync(dirname(confirmedOut), { recursive: true })
      writeFileSync(confirmedOut, `${okModules.join('\n')}\n`, 'utf8')
    }
  }

  const summary = {
    ok: okModules,
    blocked: blocked.map(item => item.module_id),
    blocked_file: blocked.length > 0 ? blockedOut : null,
    confirmed_updated: confirmedOut,
  }
  lines.push(JSON.stringify(summary, null, 2))
  if (okModules.length === 0) {
    lines.push('[错误] 全部模块 params 生成/schema 失败，无可用输入。'
      + '请检查 sw-contract-registry 与 contract-slice，必要时重跑 /yxspec:swe-arch-if。')
    return { exitCode: 1, output: lines.join('\n'), data: summary }
  }
  return { exitCode: 0, output: lines.join('\n'), data: summary }
}
