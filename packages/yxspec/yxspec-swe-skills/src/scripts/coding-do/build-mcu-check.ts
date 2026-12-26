/**
 * Normalize a remote Keil MCU build into the same JSON result shape as build_check.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/build-mcu-check
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { delimiter, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { classifyMsg } from './build-check.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const REMOTE_BUILD_CANDIDATES = [
  'scripts/remote_build.py',
  '.agents/skills/编译验证技能/scripts/remote_build.py',
]
const PLATFORM_ID = 'mcu_keil'

const CC_RE = /^(?<file>[^()\r\n]+?)\((?<line>\d+)\)\s*:\s*(?<sev>error|warning|fatal error)\s*:?\s*(?<msg>.*)$/i
const LD_RE = /^(?<file>[^\r\n:]+\.axf)\s*:\s*(?<sev>error|warning)\s*:\s*(?<msg>L\d+[EW].*)$/i
const STAT_ERR = /(\d+)\s+Error/gi
const STAT_WARN = /(\d+)\s+Warning/gi

/** One normalized compiler/linker diagnostic. */
export interface KeilDiagnostic {
  file: string
  line: number
  col: number
  message: string
  category?: string
  symbol?: string
}

/** Parsed Keil log payload. */
export interface KeilLogResult {
  available: boolean
  errors: KeilDiagnostic[]
  warnings: KeilDiagnostic[]
  stats: { errors: number | null; warnings: number | null }
}

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Decode GBK bytes with replacement for invalid sequences. */
function decodeGbk(data: Buffer): string {
  try {
    return new TextDecoder('gbk', { fatal: false }).decode(data)
  } catch (_error) {
    // Without GBK ICU data fall back to UTF-8 decoding.
    return data.toString('utf8')
  }
}

/** Normalize a Keil diagnostic path relative to src_root.
 * @param raw - parameter.
 * @param srcRoot - parameter.
 * @returns string.
 */
export function normalizeKeilPath(raw: string, srcRoot: string): string {
  const p = raw.trim().replace(/^"+|"+$/g, '').replaceAll('\\', '/')
  if (/^[A-Za-z]:\//.test(p)) {
    const match = /\/keil_remote_build\/[^/]+\/[^/]+\/(.*)$/.exec(p)
    return match?.[1] ?? p
  }
  try {
    const projectPath = join(srcRoot, 'project', p)
    const { relative, isAbsolute } = pathRelative(srcRoot, projectPath)
    return isAbsolute ? p : relative.replaceAll('\\', '/')
  } catch (_error) {
    // Unresolvable paths stay as reported.
    return p
  }
}

/** Resolve and compute a relative path, throwing when outside the base. */
function pathRelative(base: string, target: string): { relative: string; isAbsolute: boolean } {
  const resolvedBase = resolve(base)
  const resolvedTarget = resolve(target)
  const normalizedBase = resolvedBase.replaceAll('\\', '/').replace(/\/+$/, '')
  const normalizedTarget = resolvedTarget.replaceAll('\\', '/')
  if (normalizedTarget === normalizedBase) return { relative: '', isAbsolute: false }
  const prefix = normalizedBase + '/'
  if (normalizedTarget.startsWith(prefix)) {
    return { relative: normalizedTarget.slice(prefix.length), isAbsolute: false }
  }
  return { relative: target, isAbsolute: true }
}

/** Fallback Keil classification when build_check produces no category. */
function keilClassify(message: string): [string, string] {
  const category = classifyMsg(message)
  if (category[0] !== 'other') return category
  const undef = /Undefined symbol\s+(\S+)/i.exec(message)
  if (undef) return ['undefined_reference', undef[1] ?? '']
  if (/identifier\s+"[^"]+"\s+is undefined/i.test(message)) {
    return ['undeclared', /"([^"]+)"/.exec(message)?.[1] ?? '']
  }
  if (/cannot open source input file/i.test(message)) return ['missing_header', '']
  return ['other', '']
}

/** Parse a Keil build.log into errors, warnings, and last summary counts.
 * @param logPath - parameter.
 * @param srcRoot - parameter.
 * @returns KeilLogResult.
 */
