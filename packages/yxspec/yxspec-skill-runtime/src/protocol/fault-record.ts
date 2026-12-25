/**
 * Record a skill-step failure into the run-isolated fault ledger.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/fault-record
 */

import { basename, join, resolve } from 'node:path'
import { appendFileSync, mkdirSync } from 'node:fs'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { ensureRun, localIsoSeconds } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Failure categories accepted by the fault ledger. */
export const CATEGORIES = [
  'gate_missing_input', 'exec_error', 'post_missing_output',
  'contract_mismatch', 'env_dep', 'prose_ambiguity', 'other',
] as const

/** Failure phases accepted by the fault ledger. */
export const PHASES = ['gate', 'execute', 'post', 'dispatch', 'other'] as const

/** Failure severities accepted by the fault ledger. */
export const SEVERITIES = ['block', 'warn'] as const

/** Model-facing description of the fault recorder. */
export const description = 'Record a step failure (phase, category, rc, repro, evidence) '
  + 'into <traceRoot>/<stage>/runs/<run>/faults.jsonl before stopping.'

/** Operation parameters mirroring the original `fault-capture.py record` flags. */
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
    description: 'Name of the step node where the failure occurred.',
  },
  phase: {
    type: 'string',
    enum: PHASES,
    required: true,
    description: 'Failure phase.',
  },
  category: {
    type: 'string',
    enum: CATEGORIES,
    required: true,
    description: 'Failure category.',
  },
  severity: {
    type: 'string',
    enum: SEVERITIES,
    description: 'block (default) stops the step; warn records a non-blocking anomaly.',
  },
  action: {
    type: 'string',
    description: 'Strategy/implementation identifier.',
  },
  rc: {
    type: 'integer',
    description: 'Failure exit code copied from the failed command.',
  },
  repro: {
    type: 'string',
    description: 'Replayable failing command line copied from the failure.',
  },
  evidence: {
    type: 'string',
    description: 'Error output or missing-path evidence, truncated to 800 characters.',
  },
  guess: {
    type: 'string',
    description: 'One-line agent guess at the cause.',
  },
  skillRoot: {
    type: 'string',
    description: 'Optional skill package root; when set, also record in <skillRoot>/faults/<run>.jsonl.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Record one failure.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const traceRoot = resolve(ctx.cwd, args.traceRoot)
  const run = ensureRun(traceRoot, args.stage)
  const record: Record<string, unknown> = {
    ts: localIsoSeconds(),
    run,
    stage: args.stage,
    node: args.node,
    severity: args.severity ?? 'block',
    phase: args.phase,
    category: args.category,
    action: args.action ?? '',
    rc: args.rc ?? null,
    repro: args.repro ?? '',
    evidence: (args.evidence ?? '').slice(0, 800),
  }
  if (args.guess !== undefined && args.guess.length > 0) record.guess = args.guess
  const dir = join(traceRoot, args.stage, 'runs', run)
  mkdirSync(dir, { recursive: true })
  const faultsPath = join(dir, 'faults.jsonl')
  appendFileSync(faultsPath, `${JSON.stringify(record)}\n`, 'utf8')
  const lines = [`fault 已记录：${args.node}/${args.phase}/${args.category}（severity=${String(record.severity)}）-> ${faultsPath}`]
  if (args.skillRoot !== undefined && args.skillRoot.length > 0) {
    const pack = resolve(ctx.cwd, args.skillRoot)
    const faultDir = join(pack, 'faults')
    mkdirSync(faultDir, { recursive: true })
    const packFile = join(faultDir, `${run}.jsonl`)
    const packRecord = { ...record, skill: basename(pack) }
    appendFileSync(packFile, `${JSON.stringify(packRecord)}\n`, 'utf8')
    lines.push(`fault 已随包记录：-> ${packFile}（teamai 管理的技能请在本会话内 teamai push）`)
  }
  return { exitCode: 0, output: lines.join('\n') }
}
