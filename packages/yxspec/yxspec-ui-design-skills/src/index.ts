/**
 * YXSpec UI design skills: the LVGL design replica, UI LVGL, visual workbench,
 * and UI asset family script operations exposed as host tools.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerYxspecUiDesignSkillsTools } from './tools.ts'

/** Stable Loader identity. */
export const name = 'yxspec-ui-design-skills'

/** Services this plugin consumes. */
export const inject = ['tools', 'workingDirectory', 'workspaceRegistry']

/**
 * Register the UI design skill tools.
 * @param ctx - the registrant context.
 */
export function apply(ctx: Context): void {
  registerYxspecUiDesignSkillsTools(ctx)
}
