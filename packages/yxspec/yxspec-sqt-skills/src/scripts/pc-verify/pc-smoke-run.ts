/**
 * Drive the simulation's built-in smoke suite (G2) and inject-assert suite (G3).
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-smoke-run
 */

import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { delimiter, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { scanCrash } from './crash-signature.ts'
import type { CrashHit } from './crash-signature.ts'
import {
  annotate,
  auditCaseSource,
  findCaseSource,
  formatWarning,
} from './pc-assert-audit.ts'
import type { AuditCase, AuditStats } from './pc-assert-audit.ts'
import {
  findProjectRoot as sharedFindProjectRoot,
  isDir,
  isFile,
  isRecord,
  isWindows,
  parseIntEnv,
  pyInt,
  pyJsonDumps,
  pyReadText,
  pyRound,
  pySplitLines,
  pyStr,
  pyTruthy,
  resolveFrom,
  shlexQuote,
  which,
} from './pc-verify-shared.ts'

/** Supported suite modes. */
export type Mode = 'smoke' | 'assert'

/** One parsed test case result. */
export interface SuiteCase extends AuditCase {
  /** 1-based case index printed by the simulator. */
  idx: number
  /** Declared case total, when available. */
  total: number
  /** Case display name. */
  name: string
  /** `PASS` or `FAIL`. */
  result: string
  /** Optional failure detail. */
  msg: string
}

/** Mode configuration record. */
export interface ModeSpec {
  /** Environment variables injected for the suite. */
  env: Record<string, string>
  /** Verification group name. */
  group: string
  /** Human-readable suite label. */
  label: string
  /** Key under `pc_sim.func_suites`. */
  suite_key: string
}

/** Default suite timeout (`VERIFY_SMOKE_TIMEOUT`, default 600s). */
export const DEFAULT_TIMEOUT = parseIntEnv('VERIFY_SMOKE_TIMEOUT', 600)

/** Mode-specific configuration. */
export const MODES: Record<Mode, ModeSpec> = {
  smoke: {
    env: { SIM_SMOKE: '1', SIM_AUTO_EXIT: '1' },
    group: 'G2',
    label: '冒烟功能用例',
    suite_key: 'smoke',
  },
  assert: {
    env: { SIM_INJECT_ASSERT: '1', SIM_AUTO_EXIT: '1' },
    group: 'G3',
    label: '注入断言用例',
    suite_key: 'inject_assert',
  },
}

const SMOKE_CASE_RE = /^\[SMOKE\]\s+(\d+)\/(\d+)\s+(.+?)\s*:\s*(PASS|FAIL)(?:\s*->\s*(.+))?$/gm
const SMOKE_SUMMARY_RE = /结果:\s*通过\s*(\d+)\s*,\s*失败\s*(\d+)\s*,\s*共\s*(\d+)/
const ASSERT_SUMMARY_RE = /\[ASSERT\]\s*=+\s*results:\s*(\d+)\s*PASS,\s*(\d+)\s*FAIL,\s*(\d+)\s*TOTAL/
const ASSERT_CASE_RE = /^(PASS|FAIL)\s+(\d+)\s+(.+?)\s*\|\s*(.*)$/gm
const JSON_CASE_TYPES: Record<Mode, string> = { smoke: 'smoke_case', assert: 'assert_case' }
const JSON_SUMMARY_TYPES: Record<Mode, string> = { smoke: 'smoke_summary', assert: 'assert_summary' }

/**
 * Find the nearest ancestor containing `project/`.
 * @param cwd - Directory to search from.
 * @returns Project root path.
 */
export function findProjectRoot(cwd = '.'): string {
  return sharedFindProjectRoot(cwd, 6)
}

/**
 * Parse structured JSON-line case and summary records emitted by the simulator.
 * @param text - Simulator output.
 * @param mode - Suite mode.
 * @returns Parsed cases and the last summary object when present.
 */
export function parseJsonLines(
  text: string,
  mode: Mode,
): [SuiteCase[], Record<string, unknown> | null] {
  const caseType = JSON_CASE_TYPES[mode]
  const summaryType = JSON_SUMMARY_TYPES[mode]
  const cases: SuiteCase[] = []
  let summary: Record<string, unknown> | null = null
  for (const rawLine of pySplitLines(text)) {
    const line = rawLine.trim()
    if (!line.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_error) {
      continue
    }
    if (!isRecord(parsed) || !('type' in parsed)) continue
    const type = parsed.type
    if (type === caseType) {
      const idxValue = parsed.idx
      const totalValue = parsed.total
      const nameValue = parsed.name
      const resultValue = parsed.result
      const msgValue = parsed.msg
      cases.push({
        idx: pyInt(pyTruthy(idxValue) ? idxValue : 0),
        total: pyInt(pyTruthy(totalValue) ? totalValue : 0),
        name: pyTruthy(nameValue) ? pyStr(nameValue) : '',
        result: (pyTruthy(resultValue) ? pyStr(resultValue) : '').toUpperCase(),
        msg: pyTruthy(msgValue) ? pyStr(msgValue) : '',
      })
    } else if (type === summaryType) {
      summary = parsed
    }
  }
  return [cases, summary]
}

/**
 * Parse the `pc_sim` section of `params.yaml`.
 * @param proj - Project root.
 * @returns Parsed scalar and one-level map values.
 */
export function loadParams(proj: string): Record<string, unknown> {
  const path = join(proj, 'project', 'params.yaml')
  const cfg: Record<string, unknown> = {}
  if (!isFile(path)) return cfg
  let lines: string[]
  try {
    lines = pySplitLines(pyReadText(path))
  } catch (_error) {
    return cfg
  }
  let inPcSim = false
  let sub: string | null = null
  for (const raw of lines) {
    const hashIndex = raw.indexOf('#')
    const line = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const stripped = line.trim()
    if (indent === 0) {
      inPcSim = stripped.startsWith('pc_sim:')
      sub = null
      continue
    }
    if (!inPcSim || !stripped.includes(':')) continue
    const colon = stripped.indexOf(':')
    const key = stripped.slice(0, colon).trim()
    let rawValue = stripped.slice(colon + 1).trim()
    rawValue = rawValue.replace(/^"+/, '').replace(/"+$/, '').replace(/^'+/, '').replace(/'+$/, '')
    if (indent <= 2) {
      sub = rawValue ? null : key
      if (rawValue) cfg[key] = rawValue
    } else if (sub && rawValue) {
      const existing = cfg[sub]
      const nested: Record<string, unknown> = isRecord(existing) ? existing : {}
      nested[key] = rawValue
      cfg[sub] = nested
    }
  }
  return cfg
}

/** Parse an inline YAML flow dict used for suite environments. */
function parseInlineDict(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of text.matchAll(/(\w+)\s*:\s*"?([^",}]+)"?/g)) {
    out[(match[1] ?? '').trim()] = (match[2] ?? '').trim()
  }
  return out
}

