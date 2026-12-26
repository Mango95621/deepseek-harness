/**
 * Parse an lcov `.info` tracefile and adjudicate the unit-test coverage gate, tracking
 * gap-repair rounds in `{module}.gate_state.json`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/unit-verify/lcov-gate
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, isFile, isRecord, pyRepr, splitLines } from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Parsed lcov `.info` coverage totals and uncovered items. */
export interface LcovData {
  /** Total line count. */
  lf: number
  /** Hit line count. */
  lh: number
  /** Total branch count. */
  bf: number
  /** Hit branch count. */
  bh: number
  /** Line coverage percentage rounded to one decimal. */
  line_pct: number
  /** Branch coverage percentage rounded to one decimal. */
  branch_pct: number
  /** Whether no branch data was recorded. */
  branch_no_data: boolean
  /** Uncovered source line records `[sf, line]`. */
  uncovered_lines: Array<[string, number]>
  /** Uncovered function records `[sf, function]`. */
  uncovered_functions: Array<[string, string]>
  /** Uncovered branch records `[sf, line]`. */
  uncovered_branches: Array<[string, number]>
}

/** Gap-repair round counters stored in the gate state file. */
export interface GateRoundsState {
  /** Compile repair rounds used. */
  compile: number
  /** Case repair rounds used. */
  case: number
  /** Coverage gap repair rounds used. */
  gap: number
  /** Additional numeric keys, if any. */
  [key: string]: number
}

/** JSON payload printed by the coverage gate. */
interface CoveragePayload {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the lcov coverage gate. */
export const description = 'Parse an lcov .info file, adjudicate the unit-test coverage gate for full or '
  + 'changed-api-lite scope, track gap-repair rounds, and emit the coverage verdict JSON.'

/** Operation parameters mirroring the original `lcov_gate.py` CLI flags. */
export const parameters = {
  module: {
    type: 'string',
    required: true,
    description: 'Module name, matching {module}.module.info naming.',
  },
  info: {
    type: 'string',
    required: true,
    description: 'Path to {module}.module.info.',
  },
  lineThreshold: {
    type: 'integer',
    required: true,
    description: 'Full-scope line coverage threshold in percent.',
  },
  branchThreshold: {
    type: 'integer',
    required: true,
    description: 'Full-scope branch coverage threshold in percent.',
  },
  liteLineGate: {
    type: 'integer',
    required: true,
    description: 'changed-api-lite module-level hard gate switch (0 = informational).',
  },
  maxRounds: {
    type: 'integer',
    required: true,
    description: 'Maximum gap repair rounds.',
  },
  coverageDir: {
    type: 'string',
    required: true,
    description: 'Coverage artifact directory for round state and gap hints.',
  },
  scope: {
    type: 'string',
    default: 'full',
    description: 'full | changed-api-lite (mirrors the queue row).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Python `int()` over a decimal string. */
function pyInt(text: string): number {
  const trimmed = text.trim()
  if (!/^[+-]?\d+$/.test(trimmed)) throw new Error(`invalid literal for int() with base 10: ${pyRepr(text)}`)
  return Number.parseInt(trimmed, 10)
}

/** Python `round(value, 1)` for coverage percentages (binary ties-to-even). */
function round1(value: number): number {
  if (!Number.isFinite(value)) return value
  if (value === 0) return 0
  const negative = value < 0
  const abs = Math.abs(value)
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, abs, false)
  const high = view.getUint32(0, false)
  const low = view.getUint32(4, false)
  const expBits = (high >>> 20) & 0x7ff
  let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low)
  let exponent: number
  if (expBits === 0) {
    exponent = -1074
  } else {
    mantissa |= 1n << 52n
    exponent = expBits - 1023 - 52
  }
  const numerator = mantissa * 10n
  let rounded: bigint
  if (exponent >= 0) {
    rounded = numerator << BigInt(exponent)
  } else {
    const denominator = 1n << BigInt(-exponent)
    let quotient = numerator / denominator
    const remainder = numerator % denominator
    const twice = remainder * 2n
    if (twice > denominator || (twice === denominator && (quotient & 1n) === 1n)) quotient += 1n
    rounded = quotient
  }
  const result = Number(rounded) / 10
  return negative ? -result : result
}

/** Format a Python-style one-decimal percentage. */
function formatPct(value: number): string {
  return value.toFixed(1)
}

/**
 * Parse an lcov tracefile into coverage totals and uncovered item records.
 * @param path - lcov .info file path.
 * @returns parsed coverage data; unreadable files yield zeros.
 */
export function parseInfo(path: string): LcovData {
  let lf = 0
  let lh = 0
  let bf = 0
  let bh = 0
  const uncoveredLines: Array<[string, number]> = []
  const uncoveredFunctions: Array<[string, string]> = []
  const uncoveredBranches: Array<[string, number]> = []
  let curSf = ''
  let lines: string[] = []
  try {
    lines = splitLines(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Unreadable tracefiles produce the zero-coverage result.
    lines = []
  }
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('SF:')) {
      curSf = line.slice(3)
    } else if (line.startsWith('FNDA:')) {
      const rest = line.slice(5)
      const comma = rest.indexOf(',')
      if (comma >= 0) {
        const first = rest.slice(0, comma)
        const second = rest.slice(comma + 1)
        if (first.trim() === '0') uncoveredFunctions.push([curSf, second.trim()])
      }
    } else if (line.startsWith('DA:')) {
      const parts = line.slice(3).split(',')
      if (parts.length >= 2 && (parts[1] ?? '').trim() === '0') {
        uncoveredLines.push([curSf, pyInt(parts[0] ?? '')])
      }
    } else if (line.startsWith('BRDA:')) {
      const parts = line.slice(5).split(',')
      if (parts.length >= 4 && ['0', '-'].includes((parts[3] ?? '').trim())) {
        const branchLine = (parts[1] ?? '')
        uncoveredBranches.push([curSf, /^\d+$/.test(branchLine) ? Number.parseInt(branchLine, 10) : 0])
      }
    } else if (line.startsWith('LF:')) {
      lf = pyInt(line.slice(3))
    } else if (line.startsWith('LH:')) {
      lh = pyInt(line.slice(3))
    } else if (line.startsWith('BF:')) {
      bf = pyInt(line.slice(3))
    } else if (line.startsWith('BH:')) {
      bh = pyInt(line.slice(3))
    }
  }
  return {
    lf,
    lh,
    bf,
    bh,
    line_pct: lf !== 0 ? round1(lh * 100.0 / lf) : 0,
    branch_pct: bf !== 0 ? round1(bh * 100.0 / bf) : 0,
    branch_no_data: bf === 0,
    uncovered_lines: uncoveredLines,
    uncovered_functions: uncoveredFunctions,
    uncovered_branches: uncoveredBranches,
  }
}

