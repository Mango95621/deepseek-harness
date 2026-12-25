/**
 * Compute the deterministic SQT-TP weighted scorecard from gate and CHK facts.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/score-weighted
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  emitJson,
  formatDateTime,
  isRecord,
  pyFloat,
  pyRound,
  pyText,
  pyTruthy,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

const GATE_DEDUCT = 40
const CHK_DEDUCT: Record<string, number> = { Major: 40, Minor: 10 }
const GATE_WEIGHT = 0.5
const CHK_WEIGHT = 0.5
const BAND_APPROVED = 90
const BAND_CONDITIONAL = 80

/** Model-facing description of the SQT-TP weighted scoring engine. */
export const description = 'Score a gate report plus optional CHK facts into the deterministic '
  + '100-point SQT-TP scorecard and write the markdown card.'

/** Operation parameters mirroring the original `score-weighted.py` CLI flags. */
export const parameters = {
  gate: {
    type: 'string',
    required: true,
    description: 'GATE reconciliation report JSON path (gate-sqt_strategy-*.json).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Scorecard markdown output path.',
  },
  facts: {
    type: 'string',
    description: 'Optional CHK facts-{spec_id}.json path.',
  },
  specId: {
    type: 'string',
    description: 'Optional spec id override (defaults to the gate JSON).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a UTF-8-sig JSON file, reporting readable and parse failures. */
function loadJson(
  path: string | undefined,
  name: string,
  cwd: string,
): { value: JsonRecord | null; error: string | null } {
  if (path === undefined || path.length === 0 || !existsSync(resolve(cwd, path))) {
    return { value: null, error: `${name} 不可读: ${path ?? 'None'}` }
  }
  try {
    const text = readFileSync(resolve(cwd, path), 'utf8').replace(/^\uFEFF/, '')
    const parsed: unknown = JSON.parse(text)
    return { value: isRecord(parsed) ? parsed : {}, error: null }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { value: null, error: `${name} 解析失败: ${path}（${message}）` }
  }
}

/** Score the GATE section. */
function gateScore(gateJson: JsonRecord): { score: number | null; gates: JsonRecord[]; fail: number } {
  const gatesRaw = gateJson.gates
  const gates: JsonRecord[] = Array.isArray(gatesRaw)
    ? gatesRaw.map(item => (isRecord(item) ? item : {}))
    : []
  let total = 0
  let scored = 0
  for (const gate of gates) {
    if (pyTruthy(gate.na)) continue
    scored += 1
    if (pyTruthy(gate.passed)) total += 100
    else total += Math.max(0, 100 - GATE_DEDUCT)
  }
  const fail = gates.filter(gate => !pyTruthy(gate.passed) && !pyTruthy(gate.na)).length
  if (scored === 0) return { score: null, gates, fail: 0 }
  return { score: pyRound(total / scored, 1), gates, fail }
}

/** Score the CHK section. */
function chkScore(facts: JsonRecord | null): {
  score: number | null
  chks: JsonRecord
  dev: number
} {
  const chksRaw = facts !== null ? facts.chks : undefined
  const chks: JsonRecord = isRecord(chksRaw) ? chksRaw : {}
  if (Object.keys(chks).length === 0) return { score: null, chks, dev: 0 }
  let total = 0
  let scored = 0
  let devCount = 0
  for (const cRaw of Object.values(chks)) {
    const c: JsonRecord = isRecord(cRaw) ? cRaw : {}
    const verdict = Object.hasOwn(c, 'verdict') ? c.verdict : 'pass'
    if (verdict === 'na') continue
    scored += 1
    if (verdict === 'pass') {
      total += 100
    } else {
      devCount += 1
      const sev = Object.hasOwn(c, 'severity') ? c.severity : 'Major'
      const deduct = typeof sev === 'string' && Object.hasOwn(CHK_DEDUCT, sev)
        ? (CHK_DEDUCT[sev] ?? 40)
        : 40
      total += Math.max(0, 100 - deduct)
    }
  }
  if (scored === 0) return { score: null, chks, dev: 0 }
  return { score: pyRound(total / scored, 1), chks, dev: devCount }
}

/**
 * Run the SQT-TP weighted scoring engine.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const gateLoaded = loadJson(args.gate, 'GATE 报告', ctx.cwd)
  if (gateLoaded.error !== null || gateLoaded.value === null) {
    return emitJson({ ok: false, error: 'gate_unreadable', detail: gateLoaded.error }, true, 2)
  }
  const gateJson = gateLoaded.value
  let facts: JsonRecord | null = null
  if (args.facts !== undefined && args.facts.length > 0) {
    const factsLoaded = loadJson(args.facts, 'facts.json', ctx.cwd)
    if (factsLoaded.error !== null || factsLoaded.value === null) {
      return emitJson({ ok: false, error: 'facts_unreadable', detail: factsLoaded.error }, true, 2)
    }
    facts = factsLoaded.value
  }

  const specId = args.specId
    || (Object.hasOwn(gateJson, 'spec_id') ? gateJson.spec_id : '?')
  const version = Object.hasOwn(gateJson, 'checklist_version') ? gateJson.checklist_version : '?'
  const mode = Object.hasOwn(gateJson, 'mode') ? gateJson.mode : '全量模式'

  const gate = gateScore(gateJson)
  const chk = chkScore(facts)

  let totalWeight = 0
  let weighted = 0
  if (gate.score !== null) {
    totalWeight += GATE_WEIGHT
    weighted += gate.score * GATE_WEIGHT
  }
  if (chk.score !== null) {
    totalWeight += CHK_WEIGHT
    weighted += chk.score * CHK_WEIGHT
  }
  const total = totalWeight !== 0 ? pyRound(weighted / totalWeight, 1) : null

  let majorDev = 0
  for (const cRaw of Object.values(chk.chks)) {
    const c: JsonRecord = isRecord(cRaw) ? cRaw : {}
    if (c.verdict === 'deviation' && c.severity === 'Major') majorDev += 1
  }
  const gateLocked = gate.fail > 0 || majorDev > 0
  let band: string
  if (total === null) {
    band = '未评分（无已评分板块）'
  } else if (total >= BAND_APPROVED && !gateLocked) {
    band = 'approved（≥90，可放行）'
  } else if (total >= BAND_CONDITIONAL && !gateLocked) {
    band = 'conditional（80~89，附条件）'
  } else {
    band = 'rejected（门控锁：存在 GATE fail 或 Major 偏离未关闭，即使总分达标）'
  }

  const gateNa = gate.gates.filter(item => pyTruthy(item.na)).length
  const out: string[] = []
  out.push(`# SQT-TP 审查评分卡 — ${pyText(specId)}`)
  out.push('')
  out.push(
    '> 评分口径：总分 100；GATE 板块 ×0.5 + CHK 板块 ×0.5；板块内 na 剔除归一；'
    + `GATE fail 扣 ${GATE_DEDUCT} / CHK Major 扣 ${CHK_DEDUCT.Major} / Minor 扣 ${CHK_DEDUCT.Minor}。`,
  )
  out.push(
    '> 引擎：score/weighted run.py（确定性，无 LLM，同输入必同输出）｜ '
    + `检查单 v${pyText(version)}｜ 运行模式 ${pyText(mode)}｜ CHK facts：`
    + `${pyTruthy(facts) ? 'facts.json' : '未提供（仅 GATE 机械分）'}`,
  )
  out.push('')
  out.push('| 板块 | 板块分(0~100) | 总分贡献 | 明细 |')
  out.push('|------|--------------|---------|------|')
  if (gate.score !== null) {
    out.push(
      `| **GATE 机械门禁**（10 项） | **${pyFloat(gate.score)}** | `
      + `${pyFloat(pyRound(gate.score * GATE_WEIGHT, 1))} | `
      + `fail ${gate.fail} 项 / na ${gateNa} 项 |`,
    )
  } else {
    out.push('| **GATE 机械门禁**（10 项） | N/A（全部 na） | — | — |')
  }
  if (chk.score !== null) {
    out.push(
      `| **CHK 检查单**（${Object.keys(chk.chks).length} 项） | **${pyFloat(chk.score)}** | `
      + `${pyFloat(pyRound(chk.score * CHK_WEIGHT, 1))} | `
      + `deviation ${chk.dev} 项（Major ${majorDev}） |`,
    )
  } else {
    out.push('| **CHK 检查单**（18 项） | N/A（facts.json 未提供） | — | — |')
  }
  out.push(`| **总分** | **${total === null ? 'None' : pyFloat(total)}** | **100** | — |`)
  out.push('')
  out.push(`**分档：${band}**`)
  if (gateLocked) {
    out.push('')
    out.push(
      '> ⚠️ **门控锁**：存在 GATE fail 或 Major CHK 偏离未关闭。评分卡为健康画像，'
      + '**门控管放行**——即使总分 ≥80 亦判 rejected，须关闭门控项后重审。',
    )
  }
  out.push('')
  out.push('### GATE 明细（来源 gate-*.json，确定性）')
  out.push('')
  out.push('| GATE | 结果 | 扣分 | 覆盖 CHK |')
  out.push('|------|------|------|---------|')
  for (const item of gate.gates) {
    let status: string
    let deduct: string
    if (pyTruthy(item.na)) {
      status = 'NA'
      deduct = '—'
    } else if (pyTruthy(item.passed)) {
      status = 'PASS'
      deduct = '0'
    } else {
      status = 'FAIL'
      deduct = String(GATE_DEDUCT)
    }
    const covers = Object.hasOwn(item, 'covers') ? pyText(item.covers) : ''
    out.push(`| ${pyText(item.id)} | ${status} | ${deduct} | ${covers} |`)
  }
  out.push('')
  if (pyTruthy(facts) && Object.keys(chk.chks).length > 0) {
    out.push('### CHK 明细（来源 facts-{spec_id}.json，审查过程判定）')
    out.push('')
    out.push('| CHK | 判定 | 严重度 | 扣分 |')
    out.push('|-----|------|--------|------|')
    const sorted = Object.entries(chk.chks).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    for (const [cid, cRaw] of sorted) {
      const c: JsonRecord = isRecord(cRaw) ? cRaw : {}
      const verdict = Object.hasOwn(c, 'verdict') ? c.verdict : 'pass'
      const sev = Object.hasOwn(c, 'severity') ? c.severity : 'Major'
      let deduct: string
      if (verdict === 'na') deduct = '—'
      else if (verdict === 'pass') deduct = '0'
      else {
        const key = typeof sev === 'string' ? sev : ''
        deduct = String(Object.hasOwn(CHK_DEDUCT, key) ? (CHK_DEDUCT[key] ?? 40) : 40)
      }
      const sevText = verdict === 'deviation' ? pyText(sev) : '—'
      out.push(`| ${cid} | ${pyText(verdict)} | ${sevText} | ${deduct} |`)
    }
    out.push('')
  }
  out.push(
    '> **门控说明**：评分卡为健康画像（跨版本横向可比）；放行仍以 GATE fail / '
    + 'Major CHK 偏离关闭为准（任一未关闭即 rejected，即使总分 ≥90）。',
  )

  const card = out.join('\n')
  const outAbs = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, card, 'utf8')

  return emitJson({
    ok: true,
    spec_id: specId,
    checklist_version: version,
    mode,
    scorecard: normalize(args.out),
    counts: {
      gate_score: gate.score,
      gate_fail: gate.fail,
      gate_na: gateNa,
      chk_score: chk.score,
      chk_deviation: chk.dev,
      chk_major: majorDev,
      total,
    },
    gate_locked: gateLocked,
    band,
    scored_at: formatDateTime(new Date()),
  }, true, 0)
}
