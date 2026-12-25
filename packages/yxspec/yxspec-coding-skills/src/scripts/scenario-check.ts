/**
 * Adjudicate the minimum scenario gate from dep JSON and the scenario matrix.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/scenario-check
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isRecord,
  parseTables,
  pyList,
  pyStr,
  pyTruthy,
} from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SID_RE = /^[A-Z0-9]+-[A-Z0-9_]+-[A-Z0-9_]+$/
const KEY_SEQ_RE = /^\d+$/
const NA_MARK = /^(n\/?a|-|—|)$/i
const TYPE_ALIASES = new Map<string, string>([
  ['normal', 'normal'], ['正常', 'normal'],
  ['negative', 'negative'], ['invalid', 'negative'], ['非法', 'negative'], ['异常', 'negative'],
  ['boundary', 'boundary'], ['边界', 'boundary'],
  ['overflow', 'overflow'], ['溢出', 'overflow'],
  ['dependency_fail', 'dependency_fail'], ['依赖失败', 'dependency_fail'],
  ['state_transition', 'state_transition'], ['状态', 'state_transition'],
  ['noop', 'noop'], ['幂等', 'noop'],
  ['callback', 'callback'], ['回调', 'callback'],
  ['protocol', 'protocol'], ['协议', 'protocol'],
  ['concurrency', 'concurrency'], ['并发', 'concurrency'],
])

/** One parsed scenario matrix row. */
interface ScenarioRow {
  sid: string
  key: string
  func: string
  type: string
  na: string
}

/** Entries grouped by their declared kind. */
interface EntriesByClass {
  public_api: JsonRecord[]
  lifecycle_api: JsonRecord[]
  callback_api: JsonRecord[]
  internal_static: JsonRecord[]
}

/** JSON payload printed by the scenario gate. */
interface ScenarioResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the minimum scenario gate. */
export const description = 'Adjudicate the minimum scenario gate: validate scenario ids and keys, '
  + 'enforce per-entry scene minimums for the effective test scope, and check parameter and mock coverage.'