export function parseKeilLog(logPath: string, srcRoot: string): KeilLogResult {
  if (!isFile(logPath)) {
    return { available: false, errors: [], warnings: [], stats: { errors: null, warnings: null } }
  }
  const text = decodeGbk(readFileSync(logPath))
  const errors: KeilDiagnostic[] = []
  const warnings: KeilDiagnostic[] = []
  const seen = new Set<string>()
  for (const raw of text.split(/\r\n|[\n\r]/)) {
    const line = raw.trimEnd()
    const match = CC_RE.exec(line) ?? LD_RE.exec(line)
    if (!match?.groups) continue
    const groups = match.groups
    const file = groups.file ?? ''
    const isLd = file.toLowerCase().endsWith('.axf')
    const message = (groups.msg ?? '').trim()
    const item: KeilDiagnostic = {
      file: isLd ? '' : normalizeKeilPath(file, srcRoot),
      line: isLd ? 0 : Number.parseInt(groups.line ?? '0', 10) || 0,
      col: 0,
      message,
    }
    const key = `${item.file}\u0000${item.line}\u0000${message.slice(0, 80)}`
    if (seen.has(key)) continue
    seen.add(key)
    if ((groups.sev ?? '').toLowerCase().startsWith('error')
      || (groups.sev ?? '').toLowerCase().startsWith('fatal')) {
      const [category, symbol] = keilClassify(message)
      item.category = category
      item.symbol = symbol
      errors.push(item)
    } else {
      warnings.push(item)
    }
  }
  const se = [...text.matchAll(STAT_ERR)]
  const sw = [...text.matchAll(STAT_WARN)]
  return {
    available: true,
    errors,
    warnings,
    stats: {
      errors: se.length > 0 ? Number.parseInt(se.at(-1)?.[1] ?? '0', 10) : null,
      warnings: sw.length > 0 ? Number.parseInt(sw.at(-1)?.[1] ?? '0', 10) : null,
    },
  }
}

/** Split a shell-like interpreter command string. */
function shlexSplit(spec: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: string | null = null
  for (let i = 0; i < spec.length; i += 1) {
    const ch = spec[i] ?? ''
    if (quote !== null) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < spec.length) {
        i += 1
        current += spec[i] ?? ''
      } else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        parts.push(current)
        current = ''
      }
    } else if (ch === '\\' && i + 1 < spec.length) {
      i += 1
      current += spec[i] ?? ''
    } else {
      current += ch
    }
  }
  if (current) parts.push(current)
  return parts
}

