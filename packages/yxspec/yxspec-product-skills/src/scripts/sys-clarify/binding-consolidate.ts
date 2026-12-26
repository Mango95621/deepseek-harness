/**
 * Validate the BASELINE-BINDING header: presence, `version`/`generated_at`, and section skeleton.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/binding-consolidate
 */

import { existsSync, readFileSync } from 'node:fs'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  displayPath,
  emit,
  resolvePath,
} from '../clarify/yxspec-common.ts'

/** Model-facing description of the binding header check. */
export const description = 'Verify the BASELINE-BINDING file header: version and generated_at '
  + 'presence plus the five-section skeleton inventory.'

/** Operation parameters mirroring the original `binding-consolidate.py` CLI flags. */
export const parameters = {
  binding: {
    type: 'string',
    required: true,
    description: 'BASELINE-BINDING Markdown path.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const SECTION_NAMES = ['hardware', 'protocols', 'sw_baseline', 'hw_topology', 'known_gaps'] as const

/**
 * Validate a BASELINE-BINDING file header and report section presence.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  const display = displayPath(args.binding)
  const abs = resolvePath(ctx.cwd, args.binding)
  if (!existsSync(abs)) {
    return emit({
      ok: false,
      error: `binding_missing: ${display}`,
      hint: '按策略正文提取五大类生成 Binding 后重跑本步',
    }, jsonOut, 2)
  }
  const text = readFileSync(abs, 'utf8')
  const hasVersion = /^version\s*:/m.test(text)
  const hasGenerated = /^generated_at\s*:/m.test(text)
  if (!(hasVersion && hasGenerated)) {
    const missing: string[] = []
    if (!hasVersion) missing.push('version')
    if (!hasGenerated) missing.push('generated_at')
    return emit({
      ok: false,
      stop: 'binding_header_incomplete',
      missing,
      hint: '补写头部缺失字段（version/generated_at 实时取值）后重跑本步',
    }, jsonOut, 3)
  }

  const sections: Record<string, string> = {}
  for (const name of SECTION_NAMES) {
    const present = new RegExp(`^${name}\\s*:`, 'm').test(text)
    sections[name] = present ? 'present' : 'absent'
  }
  return emit({
    ok: true,
    binding: display,
    version_present: true,
    generated_at_present: true,
    sections,
  }, jsonOut)
}
