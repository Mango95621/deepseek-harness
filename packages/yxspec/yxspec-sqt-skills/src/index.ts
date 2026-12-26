/**
 * YXSpec SQT skills: the test automation, case design, traceability, strategy,
 * scaffolding, defect feedback, and PC verification script operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerYxspecSqtSkillsTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-sqt-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the yxspec-sqt-skills tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerYxspecSqtSkillsTools(ctx)
}
