/**
 * SWE.2 gate check: fail while any blocking clarification question stays open.
 * Converted from `arch_clq_gate.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/arch-clq-gate
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** CLQ statuses considered closed. */
const CLOSED = new Set(['answered', 'closed', 'resolved', 'dismissed'])

/** Default CLQ index path. */
const DEFAULT = 'project/inputs/clarify/clq_index.json'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Model-facing description of the CLQ blocking gate. */
export const description = 'Scan clq_index.json and block (exit 1) while any blocking CLQ remains open; '
  + 'exit 2 when the index is missing or malformed.'

/** Operation parameters mirroring the original `arch_clq_gate.py` CLI flags. */
export const parameters = {
  clqIndex: {
    type: 'string',
    description: 'Path to clq_index.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the CLQ blocking scan.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const requested = args.clqIndex || DEFAULT
  const path = resolve(ctx.cwd, requested)
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { exitCode: 2, output: `✗ clq_index.json 缺失：${requested}` }
  }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `✗ clq_index.json 解析失败：${message}` }
  }
  const record = isRecord(data) ? data : {}
  const items = Array.isArray(record.items) ? record.items : []
  const blockingOpen = items.filter((item): item is JsonRecord =>
    isRecord(item) && item.severity === 'blocking' && !CLOSED.has(String(item.status)))
  if (blockingOpen.length > 0) {
    const lines = ['✗ 以下 CLQ 为 blocking 且未关闭：']
    for (const item of blockingOpen) {
      const desc = String(item.description ?? '').slice(0, 80)
      lines.push(`  - ${String(item.clq_id ?? 'None')}: ${desc} [status=${String(item.status ?? 'None')}]`)
    }
    return { exitCode: 1, output: lines.join('\n'), data: { blocking: blockingOpen } }
  }
  return { exitCode: 0, output: '✓ 无未关闭的 blocking CLQ' }
}
