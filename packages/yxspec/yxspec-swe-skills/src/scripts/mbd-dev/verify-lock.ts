/**
 * Cross-project MATLAB verification mutex lock (A-tier) with token ownership,
 * holder-pid liveness probing, stale-lock takeover, and fail-closed semantics.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/verify-lock
 */

import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorCode,
  isDir,
  isRecord,
  pyJsonDumps,
  pyRepr,
  pyStr,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Minutes after which a lock without a declared holder is considered stale. */
export const STALE_MIN = 15
/** Poll interval in seconds while waiting for a held lock. */
export const POLL_SEC = 1.0
/** Minutes after which a live declared holder raises the stable long-hold warning. */
export const LONG_HOLD_MIN = 30

/** Output sink receiving the lines the Python script wrote to stdout/stderr. */
export type LockSink = (text: string, stream: 'stdout' | 'stderr') => void

/** Options for {@link acquire}. */
export interface AcquireOptions {
  /** Maximum seconds to wait before returning code 4 (null = wait forever). */
  maxBlock?: number | null
  /** Token stored in the lock file and echoed on success. */
  token?: string | null
  /** Declared long-lived holder pid; validated against the parent pid. */
  holderPid?: string | number | null
  /** Skip the parent-pid authorization check (used by in-process callers). */
  skipParentCheck?: boolean
}

/**
 * Expand a leading `~` and derive the lock file path.
 * @param given - explicit lock path or null.
 * @returns lock path.
 */
export function lockPath(given?: string | null): string {
  let value = given ?? ''
  if (value.startsWith('~')) value = join(homedir(), value.slice(1))
  if (value) return value
  return join(homedir(), '.claude', 'tmp', 'slx_verify.lock')
}

/**
 * Read a lock file as JSON, returning null when missing/corrupt.
 * @param path - lock file path.
 * @returns parsed record or null.
 */
export function readLock(path: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    return null
  }
}

/** Read a numeric timestamp field from a lock record. */
function lockTs(info: JsonRecord): number {
  const ts = info.ts
  if (typeof ts === 'number') return ts
  if (typeof ts === 'string') {
    const value = Number(ts)
    return Number.isFinite(value) ? value : 0
  }
  return 0
}

/**
 * Probe whether a declared long-lived holder pid is alive.
 * @param pid - holder pid value.
 * @returns true when alive (unknown values are conservatively treated as alive).
 */
