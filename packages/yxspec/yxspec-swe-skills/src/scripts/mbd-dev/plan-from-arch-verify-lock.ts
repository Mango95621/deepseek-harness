/**
 * Legacy cross-project MATLAB verification mutex lock (simple lock-age variant).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/plan-from-arch-verify-lock
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorCode, isRecord, pyJsonDumps, pyRepr, pyStr } from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Minutes after which a lock is treated as stale. */
export const STALE_MIN = 15
/** Poll interval in seconds while waiting. */
export const POLL_SEC = 1.0

/** Output sink receiving stdout/stderr lines. */
export type LockSink = (text: string, stream: 'stdout' | 'stderr') => void

/**
 * Expand a leading `~` and derive the lock path.
 * @param given - explicit path or null.
 * @returns lock path.
 */
export function lockPath(given?: string | null): string {
  let value = given ?? ''
  if (value.startsWith('~')) value = join(homedir(), value.slice(1))
  if (value) return value
  return join(homedir(), '.claude', 'tmp', 'slx_verify.lock')
}

/**
 * Read a lock file as JSON, returning null on failure.
 * @param path - lock path.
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

/** Whether a lock file is stale according to its timestamp or mtime. */
function isStale(path: string): boolean {
  const info = readLock(path)
  if (info === null) {
    try {
      if (Date.now() / 1000 - statSync(path).mtimeMs / 1000 > 30) return true
    } catch (_error) {
      // Missing/unreadable mtime is not stale.
    }
    return false
  }
  const ts = typeof info.ts === 'number' ? info.ts : 0
  return Date.now() / 1000 - ts > STALE_MIN * 60
}

/**
 * Acquire the lock, waiting until success (or failing open on filesystem errors).
 * @param path - lock path.
 * @param sink - output sink.
 * @returns true (always succeeds on lock-system errors to preserve legacy fail-open).
 */
export async function acquire(path: string, sink?: LockSink): Promise<boolean> {
  mkdirSync(dirname(path), { recursive: true })
  const me: JsonRecord = { pid: process.pid, ts: Date.now() / 1000 }
  const current = readLock(path)
  if (current !== null && current.pid === process.pid) return true
  for (;;) {
    try {
      const fd = openSync(path, 'wx')
      try {
        writeFileSync(fd, pyJsonDumps(me), 'utf8')
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        if (isStale(path)) {
          try {
            unlinkSync(path)
            continue
          } catch (_removeError) {
            // Another process may have removed or locked the stale file.
            void _removeError
          }
        }
      } else {
        sink?.('[verify_lock] 锁异常，予以放行（fail-open）', 'stderr')
        return true
      }
    }
    await delay(POLL_SEC * 1000)
  }
}

/**
 * Release the lock file.
 * @param path - lock path.
 * @param sink - output sink.
 * @returns true when released or already absent.
 */
export function release(path: string, sink?: LockSink): boolean {
  if (readLock(path) === null) {
    sink?.('[verify_lock] 无锁或锁不可读，无需释放', 'stdout')
    return true
  }
  try {
    unlinkSync(path)
    sink?.('[verify_lock] released', 'stdout')
    return true
  } catch (error) {
    sink?.(`[verify_lock] 释放失败：${pyRepr(String(error))}`, 'stderr')
    return false
  }
}

/**
 * Report lock status (0 free, 3 held, 2 broken).
 * @param path - lock path.
 * @param sink - output sink.
 * @returns exit code.
 */
export function status(path: string, sink?: LockSink): number {
  const info = readLock(path)
  if (info === null) {
    const exists = existsSync(path)
    sink?.(exists ? 'broken (unreadable)' : 'free', 'stdout')
    return exists ? 2 : 0
  }
  const ts = typeof info.ts === 'number' ? info.ts : 0
  const ageMinutes = (Date.now() / 1000 - ts) / 60
  sink?.(
    `held pid=${pyStr(info.pid)} ts=${pyStr(info.ts)} (${ageMinutes.toFixed(1)} min 前)`,
    'stdout',
  )
  return 3
}

/** Model-facing description of the legacy verification lock CLI. */
export const description = 'Acquire, release, or inspect the simple lock-age MATLAB verification mutex.'

/** Operation parameters mirroring the original `plan_from_arch_verify_lock.py` CLI. */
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
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the legacy verification lock CLI.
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
    const ok = await acquire(path, sink)
    return { exitCode: ok ? 0 : 2, output: lines.join('\n'), data: { ok, path } }
  }
  if (command === 'release') {
    const ok = release(path, sink)
    return { exitCode: ok ? 0 : 2, output: lines.join('\n'), data: { ok, path } }
  }
  const code = status(path, sink)
  return { exitCode: code, output: lines.join('\n'), data: { code, path } }
}