/**
 * Read `pc_sim.func_suites` from `params.yaml`.
 * @param proj - Project root.
 * @returns Per-suite configuration records.
 */
export function loadFuncSuites(proj: string): Record<string, Record<string, unknown>> {
  const path = join(proj, 'project', 'params.yaml')
  const suites: Record<string, Record<string, unknown>> = {}
  if (!isFile(path)) return suites
  let lines: string[]
  try {
    lines = pySplitLines(pyReadText(path))
  } catch (_error) {
    return suites
  }
  let inFunc = false
  let current: string | null = null
  for (const raw of lines) {
    const hashIndex = raw.indexOf('#')
    const line = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const stripped = line.trim()
    if (!stripped.includes(':')) continue
    const colon = stripped.indexOf(':')
    const key = stripped.slice(0, colon).trim()
    const val = stripped.slice(colon + 1).trim()
    if (indent === 0) {
      inFunc = false
      current = null
      continue
    }
    if (indent <= 2) {
      inFunc = key === 'func_suites'
      current = null
      continue
    }
    if (!inFunc) continue
    if (indent <= 4) {
      if (key === 'smoke' || key === 'inject_assert' || key === 'assert') {
        current = key === 'smoke' ? 'smoke' : 'inject_assert'
        if (!suites[current]) suites[current] = {}
      } else {
        current = null
      }
    } else if (current) {
      const suite = suites[current] ?? {}
      if (key === 'env' && val.startsWith('{')) {
        suite.env = parseInlineDict(val)
      } else {
        suite[key] = val.replace(/^"+/, '').replace(/"+$/, '')
      }
      suites[current] = suite
    }
  }
  return suites
}