export function pidAlive(pid: unknown): boolean {
  let numeric: number
  if (typeof pid === 'number' && Number.isInteger(pid)) numeric = pid
  else if (typeof pid === 'string' && /^-?\d+$/.test(pid.trim())) numeric = Number.parseInt(pid.trim(), 10)
  else return true
  if (numeric <= 0) return false
  if (isDir('/proc')) return existsSync(`/proc/${numeric}`)
  if (process.platform === 'win32') {
    try {
      const output = execFileSync('tasklist', ['/FI', `PID eq ${numeric}`, '/NH'], {
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      return new RegExp(`\\b${numeric}\\b`).test(output)
    } catch (_error) {
      return true
    }
  }
  try {
    process.kill(numeric, 0)
    return true
  } catch (error) {
    return errorCode(error) !== 'ESRCH'
  }
}

/**
 * Determine whether a lock file is stale and may be taken over.
 * @param path - lock file path.
 * @returns true when stale.
 */
export function isStale(path: string): boolean {
  const info = readLock(path)
  if (info === null) {
    try {
      if (Date.now() / 1000 - statSync(path).mtimeMs / 1000 > 30) return true
    } catch (_error) {
      // Missing/unreadable mtime cannot be proven stale.
    }
    return false
  }
  const holderPid = info.holder_pid
  if (holderPid !== null && holderPid !== undefined) {
    if (!pidAlive(holderPid)) return true
    return false
  }
  return Date.now() / 1000 - lockTs(info) > STALE_MIN * 60
}

/** Emit through an optional sink. */
function emit(sink: LockSink | undefined, text: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
  sink?.(text, stream)
}

/**
 * Acquire the verification lock.
 * @param path - lock file path.
 * @param options - wait/token/holder options.
 * @param sink - output sink.
 * @returns exit code: 0 acquired, 4 max-block expired, 2 parameter/lock-system error.
 */
export async function acquire(
  path: string,
  options: AcquireOptions = {},
  sink?: LockSink,
): Promise<number> {
  const maxBlock = options.maxBlock ?? null
  const token = options.token ?? null
  const holderPid = options.holderPid ?? null
  mkdirSync(dirname(path), { recursive: true })
  const me: JsonRecord = { pid: process.pid, ts: Date.now() / 1000 }
  if (token) me.token = token
  if (holderPid !== null && holderPid !== undefined && holderPid !== '') {
    const numeric = typeof holderPid === 'number'
      ? holderPid
      : Number.parseInt(String(holderPid), 10)
    if (!Number.isInteger(numeric)) {
      emit(sink, `[verify_lock] --holder-pid 非法: ${pyRepr(holderPid)}`, 'stderr')
      return 2
    }
    if (numeric <= 0) {
      emit(sink, `[verify_lock] --holder-pid 必须为正整数: ${pyRepr(holderPid)}`, 'stderr')
      return 2
    }
    if (!options.skipParentCheck && numeric !== process.ppid) {
      emit(
        sink,
        `[verify_lock] --holder-pid=${numeric} 与调用方 pid(${process.ppid}) 不一致，拒绝。\n`
        + '  说明：声明值必须等于【调用方自身】的 pid。\n'
        + '  经中间包装（shell 脚本/计划任务/IDE）或从 MSYS/Git Bash 直调时，\n'
        + '  两者处于不同 pid 编号域，会不一致 —— 此时请【省略 --holder-pid】，\n'
        + '  改走锁龄路径（docs/MULTI-PROJECT-CONCURRENCY-A.md 的既有用法）。',
        'stderr',
      )
      return 2
    }
    me.holder_pid = numeric
  }
  const current = readLock(path)
  if (
    current !== null
    && current.holder_pid !== null
    && current.holder_pid !== undefined
    && current.holder_pid === me.holder_pid
    && !isStale(path)
  ) {
    if (current.token) emit(sink, `token=${String(current.token)}`)
    return 0
  }
  const deadline = maxBlock === null ? null : Date.now() / 1000 + Math.max(0, maxBlock)
  for (;;) {
    let created = false
    try {
      const fd = openSync(path, 'wx')
      try {
        writeFileSync(fd, pyJsonDumps(me), 'utf8')
      } finally {
        closeSync(fd)
      }
      created = true
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        emit(
          sink,
          `[verify_lock] 锁系统异常，fail-closed 拒绝执行 MATLAB 落盘调用: ${pyRepr(String(error))}`,
          'stderr',
        )
        return 2
      }
    }
    if (created) {
      if (me.token) emit(sink, `token=${String(me.token)}`)
      return 0
    }
    if (isStale(path)) {
      if (readLock(path) === null) {
        emit(sink, `[verify_lock] ⚠️ 接管不可读(损坏)的锁文件: ${path}`, 'stderr')
      }
      try {
        unlinkSync(path)
        continue
      } catch (_error) {
        // A concurrent process may already have removed the stale lock.
        void _error
      }
    } else {
      const info = readLock(path) ?? {}
      const hp = info.holder_pid
      if (hp !== null && hp !== undefined && Date.now() / 1000 - lockTs(info) > LONG_HOLD_MIN * 60) {
        emit(
          sink,
          `[verify_lock] ⚠️⚠️ 该锁已持有超过 ${LONG_HOLD_MIN} 分钟，而声明的持有者(pid=${pyStr(hp)})仍存活：`
          + '可能是 **pid 复用**（原持有者已死、其 pid 被无关进程占用），也可能是真长任务。'
          + '**本锁不会被自动接管**；请人工确认后用 release --force 处置。',
          'stderr',
        )
      }
    }
    if (deadline !== null && Date.now() / 1000 >= deadline) {
      const held = readLock(path) ?? {}
      emit(
        sink,
        `busy pid=${pyStr(held.pid)} holder_pid=${pyStr(held.holder_pid)}`
        + `（--max-block=${String(maxBlock)}s 到期，锁仍被持有）`,
        'stderr',
      )
      return 4
    }
    await delay(POLL_SEC * 1000)
  }
}

/**
 * Release the verification lock.
 * @param path - lock file path.
 * @param token - optional token that must match the lock's token.
 * @param force - bypass token mismatch.
 * @param sink - output sink.
 * @returns true on success.
 */
export function release(
  path: string,
  token: string | null = null,
  force = false,
  sink?: LockSink,
): boolean {
  const info = readLock(path)
  if (info === null) {
    emit(sink, '[verify_lock] 无锁或锁不可读，无需释放')
    return true
  }
  if (!force && token && info.token && info.token !== token) {
    emit(sink, '[verify_lock] token 不匹配，拒绝释放（--force 可强制）', 'stderr')
    return false
  }
  try {
    unlinkSync(path)
    emit(sink, '[verify_lock] released')
    return true
  } catch (error) {
    emit(sink, `[verify_lock] 释放失败：${pyRepr(String(error))}`, 'stderr')
    return false
  }
}

/**
 * Report lock status.
 * @param path - lock file path.
 * @param sink - output sink.
 * @returns 0 free, 3 held, 2 broken/unreadable.
 */
export function status(path: string, sink?: LockSink): number {
  const info = readLock(path)
  if (info === null) {
    const exists = existsSync(path)
    emit(sink, exists ? 'broken (unreadable)' : 'free')
    return exists ? 2 : 0
  }
  const hp = info.holder_pid
  const alive = hp === null || hp === undefined ? 'n/a' : pidAlive(hp) ? 'yes' : 'no'
  const ageMinutes = (Date.now() / 1000 - lockTs(info)) / 60
  emit(
    sink,
    `held pid=${pyStr(info.pid)} holder_pid=${pyStr(hp)} ts=${pyStr(info.ts)} `
    + `(${ageMinutes.toFixed(1)} min 前) alive=${alive}`,
  )
  return 3
}

/** Model-facing description of the verification lock CLI. */
export const description = 'Acquire, release, or inspect the cross-project MATLAB verification mutex lock.'

/** Operation parameters mirroring the original `verify_lock.py` CLI commands and flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['acquire', 'release', 'status'],
    description: 'Lock command (default status).',
  },
  lock: {
    type: 'string',
    description: 'Lock file path override (default ~/.claude/tmp/slx_verify.lock).',
  },
  maxBlock: {
    type: 'number',
    description: 'Acquire-only wait limit in seconds; returns exit 4 when expired.',
  },
  token: {
    type: 'string',
    description: 'Ownership token written on acquire and checked on release.',
  },
  holderPid: {
    type: 'string',
    description: 'Declared long-lived holder pid; must equal the caller pid.',
  },
  force: {
    type: 'boolean',
    description: 'Release even when the token does not match.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the verification lock CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured status.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const selected = lockPath(args.lock ?? null)
  const path = isAbsolute(selected) ? selected : resolve(ctx.cwd, selected)
  const lines: string[] = []
  const sink: LockSink = (text) => {
    lines.push(text)
  }
  const command = args.command ?? 'status'
  if (command === 'acquire') {
    const code = await acquire(
      path,
      {
        maxBlock: args.maxBlock ?? null,
        token: args.token ?? null,
        holderPid: args.holderPid ?? null,
      },
      sink,
    )
    return { exitCode: code, output: lines.join('\n'), data: { code, path } }
  }
  if (command === 'release') {
    const ok = release(path, args.token ?? null, args.force ?? false, sink)
    return { exitCode: ok ? 0 : 2, output: lines.join('\n'), data: { ok, path } }
  }
  const code = status(path, sink)
  return { exitCode: code, output: lines.join('\n'), data: { code, path } }
}
