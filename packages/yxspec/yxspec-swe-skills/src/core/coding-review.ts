/**
 * Mechanical coding-completion review gates: TBD/TODO/FIXME residue, orphan
 * business-exit functions, plan task completion, and baseline API drift.
 * Converted from `coding_review.py` (identical across the four
 * yxspec-swe-coding-* skills; the yxspec-review copy only swapped PyYAML for
 * the local subset parser).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/coding-review
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  escapeRegExp,
  extractFrontmatterYaml,
  isRecord,
  pyStr,
  pyTruthy,
} from './plan-io.ts'
import type { YamlRecord } from './plan-io.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** TBD/TODO/FIXME matcher; exempts the arch-update authorized marker. */
export const TBD_PATTERN = /\b(?:TBD|TODO|FIXME)\b(?!-ARCH-UPDATE)/

/** Maximum TBD failures reported. */
export const MAX_TBD_HITS = 5
/** Maximum orphan-function failures reported. */
export const MAX_ORPHAN_HITS = 20
/** Maximum task-status failures reported. */
export const MAX_TASK_STATUS_HITS = 20
/** Maximum baseline-drift failures reported. */
export const MAX_BASELINE_HITS = 20

const ORPHAN_NAME_PREFIXES = ['mqtt_pub_', 'pub_', 'report_', 'handle_', 'on_'] as const

const FUNC_DEF_RE = new RegExp(
  '^(?<static>\\s*static\\s+)?'
  + '(?:INT8U|INT16U|INT32U|INT8S|INT16S|INT32S|VOID|void|BOOLEAN|int|FP32|FP64|CHAR'
  + '|[A-Za-z_][A-Za-z0-9_]*\\s*\\*?)\\s+'
  + '(?<name>(?:mqtt_pub_|pub_|report_|handle_|on_)[A-Za-z0-9_]+)\\s*\\(',
)

/**
 * Whether a function name uses a business-exit naming prefix.
 * @param name - function name.
 * @returns true when the name starts with a business-exit prefix.
 */
export function isBusinessName(name: string): boolean {
  return ORPHAN_NAME_PREFIXES.some(prefix => name.startsWith(prefix))
}

/**
 * Normalize a source path to the `features/...` relative form used by diff
 * line matching.
 * @param path - source path in any coordinate system.
 * @returns normalized POSIX path.
 */
export function normalizeFeaturesPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.indexOf('/features/')
  if (index >= 0) return normalized.slice(index + 1)
  if (normalized.startsWith('features/')) return normalized
  return normalized
}

/** Read one text file split on universal newlines. */
function readLines(path: string): string[] {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').split('\n')
}

/** Recursively list files whose name ends with `suffix`. */
function walkFiles(dir: string, suffix: string): string[] {
  const out: string[] = []
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directories contribute no files.
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, suffix))
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full)
  }
  return out
}

/** Count non-overlapping matches of a global regular expression. */
function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/**
 * Check whether newly added business-exit functions have any caller.
 * @param sourceFiles - files changed in this round.
 * @param searchRoot - root searched for callers/references.
 * @param reuseExemptSymbols - existing reused symbols exempt from the check.
 * @returns orphan-function failure records (at most {@link MAX_ORPHAN_HITS}).
 */
