/**
 * Emit a validator-compatible source baseline hash map keyed by file basename,
 * hashing LF-normalized text (or raw bytes with `--raw`).
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration/hash-baseline
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { failureResult, isFile } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Hash UTF-8 text after normalizing CRLF and CR newlines to LF. */
function lfNormalizedSha256(data: Buffer): string {
  const text = data.toString('latin1').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex')
}

/** Hash raw file bytes. */
function rawSha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Model-facing description of the baseline hash generator. */
export const description = 'Emit a validator-compatible source baseline hash map '
  + '(LF-normalized sha256 keyed by file basename, or raw bytes with --raw).'

/** Operation parameters mirroring the original `hash_baseline.py` CLI flags. */
export const parameters = {
  files: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Source files to hash.',
  },
  raw: {
    type: 'boolean',
    description: 'Hash raw bytes instead of LF-normalized text.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Hash the requested files and print the baseline map.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const out: Record<string, string> = {}
  const failed: string[] = []
  for (const file of args.files) {
    const path = resolve(ctx.cwd, file)
    if (!isFile(path)) {
      failed.push(file)
      continue
    }
    out[basename(file)] = args.raw === true ? rawSha256(readFileSync(path)) : lfNormalizedSha256(readFileSync(path))
  }
  if (failed.length > 0) {
    return failureResult({ error: 'files_not_found', paths: failed }, 2)
  }
  return { exitCode: 0, output: JSON.stringify(out, null, 2), data: out }
}
