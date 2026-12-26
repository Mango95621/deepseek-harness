/**
 * Multi-platform build verification with artifact gates, clean verification,
 * structured GCC diagnostics, warning capture, and artifact size baselines.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/build-check
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { ensureNativeToolchain } from './wsl-toolchain-sync.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const TIER1_RE = new RegExp([
  '\\[INFO\\]', '\\[OK\\]', '\\[ERROR\\]', '\\[WARN\\]',
  'Build ALL completed', 'APP build completed', 'Firmware build completed',
  'Starting full build', 'Creating static library', 'Library:', 'Output:', 'Copied to SDK',
].join('|'))
const ERROR_RE = /\berror\b|undefined reference|fatal error|no such file or directory|cannot find|multiple definition/i
const WARNING_RE = /\bwarning\b/i

/** Platform artifact manifest used by the build gates. */
export interface PlatformProfile {
  l0: readonly string[]
  l1: readonly string[]
  l2_glob: string
  l2_note: string
  baseline: readonly string[]
  keywords: readonly string[]
  app_only?: string
  release_zip_glob?: string
  native?: boolean
  app_root_rel?: string
  platform_triple?: string
  prj_name?: string
  build_script?: string
  timeout?: Record<string, number>
}

/** Registered platform artifact manifests (empty in this copy). */
export const PLATFORMS: Record<string, PlatformProfile> = {}

const DEFAULT_PLATFORM = ''
const CONFIG_REL = ['project', 'config', 'yxspec.json'] as const
const APP_ONLY_ARTIFACT = 'libGPS.a'
const BASELINE_THRESHOLD = 0.5
const BASELINE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'baselines')
const ANSI_RE = /\x1b\[[0-9;]*m/g

const GCC_ERROR_PATTERNS = [
  /^(?<file>(?:[A-Za-z]:[^:]+|[^:]+?)):(?<line>\d+):(?<col>\d+):\s*(?:fatal\s+)?error:\s*(?<msg>.*)$/,
  /^(?<file>(?:[A-Za-z]:[^:]+|[^:]+?)):(?<line>\d+):\s*(?:fatal\s+)?error:\s*(?<msg>.*)$/,
]
const LD_REF_RE = /^(?:[^:]+:\s+)?(?<file>[^:\s][^:\s]*\.[oc]\w*)(?::\([^)]+\))?:\s*(?<msg>undefined reference to .*)$/

