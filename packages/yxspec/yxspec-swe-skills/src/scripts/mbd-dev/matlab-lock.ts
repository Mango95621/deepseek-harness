/**
 * MATLAB disk-writing call mutex wrapper built on the shared verify lock:
 * tokens, holder-pid liveness, bounded waiting, and fail-closed errors.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/matlab-lock
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pyRepr, pyStr } from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  acquire as acquireLock,
  lockPath as defaultLockPath,
  release as releaseLock,
  status as statusLock,
} from './verify-lock.ts'
import type { LockSink } from './verify-lock.ts'

/** Default machine-wide lock path. */
export const DEFAULT_LOCK = join(homedir(), '.claude', 'tmp', 'slx_verify.lock')
/** Minutes defining the stale window advertised in diagnostics. */
export const STALE_MIN = 15
/** Poll interval in seconds. */
export const POLL_SEC = 1.0
/** Lock-system error retry count retained for parity. */
export const ERR_RETRY = 5

/** Fail-closed error: lock acquisition could not be confirmed. */
export class LockUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LockUnavailable'
  }
}

/** Output sink for library diagnostics. */
export type MatlabLockSink = (text: string) => void

/** Default library sink: write lines to stderr like the Python implementation. */
function defaultErrorSink(text: string): void {
  process.stderr.write(`${text}\n`)
}

/**
 * Fallback status reader matching the embedded Python helper.
 * @param path - lock file path.
 * @param sink - optional diagnostic sink.
 * @returns exit code for the lock status.
 */
export function fallbackStatus(path: string, sink?: MatlabLockSink): number {
  const write = sink ?? defaultErrorSink
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const info: JsonRecord = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as JsonRecord
      : {}
    const tsValue = typeof info.ts === 'number' ? info.ts : 0
    const ageMinutes = (Date.now() / 1000 - tsValue) / 60
    write(`held ts=${pyStr(info.ts)} (${ageMinutes.toFixed(1)}min ago)`)
    return 3
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      write('free')
      return 0
    }
    write('broken')
    return 2
  }
}

/**
 * Read lock status via the shared verify-lock implementation.
 * @param lock - optional lock path.
 * @param sink - optional output sink.
 * @returns 0 free, 3 held, 2 corrupt.
 */
export function lockStatus(lock: string | null = null, sink?: MatlabLockSink): number {
  const path = lock ?? DEFAULT_LOCK
  const lines: string[] = []
  const code = statusLock(path, text => lines.push(text))
  for (const line of lines) (sink ?? defaultErrorSink)(line)
  return code
}

/** Collect output from the shared lock implementation. */
interface LockCallResult {
  code: number
  stdout: string
  stderr: string
}

/** Invoke the shared acquire with captured streams. */
async function invokeAcquire(
  path: string,
  maxBlock: number,
  token: string,
  holderPid: number,
): Promise<LockCallResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const sink: LockSink = (text, stream) => {
    if (stream === 'stdout') stdout.push(text)
    else stderr.push(text)
  }
  const code = await acquireLock(
    path,
    { maxBlock, token, holderPid, skipParentCheck: true },
    sink,
  )
  return { code, stdout: `${stdout.join('\n')}\n`, stderr: `${stderr.join('\n')}\n` }
}

/**
 * Acquire the MATLAB lock, polling until acquired or the wait timeout expires.
 * @param lock - optional lock path.
 * @param waitTimeout - total wait budget in seconds.
 * @param label - caller label for telemetry.
 * @param sink - warning sink (defaults to stderr).
 * @returns the ownership token.
 */
export async function acquire(
  lock: string | null = null,
  waitTimeout = 3600,
  label = '',
  sink?: MatlabLockSink,
): Promise<string> {
  const path = lock ?? DEFAULT_LOCK
  const write = sink ?? defaultErrorSink
  const deadline = Date.now() / 1000 + waitTimeout
  let lastLockWarn = ''
  const token = randomUUID().replace(/-/g, '').slice(0, 16)
  for (;;) {
    const remain = deadline - Date.now() / 1000
    const block = Math.min(60.0, Math.max(1.0, remain / 2), 15.0)
    const blockArg = Number(block.toFixed(0))
    const run = invokeAcquire(path, blockArg, token, process.pid)
    const raced = await Promise.race([
      run,
      delay((block + 10) * 1000).then(() => null),
    ])
    if (raced === null) {
      throw new LockUnavailable(
        `取锁调用未在 ${(block + 10).toFixed(0)}s 内返回（verify_lock acquire 无响应）`
        + ` label=${pyRepr(label)} lock=${path}`,
      )
    }
    const result = raced
    if (result.code === 0) {
      if (result.stderr.trim()) {
        write(`[matlab_lock] 转述: ${result.stderr.trim().replace(/\n/g, ' ')}`)
      }
      let got = ''
      for (const line of result.stdout.split(/\r?\n/)) {
        const marker = line.indexOf('token=')
        if (marker >= 0) {
          got = line.slice(marker + 'token='.length).trim()
          break
        }
      }
      return got || token
    }
    if (result.code === 4) {
      const warn = result.stderr.trim()
      if (warn && warn !== lastLockWarn) {
        write(`[matlab_lock] 转述: ${warn.replace(/\n/g, ' ')}`)
        lastLockWarn = warn
      }
      const waited = Date.now() / 1000 - (deadline - waitTimeout)
      write(`[matlab_lock] waiting ${pyStr(waited)}s label=${pyRepr(label)} lock=${path}`)
      if (Date.now() / 1000 > deadline) {
        throw new LockUnavailable(
          `acquire 超时（>${waitTimeout}s）label=${pyRepr(label)}；`
          + `锁侧最后警告：${lastLockWarn || '（无）'}。`
          + '两种可能：① 持有者确为**存活的长任务**（等待或降级）；'
          + '② 锁龄异常长而声明持有者仍存活（**可能 pid 复用**）'
          + '⇒ 此时应人工确认后用 verify_lock.py release --force 处置',
        )
      }
      continue
    }
    throw new LockUnavailable(
      `verify_lock acquire 失败 rc=${result.code} label=${pyRepr(label)}: `
      + `${result.stderr.trim().slice(0, 200)}`,
    )
  }
}