/** Quote a path for WSL bash, converting Windows drive paths to `/mnt/<drive>/...`. */
function wslShlex(path: string): string {
  let value = normalize(path)
  if (!value.startsWith('/') && isWindows()) {
    const match = /^([A-Za-z]):(.*)$/.exec(value)
    if (match) {
      value = `/mnt/${(match[1] ?? '').toLowerCase()}${(match[2] ?? '').replace(/\\/g, '/')}`
    }
  }
  return shlexQuote(value)
}

/**
 * Resolve the simulator executable from params or an explicit override.
 * @param proj - Project root.
 * @param cfg - Parsed `pc_sim` params.
 * @param platform - Requested platform.
 * @param override - Explicit executable override.
 * @param cwd - Working directory used to resolve relative paths.
 * @returns Absolute executable path, or null when `exe_name` is missing.
 */
export function resolveExe(
  proj: string,
  cfg: Record<string, unknown>,
  platform: 'win' | 'linux',
  override: string | undefined,
  cwd = '.',
): string | null {
  if (override) return resolveFrom(cwd, override)
  const exeNameRaw = cfg.exe_name
  if (typeof exeNameRaw !== 'string' || exeNameRaw.length === 0) return null
  let last = ''
  const platforms: Array<'win' | 'linux'> = [
    platform,
    platform === 'win' ? 'linux' : 'win',
  ]
  for (const candidatePlatform of platforms) {
    let exeName = exeNameRaw
    if (candidatePlatform === 'win' && !exeName.toLowerCase().endsWith('.exe')) {
      exeName += '.exe'
    }
    if (candidatePlatform !== 'win' && exeName.toLowerCase().endsWith('.exe')) {
      exeName = exeName.slice(0, -4)
    }
    let buildDir: string
    if (isRecord(cfg.build_dir)) {
      const chosen = cfg.build_dir[candidatePlatform]
      buildDir = typeof chosen === 'string' && chosen ? chosen : 'build'
    } else {
      buildDir = typeof cfg.build_dir === 'string' && cfg.build_dir ? cfg.build_dir : 'build'
    }
    const platformDir = typeof cfg.platform_dir === 'string' ? cfg.platform_dir : ''
    let candidates: string[]
    if (platformDir) {
      candidates = [join(proj, platformDir, buildDir, exeName)]
    } else {
      const anchor = typeof cfg.root_anchor === 'string' ? cfg.root_anchor : ''
      candidates = []
      if (anchor) {
        if (isAbsolute(anchor)) candidates.push(join(anchor, 'sim', buildDir, exeName))
        else candidates.push(join(proj, anchor, 'sim', buildDir, exeName))
      }
      candidates.push(join(proj, buildDir, exeName))
    }
    for (const candidate of candidates) {
      if (isFile(candidate)) return resolve(candidate)
    }
    last = candidates[0] ?? ''
  }
  return last ? resolveFrom(cwd, last) : null
}

/**
 * Scan full output for crash signatures.
 * @param text - Simulator output.
 * @returns Pattern/context evidence pairs.
 */
export function scanFatal(text: string): Array<{ pattern: string; context: string }> {
  return scanCrash(text, 0).map((hit: CrashHit) => ({ pattern: hit.pattern, context: hit.context }))
}

/**
 * Parse smoke suite output with JSON-line priority and regex fallback.
 * @param text - Simulator output.
 * @returns Cases plus passed/failed/total counts.
 */
export function parseSmoke(text: string): [SuiteCase[], number, number, number] {
  const parsedSmoke = parseJsonLines(text, 'smoke')
  let cases = parsedSmoke[0]
  const summary = parsedSmoke[1]
  if (cases.length > 0) {
    let passed = cases.filter(item => item.result === 'PASS').length
    let failed = cases.filter(item => item.result === 'FAIL').length
    let total = cases.length
    if (summary !== null) {
      passed = Object.prototype.hasOwnProperty.call(summary, 'passed')
        ? pyInt(summary.passed, passed)
        : passed
      failed = Object.prototype.hasOwnProperty.call(summary, 'failed')
        ? pyInt(summary.failed, failed)
        : failed
      total = Object.prototype.hasOwnProperty.call(summary, 'total')
        ? pyInt(summary.total, total)
        : total
    }
    return [cases, passed, failed, total]
  }
  cases = []
  for (const match of text.matchAll(SMOKE_CASE_RE)) {
    cases.push({
      idx: Number.parseInt(match[1] ?? '0', 10),
      total: Number.parseInt(match[2] ?? '0', 10),
      name: (match[3] ?? '').trim(),
      result: match[4] ?? '',
      msg: (match[5] ?? '').trim(),
    })
  }
  let passed = cases.filter(item => item.result === 'PASS').length
  let failed = cases.filter(item => item.result === 'FAIL').length
  let total = cases.length
  const summaryMatch = SMOKE_SUMMARY_RE.exec(text)
  if (summaryMatch) {
    passed = Number.parseInt(summaryMatch[1] ?? '0', 10)
    failed = Number.parseInt(summaryMatch[2] ?? '0', 10)
    total = Number.parseInt(summaryMatch[3] ?? '0', 10)
  }
  return [cases, passed, failed, total]
}

