/**
 * UI position gate (U group) orchestrator: run the ui-autotune loop per screen,
 * aggregate deviations, offer live-dashboard serving, and dispatch show/tour/visualize modes.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-pos-gate
 */

import { spawn } from 'node:child_process'
import {
  copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { constants as osConstants } from 'node:os'
import type { Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  findProjectRoot as sharedFindProjectRoot,
  isDir,
  isFile,
  isRecord,
  isWindows,
  pyInt,
  pyJsonDumps,
  pyReadText,
  pyRound,
  pySplitLines,
  pyStr,
  pyTruthy,
  resolveFrom,
  shlexQuote,
  sleepMs,
  sleepSeconds,
  spawnSyncCapture,
  stripQuotes,
  wslPath as sharedWslPath,
} from './pc-verify-shared.ts'

const RESULT_RE = /RESULT\s+([A-Za-z_=0-9 ]+)/
const LOOP_ERROR_RE = /\[ui-autotune\]\s+ERROR:/

/** Default per-screen timeout in seconds (`VERIFY_POS_GATE_TIMEOUT`). */
export const DEFAULT_TIMEOUT = (() => {
  const raw = process.env.VERIFY_POS_GATE_TIMEOUT
  if (raw === undefined || raw === '') return 600
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? 600 : parsed
})()

/** Live dashboard status record. */
export interface DashboardStatus {
  /** `running` or `finished`. */
  state: string
  /** Final gate result. */
  result: string | null
  /** Final gate reason. */
  reason: string
  /** Total screens. */
  screens_total: number
  /** Converged screen count. */
  screens_converged: number
  /** Failed screen count. */
  screens_failed: number
  /** Per-screen status records. */
  screens: Array<Record<string, unknown>>
  /** Current running screen record. */
  current: Record<string, unknown> | null
  /** Start timestamp. */
  started_at: string | null
  /** Finish timestamp. */
  finished_at: string | null
}

/** Arguments for {@link runScreen}. */
export interface ScreenRunOptions {
  /** Optional dashboard status record. */
  status?: DashboardStatus | null
  /** Emit terminal progress lines. */
  progress?: boolean
  /** 1-based screen index for progress output. */
  index?: number
  /** Total screen count for progress output. */
  total?: number
  /** Show a real sim window during detection. */
  window?: boolean
  /** Forward loop output lines. */
  forward?: boolean
  /** Output line accumulator. */
  lines?: string[]
}

/** Options for the top-level position-gate run. */
export interface PosGateArgs {
  /** Project root override. */
  projectRoot?: string
  /** Screen subset. */
  screens?: string[]
  /** Per-screen timeout override. */
  timeout?: number
  /** Disable fixing. */
  noFix?: boolean
  /** Report output directory. */
  reportDir?: string
  /** Result JSON output path. */
  out?: string
  /** Emit JSON. */
  json?: boolean
  /** Disable progress lines. */
  noProgress?: boolean
  /** Live dashboard port. */
  serve?: number
  /** Visual demo mode. */
  show?: boolean
  /** Demo hold seconds. */
  hold?: number
  /** Real-window detection mode. */
  window?: boolean
  /** Delegate to detect-show visualization. */
  detectShow?: boolean
  /** Delegate to single-window tour. */
  tour?: boolean
}

/**
 * Find the nearest ancestor containing `project/`.
 * @param cwd - Directory to search from.
 * @returns Project root path.
 */
export function findProjectRoot(cwd = '.'): string {
  return sharedFindProjectRoot(cwd, 8)
}

/**
 * Locate the ui-autotune engine directory.
 * @param cwd - Workspace root providing `.claude`/`.agents` skill trees.
 * @param proj - Optional project root to probe as well.
 * @returns Engine directory path, or null when absent.
 */
export function engineDir(cwd = '.', proj?: string): string | null {
  const candidates: string[] = []
  const roots = proj && resolve(proj) !== resolve(cwd) ? [resolve(cwd), resolve(proj)] : [resolve(cwd)]
  for (const root of roots) {
    candidates.push(join(root, '.claude', 'skills', 'ui-autotune', 'scripts', 'autotune-engine'))
    candidates.push(join(root, '.agents', 'skills', 'ui-autotune', 'scripts', 'autotune-engine'))
    candidates.push(join(root, '.claude', 'scripts', 'ui-autotune'))
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  candidates.push(resolve(moduleDir, '..', '..', 'ui-autotune', 'scripts', 'autotune-engine'))
  candidates.push(resolve(moduleDir, '..', '..', '..', '..', '.claude', 'scripts', 'ui-autotune'))
  for (const candidate of candidates) {
    if (isDir(candidate)) return candidate
  }
  return null
}

/** Normalize one scalar/list value parsed from params. */
function parseScalarVal(raw: string): unknown {
  const value = raw.trim()
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (!inner) return []
    return inner
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)
      .map(item => stripQuotes(item))
  }
  return stripQuotes(value)
}

/**
 * Read the `pc_pos_gate` section from `project/params.yaml`.
 * @param proj - Project root.
 * @returns Parsed position-gate params.
 */