export function checkOrphanFunctions(
  sourceFiles: readonly string[],
  searchRoot: string,
  reuseExemptSymbols?: ReadonlySet<string> | readonly string[] | null,
): YamlRecord[] {
  if (!existsSync(searchRoot)) return []

  const defined = new Map<string, { file: string; line: number }>()
  for (const src of sourceFiles) {
    if (!existsSync(src)) continue
    const lines = readLines(src)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const match = FUNC_DEF_RE.exec(line)
      if (match === null) continue
      if (match.groups?.static !== undefined) continue
      const name = match.groups?.name ?? ''
      if (!defined.has(name)) {
        defined.set(name, { file: src.replace(/\\/g, '/'), line: index + 1 })
      }
    }
  }
  if (defined.size === 0) return []

  const callRe = new Map<string, RegExp>()
  const addrRe = new Map<string, RegExp>()
  const structRe = new Map<string, RegExp>()
  const callCount = new Map<string, number>()
  const addrCount = new Map<string, number>()
  const structCount = new Map<string, number>()
  for (const name of defined.keys()) {
    const escaped = escapeRegExp(name)
    callRe.set(name, new RegExp(`\\b${escaped}\\s*\\(`, 'g'))
    addrRe.set(name, new RegExp(`&\\s*${escaped}\\b`, 'g'))
    structRe.set(name, new RegExp(`(?:^|[^\\w])${escaped}\\s*[,;}\\)]`, 'g'))
    callCount.set(name, 0)
    addrCount.set(name, 0)
    structCount.set(name, 0)
  }

  for (const cfile of walkFiles(searchRoot, '.c')) {
    let text: string
    try {
      text = readFileSync(cfile, 'utf8')
    } catch (_error) {
      continue
    }
    for (const name of defined.keys()) {
      callCount.set(name, (callCount.get(name) ?? 0) + countMatches(text, callRe.get(name) ?? /$^/))
      addrCount.set(name, (addrCount.get(name) ?? 0) + countMatches(text, addrRe.get(name) ?? /$^/))
      structCount.set(name, (structCount.get(name) ?? 0) + countMatches(text, structRe.get(name) ?? /$^/))
    }
  }

  const exempt = new Set<string>(reuseExemptSymbols ?? [])
  const failures: YamlRecord[] = []
  const entries = [...defined.entries()].sort((left, right) => {
    if (left[1].file !== right[1].file) return left[1].file < right[1].file ? -1 : 1
    return left[1].line - right[1].line
  })
  for (const [name, location] of entries) {
    if (exempt.has(name)) continue
    const realCalls = (callCount.get(name) ?? 0) - 1
    if (realCalls <= 0 && (addrCount.get(name) ?? 0) === 0 && (structCount.get(name) ?? 0) === 0) {
      failures.push({
        check: 'orphan_function',
        symbol: name,
        file: location.file,
        line: location.line,
        issue: `业务出口函数 ${name} 在 ${searchRoot} 下无任何调用者（既无 ${name}() 调用、`
          + `也无 &${name} 取地址注册，亦未在回调表/结构体字段中注册）→ 死代码：`
          + '组包/解析逻辑已实现但永不触发。'
          + '应在集成装配 task 中接入驱动源（tick/dispatch/事件）',
      })
      if (failures.length >= MAX_ORPHAN_HITS) break
    }
  }
  return failures
}

/** Parse added `+` line numbers from `git diff --unified=0`. */
function gitDiffAddedLines(
  sinceCommit: string,
  sourceFiles: readonly string[],
): Map<string, Set<number>> | null {
  const absFiles = sourceFiles
    .filter(file => existsSync(file))
    .map(file => resolve(file))
  if (absFiles.length === 0) return new Map()
  const first = sourceFiles[0]
  if (first === undefined) return new Map()
  const result = spawnSync('git', [
    '-C',
    dirname(resolve(first)),
    'diff',
    '--unified=0',
    '--no-color',
    sinceCommit,
    '--',
    ...absFiles,
  ], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  })
  if (result.error !== undefined || result.status !== 0) return new Map()
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''

  const added = new Map<string, Set<number>>()
  let currentFile: string | null = null
  let addStart: number | null = null
  let addCount = 0
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      if (line === '+++ /dev/null') {
        currentFile = null
        continue
      }
      currentFile = line.startsWith('+++ b/') ? line.slice(6) : line.slice(4)
      continue
    }
    if (line.startsWith('@@')) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (match !== null) {
        addStart = Number.parseInt(match[1] ?? '0', 10)
        addCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1
      } else {
        addStart = null
        addCount = 0
      }
      continue
    }
    if (line.startsWith('+') && currentFile !== null && addStart !== null) {
      const set = added.get(currentFile) ?? new Set<number>()
      set.add(addStart)
      added.set(currentFile, set)
      addStart += 1
      addCount -= 1
      if (addCount <= 0) addStart = null
    }
  }
  const short = new Map<string, Set<number>>()
  for (const [absPath, lines] of added) short.set(normalizeFeaturesPath(absPath), lines)
  return short
}