/**
 * Parse inject-assert suite output with JSON-line priority and regex fallback.
 * @param text - Simulator output.
 * @returns Cases plus passed/failed/total counts.
 */
export function parseAssert(text: string): [SuiteCase[], number, number, number] {
  const parsedAssert = parseJsonLines(text, 'assert')
  let cases = parsedAssert[0]
  const summary = parsedAssert[1]
  if (cases.length > 0) {
    let passed = cases.filter(item => item.result === 'PASS').length
    let failed = cases.filter(item => item.result === 'FAIL').length
    let total = cases.length
    if (summary !== null) {
      passed = Object.prototype.hasOwnProperty.call(summary, 'passed')
        ? pyInt(summary.passed, passed)
        : passed
      failed = Object.prototype.hasOwnProperty.call(summary, 'failed')
        ? pyInt(summary.failed, failed)
        : failed
      total = Object.prototype.hasOwnProperty.call(summary, 'total')
        ? pyInt(summary.total, total)
        : total
    }
    return [cases, passed, failed, total]
  }
  cases = []
  for (const match of text.matchAll(ASSERT_CASE_RE)) {
    cases.push({
      idx: Number.parseInt(match[2] ?? '0', 10),
      total: 0,
      name: (match[3] ?? '').trim(),
      result: match[1] ?? '',
      msg: (match[4] ?? '').trim(),
    })
  }
  let passed = 0
  let failed = 0
  let total = 0
  const summaryMatch = ASSERT_SUMMARY_RE.exec(text)
  if (summaryMatch) {
    passed = Number.parseInt(summaryMatch[1] ?? '0', 10)
    failed = Number.parseInt(summaryMatch[2] ?? '0', 10)
    total = Number.parseInt(summaryMatch[3] ?? '0', 10)
  } else {
    passed = cases.filter(item => item.result === 'PASS').length
    failed = cases.filter(item => item.result === 'FAIL').length
    total = cases.length
  }
  return [cases, passed, failed, total]
}

/** Heuristic detecting legacy-format features when neither parser channel matched. */
function formatDriftSuspect(text: string, mode: Mode): boolean {
  if (mode === 'smoke') return text.includes('[SMOKE]')
  return /^(?:PASS|FAIL)\s+\d+/m.test(text)
}

/** Map a Node child close signal to a Python-style negative return code. */
function closingReturnCode(code: number | null, signal: NodeJS.Signals | null): number | null {
  if (code !== null) return code
  if (signal !== null) {
    const signalNumber = (osConstants.signals as Record<string, number | undefined>)[signal]
    return signalNumber === undefined ? null : -signalNumber
  }
  return null
}

interface RunOutcome {
  rc: number | null
  timedOut: boolean
}

/** Run a command with output redirected to a log file and a kill timeout. */
function runToLog(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    logPath: string
  },
): Promise<RunOutcome> {
  return new Promise<RunOutcome>((resolvePromise) => {
    const logFd = openSync(options.logPath, 'w')
    let child
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', logFd, logFd],
      })
    } catch (error) {
      closeSync(logFd)
      void error
      resolvePromise({ rc: null, timedOut: false })
      return
    }
    closeSync(logFd)
    let settled = false
    let timedOut = false
    const finish = (rc: number | null, currentTimedOut: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ rc, timedOut: currentTimedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch (_error) {
        // Process may already have exited.
      }
    }, options.timeoutMs)
    child.once('error', () => { finish(null, timedOut) })
    child.once('close', (code, signal) => { finish(closingReturnCode(code, signal), timedOut) })
  })
}

