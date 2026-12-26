/**
 * PRD dispatch watchdog: register inflight workers, mark completions/failures,
 * detect stalls, and reap stalled workers with a bounded per-batch redispatch
 * ledger persisted in `.spawn/prd/watchdog.json`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-watchdog
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  isRecord,
  nowTimestamp,
  pyRepr,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import { DEFAULTS, get as configGet, takeDecodeNotices } from './prd-config.ts'
import {
  LockTimeoutError,
  READ_RETRY_SEC,
  ageSeconds,
  atomicReplace,
  envelope,
  envelopeResult,
  fieldOrNull,
  fsErrorCode,
  isFsError,
  prettyJson,
  pythonErrorName,
  readUtf8Strict,
  runCli,
  sleepSync,
  unknownCommandFailure,
  withFileLock,
} from './flow-common.ts'

/** Workspace-relative watchdog state file path. */
export const WATCH_REL = join('.spawn', 'prd', 'watchdog.json')

/** Workspace-relative watchdog lock file path. */
export const LOCK_REL = join('.spawn', 'prd', 'watchdog.lock')

const LOCK_WAIT_SEC = 3.0
const LOCK_POLL_SEC = 0.02
const LOCK_STALE_SEC = 10.0

/** Error for an existing watchdog state file that is corrupt or unreadable. */
export class WatchdogReadError extends Error {
  /**
   * Create a watchdog read error.
   * @param message - failure detail.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WatchdogReadError'
  }
}

function watchdogPath(root: string): string {
  return join(root, WATCH_REL)
}

function lockPath(root: string): string {
  return join(root, LOCK_REL)
}

/**
 * Read watchdog state; missing files yield an empty state, while corrupt or
 * unreadable files fail closed.
 * @param root - workspace root.
 * @returns watchdog state record.
 * @throws {@link WatchdogReadError} when an existing state file cannot be used.
 */
export function readWatchdog(root: string): JsonRecord {
  const path = watchdogPath(root)
  let last: unknown = new Error('unknown error')
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let text: string
    try {
      text = readUtf8Strict(path)
    } catch (error) {
      const code = fsErrorCode(error)
      if (code === 'ENOENT') {
        return { schema: 'yxspec-prd-watchdog/v1', updated_at: nowTimestamp(), workers: {} }
      }
      if (code === undefined && error instanceof TypeError) {
        throw new WatchdogReadError(
          `WATCHDOG_CORRUPT: ${path} 无法解析（${errorMessage(error)}），拒绝按空状态继续`
          + '（否则在飞派发记录被清零、停摆检测静默失明）；请人工确认后删除该文件重建',
        )
      }
      last = error
      sleepSync(READ_RETRY_SEC * 1000 * (attempt + 1))
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new WatchdogReadError(
        `WATCHDOG_CORRUPT: ${path} 无法解析（${errorMessage(error)}），拒绝按空状态继续`
        + '（否则在飞派发记录被清零、停摆检测静默失明）；请人工确认后删除该文件重建',
      )
    }
    if (!isRecord(parsed)) {
      throw new WatchdogReadError(
        `WATCHDOG_CORRUPT: ${path} 不是 JSON 对象（${pyRepr(parsed)}），拒绝按空状态继续`,
      )
    }
    let workers = parsed.workers
    if (workers === undefined) {
      parsed.workers = {}
      workers = parsed.workers
    }
    if (!isRecord(workers)) {
      throw new WatchdogReadError(
        `WATCHDOG_CORRUPT: ${path} 的 workers 字段非对象，拒绝按空状态继续`,
      )
    }
    for (const [wid, record] of Object.entries(workers)) {
      if (!isRecord(record)) {
        throw new WatchdogReadError(
          `WATCHDOG_CORRUPT: ${path} 的 workers[${wid}] 非对象（${pyRepr(record)}），拒绝继续`,
        )
      }
    }
    return parsed
  }
  throw new WatchdogReadError(`WATCHDOG_UNREADABLE: ${path} 存在但读取失败（${errorMessage(last)}）`)
}

/**
 * Atomically write watchdog state while refreshing `updated_at`.
 * @param root - workspace root.
 * @param data - watchdog state record.
 */
export function writeWatchdog(root: string, data: JsonRecord): void {
  const path = watchdogPath(root)
  mkdirSync(dirname(path), { recursive: true })
  data.updated_at = nowTimestamp()
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, prettyJson(data), 'utf8')
  atomicReplace(tmp, path, 'WATCHDOG_WRITE_FAILED: 派发状态落盘失败')
}

function withWatchdogLock<T>(root: string, action: () => T): T {
  return withFileLock(
    lockPath(root),
    { waitSec: LOCK_WAIT_SEC, pollSec: LOCK_POLL_SEC, staleSec: LOCK_STALE_SEC },
    action,
  )
}

