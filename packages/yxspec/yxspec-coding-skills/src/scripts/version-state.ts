/**
 * Single-source version ledger, APP_VERSION macro parser, and gate scanner.
 *
 * Both the release-promote and sdk-release skills share this module in place of
 * their identical `version_state.py` copies.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/version-state
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const STAGE_ORDER = ['alpha', 'beta', 'rc', 'release'] as const
const COMMANDS = [
  'parse', 'read-macros', 'write-macro', 'state-get', 'state-append-history',
  'bump', 'promote', 'gate-scan', 'reconcile', 'last-tag', 'list-tags',
] as const
const BUMP_KINDS = ['seq', 'upgrade'] as const

/** A parsed APP_VERSION macro split into its named fields. */
interface ParsedAppVer {
  customer: string
  upgrade: string
  product: string
  platform: string
  hardware: string
  feat: string
  stage: (typeof STAGE_ORDER)[number]
  seq: number | null
}

/** One JSON object read from a state or credential file. */
type JsonRecord = Record<string, unknown>

/** Result of scanning UT/IT/static/defect reports. */
interface GateScanResult {
  ut_passed: boolean | null
  it_passed: boolean | null
  static_clean: boolean | null
  critical_defect_count: number
  _ut_verdict: string
  _it_verdict: string
}

/** Resolved workspace paths used by file-backed commands. */
interface VersionStatePaths {
  root: string
  appSrc: string
  configDir: string
  appVer: string
  chipVer: string
  stateFile: string
}

/** Outcome of running one `version_state` subcommand. */
export interface VersionStateCommandResult {
  /** Process-style exit code. */
  rc: number
  /** Captured stdout text. */
  stdout: string
  /** Captured stderr text. */
  stderr: string
}

/** Outcome of running one git command. */
export interface GitCommandResult {
  /** Process exit code, or -1 when git could not run. */
  rc: number
  /** Captured stdout text. */
  stdout: string
  /** Captured stderr text, including spawn errors. */
  stderr: string
}

/** Model-facing description of the version-state ledger operations. */
export const description = 'Parse and format APP_VERSION, read or write version macros, '
  + 'maintain project/releases/version-state.json, compute bump/promote transitions, '
  + 'scan UT/IT/static gates, and reconcile macros with the ledger.'

/** Operation parameters mirroring the original `version_state.py` CLI flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: COMMANDS,
    required: true,
    description: 'Subcommand to run.',
  },
  appVer: {
    type: 'string',
    description: 'APP_VERSION string for parse.',
  },
  key: {
    type: 'string',
    description: 'Macro key for write-macro.',
  },
  value: {
    type: 'string',
    description: 'Macro value for write-macro.',
  },
  path: {
    type: 'string',
    description: 'Dot-separated field path for state-get; empty reads the whole state.',
  },
  event: {
    type: 'string',
    description: 'History event name for state-append-history.',
  },
  field: {
    type: 'array',
    items: { type: 'string' },
    description: 'key=value history fields; JSON values are parsed when possible.',
  },
  kind: {
    type: 'string',
    enum: BUMP_KINDS,
    description: 'Bump kind for bump.',
  },
  to: {
    type: 'string',
    enum: STAGE_ORDER,
    description: 'Target stage for promote.',
  },
  enforceGate: {
    type: 'boolean',
    description: 'Validate gates before promote succeeds.',
  },
  confirm: {
    type: 'boolean',
    description: 'Explicit confirmation for rc to release promotion.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Missing file error corresponding to Python FileNotFoundError. */
class MissingFileError extends Error {
  constructor(path: string) {
    super(path)
    this.name = 'MissingFileError'
  }
}

/** Missing macro error corresponding to Python KeyError. */
class KeyLookupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeyLookupError'
  }
}

/** Logical value error corresponding to Python ValueError. */
class ValueErrorLike extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValueErrorLike'
  }
}

/** Non-zero git command error corresponding to Python CalledProcessError. */
class GitCommandError extends Error {
  constructor(rc: number, args: readonly string[], stderr: string) {
    super(`Command ${JSON.stringify(['git', ...args])} returned non-zero exit status ${rc}.${stderr.length > 0 ? `\n${stderr}` : ''}`)
    this.name = 'GitCommandError'
  }
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists as a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Whether a runtime value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Python-like truthiness for values interpolated from JSON.
 * @param value - value to test.
 * @returns false for null, undefined, false, zero, empty strings, and empty containers.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Python-like `str()` formatting for interpolated values.
 * @param value - value to format.
 * @returns Python-style text (True/False/None for booleans and null).
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return pyRepr(value)
}

