/**
 * Mechanical PRD workflow state file I/O: YAML frontmatter plus a markdown
 * table that is the machine-readable phase source, with `init`, `set`, `get`,
 * `assert`, and `show` commands.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-state
 */

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  nowTimestamp,
  pyIntStrict,
  pyRepr,
  pyStr,
  pySplitLines,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import {
  cliCommand,
  durationText,
  envelope,
  envelopeResult,
  errorFailure,
  prettyJson,
  readSpecId,
  readTextSafe,
  unknownCommandFailure,
  usageFailure,
} from './flow-common.ts'

/** Workspace-relative workflow state file path. */
export const STATE_REL = join('project', 'tasks', 'workflow-prd-state.md')

/** Workspace-relative constitution file path. */
export const CONFIG_REL = join('project', 'config', 'yxspec.json')

/** Valid phase status values. */
export const VALID_STATUS: readonly string[] = [
  'pending',
  'running',
  'done',
  'failed',
  'escalated',
  'skipped',
]

/** Default phase order for the PRD workflow. */
export const DEFAULT_PHASES: readonly string[] = [
  'step-0 session-open',
  'step-1 gate-check',
  'step-2 checkpoint',
  'step-3 prepare',
  'step-4 brief-gen',
  'step-5 user-confirm',
  'phase-0-plan',
  'phase-1-extract',
  'phase-2-merge',
  'phase-2-finalizer',
  'phase-3-generate',
  'phase-4-review',
  'step-7 merge/verify',
  'step-8 finalize',
  'step-9 suggest-next',
]

/** Markdown table header lines for the phase table. */
export const TABLE_HEADER = [
  '| phase | status | retry_count | started_at | finished_at | duration | note |',
  '|---|---|---|---|---|---|---|',
] as const

const LEGACY_HEADER_RE = /^\|\s*phase\s*\|\s*状态\s*\|\s*retry_count\s*\|/

/** One parsed phase row. */
export interface PhaseRow {
  /** Phase status value. */
  status: string
  /** Retry counter. */
  retry_count: number
  /** Start timestamp. */
  started_at: string
  /** Finish timestamp. */
  finished_at: string
  /** Human-readable duration. */
  duration: string
  /** Free-form note. */
  note: string
}

/** Parsed workflow state document. */
export interface StateDocument {
  /** Parsed YAML frontmatter scalars. */
  meta: Record<string, string>
  /** Parsed phase rows keyed by phase name. */
  phases: Record<string, PhaseRow>
  /** Whether a legacy four-column header was detected. */
  legacy_format: boolean
}

/**
 * Split a markdown table row on unescaped pipes.
 * @param line - table row text.
 * @returns trimmed cell values with escaped pipes restored.
 */
export function splitRow(line: string): string[] {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1)
  return body.split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))
}

/**
 * Escape a value for one markdown table cell.
 * @param value - value to escape.
 * @returns cell text with pipes and newlines neutralized.
 */
export function escapeCell(value: unknown): string {
  return pyStr(value).replaceAll('|', '\\|').replaceAll('\n', ' ').replaceAll('\r', ' ')
}

/**
 * Parse phase table rows starting after a header and separator.
 * @param lines - document lines.
 * @param start - first data row index.
 * @param legacy - whether the legacy four-column layout is in use.
 * @returns phase rows keyed by phase name.
 */
export function parseRows(
  lines: readonly string[],
  start: number,
  legacy: boolean,
): Record<string, PhaseRow> {
  const phases: Record<string, PhaseRow> = {}
  for (let index = start; index < lines.length; index += 1) {
    const row = lines[index] ?? ''
    if (!row.trim().startsWith('|')) break
    const cells = splitRow(row)
    if (cells.length < 3 || (cells[0] ?? '').toLowerCase() === 'phase') continue
    const retryRaw = cells[2] ?? ''
    const retry = /^[0-9]+$/.test(retryRaw) ? Number.parseInt(retryRaw, 10) : 0
    const record: PhaseRow = {
      status: cells[1] ?? '',
      retry_count: retry,
      started_at: '',
      finished_at: '',
      duration: '',
      note: cells[3] ?? '',
    }
    if (!legacy) {
      record.started_at = cells[3] ?? ''
      record.finished_at = cells[4] ?? ''
      record.duration = cells[5] ?? ''
      record.note = cells[6] ?? ''
    }
    phases[cells[0] ?? ''] = record
  }
  return phases
}

