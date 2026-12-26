/**
 * Bind trigger-map entries to message-ID anchors, validate closure, and render
 * v2 mapping tables plus the registry-gap list. Converted from
 * `binding-registry-anchor.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/binding-registry-anchor
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { concepts as conceptsOf } from './synonyms.ts'
import {
  best,
  CLASS_CATEGORY,
  INDICATOR_STATE_SEMANTICS,
  load as loadMsgIds,
  match as matchMsgIds,
} from './msg-id-index.ts'
import type { MsgId } from './msg-id-index.ts'

const EXIT_OK = 0
const EXIT_INPUT = 1
const EXIT_VALIDATION = 2

const TRIGGER_MAP_NAME = 'ui-trigger-map-{spec}.json'
const REGISTRY_NAME = 'sw-contract-registry-{spec}.json'
const ID_MAP_NAME = 'id-map-{spec}.json'
const MAPPING_V2_NAME = 'ui-ue-mapping-{page}.md'
const REGISTRY_DIFF_NAME = 'registry-diff-{spec}.md'

/** Auxiliary action-verb patterns for interface-function evidence. */
const ACTION_PATTERNS: Readonly<Record<string, RegExp>> = {
  value_refresh: /(set|update|refresh|show|display)/i,
  state_light: /(set|show|hide|visible|state|light|indicate)/i,
  page_switch: /(switch|goto|go_to|enter|open|jump|push|pop)/i,
}

const PREFIXES = ['img_', 'label_', 'lbl_', 'dclock_', 'clock_', 'icon_', 'btn_'] as const
const SUFFIXES = ['_value', '_unit', '_on', '_off', '_text', '_num', '_icon'] as const

const ROW_RE = /^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/

type JsonRecord = Record<string, unknown>

/** One flattened interface-contract function entry. */
interface RegistryFunction {
  module_id: string
  function: string
  api_id: unknown
  signature: unknown
}

/** Auxiliary interface match attached to an entry. */
interface AuxInterface {
  function: string
  module_id?: unknown
  api_id?: unknown
  candidates?: string[]
  confidence: 'unique' | 'ambiguous'
}

/** One parsed v1 mapping-table row with raw coordinate text. */
interface MappingV1Row {
  z: number
  component: string
  asset: string
  xy: string
  wh: string
  desc: string
}

/** One registry-diff (gap) row. */
interface DiffRow {
  swr_id: unknown
  swr_brief: unknown
  component: unknown
  binding_class: unknown
  trigger: unknown
  reason: string
  suggested: string
}

/** Model-facing description of binding-anchor validation. */
export const description = 'Bind trigger-map entries to message-ID anchors, validate id-map/signal-binding/registry '
  + 'closure, render v2 mapping tables and registry-diff, and rewrite the trigger map.'

/** Operation parameters mirroring the original `binding-registry-anchor.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'Product config path (top-level spec_id source).',
  },
  uiDir: {
    type: 'string',
    required: true,
    description: 'Directory holding the trigger map and rendered v2 tables.',
  },
  pagesDir: {
    type: 'string',
    required: true,
    description: 'Upstream restore artifact root (pages/*).',
  },
  registryDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-contract-registry-<spec>.json.',
  },
  registryStatusOk: {
    type: 'string',
    required: true,
    description: 'Comma-separated allowed registry validation statuses.',
  },
  msgIds: {
    type: 'string',
    required: true,
    description: 'msg_ids.h path (primary binding anchor).',
  },
  signalBinding: {
    type: 'string',
    required: true,
    description: 'signal-binding.json path.',
  },
  srsDir: {
    type: 'string',
    required: true,
    description: 'SW-SRS directory holding id-map and sw-srs files.',
  },
  template: {
    type: 'string',
    required: true,
    description: 'v2 mapping-table template path.',
  },
  page: {
    type: 'string',
    description: 'Render only this target page.',
  },
  keep: {
    type: 'integer',
    default: 6,
    description: 'Maximum ambiguous candidates written per entry.',
  },
  write: {
    type: 'boolean',
    description: 'Write v2 tables, registry-diff, and trigger-map updates.',
  },
  root: {
    type: 'string',
    default: '.',
    description: 'Workspace root resolved against the caller working directory.',
  },
  specId: {
    type: 'string',
    description: 'Explicit spec id; overrides spec-config.',
  },
  json: {
    type: 'boolean',
    description: 'Print the payload as JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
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

/** Python-style stringification for interpolated values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pythonRepr(value)
}

/** Python-style repr for scalars and containers. */
function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`).join(', ')}}`
  }
  return typeof value === 'symbol' ? value.toString() : ''
}

