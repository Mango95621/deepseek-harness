/**
 * PRD Phase 1 line-segment coverage gate: aggregate partial-extract line
 * ranges per source file, compare them with expected parsed files, and emit
 * explicit gaps plus a redispatch list.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-coverage
 */

import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  isRecord,
  posixBasename,
  pyRepr,
  pyRound,
  pySplitLines,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import { get as configGet, takeDecodeNotices } from './prd-config.ts'
import {
  envelope,
  errorFailure,
  getDefault,
  parseFrontmatter,
  prettyJson,
  pyFloatStrict,
  readTextSafe,
} from './flow-common.ts'

/** Workspace-relative parsed source directory. */
export const PARSED_REL = join('project', 'inputs', 'parsed')

/** Workspace-relative partial-extract directory. */
export const EXTRACT_REL = join('project', 'inputs', 'extracted', 'prd', 'partial')

/** Workspace-relative PRD task document. */
export const TASK_REL = join('project', 'tasks', 'task_prd.md')

/** Line-range segment pattern such as `L104-505`. */
export const SEG_RE = /L\s*(\d+)\s*-\s*(\d+)/gi

type GapReason = 'SOURCE_NOT_FOUND' | 'NO_COVERAGE' | 'LINE_COVERAGE_BELOW'

interface GapEntry {
  file: string
  reason: GapReason
  ratio?: number
  uncovered: Array<[number | null, number | null]>
}

/**
 * Positive whitelist for whole-file extraction markers. Optional uppercase
 * prefix, then `full-file` / `整文件` / `全文` with optional `提取` and line
 * interval; negated or partial forms fail closed.
 */
export const FULL_FILE_RE = new RegExp(
  '^(?:(?:[A-Z]{1,6}[-_]?\\d{1,4})\\s+)?\\(?\\s*'
  + '(?:[Ff][Uu][Ll][Ll][-_ ]?[Ff][Ii][Ll][Ee]|整文件|全文)(?:提取)?'
  + '\\s*(?:[Ll]\\s*\\d+\\s*-\\s*\\d+)?\\s*\\)?$',
)

function sortNames(names: string[]): string[] {
  return names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function listMarkdownRecursive(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (_error) {
      // A missing or unreadable directory contributes no markdown files.
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        found.push(full)
      }
    }
  }
  walk(dir)
  return found
}

function listPartialExtracts(dir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (_error) {
    // A missing partial-extract directory yields no inputs.
    return []
  }
  return sortNames(names)
    .filter(name => !name.startsWith('.') && name.startsWith('partial-extract-') && name.endsWith('.md'))
    .map(name => join(dir, name))
}

/**
 * Collect expected source basenames from mandatory rows in `task_prd.md`,
 * falling back to every parsed markdown file.
 * @param root - workspace root.
 * @returns expected basename set and the source marker.
 */
export function expectedFiles(root: string): [Set<string>, string] {
  const taskText = readTextSafe(join(root, TASK_REL))
  const names = new Set<string>()
  if (taskText.length > 0) {
    for (const line of pySplitLines(taskText)) {
      if (!line.trim().startsWith('|') || !line.includes('mandatory')) continue
      const stripped = line.trim()
      const body = stripped.replace(/^\|+/, '').replace(/\|+$/, '')
      const cells = body.split('|').map(cell => cell.trim())
      if (cells.length === 0) continue
      const candidate = cells[0] ?? ''
      const base = posixBasename(candidate)
      if (candidate.length > 0 && !candidate.startsWith('---') && base.includes('.')) names.add(base)
    }
  }
  if (names.size > 0) return [names, 'task_prd.md:mandatory']
  const parsed = new Set<string>()
  for (const path of listMarkdownRecursive(join(root, PARSED_REL))) {
    const base = posixBasename(path)
    if (!path.includes('.bak') && !base.toLowerCase().includes('snapshot')) parsed.add(base)
  }
  return [parsed, 'parsed:fallback']
}