/**
 * Read and parse the workflow state file.
 * @param root - workspace root.
 * @returns parsed state document; missing files yield empty maps.
 */
export function readState(root: string): StateDocument {
  const path = join(root, STATE_REL)
  const meta: Record<string, string> = {}
  let phases: Record<string, PhaseRow> = {}
  let legacy = false
  const text = readTextSafe(path)
  if (text.length === 0) return { meta, phases, legacy_format: false }
  const lines = pySplitLines(text)
  let inFrontmatter = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '---') {
      inFrontmatter = !inFrontmatter
      continue
    }
    if (inFrontmatter && line.includes(':')) {
      const separator = line.indexOf(':')
      const key = line.slice(0, separator).trim()
      const value = line.slice(separator + 1).trim()
      meta[key] = value
    }
    if (line.trim() === TABLE_HEADER[0].trim()) {
      phases = parseRows(lines, index + 2, false)
      break
    }
    if (LEGACY_HEADER_RE.test(line.trim())) {
      legacy = true
      phases = parseRows(lines, index + 2, true)
      break
    }
  }
  return { meta, phases, legacy_format: legacy }
}

function rowField(row: PhaseRow | undefined, key: keyof PhaseRow, fallback: unknown): unknown {
  if (row !== undefined && Object.hasOwn(row, key)) return row[key]
  return fallback
}

/**
 * Render and atomically write the workflow state file.
 * @param root - workspace root.
 * @param meta - frontmatter fields.
 * @param phases - phase rows by name.
 * @param order - phase names in display order.
 */
export function writeState(
  root: string,
  meta: Record<string, unknown>,
  phases: Readonly<Record<string, PhaseRow | undefined>>,
  order: readonly string[],
): void {
  const path = join(root, STATE_REL)
  mkdirSync(dirname(path), { recursive: true })
  const out: string[] = ['---']
  for (const key of ['schema', 'stage', 'spec_id', 'session_id', 'created_at', 'updated_at']) {
    const value = Object.hasOwn(meta, key) ? meta[key] : undefined
    if (value !== null && value !== undefined) out.push(`${key}: ${pyStr(value)}`)
  }
  out.push(
    '---',
    '',
    '# PRD 工作流状态（workflow-prd-state）',
    '',
    '> 本文件由 `scripts/prd_state.py` 机械维护，禁止手改（改前请走脚本）。',
    '',
    TABLE_HEADER[0],
    TABLE_HEADER[1],
  )
  for (const name of order) {
    const record = Object.hasOwn(phases, name) ? phases[name] : undefined
    out.push(
      `| ${escapeCell(name)} | ${escapeCell(rowField(record, 'status', 'pending'))} | `
      + `${escapeCell(rowField(record, 'retry_count', 0))} | `
      + `${escapeCell(rowField(record, 'started_at', ''))} | `
      + `${escapeCell(rowField(record, 'finished_at', ''))} | `
      + `${escapeCell(rowField(record, 'duration', ''))} | `
      + `${escapeCell(rowField(record, 'note', ''))} |`,
    )
  }
  out.push('')
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, out.join('\n'), 'utf8')
  renameSync(tmp, path)
}

/**
 * Initialize a fresh workflow state document.
 * @param root - workspace root.
 * @param sessionId - session id.
 * @param specId - optional spec id override.
 * @param phaseList - phase names in order.
 * @param force - whether to rebuild an existing state file.
 * @returns init envelope.
 */
