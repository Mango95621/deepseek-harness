/**
 * Presence-based PRD workspace lease: `.spawn/prd/lease.json` exists while a
 * session holds the workspace, guarded by an O_EXCL read-modify-write lock and
 * atomic replacement.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-lease
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  isRecord,
  nowTimestamp,
  pyRepr,
  pyStr,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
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

/** Workspace-relative lease file path. */
export const LEASE_REL = join('.spawn', 'prd', 'lease.json')

/** Workspace-relative read-modify-write lock file path. */
export const LOCK_REL = join('.spawn', 'prd', 'lease.lock')

const LOCK_WAIT_SEC = 3.0
const LOCK_POLL_SEC = 0.02
const LOCK_STALE_SEC = 10.0

/** Error for an existing lease file that cannot be read or parsed. */
export class LeaseStateError extends Error {
  /** Failure code such as `LEASE_CORRUPT` or `LEASE_UNREADABLE`. */
  readonly code: string

  /**
   * Create a lease state error.
   * @param code - failure code.
   * @param message - detail message.
   */
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'LeaseStateError'
    this.code = code
  }
}

function lockPath(root: string): string {
  return join(root, LOCK_REL)
}

function leasePath(root: string): string {
  return join(root, LEASE_REL)
}

/**
 * Build the default lease label `<host>:<pid>:<timestamp>`.
 * @returns default label.
 */
export function defaultLabel(): string {
  return `${hostname()}:${process.pid}:${nowTimestamp()}`
}

/**
 * Read the lease file.
 * @param root - workspace root.
 * @returns parsed lease record, or null when no lease file exists.
 * @throws {@link LeaseStateError} when an existing lease is corrupt or unreadable.
 */
export function readLock(root: string): JsonRecord | null {
  const path = leasePath(root)
  let last: unknown = new Error('unknown error')
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let raw: string
    try {
      raw = readUtf8Strict(path)
    } catch (error) {
      const code = fsErrorCode(error)
      if (code === 'ENOENT') return null
      if (code === undefined && error instanceof TypeError) {
        throw new LeaseStateError(
          'LEASE_CORRUPT',
          `锁文件存在但不是 UTF-8 文本（${errorMessage(error)}）；按「已占用」处理`,
        )
      }
      last = error
      sleepSync(READ_RETRY_SEC * 1000 * (attempt + 1))
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new LeaseStateError(
        'LEASE_CORRUPT',
        `锁文件存在但不是合法 JSON（${errorMessage(error)}）；按「已占用」处理`,
      )
    }
    if (!isRecord(parsed)) {
      throw new LeaseStateError(
        'LEASE_CORRUPT',
        `锁文件内容不是 JSON 对象（${pyRepr(parsed)}）；按「已占用」处理`,
      )
    }
    return parsed
  }
  throw new LeaseStateError(
    'LEASE_UNREADABLE',
    `锁文件存在但读取失败（${errorMessage(last)}）；按「已占用」处理`,
  )
}

/**
 * Atomically write the lease file through a same-directory temporary file.
 * @param root - workspace root.
 * @param lock - lease record to persist.
 */
export function writeLock(root: string, lock: JsonRecord): void {
  const path = leasePath(root)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, prettyJson(lock), 'utf8')
  atomicReplace(tmp, path, 'LEASE_WRITE_FAILED: 锁文件落盘失败')
}

/**
 * Render lease content into the JSON report fields.
 * @param root - workspace root.
 * @param lock - lease record, or null when there is no lease.
 * @returns report record with existence, holder, and age fields.
 */
export function describeLock(root: string, lock: JsonRecord | null): JsonRecord {
  const info: JsonRecord = {
    exists: lock !== null,
    label: null,
    host: null,
    pid: null,
    acquired_at: null,
    age_sec: null,
    corrupt: false,
    lock_file: leasePath(root),
  }
  if (lock === null) return info
  info.label = fieldOrNull(lock, 'label')
  info.host = fieldOrNull(lock, 'host')
  info.pid = fieldOrNull(lock, 'pid')
  info.acquired_at = fieldOrNull(lock, 'acquired_at')
  info.age_sec = ageSeconds(info.acquired_at)
  return info
}

function acquireLocked(root: string, label: string | undefined, takeover: boolean): JsonRecord {
  let current: JsonRecord | null
  let corruptNote: string | null
  try {
    current = readLock(root)
    corruptNote = null
  } catch (error) {
    if (!(error instanceof LeaseStateError)) throw error
    if (!takeover) {
      const info = describeLock(root, {})
      info.corrupt = true
      return envelope(false, info, [
        error.message,
        '确认无并发会话后，用 acquire --takeover 覆写锁（或 release 清除）',
      ])
    }
    current = null
    corruptNote = error.message
  }

  if (current !== null && !takeover) {
    const info = describeLock(root, current)
    return envelope(false, info, [
      `LEASE_HELD: workspace 锁已被占用（label=${pyStr(info.label)} host=${pyStr(info.host)} `
      + `pid=${pyStr(info.pid)} acquired_at=${pyStr(info.acquired_at)} age=${pyStr(info.age_sec)}s）；`
      + '请等待其释放，或由用户确认旧会话已退出后加 --takeover 接管。',
    ])
  }

  const issues: string[] = []
  if (corruptNote !== null) issues.push(corruptNote)
  if (current !== null && takeover) {
    const previous = describeLock(root, current)
    issues.push(
      `LEASE_TAKEOVER: 覆写既有锁（原 label=${pyStr(previous.label)} host=${pyStr(previous.host)} `
      + `pid=${pyStr(previous.pid)} acquired_at=${pyStr(previous.acquired_at)} `
      + `age=${pyStr(previous.age_sec)}s）`,
    )
  }
  const chosenLabel = label !== undefined && label !== '' ? label : defaultLabel()
  const newLock: JsonRecord = {
    schema: 'yxspec-prd-lease/v1',
    label: chosenLabel,
    host: hostname(),
    pid: process.pid,
    acquired_at: nowTimestamp(),
  }
  writeLock(root, newLock)
  return envelope(true, describeLock(root, newLock), issues)
}