/**
 * Python-like `repr()` formatting for strings, lists, and dicts.
 * @param value - value to format.
 * @returns Python-style representation.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replace(/'/g, "\\'")}'`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return String(value)
}

/** Escape a string the way Python's default JSON encoder does. */
function jsonString(value: string, ensureAscii: boolean): string {
  const quoted = JSON.stringify(value)
  if (!ensureAscii) return quoted
  return quoted.replace(/[\u0080-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** Serialize JSON with Python's default compact separators. */
function compactJson(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'string') return jsonString(value, ensureAscii)
  if (Array.isArray(value)) return `[${value.map(item => compactJson(item, ensureAscii)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${jsonString(key, ensureAscii)}: ${compactJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/** Serialize pretty JSON matching Python's `indent=2, ensure_ascii=False`. */
function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/**
 * Format the current local time as `YYYY-MM-DD HH:MM:SS`.
 * @returns the formatted local timestamp.
 */
export function nowStr(): string {
  const date = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Whether a runtime string is one of the stage names. */
function isStage(value: unknown): value is (typeof STAGE_ORDER)[number] {
  return value === 'alpha' || value === 'beta' || value === 'rc' || value === 'release'
}

/** Locate the repository root holding the APP_VERSION marker. */
function resolveRoot(cwd: string, projectRoot?: string): string {
  const marker = (candidate: string): boolean =>
    isFile(join(candidate, 'project', 'source', 'app_src', 'config', 'app_version.h'))
  if (projectRoot !== undefined) {
    const candidate = resolve(projectRoot)
    if (marker(candidate)) return candidate
  } else {
    const env = process.env.YXSPEC_PROJECT_ROOT
    if (env !== undefined && env.length > 0) {
      const candidate = resolve(env)
      if (marker(candidate)) return candidate
    }
  }
  let current = resolve(cwd)
  for (let i = 0; i < 8; i += 1) {
    if (marker(current)) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error('无法定位主仓根（未找到 project/source/app_src/config/app_version.h），请设置 YXSPEC_PROJECT_ROOT 环境变量')
}

/** Resolve every file path the ledger commands touch. */
function resolvePaths(cwd: string, projectRoot?: string): VersionStatePaths {
  const root = resolveRoot(cwd, projectRoot)
  const appSrc = join(root, 'project', 'source', 'app_src')
  const configDir = join(appSrc, 'config')
  return {
    root,
    appSrc,
    configDir,
    appVer: join(configDir, 'app_version.h'),
    chipVer: join(configDir, 'chip_version.h'),
    stateFile: join(root, 'project', 'releases', 'version-state.json'),
  }
}

/** Regex matching one APP_VERSION value. */
const APP_VER_RE = new RegExp(
  String.raw`^(?<customer>[a-z]{1,5}\d{0,4})(?<upgrade>\d{3})-(?<product>[a-z]+)`
  + String.raw`(?<platform>[a-z]\d)(?<hardware>h\d{2})-(?<feat>\d{3})`
  + String.raw`(?:-(?<stage>alpha|beta|rc)(?<seq>\d+))?$`,
)

/** Parse an APP_VERSION string into its fields. */
function parseAppVer(input: string): ParsedAppVer {
  const match = APP_VER_RE.exec(input.trim())
  if (match === null) throw new ValueErrorLike(`APP_VERSION 格式不合法: ${pyRepr(input)}`)
  const groups = match.groups ?? {}
  const stage = groups.stage === 'alpha' || groups.stage === 'beta' || groups.stage === 'rc'
    ? groups.stage
    : 'release'
  return {
    customer: groups.customer ?? '',
    upgrade: groups.upgrade ?? '',
    product: groups.product ?? '',
    platform: groups.platform ?? '',
    hardware: groups.hardware ?? '',
    feat: groups.feat ?? '',
    stage,
    seq: groups.seq !== undefined ? Number.parseInt(groups.seq, 10) : null,
  }
}

/** Render parsed APP_VERSION fields back into the macro text. */
function formatAppVer(parsed: ParsedAppVer): string {
  let base = `${parsed.customer}${parsed.upgrade}-${parsed.product}${parsed.platform}${parsed.hardware}-${parsed.feat}`
  if ((parsed.stage === 'alpha' || parsed.stage === 'beta' || parsed.stage === 'rc') && parsed.seq !== null) {
    base += `-${parsed.stage}${parsed.seq}`
  }
  return base
}

/** Build the regex matching one macro assignment, preserving comments and newlines. */
function macroRegex(key: string, global: boolean): RegExp {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(#define\\s+${escaped}\\s+")([^"]*)(")`, global ? 'g' : '')
}

/** Read one macro value from a header file. */
function readMacro(file: string, key: string): string {
  if (!isFile(file)) throw new MissingFileError(file)
  const content = readFileSync(file, 'utf8')
  const match = macroRegex(key, false).exec(content)
  if (match === null) throw new KeyLookupError(`宏 ${key} 未在 ${file} 中找到`)
  return match[2] ?? ''
}

/** Replace one macro value in a header file while preserving everything else. */
function writeMacro(file: string, key: string, value: string): void {
  if (!isFile(file)) throw new MissingFileError(file)
  const content = readFileSync(file, 'utf8')
  if (!macroRegex(key, false).test(content)) throw new KeyLookupError(`宏 ${key} 未在 ${file} 中找到`)
  const pattern = macroRegex(key, true)
  const next = content.replace(pattern, (_match, prefix: string, _old: string, suffix: string) =>
    `${prefix}${value}${suffix}`)
  if (next === content) return
  writeFileSync(file, next, 'utf8')
}

/** Read the three version macros. */
function readAllMacros(paths: VersionStatePaths): Record<'APP_VERSION' | 'CHIP_VERSION' | 'FIRMWARE_VERSION', string> {
  return {
    APP_VERSION: readMacro(paths.appVer, 'APP_VERSION'),
    CHIP_VERSION: readMacro(paths.chipVer, 'CHIP_VERSION'),
    FIRMWARE_VERSION: readMacro(paths.chipVer, 'FIRMWARE_VERSION'),
  }
}

/** Schema version written into the ledger. */
const STATE_SCHEMA_VERSION = 'v1'

/** Fresh ledger structure. */
function emptyState(): JsonRecord {
  return {
    schema_version: STATE_SCHEMA_VERSION,
    current: {},
    gates: {
      ut_passed: null,
      it_passed: null,
      static_clean: null,
      critical_defect_count: null,
    },
    history: [],
    locks: { in_progress: null },
  }
}

/** Load the ledger, returning an empty one when absent. */
function loadState(stateFile: string): JsonRecord {
  if (!isFile(stateFile)) return emptyState()
  try {
    const parsed: unknown = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (!isRecord(parsed)) throw new Error('根不是 JSON 对象')
    return parsed
  } catch (error) {
    throw new Error(`state 文件解析失败: ${errorMessage(error)}`)
  }
}

/** Persist the ledger with the same formatting as the Python script. */
function saveState(stateFile: string, state: JsonRecord): void {
  mkdirSync(dirname(stateFile), { recursive: true })
  state.schema_version = STATE_SCHEMA_VERSION
  writeFileSync(stateFile, `${prettyJson(state)}\n`, 'utf8')
}

/** Resolve a dot path into a JSON value, returning null for missing fields. */
function deepGet(value: unknown, path: string): unknown {
  let current: unknown = value
  for (const key of path.split('.')) {
    if (Array.isArray(current)) {
      const index = Number.parseInt(key, 10)
      if (Number.isNaN(index)) throw new ValueErrorLike(`invalid literal for int() with base 10: ${pyRepr(key)}`)
      current = current[index]
    } else if (isRecord(current)) {
      current = current[key]
    } else {
      return null
    }
    if (current === null || current === undefined) return null
  }
  return current === undefined ? null : current
}

/** Compute the next version for a seq or upgrade bump. */
function bump(parsed: ParsedAppVer, kind: (typeof BUMP_KINDS)[number]): ParsedAppVer {
  const next: ParsedAppVer = { ...parsed }
  if (kind === 'seq') {
    if (next.stage !== 'alpha' && next.stage !== 'beta' && next.stage !== 'rc') {
      throw new ValueErrorLike(`release 阶段不允许 seq+1，当前 stage=${pyStr(next.stage)}；请先 promote 回迭代阶段`)
    }
    next.seq = (next.seq ?? 0) + 1
  } else if (kind === 'upgrade') {
    const n = Number.parseInt(next.upgrade, 10) + 1
    next.upgrade = String(n).padStart(3, '0')
    if (next.stage === 'alpha' || next.stage === 'beta' || next.stage === 'rc') next.seq = 0
  } else {
    throw new ValueErrorLike(`未知 bump kind: ${pyStr(kind)}`)
  }
  return next
}

/** Compute the version for an adjacent stage promotion. */
function promote(parsed: ParsedAppVer, toStage: (typeof STAGE_ORDER)[number]): ParsedAppVer {
  const curStage = parsed.stage || 'release'
  if (!isStage(toStage)) throw new ValueErrorLike(`未知 stage: ${pyStr(toStage)}`)
  const curIndex = STAGE_ORDER.indexOf(curStage)
  const newIndex = STAGE_ORDER.indexOf(toStage)
  if (newIndex <= curIndex) throw new ValueErrorLike(`不允许回退或同级: ${curStage} → ${toStage}`)
  if (newIndex - curIndex > 1) {
    throw new ValueErrorLike(`不允许跳级: ${curStage} → ${toStage}（必须依次过渡 alpha→beta→rc→release）`)
  }
  return { ...parsed, stage: toStage, seq: toStage === 'release' ? null : 0 }
}

/** Scan one Markdown report for pass/fail keywords. */
function scanMdVerdict(path: string, passKeywords: readonly string[] = ['PASS', '通过'],
  failKeywords: readonly string[] = ['FAIL', '失败']): string {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    // Unreadable reports have an unknown verdict.
    return 'unknown'
  }
  const upper = text.toUpperCase()
  for (const keyword of failKeywords) {
    if (upper.includes(keyword.toUpperCase())) return 'fail'
  }
  for (const keyword of passKeywords) {
    if (upper.includes(keyword.toUpperCase())) return 'pass'
  }
  return 'unknown'
}

