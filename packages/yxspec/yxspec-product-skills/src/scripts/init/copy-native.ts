/**
 * Native/attachment copy CLI: copy native and attachment inputs into the
 * parsed root, skipping files whose content hash matches the manifest.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/copy-native
 */

import { copyFileSync, existsSync, mkdirSync, statSync, utimesSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { emit, errorMessage } from '../../core/yxspec-common.ts'
import {
  loadManifest,
  manifestEntries,
  sha256Of,
  sha256OfContent,
  type ManifestEntry,
} from './manifest-io.ts'

/** Hash functions used for content-based skip checks. */
export interface CopyNativeIo {
  sha256Of(path: string): string
  sha256OfContent(path: string): string
}

/** Options controlling source-content comparison. */
export interface CopyNativeOptions {
  /** Hash implementation for the active manifest-io variant. */
  io: CopyNativeIo
  /** Compare normalized source and destination content when the manifest hash differs. */
  compareSourceContent: boolean
}

/** Copied and skipped raw paths. */
export interface CopyNativeResult {
  copied: string[]
  skipped: string[]
}

/** Model-facing description of the native/attachment copy operation. */
export const description = 'Copy native and attachment raw inputs into the parsed root, '
  + 'skipping files whose SHA-256 already matches the manifest.'

/** Operation parameters mirroring the original `copy-native.py` CLI flags. */
export const parameters = {
  raw: {
    type: 'string',
    required: true,
    description: 'Raw input root (= config.raw).',
  },
  dst: {
    type: 'string',
    required: true,
    description: 'Parsed destination root (= config.parsed).',
  },
  manifest: {
    type: 'string',
    required: true,
    description: 'Manifest JSON path (= artifact.manifest).',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Copy native and attachment entries into the destination root, skipping
 * unchanged files according to the configured hash comparison.
 * @param rawRoot - resolved raw input root.
 * @param dstRoot - resolved destination root.
 * @param entries - manifest entries to consider.
 * @param options - hash implementation and source-content comparison flag.
 * @returns copied and skipped relative paths.
 */
export function copyNativeEntries(
  rawRoot: string,
  dstRoot: string,
  entries: readonly ManifestEntry[],
  options: CopyNativeOptions,
): CopyNativeResult {
  const copied: string[] = []
  const skipped: string[] = []
  for (const entry of entries) {
    if (entry.kind !== 'native' && entry.kind !== 'attachment') continue
    const source = join(rawRoot, entry.path)
    const destination = join(dstRoot, entry.path)
    if (existsSync(destination)) {
      try {
        if (options.io.sha256OfContent(destination) === entry.sha256
          || options.io.sha256Of(destination) === entry.sha256
          || (options.compareSourceContent
            && options.io.sha256OfContent(destination) === options.io.sha256OfContent(source))) {
          skipped.push(entry.path)
          continue
        }
      } catch (_error) {
        // Unreadable destination hashes fall through to a fresh copy.
      }
    }
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(source, destination)
    const sourceStat = statSync(source)
    utimesSync(destination, sourceStat.atime, sourceStat.mtime)
    copied.push(entry.path)
  }
  return { copied, skipped }
}

/**
 * Build the emitted copy summary payload.
 * @param result - copied and skipped path lists.
 * @param asJson - pretty-print the JSON payload when true.
 * @returns script result with the emitted JSON payload.
 */
export function emitCopyNativeResult(result: CopyNativeResult, asJson: boolean): ScriptResult {
  const copiedPreview = [
    ...result.copied.slice(0, 10),
    ...(result.copied.length > 10 ? ['...'] : []),
  ]
  const skippedPreview = [
    ...result.skipped.slice(0, 10),
    ...(result.skipped.length > 10 ? ['...'] : []),
  ]
  return emit({
    ok: true,
    copied_count: result.copied.length,
    skipped_count: result.skipped.length,
    copied: copiedPreview,
    skipped: skippedPreview,
    truncated: result.copied.length > 10 || result.skipped.length > 10,
  }, asJson)
}

/**
 * Execute the native/attachment copy with the requested manifest-io variant.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @param compareSourceContent - whether to compare normalized source content.
 * @returns exit code, JSON output, and structured payload.
 */
export async function runCopyNativeOperation(
  args: Args,
  ctx: ScriptContext,
  compareSourceContent: boolean,
): Promise<ScriptResult> {
  try {
    const data = loadManifest(resolve(ctx.cwd, args.manifest))
    const entries = manifestEntries(data)
    const result = copyNativeEntries(
      resolve(ctx.cwd, args.raw),
      resolve(ctx.cwd, args.dst),
      entries,
      {
        io: { sha256Of, sha256OfContent },
        compareSourceContent,
      },
    )
    return emitCopyNativeResult(result, args.json === true)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}

/**
 * Run the native/attachment copy operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runCopyNativeOperation(args, ctx, true)
}
