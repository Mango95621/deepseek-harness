/**
 * Single source for the functional-domain to UIUE screen-directory mapping.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/uiue-screen-map
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  asArray,
  fnmatchCase,
  isRecord,
  normalizePath,
  pyStrValue,
} from './partial-io.ts'

/** Historic framework-bundled mapping file next to this module. */
export const FRAMEWORK_JSON = join(dirname(fileURLToPath(import.meta.url)), 'uiue_screen_map.json')

/** Workspace-relative project override mapping file. */
export const PROJECT_JSON = 'project/config/uiue-screen-map.json'

/** Default audio-index injection mapping. */
export const DEFAULT_AUDIO_DOMAINS: Record<string, string[]> = {
  音频策略: ['audio-index.md'],
}

/**
 * Effective mapping file path (project override wins over framework default).
 * @param cwd - workspace root used for relative path resolution.
 * @returns selected mapping path.
 */
export function resolveMapPath(cwd = '.'): string {
  return existsSync(resolve(cwd, PROJECT_JSON)) ? normalizePath(PROJECT_JSON) : FRAMEWORK_JSON
}

/**
 * Read the mapping and return domains plus the effective file path.
 * @param cwd - workspace root used for relative path resolution.
 * @returns domain-to-screen-directory mapping and source path.
 */
export function loadDomains(cwd = '.'): [Record<string, string[]>, string] {
  const path = resolveMapPath(cwd)
  let data: unknown
  try {
    data = JSON.parse(readFileSync(resolve(cwd, path), 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${path} 不可读或非法 JSON：${message}`)
  }
  const domains = isRecord(data) ? data.domains : undefined
  if (!isRecord(domains) || Object.keys(domains).length === 0) {
    throw new Error(`${path} 的 domains 为空或非对象`)
  }
  const out: Record<string, string[]> = {}
  for (const [key, values] of Object.entries(domains)) {
    out[pyStrValue(key)] = asArray(values).map(item => pyStrValue(item))
  }
  return [out, path]
}

/**
 * Whether a mapping entry matches a screen key `<dir>/<screen>`.
 * @param entry - directory glob or `<dir glob>/<screen glob>`.
 * @param frameKey - screen key.
 * @returns true when the entry matches.
 */
export function entryHits(entry: string, frameKey: string): boolean {
  const slash = frameKey.indexOf('/')
  const directory = slash >= 0 ? frameKey.slice(0, slash) : frameKey
  const file = slash >= 0 ? frameKey.slice(slash + 1) : ''
  if (!entry.includes('/')) return fnmatchCase(directory, entry)
  const entrySlash = entry.indexOf('/')
  const entryDir = entry.slice(0, entrySlash)
  const entryFile = entry.slice(entrySlash + 1)
  return fnmatchCase(directory, entryDir) && fnmatchCase(file, entryFile)
}

/**
 * All functional domains matching one screen key, in mapping-file order.
 * @param screenMap - domain to entries mapping.
 * @param frameKey - screen key.
 * @returns matching domain names.
 */
export function frameDomains(
  screenMap: Record<string, string[]>,
  frameKey: string,
): string[] {
  return Object.entries(screenMap)
    .filter(([, entries]) => entries.some(entry => entryHits(entry, frameKey)))
    .map(([domain]) => domain)
}

/**
 * Read the audio-index injection mapping, falling back to defaults.
 * @param cwd - workspace root used for relative path resolution.
 * @returns domain to audio index filenames mapping.
 */
export function loadAudioDomains(cwd = '.'): Record<string, string[]> {
  const path = resolveMapPath(cwd)
  let data: unknown
  try {
    data = JSON.parse(readFileSync(resolve(cwd, path), 'utf8'))
  } catch (_error) {
    // Unreadable or invalid mappings fall back to the framework default.
    return { ...DEFAULT_AUDIO_DOMAINS }
  }
  const ad = isRecord(data) ? data.audio_domains : undefined
  if (!isRecord(ad) || Object.keys(ad).length === 0) {
    return { ...DEFAULT_AUDIO_DOMAINS }
  }
  const out: Record<string, string[]> = {}
  for (const [key, values] of Object.entries(ad)) {
    out[pyStrValue(key)] = asArray(values).map(item => pyStrValue(item))
  }
  return out
}