/** Emit a result payload as JSON or human text, optionally writing an output file. */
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

/** Build the human-readable summary line block for a suite result. */
function humanResult(result: Record<string, unknown>): string {
  const group = pyStr(result.group)
  const mode = pyStr(result.mode) as Mode
  const label = MODES[mode].label
  let head = `[${group}] ${label}: ${pyStr(result.result)}`
  const total = result.total
  if (pyTruthy(total)) {
    head += ` — ${pyStr(result.passed ?? 0)}/${pyStr(total)} 通过`
  }
  const auditRaw = result.assert_audit
  const audit = isRecord(auditRaw) ? auditRaw : {}
  if (pyTruthy(audit.graded_total)) {
    head += `\n  断言强度：A ${pyStr(audit.A)} 强 / B ${pyStr(audit.B)} 仅数据层 / D ${pyStr(audit.D)} 零断言`
      + `（强断言占 ${pyStr(audit.effective_pct ?? 0)}%）`
  }
  if (pyTruthy(result.reason)) head += `\n  ${pyStr(result.reason)}`
  const failedCases = Array.isArray(result.failed_cases) ? result.failed_cases : []
  for (const rawCase of failedCases.slice(0, 10)) {
    if (!isRecord(rawCase)) continue
    head += `\n  ✗ [${pyStr(rawCase.idx)}/${pyStr(rawCase.total)}] ${pyStr(rawCase.name)}`
    if (pyTruthy(rawCase.msg)) head += ` -> ${pyStr(rawCase.msg)}`
  }
  return head
}

/** Model-facing description of the smoke/assert runner. */
export const description = 'Run the simulator smoke suite (G2) or inject-assert suite (G3), '
  + 'parse pass/fail cases, scan crash signatures, and audit assertion strength.'

