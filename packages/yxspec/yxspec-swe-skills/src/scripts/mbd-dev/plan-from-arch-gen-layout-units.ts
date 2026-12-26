/**
 * Plan-from-arch variant of the workbench tools/ skeleton generator; identical
 * to gen-layout-units except MATLAB cell separators render as `%%`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/plan-from-arch-gen-layout-units
 */

import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  parameters as sharedParameters,
  runLayoutUnits,
} from './gen-layout-units.ts'
import type { Args as SharedArgs } from './gen-layout-units.ts'

/** Model-facing description of the plan-from-arch layout skeleton generator. */
export const description = 'Generate the model workbench tools/ skeleton files and Stateflow chart geometry '
  + 'skeletons from a .slx model (plan-from-arch escaping variant).'

/** Operation parameters mirroring the original `plan_from_arch_gen_layout_units.py` CLI flags. */
export const parameters = sharedParameters

/** Validated arguments for {@link run}. */
export type Args = SharedArgs

/**
 * Run the plan-from-arch layout skeleton generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and status data.
 */
export async function run(args: SharedArgs, ctx: ScriptContext): Promise<ScriptResult> {
  return runLayoutUnits(args, ctx, true)
}
