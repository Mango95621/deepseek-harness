/**
 * Plan-from-arch variant of the SLX layout normalizer, using the legacy
 * verification rules while sharing the layout engine.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/plan-from-arch-slx-layout
 */

import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  applyCharts as applyChartsEngine,
  loadConfig as loadConfigEngine,
  parameters as sharedParameters,
  repack as repackEngine,
  runLayout,
} from './slx-layout.ts'
import type { Args as SharedArgs } from './slx-layout.ts'

/** Model-facing description of the plan-from-arch SLX layout normalizer. */
export const description = 'Apply Simulink canvas and Stateflow chart layout transforms using legacy '
  + 'verification rules, verify geometry, and repack the .slx archive.'

/** Operation parameters mirroring the original `plan_from_arch_slx_layout.py` CLI flags. */
export const parameters = sharedParameters

/** Validated arguments for {@link run}. */
export type Args = SharedArgs

/**
 * Load a project layout config Python module (legacy print format).
 * @param configPath - config path.
 * @param options - output sink.
 */
export function loadConfig(
  configPath: string,
  options: { sink?: (line: string) => void } = {},
): void {
  const baseOptions: { legacy: boolean; sink?: (line: string) => void } = { legacy: true }
  if (options.sink !== undefined) baseOptions.sink = options.sink
  loadConfigEngine(configPath, baseOptions)
}

/**
 * Apply configured chart rewrites.
 * @param workdir - extracted archive directory.
 * @param only - allowed XML path set or null.
 * @param sink - output sink.
 */
export function applyCharts(
  workdir: string,
  only: Set<string> | null = null,
  sink?: (line: string) => void,
): void {
  applyChartsEngine(workdir, only, sink)
}

/**
 * Repack a modified `.slx` archive preserving compression methods.
 * @param srcSlx - source archive path.
 * @param dstSlx - destination archive path.
 * @param workdir - extracted work directory.
 * @param modified - entry names that were rewritten.
 */
export function repack(
  srcSlx: string,
  dstSlx: string,
  workdir: string,
  modified: readonly string[],
): void {
  repackEngine(srcSlx, dstSlx, workdir, modified)
}

/**
 * Run the plan-from-arch SLX layout normalizer CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and status data.
 */
export async function run(args: SharedArgs, ctx: ScriptContext): Promise<ScriptResult> {
  return runLayout(args, ctx, true)
}
