/**
 * Parse-summary generation CLI for the scan-manifest skill variant: renders
 * `parse-summary.md` without the audio resource row.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init-scan-manifest/summary-gen
 */

import type { InferArgs } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { parameters, runSummaryGen } from '../init/summary-gen.ts'

/** Model-facing description of the parse-summary generator. */
export const description = 'Generate parse-summary.md from the raw manifest, ambiguity index, '
  + 'and bucket plan for the scan-manifest variant (no audio resource row).'

/** Operation parameters mirroring the original `summary-gen.py` CLI flags. */
export { parameters } from '../init/summary-gen.ts'

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the parse-summary generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runSummaryGen({ ...args, json: args.json === true }, ctx, { includeAudioKind: false })
}