/**
 * Scan source files for TBD/TODO/FIXME residue and report the scanned file count.
 * @param sourceFiles - source files to scan.
 * @param sinceCommit - when set, scan only lines added since this commit.
 * @returns failures (at most {@link MAX_TBD_HITS}) and the scanned file count.
 */
export function checkTbdResidueWithMeta(
  sourceFiles: readonly string[],
  sinceCommit?: string | null,
): { failures: YamlRecord[]; scanned: number } {
  const diffLines = pyTruthy(sinceCommit)
    ? gitDiffAddedLines(sinceCommit ?? '', sourceFiles)
    : null
  const failures: YamlRecord[] = []
  let scanned = 0
  for (const src of sourceFiles) {
    if (!existsSync(src)) continue
    scanned += 1
    const srcNorm = normalizeFeaturesPath(src)
    const scanLines = diffLines !== null ? diffLines.get(srcNorm) : undefined
    const lines = readLines(src)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const lineNo = index + 1
      if (scanLines !== undefined && !scanLines.has(lineNo)) continue
      if (TBD_PATTERN.test(line)) {
        failures.push({
          check: 'tbd_residue',
          file: srcNorm,
          line: lineNo,
          snippet: line.slice(0, 200),
        })
        if (failures.length >= MAX_TBD_HITS) return { failures, scanned }
      }
    }
  }
  return { failures, scanned }
}

/**
 * Scan source files for TBD/TODO/FIXME residue.
 * @param sourceFiles - source files to scan.
 * @param sinceCommit - when set, scan only lines added since this commit.
 * @returns failure records (at most {@link MAX_TBD_HITS}).
 */
export function checkTbdResidue(sourceFiles: readonly string[], sinceCommit?: string | null): YamlRecord[] {
  return checkTbdResidueWithMeta(sourceFiles, sinceCommit).failures
}

/**
 * Load a plan file's frontmatter YAML mapping.
 * @param planFile - plan markdown path.
 * @returns parsed mapping or null.
 */
export function loadPlanFrontmatter(planFile: string): YamlRecord | null {
  if (!existsSync(planFile)) return null
  let text: string
  try {
    text = readFileSync(planFile, 'utf8')
  } catch (_error) {
    return null
  }
  return extractFrontmatterYaml(text)
}

/** Python `value or fallback` chain for scalar id/name selections. */
function orValue(...values: unknown[]): unknown {
  for (const value of values) {
    if (pyTruthy(value)) return value
  }
  return ''
}

/**
 * Check that all business tasks are done and no blocking unresolved item is open.
 * @param planFile - plan markdown path.
 * @returns task-status failure records.
 */
export function checkTasksStatus(planFile: string): YamlRecord[] {
  const data = loadPlanFrontmatter(planFile)
  if (data === null || Object.keys(data).length === 0) return []

  const failures: YamlRecord[] = []
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  for (const task of tasks) {
    if (!isRecord(task)) continue
    const rawType = task.type
    const taskType = pyStr(pyTruthy(rawType) ? rawType : 'business').trim().toLowerCase()
    if (taskType !== 'business') continue
    const rawStatus = task.status
    const status = pyStr(pyTruthy(rawStatus) ? rawStatus : '').trim().toLowerCase()
    if (status === 'done') continue
    const taskId = orValue(task.task_id, task.id, '?')
    failures.push({
      check: 'tasks_status',
      task_id: taskId,
      name: pyTruthy(task.name) ? task.name : '',
      status: status || 'unknown',
      issue: `业务任务 ${pyStr(taskId)} 状态为 ${status || 'unknown'}，必须为 done`,
    })
    if (failures.length >= MAX_TASK_STATUS_HITS) return failures
  }

  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : []
  const resolutionList = Array.isArray(data.resolution) ? data.resolution : []
  const resolvedIds = new Set(resolutionList.filter(isRecord).map(item => item.id))
  for (const item of unresolved) {
    if (!isRecord(item)) continue
    const rawStatus = item.status
    const status = pyStr(pyTruthy(rawStatus) ? rawStatus : '').trim().toLowerCase()
    const resolution = item.resolution
    const resolved = item.resolved
    const severity = pyStr(pyTruthy(item.severity) ? item.severity : '').toLowerCase()
    const closed = ['closed', 'resolved', 'done'].includes(status)
      || pyTruthy(resolution)
      || resolved === true
      || resolvedIds.has(item.id)
    const blocking = severity.includes('blocking_for_task')
    if (!closed && blocking) {
      const taskId = orValue(item.blocking_for, item.id, '?')
      const name = orValue(item.topic, item.name, '')
      const itemId = orValue(item.id, item.topic, '?')
      failures.push({
        check: 'tasks_status',
        task_id: taskId,
        name,
        status: status || 'open',
        issue: `未决议阻塞项 ${pyStr(itemId)} 未闭环（status=${status || 'open'}）`,
      })
      if (failures.length >= MAX_TASK_STATUS_HITS) return failures
    }
  }
  return failures
}

