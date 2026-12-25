/**
 * Generate per-DEF report.md files and a batch defect summary from def-ctx.json.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/generate-defect-reports
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Placeholder text used when a field cannot be resolved. */
const TBD = 'tbd — 待人工确认'
const TEMPLATE_VERSION = 'v1.1.0'
const UNREPLACED_FIELD_RE = /\{[A-Za-z0-9_.-]+\}/g

/** Raised to reproduce Python `raise SystemExit(message)`. */
class ExitError extends Error {
  readonly exitCode: number
  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'ExitError'
    this.exitCode = exitCode
  }
}

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce a value to a record, returning an empty record for non-objects. */
function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/** Coerce a value to an array. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Coerce a value to an array of record entries. */
function asRecords(value: unknown): JsonRecord[] {
  return asArray(value).filter(isRecord)
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style repr of a scalar, list, or object. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  const entries: string[] = []
  for (const [key, item] of Object.entries(value)) entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
  return `{${entries.join(', ')}}`
}

/** Python-style stringification of a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return pyRepr(value)
}

/** Python-style `str(value or fallback)`. */
function pyStrOr(value: unknown, fallback = ''): string {
  return pyTruthy(value) ? pyStr(value) : fallback
}

/** Python-style `json.dumps(value, ensure_ascii=False)`. */
function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => pyJsonDumps(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pyJsonDumps(item)}`)
    return `{${entries.join(', ')}}`
  }
  return JSON.stringify(value)
}

/** Python-style `int(value or 0)`. */
function intOrZero(value: unknown): number {
  if (!pyTruthy(value)) return 0
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    throw new Error(`invalid literal for int() with base 10: ${pyRepr(value)}`)
  }
  throw new TypeError(`int() argument must be a string or a number, not ${pyRepr(value)}`)
}

/** Numeric value for arithmetic, mirroring `value or 0`. */
function numOrZero(value: unknown): number {
  if (!pyTruthy(value)) return 0
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') return Number(value)
  throw new TypeError(`unsupported numeric value: ${pyRepr(value)}`)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/* jscpd:ignore-end */

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Convert a value to display text, falling back for null/empty values.
 * @param value - value to format.
 * @param defaultValue - fallback when the value is null/empty.
 * @returns the display text.
 */
export function safeText(value: unknown, defaultValue: string = TBD): string {
  if (value === null || value === undefined) return defaultValue
  if (Array.isArray(value)) {
    if (value.length === 0) return defaultValue
    return value.map(item => pyStr(item)).join(', ')
  }
  if (isRecord(value)) return pyJsonDumps(value)
  const s = pyStr(value).trim()
  return s.length > 0 ? s : defaultValue
}

/**
 * Lowercase text while preserving uppercase hex digits in `0x...` literals.
 * @param value - value to normalize.
 * @returns the normalized text.
 */
export function lowerPreserveHex(value: unknown): string {
  const text = safeText(value, '')
  if (!text) return text
  let out = ''
  let last = 0
  for (const match of text.matchAll(/0x[0-9A-Fa-f]+/g)) {
    const index = match.index
    out += text.slice(last, index).toLowerCase()
    out += `0x${match[0].slice(2).toUpperCase()}`
    last = index + match[0].length
  }
  out += text.slice(last).toLowerCase()
  return out
}

/**
 * Build a filesystem-safe slug preserving Chinese word characters and hex literals.
 * @param value - value to slugify.
 * @param maxLen - maximum slug length.
 * @returns the slug.
 */
export function slug(value: unknown, maxLen = 32): string {
  let text = safeText(value, '缺陷')
  text = text.replace(/[^\p{L}\p{N}_-]+/gu, '_')
  text = text.replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  return lowerPreserveHex(text).slice(0, maxLen) || '缺陷'
}

/**
 * Normalize a case title to a single-line short title.
 * @param title - raw title.
 * @returns the short title.
 */
export function shortTitle(title: unknown): string {
  return safeText(title, '测试失败').replace(/\s+/g, ' ').slice(0, 48)
}

/** Return the module metadata used for a DEF item. */
function moduleOf(item: JsonRecord): JsonRecord {
  const mods = asRecords(item.candidate_modules)
  if (mods.length > 0) {
    const mod: JsonRecord = { ...(mods[0] ?? {}) }
    if (!Object.hasOwn(mod, 'module_path')) mod.module_path = pyTruthy(item.module_path) ? item.module_path : TBD
    return mod
  }
  return {
    module_id: 'mod-unknown',
    module_name: TBD,
    confidence: 'none',
    module_path: pyTruthy(item.module_path) ? item.module_path : TBD,
  }
}

/** Return the SYS requirement ids from a trace chain. */
function reqIds(item: JsonRecord): unknown[] {
  const chain = asRecord(item.trace_chain)
  return asArray(chain.sys_req_ids)
}

/** Return the SWR ids from a trace chain or derived requirements. */
function swrIds(item: JsonRecord): unknown[] {
  const chain = asRecord(item.trace_chain)
  return pyTruthy(chain.swr_ids) ? asArray(chain.swr_ids) : asArray(item.derived_requirements)
}

/** Build the API call table for §4. */
function apiTable(calls: readonly JsonRecord[]): string {
  if (calls.length === 0) return '| n/a | n/a | n/a | n/a | n/a | 无报文记录 |'
  const rows: string[] = []
  for (const call of calls.slice(0, 8)) {
    const desc = `${safeText(call.service)} ${safeText(call.method)} ${safeText(call.path)}; success=${pyStr(call.resp_success)}; http=${pyStr(call.http_status)}; latency=${pyStr(call.latency_ms)}ms`
    rows.push(`| ${safeText(call.ts)} | TX/RX | HTTP/MCP | ${safeText(call.service)} | ${safeText(call.req, '{}')} | ${desc} |`)
  }
  return rows.join('\n')
}

/**
 * Render the historical occurrence table for a report.
 * @param history - history entries.
 * @returns the markdown table or first-discovery text.
 */
export function historyBlock(history: readonly JsonRecord[]): string {
  if (history.length === 0) return '无历史记录，首次发现'
  const rows = ['| Run ID | def-id | 状态 | 报告路径 |', '|--------|--------|------|---------|']
  for (const h of history) {
    rows.push(`| ${safeText(h.run_id)} | ${safeText(h.def_id)} | ${safeText(h.status)} | \`${safeText(h.report_path)}\` |`)
  }
  return rows.join('\n')
}

