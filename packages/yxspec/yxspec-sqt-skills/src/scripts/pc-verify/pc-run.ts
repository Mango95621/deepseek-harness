/**
 * PC process management: start, monitor, and stop PC Twins executables.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-run
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { delimiter, dirname } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { DEFAULT_TAIL_BYTES, scanCrash } from './crash-signature.ts'
import {
  isDir,
  isWindows,
  pyInt,
  pyJsonDumps,
  pyReadText,
  pyRound,
  pyStr,
  resolveFrom,
  sleepMs,
  sleepSeconds,
  spawnSyncCapture,
  which,
} from './pc-verify-shared.ts'

/** Default monitor duration in seconds (`VERIFY_S1_DURATION`). */
export const DEFAULT_S1_DURATION = (() => {
  const raw = process.env.VERIFY_S1_DURATION
  if (raw === undefined || raw === '') return 120
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? 120 : parsed
})()

/** Default monitor poll interval in seconds (`VERIFY_S1_CHECK_INTERVAL`). */
export const DEFAULT_S1_CHECK_INTERVAL = (() => {
  const raw = process.env.VERIFY_S1_CHECK_INTERVAL
  if (raw === undefined || raw === '') return 10
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? 10 : parsed
})()

/** Compatibility alias for the crash tail scan window. */
export const TAIL_SCAN_BYTES = DEFAULT_TAIL_BYTES

/** One captured backtrace frame. */
export interface BacktraceFrame {
  /** GDB frame number. */
  frame: number
  /** Function name. */
  function: string
  /** Source location when available. */
  location: string
}

/** Result of an automatic gdb backtrace attempt. */
export interface BacktraceResult {
  /** Whether gdb was found and invoked. */
  available: boolean
  /** Captured frames (frame 0 excluded). */
  frames: BacktraceFrame[]
  /** Error description when the attempt failed. */
  error: string | null
  /** Whether the trace came from a replay run rather than the crash scene. */
  replayed: boolean
}

/** Build the child process environment, adding the MinGW DLL directory on Windows. */
function buildRunEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (!isWindows()) return env
  let dllDir = process.env.PC_TWINS_DLL_DIR ?? ''
  if (!dllDir) {
    const gcc = which('gcc')
    if (gcc) dllDir = dirname(gcc)
  }
  if (dllDir && isDir(dllDir)) {
    env.PATH = dllDir + delimiter + (env.PATH ?? '')
  }
  return env
}

/** Extract the process exit code, mapping a terminating signal to a negative code. */
function processReturnCode(proc: ChildProcess): number | null {
  if (proc.exitCode !== null) return proc.exitCode
  if (proc.signalCode !== null) {
    const signalNumber = (osConstants.signals as Record<string, number | undefined>)[proc.signalCode]
    return signalNumber === undefined ? 0 : -signalNumber
  }
  return null
}

/**
 * Check whether a PID is alive.
 * @param pid - Process id.
 * @returns True when the process exists and is running.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (_error) {
    return false
  }
}

/**
 * Stop a process gracefully: SIGTERM / taskkill, then forced termination.
 * @param pid - Process id.
 * @returns True when the process is gone.
 */