/** Locate an executable on PATH. */
function which(exe: string): string | undefined {
  const pathVar = process.env.PATH ?? ''
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Select the interpreter used to execute remote_build. */
function pickInterpreter(cli: string): string[] | null {
  const spec = cli || (process.env.YXSPEC_MCU_BUILD_PY ?? '')
  if (spec) return shlexSplit(spec)
  for (const exe of ['py.exe', 'py']) {
    if (which(exe) !== undefined) return [exe, '-3.11']
  }
  return null
}

/** Model-facing description of the MCU build checker. */
export const description = 'Normalize a remote Keil MCU rebuild (or an existing build.log) into '
  + 'build_check-compatible JSON; exits 0 on pass, 1 on compile/link errors, 2 on toolchain errors.'

/** Operation parameters mirroring the original `build_mcu_check.py` CLI flags. */
export const parameters = {
  srcRoot: {
    type: 'string',
    required: true,
    description: 'MCU project root containing project/cortex-m4.uvprojx.',
  },
  remoteBuild: { type: 'string', description: 'Path to remote_build.py; auto-detected when omitted.' },
  py: { type: 'string', description: 'Interpreter command used to run remote_build, e.g. "py.exe -3.11".' },
  logOnly: { type: 'string', description: 'Parse an existing build.log without triggering a remote build.' },
  timeout: { type: 'integer', description: 'Remote build timeout in seconds; defaults to 1800.' },
  json: { type: 'boolean', description: 'Emit JSON (the output is always JSON).' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the MCU build checker through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and normalized result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const started = Date.now()
  const srcRoot = resolve(ctx.cwd, args.srcRoot)
  const logs: string[] = []
  const out: Record<string, unknown> = {
    builder: 'keil_remote',
    mode: '--rebuild',
    platform: { id: PLATFORM_ID, source: 'track_env' },
    remote_rc: null,
    toolchain_error: '',
  }

  const shownRoot = normalize(args.srcRoot)
  let log: string
  let logDisplay: string
  let remoteRc: number
  if (args.logOnly) {
    log = resolve(ctx.cwd, args.logOnly)
    logDisplay = normalize(args.logOnly).replaceAll('\\', '/')
    remoteRc = 0
  } else {
    log = join(srcRoot, 'build.log')
    logDisplay = join(shownRoot, 'build.log').replaceAll('\\', '/')
    const rb = args.remoteBuild
      ? resolve(ctx.cwd, args.remoteBuild)
      : REMOTE_BUILD_CANDIDATES
        .map(candidate => join(ctx.cwd, candidate))
        .find(candidate => isFile(candidate))
    const interp = pickInterpreter(args.py ?? '')
    if (!isFile(join(srcRoot, 'project', 'cortex-m4.uvprojx'))) {
      out.toolchain_error = `MCU 工程未检出或缺 project/cortex-m4.uvprojx: ${shownRoot}`
    } else if (rb === undefined || !isFile(rb)) {
      out.toolchain_error = '编译验证技能 remote_build.py 不在位（宿主技能库未安装 编译验证技能）'
    } else if (interp === null) {
      out.toolchain_error = '无可用解释器跑 remote_build（需 py.exe 原生 Windows Python 或装有 paramiko 的 python）'
    }
    if (out.toolchain_error) {
      remoteRc = 2
    } else {
      if (isFile(log)) unlinkSync(log)
      const cmd = [...(interp ?? []), String(rb), '--mode', 'full', '--src-root', srcRoot]
      logs.push(`[build_mcu_check] $ ${cmd.join(' ')}`)
      const timeoutSeconds = args.timeout ?? 1800
      const proc = spawnSync(cmd[0] ?? '', cmd.slice(1), {
        encoding: 'utf8',
        timeout: timeoutSeconds * 1000,
        windowsHide: true,
      })
      if (proc.error !== undefined) {
        const code = 'code' in proc.error ? String(proc.error.code) : ''
        if (code === 'ETIMEDOUT') {
          out.toolchain_error = `remote_build 超时（>${timeoutSeconds}s）`
        } else {
          out.toolchain_error = `remote_build 启动失败: ${proc.error.message}`
        }
        remoteRc = 2
      } else {
        if (proc.stdout) logs.push(proc.stdout.trimEnd())
        if (proc.stderr) logs.push(proc.stderr.trimEnd())
        remoteRc = proc.status ?? 2
      }
    }
  }
  out.remote_rc = remoteRc

  const parsed = parseKeilLog(log, srcRoot)
  const nErr = parsed.errors.length || (parsed.stats.errors ?? 0)
  let exitCode: number
  if (nErr > 0) {
    exitCode = 1
  } else if ((remoteRc === 0 || remoteRc === 1) && !out.toolchain_error) {
    exitCode = 0
  } else {
    exitCode = 2
    out.toolchain_error = out.toolchain_error
      || `remote_build rc=${remoteRc} 且日志无错误行（连接失败 / UV4 异常 / 产物缺失）`
  }

  const resultName = exitCode === 0 ? 'passed' : exitCode === 1 ? 'failed' : 'toolchain_error'
  const logFile = logDisplay
  Object.assign(out, {
    result: resultName,
    exit_code: exitCode,
    elapsed_s: Math.round((Date.now() - started) / 10) / 100,
    errors: parsed.errors,
    warnings: parsed.warnings,
    log_file: logFile,
    log_stats: parsed.stats,
  })
  if (args.json === true) {
    logs.push(JSON.stringify(out, null, 2))
  } else {
    logs.push(`[build_mcu_check] result=${resultName} errors=${parsed.errors.length} `
      + `warnings=${parsed.warnings.length} ${String(out.toolchain_error)}`)
  }
  return { exitCode, output: logs.join('\n'), data: out }
}
