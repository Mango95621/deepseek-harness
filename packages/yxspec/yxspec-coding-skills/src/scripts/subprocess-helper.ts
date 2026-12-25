/**
 * Child-process helper with an enforced timeout and UTF-8 output capture.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/subprocess-helper
 */

import { spawnSync } from 'node:child_process'

/** Timeout wrapper carrying the command vector and effective budget. */
export class SubprocessTimeoutError extends Error {
  /** Executed command vector. */
  readonly cmd: string[]
  /** Timeout in seconds. */
  readonly timeoutSeconds: number

  /**
   * Create a timeout error for a timed-out command.
   * @param cmd - executed command vector.
   * @param timeoutSeconds - effective timeout in seconds.
   */
  constructor(cmd: readonly string[], timeoutSeconds: number) {
    super(`subprocess timeout after ${timeoutSeconds}s: cmd=${pyListRepr(cmd)}`)
    this.name = 'SubprocessTimeoutError'
    this.cmd = [...cmd]
    this.timeoutSeconds = timeoutSeconds
  }
}

/** Fixed result fields for one timed command. */
export interface RunResult {
  /** Process exit code, or -1 when it did not finish normally. */
  rc: number
  /** Captured stdout decoded as UTF-8. */
  stdout: string
  /** Captured stderr decoded as UTF-8. */
  stderr: string
  /** Executed command vector. */
  cmd: string[]
  /** Effective timeout in seconds. */
  timeout: number
  /** Whether the timeout fired. */
  timedOut: boolean
}

/** Options for {@link runWithTimeout} and {@link runPythonSubprocess}. */
export interface RunOptions {
  /** Working directory; inherits the current one when omitted. */
  cwd?: string
  /** Environment passed to the child process. */
  env?: NodeJS.ProcessEnv
  /** Throw when the exit code is non-zero. */
  check?: boolean
  /** Text written to the child's stdin. */
  input?: string
  /** Python executable used by {@link runPythonSubprocess}. */
  python?: string
}

/** Python-style repr for a command list. */
function pyListRepr(values: readonly string[]): string {
  return `[${values.map(value => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`).join(', ')}]`
}

/**
 * Execute a command with a timeout budget.
 * @param cmd - command vector.
 * @param timeout - timeout in seconds; must be positive.
 * @param options - working directory, environment, check, input, and python options.
 * @returns the captured result.
 */
export function runWithTimeout(cmd: readonly string[], timeout = 60, options: RunOptions = {}): RunResult {
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`timeout must be > 0, got ${String(timeout)}`)
  }

  const vector = [...cmd]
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

  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  const run: RunResult = {
    rc: result.status ?? -1,
    stdout,
    stderr,
    cmd: vector,
    timeout,
    timedOut: false,
  }
  if (options.check === true && run.rc !== 0) {
    throw new Error(
      `subprocess failed rc=${run.rc}: cmd=${pyListRepr(vector)}\n`
      + `stdout=${stdout.slice(0, 500)}\nstderr=${stderr.slice(0, 500)}`,
    )
  }
  return run
}

/**
 * Execute a Python script and its arguments through the configured interpreter.
 * @param args - script path and arguments passed to the interpreter.
 * @param timeout - timeout in seconds.
 * @param options - working directory, environment, check, input, and python options.
 * @returns the captured result.
 */
export function runPythonSubprocess(args: readonly string[], timeout = 60, options: RunOptions = {}): RunResult {
  const python = options.python
    ?? process.env['YXSPEC_PYTHON']
    ?? process.env['PYTHON']
    ?? (process.platform === 'win32' ? 'python' : 'python3')
  return runWithTimeout([python, ...args], timeout, options)
}
