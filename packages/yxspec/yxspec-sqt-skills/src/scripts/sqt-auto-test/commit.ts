/**
 * scope-commit strategy runner: no-commit skip check, scoped git commit with
 * mechanically composed message, and summary payload assembly.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/commit
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  ensureRecordField,
  errorMessage,
  formatStamp,
  isRecord,
  literalReplace,
  loadOutPayload,
  prettyJson,
  pyStr,
  pyTruthy,
  readTextSig,
  recordOrEmpty,
  runCommand,
  writeJsonFile,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Possible phases of the commit strategy runner. */
const PHASES = ['check', 'commit', 'summary'] as const

/** Model-facing description of the scope-commit runner. */
export const description = 'Run the scope-commit strategy phases: decide the --no-commit skip, stage '
  + 'and commit the configured paths with counts from run-status, or assemble the final summary payload.'

/** Operation parameters mirroring the original `commit.py` CLI flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: PHASES,
    description: 'Commit strategy phase: check, commit, or summary.',
  },
  runStatus: {
    type: 'string',
    required: true,
    description: 'Path to run-status.json from the run-behave step.',
  },
  defectStatus: {
    type: 'string',
    required: true,
    description: 'Path to defect-status.json from the gen-defect-reports step.',
  },
  commitStatus: {
    type: 'string',
    required: true,
    description: 'Path to the commit-status.json ledger output.',
  },
  addPaths: {
    type: 'string',
    required: true,
    description: 'Comma-separated paths to stage; <RUN_ID> is replaced from run-status.',
  },
  msgAllPass: {
    type: 'string',
    required: true,
    description: 'Commit message template used when failed == 0.',
  },
  msgWithFail: {
    type: 'string',
    required: true,
    description: 'Commit message template used when failed > 0.',
  },
  noCommit: {
    type: 'string',
    required: true,
    description: 'Value of --no-commit (empty string means not given).',
  },
  cwd: {
    type: 'string',
    required: true,
    description: 'Git repository root used for add/commit.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Triplet returned by one git invocation. */
type GitOutput = [number, string, string]

/** Execute one git command, mapping a missing executable to rc 127. */
function runGit(args: readonly string[], cwd: string): GitOutput {
  const result = runCommand(['git', ...args], { cwd, timeoutSeconds: 120 })
  if (result.notFound) return [127, '', 'git 不可执行']
  return [result.rc, result.stdout.trim(), result.stderr.trim()]
}

/** Read the stats object from a status JSON file, throwing on IO/JSON errors. */
function readStats(path: string, cwd: string): JsonObject {
  const parsed: unknown = JSON.parse(readTextSig(resolve(cwd, path)))
  return isRecord(parsed) ? recordOrEmpty(parsed['stats']) : {}
}

/** Determine whether a summary field is Python-empty (`None`, `""`, or `{}`). */
function isEmptySummaryValue(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true
  return isRecord(value) && Object.keys(value).length === 0
}

/** Assemble the commit message from the selected template and counts. */
function buildCommitMessage(
  args: Args,
  runS: JsonObject,
  total: unknown,
  passed: unknown,
  failed: unknown,
): string {
  const runId = pyStr(valueOrDefault(runS, 'run_id', ''))
  const selector = pyStr(valueOrDefault(runS, 'selector', 'unknown'))
  let message: string
  if (failed === 0) {
    message = literalReplace(args.msgAllPass, '<选择器>', selector)
    message = literalReplace(message, '<TOTAL>', pyStr(total))
    message = literalReplace(message, '<RUN_ID>', runId)
  } else {
    message = literalReplace(args.msgWithFail, '<选择器>', selector)
    message = literalReplace(message, '<PASS>', pyStr(passed))
    message = literalReplace(message, '<TOTAL>', pyStr(total))
    message = literalReplace(message, '<FAIL>', pyStr(failed))
    message = literalReplace(message, '<RUN_ID>', runId)
  }
  const device = pyStr(valueOrDefault(runS, 'device_profile', '') || '').trim()
  if (device.length > 0) message += ` (${device})`
  return message
}

