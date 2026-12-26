/**
 * IF-INDEX derived_from traceability gate.
 * Converted from `if_index_check.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/if-index-check
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the IF-INDEX derived_from check. */
export const description = 'Check the IF-INDEX action table so every row has a non-empty derived_from '
  + 'containing SWR-, a → separator, and a contract id before the arrow.'

/** Operation parameters mirroring the original `if_index_check.py` CLI flags. */
export const parameters = {
  ifIndex: {
    type: 'string',
    required: true,
    description: 'Path to sw-if-{spec}-index.md.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the traceability gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and diagnostic line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const path = resolve(ctx.cwd, args.ifIndex)
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { exitCode: 2, output: `FAIL:missing ${args.ifIndex}` }
  }
  const text = readFileSync(path, 'utf8')
  if (!text.includes('接口动作表')) {
    return { exitCode: 1, output: 'missing_section_api_action_table' }
  }
  const rows: { action: string; derived: string }[] = []
  const rowRe = /^\|\s*\S+\s*\|\s*MOD-\d+\s*\|\s*(retain|evolve|new)\s*\|\s*([^|]+?)\s*\|/gm
  for (const match of text.matchAll(rowRe)) {
    rows.push({ action: match[1] ?? '', derived: match[2] ?? '' })
  }
  if (rows.length === 0) {
    return { exitCode: 1, output: 'no_api_action_table_rows' }
  }
  const bad: string[] = []
  for (const row of rows) {
    const derived = row.derived.trim()
    if (row.action === 'retain') {
      if (derived.includes('基线') || derived.includes('SW-IF')
        || derived.toLowerCase().includes('baseline')
        || derived.includes('.h') || derived.includes('.cpp') || derived.includes('source/')) {
        continue
      }
    }
    if (!derived.includes('SWR-')) bad.push(`derived_from_missing_swr:${derived.slice(0, 40)}`)
    else if (!derived.includes('→')) bad.push(`derived_from_format_invalid:${derived.slice(0, 40)}`)
    else if (!derived.split('→')[0]?.trim()) bad.push(`derived_from_missing_contract_id:${derived.slice(0, 40)}`)
  }
  if (bad.length > 0) {
    return {
      exitCode: 1,
      output: `⚠ if-index-done-check 追溯断裂：${bad.slice(0, 10).join('; ')}`,
      data: { bad },
    }
  }
  return { exitCode: 0, output: '✓ if-index-done-check pass' }
}