const CATEGORY_RULES: ReadonlyArray<readonly [RegExp, string, number]> = [
  [/undefined reference to[\s`']+([^\s`']+)/i, 'undefined_reference', 1],
  [/implicit declaration of function\s+['`]([^'`]+)['`]/, 'implicit_declaration', 1],
  [/['`]([^'`]+)['`]\s+undeclared/i, 'undeclared_identifier', 1],
  [/(?:too few arguments|too many arguments|incompatible argument|passing argument).*?(?:to function|of)\s+['`]([^'`]+)['`]/, 'argument_mismatch', 1],
  [/(?:incompatible types?|invalid conversion|cannot convert|assignment to .* from incompatible)/i, 'incompatible_type', -1],
  [/(?:redefinition|multiple definition) of\s+['`]([^'`]+)['`]/, 'multiple_definition', 1],
  [/['`<]?([^'`>:\s]+\.h)['`>]?:\s*No such file or directory/, 'header_not_found', 1],
  [/No such file or directory/, 'header_not_found', -1],
]

const DEFAULT_TIMEOUT: Record<string, number> = {
  '--build-app': 240,
  '--build-all': 900,
  '--rebuild': 900,
  '--clean-all': 240,
}

/** One structured compiler/linker diagnostic. */
export interface BuildError {
  file: string
  line: number
  col: number
  message: string
  category: string
  symbol: string
}

/** One GCC warning. */
export interface BuildWarning {
  file: string
  line: number
  message: string
}

/** One checked artifact entry. */
export interface CheckedArtifact {
  name: string
  layer: string
  exists: boolean
  size_kb: number
}

/** One baseline regression row. */
export interface BaselineDiffRow {
  name: string
  baseline_kb: number
  current_kb: number
  delta_pct: number
}

/** Whether a line is a build framework line that is always retained.
 * @param line - parameter.
 * @returns boolean.
 */
export function isTier1(line: string): boolean {
  return TIER1_RE.test(line)
}

/** Whether a line is a GCC error line excluding framework lines.
 * @param line - parameter.
 * @returns boolean.
 */
export function isErrorLine(line: string): boolean {
  if (isTier1(line)) return false
  return ERROR_RE.test(line)
}

/** Whether a line is a GCC warning line excluding framework lines.
 * @param line - parameter.
 * @returns boolean.
 */
export function isWarningLine(line: string): boolean {
  if (isTier1(line)) return false
  return WARNING_RE.test(line)
}

/** Classify a compiler message into a category and symbol.
 * @param message - parameter.
 * @returns [string, string].
 */
export function classifyMsg(message: string): [string, string] {
  for (const [pattern, category, index] of CATEGORY_RULES) {
    const match = pattern.exec(message)
    if (match) return [category, index > 0 ? match[index] ?? '' : '']
  }
  return ['other', '']
}

/** Check whether a path exists (file or directory). */
function pathExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch (_error) {
    return false
  }
}

/** Return the size in KB rounded to one decimal, or 0 when missing. */
function sizeKb(path: string): number {
  try {
    return Math.round((statSync(path).size / 1024) * 10) / 10
  } catch (_error) {
    return 0
  }
}

/** Minimatch-style matcher supporting `*` and `?` within a path segment. */
function segmentMatcher(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
  return new RegExp(`^${escaped}$`)
}

/** Glob files directly inside a directory, matching a single path segment. */
function globInside(dir: string, pattern: string): string[] {
  const matcher = segmentMatcher(pattern)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (_error) {
    return []
  }
  return entries.filter(entry => matcher.test(entry)).map(entry => join(dir, entry))
}

/** Verify build artifacts according to the platform profile.
 * @param buildDir - parameter.
 * @param mode - parameter.
 * @param platformId - parameter.
 * @returns {
  checked: CheckedArtifact[]
  missing: string[]
  release_zip: string | null
  l2_missing: boolean
}.
 */
export function verifyArtifacts(
  buildDir: string,
  mode: string,
  platformId: string,
): {
  checked: CheckedArtifact[]
  missing: string[]
  release_zip: string | null
  l2_missing: boolean
} {
  const prof = PLATFORMS[platformId]
  if (prof === undefined) {
    return { checked: [], missing: [], release_zip: null, l2_missing: false }
  }
  const checked: CheckedArtifact[] = []
  const missing: string[] = []
  const targets: Array<[string, string]> = mode === '--build-app'
    ? [[prof.app_only ?? APP_ONLY_ARTIFACT, 'L0']]
    : [
      ...prof.l0.map(name => [name, 'L0'] as [string, string]),
      ...prof.l1.map(name => [name, 'L1'] as [string, string]),
    ]
  for (const [name, layer] of targets) {
    const path = join(buildDir, name)
    const exists = pathExists(path)
    const kb = exists ? sizeKb(path) : 0.0
    checked.push({ name, layer, exists, size_kb: kb })
    if (!exists) missing.push(`${name} [${layer}]`)
  }

  let releaseZip: string | null = null
  let l2Missing = false
  if (mode !== '--build-app') {
    if (prof.release_zip_glob) {
      const matches = globInside(buildDir, prof.release_zip_glob)
        .filter(path => pathExists(path))
        .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
      if (matches.length > 0) {
        const latest = matches.at(-1) ?? ''
        releaseZip = latest.split(/[\\/]/).at(-1) ?? latest
        checked.push({
          name: releaseZip,
          layer: 'L1',
          exists: true,
          size_kb: sizeKb(latest),
        })
      } else {
        missing.push(`{ver}.zip (${prof.release_zip_glob}) [L1]`)
      }
    }
    if (globInside(buildDir, prof.l2_glob).length === 0) l2Missing = true
  }
  return { checked, missing, release_zip: releaseZip, l2_missing: l2Missing }
}

/** Verify that build/clean temporary directories are absent or empty.
 * @param topDir - parameter.
 * @returns string[].
 */
export function verifyClean(topDir: string): string[] {
  const leftovers: string[] = []
  for (const name of ['_build', '_temp']) {
    const path = join(topDir, name)
    try {
      if (existsSync(path) && readdirSync(path).length > 0) leftovers.push(`${name}/`)
    } catch (_error) {
      // Unreadable directories are treated as absent.
    }
  }
  return leftovers
}

/** Verify clean results for native make projects.
 * @param appRoot - parameter.
 * @param triple - parameter.
 * @returns string[].
 */
export function verifyCleanNative(appRoot: string, triple = 'arm-linux-gnueabi'): string[] {
  const leftovers: string[] = []
  const outPath = join(appRoot, 'out', triple)
  try {
    if (existsSync(outPath) && readdirSync(outPath).length > 0) leftovers.push(`out/${triple}/`)
  } catch (_error) {
    // Missing or unreadable out directory is clean.
  }
  const visit = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (!entry.isDirectory()) continue
      if (entry.name === `${triple}-release` && dir.split(/[\\/]/).at(-1) === 'build') {
        try {
          if (readdirSync(full).length > 0) {
            leftovers.push(`${relative(appRoot, full).split(sep).join('/')}/`)
          }
        } catch (_error) {
          // Unreadable build directory is treated as empty.
        }
      }
      visit(full)
    }
  }
  visit(appRoot)
  return leftovers
}

