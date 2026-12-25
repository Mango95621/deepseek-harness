/**
 * Drive the completion gate: verify the corpus against the enumerated tree,
 * write the uiue state card, and read it back.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/readiness-state-card
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import { run as runComplete } from './mg-uiue-complete.ts'
import { run as runVerifyUi } from './mg-verify-ui.ts'

const EXIT_OK = 0
const EXIT_INPUT = 2
const EXIT_INCOMPLETE = 3

/** Current local timestamp in `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** A JSON object from an arbitrary value. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense (non-empty string/array/object/number). */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style repr for scalar values used in failure messages. */
function pyRepr(value: unknown): string {
  if (value === undefined || value === null) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') {
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
  }
  return String(value)
}

/** Model-facing description of the completion gate operation. */
export const description = 'Run the UIUE verification report and the completion gate, write the '
  + 'uiue state card, and read it back to decide whether the round is complete.'

/** Operation parameters mirroring the original `readiness-state-card.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'Path to the parsed_ui_ue product root.',
  },
  stateOut: {
    type: 'string',
    required: true,
    description: 'Path where the .uiue_state.json state card is written.',
  },
  tree: {
    type: 'string',
    required: true,
    description: 'Path to prefix_tree.json, the verification baseline.',
  },
  export: {
    type: 'string',
    required: true,
    description: 'Path to the export root whose elements.json invisible entries are read.',
  },
  verifyMd: {
    type: 'string',
    required: true,
    description: 'Path of the Markdown verification report output.',
  },
  verifyJson: {
    type: 'string',
    required: true,
    description: 'Path of the JSON verification report output.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the completion-gate driver.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const root = resolve(ctx.cwd, args.root)
  const tree = resolve(ctx.cwd, args.tree)
  let rootIsDir = false
  try {
    rootIsDir = statSync(root).isDirectory()
  } catch {
    rootIsDir = false
  }
  if (!rootIsDir) {
    lines.push(`[complete] 产物根不存在: ${root}`)
    return { exitCode: EXIT_INPUT, output: lines.join('\n') }
  }
  if (!existsSync(tree) || !statSync(tree).isFile()) {
    lines.push(`[complete] 枚举树缺失: ${tree}（先跑 scan-screens）`)
    return { exitCode: EXIT_INPUT, output: lines.join('\n') }
  }

  const verify = await runVerifyUi({
    tree: args.tree,
    root: args.root,
    export: args.export,
    md: args.verifyMd,
    json: args.verifyJson,
  }, ctx)
  lines.push(verify.output.slice(-1200))

  const completeRun = await runComplete({ root: args.root, stateOut: args.stateOut }, ctx)
  lines.push(completeRun.output.slice(-2000))

  const cardPath = resolve(ctx.cwd, args.stateOut)
  let card: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(cardPath, 'utf8'))
    if (isRecord(parsed)) card = parsed
  } catch {
    card = {}
  }
  const complete = truthy(card.uiue_complete) && truthy(card.checks)
  const checks: Record<string, unknown> = isRecord(card.checks) ? card.checks : {}
  const passed = new Set<unknown>([true, 'pass', 'ok', 'green'])
  const failed = Object.keys(checks).filter((key) => {
    const value = checks[key]
    return !(value === true || (isRecord(value) && passed.has(value.ok)))
  })

  let rc = completeRun.exitCode === 0 && complete ? EXIT_OK : EXIT_INCOMPLETE
  if (completeRun.exitCode !== 0 && completeRun.exitCode !== 1 && Object.keys(card).length === 0) {
    rc = EXIT_INPUT
  }
  const payload = {
    ok: rc === EXIT_OK,
    rc,
    uiue_complete: complete,
    counts: {
      checks: Object.keys(checks).length,
      failed_checks: failed.length,
      verify_rc: verify.exitCode,
      complete_rc: completeRun.exitCode,
      has_checks: Number(truthy(checks)),
    },
    failed_checks: failed,
    state_card: args.stateOut,
    verify_report: args.verifyMd,
    checked_at: now(),
  }
  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    lines.push(`[complete] uiue_complete=${complete ? 'True' : 'False'} / checks=${Object.keys(checks).length} / `
      + `verify rc=${verify.exitCode} / complete rc=${completeRun.exitCode}`)
  }
  if (rc !== EXIT_OK) {
    lines.push(`[complete] 本轮未完成：uiue_complete=${pyRepr(card.uiue_complete)}，未过项 `
      + `${failed.length > 0 ? `[${failed.map(pyRepr).join(', ')}]` : '见状态卡 checks'}`
      + '——补齐后整轮重跑，禁止部分放行、禁止手写状态卡')
  }
  return { exitCode: rc, output: lines.join('\n'), data: payload }
}
