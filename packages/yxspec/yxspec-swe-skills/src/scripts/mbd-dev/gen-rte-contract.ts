/**
 * Build the complete RTE contract from the signal map / SW-IF registry plus
 * plan frontmatter (stage 4), fail-closed with explicit fallback escape hatch.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/gen-rte-contract
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  globPaths,
  isDir,
  isFile,
  isRecord,
  pyKey,
  pyRepr,
  pyStr,
  splitLines,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import { ArchError, loadArchModules } from './mbd-arch.ts'
import { validateRteSignal } from './mbd-contract.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const C_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const SCOPE_ELEMENT_ENUM = new Set(['state', 'transition', 'timer', 'port', 'subsystem', 'none'])
const CTYPE_MAP: Readonly<Record<string, string>> = {
  boolean: 'boolean_T',
  boolean_T: 'boolean_T',
  uint8: 'uint8_t',
  uint8_t: 'uint8_t',
  uint8_T: 'uint8_t',
  uint16: 'uint16_t',
  uint16_t: 'uint16_t',
  uint16_T: 'uint16_t',
  uint32: 'uint32_t',
  uint32_t: 'uint32_t',
  uint32_T: 'uint32_t',
  int8: 'int8_t',
  int8_t: 'int8_t',
  int8_T: 'int8_t',
  int16: 'int16_t',
  int16_t: 'int16_t',
  int16_T: 'int16_t',
  int32: 'int32_t',
  int32_t: 'int32_t',
  int32_T: 'int32_t',
}

/** Normalize a C type to the standard contract spelling. */
function normCtype(raw: unknown): string {
  if (!raw) return 'boolean_T'
  return CTYPE_MAP[String(raw)] ?? String(raw)
}

/** Resolve the single sw-contract-registry JSON file. */
function resolveRegistry(registryGlob: string, cwd: string): JsonRecord {
  let files = globPaths(cwd, registryGlob)
  if (files.length === 0) {
    throw new ArchError(`无 sw-contract-registry-*.json（case: ${registryGlob}）`)
  }
  if (files.length > 1) files = [...files].sort()
  const first = files[0] ?? ''
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(resolve(cwd, first), 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ArchError(`registry 非法: ${first}（${detail}）`)
  }
  if (!isRecord(parsed)) throw new ArchError(`registry 非法: ${first}`)
  return parsed
}

/** Strip characters from both ends of a string. */
function stripChars(text: string, chars: string): string {
  let start = 0
  let end = text.length
  while (start < end && chars.includes(text[start] ?? '')) start++
  while (end > start && chars.includes(text[end - 1] ?? '')) end--
  return text.slice(start, end)
}

/**
 * Extract RTE-style signal rows from `sw-if/MOD-<nnn>.md` parameter tables,
 * preferring current single-mod filenames and falling back to legacy double-mod.
 * @param swIfDir - SW-IF directory.
 * @param moduleId - module id (MOD-NNN).
 * @param moduleName - module name (unused, retained for signature parity).
 * @param cwd - base directory for relative paths.
 * @returns extracted signal rows.
 */
export function iterIfSignalRows(
  swIfDir: string,
  moduleId: string,
  moduleName: string,
  cwd = '.',
): JsonRecord[] {
  void moduleName
  const rows: JsonRecord[] = []
  const idx = moduleId.split('-')[1] ?? ''
  const numeric = Number.parseInt(idx, 10)
  const padded = Number.isFinite(numeric) ? String(numeric).padStart(3, '0') : 'NaN'
  let candidates: string[] = []
  if (swIfDir) {
    const prefix = join(swIfDir, `sw-if-*-if-mod-${padded}.md`)
    candidates = globPaths(cwd, prefix).sort()
    if (candidates.length === 0) {
      const legacy = join(swIfDir, `sw-if-*-if-mod-mod-${padded}.md`)
      candidates = globPaths(cwd, legacy).sort()
    }
  }
  if (candidates.length === 0) return rows
  const text = readFileSync(resolve(cwd, candidates[0] ?? ''), 'utf8')
  const re = /\|\s*([A-Za-z_]\w*)\s*\|\s*(\w+(?:\s*\*)?)\s*\|\s*(IN|OUT)\s*\|/g
  for (const match of text.matchAll(re)) {
    const name = match[1] ?? ''
    const rawCtype = stripChars(match[2] ?? '', ' *')
    const direction = match[3] ?? ''
    rows.push({ name, ctype: normCtype(rawCtype), dims: [], direction })
  }
  return rows
}

