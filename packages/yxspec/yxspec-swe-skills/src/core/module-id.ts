/**
 * Module-ID format convention (`MOD-NNN`) shared by the YXSpec SWE scripts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/module-id
 */

/** Full-match pattern for a module ID (`MOD-NNN`), anchored at both ends. */
export const MODULE_ID_RE = /^MOD-\d{3}$/

/** Unanchored pattern for extracting module-ID labels from prose text. */
export const MODULE_ID_SEARCH_RE = /MOD-\d{3}/

/**
 * Whether a value has the module-ID form (`MOD-NNN`).
 * @param value - value to inspect.
 * @returns true only for a string matching {@link MODULE_ID_RE}.
 */
export function isModuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && MODULE_ID_RE.test(value)
}
