/**
 * Cross-category project-level rollup for D6/D8 contributions: sum §5 anchor
 * counts, decide PASS/FAIL/WARN, and optionally backfill project conclusions
 * into FUNC and IF documents.
 * Converted from `rollup.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-tr-analysis/rollup
 */

import { globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, and text helpers. */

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

/** Read text without newline normalization to preserve file line endings. */
function readRawText(path: string): string {
  return readFileSync(path, 'utf8')
}

/** Split lines like Python `str.splitlines()` on raw text. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|\n|\r/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Whether a path is a file relative to the workspace root. */
function isFileAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Format the current local date as `YYYY-MM-DD`. */
function localDate(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/* jscpd:ignore-end */

/** Sum the first integer after an anchor in each file's contribution line. */
function anchorSum(
  cwd: string,
  paths: readonly string[],
  anchor: string,
): [number, Record<string, number>] {
  const per: Record<string, number> = {}
  let total = 0
  for (const path of paths) {
    const text = readRawText(resolve(cwd, path))
    let value = 0
    for (const line of splitLines(text)) {
      if (!line.includes(anchor)) continue
      const index = line.indexOf(anchor)
      const match = /(\d+)/.exec(line.slice(index + anchor.length))
      if (match) value = Number.parseInt(match[1] ?? '0', 10)
      break
    }
    per[toPosix(path)] = value
    total += value
  }
  return [total, per]
}

/** Split `d6a1|d6a2||d8a1|d8a2` into D6 and D8 anchor lists. */
function parseAnchors(spec: string): [string[], string[]] {
  const index = spec.indexOf('||')
  const d6Part = index >= 0 ? spec.slice(0, index) : spec
  const d8Part = index >= 0 ? spec.slice(index + 2) : ''
  const d6 = d6Part.split('|').map(item => item.trim()).filter(item => item.length > 0)
  const d8 = d8Part.split('|').map(item => item.trim()).filter(item => item.length > 0)
  return [d6, d8]
}

/** Expand one conclusion template. */
function conclusion(template: string, verdict: string, sumD6: number, sumD8: number, today: string): string {
  return template
    .replaceAll('{verdict}', verdict)
    .replaceAll('{sum_d6}', String(sumD6))
    .replaceAll('{sum_d8}', String(sumD8))
    .replaceAll('{date}', today)
}

/** Replace anchor placeholders inside one file and return the replacement count. */
function writebackFile(
  cwd: string,
  path: string,
  d6Anchors: readonly string[],
  d8Anchors: readonly string[],
  d6Concl: string,
  d8Concl: string,
): number {
  const target = resolve(cwd, path)
  let text = readRawText(target)
  let count = 0
  for (const [anchors, conclusionText] of [[d6Anchors, d6Concl], [d8Anchors, d8Concl]] as const) {
    for (const anchor of anchors) {
      if (text.includes(anchor)) {
        text = text.replaceAll(anchor, conclusionText)
        count += 1
      }
    }
  }
  if (count > 0) writeFileSync(target, text, 'utf8')
  return count
}

/** List TR files under a directory by the basename of a glob. */
function listByGlob(cwd: string, trDir: string, globPattern: string): string[] {
  return listGlob(cwd, joinPattern(trDir, basename(toPosix(globPattern))))
}

/** Model-facing description of the D6/D8 rollup. */
export const description = 'Sum D6/D8 contributions across SQT-TR FUNC/IF/NFR documents, decide '
  + 'project-level verdicts, and optionally write back project conclusions.'

/** Operation parameters mirroring the original `rollup.py` CLI flags. */
export const parameters = {
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR artifact directory.',
  },
  funcGlob: {
    type: 'string',
    required: true,
    description: 'FUNC TR file glob.',
  },
  nfrGlob: {
    type: 'string',
    required: true,
    description: 'NFR TR file glob.',
  },
  ifGlob: {
    type: 'string',
    required: true,
    description: 'IF TR file glob.',
  },
  d6Anchor: {
    type: 'string',
    required: true,
    description: '§5 D6 contribution-line anchor text.',
  },
  d8Anchor: {
    type: 'string',
    required: true,
    description: '§5 D8 contribution-line anchor text.',
  },
  d6Min: {
    type: 'integer',
    required: true,
    description: 'Project-level D6 PASS threshold.',
  },
  d8Min: {
    type: 'integer',
    required: true,
    description: 'Project-level D8 PASS threshold (otherwise WARN).',
  },
  writebackText: {
    type: 'string',
    required: true,
    description: 'Writeback template with {verdict}/{sum_d6}/{sum_d8}/{date}.',
  },
  writebackAnchors: {
    type: 'string',
    required: true,
    description: 'Anchor specification `D6a|D6b||D8a|D8b`.',
  },
  writeBack: {
    type: 'boolean',
    description: 'Perform in-place writeback (default decides only).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Rollup trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the cross-category D6/D8 rollup.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const stats: Record<string, unknown> = {}
  const writeBack = args.writeBack === true
  const funcFiles = listByGlob(cwd, args.trDir, args.funcGlob)
  const nfrFiles = listByGlob(cwd, args.trDir, args.nfrGlob)
  const ifFiles = listByGlob(cwd, args.trDir, args.ifGlob)
  stats['func_files'] = funcFiles
  stats['nfr_files'] = nfrFiles
  stats['if_files'] = ifFiles

  const [sumD6, d6Per] = anchorSum(cwd, funcFiles.concat(ifFiles), args.d6Anchor)
  const [sumD8, d8Per] = anchorSum(cwd, funcFiles, args.d8Anchor)
  stats['sum_d6'] = sumD6
  stats['sum_d8'] = sumD8
  stats['d6_per_file'] = d6Per
  stats['d8_per_file'] = d8Per

  const verdictD6 = sumD6 >= args.d6Min ? 'PASS' : 'FAIL'
  const verdictD8 = sumD8 >= args.d8Min ? 'PASS' : 'WARN'
  stats['verdict_d6'] = verdictD6
  stats['verdict_d8'] = verdictD8

  const zeroContrib = Object.entries(d6Per).filter(([, value]) => value === 0).map(([file]) => file)
  stats['d6_zero_contrib_files'] = zeroContrib
  const today = localDate()

  if (funcFiles.length === 0) {
    issues.push(`无 FUNC 域文件可汇总（${args.trDir}）——触发条件不满足，本步自跳`)
  }
  if (verdictD6 === 'FAIL') {
    issues.push(`项目级 D6 = FAIL（ΣD6=${sumD6} < ${args.d6Min}）：全部三类文件阶段状态强制 blocked；`
      + `0 贡献域文件: ${zeroContrib.join(', ') || '-'}；`
      + '请按四层覆盖模型 G8 隐含需求补齐离线缓存 TR，或经 review 确认本项目确无离线缓存场景')
  }
  if (verdictD8 === 'WARN') {
    const zeroD8 = Object.entries(d8Per).filter(([, value]) => value === 0).map(([file]) => file)
    stats['d8_warning'] = `项目级 D8 = WARN（ΣD8=${sumD8} < ${args.d8Min}）：阶段状态最高 completed_with_warnings，`
      + '不产生 blocked；缺口 = 首次上电 / SIM 换卡 / OTA / 重启 / 复位 关键节点覆盖不足，'
      + `0 贡献域文件: ${zeroD8.join(', ') || '-'}`
  }

  const [d6Anchors, d8Anchors] = parseAnchors(args.writebackAnchors)
  if (writeBack && funcFiles.length > 0) {
    const d6Concl = conclusion(args.writebackText, verdictD6, sumD6, sumD8, today)
    const d8Concl = conclusion(args.writebackText, verdictD8, sumD6, sumD8, today)
    let filled = 0
    const touched: string[] = []
    for (const file of funcFiles.concat(ifFiles)) {
      if (!isFileAt(cwd, file)) continue
      const count = writebackFile(cwd, file, d6Anchors, d8Anchors, d6Concl, d8Concl)
      if (count > 0) {
        filled += count
        touched.push(toPosix(file))
      }
    }
    stats['writeback_cells'] = filled
    stats['writeback_files'] = touched
    stats['writeback_date'] = today
  }

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    warnings: [],
    write_back: writeBack,
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