/** Scan UT, IT, static-analysis, and defect reports into gate facts. */
function gateScan(paths: VersionStatePaths): GateScanResult {
  const reportsDir = join(paths.root, 'project', 'tests', 'reports')
  const staticDir = join(paths.root, 'project', 'tests', 'static')
  const defectDir = join(paths.root, 'project', 'specs')

  let ut = 'na'
  let it = 'na'
  const utFiles = isDirectory(reportsDir)
    ? readdirSync(reportsDir).filter(name => name.startsWith('SW-UT-') && name.endsWith('.md')).sort()
      .map(name => join(reportsDir, name))
    : []
  const itFiles = isDirectory(reportsDir)
    ? readdirSync(reportsDir).filter(name => name.startsWith('SW-IT-') && name.endsWith('.md')).sort()
      .map(name => join(reportsDir, name))
    : []
  if (utFiles.length > 0) {
    const verdicts = utFiles.map(file => scanMdVerdict(file))
    ut = verdicts.includes('fail') ? 'fail' : (verdicts.every(verdict => verdict === 'pass') ? 'pass' : 'partial')
  }
  if (itFiles.length > 0) {
    const verdicts = itFiles.map(file => scanMdVerdict(file))
    it = verdicts.includes('fail') ? 'fail' : (verdicts.every(verdict => verdict === 'pass') ? 'pass' : 'partial')
  }

  let staticClean: boolean | null = null
  if (isDirectory(staticDir)) {
    const sessionReports: string[] = []
    for (const entry of readdirSync(staticDir)) {
      const candidate = join(staticDir, entry, 'SESSION-REPORT.md')
      if (existsSync(candidate)) sessionReports.push(candidate)
    }
    let criticalHit = false
    for (const report of sessionReports) {
      try {
        const text = readFileSync(report, 'utf8')
        if (/critical\s*[:：]\s*[1-9]/i.test(text)) {
          criticalHit = true
          break
        }
      } catch (_error) {
        // Unreadable static reports are ignored.
        void _error
      }
    }
    staticClean = sessionReports.length > 0 ? !criticalHit : null
  }

  let criticalDef = 0
  if (isDirectory(defectDir)) {
    for (const name of readdirSync(defectDir)) {
      if (!(name.startsWith('SW-DEF-') && name.endsWith('.md'))) continue
      try {
        const text = readFileSync(join(defectDir, name), 'utf8').toLowerCase()
        if (text.includes('severity: critical') && text.includes('status: open')) criticalDef += 1
      } catch (_error) {
        // Unreadable defect files do not count.
        void _error
      }
    }
  }

  return {
    ut_passed: ut !== 'na' ? ut === 'pass' : null,
    it_passed: it !== 'na' ? it === 'pass' : null,
    static_clean: staticClean,
    critical_defect_count: criticalDef,
    _ut_verdict: ut,
    _it_verdict: it,
  }
}

