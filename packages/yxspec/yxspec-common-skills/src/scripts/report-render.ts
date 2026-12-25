/**
 * defect-report-gen step entry: render per-DEF reports and the batch summary,
 * archive auto-test logs, and verify the resulting batch directory.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/report-render
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import * as generateDefectReports from './generate-defect-reports.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce a value to a record, returning an empty record for non-objects. */
function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/** Coerce a value to an array. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style stringification of a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return JSON.stringify(value)
}

/** Python-style `str(value or fallback)`. */
function pyStrOr(value: unknown, fallback = ''): string {
  return pyTruthy(value) ? pyStr(value) : fallback
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/* jscpd:ignore-end */

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Format a local date with the strftime tokens used by this module. */
function formatDate(date: Date, pattern: string): string {
  return pattern.replace(/%([YmdHMS])/g, (match: string, token: string) => {
    if (token === 'Y') return String(date.getFullYear()).padStart(4, '0')
    if (token === 'm') return String(date.getMonth() + 1).padStart(2, '0')
    if (token === 'd') return String(date.getDate()).padStart(2, '0')
    if (token === 'H') return String(date.getHours()).padStart(2, '0')
    if (token === 'M') return String(date.getMinutes()).padStart(2, '0')
    if (token === 'S') return String(date.getSeconds()).padStart(2, '0')
    return match
  })
}

/** Build a filesystem-safe slug. */
function safeSlug(value: unknown, defaultValue = 'unknown', maxLen = 32): string {
  let text = pyStrOr(value, defaultValue).trim() || defaultValue
  text = text.replace(/[^\p{L}\p{N}_-]+/gu, '_')
  text = text.replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  return (text.slice(0, maxLen) || defaultValue).toLowerCase()
}

/** Normalize a run id into the batch-directory timestamp suffix. */
function runTimestamp(value: unknown): string {
  const raw = pyStrOr(value, '').trim()
  if (!raw) return formatDate(new Date(), '%Y%m%d_%H%M%S')
  const cleaned = raw.replaceAll('-', '').replaceAll(':', '').replace(/[^0-9A-Za-z_]+/g, '')
  return cleaned || formatDate(new Date(), '%Y%m%d_%H%M%S')
}

/** List immediate subdirectories matching a prefix and containing report.md. */
function reportPaths(batchDirDisplay: string, cwd: string, prefix: string): string[] {
  const dirAbs = resolve(cwd, batchDirDisplay)
  let entries
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no reports.
    return []
  }
  const paths: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const display = join(batchDirDisplay, entry.name, 'report.md')
    if (isFile(resolve(cwd, display))) paths.push(display)
  }
  paths.sort()
  return paths
}

/** List immediate summary files matching defect-summary-*.md. */
function summaryPaths(batchDirDisplay: string, cwd: string): string[] {
  const dirAbs = resolve(cwd, batchDirDisplay)
  let entries
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no summaries.
    return []
  }
  return entries
    .filter(entry => entry.name.startsWith('defect-summary-') && entry.name.endsWith('.md'))
    .map(entry => join(batchDirDisplay, entry.name))
    .sort()
}

/** Model-facing description of the defect report render wrapper. */
export const description = 'Render per-DEF reports and the batch summary from def-ctx.json, archive '
  + 'auto-test logs, and verify the batch output directory.'

