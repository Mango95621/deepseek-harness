/**
 * PC report-restore entry gate: verify the active coding batch and run_state.json.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/restore-close-out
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

/** Check the report-restore gate.
 * @param root - parameter.
 * @returns Record<string, unknown>.
 */
export function checkGate(root: string): Record<string, unknown> {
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
  stats.gate = 'report'

  const target = join(pcdir, '.spawn', 'run_state.json')
  if (!isFile(resolve(root, target))) {
    result.ok = false
    issues.push(`前置产物缺失：无 ${target}（先完成 pc-run-verify / fix-loop 步产出 run_state.json）`)
    return result
  }
  stats.target = target
  return result
}

/** Model-facing description of the report-restore gate. */
export const description = 'Check the verify-pc report-restore entry gate (active batch + '
  + 'verify-pc/.spawn/run_state.json); prints JSON and exits 2 on BLOCK.'

/** Operation parameters mirroring the original `restore-close-out.py` CLI flags. */
export const parameters = {
  gate: {
    type: 'string',
    enum: ['report'],
    description: 'Entry stage (fixed report).',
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
 * Run the report-restore gate through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and JSON output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const result = checkGate(root)
  return {
    exitCode: result.ok === true ? 0 : 2,
    output: JSON.stringify(result, null, 2),
    data: result,
  }
}
