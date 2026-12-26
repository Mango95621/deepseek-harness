/**
 * Freeze-step gate: locate the current coding batch and verify that plan index
 * and contract registry inputs exist before freezing interfaces.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/freeze-interface-freeze
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Recursive glob matcher supporting `**`, `*`, and `?`. */
function globExists(pattern: string, cwd: string): boolean {
  const normalized = pattern.replaceAll('\\', '/')
  const segments = normalized.split('/').filter(part => part !== '' && part !== '.')
  const walk = (dir: string, index: number): boolean => {
    const segment = segments[index]
    if (segment === undefined) return existsSync(dir)
    if (segment === '**') {
      if (walk(dir, index + 1)) return true
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch (_error) {
        return false
      }
      for (const entry of entries) {
        if (entry.isDirectory() && walk(join(dir, entry.name), index)) return true
      }
      return false
    }
    if (segment.includes('*') || segment.includes('?')) {
      const matcher = new RegExp('^' + segment
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replaceAll('*', '[^/]*')
        .replaceAll('?', '[^/]') + '$')
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch (_error) {
        return false
      }
      return entries.some(entry => matcher.test(entry.name) && walk(join(dir, entry.name), index + 1))
    }
    return walk(join(dir, segment), index + 1)
  }
  return walk(cwd, 0)
}

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

/** Model-facing description of the freeze gate. */
export const description = 'Locate the active coding batch and check for coding-plan-index.md and the '
  + 'contract registry; prints JSON and exits 2 when inputs are missing.'

/** Operation parameters mirroring the original `freeze-interface-freeze.py` CLI flags. */
export const parameters = {
  codingBatch: {
    type: 'string',
    required: true,
    description: 'Path to the coding_batch.py copy (accepted for CLI compatibility; batch is resolved natively).',
  },
  tasksRoot: {
    type: 'string',
    required: true,
    description: 'Tasks root (for example project/tasks).',
  },
  registryGlob: {
    type: 'string',
    required: true,
    description: 'Glob pattern for the contract registry artifact.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the freeze gate through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and JSON output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const result: {
    ok: boolean
    batch: string
    bdir: string
    do_dir: string
    spawn_dir: string
    reenter: boolean
    issues: string[]
  } = {
    ok: false,
    batch: '',
    bdir: '',
    do_dir: '',
    spawn_dir: '',
    reenter: false,
    issues: [],
  }

  let batch = ''
  try {
    batch = currentBatch(ctx.cwd)
  } catch (error) {
    result.issues.push(`coding_batch current-batch 失败: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!batch) {
    result.issues.push('无活动批次（coding_batch current-batch 为空）——先执行 /yxspec:swe-coding-plan 生成编码计划')
    return {
      exitCode: 2,
      output: `${JSON.stringify(result, null, 2)}\n[gate] BLOCK：${result.issues.join('；')}`,
      data: result,
    }
  }

  const bdir = `${args.tasksRoot.replace(/\/+$/, '')}/coding-${batch}`
  const doDir = `${bdir}/do`
  const spawnDir = `${doDir}/.spawn`
  result.batch = batch
  result.bdir = bdir
  result.do_dir = doDir
  result.spawn_dir = spawnDir

  const index = `${bdir}/coding-plan-index.md`
  if (!isFile(resolve(ctx.cwd, index))) {
    result.issues.push(`前置产物缺失：无 ${index}（先执行 /yxspec:swe-coding-plan 生成编码计划总索引）`)
  }
  if (!globExists(args.registryGlob, ctx.cwd)) {
    result.issues.push(`前置产物缺失：无 ${args.registryGlob}（先执行 /yxspec:swe-arch-if 生成契约注册表）`)
  }
  if (result.issues.length > 0) {
    return {
      exitCode: 2,
      output: `${JSON.stringify(result, null, 2)}\n[gate] BLOCK：${result.issues.join('；')}`,
      data: result,
    }
  }

  result.reenter = isFile(resolve(ctx.cwd, `${spawnDir}/freeze_result.json`))
  result.ok = true
  return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
}