/**
 * Render same-cluster sibling DEF rows.
 * @param item - current DEF item.
 * @param allItems - all DEF items in the batch.
 * @returns the markdown rows or the no-sibling placeholder.
 */
export function siblingRows(item: JsonRecord, allItems: readonly JsonRecord[]): string {
  const cid = item.cluster_id
  if (!pyTruthy(cid)) return '| 无 | 无同 cluster 缺陷 | 无 | 无 |'
  const rows: string[] = []
  for (const other of allItems) {
    if (other.cluster_id === cid && other.def_id !== item.def_id) {
      const mod = moduleOf(other)
      rows.push(`| 兄弟 | ${pyStr(other.def_id)} | ${shortTitle(other.title)} | ${pyStr(mod.module_id)} |`)
    }
  }
  return rows.length > 0 ? rows.join('\n') : '| 无 | 无同 cluster 兄弟缺陷 | 无 | 无 |'
}

/** Build the §3 step table, pending-step summary, and failure phase. */
function executionNotes(item: JsonRecord): [string, string, string] {
  const ev = asRecord(item.evidence)
  const boundary = asRecord(ev.execution_boundary)
  const steps = asRecords(item.scenario_steps)
  if (steps.length === 0) return [TBD, TBD, '未抽取到完整 feature 步骤']
  const pending = asRecords(boundary.pending_scenario_steps)
  const rows: string[] = []
  const executed = new Set(asArray(boundary.executed_step_names))
  const failure = boundary.failing_step_name
  for (let index = 0; index < steps.length; index += 1) {
    const st = steps[index] ?? {}
    const name = safeText(st.name)
    let actual: string
    if (typeof failure === 'string' && name === failure) {
      actual = safeText(pyTruthy(item.error) ? item.error : ev.failing_step_name, '失败')
    } else if (executed.has(name)) {
      actual = '已执行'
    } else {
      actual = '未执行（前序步骤失败）'
    }
    rows.push(`| ${index + 1} | ${safeText(st.keyword)} ${name} | 通过/继续下一步 | ${actual} |`)
  }
  const pendingNames = pending.map(p => safeText(p.name))
  const summary = pendingNames.length > 0 ? pendingNames.slice(0, 4).join('；') : '无未执行步骤'
  const phase = safeText(boundary.failure_phase, 'unknown')
  return [rows.join('\n'), summary, phase]
}

/** Build the three root-cause hypotheses for §5. */
function rootCauseHypotheses(item: JsonRecord, mod: JsonRecord): string[] {
  const signals = asRecord(item.root_cause_signals)
  if (pyTruthy(signals.evidence_gap_requires_retest)
    || (item.responsibility_class === 'test_env' && pyTruthy(signals.failed_downlink_api))) {
    return [
      'def 级 api_calls/assertions 缺失，或 API 证据证明下行未发出、设备未连接、平台前置失败，当前无代码修复条件。',
      'device_asr.log、全量 console.log、protocol_check.log 是辅助定位证据，缺失时只标记辅助证据待补，不单独作为 app/test_env 归因依据。',
      '需补齐本 def 的 api_calls.jsonl、assertions.json 或修复平台下行前置后复测；复测证明设备收到下行但未触发上报时，再转 app_code 定位。',
    ]
  }
  if (pyTruthy(signals.param_query_no_reply)) {
    return [
      '平台已成功下发 TL_S/N_SET_GET 参数查询，但未观测到设备上报 N_SET_GETINFO，协议交互闭环未形成。',
      '当前 reply_msg_type/reply_raw_hex 为空且 N_SET_GETINFO 日志为空，不能按已收到响应后的字段缺失处理。',
      '需补设备侧 MQTT 收包、N_SET_GET 分发、配置读取和 N_SET_GETINFO 上报证据；确认设备收到但不回再转 app_code。',
    ]
  }
  if (pyTruthy(signals.device_info_disconnect_inconsistent)) {
    return [
      'TL_MQTT device_info 在线态与 broker/disconnect_device 当前连接态不一致，测试前置未闭合。',
      'device_info.is_online 可能来自最近消息或设备目录缓存，不等同于 broker 当前 client_id 已连接。',
      'disconnect_device 未携带 IMEI 或默认 IMEI/连接池状态与测试上下文不一致，导致未进入重连业务验证。',
    ]
  }
  if (item.responsibility_class === 'uncertain') {
    return [
      '当前只证明 MCP/平台侧未观测到期望结果，缺少设备侧收包、命令分发或上报触发证据。',
      '需先补齐设备 ASR/MQTT 服务日志，再区分测试平台、脚本等待窗口或 app 实现问题。',
      `候选业务模块为 ${pyStr(mod.module_id)}，但暂不应直接派发编码修复。`,
    ]
  }
  return [
    `${pyStr(mod.module_id)} 对应业务链路输出与测试期望不一致。`,
    '测试期望与当前版本日志格式或接口字段可能存在不一致，需结合协议锚点复核。',
    '设备/通信链路在该场景下响应超时或状态未达到前置条件。',
  ]
}