export function cmdInit(
  root: string,
  sessionId: string,
  specId: string | undefined,
  phaseList: readonly string[],
  force: boolean,
): JsonRecord {
  const path = join(root, STATE_REL)
  if (existsSync(path) && !force) {
    return envelope(false, { state_file: path }, [
      'STATE_EXISTS: 状态文件已存在。断点续跑请用 show/get/assert；'
      + '确需重建请先按备份策略另存 .bak 再 --force',
    ])
  }
  const now = nowTimestamp()
  const meta: Record<string, unknown> = {
    schema: 'yxspec-prd-state/v1',
    stage: 'prd',
    spec_id: specId ? specId : readSpecId(root),
    session_id: sessionId,
    created_at: now,
    updated_at: now,
  }
  const phases: Record<string, PhaseRow> = {}
  for (const phase of phaseList) {
    phases[phase] = {
      status: 'pending',
      retry_count: 0,
      started_at: '',
      finished_at: '',
      duration: '',
      note: '',
    }
  }
  writeState(root, meta, phases, phaseList)
  return envelope(true, {
    state_file: path,
    session_id: sessionId,
    phases: phaseList.length,
  })
}

/**
 * Set one phase's status, timestamps, retry count, and note, then persist.
 * @param root - workspace root.
 * @param phase - phase name.
 * @param status - target status.
 * @param note - optional note to store.
 * @param retryInc - whether to increment retry_count.
 * @returns set envelope.
 */
export function cmdSet(
  root: string,
  phase: string | undefined,
  status: string | undefined,
  note: string | undefined,
  retryInc: boolean,
): JsonRecord {
  if (status === undefined || !VALID_STATUS.includes(status)) {
    return envelope(false, {}, [
      `INVALID_STATUS: ${pyStr(status)}（合法值 ${pyRepr([...VALID_STATUS])}）`,
    ])
  }
  const state = readState(root)
  if (Object.keys(state.phases).length === 0) {
    return envelope(false, {}, ['STATE_NOT_FOUND: 请先执行 prd_state.py init'])
  }
  const row = phase !== undefined ? state.phases[phase] : undefined
  if (phase === undefined || row === undefined) {
    return envelope(false, {}, [`UNKNOWN_PHASE: ${pyStr(phase)}`])
  }
  const meta = state.meta
  const phases = state.phases
  if (status === 'pending' || status === 'running') {
    if (status === 'running' && !row.started_at) row.started_at = nowTimestamp()
    row.finished_at = ''
    row.duration = ''
  }
  if (status === 'done' || status === 'failed' || status === 'escalated') {
    row.finished_at = nowTimestamp()
    row.duration = durationText(row.started_at, row.finished_at)
  }
  row.status = status
  if (retryInc) row.retry_count = pyIntStrict(row.retry_count) + 1
  if (note !== undefined) row.note = note
  meta.updated_at = nowTimestamp()
  writeState(root, meta, phases, Object.keys(phases))
  return envelope(true, {
    phase,
    status,
    retry_count: row.retry_count,
    state_file: join(root, STATE_REL),
  })
}

/**
 * Print one phase's status into the output lines.
 * @param root - workspace root.
 * @param phase - phase name.
 * @param outputLines - sink for the status line.
 * @returns exit code, or an envelope when the phase is unknown (matching the original CLI).
 */
export function cmdGet(
  root: string,
  phase: string,
  outputLines: string[] = [],
): number | JsonRecord {
  const state = readState(root)
  const row = state.phases[phase]
  if (row === undefined) return envelope(false, {}, [`UNKNOWN_PHASE: ${pyStr(phase)}`])
  const status = row.status
  outputLines.push(status)
  return status.length > 0 ? 0 : 1
}

/**
 * Assert that a phase's status is one of the expected values.
 * @param root - workspace root.
 * @param phase - phase name.
 * @param expected - acceptable status values.
 * @returns assertion envelope.
 */
export function cmdAssert(
  root: string,
  phase: string,
  expected: readonly (string | null)[],
): JsonRecord {
  const state = readState(root)
  const row = state.phases[phase]
  const actual = row !== undefined && Object.hasOwn(row, 'status') ? row.status : null
  const ok = expected.includes(actual)
  return envelope(
    ok,
    { phase, expected, actual },
    ok ? [] : [`STATE_ASSERT_FAILED: ${phase} 期望 ${pyRepr(expected)}，实际 ${pyStr(actual)}`],
  )
}

/**
 * Print the full state document into the output lines.
 * @param root - workspace root.
 * @param outputLines - sink for the JSON lines.
 * @returns 0 when phases were parsed, 1 otherwise.
 */
