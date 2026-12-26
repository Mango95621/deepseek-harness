/**
 * LogviewCmd.exe lifecycle manager with a background watchdog, log rotation,
 * decode-symbol synchronization, and PID bookkeeping.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/cat-log
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_DEVICE_CONFIG,
  errorMessage,
  findDeviceConfigTemplate,
  formatCompactStamp,
  formatHms,
  isDirectory,
  isFile,
  isRecord,
  pyFloatStr,
  pyList,
  pyStr,
  pyTruthy,
  readTextUtf8,
  runCommand,
  sleep,
  spawnProcessReady,
  splitLines,
  statOrNull,
} from './common.ts'
import type { JsonObject } from './common.ts'
import { PortDetectionError, detectPorts } from './port-detector.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Polling/rotation constants carried over from the Python watchdog. */
const FSYNC_INTERVAL = 1.0
const RECONNECT_WAIT = 6.0
const ROTATE_BYTES = 10 * 1024 * 1024
const STALE_TIMEOUT = 120.0

/** Model-facing description of the logview lifecycle manager. */
export const description = 'Start, stop, or inspect the LogviewCmd.exe log collector with a background '
  + 'watchdog, COM port auto-detection, decode symbol sync, trace.txt rotation at 10MB, and reconnect markers.'

/** Operation parameters mirroring the original `cat_log.py` CLI flags. */
export const parameters = {
  start: {
    type: 'boolean',
    description: 'Start background collector with auto-reconnect watchdog.',
  },
  stop: {
    type: 'boolean',
    description: 'Stop collector and release COM port.',
  },
  status: {
    type: 'boolean',
    description: 'Show status (watchdog, LogviewCmd, reconnect count).',
  },
  daemon: {
    type: 'string',
    description: 'Internal daemon mode receiving the trace log file path.',
  },
  projectRoot: {
    type: 'string',
    description: 'Project root containing tools/device_config.json; defaults to the workspace root.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Resolved path set for one invocation. */
interface CatLogPaths {
  cwd: string
  projectRoot: string
  toolsDir: string
  toolCwd: string
  toolExe: string
  logDir: string
  pidFile: string
  logFile: string
  configPath: string
}

/** Build the path set from the workspace root and resolved project root. */
function pathsFor(cwd: string, projectRoot: string): CatLogPaths {
  const toolsDir = resolve(projectRoot, 'tools')
  const toolCwd = resolve(toolsDir, 'LogviewCmd')
  const logDir = resolve(projectRoot, 'logs')
  return {
    cwd,
    projectRoot,
    toolsDir,
    toolCwd,
    toolExe: resolve(toolCwd, 'LogviewCmd.exe'),
    logDir,
    pidFile: resolve(logDir, '.cat_log.pid'),
    logFile: resolve(logDir, 'trace.txt'),
    configPath: resolve(projectRoot, 'tools', 'device_config.json'),
  }
}

/** Locate the project root using the original candidate order. */
function findProjectRoot(cwd: string, explicit: string | undefined): string {
  const candidates: string[] = []
  if (explicit !== undefined && explicit.length > 0) candidates.push(resolve(cwd, explicit))
  candidates.push(resolve(cwd))
  let current = resolve(cwd)
  for (let index = 0; index < 6; index++) {
    if (isDirectory(resolve(current, 'project'))) {
      candidates.push(current)
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const candidate of candidates) {
    if (isDirectory(resolve(candidate, 'tools'))) return resolve(candidate)
  }
  return resolve(cwd)
}

/** Load device_config.json, initializing from the template when absent. */
function loadDeviceConfig(
  paths: CatLogPaths,
  out: string[],
): { config: JsonObject; configPath: string } | null {
  if (!isFile(paths.configPath)) {
    const template = findDeviceConfigTemplate(paths.projectRoot, paths.cwd)
    mkdirSync(dirname(paths.configPath), { recursive: true })
    if (template !== null) {
      copyFileSync(template, paths.configPath)
    } else {
      writeFileSync(paths.configPath, JSON.stringify(DEFAULT_DEVICE_CONFIG, null, 2), 'utf8')
    }
    out.push(`[INFO] 首次运行，已从 设备烧录技能 模板初始化: ${paths.configPath}`)
  }
  try {
    const parsed: unknown = JSON.parse(readTextUtf8(paths.configPath))
    if (!isRecord(parsed)) return null
    return { config: parsed, configPath: paths.configPath }
  } catch (error) {
    out.push(`[ERROR] 无法读取 device_config.json: ${errorMessage(error)}`)
    return null
  }
}

/** Determine the firmware directory segment for symbol lookup. */
function chipFirmwareDir(chipModel: string): string {
  const env = process.env['DEVICE_CHIP_FIRMWARE']
  if (env !== undefined && env.length > 0) return env
  return chipModel
}

/** Symbol source candidates keyed by destination file name. */
function symbolSources(chipFirmwareDirName: string): Record<string, string[]> {
  const fw = `project/source/sdk/osdrv/firmware/${chipFirmwareDirName}/build`
  return {
    'ap_loginfo.info': [
      `${fw}/app/ap_loginfo.info`,
      `${fw}/appbin/ap_loginfo.info`,
      `${fw}/bin/ap_loginfo.info`,
      `${fw}/loginfo/ap_loginfo.info`,
      'project/source/app_src/_build/ap_loginfo.info',
    ],
    'loginfo.info': [
      'project/source/sdk/osdrv/firmware/makepkg/allbins/loginfo.info',
      'project/source/sdk/osdrv/firmware/makepkg/XY_Develop_Download_Tool/Bin/loginfo.info',
    ],
  }
}

/** Copy latest decode symbols into Decode/<chip>/; return copied and missing names. */
function syncDecodeSymbols(paths: CatLogPaths, chipModel: string, out: string[]): [number, string[]] {
  const decodeDir = resolve(paths.toolCwd, 'Decode', chipModel)
  if (!isDirectory(decodeDir)) return [0, Object.keys(symbolSources(chipModel))]
  let copied = 0
  const missing: string[] = []
  for (const [sym, sources] of Object.entries(symbolSources(chipFirmwareDir(chipModel)))) {
    let source: string | null = null
    for (const rel of sources) {
      const candidate = resolve(paths.projectRoot, rel)
      if (isFile(candidate)) {
        source = candidate
        break
      }
    }
    if (source === null) {
      missing.push(sym)
      out.push(`[WARN] 符号源未找到: ${sym}（将沿用 Decode/<chip>/ 现有符号）`)
      continue
    }
    try {
      const destination = resolve(decodeDir, sym)
      const sourceStat = statOrNull(source)
      const destinationStat = statOrNull(destination)
      if (destinationStat === null || (sourceStat !== null && sourceStat.mtimeMs > destinationStat.mtimeMs)) {
        copyFileSync(source, destination)
        out.push(`[INFO] 符号已同步: ${sym} <- ${source}`)
      }
      copied += 1
    } catch (error) {
      out.push(`[WARN] 符号同步失败 ${sym}: ${errorMessage(error)}`)
      missing.push(sym)
    }
  }
  return [copied, missing]
}

/** Read the PID file, returning null when missing or malformed. */
function readPidFile(paths: CatLogPaths): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(readTextUtf8(paths.pidFile))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    // Missing or malformed PID files are treated as absent.
    return null
  }
}

/** Write the PID file, swallowing filesystem errors like the original. */
function writePidFile(paths: CatLogPaths, info: JsonObject): void {
  try {
    writeFileSync(paths.pidFile, JSON.stringify(info), 'utf8')
  } catch (_error) {
    // Best-effort PID bookkeeping.
  }
}

/** Check whether a PID is currently alive. */
function isPidAlive(pid: unknown): boolean {
  if (!pyTruthy(pid)) return false
  if (process.platform === 'win32') {
    const result = runCommand(['tasklist', '/FI', `PID eq ${pyStr(pid)}`, '/NH'], { timeoutSeconds: 5 })
    return result.stdout.includes(pyStr(pid))
  }
  try {
    process.kill(toIntPid(pid), 0)
    return true
  } catch (_error) {
    return false
  }
}

/** Convert a PID-like value to a numeric process id. */
function toIntPid(pid: unknown): number {
  if (typeof pid === 'number') return pid
  const parsed = Number.parseInt(String(pid), 10)
  return Number.isFinite(parsed) ? parsed : -1
}

/** Terminate a PID using taskkill on Windows or SIGTERM elsewhere. */
function killPid(pid: unknown, out: string[]): void {
  if (!pyTruthy(pid)) return
  try {
    if (process.platform === 'win32') {
      runCommand(['taskkill', '/F', '/PID', pyStr(pid)], { timeoutSeconds: 10 })
    } else {
      process.kill(toIntPid(pid), 'SIGTERM')
    }
  } catch (error) {
    out.push(`[WARN] kill PID ${pyStr(pid)}: ${errorMessage(error)}`)
  }
}

/** Rotate trace.txt to trace-YYMMDD-HHMMSS.txt when it reaches 10MB. */
function rotateIfNeeded(logFile: string): boolean {
  const stat = statOrNull(logFile)
  if (stat === null || !stat.isFile() || stat.size < ROTATE_BYTES) return false
  const backup = join(dirname(logFile), `trace-${formatCompactStamp()}.txt`)
  renameSync(logFile, backup)
  return true
}

/** Launch a detached background process with ignored stdio. */
async function popenHidden(command: string, args: readonly string[], cwd: string): Promise<ChildProcess> {
  const child = await spawnProcessReady(command, args, {
    cwd,
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  return child
}

/** Watchdog loop that keeps LogviewCmd running and rotates trace output. */
async function runDaemon(
  logFile: string,
  projectRoot: string,
  cwd: string,
  out: string[],
  signal?: AbortSignal,
): Promise<number> {
  const resolvedPaths = pathsFor(cwd, projectRoot)
  mkdirSync(resolvedPaths.logDir, { recursive: true })
  const loaded = loadDeviceConfig(resolvedPaths, out)
  if (loaded === null) {
    out.push('[ERROR] 无法加载 device_config.json，daemon 退出')
    return 3
  }
  const config = loaded.config
  const chipModel = pyStr(config['CHIP_MODEL'] || '')
  const logPort = config['LOG_PORT']
  if (!pyTruthy(logPort)) {
    out.push('[ERROR] device_config.json 未配置 LOG_PORT（port_detector 未探测到日志口），daemon 退出')
    out.push('[HINT] 请确认设备已连接，或手动在 tools/device_config.json 设置 LOG_PORT')
    return 3
  }
  out.push(`[INFO] CHIP_MODEL=${chipModel}  LOG_PORT=COM${pyStr(logPort)}`)
  try {
    syncDecodeSymbols(resolvedPaths, chipModel, out)
  } catch (error) {
    out.push(`[WARN] 符号同步异常（不阻断采集）: ${errorMessage(error)}`)
  }
  rotateIfNeeded(logFile)
  writeFileSync(logFile, Buffer.alloc(0))
  let restartCount = 0
  const logState: { fd: number | null } = { fd: null }
  let proc: ChildProcess | null = null
  const appendToLog = (text: string): void => {
    try {
      const fd = openSync(logFile, 'a')
      try {
        writeFileSync(fd, text, 'utf8')
      } finally {
        closeSync(fd)
      }
    } catch (_error) {
      // Log append failures must not break the watchdog.
      void _error
    }
  }
  const closeLog = (): void => {
    if (logState.fd === null) return
    try {
      closeSync(logState.fd)
    } catch (_error) {
      // Closing an already-closed descriptor is harmless.
    }
    logState.fd = null
  }
  const startTrace = async (): Promise<ChildProcess> => {
    closeLog()
    const fd = openSync(logFile, 'a')
    logState.fd = fd
    const extra: SpawnOptions = process.platform === 'win32'
      ? { windowsHide: true }
      : {}
    const child = await spawnProcessReady(resolvedPaths.toolExe, [chipModel, '0', pyStr(logPort)], {
      cwd: resolvedPaths.toolCwd,
      stdio: ['ignore', fd, fd],
      ...extra,
    })
    const info = readPidFile(resolvedPaths) ?? {}
    info['trace_pid'] = child.pid ?? null
    writePidFile(resolvedPaths, info)
    return child
  }
  try {
    while (true) {
      if (signal?.aborted) break
      proc = await startTrace()
      let lastSize = statOrNull(logFile)?.size ?? 0
      let lastActivity = Date.now() / 1000
      while (proc.exitCode === null && proc.signalCode === null) {
        await sleep(FSYNC_INTERVAL * 1000)
        if (signal?.aborted) {
          proc.kill()
          break
        }
        // LogviewCmd MessageBox auto-close is unavailable in the Node-only runtime.
        if (logState.fd !== null) {
          try {
            fsyncSync(logState.fd)
          } catch (_error) {
            // fsync is best-effort on append descriptors.
          }
        }
        const curSize = statOrNull(logFile)?.size ?? 0
        if (curSize > lastSize) {
          lastSize = curSize
          lastActivity = Date.now() / 1000
        } else if (Date.now() / 1000 - lastActivity > STALE_TIMEOUT) {
          const tsStale = formatHms()
          appendToLog(`\n[${tsStale}.000] [CAT_LOG][STALE] no new data for ${STALE_TIMEOUT.toFixed(0)}s, killing LogviewCmd to force reconnect\n`)
          proc.kill()
          break
        }
      }
      closeLog()
      restartCount += 1
      const ts = formatHms()
      rotateIfNeeded(logFile)
      const returnCode = proc.exitCode ?? -1
      const marker = `\n[${ts}.000] [CAT_LOG][RECONNECT]`
        + ` LogviewCmd exited (code ${returnCode}),`
        + ` restart #${restartCount}\n`
      appendToLog(marker)
      if (signal?.aborted) break
      await sleep(RECONNECT_WAIT * 1000)
    }
  } finally {
    closeLog()
    if (proc !== null && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill()
      } catch (_error) {
        // Process already gone.
      }
    }
  }
  return 0
}

/** Start the collector and its watch dog. */
async function cmdStart(paths: CatLogPaths, out: string[]): Promise<number> {
  if (!isFile(paths.toolExe)) {
    out.push(`[ERROR] Not found: ${paths.toolExe}`)
    return 3
  }
  mkdirSync(paths.logDir, { recursive: true })
  const loaded = loadDeviceConfig(paths, out)
  if (loaded === null) return 3
  let logPort: unknown
  try {
    const detected = detectPorts(loaded.config, loaded.configPath, { log: line => out.push(line) })
    logPort = detected.log ?? loaded.config['LOG_PORT']
  } catch (error) {
    if (error instanceof PortDetectionError) return 1
    out.push(`[WARN] 无法探测 LOG 口（${errorMessage(error)}），回退 config.LOG_PORT`)
    logPort = loaded.config['LOG_PORT']
  }
  if (!pyTruthy(logPort)) {
    out.push('[ERROR] 未探测到 LOG 口，无法启动采集')
    out.push('[HINT] 请确认设备已连接，或手动在 tools/device_config.json 设置 LOG_PORT')
    return 3
  }
  const chipModel = pyStr(loaded.config['CHIP_MODEL'] || '')
  const decodeDir = resolve(paths.toolCwd, 'Decode', chipModel)
  if (!isDirectory(decodeDir)) {
    out.push(`[ERROR] LogviewCmd 解码目录不存在: ${decodeDir}`)
    const decodeRoot = resolve(paths.toolCwd, 'Decode')
    const avail = isDirectory(decodeRoot)
      ? readdirSync(decodeRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
      : []
    out.push(`[HINT] CHIP_MODEL="${chipModel}" 不匹配 Decode/ 目录。可用: ${pyList(avail)}`)
    out.push('[HINT] 请把 <project_root>/tools/device_config.json 的 CHIP_MODEL 改为上述之一')
    return 3
  }
  out.push(`[INFO] CHIP_MODEL=${chipModel}  LOG_PORT=COM${pyStr(logPort)}`)

  if (existsSync(paths.pidFile)) {
    const info = readPidFile(paths)
    if (info !== null && isPidAlive(info['watchdog_pid'])) {
      out.push(`[INFO] Already running (watchdog PID ${pyStr(info['watchdog_pid'])})`)
      out.push(`[INFO] Log: ${paths.logFile}`)
      return 0
    }
    try {
      unlinkSync(paths.pidFile)
    } catch (_error) {
      // Missing PID file is already the desired state.
    }
  }

  const moduleUrl = import.meta.url
  const daemonScript = `import(${JSON.stringify(moduleUrl)}).then(async (mod) => {`
    + ` const result = await mod.run({ daemon: ${JSON.stringify(paths.logFile)}, projectRoot: ${JSON.stringify(paths.projectRoot)} }, { cwd: ${JSON.stringify(paths.cwd)} });`
    + ' process.exit(typeof result.exitCode === \'number\' ? result.exitCode : 0)'
    + ' }).catch((error) => { console.error(error); process.exit(1) })'
  let watchdog: ChildProcess
  try {
    watchdog = await popenHidden(process.execPath, ['--input-type=module', '-e', daemonScript], paths.cwd)
  } catch (error) {
    out.push(`[ERROR] Failed to start watchdog: ${errorMessage(error)}`)
    return 4
  }
  writePidFile(paths, {
    watchdog_pid: watchdog.pid ?? null,
    trace_pid: null,
    log_file: paths.logFile,
  })
  await sleep(1500)
  if (watchdog.exitCode !== null) {
    out.push(`[ERROR] Watchdog exited immediately (code ${watchdog.exitCode})`)
    try {
      unlinkSync(paths.pidFile)
    } catch (_error) {
      // PID file may already be removed.
    }
    return 4
  }
  const info = readPidFile(paths) ?? {}
  const tracePid = info['trace_pid']
  out.push('[OK] Started')
  out.push(`[INFO] Watchdog PID:   ${pyStr(watchdog.pid)}`)
  out.push(`[INFO] LogviewCmd PID: ${pyStr(tracePid)}`)
  out.push(`[INFO] Log: ${paths.logFile}`)
  out.push(`[INFO] fsync interval: ${pyFloatStr(FSYNC_INTERVAL)}s  Auto-reconnect: enabled  Rotate: ${Math.floor(ROTATE_BYTES / 1024 / 1024)}MB`)
  return 0
}

/** Stop the watchdog and collector. */
function cmdStop(paths: CatLogPaths, out: string[]): number {
  if (!existsSync(paths.pidFile)) {
    out.push('[INFO] Not running (no PID file)')
    return 0
  }
  const info = readPidFile(paths)
  if (info === null) {
    try {
      unlinkSync(paths.pidFile)
    } catch (_error) {
      // PID file already gone.
    }
    return 0
  }
  const watchdogPid = info['watchdog_pid']
  const tracePid = info['trace_pid']
  if (pyTruthy(watchdogPid) && isPidAlive(watchdogPid)) {
    killPid(watchdogPid, out)
    out.push(`[OK] Watchdog stopped (PID ${pyStr(watchdogPid)})`)
  } else {
    out.push('[INFO] Watchdog already stopped')
  }
  if (pyTruthy(tracePid) && isPidAlive(tracePid)) {
    killPid(tracePid, out)
    out.push(`[OK] LogviewCmd.exe stopped (PID ${pyStr(tracePid)})`)
  }
  try {
    unlinkSync(paths.pidFile)
  } catch (_error) {
    // PID file already gone.
  }
  return 0
}

/** List active and backup trace files. */
function listTraces(paths: CatLogPaths, out: string[]): void {
  if (!isDirectory(paths.logDir)) return
  const backups: Array<{ name: string; size: number; mtime: number }> = []
  let names: string[] = []
  try {
    names = readdirSync(paths.logDir)
  } catch (_error) {
    return
  }
  for (const name of names) {
    if (!/^trace-.*\.txt$/.test(name)) continue
    const stat = statOrNull(resolve(paths.logDir, name))
    if (stat === null) continue
    backups.push({ name, size: stat.size, mtime: stat.mtimeMs })
  }
  backups.sort((a, b) => b.mtime - a.mtime)
  const activeSize = existsSync(paths.logFile) ? `${(statOrNull(paths.logFile)?.size ?? 0).toLocaleString('en-US')}B` : 'N/A'
  out.push(`[INFO] trace.txt  ${activeSize}  [active]`)
  if (backups.length > 0) {
    out.push(`[INFO] Backups (${backups.length}):`)
    for (const backup of backups.slice(0, 5)) {
      out.push(`       ${backup.name}  (${backup.size.toLocaleString('en-US')}B)`)
    }
    if (backups.length > 5) out.push(`       ... and ${backups.length - 5} more`)
  }
}

/** Print collector status. */
function cmdStatus(paths: CatLogPaths, out: string[]): number {
  if (!existsSync(paths.pidFile)) {
    out.push('[INFO] Collector: STOPPED (no PID file)')
    listTraces(paths, out)
    return 0
  }
  const info = readPidFile(paths) ?? {}
  const watchdogPid = info['watchdog_pid']
  const tracePid = info['trace_pid']
  const watchdogAlive = isPidAlive(watchdogPid)
  const traceAlive = isPidAlive(tracePid)
  out.push(`[INFO] Watchdog:  ${watchdogAlive ? `RUNNING (PID ${pyStr(watchdogPid)})` : 'STOPPED'}`)
  out.push(`[INFO] LogviewCmd: ${traceAlive ? `RUNNING (PID ${pyStr(tracePid)})` : 'STOPPED/RESTARTING'}`)
  if (existsSync(paths.logFile)) {
    const stat = statOrNull(paths.logFile)
    if (stat !== null) {
      const age = Date.now() / 1000 - stat.mtimeMs / 1000
      const ageText = age < 60
        ? `${age.toFixed(0)}s ago`
        : `${(age / 60).toFixed(0)}m ago`
      let reconnects = 0
      let stales = 0
      let lines = 0
      try {
        const text = readTextUtf8(paths.logFile)
        for (const line of splitLines(text)) {
          lines += 1
          if (line.includes('[CAT_LOG][RECONNECT]')) reconnects += 1
          if (line.includes('[CAT_LOG][STALE]')) stales += 1
        }
      } catch (_error) {
        // Unreadable trace files still report size and timestamps.
        void _error
      }
      out.push(`[INFO] Log:     ${paths.logFile}`)
      out.push(`[INFO] Size:    ${stat.size.toLocaleString('en-US')}B  Lines: ${lines}  Updated: ${ageText}`)
      if (reconnects > 0 || stales > 0) {
        out.push(`[WARN] Auto-reconnect events: ${reconnects}  Stale-kill events: ${stales}`)
      } else {
        out.push('[INFO] Auto-reconnect events: 0  Stale-kill events: 0  (stable)')
      }
    }
  }
  listTraces(paths, out)
  return 0
}

/**
 * Run the LogviewCmd lifecycle command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed diagnostic lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const activeModes = [args.start === true, args.stop === true, args.status === true].filter(Boolean).length
  if (args.daemon === undefined && activeModes === 0) {
    return { exitCode: 2, output: 'error: one of the arguments --start --stop --status is required' }
  }
  if (activeModes > 1) {
    return { exitCode: 2, output: 'error: arguments --start --stop --status are mutually exclusive' }
  }
  const out: string[] = []
  const projectRoot = findProjectRoot(ctx.cwd, args.projectRoot)
  const paths = pathsFor(ctx.cwd, projectRoot)
  if (args.daemon !== undefined) {
    const logFile = resolve(ctx.cwd, args.daemon)
    const code = await runDaemon(logFile, projectRoot, ctx.cwd, out, ctx.signal)
    return { exitCode: code, output: out.join('\n') }
  }
  let code: number
  if (args.start === true) code = await cmdStart(paths, out)
  else if (args.stop === true) code = cmdStop(paths, out)
  else code = cmdStatus(paths, out)
  return { exitCode: code, output: out.join('\n') }
}