/** Parse a task book's YAML frontmatter subset. */
function parseFrontmatter(text: string): JsonRecord {
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n/.exec(text)
  if (match === null) return {}
  const body = match[1] ?? ''
  const out: JsonRecord = {}
  let curListKey: string | null = null
  for (const line of splitLines(body)) {
    const stripped = line.trim()
    if (!stripped || stripped.startsWith('#')) continue
    const isListItem = stripped.startsWith('- ')
    if (!isListItem && !(line.startsWith(' ') || line.startsWith('\t'))) curListKey = null
    if (isListItem) {
      const itemText = stripped.slice(2).trim()
      if (curListKey === null) continue
      const parsed = parseFlowItem(itemText)
      if (parsed === null) {
        throw new ArchError(
          `frontmatter 列表项解析失败: ${JSON.stringify(itemText.slice(0, 80))}`
          + '（规范：flow 风格 {k: v, ...} 每条一行）',
        )
      }
      const list = out[curListKey]
      if (Array.isArray(list)) list.push(parsed)
      continue
    }
    if (line.includes(':')) {
      const separator = line.indexOf(':')
      const key = line.slice(0, separator).trim()
      const valueRaw = stripChars(line.slice(separator + 1).trim(), '"\'')
      if (valueRaw === '') {
        out[key] = []
        curListKey = key
      } else {
        const lower = valueRaw.toLowerCase()
        if (lower === 'true' || lower === 'yes') out[key] = true
        else if (lower === 'false' || lower === 'no') out[key] = false
        else out[key] = valueRaw
        curListKey = null
      }
    }
  }
  return out
}

/** Parse one flow-style list item or bare scalar. */
function parseFlowItem(text: string): unknown {
  if (text.startsWith('{')) {
    if (!text.endsWith('}')) return null
    const inner = text.slice(1, -1)
    const item: JsonRecord = {}
    let depth = 0
    const parts: string[] = []
    let buffer = ''
    for (const ch of inner) {
      if (ch === '[' || ch === '{') depth++
      else if (ch === ']' || ch === '}') depth--
      if (ch === ',' && depth === 0) {
        parts.push(buffer)
        buffer = ''
      } else {
        buffer += ch
      }
    }
    if (buffer) parts.push(buffer)
    for (const part of parts) {
      if (!part.includes(':')) return null
      const separator = part.indexOf(':')
      const key = part.slice(0, separator).trim()
      const value = stripChars(part.slice(separator + 1).trim(), '"\'')
      const lower = value.toLowerCase()
      if (lower === 'true') item[key] = true
      else if (lower === 'false') item[key] = false
      else if (/^-?\d+$/.test(value)) item[key] = Number.parseInt(value, 10)
      else if (value.startsWith('[') && value.endsWith(']')) {
        const innerList = value.slice(1, -1).trim()
        item[key] = innerList
          ? innerList.split(',').map(itemText => stripChars(itemText.trim(), '"\'') )
          : []
      } else item[key] = value
    }
    return item
  }
  return text
}

/** Resolve one module's first task period or a fallback. */
function modulePeriod(planByModule: Map<string, JsonRecord>, mn: string, fallback: unknown): unknown {
  const entry = planByModule.get(mn)
  if (entry !== undefined) {
    const tasks = entry.tasks
    if (Array.isArray(tasks) && tasks.length > 0 && tasks[0]) return tasks[0]
  }
  return fallback
}

/** Sanitize a name into a C identifier. */
function sanitize(name: string): string {
  let out = name.replace(/[^A-Za-z0-9_]/g, '_')
  if (!out) out = 'sig'
  if (!/^[A-Za-z_]/.test(out[0] ?? '')) out = `_${out}`
  return out
}

/** Whether the task book scope schema is at least the given major version. */
function scopeSchemaAtLeast(version: unknown, minimum: number): boolean {
  const match = /(\d+)/.exec(String(version))
  return match !== null && Number.parseInt(match[1] ?? '0', 10) >= minimum
}

/**
 * Parse and fail-closed validate task-book `scope_items`.
 * @param planEntry - plan frontmatter entry.
 * @param moduleName - module name for diagnostics.
 * @param signals - generated RTE signals.
 * @param tasks - generated RTE tasks.
 * @param onWarn - stderr warning sink.
 * @returns normalized scope item rows.
 */