/**
 * Collapse whitespace like `_normalize_ws`.
 * @param text - signature or header text.
 * @returns whitespace-normalized text.
 */
export function normalizeWs(text: unknown): string {
  const raw = pyTruthy(text) ? text : ''
  return pyStr(raw).trim().replace(/\s+/g, ' ')
}

/**
 * Normalize a C function signature for whitespace/`(void)`-insensitive comparison.
 * @param text - signature or header text.
 * @returns normalized text.
 */
export function normalizeSignature(text: unknown): string {
  let normalized = normalizeWs(text)
  normalized = normalized.replace(/\(\s*void\s*\)/g, '()')
  normalized = normalized.replace(/\s*\(\s*\)/g, '()')
  return normalized
}

/** Resolve a baseline header path against an optional source root. */
function resolveHeaderPath(headerFile: string, sourceRoot?: string | null): string {
  if (isAbsolute(headerFile) || existsSync(headerFile)) return headerFile
  if (sourceRoot) return join(sourceRoot, headerFile)
  return headerFile
}

/** Whether a baseline API name and signature remain in the header. */
function signatureStillPresent(
  headerFile: string,
  name: string,
  signature: unknown,
  sourceRoot?: string | null,
): boolean {
  const path = resolveHeaderPath(headerFile, sourceRoot)
  if (!existsSync(path)) return false
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    return false
  }
  if (!new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text)) return false
  if (!pyTruthy(signature)) return true
  const sigNorm = normalizeSignature(signature)
  if (sigNorm !== '' && normalizeSignature(text).includes(sigNorm)) return true

  const declRe = new RegExp(`${escapeRegExp(name)}\\s*\\([^;{}]*\\)`, 'g')
  let match: RegExpExecArray | null
  while ((match = declRe.exec(text)) !== null) {
    const decl = normalizeSignature(match[0])
    const head = `${sigNorm.split(')')[0] ?? ''})`
    if (sigNorm !== '' && (decl.includes(sigNorm) || decl.endsWith(head))) return true
  }
  return false
}

/**
 * Check that `baseline_frozen.public_apis[]` symbols still exist with the same
 * signature in their headers.
 * @param planFile - plan markdown path.
 * @param sourceRoot - project source root for relative header paths.
 * @returns baseline-drift failure records.
 */
