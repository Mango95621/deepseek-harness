/**
 * SYS.2 cr-close pending stub detection: read `cr-{id}/cr-{id}-impact.md` statuses,
 * list pending and done stubs, and write cr-close-status.json.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-analysis/impact-stub-refill
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { runStubProbe } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the SYS.2 pending-stub probe. */
export const description = 'Probe pending SYS.2 change-request impact stubs, report pending and done '
  + 'counts, and write cr-close-status.json.'

/** Operation parameters mirroring the original `impact-stub-refill.py` CLI flags. */
export const parameters = {
  specsDir: {
    type: 'string',
    required: true,
    description: 'SYS specs output directory (cr-*/cr-*-impact.md).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'cr-close status JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Detect pending impact stubs and write the status artifact.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON summary, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return runStubProbe(args.specsDir, args.out, ctx.cwd, false)
}