export function parseScopeItems(
  planEntry: JsonRecord,
  moduleName: string,
  signals: readonly JsonRecord[],
  tasks: readonly JsonRecord[],
  onWarn?: (message: string) => void,
): JsonRecord[] {
  const rawItems = asArray(planEntry.scope_items)
  if (rawItems.length === 0) {
    const planFile = 'plan_file' in planEntry ? planEntry.plan_file : '?'
    throw new ArchError(
      `模块 ${moduleName} 任务书缺 scope_items`
      + '（fail-closed：v2 起行为分工契约不得为空，'
      + `任务书 ${pyStr(planFile)} frontmatter 须声明 scope_items[]）`,
    )
  }
  const sigNames = new Set<unknown>(signals.map(signal => signal.name))
  const periodDefined = tasks.length > 0 && tasks.some(task => Boolean(task.period_ms))
  const strict = scopeSchemaAtLeast(planEntry.scope_items_schema || '', 3)
  const legacyGaps: string[] = []
  const out: JsonRecord[] = []
  for (const [i, rawItem] of rawItems.entries()) {
    if (!isRecord(rawItem)) throw new ArchError(`模块 ${moduleName} scope_items[${i}] 非对象`)
    const it = rawItem
    const swr = it.swr || ''
    const item = it.item || ''
    const inModel = it.in_model
    const elem = typeof it.model_element === 'string' ? it.model_element : ''
    const note = typeof it.wrapper_note === 'string' ? it.wrapper_note : ''
    if (!swr || !item) throw new ArchError(`模块 ${moduleName} scope_items[${i}] 缺 swr/item`)
    const ref = typeof it.signal === 'string' ? it.signal : ''
    if (inModel === true) {
      if (!SCOPE_ELEMENT_ENUM.has(elem) || elem === 'none') {
        const allowed = [...SCOPE_ELEMENT_ENUM].filter(value => value !== 'none').sort()
        throw new ArchError(
          `模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）in_model=true `
          + `但 model_element 非法（${pyRepr(elem)}；枚举=${pyRepr(allowed)}）`,
        )
      }
      if (ref && !sigNames.has(ref)) {
        throw new ArchError(
          `模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）点名信号 ${ref} `
          + '不在 rte_signals（fail-closed：先扩 rte-signal-map 再 in_model=true）',
        )
      }
      if (['timer', 'state', 'transition'].includes(elem) && !periodDefined) {
        throw new ArchError(
          `模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）model_element=${elem} `
          + '但任务书 tasks 无 period_ms（fail-closed：时基不可表达）',
        )
      }
      if (elem === 'state') {
        const states = asArray(it.states).filter(value => String(value).trim().length > 0)
        const reason = String(it.states_singleton_reason || '').trim()
        if (states.length < 2 && !reason) {
          const gap = `scope_items[${i}]（${pyStr(swr)}）model_element=state 但无状态集`
            + '（states 少于 2 项且未给 states_singleton_reason）'
          if (strict) {
            throw new ArchError(
              `模块 ${moduleName} ${gap}——fail-closed（v3）：下游将无从推导`
              + '预期状态数，形态漂移无基准可判',
            )
          }
          legacyGaps.push(gap)
        }
      } else if (elem === 'transition') {
        if (asArray(it.transitions).length === 0) {
          const gap = `scope_items[${i}]（${pyStr(swr)}）model_element=transition 但无迁移语义`
            + '（transitions 为空）'
          if (strict) {
            throw new ArchError(`模块 ${moduleName} ${gap}——fail-closed（v3）：迁移无判据`)
          }
          legacyGaps.push(gap)
        }
      }
    } else if (inModel === false) {
      if (elem !== 'none') {
        throw new ArchError(
          `模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）in_model=false `
          + `但 model_element=${pyRepr(elem)}（必须为 none）`,
        )
      }
      if (!note) {
        throw new ArchError(
          `模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）in_model=false `
          + '但 wrapper_note 为空（wrapper 承载职责必须显式登记）',
        )
      }
    } else {
      throw new ArchError(`模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）缺 in_model 布尔值`)
    }
    if (ref && !sigNames.has(ref) && inModel === false) {
      throw new ArchError(
        `模块 ${moduleName} scope_items[${i}]（${pyStr(swr)}）点名信号 ${ref} 不在 rte_signals`,
      )
    }
    const states = asArray(it.states).filter(value => String(value).trim().length > 0).map(String)
    const transitionsRaw = asArray(it.transitions)
    out.push({
      swr,
      item,
      in_model: inModel,
      model_element: elem,
      signal: typeof it.signal === 'string' && it.signal.length > 0 ? it.signal : '',
      wrapper_note: note,
      states,
      states_singleton_reason: String(it.states_singleton_reason || ''),
      transitions: [...transitionsRaw],
    })
  }
  if (legacyGaps.length > 0) {
    const tail = legacyGaps.length > 3 ? ' …' : ''
    onWarn?.(
      `[gen_rte_contract] 注意：模块 ${moduleName} 的任务书未声明 scope_items_schema`
      + `（存量口径，不阻断），${legacyGaps.length} 条 state/transition 条目缺结构字段`
      + `（状态集/迁移语义）：${pyRepr(legacyGaps.slice(0, 3))}${tail}`,
    )
  }
  return out
}