/**
 * Index parsed markdown files by basename, skipping backups and snapshots.
 * @param root - workspace root.
 * @returns basename to absolute path mapping.
 */
export function parsedIndex(root: string): Record<string, string> {
  const index: Record<string, string> = {}
  for (const path of listMarkdownRecursive(join(root, PARSED_REL))) {
    const base = posixBasename(path)
    if (path.includes('.bak') || base.toLowerCase().includes('snapshot')) continue
    if (!Object.hasOwn(index, base)) index[base] = path
  }
  return index
}

/**
 * Parse `source_file` and `segment` from a partial-extract YAML frontmatter.
 * @param text - partial-extract markdown text.
 * @returns frontmatter key/value mapping.
 */
export function parseMeta(text: string): Record<string, string> {
  return parseFrontmatter(text)
}

/**
 * Merge overlapping or adjacent closed line ranges.
 * @param ranges - line ranges as `[start, end]` pairs.
 * @returns merged ranges sorted by start.
 */
export function mergeRanges(ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = []
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1])
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end)
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

/**
 * Count the number of lines covered by merged ranges.
 * @param merged - merged closed line ranges.
 * @returns total covered line count.
 */
export function coverage(merged: ReadonlyArray<readonly [number, number]>): number {
  let total = 0
  for (const [start, end] of merged) total += end - start + 1
  return total
}

/**
 * Run the line-segment coverage check and build its envelope.
 * @param root - workspace root.
 * @returns coverage envelope.
 */
