/**
 * Mechanically assemble a compliant coding-plan markdown file from a worker
 * decision JSON, params slices, module-state probe output, and SRS lookup results.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/assemble-plan
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  atomicWriteText,
  ExitCode,
  isFile,
  isRecord,
  nowStr,
  pyRepr,
  pyStr,
  pyTruthy,
  ScriptExitError,
  validateBaselineDrift,
  validateBaselineFrozen,
  validateFollowupBlocklist,
  validateIntegrationTask,
  validateSwrCoverage,
  validateUpstreamApis,
  yamlDump,
  loadPlan,
} from '../../core/plan-io.ts'
import type { YamlRecord } from '../../core/plan-io.ts'
import { probe } from '../../core/probe-module-state.ts'
import { lookup } from '../../core/srs-lookup.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One parsed markdown table row (column name to cell text). */
type TableRow = Record<string, string>

/** One parsed markdown table section. */
interface ParsedTable {
  heading: string
  col_names: string[]
  rows: TableRow[]
}

/** Read a record field, returning the fallback only when the key is absent. */
function field(record: YamlRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Python `value or fallback` for JSON values. */
function orValue(value: unknown, fallback: unknown): unknown {
  return pyTruthy(value) ? value : fallback
}

/** Coerce to an array, treating non-arrays as empty. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Join values like Python `','.join(...)` over string lists. */
function joinCsv(items: readonly unknown[]): string {
  return items.map(item => (typeof item === 'string' ? item : pyStr(item))).join(',')
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Normalize a display path to POSIX separators. */
function posixPath(path: string): string {
  return normalize(path).replaceAll('\\', '/')
}

/* ------------------------------ decision validation ----------------------- */

/**
 * Validate the worker decision JSON structure.
 * @param decision - parsed decision value.
 * @returns validation errors (empty when valid).
 */
export function validateDecision(decision: unknown): string[] {
  const errors: string[] = []
  if (!isRecord(decision)) return ['decision 根必须是 object']

  if (!pyTruthy(decision.module_id)) errors.push('缺 module_id')

  const ba = field(decision, 'baseline_action_actual', null)
  if (ba !== 'new' && ba !== 'evolve' && ba !== 'evolve_from_drift') {
    errors.push(`baseline_action_actual 非法: ${pyRepr(ba)}（应 new/evolve/evolve_from_drift）`)
  }

  if (typeof decision.protocol_related !== 'boolean') {
    errors.push('protocol_related 必须是 bool')
  }

  const bts = decision.business_tasks
  if (!Array.isArray(bts) || bts.length === 0) {
    errors.push('business_tasks 必须是非空数组')
  } else {
    for (let i = 0; i < bts.length; i += 1) {
      const bt = bts[i]
      const p = `business_tasks[${i}]`
      if (!isRecord(bt)) {
        errors.push(`${p} 必须是 object`)
        continue
      }
      const description = field(bt, 'description', null)
      if (typeof description !== 'string' || description.trim() === '') {
        errors.push(`${p}.description 必须是非空字符串`)
      }
      const dc = field(bt, 'done_check', null)
      if (!Array.isArray(dc) || dc.length === 0 || !dc.every(item => typeof item === 'string')) {
        errors.push(`${p}.done_check 必须是非空字符串数组`)
      }
      if (!Array.isArray(field(bt, 'swr_ids', []))) {
        errors.push(`${p}.swr_ids 必须是数组`)
      }
      if (!Array.isArray(field(bt, 'target_files', []))) {
        errors.push(`${p}.target_files 必须是数组`)
      }
      const da = field(bt, 'done_assert', null)
      if (da !== null && !(Array.isArray(da) && da.every(item => typeof item === 'string'))) {
        errors.push(`${p}.done_assert 必须是字符串数组或省略`)
      }
      const bop = field(bt, 'baseline_op', null)
      if (bop !== null && typeof bop !== 'string') {
        errors.push(`${p}.baseline_op 必须是字符串`)
      }
    }
  }

  const unresolved = orValue(field(decision, 'unresolved', null), [])
  if (Array.isArray(unresolved)) {
    for (let i = 0; i < unresolved.length; i += 1) {
      const u = unresolved[i]
      if (!isRecord(u)) {
        errors.push(`unresolved[${i}] 必须是 object`)
        continue
      }
      const sev = field(u, 'severity', '')
      const sevText = typeof sev === 'string' ? sev : pyStr(sev)
      if (!(sev === 'blocking' || sev === 'advisory' || sevText.startsWith('blocking_for_TASK'))) {
        errors.push(`unresolved[${i}].severity 非法: ${pyRepr(sev)}`)
      }
    }
  }
  return errors
}

/* ------------------------------ data source loading ---------------------- */

/**
 * Read a worker-precomputed probe cache when it matches the module identity.
 * @param cachePath - probe_state cache file path.
 * @param moduleId - expected module id.
 * @param moduleName - expected module name.
 * @param parentDirChain - expected parent directory chain (or null).
 * @returns cached probe record, or null when unusable.
 */
export function loadProbeCache(
  cachePath: string,
  moduleId: string,
  moduleName: string,
  parentDirChain: unknown = null,
): YamlRecord | null {
  let data: unknown
  try {
    if (!existsSync(cachePath)) return null
    data = JSON.parse(readFileSync(cachePath, 'utf8'))
  } catch (_error) {
    return null
  }
  if (!isRecord(data)) return null
  const cachedParent = Object.hasOwn(data, 'parent_module') ? data.parent_module : null
  const expectedParent = parentDirChain === undefined ? null : parentDirChain
  if (data.module_id === moduleId && data.module_name === moduleName && cachedParent === expectedParent) {
    return data
  }
  return null
}

/** Options for {@link runProbe}. */
export interface RunProbeOptions {
  sourceRoot: string
  moduleName: string
  moduleId: string
  parentDirChain?: unknown
  layer?: unknown
  cacheDir?: string
  cwd?: string
}

/**
 * Probe a module's state, preferring a matching cache file.
 * @param options - probe inputs and workspace root.
 * @returns probe result record.
 */
export function runProbe(options: RunProbeOptions): YamlRecord {
  const cwd = options.cwd ?? '.'
  const parentArg = options.parentDirChain === undefined ? null : options.parentDirChain
  if (options.cacheDir !== undefined) {
    const cached = loadProbeCache(
      join(options.cacheDir, `probe_state_${options.moduleId}.json`),
      options.moduleId,
      options.moduleName,
      parentArg,
    )
    if (cached !== null) return cached
  }
  const sourceRootAbs = resolve(cwd, options.sourceRoot)
  if (!existsSync(sourceRootAbs)) {
    throw new Error(`probe failed rc=3: FATAL: source-root not found: ${options.sourceRoot}`)
  }
  try {
    const layer = typeof options.layer === 'string' && (options.layer === 'APP' || options.layer === 'FUNC')
      ? options.layer
      : null
    const probeOptions: {
      moduleId?: string | null
      parentModule?: string | null
      layerHint?: string | null
      extractBaselineSymbols: boolean
      workspaceRoot: string
    } = {
      moduleId: options.moduleId,
      parentModule: parentArg === null || parentArg === undefined ? null : String(parentArg),
      layerHint: layer,
      extractBaselineSymbols: true,
      workspaceRoot: cwd,
    }
    return probe(options.sourceRoot, options.moduleName, probeOptions)
  } catch (error) {
    const rc = error instanceof ScriptExitError ? error.exitCode : 1
    throw new Error(`probe failed rc=${rc}: ${errorMessage(error).slice(0, 200)}`)
  }
}

/** Options for {@link runSrsLookup}. */
export interface RunSrsLookupOptions {
  srsFile: string | null
  swrIdsCsv: string
  outPath: string
  cwd?: string
  windowLines?: number
}

/**
 * Look up SWR primary summaries and write the lookup JSON file.
 * @param options - lookup inputs and output path.
 * @returns lookup result record.
 */
export function runSrsLookup(options: RunSrsLookupOptions): YamlRecord {
  if (!pyTruthy(options.swrIdsCsv)) return { swrs: [], not_found: [] }
  const cwd = options.cwd ?? '.'
  const srsRaw = options.srsFile ?? ''
  const display = normalize(srsRaw)
  const srsAbs = resolve(cwd, srsRaw)
  if (!existsSync(srsAbs)) {
    throw new Error(`srs_lookup failed rc=3: FATAL: SW-SRS not found: ${display}`)
  }
  const swrIds = options.swrIdsCsv
    .split(/[,，;；]/)
    .map(item => item.trim())
    .filter(item => item !== '')
  if (swrIds.length === 0) {
    throw new Error('srs_lookup failed rc=3: FATAL: --swr-ids is empty')
  }
  let text: string
  try {
    text = readFileSync(srsAbs, 'utf8').replace(/\r\n?/g, '\n')
  } catch (error) {
    throw new Error(`srs_lookup failed rc=1: ${errorMessage(error)}`)
  }
  const filename = basename(display)
  const windowLines = options.windowLines ?? 20
  const found = lookup(text, filename, swrIds, windowLines)
  if (found === null) {
    throw new Error('srs_lookup failed rc=2: FATAL: SW-SRS 解析失败：未发现任何 #### SW-SRS-... 标题')
  }
  const result: YamlRecord = {
    srs_file: display,
    swr_count: found.swrs.length,
    swrs: found.swrs,
    not_found: found.notFound,
  }
  const outAbs = resolve(cwd, options.outPath)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, JSON.stringify(result, null, 2), 'utf8')
  return result
}

/* ------------------------------ markdown table parsing ------------------- */

/**
 * Split markdown into `(heading, columns, rows)` table segments.
 * @param text - markdown text.
 * @returns parsed tables with non-empty row sets.
 */
export function splitMdTableRows(text: string): ParsedTable[] {
  const segments = text.split(/(\n\|[-\s|]+\|\n)/)
  const results: ParsedTable[] = []
  for (let i = 1; i < segments.length; i += 2) {
    const headerLine = (segments[i - 1] ?? '').replace(/\n+$/, '')
    const bodyText = i + 1 < segments.length ? (segments[i + 1] ?? '') : ''
    const headingMatches = [...headerLine.matchAll(/^#{2,4}\s+(.+)$/gm)]
    const lastHeading = headingMatches.at(-1)
    const heading = lastHeading === undefined ? '' : (lastHeading[1] ?? '').trim()
    let colNames: string[] = []
    const lines = headerLine.split('\n')
    for (let j = lines.length - 1; j >= 0; j -= 1) {
      const line = (lines[j] ?? '').trim()
      if (/^\|[\s\S]+\|$/.test(line)) {
        colNames = line.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
        break
      }
    }
    if (colNames.length === 0) continue
    const rows: TableRow[] = []
    for (const rawLine of bodyText.trim().split('\n')) {
      const line = rawLine.trim()
      if (!line.startsWith('|') || !line.endsWith('|')) continue
      const vals = line.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
      if (vals.length === colNames.length) {
        const row: TableRow = {}
        colNames.forEach((column, index) => {
          row[column] = vals[index] ?? ''
        })
        rows.push(row)
      }
    }
    if (rows.length > 0) results.push({ heading, col_names: colNames, rows })
  }
  return results
}

/** Read a markdown file as text, returning null on any read error. */
function readMarkdown(path: string): string | null {
  try {
    const raw = readFileSync(path, 'utf8')
    return raw
  } catch (_error) {
    return null
  }
}

/**
 * Parse msgbus/DSC contract tables from SW-ARCH markdown.
 * @param archFile - SW-ARCH path (relative to cwd or absolute).
 * @param moduleId - target module id.
 * @param cwd - workspace root for relative paths.
 * @returns message publishes/subscribes and DSC publishes/subscribes.
 */
export function parseMsgbusDscFromArch(
  archFile: string | null | undefined,
  moduleId: string,
  cwd = '.',
): { msgPub: YamlRecord[]; msgSub: YamlRecord[]; dscPub: YamlRecord[]; dscSub: YamlRecord[] } {
  const msgPub: YamlRecord[] = []
  const msgSub: YamlRecord[] = []
  const dscPub: YamlRecord[] = []
  const dscSub: YamlRecord[] = []
  const msgPubDeps: YamlRecord[] = []
  const msgSubDeps: YamlRecord[] = []
  if (!pyTruthy(archFile)) return { msgPub, msgSub, dscPub, dscSub }
  const text = readMarkdown(resolve(cwd, archFile ?? ''))
  if (text === null) return { msgPub, msgSub, dscPub, dscSub }

  for (const table of splitMdTableRows(text)) {
    const hLower = table.heading.toLowerCase()
    if (['消息总线契约', '消息总线', 'message bus'].some(kw => hLower.includes(kw))) {
      for (const row of table.rows) {
        const msgId = pickRow(row, ['消息 id', '消息ID', '消息'], '')
        const pubRaw = row['发布方模块'] ?? ''
        const subRaw = row['订阅方模块'] ?? ''
        const payload = pickRow(row, ['payload 结构体', 'payload'], '')
        const desc = pickRow(row, ['说明', 'description'], '')
        const pubMods: string[] = pubRaw.match(/MOD-\d{3}/g) ?? []
        const subMods: string[] = subRaw.match(/MOD-\d{3}/g) ?? []
        if (pubMods.length === 0 && subMods.length === 0) continue
        if (pubMods.includes(moduleId)) {
          msgPub.push({
            message_id: msgId,
            mid: moduleId,
            sid: subMods.join(','),
            receivers: subMods,
            lparam_schema: payload,
            description: desc,
            source: 'sw-arch-msgbus',
          })
        }
        if (subMods.includes(moduleId)) {
          msgSub.push({
            message_id: msgId,
            mid: pubMods.join(','),
            sid: moduleId,
            sender_module: pubMods.join(','),
            lparam_schema: payload,
            description: desc,
            source: 'sw-arch-msgbus',
          })
        }
      }
    }

    if (['关键模块调用链', 'key module call chain', '3.2'].some(kw => hLower.includes(kw))) {
      for (const row of table.rows) {
        const caller = pickRow(row, ['调用方模块id', '调用方模块ID'], '')
        const callee = pickRow(row, ['被调用方模块id', '被调用方模块ID'], '')
        const ifType = row['接口类型'] ?? ''
        const desc = row['依赖说明'] ?? ''
        if (caller === moduleId) {
          msgPubDeps.push({
            mid: caller,
            sid: callee,
            receivers: [callee],
            lparam_schema: ifType,
            description: desc,
            source: 'sw-arch-deps',
          })
        }
        if (callee === moduleId) {
          msgSubDeps.push({
            mid: caller,
            sid: callee,
            sender_module: caller,
            lparam_schema: ifType,
            description: desc,
            source: 'sw-arch-deps',
          })
        }
      }
    }

    if (['dsc 读写方', 'dsc reader-writer', '3.3'].some(kw => hLower.includes(kw))) {
      for (const row of table.rows) {
        const item = pickRow(row, ['dsc 数据项', 'DSC 数据项'], '')
        const dtype = row['类型'] ?? ''
        const writer = row['写方模块'] ?? ''
        const readersRaw = row['读方模块'] ?? ''
        const sync = row['同步机制'] ?? ''
        const readers = readersRaw.split(/[,;、]/).map(part => part.trim()).filter(part => part !== '')
        if (writer === moduleId) {
          dscPub.push({
            mod_id: moduleId,
            share_data: item,
            share_data_type: dtype,
            subscribers: readers,
            sync,
            source: 'sw-arch-dsc',
          })
        }
        if (readers.includes(moduleId)) {
          dscSub.push({
            publisher_module: writer,
            mode: 'ro',
            share_data: item,
            share_data_type: dtype,
            sync,
            source: 'sw-arch-dsc',
          })
        }
      }
    }
  }

  return {
    msgPub: msgPub.length > 0 ? msgPub : msgPubDeps,
    msgSub: msgSub.length > 0 ? msgSub : msgSubDeps,
    dscPub,
    dscSub,
  }
}

/** Pick the first present key from a markdown row, or a fallback. */
function pickRow(row: TableRow, keys: readonly string[], fallback: string): string {
  for (const key of keys) {
    if (Object.hasOwn(row, key)) return row[key] ?? ''
  }
  return fallback
}

/**
 * Parse API contract entries from SW-IF INDEX markdown.
 * @param ifFile - SW-IF path (relative to cwd or absolute).
 * @param moduleId - target module id.
 * @param cwd - workspace root for relative paths.
 * @returns API entries owned by the module.
 */
export function parseApiFromIfIndex(
  ifFile: string | null | undefined,
  moduleId: string,
  cwd = '.',
): YamlRecord[] {
  const apis: YamlRecord[] = []
  if (!pyTruthy(ifFile)) return apis
  const text = readMarkdown(resolve(cwd, ifFile ?? ''))
  if (text === null) return apis
  for (const table of splitMdTableRows(text)) {
    const hLower = table.heading.toLowerCase()
    if (!['接口动作表', 'interface action table', '本次变更接口表', 'changed interface table', '1.2']
      .some(kw => hLower.includes(kw))) continue
    for (const row of table.rows) {
      const mod = row['所属模块'] ?? ''
      if (mod !== moduleId) continue
      let action = ''
      for (const key of ['interface_action', '接口动作', '接口决策', 'module_action']) {
        const value = row[key]
        if (value !== undefined && pyTruthy(value)) {
          action = value
          break
        }
      }
      const entry: YamlRecord = {
        if_id: pickRow(row, ['接口id', '接口ID'], ''),
        function: row['接口名称'] ?? '',
        description: row['接口描述'] ?? '',
        provider: mod,
        interface_action: action,
        header: '',
        signature: '',
        source: 'sw-if-index',
        role: 'provider',
      }
      if (action === 'new') {
        entry.contract_status = 'designed_new'
        entry.implementation_status = 'pending_source'
        entry.verified = 'design_contract_pending_source'
      } else {
        entry.verified = true
      }
      apis.push(entry)
    }
  }
  return apis
}

/** Extract publisher and subscriber module lists from a contract entry. */
function moduleSides(e: YamlRecord): { pubs: unknown[]; subs: unknown[] } {
  const pubsRaw = field(e, 'publisher_modules', null)
  const pubFallback = pyTruthy(field(e, 'publisher', null)) ? [field(e, 'publisher', null)] : []
  const pubsCandidate = pyTruthy(pubsRaw) ? pubsRaw : pubFallback
  const pubs = Array.isArray(pubsCandidate) ? pubsCandidate : []
  const subsRaw = field(e, 'subscriber_modules', null)
  const subsCandidate = pyTruthy(subsRaw)
    ? subsRaw
    : (pyTruthy(field(e, 'subscribers', null)) ? field(e, 'subscribers', null) : [])
  const subs = Array.isArray(subsCandidate) ? subsCandidate : []
  return { pubs, subs }
}

/**
 * Build msg/dsc/API contract fields from params slices with markdown fallback.
 * @param params - module params record.
 * @param moduleId - target module id.
 * @param archFile - optional SW-ARCH path.
 * @param ifFile - optional SW-IF path.
 * @param decision - optional worker decision.
 * @param cwd - workspace root for relative paths.
 * @returns message, DSC, and API contract lists.
 */
export function buildContractFields(
  params: YamlRecord,
  moduleId: string,
  archFile: string | null = null,
  ifFile: string | null = null,
  decision: YamlRecord | null = null,
  cwd = '.',
): {
  msgPub: YamlRecord[]
  msgSub: YamlRecord[]
  dscPub: YamlRecord[]
  dscSub: YamlRecord[]
  apis: YamlRecord[]
} {
  let msgPub: YamlRecord[] = []
  let msgSub: YamlRecord[] = []
  let dscPub: YamlRecord[] = []
  let dscSub: YamlRecord[] = []
  let apis: YamlRecord[] = []

  for (const raw of asArray(orValue(field(params, 'msgbus_contract', null), []))) {
    if (!isRecord(raw)) continue
    const e = raw
    const lparamRaw = field(e, 'lparam_typedef', null)
    const lparam = pyTruthy(lparamRaw)
      ? lparamRaw
      : (pyTruthy(field(e, 'payload_type', null)) ? field(e, 'payload_type', null) : 'void')
    const { pubs, subs } = moduleSides(e)
    const messageId = pyTruthy(field(e, 'message_id', null))
      ? field(e, 'message_id', null)
      : field(e, 'mid', null)
    if (pubs.includes(moduleId)) {
      msgPub.push({
        message_id: messageId,
        mid: moduleId,
        sid: joinCsv(subs),
        receivers: subs,
        lparam_schema: lparam,
        description: field(e, 'description', ''),
        source: 'sw-arch-msgbus',
      })
    }
    if (subs.includes(moduleId)) {
      msgSub.push({
        message_id: messageId,
        mid: joinCsv(pubs),
        sid: moduleId,
        sender_module: joinCsv(pubs),
        lparam_schema: lparam,
        description: field(e, 'description', ''),
        source: 'sw-arch-msgbus',
      })
    }
  }
  if (msgPub.length === 0 && msgSub.length === 0 && pyTruthy(archFile)) {
    const parsed = parseMsgbusDscFromArch(archFile, moduleId, cwd)
    if (msgPub.length === 0) msgPub = parsed.msgPub
    if (msgSub.length === 0) msgSub = parsed.msgSub
  }

  for (const raw of asArray(orValue(field(params, 'dsc_contract', null), []))) {
    if (!isRecord(raw)) continue
    const e = raw
    const share = pyTruthy(field(e, 'share_data_typedef', null))
      ? field(e, 'share_data_typedef', null)
      : field(e, 'share_data', null)
    const dtypeRaw = field(e, 'share_data_type', null)
    const dtype = pyTruthy(dtypeRaw) ? dtypeRaw : ''
    const { pubs, subs } = moduleSides(e)
    if (pubs.includes(moduleId)) {
      dscPub.push({
        mod_id: moduleId,
        share_data: share,
        share_data_type: dtype,
        subscribers: subs,
        sync: field(e, 'sync', ''),
        source: 'sw-arch-dsc',
      })
    }
    if (subs.includes(moduleId)) {
      dscSub.push({
        publisher_module: joinCsv(pubs),
        mode: 'ro',
        share_data: share,
        share_data_type: dtype,
        sync: field(e, 'sync', ''),
        source: 'sw-arch-dsc',
      })
    }
  }
  if (dscPub.length === 0 && dscSub.length === 0 && pyTruthy(archFile)) {
    const parsed = parseMsgbusDscFromArch(archFile, moduleId, cwd)
    if (dscPub.length === 0) dscPub = parsed.dscPub
    if (dscSub.length === 0) dscSub = parsed.dscSub
  }

  for (const raw of asArray(orValue(field(params, 'cross_module_api_contract', null), []))) {
    if (!isRecord(raw)) continue
    const e = raw
    const callersRaw = orValue(field(e, 'callers', null), [])
    const callers = Array.isArray(callersRaw) ? callersRaw : []
    const provider = pyTruthy(field(e, 'provider_module', null))
      ? field(e, 'provider_module', null)
      : field(e, 'provider', null)
    const isProvider = provider === moduleId
    if (!callers.includes(moduleId) && !isProvider) continue
    const fnValue = field(e, 'function', null)
    const fnText = typeof fnValue === 'string'
      ? fnValue.trim()
      : (pyTruthy(fnValue) ? pyStr(fnValue).trim() : '')
    if (fnText === '') continue
    const headerValue = field(e, 'header_path', null)
    const headerText = typeof headerValue === 'string'
      ? headerValue.trim()
      : (pyTruthy(headerValue) ? pyStr(headerValue).trim() : '')
    if (headerText === '') continue
    const lifecycle = field(e, 'lifecycle', null)
    const lifecycleBaseline = isRecord(lifecycle) && pyTruthy(lifecycle.baseline_action)
      ? lifecycle.baseline_action
      : null
    const ba = pyTruthy(lifecycleBaseline)
      ? lifecycleBaseline
      : field(e, 'interface_action', null)
    const entry: YamlRecord = {
      function: fnValue,
      provider,
      header: headerValue,
      signature: field(e, 'signature', null),
      source: 'sw-if-index',
      role: isProvider ? 'provider' : 'consumer',
    }
    if (ba === 'new') {
      entry.contract_status = 'designed_new'
      entry.implementation_status = 'pending_source'
      entry.verified = 'design_contract_pending_source'
    } else {
      entry.verified = true
    }
    apis.push(entry)
  }
  if (apis.length === 0 && pyTruthy(ifFile)) {
    apis = parseApiFromIfIndex(ifFile, moduleId, cwd)
  }

  if (decision !== null) {
    for (const raw of asArray(orValue(field(decision, 'caller_apis_required', null), []))) {
      if (!isRecord(raw)) continue
      const callerApi = raw
      const fname = field(callerApi, 'function', '')
      if (pyTruthy(fname) && apis.some(api => api.function === fname)) continue
      const entry: YamlRecord = { ...callerApi }
      if (!Object.hasOwn(entry, 'quality')) entry.quality = {}
      if (isRecord(entry.quality)) {
        const quality = { ...entry.quality }
        quality.source = 'probe_inferred'
        entry.quality = quality
      } else if (entry.quality === null || entry.quality === undefined) {
        entry.quality = { source: 'probe_inferred' }
      }
      if (!Object.hasOwn(entry, 'verified')) entry.verified = false
      if (!Object.hasOwn(entry, 'role')) entry.role = 'caller'
      apis.push(entry)
    }
  }

  return { msgPub, msgSub, dscPub, dscSub, apis }
}

/* ------------------------------ task/SWR assembly ------------------------ */

/** Fixed evolve task ids that must reference baseline symbols. */
const EVOLVE_BASELINE_REF_TASK_IDS = new Set(['TASK-001', 'TASK-002', 'TASK-evolve'])

/**
 * Collect baseline symbol names from probe output.
 * @param baselineSymbols - probe baseline_symbols value.
 * @returns symbol-name set.
 */
export function collectBaselineSymbolNames(baselineSymbols: unknown): Set<string> {
  const names = new Set<string>()
  if (!isRecord(baselineSymbols)) return names
  for (const key of ['public_apis', 'public_structs', 'public_enums']) {
    for (const raw of asArray(baselineSymbols[key])) {
      if (isRecord(raw) && pyTruthy(raw.name)) names.add(String(raw.name))
    }
  }
  for (const raw of asArray(baselineSymbols.module_decl)) {
    if (!isRecord(raw)) continue
    for (const key of ['create_module_id_macro', 'init_fn', 'start_fn', 'uninit_fn']) {
      const value = raw[key]
      if (typeof value === 'string') names.add(value)
    }
  }
  return names
}

/**
 * Pick up to `limit` baseline reference symbols ordered by API/struct/enum/decl.
 * @param baselineSymbols - probe baseline_symbols value.
 * @param limit - maximum returned symbols.
 * @returns ordered unique symbol names.
 */
export function pickBaselineRefSymbols(baselineSymbols: unknown, limit = 3): string[] {
  const ordered: string[] = []
  if (!isRecord(baselineSymbols)) return ordered
  for (const raw of asArray(baselineSymbols.public_apis)) {
    if (isRecord(raw) && pyTruthy(raw.name)) ordered.push(String(raw.name))
  }
  for (const key of ['public_structs', 'public_enums']) {
    for (const raw of asArray(baselineSymbols[key])) {
      if (isRecord(raw) && pyTruthy(raw.name)) ordered.push(String(raw.name))
    }
  }
  for (const raw of asArray(baselineSymbols.module_decl)) {
    if (!isRecord(raw)) continue
    for (const key of ['create_module_id_macro', 'init_fn']) {
      const value = raw[key]
      if (typeof value === 'string') ordered.push(value)
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const symbol of ordered) {
    if (symbol.length >= 3 && !seen.has(symbol)) {
      seen.add(symbol)
      out.push(symbol)
    }
    if (out.length >= limit) break
  }
  return out
}

/**
 * Build plan `tasks[]` from decision business_tasks.
 * @param businessTasks - worker business task list.
 * @param baselineAction - resolved baseline action.
 * @param baselineSymbols - probe baseline_symbols value.
 * @returns task records with automatic numbering and baseline safety net.
 */
export function buildTasks(
  businessTasks: readonly unknown[],
  baselineAction: string,
  baselineSymbols: unknown = null,
): YamlRecord[] {
  const isEvolve = baselineAction === 'evolve' || baselineAction === 'evolve_from_drift'
  const defaultOp = isEvolve ? 'modify' : 'add'
  const bfNames = isEvolve ? collectBaselineSymbolNames(baselineSymbols) : new Set<string>()
  const refSyms = isEvolve && bfNames.size > 0
    ? pickBaselineRefSymbols(baselineSymbols ?? {})
    : []
  const tasks: YamlRecord[] = []
  businessTasks.forEach((raw, index) => {
    const bt: YamlRecord = isRecord(raw) ? raw : {}
    const bizId = `TASK-${String(index + 1).padStart(3, '0')}`
    const doneCheck: unknown[] = [...asArray(orValue(field(bt, 'done_check', null), []))]
    if (isEvolve && EVOLVE_BASELINE_REF_TASK_IDS.has(bizId) && refSyms.length > 0) {
      const joined = doneCheck.filter((item): item is string => typeof item === 'string').join(' ')
      const hasRef = [...bfNames].some(symbol => symbol.length >= 3 && joined.includes(symbol))
      if (!hasRef) {
        doneCheck.push(`保留基线接口：${refSyms.join(' / ')} 签名与字段顺序不变`)
      }
    }
    const baselineOpRaw = field(bt, 'baseline_op', null)
    const biz: YamlRecord = {
      task_id: bizId,
      type: 'business',
      baseline_op: pyTruthy(baselineOpRaw) ? baselineOpRaw : defaultOp,
      swr_ids: [...asArray(orValue(field(bt, 'swr_ids', null), []))],
      target_files: [...asArray(orValue(field(bt, 'target_files', null), []))],
      description: field(bt, 'description', ''),
      done_check: doneCheck,
      status: 'pending',
    }
    if (pyTruthy(field(bt, 'blocked_by_unresolved', null))) {
      biz.blocked_by_unresolved = [...asArray(bt.blocked_by_unresolved)]
    }
    if (pyTruthy(field(bt, 'reuse_candidate', null))) {
      biz.reuse_candidate = true
    }
    if (pyTruthy(field(bt, 'done_assert', null))) {
      const da = asArray(bt.done_assert)
      biz.done_assert = da.filter((item): item is string =>
        typeof item === 'string' && item.trim() !== '').map(item => item)
    }
    tasks.push(biz)
  })
  return tasks
}

/**
 * Build plan `swrs[]` from lookup results and co-impl declarations.
 * @param srsResult - srs lookup result record.
 * @param swrsCoimpl - worker co-impl list.
 * @returns SWR entries.
 */
export function buildSwrs(srsResult: YamlRecord, swrsCoimpl: unknown): YamlRecord[] {
  const swrs: YamlRecord[] = []
  for (const raw of asArray(orValue(field(srsResult, 'swrs', null), []))) {
    if (!isRecord(raw)) continue
    const s = raw
    const summaryRaw = pyTruthy(field(s, 'summary', null))
      ? field(s, 'summary', null)
      : (pyTruthy(field(s, 'title', null)) ? field(s, 'title', null) : '')
    const entry: YamlRecord = {
      id: field(s, 'id', null),
      summary: summaryRaw,
      srs_anchor: field(s, 'srs_anchor', null),
      derived_from: field(s, 'derived_from', null),
      role: 'primary',
    }
    for (const optField of ['tbd_flags', 'status', 'section_lines']) {
      const value = field(s, optField, null)
      if (value !== null && value !== undefined) entry[optField] = value
    }
    swrs.push(entry)
  }
  for (const raw of asArray(orValue(swrsCoimpl, []))) {
    if (!isRecord(raw)) continue
    const c = raw
    const summary = pyTruthy(field(c, 'summary', null)) ? field(c, 'summary', null) : ''
    swrs.push({
      id: field(c, 'id', null),
      summary,
      role: 'co-impl',
      primary_mod: field(c, 'primary_mod', null),
    })
  }
  return swrs
}

/**
 * Resolve the effective baseline action from arch action, probe state, and worker input.
 * @param archAction - params baseline_action.
 * @param probeState - probe current state record.
 * @param workerValue - decision baseline_action_actual.
 * @returns one of new/evolve/evolve_from_drift.
 */
export function baselineActionActual(
  archAction: unknown,
  probeState: YamlRecord,
  workerValue: unknown,
): string {
  if (workerValue === 'new' || workerValue === 'evolve' || workerValue === 'evolve_from_drift') {
    return workerValue
  }
  const exists = pyTruthy(field(probeState, 'module_dir_exists', null))
  if (archAction === 'evolve') return exists ? 'evolve' : 'new'
  return exists ? 'evolve_from_drift' : 'new'
}

/**
 * Assemble the full plan frontmatter mapping.
 * @param decision - validated worker decision.
 * @param params - params slice record.
 * @param probeResult - module-state probe result.
 * @param srsResult - SRS lookup result.
 * @param now - creation timestamp string.
 * @param cwd - workspace root for markdown fallback reads.
 * @returns plan frontmatter mapping.
 */
export function assemble(
  decision: YamlRecord,
  params: YamlRecord,
  probeResult: YamlRecord,
  srsResult: YamlRecord,
  now: string,
  cwd = '.',
): YamlRecord {
  const midRaw = field(decision, 'module_id', null)
  const mid = typeof midRaw === 'string' ? midRaw : pyStr(midRaw)
  const probeStateRaw = field(probeResult, 'current_state', null)
  let probeState: YamlRecord = probeResult
  if (pyTruthy(probeStateRaw) && isRecord(probeStateRaw)) probeState = probeStateRaw
  const baselineRaw = field(probeResult, 'baseline_symbols', null)
  const baselineSymbols: unknown = pyTruthy(baselineRaw) ? baselineRaw : {}

  const baActual = baselineActionActual(
    field(params, 'baseline_action', null),
    probeState,
    field(decision, 'baseline_action_actual', null),
  )

  const archFileRaw = field(params, 'arch_file', null)
  const ifFileRaw = field(params, 'if_file', null)
  const archFile = typeof archFileRaw === 'string' ? archFileRaw : null
  const ifFile = typeof ifFileRaw === 'string' ? ifFileRaw : null
  const contracts = buildContractFields(params, mid, archFile, ifFile, decision, cwd)
  const tasks = buildTasks(asArray(field(decision, 'business_tasks', [])), baActual, baselineSymbols)
  const swrs = buildSwrs(srsResult, field(decision, 'swrs_coimpl', null))

  const commonRefsRaw = orValue(field(params, 'common_task_refs', null), '')
  const commonDeps = String(commonRefsRaw).split(',').map(item => item.trim()).filter(item => item !== '')
  const fm: YamlRecord = {
    schema: 'coding-plan/v2',
    spec_id: field(params, 'spec_id', null),
    module_id: midRaw,
    module_name: field(params, 'module_name', null),
    module_type: field(params, 'module_type', null),
    layer: field(params, 'layer', null),
    parent_module: field(params, 'parent_module', null),
    baseline_action_arch: field(params, 'baseline_action', null),
    baseline_action_actual: baActual,
    arch_file: field(params, 'arch_file', null),
    arch_anchor_line: field(params, 'arch_anchor_line', null),
    arch_anchor: `sw-arch-${pyStr(field(params, 'spec_id', null))}.md §6 ${mid}`,
    srs_file: field(params, 'srs_file', null),
    if_file: field(params, 'if_file', null),
    contract_view_file: field(params, 'contract_view_file', null),
    project_path: field(params, 'project_path', null),
    repo_interfaces_file: field(params, 'repo_interfaces_out', null),
    common_deps: commonDeps,
    created: now,
    module_dir: field(probeState, 'module_dir_path', null),
  }

  if ((baActual === 'evolve' || baActual === 'evolve_from_drift') && pyTruthy(baselineSymbols)) {
    const bs: YamlRecord = isRecord(baselineSymbols) ? baselineSymbols : {}
    fm.baseline_frozen = {
      public_apis: orValue(field(bs, 'public_apis', null), []),
      public_structs: orValue(field(bs, 'public_structs', null), []),
      public_enums: orValue(field(bs, 'public_enums', null), []),
      module_decl: orValue(field(bs, 'module_decl', null), []),
    }
  }

  if (contracts.msgPub.length > 0) fm.msg_publishes = contracts.msgPub
  if (contracts.msgSub.length > 0) fm.msg_subscribes = contracts.msgSub
  if (contracts.dscPub.length > 0) fm.dsc_publishes = contracts.dscPub
  if (contracts.dscSub.length > 0) fm.dsc_subscribes = contracts.dscSub
  if (contracts.apis.length > 0) {
    fm.upstream_apis = contracts.apis
  } else if (decision.upstream_apis_exempt === true) {
    fm.upstream_apis_exempt = true
    const reasonRaw = field(decision, 'upstream_apis_exempt_reason', null)
    const reason = pyTruthy(reasonRaw)
      ? (typeof reasonRaw === 'string' ? reasonRaw : pyStr(reasonRaw))
      : 'worker 判定无跨模块业务 API（仅基础设施调用）'
    const noteLine = `upstream_apis_exempt: ${reason}`
    const existing = field(fm, 'notes', null)
    fm.notes = pyTruthy(existing) ? `${pyStr(existing)} | ${noteLine}` : noteLine
  }

  for (const sliceField of [
    'cross_module_api_contract',
    'msgbus_contract',
    'dsc_contract',
    'id_contract',
    'shared_type_contract',
    'pin_mapping',
    'assembly',
  ]) {
    const value = field(params, sliceField, null)
    if (pyTruthy(value)) fm[sliceField] = value
  }

  for (const addField of ['pp_additions', 'recsave_additions']) {
    const value = field(decision, addField, null)
    if (pyTruthy(value)) fm[addField] = value
  }

  fm.protocol_related = pyTruthy(field(decision, 'protocol_related', null))
  if (pyTruthy(field(decision, 'protocol_related', null))) {
    let docs: unknown = orValue(field(decision, 'protocol_docs', null), [])
    if (!pyTruthy(docs)) {
      const candidates = field(params, 'protocol_doc_candidates', null)
      if (Array.isArray(candidates) && candidates.length > 0) {
        const paths = candidates.filter((item): item is string =>
          typeof item === 'string' && item.includes('.md'))
        if (paths.length > 0) {
          docs = paths.map(path => ({ path, sections: [], topics: [] }))
        }
      }
    }
    fm.protocol_docs = docs
    if (pyTruthy(field(decision, 'protocol_topics', null))) {
      fm.protocol_topics = decision.protocol_topics
    }
    if (pyTruthy(field(decision, 'protocol_cmds', null))) {
      fm.protocol_cmds = decision.protocol_cmds
    }
    if (pyTruthy(field(decision, 'protocol_field_anchors', null))) {
      fm.protocol_field_anchors = decision.protocol_field_anchors
    }
  }

  fm.swrs = swrs
  fm.unresolved = orValue(field(decision, 'unresolved', null), [])
  fm.resolution = []
  fm.tasks = tasks

  if (!pyTruthy(field(fm, 'source_files', null))) {
    const seen = new Set<string>()
    const agg: string[] = []
    for (const task of tasks) {
      for (const tf of asArray(orValue(field(task, 'target_files', null), []))) {
        if (typeof tf === 'string' && tf !== '' && !seen.has(tf)) {
          seen.add(tf)
          agg.push(tf)
        }
      }
    }
    if (agg.length > 0) fm.source_files = agg
  }

  fm.swr_count = swrs.length
  fm.api_count = contracts.apis.length
  fm.msg_count = contracts.msgPub.length + contracts.msgSub.length
  fm.task_count = tasks.length
  fm.warnings = []

  return fm
}

/**
 * Render frontmatter and heading markdown for a plan file.
 * @param fm - plan frontmatter mapping.
 * @returns markdown content.
 */
export function renderMarkdown(fm: YamlRecord): string {
  const mid = pyStr(field(fm, 'module_id', null))
  const name = pyStr(field(fm, 'module_name', ''))
  const yamlText = `${yamlDump(fm)}\n`
  return `---\n${yamlText}---\n\n`
    + `# 编码计划 — ${mid} ${name}\n\n`
    + '> 本文件由 scan_arch.py assemble-plan 从 worker 决策 JSON 机械组装；'
    + '机械字段（baseline_frozen/msg/dsc/upstream/swrs/task编号）由脚本保证格式正确。\n'
}

/* ------------------------------ validation ------------------------------- */

/**
 * Run the plan validate-tasks gates against the assembled plan.
 * @param planFile - plan file path.
 * @returns exit code and validation result mapping.
 */
export function runValidation(planFile: string): { rc: number; result: YamlRecord } {
  const { data } = loadPlan(planFile)
  if (data === null) {
    return {
      rc: ExitCode.INVALID_ARGS,
      result: { validation: 'failed', error: 'plan file has no YAML frontmatter', gates: {} },
    }
  }
  const gates: Array<[string, (planData: unknown) => YamlRecord]> = [
    ['swr_coverage', validateSwrCoverage],
    ['baseline_frozen', validateBaselineFrozen],
    ['baseline_drift', validateBaselineDrift],
    ['followup_blocklist', validateFollowupBlocklist],
    ['integration_task', validateIntegrationTask],
    ['upstream_apis', validateUpstreamApis],
  ]
  const results: Record<string, YamlRecord> = {}
  let rc: number = ExitCode.SUCCESS
  for (const [gateName, gateFn] of gates) {
    try {
      const r = gateFn(data)
      results[gateName] = r
      const status = field(r, 'status', '')
      if (status === 'violation' || status === 'gap') {
        const code = status === 'gap' ? ExitCode.SWR_COVERAGE_GAP : ExitCode.INVALID_ARGS
        rc = Math.max(rc, code)
      }
    } catch (error) {
      results[gateName] = { status: 'error', error: errorMessage(error) }
      rc = Math.max(rc, ExitCode.INVALID_ARGS)
    }
  }
  return { rc, result: { validation: rc === ExitCode.SUCCESS ? 'ok' : 'failed', gates: results } }
}

/** Options for {@link runAssembly}. */
export interface AssembleOptions {
  decisionFile: string
  paramsFile: string
  sourceRoot: string
  srsFile?: string | null
  outFile: string
  now?: string | null
  cwd: string
}

/**
 * Run the full assembly flow, matching the original `run()` return contract.
 * @param options - file paths, source root, and workspace root.
 * @returns exit code and result mapping.
 */
export async function runAssembly(
  options: AssembleOptions,
): Promise<{ exitCode: number; result: YamlRecord }> {
  await Promise.resolve()
  const cwd = options.cwd
  const decisionAbs = resolve(cwd, options.decisionFile)
  const paramsAbs = resolve(cwd, options.paramsFile)
  if (!isFile(decisionAbs)) {
    return { exitCode: ExitCode.FILE_NOT_FOUND, result: { error: `decision-file not found: ${options.decisionFile}` } }
  }
  if (!isFile(paramsAbs)) {
    return { exitCode: ExitCode.FILE_NOT_FOUND, result: { error: `params-file not found: ${options.paramsFile}` } }
  }

  let decision: YamlRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(decisionAbs, 'utf8'))
    if (!isRecord(parsed)) throw new Error('decision root must be an object')
    decision = parsed
  } catch (error) {
    return {
      exitCode: ExitCode.TASK_TYPE_MISMATCH,
      result: { error: `decision JSON parse error: ${errorMessage(error)}` },
    }
  }

  const errors = validateDecision(decision)
  if (errors.length > 0) {
    return {
      exitCode: ExitCode.TASK_TYPE_MISMATCH,
      result: { error: 'decision schema invalid', violations: errors },
    }
  }

  let params: YamlRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(paramsAbs, 'utf8'))
    if (!isRecord(parsed)) throw new Error('params root must be an object')
    params = parsed
  } catch (error) {
    return { exitCode: ExitCode.INVALID_ARGS, result: { error: `params JSON parse error: ${errorMessage(error)}` } }
  }

  const mid = pyStr(field(decision, 'module_id', null))
  const parentChain = field(params, 'parent_dir_chain', null)
  const moduleNameRaw = field(params, 'module_name', '')
  const moduleName = typeof moduleNameRaw === 'string' ? moduleNameRaw : pyStr(moduleNameRaw)
  let probeResult: YamlRecord
  try {
    probeResult = runProbe({
      sourceRoot: options.sourceRoot,
      moduleName,
      moduleId: mid,
      parentDirChain: parentChain,
      layer: field(params, 'layer', null),
      cacheDir: dirname(paramsAbs),
      cwd,
    })
  } catch (error) {
    return { exitCode: ExitCode.FILE_NOT_FOUND, result: { error: `probe failed: ${errorMessage(error)}` } }
  }

  const primaryRaw = orValue(field(params, 'swrs_primary_ids', null), [])
  const swrIdsCsv = Array.isArray(primaryRaw)
    ? primaryRaw.map(item => pyStr(item)).join(',')
    : (pyTruthy(primaryRaw) ? pyStr(primaryRaw) : '')
  const srsFileSelected = pyTruthy(options.srsFile)
    ? (options.srsFile ?? null)
    : field(params, 'srs_file', null)
  const srsOutPath = join(dirname(paramsAbs), `srs_lookup_${mid}.json`)
  let srsResult: YamlRecord
  try {
    srsResult = runSrsLookup({
      srsFile: typeof srsFileSelected === 'string' ? srsFileSelected : null,
      swrIdsCsv,
      outPath: srsOutPath,
      cwd,
    })
  } catch (error) {
    return { exitCode: ExitCode.FILE_NOT_FOUND, result: { error: `srs_lookup failed: ${errorMessage(error)}` } }
  }

  const now = pyTruthy(options.now ?? null) ? String(options.now) : nowStr()
  const fm = assemble(decision, params, probeResult, srsResult, now, cwd)
  const md = renderMarkdown(fm)

  if (!pyTruthy(options.outFile)) {
    return {
      exitCode: ExitCode.INVALID_ARGS,
      result: { error: 'assemble-plan --out 必填（plan 产出路径）；params.output_file 已移除' },
    }
  }
  const outPath = resolve(cwd, options.outFile)
  mkdirSync(dirname(outPath), { recursive: true })
  atomicWriteText(outPath, md)

  const validation = runValidation(outPath)
  const result: YamlRecord = {
    ok: true,
    module_id: field(decision, 'module_id', null),
    out_file: posixPath(options.outFile),
    baseline_action_actual: field(fm, 'baseline_action_actual', null),
    task_count: field(fm, 'task_count', null),
    business_task_count: asArray(field(decision, 'business_tasks', [])).length,
    swr_count: field(fm, 'swr_count', null),
    api_count: field(fm, 'api_count', null),
    msg_count: field(fm, 'msg_count', null),
    baseline_frozen_present: Object.hasOwn(fm, 'baseline_frozen'),
    unresolved_count: asArray(field(fm, 'unresolved', null)).length,
    validation: validation.result,
  }
  if (validation.rc !== ExitCode.SUCCESS) return { exitCode: validation.rc, result }
  return { exitCode: ExitCode.SUCCESS, result }
}