/** Build signal map module lookup. */
function mapSignalModules(signalMap: JsonRecord): Map<string, JsonRecord> {
  const map = new Map<string, JsonRecord>()
  for (const item of asArray(signalMap.modules)) {
    if (isRecord(item) && typeof item.module_name === 'string') map.set(item.module_name, item)
  }
  return map
}

/** Convert a module id's numeric suffix to a 3-digit suffix. */
function moduleSuffix(moduleId: unknown): string {
  const parts = String(moduleId).split('-')
  const numeric = Number.parseInt(parts[1] ?? '', 10)
  return Number.isNaN(numeric) ? 'NaN' : String(numeric).padStart(3, '0')
}

/** Split a dotted name and return the final segment. */
function lastDotSegment(value: string): string {
  const dot = value.lastIndexOf('.')
  return dot < 0 ? value : value.slice(dot + 1)
}

/** Build the complete RTE contract from architecture, registry, plan, and signal map. */
function buildRteContract(
  archModulesPath: string,
  swIfDir: string,
  registryGlob: string,
  planDir: string,
  specId = '',
  signalMapPath = '',
  allowFallback = false,
  cwd = '.',
  onWarn?: (message: string) => void,
): JsonRecord {
  const archModules = loadArchModules(archModulesPath)
  const registry = resolveRegistry(registryGlob, cwd)
  const dscMap = new Map<string, JsonRecord>()
  for (const block of asArray(registry.dsc_contract)) {
    if (!isRecord(block)) continue
    dscMap.set(pyKey(block.share_data), block)
  }
  const dsc = [...dscMap.values()]
  const idByName = new Map<string, unknown>()
  for (const module of archModules) {
    if (typeof module.module_name === 'string') idByName.set(module.module_name, module.module_id)
  }
  const mbd = archModules.filter(module => module.mode === 'mbd')

  const planByModule = new Map<string, JsonRecord>()
  const resolvedPlanDir = resolve(cwd, planDir)
  if (isDir(resolvedPlanDir)) {
    const books = globPaths(cwd, join(planDir, 'MOD-*.md')).sort()
    for (const book of books) {
      const fm = parseFrontmatter(readFileSync(resolve(cwd, book), 'utf8'))
      const mn = typeof fm.module_name === 'string' ? fm.module_name : ''
      if (!mn) continue
      const scopeSchemaRaw = fm.scope_items_schema
      const scopeSchema = scopeSchemaRaw ? pyStr(scopeSchemaRaw) : ''
      planByModule.set(mn, {
        module_id: fm.module_id ?? '',
        rte_refs: Array.isArray(fm.rte_signals) ? [...fm.rte_signals] : [],
        tasks: asArray(fm.tasks).map(task => (isRecord(task) ? task.period_ms : task)),
        scope_items_schema: scopeSchema,
        scope_items: asArray(fm.scope_items).filter(isRecord),
        plan_file: book,
      })
    }
  }

  let signalMap: JsonRecord | null = null
  if (signalMapPath) {
    if (!isFile(resolve(cwd, signalMapPath))) {
      if (allowFallback) {
        onWarn?.(
          `[gen_rte_contract] WARN: signal-map 缺失 (${signalMapPath})，`
          + '--allow-fallback 显式回退启发式（contract_src=fallback，门禁将阻断）',
        )
      } else {
        throw new ArchError(
          `rte-signal-map.json 缺失: ${signalMapPath}`
          + '（fail-closed 不再静默回退；显式逃生仅经 --allow-fallback）',
        )
      }
    } else {
      try {
        const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, signalMapPath), 'utf8'))
        if (!isRecord(parsed)) throw new Error('signal-map 根节点必须为对象')
        signalMap = parsed
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new ArchError(`rte-signal-map.json 损坏: ${signalMapPath}（${detail}）`)
      }
    }
  }

  const modulesOut: JsonRecord[] = []
  for (const mod of mbd) {
    const mn = String(mod.module_name)
    const mid = String(mod.module_id)
    const signals: JsonRecord[] = []
    if (signalMap !== null) {
      const mapMods = mapSignalModules(signalMap)
      const sm = mapMods.get(mn)
      if (sm === undefined) {
        throw new ArchError(`signal map 缺模块 ${mn}（map 主源，缺即 fail-closed）`)
      }
      for (const rawSignal of asArray(sm.signals)) {
        if (!isRecord(rawSignal)) continue
        const s = rawSignal
        if (!s.producer) {
          throw new ArchError(
            `signal map 信号 ${pyStr(s.rte_name)}（${mn}）缺 producer`
            + '（fail-closed：R3 §7.1 显式生产者；IN 信号为上游模块，不允许默认当前模块）',
          )
        }
        const sig: JsonRecord = {
          id: s.interface_id,
          name: s.rte_name,
          ctype: normCtype(s.ctype),
          dims: s.dims || [],
          direction: s.direction,
          producer: s.producer,
          consumers: s.consumers || [],
          period_ms: sm.period_ms || modulePeriod(planByModule, mn, 5),
          default: 'default' in s ? s.default : false,
          derived_from: s.derived_from || [],
        }
        if (s.value_domain) sig.value_domain = s.value_domain
        const mp = typeof s.model_port === 'string' ? s.model_port : ''
        if (mp) sig.model_port = lastDotSegment(mp)
        const me = typeof s.model_element === 'string' ? s.model_element : ''
        if (me) sig.model_element = lastDotSegment(me)
        if (s.storage_class) sig.storage_class = s.storage_class
        signals.push(sig)
      }
    } else {
      for (const block of dsc) {
        const publishers = asArray(block.publisher_modules)
        const subscribers = asArray(block.subscriber_modules)
        if (!publishers.includes(mid) && !subscribers.includes(mid)) continue
        const base = String(block.share_data ?? '')
        let name = `${mn}_${base.replace(/^g_/, '')}`
        if (!C_IDENT_RE.test(name)) name = sanitize(name)
        const isPub = publishers.includes(mid)
        const direction = isPub ? 'OUT' : 'IN'
        const knownId = idByName.get(mn)
        const derivedFrom = [
          'sw-contract-registry-x1-bcm-2026.json',
          knownId !== undefined && knownId !== ''
            ? `sw-if/sw-if-${specId}-if-mod-${moduleSuffix(knownId)}.md`
            : 'sw-if',
        ]
        signals.push({
          id: `${mid}:${base}`,
          name,
          ctype: normCtype(block.share_data_type),
          dims: [],
          direction,
          producer: publishers.length > 0 ? publishers[0] : mid,
          consumers: block.subscriber_modules || [],
          period_ms: modulePeriod(planByModule, mn, 5),
          default: false,
          derived_from: derivedFrom,
        })
      }
      for (const row of iterIfSignalRows(swIfDir, mid, mn, cwd)) {
        const name = sanitize(String(row.name))
        if (signals.some(signal => signal.name === name)) continue
        signals.push({
          id: `${mid}:if:${String(row.name)}`,
          name,
          ctype: row.ctype,
          dims: row.dims,
          direction: row.direction,
          producer: mid,
          consumers: row.consumers || [],
          period_ms: modulePeriod(planByModule, mn, 5),
          default: false,
          derived_from: [`sw-if/sw-if-${specId}-if-mod-${moduleSuffix(mid)}.md`],
        })
      }
    }
    const uniq = new Map<string, JsonRecord>()
    for (const signal of signals) {
      const key = String(signal.id)
      if (uniq.has(key)) continue
      uniq.set(key, signal)
    }
    const uniqueSignals = [...uniq.values()]
    for (const signal of uniqueSignals) {
      const errs = validateRteSignal(signal)
      if (errs.length > 0) {
        throw new ArchError(
          `RTE 信号非法: ${pyStr(signal.name)}: ${errs.slice(0, 3).join(';')}`,
        )
      }
    }
    const ids = uniqueSignals.map(signal => String(signal.id))
    if (new Set(ids).size !== ids.length) {
      throw new ArchError(`模块 ${mn} 存在重复 RTE 信号 id`)
    }
    let tasks: JsonRecord[] = [{ period_ms: modulePeriod(planByModule, mn, 5) }]
    if (signalMap !== null) {
      const sm2 = mapSignalModules(signalMap).get(mn)
      if (sm2 !== undefined && sm2.period_ms) tasks = [{ period_ms: sm2.period_ms }]
    }
    const scope = parseScopeItems(planByModule.get(mn) ?? {}, mn, uniqueSignals, tasks, onWarn)
    modulesOut.push({
      module: mn,
      module_id: mid,
      signals: uniqueSignals,
      tasks,
      scope,
    })
  }
  for (const module of modulesOut) {
    if (asArray(module.signals).length === 0) {
      throw new ArchError(
        `模块 ${pyStr(module.module)}（${pyStr(module.module_id)}）RTE signals==0`
        + '（fail-closed：MBD 模块 RTE 契约不得为空，检查 rte-signal-map.json 声明）',
      )
    }
  }
  return {
    schema: 'yxspec.rte-contract/v2',
    spec_id: specId,
    modules: modulesOut,
    contract_src: signalMap !== null ? 'signal-map' : 'fallback',
  }
}