function asInt(value: unknown, fallback: number): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : Math.trunc(fallback)
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  }
  return Math.trunc(fallback)
}

function orEmpty(value: unknown): string {
  if (!pyTruthy(value)) return ''
  return typeof value === 'string' ? value : String(value)
}

/**
 * Compute the redispatch-budget ledger key for a worker batch or single worker.
 * @param batch - worker batch identifier, when present.
 * @param phase - worker phase.
 * @param wid - worker id.
 * @returns ledger key.
 */
export function budgetKey(batch: unknown, phase: unknown, wid: unknown): string {
  const text = (typeof batch === 'string' ? batch : orEmpty(batch)).trim()
  if (text.length > 0) return text
  return `__single__:${orEmpty(phase)}:${orEmpty(wid)}`
}

function ledgerOf(data: JsonRecord): JsonRecord {
  let ledger = data.batches
  if (ledger === undefined) {
    data.batches = {}
    ledger = data.batches
  }
  if (!isRecord(ledger)) {
    throw new WatchdogReadError('WATCHDOG_CORRUPT: batches 字段非对象，拒绝按空账本继续')
  }
  for (const [key, value] of Object.entries(ledger)) {
    if (!isRecord(value)) {
      throw new WatchdogReadError(
        `WATCHDOG_CORRUPT: batches[${key}] 非对象（${pyRepr(value)}），`
        + '拒绝继续（防止预算被静默重置）',
      )
    }
  }
  return ledger
}

function attemptOf(data: JsonRecord, key: string, fallback: unknown): number {
  const ledger = data.batches
  const record = isRecord(ledger) ? ledger[key] : undefined
  if (isRecord(record)) return asInt(record.attempt, asInt(fallback, 1))
  return asInt(fallback, 1)
}

function findWorkerRecord(data: JsonRecord, wid: string | null | undefined): JsonRecord | null {
  const workers = isRecord(data.workers) ? data.workers : {}
  const record = typeof wid === 'string' ? workers[wid] : undefined
  if (!isRecord(record) || Object.keys(record).length === 0) return null
  return record
}

function unknownWorker(wid: string | null | undefined): JsonRecord {
  return envelope(false, {}, [`WATCHDOG_UNKNOWN_WORKER: ${pyStr(wid ?? null)} 未登记`])
}

function watchdogConfig(root: string): JsonRecord {
  const raw = configGet('watchdog', root)
  return isRecord(raw) ? raw : {}
}

/**
 * Register or refresh one worker as inflight, seeding its budget ledger entry.
 * @param root - workspace root.
 * @param wid - worker id.
 * @param phase - worker phase override.
 * @param batch - batch override.
 * @param deadlineSec - optional stall deadline in seconds.
 * @param budgetKeyOverride - explicit budget lineage key.
 * @returns register envelope.
 */
export function cmdRegister(
  root: string,
  wid: string,
  phase: string | undefined,
  batch: string | undefined,
  deadlineSec: unknown,
  budgetKeyOverride?: string,
): JsonRecord {
  return withWatchdogLock(root, () => {
    const data = readWatchdog(root)
    const cfg = watchdogConfig(root)
    const workers = isRecord(data.workers) ? data.workers : {}
    const existing = workers[wid]
    const record: JsonRecord = isRecord(existing) ? existing : {}
    const effectiveBatch = batch || orEmpty(record.batch)
    const phaseValue = phase || (Object.hasOwn(record, 'phase') ? record.phase : '')
    const override = typeof budgetKeyOverride === 'string' ? budgetKeyOverride.trim() : ''
    const key = override.length > 0 ? override : budgetKey(effectiveBatch, phaseValue, wid)
    const ledger = ledgerOf(data)
    let seeded = false
    if (!Object.hasOwn(ledger, key)) {
      const prevKey = Object.hasOwn(record, 'budget_key') ? record.budget_key : undefined
      const recordTruthy = Object.keys(record).length > 0
      const inherit = recordTruthy && (prevKey === undefined || prevKey === null || prevKey === key)
      const seed = inherit ? Math.max(1, asInt(record.attempt, 1)) : 1
      ledger[key] = { attempt: seed, batch: effectiveBatch, phase: phaseValue, seeded: true }
      seeded = true
    }
    const ledgerRecord = Object.hasOwn(ledger, key) ? ledger[key] : undefined
    const attempt = isRecord(ledgerRecord) ? asInt(ledgerRecord.attempt, 1) : 1
    const deadline = asInt(deadlineSec, 0) || asInt(cfg.stall_sec, DEFAULTS.watchdog.stall_sec)
    record.id = wid
    record.phase = phaseValue
    record.batch = effectiveBatch
    record.budget_key = key
    record.spawn_ts = nowTimestamp()
    record.deadline_sec = deadline
    record.status = 'inflight'
    record.attempt = attempt
    record.completed_at = ''
    record.reason = ''
    workers[wid] = record
    data.workers = workers
    writeWatchdog(root, data)
    return envelope(true, {
      id: wid,
      attempt: record.attempt,
      budget_key: key,
      ledger_seeded: seeded,
      spawn_ts: record.spawn_ts,
    })
  })
}

