/**
 * verify strategy: run the V1-V45 audit over the assembled SW-SRS and emit the
 * JSON verdict with failure-routing suggestions.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/verify-swr-audit
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { verify } from './verifier.ts'
import {
  DEFAULT_PRD_ID_PATTERN,
  errorMessage,
  isRecord,
  joinDisplay,
  loadConfig,
  normalizePath,
  parentJoin,
  pyStrValue,
  pyTruthy,
  resolvePrdPath,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const ROUTE_TO_MERGE = new Set([
  'V1', 'V1b', 'V2', 'V3', 'V4', 'V5', 'V13', 'V14', 'V16', 'V17',
  'V23', 'V24', 'V25', 'V30', 'V32', 'V33',
])
const ROUTE_TO_WORKER = new Set([
  'V7', 'V15', 'V18', 'V19', 'V20', 'V21', 'V26', 'V27', 'V29',
  'V34', 'V35', 'V36', 'V38', 'V39', 'V43', 'V44', 'V45',
])

/** Model-facing description of the verify strategy. */
export const description = 'Run the SW-SRS verification suite (V1-V45), write the verify '
  + 'markdown report, and emit stats, issues, and merge/worker-spawn routing as JSON.'

/** Operation parameters mirroring the original `verify-swr-audit.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'Path to swe-swr-config.yaml (io.inputs.config).',
  },
  prdIndex: {
    type: 'string',
    required: true,
    description: 'Path to prd_index.json (io.inputs.prd_index).',
  },
  output: {
    type: 'string',
    required: true,
    description: 'SW-SRS main document path or the directory containing sw-srs-*.md (io.inputs.srs).',
  },
  signalBinding: {
    type: 'string',
    description: 'Signal binding table path (V39 denominator; default project/config/signal-binding.json).',
  },
  uiueMatrix: {
    type: 'string',
    description: 'UIUE link matrix path (V43-V45 denominator; default sibling of config).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function routeFailures(failed: readonly string[]): Record<string, string[]> {
  const route: Record<string, string[]> = {}
  for (const name of failed) {
    const key = name.trim().split(/\s+/)[0] ?? ''
    const target = ROUTE_TO_MERGE.has(key)
      ? 'merge'
      : (ROUTE_TO_WORKER.has(key) ? 'worker_spawn' : null)
    if (target === null) continue
    const list = route[target] ?? []
    route[target] = list
    list.push(key)
  }
  return route
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    return false
  }
}

interface AuditResult {
  ok: boolean
  stats: Record<string, unknown>
  issues: string[]
  route: Record<string, string[]>
}

/**
 * Run the SW-SRS verification strategy.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON verdict, and the verdict payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: AuditResult = { ok: false, stats: {}, issues: [], route: {} }
  const failResult = (): ScriptResult => ({
    exitCode: 1,
    output: JSON.stringify(result, null, 2),
    data: result,
  })
  try {
    let srsDisplay = normalizePath(args.output)
    const outputAbs = resolve(cwd, args.output)
    if (isDirectory(outputAbs)) {
      const candidates = readdirSync(outputAbs)
        .filter(name => /^sw-srs-.*\.md$/.test(name))
        .sort()
      if (candidates.length !== 1) {
        result.issues.push(
          `SW-SRS 目录需恰好 1 份 sw-srs-*.md: ${args.output}`
            + `（实得 ${candidates.length} 份；先跑 merge 步）`,
        )
        return failResult()
      }
      srsDisplay = normalizePath(joinDisplay(args.output, candidates[0] ?? ''))
    }
    if (!existsSync(resolve(cwd, srsDisplay))) {
      result.issues.push(`SW-SRS 不存在: ${srsDisplay}（先跑 merge 步）`)
      return failResult()
    }
    let cfg: JsonRecord
    let prdPath: string
    let prdIndex: JsonRecord
    try {
      cfg = loadConfig(pyStrValue(args.config), cwd)
      prdPath = resolvePrdPath(cfg, cwd)
      const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, pyStrValue(args.prdIndex)), 'utf8'))
      if (!isRecord(parsed)) throw new Error('prd_index root is not an object')
      prdIndex = parsed
    } catch (error) {
      result.issues.push(`输入装载失败: ${errorMessage(error)}`)
      return failResult()
    }
    if (!existsSync(resolve(cwd, prdPath))) {
      result.issues.push(`PRD 不存在: ${prdPath}`)
      return failResult()
    }
    const pattern = pyTruthy(prdIndex.prd_id_pattern)
      ? pyStrValue(prdIndex.prd_id_pattern)
      : DEFAULT_PRD_ID_PATTERN
    const bindingPath = pyTruthy(args.signalBinding)
      ? pyStrValue(args.signalBinding)
      : 'project/config/signal-binding.json'
    const matrixPath = pyTruthy(args.uiueMatrix)
      ? pyStrValue(args.uiueMatrix)
      : parentJoin(pyStrValue(args.config), 'uiue_link_matrix.json')
    const res = verify(
      srsDisplay,
      prdPath,
      pyStrValue(cfg.spec_id),
      pattern,
      cfg,
      bindingPath,
      matrixPath,
      cwd,
    )
    const summary = res.summary
    const failed = res.results.filter(check => !check.pass).map(check => check.name)
    const warned = res.results
      .filter(check => !check.pass && check.severity === 'warn')
      .map(check => check.name)
    const numberOrZero = (key: string): number => {
      const value = summary[key]
      return typeof value === 'number' ? value : 0
    }
    result.stats = {
      report: res.report,
      total_checks: numberOrZero('total_checks'),
      pass: numberOrZero('pass'),
      fail: numberOrZero('fail'),
      warn: numberOrZero('warn'),
      swr_total: numberOrZero('swr_total'),
      prd_coverage: summary.prd_coverage ?? null,
      prd_forward_coverage: summary.prd_forward_coverage ?? null,
      orphan_swrs: numberOrZero('orphan_swrs'),
      tbd_count: numberOrZero('tbd_count'),
      failed_checks: failed,
      warned_checks: warned,
      ui_local_count: numberOrZero('ui_local_count'),
      trigger_tokens: numberOrZero('trigger_tokens'),
      signal_uncovered: numberOrZero('signal_uncovered'),
      uxu_total: numberOrZero('uxu_total'),
      uxu_carried: numberOrZero('uxu_carried'),
      uxu_not_carried: numberOrZero('uxu_not_carried'),
      chain_tbd: numberOrZero('chain_tbd'),
    }
    result.route = routeFailures(failed)
    for (const check of res.results) {
      if (!check.pass) result.issues.push(`${check.name}: ${check.msg}`)
    }
    const failCount = numberOrZero('fail')
    result.ok = failCount === 0
    const text = JSON.stringify(result, null, 2)
    if (failCount === 0) return { exitCode: 0, output: text, data: result }
    const noRoute = Object.keys(result.route).length === 0
    return { exitCode: noRoute && warned.length > 0 ? 2 : 1, output: text, data: result }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