/** Operation parameters mirroring the original `scenario_check.py` CLI flags. */
export const parameters = {
  dep: {
    type: 'string',
    required: true,
    description: 'Path to dep-mod-{nnn}.json.',
  },
  scenarios: {
    type: 'string',
    required: true,
    description: 'Path to mod-{nnn}-scenarios.md.',
  },
  minEntry: {
    type: 'integer',
    required: true,
    description: 'Minimum scenarios per entry (configuration value).',
  },
  minFile: {
    type: 'integer',
    required: true,
    description: 'Minimum scenarios per implementation .c file (configuration value).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Parse scenario matrix tables into rows keyed by recognized column headers. */
function scenarioRows(path: string): ScenarioRow[] {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    // Missing or unreadable matrix files contribute no rows.
    return []
  }
  const out: ScenarioRow[] = []
  for (const table of parseTables(text)) {
    const header = table[0] ?? []
    const col = new Map<string, number>()
    for (const [index, cell] of header.entries()) {
      const name = cell.toLowerCase().replace(/[\s/·]/g, '')
      if ((name === '场景id' || name === 'scenarioid' || name === 'sid') && !col.has('sid')) {
        col.set('sid', index)
      } else if ((name === '场景键' || name === 'scenariokey') && !col.has('key')) {
        col.set('key', index)
      } else if ((name === '函数名' || name === 'function' || name === '函数') && !col.has('func')) {
        col.set('func', index)
      } else if ((name === '场景类型' || name === 'scenario类型' || name === 'type' || name === 'scenariotype') && !col.has('type')) {
        col.set('type', index)
      } else if (['na理由', 'na原因', 'n理由'].includes(name.replaceAll('-', '').replaceAll('/', '')) && !col.has('na')) {
        col.set('na', index)
      }
    }
    if (!col.has('sid')) continue
    for (const cells of table.slice(1)) {
      const row: ScenarioRow = { sid: '', key: '', func: '', type: '', na: '' }
      for (const [key, index] of col) {
        if (index >= cells.length) continue
        const value = cells[index] ?? ''
        if (key === 'sid') row.sid = value
        else if (key === 'key') row.key = value
        else if (key === 'func') row.func = value
        else if (key === 'type') row.type = value
        else if (key === 'na') row.na = value
      }
      out.push(row)
    }
  }
  return out
}

/** Group dep entries by declared kind. */
function entriesByClass(dep: JsonRecord): EntriesByClass {
  const by: EntriesByClass = { public_api: [], lifecycle_api: [], callback_api: [], internal_static: [] }
  const entries = dep.entries
  if (!Array.isArray(entries)) return by
  for (const item of entries) {
    if (!isRecord(item)) continue
    const kindValue = pyTruthy(item.kind) ? item.kind : pyTruthy(item.function_type) ? item.function_type : ''
    if (typeof kindValue !== 'string') continue
    if (kindValue === 'public_api') by.public_api.push(item)
    else if (kindValue === 'lifecycle_api') by.lifecycle_api.push(item)
    else if (kindValue === 'callback_api') by.callback_api.push(item)
    else if (kindValue === 'internal_static') by.internal_static.push(item)
  }
  return by
}

/** Read an entry name as a string. */
function entryName(entry: JsonRecord): string {
  return typeof entry.name === 'string' ? entry.name : pyStr(entry.name)
}

/** Whether a reachable internal_static is marked reachable by a dep obligation. */
function funcStaticReachable(dep: JsonRecord, name: string): boolean {
  const obligations = dep.coverage_obligations
  if (!Array.isArray(obligations)) return false
  for (const item of obligations) {
    if (!isRecord(item)) continue
    const reachability = pyTruthy(item.reachability) ? item.reachability : 'N/A'
    if (item.function === name && reachability !== 'N/A' && reachability !== '') return true
  }
  return false
}

/** Emit the result payload as pretty JSON. */
function finish(result: ScenarioResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the minimum scenario gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: ScenarioResult = { ok: true, stats: {}, issues: [] }
  let dep: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, args.dep), 'utf8'))
    if (!isRecord(parsed)) throw new Error('dep json root is not a JSON object')
    dep = parsed
  } catch (error) {
    result.ok = false
    result.issues.push(`dep json 读取失败: ${errorMessage(error)}（先完成 dep-analysis 步）`)
    return finish(result, 1)
  }
  const rows = scenarioRows(resolve(cwd, args.scenarios))
  if (rows.length === 0) {
    result.ok = false
    result.issues.push(`场景矩阵表解析为 0 行（${args.scenarios}）——按 §3.2 列格式补全`)
    return finish(result, 1)
  }

  const rawScope = dep.effective_test_scope
  const scope = (pyTruthy(rawScope) ? pyStr(rawScope) : 'full').toLowerCase()
  const by = entriesByClass(dep)
  const perFunc = new Map<string, ScenarioRow[]>()
  for (const row of rows) {
    const existing = perFunc.get(row.func)
    if (existing === undefined) perFunc.set(row.func, [row])
    else existing.push(row)
  }

  const typesOf = (name: string): Set<string> => {
    const out = new Set<string>()
    for (const row of perFunc.get(name) ?? []) {
      const lower = row.type.toLowerCase()
      let resolved = ''
      if (row.type.length > 0 && !TYPE_ALIASES.get(lower)) {
        resolved = TYPE_ALIASES.get(row.type.replace(/\s|_/g, '').toLowerCase()) ?? ''
      } else {
        resolved = TYPE_ALIASES.get(lower) ?? ''
      }
      if (resolved.length === 0) {
        const raw = row.type.replace(/[\s_]/g, '').toLowerCase()
        for (const [key, value] of TYPE_ALIASES) {
          if (raw.length > 0 && (raw.includes(key.replaceAll('_', '')) || raw.includes(value))) {
            resolved = value
            break
          }
        }
      }
      if (resolved.length === 0) resolved = 'unknown'
      if (row.na.length === 0 || NA_MARK.test(row.na)) continue
      out.add(resolved)
    }
    return out
  }

  const naOf = (name: string): boolean => {
    for (const row of perFunc.get(name) ?? []) {
      if (row.na.length > 0 && !NA_MARK.test(row.na)) return true
    }
    return false
  }

  const seenSids = new Set<string>()
  for (const row of rows) {
    if (!SID_RE.test(row.sid)) {
      result.issues.push(`scenario_id 格式违规: ${row.sid.length > 0 ? row.sid : '(空)'}（须 MOD{NNN}-FUNC-SCENARIO）`)
    }
    if (row.key.length > 0 && (KEY_SEQ_RE.test(row.key) || Array.from(row.key).length < 3)) {
      result.issues.push(`scenario_key 非语义键: ${row.sid}（key=${row.key}）`)
    }
    if (seenSids.has(row.sid)) result.issues.push(`scenario_id 重复: ${row.sid}`)
    seenSids.add(row.sid)
  }

  const judge: [string, string][] = []
  let regression: string[] = []
  if (scope === 'changed-api-lite') {
    const changed = Array.isArray(dep.changed_api_list) ? dep.changed_api_list : []
    for (const item of changed) {
      judge.push([typeof item === 'string' ? item : pyStr(item), 'public_api'])
    }
    const regressionRaw = dep.minimal_regression_entries
    if (Array.isArray(regressionRaw)) {
      regression = regressionRaw.map(item => typeof item === 'string' ? item : pyStr(item))
    }
  } else {
    for (const entry of by.public_api) judge.push([entryName(entry), 'public_api'])
    for (const entry of by.lifecycle_api) judge.push([entryName(entry), 'lifecycle_api'])
    for (const entry of by.callback_api) judge.push([entryName(entry), 'callback_api'])
  }

  for (const [name, cls] of judge) {
    const types = typesOf(name)
    if (naOf(name)) continue
    if (types.size === 0) {
      result.issues.push(`${cls} ${name}: 0 场景且无 N/A/waiver 理由`)
      continue
    }
    let ok = false
    if (cls === 'callback_api') {
      ok = types.has('normal') && (types.has('negative') || types.has('noop') || types.has('boundary') || types.has('callback'))
    } else if (cls === 'lifecycle_api') {
      ok = types.has('normal') && (types.has('dependency_fail') || types.has('noop') || types.has('state_transition'))
    } else {
      ok = types.has('normal') && types.has('negative')
    }
    if (!ok) result.issues.push(`${cls} ${name}: 最低场景门未达（types=${pyList([...types].sort())}）`)
  }

  for (const name of regression) {
    if ((perFunc.get(name)?.length ?? 0) === 0 && !naOf(name)) {
      result.issues.push(`minimal_regression ${name}: 无 smoke 场景且无 N/A 理由`)
    }
  }

  const coveredBy = new Set(perFunc.keys())
  for (const entry of by.internal_static) {
    const name = entryName(entry)
    if (!funcStaticReachable(dep, name)) continue
    if (!coveredBy.has(name) && !naOf(name)) {
      result.issues.push(`internal_static ${name}: 可达但无场景间接覆盖且无 N/A`)
    }
  }

  const hasMock = pyTruthy(dep.mock_headers)
  for (const entry of [...by.public_api, ...by.lifecycle_api]) {
    const name = entryName(entry)
    if (naOf(name)) continue
    const proto = typeof entry.proto === 'string' ? entry.proto : ''
    const types = typesOf(name)
    if ((proto.includes('*') || /\blen\b|\bsize\b|\bcount\b/i.test(proto))
      && !(types.has('negative') || types.has('boundary') || types.has('overflow'))) {
      result.issues.push(`${name}: 参数化原型缺参数相关场景（negative/boundary/overflow）`)
    }
    if (hasMock && !types.has('dependency_fail') && scope === 'full') {
      result.issues.push(`${name}: 有 Mock 依赖但缺 dependency_fail 场景`)
    }
  }

  const stats: JsonRecord = {}
  const files = Array.isArray(dep.source_files_impl) ? dep.source_files_impl : []
  if (files.length > 0) {
    const coveredFiles = new Set<string>()
    const obligations = dep.coverage_obligations
    if (Array.isArray(obligations)) {
      for (const item of obligations) {
        if (!isRecord(item)) continue
        if ((item.function_type === 'file_level_na' || pyTruthy(item.na_reason)) && pyTruthy(item.source_file)) {
          coveredFiles.add(typeof item.source_file === 'string' ? item.source_file : pyStr(item.source_file))
        }
      }
    }
    stats.file_coverage_total = coveredFiles.size
  }
  Object.assign(stats, {
    scope,
    entries_total: by.public_api.length + by.lifecycle_api.length + by.callback_api.length + by.internal_static.length,
    public_total: by.public_api.length,
    lifecycle_total: by.lifecycle_api.length,
    callback_total: by.callback_api.length,
    static_total: by.internal_static.length,
    scenarios_total: rows.length,
    unique_funcs: perFunc.size,
    na_marked_funcs: [...perFunc.keys()].filter(name => naOf(name)).length,
  })
  result.stats = stats
  if (result.issues.length > 0) result.ok = false
  return finish(result, result.ok ? 0 : 1)
}
