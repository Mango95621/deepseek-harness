/**
 * Worker self-check sampling, IF hard checks, artifact contract validation, and
 * gap-list aggregation into collect-summary.json.
 * Converted from `collect_check.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/collect-check
 */

import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, text, and formatting helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join a base directory and a glob pattern using Python `os.path.join` semantics. */
function joinPattern(base: string, pattern: string): string {
  return isAbsolute(pattern) ? pattern : join(base, pattern)
}

/** List one glob pattern sorted and POSIX-normalized. */
function listGlob(cwd: string, pattern: string): string[] {
  return globSync(toPosix(pattern), { cwd }).map(toPosix).sort()
}

/** Read text with universal newline normalization. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read a path resolved against the workspace root. */
function readAt(cwd: string, path: string): string {
  return readText(resolve(cwd, path))
}

/** Split text into lines like Python `str.splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Split text with a maximum number of splits, keeping the remainder intact. */
function splitMax(text: string, separator: string, maxSplits: number): string[] {
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < maxSplits; index += 1) {
    const found = text.indexOf(separator, start)
    if (found < 0) break
    parts.push(text.slice(start, found))
    start = found + separator.length
  }
  parts.push(text.slice(start))
  return parts
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Python truthiness for parsed JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Format a value the way Python `str()` does for common JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'symbol') return value.toString()
  return 'None'
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* jscpd:ignore-end */

/** Parse a JSON file, returning null on read or parse failure. */
function readJsonRecord(cwd: string, path: string): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(readAt(cwd, path))
    return isRecord(data) ? data : null
  } catch (_error) {
    // Missing, unreadable, or malformed JSON is handled by the caller.
    return null
  }
}

/** Normalize a worker summary's `self_check` codes. */
function parseSelfcheck(summary: Record<string, unknown>): Record<string, string> {
  const raw = summary['self_check']
  const selfcheck = isRecord(raw) ? raw : {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(selfcheck)) {
    const code = (key.split('_')[0] ?? '').toUpperCase()
    out[code] = pyStr(value).trim().toLowerCase()
  }
  return out
}

/** Coarse contract check: at least 14 markdown table rows. */
function filesOk(text: string): boolean {
  const rows = splitLines(text).filter(line => line.trim().startsWith('|'))
  return rows.length >= 14
}

/** Model-facing description of the collect/selfcheck operation. */
export const description = 'Sample worker self-checks, validate SQT-TC artifact contracts, aggregate '
  + 'capability gaps, and write collect-summary.json.'

