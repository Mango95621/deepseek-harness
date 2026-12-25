/**
 * Project-side module-map override loading for the defect-report context cell.
 *
 * The override file (`project/config/defect-module-map.json`) has the same
 * schema as the bundled fallback table; every key is optional:
 *
 *     {
 *       "arch_modules":     {"MOD-004": {"module_name": "...", "parent_req_ids": ["SYS-..."]}},
 *       "path_to_module":   [["features/tl_mqtt", "MOD-004"]],
 *       "keyword_to_module": [["MQTT", "MOD-004"]]
 *     }
 *
 * Override entries are prepended (longer paths / more specific keywords first),
 * `arch_modules` is merged key by key, and a missing or unreadable file degrades
 * to an empty override without failing.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/module-map-io
 */

import { readFileSync, statSync } from 'node:fs'

/** One `[fragment, moduleId]` override pair. */
export type ModuleMapPair = readonly [unknown, unknown]

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are treated as absent files.
    return false
  }
}

/**
 * Read the project-side module-map override table.
 * @param path - override JSON path, or null/undefined when no override is configured.
 * @returns the parsed override object, or an empty object when the file is missing, unreadable, or not an object.
 */
export function loadOverride(path: string | null | undefined): Record<string, unknown> {
  if (!path) return {}
  if (!isFile(path)) return {}
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Unparseable or unreadable overrides degrade to no override.
    return {}
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {}
  return data as Record<string, unknown>
}

/** Normalize override list entries to two-element pairs. */
function overridePairs(value: unknown): ModuleMapPair[] {
  if (!Array.isArray(value)) return []
  const pairs: ModuleMapPair[] = []
  for (const item of value) {
    if (Array.isArray(item) && item.length === 2) pairs.push([item[0], item[1]])
  }
  return pairs
}

/**
 * Merge the project override table into the built-in fallback tables.
 * @param override - parsed override object from {@link loadOverride}.
 * @param pathToModule - built-in path-fragment to module-id pairs.
 * @param keywordToModule - built-in keyword to module-id pairs.
 * @param archModules - built-in architecture module metadata.
 * @returns `[mergedPathToModule, mergedKeywordToModule, mergedArchModules]` with override entries prepended.
 */
export function mergedMaps(
  override: Record<string, unknown>,
  pathToModule: readonly ModuleMapPair[],
  keywordToModule: readonly ModuleMapPair[],
  archModules: Record<string, unknown>,
): [ModuleMapPair[], ModuleMapPair[], Record<string, unknown>] {
  const ovPaths = overridePairs(override.path_to_module)
  const ovKeywords = overridePairs(override.keyword_to_module)
  const rawArch = override.arch_modules
  const mergedArch: Record<string, unknown> = typeof rawArch === 'object' && rawArch !== null && !Array.isArray(rawArch)
    ? { ...archModules, ...(rawArch as Record<string, unknown>) }
    : { ...archModules }
  return [ovPaths.concat(pathToModule), ovKeywords.concat(keywordToModule), mergedArch]
}
