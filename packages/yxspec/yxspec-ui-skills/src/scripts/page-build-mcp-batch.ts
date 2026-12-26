/**
 * Wrapper for Designer page-build batches: delegate plan/record to
 * `page-build-record` and emit a compact reconciliation summary.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/page-build-mcp-batch
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord, pyJsonDumps } from './asset-metrics.ts'
import * as pageBuildRecord from './page-build-record.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const OPS = ['plan', 'record'] as const

/** Model-facing description of the page-build MCP batch wrapper. */
export const description = 'Generate Designer page-build batches or reconcile build/readback results '
  + 'through the page-build-record implementation and emit a compact protocol summary.'

/** Operation parameters mirroring the original `page-build-mcp-batch.py` flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run.',
  },
  manifest: {
    type: 'string',
    required: true,
    description: 'Screen manifest.json path.',
  },
  log: {
    type: 'string',
    description: 'asset-import-log.json path supplying z_to_asset assetName values.',
  },
  namePrefix: {
    type: 'string',
    description: 'ASCII prefix for component names.',
  },
  maxOps: {
    type: 'integer',
    description: 'Maximum components per batch (default 40).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Plan or report JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit protocol JSON instead of human-readable lines.',
  },
  calls: {
    type: 'string',
    description: 'Recorded build results JSON path for record.',
  },
  readback: {
    type: 'string',
    description: 'Readback components JSON path for record.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Validate required arguments per subcommand. */
function validateArgs(args: Args): string | undefined {
  const missing: string[] = []
  if (args.op === 'record' && args.calls === undefined) missing.push('--calls')
  if (missing.length > 0) return `ERROR: the following arguments are required: ${missing.join(', ')}`
  return undefined
}

/** Capture delegated output following the wrapper's stdout/stderr printing rules. */
function capturedParts(out: string, rc: number, asJson: boolean): string[] {
  if (out.trim().length > 0 && !asJson) return [out.trimEnd()]
  if (rc !== 0 && out.trim().length > 0) return [out]
  return []
}

/**
 * Run one page-build batch wrapper subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const invalid = validateArgs(args)
  if (invalid !== undefined) return { exitCode: 2, output: invalid }
  const asJson = args.json === true
  switch (args.op) {
    case 'plan': {
      if (!isFile(resolve(ctx.cwd, args.manifest))) {
        const payload = { ok: false, rc: 2, error: `manifest_not_found: ${args.manifest}` }
        return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
      }
      const child = await pageBuildRecord.run({
        op: 'plan',
        manifest: args.manifest,
        log: args.log ?? '',
        namePrefix: args.namePrefix ?? '',
        maxOps: args.maxOps ?? 40,
        out: args.out,
        json: true,
      }, ctx)
      return {
        exitCode: child.exitCode,
        output: capturedParts(child.output, child.exitCode, asJson).join('\n'),
      }
    }
    case 'record': {
      if (!isFile(resolve(ctx.cwd, args.manifest)) || !isFile(resolve(ctx.cwd, args.calls ?? ''))) {
        const payload = { ok: false, rc: 2, error: `input_not_found: ${args.manifest} | ${args.calls ?? ''}` }
        return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
      }
      const child = await pageBuildRecord.run({
        op: 'record',
        manifest: args.manifest,
        calls: args.calls ?? '',
        readback: args.readback ?? '',
        namePrefix: args.namePrefix ?? '',
        out: args.out,
        json: true,
      }, ctx)
      let rep: Record<string, unknown> = {}
      const outArg = args.out
      if (outArg.length > 0) {
        const outPath = resolve(ctx.cwd, outArg)
        if (isFile(outPath)) {
          try {
            const parsed: unknown = JSON.parse(readFileSync(outPath, 'utf8'))
            rep = isRecord(parsed) ? parsed : {}
          } catch (_error) {
            // Unreadable reports are summarized as empty fields.
            rep = {}
          }
        }
      }
      const issues = Array.isArray(rep.issues) ? rep.issues : []
      const payload = {
        ok: child.exitCode === 0,
        rc: child.exitCode,
        op: 'record',
        planned_count: rep.planned_count ?? null,
        built_count: rep.built_count ?? null,
        readback_count: rep.readback_count ?? null,
        issue_count: issues.length,
        issues: issues.slice(0, 20),
        report: outArg,
      }
      const lines = [...capturedParts(child.output, child.exitCode, asJson), pyJsonDumps(payload)]
      return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
    }
    default:
      return { exitCode: 2, output: 'ERROR: invalid subcommand' }
  }
}
