/**
 * Registry step: five-source entry gate, validation reconciliation, and CR tail probe.
 * Converted from `registry-five-source.py`. The `scan_arch` UI business-contract
 * validator and SHA-256 helper are inlined locally so this module stays independent
 * of the core `scan_arch` port.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/registry-five-source
 */

import { createHash } from 'node:crypto'
import {
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** UI business contract schema identifier (shared with scan_arch). */
const UI_BUSINESS_CONTRACT_SCHEMA = 'yxspec.ui-business-contract/v1'

/** Allowed UI endpoint kinds. */
const UI_ENDPOINT_KINDS = new Set(['hmi_message', 'ipc_publish', 'ipc_subscribe', 'public_api', 'internal_state'])

/** Allowed UI endpoint statuses. */
const UI_ENDPOINT_STATUSES = new Set(['existing_retain', 'implementation_only', 'unresolved', 'designed_new', 'pending_source'])

/** Allowed UI binding kinds. */
const UI_BINDING_KINDS = new Set(['command_feedback', 'state_only', 'local'])

/** Binding endpoint field names checked for referential integrity. */
const UI_BINDING_ENDPOINT_FIELDS = [
  'request_endpoint', 'command_endpoint', 'feedback_endpoint', 'display_endpoint', 'state_endpoint',
]

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Python-style `str` conversion. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return String(value)
}

/** Python-style repr of a string. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
  return `${quote}${escaped}${quote}`
}

/** Python-style repr of a list. */
function pyList(items: unknown[]): string {
  return `[${items.map(item => (typeof item === 'string' ? pyReprString(item) : pyStr(item))).join(', ')}]`
}

/** Escape a literal string for use inside a regular expression. */
function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Lexicographic string comparison. */
function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** POSIX display form of a path string. */
function toPosix(value: string): string {
  return value.replaceAll('\\', '/')
}

/** Whether a path is an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/** Whether a path is an existing directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/** Glob workspace-relative POSIX paths sorted lexicographically. */
function globWorkspace(cwd: string, pattern: string): string[] {
  return globSync(pattern, { cwd }).map(item => toPosix(item)).sort(compareStr)
}

/** Read and parse a JSON file. */
function loadJson(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return isRecord(parsed) ? parsed : {}
}

