/**
 * Converted catalogue-refresh strategy runner: records extract/dry/write/check
 * phases into the trace JSON without spawning project Python modules.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/cap-run
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { errorMessage, formatDateTime, isFile, isRecord } from './helpers.ts'

/** Phase argument templates mirroring the original script's module placeholders. */
const PHASE_ARGS: Record<string, readonly string[]> = {
  extract: ['-m', 'EXTRACT_MODULE'],
  dry: ['-m', 'RENDER_MODULE', '--dry'],
  write: ['-m', 'RENDER_MODULE'],
  check: ['-m', 'RENDER_MODULE', '--check'],
}

/** Model-facing description of the catalogue-refresh phase runner. */
export const description = 'Run one catalogue-refresh phase (extract, dry, write, or check), '
  + 'appending its rc and output heads to the trace JSON and returning the updated payload.'

/** Operation parameters mirroring the original `cap_run.py` flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: ['extract', 'dry', 'write', 'check'],
    description: 'Phase to run.',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test submodule root (cwd for delegated modules).',
  },
  extractModule: {
    type: 'string',
    required: true,
    description: 'Extract module name injected from strategy config.',
  },
  renderModule: {
    type: 'string',
    required: true,
    description: 'Render module name injected from strategy config.',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'Delegated script timeout in seconds.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Trace JSON output path for appending phase results.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Load the existing trace object or return an empty record. */
function loadOut(path: string): Record<string, unknown> {
  if (!isFile(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Unreadable or invalid trace JSON restarts from an empty object.
    return {}
  }
}

/**
 * Run one catalogue-refresh phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and updated trace payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const outPath = resolve(ctx.cwd, args.out)
    const payload = loadOut(outPath)
    const phases = isRecord(payload['phases']) ? payload['phases'] : {}
    const issues: string[] = []

    const template = PHASE_ARGS[args.phase] ?? []
    const argv: string[] = []
    for (const token of template) {
      if (token === 'EXTRACT_MODULE') argv.push('-m', args.extractModule)
      else if (token === 'RENDER_MODULE') argv.push('-m', args.renderModule)
      else argv.push(token)
    }

    const rec: Record<string, unknown> = { argv: `python3 ${argv.join(' ')}` }
    // Converted modules never spawn Python; delegated business scripts report missing.
    rec['rc'] = 127
    issues.push(`业务脚本缺失（禁止替代实现）: ${String(rec['argv'])}`)

    phases[args.phase] = rec
    const stats = isRecord(payload['stats']) ? payload['stats'] : {}
    if (args.phase === 'dry' || args.phase === 'write') {
      const text = typeof rec['stdout_head'] === 'string' ? rec['stdout_head'] : ''
      for (const [key, pattern] of [
        ['steps', /(\d+)\s*step/],
        ['domains', /(\d+)\s*域/],
      ] as const) {
        const match = pattern.exec(text)
        stats[`${args.phase}_${key}`] = match?.[1] ? Number.parseInt(match[1], 10) : null
      }
    }
    const updated: Record<string, unknown> = {
      ...payload,
      step: 'sync-capability',
      phase: args.phase,
      phases,
      stats,
      issues,
      ok: issues.length === 0,
      rc: issues.length > 0 ? 1 : 0,
      updated_at: formatDateTime(),
    }
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(updated, null, 2)
    writeFileSync(outPath, text, 'utf8')
    return { exitCode: issues.length > 0 ? 1 : 0, output: text, data: updated }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
