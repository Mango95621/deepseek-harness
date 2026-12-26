/**
 * Converted promote strategy runner: DP-2 tier decision / DP-3 promotion state
 * machine for mapping pairs.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-scaffold/promote-apply
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  isFile,
  isRecord,
  pathExists,
  pyJsonDumps,
  pyStr,
  pyTruthy,
  readText,
  resolveAgainst,
  splitLines,
  type JsonRecord,
} from './helpers.ts'

const TIERS = ['1', '2', '3', '4'] as const
const TIER_NAMES: Record<string, string> = {
  '1': '直接复用',
  '2': '增量复核',
  '3': '差分重生成',
  '4': '全量重生成',
}

/** Model-facing description of the promote state machine. */
export const description = 'Run the promote DP-2/DP-3 state machine: write pending decision '
  + 'skeletons, record decisions, mark promoted pairs via git mv, or report status.'

/** Operation parameters mirroring the original `promote-apply.py` flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    default: '.',
    description: 'Workspace root (defaults to the calling cwd).',
  },
  scope: {
    type: 'string',
    required: true,
    description: 'Scope name (recorded CLI argument).',
  },
  mapping: {
    type: 'string',
    default: '',
    description: 'Only process this mapping pair id (empty = all approved pairs).',
  },
  tpDir: {
    type: 'string',
    required: true,
    description: 'Three asset output directory.',
  },
  extractedDir: {
    type: 'string',
    required: true,
    description: 'field-mapping draft intermediate directory (recorded CLI argument).',
  },
  runtimeDir: {
    type: 'string',
    required: true,
    description: 'Runtime trace directory.',
  },
  pairLedger: {
    type: 'string',
    required: true,
    description: 'Long-term pair ledger path.',
  },
  pairReport: {
    type: 'string',
    required: true,
    description: 'Pair discovery report path.',
  },
  mappingFilter: {
    type: 'string',
    default: '',
    description: 'Alias for --mapping from scope.json.',
  },
  writePending: {
    type: 'boolean',
    description: 'Phase a: write or fill pending decision skeletons.',
  },
  recordDecisions: {
    type: 'boolean',
    description: 'Phase b: record decisions from the decision file.',
  },
  markPromoted: {
    type: 'boolean',
    description: 'Phase c: mark one pair as promoted.',
  },
  pair: {
    type: 'string',
    default: '',
    description: 'Pair id for --mark-promoted.',
  },
  draft: {
    type: 'string',
    default: '',
    description: 'Draft path for --mark-promoted.',
  },
  promotedPath: {
    type: 'string',
    default: '',
    description: 'Promoted path for --mark-promoted.',
  },
  selfcheckJson: {
    type: 'string',
    default: '',
    description: '9-item quality self-check JSON ({ok:true,pairs:[...]}).',
  },
  file: {
    type: 'string',
    default: '',
    description: 'Draft file to promote.',
  },
  lane: {
    type: 'string',
    required: true,
    description: 'Runtime trace output path for this step.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Emit one single-line Python-compatible JSON payload. */
function emit(payload: JsonRecord, exitCode: number): ScriptResult {
  return { exitCode, output: pyJsonDumps(payload), data: payload }
}

/** Current timestamp formatted for audit rows. */
function now(): string {
  return formatDateTime()
}

/** Read JSON from a file, returning default when absent or invalid. */
function readJson(path: string, fallback: unknown): unknown {
  if (!isFile(path)) return fallback
  try {
    return JSON.parse(readText(path, true))
  } catch (_error) {
    return fallback
  }
}

/** Write pretty JSON with a trailing newline. */
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

/** Error class name for a git spawn failure. */
function errorClassName(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') return 'FileNotFoundError'
  if (code === 'EACCES' || code === 'EPERM') return 'PermissionError'
  return error instanceof Error ? error.name : 'OSError'
}