/** Operation parameters mirroring the original `collect_check.py` CLI flags. */
export const parameters = {
  invocationsRoot: {
    type: 'string',
    required: true,
    description: 'Worker invocation trace directory.',
  },
  tcDir: {
    type: 'string',
    required: true,
    description: 'Worker artifact root (main library only).',
  },
  inventory: {
    type: 'string',
    required: true,
    description: 'Inventory summary JSON (accepted for CLI parity).',
  },
  hardSelfchecks: {
    type: 'string',
    required: true,
    description: 'Comma-separated hard-gate self-check codes.',
  },
  ifSelfchecks: {
    type: 'string',
    required: true,
    description: 'Comma-separated IF sub-package self-check codes.',
  },
  titlePrefix: {
    type: 'string',
    required: true,
    description: 'Canonical TC heading prefix.',
  },
  archiveExclude: {
    type: 'string',
    required: true,
    description: 'Fresh archive path to exclude from scanning.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Summary JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run worker collection checks.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const today = nowStr().slice(0, 10)
  const issues: string[] = []
  const stats: Record<string, unknown> = {}
  const invalidUnits: Record<string, unknown>[] = []
  const hardCodes = args.hardSelfchecks.split(',')
    .map(item => item.trim().toUpperCase())
    .filter(item => item.length > 0)
  const ifCodes = args.ifSelfchecks.split(',')
    .map(item => item.trim().toUpperCase())
    .filter(item => item.length > 0)

  const workers: Record<string, unknown>[] = []
  for (const path of listGlob(cwd, joinPattern(args.invocationsRoot, '*.json'))) {
    const rec = readJsonRecord(cwd, path)
    if (rec === null) {
      issues.push(`派发留痕不可解析: ${toPosix(path)}`)
      continue
    }
    const rawUnit = Object.hasOwn(rec, 'run_parameters') ? rec['run_parameters'] : rec
    const unit = isRecord(rawUnit) ? rawUnit : rec
    let cat: unknown = basename(path)
    if (pyTruthy(unit['top_category'])) cat = unit['top_category']
    else if (pyTruthy(unit['cat_key'])) cat = unit['cat_key']
    const codes = parseSelfcheck(rec)
    const fails = hardCodes.filter(code => codes[code] === 'fail')
    const isIf = unit['top_category'] === 'IF' || pyStr(cat).toUpperCase().startsWith('IF')
    if (isIf) {
      for (const code of ifCodes) {
        if (codes[code] === 'fail') fails.push(code)
      }
    }
    if (fails.length > 0) {
      const outputPath = Object.hasOwn(unit, 'output_path') ? unit['output_path'] : ''
      invalidUnits.push({
        invocation: toPosix(path),
        cat_key: pyStr(cat),
        failed_codes: fails,
        output_path: outputPath,
      })
      issues.push(`worker ${pyStr(cat)} invalid——自检码 fail: ${fails.join(',')}（强制回退重生成）`)
    }
    workers.push({
      invocation: toPosix(path),
      cat_key: pyStr(cat),
      status: Object.hasOwn(rec, 'status') ? rec['status'] : 'pending',
      self_check: codes,
    })
  }
  stats['workers_total'] = workers.length
  stats['invalid_total'] = invalidUnits.length
  stats['invalid_units'] = invalidUnits

  const contractFail: Record<string, unknown>[] = []
  const files = listGlob(cwd, joinPattern(args.tcDir, '**/*.md')).filter((path) => {
    return !path.includes(args.archiveExclude) && !path.includes(toPosix(args.archiveExclude))
      && !path.includes('.bak') && !path.includes('worktrees') && !path.includes('_core_vendor')
  })
  let checked = 0
  for (const path of files) {
    const text = readAt(cwd, path)
    const parts = splitMax(text, '---', 2)
    let dateOk = true
    if (parts.length >= 3) {
      const match = /^date:\s*["']?(\d{4})/m.exec(parts[1] ?? '')
      if (match && !(match[1] ?? '').startsWith(today.slice(0, 4))) {
        dateOk = false
      }
    }
    const titles = splitLines(text).filter(line => line.trim().startsWith(args.titlePrefix))
    const emptyTitles = titles.filter((line) => {
      const colon = line.indexOf(':')
      const tail = colon >= 0 ? line.slice(colon + 1) : line
      return tail.trim().length === 0 || line.includes('AI_FILL')
    })
    if (!filesOk(text) || emptyTitles.length > 0 || !dateOk) {
      contractFail.push({ file: toPosix(path), date_ok: dateOk, empty_titles: emptyTitles.length })
    }
    checked += 1
  }
  stats['files_checked'] = checked
  stats['contract_fail'] = contractFail
  if (contractFail.length > 0) {
    issues.push(`契约校验不符（判废弃残料，不收集）: ${contractFail.length} 份`)
  }

  const gap: Record<string, unknown>[] = []
  const knownFailures: Record<string, unknown>[] = []
  const manualExcluded: Record<string, unknown>[] = []
  for (const worker of workers) {
    const invocation = worker['invocation']
    if (typeof invocation !== 'string') continue
    const rec = readJsonRecord(cwd, invocation)
    if (rec === null) continue
    const unitName = typeof worker['cat_key'] === 'string' ? worker['cat_key'] : ''
    const collectList = (
      key: string,
      target: Record<string, unknown>[],
    ): void => {
      const raw = rec[key]
      if (!Array.isArray(raw)) return
      for (const entry of raw) {
        if (isRecord(entry)) {
          target.push({ unit: unitName, ...entry })
        } else {
          target.push({ unit: unitName, detail: pyStr(entry) })
        }
      }
    }
    collectList('capability_gap', gap)
    collectList('known_failures', knownFailures)
    collectList('manual_excluded', manualExcluded)
  }
  stats['capability_gap'] = gap
  stats['known_failures'] = knownFailures
  stats['manual_excluded'] = manualExcluded
  stats['capability_gap_count'] = gap.length
  stats['known_failures_count'] = knownFailures.length
  stats['manual_excluded_count'] = manualExcluded.length

  stats['worktree_cleanup'] = workers
    .filter(worker => JSON.stringify(worker).includes('worktree'))
    .map(worker => worker['invocation'])

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    mode: 'collect',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