/**
 * Run git and capture its output without throwing.
 * @param args - arguments passed after the git executable.
 * @param cwd - working directory for git.
 * @returns exit code and captured streams.
 */
export function runGit(args: readonly string[], cwd: string): GitCommandResult {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  const stderr = result.stderr ?? (result.error !== undefined ? result.error.message : '')
  return {
    rc: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr,
  }
}

/** Run git and throw when it exits non-zero. */
function runGitChecked(args: readonly string[], cwd: string): GitCommandResult {
  const result = runGit(args, cwd)
  if (result.rc !== 0) throw new GitCommandError(result.rc, args, result.stderr)
  return result
}

/** Read the full HEAD commit hash. */
function gitHeadSha(cwd: string): string {
  return runGitChecked(['rev-parse', 'HEAD'], cwd).stdout.trim()
}

/** Read the abbreviated HEAD commit hash. */
function gitShortSha(cwd: string): string {
  return runGitChecked(['rev-parse', '--short', 'HEAD'], cwd).stdout.trim()
}

/** Read the current branch name. */
function gitBranch(cwd: string): string {
  return runGitChecked(['branch', '--show-current'], cwd).stdout.trim()
}

/** Whether a local tag exists. */
function gitHasTag(cwd: string, tag: string): boolean {
  const result = runGit(['tag', '-l', tag], cwd)
  return result.stdout.split(/\s+/).includes(tag)
}

