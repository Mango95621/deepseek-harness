/**
 * dsh-git-panel host entry — the cordis plugin row the package's bundle patch inserts.
 *
 * The plugin protocol lives here and nothing else: the panel's service, its parsers, and its
 * command layer stay behind `./host/index.ts` and the `./src/*` export, so what the Loader reads
 * from the package entry is exactly the plugin it mounts.
 */
export { name, inject, Config, apply } from './host/index.ts'