/**
 * Mark one registered worker as done or failed.
 * @param root - workspace root.
 * @param wid - worker id.
 * @param status - terminal status (`done` or `failed`).
 * @param reason - optional failure reason.
 * @returns completion envelope.
 */
export function cmdComplete(
  root: string,
  wid: string | null | undefined,
  status: string,
  reason: string | null | undefined,
): JsonRecord {
  return withWatchdogLock(root, () => {
    const data = readWatchdog(root)
    const record = findWorkerRecord(data, wid)
    if (record === null) return unknownWorker(wid)
    record.status = status
    record.completed_at = nowTimestamp()
    record.reason = reason || ''
    writeWatchdog(root, data)
    return envelope(true, { id: wid, status })
  })
}

/**
 * Inspect registered workers and report inflight, stalled, done, failed,
 * redispatch, and exhausted sets.
 * @param root - workspace root.
 * @param phase - optional phase filter.
 * @returns check envelope.
 */
export function cmdCheck(root: string, phase: string | null | undefined): JsonRecord {
  const data = readWatchdog(root)
  const cfg = watchdogConfig(root)
  const defaults = DEFAULTS.watchdog
  const stallSec = asInt(cfg.stall_sec, defaults.stall_sec)
  const maxRedispatch = Math.max(1, asInt(cfg.max_redispatch, defaults.max_redispatch))
  ledgerOf(data)
  const inflight: JsonRecord[] = []
  const stalled: JsonRecord[] = []
  const done: string[] = []
  const failed: string[] = []
  const workers = isRecord(data.workers) ? data.workers : {}
  const entries = Object.entries(workers).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0)
  for (const [wid, record] of entries) {
    if (!isRecord(record)) continue
    if (phase && record.phase !== phase) continue
    const status = record.status
    if (status === 'done') {
      done.push(wid)
    } else if (status === 'failed') {
      failed.push(wid)
    } else if (status === 'inflight' || status === 'redispatched') {
      const age = ageSeconds(record.spawn_ts)
      const limit = asInt(record.deadline_sec, 0) || stallSec
      const keyRaw = record.budget_key
      const key = pyTruthy(keyRaw)
        ? (typeof keyRaw === 'string' ? keyRaw : String(keyRaw))
        : budgetKey(record.batch, record.phase, wid)
      const fallback = Object.hasOwn(record, 'attempt') ? record.attempt : 1
      const attempt = attemptOf(data, key, fallback)
      const item: JsonRecord = {
        id: wid,
        batch: fieldOrNull(record, 'batch'),
        age_sec: age,
        deadline_sec: limit,
        attempt,
        budget_key: key,
      }
      if (age !== null && age > limit) {
        item.exhausted = attempt >= maxRedispatch
        stalled.push(item)
      } else {
        inflight.push(item)
      }
    }
  }
  const redispatch = stalled
    .filter(item => item.exhausted !== true)
    .map(item => pyStr(item.id))
  const exhausted = stalled
    .filter(item => item.exhausted === true)
    .map(item => pyStr(item.id))
  const stats: JsonRecord = {
    inflight,
    stalled,
    done,
    failed,
    redispatch,
    exhausted,
    stall_sec: stallSec,
    max_redispatch: maxRedispatch,
  }
  const issues: string[] = []
  if (redispatch.length > 0) {
    issues.push(`WATCHDOG_STALLED: ${redispatch.length} 个派发超时需补派: ${pyRepr(redispatch)}`)
  }
  if (exhausted.length > 0) {
    issues.push(
      `WATCHDOG_EXHAUSTED: ${exhausted.length} 个派发补派次数耗尽，转 escalated: ${pyRepr(exhausted)}`,
    )
  }
  return envelope(stalled.length === 0, stats, issues)
}

/**
 * Reap one stalled worker by consuming one redispatch from its budget ledger.
 * @param root - workspace root.
 * @param wid - worker id.
 * @returns reap envelope.
 */