/** Stage explicit paths. */
function gitStagePaths(cwd: string, paths: readonly string[]): void {
  runGitChecked(['add', '--', ...paths], cwd)
}

/** Commit staged changes and return the new HEAD hash. */
function gitCommit(cwd: string, message: string): string {
  runGitChecked(['commit', '-m', message], cwd)
  return gitHeadSha(cwd)
}

/** Create an annotated tag. */
function gitCreateTag(cwd: string, tag: string, message: string): void {
  runGitChecked(['tag', '-a', tag, '-m', message], cwd)
}

/** Delete a local tag, ignoring failures. */
function gitDeleteTag(cwd: string, tag: string): void {
  runGit(['tag', '-d', tag], cwd)
}

/** Push refspecs to origin with the Python script's 120-second budget. */
function gitPush(cwd: string, refspecs: readonly string[], timeoutSeconds = 120): void {
  const result = spawnSync('git', ['push', 'origin', ...refspecs], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutSeconds * 1000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) throw new Error(`git push 失败: ${result.error.message}`)
  if (result.status !== 0) {
    const text = (result.stderr ?? '').trim() || (result.stdout ?? '').trim()
    throw new Error(`git push 失败: ${text}`)
  }
}

/** Rollback step recorded during an atomic commit/tag/push. */
type RollbackAction = { kind: 'reset'; arg: string } | { kind: 'del-tag'; arg: string }

/**
 * Atomically stage, commit, tag, and optionally push, rolling back on failure.
 * @param cwd - repository directory.
 * @param stagePaths - explicit paths to stage.
 * @param commitMsg - commit message.
 * @param tag - tag name to create.
 * @param tagMsg - annotated tag message.
 * @param doPush - whether to push HEAD and the tag to origin.
 * @returns commit hash, tag, and push status.
 */
export function atomicCommitTagPush(
  cwd: string,
  stagePaths: readonly string[],
  commitMsg: string,
  tag: string,
  tagMsg: string,
  doPush = true,
): { commit: string; tag: string; pushed: boolean } {
  const rollback: RollbackAction[] = []
  try {
    if (stagePaths.length > 0) gitStagePaths(cwd, stagePaths)
    const headBefore = gitHeadSha(cwd)
    rollback.push({ kind: 'reset', arg: headBefore })
    const commitSha = gitCommit(cwd, commitMsg)
    if (gitHasTag(cwd, tag)) throw new Error(`tag 已存在: ${tag}`)
    gitCreateTag(cwd, tag, tagMsg)
    rollback.push({ kind: 'del-tag', arg: tag })
    if (doPush) gitPush(cwd, ['HEAD', tag])
    return { commit: commitSha, tag, pushed: doPush }
  } catch (error) {
    for (const action of [...rollback].reverse()) {
      try {
        if (action.kind === 'del-tag') gitDeleteTag(cwd, action.arg)
        else runGit(['reset', '--soft', action.arg], cwd)
      } catch (_rollbackError) {
        // Best-effort rollback continues with the remaining actions.
      }
    }
    throw new Error(`atomic_commit_tag_push 失败已回滚: ${errorMessage(error)}`)
  }
}

