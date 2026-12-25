/**
 * YXSpec coding skills: the fix-loop, release, static-verify, and UT pipeline
 * script operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-coding-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerCodingTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-coding-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the coding-skill tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerCodingTools(ctx)
}
