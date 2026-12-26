/**
 * Single source for the UIUE display-layer manifest
 * (`project/config/uiue-display.json`, schema `uiue-display/v1`).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/uiue-display
 */

import { statSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  joinDisplay,
  normalizePath,
  pyRepr,
  pyStrValue,
  pyTruthy,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'

/** Expected manifest schema identifier. */
export const SCHEMA = 'uiue-display/v1'

/** Workspace-relative manifest location. */
export const REL_PATH = 'project/config/uiue-display.json'

/** Path fields copied into the encoding-contract summary. */
const API_FIELDS = ['api_header', 'ui_header', 'binding_table', 'runtime_geometry'] as const

/** Raised when the manifest file does not exist. */
export class DisplayManifestMissing extends Error {
  /**
   * Create a missing-manifest error.
   * @param message - diagnostic message.
   */
  constructor(message: string) {
    super(message)
    this.name = 'DisplayManifestMissing'
  }
}

/** Raised when the manifest exists but is unusable. */
export class DisplayManifestInvalid extends Error {
  /**
   * Create an invalid-manifest error.
   * @param message - diagnostic message.
   */
  constructor(message: string) {
    super(message)
    this.name = 'DisplayManifestInvalid'
  }
}

/**
 * Display path of the manifest for a workspace root.
 * @param root - workspace root as shown to the caller.
 * @returns manifest path with POSIX separators.
 */
export function manifestPath(root = '.'): string {
  return normalizePath(joinDisplay(root, REL_PATH))
}

function manifestAbsPath(root: string, cwd: string): string {
  return resolve(cwd, root, REL_PATH)
}

/**
 * Whether the manifest file exists.
 * @param root - workspace root.
 * @param cwd - workspace root used for relative path resolution.
 * @returns true when the manifest is present.
 */
export function isPresent(root = '.', cwd = '.'): boolean {
  try {
    return statSync(manifestAbsPath(root, cwd)).isFile()
  } catch (_error) {
    // Missing manifests read as absent.
    return false
  }
}

/**
 * Read and validate the manifest, returning the raw record plus `_path`.
 * @param root - workspace root.
 * @param cwd - workspace root used for relative path resolution.
 * @returns parsed manifest record.
 */
export function load(root = '.', cwd = '.'): JsonRecord {
  const abs = manifestAbsPath(root, cwd)
  let exists = false
  try {
    exists = statSync(abs).isFile()
  } catch (_error) {
    // Missing manifests surface as DisplayManifestMissing.
  }
  if (!exists) throw new DisplayManifestMissing(`${REL_PATH} 不存在`)
  let data: unknown
  try {
    data = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new DisplayManifestInvalid(`${REL_PATH} 不可读或非法 JSON：${message}`)
  }
  if (!isRecord(data)) throw new DisplayManifestInvalid(`${REL_PATH} 顶层不是对象`)
  if (data._schema !== SCHEMA) {
    throw new DisplayManifestInvalid(
      `${REL_PATH} _schema=${pyRepr(data._schema ?? null)}，期望 ${pyRepr(SCHEMA)}`,
    )
  }
  for (const seg of ['specs', 'display_layer', 'target', 'screen_map', 'screens']) {
    const value = data[seg]
    if (!isRecord(value) || Object.keys(value).length === 0) {
      throw new DisplayManifestInvalid(`${REL_PATH} 段 ${pyRepr(seg)} 缺失或为空`)
    }
  }
  data._path = manifestPath(root)
  return data
}

/**
 * UIUE specification document paths (ignoring `_note` keys).
 * @param m - loaded manifest.
 * @returns document key to path mapping.
 */
export function specDocs(m: JsonRecord): Record<string, string> {
  const specs = asRecord(m.specs)
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(specs)) {
    if (!key.startsWith('_') && typeof value === 'string') out[key] = value
  }
  return out
}

function stringListMap(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(asRecord(raw))) {
    if (key.startsWith('_')) continue
    out[key] = asArray(value).map(item => pyStrValue(item))
  }
  return out
}

/**
 * Functional domain name to screen-name list (empty list = protocol-only domain).
 * @param m - loaded manifest.
 * @returns domain to screens mapping.
 */
export function screenMap(m: JsonRecord): Record<string, string[]> {
  return stringListMap(m.screen_map)
}

/**
 * Screen name to frame-name list.
 * @param m - loaded manifest.
 * @returns screen to frames mapping.
 */
export function screens(m: JsonRecord): Record<string, string[]> {
  return stringListMap(m.screens)
}

/**
 * Screens attached to one functional domain (empty when unregistered).
 * @param m - loaded manifest.
 * @param domain - functional domain name.
 * @returns screen names, or an empty list.
 */
export function domainsFor(m: JsonRecord, domain: string): string[] {
  return screenMap(m)[domain] ?? []
}

/**
 * All screen names in sorted order.
 * @param m - loaded manifest.
 * @returns sorted screen names.
 */
export function allScreens(m: JsonRecord): string[] {
  return Object.keys(screens(m)).sort()
}

/**
 * Display-layer source files (frozen, read-only for workers).
 * @param m - loaded manifest.
 * @returns source file paths.
 */
export function sourceFiles(m: JsonRecord): string[] {
  return asArray(asRecord(m.display_layer).source_files).map(item => pyStrValue(item))
}

