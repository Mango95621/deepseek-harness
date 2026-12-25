/**
 * YXSpec skill runtime: the shared step ledger, snapshot, fault-capture, and
 * step-dispensing operations of the YXSpec skill tree, exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerSkillRuntimeTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-skill-runtime'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the shared skill-runtime tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerSkillRuntimeTools(ctx)
}
