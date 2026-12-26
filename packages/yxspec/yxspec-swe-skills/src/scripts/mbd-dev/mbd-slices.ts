/**
 * Validate the `.arch_modules.json` slices data model via the unified path
 * sandbox and staged asset profile validator.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/mbd-slices
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  cliEmit,
  ensureUtf8Stdio,
  isRecord,
  printJson,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import {
  ArchError,
  DEFAULT_PROFILE,
  PROFILES,
  STAGE_ORDER,
  repoPath,
  validateArchAssets,
} from './mbd-arch.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Stages every slice asset tree must declare. */
export const REQUIRED_STAGES: readonly string[] = STAGE_ORDER

const SLICE_ID_RE = /^MOD-\d{3}:[A-Za-z0-9][A-Za-z0-9_-]*$/

/** Build a module-id lookup map from an architecture record. */
function modulesById(arch: JsonRecord): Map<unknown, JsonRecord> {
  let mods: unknown = arch.modules ?? []
  if (isRecord(mods)) mods = Object.values(mods)
  const out = new Map<unknown, JsonRecord>()
  for (const module of Array.isArray(mods) ? mods : []) {
    if (isRecord(module) && module.module_id) out.set(module.module_id, module)
  }
  return out
}

/**
 * Validate a slices array, returning error strings (empty means pass).
 * @param arch - architecture JSON record.
 * @param repoRoot - repository root for existence/sandbox checks.
 * @param stagePolicy - reserved legacy parameter.
 * @param strict - legacy strictness switch.
 * @param profile - stage profile.
 * @returns error list.
 */
export function validateSlices(
  arch: JsonRecord,
  repoRoot: string | null = null,
  stagePolicy?: Record<string, string> | null,
  strict = true,
  profile = DEFAULT_PROFILE,
): string[] {
  void stagePolicy
  void strict
  const errs: string[] = []
  const modules = modulesById(arch)
  const slices = arch.slices
  if (slices === null || slices === undefined) {
    const mbdExists = [...modules.values()].some(module => module.mode === 'mbd')
    if (mbdExists) return ['存在 mbd 模块但无 slices（追溯断链）']
    return errs
  }
  if (!Array.isArray(slices)) return ['slices 必须为数组']

  const seen = new Set<unknown>()
  for (const [index, rawSlice] of slices.entries()) {
    const label = `slices[${index}]`
    if (!isRecord(rawSlice)) {
      errs.push(`${label}: 切片项必须为对象`)
      continue
    }
    const s = rawSlice
    const sid = s.id ?? ''
    if (!sid) {
      errs.push(`${label}: 缺 id`)
    } else if (seen.has(sid)) {
      errs.push(`${label}: id 重复（唯一性违反）: ${String(sid)}`)
    } else if (typeof sid !== 'string' || !SLICE_ID_RE.test(sid)) {
      errs.push(`${label}: id 非法格式（期望 <MOD-xxx>:<functional-domain>）: ${JSON.stringify(sid)}`)
    }
    seen.add(sid)

    const mid = s.module_id
    if (!mid) {
      errs.push(`${label}: 缺 module_id`)
    } else if (!modules.has(mid)) {
      errs.push(`${label}: module_id 不存在于 modules: ${String(mid)}`)
    }

    const dsrc = s.derived_from
    if (!Array.isArray(dsrc) || dsrc.length === 0) {
      errs.push(`${label}: derived_from 必须为非空 list（追溯断链）`)
    }

    const tree = s.asset_tree
    if (!isRecord(tree)) {
      errs.push(`${label}: asset_tree 必须为 dict`)
      continue
    }
    for (const stage of REQUIRED_STAGES) {
      if (!(stage in tree)) errs.push(`${label}: asset_tree 缺 stage「${stage}」`)
    }
    for (const [stage, path] of Object.entries(tree)) {
      if (typeof path !== 'string' || path.length === 0) {
        errs.push(`${label}: asset_tree.${stage} 路径为空`)
        continue
      }
      if (repoRoot) {
        const [ok, norm] = repoPath(repoRoot, path)
        if (!ok) errs.push(`${label}: asset_tree.${stage} 非法路径: ${path}（${norm}）`)
      } else {
        if (/^[A-Za-z]:[\\/]/.test(path)) {
          errs.push(`${label}: asset_tree.${stage} 含绝对路径（禁止硬编码本机路径）: ${path}`)
        }
        if (path.includes('*')) {
          errs.push(`${label}: asset_tree.${stage} 含通配符 *（禁止通配符接口/推断目录）: ${path}`)
        }
      }
    }
  }

  if (repoRoot) {
    try {
      const res = validateArchAssets(arch, repoRoot, profile)
      errs.push(...res.errors)
    } catch (error) {
      if (error instanceof ArchError) {
        errs.push(`资产校验异常: ${error.message}`)
        return errs
      }
      throw error
    }
  }
  return errs
}

/** Model-facing description of the slices validator. */
export const description = 'Validate the .arch_modules.json slices data model using the unified path sandbox '
  + 'and a staged asset profile.'

/** Operation parameters mirroring the original `mbd_slices.py` CLI arguments. */
export const parameters = {
  arch: {
    type: 'string',
    description: '.arch_modules.json path (default project/tasks/coding-plan/.arch_modules.json).',
  },
  repoRoot: {
    type: 'string',
    description: 'Repository root for asset existence checks (default .).',
  },
  profile: {
    type: 'string',
    enum: Object.keys(PROFILES).sort(),
    description: 'Stage profile (default codegen-post).',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the slices validator CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  ensureUtf8Stdio()
  const archPath = resolve(ctx.cwd, args.arch ?? 'project/tasks/coding-plan/.arch_modules.json')
  const repoRoot = args.repoRoot ? resolve(ctx.cwd, args.repoRoot) : null
  const profile = args.profile ?? DEFAULT_PROFILE
  let errs: string[]
  let arch: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(archPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('.arch_modules.json 根节点必须为对象')
    arch = parsed
    errs = validateSlices(arch, repoRoot, undefined, true, profile)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: cliEmit(`[mbd_slices] ERROR: ${message}`).trimEnd() }
  }
  if (args.json) {
    const res: JsonRecord = {
      schema: 'yxspec.slices/v1',
      ok: errs.length === 0,
      errors: [...errs],
      repo_root: repoRoot,
    }
    try {
      const assets = validateArchAssets(arch, repoRoot ?? '.', profile)
      res.checked_stages = assets.checked_stages
      res.present = assets.present
      res.planned = assets.planned
      res.missing = assets.missing
    } catch (error) {
      if (error instanceof ArchError) {
        const existing = Array.isArray(res.errors) ? res.errors : []
        existing.push(error.message)
        res.errors = existing
        res.ok = false
      } else {
        throw error
      }
    }
    return { exitCode: errs.length > 0 ? 2 : 0, output: printJson(res), data: res }
  }
  if (errs.length > 0) {
    return {
      exitCode: 2,
      output: `[mbd_slices] BLOCK:\n${errs.map(e => `  - ${e}`).join('\n')}`,
      data: { errors: errs },
    }
  }
  return { exitCode: 0, output: '[mbd_slices] PASS', data: { ok: true, errors: [] } }
}
