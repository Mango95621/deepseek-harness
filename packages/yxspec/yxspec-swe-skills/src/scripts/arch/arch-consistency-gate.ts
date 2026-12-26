/**
 * SWE.2 dual-track consistency gate: cross-check mapping, contract, sw-arch-modules,
 * SRS marks, and the rendered SW-ARCH document.
 * Converted from `arch_consistency_gate.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/arch-consistency-gate
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** SRS SWR heading line. */
const SRS_HEAD_RE = /^#### SW-SRS-\S*?-(mcu|mpu)-(SWR-(?:FUN|IF)-\d{4})：(.*)$/

/** SW-ARCH module table row. */
const ARCH_MOD_ROW_RE = /^\| MOD-\d{3} \|/

/** SW-ARCH parent-requirement detail heading. */
const ARCH_DETAIL_RE = /^#### (MOD-\d{3}) .+ 父需求明细（(\d+) 条）$/

/** SW-ARCH parent-requirement detail bullet. */
const ARCH_DETAIL_ITEM_RE = /^  - (SWR-(?:FUN|IF)-\d{4}):/

/** SW-ARCH traceability matrix row. */
const ARCH_TRACE_RE = /^\| (SWR-(?:FUN|IF)-\d{4}) \| (MOD-\d{3}|None) \|/

/** SRS title marker for skipped SWRs. */
const NOT_IMPL = '无需实现]'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read and parse a JSON file. */
function loadJson(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return isRecord(parsed) ? parsed : {}
}

/** Return the displayed SWR list for a module (all up to 10, otherwise first 5). */
function displayList(items: string[]): string[] {
  return items.length <= 10 ? items : items.slice(0, 5)
}

/** Render the parent-requirement table cell for a module. */
function displayCell(items: string[]): string {
  if (items.length === 0) return '-'
  if (items.length <= 10) return items.join(', ')
  return `${items.slice(0, 5).join(', ')} ...(共 ${items.length} 条)`
}

/** Collect SWR IDs whose SRS title carries the no-implementation marker. */
function parseSrsMarks(path: string): Set<string> {
  const marked = new Set<string>()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = SRS_HEAD_RE.exec(line)
    if (match && (match[3] ?? '').includes(NOT_IMPL)) marked.add(match[2] ?? '')
  }
  return marked
}

/** One consistency failure entry. */
interface FailureEntry {
  rule: string
  module?: string
  swr?: string
  detail: string
}

/** Model-facing description of the consistency gate. */
export const description = 'Run SWE.2 consistency checks C1-C7 across SRS marks, mapping, contract, '
  + 'sw-arch-modules, and the SW-ARCH markdown; exit 1 on any FAIL with JSON output.'