/* ------------------------------ CLI -------------------------------------- */

/** Model-facing description of the plan assembler. */
export const description = 'Assemble a compliant coding-plan MOD markdown file from a worker decision JSON, '
  + 'params slices, module-state probe, and SRS lookup, then validate tasks gates.'

/** Operation parameters mirroring the original `assemble_plan.py` CLI flags. */
export const parameters = {
  decisionFile: {
    type: 'string',
    required: true,
    description: 'Worker decision JSON path.',
  },
  paramsFile: {
    type: 'string',
    required: true,
    description: 'Module params slice JSON path.',
  },
  sourceRoot: {
    type: 'string',
    default: 'project/source/app_src',
    description: 'Project source root (default project/source/app_src).',
  },
  srsFile: {
    type: 'string',
    description: 'Optional SW-SRS path overriding params.srs_file.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Plan output path (required; params.output_file is no longer used).',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Assemble a coding plan through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pretty = args.pretty === true
  let outcome: { exitCode: number; result: YamlRecord }
  try {
    outcome = await runAssembly({
      decisionFile: args.decisionFile,
      paramsFile: args.paramsFile,
      sourceRoot: args.sourceRoot ?? 'project/source/app_src',
      srsFile: args.srsFile ?? null,
      outFile: args.out,
      cwd: ctx.cwd,
    })
  } catch (error) {
    const message = errorMessage(error)
    const failure = { error: message }
    return {
      exitCode: 1,
      output: JSON.stringify(failure, null, pretty ? 2 : undefined),
      data: failure,
    }
  }
  return {
    exitCode: outcome.exitCode,
    output: JSON.stringify(outcome.result, null, pretty ? 2 : undefined),
    data: outcome.result,
  }
}
