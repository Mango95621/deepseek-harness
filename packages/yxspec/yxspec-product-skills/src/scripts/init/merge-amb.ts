/**
 * Ambiguity merge CLI: merge bucket ambiguity JSON files, assign global
 * `AMB-NNN` ids, rewrite Clarification Notes on parsed copies, and save the
 * ambiguity index.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/merge-amb
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { displayPosix, emit, errorMessage } from '../../core/yxspec-common.ts'
import {
  appendClarificationNotes,
  assignGlobalIds,
  groupByFile,
  loadBucketJsons,
  loadClqLookup,
  saveAmbIndex,
} from './amb-merger.ts'

/** Model-facing description of the ambiguity merge operation. */
export const description = 'Merge worker ambiguity JSON files, assign global AMB ids, '
  + 'write Clarification Notes into parsed copies, and save the ambiguity index.'

/** Operation parameters mirroring the original `merge-amb.py` CLI flags. */
export const parameters = {
  extracted: {
    type: 'string',
    required: true,
    description: 'Directory holding bucket_ambiguity_*.json artifacts.',
  },
  parsed: {
    type: 'string',
    required: true,
    description: 'Parsed copies root rewritten with Clarification Notes.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Destination ambiguity index JSON path.',
  },
  clqIndex: {
    type: 'string',
    description: 'Optional clarification answer index; missing degrades to an empty lookup.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the ambiguity merge operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const extractedAbs = resolve(ctx.cwd, args.extracted)
    const clqLookup = args.clqIndex !== undefined && args.clqIndex.length > 0
      ? loadClqLookup(args.clqIndex, ctx.cwd)
      : {}
    const buckets = loadBucketJsons(extractedAbs)
    const flat = assignGlobalIds(buckets)
    const grouped = groupByFile(flat)
    const report = appendClarificationNotes(
      displayPosix(args.parsed),
      grouped,
      undefined,
      clqLookup,
      ctx.cwd,
    )
    saveAmbIndex(flat, args.out, ctx.cwd)
    return emit({
      ok: true,
      bucket_count: buckets.length,
      amb_count: flat.length,
      amb_seq_end: flat.length > 0 ? `AMB-${String(flat.length).padStart(3, '0')}` : null,
      clq_lookup_size: Object.keys(clqLookup).length,
      files_annotated: report.written.length,
      skipped_files: report.skipped.slice(0, 5),
      amb_index: displayPosix(args.out),
    }, args.json === true)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