/** Python list repr for arbitrary values. */
function pyListRepr(values: readonly unknown[]): string {
  return `[${values.map(pythonRepr).join(', ')}]`
}

/** Return a field value, or the fallback when the key is absent. */
function fieldValue(record: JsonRecord, key: string, fallback: unknown = null): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}
/* jscpd:ignore-end */

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Format a local timestamp as `YYYY-MM-DD HH:MM:SS`. */
function nowText(): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = new Date()
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Format JSON for stdout and files. */
function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/** Read and parse the product spec id. */
function readSpecId(specConfig: string): string {
  let text: string
  try {
    text = readFileSync(specConfig, 'utf8')
  } catch (_error) {
    return ''
  }
  const match = /"spec_id"\s*:\s*"([^"]+)"/.exec(text)
  return match?.[1]?.trim() ?? ''
}

/** Hash file bytes with SHA-256 truncated to 16 hex characters, or empty when absent. */
function sha256(path: string): string {
  if (!isFile(path)) return ''
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

/** Derive entry semantics from component name, SWR brief, and UI presentation. */
function entryConcepts(entry: JsonRecord): Set<number> {
  const text = [
    pyTruthy(fieldValue(entry, 'matched_component', '')) ? pyStr(entry.matched_component) : '',
    pyTruthy(fieldValue(entry, 'swr_brief', '')) ? pyStr(entry.swr_brief) : '',
    pyTruthy(fieldValue(entry, 'ui_presentation', '')) ? pyStr(entry.ui_presentation) : '',
  ].join(' ')
  return conceptsOf(text)
}

/** Match one entry's semantics against the message-ID index. */
function matchMsgId(
  entry: JsonRecord,
  index: Readonly<Record<string, MsgId>>,
): readonly ['unique' | 'ambiguous' | 'none', MsgId[]] {
  const entryConceptSet = entryConcepts(entry)
  const bindingClassRaw = fieldValue(entry, 'binding_class', '')
  const bindingClass = typeof bindingClassRaw === 'string' ? bindingClassRaw : ''
  const hits = matchMsgIds(index, entryConceptSet, bindingClass)
  if (hits.length === 0) return ['none', []]
  const [conclusion, tied] = best(hits, entryConceptSet)
  return [conclusion, conclusion === 'ambiguous' ? tied : hits]
}

/** Extract semantic tokens from a component name after prefix/suffix stripping. */
function semanticToken(component: string, _swrBrief: string): string[] {
  let name = component || ''
  for (const prefix of PREFIXES) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length)
      break
    }
  }
  for (const suffix of SUFFIXES) {
    if (name.endsWith(suffix)) {
      name = name.slice(0, -suffix.length)
      break
    }
  }
  return name.split('_').filter(token => token.length >= 3)
}

/** Flatten interface_contract entries into a function list. */
function flattenRegistry(registry: JsonRecord): RegistryFunction[] {
  const out: RegistryFunction[] = []
  const contract = registry.interface_contract
  if (!isRecord(contract)) return out
  for (const [moduleId, apis] of Object.entries(contract)) {
    if (!Array.isArray(apis)) continue
    for (const api of apis) {
      if (!isRecord(api)) continue
      const fnRaw = fieldValue(api, 'function', '')
      const fn = pyTruthy(fnRaw) ? pyStr(fnRaw) : ''
      if (fn !== '') {
        out.push({
          module_id: moduleId,
          function: fn,
          api_id: pyTruthy(fieldValue(api, 'api_id', '')) ? api.api_id : '',
          signature: pyTruthy(fieldValue(api, 'signature', '')) ? api.signature : '',
        })
      }
    }
  }
  return out
}

