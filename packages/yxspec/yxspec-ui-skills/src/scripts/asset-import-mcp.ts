/**
 * Wrapper for the MCP asset-import ledger: assembles parameters for
 * `mcp-import-record`, preserves its exit codes, and emits a compact protocol
 * summary for check-env/record.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-import-mcp
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord, pyJsonDumps } from './asset-metrics.ts'
import * as mcpImportRecord from './mcp-import-record.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const OPS = ['check-env', 'schema', 'record', 'extract-dir'] as const

/** Model-facing description of the asset-import MCP wrapper. */
export const description = 'Asset-import MCP wrapper: Designer preflight, import contract, reconciliation '
  + 'summary, and bridge temp directory resolution over mcp-import-record.'

/** Operation parameters mirroring the original `asset-import-mcp.py` flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run.',
  },
  designerHome: {
    type: 'string',
    description: 'Explicit Designer installation directory.',
  },
  bridgePort: {
    type: 'integer',
    description: 'Designer bridge port (default 39001).',
  },
  bridgeTimeout: {
    type: 'number',
    description: 'Bridge connection timeout in seconds (default 2.0).',
  },
  resizeScript: {
    type: 'string',
    description: 'Explicit official resize-image.py path.',
  },
  snapshot: {
    type: 'string',
    description: 'Preflight snapshot output path for check-env.',
  },
  calls: {
    type: 'string',
    description: 'Recorded MCP call results JSON path for record.',
  },
  importList: {
    type: 'string',
    description: 'import_list.json path for record.',
  },
  staging: {
    type: 'string',
    description: 'Staging directory for record.',
  },
  out: {
    type: 'string',
    description: 'asset-import-log.json output path for record.',
  },
  json: {
    type: 'boolean',
    description: 'Emit protocol JSON instead of human-readable lines.',
  },
  windowsUser: {
    type: 'string',
    description: 'Windows user name used by extract-dir on WSL.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Check required arguments per subcommand. */
function validateArgs(args: Args): string | undefined {
  if (args.op !== 'record') return undefined
  const missing: string[] = []
  if (args.calls === undefined) missing.push('--calls')
  if (args.importList === undefined) missing.push('--import-list')
  if (args.out === undefined) missing.push('--out')
  if (missing.length > 0) return `ERROR: the following arguments are required: ${missing.join(', ')}`
  return undefined
}

/** Capture delegated output following the wrapper's stdout/stderr printing rules. */
function capturedParts(out: string, rc: number, asJson: boolean): string[] {
  if (out.trim().length > 0 && !asJson) return [out.trimEnd()]
  if (rc !== 0 && out.trim().length > 0) return [out]
  return []
}

/** Emit a single-line protocol JSON record. */
function emit(payload: Record<string, unknown>): string {
  return pyJsonDumps(payload)
}

/**
 * Run one asset-import wrapper subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const invalid = validateArgs(args)
  if (invalid !== undefined) return { exitCode: 2, output: invalid }
  const asJson = args.json === true
  switch (args.op) {
    case 'check-env': {
      const child = await mcpImportRecord.run({
        op: 'check-env',
        designerHome: args.designerHome ?? '',
        bridgePort: args.bridgePort ?? 39001,
        bridgeTimeout: args.bridgeTimeout ?? 2.0,
        resizeScript: args.resizeScript ?? '',
        snapshot: args.snapshot ?? '',
        json: true,
      }, ctx)
      let snap: Record<string, unknown> = {}
      const snapshotArg = args.snapshot ?? ''
      if (snapshotArg.length > 0) {
        const snapshotPath = resolve(ctx.cwd, snapshotArg)
        if (isFile(snapshotPath)) {
          try {
            const parsed: unknown = JSON.parse(readFileSync(snapshotPath, 'utf8'))
            snap = isRecord(parsed) ? parsed : {}
          } catch (_error) {
            // Unreadable snapshots are reported as empty fields.
            snap = {}
          }
        }
      }
      const payload = {
        ok: child.exitCode === 0,
        rc: child.exitCode,
        op: 'check-env',
        designer_home: snap.designer_home ?? null,
        bridge_listening: snap.bridge_listening ?? null,
        pillow: snap.pillow ?? null,
        resize_script: snap.resize_script ?? null,
        hints: snap.hints ?? [],
        snapshot: snapshotArg,
      }
      const lines = [...capturedParts(child.output, child.exitCode, asJson), emit(payload)]
      return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
    }
    case 'schema': {
      const child = await mcpImportRecord.run({ op: 'schema', json: true }, ctx)
      return { exitCode: child.exitCode, output: capturedParts(child.output, child.exitCode, asJson).join('\n') }
    }
    case 'record': {
      for (const p of [args.calls ?? '', args.importList ?? '']) {
        if (!isFile(resolve(ctx.cwd, p))) {
          const payload = { ok: false, rc: 2, error: `input_not_found: ${p}` }
          return { exitCode: 2, output: emit(payload), data: payload }
        }
      }
      const child = await mcpImportRecord.run({
        op: 'record',
        calls: args.calls ?? '',
        importList: args.importList ?? '',
        staging: args.staging ?? '',
        out: args.out ?? '',
        json: true,
      }, ctx)
      let log: Record<string, unknown> = {}
      const outArg = args.out ?? ''
      if (outArg.length > 0) {
        const outPath = resolve(ctx.cwd, outArg)
        if (isFile(outPath)) {
          try {
            const parsed: unknown = JSON.parse(readFileSync(outPath, 'utf8'))
            log = isRecord(parsed) ? parsed : {}
          } catch (_error) {
            // Unreadable logs are reported as empty summaries.
            log = {}
          }
        }
      }
      const issues = Array.isArray(log.issues) ? log.issues : []
      const payload = {
        ok: child.exitCode === 0,
        rc: child.exitCode,
        op: 'record',
        unique_count: log.unique_count ?? null,
        recorded_count: log.recorded_count ?? null,
        issue_count: issues.length,
        issues: issues.slice(0, 20),
        log: outArg,
      }
      const lines = [...capturedParts(child.output, child.exitCode, asJson), emit(payload)]
      return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
    }
    case 'extract-dir': {
      const child = await mcpImportRecord.run({
        op: 'extract-dir',
        designerHome: args.designerHome ?? '',
        windowsUser: args.windowsUser ?? '',
        json: true,
      }, ctx)
      return { exitCode: child.exitCode, output: capturedParts(child.output, child.exitCode, asJson).join('\n') }
    }
    default:
      return { exitCode: 2, output: 'ERROR: invalid subcommand' }
  }
}