export function cmdCheck(root: string): JsonRecord {
  const rawCfg = configGet('coverage', root)
  const cfg: JsonRecord = isRecord(rawCfg) ? rawCfg : {}
  const minFile = pyFloatStrict(getDefault(cfg, 'min_file_coverage', 0.98))
  const minLine = pyFloatStrict(getDefault(cfg, 'min_line_coverage', 0.95))

  const [expected, sourceOfExpected] = expectedFiles(root)
  const parsed = parsedIndex(root)
  if (Object.keys(parsed).length === 0) {
    return envelope(
      false,
      { source_of_expected: sourceOfExpected },
      ['COVERAGE_NO_PARSED: project/inputs/parsed/ 下无 .md，前置缺失'],
    )
  }

  const produced: Record<string, Array<[number, number]>> = {}
  const fullFile = new Set<string>()
  for (const file of listPartialExtracts(join(root, EXTRACT_REL))) {
    const meta = parseMeta(readTextSafe(file))
    const src = meta.source_file
    if (src === undefined || !pyTruthy(src)) continue
    const key = posixBasename(src)
    const seg = (meta.segment ?? '').trim()
    const ranges: Array<[number, number]> = []
    for (const match of seg.matchAll(SEG_RE)) {
      ranges.push([Number.parseInt(match[1] ?? '0', 10), Number.parseInt(match[2] ?? '0', 10)])
    }
    if (ranges.length === 0 && FULL_FILE_RE.test(seg)) fullFile.add(key)
    if (!Object.hasOwn(produced, key)) produced[key] = []
    produced[key]?.push(...ranges)
  }

  const perFile: Record<string, JsonRecord> = {}
  const missingFiles: string[] = []
  const gaps: GapEntry[] = []
  for (const name of [...expected].sort()) {
    const srcPath = Object.hasOwn(parsed, name) ? parsed[name] : undefined
    const total = srcPath !== undefined ? pySplitLines(readTextSafe(srcPath)).length : 0
    let ranges: Array<[number, number]>
    if (fullFile.has(name) && total > 0) {
      ranges = [[1, total]]
    } else {
      ranges = mergeRanges(Object.hasOwn(produced, name) ? (produced[name] ?? []) : [])
    }
    const covered = coverage(ranges)
    const ratio = total > 0 ? covered / total : (covered > 0 ? 1.0 : 0.0)
    perFile[name] = {
      covered_lines: covered,
      total_lines: total,
      ratio: pyRound(ratio, 4),
      batches: Object.hasOwn(produced, name) ? (produced[name]?.length ?? 0) : 0,
      full_file: fullFile.has(name),
    }
    if (srcPath === undefined) {
      missingFiles.push(name)
      gaps.push({ file: name, reason: 'SOURCE_NOT_FOUND', uncovered: [] })
    } else if (ranges.length === 0) {
      missingFiles.push(name)
      gaps.push({ file: name, reason: 'NO_COVERAGE', uncovered: total > 0 ? [[1, total]] : [] })
    } else if (total > 0 && ratio < minLine) {
      const uncovered: Array<[number, number]> = []
      let cursor = 1
      for (const [start, end] of ranges) {
        if (start > cursor) uncovered.push([cursor, start - 1])
        cursor = Math.max(cursor, end + 1)
      }
      if (cursor <= total) uncovered.push([cursor, total])
      gaps.push({
        file: name,
        reason: 'LINE_COVERAGE_BELOW',
        ratio: pyRound(ratio, 4),
        uncovered: uncovered.slice(0, 20),
      })
    }
  }

  const fileRatio = expected.size > 0 ? (expected.size - missingFiles.length) / expected.size : 1.0
  const passed = gaps.length === 0 && fileRatio >= minFile
  const stats: JsonRecord = {
    expected_files: expected.size,
    source_of_expected: sourceOfExpected,
    file_coverage: pyRound(fileRatio, 4),
    min_file_coverage: minFile,
    min_line_coverage: minLine,
    missing_files: missingFiles,
    gaps,
    per_file: perFile,
  }
  const issues: string[] = []
  if (missingFiles.length > 0) {
    issues.push(
      `COVERAGE_MISSING_FILES: ${missingFiles.length} 个 mandatory 源文件零覆盖: `
      + pyRepr(missingFiles.slice(0, 10)),
    )
  }
  for (const gap of gaps) {
    if (gap.reason !== 'LINE_COVERAGE_BELOW') continue
    issues.push(
      `COVERAGE_LINE_BELOW: ${pyStr(gap.file)} 行覆盖 ${pyStr(gap.ratio)} < ${pyStr(minLine)}，`
      + `未覆盖区间 ${pyRepr(gap.uncovered.slice(0, 5))}`,
    )
  }
  const autoFixed: string[] = []
  if (!passed) {
    for (const gap of gaps) {
      const items: Array<[number | null, number | null]> = gap.uncovered.length > 0
        ? gap.uncovered
        : [[null, null]]
      for (const [start, end] of items.slice(0, 5)) {
        autoFixed.push(`REDISPATCH: file=${pyStr(gap.file)} range=L${pyStr(start)}-${pyStr(end)}`)
      }
    }
  }
  return envelope(passed, stats, issues, autoFixed)
}

/** Model-facing description of the PRD line-coverage gate. */
export const description = 'Check PRD Phase 1 line-segment coverage against mandatory parsed sources, '
  + 'reporting uncovered ranges and redispatch hints.'

/** Operation parameters mirroring the original `prd_coverage.py` CLI. */
export const parameters = {} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the coverage check CLI operation.
 * @param _args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and coverage envelope data.
 */
export async function run(_args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd)
  try {
    const result = cmdCheck(root)
    const passed = result.passed === true
    const autoFixed = Array.isArray(result.auto_fixed) ? result.auto_fixed : []
    const exitCode = passed ? 0 : autoFixed.length > 0 ? 2 : 1
    const lines = [...takeDecodeNotices(), prettyJson(result)]
    return { exitCode, output: `${lines.join('\n')}\n`, data: result }
  } catch (error) {
    return errorFailure(error)
  }
}

/** Alias of {@link cmdCheck} using the original script name. */
export const cmd_check = cmdCheck