export function cmdShow(root: string, outputLines: string[] = []): number {
  const state = readState(root)
  outputLines.push(prettyJson(state))
  return Object.keys(state.phases).length > 0 ? 0 : 1
}

const STATE_COMMANDS = ['init', 'set', 'get', 'assert', 'show'] as const

/** Model-facing description of the PRD workflow state tool. */
export const description = 'Maintain project/tasks/workflow-prd-state.md mechanically: initialize, '
  + 'set phase status, read or assert a phase, or show the parsed state.'

/** Operation parameters mirroring the original `prd_state.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...STATE_COMMANDS],
    required: true,
    description: 'prd_state subcommand to run.',
  },
  session: {
    type: 'string',
    description: 'Session id (init; defaults to unknown).',
  },
  specId: {
    type: 'string',
    description: 'Spec id override (init).',
  },
  phases: {
    type: 'string',
    description: 'Comma-separated phase names (init; defaults to the full phase list).',
  },
  phase: {
    type: 'string',
    description: 'Phase name (set / get / assert).',
  },
  status: {
    type: 'string',
    description: 'Target status (set) or first expected status (assert).',
  },
  expected: {
    type: 'array',
    items: { type: 'string' },
    description: 'Additional expected statuses (assert; repeatable).',
  },
  note: {
    type: 'string',
    description: 'Phase note (set).',
  },
  retryInc: {
    type: 'boolean',
    description: 'Increment retry_count when setting a phase (set).',
  },
  force: {
    type: 'boolean',
    description: 'Rebuild an existing state file (init).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one prd_state subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and optional structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd)
  const command = cliCommand(args)
  if (!command) return usageFailure('用法: prd_state.py <init|set|get|assert|show> [args]')
  try {
    switch (command) {
      case 'init': {
        const rawPhases = args.phases && args.phases.length > 0
          ? args.phases.split(',')
          : DEFAULT_PHASES
        const phaseList = rawPhases.map(item => item.trim()).filter(item => item.length > 0)
        return envelopeResult(cmdInit(
          root,
          args.session ?? 'unknown',
          args.specId,
          phaseList,
          args.force === true,
        ))
      }
      case 'set': {
        if (args.phase === undefined || args.status === undefined) {
          return usageFailure('用法: prd_state.py set <phase> <status> [--note TEXT] [--retry-inc]')
        }
        return envelopeResult(cmdSet(root, args.phase, args.status, args.note, args.retryInc === true))
      }
      case 'get': {
        if (args.phase === undefined) return usageFailure('用法: prd_state.py get <phase>')
        const lines: string[] = []
        const result = cmdGet(root, args.phase, lines)
        if (typeof result === 'number') {
          return { exitCode: result, output: `${lines.join('\n')}\n` }
        }
        return { exitCode: 1, output: `${pyRepr(result)}\n`, data: result }
      }
      case 'assert': {
        if (args.phase === undefined) {
          return usageFailure('用法: prd_state.py assert <phase> <status> [...]')
        }
        const statuses = [
          ...(args.status !== undefined ? [args.status] : []),
          ...(args.expected ?? []),
        ]
        if (statuses.length === 0) {
          return usageFailure('用法: prd_state.py assert <phase> <status> [...]')
        }
        return envelopeResult(cmdAssert(root, args.phase, statuses))
      }
      case 'show': {
        const lines: string[] = []
        const code = cmdShow(root, lines)
        return { exitCode: code, output: `${lines.join('\n')}\n` }
      }
      default:
        return unknownCommandFailure(command)
    }
  } catch (error) {
    return errorFailure(error)
  }
}

/** Alias of {@link readState} using the original script name. */
export const read_state = readState

/** Alias of {@link writeState} using the original script name. */
export const write_state = writeState

/** Alias of {@link cmdInit} using the original script name. */
export const cmd_init = cmdInit

/** Alias of {@link cmdSet} using the original script name. */
export const cmd_set = cmdSet

/** Alias of {@link cmdGet} using the original script name. */
export const cmd_get = cmdGet

/** Alias of {@link cmdAssert} using the original script name. */
export const cmd_assert = cmdAssert

/** Alias of {@link cmdShow} using the original script name. */
export const cmd_show = cmdShow
