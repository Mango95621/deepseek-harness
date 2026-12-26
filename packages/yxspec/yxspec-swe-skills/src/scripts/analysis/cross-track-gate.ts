/**
 * Dual-track (mcu/mpu) SW-SRS ownership consistency gate (X1-X4, W1-W2).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/cross-track-gate
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const HEAD_RE = /^#### SW-SRS-\S*?-(mcu|mpu)-(SWR-(?:FUN|IF)-\d{4})：(.*)$/
const REQ_RE = /REQ-[A-Z]-\d+/g
const OWNER_RE = /【跨轨裁决】本条职责归(MCU|MPU)轨 SW-SRS-\S*?-(mcu|mpu)-(SWR-(?:FUN|IF)-\d{4})/
const TITLE_CROSS_RE = /\[跨轨归属 (MCU|MPU) 轨承载，本轨无需实现\]/
const NOT_IMPL = '无需实现]'
const MARK_COMMERCIAL = '项目级商业指标'
const MARK_PRDMIS = 'PRD描述与实际需求不符'
const PENDING = '待对侧派生'

/** One SWR entry parsed from an SRS document. */
export interface SrsEntry {
  /** SWR title text. */
  title: string
  /** Raw 约束条件 line. */
  constraint: string
  /** Sorted unique PRD requirement ids cited in 上层追溯. */
  reqs: string[]
}

/** Parsed SRS entries keyed by SWR id. */
export type SrsMap = Record<string, Record<string, SrsEntry>>

/** One finding emitted by the gate. */
export type GateFinding = Record<string, unknown>

/** Gate result payload. */
export interface CrossTrackResult {
  ok: boolean
  stats: Record<string, {
    swr: number
    marked: number
    cross: number
    commercial: number
    prd_mismatch: number
  }>
  dup_req_count: number
  fail: GateFinding[]
  warn: GateFinding[]
  dup_reqs: Array<{ req: string; claims: Record<string, string[]> }>
}

/** Model-facing description of the cross-track gate. */
export const description = 'Check mcu/mpu SW-SRS cross-track ownership markers (X1-X4) and '
  + 'shared PRD claims (W1-W2); emit a JSON report and exit 1 on failures.'

