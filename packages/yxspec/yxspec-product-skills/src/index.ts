/**
 * YXSpec product skills: the PRD analysis, clarification, initialization,
 * review, change, and product migration script operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-product-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerYxspecProductSkillsTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-product-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the yxspec-product-skills tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerYxspecProductSkillsTools(ctx)
}