/**
 * Release the MATLAB lock token.
 * @param token - token written on acquire (empty releases unconditionally).
 * @param lock - optional lock path.
 * @param force - force release even if the token mismatches.
 * @param sink - output sink.
 * @returns true when released.
 */
export function release(
  token: string,
  lock: string | null = null,
  force = false,
  sink?: MatlabLockSink,
): boolean {
  const path = lock ?? DEFAULT_LOCK
  const lines: string[] = []
  const ok = releaseLock(path, token || null, force, text => lines.push(text))
  for (const line of lines) (sink ?? defaultErrorSink)(line)
  return ok
}

/**
 * Run work while holding the MATLAB lock, releasing on success or failure.
 * @param label - caller label for telemetry.
 * @param lock - optional lock path.
 * @param waitTimeout - total wait budget in seconds.
 * @param work - callback receiving the ownership token.
 * @param sink - warning sink.
 * @returns the callback result.
 */
export async function matlabLocked<T>(
  label: string,
  lock: string | null,
  waitTimeout: number,
  work: (token: string) => T | Promise<T>,
  sink?: MatlabLockSink,
): Promise<T> {
  const write = sink ?? defaultErrorSink
  let heldToken = ''
  const cleanup = (): void => {
    if (heldToken) {
      try {
        release(heldToken, lock, false, sink)
      } catch (_error) {
        // Exit cleanup is best-effort; the original swallowed release errors.
      }
    }
  }
  process.once('exit', cleanup)
  const token = await acquire(lock, waitTimeout, label, sink)
  heldToken = token
  write(`[matlab_lock] acquired label=${pyRepr(label)} token=${token.slice(0, 8)}…`)
  try {
    return await work(token)
  } finally {
    release(token, lock, false, sink)
    heldToken = ''
    process.removeListener('exit', cleanup)
    write(`[matlab_lock] released label=${pyRepr(label)}`)
  }
}

/** Model-facing description of the MATLAB lock CLI. */
export const description = 'Inspect, probe, or force-release the shared MATLAB disk-call lock.'

/** Operation parameters mirroring the original `matlab_lock.py` CLI self-checks. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['status', 'probe', 'release'],
    description: 'Self-check command (default status).',
  },
  force: {
    type: 'boolean',
    description: 'Force release of a residual lock.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the MATLAB lock CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured status.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const command = args.command ?? 'status'
  const envLock = process.env.VERIFY_LOCK
  const selected = envLock && envLock.length > 0 ? envLock : defaultLockPath(null)
  const lock = isAbsolute(selected) ? selected : resolve(ctx.cwd, selected)
  const lines: string[] = []
  const sink: MatlabLockSink = (text) => {
    lines.push(text)
  }
  try {
    if (command === 'status') {
      const code = lockStatus(lock, sink)
      return { exitCode: code, output: lines.join('\n'), data: { code, lock } }
    }
    if (command === 'probe') {
      const token = await acquire(lock, 5, 'probe', sink)
      const ok = release(token, lock, false, sink)
      lines.push(ok ? '[matlab_lock] probe OK' : '[matlab_lock] probe release FAIL')
      return { exitCode: ok ? 0 : 2, output: lines.join('\n'), data: { ok, lock } }
    }
    const ok = release('', lock, args.force ?? false, sink)
    return { exitCode: ok ? 0 : 2, output: lines.join('\n'), data: { ok, lock } }
  } catch (error) {
    if (error instanceof LockUnavailable) {
      return {
        exitCode: 3,
        output: `[matlab_lock] FAIL-CLOSED: ${error.message}`,
        data: { code: 3, lock },
      }
    }
    throw error
  }
}
