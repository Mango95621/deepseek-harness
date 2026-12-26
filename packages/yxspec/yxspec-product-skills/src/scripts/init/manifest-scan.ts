/**
 * Raw-input manifest scan CLI: extend file-kind extensions from the product
 * config, scan raw inputs, and persist `manifest.json`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/manifest-scan
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  displayPosix,
  emit,
  errorMessage,
  isDirectory,
  isRecord,
  parseYamlSubset,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from '../../core/yxspec-common.ts'
import * as manifestIo from './manifest-io.ts'
import type { ManifestEntry } from './manifest-io.ts'

/** Manifest-io surface required by the shared scan implementation. */
export interface ManifestScanIo {
  readonly NATIVE_EXTS: Set<string>
  readonly CONVERT_EXTS: Set<string>
  readonly ATTACHMENT_EXTS: Set<string>
  readonly AUDIO_EXTS?: Set<string>
  scanRaw(rawRoot: string, ignorePaths?: readonly string[] | null): ManifestEntry[]
  saveManifest(
    entries: readonly ManifestEntry[],
    outPath: string,
    rawRoot?: string,
    ignorePaths?: readonly string[] | null,
  ): void
}

/** Inputs consumed by the shared scan implementation. */
export interface ManifestScanRequest {
  raw: string
  out: string
  productConfig?: string | undefined
  ignorePaths?: readonly string[] | undefined
  json: boolean
}

/** Variant-specific behavior for manifest scan commands. */
export interface ManifestScanVariant {
  io: ManifestScanIo
  kindNames: readonly string[]
  extensionKinds: readonly string[]
  includeIgnoredPaths: boolean
  supportIgnorePaths: boolean
}

/** Model-facing description of the raw-input manifest scan. */
export const description = 'Scan a raw input directory into manifest.json with SHA-256 digests, '
  + 'configurable file-kind extensions, and optional ignore prefixes.'