/** Promote one draft via `git mv`, falling back to a plain move. */
function gitMv(src: string, dst: string, cwd: string): JsonRecord {
  mkdirSync(dirname(dst), { recursive: true })
  if (pathExists(dst)) {
    return {
      tool: 'none',
      git_ok: false,
      ok: false,
      message: `升格目标已存在，拒绝覆盖: ${dst}（旧版须作为差分基线保留引用）`,
    }
  }
  let gitError = ''
  try {
    const listed = spawnSync('git', ['ls-files', '--error-unmatch', src], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    })
    if (listed.error !== undefined) {
      gitError = `git 不可用: ${errorClassName(listed.error)}`
    } else {
      if (listed.status !== 0) {
        spawnSync('git', ['add', '-A', '--', src], {
          cwd,
          encoding: 'utf8',
          windowsHide: true,
        })
      }
      const moved = spawnSync('git', ['mv', src, dst], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
      })
      if (moved.error !== undefined) {
        gitError = `git 不可用: ${errorClassName(moved.error)}`
      } else if (moved.status === 0) {
        return { tool: 'git mv', git_ok: true, ok: true }
      } else {
        gitError = (typeof moved.stderr === 'string' ? moved.stderr : '').trim().slice(0, 400)
      }
    }
  } catch (error) {
    gitError = `git 不可用: ${errorClassName(error)}`
  }
  renameSync(src, dst)
  return {
    tool: 'move',
    git_ok: false,
    ok: true,
    git_error: gitError,
    note: '初稿未入库/被 gitignore 挡住，git mv 不可用——已退化为普通移动，**git 历史未留痕**',
  }
}

/**
 * Extract approved pairs from the §4 human confirmation table.
 * @param ledgerText - ledger text input.
 * @returns The result.
 */
export function parseApprovals(ledgerText: string): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const line of splitLines(ledgerText)) {
    const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length < 2) continue
    if (!/^MP-\d{1,4}$/.test(cells[0] ?? '')) continue
    if ((cells[1] ?? '').toLowerCase().startsWith('approved')) {
      out.push({
        pair_id: cells[0],
        comment: cells[2] ?? '',
        decider: cells[3] ?? '',
        at: cells[4] ?? '',
      })
    }
  }
  return out
}

/**
 * Parse one decisions file into normalized DP-2/DP-3 rows.
 * @param decisions - decisions input.
 * @returns The result.
 */
export function parseDecisions(decisions: JsonRecord): JsonRecord[] {
  const rows: JsonRecord[] = []
  const pairs = Array.isArray(decisions['pairs']) ? decisions['pairs'] : []
  for (const raw of pairs) {
    if (!isRecord(raw)) continue
    const tier = pyStr(raw['tier'] || '').trim()
    const approved = Boolean(raw['dp3_approved'])
    const pairId = raw['pair_id']
    rows.push({
      pair_id: pairId === undefined ? null : pairId,
      a: raw['a'] || '',
      b: raw['b'] || '',
      tier: (TIERS as readonly string[]).includes(tier) ? tier : '',
      tier_basis: raw['tier_basis'] || '',
      decider: raw['dp2_decider'] || '',
      at: raw['dp2_at'] || '',
      dp3_approved: approved,
      dp3_decider: raw['dp3_decider'] || '',
      dp3_at: raw['dp3_at'] || '',
      draft: raw['draft'] || '',
      selfcheck_passed: Boolean(raw['selfcheck_passed']),
      promoted_path: raw['promoted_path'] || '',
    })
  }
  return rows
}

