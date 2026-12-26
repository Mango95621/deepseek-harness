/**
 * Converted gate-load strategy runner: evaluates Gates 0-3 and registers the
 * defect batch inventory for defect-feedback generation.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-defect-feedback/gate
 */

import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  globPaths,
  globUnder,
  isDir,
  isFile,
  isRecord,
  mtimeSeconds,
  posixPath,
  pyJsonDumps,
  readText,
} from './helpers.ts'

/** Model-facing description of the gate-load check. */
export const description = 'Evaluate defect-feedback Gates 0-3, register defect batches, write '
  + 'gate-status.json, and return the pretty JSON result (0 pass, 2 warnings, 1 blocked).'

/** Operation parameters mirroring the original `gate.py` flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'yxspec.json path (Gate 0 spec_id source).',
  },
  defectReports: {
    type: 'string',
    required: true,
    description: 'Defect batch root directory (Gate 1).',
  },
  tcGlob: {
    type: 'string',
    required: true,
    description: 'SQT-TC glob (Gate 3 hard criterion).',
  },
  tpGlob: {
    type: 'string',
    required: true,
    description: 'SQT-TP glob (Gate 3 soft criterion).',
  },
  sysReqGlob: {
    type: 'string',
    required: true,
    description: 'SYS-REQ glob (recorded criterion).',
  },
  batchGlob: {
    type: 'string',
    required: true,
    description: 'Batch directory glob (recorded criterion).',
  },
  reportGlobs: {
    type: 'string',
    required: true,
    description: 'Def report globs (comma separated, Gate 2).',
  },
  batchNameRe: {
    type: 'string',
    required: true,
    description: 'Batch directory name regular expression (<imei>_<ts>).',
  },
  batch: {
    type: 'string',
    description: 'Explicit batch name (defaults to newest batch).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Gate result JSON output path (gate-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One registered defect batch entry. */
interface BatchEntry {
  batch: string
  path: string
  has_ctx: boolean
  reports: number
  mtime: number
}

