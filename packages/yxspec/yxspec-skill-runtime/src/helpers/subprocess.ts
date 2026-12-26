/**
 * Child-process execution with an enforced timeout and UTF-8 output capture.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/helpers/subprocess
 */

import { spawnSync } from 'node:child_process'

/** Timeout wrapper carrying the command and budget. */
export class SubprocessTimeoutError extends Error {
  /** Timeout budget in seconds. */
  readonly timeoutSeconds: number
  constructor(cmd: readonly string[], timeoutSeconds: number) {
    super(`subprocess timeout after ${timeoutSeconds}s: cmd=${JSON.stringify(cmd)}`)
    this.name = 'SubprocessTimeoutError'
    this.timeoutSeconds = timeoutSeconds
  }
}

/** Fixed result fields for one timed command. */
export interface RunResult {
  /** Process exit code, or -1 when it could not finish. */
  rc: number
  /** Captured stdout. */
  stdout: string
  /** Captured stderr. */
  stderr: string
  /** Executed command vector. */
  cmd: string[]
  /** Effective timeout in seconds. */
  timeout: number
  /** Whether the timeout fired. */
  timedOut: boolean
}

/** Options for {@link runWithTimeout}. */
export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  check?: boolean
  input?: string
}

/**
 * Execute a command with a timeout budget.
 * @param cmd - command vector.
 * @param timeout - timeout in seconds; must be positive.
 * @param options - cwd, env, check, and stdin options.
 * @returns the captured result.
 */
export function runWithTimeout(cmd: readonly string[], timeout = 60, options: RunOptions = {}): RunResult {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new RangeError(`timeout must be > 0, got ${String(timeout)}`)
  const vector = cmd.map(item => String(item))
  const result = spawnSync(vector[0] ?? '', vector.slice(1), {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: timeout * 1000,
    input: options.input,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) {
    const code = 'code' in result.error ? String(result.error.code) : ''
    if (code === 'ETIMEDOUT') throw new SubprocessTimeoutError(vector, timeout)
    throw result.error
  }
  const run: RunResult = {
    rc: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    cmd: vector,
    timeout,
    timedOut: false,
  }
  if (options.check === true && run.rc !== 0) {
    throw new Error(`subprocess failed rc=${run.rc}: cmd=${JSON.stringify(vector)}\nstdout=${run.stdout.slice(0, 500)}\nstderr=${run.stderr.slice(0, 500)}`)
  }
  return run
}