/** Read the NATIVE_BUILD_ENV_SETUP environment variable. */
function nativeEnvSetup(): string {
  return (process.env.NATIVE_BUILD_ENV_SETUP ?? '').trim()
}

/** Create an md5 baseline key for a project anchor path. */
function baselineKey(buildPyPath: string): string {
  return createHash('md5').update(resolve(buildPyPath)).digest('hex').slice(0, 12)
}

/** Load an artifact size baseline, or null when no baseline exists.
 * @param key - parameter.
 * @returns Record<string, number> | null.
 */
export function loadBaseline(key: string): Record<string, number> | null {
  const file = join(BASELINE_DIR, `${key}.json`)
  if (!existsSync(file)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, number>
      : {}
  } catch (_error) {
    // Malformed baseline files act as an empty baseline.
    return {}
  }
}

/** Save an artifact size baseline.
 * @param key - parameter.
 * @param sizes - parameter.
 */
export function saveBaseline(key: string, sizes: Record<string, number>): void {
  try {
    mkdirSync(BASELINE_DIR, { recursive: true })
    writeFileSync(join(BASELINE_DIR, `${key}.json`), JSON.stringify(sizes, null, 2), 'utf8')
  } catch (_error) {
    // Baseline persistence is best-effort.
    void _error
  }
}

/** Compare current artifact sizes against a baseline.
 * @param baseline - parameter.
 * @param current - parameter.
 * @returns BaselineDiffRow[].
 */
export function diffBaseline(
  baseline: Record<string, number>,
  current: Record<string, number>,
): BaselineDiffRow[] {
  const diffs: BaselineDiffRow[] = []
  for (const [name, cur] of Object.entries(current)) {
    const base = baseline[name]
    if (base === undefined || base <= 0) continue
    const delta = (cur - base) / base
    if (Math.abs(delta) > BASELINE_THRESHOLD) {
      diffs.push({
        name,
        baseline_kb: Math.round(base * 10) / 10,
        current_kb: Math.round(cur * 10) / 10,
        delta_pct: Math.round(delta * 1000) / 10,
      })
    }
  }
  return diffs
}

/** Parse structured GCC/ld errors from build output lines.
 * @param allLines - parameter.
 * @returns BuildError[].
 */
export function parseGccErrors(allLines: readonly string[]): BuildError[] {
  const errors: BuildError[] = []
  const seen = new Set<string>()
  for (const raw of allLines) {
    const line = raw.replace(ANSI_RE, '').trimEnd()
    if (!line) continue
    let parsed: { file: string; line: number; col: number; message: string } | undefined
    for (const pattern of GCC_ERROR_PATTERNS) {
      const match = pattern.exec(line)
      if (match?.groups) {
        parsed = {
          file: (match.groups.file ?? '').trim(),
          line: Number.parseInt(match.groups.line ?? '0', 10),
          col: Number.parseInt(match.groups.col ?? '0', 10),
          message: (match.groups.msg ?? '').trim(),
        }
        break
      }
    }
    if (parsed === undefined) {
      const match = LD_REF_RE.exec(line)
      if (match?.groups) {
        parsed = {
          file: (match.groups.file ?? '').trim(),
          line: 0,
          col: 0,
          message: (match.groups.msg ?? '').trim(),
        }
      }
    }
    if (parsed === undefined) continue
    const key = `${parsed.file}\u0000${parsed.line}\u0000${parsed.col}\u0000${parsed.message.slice(0, 80)}`
    if (seen.has(key)) continue
    seen.add(key)
    const [category, symbol] = classifyMsg(parsed.message)
    errors.push({ ...parsed, category, symbol })
  }
  return errors
}

