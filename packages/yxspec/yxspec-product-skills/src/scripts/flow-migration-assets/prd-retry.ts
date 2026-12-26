/**
 * PRD dispatch failure classification and deterministic exponential backoff
 * planning: classify spawn errors, compute per-attempt delays, and decide retry
 * versus escalation.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-retry
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  isRecord,
  pyRound,
  pySlice,
  pyStr,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import { get as configGet, takeDecodeNotices } from './prd-config.ts'
import {
  envelope,
  envelopeResult,
  getDefault,
  pyFloatStrict,
  pyIntStrict,
  runCli,
  sha256Hex,
  unknownCommandFailure,
} from './flow-common.ts'

/** Error classification kinds returned by {@link classify}. */
export type SpawnFailureKind = 'rate_limit' | 'transient' | 'fatal'

/** Regex matching rate-limit / quota failures. */
export const RATE_LIMIT_PAT = /(\b429\b|rate[\s_-]*limit|rate_limit|\b1302\b|quota|too many requests)/i

/** Regex matching transient transport / overload failures. */
export const TRANSIENT_PAT = new RegExp(
  '(timeout|timed out|ECONNRESET|ECONNABORTED|ETIMEDOUT|\\b50[23]\\b|overloaded|temporarily|'
  + 'connection reset|service unavailable)',
  'i',
)

/**
 * Classify one spawn failure message.
 * @param text - failure text.
 * @returns deterministic failure kind.
 */
export function classify(text: unknown): SpawnFailureKind {
  if (typeof text === 'string' && text.length > 0) {
    if (RATE_LIMIT_PAT.test(text)) return 'rate_limit'
    if (TRANSIENT_PAT.test(text)) return 'transient'
  }
  return 'fatal'
}

function spawnBackoffConfig(root: string): JsonRecord {
  const raw = configGet('spawn_backoff', root)
  return isRecord(raw) ? raw : {}
}

/**
 * Compute the deterministic jitter component for one backoff attempt.
 * @param delay - raw delay before jitter.
 * @param attempt - attempt number.
 * @param seed - caller-provided seed or falsy default.
 * @param ratio - jitter ratio.
 * @returns rounded jitter seconds.
 */
export function jitter(delay: number, attempt: number, seed: unknown, ratio: number): number {
  if (!ratio) return 0.0
  const seedText = seed === null || seed === undefined || seed === '' || seed === 0 || seed === false
    ? '0'
    : pyStr(seed)
  const digest = sha256Hex(`${attempt}:${seedText}`)
  const fraction = Number.parseInt(digest.slice(0, 8), 16) / 0xFFFFFFFF
  return pyRound(delay * ratio * fraction, 2)
}

/**
 * Compute the backoff plan for one attempt from workspace configuration.
 * @param root - workspace root.
 * @param attempt - attempt number (coerced to at least 1).
 * @param seed - optional deterministic jitter seed.
 * @returns backoff fields.
 */
export function backoff(root: string, attempt: number | string, seed?: unknown): JsonRecord {
  const cfg = spawnBackoffConfig(root)
  const base = pyFloatStrict(getDefault(cfg, 'base_sec', 15))
  const factor = pyFloatStrict(getDefault(cfg, 'factor', 2.0))
  const cap = pyFloatStrict(getDefault(cfg, 'max_sec', 300))
  const maxAttempts = pyIntStrict(getDefault(cfg, 'max_attempts', 5))
  const ratio = pyFloatStrict(getDefault(cfg, 'jitter_ratio', 0.2))
  const attemptNum = Math.max(1, pyIntStrict(attempt))
  const raw = Math.min(base * (factor ** (attemptNum - 1)), cap)
  const extra = jitter(raw, attemptNum, seed ?? 0, ratio)
  const retryAllowed = attemptNum < maxAttempts
  return {
    attempt: attemptNum,
    max_attempts: maxAttempts,
    delay_sec: pyRound(raw + extra, 2),
    base_sec: base,
    factor,
    max_sec: cap,
    jitter_ratio: ratio,
    retry_allowed: retryAllowed,
    next_attempt: retryAllowed ? attemptNum + 1 : null,
  }
}