/** Split comma-separated patterns, trimming whitespace. */
function splitPatterns(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Expand several glob patterns beneath one base and deduplicate sorted hits. */
function globFirst(patterns: readonly string[], baseRaw: string, cwd: string): string[] {
  const hits = new Set<string>()
  for (const raw of patterns) {
    const pattern = raw.trim()
    if (!pattern) continue
    const matches = baseRaw === '.' ? globPaths(pattern, cwd) : globUnder(baseRaw, pattern, cwd)
    for (const match of matches) hits.add(match)
  }
  return [...hits].sort()
}

/**
 * Evaluate Gates 0-3 and build the gate result.
 * @param args - validated operation parameters.
 * @param cwd - workspace root used for all relative paths.
 * @returns gate payload with rc 0, 1, or 2.
 */
export function runGate(args: Args, cwd: string): Record<string, unknown> {
  const issues: string[] = []
  const warnings: string[] = []
  const stats: Record<string, unknown> = {}

  let specId: string | null = null
  const configPath = resolve(cwd, args.specConfig)
  if (isFile(configPath)) {
    try {
      const raw: unknown = JSON.parse(readText(configPath, true))
      const data = isRecord(raw) ? raw : {}
      const sid = String(data['spec_id'] ?? '').trim()
      if (sid) specId = sid
    } catch (_error) {
      // Unreadable or invalid config leaves spec_id unavailable.
      specId = null
    }
  }
  stats['spec_config'] = posixPath(args.specConfig)
  stats['spec_id'] = specId
  if (!specId) {
    issues.push(
      'Gate 0: yxspec.json spec_id 不可得（配置缺失或字段空）——'
      + '请先执行 /yxspec:init 初始化项目配置（禁止硬编码字面量/文件名 glob 反推）',
    )
  }

  const batches: BatchEntry[] = []
  const rootRaw = args.defectReports
  stats['defect_reports'] = posixPath(rootRaw)
  if (!isDir(resolve(cwd, rootRaw))) {
    issues.push(
      'Gate 1: 未发现 auto_test 缺陷批次目录（' + posixPath(rootRaw)
      + '），请先执行 /yxspec:sqt-auto-test',
    )
  } else {
    const nameRe = new RegExp(`^(?:${args.batchNameRe})`)
    const reportGlobs = splitPatterns(args.reportGlobs)
    const names = readdirSync(resolve(cwd, rootRaw)).sort()
    for (const name of names) {
      const childRaw = join(rootRaw, name)
      let isDirectory = false
      try {
        isDirectory = statSync(resolve(cwd, childRaw)).isDirectory()
      } catch (_error) {
        // Vanishing or unreadable entries are skipped.
        isDirectory = false
      }
      if (!isDirectory || !nameRe.test(name)) continue
      const entry: BatchEntry = {
        batch: name,
        path: posixPath(childRaw),
        has_ctx: isFile(resolve(cwd, childRaw, 'def-ctx.json')),
        reports: globFirst(reportGlobs, childRaw, cwd).length,
        mtime: mtimeSeconds(resolve(cwd, childRaw)),
      }
      batches.push(entry)
    }
    batches.sort((left, right) => {
      if (left.mtime !== right.mtime) return right.mtime - left.mtime
      return left.batch < right.batch ? -1 : left.batch > right.batch ? 1 : 0
    })
    stats['batch_count'] = batches.length
    stats['batches'] = batches.slice(0, 50)
    if (batches.length === 0) {
      issues.push('Gate 1: defect-reports 下无 <imei>_<ts> 批次子目录，请先执行 /yxspec:sqt-auto-test')
    } else if (batches[0]?.reports === 0 && batches[0]?.has_ctx) {
      warnings.push(
        `Gate 1: 最新批次 ${batches[0].batch} 有 def-ctx.json 但无 def-*/report.md`
        + '（Gate 2 将在该批次上判阻塞）',
      )
    }
  }

  if (batches.length > 0) {
    const target = args.batch || (batches[0]?.batch ?? '')
    const selected = batches.find(batch => batch.batch === target)
    stats['selected_batch'] = target || null
    if (selected === undefined) {
      issues.push(`Gate 2: 指定批次不存在: ${target}（可用批次见 batches 清单）`)
    } else if (selected.reports === 0) {
      issues.push(
        `Gate 2: 批次 ${target} 下不存在 def-*/report.md（兼容历史 DEF-*），`
        + 'auto_test 批次未生成缺陷报告',
      )
    } else {
      stats['selected_report_count'] = selected.reports
    }
  }

  const tcHits = globFirst([args.tcGlob], '.', cwd)
  stats['sqt_tc'] = tcHits
  if (tcHits.length === 0) {
    issues.push(
      `Gate 3: SQT-TC 用例缺失（${args.tcGlob} 无命中）——追溯矩阵无锚点，`
      + '请先完成 sqt-case-design',
    )
  }
  const tpHits = globFirst([args.tpGlob], '.', cwd)
  stats['sqt_tp'] = tpHits
  if (tpHits.length === 0) {
    warnings.push(
      'Gate 3: SQT-TP 缺失——test_env 类责任判定降级 review_required'
      + '（生成侧自动降级，不阻塞）',
    )
  }
  const sysHits = globFirst([args.sysReqGlob], '.', cwd)
  stats['sys_req'] = sysHits
  if (sysHits.length === 0) {
    warnings.push(
      'Gate 3: SYS-REQ 缺失（历史兼容检查；trace_status=complete 将降级 partial——TRC-01 口径，不阻塞）',
    )
  }

  const rc = issues.length > 0 ? 1 : warnings.length > 0 ? 2 : 0
  return {
    ok: rc !== 1,
    rc,
    stats,
    issues,
    warnings,
    checked_at: formatDateTime(),
  }
}

/**
 * Run the gate-load check and write gate-status.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const result = runGate(args, ctx.cwd)
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(result, null, 2)
    writeFileSync(outPath, text, 'utf8')
    const rc = typeof result['rc'] === 'number' ? result['rc'] : 1
    return { exitCode: rc, output: text, data: result }
  } catch (error) {
    return { exitCode: 1, output: pyJsonDumps({ ok: false, error: errorMessage(error) }) }
  }
}
