/**
 * host-skill strategy runner: defect-report skip decision, expected artifact
 * registration, and batch completeness checks.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/defect-host-skill-check
 */

import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  ensureArrayField,
  ensureRecordField,
  formatStamp,
  isFile,
  isRecord,
  joinPathLike,
  latestSubdirectory,
  loadOutPayload,
  normcasePath,
  prettyJson,
  pyPosix,
  readTextSig,
  recordOrEmpty,
  valueOr,
  writeJsonFile,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Downstream command that produces the expected defect artifacts. */
export const EXPECT_PRODUCER = 'yxspec-defect-report'

const PHASES = ['check', 'record'] as const

/** Model-facing description of the defect host-skill check runner. */
export const description = 'Run the gen-defect-reports strategy phases: decide skip from run-status, '
  + 'register expected defect-report artifacts, and verify the latest batch contains def-ctx.json and report.md files.'

/** Operation parameters mirroring the original `defect_host_skill_check.py` CLI flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: PHASES,
    description: 'Strategy phase: check or record.',
  },
  runStatus: {
    type: 'string',
    required: true,
    description: 'Path to run-status.json from the run-behave step.',
  },
  defectReports: {
    type: 'string',
    required: true,
    description: 'Root directory where the defect report skill writes batches.',
  },
  noDefectReport: {
    type: 'string',
    required: true,
    description: 'Value of --no-defect-report (empty string means not given).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Status JSON output path (defect-status.json).',
  },
  allowMissingBatch: {
    type: 'boolean',
    description: 'Downgrade missing batch/context/report errors to warnings and exit 0.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Count unique report.md hits under def-* and DEF-* directories. */
function countReportHits(batchAbs: string): number {
  let names: string[] = []
  try {
    names = readdirSync(batchAbs)
  } catch (_error) {
    return 0
  }
  const hits = new Set<string>()
  for (const prefix of ['def-', 'DEF-']) {
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const report = resolve(batchAbs, name, 'report.md')
      if (isFile(report)) hits.add(normcasePath(report))
    }
  }
  return hits.size
}

/**
 * Run the gen-defect-reports mechanical phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON status payload, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const payload = loadOutPayload(args.out, ctx.cwd)
  const stats = ensureRecordField(payload, 'stats')
  const warnings = ensureArrayField(payload, 'warnings') as string[]
  const issues: string[] = []

  stats['expect_producer'] = EXPECT_PRODUCER
  stats['expect_batch_root'] = pyPosix(args.defectReports)
  stats['expect_batch_glob'] = 'def-ctx.json'

  const flag = (message: string): void => {
    if (args.allowMissingBatch === true) {
      const note = `${message}（宽容登记：批次由下游命令产出，本步不停步）`
      if (!warnings.includes(note)) warnings.push(note)
    } else {
      issues.push(message)
    }
  }

  if (args.phase === 'check') {
    let scope: JsonObject = {}
    try {
      const parsed: unknown = JSON.parse(readTextSig(resolve(ctx.cwd, args.runStatus)))
      scope = isRecord(parsed) ? recordOrEmpty(parsed['stats']) : {}
    } catch (_error) {
      issues.push('run-status.json 不可读（先跑 run-behave 步）')
    }
    const runId = valueOr(scope, 'run_id', null)
    const counts = recordOrEmpty(valueOr(scope, 'counts', {}))
    const failed = valueOr(counts, 'failed', null)
    stats['run_id'] = runId
    stats['failed'] = failed
    stats['no_defect_report_flag'] = args.noDefectReport.length > 0
    if (runId === null && issues.length === 0) {
      issues.push('run-status 缺 run_id（run-behave 未完成或硬阻塞）')
    }
    if (args.noDefectReport.length > 0) {
      stats['skip'] = true
      stats['skip_reason'] = '--no-defect-report'
    } else if (failed === 0) {
      stats['skip'] = true
      stats['skip_reason'] = 'run.json.failed == 0（全通过，无缺陷可报）'
    } else {
      stats['skip'] = false
    }
    stats['expectation_state'] = 'pending'
  } else {
    const batch = latestSubdirectory(args.defectReports, ctx.cwd)
    stats['batch_dir'] = batch === null ? null : pyPosix(batch.display)
    stats['expectation_state'] = 'pending'
    if (batch === null) {
      flag(`defect-reports 下无批次目录——skill 未产出，不得自报完成（${pyPosix(args.defectReports)}）`)
    } else {
      const ctxPath = resolve(batch.abs, 'def-ctx.json')
      const hasCtx = isFile(ctxPath)
      const reports = countReportHits(batch.abs)
      stats['has_ctx'] = hasCtx
      stats['report_count'] = reports
      stats['expectation_state'] = hasCtx && reports > 0 ? 'satisfied' : 'incomplete'
      if (!hasCtx) flag(`批次缺 def-ctx.json（skill 主证据缺失）: ${pyPosix(joinPathLike(batch.display, 'def-ctx.json'))}`)
      if (reports === 0) flag('批次缺 def-*/report.md（零缺陷报告与 failed>0 矛盾）')
    }
  }

  const rc = issues.length > 0 ? 1 : 0
  payload['step'] = 'gen-defect-reports'
  payload['phase'] = args.phase
  payload['rc'] = rc
  payload['ok'] = issues.length === 0
  payload['issues'] = issues
  payload['updated_at'] = formatStamp()
  writeJsonFile(args.out, ctx.cwd, payload)
  const output = prettyJson(payload)
  return { exitCode: rc, output, data: payload }
}
