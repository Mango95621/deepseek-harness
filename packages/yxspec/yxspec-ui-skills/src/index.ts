/**
 * YXSpec UI toolchain skills: the MasterGo-to-LVGL and UI autotune script
 * operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-ui-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerUiSkillsTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-ui-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the UI-toolchain skill tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerUiSkillsTools(ctx)
}
