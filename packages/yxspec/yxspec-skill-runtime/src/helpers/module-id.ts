/**
 * Module-id format convention (MOD-NNN) shared by converted skill scripts.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/helpers/module-id
 */

/** Anchored module-id pattern. */
export const MODULE_ID_RE = /^MOD-\d{3}$/
/** Unanchored module-id search pattern. */
export const MODULE_ID_SEARCH_RE = /MOD-\d{3}/

/**
 * Whether a value has the MOD-NNN form.
 * @param value - value to test.
 * @returns true when the value is a module id string.
 */
export function isModuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && MODULE_ID_RE.test(value)
}