/**
 * Resolve the DEF report template path.
 * @param cwd - workspace root.
 * @returns the first existing template path, or the primary expected path.
 */
export function defReportTemplatePath(cwd: string): string {
  const candidates = [
    resolve(cwd, 'project', 'traceability', 'mounts', 'templates', 'def-report.md.tpl'),
    resolve(cwd, 'yxspec-skills', 'yxspec', 'yxspec-defect-report', 'templates', 'def-report.md.tpl'),
    resolve(cwd, 'templates', 'def-report.md.tpl'),
    fileURLToPath(new URL('../../templates/def-report.md.tpl', import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return candidates[0] as string
}

/** Load the DEF report template text. */
function loadDefReportTemplate(cwd: string): string {
  const path = defReportTemplatePath(cwd)
  if (!isFile(path)) throw new ExitError(`DEF report template missing: ${path}`)
  return readFileSync(path, 'utf8')
}

/** Apply template values longest-key-first and verify no template placeholder remains. */
function applyTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const templateKeys = new Set(template.match(UNREPLACED_FIELD_RE) ?? [])
  let rendered = template
  const sorted = Object.entries(values).sort((a, b) => b[0].length - a[0].length)
  for (const [key, value] of sorted) {
    rendered = rendered.replaceAll(`{${key}}`, () => value)
  }
  const leftovers = [...templateKeys].filter(key => rendered.includes(key)).sort()
  if (leftovers.length > 0) throw new ExitError(`unreplaced template fields: ${leftovers.slice(0, 20).join(', ')}`)
  return rendered
}

/** Format a local date with Python strftime tokens. */
function formatDate(date: Date, pattern: string): string {
  return pattern.replace(/%([YmdHMS])/g, (match: string, token: string) => {
    if (token === 'Y') return String(date.getFullYear()).padStart(4, '0')
    if (token === 'm') return String(date.getMonth() + 1).padStart(2, '0')
    if (token === 'd') return String(date.getDate()).padStart(2, '0')
    if (token === 'H') return String(date.getHours()).padStart(2, '0')
    if (token === 'M') return String(date.getMinutes()).padStart(2, '0')
    if (token === 'S') return String(date.getSeconds()).padStart(2, '0')
    return match
  })
}

/**
 * Normalize a run id into the batch-directory timestamp suffix.
 * @param runId - run id or null.
 * @returns the timestamp suffix.
 */
export function runTimestamp(runId: unknown): string {
  const fallback = formatDate(new Date(), '%Y-%m-%d_%H%M%S')
  const raw = safeText(runId, fallback)
  const cleaned = raw.replaceAll('-', '').replaceAll(':', '').replace(/[^0-9A-Za-z_]+/g, '')
  return cleaned || formatDate(new Date(), '%Y%m%d_%H%M%S')
}

/**
 * Derive the batch output directory from the defect-reports root and def-ctx.
 * @param reportRoot - defect-reports root.
 * @param ctx - def-ctx payload.
 * @param cwd - workspace root.
 * @returns the resolved batch directory.
 */
export function deriveOutRoot(reportRoot: string, ctx: JsonRecord, cwd: string): string {
  const run = asRecord(ctx.run)
  const imei = slug(pyTruthy(run.imei) ? run.imei : 'unknown_imei', 32)
  return resolve(cwd, reportRoot, `${imei}_${runTimestamp(run.run_id)}`)
}

/**
 * Wrap an anchor body in begin/end enhancement comments.
 * @param anchorId - anchor id.
 * @param body - replacement body.
 * @returns the anchor block.
 */
export function anchorBlock(anchorId: string, body: string): string {
  return `<!-- enhance:begin id=${anchorId} mode=replace -->\n${body.trim()}\n<!-- enhance:end id=${anchorId} -->`
}

/**
 * Render a log path reference depending on archive mode.
 * @param archiveLogs - whether logs are archived.
 * @param relPath - archived relative path.
 * @param sourcePath - source evidence path when unarchived.
 * @returns the log reference.
 */
export function logRef(archiveLogs: boolean, relPath: string, sourcePath: unknown = ''): string {
  if (archiveLogs) return relPath
  const src = safeText(sourcePath, 'def-ctx.json evidence')
  return `未归档（--no-archive）；源证据: ${src}`
}

/** Render the non-DEF case table for the summary. */
function nonDefCaseRows(ctx: JsonRecord): string {
  const cases = asRecords(ctx.non_def_cases)
  if (cases.length === 0) {
    const run = asRecord(ctx.run)
    const skipped = intOrZero(run.skipped)
    if (skipped <= 0) return '- 本批次未识别到 skipped/untested/undefined/manual 等未纳入 DEF 的非通过用例。'
    return `- 本批次 run.skipped=${skipped}，旧版 def-ctx 未提供逐用例 non_def_cases 明细，需回看 run.json。`
  }
  const rows = ['| TC-ID | 状态 | 标题 | 未纳入 DEF 原因 |', '|-------|------|------|----------------|']
  for (const testCase of cases.slice(0, 50)) {
    rows.push(`| ${safeText(testCase.tc_id)} | ${safeText(testCase.status)} | ${shortTitle(testCase.title)} | ${safeText(testCase.reason)} |`)
  }
  return rows.join('\n')
}

/**
 * Render one DEF report markdown document.
 * @param item - DEF item.
 * @param ctx - def-ctx payload.
 * @param allItems - all DEF items in the batch.
 * @param archiveLogs - whether logs are archived.
 * @param cwd - workspace root.
 * @returns the rendered report markdown.
 */
export function reportFor(item: JsonRecord, ctx: JsonRecord, allItems: readonly JsonRecord[], archiveLogs = true, cwd = '.'): string {
  const template = loadDefReportTemplate(cwd)
  const now = pyTruthy(ctx.generated_at) ? ctx.generated_at : formatDate(new Date(), '%Y-%m-%d %H:%M:%S')
  const run = asRecord(ctx.run)
  const ver = asRecord(ctx.version)
  const ev = asRecord(item.evidence)
  const mod = moduleOf(item)
  const modulePathRaw = pyTruthy(item.module_path)
    ? item.module_path
    : (pyTruthy(mod.module_path) ? mod.module_path : TBD)
  const modulePath = pyStr(modulePathRaw)
  const responsibilityClass = pyTruthy(item.responsibility_class) ? item.responsibility_class : 'uncertain'
  const responsibilityConfidence = pyTruthy(item.responsibility_confidence) ? item.responsibility_confidence : 'low'
  const responsibilityReason = pyTruthy(item.responsibility_reason) ? item.responsibility_reason : '证据不足，需人工复核责任分类'
  const classificationBasis = pyTruthy(item.classification_basis) ? item.classification_basis : responsibilityReason
  const sysReqs = reqIds(item)
  const swrs = swrIds(item)
  const tcIdSource = pyTruthy(item.tc_ids) ? asArray(item.tc_ids)[0] : (pyTruthy(item.tc_id) ? item.tc_id : TBD)
  const tcId = pyStrOr(tcIdSource, TBD)
  const title = shortTitle(item.title)
  const failure = safeText(pyTruthy(item.error) ? item.error : ev.failing_step_name, '自动化用例失败')
  let console = safeText(ev.console_slice, '未抽取到控制台片段')
  if (console.length > 3000) console = `${console.slice(0, 3000)}\n...（已截断，完整内容见控制台日志路径）`
  const asr = asRecord(ev.device_asr)
  const evidenceRefs = asRecords(asRecord(ctx.evidence).failure_evidence_refs)
  const tcDirName = safeText(item.tc_dir_name)
  const sourceRef = evidenceRefs.find(ref => ref.tc_id === tcId) ?? {}
  const consolePath = logRef(archiveLogs, '../logs/console.log', asRecord(ctx.evidence).console_log)
  const asrSource = pyTruthy(asr.path) ? asr.path : asRecord(ctx.evidence).device_asr_log
  const asrStatus = asRecord(ctx.asr_log_status)
  const asrAvailable = Object.hasOwn(asr, 'available') ? asr.available : asrStatus.available
  const asrReason = pyTruthy(asr.reason) ? asr.reason : asrStatus.reason
  const asrLine = pyTruthy(asrAvailable)
    ? logRef(archiveLogs, '../logs/device_asr.log', asrSource)
    : `不可用 — ${safeText(asrReason)}`
  const apiCallsPath = logRef(archiveLogs, `../logs/${tcDirName}/api_calls.jsonl`, sourceRef.api_calls)
  const assertionsPath = logRef(archiveLogs, `../logs/${tcDirName}/assertions.json`, sourceRef.assertions)
  const protocolCheckPath = logRef(archiveLogs, `../logs/${tcDirName}/protocol_check.log`, sourceRef.protocol_check)
  const reqImpact = asRecord(item.requirement_impact)
  const closure = asRecord(item.closure_evidence)
  const tags = asStringArray(item.tags)
  const defectType = tags.includes('regression')
    ? 'regression'
    : (item.target_root_cause === 'protocol' ? 'interface' : 'functional')
  const sev = Object.hasOwn(item, 'severity') ? item.severity : 'Minor'
  const pri = Object.hasOwn(item, 'def_priority') ? item.def_priority : 'P3-Medium'
  const hist = asRecords(item.history)
  const protocol = asRecord(ev.protocol_check)
  const protocolNote = safeText(protocol.slice, safeText(protocol.reason, 'protocol_check.log 未提供有效异常行'))
  const regTcs = pyTruthy(item.regression_tcs) ? asArray(item.regression_tcs) : [tcId]
  const [featureRows] = executionNotes(item)
  const hypotheses = rootCauseHypotheses(item, mod)
  let siblingCount = 0
  if (pyTruthy(item.cluster_id)) {
    siblingCount = allItems.filter(other => other.cluster_id === item.cluster_id && other.def_id !== item.def_id).length
  }
  const historyCount = hist.length
  const defIdDisp = lowerPreserveHex(item.def_id)
  const modIdDisp = lowerPreserveHex(mod.module_id)
  const sevDisp = lowerPreserveHex(sev)
  const priDisp = lowerPreserveHex(pri)
  const scenarioRef = `feature ${safeText(item.scenario_file)}:${safeText(item.scenario_line)}，场景 ${safeText(item.scenario_name, title)}`
  const tagsText = tags.length > 0 ? tags.join(', ') : TBD
  const rootCauseSignals = safeText(item.root_cause_signals, 'wait_msg / assertion_failure / auto_test_fail')
  const requirementText = sysReqs.length > 0 ? sysReqs.slice(0, 6).map(pyStr).join(', ') : TBD
  const swrText = swrs.length > 0 ? swrs.slice(0, 12).map(pyStr).join(', ') : TBD
  const closeCondition = pyTruthy(closure.close_condition)
    ? closure.close_condition
    : '缺陷修复后，关联回归用例在同等环境下通过，日志证据完整留档。'

  const summaryAnchor = anchorBlock(
    'def.summary.responsibility',
    '待补充：AI 增强占位。必须基于 def-ctx、api_calls、assertions 和 report §3/§5 回填判定、证据、下一步。',
  )
  const locationAnchor = anchorBlock(
    'def.location.statement',
    '待补充：AI 增强占位。必须基于 classification_basis、recommended_next_action 和 DEF 级证据回填显著声明。',
  )
  const values: Record<string, string> = {
    'def.id': defIdDisp,
    'def.title': `${title} 自动化验证失败`,
    'report.time': safeText(now),
    'reporter': 'AI-AutoTest',
    'severity': sevDisp,
    'priority': priDisp,
    'def.type': defectType,
    'tc.id': tcId,
    'requirement.ids': requirementText,
    'asil': 'QM',
    'def.summary.phenomenon': `自动化测试用例 \`${tcId}\` 在场景「${title}」执行失败。失败步骤为 \`${safeText(ev.failing_step_name, failure)}\`，错误信息显示：${failure}。`,
    'def.summary.responsibility_anchor': summaryAnchor,
    'def.expected_behavior': `系统应满足关联需求 \`${requirementText}\`，测试步骤完成后断言通过，并能在日志或接口响应中取得期望数据。`,
    'def.actual_behavior': `测试在本轮执行中失败，关键接口/日志未返回期望结果。失败证据路径：控制台=${consolePath}。`,
    'def.failure_criterion': `自动化断言失败：${failure}`,
    'run.imei': safeText(run.imei),
    'run.id': safeText(run.run_id),
    'version.app': safeText(ver.app_ver_str),
    'version.commit': safeText(ver.commit),
    'version.branch': safeText(ver.branch),
    'run.started_at': safeText(run.started),
    'run.finished_at': safeText(run.finished),
    'precondition.device_online': `设备 \`${safeText(run.imei)}\` 在线，product_key=\`${safeText(run.product_key)}\`。`,
    'precondition.test_env': '使用本次 auto_test 日志对应测试环境。',
    'precondition.feature_ref': `执行 ${scenarioRef}。`,
    'precondition.tags': `测试标签：${tagsText}。`,
    'repro.step.action': '见 def-ctx scenario_steps',
    'repro.step.expected': '通过/继续下一步',
    'repro.step.actual': '见下方复现操作表',
    'repro.failure_step': safeText(ev.failing_step_name, failure),
    'repro.failure_actual': failure,
    'repro.current_hits': '1',
    'repro.current_total': '1',
    'history.count': String(historyCount),
    'repro.minimal_set': `仅执行 \`${tcId}\` 对应 scenario，并保留 \`console.log\`、\`device_asr.log\`、\`api_calls.jsonl\`、\`assertions.json\`；当前证据路径见 §4。`,
    'evidence.console_slice': console,
    'evidence.message.ts': 'n/a',
    'evidence.message.bus': 'HTTP/MCP',
    'evidence.message.id': 'n/a',
    'evidence.message.data': '见 api_calls.jsonl',
    'evidence.message.note': '见下方报文记录',
    'evidence.error.code': 'ASSERT_FAILED',
    'evidence.error.meaning': '自动化断言失败',
    'evidence.error.location': `${safeText(item.scenario_file)}:${safeText(item.scenario_line)}`,
    'evidence.device_log_path': asrLine,
    'evidence.api_calls_path': apiCallsPath,
    'evidence.assertions_path': assertionsPath,
    'def.location.statement_anchor': locationAnchor,
    'location.root_cause_hypothesis_1': hypotheses[0] ?? '',
    'location.root_cause_hypothesis_2': hypotheses[1] ?? '',
    'location.root_cause_hypothesis_3': hypotheses[2] ?? '',
    'module.path': modulePath,
    'module.check_direction': `按责任分类 ${pyStr(responsibilityClass)} 复核对应模块/测试资产链路：${pyStr(classificationBasis)}`,
    'fix.direction_1': `先按 \`def-ctx.json\` 中 \`${defIdDisp}\` 的 \`evidence.api_calls\` 和 \`assertions\` 复核失败点。`,
    'fix.direction_2': `若为产品逻辑缺陷，修复 \`${modIdDisp}\` 对应处理路径；若为测试资产口径问题，走需求/用例澄清。`,
    'regression.tc_ids': regTcs.map(pyStr).join(', '),
    'regression.additional_tc': '建议增加该失败签名的边界/异常路径验证。',
    'regression.env': 'bench + auto_test，保留完整日志归档。',
    'trace.status': safeText(item.trace_status),
    'trace.gap_reason': safeText(item.trace_gap_reason, ''),
    'root_cause.target': safeText(item.target_root_cause),
    'root_cause.confidence': safeText(item.root_cause_confidence, 'medium'),
    'root_cause.reason': safeText(item.root_cause_reason, '依据失败步骤、API 调用结果和候选模块做初步分类'),
    'root_cause.signals': rootCauseSignals,
    'recommended.next_action': safeText(item.recommended_next_action, '模块修复 / 测试资产修订 / 环境复测'),
    'responsibility.class': pyStr(responsibilityClass),
    'responsibility.confidence': pyStr(responsibilityConfidence),
    'responsibility.reason': pyStr(responsibilityReason),
    'classification.basis': pyStr(classificationBasis),
    'requirement_impact.action': safeText(reqImpact.action, 'none'),
    'requirement_impact.reason': safeText(reqImpact.reason, '未识别需求影响'),
    'ci.regression_required': pyTruthy(item.ci_regression_required) ? 'required' : 'not_required',
    'cluster.id': safeText(item.cluster_id, ''),
    'cluster.sibling_count': String(siblingCount),
    'closure.close_condition': pyStr(closeCondition),
    'trace.sys_req_ids': requirementText,
    'trace.swr_ids': swrText,
    'trace.module_id': modIdDisp,
    'trace.ddd_id': TBD,
    'trace.cr_id': TBD,
  }
  let rendered = applyTemplate(template, values)
  const failingStepDisplay = safeText(ev.failing_step_name, failure)
  const featureOld = `| 1 | 见 def-ctx scenario_steps | 通过/继续下一步 | 见下方复现操作表 |\n| N | ${failingStepDisplay} | 通过/继续下一步 | ${failure} |`
  rendered = rendered.replaceAll(featureOld, () => featureRows)
  rendered = rendered.replaceAll(
    '| n/a | TX/RX | HTTP/MCP | n/a | 见 api_calls.jsonl | 见下方报文记录 |',
    () => apiTable(asRecords(ev.api_calls)),
  )
  const locationDisplay = `${safeText(item.scenario_file)}:${safeText(item.scenario_line)}`
  const assertOld = `| ASSERT_FAILED | 自动化断言失败 | ${locationDisplay} |`
  const assertNew = `| ASSERT_FAILED | 自动化断言失败 | ${locationDisplay} |\n| PROTOCOL_CHECK | ${protocolNote} | ${protocolCheckPath} |`
  rendered = rendered.replaceAll(assertOld, () => assertNew)
  return rendered
}

/** Convert a value to a string array for joins. */
function asStringArray(value: unknown): string[] {
  return asArray(value).map(item => pyStr(item))
}

/**
 * Merge defects with failure records for report rendering.
 * @param ctx - def-ctx payload.
 * @returns merged DEF items.
 */
export function mergeItems(ctx: JsonRecord): JsonRecord[] {
  const raw = pyTruthy(ctx.defects) ? asArray(ctx.defects) : asArray(ctx.failures)
  const failures = asRecords(ctx.failures)
  const byDef: Record<string, JsonRecord> = {}
  for (const failure of failures) byDef[pyStr(failure.def_id)] = failure
  const items: JsonRecord[] = []
  for (const item of asRecords(raw)) {
    const key = pyStr(item.def_id)
    const base: JsonRecord = { ...(byDef[key] ?? {}) }
    Object.assign(base, item)
    const failure = byDef[key]
    if (failure !== undefined && Object.hasOwn(failure, 'tc_id') && !pyTruthy(base.tc_ids)) {
      base.tc_ids = [failure.tc_id]
    }
    items.push(base)
  }
  return items
}

/**
 * Validate DEF count contracts and strict per-DEF fields.
 * @param ctx - def-ctx payload.
 * @param items - merged DEF items.
 * @param strict - whether strict field validation is enabled.
 */
export function validate(ctx: JsonRecord, items: readonly JsonRecord[], strict: boolean): void {
  const run = asRecord(ctx.run)
  const runExpected = numOrZero(run.failed) + numOrZero(run.errored)
  const ctxFailures = asArray(ctx.failures).length
  if (runExpected > items.length) {
    throw new ExitError(`DEF count contract failed: run.json failed+errored=${runExpected} but only ${items.length} items built (build 漏抓 failure)`)
  }
  if (ctxFailures > 0 && ctxFailures > items.length) {
    throw new ExitError(`DEF count contract failed: def-ctx failures=${ctxFailures} but only ${items.length} items (merge 去重异常)`)
  }
  if (strict) {
    for (const item of items) {
      for (const key of ['def_id', 'title', 'target_root_cause', 'trace_status']) {
        if (!pyTruthy(item[key])) throw new ExitError(`${pyStr(item.def_id)}: missing ${key}`)
      }
    }
  }
}

/** Count values while preserving first-occurrence order. */
function countValues(values: readonly unknown[]): Map<unknown, number> {
  const counts = new Map<unknown, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

/** Render counter rows as markdown table lines. */
function counterRows(counts: Map<unknown, number>): string {
  return [...counts.entries()].map(([key, count]) => `| ${pyStr(key)} | ${count} |`).join('\n')
}

/** List immediate directory entries matching a predicate, sorted. */
function immediateEntries(dir: string, predicate: (name: string) => boolean): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directories contribute no entries.
    return []
  }
  return entries.filter(entry => predicate(entry.name)).map(entry => join(dir, entry.name)).sort()
}

/** Model-facing description of the defect report generator. */
export const description = 'Render one report.md per DEF and a batch defect-summary.md from '
  + 'schema 2.x def-ctx.json, optionally archiving the auto-test logs.'

/** Operation parameters mirroring the original `generate_defect_reports.py` CLI flags. */
export const parameters = {
  ctx: {
    type: 'string',
    required: true,
    description: 'def-ctx.json path.',
  },
  outRoot: {
    type: 'string',
    description: 'Explicit final batch output directory.',
  },
  reportRoot: {
    type: 'string',
    description: 'Defect reports root; derive the <imei>_<run_id> batch directory from def-ctx.',
  },
  logsDir: {
    type: 'string',
    description: 'auto_test logs directory to archive; required unless noArchive is set.',
  },
  noArchive: {
    type: 'boolean',
    description: 'Do not copy logs/; report paths point to source evidence references.',
  },
  templateVersion: {
    type: 'string',
    default: TEMPLATE_VERSION,
    description: 'DEF report template version (accepted for CLI parity; default v1.1.0).',
  },
  overwrite: {
    type: 'boolean',
    description: 'Replace existing batch artifacts and logs archive.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Validate inputs and print report counts without writing files.',
  },
  strict: {
    type: 'boolean',
    description: 'Require def_id, title, target_root_cause, and trace_status on every DEF.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the defect report generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const printed: string[] = []
  try {
    const ctxPath = resolve(cwd, args.ctx)
    const parsed: unknown = JSON.parse(readFileSync(ctxPath, 'utf8'))
    if (!isRecord(parsed)) throw new TypeError('def-ctx root is not a JSON object')
    const contextData = parsed
    let outRoot: string
    if (typeof args.reportRoot === 'string' && args.reportRoot.length > 0) {
      outRoot = deriveOutRoot(resolve(cwd, args.reportRoot), contextData, cwd)
    } else if (typeof args.outRoot === 'string' && args.outRoot.length > 0) {
      outRoot = resolve(cwd, args.outRoot)
    } else {
      throw new ExitError('--out-root or --report-root is required')
    }
    const logsDir = typeof args.logsDir === 'string' && args.logsDir.length > 0 ? resolve(cwd, args.logsDir) : null
    if (args.noArchive !== true && logsDir === null) throw new ExitError('--logs-dir is required unless --no-archive is set')
    if (args.noArchive !== true && logsDir !== null && !isDir(logsDir)) throw new ExitError(`logs dir not found: ${logsDir}`)
    if (existsSync(outRoot) && readdirSync(outRoot).length > 0 && args.overwrite !== true && args.dryRun !== true) {
      throw new ExitError(`output directory not empty: ${outRoot} (use --overwrite)`)
    }
    const items = mergeItems(contextData)
    validate(contextData, items, args.strict === true)
    const archiveLogs = args.noArchive !== true
    printed.push(`reports=${items.length} out=${outRoot} archive_logs=${pyStr(archiveLogs)}`)
    if (args.dryRun === true) return { exitCode: 0, output: printed.join('\n') }

    mkdirSync(outRoot, { recursive: true })
    if (args.overwrite === true) {
      for (const old of immediateEntries(outRoot, name => name.startsWith('def-2026-'))) {
        if (isDir(old)) rmSync(old, { recursive: true, force: true })
      }
      for (const old of immediateEntries(outRoot, name => name.startsWith('defect-summary-') && name.endsWith('.md'))) {
        try {
          unlinkSync(old)
        } catch (_error) {
          // Missing or locked summary files are ignored.
        }
      }
    }
    writeFileSync(join(outRoot, 'def-ctx.json'), JSON.stringify(contextData, null, 2), 'utf8')
    const logsTarget = join(outRoot, 'logs')
    if (archiveLogs) {
      if (existsSync(logsTarget) && args.overwrite === true) rmSync(logsTarget, { recursive: true, force: true })
      if (!existsSync(logsTarget) && logsDir !== null) cpSync(logsDir, logsTarget, { recursive: true })
    }

    for (const item of items) {
      const mod = moduleOf(item)
      const ddir = join(
        outRoot,
        `${lowerPreserveHex(item.def_id)}_${lowerPreserveHex(mod.module_id)}_${slug(item.title, 20)}`,
      )
      mkdirSync(ddir, { recursive: true })
      writeFileSync(join(ddir, 'report.md'), reportFor(item, contextData, items, archiveLogs, cwd), 'utf8')
    }

    const run = asRecord(contextData.run)
    const runId = pyTruthy(run.run_id) ? run.run_id : formatDate(new Date(), '%Y-%m-%d_%H%M%S')
    const ts = pyStr(runId).replaceAll('-', '').replaceAll(':', '')
    const sevCounter = countValues(items.map(item => (Object.hasOwn(item, 'severity') ? item.severity : 'Unknown')))
    const modCounter = countValues(items.map((item) => {
      const mod = moduleOf(item)
      return Object.hasOwn(mod, 'module_id') ? mod.module_id : 'mod-unknown'
    }))
    const respCounter = countValues(items.map(item => (Object.hasOwn(item, 'responsibility_class') ? item.responsibility_class : 'uncertain')))
    const rootCounter = countValues(items.map(item => (Object.hasOwn(item, 'target_root_cause') ? item.target_root_cause : 'Unknown')))
    const clusters = asRecords(contextData.clusters)
    const clusterLines: string[] = []
    for (const cluster of clusters) {
      const membersRaw = pyTruthy(cluster.child_def_ids)
        ? cluster.child_def_ids
        : (pyTruthy(cluster.member_def_ids) ? cluster.member_def_ids : (pyTruthy(cluster.def_ids) ? cluster.def_ids : []))
      const members = asArray(membersRaw)
      const signatureSource = pyTruthy(cluster.common_signature_prefix)
        ? cluster.common_signature_prefix
        : (pyTruthy(cluster.signature) ? cluster.signature : cluster.error_signature)
      const msgTypes = pyTruthy(cluster.involved_msg_types) ? cluster.involved_msg_types : cluster.msg_types
      clusterLines.push(`| ${safeText(cluster.cluster_id)} | ${safeText(signatureSource)} | ${safeText(msgTypes)} | ${members.length} | ${members.map(pyStr).join(', ')} |`)
    }
    const defectLines: string[] = []
    for (const item of items) {
      const mod = moduleOf(item)
      const reqs = reqIds(item)
      const reqText = reqs.length > 0 ? reqs.slice(0, 3).map(pyStr).join(', ') : TBD
      defectLines.push(`| ${pyStr(item.def_id)} | ${safeText(item.cluster_id, '-')} | ${shortTitle(item.title)} | ${pyStr(mod.module_id)} | ${pyStr(item.severity)} | ${pyStr(item.def_priority)} | 100% | ${asArray(item.history).length} 次 | ${reqText} |`)
    }
    const summary = `# 缺陷汇总报告

> Run ID: ${pyStr(runId)}  |  IMEI: ${pyStr(run.imei)}  |  生成时间: ${pyStr(contextData.generated_at)}

## 统计概览

| 指标 | 值 |
|------|-----|
| 测试执行时间 | ${pyStr(run.started)} ~ ${pyStr(run.finished)}（耗时 ${pyStr(run.duration)}） |
| behave tag | auto_test batch |
| 总用例数 | ${pyStr(run.total)} |
| 通过 / 失败 / 错误 / 跳过 | ${pyStr(run.passed)} / ${pyStr(run.failed)} / ${pyStr(run.errored)} / ${pyStr(run.skipped)} |
| 生成缺陷报告数 | ${items.length} |

## 严重度分布

| 严重度 | 数量 |
|--------|------|
${counterRows(sevCounter)}

## 模块分布

| 模块 | 数量 |
|------|------|
${counterRows(modCounter)}

## 责任分类分布

| responsibility_class | 数量 |
|----------------------|------|
${counterRows(respCounter)}

## 目标根因分布

| target_root_cause | 数量 |
|-------------------|------|
${counterRows(rootCounter)}

## 失败聚类视图（P2.1）

| Cluster | 共性签名 | 涉及 msg_type | 成员 TC 数 | 成员 DEF |
|---------|---------|--------------|-----------|---------|
${clusterLines.length > 0 ? clusterLines.join('\n') : '| - | 无聚类 | - | 0 | - |'}

## 缺陷清单

| def-id | Cluster | 标题 | 模块 | 严重度 | 优先级 | 复现率 | 历史复现 | 关联 SR |
|--------|---------|------|------|--------|--------|--------|---------|--------|
${defectLines.join('\n')}

## 共性观察（待 AI 增强）

<!-- enhance:begin id=batch.common_observations mode=replace -->
> 本节由脚本保留为稳定锚点。执行 defect-report skill 时，AI 必须基于 def-ctx.json、def report §1/§3/§5、失败聚类视图和 auto-test 日志上下文补充批次级判断；不得改写上方统计表和 DEF 清单。

- 待补充：按 responsibility_class / target_root_cause / cluster_id 归纳主要失败模式。
- 待补充：识别 MCP/test-infra/台架/供电/网络等环境设施阻断，明确是否为设备缺陷。
- 待补充：识别已具备设备侧证据的 app_code/protocol 类缺陷，避免与环境阻断混淆。
<!-- enhance:end id=batch.common_observations -->

## 关键不确定性（待 AI 增强）

<!-- enhance:begin id=batch.uncertainties mode=replace -->
- 待补充：列出影响定性的环境、供电、连接态、日志完整性或协议证据缺口。
<!-- enhance:end id=batch.uncertainties -->

## 建议优先处理顺序（待 AI 增强）

<!-- enhance:begin id=batch.priority_order mode=replace -->
1. 待补充：优先修复阻断后续验证的环境/设施问题并复测。
2. 待补充：对证据充分的设备/协议缺陷进入开发定位。
3. 待补充：对证据不足的缺陷补齐 auto-test 证据后再分类。
<!-- enhance:end id=batch.priority_order -->

## 未纳入本批 DEF 的非通过用例（待 AI 增强）

<!-- enhance:begin id=batch.non_def_cases mode=replace -->
${nonDefCaseRows(contextData)}
<!-- enhance:end id=batch.non_def_cases -->

## 方法学说明（待 AI 增强）

<!-- enhance:begin id=batch.methodology mode=replace -->
- 脚本生成统计概览、分布表、失败聚类视图、缺陷清单和未纳入 DEF 的非通过用例清单，作为 sqt-defect-feedback 的稳定输入。
- AI 只增强共性观察、关键不确定性、建议优先处理顺序、未纳入本批 DEF 的非通过用例和方法学说明，不得改变 def 数量、def-id、tc-id、严重度/优先级主表。
<!-- enhance:end id=batch.methodology -->
`
    writeFileSync(join(outRoot, `defect-summary-${ts}.md`), summary, 'utf8')
    return { exitCode: 0, output: printed.join('\n') }
  } catch (error) {
    if (error instanceof ExitError) {
      return { exitCode: error.exitCode, output: [...printed, error.message].join('\n') }
    }
    return { exitCode: 1, output: [...printed, errorMessage(error)].join('\n') }
  }
}
