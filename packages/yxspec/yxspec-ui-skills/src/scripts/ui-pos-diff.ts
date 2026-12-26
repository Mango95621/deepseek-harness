/**
 * Compare a ui-autotune position spec against detected positions and emit a
 * deviations JSON payload plus a Markdown report.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/ui-pos-diff
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const USAGE = 'usage: ui_pos_diff.py [-h] --spec FILE --detected FILE [--tol TOL] [--out FILE] [--md FILE]'

type JsonRecord = Record<string, unknown>

/** A 2D point in screen pixels. */
interface Point {
  x: number
  y: number
}

/** Model-facing description of the deviation analysis. */
export const description = 'Compare a position spec with detected positions and report '
  + 'OK / SHIFTED / MISSING / IDENTITY_MISMATCH / IDENTITY_DUP deviations plus a Markdown report.'

/** Operation parameters mirroring the original `ui_pos_diff.py` CLI flags. */
export const parameters = {
  spec: {
    type: 'string',
    required: true,
    description: 'Position spec JSON.',
  },
  detected: {
    type: 'string',
    required: true,
    description: 'Detected positions JSON from ui-pos-detect.',
  },
  tol: {
    type: 'number',
    default: 8,
    description: 'Anchor tolerance in pixels for SHIFTED; defaults to 8.',
  },
  out: {
    type: 'string',
    description: 'Output deviations JSON path; printed to stdout when omitted.',
  },
  md: {
    type: 'string',
    description: 'Output Markdown report path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Read a numeric field, or fall back when absent. */
function numberField(record: JsonRecord, key: string, fallback: number): number {
  if (!Object.hasOwn(record, key)) return fallback
  const value = record[key]
  return typeof value === 'number' ? value : fallback
}

/** Read an own field with a Python `dict.get` fallback. */
function getOwn(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Python-style `str()` for interpolated scalar values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return JSON.stringify(value)
}

/** Python-style `str(float)` so integer-valued floats keep a `.0` suffix. */
function pyFloatStr(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (Object.is(value, -0)) return '-0.0'
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/** Round to a fixed number of decimals using half-even at exact ties. */
function roundToDigits(value: number, digits: number): number {
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  if (Math.abs(diff - 0.5) < 1e-9) return (floor % 2 === 0 ? floor : floor + 1) / factor
  return Math.round(scaled) / factor
}

/** Format a number with zero decimals like Python `f"{value:.0f}"`. */
function formatFixed0(value: number): string {
  const floor = Math.floor(value)
  const diff = value - floor
  let rounded: number
  if (diff < 0.5) rounded = floor
  else if (diff > 0.5) rounded = floor + 1
  else rounded = floor % 2 === 0 ? floor : floor + 1
  if (rounded === 0 && (value < 0 || Object.is(value, -0))) return '-0'
  return String(rounded)
}

/** Format a number with an explicit sign and zero decimals like `f"{value:+.0f}"`. */
function formatSigned0(value: number): string {
  const negative = value < 0 || Object.is(value, -0)
  return `${negative ? '-' : '+'}${formatFixed0(Math.abs(value))}`
}

/** Directory-qualified image tail after `/rodata/img/` (or `/img/`). */
function srcTail(src: string): string {
  const rodata = /(?:^|\/)rodata\/img\/(.+)$/.exec(src)
  if (rodata) return rodata[1] ?? ''
  const img = /\/img\/(.+)$/.exec(src)
  if (img) return img[1] ?? ''
  return src
}

/** Comparison point for a box: top-left corner, or centre when anchored center. */
function anchorPt(box: JsonRecord, anchor: unknown): Point {
  if (anchor === 'center') {
    return {
      x: numberField(box, 'x', 0) + numberField(box, 'w', 0) / 2.0,
      y: numberField(box, 'y', 0) + numberField(box, 'h', 0) / 2.0,
    }
  }
  return { x: numberField(box, 'x', 0), y: numberField(box, 'y', 0) }
}

/**
 * Run the deviation analysis.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation for the run.
 * @returns exit code, printed lines, and the deviations payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  const missing: string[] = []
  if (isMissing(args.spec)) missing.push('--spec')
  if (isMissing(args.detected)) missing.push('--detected')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: `${USAGE}\nui_pos_diff.py: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }
  try {
    const specParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.spec), 'utf8'))
    if (!isRecord(specParsed)) throw new Error('spec 必须是含 elements 数组的 JSON 对象')
    const specElementsRaw = specParsed.elements
    if (!Array.isArray(specElementsRaw)) throw new Error('spec 必须是含 elements 数组的 JSON 对象')
    const spec = specParsed
    const specElements: unknown[] = specElementsRaw
    const detParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.detected), 'utf8'))
    if (!isRecord(detParsed)) throw new Error('detected 必须是含 detected 数组的 JSON 对象')
    const detEntriesRaw = detParsed.detected
    if (!Array.isArray(detEntriesRaw)) throw new Error('detected 必须是含 detected 数组的 JSON 对象')
    const det = detParsed
    const detEntries: unknown[] = detEntriesRaw
    const tol = typeof args.tol === 'number' ? args.tol : 8

    const detById = new Map<unknown, JsonRecord>()
    for (const rawEntry of detEntries) {
      if (!isRecord(rawEntry)) throw new Error('detected 的每个元素必须是对象')
      if (!Object.hasOwn(rawEntry, 'id')) throw new Error("'id'")
      detById.set(rawEntry.id, rawEntry)
    }

    const devs: JsonRecord[] = []
    for (const rawEl of specElements) {
      if (!isRecord(rawEl)) throw new Error('elements 的每个元素必须是对象')
      const el = rawEl
      if (!Object.hasOwn(el, 'id')) throw new Error("'id'")
      const eid = el.id
      const expRaw = el.expected
      if (!isRecord(expRaw)) throw new Error("'expected'")
      const exp = expRaw
      const ew = numberField(exp, 'w', 40)
      const eh = numberField(exp, 'h', 30)
      const anchor = getOwn(el, 'anchor', 'top-left')
      const expA = anchorPt(exp, anchor)
      const expC = {
        x: numberField(exp, 'x', 0) + ew / 2.0,
        y: numberField(exp, 'y', 0) + eh / 2.0,
      }
      const d = detById.get(eid)
      const optional = pyTruthy(getOwn(el, 'optional', false))

      if (d === undefined || Object.keys(d).length === 0 || !pyTruthy(d.found)) {
        const elIdentity = pyTruthy(el.src) || pyTruthy(el.text)
        let reason = d === undefined ? 'no_detect' : getOwn(d, 'reason', 'no_detect')
        let actual: JsonRecord | null = null
        let actA: Point | null = null
        const nearRaw = d === undefined ? null : getOwn(d, 'near', null)
        const near = pyTruthy(nearRaw) && isRecord(nearRaw) ? nearRaw : null
        if (elIdentity && near !== null) {
          const nw = numberField(near, 'w', 0)
          const nh = numberField(near, 'h', 0)
          const nx = numberField(near, 'x', 0)
          const ny = numberField(near, 'y', 0)
          const sizeOk = nw <= 3 * ew + 4 && nh <= 3 * eh + 4
            && nw >= Math.max(2, Math.floor(ew / 3))
            && nh >= Math.max(2, Math.floor(eh / 3))
          const ncX = nx + nw / 2.0
          const ncY = ny + nh / 2.0
          const inTol = Math.abs(ncX - expC.x) <= tol && Math.abs(ncY - expC.y) <= tol
          if (sizeOk && inTol) {
            const elSrc = typeof el.src === 'string' ? el.src : ''
            const elText = typeof el.text === 'string' ? el.text : ''
            const want = pyTruthy(el.src) ? elSrc : `text:${elText}`
            const nearSrc = typeof near.src === 'string' ? near.src : ''
            const nearText = typeof near.text === 'string' ? near.text : ''
            let mismatchReason = 'identity_mismatch_near'
            if (nearSrc && nearSrc !== '<var>') {
              mismatchReason += `（期望 ${want}，槽位实为 ${nearSrc}）`
            } else if (pyTruthy(near.text)) {
              mismatchReason += `（期望 ${want}，槽位实为文字「${nearText}」）`
            }
            reason = mismatchReason
            actual = { x: nx, y: ny, w: nw, h: nh }
            actA = anchorPt(actual, anchor)
          }
        }
        const verdict = actual !== null ? 'IDENTITY_MISMATCH' : 'MISSING'
        devs.push({
          id: eid,
          label: getOwn(el, 'label', eid),
          optional,
          anchor,
          expected_anchor: { x: roundToDigits(expA.x, 1), y: roundToDigits(expA.y, 1) },
          actual_anchor: actA === null ? null : { x: roundToDigits(actA.x, 1), y: roundToDigits(actA.y, 1) },
          dx: null,
          dy: null,
          dw: null,
          dh: null,
          verdict,
          found: actual !== null,
          reason,
          expected: exp,
          actual,
        })
        continue
      }

      const actRaw = d.actual
      if (!isRecord(actRaw)) throw new Error("'actual'")
      const act = actRaw
      const actA = anchorPt(act, anchor)
      const dx = actA.x - expA.x
      const dy = actA.y - expA.y
      const dw = numberField(act, 'w', 0) - numberField(exp, 'w', 0)
      const dh = numberField(act, 'h', 0) - numberField(exp, 'h', 0)
      const verdict = Math.abs(dx) <= tol && Math.abs(dy) <= tol ? 'OK' : 'SHIFTED'
      devs.push({
        id: eid,
        label: getOwn(el, 'label', eid),
        optional,
        anchor,
        expected_anchor: { x: roundToDigits(expA.x, 1), y: roundToDigits(expA.y, 1) },
        actual_anchor: { x: roundToDigits(actA.x, 1), y: roundToDigits(actA.y, 1) },
        dx: roundToDigits(dx, 1),
        dy: roundToDigits(dy, 1),
        dw,
        dh,
        verdict,
        found: true,
        reason: getOwn(d, 'reason', ''),
        expected: exp,
        actual: act,
      })
    }

    const dupDevs: JsonRecord[] = []
    const identityRaw = getOwn(det, 'identity', null)
    const identity = pyTruthy(identityRaw) && isRecord(identityRaw) ? identityRaw : {}
    const srcCountsRaw = getOwn(identity, 'src_counts', null)
    const srcCounts = pyTruthy(srcCountsRaw) && isRecord(srcCountsRaw) ? srcCountsRaw : {}
    const expectedCounts = new Map<string, number>()
    for (const rawEl of specElements) {
      if (!isRecord(rawEl)) continue
      const srcRaw = getOwn(rawEl, 'src', null)
      if (typeof srcRaw === 'string' && srcRaw.length > 0) {
        const tail = srcTail(srcRaw)
        expectedCounts.set(tail, (expectedCounts.get(tail) ?? 0) + 1)
      }
    }
    const firstByTail = new Map<string, unknown>()
    for (const rawEl of specElements) {
      if (!isRecord(rawEl)) continue
      const srcRaw = getOwn(rawEl, 'src', null)
      if (typeof srcRaw === 'string' && srcRaw.length > 0) {
        const tail = srcTail(srcRaw)
        if (!firstByTail.has(tail)) {
          if (!Object.hasOwn(rawEl, 'id')) throw new Error("'id'")
          firstByTail.set(tail, rawEl.id)
        }
      }
    }
    for (const [tail, expN] of expectedCounts) {
      const actN = numberField(srcCounts, tail, 0)
      if (actN > expN) {
        dupDevs.push({
          id: firstByTail.has(tail) ? firstByTail.get(tail) : tail,
          label: `${tail} ×${actN}（声明 ${expN}）`,
          optional: false,
          anchor: 'top-left',
          expected_anchor: null,
          actual_anchor: null,
          dx: null,
          dy: null,
          dw: null,
          dh: null,
          verdict: 'IDENTITY_DUP',
          found: true,
          reason: `同 src 实际实例 ${actN} 次 > spec 声明 ${expN}（重影/重复创建；资源层问题，坐标修不了）`,
          expected: null,
          actual: null,
        })
      }
    }

    const shifted = devs.filter(item => item.verdict === 'SHIFTED')
    const missingDevs = devs.filter(item => item.verdict === 'MISSING')
    const mismatch = devs.filter(item => item.verdict === 'IDENTITY_MISMATCH')
    const ok = devs.filter(item => item.verdict === 'OK')
    const screen = getOwn(spec, 'screen', '')
    const summary = {
      screen,
      tol,
      ok_count: ok.length,
      shifted_count: shifted.length,
      missing_count: missingDevs.length,
      mismatch_count: mismatch.length,
      dup_count: dupDevs.length,
      total: devs.length,
    }
    const allDevs = [...devs, ...dupDevs]

    const md: string[] = []
    md.push(`# UI 位置偏差报告 — ${pyStr(screen)}`)
    md.push('')
    md.push(`- 容差: ±${pyFloatStr(tol)}px（质心）`)
    md.push(`- 结果: **OK ${ok.length} / SHIFTED ${shifted.length} / MISSING ${missingDevs.length}`
      + ` / IDENTITY_MISMATCH ${mismatch.length} / IDENTITY_DUP ${dupDevs.length}`
      + ` / 共 ${devs.length} 元素**`)
    md.push('')
    md.push('| 元素 | 锚点 | 期望 | 实际 | dx | dy | 判定 |')
    md.push('|---|---|---|---|---|---|---|')
    for (const item of allDevs) {
      const expAnchor = item.expected_anchor
      const actAnchor = item.actual_anchor
      const ec = !pyTruthy(expAnchor) || !isRecord(expAnchor)
        ? '-'
        : `(${formatFixed0(numberField(expAnchor, 'x', 0))},${formatFixed0(numberField(expAnchor, 'y', 0))})`
      const ac = !pyTruthy(actAnchor) || !isRecord(actAnchor)
        ? '-'
        : `(${formatFixed0(numberField(actAnchor, 'x', 0))},${formatFixed0(numberField(actAnchor, 'y', 0))})`
      const dxs = item.dx === null || item.dx === undefined
        ? '-'
        : formatSigned0(typeof item.dx === 'number' ? item.dx : 0)
      const dys = item.dy === null || item.dy === undefined
        ? '-'
        : formatSigned0(typeof item.dy === 'number' ? item.dy : 0)
      const anchorText = Object.hasOwn(item, 'anchor') ? item.anchor : 'top-left'
      md.push(`| ${pyStr(item.label)} | ${pyStr(anchorText)} | ${ec} | ${ac} | ${dxs} | ${dys} | ${pyStr(item.verdict)} |`)
    }
    md.push('')
    if (shifted.length > 0) {
      md.push('## SHIFTED 元素（待修复）')
      for (const item of shifted) {
        md.push(`- **${pyStr(item.label)}** (${pyStr(item.id)}): `
          + `dx=${formatSigned0(numberField(item, 'dx', 0))} dy=${formatSigned0(numberField(item, 'dy', 0))}`)
      }
    }
    if (missingDevs.length > 0) {
      md.push('## MISSING 元素（未渲染）')
      for (const item of missingDevs) {
        const reason = Object.hasOwn(item, 'reason') ? item.reason : ''
        md.push(`- **${pyStr(item.label)}** (${pyStr(item.id)}): ${pyStr(reason)}（代码定义但可能未创建/被隐藏）`)
      }
    }
    if (mismatch.length > 0) {
      md.push('## IDENTITY_MISMATCH 元素（位置对但图/文错，坐标修不了 → 人工核）')
      for (const item of mismatch) {
        const reason = Object.hasOwn(item, 'reason') ? item.reason : ''
        md.push(`- **${pyStr(item.label)}** (${pyStr(item.id)}): ${pyStr(reason)}`)
      }
    }
    if (dupDevs.length > 0) {
      md.push('## IDENTITY_DUP 元素（重影/重复创建，坐标修不了 → 人工核）')
      for (const item of dupDevs) {
        const reason = Object.hasOwn(item, 'reason') ? item.reason : ''
        md.push(`- **${pyStr(item.label)}** (${pyStr(item.id)}): ${pyStr(reason)}`)
      }
    }
    md.push('')

    const out = { screen, tol, deviations: allDevs, summary }
    const text = JSON.stringify(out, null, 2)

    if (args.out) {
      writeFileSync(resolve(ctx.cwd, args.out), `${text}\n`, 'utf8')
      lines.push(`deviations 已写 ${args.out}`)
    } else {
      lines.push(text)
    }
    if (args.md) {
      writeFileSync(resolve(ctx.cwd, args.md), md.join('\n'), 'utf8')
      lines.push(`markdown 报告已写 ${args.md}`)
    }
    lines.push(`RESULT ok=${summary.ok_count} shifted=${summary.shifted_count} `
      + `missing=${summary.missing_count} mismatch=${summary.mismatch_count} `
      + `dup=${summary.dup_count} total=${summary.total}`)
    return { exitCode: 0, output: lines.join('\n'), data: out }
  } catch (error) {
    lines.push(errorMessage(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