/** Parse lightweight GCC warnings from build output lines.
 * @param allLines - parameter.
 * @returns BuildWarning[].
 */
export function parseGccWarnings(allLines: readonly string[]): BuildWarning[] {
  const warns: BuildWarning[] = []
  const seen = new Set<string>()
  const pattern = /^(?<file>.+?):(?<line>\d+):(?:\d+:)?\s*warning:\s*(?<msg>.*)$/
  for (const raw of allLines) {
    const line = raw.replace(ANSI_RE, '').trimEnd()
    if (!line.toLowerCase().includes('warning')) continue
    const match = pattern.exec(line)
    if (!match?.groups) continue
    const key = `${match.groups.file ?? ''}\u0000${match.groups.line ?? ''}\u0000${(match.groups.msg ?? '').slice(0, 80)}`
    if (seen.has(key)) continue
    seen.add(key)
    warns.push({
      file: (match.groups.file ?? '').trim(),
      line: Number.parseInt(match.groups.line ?? '0', 10),
      message: (match.groups.msg ?? '').trim(),
    })
  }
  return warns
}

/** Extract build.py framework [WARN] messages.
 * @param allLines - parameter.
 * @returns string[].
 */
export function parseFrameworkWarns(allLines: readonly string[]): string[] {
  const warns: string[] = []
  const seen = new Set<string>()
  for (const raw of allLines) {
    const clean = raw.replace(ANSI_RE, '').trim()
    if (!clean.startsWith('[WARN]')) continue
    const message = clean.slice('[WARN]'.length).trim()
    if (message && !seen.has(message)) {
      seen.add(message)
      warns.push(message)
    }
  }
  return warns
}

/** Walk directories up to a depth looking for `build.py`.
 * @param root - parameter.
 * @returns string | undefined.
 */
export function discoverBuildPy(root: string): string | undefined {
  for (let depth = 1; depth <= 3; depth += 1) {
    const matches: string[] = []
    const visit = (dir: string, remaining: number): void => {
      if (remaining === 0) {
        const candidate = join(dir, 'build.py')
        if (existsSync(candidate) && statSync(candidate).isFile()) matches.push(candidate)
        return
      }
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch (_error) {
        return
      }
      for (const entry of entries) {
        if (entry.isDirectory()) visit(join(dir, entry.name), remaining - 1)
      }
    }
    visit(root, depth)
    if (matches.length > 0) return matches.sort()[0]
  }
  return undefined
}

/** Read config text tolerating invalid UTF-8 bytes. */
function readConfigText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (_error) {
    // Missing or unreadable config files are treated as absent.
    return null
  }
}

/** Resolve the build platform from CLI, config field, or config keywords.
 * @param root - parameter.
 * @param cliPlatform - parameter.
 * @param log - parameter.
 * @returns [string, string].
 */
export function resolvePlatform(
  root: string,
  cliPlatform: string | undefined,
  log: (line: string) => void,
): [string, string] {
  if (cliPlatform) return [cliPlatform, 'cli:--platform']

  const cfgPath = join(root, ...CONFIG_REL)
  const text = readConfigText(cfgPath)
  if (text) {
    let cfg: unknown
    try {
      cfg = JSON.parse(text)
    } catch (_error) {
      cfg = null
    }
    const val = typeof cfg === 'object' && cfg !== null && !Array.isArray(cfg)
      ? (cfg as Record<string, unknown>).platform
      : null
    if (typeof val === 'string' && val) {
      if (Object.hasOwn(PLATFORMS, val)) return [val, 'config:.platform']
      const available = Object.keys(PLATFORMS).sort().join('/')
      log(`[WARN] ${CONFIG_REL.join('/')} 的 platform=${JSON.stringify(val)} 不是已知平台`
        + `（${available}），该字段已忽略`)
    }
    const low = text.toLowerCase()
    const hits = Object.entries(PLATFORMS)
      .filter(([, prof]) => prof.keywords.some(keyword => low.includes(keyword.toLowerCase())))
      .map(([id]) => id)
    if (hits.length === 1 && hits[0] !== undefined) return [hits[0], 'config:keywords']
  }
  return [DEFAULT_PLATFORM, 'default']
}

/** Extract error lines and nearby context, truncating long context lines.
 * @param allLines - parameter.
 * @param contextBefore - parameter.
 * @param ctxMaxLen - parameter.
 * @returns { output: string[]; errorCount: number }.
 */