/** Operation parameters mirroring the original `cross_track_gate.py` CLI flags. */
export const parameters = {
  srsMcu: {
    type: 'string',
    required: true,
    description: 'Path to the MCU SW-SRS document.',
  },
  srsMpu: {
    type: 'string',
    required: true,
    description: 'Path to the MPU SW-SRS document.',
  },
  out: {
    type: 'string',
    description: 'Optional JSON output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Parse one SRS document into SWR entries.
 * @param path - SRS file path.
 * @param cwd - workspace root for relative paths.
 * @returns entries keyed by SWR id.
 */
export function parseSrs(path: string, cwd = '.'): Record<string, SrsEntry> {
  const lines = readFileSync(resolve(cwd, path), 'utf8').split('\n')
  const out: Record<string, SrsEntry> = {}
  let index = 0
  while (index < lines.length) {
    const match = HEAD_RE.exec(lines[index] ?? '')
    if (!match) {
      index += 1
      continue
    }
    const sid = match[2] ?? ''
    const title = match[3] ?? ''
    let end = index + 1
    while (end < lines.length
      && !(lines[end] ?? '').startsWith('#### ')
      && !(lines[end] ?? '').startsWith('## ')) {
      end += 1
    }
    const block = lines.slice(index, end)
    const cons = block.find(line => line.startsWith('- **约束条件**:')) ?? ''
    const trace = block.find(line => line.startsWith('- **上层追溯**:')) ?? ''
    const reqs = [...new Set(trace.match(REQ_RE) ?? [])].sort()
    out[sid] = { title, constraint: cons, reqs }
    index = end
  }
  return out
}

/**
 * Evaluate the cross-track consistency rules.
 * @param srs - parsed SRS maps keyed by track.
 * @returns gate result.
 */
export function check(srs: SrsMap): CrossTrackResult {
  const fail: GateFinding[] = []
  const warn: GateFinding[] = []
  const stats: CrossTrackResult['stats'] = {}
  for (const [track, entries] of Object.entries(srs)) {
    stats[track] = {
      swr: Object.keys(entries).length,
      marked: 0,
      cross: 0,
      commercial: 0,
      prd_mismatch: 0,
    }
  }
  for (const [track, entries] of Object.entries(srs)) {
    const stat = stats[track]
    if (stat === undefined) continue
    for (const [sid, entry] of Object.entries(entries)) {
      if (!entry.title.includes(NOT_IMPL)) continue
      stat.marked += 1
      if (entry.title.includes(MARK_COMMERCIAL)) {
        stat.commercial += 1
        continue
      }
      if (entry.title.includes(MARK_PRDMIS)) {
        stat.prd_mismatch += 1
        continue
      }
      const titleMatch = TITLE_CROSS_RE.exec(entry.title)
      if (!titleMatch) {
        fail.push({
          rule: 'X3',
          track,
          swr: sid,
          detail: '「无需实现]」标记无法识别（须为跨轨 / 项目级商业指标 / PRD 不符之一）',
        })
        continue
      }
      stat.cross += 1
      const ownerTrack = (titleMatch[1] ?? '').toLowerCase()
      if (ownerTrack === track) {
        fail.push({ rule: 'X2', track, swr: sid, detail: '跨轨标记指向本轨自身' })
        continue
      }
      const ownerMatch = OWNER_RE.exec(entry.constraint)
      if (!ownerMatch) {
        if (entry.constraint.includes(PENDING)) {
          warn.push({
            rule: 'W2',
            track,
            swr: sid,
            detail: `裁决指向待对侧（${ownerTrack}）派生`,
          })
        } else {
          fail.push({
            rule: 'X1',
            track,
            swr: sid,
            detail: '缺【跨轨裁决】指向（应为「本条职责归X轨 SW-SRS-…-x-SWR-<ID>」）',
          })
        }
        continue
      }
      const label = (ownerMatch[1] ?? '').toLowerCase()
      const refTrack = ownerMatch[2] ?? ''
      const refId = ownerMatch[3] ?? ''
      if (label !== ownerTrack || refTrack !== ownerTrack) {
        fail.push({
          rule: 'X2',
          track,
          swr: sid,
          detail: `标题标记归${ownerTrack}轨，但约束条件指向${label}/${refTrack}轨`,
        })
        continue
      }
      const owner = srs[ownerTrack]?.[refId]
      if (owner === undefined) {
        fail.push({
          rule: 'X1',
          track,
          swr: sid,
          detail: `裁决指向 ${ownerTrack}轨 ${refId} 在对侧 SRS 中不存在`,
        })
      } else if (owner.title.includes(NOT_IMPL)) {
        fail.push({
          rule: 'X1',
          track,
          swr: sid,
          detail: `裁决指向 ${ownerTrack}轨 ${refId} 本身被标记为越侧（owner 不得也是越侧）`,
        })
      }
    }
  }

  const claims = new Map<string, Map<string, string[]>>()
  for (const [track, entries] of Object.entries(srs)) {
    for (const [sid, entry] of Object.entries(entries)) {
      if (entry.title.includes(NOT_IMPL)) continue
      for (const req of entry.reqs) {
        const byTrack = claims.get(req) ?? new Map<string, string[]>()
        claims.set(req, byTrack)
        const ids = byTrack.get(track) ?? []
        byTrack.set(track, ids)
        ids.push(sid)
      }
    }
  }
  const dups = new Map<string, Map<string, string[]>>()
  for (const [req, byTrack] of claims) {
    if (byTrack.size >= 2) dups.set(req, byTrack)
  }
  const dupReqs: CrossTrackResult['dup_reqs'] = []
  for (const req of [...dups.keys()].sort()) {
    const byTrack = dups.get(req)
    if (byTrack === undefined) continue
    const claimMap: Record<string, string[]> = {}
    for (const [track, ids] of byTrack) claimMap[track] = [...ids].sort().slice(0, 8)
    dupReqs.push({ req, claims: claimMap })
  }
  if (dups.size > 0) {
    warn.push({
      rule: 'W1',
      dup_req_count: dups.size,
      detail: `两轨未标记 SWR 同时追溯同一 PRD-ID（共 ${dups.size} 个），逐条明细见 dup_reqs；`
        + '请确认为双轨分工（约束条件写明「双轨分工」）或补越侧标记',
    })
  }

  return {
    ok: fail.length === 0,
    stats,
    dup_req_count: dups.size,
    fail,
    warn,
    dup_reqs: dupReqs,
  }
}

/**
 * Run the cross-track gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON report (plus stderr line on failure), and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const srs: SrsMap = {
      mcu: parseSrs(args.srsMcu, ctx.cwd),
      mpu: parseSrs(args.srsMpu, ctx.cwd),
    }
    const res = check(srs)
    const text = JSON.stringify(res, null, 2)
    if (args.out) {
      const outPath = resolve(ctx.cwd, args.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, text, 'utf8')
    }
    if (res.fail.length > 0) {
      return {
        exitCode: 1,
        output: `${text}\n[cross-track] FAIL ${res.fail.length} 项（详见 fail 列表）`,
        data: res,
      }
    }
    return { exitCode: 0, output: text, data: res }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
