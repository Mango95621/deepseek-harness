/**
 * Close the SQT-TR section-fill quality diagnostic: §7 presence, AI_FILL shell
 * leaks, and semantic-rate agreement with the registered §7.2 value.
 * Converted from `check.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-tr-analysis/section-fill-check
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

/** Format a number like Python `str(float)`. */
function pyFloatText(value: number): string {
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/* jscpd:ignore-end */

/** Route TR files for the requested category. */
function routeFiles(
  cwd: string,
  trDir: string,
  category: string,
  funcGlob: string,
  nfrGlob: string,
  ifGlob: string,
): string[] {
  const patterns: string[] = []
  if (category === 'FUNC' || category === 'ALL') patterns.push(basename(toPosix(funcGlob)))
  if (category === 'NFR' || category === 'ALL') patterns.push(basename(toPosix(nfrGlob)))
  if (category === 'IF' || category === 'ALL') patterns.push(basename(toPosix(ifGlob)))
  const hits = new Set<string>()
  for (const pattern of patterns) {
    for (const path of listGlob(cwd, joinPattern(trDir, pattern))) hits.add(path)
  }
  return [...hits].sort()
}

/** Model-facing description of the section-fill quality check. */
export const description = 'Check SQT-TR §7 quality diagnostics: section presence, AI_FILL shell '
  + 'leaks, and §7.2 semantic completeness-rate consistency.'

/** Operation parameters mirroring the original `check.py` CLI flags. */
export const parameters = {
  metrics: {
    type: 'string',
    required: true,
    description: 'tr-metrics trace JSON (accepted for CLI parity).',
  },
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR artifact directory.',
  },
  category: {
    type: 'string',
    required: true,
    enum: ['FUNC', 'NFR', 'IF', 'ALL'],
    description: 'Category to route.',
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
  semRate: {
    type: 'number',
    required: true,
    description: 'Semantic five-element completeness rate (0-1).',
  },
  tolerance: {
    type: 'number',
    required: true,
    description: 'Consistency tolerance.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Semantic verdict trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the section-fill diagnostic check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const stats: Record<string, unknown> = {}
  const files = routeFiles(cwd, args.trDir, args.category, args.funcGlob, args.nfrGlob, args.ifGlob)
  stats['file_count'] = files.length
  if (files.length === 0) {
    issues.push(`路由类别 ${args.category} 在 ${args.trDir} 无 TR 文件（§7 无处填充）`)
  }

  let sectionsPresent = 0
  let aiFillLeaks = 0
  for (const path of files) {
    const text = readAt(cwd, path)
    const has7 = text.includes('## 7.')
    if (has7) sectionsPresent += 1
    if (!has7) {
      issues.push(`${basename(path)}: §7 质量诊断章节缺失`)
      continue
    }
    const start = text.indexOf('## 7.')
    const next = text.indexOf('\n## 8.', start)
    const section7 = text.slice(start, next > 0 ? next : text.length)
    const leak = [...section7.matchAll(/AI_FILL:\s*(?:X%|PASS\/WARN\/FAIL|N条)/g)].length
    aiFillLeaks += leak
    if (leak > 0) {
      issues.push(`${basename(path)}: §7 门控表残留 ${leak} 处 AI_FILL 空壳`)
    }
  }
  stats['sections_present'] = sectionsPresent
  stats['ai_fill_leaks'] = aiFillLeaks

  if (files.length > 0) {
    const first = readAt(cwd, files[0] ?? '')
    const match = /语义完整率[^\d]{0,40}(\d+(?:\.\d+)?)\s*%/.exec(first)
    if (match) {
      const logged = Number.parseFloat(match[1] ?? '0') / 100.0
      stats['section2_sem_rate'] = logged
      if (Math.abs(logged - args.semRate) > args.tolerance) {
        issues.push(`五要素语义完整率矛盾：§7.2 登记 ${pyFloatText(logged)} vs 语义识别 ${pyFloatText(args.semRate)}`
          + `（容差 ${pyFloatText(args.tolerance)}）；AI 禁改 run.py 计数，修正 §7 后重跑`)
      }
    }
  }

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    warnings: [],
    category: args.category,
    sem_rate: args.semRate,
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