export function extractErrorsWithContext(
  allLines: readonly string[],
  contextBefore = 3,
  ctxMaxLen = 200,
): { output: string[]; errorCount: number } {
  let errorCount = 0
  const output: string[] = []
  let lastPrintedIdx = -1
  for (let i = 0; i < allLines.length; i += 1) {
    const line = allLines[i] ?? ''
    if (!isErrorLine(line)) continue
    errorCount += 1
    const start = Math.max(lastPrintedIdx + 1, i - contextBefore)
    for (let j = start; j <= i; j += 1) {
      const original = allLines[j] ?? ''
      let ctxLine = original
      if (j < i && !isErrorLine(ctxLine) && ctxLine.length > ctxMaxLen) {
        ctxLine = ctxLine.slice(0, ctxMaxLen) + `  ...（共 ${original.length} 字符，已截断）`
      }
      output.push(ctxLine)
    }
    lastPrintedIdx = i
  }
  return { output, errorCount }
}

/** Default python executable for running project build.py scripts. */
function pythonExecutable(): string {
  return process.env.YXSPEC_PYTHON ?? process.env.PYTHON
    ?? (process.platform === 'win32' ? 'python' : 'python3')
}

/** Run a command, streaming stdout+stderr lines, with a timeout budget. */
async function runCmdStreaming(
  cmd: readonly string[],
  workDir: string,
  env: NodeJS.ProcessEnv,
  timeoutSeconds: number,
  banner: string | undefined,
  log: (line: string) => void,
): Promise<{ rc: number; lines: string[] }> {
  if (banner) log(banner)
  return await new Promise((resolvePromise) => {
    const allLines: string[] = []
    let pending = ''
    let timedOut = false
    let settled = false
    const child = spawn(cmd[0] ?? '', cmd.slice(1), {
      cwd: workDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const consume = (chunk: Buffer): void => {
      pending += chunk.toString('utf8')
      let index = pending.indexOf('\n')
      while (index >= 0) {
        const line = pending.slice(0, index).trimEnd()
        pending = pending.slice(index + 1)
        allLines.push(line)
        if (isTier1(line)) log(line)
        index = pending.indexOf('\n')
      }
    }
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
      log(`\n[ERROR] 编译超时（已超过 ${Math.floor(timeoutSeconds / 60)} 分钟），强制终止`)
    }, timeoutSeconds * 1000)
    const finish = (rc: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (pending !== '') {
        const line = pending.trimEnd()
        pending = ''
        allLines.push(line)
        if (isTier1(line)) log(line)
      }
      resolvePromise({ rc: timedOut ? -1 : rc, lines: allLines })
    }
    child.on('error', (error) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      log(`[ERROR] 启动编译命令失败: ${error.message}`)
      resolvePromise({ rc: 1, lines: [] })
    })
    child.on('close', (code) =>{  finish(code ?? -1) })
  })
}

/** Run a build.py project build for the given mode. */
async function runPythonBuild(
  mode: string,
  buildPyPath: string,
  env: NodeJS.ProcessEnv,
  timeoutSeconds: number | undefined,
  log: (line: string) => void,
): Promise<{ rc: number; lines: string[] }> {
  const timeout = timeoutSeconds ?? DEFAULT_TIMEOUT[mode] ?? 600
  const cmd = [pythonExecutable(), buildPyPath, mode]
  return runCmdStreaming(
    cmd, dirname(buildPyPath), env, timeout,
    `[INFO] 编译命令: python ${cmd.slice(1).join(' ')}`, log,
  )
}

/** Run a native make project build for the given mode. */
async function runNativeBuild(
  mode: string,
  appRoot: string,
  prof: PlatformProfile,
  timeoutSeconds: number | undefined,
  log: (line: string) => void,
): Promise<{ rc: number; lines: string[] }> {
  const triple = prof.platform_triple ?? ''
  const prj = prof.prj_name ?? ''
  const envSetup = nativeEnvSetup()
  const prelude = envSetup
    ? `unset LD_LIBRARY_PATH; source "${envSetup}"`
    : 'unset LD_LIBRARY_PATH'
  let script: string
  if (mode === '--clean-all') {
    script = `${prelude} && make PRJ_NAME=${prj} PLATFORM=${triple} clean && rm -rf out/${triple}`
  } else if (mode === '--rebuild') {
    script = `${prelude} && make PRJ_NAME=${prj} PLATFORM=${triple} clean && ./${prof.build_script ?? ''}`
  } else {
    script = `${prelude} && ./${prof.build_script ?? ''}`
  }
  const timeout = timeoutSeconds ?? prof.timeout?.[mode] ?? DEFAULT_TIMEOUT[mode] ?? 600
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.LD_LIBRARY_PATH
  return runCmdStreaming(
    ['bash', '-c', script], appRoot, env, timeout,
    `[INFO] 原生构建命令: ${script}`, log,
  )
}