/** Format an error the way Python's exception `str()` would for common cases. */
function formatPythonException(error: unknown): string {
  if (error instanceof KeyLookupError) return pyRepr(error.message)
  if (error instanceof MissingFileError) return error.message
  return errorMessage(error)
}

/** Successful command output with one trailing newline. */
function okOut(text: string): VersionStateCommandResult {
  return { rc: 0, stdout: `${text}\n`, stderr: '' }
}

/** Error command output on stderr with one trailing newline. */
function errOut(text: string, rc: number): VersionStateCommandResult {
  return { rc, stdout: '', stderr: `${text}\n` }
}

/** Run `parse`. */
function cmdParse(args: Args): VersionStateCommandResult {
  const parsed = parseAppVer(args.appVer ?? '')
  return okOut(prettyJson(parsed))
}

/** Run `read-macros`. */
function cmdReadMacros(paths: VersionStatePaths): VersionStateCommandResult {
  return okOut(prettyJson(readAllMacros(paths)))
}

/** Run `write-macro`. */
function cmdWriteMacro(args: Args, paths: VersionStatePaths): VersionStateCommandResult {
  const key = args.key ?? ''
  const value = args.value ?? ''
  const file = key === 'APP_VERSION' ? paths.appVer : paths.chipVer
  writeMacro(file, key, value)
  return okOut(compactJson({
    ok: true,
    file: relative(paths.root, file),
    key,
    value,
  }, true))
}

/** Run `state-get`. */
function cmdStateGet(args: Args, paths: VersionStatePaths): VersionStateCommandResult {
  const state = loadState(paths.stateFile)
  const path = args.path ?? ''
  const value = path.length > 0 ? deepGet(state, path) : state
  return okOut(prettyJson(value))
}

/** Run `state-append-history`. */
function cmdStateAppendHistory(args: Args, paths: VersionStatePaths): VersionStateCommandResult {
  const state = loadState(paths.stateFile)
  const entry: JsonRecord = {
    event: args.event ?? '',
    at: nowStr(),
  }
  for (const kv of args.field ?? []) {
    const index = kv.indexOf('=')
    if (index < 0) continue
    const key = kv.slice(0, index)
    const raw = kv.slice(index + 1)
    try {
      const parsed: unknown = JSON.parse(raw)
      entry[key] = parsed
    } catch (_error) {
      entry[key] = raw
    }
  }
  const existingHistory = state.history
  const history: unknown[] = Array.isArray(existingHistory) ? existingHistory : []
  state.history = history
  history.push(entry)
  saveState(paths.stateFile, state)
  return okOut(compactJson({ ok: true, appended: entry }, false))
}

/** Run `bump`. */
function cmdBump(args: Args, paths: VersionStatePaths): VersionStateCommandResult {
  const current = readMacro(paths.appVer, 'APP_VERSION')
  const parsed = parseAppVer(current)
  const kind = args.kind
  if (kind !== 'seq' && kind !== 'upgrade') throw new ValueErrorLike(`未知 bump kind: ${pyStr(kind)}`)
  const next = bump(parsed, kind)
  return okOut(prettyJson({ from: current, to: formatAppVer(next), parsed: next }))
}