/** Operation parameters mirroring the original `report-render.py` CLI flags. */
export const parameters = {
  ctx: {
    type: 'string',
    required: true,
    description: 'def-ctx.json path (defect-context step output).',
  },
  defectReportsRoot: {
    type: 'string',
    required: true,
    description: 'Defect report batch root (derives <imei>_<ts>/).',
  },
  outRoot: {
    type: 'string',
    description: 'Explicit final batch directory; omitted derives from imei/run_id.',
  },
  logsRoot: {
    type: 'string',
    required: true,
    description: 'auto_test logs root (archive source).',
  },
  noArchive: {
    type: 'boolean',
    description: 'Do not archive logs/; reports reference source evidence paths.',
  },
  noStrict: {
    type: 'boolean',
    description: 'Disable strict per-DEF field validation (enabled by default).',
  },
  json: {
    type: 'boolean',
    description: 'Print a JSON count payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the defect report render wrapper.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and the JSON payload on success.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const output: string[] = []
  const finish = (exitCode: number, data?: unknown): ScriptResult =>
    (data === undefined
      ? { exitCode, output: output.join('\n') }
      : { exitCode, output: output.join('\n'), data })
  try {
    const ctxPathAbs = resolve(cwd, args.ctx)
    if (!isFile(ctxPathAbs)) {
      output.push(`[ERR] def-ctx.json 不存在：${args.ctx}（先完成 defect-context 步）`)
      return finish(1)
    }
    const parsed: unknown = JSON.parse(readFileSync(ctxPathAbs, 'utf8'))
    if (!isRecord(parsed)) throw new TypeError('def-ctx root is not a JSON object')
    const contextData = parsed
    const run = asRecord(contextData.run)
    const defects = asArray(contextData.defects)
    const failures = asArray(contextData.failures)

    const outRootValue = typeof args.outRoot === 'string' && args.outRoot.length > 0 ? args.outRoot : null
    const outRootGiven = outRootValue !== null
    const batchDir = outRootValue !== null
      ? outRootValue
      : join(
        args.defectReportsRoot,
        `${safeSlug(pyTruthy(run.imei) ? run.imei : 'unknown_imei')}_${runTimestamp(run.run_id)}`,
      )

    let logsDirDisplay: string | null = null
    if (args.noArchive !== true) {
      const recorded = pyStrOr(contextData.logs_dir, '').trim()
      const candidates: string[] = []
      if (recorded) candidates.push(recorded)
      candidates.push(join(args.logsRoot, runTimestamp(run.run_id)))
      let chosen = candidates[0] ?? ''
      for (const candidate of candidates) {
        if (isDir(resolve(cwd, candidate))) {
          chosen = candidate
          break
        }
      }
      if (!isDir(resolve(cwd, chosen))) {
        output.push(`[ERR] 归档源日志目录不存在：${chosen}（缺失即停步——不得生成指向不存在归档的报告；确需不归档请显式 --no-archive）`)
        return finish(1)
      }
      logsDirDisplay = chosen
    }

    const cmdDisplay: string[] = ['generate-defect-reports', '--ctx', args.ctx, '--overwrite']
    if (args.noArchive === true) {
      cmdDisplay.push('--no-archive')
    } else {
      cmdDisplay.push('--logs-dir', logsDirDisplay ?? '')
    }
    if (outRootGiven) cmdDisplay.push('--out-root', batchDir)
    else cmdDisplay.push('--report-root', args.defectReportsRoot)
    if (args.noStrict !== true) cmdDisplay.push('--strict')
    output.push(`+ ${cmdDisplay.join(' ')}`)

    const generateArgs: generateDefectReports.Args = {
      ctx: args.ctx,
      overwrite: true,
      noArchive: args.noArchive === true,
      strict: args.noStrict !== true,
      ...(args.noArchive === true ? {} : { logsDir: logsDirDisplay ?? '' }),
      ...(outRootGiven ? { outRoot: batchDir } : { reportRoot: args.defectReportsRoot }),
    }
    const generated = await generateDefectReports.run(generateArgs, { cwd })
    if (generated.output.length > 0) output.push(generated.output)
    if (generated.exitCode !== 0) {
      output.push(`[ERR] generate_defect_reports.py rc=${generated.exitCode}（DEF 数下限契约或模板占位残留校验失败；停步回 defect-context 步重跑，禁止手改产物凑数）`)
      return finish(generated.exitCode)
    }

    const batchCtxDisplay = join(batchDir, 'def-ctx.json')
    if (!isFile(resolve(cwd, batchCtxDisplay))) {
      output.push(`[ERR] 批次 def-ctx.json 未落盘：${batchCtxDisplay}`)
      return finish(1)
    }
    const reports = [
      ...reportPaths(batchDir, cwd, 'def-'),
      ...reportPaths(batchDir, cwd, 'DEF-'),
    ]
    if (reports.length === 0) {
      output.push(`[ERR] 批次下无 def-*/report.md：${batchDir}`)
      return finish(1)
    }
    const summaries = summaryPaths(batchDir, cwd)
    const archived = isDir(resolve(cwd, join(batchDir, 'logs')))

    const payload: JsonRecord = {
      ok: true,
      step: 'defect-report-gen',
      rc: 0,
      batch_dir: batchDir,
      run_id: run.run_id ?? null,
      imei: run.imei ?? null,
      defects: defects.length,
      failures: failures.length,
      reports: reports.length,
      summary: summaries.length > 0 ? (summaries.at(-1) ?? '') : '',
      archive_logs: archived,
    }
    if (args.json === true) {
      output.push(JSON.stringify(payload, null, 2))
    } else {
      output.push(`batch_dir=${batchDir} reports=${reports.length} archive_logs=${pyStr(archived)}`)
    }
    return finish(0, payload)
  } catch (error) {
    output.push(errorMessage(error))
    return finish(1)
  }
}