export function loadPosGateParams(proj: string): Record<string, unknown> {
  const path = join(proj, 'project', 'params.yaml')
  const cfg: Record<string, unknown> = {}
  if (!isFile(path)) return cfg
  let lines: string[]
  try {
    lines = pySplitLines(pyReadText(path))
  } catch (_error) {
    return cfg
  }
  let inGate = false
  let target: Record<string, unknown> = cfg
  let listKey: string | null = null
  for (const raw of lines) {
    const hashIndex = raw.indexOf('#')
    const line = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const stripped = line.trim()
    if (indent === 0) {
      inGate = stripped.startsWith('pc_pos_gate:')
      target = cfg
      listKey = null
      continue
    }
    if (!inGate) continue
    if (stripped.startsWith('- ')) {
      if (listKey) {
        const current = target[listKey]
        const list: unknown[] = Array.isArray(current) ? current : []
        list.push(stripQuotes(stripped.slice(2).trim()))
        target[listKey] = list
      }
      continue
    }
    if (!stripped.includes(':')) continue
    const colon = stripped.indexOf(':')
    const key = stripped.slice(0, colon).trim()
    const val = parseScalarVal(stripped.slice(colon + 1))
    if (indent <= 2) {
      target = cfg
      listKey = !pyTruthy(val) && (key === 'screens' || key === 'failure_types') ? key : null
      if (pyTruthy(val)) cfg[key] = val
      else if (key === 'escalation') {
        const existingEscalation = cfg.escalation
        const escalation: Record<string, unknown> = isRecord(existingEscalation) ? existingEscalation : {}
        cfg.escalation = escalation
        target = escalation
      }
      continue
    }
    if (target !== cfg) {
      listKey = !pyTruthy(val) && (key === 'screens' || key === 'failure_types') ? key : null
      if (pyTruthy(val)) target[key] = val
    }
  }
  for (const key of ['enabled', 'fix', 'apply']) {
    if (Object.prototype.hasOwnProperty.call(cfg, key)) {
      cfg[key] = ['true', 'yes', '1'].includes(pyStr(cfg[key]).toLowerCase())
    }
  }
  if (isRecord(cfg.escalation) && Object.prototype.hasOwnProperty.call(cfg.escalation, 'enabled')) {
    cfg.escalation.enabled = ['true', 'yes', '1'].includes(pyStr(cfg.escalation.enabled).toLowerCase())
  }
  for (const key of ['tol', 'iters', 'timeout_s']) {
    if (!Object.prototype.hasOwnProperty.call(cfg, key)) continue
    const value = cfg[key]
    if (typeof value === 'number') continue
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) {
      cfg[key] = Number.parseInt(value.trim(), 10)
    }
  }
  return cfg
}

/**
 * Resolve a config path relative to a project root.
 * @param proj - Project root.
 * @param path - Relative or absolute path, or empty.
 * @returns Absolute path, or null when empty.
 */
export function resolvePath(proj: string, path: string | null | undefined): string | null {
  if (!path) return null
  return isAbsolute(path) ? path : normalize(join(proj, path))
}

/**
 * Convert a Windows drive path to WSL form.
 * @param path - Input path.
 * @returns WSL-compatible path.
 */
export function wslPath(path: string): string {
  return sharedWslPath(path)
}

/** Build the loop invocation, wrapping with WSL on Windows. */
function loopCmd(engineDirPath: string, loopSh: string, argsList: string[], env = ''): string[] {
  const loop = join(engineDirPath, loopSh)
  if (isWindows()) {
    const converted: string[] = [wslPath(loop)]
    let index = 0
    while (index < argsList.length) {
      const item = argsList[index] ?? ''
      converted.push(item)
      if (
        (item === '--spec' || item === '--adapter' || item === '--root' || item === '--report')
        && index + 1 < argsList.length
      ) {
        converted.push(wslPath(argsList[index + 1] ?? ''))
        index += 2
        continue
      }
      index += 1
    }
    let commandString = ['bash', ...converted].map(shlexQuote).join(' ')
    if (env) commandString = `${env} ${commandString}`
    return ['wsl', 'bash', '-lc', commandString]
  }
  if (env) {
    const command = `bash ${shlexQuote(loop)} ${argsList.map(shlexQuote).join(' ')}`
    return ['bash', '-lc', `${env} ${command}`]
  }
  return ['bash', loop, ...argsList]
}

/** Find the newest deviations file for a screen. */
function latestDeviations(
  workdir: string,
  screen: string,
): [string | null, Record<string, unknown> | null] {
  let names: string[] = []
  try {
    names = readdirSync(workdir)
      .filter(name => name.startsWith('deviations_') && name.endsWith('.json'))
      .sort()
  } catch (_error) {
    return [null, null]
  }
  if (names.length === 0) return [null, null]
  let newest: string | null = null
  let newestTime = -Infinity
  for (const name of names) {
    const full = join(workdir, name)
    try {
      const mtime = statSync(full).mtimeMs
      if (newest === null || mtime > newestTime) {
        newest = full
        newestTime = mtime
      }
    } catch (_error) {
      // Skip stat failures from stale entries.
      continue
    }
  }
  if (newest === null) return [null, null]
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(newest, 'utf8'))
  } catch (_error) {
    return [newest, null]
  }
  if (!isRecord(parsed)) return [newest, null]
  if (parsed.screen !== screen) return [newest, null]
  return [newest, parsed]
}

/** Initial dashboard status structure. */
function newStatus(screens: string[]): DashboardStatus {
  return {
    state: 'running',
    result: null,
    reason: '',
    screens_total: screens.length,
    screens_converged: 0,
    screens_failed: 0,
    screens: screens.map(screen => ({ screen, status: 'pending' })),
    current: null,
    started_at: null,
    finished_at: null,
  }
}

/** Locate the dashboard HTML asset. */
function dashboardHtmlPath(): string | null {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(moduleDir, 'pos_gate_dashboard.html'),
    resolve(moduleDir, '..', 'src', 'scripts', 'pc-verify', 'pos_gate_dashboard.html'),
    resolve(moduleDir, '..', '..', 'src', 'scripts', 'pc-verify', 'pos_gate_dashboard.html'),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return null
}

/**
 * Start the local live dashboard HTTP server.
 * @param port - Listen port on 127.0.0.1.
 * @returns Dashboard status object and HTTP server.
 */