/** Run `promote`. */
function cmdPromote(args: Args, paths: VersionStatePaths): VersionStateCommandResult {
  const current = readMacro(paths.appVer, 'APP_VERSION')
  const parsed = parseAppVer(current)
  const toStage = args.to
  if (!isStage(toStage)) throw new ValueErrorLike(`未知 stage: ${pyStr(toStage)}`)
  const next = promote(parsed, toStage)
  const formatted = formatAppVer(next)
  if (args.enforceGate === true) {
    const state = loadState(paths.stateFile)
    const gates = isRecord(state.gates) ? state.gates : {}
    const problems: string[] = []
    if (toStage === 'rc' || toStage === 'release') {
      if (gates.ut_passed !== true) problems.push(`gates.ut_passed = ${pyStr(gates.ut_passed)}（需 true）`)
      if (gates.it_passed !== true) problems.push(`gates.it_passed = ${pyStr(gates.it_passed)}（需 true）`)
      if (gates.static_clean !== true) problems.push(`gates.static_clean = ${pyStr(gates.static_clean)}（需 true）`)
      const crit = gates.critical_defect_count
      if (crit === null || crit === undefined || (typeof crit === 'number' && crit > 0)) {
        problems.push(`gates.critical_defect_count = ${pyStr(crit)}（需 0）`)
      }
    }
    if (toStage === 'release' && args.confirm !== true) {
      problems.push('rc→release 必须显式 --confirm（对外正式版）')
    }
    const result = {
      from: current,
      to: formatted,
      parsed: next,
      gate_ok: problems.length === 0,
      gate_problems: problems,
    }
    return { rc: problems.length === 0 ? 0 : 1, stdout: `${prettyJson(result)}\n`, stderr: '' }
  }
  return okOut(prettyJson({ from: current, to: formatted, parsed: next }))
}

/** Run `gate-scan`. */
function cmdGateScan(paths: VersionStatePaths): VersionStateCommandResult {
  const scan = gateScan(paths)
  const state = loadState(paths.stateFile)
  const existingGates = state.gates
  const gates: Record<string, unknown> = isRecord(existingGates) ? existingGates : {}
  state.gates = gates
  gates.ut_passed = scan.ut_passed
  gates.it_passed = scan.it_passed
  gates.static_clean = scan.static_clean
  gates.critical_defect_count = scan.critical_defect_count
  saveState(paths.stateFile, state)
  return okOut(prettyJson(scan))
}

/** Run `reconcile`. */
function cmdReconcile(paths: VersionStatePaths): VersionStateCommandResult {
  let macros: Record<'APP_VERSION' | 'CHIP_VERSION' | 'FIRMWARE_VERSION', string>
  try {
    macros = readAllMacros(paths)
  } catch (error) {
    return errOut(`ERROR: 读宏失败 ${formatPythonException(error)}`, 2)
  }
  const parsed = parseAppVer(macros.APP_VERSION)
  const state = loadState(paths.stateFile)
  const existingCurrent = state.current
  const current: Record<string, unknown> = isRecord(existingCurrent) ? existingCurrent : {}
  state.current = current
  const drift: unknown[][] = []
  const prevApp = current.app_ver_str === undefined ? null : current.app_ver_str
  if (prevApp !== macros.APP_VERSION) drift.push(['app_ver_str', prevApp, macros.APP_VERSION])
  const prevPlat = current.plat_var_version === undefined ? null : current.plat_var_version
  if (prevPlat !== macros.CHIP_VERSION) drift.push(['plat_var_version', prevPlat, macros.CHIP_VERSION])
  current.app_ver_str = macros.APP_VERSION
  current.parsed = parsed
  current.plat_var_version = macros.CHIP_VERSION
  current.plat_firmware_version = macros.FIRMWARE_VERSION
  current.updated_at = nowStr()
  try {
    const existingGit = current.git
    const git: Record<string, unknown> = isRecord(existingGit) ? existingGit : {}
    current.git = git
    git.branch = gitBranch(paths.appSrc)
    git.commit = gitShortSha(paths.appSrc)
  } catch (_error) {
    // Git metadata is best-effort; a missing repository leaves the prior fields intact.
    void _error
  }
  saveState(paths.stateFile, state)
  return okOut(prettyJson({ ok: true, drift, current }))
}

/** Run `last-tag`. */
function cmdLastTag(paths: VersionStatePaths): VersionStateCommandResult {
  const state = loadState(paths.stateFile)
  const history = Array.isArray(state.history) ? state.history : []
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i]
    if (isRecord(entry) && pyTruthy(entry.tag)) return okOut(pyStr(entry.tag))
  }
  return okOut('')
}

/** Run `list-tags`. */
function cmdListTags(paths: VersionStatePaths): VersionStateCommandResult {
  const state = loadState(paths.stateFile)
  const history = Array.isArray(state.history) ? state.history : []
  const lines: string[] = []
  for (const entry of history) {
    if (!isRecord(entry) || !pyTruthy(entry.tag)) continue
    const at = Object.hasOwn(entry, 'at') ? pyStr(entry.at) : ''
    const event = Object.hasOwn(entry, 'event') ? pyStr(entry.event) : ''
    lines.push(`${at}\t${event}\t${pyStr(entry.tag)}`)
  }
  if (lines.length === 0) return { rc: 0, stdout: '', stderr: '' }
  return okOut(lines.join('\n'))
}