export async function stopProcess(pid: number): Promise<boolean> {
  if (!pidAlive(pid)) return true
  if (isWindows()) {
    spawnSyncCapture('taskkill', ['/PID', String(pid)], { timeout: 10_000 })
    await sleepSeconds(2)
    if (pidAlive(pid)) {
      spawnSyncCapture('taskkill', ['/F', '/PID', String(pid)], { timeout: 10_000 })
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM')
    } catch (_error) {
      // The process may have exited between the liveness check and the signal.
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await sleepSeconds(0.1)
      if (!pidAlive(pid)) return true
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch (_error) {
      // Already gone; the final liveness check reports the result.
    }
  }
  await sleepSeconds(0.5)
  return !pidAlive(pid)
}

/**
 * Re-run an executable under gdb to capture a best-effort backtrace.
 * @param exePath - Executable path, or null/undefined when unavailable.
 * @param cwd - Working directory used to resolve relative paths.
 * @returns Backtrace attempt result; never throws.
 */
export function autoBacktrace(exePath: string | null | undefined, cwd = '.'): BacktraceResult {
  const base: BacktraceResult = { available: false, frames: [], error: null, replayed: true }
  if (!exePath) {
    base.error = 'no --exe'
    return base
  }
  try {
    const gdb = which('gdb')
    if (!gdb) {
      base.error = 'gdb not found'
      return base
    }
    const exeAbs = resolveFrom(cwd, exePath)
    base.available = true
    const proc = spawnSyncCapture(
      gdb,
      ['-batch', '-ex', 'run', '-ex', 'bt', '--args', exeAbs],
      {
        cwd: dirname(exeAbs) || '.',
        env: buildRunEnv(),
        timeout: 30_000,
      },
    )
    if (proc.error !== undefined) {
      base.error = `${proc.error.name}: ${proc.error.message}`
      return base
    }
    const output = proc.stdout + proc.stderr
    const frames: BacktraceFrame[] = []
    const frameRe = /#(\d+)\s+(0x[0-9a-f]+)\s+in\s+(\S+)\s*(.*?)(?:\n|$)/g
    for (const match of output.matchAll(frameRe)) {
      if (match[1] === '0') continue
      const rest = match[4] ?? ''
      const locationMatch = /at\s+(\S+:\d+)/.exec(rest)
      frames.push({
        frame: Number.parseInt(match[1] ?? '0', 10),
        function: match[3] ?? '',
        location: locationMatch?.[1] ?? '',
      })
      if (frames.length >= 3) break
    }
    base.frames = frames
    return base
  } catch (error) {
    base.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    return base
  }
}

/**
 * Scan the tail of a log for crash keywords.
 * @param logFile - Log file path, or null/undefined when unavailable.
 * @param tailBytes - Tail scan window; defaults to {@link TAIL_SCAN_BYTES}.
 * @param cwd - Working directory used to resolve relative paths.
 * @returns Legacy-compatible keyword/line hits.
 */
export function scanCrashKeywords(
  logFile: string | null | undefined,
  tailBytes?: number | null,
  cwd = '.',
): Array<{ keyword: string; line: string }> {
  if (!logFile) return []
  const path = resolveFrom(cwd, logFile)
  if (!existsSync(path)) return []
  const window = tailBytes === undefined || tailBytes === null ? DEFAULT_TAIL_BYTES : tailBytes
  let text: string
  try {
    text = pyReadText(path)
  } catch (_error) {
    return []
  }
  return scanCrash(text, window).map(hit => ({ keyword: hit.pattern, line: hit.line_text }))
}

/** Validate pid files contain an integer id like Python `int(f.read().strip())`. */
function readPidFile(pidFile: string): number | null {
  try {
    const raw = readFileSync(pidFile, 'utf8').trim()
    if (!/^[+-]?\d+$/.test(raw)) return null
    return pyInt(raw)
  } catch (_error) {
    return null
  }
}

/** Start a process and wait for readiness. */
async function cmdStart(
  args: { exe: string; logFile?: string; pidFile?: string; timeoutStart?: number; daemon?: boolean },
  ctx: ScriptContext,
): Promise<ScriptResult> {
  if (!args.logFile) {
    const payload = { status: 'error', reason: '缺少 --log-file' }
    return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
  }
  if (!existsSync(resolveFrom(ctx.cwd, args.exe))) {
    const payload = { status: 'error', reason: `可执行文件不存在: ${args.exe}` }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  const exeAbs = resolveFrom(ctx.cwd, args.exe)
  const logFile = resolveFrom(ctx.cwd, args.logFile)
  mkdirSync(dirname(logFile) || '.', { recursive: true })
  let logFd: number
  try {
    logFd = openSync(logFile, 'w')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const payload = { status: 'error', reason: `启动进程失败: ${message}` }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  let child: ChildProcess
  try {
    child = spawn(exeAbs, [], {
      cwd: dirname(exeAbs) || '.',
      env: buildRunEnv(),
      stdio: ['ignore', logFd, logFd],
    })
  } catch (error) {
    closeSync(logFd)
    const message = error instanceof Error ? error.message : String(error)
    const payload = { status: 'error', reason: `启动进程失败: ${message}` }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  const spawnError = await new Promise<Error | null>((resolvePromise) => {
    // Node emits `spawn` asynchronously; wait for either outcome before proceeding.
    child.once('spawn', () => { resolvePromise(null) })
    child.once('error', (error) => { resolvePromise(error) })
  })
  if (spawnError !== null) {
    closeSync(logFd)
    const payload = { status: 'error', reason: `启动进程失败: ${spawnError.message}` }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  const pid = child.pid
  if (pid === undefined) {
    closeSync(logFd)
    const payload = { status: 'error', reason: '启动进程失败: 未获得进程 PID' }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  if (args.pidFile) {
    try {
      writeFileSync(resolveFrom(ctx.cwd, args.pidFile), String(pid), 'utf8')
    } catch (_error) {
      // Match the original best-effort write; readiness still proceeds.
    }
  }
  const start = Date.now() / 1000
  const timeout = args.timeoutStart ?? 15
  let logClosed = false
  const closeLog = (): void => {
    if (logClosed) return
    logClosed = true
    try {
      closeSync(logFd)
    } catch (_error) {
      // Descriptor already closed.
    }
  }
  while (Date.now() / 1000 - start < timeout) {
    const returncode = processReturnCode(child)
    if (returncode !== null) {
      closeLog()
      const crashHits = scanCrashKeywords(logFile, undefined, ctx.cwd)
      const backtrace = autoBacktrace(args.exe, ctx.cwd)
      const payload = {
        status: 'crashed',
        pid,
        exit_code: returncode,
        crash_keywords: crashHits,
        backtrace,
        reason: `进程在 ${(Date.now() / 1000 - start).toFixed(1)}s 内退出，退出码 ${returncode}`,
      }
      return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
    }
    await sleepMs(500)
  }
  closeLog()
  const payload = {
    status: 'running',
    pid,
    pid_file: args.pidFile ?? null,
    elapsed: pyRound(Date.now() / 1000 - start, 1),
  }
  child.unref()
  return { exitCode: 0, output: pyJsonDumps(payload), data: payload }
}

/** Monitor an existing process for stability. */
async function cmdMonitor(
  args: {
    exe?: string
    logFile?: string
    pidFile?: string
    duration?: number
    checkInterval?: number
  },
  ctx: ScriptContext,
): Promise<ScriptResult> {
  if (!args.pidFile || !existsSync(resolveFrom(ctx.cwd, args.pidFile))) {
    const payload = { status: 'error', reason: `PID 文件不存在: ${pyStr(args.pidFile ?? null)}` }
    return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
  }
  const pid = readPidFile(resolveFrom(ctx.cwd, args.pidFile))
  if (pid === null) {
    const payload = { status: 'error', reason: `PID 文件无效: ${args.pidFile}` }
    return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
  }
  if (!pidAlive(pid)) {
    const crashHits = scanCrashKeywords(args.logFile, undefined, ctx.cwd)
    const backtrace = autoBacktrace(args.exe, ctx.cwd)
    const payload = {
      verdict: 'crashed',
      pid,
      crash_keywords: crashHits,
      backtrace,
      reason: '进程在监控开始前已退出',
      duration_s: 0,
    }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  const duration = args.duration ?? DEFAULT_S1_DURATION
  const checkInterval = args.checkInterval ?? DEFAULT_S1_CHECK_INTERVAL
  const start = Date.now() / 1000
  while (Date.now() / 1000 - start < duration) {
    const remaining = duration - (Date.now() / 1000 - start)
    await sleepSeconds(Math.min(checkInterval, remaining))
    if (!pidAlive(pid)) {
      const crashHits = scanCrashKeywords(args.logFile, undefined, ctx.cwd)
      const elapsed = Date.now() / 1000 - start
      const backtrace = autoBacktrace(args.exe, ctx.cwd)
      const payload = {
        verdict: 'unstable',
        pid,
        exit_during_monitor: true,
        backtrace,
        survived_s: pyRound(elapsed, 1),
        required_s: duration,
        crash_keywords: crashHits,
        reason: `进程在 ${elapsed.toFixed(1)}s 退出（需要 ${duration}s）`,
      }
      return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
    }
  }
  if (!pidAlive(pid)) {
    const crashHits = scanCrashKeywords(args.logFile, undefined, ctx.cwd)
    const payload = {
      verdict: 'unstable',
      pid,
      exit_after_last_poll: true,
      survived_s: pyRound(duration, 1),
      required_s: duration,
      crash_keywords: crashHits,
      reason: '进程在监控收口时已退出（最后 poll 后干净退出，无 fatal 关键字）',
    }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  const fatalHits = scanCrashKeywords(args.logFile, undefined, ctx.cwd)
  if (fatalHits.length > 0) {
    const payload = {
      verdict: 'unstable',
      pid,
      duration_s: duration,
      fatal_hits: fatalHits.length,
      crash_keywords: fatalHits,
      reason: `进程存活但日志尾部命中 ${fatalHits.length} 处 fatal 关键字`,
    }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
  const payload = { verdict: 'stable', pid, duration_s: duration, fatal_hits: 0 }
  return { exitCode: 0, output: pyJsonDumps(payload), data: payload }
}

/** Stop a process recorded in a PID file. */
async function cmdStop(args: { pidFile?: string }, ctx: ScriptContext): Promise<ScriptResult> {
  if (!args.pidFile || !existsSync(resolveFrom(ctx.cwd, args.pidFile))) {
    const payload = { status: 'error', reason: `PID 文件不存在: ${pyStr(args.pidFile ?? null)}` }
    return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
  }
  const pid = readPidFile(resolveFrom(ctx.cwd, args.pidFile))
  if (pid === null) {
    const payload = { status: 'error', reason: `PID 文件无效: ${args.pidFile}` }
    return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
  }
  if (!pidAlive(pid)) {
    const payload = { status: 'already_stopped', pid }
    return { exitCode: 0, output: pyJsonDumps(payload), data: payload }
  }
  const ok = await stopProcess(pid)
  const payload = { status: ok ? 'stopped' : 'force_killed', pid }
  return { exitCode: ok ? 0 : 1, output: pyJsonDumps(payload), data: payload }
}

/** Model-facing description of the PC process manager. */
export const description = 'Start, monitor, or stop a PC Twins executable with PID files, '
  + 'crash-keyword scanning, gdb backtraces, and JSON reports.'

/** Operation parameters mirroring the original `pc_run.py` CLI flags. */
export const parameters = {
  exe: {
    type: 'string',
    description: 'Executable path (start mode).',
  },
  logFile: {
    type: 'string',
    description: 'Log file path.',
  },
  pidFile: {
    type: 'string',
    description: 'PID file path.',
  },
  timeoutStart: {
    type: 'integer',
    description: 'Startup readiness timeout in seconds (default 15).',
  },
  daemon: {
    type: 'boolean',
    description: 'Return immediately after starting the process.',
  },
  monitor: {
    type: 'boolean',
    description: 'Monitor an existing process.',
  },
  duration: {
    type: 'integer',
    description: 'Monitor duration in seconds (default VERIFY_S1_DURATION or 120).',
  },
  checkInterval: {
    type: 'integer',
    description: 'Monitor poll interval in seconds (default VERIFY_S1_CHECK_INTERVAL or 10).',
  },
  stop: {
    type: 'boolean',
    description: 'Stop the process recorded in the PID file.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; all modes emit JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Dispatch the PC process management operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.stop) return cmdStop(args, ctx)
  if (args.monitor) return cmdMonitor(args, ctx)
  if (args.exe) return cmdStart({ ...args, exe: args.exe }, ctx)
  const usage = [
    'usage: pc_run.py [-h] [--exe EXE] [--log-file LOG_FILE] [--pid-file PID_FILE]',
    '                  [--timeout-start TIMEOUT_START] [--daemon] [--monitor]',
    '                  [--duration DURATION] [--check-interval CHECK_INTERVAL]',
    '                  [--stop] [--json]',
    '',
    'PC 进程管理',
  ].join('\n')
  return { exitCode: 2, output: usage }
}