export async function startDashboard(
  port: number,
): Promise<{ status: DashboardStatus; server: Server }> {
  const status = newStatus([])
  const server = createServer((request, response) => {
    let body: Buffer
    let contentType: string
    if ((request.url ?? '').startsWith('/api/status')) {
      body = Buffer.from(pyJsonDumps(status, { ensureAscii: false }), 'utf8')
      contentType = 'application/json; charset=utf-8'
    } else {
      const htmlPath = dashboardHtmlPath()
      let html = 'pos_gate_dashboard.html 缺失'
      if (htmlPath !== null) {
        try {
          html = readFileSync(htmlPath, 'utf8')
        } catch (_error) {
          html = 'pos_gate_dashboard.html 缺失'
        }
      }
      body = Buffer.from(html, 'utf8')
      contentType = 'text/html; charset=utf-8'
    }
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    })
    response.on('error', () => {
      // Client disconnects are expected; the original ignored write errors.
    })
    try {
      response.end(body)
    } catch (_error) {
      // Ignore closed-socket write failures.
    }
  })
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(port, '127.0.0.1', () => { resolvePromise() })
  })
  return { status, server }
}

/** Copy the newest deviations file when it belongs to the requested screen. */
function copyMatchingDeviations(
  newest: string,
  screen: string,
  screenOutDir: string,
): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(newest, 'utf8'))
    if (isRecord(parsed) && parsed.screen === screen) {
      const dst = join(screenOutDir, 'deviations.json')
      copyFileSync(newest, dst)
      return dst
    }
    return null
  } catch (_error) {
    return null
  }
}

/** Refresh live per-element data from the newest deviations file. */
function refreshLive(cur: Record<string, unknown>, workdir: string, screen: string): void {
  const [newest, dev] = latestDeviations(workdir, screen)
  if (newest === null || dev === null) return
  const match = /deviations_(\d+)\.json$/.exec(basename(newest))
  if (match) cur.iteration = Number.parseInt(match[1] ?? '0', 10)
  const deviations = Array.isArray(dev.deviations) ? dev.deviations.filter(isRecord) : []
  cur.elements = deviations.map(item => ({
    id: item.id ?? null,
    label: Object.prototype.hasOwnProperty.call(item, 'label') ? item.label : (item.id ?? null),
    verdict: item.verdict ?? null,
    expected: item.expected ?? null,
    actual: item.actual ?? null,
    dx: item.dx ?? null,
    dy: item.dy ?? null,
  }))
}

/** Whether stderr is an interactive terminal. */
function stderrTty(): boolean {
  return  process.stderr.isTTY
}

/** Emit the screen-start progress line. */
function progressStart(line: string[], screen: string, index: number, total: number): void {
  line.push(`[U] (${index}/${total}) ${screen}: 检测中...`)
}

/** Build the tty refresh line. */
function progressTickLine(cur: Record<string, unknown>, index: number, total: number, elapsed: number): string {
  const elements = Array.isArray(cur.elements) ? cur.elements.filter(isRecord) : []
  const count = (verdict: string): number => elements.filter(item => item.verdict === verdict).length
  const ok = count('OK')
  const shifted = count('SHIFTED')
  const missing = count('MISSING')
  const mismatch = count('IDENTITY_MISMATCH')
  const dup = count('IDENTITY_DUP')
  const iteration = cur.iteration
  let line = `[U] (${index}/${total}) ${pyStr(cur.screen)}`
  if (iteration !== null && iteration !== undefined) line += ` | 迭代 ${pyStr(iteration)}`
  line += ` | OK ${ok} SHIFTED ${shifted} MISSING ${missing}`
  if (mismatch) line += ` MISMATCH ${mismatch}`
  if (dup) line += ` DUP ${dup}`
  line += ` | ${elapsed.toFixed(0)}s`
  return `\r${line.padEnd(70)}`
}

/** Emit the screen-end progress line. */
function progressEnd(
  lines: string[],
  base: Record<string, unknown>,
  index: number,
  total: number,
): void {
  const marks: Record<string, string> = { converged: '✓', unconverged: '✗', config_error: '!' }
  const mark = marks[pyStr(base.result)] ?? '?'
  let counts = ''
  if (base.ok_count !== null && base.ok_count !== undefined) {
    counts = `  OK=${pyStr(base.ok_count)} SHIFTED=${pyStr(base.shifted_count)} MISSING=${pyStr(base.missing_count)}`
  }
  if (pyTruthy(base.mismatch_count)) counts += ` MISMATCH=${pyStr(base.mismatch_count)}`
  if (pyTruthy(base.dup_count)) counts += ` DUP=${pyStr(base.dup_count)}`
  let line = `[U] (${index}/${total}) ${pyStr(base.screen)}: ${mark} ${pyStr(base.result)}${counts}  用时 ${pyStr(base.elapsed_s)}s`
  if (pyTruthy(base.error)) line += `  (${pyStr(base.error).slice(0, 100)})`
  if (stderrTty()) lines.push(`\r${' '.repeat(70)}\r`)
  lines.push(line)
}

/** Emit the final summary progress line. */
function progressDone(lines: string[], out: Record<string, unknown>, tol: number): void {
  const summary = isRecord(out.summary) ? out.summary : {}
  lines.push(
    `[U] 完成: ${pyStr(summary.screens_converged)}/${pyStr(summary.screens_total)} 屏收敛`
      + `（SHIFTED=${pyStr(summary.shifted_total)} MISSING=${pyStr(summary.missing_total)}`
      + ` MISMATCH=${pyStr(summary.mismatch_total)} DUP=${pyStr(summary.dup_total)}）`
      + ` result=${pyStr(out.result)}（tol=±${tol}px）`,
  )
}

/** Compute a Python-style negative return code on signal termination. */
function closingCode(code: number | null, signal: NodeJS.Signals | null): number | null {
  if (code !== null) return code
  if (signal !== null) {
    const signalNumber = (osConstants.signals as Record<string, number | undefined>)[signal]
    return signalNumber === undefined ? -1 : -signalNumber
  }
  return null
}