/**
 * Run one promote state-machine phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, compact JSON output, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const ws = resolveAgainst(cwd, args.workspaceRoot ?? '.')
    const lanePath = resolve(ws, args.lane)
    const laneValue = readJson(lanePath, {})
    const lane: JsonRecord = isRecord(laneValue) ? laneValue : {}
    if (!Object.hasOwn(lane, 'dp')) lane['dp'] = 'DP-2/DP-3'
    if (!Object.hasOwn(lane, 'pairs')) lane['pairs'] = []
    lane['updated_at'] = now()
    const lanePairs = Array.isArray(lane['pairs']) ? lane['pairs'] : []
    const byId = new Map<string, JsonRecord>()
    for (const pair of lanePairs) {
      if (isRecord(pair) && pyTruthy(pair['pair_id'])) {
        byId.set(pyStr(pair['pair_id']), pair)
      }
    }

    const ledgerPath = resolve(ws, args.pairLedger)
    const reportPath = resolve(ws, args.pairReport)
    const source = isFile(ledgerPath) ? ledgerPath : reportPath
    let approvals = isFile(source) ? parseApprovals(readText(source)) : []
    const want = (args.mapping || args.mappingFilter || '').trim()
    if (want) approvals = approvals.filter(item => item['pair_id'] === want)

    const decisionsPath = resolve(ws, args.runtimeDir, 'mapping-derive-decisions.json')
    const base: JsonRecord = {
      schema: 'sqt-scaffold/derive-decisions/v1',
      generated_at: now(),
      pairs: [],
    }

    if (args.markPromoted === true) {
      if (!args.pair || !args.file) {
        return emit({
          ok: false,
          error: { code: 'BAD_ARGS', message: '--mark-promoted 需要 --pair 与 --file' },
        }, 1)
      }
      const src = resolve(ws, args.file)
      if (!isFile(src)) {
        return emit({
          ok: false,
          error: { code: 'DRAFT_MISSING', message: `待升格初稿不存在: ${src}` },
        }, 1)
      }
      const selfcheckValue = args.selfcheckJson ? readJson(resolve(ws, args.selfcheckJson), {}) : {}
      const selfcheck: JsonRecord = isRecord(selfcheckValue) ? selfcheckValue : {}
      if (args.selfcheckJson && !pyTruthy(selfcheck['ok'])) {
        return emit({
          ok: false,
          error: {
            code: 'SELFCHECK_NOT_PASSED',
            message: '9 项质量自检未通过，不得升格（修正后复检）',
          },
        }, 2)
      }
      const dst = resolve(ws, args.promotedPath || `${args.tpDir}/${basename(src)}`)
      const existing = byId.get(args.pair)
      const row: JsonRecord = existing !== undefined && pyTruthy(existing)
        ? existing
        : { pair_id: args.pair }
      if (!pyTruthy(row['dp3_approved'])) {
        return emit({
          ok: false,
          error: {
            code: 'DP3_NOT_APPROVED',
            message: `${args.pair} 未获 DP-3 批准，禁止升格`,
          },
        }, 2)
      }
      const mv = gitMv(src, dst, cwd)
      row['draft'] = args.draft || args.file
      row['promoted_path'] = dst
      row['promoted_at'] = now()
      row['selfcheck_passed'] = true
      row['promote_tool'] = mv
      byId.set(args.pair, row)
      delete row['error']
      delete row['warning']
      if (!pyTruthy(mv['ok'])) {
        row['promoted'] = false
        row['error'] = pyStr(mv['message']) || '升格工具未生效（git mv 与退化移动均失败）'
        lane['pairs'] = [...byId.values()]
        writeJson(lanePath, lane)
        return emit({
          ok: false,
          phase: 'mark-promoted',
          pair: row,
          lane: lanePath,
          next: '按 error 处置后重跑本相',
        }, 1)
      }
      row['promoted'] = isFile(dst) && !isFile(src)
      if (!row['promoted']) {
        row['error'] = '升格后初稿仍存在（移动未生效）——请人工确认留痕'
      } else if (!mv['git_ok']) {
        row['warning'] = mv['note'] ?? null
      }
      lane['pairs'] = [...byId.values()]
      writeJson(lanePath, lane)
      return emit({
        ok: row['promoted'],
        phase: 'mark-promoted',
        pair: row,
        lane: lanePath,
        next: row['promoted'] ? '对该对完成升格留痕' : '升格未生效，检查 git mv 输出',
      }, row['promoted'] ? 0 : 1)
    }

    if (args.writePending === true) {
      const previous = readJson(decisionsPath, base)
      const previousRecord = isRecord(previous) ? previous : {}
      const previousPairs = Array.isArray(previousRecord['pairs']) ? previousRecord['pairs'] : []
      const existing = new Map<string, JsonRecord>()
      for (const raw of previousPairs) {
        if (isRecord(raw) && pyTruthy(raw['pair_id'])) {
          existing.set(pyStr(raw['pair_id']), raw)
        }
      }
      const rows: JsonRecord[] = []
      for (const approval of approvals) {
        const id = pyStr(approval['pair_id'])
        const old = existing.get(id) ?? {}
        const row: JsonRecord = {
          tier: Object.hasOwn(old, 'tier') ? old['tier'] : '',
          tier_basis: Object.hasOwn(old, 'tier_basis') ? old['tier_basis'] : '',
          dp2_decider: Object.hasOwn(old, 'dp2_decider') ? old['dp2_decider'] : '',
          dp2_at: Object.hasOwn(old, 'dp2_at') ? old['dp2_at'] : '',
          dp3_approved: Object.hasOwn(old, 'dp3_approved') ? old['dp3_approved'] : '',
          dp3_decider: Object.hasOwn(old, 'dp3_decider') ? old['dp3_decider'] : '',
          dp3_at: Object.hasOwn(old, 'dp3_at') ? old['dp3_at'] : '',
          pair_id: approval['pair_id'],
          a: Object.hasOwn(approval, 'a') ? approval['a'] : '',
          b: Object.hasOwn(approval, 'b') ? approval['b'] : '',
          tier_options: { 1: TIER_NAMES['1'], 2: TIER_NAMES['2'], 3: TIER_NAMES['3'], 4: TIER_NAMES['4'] },
          draft: Object.hasOwn(old, 'draft') ? old['draft'] : '',
          selfcheck_passed: Object.hasOwn(old, 'selfcheck_passed') ? old['selfcheck_passed'] : false,
        }
        rows.push(row)
      }
      const doc: JsonRecord = {
        ...base,
        pairs: rows,
        note: '逐对填写 tier（1 直接复用 / 2 增量复核 / 3 差分重生成 / 4 全量重生成）'
          + '与 dp3_approved 后重入本步；档①不生成文档，档②③④进入生成 + 9 项自检 + DP-3 升格。',
      }
      writeJson(decisionsPath, doc)
      lane['decisions_file'] = decisionsPath
      lane['approved_pairs'] = approvals.map(approval => approval['pair_id'])
      const pendingWrite = rows.filter(row => !pyTruthy(row['tier'])).map(row => row['pair_id'])
      lane['pending_write'] = pendingWrite
      lane['state'] = pendingWrite.length > 0 ? 'awaiting-dp2' : 'decisions-present'
      writeJson(lanePath, lane)
      const rc = pendingWrite.length > 0 ? 2 : 0
      return emit({
        ok: true,
        phase: 'write-pending',
        approved_count: approvals.length,
        pending_count: pendingWrite.length,
        decisions_file: decisionsPath,
        lane: lanePath,
        rc_semantics: '2 = 停止等待用户逐对选档（DP-2），不得替用户选档',
      }, rc)
    }

    if (args.recordDecisions === true) {
      const decisionsValue = readJson(decisionsPath, base)
      const decisions: JsonRecord = isRecord(decisionsValue) ? decisionsValue : base
      const rows = parseDecisions(decisions)
      if (rows.length === 0) {
        return emit({
          ok: false,
          error: {
            code: 'DECISIONS_MISSING',
            message: `裁决件不存在或为空: ${decisionsPath}（先跑 --write-pending）`,
          },
        }, 2)
      }
      const undecided = rows.filter(row => !pyTruthy(row['tier'])).map(row => row['pair_id'])
      const pendingDp3 = rows.filter(
        row => (row['tier'] === '3' || row['tier'] === '4') && !pyTruthy(row['dp3_approved']),
      ).map(row => row['pair_id'])
      const reuse = rows.filter(row => row['tier'] === '1')
      lane['pairs'] = rows.map((row) => {
        const existingRow = byId.get(pyStr(row['pair_id'])) ?? {}
        const filtered: JsonRecord = {}
        for (const [key, value] of Object.entries(row)) {
          if (pyTruthy(value)) filtered[key] = value
        }
        return { ...existingRow, ...filtered }
      })
      lane['state'] = undecided.length > 0
        ? 'awaiting-dp2'
        : pendingDp3.length > 0
          ? 'awaiting-dp3'
          : 'closed'
      lane['reuse_registered'] = reuse.map(row => ({
        pair_id: row['pair_id'],
        tier: '1',
        action: '不生成；登记复用结论与依据',
      }))
      const pendingWrite = [...undecided, ...pendingDp3]
      lane['pending_write'] = pendingWrite
      writeJson(lanePath, lane)
      const rc = pendingWrite.length > 0 ? 2 : 0
      return emit({
        ok: true,
        phase: 'record-decisions',
        pair_count: rows.length,
        tier1_reuse: reuse.map(row => row['pair_id']),
        tier2_recheck: rows.filter(row => row['tier'] === '2').map(row => row['pair_id']),
        tier3_diff: rows.filter(row => row['tier'] === '3').map(row => row['pair_id']),
        tier4_full: rows.filter(row => row['tier'] === '4').map(row => row['pair_id']),
        pending: lane['pending_write'],
        lane: lanePath,
        rc_semantics: '2 = 档位未填或 DP-3 未批 → 停止等待人工裁决',
      }, rc)
    }

    return emit({
      ok: true,
      phase: 'status',
      approved_pairs: approvals.map(approval => approval['pair_id']),
      lane: lanePath,
      state: Object.hasOwn(lane, 'state') ? lane['state'] : 'not-started',
      pairs: lane['pairs'] || [],
      ledger: ledgerPath,
      next: approvals.length === 0
        ? '无获批对 → 回 mapping-discovery 完成 DP-1'
        : '有获批对 → --write-pending 产出裁决件骨架',
    }, 0)
  } catch (error) {
    const payload = { ok: false, error: { code: 'UNEXPECTED_ERROR', message: errorMessage(error) } }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
}
