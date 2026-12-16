/**
 * `dbGitPanel` namespace dictionaries.
 *
 * The dictionaries live side by side in `./locales/`; `zh.ts` is the key-set
 * source of truth and owns `GitKey`, the type every other dictionary is
 * declared against. This module is the surface the rest of the client imports:
 * the key type plus the two baseline dictionaries the platform registers.
 */
export { zh } from './locales/zh.ts'
export { en } from './locales/en.ts'
export type { GitKey } from './locales/zh.ts'