/**
 * Glob of designer-generated files that may only be regenerated.
 * @param m - loaded manifest.
 * @returns generated-file glob, or an empty string.
 */
export function generatedGlob(m: JsonRecord): string {
  const generated = asRecord(asRecord(m.display_layer).generated_files)
  const value = generated.glob
  if (value === undefined) return ''
  return pyStrValue(value)
}

/**
 * Frozen path list inside the delivery package.
 * @param m - loaded manifest.
 * @returns sorted frozen paths.
 */
export function frozenPaths(m: JsonRecord): string[] {
  const out = new Map<string, true>()
  for (const file of sourceFiles(m)) out.set(file, true)
  const gen = generatedGlob(m)
  if (gen) {
    const normalized = gen.replaceAll('\\', '/')
    const slash = normalized.lastIndexOf('/')
    out.set(slash >= 0 ? normalized.slice(0, slash) : '.', true)
  }
  const dl = asRecord(m.display_layer)
  for (const key of ['api_header', 'ui_header', 'binding_table']) {
    const value = dl[key]
    if (pyTruthy(value)) out.set(pyStrValue(value), true)
  }
  return [...out.keys()].sort()
}

/**
 * Frozen path prefixes in both the delivery package and the target landing paths.
 * @param m - loaded manifest.
 * @returns sorted frozen prefixes.
 */
export function frozenPrefixes(m: JsonRecord): string[] {
  const pre = new Set(frozenPaths(m))
  const target = asRecord(m.target)
  const trimSlash = (value: string): string => value.replace(/^\/+|\/+$/g, '')
  const sub = trimSlash(pyStrValue(target.submodule ?? ''))
  const mdir = trimSlash(pyStrValue(target.module_dir ?? ''))
  if (mdir) pre.add(sub ? `${sub}/${mdir}` : mdir)
  for (const key of ['api_install', 'pages_install']) {
    const value = target[key]
    if (pyTruthy(value)) pre.add(trimSlash(pyStrValue(value)))
  }
  for (const value of asArray(target.framework_headers)) {
    pre.add(trimSlash(pyStrValue(value)))
  }
  return [...pre].filter(prefix => prefix !== '').sort()
}

/**
 * Match a candidate path against the frozen surface.
 * @param m - loaded manifest.
 * @param candidate - workspace-relative or target-submodule-relative path.
 * @returns matched frozen prefix, or null.
 */
export function matchFrozen(m: JsonRecord, candidate: unknown): string | null {
  const target = asRecord(m.target)
  const sub = pyStrValue(target.submodule ?? '').replace(/^\/+|\/+$/g, '')
  const cand = pyStrValue(candidate).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (!cand) return null
  const variants = new Set<string>([cand])
  if (sub && cand.startsWith(`${sub}/`)) variants.add(cand.slice(sub.length + 1))
  else if (sub) variants.add(`${sub}/${cand}`)
  for (const pre of frozenPrefixes(m)) {
    for (const variant of variants) {
      if (variant === pre || variant.startsWith(`${pre.replace(/\/+$/, '')}/`)) return pre
    }
  }
  return null
}

/**
 * Contract summary consumed by coding nodes.
 * @param m - loaded manifest.
 * @param root - workspace root prefix used to expand relative paths.
 * @returns contract summary object.
 */
export function displayContract(m: JsonRecord, root = '.'): JsonRecord {
  const dl = asRecord(m.display_layer)
  const contract: JsonRecord = {
    present: true,
    manifest: pyTruthy(m._path) ? m._path : REL_PATH,
    rule: ('显示层为已提供基线：中间件只经 msg 状态/队列 ID 驱动，'
      + '或调用 api.h 的 api_public 接口；禁止改写显示层源文件（改动走 CR）'),
    api_public: asArray(dl.api_public).map(item => pyStrValue(item)),
    api_internal_count: asArray(dl.api_internal).length,
    counts: dl.counts === undefined ? {} : dl.counts,
    target: Object.fromEntries(
      Object.entries(asRecord(m.target)).filter(([key]) => !key.startsWith('_')),
    ),
  }
  for (const key of API_FIELDS) {
    const value = dl[key]
    if (pyTruthy(value)) contract[key] = normalizePath(joinDisplay(root, pyStrValue(value)))
  }
  return contract
}

/**
 * Missing files among manifest-declared specs, sources, and headers.
 * @param m - loaded manifest.
 * @param root - workspace root.
 * @param cwd - workspace root used for relative path resolution.
 * @returns sorted missing relative paths.
 */
export function validatePaths(m: JsonRecord, root = '.', cwd = '.'): string[] {
  const baseAbs = resolve(cwd, root)
  const missing: string[] = []
  for (const rel of [...Object.values(specDocs(m)), ...sourceFiles(m)]) {
    try {
      statSync(join(baseAbs, rel))
    } catch (_error) {
      missing.push(rel)
    }
  }
  const dl = asRecord(m.display_layer)
  for (const key of ['api_header', 'ui_header', 'binding_table', 'runtime_geometry', 'assets_dir']) {
    const value = dl[key]
    if (pyTruthy(value)) {
      const rel = pyStrValue(value)
      try {
        statSync(join(baseAbs, rel))
      } catch (_error) {
        missing.push(rel)
      }
    }
  }
  return [...new Set(missing)].sort()
}