/** Read a value preserving explicit null while defaulting absent keys. */
function valueOrDefault(record: JsonObject, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/**
 * Run the scope-commit mechanical phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON status payload, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const payload = loadOutPayload(args.commitStatus, ctx.cwd)
  const stats = ensureRecordField(payload, 'stats')
  const issues: string[] = []
  let runS: JsonObject
  let defS: JsonObject
  try {
    runS = readStats(args.runStatus, ctx.cwd)
    defS = readStats(args.defectStatus, ctx.cwd)
  } catch (error) {
    issues.push(`上游留痕不可读: ${errorMessage(error)}`)
    runS = {}
    defS = {}
  }

  const gitCwd = resolve(ctx.cwd, args.cwd)
  if (args.phase === 'check') {
    stats['skip'] = pyTruthy(args.noCommit)
    stats['skip_reason'] = args.noCommit.length > 0 ? '--no-commit' : ''
    if (!pyTruthy(runS['run_id']) && issues.length === 0) {
      issues.push('run-status 缺 run_id（run-behave 未完成）')
    }
  } else if (args.phase === 'commit') {
    if (pyTruthy(stats['skip'])) {
      const output = prettyJson(payload)
      return { exitCode: 0, output, data: payload }
    }
    const runId = valueOrDefault(runS, 'run_id', '')
    const countsSource = runS['counts']
    const counts = pyTruthy(countsSource) && isRecord(countsSource) ? countsSource : {}
    const total = valueOrDefault(counts, 'total', null)
    const passed = valueOrDefault(counts, 'passed', null)
    const failed = valueOrDefault(counts, 'failed', null)
    if (total === null || passed === null || failed === null) {
      issues.push('run.json 计数缺失（total/passed/failed），提交消息禁止手编计数 → 中止')
    } else {
      const message = buildCommitMessage(args, runS, total, passed, failed)
      stats['message'] = message
      const paths = args.addPaths
        .split(',')
        .map(entry => entry.trim())
        .filter(entry => entry.length > 0)
        .map(entry => literalReplace(entry, '<RUN_ID>', pyStr(runId)))
      stats['added'] = paths
      const [rcAdd, , errAdd] = runGit(['add', '--', ...paths], gitCwd)
      if (rcAdd !== 0 && rcAdd !== 1) {
        issues.push(`git add rc=${rcAdd}: ${errAdd.slice(0, 200)}`)
      } else {
        if (rcAdd === 1 || errAdd.length > 0) {
          stats['add_note'] = '无路径变更或路径不可加（logs/ 在子模块 .gitignore 内——主仓只提交 defect-reports/ 与 submodule 指针）'
        }
        const [rcCommit, outCommit, errCommit] = runGit(['commit', '-m', message], gitCwd)
        if (rcCommit === 0) {
          const [, hashOut] = runGit(['rev-parse', '--short', 'HEAD'], gitCwd)
          stats['commit_hash'] = hashOut
          stats['committed'] = true
        } else if ((outCommit + errCommit).includes('nothing to commit')
          || (outCommit + errCommit).includes('no changes added')) {
          stats['committed'] = false
          stats['commit_note'] = '产物无变更，提交跳过（幂等重跑正常态）'
        } else {
          issues.push(`git commit rc=${rcCommit}: ${(errCommit || outCommit).slice(0, 200)}`)
        }
      }
    }
  } else {
    const env = recordOrEmpty(runS['env'])
    const committed = Object.hasOwn(stats, 'committed')
      ? stats['committed']
      : (Object.hasOwn(stats, 'skip') ? stats['skip'] : false)
    const summary: JsonObject = {
      selector: valueOrDefault(runS, 'selector', null),
      device: valueOrDefault(runS, 'device_profile', null),
      imei: valueOrDefault(env, 'TEST_IMEI', null),
      run_id: valueOrDefault(runS, 'run_id', null),
      counts: valueOrDefault(runS, 'counts', null),
      asr_warning: runS['asr_available'] === false,
      defect_batch: valueOrDefault(defS, 'batch_dir', null),
      defect_skip: valueOrDefault(defS, 'skip', null),
      committed,
    }
    stats['summary'] = summary
    const missing = ['selector', 'run_id', 'counts'].filter(key => isEmptySummaryValue(summary[key]))
    if (missing.length > 0) {
      issues.push(`汇总数据缺失字段: ${missing.join(', ')}（上游留痕不齐，不得出汇总块）`)
    }
  }

  const rc = issues.length > 0 ? 1 : 0
  payload['step'] = 'commit-run'
  payload['phase'] = args.phase
  payload['rc'] = rc
  payload['ok'] = issues.length === 0
  payload['issues'] = issues
  payload['updated_at'] = formatStamp()
  writeJsonFile(args.commitStatus, ctx.cwd, payload)
  const output = prettyJson(payload)
  return { exitCode: rc, output, data: payload }
}