/** Operation parameters mirroring the original `manifest-scan.py` CLI flags. */
export const parameters = {
  raw: {
    type: 'string',
    required: true,
    description: 'Raw input directory to scan.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Destination manifest JSON path.',
  },
  productConfig: {
    type: 'string',
    description: 'Product configuration YAML with optional init_file_kinds extension overrides.',
  },
  ignorePath: {
    type: 'array',
    items: { type: 'string' },
    description: 'Repeatable raw-root-relative ignore prefixes for this run.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>



/** Select the mutable extension set for one kind. */
function extensionSetFor(io: ManifestScanIo, kind: string): Set<string> {
  if (kind === 'native') return io.NATIVE_EXTS
  if (kind === 'convert') return io.CONVERT_EXTS
  if (kind === 'attachment') return io.ATTACHMENT_EXTS
  if (kind === 'audio') {
    if (io.AUDIO_EXTS === undefined) throw new Error('manifest_io missing AUDIO_EXTS')
    return io.AUDIO_EXTS
  }
  throw new Error(`unknown extension kind: ${kind}`)
}

/**
 * Read `init_file_kinds` from the product config and append extensions to the
 * process-local extension sets.
 * @param productConfig - product config path; empty/absent keeps defaults.
 * @param io - manifest extension sets to extend.
 * @param kinds - file kinds to extend.
 * @param cwd - workspace root for resolving the config path.
 * @returns per-kind sorted normalized extensions that were appended.
 */
export function applyKindExtensions(
  productConfig: string | undefined,
  io: ManifestScanIo,
  kinds: readonly string[],
  cwd: string,
): Record<string, string[]> {
  if (productConfig === undefined || productConfig.length === 0) return {}
  const path = resolve(cwd, productConfig)
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = parseYamlSubset(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Unparseable product configs keep the framework defaults.
    return {}
  }
  if (parsed !== null && parsed !== undefined && !isRecord(parsed)) {
    throw new Error('product config root is not a YAML mapping')
  }
  const config: JsonRecord = isRecord(parsed) ? parsed : {}
  const rawSpec = config.init_file_kinds
  if (!pyTruthy(rawSpec) || !isRecord(rawSpec) || Object.keys(rawSpec).length === 0) return {}
  const applied: Record<string, string[]> = {}
  for (const kind of kinds) {
    const rawExtensions = rawSpec[kind]
    if (!pyTruthy(rawExtensions)) continue
    let items: unknown[]
    if (Array.isArray(rawExtensions)) items = rawExtensions
    else if (typeof rawExtensions === 'string') items = Array.from(rawExtensions)
    else if (isRecord(rawExtensions)) items = Object.keys(rawExtensions)
    else continue
    const normalized = new Set<string>()
    for (const item of items) {
      const text = pyStr(item)
      const lower = text.toLowerCase()
      normalized.add(text.startsWith('.') ? lower : `.${lower}`)
    }
    const set = extensionSetFor(io, kind)
    for (const value of normalized) set.add(value)
    applied[kind] = [...normalized].sort()
  }
  return applied
}

/**
 * Normalize repeatable ignore-path arguments by trimming whitespace and slashes.
 * @param rawList - raw ignore-path values.
 * @returns normalized non-empty prefixes.
 */
export function normalizeIgnorePaths(rawList: readonly string[] | null | undefined): string[] {
  const out: string[] = []
  for (const item of rawList ?? []) {
    if (!item) continue
    const normalized = item.trim().replace(/^\/+|\/+$/g, '')
    if (normalized.length === 0) continue
    out.push(normalized)
  }
  return out
}

/**
 * Execute a manifest scan using variant-specific kind lists and io helpers.
 * @param request - resolved scan inputs.
 * @param ctx - workspace root and cancellation.
 * @param variant - active manifest-io variant and output options.
 * @returns exit code, JSON output, and structured payload.
 */
export function runManifestScan(
  request: ManifestScanRequest,
  ctx: ScriptContext,
  variant: ManifestScanVariant,
): ScriptResult {
  try {
    const rawDisplay = displayPosix(request.raw)
    const rawAbs = resolve(ctx.cwd, request.raw)
    if (!isDirectory(rawAbs)) {
      return emit({ ok: false, error: `raw_root_not_found: ${rawDisplay}` }, request.json, 2)
    }
    const kindExtOverrides = applyKindExtensions(
      request.productConfig,
      variant.io,
      variant.extensionKinds,
      ctx.cwd,
    )
    const ignorePaths = variant.supportIgnorePaths ? normalizeIgnorePaths(request.ignorePaths) : []
    const entries = variant.supportIgnorePaths
      ? variant.io.scanRaw(rawAbs, ignorePaths)
      : variant.io.scanRaw(rawAbs)
    if (entries.length === 0) {
      return emit({ ok: false, error: `no_supported_files: ${rawDisplay}` }, request.json, 3)
    }
    const outDisplay = displayPosix(request.out)
    const outAbs = resolve(ctx.cwd, request.out)
    if (variant.supportIgnorePaths) {
      variant.io.saveManifest(entries, outAbs, rawDisplay, ignorePaths)
    } else {
      variant.io.saveManifest(entries, outAbs, rawDisplay)
    }
    const counts: Record<string, number> = {}
    for (const kind of variant.kindNames) {
      counts[kind] = entries.filter(entry => entry.kind === kind).length
    }
    const payload: JsonRecord = {
      ok: true,
      manifest: outDisplay,
      entry_count: entries.length,
      kinds: counts,
      kind_ext_overrides: kindExtOverrides,
    }
    if (variant.includeIgnoredPaths) payload.ignored_paths = ignorePaths
    return emit(payload, request.json)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}

/** Active manifest-io helpers and kind lists for the full init variant. */
const INIT_VARIANT: ManifestScanVariant = {
  io: manifestIo,
  kindNames: ['native', 'convert', 'attachment', 'audio', 'unknown'],
  extensionKinds: ['native', 'convert', 'attachment', 'audio'],
  includeIgnoredPaths: true,
  supportIgnorePaths: true,
}

/**
 * Run the raw-input manifest scan.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runManifestScan({
    raw: args.raw,
    out: args.out,
    productConfig: args.productConfig,
    ignorePaths: args.ignorePath,
    json: args.json === true,
  }, ctx, INIT_VARIANT)
}
