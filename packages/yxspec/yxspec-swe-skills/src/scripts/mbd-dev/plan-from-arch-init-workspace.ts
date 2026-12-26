/**
 * Plan-from-arch workbench initializer: scoped skill copy (excluding assets by
 * default), optional full `.claude` copy, and package self-hosted fallback.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/plan-from-arch-init-workspace
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { runInitWorkspace } from './init-workspace.ts'

/** Model-facing description of the plan-from-arch workbench initializer. */
export const description = 'Initialize a single-model layout optimization workbench with a scoped skill copy '
  + '(excluding assets by default), optional full .claude copy, and package self-hosted fallback.'

/** Operation parameters mirroring the original `plan_from_arch_init_workspace.py` CLI flags. */
export const parameters = {
  model: {
    type: 'string',
    required: true,
    description: 'Model name (= workbench directory name).',
  },
  srcDir: {
    type: 'string',
    description: 'Directory containing the source .slx (default .).',
  },
  base: {
    type: 'string',
    description: 'Workbench root (default <src-dir>/<model>_layout_optimizer).',
  },
  skillSrc: {
    type: 'string',
    description: 'Skill host .claude directory (default <src-dir>/.claude).',
  },
  junction: {
    type: 'boolean',
    description: 'Junction-share .claude (only for trials without MATLAB steps).',
  },
  fullClaude: {
    type: 'boolean',
    description: 'Escape hatch: copy the entire host .claude directory.',
  },
  withAssets: {
    type: 'boolean',
    description: 'Also copy the skill assets directory (default excluded).',
  },
  dryRun: {
    type: 'boolean',
    description: 'Print planned actions without executing them.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the plan-from-arch workbench initializer CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and status data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runInitWorkspace(args, ctx, true)
}
