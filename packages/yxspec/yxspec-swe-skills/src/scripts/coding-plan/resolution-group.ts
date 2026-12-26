/**
 * Group pending unresolved items by `(module_id, topic category)` for the
 * interactive resolution view, ordering batch groups first.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/resolution-group
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isRecord, normalizePath } from '../../core/plan-io.ts'
import { readPendingFile } from './resolution-dialog.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One grouped batch of pending items. */
export interface GroupedPending {
  module_id: unknown
  category: string
  count: number
  items: unknown[]
}

/**
 * Group pending items by module id and topic category.
 * @param items - pending unresolved items.
 * @returns groups sorted by descending count then module id.
 */
export function groupPending(items: readonly unknown[]): GroupedPending[] {
  const groups = new Map<string, { moduleId: unknown; category: string; items: unknown[] }>()
  for (const item of items) {
    const record = isRecord(item) ? item : {}
    const mid = record.module_id ?? ''
    const topicRaw = record.topic ?? ''
    const topic = typeof topicRaw === 'string' ? topicRaw : String(topicRaw)
    const category = topic.includes(':')
      ? (topic.split(':')[0] ?? '').trim()
      : topic.slice(0, 30)
    const key = JSON.stringify([mid, category])
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, { moduleId: mid, category, items: [item] })
    else bucket.items.push(item)
  }
  const result: GroupedPending[] = []
  for (const group of groups.values()) {
    result.push({
      module_id: group.moduleId,
      category: group.category,
      count: group.items.length,
      items: group.items,
    })
  }
  result.sort((left, right) => {
    if (left.count !== right.count) return right.count - left.count
    const a = String(left.module_id)
    const b = String(right.module_id)
    return a < b ? -1 : a > b ? 1 : 0
  })
  return result
}

/** Model-facing description of the pending-group builder. */
export const description = 'Group resolution_pending.json items by module and topic category, '
  + 'ordering batch groups (count >= 2) first and writing resolution_grouped.json.'

/** Operation parameters mirroring the original `resolution_group.py` CLI flags. */
export const parameters = {
  pendingFile: {
    type: 'string',
    required: true,
    description: 'Path to resolution_pending.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for resolution_grouped.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Group pending resolutions and write the grouped JSON file.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and grouped payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const pendingRead = readPendingFile(args.pendingFile, ctx.cwd, normalizePath(args.pendingFile))
  if (!pendingRead.ok) {
    return { exitCode: pendingRead.exitCode, output: pendingRead.output }
  }
  const result = groupPending(pendingRead.items)
  const out = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(out), { recursive: true })
  const text = JSON.stringify(result, null, 2)
  writeFileSync(out, text, 'utf8')
  return { exitCode: 0, output: text, data: result }
}