/** Find auxiliary interface-function evidence without affecting status. */
function auxInterface(entry: JsonRecord, funcs: readonly RegistryFunction[]): AuxInterface | null {
  const bindingClassRaw = fieldValue(entry, 'binding_class', '')
  const pattern = typeof bindingClassRaw === 'string' ? ACTION_PATTERNS[bindingClassRaw] : undefined
  if (pattern === undefined) return null
  const componentRaw = fieldValue(entry, 'matched_component', '')
  const briefRaw = fieldValue(entry, 'swr_brief', '')
  const component = pyTruthy(componentRaw) ? pyStr(componentRaw) : ''
  const brief = pyTruthy(briefRaw) ? pyStr(briefRaw) : ''
  const tokens = semanticToken(component, brief)
  if (tokens.length === 0) return null
  const candidates = funcs.filter((item) => {
    const lower = item.function.toLowerCase()
    return tokens.some(token => lower.includes(token)) && pattern.test(lower)
  })
  if (candidates.length === 1) {
    const only = candidates[0]
    if (only === undefined) return null
    return {
      function: only.function,
      module_id: only.module_id,
      api_id: only.api_id,
      confidence: 'unique',
    }
  }
  if (candidates.length > 1) {
    return {
      function: '',
      candidates: candidates.slice(0, 5).map(item => item.function),
      confidence: 'ambiguous',
    }
  }
  return null
}

/** Parse the v1 mapping table's six-column rows. */
function parseMappingV1(path: string): MappingV1Row[] {
  const rows: MappingV1Row[] = []
  if (!isFile(path)) return rows
  const text = readFileSync(path, 'utf8')
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const match = ROW_RE.exec(rawLine.trim())
    if (match === null) continue
    const z = (match[1] ?? '').trim()
    const component = (match[2] ?? '').trim()
    const asset = (match[3] ?? '').trim()
    const xy = (match[4] ?? '').trim()
    const wh = (match[5] ?? '').trim()
    const desc = (match[6] ?? '').trim()
    if (component === '组件名' || /^-*$/.test(component)) continue
    rows.push({
      z: Number.parseInt(z, 10),
      component,
      asset,
      xy,
      wh,
      desc,
    })
  }
  return rows
}

/** Extract the lower-cased registry validation status. */
function registryStatus(registry: JsonRecord): string {
  const validation = registry.validation
  if (!isRecord(validation)) return ''
  const raw = validation.status
  return pyTruthy(raw) ? pyStr(raw).toLowerCase() : ''
}

/** Build an early input-error result. */
function inputError(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: EXIT_INPUT,
    output: asJson ? jsonText(payload) : '',
    data: payload,
  }
}