/**
 * Build the classify subcommand envelope.
 * @param _root - workspace root (accepted for CLI parity; classification needs no config).
 * @param text - failure text.
 * @returns classify envelope.
 */
export function cmdClassify(_root: string, text: string | undefined): JsonRecord {
  const kind = classify(text)
  return envelope(
    kind !== 'fatal',
    { kind, text: pySlice(text ?? '', 0, 200) },
    kind !== 'fatal' ? [] : ['SPAWN_FATAL: 非限流/瞬时故障，禁止盲目重试，转 escalated'],
  )
}

/**
 * Build the backoff subcommand envelope.
 * @param root - workspace root.
 * @param attempt - attempt number.
 * @param seed - optional jitter seed.
 * @returns backoff envelope.
 */
export function cmdBackoff(root: string, attempt: number | string, seed?: unknown): JsonRecord {
  const info = backoff(root, attempt, seed)
  const retryAllowed = info.retry_allowed === true
  const issues = retryAllowed
    ? []
    : [`SPAWN_RETRY_EXHAUSTED: attempt=${pyStr(info.attempt)} 达上限 ${pyStr(info.max_attempts)}，转 escalated`]
  return envelope(retryAllowed, info, issues)
}

/**
 * Build the plan subcommand envelope.
 * @param root - workspace root.
 * @param text - failure text.
 * @param attempt - attempt number.
 * @param seed - optional jitter seed.
 * @returns plan envelope.
 */
export function cmdPlan(
  root: string,
  text: string | undefined,
  attempt: number | string,
  seed?: unknown,
): JsonRecord {
  const kind = classify(text)
  if (kind === 'fatal') {
    return envelope(false, { kind, action: 'escalate' }, ['SPAWN_FATAL: 非限流/瞬时故障，转 escalated'])
  }
  const info = backoff(root, attempt, seed)
  const retryAllowed = info.retry_allowed === true
  info.kind = kind
  info.action = retryAllowed ? 'retry' : 'escalate'
  const issues = retryAllowed
    ? []
    : [`SPAWN_RETRY_EXHAUSTED: attempt=${pyStr(info.attempt)} 达上限 ${pyStr(info.max_attempts)}，转 escalated`]
  return envelope(retryAllowed, info, issues)
}

const RETRY_COMMANDS = ['classify', 'backoff', 'plan'] as const

/** Model-facing description of the PRD retry planner tool. */
export const description = 'Classify PRD spawn failures as rate_limit, transient, or fatal, and '
  + 'compute deterministic backoff delays and retry/escalation plans.'

/** Operation parameters mirroring the original `prd_retry.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...RETRY_COMMANDS],
    required: true,
    description: 'prd_retry subcommand to run.',
  },
  text: {
    type: 'string',
    description: 'Spawn failure text to classify (classify / plan).',
  },
  attempt: {
    type: 'integer',
    description: 'Attempt number (backoff / plan; coerced to at least 1).',
  },
  seed: {
    type: 'string',
    description: 'Deterministic jitter seed (backoff / plan).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one prd_retry subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and envelope data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return runCli(args, ctx, '用法: prd_retry.py <classify|backoff|plan> [args]', (command, root) => {
    let result: JsonRecord
    switch (command) {
      case 'classify':
        result = cmdClassify(root, args.text)
        break
      case 'backoff':
        result = cmdBackoff(root, args.attempt ?? 1, args.seed)
        break
      case 'plan':
        result = cmdPlan(root, args.text, args.attempt ?? 1, args.seed)
        break
      default:
        return unknownCommandFailure(command)
    }
    return envelopeResult(result, takeDecodeNotices())
  })
}

/** Alias of {@link cmdClassify} using the original script name. */
export const cmd_classify = cmdClassify

/** Alias of {@link cmdBackoff} using the original script name. */
export const cmd_backoff = cmdBackoff

/** Alias of {@link cmdPlan} using the original script name. */
export const cmd_plan = cmdPlan
