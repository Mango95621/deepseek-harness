/**
 * Audit expected SQT-TC split files for presence, frontmatter freshness, and
 * empty TC headings before master-index aggregation.
 * Converted from `index_check.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/index-check
 */

import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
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

/** Escape one literal string for use in a regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/* jscpd:ignore-end */

/** Whether a path is excluded by the fresh archive prefix. */
function archiveExcluded(path: string, archiveExclude: string): boolean {
  return path.includes(archiveExclude) || path.includes(toPosix(archiveExclude))
}

/** Model-facing description of the index freshness audit. */
export const description = 'Audit expected SQT-TC split files for presence, frontmatter freshness, '
  + 'and empty TC headings, writing index-audit.json.'

/** Operation parameters mirroring the original `index_check.py` CLI flags. */
export const parameters = {
  tcDir: {
    type: 'string',
    required: true,
    description: 'Split-file root (func/nfr/if and master index).',
  },
  inventory: {
    type: 'string',
    required: true,
    description: 'Inventory summary JSON (expected-file source).',
  },
  subdirs: {
    type: 'string',
    required: true,
    description: 'Comma-separated split-file subdirectories (accepted for CLI parity).',
  },
  datePrefix: {
    type: 'string',
    required: true,
    description: 'Frontmatter freshness field key.',
  },
  archiveExclude: {
    type: 'string',
    required: true,
    description: 'Fresh archive path excluded from scanning.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Audit trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the index freshness audit.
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

  let expected: string[] = []
  let inv: Record<string, unknown> = {}
  try {
    const data: unknown = JSON.parse(readAt(cwd, args.inventory))
    if (isRecord(data) && isRecord(data['stats'])) inv = data['stats']
  } catch (_error) {
    issues.push(`盘点摘要不可解析: ${args.inventory}`)
  }
  const ifBlocked = pyTruthy(inv['if_blocked'])
  const funcDomains = Array.isArray(inv['func_domains']) ? inv['func_domains'] : []
  for (const entry of funcDomains) {
    if (!isRecord(entry)) continue
    const fd = Object.hasOwn(entry, 'fd_code') ? entry['fd_code'] : ''
    if (pyTruthy(fd)) expected.push(`func/sqt-tc-func-${pyStr(fd)}`)
  }
  const nfrSubtotal = isRecord(inv['nfr_subtotal']) ? inv['nfr_subtotal'] : {}
  for (const [subtype, count] of Object.entries(nfrSubtotal)) {
    if (pyTruthy(count)) expected.push(`nfr/sqt-tc-nfr-${subtype}`)
  }
  if (!ifBlocked) {
    const ifFiles = Array.isArray(inv['if_files']) ? inv['if_files'] : []
    for (const raw of ifFiles) {
      const normalized = toPosix(pyStr(raw))
      const base = basename(normalized, extname(normalized))
      const parts = base.split('-').filter(part => part.length > 0)
      const index = parts.indexOf('if')
      if (index >= 0 && index + 1 < parts.length) {
        expected.push(`if/sqt-tc-if-${parts[index + 1] ?? ''}`)
      }
    }
  }
  expected = [...new Set(expected)].sort()
  stats['expected_files'] = expected
  stats['if_blocked'] = ifBlocked

  const present: string[] = []
  const stale: string[] = []
  const emptyTitles: string[] = []
  for (const rel of expected) {
    let hits = listGlob(cwd, joinPattern(args.tcDir, `${rel}-*.md`))
    if (hits.length === 0) hits = listGlob(cwd, joinPattern(args.tcDir, `${rel}.*.md`))
    const filtered = hits.filter(hit => !archiveExcluded(hit, args.archiveExclude)
      && !basename(hit).includes('-p'))
    if (filtered.length > 0) hits = filtered
    if (hits.length === 0) {
      issues.push(`预期分文件缺失: ${args.tcDir}/${rel}-*.md（回退对应 worker 重生成）`)
      continue
    }
    const path = hits[hits.length - 1] ?? ''
    present.push(toPosix(path))
    const text = readAt(cwd, path)
    const parts = splitMax(text, '---', 2)
    if (parts.length >= 3) {
      const dateRe = new RegExp(`^${escapeRegex(args.datePrefix)}\\s*["']?(\\d{4}(?:-\\d{2}){2})`, 'm')
      const match = dateRe.exec(parts[1] ?? '')
      if (match && !(match[1] ?? '').startsWith(today.slice(0, 7))) {
        stale.push(toPosix(path))
        issues.push(`分文件 frontmatter date 过期（非本轮）: ${toPosix(path)}`)
      }
    } else {
      stale.push(toPosix(path))
      issues.push(`分文件缺 frontmatter: ${toPosix(path)}`)
    }
    for (const line of splitLines(text)) {
      const stripped = line.trim()
      if (!stripped.startsWith('#### TC-')) continue
      const colon = stripped.indexOf(':')
      const tail = colon >= 0 ? stripped.slice(colon + 1) : stripped
      if (colon < 0 || tail.trim().length === 0 || stripped.includes('AI_FILL')) {
        emptyTitles.push(toPosix(path))
        issues.push(`分文件含空壳 TC 标题: ${toPosix(path)}`)
        break
      }
    }
  }

  const mainHits = listGlob(cwd, joinPattern(args.tcDir, 'sqt-tc-*.md')).filter(path =>
    basename(path).startsWith('sqt-tc-')
    && !archiveExcluded(path, args.archiveExclude)
    && !/sqt-tc-(func|nfr|if)-/.test(basename(path)))
  stats['main_file'] = mainHits.length > 0 ? toPosix(mainHits[mainHits.length - 1] ?? '') : ''
  stats['expected_count'] = expected.length
  stats['present_files'] = present
  stats['present_count'] = present.length
  stats['stale_files'] = stale
  stats['stale_count'] = stale.length
  stats['empty_title_files'] = [...new Set(emptyTitles)].sort()
  stats['empty_title_count'] = new Set(emptyTitles).size

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    mode: 'index_audit',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