/**
 * Run the ui-autotune loop for one screen and collect its result.
 * @param engineDirPath - ui-autotune engine directory.
 * @param screen - Screen id.
 * @param specPath - Screen spec JSON path.
 * @param adapter - Adapter path.
 * @param root - Project root.
 * @param detect - Detection mode.
 * @param tol - Position tolerance in pixels.
 * @param iters - Maximum iterations.
 * @param fix - Whether fixing is enabled.
 * @param apply - Whether fixes may touch source code.
 * @param timeout - Timeout in seconds.
 * @param reportPath - Report markdown path.
 * @param options - Dashboard/progress/forwarding options.
 * @returns Screen result record.
 */
export async function runScreen(
  engineDirPath: string,
  screen: string,
  specPath: string,
  adapter: string | null,
  root: string,
  detect: string,
  tol: number,
  iters: number,
  fix: boolean,
  apply: boolean,
  timeout: number,
  reportPath: string,
  options: ScreenRunOptions = {},
): Promise<Record<string, unknown>> {
  const status = options.status ?? null
  const progress = options.progress ?? false
  const index = options.index ?? 0
  const total = options.total ?? 0
  const windowMode = options.window ?? false
  const forward = options.forward ?? false
  const lines = options.lines ?? []
  const argsList = [
    screen,
    '--spec', specPath,
    '--adapter', adapter ?? '',
    '--root', root,
    '--detect', detect,
    '--tol', String(tol),
    '--iters', String(iters),
  ]
  if (fix) argsList.push('--fix')
  if (apply) argsList.push('--apply')
  argsList.push('--report', reportPath)
  const workdir = join(root, 'sim', 'ui-autotune')
  const now = new Date()
  const startedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
  const cur: Record<string, unknown> = {
    screen,
    status: 'running',
    started_at: startedAt,
    log_tail: [],
    iteration: null,
    elements: [],
  }
  if (status !== null) status.current = cur
  if (progress) progressStart(lines, screen, index, total)

  const command = loopCmd(engineDirPath, 'ui_pos_loop.sh', argsList, windowMode ? 'UI_SDL_DRIVER=x11' : '')
  const started = Date.now() / 1000
  let timedOut = false
  const outLines: string[] = []
  let outText = ''
  let partial = ''
  const tailLines: string[] = []
  const child = spawn(command[0] ?? 'bash', command.slice(1), {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const spawnError = await new Promise<Error | null>((resolvePromise) => {
    child.once('spawn', () => { resolvePromise(null) })
    child.once('error', (error) => { resolvePromise(error) })
  })
  if (spawnError !== null) {
    const base: Record<string, unknown> = {
      screen,
      rc: null,
      elapsed_s: 0,
      result: 'config_error',
      error: `循环启动失败: ${spawnError.message}`,
    }
    if (status !== null) status.current = null
    return base
  }
  const onData = (chunk: Buffer | string): void => {
    const text = chunk.toString()
    outText += text
    partial += text
    for (;;) {
      const newline = partial.indexOf('\n')
      if (newline === -1) break
      const line = partial.slice(0, newline + 1)
      partial = partial.slice(newline + 1)
      outLines.push(line)
      tailLines.push(line)
      if (tailLines.length > 14) tailLines.shift()
      cur.log_tail = [...tailLines]
      if (forward) lines.push(line.replace(/\n$/, ''))
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  let exitCode: number | null = null
  let signalCode: NodeJS.Signals | null = null
  let exited = false
  const closePromise = new Promise<void>((resolvePromise) => {
    child.once('close', (code, signal) => {
      exitCode = code
      signalCode = signal
      exited = true
      if (partial.length > 0) {
        outLines.push(partial)
        tailLines.push(partial)
        if (tailLines.length > 14) tailLines.shift()
        cur.log_tail = [...tailLines]
        if (forward) lines.push(partial)
        partial = ''
      }
      resolvePromise()
    })
  })
  const liveTty = progress && stderrTty() && !forward
  while (!exited) {
    if (liveTty || status !== null) {
      refreshLive(cur, workdir, screen)
      if (liveTty) lines.push(progressTickLine(cur, index, total, Date.now() / 1000 - started))
    }
    if (Date.now() / 1000 - started > timeout) {
      try {
        child.kill('SIGKILL')
      } catch (_error) {
        // Process already exited.
      }
      timedOut = true
      break
    }
    await sleepMs(250)
  }
  if (liveTty || status !== null) refreshLive(cur, workdir, screen)
  await Promise.race([closePromise, sleepMs(10_000)])
  const rc = closingCode(exitCode, signalCode)
  const elapsed = pyRound(Date.now() / 1000 - started, 1)

  const base: Record<string, unknown> = {
    screen,
    rc,
    elapsed_s: elapsed,
    ok_count: null,
    shifted_count: null,
    missing_count: null,
    mismatch_count: null,
    dup_count: null,
    total: null,
    iterations_used: null,
    fix_applied: false,
    error: null,
    shifted: [],
    missing: [],
    mismatch: [],
    dup: [],
  }
  const resultMatch = RESULT_RE.exec(outText)
  if (resultMatch) {
    const fields: Record<string, number> = {}
    for (const match of (resultMatch[1] ?? '').matchAll(/(\w+)=(\d+)/g)) {
      fields[match[1] ?? ''] = Number.parseInt(match[2] ?? '0', 10)
    }
    base.ok_count = fields.ok ?? null
    base.shifted_count = fields.shifted ?? null
    base.missing_count = fields.missing ?? null
    base.total = fields.total ?? null
    base.mismatch_count = fields.mismatch ?? null
    base.dup_count = fields.dup ?? null
  }
  const iterations = [...outText.matchAll(/── 迭代 (\d+)\//g)]
  if (iterations.length > 0) {
    const last = iterations[iterations.length - 1]
    base.iterations_used = Number.parseInt(last?.[1] ?? '0', 10)
  }
  base.fix_applied = outText.includes('已应用修复')

  if (timedOut) {
    base.result = 'unconverged'
    base.error = 'timeout'
    if (progress) progressEnd(lines, base, index, total)
    return base
  }
  if (rc === 2) {
    base.result = 'config_error'
    base.error = outText.trim().slice(0, 500) || 'loop 用法错误'
    if (progress) progressEnd(lines, base, index, total)
    return base
  }
  if (rc === 1) {
    const loopError = LOOP_ERROR_RE.exec(outText)
    if (loopError) {
      base.result = 'config_error'
      base.error = outText.trim().slice(loopError.index, loopError.index + 300)
      if (progress) progressEnd(lines, base, index, total)
      return base
    }
  }

  const [, dev] = latestDeviations(join(root, 'sim', 'ui-autotune'), screen)
  if (dev !== null) {
    const deviations = Array.isArray(dev.deviations) ? dev.deviations.filter(isRecord) : []
    const pickLabel = (item: Record<string, unknown>): unknown =>
      (Object.prototype.hasOwnProperty.call(item, 'label') ? item.label : item.id)
    base.shifted = deviations.filter(item => item.verdict === 'SHIFTED').map(item => ({
      id: item.id ?? null,
      label: pickLabel(item),
      dx: item.dx ?? null,
      dy: item.dy ?? null,
      anchor: item.anchor ?? 'top-left',
    }))
    base.missing = deviations.filter(item => item.verdict === 'MISSING').map(item => ({
      id: item.id ?? null,
      label: pickLabel(item),
      reason: Object.prototype.hasOwnProperty.call(item, 'reason') ? item.reason : '',
      optional: Boolean(item.optional),
    }))
    base.mismatch = deviations.filter(item => item.verdict === 'IDENTITY_MISMATCH').map(item => ({
      id: item.id ?? null,
      label: pickLabel(item),
      reason: Object.prototype.hasOwnProperty.call(item, 'reason') ? item.reason : '',
    }))
    base.dup = deviations.filter(item => item.verdict === 'IDENTITY_DUP').map(item => ({
      id: item.id ?? null,
      label: pickLabel(item),
      reason: Object.prototype.hasOwnProperty.call(item, 'reason') ? item.reason : '',
    }))
    const missing = base.missing as Array<Record<string, unknown>>
    base.missing_count = missing.filter(item => !item.optional).length
    if (base.mismatch_count === null) base.mismatch_count = Array.isArray(base.mismatch) ? base.mismatch.length : 0
    if (base.dup_count === null) base.dup_count = Array.isArray(base.dup) ? base.dup.length : 0
  }
  base.result = rc === 0 ? 'converged' : 'unconverged'
  if (progress) progressEnd(lines, base, index, total)
  if (status !== null) {
    for (const entry of status.screens) {
      if (entry.screen !== screen) continue
      Object.assign(entry, {
        status: 'done',
        result: base.result,
        ok_count: base.ok_count,
        shifted_count: base.shifted_count,
        missing_count: base.missing_count,
        mismatch_count: base.mismatch_count,
        dup_count: base.dup_count,
        total: base.total,
        iterations_used: base.iterations_used,
        elapsed_s: base.elapsed_s,
        shifted: base.shifted,
        missing: base.missing,
        mismatch: base.mismatch,
        dup: base.dup,
      })
      break
    }
    status.current = null
  }
  return base
}

/** Render the human-readable position-gate summary. */
function humanResult(result: Record<string, unknown>): string {
  let head = `[U] UI 位置门禁: ${pyStr(result.result)}`
  if (isRecord(result.summary)) {
    const summary = result.summary
    head += ` — ${pyStr(summary.screens_converged)}/${pyStr(summary.screens_total)} 屏收敛`
      + `（SHIFTED=${pyStr(summary.shifted_total)} MISSING=${pyStr(summary.missing_total)}`
      + ` MISMATCH=${pyStr(summary.mismatch_total)} DUP=${pyStr(summary.dup_total)}）`
  }
  if (pyTruthy(result.reason)) head += `\n  ${pyStr(result.reason)}`
  const screens = Array.isArray(result.screens) ? result.screens : []
  for (const rawScreen of screens) {
    if (!isRecord(rawScreen)) continue
    const marks: Record<string, string> = { converged: '✓', unconverged: '✗', config_error: '!' }
    const mark = marks[pyStr(rawScreen.result)] ?? '?'
    head += `\n  ${mark} ${pyStr(rawScreen.screen)}: ${pyStr(rawScreen.result)}`
    const list = (key: string): string[] =>
      (Array.isArray(rawScreen[key]) ? rawScreen[key] : [])
        .filter(isRecord)
        .slice(0, 6)
        .map(item => pyStr(item.id))
    if (Array.isArray(rawScreen.shifted) && rawScreen.shifted.length > 0) {
      head += `  SHIFTED: ${list('shifted').join(', ')}`
    }
    if (Array.isArray(rawScreen.missing) && rawScreen.missing.length > 0) {
      head += `  MISSING: ${list('missing').join(', ')}`
    }
    if (Array.isArray(rawScreen.mismatch) && rawScreen.mismatch.length > 0) {
      head += `  MISMATCH: ${list('mismatch').join(', ')}`
    }
    if (Array.isArray(rawScreen.dup) && rawScreen.dup.length > 0) {
      head += `  DUP: ${list('dup').join(', ')}`
    }
    if (pyTruthy(rawScreen.error)) head += `  (${pyStr(rawScreen.error).slice(0, 120)})`
  }
  return head
}

/** Emit a result payload honoring `--out`/`--json` rules. */
function emitResult(
  result: Record<string, unknown>,
  args: { out?: string; json?: boolean },
  ctx: ScriptContext,
  lines: string[],
): void {
  const payload = pyJsonDumps(result, {
    ensureAscii: false,
    ...(args.out ? { indent: 2 } : {}),
  })
  if (args.out) {
    const outPath = resolveFrom(ctx.cwd, args.out)
    mkdirSync(dirname(outPath) || '.', { recursive: true })
    writeFileSync(outPath, payload, 'utf8')
  }
  if (args.json || !args.out) {
    lines.push(args.json ? payload : humanResult(result))
  }
}

/** Update dashboard final state. */
function finalizeDashboard(status: DashboardStatus | null, out: Record<string, unknown>): void {
  if (status === null) return
  status.state = 'finished'
  status.result = out.result === undefined ? null : pyStr(out.result)
  status.reason = out.reason === undefined ? '' : pyStr(out.reason)
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  status.finished_at = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + ` ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Keep the dashboard server alive for manual review, then close it. */
async function keepDashboardAlive(server: Server, signal?: AbortSignal): Promise<void> {
  for (let index = 0; index < 600; index += 1) {
    if (signal?.aborted) break
    await sleepSeconds(1, signal)
  }
  await new Promise<void>((resolvePromise) => {
    server.close(() => { resolvePromise() })
  })
}

/** Visual demo mode (`--show`). */
function runShow(
  proj: string,
  cfg: Record<string, unknown>,
  args: PosGateArgs,
  ctx: ScriptContext,
): ScriptResult {
  const screens = args.screens && args.screens.length > 0
    ? args.screens
    : (Array.isArray(cfg.screens) ? cfg.screens.map(item => pyStr(item)) : [])
  const adapter = resolvePath(
    proj,
    typeof cfg.adapter === 'string' ? cfg.adapter : 'pc_sim/scripts/ui_autotune_adapter.sh',
  )
  const demo = join(dirname(adapter ?? ''), 'ui_pos_demo.sh')
  const result: Record<string, unknown> = {
    group: 'U',
    mode: 'show',
    result: 'passed',
    screens,
    summary: null,
    escalation: null,
    reason: null,
    output_dir: null,
    engine: null,
  }
  const lines: string[] = []
  if (screens.length === 0) {
    result.result = 'config_error'
    result.reason = '--show 需要 --screens 或 params.yaml pc_pos_gate.screens'
    emitResult(result, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: result }
  }
  if (!isFile(demo)) {
    result.result = 'config_error'
    result.reason = `ui_pos_demo.sh 不存在: ${demo}`
    emitResult(result, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: result }
  }
  const holdSeconds = args.hold ? pyInt(args.hold, 6) : 6
  lines.push(
    `[pc_pos_gate] 可视演示：真实 sim 窗口逐屏展示 ${screens.length} 屏`
      + `（hold=${holdSeconds}s/屏，Ctrl+C 中断）`,
  )
  const inner = `bash ${shlexQuote(wslPath(demo))} --hold ${holdSeconds} ${screens.join(' ')}`
  const proc = spawnSyncCapture('wsl', ['bash', '-lc', inner], { shell: false })
  const rc = proc.status ?? 1
  if (proc.stdout.trim()) lines.push(proc.stdout.trimEnd())
  if (proc.stderr.trim()) lines.push(proc.stderr.trimEnd())
  result.reason = rc === 0 ? '演示巡览完成（纯视觉，未跑检测/修复）' : `演示中断 rc=${rc}`
  if (rc !== 0) result.result = 'failed'
  if (args.json) {
    emitResult(result, args, ctx, lines)
  } else {
    lines.push(`[pc_pos_gate] 演示结果: ${pyStr(result.result)} — ${pyStr(result.reason)}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: result }
}

/**
 * Run the UI position gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured payload.
 */
export async function run(args: PosGateArgs, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.detectShow) {
    const module = await import('./pc-gate-visualize.ts')
    return module.run({
      ...(args.projectRoot === undefined ? {} : { projectRoot: args.projectRoot }),
      ...(args.screens === undefined ? {} : { screens: args.screens }),
      ...(args.hold === undefined ? {} : { hold: args.hold }),
      ...(args.json === undefined ? {} : { json: args.json }),
    }, ctx)
  }
  if (args.tour) {
    const module = await import('./pc-gate-tour.ts')
    return module.run({
      ...(args.projectRoot === undefined ? {} : { projectRoot: args.projectRoot }),
      ...(args.screens === undefined ? {} : { screens: args.screens }),
      ...(args.hold === undefined ? {} : { hold: args.hold }),
      ...(args.json === undefined ? {} : { json: args.json }),
    }, ctx)
  }
  const proj = args.projectRoot ? resolveFrom(ctx.cwd, args.projectRoot) : findProjectRoot(ctx.cwd)
  const cfg = loadPosGateParams(proj)
  if (args.show) return runShow(proj, cfg, args, ctx)
  const lines: string[] = []
  const out: Record<string, unknown> = {
    group: 'U',
    mode: 'pos_gate',
    result: null,
    screens: [],
    summary: null,
    escalation: null,
    reason: null,
    output_dir: null,
    engine: null,
  }
  if (['false', 'no', '0'].includes(pyStr(cfg.enabled ?? 'false').toLowerCase())) {
    out.result = 'skipped'
    out.reason = 'params.yaml pc_pos_gate.enabled=false → 跳过'
    emitResult(out, args, ctx, lines)
    return { exitCode: 0, output: lines.join('\n'), data: out }
  }
  const engine = engineDir(ctx.cwd, proj)
  if (engine === null) {
    out.result = 'config_error'
    out.reason = '找不到 ui-autotune 引擎（预期 .claude/skills/ui-autotune/scripts/autotune-engine 或 .agents/skills/ui-autotune/scripts/autotune-engine）'
    emitResult(out, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: out }
  }
  out.engine = engine
  const adapter = resolvePath(
    proj,
    typeof cfg.adapter === 'string' ? cfg.adapter : 'pc_sim/scripts/ui_autotune_adapter.sh',
  )
  const specsDir = resolvePath(
    proj,
    typeof cfg.specs_dir === 'string' ? cfg.specs_dir : 'project/posgate/specs',
  )
  const detect = pyStr(cfg.detect ?? 'lvgl')
  const tol = pyInt(cfg.tol ?? 8, 8)
  const iters = pyInt(cfg.iters ?? 3, 3)
  let fix = Object.prototype.hasOwnProperty.call(cfg, 'fix') ? Boolean(cfg.fix) : true
  let apply = Object.prototype.hasOwnProperty.call(cfg, 'apply') ? Boolean(cfg.apply) : true
  if (args.noFix) {
    fix = false
    apply = false
  }
  const argTimeout = args.timeout ?? 0
  const timeout = argTimeout || pyInt(cfg.timeout_s ?? DEFAULT_TIMEOUT, DEFAULT_TIMEOUT)
  const progress = !(args.noProgress ?? false)
  const windowMode = Boolean(args.window || cfg.window)
  const forward = windowMode && progress
  const escalationCfg = isRecord(cfg.escalation) ? cfg.escalation : {}
  const escalationEnabled = Boolean(escalationCfg.enabled ?? false)
  const failureTypes = Array.isArray(escalationCfg.failure_types) && escalationCfg.failure_types.length > 0
    ? escalationCfg.failure_types.map(item => pyStr(item))
    : ['ui_pos_missing', 'ui_pos_shifted_unfixable', 'ui_pos_identity_mismatch', 'ui_pos_identity_dup']
  const screens = args.screens && args.screens.length > 0
    ? args.screens
    : (Array.isArray(cfg.screens) ? cfg.screens.map(item => pyStr(item)) : [])
  if (screens.length === 0) {
    out.result = 'config_error'
    out.reason = 'pc_pos_gate.screens 为空（或未配置）'
    emitResult(out, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: out }
  }
  if (adapter === null || !isFile(adapter)) {
    out.result = 'config_error'
    out.reason = `适配器不存在: ${pyStr(adapter)}`
    emitResult(out, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: out }
  }
  if (specsDir === null || !isDir(specsDir)) {
    out.result = 'config_error'
    out.reason = `specs 目录不存在: ${pyStr(specsDir)}`
    emitResult(out, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: out }
  }
  const reportDir = args.reportDir
    ? resolveFrom(ctx.cwd, args.reportDir)
    : resolve(ctx.cwd, join(proj, 'project', 'tasks', 'coding-verify-pc', 'pos_gate'))
  mkdirSync(reportDir, { recursive: true })
  out.output_dir = reportDir
  if (windowMode) {
    lines.push('[pc_pos_gate] --window：检测期间弹真实 sim 窗口（当前检测画面可见；需 X/WSLg，渲染较慢），loop 输出实时转发到终端')
  }
  let dashStatus: DashboardStatus | null = null
  let dashServer: Server | null = null
  const servePort = typeof args.serve === 'number' && args.serve > 0 ? args.serve : 0
  if (servePort > 0) {
    const started = await startDashboard(servePort)
    dashStatus = started.status
    dashServer = started.server
    dashStatus.screens_total = screens.length
    dashStatus.screens = screens.map(screen => ({ screen, status: 'pending' }))
    const now = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    dashStatus.started_at = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
      + ` ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
    lines.push(`[pc_pos_gate] 实时看板: http://127.0.0.1:${servePort}/`)
  }

  const screensOut = out.screens as Array<Record<string, unknown>>
  for (let idx = 1; idx <= screens.length; idx += 1) {
    const screen = screens[idx - 1] ?? ''
    const specPath = join(specsDir, `${screen}.json`)
    if (!isFile(specPath)) {
      screensOut.push({
        screen,
        result: 'config_error',
        error: `spec 不存在: ${specPath}`,
      })
      continue
    }
    const screenOutDir = join(reportDir, screen)
    mkdirSync(screenOutDir, { recursive: true })
    const reportPath = join(screenOutDir, 'report.md')
    const screenResult = await runScreen(
      engine,
      screen,
      specPath,
      adapter,
      proj,
      detect,
      tol,
      iters,
      fix,
      apply,
      timeout,
      reportPath,
      {
        status: dashStatus,
        progress,
        index: idx,
        total: screens.length,
        window: windowMode,
        forward,
        lines,
      },
    )
    if (dashStatus !== null) {
      dashStatus.screens_converged = dashStatus.screens.filter(item => item.result === 'converged').length
      dashStatus.screens_failed = dashStatus.screens.filter(item =>
        item.status === 'done' && item.result !== 'converged').length
    }
    screenResult.spec = specPath
    screenResult.report = reportPath
    let names: string[] = []
    try {
      names = readdirSync(join(proj, 'sim', 'ui-autotune'))
        .filter(name => name.startsWith('deviations_') && name.endsWith('.json'))
    } catch (_error) {
      names = []
    }
    if (names.length > 0) {
      const workdir = join(proj, 'sim', 'ui-autotune')
      let newest: string | null = null
      let newestTime = -Infinity
      for (const name of names) {
        const full = join(workdir, name)
        try {
          const mtime = statSync(full).mtimeMs
          if (newest === null || mtime > newestTime) {
            newest = full
            newestTime = mtime
          }
        } catch (_error) {
          // Ignore stat failures for stale entries.
          continue
        }
      }
      if (newest !== null) {
        const dst = copyMatchingDeviations(newest, screen, screenOutDir)
        if (dst !== null) screenResult.deviations_file = dst
      }
    }
    screensOut.push(screenResult)
  }
  const converged = screensOut.filter(item => item.result === 'converged')
  const failed = screensOut.filter(item =>
    item.result === 'unconverged' || item.result === 'timeout' || item.result === 'failed')
  const configErrors = screensOut.filter(item => item.result === 'config_error')
  const numberOrZero = (value: unknown): number => (typeof value === 'number' ? value : 0)
  const summary = {
    screens_total: screensOut.length,
    screens_converged: converged.length,
    screens_failed: failed.length,
    screens_config_error: configErrors.length,
    shifted_total: screensOut.reduce((sum, item) => sum + numberOrZero(item.shifted_count), 0),
    missing_total: screensOut.reduce((sum, item) => sum + numberOrZero(item.missing_count), 0),
    mismatch_total: screensOut.reduce((sum, item) => sum + numberOrZero(item.mismatch_count), 0),
    dup_total: screensOut.reduce((sum, item) => sum + numberOrZero(item.dup_count), 0),
    fix_applied_screens: screensOut.filter(item => pyTruthy(item.fix_applied)).length,
  }
  out.summary = summary
  const escalationNeeded: Array<Record<string, unknown>> = []
  for (const screenResult of screensOut) {
    if (screenResult.result === 'converged') continue
    if (pyTruthy(screenResult.shifted_count) && failureTypes.includes('ui_pos_shifted_unfixable')) {
      escalationNeeded.push({
        screen: screenResult.screen,
        type: 'ui_pos_shifted_unfixable',
        elements: screenResult.shifted ?? [],
      })
    }
    const missing = (Array.isArray(screenResult.missing) ? screenResult.missing : [])
      .filter(isRecord)
      .filter(item => !item.optional)
    if (missing.length > 0 && failureTypes.includes('ui_pos_missing')) {
      escalationNeeded.push({
        screen: screenResult.screen,
        type: 'ui_pos_missing',
        elements: missing,
      })
    }
    if (pyTruthy(screenResult.mismatch) && failureTypes.includes('ui_pos_identity_mismatch')) {
      escalationNeeded.push({
        screen: screenResult.screen,
        type: 'ui_pos_identity_mismatch',
        elements: screenResult.mismatch ?? [],
      })
    }
    if (pyTruthy(screenResult.dup) && failureTypes.includes('ui_pos_identity_dup')) {
      escalationNeeded.push({
        screen: screenResult.screen,
        type: 'ui_pos_identity_dup',
        elements: screenResult.dup ?? [],
      })
    }
  }
  out.escalation = {
    enabled: escalationEnabled,
    failure_types: failureTypes,
    needed: escalationNeeded,
    note: 'enabled=false 时 orchestrator 不 spawn fix-worker，仅记录诊断',
  }
  let rc: number
  if (configErrors.length > 0) {
    out.result = 'config_error'
    out.reason = `${configErrors.length} 屏配置错误（${configErrors.map(item => pyStr(item.screen)).join('、')}）`
    finalizeDashboard(dashStatus, out)
    emitResult(out, args, ctx, lines)
    rc = 2
  } else if (failed.length > 0) {
    out.result = 'failed'
    const names = failed.map(item => pyStr(item.screen)).join('、')
    out.reason = `${failed.length} 屏未收敛（${names}）：SHIFTED=`
      + `${summary.shifted_total} MISSING=${summary.missing_total}`
      + ` MISMATCH=${summary.mismatch_total} DUP=${summary.dup_total}；`
      + '冒烟应标记 g2=skipped_precondition_failed'
    finalizeDashboard(dashStatus, out)
    emitResult(out, args, ctx, lines)
    rc = 1
  } else {
    out.result = 'passed'
    out.reason = `全部 ${converged.length} 屏 UI 位置在容差内且身份核证通过`
      + `（tol=±${tol}px，SHIFTED=${summary.shifted_total} `
      + `MISSING=${summary.missing_total} MISMATCH=${summary.mismatch_total} `
      + `DUP=${summary.dup_total}）`
    finalizeDashboard(dashStatus, out)
    emitResult(out, args, ctx, lines)
    rc = 0
  }
  if (progress) progressDone(lines, out, tol)
  if (dashServer !== null) {
    lines.push('[pc_pos_gate] 门禁完成，看板保持可用（浏览器刷新看最终结果；Ctrl+C 退出，10 分钟后自动关）')
    await keepDashboardAlive(dashServer, ctx.signal)
  }
  return { exitCode: rc, output: lines.join('\n'), data: out }
}

/** Model-facing description of the UI position gate. */
export const description = 'Run the U-group UI position gate through ui-autotune per screen, '
  + 'aggregate deviations and escalation needs, and optionally serve a live dashboard or dispatch show/tour/visualize modes.'

/** Operation parameters mirroring the original `pc_pos_gate.py` CLI flags. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  screens: {
    type: 'array',
    items: { type: 'string' },
    description: 'Screen subset overriding params.',
  },
  timeout: {
    type: 'integer',
    description: 'Per-screen timeout in seconds (default 0 = params timeout_s or 600).',
  },
  noFix: {
    type: 'boolean',
    description: 'Detect only; override fix/apply.',
  },
  reportDir: {
    type: 'string',
    description: 'Report output directory.',
  },
  out: {
    type: 'string',
    description: 'Result JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON to stdout.',
  },
  noProgress: {
    type: 'boolean',
    description: 'Disable terminal progress lines.',
  },
  serve: {
    type: 'integer',
    description: 'Start the local live dashboard on this port (default 8765 when requested).',
  },
  show: {
    type: 'boolean',
    description: 'Visual demo mode with real sim windows.',
  },
  hold: {
    type: 'integer',
    description: 'Demo hold seconds (default 6).',
  },
  window: {
    type: 'boolean',
    description: 'Show a real sim window during detection.',
  },
  detectShow: {
    type: 'boolean',
    description: 'Delegate to windowed detect visualization (pc-gate-visualize).',
  },
  tour: {
    type: 'boolean',
    description: 'Delegate to single-window continuous tour (pc-gate-tour).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Compatibility alias typing for external callers.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured payload.
 */
export async function runPosGate(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return run(args, ctx)
}
