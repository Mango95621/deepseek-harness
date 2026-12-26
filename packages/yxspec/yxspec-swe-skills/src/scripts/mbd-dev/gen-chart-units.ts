/**
 * Generate a Python-literal Stateflow chart geometry skeleton from a chart XML
 * inside a `.slx` archive, with an extract→apply→re-extract idempotence selftest.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/gen-chart-units
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  extractZip,
  isRecord,
  iterElements,
  parseXml,
  pyRepr,
  readZipEntry,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import {
  applyCharts,
  loadConfig,
  repack,
} from './plan-from-arch-slx-layout.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One extracted geometry entry `[sid, value]`. */
export type GeometryEntry = [string, unknown]

/** Extracted chart geometry bundle. */
export interface ExtractedChart {
  states: GeometryEntry[]
  trans: GeometryEntry[]
  junctions: GeometryEntry[]
  maxid: number
}

/**
 * Parse a bracketed numeric list like `[1 2 3 4]` preserving float values.
 * @param text - source text.
 * @returns numeric list or null.
 */
export function numlist(text: string | null | undefined): number[] | null {
  const match = /^\s*\[\s*([-\d.Ee+ ]+)\s*\]\s*/.exec(text ?? '')
  if (match === null) return null
  return (match[1] ?? '').split(/\s+/).filter(v => v !== '').map(Number)
}

/**
 * Read a child parameter's text (first matching `P[@Name=...]` descendant).
 * @param element - XML element.
 * @param name - parameter name.
 * @returns trimmed text or null when absent.
 */
export function childP(element: ReturnType<typeof parseXml>, name: string): string | null {
  for (const p of iterElements(element, 'P')) {
    if (p.attrs.Name === name) return (p.text ?? '').trim()
  }
  return null
}

/**
 * Extract states/transitions/junctions/maxid from a chart XML inside `.slx`.
 * @param slxPath - `.slx` archive path.
 * @param chartXml - chart entry name (e.g. `simulink/stateflow/chart_2.xml`).
 * @returns extracted geometry.
 */
export function extractChart(slxPath: string, chartXml: string): ExtractedChart {
  const xmlText = readZipEntry(slxPath, chartXml).toString('utf8')
  const root = parseXml(xmlText)
  const states = new Map<string, number[]>()
  const junctions = new Map<string, number[]>()
  for (const st of iterElements(root, 'state')) {
    const sid = st.attrs.SSID
    if (sid === undefined) continue
    const pos = numlist(childP(st, 'position'))
    if (pos !== null && pos.length === 4) states.set(sid, pos)
  }
  for (const jc of iterElements(root, 'junction')) {
    const sid = jc.attrs.SSID
    if (sid === undefined) continue
    const pos = numlist(childP(jc, 'position'))
    if (pos !== null && pos.length === 4) junctions.set(sid, pos)
  }
  const trans = new Map<string, JsonRecord>()
  for (const tr of iterElements(root, 'transition')) {
    const sid = tr.attrs.SSID
    if (sid === undefined) continue
    const e: JsonRecord = {}
    const src = tr.children.find(child => child.tag === 'src') ?? null
    const dst = tr.children.find(child => child.tag === 'dst') ?? null
    for (const [tag, node] of [['src', src], ['dst', dst]] as const) {
      if (node === null) continue
      const inter = numlist(childP(node, 'intersection'))
      const tsid = childP(node, 'SSID')
      if (tag === 'src') {
        if (tsid === null || tsid === '') e.src_none = true
        else if (states.has(tsid)) e.src_state = tsid
        else if (junctions.has(tsid)) e.src_junc = tsid
        if (inter !== null && inter.length > 0) e.src_int = inter
      } else {
        if (tsid !== null && states.has(tsid)) e.dst_state = tsid
        if (inter !== null && inter.length > 0) e.dst_int = inter
      }
    }
    const mid = numlist(childP(tr, 'midPoint'))
    if (mid !== null && mid.length > 0) e.mid = mid
    const limits = numlist(childP(tr, 'dataLimits'))
    if (limits !== null && limits.length > 0) e.limits = limits
    if (childP(tr, 'labelString') !== null) {
      const labelPos = numlist(childP(tr, 'labelPosition')) ?? [0.0, 0.0, 0.0, 0.0]
      e.label = labelPos
    }
    if (Object.keys(e).length > 0) trans.set(sid, e)
  }
  let maxid = 0
  const hwm = /<P Name="ssIdHighWaterMark">(\d+)<\/P>/.exec(xmlText)
  if (hwm !== null) maxid = Number.parseInt(hwm[1] ?? '0', 10)
  return {
    states: [...states.entries()],
    trans: [...trans.entries()],
    junctions: [...junctions.entries()],
    maxid,
  }
}