/** Read markdown frontmatter `status`. */
function readFrontmatterStatus(path: string): string {
  let head: string
  try {
    head = readFileSync(path, 'utf8').slice(0, 2048)
  } catch (_error) {
    // Unreadable stubs default to pending.
    return 'pending'
  }
  if (!head.startsWith('---')) return 'pending'
  const end = head.indexOf('\n---', 3)
  const block = head.slice(3, end > 0 ? end : head.length)
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (line.trim().startsWith('status:')) {
      const val = line.split(':').slice(1).join(':').trim().replace(/^["']+|["']+$/g, '')
      return val || 'pending'
    }
  }
  return 'pending'
}

/** Read markdown frontmatter key/value pairs. */
function readFrontmatter(path: string): Record<string, string> {
  let head: string
  try {
    head = readFileSync(path, 'utf8').slice(0, 4096)
  } catch (_error) {
    // Unreadable files yield empty frontmatter.
    return {}
  }
  if (!head.startsWith('---')) return {}
  const end = head.indexOf('\n---', 3)
  const block = head.slice(3, end > 0 ? end : head.length)
  const fm: Record<string, string> = {}
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (line.includes(':')) {
      const separator = line.indexOf(':')
      const key = line.slice(0, separator).trim()
      const value = line.slice(separator + 1).trim().replace(/^["']+|["']+$/g, '')
      fm[key] = value
    }
  }
  return fm
}

/** SHA-256 hex digest of a file (matching scan_arch._ui_sha256). */
function uiSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Resolve a contract source reference against its source root and workspace. */
function uiSourcePath(relPath: unknown, sourceRoot: unknown, workspaceRoot: string): string | null {
  const raw = String(relPath || '').replace(/:\d[\d,\-]*\s*$/, '').trim()
  if (!raw) return null
  if (isAbsolute(raw)) return raw
  const posix = toPosix(raw)
  const root = String(sourceRoot || '').replace(/^\/+|\/+$/g, '')
  if (root && (posix === root || posix.startsWith(`${root}/`))) return join(workspaceRoot, posix)
  return root ? join(workspaceRoot, root, posix) : join(workspaceRoot, posix)
}

/** Collect module references from one endpoint's provider/consumer sides. */
function uiModuleRefs(endpoint: JsonRecord): Set<string> {
  const out = new Set<string>()
  for (const side of ['provider', 'consumer']) {
    const obj = endpoint[side]
    if (!isRecord(obj)) continue
    if (obj.module_id) out.add(String(obj.module_id))
    for (const key of ['co_provider_module_id', 'co_consumer_module_id']) {
      if (obj[key]) out.add(String(obj[key]))
    }
  }
  for (const key of ['co_provider_module_id', 'co_consumer_module_id']) {
    if (endpoint[key]) out.add(String(endpoint[key]))
  }
  return out
}

/** Collect module references from endpoints referenced by one binding. */
function uiBindingModuleRefs(binding: JsonRecord, endpointById: Map<string, JsonRecord>): Set<string> {
  const out = new Set<string>()
  for (const field of UI_BINDING_ENDPOINT_FIELDS) {
    const ref = binding[field]
    if (typeof ref !== 'string') continue
    const endpoint = endpointById.get(ref)
    if (!endpoint) continue
    for (const mid of uiModuleRefs(endpoint)) out.add(mid)
  }
  return out
}

/** Sorted array of a string set. */
function sortedSet(values: Set<string>): string[] {
  return [...values].sort(compareStr)
}

/** Non-empty set or undefined. */
function orSet(primary: Set<string>, ...fallbacks: Set<string>[]): Set<string> {
  if (primary.size > 0) return primary
  for (const fallback of fallbacks) {
    if (fallback.size > 0) return fallback
  }
  return primary
}

/**
 * Validate a UI business contract and compute module consumption eligibility.
 * Inlined port of `scan_arch._ui_validate_contract`.
 */
function uiValidateContract(
  contract: JsonRecord,
  moduleIds: Set<string>,
  ifIndexText: string,
  workspaceRoot: string,
  publicApiCounts: { if_index_action_rows?: number; allowed_apis?: number } = {},
  contractPath?: string,
): {
  status: string
  errors: JsonRecord[]
  semantic: JsonRecord
  module_eligibility: Record<string, JsonRecord>
  module_eligibility_status: string
} {
  const errors: JsonRecord[] = []
  const sourceRoot = String(contract.source_root || '')
  const contractModules = Array.isArray(contract.modules) ? contract.modules.filter(isRecord) : []
  const contractModuleIds = new Set<string>()
  for (const module of contractModules) {
    if (module.module_id) contractModuleIds.add(String(module.module_id))
  }
  const endpoints = Array.isArray(contract.endpoints) ? contract.endpoints.filter(isRecord) : []
  const bindings = Array.isArray(contract.bindings) ? contract.bindings.filter(isRecord) : []
  const endpointById = new Map<string, JsonRecord>()
  const bindingById = new Map<string, JsonRecord>()
  const textCache = new Map<string, string | null>()

  const err = (
    etype: string,
    message: string,
    modules?: Set<string>,
    endpoint?: string,
    binding?: string,
  ): void => {
    const item: JsonRecord = { type: etype, message }
    if (modules && modules.size > 0) item.modules = sortedSet(modules)
    if (endpoint) item.endpoint = endpoint
    if (binding) item.binding = binding
    errors.push(item)
  }
  const read = (path: string): string | null => {
    if (textCache.has(path)) return textCache.get(path) ?? null
    let text: string | null
    try {
      text = readFileSync(path, 'utf8')
    } catch (_error) {
      text = null
    }
    textCache.set(path, text)
    return text
  }
  const checkTokens = (
    path: string,
    tokens: string[],
    modules: Set<string>,
    etype: string,
    endpointId: string,
    label: string,
  ): boolean => {
    const text = read(path)
    if (text === null) {
      err('ui_endpoint_source_missing', `${endpointId}: ${label} 文件不存在 ${path}`, modules, endpointId)
      return false
    }
    const missing = tokens.filter(token => token && !text.includes(token))
    if (missing.length > 0) {
      err(etype, `${endpointId}: ${label} 中缺少符号 ${pyList(missing)}`, modules, endpointId)
      return false
    }
    return true
  }

  if (!sourceRoot) {
    err('ui_contract_source_root_missing', 'source_root 缺失', orSet(contractModuleIds, moduleIds))
  }
  if (endpoints.length === 0) {
    err('ui_contract_endpoints_empty', 'endpoints 为空', orSet(contractModuleIds, moduleIds))
  }
  if (bindings.length === 0) {
    err('ui_contract_bindings_empty', 'bindings 为空', orSet(contractModuleIds, moduleIds))
  }
  for (const mid of sortedSet(contractModuleIds)) {
    if (!moduleIds.has(mid)) {
      err('ui_contract_module_unknown', `契约模块 ${mid} 不在 registry.module_catalog`, new Set([mid]))
    }
  }
  for (const module of contractModules) {
    const mid = module.module_id ? String(module.module_id) : ''
    if (mid && moduleIds.has(mid) && module.public_api_impact !== null
      && module.public_api_impact !== undefined && module.public_api_impact !== 'none') {
      err('ui_contract_public_api_impact',
        `${mid} 声明 public_api_impact=${String(module.public_api_impact)}；UI 业务契约不得增加 public API`,
        new Set([mid]))
    }
  }
  const scope = isRecord(contract.scope) ? contract.scope : {}
  if (scope.public_api_impact !== null && scope.public_api_impact !== undefined
    && scope.public_api_impact !== 'none') {
    err('ui_contract_public_api_scope', 'scope.public_api_impact 必须为 none', orSet(contractModuleIds, moduleIds))
  }
  const ifIndexRows = publicApiCounts.if_index_action_rows
  const allowedApis = publicApiCounts.allowed_apis
  if (ifIndexRows !== undefined && allowedApis !== undefined && ifIndexRows !== allowedApis) {
    err('ui_public_api_count_mismatch',
      `public API 白名单 ${allowedApis} != IF-INDEX 动作行 ${ifIndexRows}；内部消息不得进入 public API 计数`,
      orSet(contractModuleIds, moduleIds))
  }
  const declaredChanged = scope.changed_interface_count
  const changedMatch = /本次变更接口数\s*\|\s*(\d+)/.exec(ifIndexText || '')
  if (changedMatch && declaredChanged !== null && declaredChanged !== undefined
    && Number(declaredChanged) !== Number(changedMatch[1])) {
    err('ui_public_api_count_mismatch',
      `契约 changed_interface_count=${String(declaredChanged)} != IF-INDEX ${changedMatch[1]}`,
      orSet(contractModuleIds, moduleIds))
  }

  for (let idx = 0; idx < endpoints.length; idx += 1) {
    const ep = endpoints[idx] as JsonRecord
    const eid = ep.id ? String(ep.id) : `<endpoint#${idx}>`
    if (!ep.id) {
      err('ui_endpoint_id_missing', `endpoints[${idx}] 缺 id`, orSet(contractModuleIds, moduleIds))
    } else if (endpointById.has(eid)) {
      err('ui_endpoint_id_duplicate', `端点 id 重复: ${eid}`, uiModuleRefs(ep), eid)
    }
    endpointById.set(eid, ep)
    const kind = ep.kind
    const status = ep.status
    const mods = uiModuleRefs(ep)
    if (typeof kind !== 'string' || !UI_ENDPOINT_KINDS.has(kind)) {
      err('ui_endpoint_kind_invalid', `${eid}: kind=${String(kind)} 不受支持`, mods, eid)
    }
    if (typeof status !== 'string' || !UI_ENDPOINT_STATUSES.has(status)) {
      err('ui_endpoint_status_invalid', `${eid}: status=${String(status)} 不受支持`, mods, eid)
    }
    for (const mid of sortedSet(mods)) {
      if (!moduleIds.has(mid)) {
        err('ui_endpoint_module_unknown', `${eid}: 模块 ${mid} 不在 registry.module_catalog`, new Set([mid]), eid)
      }
    }
    if (ep.api_id && kind !== 'public_api') {
      err('ui_endpoint_api_id_forbidden', `${eid}: 非 public_api 端点不得声明 api_id`, mods, eid)
    }
    const apiId = ep.api_id
    if (apiId && !new RegExp(`\\b${regexEscape(String(apiId))}\\b`).test(ifIndexText || '')) {
      err('ui_endpoint_api_id_unresolved', `${eid}: api_id ${String(apiId)} 不在 IF-INDEX`, mods, eid)
    }
    const pending = status === 'designed_new' || status === 'pending_source'
    if (kind === 'hmi_message') {
      const msg = isRecord(ep.message) ? ep.message : {}
      if (Object.keys(msg).length === 0) {
        err('ui_endpoint_message_missing', `${eid}: 缺 message 定义`, mods, eid)
        continue
      }
      const definedIn = msg.defined_in
      const path = uiSourcePath(definedIn, sourceRoot, workspaceRoot)
      if (!definedIn || !path || !isFile(path)) {
        if (!pending) {
          err('ui_endpoint_source_missing', `${eid}: message.defined_in 不存在 ${String(definedIn)}`, mods, eid)
        }
        continue
      }
      const tokens: string[] = []
      const nameConstant = String(msg.name_constant || '').split('::').pop() ?? ''
      const payloadType = String(msg.payload_type || '').split('::').pop() ?? ''
      tokens.push(nameConstant, payloadType)
      if (msg.payload_field) tokens.push(String(msg.payload_field))
      const accessors = Array.isArray(msg.accessors) ? msg.accessors : []
      for (const accessor of accessors) {
        if (accessor) tokens.push(String(accessor))
      }
      checkTokens(path, tokens, mods, 'ui_endpoint_source_token_missing', eid, 'message')
    } else if (kind === 'ipc_publish' || kind === 'ipc_subscribe') {
      const iface = isRecord(ep.interface) ? ep.interface : {}
      const name = String(iface.name || '').split('::').pop() ?? ''
      const definedIn = iface.defined_in
      const path = uiSourcePath(definedIn, sourceRoot, workspaceRoot)
      if (!name || !definedIn || !path || !isFile(path)) {
        if (!pending) {
          err('ui_endpoint_interface_missing', `${eid}: interface 定义或头文件缺失`, mods, eid)
        }
        continue
      }
      checkTokens(path, [name], mods, 'ui_endpoint_interface_token_missing', eid, 'interface')
      for (const key of ['registration', 'subscription']) {
        const ref = iface[key]
        if (ref) {
          const refPath = uiSourcePath(ref, sourceRoot, workspaceRoot)
          if (!refPath || !isFile(refPath)) {
            if (!pending) {
              err('ui_endpoint_registration_missing', `${eid}: interface.${key} 文件不存在 ${String(ref)}`, mods, eid)
            }
          }
        }
      }
      const handler = iface.handler
      const handlerPath = uiSourcePath(iface.handler_defined_in, sourceRoot, workspaceRoot)
      if (handler && handlerPath && isFile(handlerPath)) {
        checkTokens(handlerPath, [String(handler)], mods, 'ui_endpoint_handler_missing', eid, 'handler')
      } else if (handler && !pending) {
        err('ui_endpoint_handler_missing', `${eid}: handler 定义位置不存在`, mods, eid)
      }
    }
  }

  for (let idx = 0; idx < bindings.length; idx += 1) {
    const binding = bindings[idx] as JsonRecord
    const bid = binding.id ? String(binding.id) : `<binding#${idx}>`
    if (!binding.id) {
      err('ui_binding_id_missing', `bindings[${idx}] 缺 id`, orSet(contractModuleIds, moduleIds))
    } else if (bindingById.has(bid)) {
      err('ui_binding_id_duplicate', `绑定 id 重复: ${bid}`, uiBindingModuleRefs(binding, endpointById), bid)
    }
    bindingById.set(bid, binding)
    const kind = binding.kind
    const bindingMods = uiBindingModuleRefs(binding, endpointById)
    const fallbackModules = orSet(bindingMods, contractModuleIds, moduleIds)
    if (typeof kind !== 'string' || !UI_BINDING_KINDS.has(kind)) {
      err('ui_binding_kind_invalid', `${bid}: kind=${String(kind)} 不受支持`, fallbackModules, bid)
    }
    for (const field of UI_BINDING_ENDPOINT_FIELDS) {
      const ref = binding[field]
      if (ref && !endpointById.has(String(ref))) {
        err('ui_binding_endpoint_unresolved', `${bid}: ${field}=${String(ref)} 无法解析`, fallbackModules, bid)
      }
    }
    if (kind === 'command_feedback') {
      for (const required of ['request_endpoint', 'command_endpoint', 'feedback_endpoint', 'display_endpoint']) {
        if (!binding[required]) {
          err('ui_binding_chain_incomplete', `${bid}: command_feedback 缺 ${required}`, fallbackModules, bid)
        }
      }
      const fb = endpointById.get(String(binding.feedback_endpoint ?? ''))
      if (!fb) {
        err('ui_binding_missing_feedback', `${bid}: 反馈端点不存在或未声明`, fallbackModules, bid)
      } else {
        const cs = isRecord(fb.confirmation_semantics) ? fb.confirmation_semantics : {}
        if (cs.is_confirmation_source !== true) {
          const mods = new Set([...uiModuleRefs(fb), ...bindingMods])
          err('ui_binding_feedback_not_confirmation',
            `${bid}: 反馈端点 ${String(fb.id)} 未声明 is_confirmation_source=true`, mods, bid)
        }
      }
    }
    for (const field of UI_BINDING_ENDPOINT_FIELDS) {
      const ref = binding[field]
      const ep = endpointById.get(String(ref ?? ''))
      if (ep && (ep.status === 'unresolved' || ep.status === 'implementation_only')) {
        const mods = new Set([...uiModuleRefs(ep), ...bindingMods])
        err('ui_binding_endpoint_not_bindable',
          `${bid}: ${field}=${String(ref)} 状态为 ${String(ep.status)}，不能进入验收绑定`, mods, bid)
      }
    }
  }

  const contractFilename = contractPath ? basename(contractPath) : ''
  const docPairs: [string, unknown][] = [
    ['owner_if_mod', contract.owner_if_mod],
    ['index_document', contract.index_document],
  ]
  for (const [docKey, docPath] of docPairs) {
    const path = uiSourcePath(docPath, '', workspaceRoot)
    if (!docPath || !path || !isFile(path)) {
      err(`ui_contract_${docKey}_missing`, `${docKey} 不存在: ${String(docPath)}`,
        orSet(contractModuleIds, moduleIds))
      continue
    }
    if (contractFilename && !(read(path) || '').includes(contractFilename)) {
      err(`ui_contract_${docKey}_backlink_missing`, `${docKey} 未引用 ${contractFilename}`,
        orSet(contractModuleIds, moduleIds))
    }
  }

  const blocked = new Map<string, string[]>()
  for (const item of errors) {
    const rawModules = item.modules
    const targets = Array.isArray(rawModules) && rawModules.length > 0
      ? rawModules.map(String)
      : sortedSet(orSet(contractModuleIds, moduleIds))
    for (const mid of targets) {
      const list = blocked.get(mid) ?? []
      list.push(`${String(item.type)}: ${String(item.message)}`)
      blocked.set(mid, list)
    }
  }
  const eligibility: Record<string, JsonRecord> = {}
  for (const module of contractModules) {
    const mid = module.module_id ? String(module.module_id) : ''
    if (!mid) continue
    const modEndpoints = sortedSet(new Set(
      [...endpointById.entries()].filter(([, ep]) => uiModuleRefs(ep).has(mid)).map(([eid]) => eid),
    ))
    const modBindings = sortedSet(new Set(
      [...bindingById.entries()].filter(([, b]) => uiBindingModuleRefs(b, endpointById).has(mid)).map(([bid]) => bid),
    ))
    const pendingEps = modEndpoints.filter((eid) => {
      const status = endpointById.get(eid)?.status
      return status === 'designed_new' || status === 'pending_source'
    })
    const reasons = blocked.get(mid) ?? []
    eligibility[mid] = {
      status: reasons.length > 0 ? 'blocked' : 'eligible',
      role: module.role || '',
      public_api_impact: module.public_api_impact || 'none',
      bindings: modBindings,
      endpoints: modEndpoints,
      pending_source_endpoints: pendingEps,
      block_reasons: reasons,
    }
  }
  const eligibilityValues = Object.values(eligibility)
  const allBlocked = eligibilityValues.length > 0 && eligibilityValues.every(value => value.status === 'blocked')
  const status = errors.length === 0 ? 'pass' : 'fail'
  const endpointStatusObj: Record<string, string[]> = {}
  const statusKeys = new Set<string>()
  for (const ep of endpoints) {
    if (ep.status) statusKeys.add(String(ep.status))
  }
  for (const key of [...statusKeys].sort(compareStr)) {
    endpointStatusObj[key] = endpoints
      .filter(ep => ep.status === key)
      .map(ep => String(ep.id))
      .sort(compareStr)
  }
  const pendingSourceEndpoints = endpoints
    .filter(ep => ep.status === 'designed_new' || ep.status === 'pending_source')
    .map(ep => String(ep.id))
    .sort(compareStr)
  const semantic: JsonRecord = {
    contract_modules: contractModuleIds.size,
    endpoints: endpoints.length,
    bindings: bindings.length,
    endpoint_status: endpointStatusObj,
    pending_source_endpoints: pendingSourceEndpoints,
    public_api_whitelist: allowedApis ?? null,
    if_index_action_rows: ifIndexRows ?? null,
    contract_changed_interface_count: declaredChanged ?? null,
  }
  return {
    status,
    errors,
    semantic,
    module_eligibility: eligibility,
    module_eligibility_status: allBlocked
      ? 'blocked'
      : (eligibilityValues.some(value => value.status === 'blocked') ? 'partial' : 'eligible'),
  }
}

/** Model-facing description of the registry step. */
export const description = 'Run the registry entry gate (five sources present), the validation reconciliation '
  + '(module catalog, DSC, API whitelist, optional UI business contract), or the CR tail probe.'

/** Operation parameters mirroring the original `registry-five-source.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'validate', 'cr-probe'],
    required: true,
    description: 'Operation mode: entry, validate, or cr-probe.',
  },
  ifIndexGlob: {
    type: 'string',
    description: 'IF-INDEX glob pattern.',
  },
  sharedTypes: {
    type: 'string',
    description: 'Path to sw-shared-types.md.',
  },
  swArch: {
    type: 'string',
    description: 'Path to SW-ARCH markdown.',
  },
  mapping: {
    type: 'string',
    description: 'Path to mod-swr-mapping.json.',
  },
  ifContract: {
    type: 'string',
    description: 'Path to sw-arch-if-contract.json.',
  },
  registry: {
    type: 'string',
    description: 'Path to the registry output JSON.',
  },
  uiBusinessContract: {
    type: 'string',
    description: 'Optional UI business contract JSON.',
  },
  workspaceRoot: {
    type: 'string',
    description: 'Workspace root for contract path resolution (default .).',
  },
  specsDir: {
    type: 'string',
    description: 'Directory holding CR stubs for --mode cr-probe.',
  },
  out: {
    type: 'string',
    description: 'Optional trace output path for --mode cr-probe.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Emit an entry payload. */
function emitEntry(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/** Run the five-source entry gate. */
function runEntry(args: Args, cwd: string): ScriptResult {
  const ifIndex = globWorkspace(cwd, args.ifIndexGlob ?? '')
  if (ifIndex.length === 0) {
    return {
      exitCode: 2,
      output: `[registry] BLOCK：前置产物缺失：无 ${args.ifIndexGlob ?? ''}（先执行 index-types 步）`,
    }
  }
  const sharedTypes = resolve(cwd, args.sharedTypes ?? '')
  if (!isFile(sharedTypes)) {
    return {
      exitCode: 2,
      output: `[registry] BLOCK：前置产物缺失：${args.sharedTypes ?? ''}（先执行 index-types 步）`,
    }
  }
  const five: [string, string][] = [
    ['SW-ARCH', args.swArch ?? ''],
    ['mod-swr-mapping.json', args.mapping ?? ''],
    ['sw-arch-if-contract.json', args.ifContract ?? ''],
    ['sw-if-{spec}-index.md', ifIndex[0] ?? ''],
    ['sw-shared-types.md', args.sharedTypes ?? ''],
  ]
  const lines: string[] = []
  for (const [label, value] of five) {
    const abs = resolve(cwd, value)
    if (!(isFile(abs) && statSync(abs).size > 0)) {
      lines.push(`FAIL:missing ${label} (${toPosix(value)})`)
    }
  }
  if (lines.length > 0) return { exitCode: 7, output: lines.join('\n') }
  return emitEntry({ ok: true, mode: 'entry', if_index: ifIndex[0] ?? '' }, Boolean(args.json))
}

/** Run validation reconciliation. */
function runValidate(args: Args, cwd: string): ScriptResult {
  const registryPath = resolve(cwd, args.registry ?? '')
  if (!isFile(registryPath)) {
    return { exitCode: 2, output: `[registry] FAIL:missing ${toPosix(args.registry ?? '')}` }
  }
  let reg: JsonRecord
  try {
    reg = loadJson(registryPath)
  } catch (error) {
    return { exitCode: 2, output: `[registry] registry JSON 解析失败 ${errorMessage(error)}` }
  }
  const errors: string[] = []
  const regCatalogRaw = isRecord(reg.module_catalog) ? reg.module_catalog : {}
  const regCat = new Set(Object.keys(regCatalogRaw))
  let mapping: JsonRecord = {}
  const mappingPath = resolve(cwd, args.mapping ?? '')
  if (isFile(mappingPath)) {
    try {
      mapping = loadJson(mappingPath)
    } catch (_error) {
      // Malformed mapping is treated as empty during reconciliation.
      mapping = {}
    }
  }
  let contract: JsonRecord = {}
  const contractPath = resolve(cwd, args.ifContract ?? '')
  if (isFile(contractPath)) {
    try {
      contract = loadJson(contractPath)
    } catch (_error) {
      // Malformed contract is treated as empty during reconciliation.
      contract = {}
    }
  }
  const mapCat = new Set(Object.keys(isRecord(mapping.module_catalog) ? mapping.module_catalog : {}))
  const conIds = new Set<string>()
  if (Array.isArray(contract.modules)) {
    for (const rawModule of contract.modules) {
      if (isRecord(rawModule) && rawModule.module_id) conIds.add(String(rawModule.module_id))
    }
  }
  if (regCat.size === 0) errors.push('module_catalog 为空')
  const regExtra = sortedSet(new Set([...regCat].filter(item => !mapCat.has(item)))).slice(0, 5)
  if (regExtra.length > 0) {
    errors.push(`module_catalog ⊄ mapping.module_catalog（多出 ${pyList(regExtra)}）`)
  }
  const mapExtra = sortedSet(new Set([...mapCat].filter(item => !conIds.has(item)))).slice(0, 5)
  const conExtra = sortedSet(new Set([...conIds].filter(item => !mapCat.has(item)))).slice(0, 5)
  if (mapCat.size !== conIds.size || mapExtra.length > 0 || conExtra.length > 0) {
    errors.push(`mapping.module_catalog ≠ contract.modules（mapping 多 ${pyList(mapExtra)}，`
      + `contract 多 ${pyList(conExtra)}）`)
  }

  const dsc = Array.isArray(reg.dsc_contract) ? reg.dsc_contract : []
  if (dsc.length === 0) errors.push('dsc_contract 为空（SW-ARCH 缺 yxspec:table:dsc 或提取失败）')

  const ic = reg.interface_contract ?? {}
  let entries: unknown[] = []
  if (isRecord(ic)) {
    for (const apis of Object.values(ic)) {
      if (Array.isArray(apis)) for (const api of apis) entries.push(api)
    }
  } else if (Array.isArray(ic)) {
    entries = ic.slice()
  }
  const perm = (entry: unknown): string => {
    const record = isRecord(entry) ? entry : {}
    const quality = isRecord(record.quality) ? record.quality : {}
    return String(quality.call_permission || record.call_permission || '')
  }
  const isStub = (entry: unknown): boolean => {
    const record = isRecord(entry) ? entry : {}
    return !String(record.function || '').trim()
  }
  const allowed = entries.filter(entry => perm(entry) === 'allowed' && !isStub(entry))
  const stubCount = entries.filter(entry => perm(entry) === 'allowed' && isStub(entry)).length
  const idxFiles = globWorkspace(cwd, args.ifIndexGlob ?? '')
  let idxText = ''
  if (idxFiles.length > 0) {
    try {
      idxText = readFileSync(resolve(cwd, idxFiles[0] ?? ''), 'utf8')
    } catch (_error) {
      // Unreadable IF-INDEX is treated as empty text.
      idxText = ''
    }
  }
  const idxRows = [...idxText.matchAll(/^\|\s*\S+\s*\|\s*MOD-\d+\s*\|\s*(retain|evolve|new)\s*\|/gm)]
  if (idxRows.length > 0 && allowed.length !== idxRows.length) {
    errors.push(`API 白名单总数 ${allowed.length} != IF-INDEX 动作行数 ${idxRows.length}`)
  }

  const ref = isRecord(reg.ui_business_contract_ref) ? reg.ui_business_contract_ref : {}
  const uiArg = args.uiBusinessContract
  const uiRequired = Boolean(reg.ui_business_contract_ref) || Boolean(uiArg)
  const uiErrors: string[] = []
  let uiStatus = 'not_configured'
  let uiEligStatus = 'not_configured'
  let uiBlocked: string[] = []
  if (uiRequired) {
    const workspaceRoot = resolve(cwd, args.workspaceRoot || '.')
    let contractPathUi: string | null = null
    const refPath = ref.path
    if (!refPath) {
      uiErrors.push('ui_business_contract_ref.path 缺失')
    } else {
      contractPathUi = isAbsolute(String(refPath))
        ? String(refPath)
        : resolve(workspaceRoot, String(refPath))
      if (!isFile(contractPathUi)) {
        uiErrors.push(`UI 业务契约不存在: ${toPosix(contractPathUi)}`)
      }
    }
    if (uiArg) {
      const argPath = isAbsolute(uiArg) ? uiArg : resolve(workspaceRoot, uiArg)
      if (contractPathUi && resolve(argPath) !== resolve(contractPathUi)) {
        uiErrors.push('--ui-business-contract 与 registry.ui_business_contract_ref.path 不一致')
      }
      if (contractPathUi === null) contractPathUi = argPath
    }
    let uiContract: unknown = null
    if (contractPathUi && isFile(contractPathUi)) {
      try {
        uiContract = JSON.parse(readFileSync(contractPathUi, 'utf8'))
      } catch (error) {
        uiErrors.push(`UI 业务契约 JSON 解析失败: ${errorMessage(error)}`)
      }
      if (isRecord(uiContract)) {
        const actualSha = uiSha256(contractPathUi)
        if (!ref.sha256) uiErrors.push('ui_business_contract_ref.sha256 缺失')
        else if (actualSha !== ref.sha256) {
          uiErrors.push('UI 业务契约 sha256 与 registry ref 不一致（契约源已漂移）')
        }
        if (uiContract.schema !== UI_BUSINESS_CONTRACT_SCHEMA) {
          uiErrors.push(`UI 业务契约 schema=${String(uiContract.schema)} 不受支持`)
        }
        if (ref.schema && uiContract.schema !== ref.schema) {
          uiErrors.push('UI 业务契约 schema 与 registry ref 不一致')
        }
        if (ref.spec_id && uiContract.spec_id !== ref.spec_id) {
          uiErrors.push('UI 业务契约 spec_id 与 registry ref 不一致')
        }
        if ((uiContract.status !== 'frozen' && uiContract.status !== 'approved') || !ref.frozen) {
          uiErrors.push('UI 业务契约未冻结（status 必须为 frozen/approved 且 ref.frozen=true）')
        }
        const uiResult = uiValidateContract(
          uiContract,
          regCat,
          idxText,
          workspaceRoot,
          { if_index_action_rows: idxRows.length, allowed_apis: allowed.length },
          contractPathUi,
        )
        for (const item of uiResult.errors) {
          uiErrors.push(`${String(item.type)}: ${String(item.message)}`)
        }
        uiEligStatus = uiResult.module_eligibility_status
        uiBlocked = sortedSet(new Set(
          Object.entries(uiResult.module_eligibility)
            .filter(([, item]) => item.status === 'blocked')
            .map(([mid]) => mid),
        ))
        for (const [mid, computed] of Object.entries(uiResult.module_eligibility)) {
          const catalogEntry = isRecord(regCatalogRaw[mid]) ? regCatalogRaw[mid] : {}
          const registered = catalogEntry.ui_consumption_eligibility
          if (!isRecord(registered)) {
            uiErrors.push(`module_catalog.${mid}.ui_consumption_eligibility 缺失`)
          } else if (registered.status !== computed.status) {
            uiErrors.push(`${mid} UI 消费资格 registry=${String(registered.status)} `
              + `实际=${String(computed.status)}`)
          }
        }
        if (ref.validation_status !== uiResult.status) {
          uiErrors.push('ui_business_contract_ref.validation_status 与复算结果不一致')
        }
        if (ref.module_eligibility_status !== uiResult.module_eligibility_status) {
          uiErrors.push('ui_business_contract_ref.module_eligibility_status 与复算结果不一致')
        }
      }
    }
    uiStatus = uiErrors.length > 0 ? 'fail' : 'pass'
  }

  const status = errors.length > 0 ? 'partial' : 'pass'
  const lines: string[] = []
  if (uiErrors.length > 0) {
    lines.push('[registry] UI 业务契约校验失败（受影响模块阻断；rc=1）：')
    for (const item of uiErrors) lines.push(`  - ${item}`)
  }
  const payload: JsonRecord = {
    ok: uiErrors.length === 0,
    mode: 'validate',
    validation_status: status,
    errors,
    module_catalog: regCat.size,
    dsc_entries: dsc.length,
    allowed_apis: allowed.length,
    allowed_api_stubs: stubCount,
    if_index_action_rows: idxRows.length,
    ui_validation_status: uiStatus,
    ui_errors: uiErrors,
    ui_module_eligibility_status: uiEligStatus,
    ui_blocked_modules: uiBlocked,
  }
  if (errors.length > 0) {
    lines.push('[registry] validation 缺项（→ status=partial + UF(registry_validation_partial) + continue；'
      + '拦截下沉到下游 swe-coding-plan Gate Check）：')
    for (const item of errors) lines.push(`  - ${item}`)
  }
  if (args.json) lines.push(JSON.stringify(payload))
  return {
    exitCode: uiErrors.length > 0 ? 1 : 0,
    output: lines.join('\n'),
    data: payload,
  }
}

/** Run the CR tail probe. */
function runCrProbe(args: Args, cwd: string): ScriptResult {
  const specsRaw = args.specsDir ?? ''
  const specsAbs = resolve(cwd, specsRaw)
  const stubs: JsonRecord[] = []
  if (isDir(specsAbs)) {
    const dirs = readdirSync(specsAbs, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('cr-'))
      .map(entry => entry.name)
      .sort(compareStr)
    for (const dirName of dirs) {
      const dirAbs = join(specsAbs, dirName)
      const files = readdirSync(dirAbs, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^cr-.*-impact\.md$/.test(entry.name))
        .map(entry => entry.name)
        .sort(compareStr)
      for (const fileName of files) {
        const abs = join(dirAbs, fileName)
        const fm = readFrontmatter(abs)
        stubs.push({
          cr_id: fm.cr_id || dirName,
          stage: fm.stage || 'sw-arch',
          path: join(specsRaw, dirName, fileName),
          status: readFrontmatterStatus(abs),
        })
      }
    }
  }
  const pending = stubs.filter(item => item.status !== 'done')
  const done = stubs.filter(item => item.status === 'done')
  const payload: JsonRecord = {
    ok: true,
    mode: 'cr-probe',
    pending,
    pending_count: pending.length,
    done_count: done.length,
    skip: pending.length === 0,
  }
  if (args.out) {
    const outPath = resolve(cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
    payload.out = args.out
  }
  return {
    exitCode: 0,
    output: args.json ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/**
 * Run the selected registry mode.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.mode === 'entry') {
    for (const [flag, value] of [
      ['if-index-glob', args.ifIndexGlob],
      ['shared-types', args.sharedTypes],
      ['sw-arch', args.swArch],
      ['mapping', args.mapping],
      ['if-contract', args.ifContract],
    ] as const) {
      if (!value) return { exitCode: 2, output: `[registry] 用法错误：--mode entry 需要 --${flag}` }
    }
    return runEntry(args, ctx.cwd)
  }
  if (args.mode === 'validate') {
    for (const [flag, value] of [
      ['registry', args.registry],
      ['mapping', args.mapping],
      ['if-contract', args.ifContract],
      ['if-index-glob', args.ifIndexGlob],
    ] as const) {
      if (!value) return { exitCode: 2, output: `[registry] 用法错误：--mode validate 需要 --${flag}` }
    }
    return runValidate(args, ctx.cwd)
  }
  if (!args.specsDir) {
    return { exitCode: 2, output: '[registry] 用法错误：--mode cr-probe 需要 --specs-dir' }
  }
  return runCrProbe(args, ctx.cwd)
}
