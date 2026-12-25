/**
 * Record one step's structured metrics into the run-isolated step ledger.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/ledger-step
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { appendJsonl, ensureRun, localIsoSeconds } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SIGNALS = [
  'none', 'high_io', 'cpu_bound', 'high_duplication', 'retry_heavy',
  'copyback_overhead', 'low_balance', 'other',
] as const

/** Model-facing description of the step-metrics recorder. */
export const description = 'Append one structured step-metrics record to '
  + '<traceRoot>/<stage>/runs/<run>/metrics.jsonl and report which line landed.'

/** Operation parameters mirroring the original `ledger-step.py` CLI flags. */
export const parameters = {
  traceRoot: {
    type: 'string',
    required: true,
    description: 'Ledger root (project/traceability).',
  },
  stage: {
    type: 'string',
    required: true,
    description: 'Stage name.',
  },
  node: {
    type: 'string',
    required: true,
    description: 'Name of the step node.',
  },
  action: {
    type: 'string',
    required: true,
    description: 'Strategy/action identifier (<capability>/<impl>).',
  },
  summary: {
    type: 'string',
    required: true,
    description: 'One-line summary plus key counts.',
  },
  decision: {
    type: 'string',
    description: 'Chosen option or key parameter, when a real choice was made.',
  },
  decisionReason: {
    type: 'string',
    description: 'Reason for the decision.',
  },
  inputCount: {
    type: 'integer',
    description: 'Input scale (files/items).',
  },
  outputCount: {
    type: 'integer',
    description: 'Output scale.',
  },
  skipped: {
    type: 'integer',
    description: 'Skipped count.',
  },
  retry: {
    type: 'integer',
    description: 'Retry count.',
  },
  error: {
    type: 'integer',
    description: 'Error count.',
  },
  signal: {
    type: 'string',
    enum: SIGNALS,
    description: 'Optimization signal; omit for none.',
  },
  note: {
    type: 'string',
    description: 'Extra note about an anomaly or optimization lead.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the step-metrics recorder.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the printed line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const traceRoot = resolve(ctx.cwd, args.traceRoot)
  const run = ensureRun(traceRoot, args.stage)
  const runsDir = join(traceRoot, args.stage, 'runs')
  const record: Record<string, unknown> = {
    ts: localIsoSeconds(),
    run,
    node: args.node,
    action: args.action,
    event_summary: args.summary,
    input_count: args.inputCount ?? 0,
    output_count: args.outputCount ?? 0,
    skipped: args.skipped ?? 0,
    retry: args.retry ?? 0,
    error: args.error ?? 0,
    optimization_signal: args.signal ?? 'none',
  }
  if (args.decision !== undefined && args.decision.length > 0) record.decision = args.decision
  if (args.decisionReason !== undefined && args.decisionReason.length > 0) record.decision_reason = args.decisionReason
  if (args.note !== undefined && args.note.length > 0) record.note = args.note
  const outDir = join(runsDir, run)
  mkdirSync(outDir, { recursive: true })
  appendJsonl(join(outDir, 'metrics.jsonl'), record)
  return {
    exitCode: 0,
    output: `metrics 已记录：${args.node}（run=${run}）-> ${join(outDir, 'metrics.jsonl')}`,
  }
}
