/**
 * Build the integration-test task queue: parse the confirmed grouping proposal,
 * order levels, isolate solo groups, batch groups, and carry prior execution state.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/integration-verify/plan
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, isRecord, pyRepr, pyTruthy, splitLines } from './scan.ts'
import type { JsonRecord } from './scan.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const ROW_RE = /^\|(.+)\|\s*$/
const ID_RE = /^(L[123])-(\d+)$/

/** One group parsed from the proposal table. */
interface PlanGroup {
  group_id: string
  level: string
  group_name: string
  participating_modules: string[]
  covered_interfaces: string[]
  reason: string
}

/** JSON payload printed by the queue planner. */
interface PlanPayload {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the integration queue planner. */
export const description = 'Build task_sw_it.json from the confirmed grouping proposal: order groups by '
  + 'level, give large groups solo slots, batch the rest, and carry existing execution state.'

/** Operation parameters mirroring the original `plan.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['plan'],
    description: 'Subcommand to run (only plan).',
  },
  proposal: {
    type: 'string',
    required: true,
    description: 'Path to it-grouping-proposal.md.',
  },
  metaJson: {
    type: 'string',
    required: true,
    description: 'Path to .it-sandbox-meta.json.',
  },
  briefDir: {
    type: 'string',
    required: true,
    description: 'Directory holding the brief markdown files.',
  },
  briefPrefix: {
    type: 'string',
    required: true,
    description: 'Brief filename prefix.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for task_sw_it.json.',
  },
  levels: {
    type: 'string',
    required: true,
    description: 'Comma-separated level order, such as L1,L2,L3.',
  },
  batchSize: {
    type: 'integer',
    required: true,
    description: 'Maximum groups per batch.',
  },
  soloInterfaceMin: {
    type: 'integer',
    required: true,
    description: 'Minimum covered interface count for a solo slot.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Return a record field, preserving null when the key exists. */
function getDefault(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Parse grouping rows from the proposal table. */
function parseProposal(proposal: string, cwd: string): { groups: PlanGroup[]; issues: string[] } {
  const path = resolve(cwd, proposal)
  if (!existsSync(path)) {
    return { groups: [], issues: [`分组提案缺失: ${proposal}（先完成 grouping 步并确认）`] }
  }
  const issues: string[] = []
  const groups: PlanGroup[] = []
  for (const line of splitLines(readFileSync(path, 'utf8'))) {
    const match = ROW_RE.exec(line)
    if (match === null) continue
    const cells = (match[1] ?? '').split('|').map(cell => cell.trim())
    const first = cells[0] ?? ''
    if (!ID_RE.test(first)) continue
    const splitItems = (value: string | undefined): string[] =>
      (value ?? '').split(',').map(item => item.trim()).filter(item => item.length > 0)
    groups.push({
      group_id: first,
      level: cells[1] ?? '',
      group_name: cells[2] ?? '',
      participating_modules: splitItems(cells[3]),
      covered_interfaces: splitItems(cells[4]),
      reason: cells.length > 5 ? cells[5] ?? '' : '',
    })
  }
  if (groups.length === 0) issues.push('提案表零分组行')
  return { groups, issues }
}

/** Order groups by level, isolate solo groups, and pack the remainder into batches. */
function batches(groups: readonly PlanGroup[], levels: readonly string[], batchSize: number, soloMin: number): string[][] {
  const ordered: PlanGroup[] = []
  for (const level of levels) {
    ordered.push(...groups.filter(group => group.level === level))
  }
  const soloIds = new Set(
    ordered.filter(group => group.covered_interfaces.length >= soloMin).map(group => group.group_id),
  )
  const out: string[][] = []
  let current: string[] = []
  for (const group of ordered) {
    if (soloIds.has(group.group_id)) {
      if (current.length > 0) {
        out.push(current)
        current = []
      }
      out.push([group.group_id])
    } else {
      current.push(group.group_id)
      if (current.length >= batchSize) {
        out.push(current)
        current = []
      }
    }
  }
  if (current.length > 0) out.push(current)
  return out
}

/** Build a CLI-style usage failure for an invalid subcommand. */
function invalidCommand(command: string | undefined): ScriptResult {
  return {
    exitCode: 2,
    output: 'usage: plan.py [-h] [--proposal ...] plan .\nerror: argument cmd: '
      + `invalid choice: ${pyRepr(command)}`,
  }
}

/**
 * Run the integration batch queue planner.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const command: string | undefined = args.command
  if (command !== undefined && command !== 'plan') return invalidCommand(command)
  try {
    const cwd = ctx.cwd
    const parsed = parseProposal(args.proposal, cwd)
    const groups = parsed.groups
    const issues = [...parsed.issues]
    const levels = args.levels.split(',').map(item => item.trim()).filter(item => item.length > 0)

    const briefDir = resolve(cwd, args.briefDir)
    for (const group of groups) {
      if (!existsSync(join(briefDir, `${args.briefPrefix}-${group.group_id}.md`))) {
        issues.push(`分组 ${group.group_id} 的 brief 缺失（先完成 brief-pack 步）`)
      }
    }

    const plannedBatches = batches(groups, levels, args.batchSize, args.soloInterfaceMin)

    const outPath = resolve(cwd, args.out)
    let prev: JsonRecord = {}
    if (existsSync(outPath)) {
      let parsedPrev: unknown
      let parseFailed = false
      try {
        parsedPrev = JSON.parse(readFileSync(outPath, 'utf8'))
      } catch (_error) {
        parseFailed = true
        issues.push(`既有队列解析失败（将整档重建）: ${args.out}`)
      }
      if (!parseFailed) {
        if (!isRecord(parsedPrev)) throw new Error('existing queue root is not a JSON object')
        prev = parsedPrev
      }
    }
    const prevRows = new Map<unknown, JsonRecord>()
    const rawGroups = getDefault(prev, 'groups', null)
    if (Array.isArray(rawGroups)) {
      for (const row of rawGroups) {
        if (isRecord(row)) prevRows.set(getDefault(row, 'group_id', null), row)
      }
    }

    let meta: JsonRecord = {}
    const metaPath = resolve(cwd, args.metaJson)
    if (existsSync(metaPath)) {
      let parsedMeta: unknown
      let metaParseFailed = false
      try {
        parsedMeta = JSON.parse(readFileSync(metaPath, 'utf8'))
      } catch (error) {
        metaParseFailed = true
        issues.push(`沙盒元信息解析失败: ${errorMessage(error)}`)
      }
      if (!metaParseFailed) {
        if (!isRecord(parsedMeta)) throw new Error('sandbox metadata root is not a JSON object')
        meta = parsedMeta
      }
    } else {
      issues.push(`沙盒元信息缺失: ${args.metaJson}（先完成 sandbox-prepare 步）`)
    }

    const rows: JsonRecord[] = []
    for (const group of groups) {
      const old = prevRows.get(group.group_id) ?? {}
      rows.push({
        group_id: group.group_id,
        group_name: group.group_name,
        level: group.level,
        participating_modules: group.participating_modules,
        covered_interfaces: group.covered_interfaces,
        status: getDefault(old, 'status', 'pending'),
        test_count: getDefault(old, 'test_count', 0),
        it_start: getDefault(old, 'it_start', ''),
        it_done_at: getDefault(old, 'it_done_at', ''),
        duration: getDefault(old, 'duration', ''),
        self_check: getDefault(old, 'self_check', ''),
        notes: getDefault(old, 'notes', ''),
      })
    }
    const carried = rows.filter(row => prevRows.has(row.group_id)).length

    const rawPickLog = getDefault(meta, 'pick_log', null)
    const pickLog: unknown = pyTruthy(rawPickLog) ? rawPickLog : []
    if (pyTruthy(pickLog) && !Array.isArray(pickLog)) throw new Error('pick_log is not an array')
    const pickEntries = Array.isArray(pickLog) ? pickLog : []
    const cherryPickLog: JsonRecord[] = []
    for (const entry of pickEntries) {
      if (!isRecord(entry)) throw new Error('pick_log entry is not a JSON object')
      cherryPickLog.push({
        commit: getDefault(entry, 'commit', ''),
        module: '',
        strategy: getDefault(entry, 'strategy', ''),
        pick_time: '',
        subject: getDefault(entry, 'subject', ''),
      })
    }

    const queue: JsonRecord = {
      meta: {
        source_branch: getDefault(meta, 'source_branch', ''),
        sandbox_commit: getDefault(meta, 'sandbox_commit', ''),
        pending_source_branches: [],
      },
      cherry_pick_log: cherryPickLog,
      batches: plannedBatches,
      groups: rows,
    }
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(queue, null, 2), 'utf8')

    const stats: JsonRecord = {
      queue: args.out,
      group_total: rows.length,
      batch_total: plannedBatches.length,
      solo_groups: plannedBatches.filter(batch => batch.length === 1).length,
      carried_rows: carried,
      pending: rows.filter(row => row.status === 'pending').length,
      done: rows.filter(row => row.status === 'done').length,
      failed: rows.filter(row => row.status === 'failed').length,
    }
    const payload: PlanPayload = { ok: issues.length === 0, stats, issues }
    return {
      exitCode: payload.ok ? 0 : 1,
      output: JSON.stringify(payload, null, 2),
      data: payload,
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