/** Operation parameters mirroring the original `pc_smoke_run.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['smoke', 'assert'],
    required: true,
    description: 'smoke=SIM_SMOKE suite; assert=SIM_INJECT_ASSERT suite.',
  },
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  platform: {
    type: 'string',
    enum: ['win', 'linux'],
    description: 'Executable platform (default win on Windows, else linux).',
  },
  exe: {
    type: 'string',
    description: 'Explicit simulator executable path.',
  },
  logFile: {
    type: 'string',
    description: 'Path for simulator stdout capture.',
  },
  timeout: {
    type: 'integer',
    description: 'Suite timeout in seconds (default VERIFY_SMOKE_TIMEOUT or 600).',
  },
  out: {
    type: 'string',
    description: 'Optional result JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON to stdout.',
  },
  noAssertAudit: {
    type: 'boolean',
    description: 'Disable the static assertion-strength audit.',
  },
  caseSource: {
    type: 'string',
    description: 'Case source path (default <sim>/src/sim_smoke_cases.c).',
  },
  failOnNoassert: {
    type: 'boolean',
    description: 'Promote zero-assertion cases to a hard failure.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run a suite through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const proj = args.projectRoot
    ? resolveFrom(ctx.cwd, args.projectRoot)
    : findProjectRoot(ctx.cwd)
  const mode = args.mode
  const spec = MODES[mode]
  const platform = args.platform ?? (isWindows() ? 'win' : 'linux')
  const cfg = loadParams(proj)
  const exe = resolveExe(proj, cfg, platform, args.exe, ctx.cwd)
  if (exe === null) {
    const result = {
      group: spec.group,
      mode,
      result: 'config_error',
      reason: 'params.yaml 缺 pc_sim.exe_name（且未 --exe 显式指定）——'
        + '先跑 init_pc_verify.sh 生成骨架并补全',
    }
    const lines: string[] = []
    emitResult(result, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: result }
  }
  if (!isFile(exe)) {
    const result = {
      group: spec.group,
      mode,
      result: 'config_error',
      reason: `可执行文件不存在: ${exe}（先跑 G0 编译）`,
      exe,
    }
    const lines: string[] = []
    emitResult(result, args, ctx, lines)
    return { exitCode: 2, output: lines.join('\n'), data: result }
  }

  const suiteKey = spec.suite_key
  const suiteCfg = loadFuncSuites(proj)[suiteKey] ?? {}
  const enabled = pyStr(suiteCfg.enabled ?? 'true').toLowerCase()
  if (enabled === 'false' || enabled === 'no' || enabled === '0') {
    const result = {
      group: spec.group,
      mode,
      result: 'skipped',
      reason: `params.yaml pc_sim.func_suites.${suiteKey}.enabled=false → 跳过`,
    }
    const lines: string[] = []
    emitResult(result, args, ctx, lines)
    return { exitCode: 0, output: lines.join('\n'), data: result }
  }

  const specFile = typeof suiteCfg.spec_file === 'string' ? suiteCfg.spec_file : ''
  if (specFile) {
    const sfCands = isAbsolute(specFile)
      ? [specFile]
      : [
        join(proj, specFile),
        join(dirname(dirname(exe)), specFile),
      ]
    if (!sfCands.some(candidate => isFile(candidate))) {
      const result = {
        group: spec.group,
        mode,
        result: 'config_error',
        reason: `用例载体缺失: ${specFile}（params 声明的 spec_file 不存在）——`
          + `开启 ${suiteKey} 前先经 pc-testcase-gen 从真理源生成`
          + '（SWR 需求行号+协议原文+cmd_id_map，过 pc_assert_audit），'
          + `或关闭 func_suites.${suiteKey}.enabled 跳过本组`,
      }
      const lines: string[] = []
      emitResult(result, args, ctx, lines)
      return { exitCode: 2, output: lines.join('\n'), data: result }
    }
  }

  let cwd = dirname(dirname(exe)) || '.'
  if (!isDir(cwd)) cwd = dirname(exe) || '.'
  const env: NodeJS.ProcessEnv = { ...process.env }
  const runEnv = loadParams(proj).run_env
  if (typeof runEnv === 'string') {
    for (const pair of runEnv.split(/\s+/)) {
      const equals = pair.indexOf('=')
      if (equals === -1) continue
      env[pair.slice(0, equals).trim()] = pair.slice(equals + 1).trim()
    }
  }
  const suiteEnv = isRecord(suiteCfg.env) ? suiteCfg.env : null
  if (suiteEnv !== null) {
    for (const [key, value] of Object.entries(suiteEnv)) {
      env[key] = pyStr(value)
    }
  } else {
    for (const [key, value] of Object.entries(spec.env)) env[key] = value
  }
  const smokeEnv: Record<string, string> = {}
  if (suiteEnv !== null) {
    for (const [key, value] of Object.entries(suiteEnv)) smokeEnv[key] = pyStr(value)
  } else {
    for (const [key, value] of Object.entries(spec.env)) smokeEnv[key] = value
  }
  if (!Object.prototype.hasOwnProperty.call(smokeEnv, 'SDL_VIDEODRIVER')) {
    smokeEnv.SDL_VIDEODRIVER = 'dummy'
  }
  let timeout = args.timeout ?? DEFAULT_TIMEOUT
  if (pyTruthy(suiteCfg.timeout_s)) timeout = pyInt(suiteCfg.timeout_s, timeout)
  if (isWindows()) {
    let dllDir = process.env.PC_TWINS_DLL_DIR ?? ''
    if (!dllDir) {
      const gcc = which('gcc')
      dllDir = gcc ? dirname(gcc) : ''
    }
    if (dllDir && isDir(dllDir)) {
      env.PATH = dllDir + delimiter + (env.PATH ?? '')
    }
  }

  const logPath = args.logFile
    ? resolveFrom(ctx.cwd, args.logFile)
    : join(proj, `${mode}_run.log`)
  mkdirSync(dirname(logPath) || '.', { recursive: true })
  const childEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) childEnv[key] = value
  }

  const start = Date.now() / 1000
  let outcome: RunOutcome
  if (isWindows() && !exe.toLowerCase().endsWith('.exe')) {
    const envPrefix = Object.entries(smokeEnv)
      .map(([key, value]) => `${key}=${shlexQuote(value)}`)
      .join(' ')
    const inner = `cd ${wslShlex(cwd)} && ${envPrefix} timeout ${timeout} ${wslShlex(exe)}`
    outcome = await runToLog('wsl', ['bash', '-lc', inner], {
      timeoutMs: (timeout + 30) * 1000,
      logPath,
    })
  } else {
    outcome = await runToLog(exe, [], {
      cwd,
      env: childEnv,
      timeoutMs: timeout * 1000,
      logPath,
    })
  }
  const elapsed = pyRound(Date.now() / 1000 - start, 1)
  const rc = outcome.rc
  const timedOut = outcome.timedOut

  let text = ''
  try {
    text = pyReadText(logPath)
  } catch (_error) {
    text = ''
  }
  const parsedCases = mode === 'smoke' ? parseSmoke(text) : parseAssert(text)
  let cases = parsedCases[0]
  const passed = parsedCases[1]
  const failed = parsedCases[2]
  const total = parsedCases[3]
  const fatal = scanFatal(text)
  const stderrLines: string[] = []
  let assertAudit: Record<string, unknown> | null = null
  let auditStats: AuditStats | null = null
  if (mode === 'smoke' && cases.length > 0 && !args.noAssertAudit) {
    try {
      const src = args.caseSource
        ? resolveFrom(ctx.cwd, args.caseSource)
        : findCaseSource(exe, proj, ctx.cwd)
      const table = auditCaseSource(src)
      if (Object.keys(table).length > 0) {
        const [annotated, stats] = annotate(cases, table)
        cases = annotated
        auditStats = stats
        if (src !== null) stats.source = src
        assertAudit = stats
        const warn = formatWarning(stats)
        if (warn) stderrLines.push(warn)
      }
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      assertAudit = { error: message }
    }
  }

  const stdoutLines: string[] = []
  if (timedOut) {
    const result = {
      group: spec.group,
      mode,
      result: 'timeout',
      reason: `用例集未在 ${timeout}s 内跑完（已跑 ${passed} 通过 / ${failed} 失败）`,
      passed,
      failed,
      total,
      elapsed_s: elapsed,
      log_file: logPath,
      fatal_hits: fatal,
      cases,
    }
    emitResult(result, args, ctx, stdoutLines)
    return {
      exitCode: 3,
      output: [...stderrLines, ...stdoutLines].join('\n'),
      data: result,
    }
  }

  const exitSaysFail = rc !== 0
  const logSaysFail = failed > 0
  const noCases = total === 0
  const ok = !(exitSaysFail || logSaysFail || noCases || fatal.length > 0)
  const result: Record<string, unknown> = {
    group: spec.group,
    mode,
    result: ok ? 'passed' : 'failed',
    passed,
    failed,
    total,
    exit_code: rc,
    elapsed_s: elapsed,
    log_file: logPath,
    fatal_hits: fatal,
    failed_cases: cases.filter(item => item.result === 'FAIL'),
    cases,
  }
  if (noCases) {
    if (formatDriftSuspect(text, mode)) {
      result.reason = `日志含旧格式特征但 JSON/regex 双通道均未命中（${spec.label}）：`
        + '疑似 SIM 输出格式变更（ANSI 色码 / 字段增删 / 前缀改动）。'
        + '契约见 pc-verify SKILL.md「已知风险」JSON 行通道；'
        + `若 SIM 已输出 JSON 行仍未命中，请检查 log_file=${logPath} 首条用例行`
    } else {
      result.reason = `未解析到任何用例输出（${spec.label}）：检查 cwd=${cwd} 是否为 sim 工程根、`
        + `该 exe 是否编入用例集、环境变量 ${pyStr(Object.keys(spec.env))} 是否生效`
    }
  } else if (!ok) {
    result.reason = `${failed}/${total} 用例失败`
  }

  if (assertAudit !== null) {
    result.assert_audit = assertAudit
    const noAssertion = auditStats?.no_assertion_cases ?? []
    if (noAssertion.length > 0 && args.failOnNoassert) {
      result.result = 'failed'
      result.reason = `--fail-on-noassert：${noAssertion.length} 个用例零断言，`
        + `其 PASS 不构成功能正确性证据（${noAssertion.slice(0, 5).join(', ')}`
        + `${noAssertion.length > 5 ? ' …' : ''}）`
      emitResult(result, args, ctx, stdoutLines)
      return {
        exitCode: 1,
        output: [...stderrLines, ...stdoutLines].join('\n'),
        data: result,
      }
    }
  }
  emitResult(result, args, ctx, stdoutLines)
  return {
    exitCode: ok ? 0 : 1,
    output: [...stderrLines, ...stdoutLines].join('\n'),
    data: result,
  }
}
