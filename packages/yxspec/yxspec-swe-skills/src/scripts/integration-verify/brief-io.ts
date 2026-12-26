/**
 * Parse the integration-test grouping proposal table into group rows with short
 * fingerprints, or check whether briefing packs are already in place and fresh.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/integration-verify/brief-io
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, splitLines } from './scan.ts'
import type { JsonRecord } from './scan.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const ROW_RE = /^\|(.+)\|\s*$/
const ID_RE = /L[123]-\d{3}/

/** One grouping row parsed from it-grouping-proposal.md. */
interface ProposalGroup {
  group_id: string
  level: string
  group_name: string
  participating_modules: string
  covered_interfaces: string
  reason: string
  fingerprint?: string
}

/** JSON payload printed by the brief I/O operation. */
interface BriefIoPayload {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the brief-pack proposal parser and idempotency check. */
export const description = 'Parse it-grouping-proposal.md grouping rows into brief-groups.json with '
  + 'short fingerprints (`list`), or check whether each group brief already exists and matches '
  + 'its proposal row fingerprint (`check`).'

/** Operation parameters mirroring the original `brief_io.py` CLI flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['list', 'check'],
    required: true,
    description: 'Subcommand to run.',
  },
  proposal: {
    type: 'string',
    required: true,
    description: 'Path to it-grouping-proposal.md.',
  },
  out: {
    type: 'string',
    description: 'Group inventory JSON output path (list).',
  },
  briefDir: {
    type: 'string',
    description: 'Directory holding the brief markdown files (check).',
  },
  prefix: {
    type: 'string',
    description: 'Brief filename prefix, such as sw-it-brief (check).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Parse proposal table rows and collect structural issues. */
function parseProposal(proposal: string, cwd: string): { groups: ProposalGroup[]; issues: string[] } {
  const path = resolve(cwd, proposal)
  if (!existsSync(path)) {
    return { groups: [], issues: [`分组提案缺失: ${proposal}（先完成 grouping 步并确认）`] }
  }
  const issues: string[] = []
  const groups: ProposalGroup[] = []
  for (const line of splitLines(readFileSync(path, 'utf8'))) {
    const match = ROW_RE.exec(line)
    if (match === null) continue
    const cells = (match[1] ?? '').split('|').map(cell => cell.trim())
    const first = cells[0] ?? ''
    if (!ID_RE.test(first)) continue
    if (cells.length < 6) {
      issues.push(`提案行列数不足（${cells.length}/6）: ${first}`)
      continue
    }
    groups.push({
      group_id: first,
      level: cells[1] ?? '',
      group_name: cells[2] ?? '',
      participating_modules: cells[3] ?? '',
      covered_interfaces: cells[4] ?? '',
      reason: cells[5] ?? '',
    })
  }
  if (groups.length === 0) issues.push('提案表零分组行——grouping 步确认后才有 brief 可写')
  return { groups, issues }
}

/** Short sha256 fingerprint of the five identity columns of one proposal row. */
function fingerprint(group: ProposalGroup): string {
  const blob = [
    group.group_id,
    group.level,
    group.group_name,
    group.participating_modules,
    group.covered_interfaces,
  ].join('|')
  return createHash('sha256').update(blob, 'utf8').digest('hex').slice(0, 12)
}

/** Build a CLI-style usage failure result for a missing subcommand option. */
function usageFailure(flag: string): ScriptResult {
  return {
    exitCode: 2,
    output: `usage: brief_io.py {list,check} ...\nerror: the following arguments are required: ${flag}`,
  }
}

/** Emit the payload as pretty JSON. */
function finish(payload: BriefIoPayload): ScriptResult {
  return {
    exitCode: payload.ok ? 0 : 1,
    output: JSON.stringify(payload, null, 2),
    data: payload,
  }
}

/**
 * Run the proposal list or brief idempotency check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const command: string = args.command
  if (command === 'list' && args.out === undefined) return usageFailure('--out')
  if (command === 'check') {
    if (args.briefDir === undefined) return usageFailure('--brief-dir')
    if (args.prefix === undefined) return usageFailure('--prefix')
  }
  if (command !== 'list' && command !== 'check') {
    return {
      exitCode: 2,
      output: 'usage: brief_io.py {list,check} ...\nerror: argument command: '
        + `invalid choice: '${command}'`,
    }
  }
  try {
    const cwd = ctx.cwd
    const { groups, issues } = parseProposal(args.proposal, cwd)
    let stats: JsonRecord
    if (command === 'list') {
      const outArg = args.out ?? ''
      for (const group of groups) group.fingerprint = fingerprint(group)
      const outPath = resolve(cwd, outArg)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, JSON.stringify({ groups, issues }, null, 2), 'utf8')
      const levels = [...new Set(groups.map(group => group.level))].sort()
      const byLevel = Object.fromEntries(
        levels.map(level => [level, groups.filter(group => group.level === level).length]),
      )
      stats = { group_total: groups.length, by_level: byLevel, out: outArg }
    } else {
      const briefDir = args.briefDir ?? ''
      const prefix = args.prefix ?? ''
      const fresh: string[] = []
      const stale: string[] = []
      for (const group of groups) {
        const brief = join(resolve(cwd, briefDir), `${prefix}-${group.group_id}.md`)
        const fp = fingerprint(group)
        if (existsSync(brief) && readFileSync(brief, 'utf8').includes(fp)) {
          fresh.push(group.group_id)
        } else {
          stale.push(group.group_id)
        }
      }
      stats = {
        total: groups.length,
        skip: fresh.length,
        to_write: stale.length,
        skip_groups: fresh.slice(0, 10),
        to_write_groups: stale.slice(0, 10),
      }
    }
    return finish({ ok: issues.length === 0, stats, issues })
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