/**
 * Bind trigger-map entries to message-ID anchors and render closure artifacts.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const asJson = Boolean(args.json)
  const keep = args.keep ?? 6
  const specConfig = resolve(root, args.specConfig)
  const spec = args.specId || readSpecId(specConfig)
  if (!spec) {
    return inputError({
      ok: false,
      error: { code: 'SPEC_ID_UNAVAILABLE', message: `spec_id 不可得：${specConfig}` },
    }, asJson)
  }

  const uiDir = resolve(root, args.uiDir)
  const pagesDir = resolve(root, args.pagesDir)
  const tmPath = resolve(uiDir, TRIGGER_MAP_NAME.replace('{spec}', spec))
  const regPath = resolve(root, args.registryDir, REGISTRY_NAME.replace('{spec}', spec))
  const msgPath = resolve(root, args.msgIds)
  const sbPath = resolve(root, args.signalBinding)
  const idMapPath = resolve(root, args.srsDir, ID_MAP_NAME.replace('{spec}', spec))

  if (!isFile(tmPath)) {
    return inputError({
      ok: false,
      error: { code: 'TRIGGER_MAP_NOT_FOUND', message: `trigger-map 不存在：${tmPath}` },
    }, asJson)
  }
  if (!isFile(regPath)) {
    return inputError({
      ok: false,
      error: {
        code: 'REGISTRY_NOT_FOUND',
        message: `registry 不存在：${regPath}（先完成 SWE.3）`,
      },
    }, asJson)
  }

  try {
    const parsedTm: unknown = JSON.parse(readFileSync(tmPath, 'utf8'))
    const parsedRegistry: unknown = JSON.parse(readFileSync(regPath, 'utf8'))
    if (!isRecord(parsedTm)) throw new Error('trigger-map root is not a JSON object')
    if (!isRecord(parsedRegistry)) throw new Error('registry root is not a JSON object')
    const tm = parsedTm
    const registry = parsedRegistry
    const status = registryStatus(registry)
    const okStatus = new Set(
      args.registryStatusOk.split(',').map(item => item.trim().toLowerCase()).filter(item => item.length > 0),
    )
    if (!okStatus.has(status)) {
      return inputError({
        ok: false,
        error: {
          code: 'REGISTRY_NOT_FROZEN',
          message: `registry validation.status='${status}'（需 ${pyListRepr([...okStatus].sort())}）`,
        },
      }, asJson)
    }

    const msgIndex = loadMsgIds(msgPath)
    const msgIdCount = Object.keys(msgIndex).length
    if (msgIdCount === 0) {
      return inputError({
        ok: false,
        error: {
          code: 'MSG_IDS_NOT_FOUND',
          message: `消息 ID 头缺失/无可解析枚举：${msgPath}`
            + '（主绑定锚点，必需——先确认 app_src 已初始化）',
        },
      }, asJson)
    }

    const funcs = flattenRegistry(registry)
    const entriesRaw = tm.entries
    const entries = Array.isArray(entriesRaw) ? entriesRaw.filter(isRecord) : []
    let idMap: unknown = {}
    if (isFile(idMapPath)) {
      try {
        idMap = JSON.parse(readFileSync(idMapPath, 'utf8'))
      } catch (_error) {
        idMap = {}
      }
    }
    const bindingSignals = new Set<string>()
    if (isFile(sbPath)) {
      try {
        const parsedSignalBinding: unknown = JSON.parse(readFileSync(sbPath, 'utf8'))
        if (isRecord(parsedSignalBinding) && isRecord(parsedSignalBinding.signals)) {
          for (const key of Object.keys(parsedSignalBinding.signals)) bindingSignals.add(key)
        }
      } catch (_error) {
        bindingSignals.clear()
      }
    }

    const pageSet = new Set<string>()
    for (const entry of entries) {
      const targetPages = entry.target_pages
      if (!Array.isArray(targetPages)) continue
      for (const page of targetPages) pageSet.add(typeof page === 'string' ? page : pyStr(page))
    }
    const uiLocalRaw = tm.ui_local
    if (Array.isArray(uiLocalRaw)) {
      for (const item of uiLocalRaw) {
        if (!isRecord(item)) continue
        const targetPages = item.target_pages
        if (!Array.isArray(targetPages)) continue
        for (const page of targetPages) pageSet.add(typeof page === 'string' ? page : pyStr(page))
      }
    }
    let pages = [...pageSet].sort()
    if (args.page) pages = pageSet.has(args.page) ? [args.page] : []

    const problems: string[] = []
    const diffRows: DiffRow[] = []
    for (const entry of entries) {
      if (entry.binding_class === 'page_switch') {
        const [conclusion, hits] = matchMsgId(entry, msgIndex)
        if (conclusion === 'unique') {
          const top = hits[0]
          if (top !== undefined) {
            entry.msg_id = top.name
            entry.msg_id_value = top.value
            entry.status = 'page_switch'
          }
        } else {
          entry.status = 'pending_clarify'
          const candidateNames = hits.map(hit => hit.name).slice(0, keep)
          entry.msg_id_candidates = candidateNames
          diffRows.push({
            swr_id: fieldValue(entry, 'swr_id', null),
            swr_brief: fieldValue(entry, 'swr_brief', ''),
            component: '',
            binding_class: 'page_switch',
            trigger: fieldValue(entry, 'trigger', ''),
            reason: conclusion === 'none'
              ? '页切换事件 ID 无命中'
              : `多个候选事件 ID：${pyListRepr(candidateNames)}`,
            suggested: '人工选定 MSG_KEY_* / MSG_PAGE_*',
          })
        }
        continue
      }
      const statusRaw = fieldValue(entry, 'status', null)
      if (!(statusRaw === 'matched' || statusRaw === 'dynamic_done' || statusRaw === 'bound'
        || statusRaw === 'pending_new_api' || statusRaw === 'pending_clarify')) {
        continue
      }

      const [conclusion, hits] = matchMsgId(entry, msgIndex)
      entry.aux_interface = auxInterface(entry, funcs) ?? null
      if (conclusion === 'unique') {
        const top = hits[0]
        if (top !== undefined) {
          entry.msg_id = top.name
          entry.msg_id_value = top.value
          entry.msg_id_category = top.category
          if (entry.binding_class === 'state_light') {
            entry.state_values = INDICATOR_STATE_SEMANTICS
          }
          entry.status = 'bound'
          delete entry['msg_id_candidates']
        }
      } else if (conclusion === 'ambiguous') {
        entry.msg_id = ''
        entry.status = 'pending_clarify'
        const candidateNames = hits.map(hit => hit.name).slice(0, keep)
        entry.msg_id_candidates = candidateNames
        diffRows.push({
          swr_id: fieldValue(entry, 'swr_id', null),
          swr_brief: fieldValue(entry, 'swr_brief', ''),
          component: fieldValue(entry, 'matched_component', ''),
          binding_class: fieldValue(entry, 'binding_class', ''),
          trigger: fieldValue(entry, 'trigger', ''),
          reason: `并列候选消息 ID：${pyListRepr(candidateNames)}`,
          suggested: '人工选定（语义过于泛化，需业务判断）',
        })
      } else {
        entry.msg_id = ''
        entry.status = 'pending_new_api'
        const bindingClassRaw = fieldValue(entry, 'binding_class', '')
        const allowedRaw = typeof bindingClassRaw === 'string' ? CLASS_CATEGORY[bindingClassRaw] : undefined
        const allowedSorted = allowedRaw !== undefined ? [...allowedRaw].sort() : []
        diffRows.push({
          swr_id: fieldValue(entry, 'swr_id', null),
          swr_brief: fieldValue(entry, 'swr_brief', ''),
          component: fieldValue(entry, 'matched_component', ''),
          binding_class: fieldValue(entry, 'binding_class', ''),
          trigger: fieldValue(entry, 'trigger', ''),
          reason: `msg_ids.h 中无该类别的匹配 ID（类别 ${pyListRepr(allowedSorted)}）`,
          suggested: '确认需求是否属 UI 范畴；是则由 SWE.3/app_src 侧新增 MSG_* ID',
        })
      }
    }

    const idMapIds = new Set<unknown>()
    if (isRecord(idMap)) {
      for (const value of Object.values(idMap)) {
        if (typeof value === 'string') {
          idMapIds.add(value)
        } else if (isRecord(value)) {
          const swrRaw = fieldValue(value, 'swr_id', null)
          const idRaw = fieldValue(value, 'id', null)
          const candidate = pyTruthy(swrRaw) ? swrRaw : pyTruthy(idRaw) ? idRaw : ''
          idMapIds.add(candidate)
        }
      }
      for (const key of Object.keys(idMap)) idMapIds.add(key)
    }

    for (const entry of entries) {
      const sidRaw = fieldValue(entry, 'swr_id', '')
      if (idMapIds.size > 0 && !idMapIds.has(sidRaw)) {
        problems.push(`校验① ${pyStr(sidRaw)} 不在 id-map 中`)
      }
      const tokRaw = fieldValue(entry, 'trigger', '')
      if (pyTruthy(tokRaw) && bindingSignals.size > 0) {
        const token = typeof tokRaw === 'string' ? tokRaw : pyStr(tokRaw)
        const upperToken = token.toUpperCase()
        const exactHit = [...bindingSignals].some(binding => upperToken === binding.toUpperCase())
        if (!exactHit) {
          const parts = token.split('/')
          const prefix = parts.length >= 2
            ? `${parts[0] ?? ''}/${parts[1] ?? ''}`.toUpperCase()
            : ''
          const prefixHit = parts.length >= 2
            && [...bindingSignals].some(binding => binding.toUpperCase().startsWith(prefix))
          if (!prefixHit) {
            problems.push(`校验② ${pyStr(sidRaw)} token '${token}' 不在 signal-binding 接收集`)
          }
        }
      }
      const stRaw = fieldValue(entry, 'status', null)
      if (stRaw === 'static' || stRaw === 'ui_local') continue
      if (stRaw === 'bound' || stRaw === 'page_switch') {
        const midRaw = fieldValue(entry, 'msg_id', null)
        if (!pyTruthy(midRaw)) {
          problems.push(`校验③ ${pyStr(sidRaw)} status=${pyStr(stRaw)} 但 msg_id 为空`)
        } else {
          const mid = typeof midRaw === 'string' ? midRaw : pyStr(midRaw)
          if (!Object.hasOwn(msgIndex, mid)) {
            problems.push(`校验③ ${pyStr(sidRaw)} msg_id='${mid}' 不在 msg_ids.h 枚举中`)
          } else if (stRaw === 'bound'
            && fieldValue(entry, 'binding_class', null) !== 'page_switch') {
            const message = msgIndex[mid]
            const category = message?.category ?? ''
            const bindingClassRaw = fieldValue(entry, 'binding_class', '')
            const allowed = typeof bindingClassRaw === 'string'
              ? CLASS_CATEGORY[bindingClassRaw]
              : undefined
            if (allowed !== undefined && allowed.size > 0 && !allowed.has(category)) {
              problems.push(
                `校验③ ${pyStr(sidRaw)} msg_id='${mid}' 类别 ${category} 与 `
                + `${pyStr(bindingClassRaw)} 允许集 ${pyListRepr([...allowed].sort())} 不符`,
              )
            }
          }
        }
        continue
      }
      if (stRaw === 'pending_new_api' || stRaw === 'pending_clarify') {
        if (!diffRows.some(row => row.swr_id === sidRaw)) {
          problems.push(`校验④ ${pyStr(sidRaw)} status=${pyStr(stRaw)} 但未登记 registry-diff`)
        }
        continue
      }
      problems.push(`校验④ ${pyStr(sidRaw)} 残留未闭环 status='${pyStr(stRaw)}'`)
    }

    const tplPath = isAbsolute(args.template) ? args.template : resolve(root, args.template)
    if (!isFile(tplPath)) {
      return inputError({
        ok: false,
        error: {
          code: 'TEMPLATE_NOT_FOUND',
          message: `v2 对照表模板缺失：${tplPath}（声明资产未就位——重渲染/检查 --template 传入）`,
        },
      }, asJson)
    }
    const tpl = readFileSync(tplPath, 'utf8')
    const written: string[] = []
    const pageStats: Record<string, Record<string, number>> = {}

    for (const page of pages) {
      const rowsV1 = parseMappingV1(resolve(pagesDir, page, 'ui-ue-mapping-v1.md'))
      const byComponent = new Map<string, MappingV1Row>()
      for (const row of rowsV1) byComponent.set(row.component, row)
      const pageEntries = entries.filter(entry =>
        Array.isArray(entry.target_pages) && entry.target_pages.includes(page))
      const boundComponents = new Set<string>()
      for (const entry of pageEntries) {
        const componentRaw = entry.matched_component
        if (pyTruthy(componentRaw)) {
          boundComponents.add(typeof componentRaw === 'string' ? componentRaw : pyStr(componentRaw))
        }
      }

      const mdRows: string[] = []
      const stats: Record<string, number> = {
        bound: 0,
        pending_new_api: 0,
        pending_clarify: 0,
        ui_local: 0,
        static: 0,
        page_switch: 0,
      }

      for (const entry of pageEntries) {
        const componentRaw = entry.matched_component
        const component = pyTruthy(componentRaw)
          ? (typeof componentRaw === 'string' ? componentRaw : pyStr(componentRaw))
          : ''
        const row = byComponent.get(component)
        const status = pyStr(fieldValue(entry, 'status', ''))
        stats[status] = (stats[status] ?? 0) + 1
        const bindingClass = fieldValue(entry, 'binding_class', null)
        const widget = bindingClass === 'value_refresh' ? 'label' : 'image'
        const compCell = component ? `\`${component}\`` : '—'
        const msgIdRaw = fieldValue(entry, 'msg_id', null)
        const msgId = pyTruthy(msgIdRaw) ? pyStr(msgIdRaw) : ''
        const midCell = msgId
          ? `\`${msgId}\``
          : status === 'pending_clarify' ? '待澄清' : '—'
        const auxRaw = fieldValue(entry, 'aux_interface', null)
        const aux = pyTruthy(auxRaw) && isRecord(auxRaw) ? auxRaw : {}
        const auxFunctionRaw = fieldValue(aux, 'function', null)
        const auxCell = pyTruthy(auxFunctionRaw) ? `\`${pyStr(auxFunctionRaw)}\`` : '—'
        const msgIdValueRaw = fieldValue(entry, 'msg_id_value', null)
        const msgIdValue = pyTruthy(msgIdValueRaw) ? pyStr(msgIdValueRaw) : '—'
        const stateValuesRaw = fieldValue(entry, 'state_values', null)
        const stateValues = pyTruthy(stateValuesRaw) ? pyStr(stateValuesRaw) : '—'
        mdRows.push(
          `| ${compCell} | ${row?.asset ?? '—'} | ${row?.xy ?? '—'} | `
          + `${row?.wh ?? '—'} | ${widget} | `
          + `${pyStr(fieldValue(entry, 'swr_id', null))}（${pyStr(fieldValue(entry, 'swr_brief', ''))}） | `
          + `\`${pyStr(fieldValue(entry, 'trigger', ''))}\` | `
          + `${pyStr(fieldValue(entry, 'binding_class', ''))} | ${midCell} | `
          + `${msgIdValue} | ${stateValues} | `
          + `${auxCell} | ${status} |`,
        )
      }
      for (const row of rowsV1) {
        if (boundComponents.has(row.component)) continue
        stats.static = (stats.static ?? 0) + 1
        mdRows.push(
          `| \`${row.component}\` | ${pyStr(row.asset)} | ${pyStr(row.xy)} | ${pyStr(row.wh)} | image | `
          + '— | — | — | — | — | — | — | static |',
        )
      }
      if (Array.isArray(uiLocalRaw)) {
        for (const rawItem of uiLocalRaw) {
          if (!isRecord(rawItem)) continue
          if (!Array.isArray(rawItem.target_pages) || !rawItem.target_pages.includes(page)) continue
          stats.ui_local = (stats.ui_local ?? 0) + 1
          mdRows.push(
            `| — | — | — | — | — | ${pyStr(fieldValue(rawItem, 'swr_id', null))}`
            + `（${pyStr(fieldValue(rawItem, 'swr_brief', ''))}） | `
            + '`[UI-LOCAL]` | ui_local | — | — | — | — | ui_local |',
          )
        }
      }

      pageStats[page] = stats
      if (args.write) {
        const out = tpl
          .replaceAll('{page}', page)
          .replaceAll('{spec_id}', spec)
          .replaceAll('{generated_at}', nowText())
          .replaceAll('{sw_srs_sha}', sha256(resolve(root, args.srsDir, `sw-srs-${spec}.md`)))
          .replaceAll('{signal_binding_sha}', sha256(sbPath))
          .replaceAll('{registry_sha}', sha256(regPath))
          .replaceAll('{msg_ids_sha}', sha256(msgPath))
          .replaceAll('{rows}', mdRows.join('\n'))
          .replaceAll('{n_bound}', String(stats.bound ?? 0))
          .replaceAll('{n_new_api}', String(stats.pending_new_api ?? 0))
          .replaceAll('{n_clarify}', String(stats.pending_clarify ?? 0))
          .replaceAll('{n_local}', String(stats.ui_local ?? 0))
          .replaceAll('{n_static}', String(stats.static ?? 0))
          .replaceAll('{n_switch}', String(stats.page_switch ?? 0))
        const outPath = resolve(uiDir, MAPPING_V2_NAME.replace('{page}', page))
        writeFileSync(outPath, out, 'utf8')
        written.push(outPath)
      }
    }

    if (args.write) {
      const diffPath = resolve(uiDir, REGISTRY_DIFF_NAME.replace('{spec}', spec))
      const lines = [
        `# 绑定缺口清单 — ${spec}`,
        '',
        `> 生成时间：${nowText()}`,
        `> 主锚点：\`msg_ids.h\`（${msgIdCount} 条 ID，${msgPath}）`,
        '> 处置：**消息 ID 是权威**——缺口不得在本命令杜撰 ID，走 `yxspec-clarify` 或 CR 通道，',
        '> 由 SWE.3 / app_src 侧决策「新增 MSG_* ID」或「改绑现有 ID」。',
        '',
        '| SWR | 组件 | 绑定类别 | 触发源 | 原因 | 建议 |',
        '|---|---|---|---|---|---|',
      ]
      for (const row of diffRows) {
        lines.push(
          `| ${pyStr(row.swr_id)} | \`${pyStr(row.component)}\` | ${pyStr(row.binding_class)} | `
          + `\`${pyStr(row.trigger)}\` | ${pyStr(row.reason)} | ${pyStr(row.suggested)} |`,
        )
      }
      if (diffRows.length === 0) {
        lines.push('| — | — | — | — | 无缺口 | — |')
      }
      writeFileSync(diffPath, `${lines.join('\n')}\n`, 'utf8')
      written.push(diffPath)

      tm.entries = entries
      tm.bind_run = {
        generated_at: nowText(),
        registry: regPath,
        registry_status: status,
        msg_ids: msgPath,
        msg_id_count: msgIdCount,
        interface_count: funcs.length,
      }
      writeFileSync(tmPath, `${jsonText(tm)}\n`, 'utf8')
    }

    const payload: JsonRecord = {
      ok: problems.length === 0,
      exit: problems.length > 0 ? EXIT_VALIDATION : EXIT_OK,
      wrote: Boolean(args.write),
      written,
      registry_status: status,
      msg_id_count: msgIdCount,
      interface_count: funcs.length,
      page_stats: pageStats,
      diff_count: diffRows.length,
      page_switch_count: entries.filter(entry => entry.binding_class === 'page_switch').length,
      problems,
    }
    const outputLines: string[] = []
    if (asJson) outputLines.push(jsonText(payload))
    if (problems.length > 0 && !asJson) {
      for (const problem of problems) outputLines.push(`[ui-lvgl/binding] ${problem}`)
    }
    return {
      exitCode: problems.length > 0 ? EXIT_VALIDATION : EXIT_OK,
      output: outputLines.join('\n'),
      data: payload,
    }
  } catch (error) {
    return { exitCode: EXIT_INPUT, output: errorMessage(error) }
  }
}
