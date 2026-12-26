/**
 * Split blocking unresolved items by proposed default: module-level blocking
 * items with a default are auto-accepted, while blocking_for_TASK-* items and
 * items without a default remain for manual resolution.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/blocking-split
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isRecord } from '../../core/plan-io.ts'
import type { YamlRecord } from '../../core/plan-io.ts'
import { applyDecisionCommand, readPendingFile } from './resolution-dialog.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Default plan directory passed to apply-decision for msgbus auto-fix. */
const DEFAULT_PLAN_DIR = 'project/tasks/coding-plan/'

/** Read a field with a default when absent. */
function field(record: YamlRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Coerce a JSON value into a CLI string argument. */
function argString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return String(value)
}

/** Model-facing description of blocking auto-split. */
export const description = 'Auto-resolve blocking unresolved items with a proposed default (except '
  + 'blocking_for_TASK-*) through resolution-dialog apply-decision and record remaining manual items.'

/** Operation parameters mirroring the original `blocking_split.py` CLI flags. */
export const parameters = {
  pendingFile: {
    type: 'string',
    required: true,
    description: 'resolution_pending.json produced by resolution_dialog scan-pending --json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for resolution_auto_result.json.',
  },
  planDir: {
    type: 'string',
    description: 'Plan directory used by apply-decision msgbus auto-fix '
      + '(default project/tasks/coding-plan/).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Split pending blocking items and apply auto-acceptable defaults.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pendingRead = readPendingFile(args.pendingFile, ctx.cwd, normalize(args.pendingFile))
  if (!pendingRead.ok) {
    return { exitCode: pendingRead.exitCode, output: pendingRead.output }
  }
  const items = pendingRead.items.filter(isRecord)

  const autoApplied: YamlRecord[] = []
  const noDefault: YamlRecord[] = []
  for (const item of items) {
    const sevRaw = field(item, 'severity', '') || ''
    const sev = typeof sevRaw === 'string' ? sevRaw : String(sevRaw)
    const proposedRaw = field(item, 'proposed_default', '') || ''
    const proposed = typeof proposedRaw === 'string' ? proposedRaw : String(proposedRaw)
    const hasDefault = proposed.trim() !== ''
    const isBlockingForTask = sev.startsWith('blocking_for_TASK')
    if (hasDefault && !isBlockingForTask) autoApplied.push(item)
    else noDefault.push(item)
  }

  const planDir = args.planDir ?? DEFAULT_PLAN_DIR
  const applied: YamlRecord[] = []
  const applyFailed: Array<Record<string, unknown>> = []
  for (const item of autoApplied) {
    const command = await applyDecisionCommand({
      planFile: argString(field(item, 'plan_file', '')),
      uId: argString(field(item, 'u_id', '')),
      decisionType: 'accept_default',
      decidedBy: 'auto',
      moduleId: argString(field(item, 'module_id', '')),
      planDir,
      cwd: ctx.cwd,
    })
    if (command.exitCode !== 0) {
      applyFailed.push({
        module_id: field(item, 'module_id', null),
        u_id: field(item, 'u_id', null),
        rc: command.exitCode,
      })
    } else {
      applied.push(item)
    }
  }

  const result = {
    auto_applied: applied.map(item => ({
      module_id: field(item, 'module_id', null),
      u_id: field(item, 'u_id', null),
    })),
    apply_failed: applyFailed,
    no_default: noDefault.map(item => ({
      module_id: field(item, 'module_id', ''),
      u_id: field(item, 'u_id', ''),
      topic: field(item, 'topic', ''),
      source_anchors: field(item, 'source_anchors', []),
      related_modules: field(item, 'related_modules', []),
    })),
  }
  const out = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(result, null, 2), 'utf8')
  const line = `[auto] accept_default 落盘 ${applied.length} 条；失败 ${applyFailed.length} 条；`
    + `无 default 保留 ${noDefault.length} 条`
  return { exitCode: applyFailed.length > 0 ? 1 : 0, output: line, data: result }
}