/** Operation parameters mirroring the original `arch_consistency_gate.py` CLI flags. */
export const parameters = {
  track: {
    type: 'string',
    enum: ['mcu', 'mpu'],
    required: true,
    description: 'Dual-track identifier.',
  },
  ex: {
    type: 'string',
    required: true,
    description: 'Directory holding mod-swr-mapping.json and contract JSON.',
  },
  srs: {
    type: 'string',
    required: true,
    description: 'SW-SRS markdown path.',
  },
  arch: {
    type: 'string',
    required: true,
    description: 'SW-ARCH markdown path.',
  },
  out: {
    type: 'string',
    description: 'Optional JSON report output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the consistency gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON report, and failures.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const exDir = resolve(ctx.cwd, args.ex)
  const mapping = loadJson(resolve(exDir, 'mod-swr-mapping.json'))
  const contract = loadJson(resolve(exDir, 'sw-arch-if-contract.json'))
  const amods = loadJson(resolve(exDir, 'sw-arch-modules.json'))
  const arch = readFileSync(resolve(ctx.cwd, args.arch), 'utf8').split('\n')
  const fail: FailureEntry[] = []
  const checks: Record<string, number> = {}

  const mods = isRecord(mapping.modules) ? mapping.modules : {}
  const contractModules = Array.isArray(contract.modules) ? contract.modules.filter(isRecord) : []
  const cmods = new Map<string, JsonRecord>()
  for (const module of contractModules) {
    if (typeof module.module_id === 'string') cmods.set(module.module_id, module)
  }
  const cprim = new Map<string, string[]>()
  for (const [mid, module] of cmods) {
    const raw = Array.isArray(module.primary_swrs) ? module.primary_swrs : []
    cprim.set(mid, raw.map(item => String(item)))
  }

  const marked = parseSrsMarks(resolve(ctx.cwd, args.srs))
  const skipped = new Set<string>()
  for (const [sid, value] of Object.entries(mods)) {
    if (isRecord(value) && value.skipped) skipped.add(sid)
  }
  for (const sid of [...marked].filter(item => !skipped.has(item)).sort()) {
    fail.push({ rule: 'C1', swr: sid, detail: 'SRS 标记无需实现，但映射未 skipped' })
  }
  for (const sid of [...skipped].filter(item => !marked.has(item)).sort()) {
    fail.push({ rule: 'C1', swr: sid, detail: '映射 skipped，但 SRS 标题无「无需实现]」标记' })
  }
  checks.C1_marks_eq_skipped = [...marked].filter(item => skipped.has(item)).length

  const allContractSwrs = new Set<string>()
  for (const list of cprim.values()) for (const sid of list) allContractSwrs.add(sid)
  for (const sid of [...skipped].sort()) {
    const entry = mods[sid]
    if (isRecord(entry) && entry.primary !== undefined && entry.primary !== null) {
      fail.push({ rule: 'C2', swr: sid, detail: 'skipped 但 primary 非空' })
    }
    if (allContractSwrs.has(sid)) {
      fail.push({ rule: 'C2', swr: sid, detail: 'skipped 的 SWR 仍出现在契约 primary_swrs' })
    }
  }
  checks.C2_skipped_clean = skipped.size

  for (const [sid, value] of Object.entries(mods)) {
    if (!isRecord(value)) continue
    if (!value.skipped && !value.primary) {
      fail.push({ rule: 'C3', swr: sid, detail: '未跳过 SWR 缺 primary' })
    }
  }
  const pmap = new Map<string, Set<string>>()
  for (const [sid, value] of Object.entries(mods)) {
    if (!isRecord(value)) continue
    if (value.primary && !value.skipped) {
      const primary = String(value.primary)
      const set = pmap.get(primary) ?? new Set<string>()
      set.add(sid)
      pmap.set(primary, set)
    }
  }
  for (const [mid, module] of cmods) {
    const expected = pmap.get(mid) ?? new Set<string>()
    const listed = cprim.get(mid) ?? []
    if (new Set(listed).size !== expected.size || listed.some(item => !expected.has(item))) {
      fail.push({ rule: 'C3', module: mid, detail: '契约 primary_swrs 与映射 primary 不一致' })
    }
    if (module.swr_count !== listed.length) {
      fail.push({ rule: 'C3', module: mid, detail: `swr_count=${String(module.swr_count)} != ${listed.length}` })
    }
  }
  checks.C3_contract_eq_mapping_modules = cmods.size

  const amodules = Array.isArray(amods.modules) ? amods.modules.filter(isRecord) : []
  const amod = new Map<string, JsonRecord>()
  for (const module of amodules) {
    if (typeof module.module_id === 'string') amod.set(module.module_id, module)
  }
  const cmodKeys = new Set(cmods.keys())
  const amodKeys = new Set(amod.keys())
  if (amodKeys.size !== cmodKeys.size || [...amodKeys].some(item => !cmodKeys.has(item))) {
    const onlyAm = [...amodKeys].filter(item => !cmodKeys.has(item)).sort()
    const onlyContract = [...cmodKeys].filter(item => !amodKeys.has(item)).sort()
    fail.push({
      rule: 'C4',
      detail: `模块集合不一致 sw-arch-modules-only=${JSON.stringify(onlyAm)} contract-only=${JSON.stringify(onlyContract)}`,
    })
  }
  if (amods.module_count !== amodules.length) {
    fail.push({ rule: 'C4', detail: 'sw-arch-modules module_count 与 modules 长度不一致' })
  }
  for (const [mid, module] of amod) {
    const listed = cprim.get(mid)
    if (!listed) continue
    const swrs = Array.isArray(module.swrs_primary) ? module.swrs_primary : []
    const have = swrs.map(item => String(isRecord(item) ? item.id : ''))
    const expected = displayList(listed)
    if (have.length !== expected.length || have.some((item, index) => item !== expected[index])) {
      fail.push({
        rule: 'C4',
        module: mid,
        detail: `swrs_primary=${have.length} 条 != 展示规则结果 ${expected.length} 条`,
      })
    }
  }
  checks.C4_modules_display_rule = amod.size

  const catalog = isRecord(mapping.module_catalog) ? mapping.module_catalog : {}
  for (const [mid, module] of cmods) {
    const cat = isRecord(catalog[mid]) ? catalog[mid] : {}
    if (cat.duty !== undefined && cat.duty !== null && cat.duty !== module.duty) {
      fail.push({ rule: 'C5', module: mid, detail: '映射 module_catalog.duty != 契约 duty' })
    }
  }
  checks.C5_duty_triplet = cmods.size

  const existingSet = new Set<string>()
  for (const [sid, value] of Object.entries(mods)) {
    if (isRecord(value) && (value.impl_status === undefined ? 'new' : value.impl_status) === 'existing') {
      existingSet.add(sid)
    }
  }
  const rows = new Map<string, string[]>()
  for (const line of arch) {
    if (!ARCH_MOD_ROW_RE.test(line)) continue
    const cells = line.split('|').map(cell => cell.trim())
    if (cells.length - 1 !== 10) continue
    rows.set(cells[1] ?? '', cells)
  }
  for (const [mid, module] of cmods) {
    const listed = cprim.get(mid) ?? []
    const row = rows.get(mid)
    if (!row) {
      fail.push({ rule: 'C6', module: mid, detail: '架构模块表缺行' })
      continue
    }
    if (row[5] !== displayCell(listed)) {
      fail.push({ rule: 'C6', module: mid, detail: '模块表「父需求 ID」与展示规则不一致' })
    }
    const nExisting = listed.filter(item => existingSet.has(item)).length
    if (row[6] !== String(nExisting)) {
      fail.push({ rule: 'C6', module: mid, detail: `模块表「已实现」=${row[6]} != existing ${nExisting}` })
    }
    if (row[7] !== String(listed.length - nExisting)) {
      fail.push({
        rule: 'C6',
        module: mid,
        detail: `模块表「待执行」=${row[7]} != partial+new ${listed.length - nExisting}`,
      })
    }
    if (row[8] !== module.duty) {
      fail.push({ rule: 'C6', module: mid, detail: '模块表「职责」与契约 duty 不一致' })
    }
  }
  checks.C6_arch_module_rows = rows.size

  interface DetailState { mid: string; n: number; ids: string[] }
  let cur: DetailState | null = null
  const detailMids = new Set<string>()
  const flush = (state: DetailState | null): void => {
    if (state === null) return
    detailMids.add(state.mid)
    const listed = cprim.get(state.mid) ?? []
    const got = new Set(state.ids)
    if (state.n !== listed.length || got.size !== listed.length
      || listed.some(item => !got.has(item))) {
      fail.push({
        rule: 'C6',
        module: state.mid,
        detail: `§6 明细标题 ${state.n} 条 / 条目 ${state.ids.length} 条 与契约 ${listed.length} 条不一致`,
      })
    }
  }
  for (const line of arch) {
    const match = ARCH_DETAIL_RE.exec(line)
    if (match) {
      flush(cur)
      cur = { mid: match[1] ?? '', n: Number(match[2] ?? 0), ids: [] }
      continue
    }
    if (cur !== null) {
      const bullet = ARCH_DETAIL_ITEM_RE.exec(line)
      if (bullet) {
        cur.ids.push(bullet[1] ?? '')
      } else if (line.startsWith('#') || line.startsWith('---')) {
        flush(cur)
        cur = null
      }
    }
  }
  flush(cur)
  for (const [mid, listed] of cprim) {
    if (listed.length > 10 && !detailMids.has(mid)) {
      fail.push({ rule: 'C6', module: mid, detail: `父需求 ${listed.length} 条（>10）缺 §6 明细章节` })
    }
  }
  checks.C6_detail_sections = detailMids.size

  const trace = new Map<string, string[]>()
  for (const line of arch) {
    const match = ARCH_TRACE_RE.exec(line)
    if (!match) continue
    const sid = match[1] ?? ''
    const list = trace.get(sid) ?? []
    list.push(match[2] ?? '')
    trace.set(sid, list)
  }
  for (const [sid, value] of Object.entries(mods)) {
    if (!isRecord(value)) continue
    const expect = value.skipped ? 'None' : (value.primary ? String(value.primary) : 'None')
    const got = trace.get(sid)
    if (!got || got.length === 0) {
      fail.push({ rule: 'C6', swr: sid, detail: '§9 追溯矩阵缺行' })
    } else if (got[0] !== expect) {
      fail.push({ rule: 'C6', swr: sid, detail: `§9 MOD 列=${got[0]} != 期望 ${expect}` })
    }
  }
  checks.C6_trace_rows = trace.size

  const freeze = isRecord(contract.freeze) ? contract.freeze : {}
  if (freeze.confirmed !== true) {
    fail.push({ rule: 'C7', detail: '契约 freeze.confirmed != True' })
  }
  if (!contract.cross_module_contract) {
    fail.push({ rule: 'C7', detail: '契约 cross_module_contract 缺失' })
  }

  const result = { ok: fail.length === 0, track: args.track, checks, fail }
  const text = JSON.stringify(result, null, 2)
  if (args.out) {
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, text, 'utf8')
  }
  if (fail.length > 0) {
    return {
      exitCode: 1,
      output: `${text}\n[arch-consistency:${args.track}] FAIL ${fail.length} 项`,
      data: result,
    }
  }
  return { exitCode: 0, output: text, data: result }
}
