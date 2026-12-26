/**
 * PC plan-stage gate: verify batch INDEX done count and soft-read coding review verdicts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/vp-plan-spawn
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import { pyStr, readIndex } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const DONE_STATUSES = ['done', 'done_with_blocked_tasks', 'verified', 'verify_stuck']

/** Convert a JSON value to a display string with a fallback for nullish values. */
function textOf(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string') return value
  return value === '' ? fallback : pyStr(value)
}

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

/** Check the pc-plan gate.
 * @param root - parameter.
 * @param doneMin - parameter.
 * @param platform - parameter.
 * @returns Record<string, unknown>.
 */
export function checkGate(root: string, doneMin: number, platform = 'win'): Record<string, unknown> {
  const result: Record<string, unknown> = { ok: true, stats: {}, issues: [] }
  const stats = result.stats as Record<string, unknown>
  const issues = result.issues as string[]
  stats.platform = platform

  const batch = currentBatch(root)
  if (!batch) {
    result.ok = false
    issues.push('无编码批次目录（先执行 /yxspec:swe-coding-do 生成 coding-YYYYMMDD-NNN/）')
    return result
  }
  const bdir = join('project', 'tasks', `coding-${batch}`)
  const pcdir = join(bdir, 'verify-pc')
  result.batch_dir = bdir
  result.pc_dir = pcdir
  stats.batch = batch

  const indexFile = join(bdir, 'coding-plan-index.md')
  if (!isFile(resolve(root, indexFile))) {
    result.ok = false
    issues.push(`前置产物缺失：无 ${indexFile}（先执行 /yxspec:swe-coding-do）`)
    return result
  }

  const data = readIndex(resolve(root, indexFile))
  const modules = Array.isArray(data.modules) ? data.modules : []
  const byStatus: Record<string, string[]> = {}
  for (const module of modules) {
    if (!isRecord(module)) continue
    const mid = textOf(module.module_id, '?')
    const status = textOf(module.status, 'unknown')
    const bucket = byStatus[status] ?? []
    bucket.push(mid)
    byStatus[status] = bucket
  }
  stats.modules_by_status = byStatus
  const doneIds = DONE_STATUSES.flatMap(status => byStatus[status] ?? [])
  stats.done_count = doneIds.length
  stats.done_modules = doneIds
  stats.project_path = data.project_path
  if (doneIds.length < doneMin) {
    result.ok = false
    issues.push(`done 模块数不足：${doneIds.length} < ${doneMin}（先执行 /yxspec:swe-coding-do）`)
    return result
  }

  const reviewDir = resolve(root, 'project', 'tasks', 'coding-do')
  let reviews: string[] = []
  try {
    reviews = readdirSync(reviewDir)
      .filter(name => /^review-swe_coding-.*\.md$/.test(name))
      .sort()
      .map(name => join(reviewDir, name))
  } catch (_error) {
    // Missing review directory means no review artifacts exist.
  }
  if (reviews.length > 0) {
    const latest = reviews.at(-1) ?? ''
    const text = readFileSync(latest, 'utf8')
    const vm = /^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)/m.exec(text)
      ?? /^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**/m.exec(text)
    const verdict = vm ? (vm[1] ?? '').trim().toLowerCase() : 'other'
    stats.review_swe_coding = { file: basename(latest), verdict }
  } else {
    stats.review_swe_coding = { file: null, verdict: 'absent' }
  }

  stats.plan_glob = join(bdir, 'plans', '*.md')
  return result
}

/** Model-facing description of the pc-plan gate. */
export const description = 'Check the verify-pc plan gate: active batch, coding-plan-index.md '
  + 'done count, and soft-read review-swe_coding verdict; prints JSON and exits 2 on BLOCK.'

/** Operation parameters mirroring the original `vp-plan-spawn.py` CLI flags. */
export const parameters = {
  stage: {
    type: 'string',
    enum: ['plan'],
    required: true,
    description: 'Gate stage (fixed plan).',
  },
  root: {
    type: 'string',
    description: 'Workspace root used to scan batches; defaults to the workspace root.',
  },
  platform: {
    type: 'string',
    enum: ['win', 'linux'],
    description: 'Target platform; defaults to win.',
  },
  doneMin: {
    type: 'integer',
    required: true,
    description: 'Minimum number of done modules.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the pc-plan gate through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and JSON output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const result = checkGate(root, args.doneMin, args.platform ?? 'win')
  return {
    exitCode: result.ok === true ? 0 : 2,
    output: JSON.stringify(result, null, 2),
    data: result,
  }
}