/**
 * Read gap-repair round counters from the gate state file.
 * @param statePath - gate state JSON path.
 * @returns round counters, defaulting to zero when absent or unreadable.
 */
export function roundsState(statePath: string): GateRoundsState {
  const state: GateRoundsState = { compile: 0, case: 0, gap: 0 }
  if (isFile(statePath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
      if (isRecord(parsed)) {
        for (const key of ['compile', 'case', 'gap'] as const) {
          if (!Object.hasOwn(parsed, key)) continue
          const value = parsed[key]
          if (typeof value === 'number') state[key] = value
        }
      }
    } catch (_error) {
      // Unreadable state resets to fresh round counters.
      void _error
    }
  }
  return state
}

/** Emit a payload as pretty JSON. */
function finish(payload: CoveragePayload, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(payload, null, 2), data: payload }
}

/**
 * Run the coverage gate adjudication.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (0 pass, 1 fail/gap, 2 blocked), JSON output, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const result: CoveragePayload = { ok: true, stats: {}, issues: [] }
    if (!isFile(resolve(cwd, args.info))) {
      result.ok = false
      result.issues.push(`coverage info 缺失: ${args.info}（先执行 lcov capture/extract）`)
      return finish(result, 1)
    }
    const cov = parseInfo(resolve(cwd, args.info))
    const coverageDir = resolve(cwd, args.coverageDir)
    const statePath = join(coverageDir, `${args.module}.gate_state.json`)
    const rounds = roundsState(statePath)
    const scopeArg = args.scope ?? 'full'
    const lite = scopeArg === 'changed-api-lite' && args.liteLineGate === 0
    let passed = true
    if (lite) {
      result.stats.module_gate = 'info-only（changed-api-lite：模块级 line/branch 不阻塞）'
    } else {
      if (cov.line_pct < args.lineThreshold) {
        passed = false
        result.issues.push(
          `line coverage ${formatPct(cov.line_pct)}% < ${args.lineThreshold}%`
          + `（未覆盖行 ${cov.uncovered_lines.length}）`,
        )
      }
      if (cov.branch_no_data) {
        if (cov.lf === 0) {
          passed = false
          result.issues.push('branch no data 且无行数据——coverage 配置或采集失败')
        } else {
          result.stats.branch_na = '纯直线代码 N/A'
        }
      } else if (cov.branch_pct < args.branchThreshold) {
        passed = false
        result.issues.push(
          `branch coverage ${formatPct(cov.branch_pct)}% < ${args.branchThreshold}%`
          + `（未覆盖分支 ${cov.uncovered_branches.length}）`,
        )
      }
    }

    if (!passed) {
      rounds.gap += 1
      mkdirSync(coverageDir, { recursive: true })
      writeFileSync(statePath, JSON.stringify(rounds, null, 2), 'utf8')
      if (rounds.gap > args.maxRounds) {
        result.stats.status = 'blocked'
        result.issues.push(
          `缺口修复轮次耗尽（gap=${rounds.gap}/${args.maxRounds}）——status=failed/blocked，`
          + '报告缺口与不可达分支分析后停步人工裁决',
        )
        result.ok = false
        Object.assign(result.stats, cov)
        result.stats.rounds = rounds
        return finish(result, 2)
      }
      result.stats.status = 'coverage_gap'
      result.stats.gap_hint = {
        uncovered_lines: cov.uncovered_lines.slice(0, 10),
        uncovered_functions: cov.uncovered_functions.slice(0, 10),
        uncovered_branches: cov.uncovered_branches.slice(0, 10),
      }
    } else {
      result.stats.status = 'coverage_pass'
    }

    Object.assign(result.stats, {
      module: args.module,
      line_pct: cov.line_pct,
      branch_pct: cov.branch_pct,
      functions_uncovered: cov.uncovered_functions.length,
      rounds,
      max_rounds: args.maxRounds,
      scope: scopeArg,
    })
    if (passed) delete result.stats.gap_hint
    if (result.issues.length > 0) result.ok = false
    return finish(result, result.ok ? 0 : 1)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
