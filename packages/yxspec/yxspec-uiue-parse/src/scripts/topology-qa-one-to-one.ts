/**
 * Drive the UIUE topology check: run the read-only probe, derive the move
 * list, and optionally apply the moves over CDP.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/topology-qa-one-to-one
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import { run as runTopoCheck } from './mg-topo-check.ts'
import { run as runTopoFix } from './mg-topo-fix.ts'

const EXIT_OK = 0
const EXIT_PROBE = 2
const EXIT_APPLY = 3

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

/** One derived screen move. */
interface Move {
  qb: unknown
  qbId: unknown
  fromQa: unknown
  toQa: unknown
  reason: 'orphan' | 'position_mismatch'
}

/**
 * Derive the move list from the probe output: only a `qb_` whose geometric
 * domain host is unique and differs from its ancestor host is movable.
 * @param topo - probe output.
 * @returns derived moves.
 */
function buildMoves(topo: Record<string, unknown>): Move[] {
  const moves: Move[] = []
  const qbs = Array.isArray(topo.qb) ? topo.qb : []
  for (const raw of qbs) {
    if (!isRecord(raw)) continue
    const geo = Array.isArray(raw.geometricQa) ? raw.geometricQa : []
    const anc = raw.ancestorQa
    if (geo.length === 1 && geo[0] !== anc) {
      moves.push({
        qb: raw.name,
        qbId: raw.id,
        fromQa: anc,
        toQa: geo[0],
        reason: anc ? 'position_mismatch' : 'orphan',
      })
    }
  }
  return moves
}

/** Model-facing description of the topology check. */
export const description = 'Run the read-only MasterGo topology probe, derive the screen move list, '
  + 'and optionally apply the moves over CDP when explicitly authorised.'

/** Operation parameters mirroring the original `topology-qa-one-to-one.py` CLI flags. */
export const parameters = {
  topology: {
    type: 'string',
    required: true,
    description: 'Path of the topology.json probe output.',
  },
  moves: {
    type: 'string',
    required: true,
    description: 'Path of the move-list output written when the topology is not one-to-one.',
  },
  cdpPort: {
    type: 'number',
    required: true,
    description: 'CDP debugging port of the browser hosting the MasterGo file.',
  },
  apply: {
    type: 'boolean',
    description: 'Apply the moves; requires an editable plugin mode and the user\'s explicit authorisation.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the topology driver.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const cdp = String(args.cdpPort)
  const probe = await runTopoCheck({ out: args.topology, cdp }, ctx)
  lines.push(...probe.output.split('\n').filter(line => line.length > 0))
  if (probe.exitCode !== 0) {
    lines.push(`[topology] 探针失败 rc=${probe.exitCode}（CDP ${cdp} 不可达 / 无 /file/ 页 / mg 未定义）`)
    return { exitCode: EXIT_PROBE, output: lines.join('\n') }
  }

  const topologyPath = resolve(ctx.cwd, args.topology)
  let topoRaw: unknown
  try {
    topoRaw = JSON.parse(readFileSync(topologyPath, 'utf8'))
  } catch (error) {
    lines.push(`[topology] topology.json 不可解析: ${error instanceof Error ? error.message : String(error)}`)
    return { exitCode: EXIT_PROBE, output: lines.join('\n') }
  }
  if (!isRecord(topoRaw)) {
    lines.push('[topology] topology.json 不可解析: not an object')
    return { exitCode: EXIT_PROBE, output: lines.join('\n') }
  }
  const topo = topoRaw
  const stats = isRecord(topo.stats) ? topo.stats : {}
  const domainsQa = Number(stats.qa ?? 0) || 0
  const moves = buildMoves(topo)
  const oneToOne = moves.length === 0
    && !stats.orphanQb && !stats.qaOverlaps && !stats.dupQaNames
  const movesPath = resolve(ctx.cwd, args.moves)
  if (moves.length > 0) {
    mkdirSync(resolve(movesPath, '..'), { recursive: true })
    writeFileSync(movesPath, JSON.stringify({ moves, generated_at: now() }, null, 1), 'utf8')
  }

  let applied: string | null = null
  if (args.apply === true) {
    if (moves.length === 0) {
      applied = 'no-moves'
    } else {
      const fix = await runTopoFix({ moves: args.moves, cdp, apply: true }, ctx)
      lines.push(...fix.output.split('\n').filter(line => line.length > 0))
      applied = fix.exitCode === 0 ? 'ok' : `failed rc=${fix.exitCode}`
      if (fix.exitCode !== 0) {
        const payload = {
          ok: false,
          rc: EXIT_APPLY,
          counts: stats,
          apply: applied,
          moves: moves.length,
          hint: '插件处于只读模式（mg.mode === \'snippetgen\'）？'
            + '关掉 DevMode / 代码片段面板并运行有编辑权限的插件后重试',
        }
        lines.push(args.json === true ? JSON.stringify(payload, null, 1) : String(payload))
        return { exitCode: EXIT_APPLY, output: lines.join('\n'), data: payload }
      }
    }
  }

  const payload = {
    ok: true,
    rc: EXIT_OK,
    counts: {
      qa: domainsQa,
      qb: stats.qb,
      orphanQb: stats.orphanQb,
      mismatchQb: stats.mismatchQb,
      qaOverlaps: stats.qaOverlaps,
      dupQaNames: stats.dupQaNames,
      moves: moves.length,
    },
    one_to_one: Boolean(oneToOne),
    moves_file: moves.length > 0 ? movesPath : '',
    apply: applied,
    checked_at: now(),
  }
  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    lines.push(`[topology] qa_ ${domainsQa} / qb_ ${String(stats.qb)} / 迁移条目 ${moves.length} / `
      + `1:1=${String(oneToOne)}`)
  }
  if (moves.length > 0) {
    lines.push(`[topology] 非 1:1：搬迁清单已落 ${movesPath}（${moves.length} 条）——交设计侧决定是否 `
      + '`apply: true`（需可写模式 + 用户授权）；本步不阻断导出')
  }
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}