/**
 * Acquire the workspace lease while holding the read-modify-write lock.
 * @param root - workspace root.
 * @param label - optional holder label.
 * @param takeover - whether to overwrite an existing lease.
 * @returns lease envelope.
 */
export function cmdAcquire(root: string, label: string | undefined, takeover: boolean): JsonRecord {
  try {
    return withFileLock(
      lockPath(root),
      { waitSec: LOCK_WAIT_SEC, pollSec: LOCK_POLL_SEC, staleSec: LOCK_STALE_SEC },
      () => acquireLocked(root, label, takeover),
    )
  } catch (error) {
    if (error instanceof LockTimeoutError) {
      return envelope(false, { lock: lockPath(root) }, [
        `LEASE_LOCK_TIMEOUT: 无法在 ${LOCK_WAIT_SEC.toFixed(1)}s 内取得互斥锁（并发争用），请稍后重试`,
      ])
    }
    if (error instanceof LeaseStateError || isFsError(error)
      || (error instanceof Error && error.message.startsWith('LEASE_WRITE_FAILED'))) {
      return envelope(false, { lock: lockPath(root) }, [errorMessage(error)])
    }
    throw error
  }
}

/**
 * Report the current lease; corruption is reported with `passed: true`.
 * @param root - workspace root.
 * @returns status envelope.
 */
export function cmdStatus(root: string): JsonRecord {
  try {
    const current = readLock(root)
    return envelope(true, describeLock(root, current))
  } catch (error) {
    if (!(error instanceof LeaseStateError)) throw error
    const info = describeLock(root, {})
    info.corrupt = true
    return envelope(true, info, [error.message])
  }
}

function releaseLocked(root: string): JsonRecord {
  const path = leasePath(root)
  const issues: string[] = []
  let current: JsonRecord | null = null
  try {
    current = readLock(root)
  } catch (error) {
    if (!(error instanceof LeaseStateError)) throw error
    current = null
    issues.push(error.message)
  }
  let removed = false
  if (existsSync(path)) {
    try {
      unlinkSync(path)
      removed = true
    } catch (error) {
      const code = fsErrorCode(error)
      if (code === 'ENOENT') {
        removed = false
      } else if (isFsError(error)) {
        return envelope(false, { lock_file: path, removed: false }, [
          `LEASE_RELEASE_FAILED: 删除锁文件失败（${errorMessage(error)}）`,
        ])
      } else {
        throw error
      }
    }
  }
  const releasedLabel = current !== null ? fieldOrNull(current, 'label') : null
  return envelope(true, { lock_file: path, removed, released_label: releasedLabel }, issues)
}

/**
 * Release the workspace lease idempotently while holding the lock.
 * @param root - workspace root.
 * @returns release envelope.
 */
export function cmdRelease(root: string): JsonRecord {
  try {
    return withFileLock(
      lockPath(root),
      { waitSec: LOCK_WAIT_SEC, pollSec: LOCK_POLL_SEC, staleSec: LOCK_STALE_SEC },
      () => releaseLocked(root),
    )
  } catch (error) {
    if (error instanceof LockTimeoutError) {
      return envelope(false, { lock: lockPath(root) }, [
        `LEASE_LOCK_TIMEOUT: 无法在 ${LOCK_WAIT_SEC.toFixed(1)}s 内取得互斥锁（并发争用），请稍后重试`,
      ])
    }
    if (error instanceof LeaseStateError || isFsError(error)) {
      return envelope(false, { lock: lockPath(root) }, [errorMessage(error)])
    }
    throw error
  }
}

const LEASE_COMMANDS = ['acquire', 'status', 'release'] as const

/** Model-facing description of the PRD workspace lease tool. */
export const description = 'Manage the presence-based PRD workspace lease at .spawn/prd/lease.json: '
  + 'acquire, inspect status, or release it.'

/** Operation parameters mirroring the original `prd_lease.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...LEASE_COMMANDS],
    required: true,
    description: 'prd_lease subcommand to run.',
  },
  label: {
    type: 'string',
    description: 'Lease holder label (acquire; defaults to host:pid:timestamp).',
  },
  takeover: {
    type: 'boolean',
    description: 'Overwrite an existing lease after user confirmation (acquire).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one prd_lease subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and envelope data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return runCli(args, ctx, '用法: prd_lease.py <acquire|status|release> [args]', (command, root) => {
    let result: JsonRecord
    try {
      switch (command) {
        case 'acquire':
          result = cmdAcquire(root, args.label, args.takeover === true)
          break
        case 'status':
          result = cmdStatus(root)
          break
        case 'release':
          result = cmdRelease(root)
          break
        default:
          return unknownCommandFailure(`${command}，支持: acquire / status / release`)
      }
    } catch (error) {
      result = envelope(false, { command }, [
        `LEASE_INTERNAL_ERROR: ${pythonErrorName(error)}: ${errorMessage(error)}`,
      ])
    }
    return envelopeResult(result)
  })
}

/** Alias of {@link cmdAcquire} using the original script name. */
export const cmd_acquire = cmdAcquire

/** Alias of {@link cmdStatus} using the original script name. */
export const cmd_status = cmdStatus

/** Alias of {@link cmdRelease} using the original script name. */
export const cmd_release = cmdRelease
