/**
 * YXSpec SWE skills: the analysis, architecture, coding, and verification
 * script operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-swe-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerSweSkillsTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-swe-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the SWE-skill tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerSweSkillsTools(ctx)
}
