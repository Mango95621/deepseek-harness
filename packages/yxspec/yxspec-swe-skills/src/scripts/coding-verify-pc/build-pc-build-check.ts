/**
 * PC build-phase entry gate: verify the active coding batch and pc-plan artifacts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/build-pc-build-check
 */

import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

/** Check the build gate for the requested stage.
 * @param root - parameter.
 * @param gate - parameter.
 * @returns Record<string, unknown>.
 */
export function checkGate(root: string, gate: string): Record<string, unknown> {
  const result: Record<string, unknown> = { ok: true, stats: {}, issues: [] }
  const stats = result.stats as Record<string, unknown>
  const issues = result.issues as string[]
  const batch = currentBatch(root)
  if (!batch) {
    result.ok = false
    issues.push('无编码批次目录（先执行 /yxspec:swe-coding-do 生成 coding-YYYYMMDD-NNN/）')
    return result
  }
  const bdir = join('project', 'tasks', `coding-${batch}`)
  const pcdir = join(bdir, 'verify-pc')
  result.batch_dir = bdir
  result.pc_dir = pcdir
  stats.batch = batch

  let target: string
  let hint: string
  if (gate === 'run') {
    target = join(pcdir, 'g1_keywords.txt')
    hint = '先完成 pc-plan 步生成 G1 启动组关键词'
  } else if (gate === 'report') {
    target = join(pcdir, '.spawn', 'run_state.json')
    hint = '先完成 pc-run-verify / fix-loop 步产出 run_state.json'
  } else {
    result.ok = false
    issues.push(`未知 gate: ${gate}`)
    return result
  }
  if (!isFile(resolve(root, target))) {
    result.ok = false
    issues.push(`前置产物缺失：无 ${target}（${hint}）`)
    return result
  }
  stats.gate = gate
  stats.target = target
  return result
}

/** Model-facing description of the PC build gate. */
export const description = 'Check the verify-pc build entry gate (active batch + g1_keywords.txt '
  + 'for run or run_state.json for report); prints JSON and exits 2 on BLOCK.'

/** Operation parameters mirroring the original `build-pc-build-check.py` CLI flags. */
export const parameters = {
  gate: {
    type: 'string',
    enum: ['run', 'report'],
    required: true,
    description: 'Entry stage to check.',
  },
  root: {
    type: 'string',
    description: 'Workspace root used to scan batches; defaults to the workspace root.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the PC build gate through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and JSON output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const result = checkGate(root, args.gate)
  return {
    exitCode: result.ok === true ? 0 : 2,
    output: JSON.stringify(result, null, 2),
    data: result,
  }
}
