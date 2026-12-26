/**
 * Pre-build MBD readiness gate: checks generated model artifacts, RTE header
 * contract consistency, and staged architecture assets (fail-closed).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/check-mbd-ready
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  cliEmit,
  ensureUtf8Stdio,
  isFile,
  isRecord,
  printJson,
  pyRepr,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import {
  checkMbdGenerated,
  checkRteContract,
  mbdModulesFromArch,
} from './mbd-contract.ts'
import { validateArchAssets } from './mbd-arch.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the MBD readiness gate. */
export const description = 'Check that MBD modules have generated code, a consistent ASW_RTE.h contract, '
  + 'and build-ready architecture assets before a build (fail-closed).'

/** Operation parameters mirroring the original `check_mbd_ready.py` CLI flags. */
export const parameters = {
  archModules: {
    type: 'string',
    required: true,
    description: '.arch_modules.json path.',
  },
  genRoot: {
    type: 'string',
    description: 'MBD generated code root (default project/source/app_src/mbd_gen).',
  },
  rteContract: {
    type: 'string',
    description: 'rte_contract.json path (default project/tasks/mbd-dev/.spawn/rte_contract.json).',
  },
  rteFile: {
    type: 'string',
    description: 'ASW_RTE.h path (default project/source/app_src/rte/ASW_RTE.h).',
  },
  repoRoot: {
    type: 'string',
    description: 'Repository root for asset existence resolution (default .).',
  },
  json: {
    type: 'boolean',
    description: 'Emit ASCII-escaped JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the MBD readiness gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and readiness result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  ensureUtf8Stdio()
  const archPath = resolve(ctx.cwd, args.archModules)
  const genRoot = resolve(ctx.cwd, args.genRoot ?? 'project/source/app_src/mbd_gen')
  const rteContractRaw = args.rteContract ?? 'project/tasks/mbd-dev/.spawn/rte_contract.json'
  const rteContractPath = resolve(ctx.cwd, rteContractRaw)
  const rteFileRaw = args.rteFile ?? 'project/source/app_src/rte/ASW_RTE.h'
  const rteFilePath = resolve(ctx.cwd, rteFileRaw)
  const repoRoot = resolve(ctx.cwd, args.repoRoot ?? '.')

  let mbd: JsonRecord[]
  try {
    mbd = mbdModulesFromArch(archPath)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const result = {
      ok: false,
      mbd_modules: [] as unknown[],
      generated_ok: false,
      rte_ok: false,
      missing: [{ module_id: '?', item: `arch_modules 加载失败: ${message}` }],
    }
    if (args.json) return { exitCode: 2, output: printJson(result), data: result }
    return {
      exitCode: 2,
      output: `[check_mbd_ready] BLOCK arch_modules 加载失败: ${message}`,
      data: result,
    }
  }

  const mbdIds = mbd.map(module => module.module_id)

  if (mbd.length === 0) {
    const result = {
      ok: true,
      mbd_modules: [] as unknown[],
      generated_ok: true,
      rte_ok: true,
      missing: [] as unknown[],
      note: '无 MBD 模块（纯 C 轨），no-op',
    }
    if (args.json) return { exitCode: 0, output: printJson(result), data: result }
    return {
      exitCode: 0,
      output: '[check_mbd_ready] 无 MBD 模块，跳过（纯 C 轨）',
      data: result,
    }
  }

  const [genOk, genMissing] = checkMbdGenerated(archPath, genRoot)
  let rteOk: boolean
  let rteMissing: JsonRecord[]
  if (isFile(rteContractPath)) {
    [rteOk, rteMissing] = checkRteContract(rteContractPath, rteFilePath)
  } else {
    rteOk = false
    rteMissing = [{ module_id: '?', item: `rte_contract.json 缺失：${rteContractRaw}` }]
  }

  let sliceOk = true
  let sliceErrs: string[] = []
  let arch: JsonRecord | null = null
  try {
    const parsed: unknown = JSON.parse(readFileSync(archPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('.arch_modules.json 根节点必须为对象')
    arch = parsed
    const res = validateArchAssets(arch, repoRoot, 'build-ready')
    sliceErrs = res.errors
    sliceOk = sliceErrs.length === 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    sliceOk = false
    sliceErrs = [`slices 校验异常: ${message}`]
  }

  const missing: JsonRecord[] = [...genMissing]
  for (const item of rteMissing) missing.push(item)
  if (!sliceOk) {
    for (const item of sliceErrs) missing.push({ module_id: '?', item })
  }
  const ok = genOk && rteOk && sliceOk

  let assets: {
    checked_stages: unknown[]
    present: unknown[]
    planned: unknown[]
    missing: unknown[]
    errors: unknown[]
  } = { checked_stages: [], present: [], planned: [], missing: [], errors: [] }
  try {
    if (arch === null) {
      const parsed: unknown = JSON.parse(readFileSync(archPath, 'utf8'))
      if (isRecord(parsed)) arch = parsed
    }
    if (arch !== null) {
      const full = validateArchAssets(arch, repoRoot, 'build-ready')
      assets = {
        checked_stages: full.checked_stages,
        present: full.present,
        planned: full.planned,
        missing: full.missing,
        errors: full.errors,
      }
    }
  } catch (_error) {
    assets = { checked_stages: [], present: [], planned: [], missing: [], errors: [] }
  }

  const result = {
    schema: 'yxspec.check-mbd-ready/v1',
    ok,
    rc: ok ? 0 : 2,
    repo_root: repoRoot,
    mbd_modules: mbdIds,
    generated_ok: genOk,
    rte_ok: rteOk,
    slices_ok: sliceOk,
    checked_stages: assets.checked_stages,
    present: assets.present,
    planned: assets.planned,
    missing_assets: assets.missing,
    missing,
    errors: sliceErrs,
  }
  if (args.json) return { exitCode: ok ? 0 : 2, output: printJson(result), data: result }
  if (ok) {
    return {
      exitCode: 0,
      output: `[check_mbd_ready] MBD 模块 ${pyRepr(mbdIds)} 就绪（generated + RTE.h 一致）`,
      data: result,
    }
  }
  return {
    exitCode: 2,
    output: cliEmit(`[check_mbd_ready] BLOCK MBD 模块未就绪：${pyRepr(missing)}`).trimEnd(),
    data: result,
  }
}
