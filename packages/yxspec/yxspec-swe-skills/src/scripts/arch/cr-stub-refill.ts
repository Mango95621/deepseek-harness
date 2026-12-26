/**
 * Probe pending change-request impact stubs for the cr-finalize step.
 * Converted from `cr-stub-refill.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/cr-stub-refill
 */

import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/**
 * Read `status` from markdown frontmatter; missing/unreadable defaults to pending.
 * @param path - markdown file path.
 * @returns frontmatter status or `pending`.
 */
function readFrontmatterStatus(path: string): string {
  let head: string
  try {
    head = readFileSync(path, 'utf8').slice(0, 2048)
  } catch (_error) {
    // Unreadable stub files are conservatively treated as pending.
    return 'pending'
  }
  if (!head.startsWith('---')) return 'pending'
  const end = head.indexOf('\n---', 3)
  const block = head.slice(3, end > 0 ? end : head.length)
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (line.trim().startsWith('status:')) {
      const val = (line.split(':').slice(1).join(':').trim()).replace(/^["']+|["']+$/g, '')
      return val || 'pending'
    }
  }
  return 'pending'
}

/** Model-facing description of the CR stub probe. */
export const description = 'Scan cr-*/cr-*-impact.md frontmatter status, report pending stubs as JSON, '
  + 'and write the status trace.'

/** Operation parameters mirroring the original `cr-stub-refill.py` CLI flags. */
export const parameters = {
  specsDir: {
    type: 'string',
    required: true,
    description: 'SW-ARCH artifact directory containing cr-*/cr-*-impact.md.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Status trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the pending-stub probe.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pattern = `${args.specsDir.replaceAll('\\', '/').replace(/\/+$/, '')}/cr-*/cr-*-impact.md`
  const stubs = globSync(pattern, { cwd: ctx.cwd }).sort()
  const pending: { path: string; status: string }[] = []
  const done: { path: string; status: string }[] = []
  for (const stub of stubs) {
    const status = readFrontmatterStatus(resolve(ctx.cwd, stub))
    const entry = { path: stub.replaceAll('\\', '/'), status }
    if (status === 'pending') pending.push(entry)
    else done.push(entry)
  }
  const result = {
    pending,
    pending_count: pending.length,
    done_count: done.length,
    skip: pending.length === 0,
  }
  const outPath = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify({ ...result, checked_at: nowStr() }, null, 2), 'utf8')
  return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
}