/** Format a number like Python's `repr(float)`. */
function pyFloatRepr(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  if (Number.isInteger(value) && Math.abs(value) < 1e16) return `${value.toFixed(1)}`
  const text = String(value)
  return text.replace(/e([+-])(\d)$/, 'e$10$2')
}

/** Format a value as Python `repr`. */
function reprLiteral(value: unknown): string {
  if (typeof value === 'number') return pyFloatRepr(value)
  return pyRepr(value)
}

/** Format one numeric list element. */
function fmtNum(value: unknown): string {
  return typeof value === 'number' ? pyFloatRepr(value) : String(value)
}

/**
 * Format a sequence as a Python list literal.
 * @param seq - sequence values.
 * @returns Python list literal.
 */
export function fmtList(seq: readonly unknown[]): string {
  return `[${seq.map(fmtNum).join(', ')}]`
}

/**
 * Render the Python geometry skeleton module text.
 * @param chartXml - chart entry name.
 * @param states - extracted states entries.
 * @param trans - extracted transitions entries.
 * @param junctions - extracted junctions entries.
 * @param maxid - SSID high-water mark.
 * @returns Python module source.
 */
export function genModuleText(
  chartXml: string,
  states: readonly GeometryEntry[],
  trans: readonly GeometryEntry[],
  junctions: readonly GeometryEntry[],
  maxid: number,
): string {
  const lines: string[] = []
  lines.push('# -*- coding: utf-8 -*-')
  lines.push(`# ${chartXml} Stateflow 几何骨架（gen_chart_units.py 生成，勿手改——优化以`)
  lines.push('# 小步几何编辑施加于本模块或经 tools/bcm_layout.py 覆盖）')
  lines.push(`CHARTS = [('${chartXml}',`)
  lines.push(
    `  {${states.map(([key, value]) => `'${key}': ${fmtList(value as unknown[])}`).join(', ')}},`,
  )
  if (trans.length > 0) {
    lines.push('  {')
    for (const [sid, value] of trans) {
      const record = isRecord(value) ? value : {}
      const inner = Object.entries(record)
        .map(([key, item]) => `'${key}': ${Array.isArray(item) ? fmtList(item) : reprLiteral(item)}`)
        .join(', ')
      lines.push(`    '${sid}': {${inner}},`)
    }
    lines.push('  },')
  } else {
    lines.push('  {},')
  }
  lines.push(
    `  {${junctions.map(([key, value]) => `'${key}': ${fmtList(value as unknown[])}`).join(', ')}},`,
  )
  lines.push(`  ${maxid})]`)
  return `${lines.join('\n')}\n`
}

/** Deep equality treating records by key set/value. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => deepEqual(item, right[i]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(key => key in right && deepEqual(left[key], right[key]))
  }
  return false
}

/** Convert entries to a record for diff diagnostics. */
function entriesToRecord(entries: readonly GeometryEntry[]): JsonRecord {
  const out: JsonRecord = {}
  for (const [key, value] of entries) out[key] = value
  return out
}

/**
 * Idempotence selftest: extract, apply via the layout engine, re-extract, compare.
 * @param slxPath - `.slx` path.
 * @param chartXml - chart entry name.
 * @param cwd - base directory for resolving the model path.
 * @returns exit code and printed lines.
 */