export function checkBaselineDiff(planFile: string, sourceRoot?: string | null): YamlRecord[] {
  const data = loadPlanFrontmatter(planFile)
  if (data === null || Object.keys(data).length === 0) return []
  const baseline = data.baseline_frozen
  if (!isRecord(baseline)) return []
  const apis = Array.isArray(baseline.public_apis) ? baseline.public_apis : []
  if (apis.length === 0) return []

  const failures: YamlRecord[] = []
  for (const api of apis) {
    if (!isRecord(api)) continue
    const name = api.name
    if (!pyTruthy(name)) continue
    const nameText = pyStr(name)
    const header = api.file
    const signature = api.signature
    const line = Object.hasOwn(api, 'line') ? api.line : null
    if (!pyTruthy(header)) {
      failures.push({
        check: 'baseline_diff',
        symbol: nameText,
        file: '',
        line,
        issue: `baseline_frozen.public_apis[${nameText}] 缺少 file 字段，无法校验基线保持`,
      })
    } else if (!signatureStillPresent(pyStr(header), nameText, signature, sourceRoot)) {
      const headerText = pyStr(header)
      failures.push({
        check: 'baseline_diff',
        symbol: nameText,
        file: headerText.replace(/\\/g, '/'),
        line,
        issue: `基线 API ${nameText} 在 ${headerText} 中缺失或签名漂移`
          + (pyTruthy(signature) ? `；期望签名：${pyStr(signature)}` : ''),
      })
    }
    if (failures.length >= MAX_BASELINE_HITS) break
  }
  return failures
}

/** Model-facing description of the coding review gate. */
export const description = 'Run mechanical coding-completion gates: TBD/TODO/FIXME residue, orphan '
  + 'business-exit functions, plan task completion, and baseline API signature drift.'

/** Operation parameters mirroring `coding_review.py`. */
export const parameters = {
  module: {
    type: 'string',
    required: true,
    description: 'Module id being reviewed.',
  },
  sourceFiles: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Source files changed in this round.',
  },
  planFile: {
    type: 'string',
    description: 'Plan markdown path for tasks_status / baseline_diff checks.',
  },
  checkTasksStatus: {
    type: 'boolean',
    description: 'Enable the plan task-completion gate.',
  },
  checkOrphans: {
    type: 'boolean',
    description: 'Enable the orphan-function gate (requires searchRoot).',
  },
  searchRoot: {
    type: 'string',
    description: 'Caller search root for the orphan-function gate.',
  },
  checkBaseline: {
    type: 'boolean',
    description: 'Enable the baseline API preservation gate.',
  },
  sourceRoot: {
    type: 'string',
    description: 'Project root used to resolve relative baseline header paths.',
  },
  sinceCommit: {
    type: 'string',
    description: 'Only scan added lines since this commit.',
  },
  outputFormat: {
    type: 'string',
    enum: ['json'],
    default: 'json',
    description: 'Output format (always JSON).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the coding review gates.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON payload, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const sourceFiles = args.sourceFiles.map(file => resolve(ctx.cwd, file))
    const planFile = args.planFile !== undefined && args.planFile !== ''
      ? resolve(ctx.cwd, args.planFile)
      : null
    const searchRoot = args.searchRoot !== undefined && args.searchRoot !== ''
      ? resolve(ctx.cwd, args.searchRoot)
      : null
    const sourceRoot = args.sourceRoot !== undefined && args.sourceRoot !== ''
      ? resolve(ctx.cwd, args.sourceRoot)
      : null
    const sinceCommit = args.sinceCommit !== undefined && args.sinceCommit !== ''
      ? args.sinceCommit
      : null

    let failures = checkTbdResidue(sourceFiles, sinceCommit)
    const checksRun = ['tbd_residue']

    if (args.checkTasksStatus && planFile !== null) {
      failures = failures.concat(checkTasksStatus(planFile))
      checksRun.push('tasks_status')
    }
    if (args.checkOrphans && searchRoot !== null) {
      failures = failures.concat(checkOrphanFunctions(sourceFiles, searchRoot))
      checksRun.push('orphan_function')
    }
    if (args.checkBaseline && planFile !== null) {
      failures = failures.concat(checkBaselineDiff(planFile, sourceRoot))
      checksRun.push('baseline_diff')
    }

    const scanMode = sinceCommit !== null ? 'diff_only' : 'full'
    const payload: YamlRecord = {
      passed: failures.length === 0,
      module: args.module,
      checks_run: checksRun,
      scan_mode: scanMode,
      since_commit: sinceCommit,
      failures,
    }
    return { exitCode: 0, output: JSON.stringify(payload), data: payload }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      exitCode: 1,
      output: JSON.stringify({ error: message }),
      data: { error: message },
    }
  }
}
