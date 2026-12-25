/**
 * UIUE parse tools: the deterministic MasterGo parse and UI/UE artifact
 * operations of the UIUE parse skill, exposed as host tools over the same
 * workspace files the original scripts read and wrote.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerUiueTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-uiue-parse'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the UIUE parse tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerUiueTools(ctx)
}
