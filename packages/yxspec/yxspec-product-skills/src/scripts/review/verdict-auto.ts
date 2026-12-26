/**
 * Auto strategy for verdict derivation (`approved` / `conditional` / `rejected`)
 * from item-review counts and open blocking feedback candidates.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/review/verdict-auto
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python `int()` coercion for JSON scalar values. */
function toInt(value: unknown): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value.trim(), 10)
    if (!Number.isNaN(parsed)) return parsed
  }
  throw new TypeError(`int() argument must be a string or a number, not '${typeof value}'`)
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Derive the final verdict from review counts.
 * @param counts - count record with `major` / `minor` entries.
 * @param rules - verdict rules (accepted for parity; the matrix is intentionally not reinterpreted).
 * @returns `rejected`, `conditional`, or `approved`.
 */
export function derive(counts: JsonRecord, rules: JsonRecord): string {
  const major = toInt(Object.hasOwn(counts, 'major') ? counts.major : 0)
  const minor = toInt(Object.hasOwn(counts, 'minor') ? counts.minor : 0)
  if (major > 0) return 'rejected'
  if (minor > 0) return 'conditional'
  void rules
  return 'approved'
}

/** Compact JSON with Python's default separators. */
function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return 'null'
}

/**
 * Run verdict derivation from the counts and matrix JSON files.
 * @param countsFile - counts JSON path (relative to cwd).
 * @param matrixPath - stage matrix JSON path (relative to cwd).
 * @param cwd - workspace root.
 * @returns exit code and pretty JSON output.
 */
export async function runVerdictAuto(
  countsFile: string,
  matrixPath: string,
  cwd: string,
): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const payloadRaw: unknown = JSON.parse(readFileSync(resolve(cwd, countsFile), 'utf8'))
    const payload = isRecord(payloadRaw) ? payloadRaw : {}
    const countsRaw = payload.counts
    const counts = isRecord(countsRaw) ? countsRaw : {}
    const matrixRaw: unknown = JSON.parse(readFileSync(resolve(cwd, matrixPath), 'utf8'))
    const matrix = isRecord(matrixRaw) ? matrixRaw : {}
    const rulesRaw = matrix.verdict_rules
    const rules = isRecord(rulesRaw) ? rulesRaw : {}

    let verdict = derive(counts, rules)

    const ufRaw = payload.uf_candidates
    const ufCandidates = Array.isArray(ufRaw) ? ufRaw : []
    const ufOpen = ufCandidates.filter((candidate) => {
      if (!isRecord(candidate)) return false
      const severityRaw = candidate.severity
      const severity = pyTruthy(severityRaw) ? String(severityRaw).toLowerCase() : ''
      const closed = Object.hasOwn(candidate, 'closed') ? candidate.closed : false
      return (severity === 'blocking' || severity === 'major') && !pyTruthy(closed)
    })
    if (ufOpen.length > 0 && verdict === 'approved') verdict = 'conditional'

    const rulesOut: JsonRecord = {}
    for (const [key, value] of Object.entries(rules)) {
      rulesOut[key] = isRecord(value) && Object.hasOwn(value, 'condition') ? value.condition : null
    }
    const result: JsonRecord = {
      ok: true,
      verdict,
      counts,
      uf_open_blocking: ufOpen.length,
      rules: rulesOut,
    }
    const exitCode = verdict === 'approved' ? 0 : verdict === 'conditional' ? 3 : 4
    return {
      exitCode,
      output: JSON.stringify(result, null, 2),
      data: result,
    }
  } catch (error) {
    const failure = { error: errorMessage(error) }
    return { exitCode: 1, output: pyJsonCompact(failure), data: failure }
  }
}

/** Model-facing description of the verdict derivation operation. */
export const description = 'auto 策略（provides: verdict）—— verdict 自动推导（approved/conditional/rejected），'
  + 'UF 未关闭的 blocking/major 偏离否决放行。'

/** Operation parameters mirroring the original `verdict-auto.py` CLI flags. */
export const parameters = {
  countsFile: {
    type: 'string',
    required: true,
    description: '逐项判定计数 JSON（counts.major/minor/na/pass + uf_candidates[]）。',
  },
  matrix: {
    type: 'string',
    required: true,
    description: 'stage 映射表路径（verdict_rules 单源）。',
  },
  json: {
    type: 'boolean',
    description: '输出 JSON（当前恒输出 JSON，保留 CLI 契约）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run verdict derivation through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runVerdictAuto(args.countsFile, args.matrix, ctx.cwd)
}
