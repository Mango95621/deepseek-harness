/**
 * Drive the export count reconciliation: compare exported element counts
 * against the tree baseline, run the two completeness gates, and write the
 * reconcile report.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/reconcile-count-diff
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import { run as runCheckcomplete } from './mg-checkcomplete.ts'
import { run as runRecheck } from './mg-recheck.ts'

const EXIT_OK = 0
const EXIT_INPUT = 2
const EXIT_BLOCK = 3

/** Python-style repr for a list of strings. */
function pyListRepr(values: readonly string[]): string {
  return `[${values.map(value => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`).join(', ')}]`
}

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

/**
 * Parse a JSON file, returning `undefined` on any read or parse failure.
 * @param path - absolute or workspace-relative path.
 * @returns the parsed value, or `undefined`.
 */
function loadJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * An export's element count: `elements.json` is either a list or
 * `{ elements: [...] }`.
 * @param path - path to `elements.json`.
 * @returns the element count, or `undefined` when the file is unreadable or shapeless.
 */
function elemCount(path: string): number | undefined {
  const value = loadJson(path)
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value.length
  if (isRecord(value)) {
    return Array.isArray(value.elements) ? value.elements.length : undefined
  }
  return undefined
}

/** Model-facing description of the reconcile operation. */
export const description = 'Reconcile exported screen elements against the tree baseline, '
  + 'run the completeness gates, and write the hard-gate reconcile report.'

/** Operation parameters mirroring the original `reconcile-count-diff.py` CLI flags. */
export const parameters = {
  export: {
    type: 'string',
    required: true,
    description: 'Path to the export root holding one safe-id directory per screen.',
  },
  prefixTree: {
    type: 'string',
    required: true,
    description: 'Path to prefix_tree.json, the enumerated element-tree source.',
  },
  nameReport: {
    type: 'string',
    required: true,
    description: 'Path to name_report.json carrying the per-screen node-count baseline.',
  },
  report: {
    type: 'string',
    required: true,
    description: 'Path of the reconcile report output.',
  },
  gapRatio: {
    type: 'number',
    required: true,
    description: 'Gap-ratio threshold above which a screen is classified as a heavy gap (source value: 0.5).',
  },
  screens: {
    type: 'string',
    description: 'Path to screens.json restricting the check to the listed screens; defaults to every screen in the prefix tree.',
  },
  waiver: {
    type: 'string',
    description: 'Path to export-waiver.json listing approved export failures/timeouts.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the reconcile driver.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const exportDir = resolve(ctx.cwd, args.export)
  const treePath = resolve(ctx.cwd, args.prefixTree)
  const reportPath = resolve(ctx.cwd, args.nameReport)
  const tree = loadJson(treePath)
  const rep = loadJson(reportPath)
  let isDir = false
  try {
    isDir = statSync(exportDir).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir || tree === undefined || !isRecord(rep)) {
    lines.push('[reconcile] 输入缺失：导出根不存在 / prefix_tree 或 name_report 不可解析')
    return { exitCode: EXIT_INPUT, output: lines.join('\n') }
  }
  const baselineRaw = isRecord(rep.baseline) ? rep.baseline : {}
  const baselineById = isRecord(rep.baseline_by_id) ? rep.baseline_by_id : {}
  let scope: Set<string> | undefined
  if (args.screens) {
    const screensDocument = loadJson(resolve(ctx.cwd, args.screens))
    const screenItems = isRecord(screensDocument) && Array.isArray(screensDocument.screens)
      ? screensDocument.screens
      : []
    scope = new Set(screenItems.map((item) => {
      if (!isRecord(item)) return ''
      return String(item.id ?? '')
    }))
  }
  const baselineFor = (sid: string, deliverable: string): unknown => {
    if (Object.hasOwn(baselineById, sid)) return baselineById[sid]
    return baselineRaw[deliverable]
  }

  const idOf: Record<string, string> = {}
  if (isRecord(tree) && Array.isArray(tree.domains)) {
    for (const rawDomain of tree.domains) {
      if (!isRecord(rawDomain) || !Array.isArray(rawDomain.screens)) continue
      for (const rawScreen of rawDomain.screens) {
        if (!isRecord(rawScreen)) continue
        idOf[String(rawScreen.nodeId ?? '')] = String(rawScreen.name ?? '')
      }
    }
  }

  const rows: Record<string, unknown>[] = []
  const diffScreens: string[] = []
  const heavy: string[] = []
  let totalBase = 0
  let totalExp = 0
  for (const sid of Object.keys(idOf).sort()) {
    if (scope !== undefined && !scope.has(sid)) continue
    const deliverable = idOf[sid] ?? ''
    const safe = sid.replace(/:/g, '_')
    const edir = join(exportDir, safe)
    let edirIsDir = false
    try {
      edirIsDir = statSync(edir).isDirectory()
    } catch {
      edirIsDir = false
    }
    if (!edirIsDir) {
      rows.push({
        screen: deliverable,
        safe_id: safe,
        baseline: baselineFor(sid, deliverable) ?? null,
        exported: null,
        diff: null,
        verdict: 'missing_dir',
      })
      diffScreens.push(deliverable)
      continue
    }
    const n = elemCount(join(edir, 'elements.json'))
    const b: unknown = baselineFor(sid, deliverable)
    const baseI = typeof b === 'number' ? Math.trunc(b) : undefined
    if (n === undefined) {
      rows.push({
        screen: deliverable,
        safe_id: safe,
        baseline: baseI ?? null,
        exported: null,
        diff: null,
        verdict: 'no_elements_json',
      })
      diffScreens.push(deliverable)
      continue
    }
    totalBase += baseI ?? 0
    totalExp += n
    const diff = baseI !== undefined ? baseI - n : null
    const ratio = baseI && diff !== null ? Math.abs(diff) / baseI : 0
    let verdict = diff === 0 ? 'ok' : 'diff'
    if (diff !== null && diff !== 0) {
      diffScreens.push(deliverable)
      if (ratio > args.gapRatio) {
        heavy.push(deliverable)
        verdict = 'diff_heavy'
      }
    }
    rows.push({
      screen: deliverable,
      safe_id: safe,
      baseline: baseI ?? null,
      exported: n,
      diff,
      ratio: Math.round(ratio * 10000) / 10000,
      verdict,
    })
  }

  const waiverArg = args.waiver ? args.waiver : undefined
  const gateArgs = waiverArg !== undefined ? { src: args.export, waiver: waiverArg } : { src: args.export }
  const cc = await runCheckcomplete(gateArgs, ctx)
  const rc = await runRecheck(gateArgs, ctx)
  const ccOut = cc.output.trim().slice(-400)
  const rcOut = rc.output.trim().slice(-400)
  const ok = diffScreens.length === 0 && cc.exitCode === 0 && rc.exitCode === 0
  const payload = {
    ok,
    rc: ok ? EXIT_OK : EXIT_BLOCK,
    counts: {
      screens: rows.length,
      diff_screens: diffScreens.length,
      heavy_gap_screens: heavy.length,
      baseline_elements: totalBase,
      exported_elements: totalExp,
    },
    gate: {
      checkcomplete_rc: cc.exitCode,
      recheck_rc: rc.exitCode,
      checkcomplete_tail: ccOut,
      recheck_tail: rcOut,
    },
    diff_screens: diffScreens,
    needs_confirm: heavy.map(d => ({
      screen: d,
      reason: `gap_ratio>${Number.isInteger(args.gapRatio) ? `${args.gapRatio}.0` : String(args.gapRatio)}（isUnit 折叠过重，逐屏待确认）`,
    })),
    rows,
    checked_at: now(),
  }
  const outPath = resolve(ctx.cwd, args.report)
  try {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8')
  } catch (error) {
    lines.push(`[reconcile] 报告落盘失败 ${outPath}: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (args.json === true) {
    lines.push(JSON.stringify({
      ok: payload.ok,
      rc: payload.rc,
      counts: payload.counts,
      gate: payload.gate,
      diff_screens: payload.diff_screens,
      needs_confirm: payload.needs_confirm,
    }, null, 1))
  } else {
    lines.push(`[reconcile] 屏 ${rows.length} / 差集屏 ${diffScreens.length} / 基准元素 ${totalBase} / `
      + `导出元素 ${totalExp} / checkcomplete rc=${cc.exitCode} / recheck rc=${rc.exitCode}`)
  }
  if (!ok) {
    const heavyNote = heavy.length > 0 ? `；缺口>阈值需逐屏确认：${pyListRepr(heavy.slice(0, 5))}` : ''
    lines.push(`[reconcile] 硬拦：差集屏 ${pyListRepr(diffScreens.slice(0, 5))}（共 ${diffScreens.length}）`
      + `${heavyNote}——重跑导出修复，或按源口径登记 UF/out_of_scope 并留证据，禁静默放行`)
    return { exitCode: EXIT_BLOCK, output: lines.join('\n'), data: payload }
  }
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}
