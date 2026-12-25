/**
 * Verify the report artifact family and emit the structured completion summary.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/report-check
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  globMatches,
  isFile,
  isRecord,
  modNnn,
  pyJoin,
  pyList,
  pyStr,
  pyTruthy,
  readJsonFile,
  splitLines,
} from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const FILL_MARK = /<!--\s*AI_FILL|TBD|\{\{/
const ROW_RE = /^\s*\|(.+)\|\s*$/
const SEP_RE = /^\s*\|[\s:|-]+\|\s*$/
const REQUIRED_FIELDS = ['module_id', 'module_name', 'effective_test_scope', 'status', 'coverage_gate']

/** JSON payload printed by the report check. */
interface ReportResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the report artifact check. */
export const description = 'Check that every done module has its report, traceability file, '
  + 'result JSON, and coverage family, that the summary spec tables are filled, and that no queue rows dangle.'

/** Operation parameters mirroring the original `report_check.py` CLI flags. */
export const parameters = {
  queue: {
    type: 'string',
    required: true,
    description: 'Path to task_sw_ut.json.',
  },
  reportsDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-ut-mod-*.md files.',
  },
  coverageDir: {
    type: 'string',
    required: true,
    description: 'Directory holding coverage reports and mod-*-result.json.',
  },
  traceDir: {
    type: 'string',
    required: true,
    description: 'Directory holding mod-{nnn}_trace.yml files.',
  },
  testsDir: {
    type: 'string',
    required: true,
    description: 'Directory holding test_*.c files.',
  },
  specGlob: {
    type: 'string',
    required: true,
    description: 'Glob for ts-ut-*.md summary specifications.',
  },
  skipCoverage: {
    type: 'boolean',
    description: 'Declare --skip-coverage so coverage checks are downgraded.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Count filled data rows in tables; negative/zero signals unfilled tables. */
function filledRows(path: string, minTables: number): number {
  let lines: string[]
  try {
    lines = splitLines(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Unreadable reports report as missing.
    return -1
  }
  let rows = 0
  for (let index = 0; index < lines.length; index++) {
    if (!ROW_RE.test(lines[index] ?? '') || index + 1 >= lines.length || !SEP_RE.test(lines[index + 1] ?? '')) {
      continue
    }
    let rowIndex = index + 2
    while (rowIndex < lines.length && ROW_RE.test(lines[rowIndex] ?? '')) {
      if (!FILL_MARK.test(lines[rowIndex] ?? '')) rows++
      rowIndex++
    }
  }
  if (rows >= minTables) return rows
  return rows > 0 ? -rows : -1
}

/** Emit the result payload as pretty JSON. */
function finish(result: ReportResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the report artifact family check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: ReportResult = { ok: true, stats: {}, issues: [] }
  const loaded = readJsonFile(resolve(cwd, args.queue))
  if (!loaded.ok) {
    result.ok = false
    result.issues.push(`队列读取失败: ${loaded.error}`)
    return finish(result, 1)
  }
  const queue = loaded.value
  try {
    if (!isRecord(queue)) throw new Error('queue root is not a JSON object')
    const mods = (Array.isArray(queue.modules) ? queue.modules : []).filter(isRecord)
    const done = mods.filter(mod => mod.status === 'done' || pyTruthy(mod.done))
    const failed = mods.filter(mod => mod.status === 'failed')
    const skipCoverage = args.skipCoverage === true

    let reportCount = 0
    let traceCount = 0
    let infoCount = 0
    let resultCount = 0
    for (const mod of done) {
      const mid = typeof mod.module_id === 'string' ? mod.module_id : pyStr(mod.module_id)
      const nnn = modNnn(mid)
      const reportPath = pyJoin(args.reportsDir, `sw-ut-mod-${nnn}.md`)
      if (isFile(resolve(cwd, reportPath))) {
        reportCount++
      } else {
        result.issues.push(`${mid}: 模块报告缺失（${reportPath}）`)
      }
      if (isFile(resolve(cwd, pyJoin(args.traceDir, `mod-${nnn}_trace.yml`)))) {
        traceCount++
      } else {
        result.issues.push(`${mid}: traceability 缺失（mod-${nnn}_trace.yml）`)
      }
      const resultPath = pyJoin(args.coverageDir, `mod-${nnn}-result.json`)
      if (!isFile(resolve(cwd, resultPath))) {
        result.issues.push(`${mid}: 结构化结果缺失（mod-${nnn}-result.json，报告数据源）`)
      } else {
        let rawResult: unknown = undefined
        let parseFailed = false
        try {
          rawResult = JSON.parse(readFileSync(resolve(cwd, resultPath), 'utf8'))
        } catch (error) {
          result.issues.push(`${mid}: mod-${nnn}-result.json 不可解析（${errorMessage(error)}）`)
          parseFailed = true
        }
        if (!parseFailed) {
          if (!isRecord(rawResult)) throw new Error(`result json root is not a JSON object: ${resultPath}`)
          const lack = REQUIRED_FIELDS.filter((field) => {
            const value = Object.hasOwn(rawResult, field) ? rawResult[field] : ''
            return pyStr(value).trim().length === 0
          })
          if (lack.length > 0) result.issues.push(`${mid}: result json 缺必需字段 ${pyList(lack)}`)
          else resultCount++
        }
      }
      if (skipCoverage) continue
      if (globMatches(pyJoin(args.coverageDir, '*.module.info'), false, cwd).length > 0) infoCount++
    }
    if (skipCoverage) {
      result.issues.push('声明：本会话 --skip-coverage，覆盖率门控未执行（报告须记录跳过原因，审查视为人工确认项）')
    } else if (infoCount === 0 && done.length > 0) {
      result.issues.push('coverage 报告族为空且未声明 --skip-coverage')
    }

    const specs = globMatches(args.specGlob, false, cwd)
    const tsUt = specs.length > 0 ? specs[specs.length - 1] ?? null : null
    if (tsUt === null) {
      result.issues.push(`汇总规格缺失（${args.specGlob} 无命中）`)
    } else {
      const filled = filledRows(resolve(cwd, tsUt), 1)
      if (filled <= 0) result.issues.push(`汇总规格 ${tsUt} §4/§5/§7 疑似未填充（数据行=${filled}）`)
    }

    const dangling = mods
      .filter(mod => mod.status !== 'done' && mod.status !== 'failed' && !pyTruthy(mod.done))
      .map(mod => typeof mod.module_id === 'string' ? mod.module_id : pyStr(mod.module_id))
    if (dangling.length > 0) result.issues.push(`队列状态悬空模块: ${pyList(dangling.slice(0, 5))}`)
    const testCount = globMatches(pyJoin(args.testsDir, 'test_*.c'), false, cwd).length

    result.stats = {
      modules_total: mods.length,
      done_total: done.length,
      failed_total: failed.length,
      mod_reports: reportCount,
      trace_files: traceCount,
      result_jsons: resultCount,
      coverage_infos: infoCount,
      test_files: testCount,
      ts_ut: tsUt,
      skip_coverage: skipCoverage,
    }
    if (result.issues.length > 0) result.ok = false
    return finish(result, result.ok ? 0 : 1)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