export function cmdReap(root: string, wid: string | null | undefined): JsonRecord {
  return withWatchdogLock(root, () => {
    const data = readWatchdog(root)
    const cfg = watchdogConfig(root)
    const defaults = DEFAULTS.watchdog
    const maxRedispatch = Math.max(1, asInt(cfg.max_redispatch, defaults.max_redispatch))
    const record = findWorkerRecord(data, wid)
    if (record === null) return unknownWorker(wid)
    const keyRaw = record.budget_key
    const key = pyTruthy(keyRaw)
      ? (typeof keyRaw === 'string' ? keyRaw : String(keyRaw))
      : budgetKey(record.batch, record.phase, wid)
    const ledger = ledgerOf(data)
    const fallback = Object.hasOwn(record, 'attempt') ? record.attempt : 1
    const attempt = attemptOf(data, key, fallback)
    if (attempt >= maxRedispatch) {
      return envelope(false, {
        id: wid,
        batch: fieldOrNull(record, 'batch'),
        budget_key: key,
        attempt,
        max_redispatch: maxRedispatch,
      }, [
        `WATCHDOG_EXHAUSTED: ${key} 总派发次数 ${pyStr(attempt)} 已达上限 `
        + `max_redispatch=${pyStr(maxRedispatch)}（即最多补派 ${pyStr(maxRedispatch - 1)} 次），转 escalated`,
      ])
    }
    const nextBatch = pyTruthy(record.batch) ? record.batch : ''
    const nextPhase = pyTruthy(record.phase) ? record.phase : ''
    ledger[key] = { attempt: attempt + 1, batch: nextBatch, phase: nextPhase }
    record.status = 'redispatched'
    record.spawn_ts = nowTimestamp()
    record.attempt = attempt + 1
    writeWatchdog(root, data)
    return envelope(true, {
      id: wid,
      attempt: record.attempt,
      spawn_ts: record.spawn_ts,
    })
  })
}

const WATCHDOG_COMMANDS = ['register', 'complete', 'fail', 'check', 'reap'] as const

/** Model-facing description of the PRD dispatch watchdog tool. */
export const description = 'Track PRD dispatched workers, detect stalled dispatches, and reap them '
  + 'within the bounded per-batch redispatch budget.'

/** Operation parameters mirroring the original `prd_watchdog.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...WATCHDOG_COMMANDS],
    required: true,
    description: 'prd_watchdog subcommand to run.',
  },
  id: {
    type: 'string',
    description: 'Worker id (register / complete / fail / reap).',
  },
  phase: {
    type: 'string',
    description: 'Worker phase (register; optional phase filter for check).',
  },
  batch: {
    type: 'string',
    description: 'Worker batch id (register).',
  },
  budgetKey: {
    type: 'string',
    description: 'Explicit budget lineage key for redispatch (register; defaults to batch).',
  },
  deadlineSec: {
    type: 'integer',
    description: 'Stall deadline in seconds (register; defaults to watchdog.stall_sec).',
  },
  reason: {
    type: 'string',
    description: 'Failure reason (fail).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one prd_watchdog subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and envelope data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return runCli(args, ctx, '用法: prd_watchdog.py <register|complete|fail|check|reap> [args]', (command, root) => {
    if (command === 'register' && !args.id) {
      return { exitCode: 1, output: 'register 需要 --id <worker>\n' }
    }
    let result: JsonRecord
    try {
      switch (command) {
        case 'register':
          result = cmdRegister(root, args.id ?? '', args.phase, args.batch, args.deadlineSec, args.budgetKey)
          break
        case 'complete':
          result = cmdComplete(root, args.id ?? null, 'done', null)
          break
        case 'fail':
          result = cmdComplete(root, args.id ?? null, 'failed', args.reason ?? null)
          break
        case 'check':
          result = cmdCheck(root, args.phase ?? null)
          break
        case 'reap':
          result = cmdReap(root, args.id ?? null)
          break
        default:
          return unknownCommandFailure(command)
      }
    } catch (error) {
      if (error instanceof WatchdogReadError) {
        result = envelope(false, {}, [error.message])
      } else if (error instanceof LockTimeoutError) {
        result = envelope(false, {}, [
          `WATCHDOG_LOCK_TIMEOUT: 无法在 ${LOCK_WAIT_SEC.toFixed(1)}s 内取得 ${lockPath(root)}`
          + '（并发争用），请稍后重试',
        ])
      } else if (isFsError(error)
        || (error instanceof Error && error.message.startsWith('WATCHDOG_WRITE_FAILED'))) {
        result = envelope(false, {}, [errorMessage(error)])
      } else {
        result = envelope(false, {}, [
          `WATCHDOG_INTERNAL: ${pythonErrorName(error)}: ${errorMessage(error)}`,
        ])
      }
    }
    return envelopeResult(result, takeDecodeNotices())
  })
}

/** Alias of {@link cmdRegister} using the original script name. */
export const cmd_register = cmdRegister

/** Alias of {@link cmdComplete} using the original script name. */
export const cmd_complete = cmdComplete

/** Alias of {@link cmdCheck} using the original script name. */
export const cmd_check = cmdCheck

/** Alias of {@link cmdReap} using the original script name. */
export const cmd_reap = cmdReap

/** Alias of {@link budgetKey} using the original script name. */
export const budget_key = budgetKey