/** Model-facing description of the build verification script. */
export const description = 'Build the project through build.py or a native make profile, '
  + 'verify artifacts/cleanup and size baselines, and report structured GCC diagnostics as JSON.'

/** Operation parameters mirroring the original `build_check.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['--build-app', '--build-all', '--clean-all', '--rebuild'],
    description: 'Build mode; defaults to --build-all.',
  },
  json: { type: 'boolean', description: 'Emit structured JSON result (always returned as data).' },
  timeout: { type: 'integer', description: 'Override timeout in seconds.' },
  platform: { type: 'string', description: 'Explicit platform id.' },
  root: { type: 'string', description: 'Workspace root; defaults to ctx.cwd.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run build verification through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured result JSON.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const validModes = new Set(['--build-app', '--build-all', '--clean-all', '--rebuild'])
  const mode = args.mode ?? '--build-all'
  const logs: string[] = []
  const log = (line: string): void => { logs.push(line) }
  if (!validModes.has(mode)) {
    return {
      exitCode: 2,
      output: `[ERROR] 无效模式: ${mode}\n[ERROR] 支持的模式: ${[...validModes].sort().join(', ')}`,
    }
  }
  const cliPlatform = args.platform
  if (cliPlatform && !Object.hasOwn(PLATFORMS, cliPlatform)) {
    const available = Object.keys(PLATFORMS).sort().join(', ') || '（PLATFORMS 为空，请先登记平台）'
    return { exitCode: 2, output: `[ERROR] --platform=${cliPlatform} 未知；可选平台: ${available}` }
  }

  const started = Date.now()
  let exitCode = 1
  let allLines: string[] = []
  let artResult: {
    checked: CheckedArtifact[]
    missing: string[]
    release_zip: string | null
    l2_missing: boolean
  } | null = null
  let cleanVerified: boolean | null = null
  let baselineDiff: BaselineDiffRow[] = []
  let gccWarns: BuildWarning[] = []
  let frameworkWarns: string[] = []
  const isCleanMode = mode === '--clean-all'
  let platformId: string | null = null
  let platformSrc: string | null = null
  let appRoot = ''
  let native = false
  let topDir = ''

  const finalize = (): ScriptResult => {
    const elapsed = Math.round((Date.now() - started) / 10) / 100
    const resultStr = exitCode === 0 ? 'passed' : exitCode === 1 ? 'failed' : 'toolchain_error'
    const out = {
      result: resultStr,
      elapsed_s: elapsed,
      exit_code: exitCode,
      mode,
      builder: native ? 'native-make' : 'build.py',
      platform: { id: platformId, source: platformSrc },
      errors: parseGccErrors(allLines),
      warnings: parseGccWarnings(allLines),
      framework_warns: frameworkWarns,
      artifacts: artResult,
      clean_verified: cleanVerified,
      baseline_diff: baselineDiff,
    }
    if (args.json === true) log(JSON.stringify(out, null, 2))
    return { exitCode, output: logs.join('\n'), data: out }
  }

  try {
    const root = args.root !== undefined ? resolve(ctx.cwd, args.root) : ctx.cwd
    const resolved = resolvePlatform(root, cliPlatform, log)
    platformId = resolved[0]
    platformSrc = resolved[1]
    const prof = platformId ? PLATFORMS[platformId] : undefined
    if (platformId === '' || prof === undefined) {
      log('[ERROR] 未配置平台：请在 project/config/yxspec.json 的 platform 字段、'
        + '--platform 指定，并在 PLATFORMS 中登记该平台的产物清单')
      exitCode = 2
      return finalize()
    }
    native = Boolean(prof.native)
    log(`[INFO] 平台: ${platformId}（来源: ${platformSrc}）`)

    let buildDir: string
    let baselineAnchor: string
    if (native) {
      appRoot = resolve(root, ...(prof.app_root_rel ?? '').split('/').filter(Boolean))
      if (!existsSync(appRoot) || !statSync(appRoot).isDirectory()) {
        log(`[ERROR] 应用工程目录不存在: ${appRoot}`)
        exitCode = 2
        return finalize()
      }
      topDir = appRoot
      buildDir = appRoot
      baselineAnchor = appRoot
      log(`[INFO] 应用工程: ${appRoot}`)
      log(`[INFO] 构建模式: ${mode}`)
      if (!nativeEnvSetup()) {
        log('[ERROR] 原生 make 工程构建需要环境变量 NATIVE_BUILD_ENV_SETUP 指向工具链环境脚本')
        exitCode = 2
        return finalize()
      }
    } else {
      const buildPy = discoverBuildPy(root)
      if (buildPy === undefined) {
        log('[ERROR] 未找到 build.py 编译脚本')
        exitCode = 2
        return finalize()
      }
      topDir = dirname(buildPy)
      buildDir = join(topDir, '_build')
      baselineAnchor = buildPy
      log(`[INFO] 编译脚本: ${buildPy}`)
      log(`[INFO] 构建模式: ${mode}`)
    }

    const env: NodeJS.ProcessEnv = { ...process.env }
    if (!native) {
      try {
        const toolchain = ensureNativeToolchain()
        if (toolchain.active) {
          if (toolchain.cross_root) env.CROSS_TOOLCHAIN_ROOT = toolchain.cross_root
          const extra = [toolchain.cmake_dir, toolchain.ninja_dir].filter(
            (dir): dir is string => typeof dir === 'string' && dir.length > 0,
          )
          if (extra.length > 0) env.PATH = [...extra, env.PATH ?? ''].join(delimiter)
          log(`[INFO] 工具链同步: ${toolchain.note}`)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`[WARN] WSL 工具链同步失败，回退到现有环境变量: ${message}`)
      }
    }

    let rawCode = 1
    if (native) {
      if (mode === '--rebuild') log('[INFO] 原生 rebuild（make clean + build）...\n')
      else if (isCleanMode) log('[INFO] 执行清理...\n')
      else log('[INFO] 启动编译...\n')
      const result = await runNativeBuild(mode, appRoot, prof, args.timeout, log)
      rawCode = result.rc
      allLines = [...allLines, ...result.lines]
    } else if (mode === '--rebuild') {
      log('[INFO] 执行清理（rebuild 前置步骤）...\n')
      const clean = await runPythonBuild('--clean-all', baselineAnchor, env, args.timeout, log)
      allLines = [...allLines, ...clean.lines]
      if (clean.rc !== 0) {
        log(`\n[ERROR] 清理失败（退出码 ${clean.rc}），rebuild 中止`)
        rawCode = clean.rc
      } else {
        log('\n[INFO] 清理完成，启动全量编译...\n')
        const build = await runPythonBuild('--build-all', baselineAnchor, env, args.timeout, log)
        rawCode = build.rc
        allLines = [...allLines, ...build.lines]
      }
    } else if (isCleanMode) {
      log('[INFO] 执行清理...\n')
      const clean = await runPythonBuild('--clean-all', baselineAnchor, env, args.timeout, log)
      rawCode = clean.rc
      allLines = clean.lines
    } else {
      log('[INFO] 启动编译...\n')
      const build = await runPythonBuild(mode, baselineAnchor, env, args.timeout, log)
      rawCode = build.rc
      allLines = build.lines
    }

    gccWarns = parseGccWarnings(allLines)
    frameworkWarns = parseFrameworkWarns(allLines)
    log('')

    if (isCleanMode) {
      const leftovers = native ? verifyCleanNative(appRoot) : verifyClean(topDir)
      cleanVerified = leftovers.length === 0
    } else if (mode === '--rebuild' && !native) {
      const leftovers = verifyClean(topDir)
      cleanVerified = leftovers.length === 0
    }

    if (rawCode === 0 && !isCleanMode) {
      artResult = verifyArtifacts(buildDir, mode, platformId)
      const missing = artResult.missing
      if (missing.length > 0) {
        exitCode = 1
        const who = native ? prof.build_script ?? 'make' : 'build.py'
        log(`❌ 编译失败（产物缺失，exit=0 但 ${who} 吞掉了错误）\n`)
        log(`[ERROR] 缺失产物（${missing.length} 项）：`)
        log('-'.repeat(60))
        for (const item of missing) log(`  - ${item}`)
        log('-'.repeat(60))
      } else {
        exitCode = 0
        const l0Ok = artResult.checked.filter(a => a.layer === 'L0' && a.exists).length
        const l1Ok = artResult.checked.filter(a => a.layer === 'L1' && a.exists).length
        log('✅ 编译成功')
        log(`[OK] 产物校验: ${artResult.checked.length} 项齐全 (L0:${l0Ok} L1:${l1Ok})`)
        const currentSizes: Record<string, number> = {}
        for (const artifact of artResult.checked) {
          if (prof.baseline.includes(artifact.name) && artifact.exists) {
            currentSizes[artifact.name] = artifact.size_kb
          }
        }
        if (Object.keys(currentSizes).length > 0) {
          const key = `${baselineKey(baselineAnchor)}_${platformId}`
          const baseline = loadBaseline(key)
          if (baseline === null) {
            saveBaseline(key, currentSizes)
            const tracked = Object.entries(currentSizes)
              .map(([name, value]) => `${name}=${value.toFixed(1)}KB`).join(' ')
            log(`[OK] 大小基线: 首次记录 (${tracked})`)
          } else {
            baselineDiff = diffBaseline(baseline, currentSizes)
            if (baselineDiff.length > 0) {
              log(`[WARN] 大小基线波动（超 ±${Math.trunc(BASELINE_THRESHOLD * 100)}%）：`)
              for (const row of baselineDiff) {
                const sign = row.delta_pct >= 0 ? '+' : ''
                log(`  - ${row.name}: ${row.baseline_kb}→${row.current_kb} KB (${sign}${row.delta_pct.toFixed(1)}%)`)
              }
            } else {
              log('[OK] 大小基线: 无显著波动')
            }
            saveBaseline(key, currentSizes)
          }
        }
        if (mode !== '--build-app' && artResult.l2_missing) {
          log(`[INFO] L2 提示: ${prof.l2_note}`)
        }
      }
    } else if (rawCode === -1) {
      exitCode = 2
      log('❌ 编译超时（工具链错误）')
    } else if (isCleanMode) {
      if (cleanVerified === true) {
        exitCode = 0
        if (native) log('✅ 清理完成（out/<triple>/ 与各模块 build/ 目录已清空）')
        else log('✅ 清理完成（_build/ _temp/ 已清空）')
      } else {
        const leftovers = native ? verifyCleanNative(appRoot) : verifyClean(topDir)
        exitCode = 1
        log(`❌ 清理未净（exit=0 但目录残留）: ${leftovers.join(' ')}`)
      }
    } else {
      exitCode = 1
      log('❌ 编译失败\n')
      const { output: errorOutput, errorCount } = extractErrorsWithContext(allLines)
      if (errorOutput.length > 0) {
        log(`[ERROR] 错误详情（共 ${errorCount} 个错误行）：`)
        log('-'.repeat(60))
        for (const line of errorOutput) log(`  ${line}`)
        log('-'.repeat(60))
      } else {
        log('[ERROR] 未识别出具体错误行，输出末尾 30 行日志：')
        log('-'.repeat(60))
        for (const line of allLines.slice(-30)) log(`  ${line}`)
        log('-'.repeat(60))
      }
    }

    if (mode === '--rebuild' && cleanVerified === false && !native) {
      const leftovers = verifyClean(topDir)
      log(`[WARN] rebuild 前置清理未净: ${leftovers.join(' ')}（已继续全量编译）`)
    }

    if (!isCleanMode) {
      if (gccWarns.length > 0) {
        const show = Math.min(10, gccWarns.length)
        log(`\n[WARN] GCC 编译警告 ${gccWarns.length} 条（显示前 ${show}）：`)
        for (const warn of gccWarns.slice(0, show)) {
          log(`  ${warn.file}:${warn.line}: ${warn.message}`)
        }
        if (gccWarns.length > 10) log(`  ... 还有 ${gccWarns.length - 10} 条`)
      }
      if (frameworkWarns.length > 0) {
        const show = Math.min(10, frameworkWarns.length)
        log(`\n[WARN] 框架构建警告 ${frameworkWarns.length} 条（build.py [WARN]，显示前 ${show}）：`)
        for (const warn of frameworkWarns.slice(0, show)) log(`  ${warn}`)
        if (frameworkWarns.length > 10) log(`  ... 还有 ${frameworkWarns.length - 10} 条`)
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(message)
  }
  return finalize()
}