/** Model-facing description of the RTE contract generator. */
export const description = 'Build the complete rte_contract.json from the explicit signal map or SW-IF '
  + 'registry plus plan frontmatter, failing closed unless --allow-fallback is given.'

/** Operation parameters mirroring the original `gen_rte_contract.py` CLI flags. */
export const parameters = {
  archModules: {
    type: 'string',
    required: true,
    description: '.arch_modules.json path.',
  },
  swIfDir: {
    type: 'string',
    description: 'SW-IF directory (default project/specs/sw-arch/sw-if).',
  },
  registryGlob: {
    type: 'string',
    description: 'SW contract registry glob (default project/specs/sw-arch/sw-contract-registry-*.json).',
  },
  planDir: {
    type: 'string',
    description: 'Task-book plan directory (default project/tasks/mbd-dev/plan).',
  },
  signalMap: {
    type: 'string',
    description: 'rte-signal-map.json explicit mapping source (default project/specs/mbd-swe/rte-signal-map.json).',
  },
  allowFallback: {
    type: 'boolean',
    description: 'Explicit escape hatch: fall back to heuristics when signal-map is missing.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'rte_contract.json output path.',
  },
  specId: {
    type: 'string',
    description: 'spec_id written into the contract.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the RTE contract generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and the contract.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const archPath = resolve(ctx.cwd, args.archModules)
  const outPath = resolve(ctx.cwd, args.out)
  const lines: string[] = []
  const warn = (line: string): void => {
    lines.push(line)
  }
  let contract: JsonRecord
  try {
    contract = buildRteContract(
      archPath,
      args.swIfDir ?? 'project/specs/sw-arch/sw-if',
      args.registryGlob ?? 'project/specs/sw-arch/sw-contract-registry-*.json',
      args.planDir ?? 'project/tasks/mbd-dev/plan',
      args.specId ?? '',
      args.signalMap ?? 'project/specs/mbd-swe/rte-signal-map.json',
      args.allowFallback ?? false,
      ctx.cwd,
      warn,
    )
  } catch (error) {
    if (error instanceof ArchError) {
      lines.push(`[gen_rte_contract] BLOCK: ${error.message}`)
      return { exitCode: 2, output: lines.join('\n') }
    }
    throw error
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(contract, null, 2), 'utf8')
  const modules = asArray(contract.modules)
  const total = modules.reduce<number>((sum, module) => sum + asArray(isRecord(module) ? module.signals : []).length, 0)
  lines.push(`[gen_rte_contract] ${modules.length} modules / ${total} signals → ${args.out}`)
  return { exitCode: 0, output: lines.join('\n'), data: contract }
}
