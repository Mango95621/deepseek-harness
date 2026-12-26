/**
 * Coding-plan step-8 collection checks: watchdog timeout decision, decision.json
 * schema validation, and failure-reason category extraction.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/collect-check
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const WATCHDOG_DEFAULTS: Record<string, number> = {
  plain_logic: 600,
  pp_user: 600,
  mixed: 1500,
  protocol: 2400,
}

const DECISION_REQUIRED = [
  'module_id', 'baseline_action_actual', 'protocol_related',
  'protocol_docs', 'swrs_coimpl', 'business_tasks', 'unresolved',
]

const FAILURE_CATEGORIES = new Set([
  'upstream_contract_missing', 'protocol_unresolved',
  'api_whitelist_drift', 'local_error',
])

/** Model-facing description of the coding-plan collection checks. */
export const description = 'Run the coding-plan step-8 collection checks: watchdog timeout, '
  + 'decision.json schema validation, or failure-reason category extraction.'

/** Operation parameters mirroring the original `collect_check.py` CLI flags. */
export const parameters = {
  check: {
    type: 'string',
    enum: ['watchdog', 'schema', 'category'],
    required: true,
    description: 'Check mode: watchdog, schema, or category.',
  },
  moduleId: {
    type: 'string',
    description: 'Module id for watchdog mode.',
  },
  spawnDir: {
    type: 'string',
    description: 'Spawn directory for watchdog mode.',
  },
  decisionFile: {
    type: 'string',
    description: 'decision.json path for schema/category mode.',
  },
  timeoutsFile: {
    type: 'string',
    description: 'Optional worker_timeouts.jsonl path for watchdog mode.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function checkWatchdog(spawnDirAbs: string, moduleId: string, timeoutsFileAbs: string | undefined): ScriptResult {
  const nowTs = Math.trunc(Date.now() / 1000)
  const decisionFile = join(spawnDirAbs, `${moduleId}.decision.json`)
  if (existsSync(decisionFile)) {
    return {
      exitCode: 0,
      output: JSON.stringify({
        module_id: moduleId,
        timeout: false,
        reason: 'decision.json landed (worker completed, watchdog deferred)',
        now_ts: nowTs,
      }, null, 2),
      data: { module_id: moduleId, timeout: false, now_ts: nowTs },
    }
  }
  let startTs = 0
  const timeoutsPath = timeoutsFileAbs ?? join(spawnDirAbs, 'worker_timeouts.jsonl')
  if (existsSync(timeoutsPath)) {
    try {
      const rows = readFileSync(timeoutsPath, 'utf8').split('\n')
        .filter(line => line.trim().length > 0)
        .map(line => asRecord(JSON.parse(line)))
      const matches = rows.filter(row => row.module_id === moduleId)
      if (matches.length > 0) startTs = Math.trunc(Number(matches[matches.length - 1]?.start_ts ?? 0))
    } catch (_error) {
      // Unreadable or malformed timeout rows fall back to no recorded start time.
      startTs = 0
    }
  }
  let moduleType = 'mixed'
  const paramsFile = join(spawnDirAbs, `${moduleId}.params.json`)
  if (existsSync(paramsFile)) {
    try {
      const type = asRecord(JSON.parse(readFileSync(paramsFile, 'utf8'))).module_type
      if (typeof type === 'string' && type.length > 0) moduleType = type
    } catch (_error) {
      // Malformed params keep the mixed module-type default.
      moduleType = 'mixed'
    }
  }
  const override: Record<string, string> = {}
  for (const item of (process.env.YXSPEC_PLAN_WATCHDOG_OVERRIDE ?? '').split(',')) {
    const separator = item.indexOf('=')
    if (separator > 0) override[item.slice(0, separator)] = item.slice(separator + 1)
  }
  const threshold = Number.parseInt(
    override[moduleType] ?? String(WATCHDOG_DEFAULTS[moduleType] ?? 1500),
    10,
  )
  const elapsed = startTs > 0 ? nowTs - startTs : 0
  const timeout = startTs > 0 && elapsed > threshold
  const payload = {
    module_id: moduleId,
    timeout,
    threshold,
    elapsed,
    start_ts: startTs,
    now_ts: nowTs,
  }
  return {
    exitCode: timeout ? 1 : 0,
    output: JSON.stringify(payload, null, 2),
    data: payload,
  }
}

function checkSchema(decisionFileAbs: string): ScriptResult {
  const decision = asRecord(JSON.parse(readFileSync(decisionFileAbs, 'utf8')))
  const missing = DECISION_REQUIRED.filter(key => !(key in decision))
  if (missing.length > 0) {
    const payload = { valid: false, missing, file: decisionFileAbs }
    return {
      exitCode: 1,
      output: JSON.stringify(payload),
      data: payload,
    }
  }
  const payload = { valid: true, module_id: decision.module_id ?? null }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

function checkCategory(decisionFileAbs: string): ScriptResult {
  const decision = asRecord(JSON.parse(readFileSync(decisionFileAbs, 'utf8')))
  const failureReason = asRecord(decision.failure_reason)
  let category = typeof failureReason.category === 'string' ? failureReason.category : 'local_error'
  if (!FAILURE_CATEGORIES.has(category)) category = 'local_error'
  return { exitCode: 0, output: category }
}

/**
 * Run one coding-plan collection check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation context.
 * @returns exit code, log output, and optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.check === 'watchdog') {
    if (!args.moduleId || !args.spawnDir) {
      return { exitCode: 2, output: '[error] watchdog 模式需要 --module-id 与 --spawn-dir' }
    }
    return checkWatchdog(
      resolve(ctx.cwd, args.spawnDir),
      args.moduleId,
      args.timeoutsFile ? resolve(ctx.cwd, args.timeoutsFile) : undefined,
    )
  }
  if (!args.decisionFile) {
    return { exitCode: 2, output: '[error] schema/category 模式需要 --decision-file' }
  }
  const decisionFileAbs = resolve(ctx.cwd, args.decisionFile)
  if (!existsSync(decisionFileAbs)) {
    return { exitCode: 2, output: `[error] decision_file 不存在: ${args.decisionFile}` }
  }
  if (args.check === 'schema') return checkSchema(decisionFileAbs)
  return checkCategory(decisionFileAbs)
}
