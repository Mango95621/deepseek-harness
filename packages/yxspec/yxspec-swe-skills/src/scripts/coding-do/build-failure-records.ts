/**
 * Convert build_result.json errors into failure_records consumed by fix_loop,
 * with a console-log fallback when the structured errors array is empty.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/build-failure-records
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pyStr } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const CAPACITY_RE = /region\s+[`']?\w+[`']?\s+overflowed|(?:FLASH|RAM)\s+overflow|is not within region/
const FIXABLE_RE = new RegExp([
  'undefined reference to',
  'multiple definition of',
  'implicit declaration of function',
  'No such file or directory',
  '^.*?:\\d+:(?:\\d+:)?\\s*(?:fatal\\s+)?error:',
].join('|'))
const TRUNC_RE = /\s*\.\.\.（共 \d+ 字符，已截断）\s*$/

/** Model-facing description of the failure-record builder. */
export const description = 'Convert build_result.json errors into failure_records JSON '
  + '(falling back to the build log when errors is empty); exits 1 on missing or invalid input.'

/** Operation parameters mirroring the original `build_failure_records.py` CLI flags. */
export const parameters = {
  buildResult: {
    type: 'string',
    required: true,
    description: 'Path to build_result.json produced by build_check.py --json.',
  },
  buildLog: {
    type: 'string',
    description: 'Optional build_check.py console log path used when errors[] is empty.',
  },
  output: {
    type: 'string',
    required: true,
    description: 'Output failure_records JSON path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One output failure record. */
export interface FailureRecord {
  failure_type: string
  error_signature: string
  candidate_modules: string[]
  evidence_files: string[]
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert a JSON value to an integer column, defaulting to 0 on non-numeric values. */
function intOf(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isInteger(parsed) ? parsed : 0
  }
  return 0
}

/** Build an error_signature matching historical failures_round1.json output.
 * @param err - parameter.
 * @returns string.
 */
export function buildSignature(err: Record<string, unknown>): string {
  const file = pyStr(err.file ?? '')
  const line = pyStr(err.line ?? '')
  const message = pyStr(err.message ?? '')
  const safeCol = Math.max(0, intOf(err.col))
  if (safeCol > 0) return `${file}:${line}:${safeCol}: error: ${message}`
  return `${file}:${line}: error: ${message}`
}

/** Extract fixable and capacity lines from a build log, deduplicated by content.
 * @param logPath - parameter.
 * @returns { fixable: string[]; capacity: string[] }.
 */
export function extractFromLog(logPath: string): { fixable: string[]; capacity: string[] } {
  const fixable: string[] = []
  const capacity: string[] = []
  const seen = new Set<string>()
  const text = readFileSync(logPath, 'utf8')
  for (const raw of text.split(/\r\n|[\n\r]/)) {
    const line = raw.trim().replace(TRUNC_RE, '')
    if (!line || seen.has(line)) continue
    if (CAPACITY_RE.test(line)) {
      seen.add(line)
      capacity.push(line)
    } else if (FIXABLE_RE.test(line)) {
      seen.add(line)
      fixable.push(line)
    }
  }
  return { fixable, capacity }
}

/**
 * Build failure records from build_result JSON, optionally falling back to a build log.
 * @param buildResult - path to build_result.json.
 * @param buildLog - optional console log path.
 * @param output - output JSON path.
 * @returns exit code and printed lines.
 */
async function execute(
  buildResult: string,
  buildLog: string | undefined,
  output: string,
  cwd: string,
): Promise<ScriptResult> {
  await Promise.resolve()
  const logLines: string[] = []
  const src = resolve(cwd, buildResult)
  const shownSrc = normalize(buildResult)
  if (!existsSync(src)) {
    return { exitCode: 1, output: `[build_failure_records] 输入缺失：${shownSrc}` }
  }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(src, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: `[build_failure_records] 解析 ${shownSrc} 失败：${message}` }
  }

  const errors = isRecord(data) && Array.isArray(data.errors) ? data.errors : []
  let records: FailureRecord[] = errors
    .filter(isRecord)
    .map(err => ({
      failure_type: 'compile_error',
      error_signature: buildSignature(err),
      candidate_modules: [],
      evidence_files: [buildResult],
    }))

  let fallbackNote = ''
  if (records.length === 0 && buildLog) {
    const log = resolve(cwd, buildLog)
    if (existsSync(log)) {
      const { fixable, capacity } = extractFromLog(log)
      records = fixable.map(sig => ({
        failure_type: 'compile_error',
        error_signature: sig,
        candidate_modules: [],
        evidence_files: [buildLog],
      }))
      fallbackNote = `；日志回退：可修复 ${fixable.length} 条`
        + ` / 容量类 ${capacity.length} 条已排除（不进修复循环，见体积归因产物）`
      if (capacity.length > 0 && fixable.length === 0) {
        logLines.push(`[build_failure_records] 仅容量类失败（${capacity.length} 条）——`
          + '无可修复项，修复循环应直接跳出并记录容量事实')
      }
    }
  }

  const out = resolve(cwd, output)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(records, null, 2), 'utf8')
  logLines.push(`[build_failure_records] ${records.length} 条 failure_record → ${normalize(output)}${fallbackNote}`)
  return { exitCode: 0, output: logLines.join('\n'), data: records }
}

/**
 * Run the failure-record builder through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and records on success.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const buildLog = args.buildLog ? args.buildLog : undefined
  return execute(args.buildResult, buildLog, args.output, ctx.cwd)
}