export function selftest(
  slxPath: string,
  chartXml: string,
  cwd = '.',
): { exitCode: number; output: string } {
  const NL = String.fromCharCode(10)
  const resolvedSlx = resolve(cwd, slxPath)
  const wd = mkdtempSync(join(tmpdir(), 'genchars_selftest_'))
  const chartMarker = chartXml.lastIndexOf('chart_')
  const keyDigits = chartMarker >= 0 ? chartXml.slice(chartMarker + 6).split('.')[0] : ''
  const key = 'chart' + (keyDigits ?? '')
  const first = extractChart(resolvedSlx, chartXml)
  const mod = genModuleText(chartXml, first.states, first.trans, first.junctions, first.maxid)
  const modPath = join(wd, '_chars.py')
  const cfgPath = join(wd, 'bcm_layout.py')
  const outSlx = join(wd, 'out.slx')
  writeFileSync(modPath, mod, 'utf8')
  const cfgText = 'import sys as _sys, os as _os' + NL
    + '_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))' + NL
    + 'from _chars import CHARTS' + NL
    + 'CANVAS_LAYO通用 = []' + NL
    + 'BRANCH_POINTS = {}' + NL
    + 'OPTIONAL_ROUTES = {}' + NL
    + 'OPTIONAL_BRANCH_ROUTES = {}' + NL
    + 'SUB_BRANCH_ROUTES = {}' + NL
    + 'PORT_OFFSET_OVERRIDES = {}' + NL
    + 'SF_LAYO通用 = {}' + NL
    + `LAYOUT_UNITS = [('${key}', ${pyRepr(chartXml)}, 'x', 'self-test')]` + NL
    + 'CHART_EXCEPTIONS = {}' + NL
  writeFileSync(cfgPath, cfgText, 'utf8')
  const log: string[] = []
  loadConfig(cfgPath, { sink: line => log.push(line) })
  const work = join(wd, '_work')
  mkdirSync(work, { recursive: true })
  extractZip(resolvedSlx, work)
  applyCharts(work, new Set([chartXml]), line => log.push(line))
  repack(resolvedSlx, outSlx, work, [chartXml])
  rmSync(work, { recursive: true, force: true })
  const second = extractChart(outSlx, chartXml)
  const equal = deepEqual(first.states, second.states)
    && deepEqual(first.trans, second.trans)
    && deepEqual(first.junctions, second.junctions)
    && first.maxid === second.maxid
  if (equal) {
    log.push(
      `[SELFTEST] PASS: 提取→应用→再提取 全字段一致（${first.states.length} 状态/`
      + `${first.trans.length} 转移/${first.junctions.length} 结点，maxid=${first.maxid}）`,
    )
    return { exitCode: 0, output: log.join(NL) }
  }
  const names: Array<[string, unknown, unknown]> = [
    ['states', entriesToRecord(first.states), entriesToRecord(second.states)],
    ['trans', entriesToRecord(first.trans), entriesToRecord(second.trans)],
    ['junctions', entriesToRecord(first.junctions), entriesToRecord(second.junctions)],
    ['maxid', first.maxid, second.maxid],
  ]
  for (const [name, left, right] of names) {
    if (!deepEqual(left, right)) {
      log.push(`[SELFTEST] FAIL: ${name} 不一致` + NL + `A=${pyRepr(left)}` + NL + `B=${pyRepr(right)}`)
      return { exitCode: 2, output: log.join(NL) }
    }
  }
  log.push('[SELFTEST] FAIL: 未知差异')
  return { exitCode: 2, output: log.join(NL) }
}

/** Model-facing description of the chart geometry skeleton generator. */
export const description = 'Extract Stateflow chart geometry from a .slx into a Python-literal skeleton module '
  + 'and optionally run an apply/re-extract idempotence selftest.'

/** Operation parameters mirroring the original `gen_chart_units.py` CLI flags. */
export const parameters = {
  slx: {
    type: 'string',
    required: true,
    description: '.slx model path.',
  },
  chart: {
    type: 'string',
    required: true,
    description: 'Chart XML entry name (e.g. simulink/stateflow/chart_2.xml).',
  },
  out: {
    type: 'string',
    description: 'Output skeleton path (default <slx dir>/tools/_<chart-N>_chars.py).',
  },
  selftest: {
    type: 'boolean',
    description: 'Run extract→apply→re-extract idempotence selftest.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the chart geometry skeleton generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and generated status.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const slxPath = resolve(ctx.cwd, args.slx)
  if (args.selftest) {
    try {
      const result = selftest(slxPath, args.chart, ctx.cwd)
      return { exitCode: result.exitCode, output: result.output }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { exitCode: 1, output: message }
    }
  }
  let extracted: ExtractedChart
  try {
    extracted = extractChart(slxPath, args.chart)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
  const chartNumber = /chart_(\d+)\.xml$/.exec(args.chart)?.[1] ?? ''
  const outPath = args.out
    ? resolve(ctx.cwd, args.out)
    : join(dirname(slxPath), 'tools', `_${chartNumber}_chars.py`)
  const displayOut = args.out ?? outPath
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(
    outPath,
    genModuleText(args.chart, extracted.states, extracted.trans, extracted.junctions, extracted.maxid),
    'utf8',
  )
  return {
    exitCode: 0,
    output: `生成: ${displayOut}（${extracted.states.length} 状态/${extracted.trans.length} 转移/`
      + `${extracted.junctions.length} 结点，maxid=${extracted.maxid}）`,
    data: {
      path: displayOut,
      states: extracted.states.length,
      trans: extracted.trans.length,
      junctions: extracted.junctions.length,
      maxid: extracted.maxid,
    },
  }
}
