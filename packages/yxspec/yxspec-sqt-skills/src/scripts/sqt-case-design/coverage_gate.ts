/**
 * Quantitative coverage gate for SQT-TC artifacts: coverage ratio, FUNC domain
 * mapping, orphan reconciliation, dangling verifies, and automation rate.
 * Converted from `coverage_gate.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/coverage-gate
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

/** Return all matches of a pattern. */
function allMatches(text: string, pattern: RegExp): string[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return [...text.matchAll(new RegExp(pattern.source, flags))].map(match => match[0])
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

/** Compare strings in lexicographic order. */
function compareStrings(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Python rounding to a number of decimal places. */
function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/** Format a number with a fixed number of decimal places. */
function formatFixed(value: number, digits: number): string {
  return value.toFixed(digits)
}

/* jscpd:ignore-end */

/** Extract the fd segment from a split TC/TR filename. */
function fdOf(filename: string, prefix: string): string {
  const base = basename(filename, extname(filename))
  const parts = base.slice(prefix.length).replace(/^-+/, '').split('-').filter(part => part.length > 0)
  return parts[0] ?? ''
}

/** Extract the §4 requirement-table section of a TR document. */
function section4(text: string): string {
  const start = /^##\s*4[.、\s]/m.exec(text)
  if (!start) return text
  const rest = text.slice(start.index + start[0].length)
  const next = /^##\s*5[.、\s]/m.exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

/** Whether a TC file path is excluded from scanning. */
function excludedTcPath(path: string, archiveExclude: string): boolean {
  return path.includes(archiveExclude) || path.includes(toPosix(archiveExclude))
    || path.includes('.bak') || path.includes('worktrees') || path.includes('_core_vendor')
}

/** Model-facing description of the coverage gate. */
export const description = 'Run the SQT-TC coverage gate: TR coverage, FUNC domain mapping, orphan '
  + 'reconciliation, dangling verifies, and automation-rate registration.'

/** Operation parameters mirroring the original `coverage_gate.py` CLI flags. */
export const parameters = {
  tcDir: {
    type: 'string',
    required: true,
    description: 'TC split-file root.',
  },
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR baseline directory (coverage denominator source).',
  },
  inventory: {
    type: 'string',
    required: true,
    description: 'Inventory summary JSON (orphan baseline).',
  },
  indexReport: {
    type: 'string',
    required: true,
    description: 'Master index freshness report (accepted for CLI parity).',
  },
  trFuncGlob: {
    type: 'string',
    required: true,
    description: 'TR FUNC split-file glob.',
  },
  trNfrGlob: {
    type: 'string',
    required: true,
    description: 'TR NFR split-file glob.',
  },
  trIfGlob: {
    type: 'string',
    required: true,
    description: 'TR IF split-file glob.',
  },
  trIdPattern: {
    type: 'string',
    required: true,
    description: 'TR-ID regular expression.',
  },
  tcIdPattern: {
    type: 'string',
    required: true,
    description: 'TC-ID regular expression.',
  },
  verifiesField: {
    type: 'string',
    required: true,
    description: 'Meta verifies field name.',
  },
  srPrefix: {
    type: 'string',
    required: true,
    description: 'Dangling-reference forbidden prefix.',
  },
  archiveExclude: {
    type: 'string',
    required: true,
    description: 'Fresh archive path excluded from scanning.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Gate trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the coverage gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const warnings: string[] = []
  const stats: Record<string, unknown> = {}
  const trRe = new RegExp(args.trIdPattern)
  const tcRe = new RegExp(args.tcIdPattern)

  let inv: Record<string, unknown> = {}
  try {
    const data: unknown = JSON.parse(readAt(cwd, args.inventory))
    if (isRecord(data) && isRecord(data['stats'])) inv = data['stats']
  } catch (_error) {
    // Missing or malformed inventory yields an empty baseline.
    inv = {}
  }
  const ifBlocked = pyTruthy(inv['if_blocked'])

  const trAll = new Set<string>()
  const funcTr = new Map<string, Set<string>>()
  for (const path of listGlob(cwd, joinPattern(args.trDir, args.trFuncGlob))) {
    const fd = fdOf(path, 'sqt-tr-func')
    const ids = new Set(allMatches(section4(readAt(cwd, path)), trRe))
    funcTr.set(fd, ids)
    for (const id of ids) trAll.add(id)
  }
  for (const path of listGlob(cwd, joinPattern(args.trDir, args.trNfrGlob))) {
    for (const id of allMatches(section4(readAt(cwd, path)), trRe)) trAll.add(id)
  }
  const ifTr = new Set<string>()
  for (const path of listGlob(cwd, joinPattern(args.trDir, args.trIfGlob))) {
    for (const id of allMatches(section4(readAt(cwd, path)), trRe)) ifTr.add(id)
  }
  if (ifBlocked) {
    stats['if_tr_excluded'] = ifTr.size
    warnings.push(`Gate 6 软门：IF 类 blocked——IF TR ×${ifTr.size} 剔除覆盖率分母`
      + '（协议 references 源档补齐后重跑本命令补 IF 类）')
  } else {
    for (const id of ifTr) trAll.add(id)
  }

  const nonTestableIds = new Set<string>()
  const ntGlobs = [args.trFuncGlob, args.trNfrGlob]
  if (!ifBlocked) ntGlobs.push(args.trIfGlob)
  const ntFiles = new Set<string>()
  for (const globPattern of ntGlobs) {
    for (const path of listGlob(cwd, joinPattern(args.trDir, globPattern))) ntFiles.add(path)
  }
  for (const path of [...ntFiles].sort()) {
    const text = section4(readAt(cwd, path))
    for (const line of splitLines(text)) {
      if (!line.trimStart().startsWith('|') || !trRe.test(line)) continue
      const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
      if (cells.length >= 2 && ((cells[cells.length - 2] ?? '') === 'non-testable'
        || (cells[cells.length - 2] ?? '') === 'pending')) {
        const first = trRe.exec(line)
        if (first) nonTestableIds.add(first[0])
      }
    }
  }
  const testable = new Set([...trAll].filter(id => !nonTestableIds.has(id)))
  stats['tr_total_testable'] = testable.size
  stats['tr_non_testable'] = nonTestableIds.size

  const files = listGlob(cwd, joinPattern(args.tcDir, '**/*.md'))
    .filter(path => !excludedTcPath(path, args.archiveExclude))
    .filter(path => !/sqt-tc-\d|sqt-tc-[0-9a-f]{8}/.test(basename(path)))
  const mainFiles = files.filter(path => !/sqt-tc-(func|nfr|if)-/.test(basename(path)))
  const detailFiles = files.filter(path => !mainFiles.includes(path))

  const covered = new Set<string>()
  const dangling: string[] = []
  const srHits: string[] = []
  let tcTotal = 0
  let autoNumerator = 0
  let closedCnt = 0
  let untestedCnt = 0
  const funcTcDomains = new Set<string>()
  const tagRe = /@(automated|manual|closed|untested-by-design|known-fail)\b/g

  for (const path of [...detailFiles].sort()) {
    const text = readAt(cwd, path)
    tcTotal += new Set(allMatches(text, tcRe)).size
    const tags: string[] = []
    for (const match of text.matchAll(tagRe)) tags.push(match[1] ?? '')
    autoNumerator += tags.filter(tag => tag === 'automated' || tag === 'known-fail').length
    closedCnt += tags.filter(tag => tag === 'closed').length
    untestedCnt += tags.filter(tag => tag === 'untested-by-design').length
    const verifies = new Set<string>()
    for (const line of splitLines(text)) {
      if (line.includes(args.verifiesField) && line.includes('|')) {
        for (const id of allMatches(line, trRe)) verifies.add(id)
      }
      if (line.trim().startsWith('@REQ-')) {
        for (const id of allMatches(line, trRe)) verifies.add(id)
      }
    }
    for (const id of verifies) {
      if (testable.has(id) || nonTestableIds.has(id)) covered.add(id)
      else dangling.push(`${basename(path)}: ${id}`)
    }
    for (const id of verifies) {
      if (id.startsWith(args.srPrefix)) srHits.push(`${basename(path)}: ${id}`)
    }
    if (path.includes('/func/')) funcTcDomains.add(fdOf(path, 'sqt-tc-func'))
  }
  stats['tc_total'] = tcTotal

  const coveredTestable = new Set([...covered].filter(id => testable.has(id)))
  stats['tr_covered'] = coveredTestable.size
  const coverage = testable.size > 0 ? (coveredTestable.size / testable.size) * 100 : 0.0
  stats['coverage_pct'] = roundTo(coverage, 2)
  if (coverage < 100) {
    const missing = [...testable].filter(id => !coveredTestable.has(id)).sort().slice(0, 20)
    issues.push(`覆盖率 ${formatFixed(coverage, 2)}% < 100%——未覆盖需求（前 20）: ${missing.join(', ')}`)
  }

  const unmapped: string[] = []
  for (const [fd, ids] of [...funcTr.entries()].sort(([left], [right]) => compareStrings(left, right))) {
    const hit = [...ids].filter(id => covered.has(id))
    if (hit.length === 0 || !funcTcDomains.has(fd)) {
      unmapped.push(`${fd}（TR 命中 ${hit.length}，分文件 ${funcTcDomains.has(fd) ? '有' : '缺'}）`)
    }
  }
  stats['func_tr_unmapped'] = unmapped
  if (unmapped.length > 0) {
    issues.push('FUNC 归域核查失败——每条 TR-FUNC 须归所属功能域子章节且该子章节 ≥1 条 TC-FUNC: '
      + unmapped.slice(0, 10).join('; '))
  }

  const orphans: string[] = []
  const expectedFds = new Set<unknown>()
  const funcDomains = Array.isArray(inv['func_domains']) ? inv['func_domains'] : []
  for (const entry of funcDomains) {
    if (!isRecord(entry)) continue
    expectedFds.add(Object.hasOwn(entry, 'fd_code') ? entry['fd_code'] : '')
  }
  const invIfFiles = Array.isArray(inv['if_files']) ? inv['if_files'] : []
  for (const path of detailFiles) {
    const base = basename(path)
    if (base.includes('sqt-tc-func-')) {
      const fd = fdOf(path, 'sqt-tc-func')
      if (fd.length > 0 && !expectedFds.has(fd)) orphans.push(toPosix(path))
    } else if (base.includes('sqt-tc-if-')) {
      const rest = base.replaceAll('sqt-tc-if-', '')
      const protocol = rest.split('-')[0] ?? ''
      if (Object.keys(inv).length > 0
        && !invIfFiles.some(item => pyStr(item).toLowerCase().includes(protocol.toLowerCase()))) {
        orphans.push(toPosix(path))
      }
    }
  }
  stats['orphans'] = orphans
  if (orphans.length > 0) {
    warnings.push(`防孤儿对账：超出本轮 TR 集合的过期/孤儿产物 ×${orphans.length}（交人工确认，`
      + '不自动删除）——' + orphans.slice(0, 10).join(', '))
  }

  stats['dangling_verifies'] = dangling.slice(0, 20)
  stats['dangling_count'] = dangling.length
  if (dangling.length > 0 || srHits.length > 0) {
    issues.push(`防悬挂违规——verifies 引用不存在 TR ×${dangling.length} / `
      + `SR- 前缀 ×${srHits.length}（禁退化用 SYS-REQ 生成简版 TC）`)
  }

  const denom = tcTotal - closedCnt - untestedCnt
  const rate = denom > 0 ? (autoNumerator / denom) * 100 : 0.0
  stats['auto_rate'] = {
    numerator: autoNumerator,
    denominator: denom,
    pct: roundTo(rate, 2),
    note: '口径 = SQT-TP §11.5.4 唯一公式（本步只登记；完成条件 14 以该口径判达标，禁止另算）',
  }

  if (nonTestableIds.size > 0 && mainFiles.length > 0) {
    const mainText = readAt(cwd, mainFiles[mainFiles.length - 1] ?? '')
    let registered = 0
    for (const id of nonTestableIds) {
      if (mainText.includes(id)) registered += 1
    }
    if (registered < nonTestableIds.size) {
      warnings.push(`non-testable ×${nonTestableIds.size - registered} 未在主索引 §11 登记`
        + '（TRC-02：缺登记视为 completed_with_warnings）')
    }
  }

  const rc = issues.length > 0 ? 1 : warnings.length > 0 ? 2 : 0
  const result = {
    ok: rc !== 1,
    rc,
    stats,
    issues,
    warnings,
    mode: 'coverage',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc === 0 ? 0 : rc, output: JSON.stringify(result, null, 2), data: result }
}