/** Validate required arguments per subcommand before touching the filesystem. */
function validateArgs(args: Args): VersionStateCommandResult | undefined {
  const command = args.command
  const missing = (names: string[]): VersionStateCommandResult =>
    errOut(`ERROR: the following arguments are required: ${names.join(', ')}`, 2)
  if (command === 'parse') {
    if (args.appVer === undefined) return missing(['app_ver'])
  } else if (command === 'write-macro') {
    const names: string[] = []
    if (args.key === undefined) names.push('--key')
    if (args.value === undefined) names.push('--value')
    if (names.length > 0) return missing(names)
  } else if (command === 'state-append-history') {
    if (args.event === undefined) return missing(['--event'])
  } else if (command === 'bump') {
    if (args.kind === undefined) return missing(['--kind'])
    if (args.kind !== 'seq' && args.kind !== 'upgrade') {
      return errOut(`ERROR: argument --kind: invalid choice: ${pyRepr(args.kind)} (choose from 'seq', 'upgrade')`, 2)
    }
  } else if (command === 'promote') {
    if (args.to === undefined) return missing(['--to'])
    if (!isStage(args.to)) {
      return errOut(`ERROR: argument --to: invalid choice: ${pyRepr(args.to)} (choose from 'alpha', 'beta', 'rc', 'release')`, 2)
    }
  }
  return undefined
}

/**
 * Execute one version-state subcommand synchronously.
 * @param args - validated subcommand parameters.
 * @param cwd - directory relative paths resolve against.
 * @param projectRoot - explicit repository root override (mirrors YXSPEC_PROJECT_ROOT).
 * @returns exit code and captured stdout/stderr.
 */
export function executeVersionState(args: Args, cwd: string, projectRoot?: string): VersionStateCommandResult {
  if (!COMMANDS.includes(args.command)) {
    return errOut(`ERROR: invalid choice: ${pyRepr(args.command)} (choose from ${COMMANDS.map(item => `'${item}'`).join(', ')})`, 2)
  }
  const invalid = validateArgs(args)
  if (invalid !== undefined) return invalid
  try {
    if (args.command === 'parse') return cmdParse(args)
    const paths = resolvePaths(cwd, projectRoot)
    switch (args.command) {
      case 'read-macros': return cmdReadMacros(paths)
      case 'write-macro': return cmdWriteMacro(args, paths)
      case 'state-get': return cmdStateGet(args, paths)
      case 'state-append-history': return cmdStateAppendHistory(args, paths)
      case 'bump': return cmdBump(args, paths)
      case 'promote': return cmdPromote(args, paths)
      case 'gate-scan': return cmdGateScan(paths)
      case 'reconcile': return cmdReconcile(paths)
      case 'last-tag': return cmdLastTag(paths)
      case 'list-tags': return cmdListTags(paths)
      default: return errOut(`ERROR: invalid choice: ${pyRepr(args.command)}`, 2)
    }
  } catch (error) {
    if (error instanceof MissingFileError) return errOut(`ERROR: 文件不存在 ${error.message}`, 2)
    if (error instanceof KeyLookupError) return errOut(`ERROR: ${pyRepr(error.message)}`, 2)
    if (error instanceof ValueErrorLike) return errOut(`ERROR: ${error.message}`, 1)
    return errOut(`ERROR: ${errorMessage(error)}`, 1)
  }
}

/**
 * Run the version-state command through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, combined output, and parsed JSON data when stdout is JSON.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const result = executeVersionState(args, ctx.cwd)
  const parts: string[] = []
  for (const stream of [result.stdout, result.stderr]) {
    const trimmed = stream.replace(/\n+$/, '')
    if (trimmed.length > 0) parts.push(trimmed)
  }
  const output = parts.join('\n')
  const stdout = result.stdout.trim()
  if (stdout.length > 0) {
    try {
      const data: unknown = JSON.parse(stdout)
      return { exitCode: result.rc, output, data }
    } catch (_error) {
      // Non-JSON output stays text-only.
      void _error
    }
  }
  return { exitCode: result.rc, output }
}
