/**
 * Raw-input manifest scan CLI for the scan-manifest skill variant: three file
 * kinds, product-config extension overrides, and no ignore prefixes.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init-scan-manifest/manifest-scan
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { runManifestScan, type ManifestScanVariant } from '../init/manifest-scan.ts'
import * as manifestIo from './manifest-io.ts'

/** Model-facing description of the raw-input manifest scan. */
export const description = 'Scan a raw input directory into manifest.json with SHA-256 digests '
  + 'and configurable native, convert, and attachment extensions.'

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
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Active manifest-io helpers and kind lists for the scan-manifest variant. */
const SCAN_VARIANT: ManifestScanVariant = {
  io: manifestIo,
  kindNames: ['native', 'convert', 'attachment', 'unknown'],
  extensionKinds: ['native', 'convert', 'attachment'],
  includeIgnoredPaths: false,
  supportIgnorePaths: false,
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
    json: args.json === true,
  }, ctx, SCAN_VARIANT)
}
