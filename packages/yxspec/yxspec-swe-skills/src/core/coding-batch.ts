/**
 * Coding batch directory sequence allocator and current-batch locator.
 * Converted from `coding_batch.py` (identical across yxspec-swe-coding-do,
 * yxspec-swe-coding-plan, yxspec-swe-coding-verify and yxspec-swe-coding-verify-pc
 * apart from header comments).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/coding-batch
 */

import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { withFileLock } from './plan-io.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Directory-name pattern for coding batch folders. */
export const BATCH_RE = /^coding-(\d{8})-(\d{3})$/

/** Path to the tasks directory relative to a repository root. */
const TASKS_REL = join('project', 'tasks')

/** Path to the sequence lock relative to a repository root. */
const SEQ_LOCK_REL = join(TASKS_REL, '.coding_batch.seq.lock')

/** Today's date as `YYYYMMDD`. */
function today(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

/** Enumerate coding batch directory matches under `project/tasks`. */
function scanBatches(repoRoot: string): Array<{ date: string; seq: number }> {
  const tasksDir = join(repoRoot, TASKS_REL)
  const matches: Array<{ date: string; seq: number }> = []
  let entries: Array<{ name: string; isDirectory(): boolean }>
  try {
    entries = readdirSync(tasksDir, { withFileTypes: true })
  } catch (_error) {
    // Missing tasks directory means no batches exist yet.
    return matches
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const match = BATCH_RE.exec(entry.name)
    if (match === null) continue
    matches.push({ date: match[1] ?? '', seq: Number.parseInt(match[2] ?? '0', 10) })
  }
  return matches
}

/**
 * Compute the next batch sequence from the maximum existing sequence across dates.
 * @param repoRoot - repository root containing `project/tasks`.
 * @returns batch token, date, and numeric sequence.
 */
export function nextSeq(repoRoot: string): { batch: string; date: string; seq: number } {
  let maxSeq = 0
  for (const entry of scanBatches(repoRoot)) {
    if (entry.seq > maxSeq) maxSeq = entry.seq
  }
  const newSeq = maxSeq + 1
  const date = today()
  return { batch: `${date}-${String(newSeq).padStart(3, '0')}`, date, seq: newSeq }
}

/**
 * Locate the latest coding batch token (maximum sequence across dates).
 * @param repoRoot - repository root containing `project/tasks`.
 * @returns `<YYYYMMDD>-<NNN>` token, or an empty string when no batch exists.
 */
export function currentBatch(repoRoot: string): string {
  let maxSeq = 0
  let maxDate = ''
  for (const entry of scanBatches(repoRoot)) {
    if (entry.seq > maxSeq) {
      maxSeq = entry.seq
      maxDate = entry.date
    }
  }
  if (maxSeq === 0) return ''
  return `${maxDate}-${String(maxSeq).padStart(3, '0')}`
}

/** Stable CLI command names. */
const CODING_BATCH_COMMANDS = ['next-seq', 'current-batch'] as const

/** Model-facing description of the batch-allocator operation. */
export const description = 'Allocate the next coding-{YYYYMMDD}-{NNN} batch sequence under project/tasks '
  + '(next-seq) or read the latest batch token (current-batch).'

/** Operation parameters mirroring `coding_batch.py`. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...CODING_BATCH_COMMANDS],
    required: true,
    description: 'Subcommand: next-seq or current-batch.',
  },
  root: {
    type: 'string',
    default: '.',
    description: 'Repository root (default current directory).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the coding batch command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const repoRoot = resolve(ctx.cwd, args.root ?? '.')
    if (args.command === 'next-seq') {
      const lockPath = join(repoRoot, SEQ_LOCK_REL)
      const result = withFileLock(lockPath, () => nextSeq(repoRoot))
      const output = JSON.stringify(result)
      return { exitCode: 0, output, data: result }
    }
    // Lock path is only created by next-seq; current-batch is a pure read.
    const batch = currentBatch(repoRoot)
    return { exitCode: 0, output: batch, data: { batch } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
}
