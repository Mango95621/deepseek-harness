/**
 * YXSpec common skills: the defect-report, review, bootstrap, and
 * submodule-commit script operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-common-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerCommonTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-common-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the common-skill tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerCommonTools(ctx)
}
