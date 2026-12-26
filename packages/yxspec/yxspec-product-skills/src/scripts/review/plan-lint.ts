/**
 * Coding-plan review mechanical gate (GATE-PLAN-LINT): cross-checks task
 * promises against external symbols, placeholders, registry drift, granularity,
 * COMMON references, and anchors using rules sourced from the review checklist.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/review/plan-lint
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { safeLoad } from './fm-yaml.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Local frozen exit codes used by plan_lint. */
const EXIT_CODE = {
  SUCCESS: 0,
  INVALID_ARGS: 1,
  FILE_NOT_FOUND: 2,
  PLAN_LINT_VIOLATION: 12,
} as const

const CALL_RE = /\b([A-Za-z_][A-Za-z_0-9]{2,})\s*\(/gu
const MSG_MACRO_RE = /^MSG_(?:MID|SID)_[A-Z0-9_]+$/u
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u

const REQUIRED_LINT_KEYS = [
  'placeholder_patterns',
  'delegation_keywords',
  'granularity_divisor',
  'target_files_max',
  'self_symbol_prefixes',
  'external_symbol_prefixes',
  'framework_symbol_prefixes',
] as const

/** Flattened system symbol whitelist used by R1. */
export const SYSTEM_WHITELIST = new Set<string>([
  'printf', 'sprintf', 'snprintf', 'fprintf', 'vprintf', 'vsprintf', 'vsnprintf',
  'strlen', 'strcmp', 'strncmp', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strchr', 'strstr',
  'memset', 'memcpy', 'memcmp', 'memmove',
  'malloc', 'free', 'calloc', 'realloc',
  'atoi', 'atol', 'strtol', 'strtoul', 'abs', 'labs',
  'NULL', 'TRUE', 'FALSE', 'EOF',
  'utils_mem_memset', 'utils_mem_memcpy', 'utils_mem_memcmp', 'utils_mem_memmove',
  'utils_str_strlen', 'utils_str_strcmp', 'utils_str_strncmp', 'utils_str_strcpy',
  'utils_str_strncpy', 'utils_str_strcat', 'utils_str_strchr', 'utils_str_strstr',
  'utils_md5_*', 'utils_aes_*', 'utils_sha256_*', 'utils_base64_*',
  'utils_stream_*',
  'LOG_DEBUG', 'LOG_INFO', 'LOG_WARN', 'LOG_ERROR',
  'INT8U', 'INT8S', 'INT16U', 'INT16S', 'INT32U', 'INT32S', 'INT64U', 'INT64S',
  'UINT8', 'UINT16', 'UINT32', 'UINT64',
  'BOOLEAN', 'VOID', 'CHAR', 'FP32', 'FP64', 'INTPTR', 'UINTPTR',
  'RTN_OK', 'RTN_ERR', 'RTN_FAIL',
  'MODULE_DECLARE', 'MODULE_CREATE', 'MODULE_REGISTER', 'MODULE_FUNC_REGISTER',
  'OS_ASSERT', 'RETURN_VOID',
  'extern', 'static', 'const', 'volatile', 'register', 'inline', 'sizeof',
  'return', 'if', 'for', 'while', 'switch', 'do', 'else', 'case', 'break',
  'continue', 'goto', 'default', 'defined',
  'socket', 'connect', 'close', 'select', 'recv', 'send', 'recvfrom', 'sendto',
  'bind', 'listen', 'accept', 'shutdown', 'setsockopt', 'getsockopt', 'ioctl', 'fcntl',
  'htons', 'htonl', 'ntohs', 'ntohl',
  'inet_addr', 'inet_ntoa', 'inet_pton', 'inet_aton', 'strerror',
  'FD_SET', 'FD_ZERO', 'FD_CLR', 'FD_ISSET', 'FD_INIT',
  'fopen', 'fclose', 'fread', 'fwrite', 'fseek', 'feof', 'ftell', 'fflush',
  'open', 'read', 'write', 'lseek', 'unlink', 'remove', 'stat',
  'fopen_m', 'fclose_m', 'fread_m', 'fwrite_m', 'fseek_m',
  'UNUSED', 'LOG_INFO_HEX', 'LOG_DEBUG_HEX', 'LOG_WARN_HEX', 'LOG_ERROR_HEX',
  'OS_RESET_ERRID', 'PERIOD_MILTICK', 'PERIOD_SECOND', 'PERIOD_MINUTE',
  'SECOND', 'MINUTE',
])

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python `str()` for the scalar/collection values found in plan data. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return ''
}

/** Python-style repr for JSON values. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const escaped = value
      .replaceAll('\\', '\\\\')
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\t', '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replaceAll("'", "\\'")}'`
  }
  return pyStr(value)
}

/** Escape a string for use in a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Python-style `KeyError` stringification. */
class KeyErrorCompat extends Error {
  constructor(message: string) {
    super(`'${message}'`)
    this.name = 'KeyErrorCompat'
  }
}

/** Compact JSON with Python's default separators. */
function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return 'null'
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

/** Convert an unknown value into a string list for rule configuration. */
function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => (typeof item === 'string' ? item : pyStr(item)))
}

/** Read an array-valued task text field. */
function taskTexts(task: JsonRecord): string[] {
  const texts: string[] = []
  const doneCheck = task.done_check
  if (Array.isArray(doneCheck)) {
    for (const item of doneCheck) if (typeof item === 'string') texts.push(item)
  }
  if (typeof task.description === 'string') texts.push(task.description)
  return texts
}

/** Read a task's type, defaulting to `business`. */
function taskType(task: JsonRecord): unknown {
  return Object.hasOwn(task, 'type') ? task.type : 'business'
}

/** Read a mapping key with a default only when the key is absent. */
function fieldDefault(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Recursively list `.h` files under a source root, skipping `/sdk/` trees. */
function collectHeaderFiles(rootDir: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch (_error) {
    return
  }
  const normalizedRoot = `${rootDir.replaceAll('\\', '/')}/`
  if (normalizedRoot.includes('/sdk/')) return
  for (const entry of entries) {
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) collectHeaderFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.h')) out.push(full)
  }
}

/** Recursively list files matching a suffix under a directory. */
function collectFilesBySuffix(rootDir: string, suffix: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch (_error) {
    return
  }
  for (const entry of entries) {
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) collectFilesBySuffix(full, suffix, out)
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full)
  }
}

/**
 * Load the checklist YAML mapping. Returns null when the file is absent or the
 * root is not a mapping.
 * @param yamlPath - checklist YAML path.
 * @returns parsed mapping or null.
 */
export function loadConfig(yamlPath: string): JsonRecord | null {
  if (!isFile(yamlPath)) return null
  const parsed = safeLoad(readFileSync(yamlPath, 'utf8'))
  return isRecord(parsed) ? parsed : null
}

/**
 * Resolve the `meta.lint_rules` configuration for a module.
 * @param config - parsed checklist config.
 * @param moduleName - module name used to expand prefix placeholders.
 * @returns resolved rules with expanded `self_symbol_prefixes`.
 */
export function resolveRules(config: JsonRecord, moduleName: string): JsonRecord {
  const meta = config.meta
  if (!isRecord(meta)) throw new KeyErrorCompat('meta.lint_rules 缺失')
  const rules = meta.lint_rules
  if (!isRecord(rules)) throw new KeyErrorCompat('meta.lint_rules 缺失')
  const missing = REQUIRED_LINT_KEYS.filter(key => !Object.hasOwn(rules, key))
  if (missing.length > 0) throw new KeyErrorCompat(`meta.lint_rules 缺键: ${missing.join(',')}`)
  const modUpper = moduleName.toUpperCase()
  const resolved: JsonRecord = { ...rules }
  const prefixes: string[] = []
  const rawPrefixes = rules.self_symbol_prefixes
  if (Array.isArray(rawPrefixes)) {
    for (const prefix of rawPrefixes) {
      prefixes.push(pyStr(prefix).replaceAll('{module_name}', moduleName).replaceAll('{MODULE}', modUpper))
    }
  }
  resolved.self_symbol_prefixes = prefixes
  return resolved
}

/** Options accepted by {@link ruleR1SymbolExistence}. */
export interface RuleR1Options {
  proseAnnotationPatterns?: readonly string[] | undefined
  knownModuleNames?: Iterable<unknown> | undefined
  msgMacros?: Iterable<string> | undefined
  sourceRoot?: string | null | undefined
}

/**
 * R1: cross-check call-shaped symbols in `done_check`/`description` against
 * declared symbols, upstream APIs, system whitelists, and source headers.
 * @param tasks - plan `tasks` array.
 * @param declaredSymbols - symbols from repo-interfaces.
 * @param upstreamApis - upstream API names.
 * @param baselineSymbols - symbols declared by the plan frontmatter.
 * @param selfPrefixes - prefixes belonging to the module itself.
 * @param externalPrefixes - prefixes considered external calls.
 * @param frameworkPrefixes - framework infrastructure prefixes.
 * @param options - prose annotations, known module names, message macros, source root.
 * @returns rule result with optional needs_source_verify/violations.
 */
export function ruleR1SymbolExistence(
  tasks: unknown,
  declaredSymbols: Iterable<string>,
  upstreamApis: Iterable<string>,
  baselineSymbols: Iterable<string>,
  selfPrefixes: readonly string[],
  externalPrefixes: readonly string[],
  frameworkPrefixes: readonly string[],
  options: RuleR1Options = {},
): JsonRecord {
  const declared = new Set<string>([...declaredSymbols, ...upstreamApis, ...baselineSymbols])
  const whitelist = new Set<string>(declared)
  for (const symbol of SYSTEM_WHITELIST) whitelist.add(symbol)
  for (const macro of options.msgMacros ?? []) whitelist.add(macro)
  const nameSet = new Set<unknown>(options.knownModuleNames ?? [])

  let headerCache: string | null = null
  const grepInSource = (sym: string): boolean => {
    const sourceRoot = options.sourceRoot
    if (!sourceRoot || !existsSync(sourceRoot)) return false
    if (headerCache === null) {
      const files: string[] = []
      collectHeaderFiles(sourceRoot, files)
      const texts: string[] = []
      for (const file of files) {
        try {
          texts.push(readFileSync(file, 'utf8'))
        } catch (_error) {
          // Unreadable headers are skipped, matching the original OSError pass.
        }
      }
      headerCache = texts.join('\n')
    }
    const hay = headerCache
    const escaped = escapeRegExp(sym)
    return new RegExp(`#\\s*define\\s+${escaped}\\b`, 'u').test(hay)
      || new RegExp(`\\b${escaped}\\s*\\(`, 'u').test(hay)
  }

  const compiledProse: RegExp[] = []
  for (const pattern of options.proseAnnotationPatterns ?? []) {
    try {
      compiledProse.push(new RegExp(`^(?:${pattern})`, 'u'))
    } catch (_error) {
      // Invalid configured patterns are skipped without blocking other patterns.
    }
  }

  const ok = (sym: string): boolean => {
    if (frameworkPrefixes.some(prefix => sym.startsWith(prefix))) return true
    if (whitelist.has(sym)) return true
    if (MSG_MACRO_RE.test(sym)) return true
    if (nameSet.size > 0 && nameSet.has(sym)) return true
    for (const item of declared) {
      if (item.startsWith(sym)) return true
    }
    return false
  }

  const violations: JsonRecord[] = []
  const needsVerify: JsonRecord[] = []
  const taskList = Array.isArray(tasks) ? tasks : []
  for (const rawTask of taskList) {
    if (!isRecord(rawTask)) continue
    if (taskType(rawTask) !== 'business') continue
    const tid = fieldDefault(rawTask, 'task_id', '?')
    const joined = taskTexts(rawTask).join('\n')
    const seen = new Set<string>()
    for (const match of joined.matchAll(CALL_RE)) {
      const sym = match[1] ?? ''
      if (seen.has(sym)) continue
      seen.add(sym)
      if (selfPrefixes.some(prefix => sym.startsWith(prefix))) continue
      if (!externalPrefixes.some(prefix => sym.startsWith(prefix))) continue
      if (compiledProse.length > 0) {
        const end = match.index + match[0].length
        const tail = joined.slice(end, end + 32)
        if (compiledProse.some(pattern => pattern.test(tail))) continue
      }
      if (ok(sym)) continue
      if (grepInSource(sym)) {
        needsVerify.push({
          task_id: tid,
          field: 'done_check',
          symbol: sym,
          note: '源码 grep 可实证（声明/定义存在）但不在 registry 放行集——'
            + 'registry 覆盖缺口，由审查 controller 决定实证降级或补登记',
        })
        continue
      }
      violations.push({
        task_id: tid,
        field: 'done_check',
        symbol: sym,
        hint: 'done_check/description 引用的 / 调用形符号不在 '
          + 'declared_symbols ∪ upstream_apis ∪ 系统白名单 ∪ baseline_frozen '
          + '∪ 消息总线宏族(MSG_*), '
          + '亦非框架基座前缀/已知符号族名前缀/模块名直呼，源码 grep 亦不可实证'
          + '（疑为臆造/失准上游 API）',
      })
    }
  }
  const result: JsonRecord = {}
  if (needsVerify.length > 0) result.needs_source_verify = needsVerify
  if (violations.length > 0) {
    result.status = 'violation'
    result.violations = violations
  } else {
    result.status = needsVerify.length > 0 ? 'needs_source_verify' : 'ok'
  }
  return result
}

/** Options accepted by {@link ruleR2Placeholder}. */
export interface RuleR2Options {
  exemptionPatterns?: readonly string[] | undefined
  winBefore?: number
  winAfter?: number
}

/**
 * R2: detect placeholder credential/value patterns in task text.
 * @param tasks - plan `tasks` array.
 * @param patterns - placeholder regex strings.
 * @param options - exemption patterns and context window sizes.
 * @returns rule result with optional violations.
 */
export function ruleR2Placeholder(
  tasks: unknown,
  patterns: readonly string[],
  options: RuleR2Options = {},
): JsonRecord {
  const compiled: Array<[string, RegExp]> = []
  for (const pattern of patterns) {
    try {
      compiled.push([pyStr(pattern), new RegExp(pyStr(pattern), 'u')])
    } catch (_error) {
      // Invalid regex patterns are skipped.
    }
  }
  const compiledExemption: RegExp[] = []
  for (const pattern of options.exemptionPatterns ?? []) {
    try {
      compiledExemption.push(new RegExp(pyStr(pattern), 'u'))
    } catch (_error) {
      // Invalid regex patterns are skipped.
    }
  }
  const winBefore = options.winBefore ?? 30
  const winAfter = options.winAfter ?? 50
  const violations: JsonRecord[] = []
  const taskList = Array.isArray(tasks) ? tasks : []
  for (const rawTask of taskList) {
    if (!isRecord(rawTask)) continue
    if (taskType(rawTask) !== 'business') continue
    const tid = fieldDefault(rawTask, 'task_id', '?')
    const joined = taskTexts(rawTask).join('\n')
    for (const [pattern, regex] of compiled) {
      const match = regex.exec(joined)
      if (match === null) continue
      if (compiledExemption.length > 0) {
        const ctx = joined.slice(Math.max(0, match.index - winBefore), match.index + match[0].length + winAfter)
        if (compiledExemption.some(exempt => exempt.test(ctx))) continue
      }
      const snippet = joined.slice(
        Math.max(0, match.index - 10),
        match.index + match[0].length + 10,
      )
      violations.push({
        task_id: tid,
        field: 'done_check',
        pattern,
        match: match[0],
        snippet,
        hint: 'done_check/description 含占位值，不得作为完成断言（应落 tbd_flags '
          + '或真实派生方案）',
      })
      break
    }
  }
  if (violations.length > 0) return { status: 'violation', violations }
  return { status: 'ok' }
}

/**
 * R3: compare plan `cross_module_api_contract` entries against the registry.
 * @param planContract - plan cross-module API contract entries.
 * @param registryInterfaceContract - registry `interface_contract` mapping.
 * @param registryHasSemantic - whether registry validation.semantic is present.
 * @returns rule result (skipped / ok / violation).
 */
export function ruleR3ContractDrift(
  planContract: unknown,
  registryInterfaceContract: unknown,
  registryHasSemantic: boolean,
): JsonRecord {
  if (!registryHasSemantic) {
    return {
      status: 'skipped',
      reason: 'registry_semantic_missing',
      hint: 'Registry validation.semantic 缺失（旧版 pre-实测回填），'
        + '重跑 swe-arch-if 生成含 semantic 计数的实测回填版 Registry；'
        + '此后本规则方可比对 plan↔Registry 漂移',
    }
  }
  if (!pyTruthy(planContract)) {
    return { status: 'skipped', reason: 'plan_no_cross_module_api_contract' }
  }

  const index = new Map<unknown, Map<unknown, JsonRecord>>()
  const ric = isRecord(registryInterfaceContract) ? registryInterfaceContract : {}
  for (const [modId, entries] of Object.entries(ric)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (isRecord(entry) && pyTruthy(entry.function)) {
        let byFunction = index.get(modId)
        if (byFunction === undefined) {
          byFunction = new Map<unknown, JsonRecord>()
          index.set(modId, byFunction)
        }
        byFunction.set(entry.function, entry)
      }
    }
  }

  const violations: JsonRecord[] = []
  const skippedEmptyFunction: JsonRecord[] = []
  const contractList = Array.isArray(planContract) ? planContract : []
  for (const rawPc of contractList) {
    if (!isRecord(rawPc)) continue
    const pc = rawPc
    const fnRaw = fieldDefault(pc, 'function', '')
    const fn = fnRaw
    if (!pyTruthy(fn) || pyStr(fn).trim() === '') {
      skippedEmptyFunction.push({
        provider_module: fieldDefault(pc, 'provider_module', null),
        interface_action: fieldDefault(pc, 'interface_action', null),
      })
      continue
    }
    const provider = fieldDefault(pc, 'provider_module', null)
    const entry = index.get(provider)?.get(fn)
    if (entry === undefined) {
      violations.push({
        function: fn,
        provider_module: provider,
        field: 'reference',
        reason: 'not_in_registry',
        hint: 'plan cross_module_api_contract 引用的 (provider,function) 在 '
          + 'Registry interface_contract 中不存在（plan 抄抄了陈旧/虚构契约）',
      })
      continue
    }
    if (pyStr(fieldDefault(pc, 'header_path', '')) !== pyStr(fieldDefault(entry, 'header_path', ''))) {
      violations.push({
        function: fn,
        provider_module: provider,
        field: 'header_path',
        reason: 'drift',
        plan_value: fieldDefault(pc, 'header_path', null),
        registry_value: fieldDefault(entry, 'header_path', null),
        hint: 'plan header_path 与 Registry 实测回填值不一致（plan 陈旧，需重跑 plan）',
      })
    }
    if (pyStr(fieldDefault(pc, 'signature', '')) !== pyStr(fieldDefault(entry, 'signature', ''))) {
      violations.push({
        function: fn,
        provider_module: provider,
        field: 'signature',
        reason: 'drift',
        plan_value: fieldDefault(pc, 'signature', null),
        registry_value: fieldDefault(entry, 'signature', null),
        hint: 'plan signature 与 Registry 不一致',
      })
    }
  }
  if (violations.length > 0) {
    return {
      status: 'violation',
      violations,
      skipped_empty_function: skippedEmptyFunction,
    }
  }
  if (skippedEmptyFunction.length > 0) {
    return {
      status: 'ok',
      skipped_empty_function: skippedEmptyFunction,
      note: '空函数 retain 条目为 Registry 覆盖缺口（plan 已记 unresolved[]），非漂移',
    }
  }
  return { status: 'ok' }
}

/**
 * R4: build the delegation decision comparison table for human review.
 * @param moduleId - plan module id.
 * @param dependencyContract - registry dependency contract edges.
 * @param declaredSymbolsWithModule - repo-interface symbols with `upstream_module`.
 * @param keywords - delegation keywords.
 * @param tasks - plan `tasks` array.
 * @param selfPrefixes - module self prefixes.
 * @param frameworkPrefixes - framework prefixes.
 * @returns rule result with delegation edges and referenced upstream symbols.
 */
export function ruleR4DelegationReview(
  moduleId: string,
  dependencyContract: unknown,
  declaredSymbolsWithModule: unknown,
  keywords: readonly string[],
  tasks: unknown,
  selfPrefixes: readonly string[],
  frameworkPrefixes: readonly string[],
): JsonRecord {
  const sym2mod = new Map<unknown, unknown>()
  if (Array.isArray(declaredSymbolsWithModule)) {
    for (const symbol of declaredSymbolsWithModule) {
      if (isRecord(symbol) && pyTruthy(symbol.name) && pyTruthy(symbol.upstream_module)) {
        sym2mod.set(symbol.name, symbol.upstream_module)
      }
    }
  }

  const edges: JsonRecord[] = []
  const contract = Array.isArray(dependencyContract) ? dependencyContract : []
  for (const edge of contract) {
    if (!isRecord(edge)) continue
    if (pyStr(fieldDefault(edge, 'caller', null)) !== pyStr(moduleId)) continue
    const desc = pyStr(fieldDefault(edge, 'description', null) ?? '')
    if (keywords.some(keyword => keyword !== '' && desc.includes(keyword))) {
      edges.push({
        callee: fieldDefault(edge, 'callee', null),
        type: fieldDefault(edge, 'type', null),
        description: desc,
      })
    }
  }
  if (edges.length === 0) {
    return { status: 'ok', delegation_edges: [], referenced_upstream_modules: {} }
  }

  const bareRe = /\b([A-Za-z][A-Za-z0-9_]+)\b/gu
  const referenced: JsonRecord = {}
  const seen = new Set<string>()
  const taskList = Array.isArray(tasks) ? tasks : []
  for (const rawTask of taskList) {
    if (!isRecord(rawTask) || taskType(rawTask) !== 'business') continue
    const joined = taskTexts(rawTask).join('\n')
    for (const match of joined.matchAll(bareRe)) {
      const sym = match[1] ?? ''
      if (seen.has(sym)) continue
      seen.add(sym)
      if (selfPrefixes.some(prefix => sym.startsWith(prefix))) continue
      if (frameworkPrefixes.some(prefix => sym.startsWith(prefix))) continue
      const mod = sym2mod.get(sym)
      if (pyTruthy(mod)) {
        const key = pyStr(mod)
        const bucket = Array.isArray(referenced[key]) ? (referenced[key] as unknown[]) : []
        bucket.push(sym)
        referenced[key] = bucket
      }
    }
  }

  return {
    status: 'needs_human_review',
    delegation_edges: edges,
    referenced_upstream_modules: referenced,
    note: '请人工判定 done_check 引用的上游符号路线是否与委托/复用决策矛盾'
      + '（决策边要求 X，done_check 却承诺调用被替代层 Y → 偏离；'
      + '上游符号用于决策未覆盖的职责（如组包收发）→ pass）',
  }
}

/**
 * R5: verify business-task count floor and per-task target-file limits.
 * @param tasks - plan `tasks` array.
 * @param swrs - plan `swrs` array.
 * @param divisor - granularity divisor.
 * @param maxFiles - maximum target files per business task.
 * @returns rule result with optional violations.
 */
export function ruleR5Granularity(
  tasks: unknown,
  swrs: unknown,
  divisor: number,
  maxFiles: number,
): JsonRecord {
  const swrList = Array.isArray(swrs) ? swrs : []
  const primary = swrList.filter(rawSwr => (
    isRecord(rawSwr) && fieldDefault(rawSwr, 'role', null) !== 'co-impl' && pyTruthy(rawSwr.id)
  )).length
  const taskList = Array.isArray(tasks) ? tasks : []
  const biz = taskList.filter(rawTask => (
    isRecord(rawTask) && taskType(rawTask) === 'business'
  )) as JsonRecord[]
  const violations: JsonRecord[] = []

  if (primary > 0 && divisor > 0) {
    const floor = Math.ceil(primary / divisor)
    if (biz.length < floor) {
      violations.push({
        reason: 'business_tasks_below_floor',
        primary_swr_count: primary,
        floor,
        business_task_count: biz.length,
        divisor,
        hint: `business task 数 ${biz.length} < 下限 ceil(${primary}/${divisor})=${floor}`
          + '，SWR 疑被过度合并',
      })
    }
  }

  for (const task of biz) {
    const tfRaw = task.target_files
    const tf = pyTruthy(tfRaw) ? tfRaw : []
    if (Array.isArray(tf) && tf.length > maxFiles) {
      const tid = fieldDefault(task, 'task_id', '?')
      violations.push({
        reason: 'target_files_exceeds_max',
        task_id: tid,
        target_files_count: tf.length,
        max_files: maxFiles,
        hint: `${pyStr(tid)} 的 target_files 数 ${tf.length} > 上限 ${maxFiles}`
          + '，单 task 覆盖过多文件',
      })
    }
  }
  if (violations.length > 0) return { status: 'violation', violations }
  return { status: 'ok' }
}

/** Type guard for unknown arrays without widening to any[]. */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

/** Convert a Python `list(value)`-like input to an array. */
function toListLike(value: unknown): unknown[] {
  if (!pyTruthy(value)) return []
  if (isUnknownArray(value)) return value.slice()
  if (typeof value === 'string') return Array.from(value)
  if (isRecord(value)) return Object.keys(value)
  return []
}

/** Whether two sets contain the same string values. */
function sameSet(a: ReadonlySet<unknown>, b: ReadonlySet<unknown>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

/**
 * R6: compare COMMON dependencies with the COMMON plan tasks and assembly refs.
 * @param commonDeps - plan `common_deps` list.
 * @param assemblyRefs - assembly `common_task_ref` list, or null/undefined when absent.
 * @param commonTaskIds - task ids from coding-plan-common.md.
 * @returns rule result (skipped / ok / violation).
 */
export function ruleR6CommonRefs(
  commonDeps: unknown,
  assemblyRefs: unknown,
  commonTaskIds: unknown,
): JsonRecord {
  const deps = toListLike(commonDeps)
  if (deps.length === 0) return { status: 'skipped', reason: 'common_deps_empty' }
  const ids = new Set(toListLike(commonTaskIds))
  const violations: JsonRecord[] = []
  if (ids.size === 0) {
    violations.push({
      reason: 'common_plan_missing',
      common_deps: deps,
      hint: 'common_deps 非空但 COMMON plan（coding-plan-common.md）'
        + '不存在或无 tasks',
    })
  } else {
    for (const dep of deps) {
      if (!ids.has(dep)) {
        violations.push({
          reason: 'dangling_ref',
          task_id: dep,
          hint: `common_deps 引用 ${pyStr(dep)}，COMMON plan tasks 中不存在`,
        })
      }
    }
  }
  if (assemblyRefs !== null && assemblyRefs !== undefined) {
    const aref = new Set(toListLike(assemblyRefs))
    if (!sameSet(aref, new Set(deps))) {
      violations.push({
        reason: 'assembly_mismatch',
        common_deps: [...new Set(deps)].map(pyStr).sort(),
        assembly_common_task_ref: [...aref].map(pyStr).sort(),
        hint: 'assembly.common_task_ref 与 common_deps 集合不一致',
      })
    }
  }
  if (violations.length > 0) return { status: 'violation', violations }
  return { status: 'ok' }
}

/**
 * R7: verify the module id appears in SW-ARCH and primary SWR ids appear in SW-SRS.
 * @param archLines - SW-ARCH lines (empty when unreadable).
 * @param archAnchorLine - declared arch anchor line (context only).
 * @param moduleId - module id.
 * @param swrs - plan `swrs` array.
 * @param srsLines - SW-SRS lines (empty when unreadable).
 * @returns rule result (skipped / ok / violation).
 */
export function ruleR7Anchors(
  archLines: readonly unknown[],
  archAnchorLine: unknown,
  moduleId: string,
  swrs: unknown,
  srsLines: readonly unknown[],
): JsonRecord {
  const violations: JsonRecord[] = []
  if (archLines.length > 0) {
    const found = archLines.some(line => typeof line === 'string' && line.includes(moduleId))
    if (!found) {
      violations.push({
        field: 'arch_anchor',
        reason: 'module_id_not_in_arch',
        module_id: moduleId,
        declared_anchor_line: archAnchorLine,
      })
    }
  }
  if (srsLines.length > 0) {
    const swrList = Array.isArray(swrs) ? swrs : []
    for (const swr of swrList) {
      if (!isRecord(swr) || fieldDefault(swr, 'role', null) === 'co-impl') continue
      const sid = swr.id
      if (!pyTruthy(sid)) continue
      const found = srsLines.some(line => typeof line === 'string' && line.includes(pyStr(sid)))
      if (!found) {
        violations.push({
          field: 'srs_anchor',
          reason: 'swr_id_not_in_srs',
          swr_id: sid,
          srs_anchor: fieldDefault(swr, 'srs_anchor', null),
        })
      }
    }
  }
  if (archLines.length === 0 && srsLines.length === 0) {
    return { status: 'skipped', reason: 'arch_and_srs_lines_empty' }
  }
  if (violations.length > 0) return { status: 'violation', violations }
  return { status: 'ok' }
}

/** Extract the plan frontmatter mapping from markdown text. */
function extractFrontmatterYaml(text: string): JsonRecord | null {
  const dashed = /^---\s*\n([\s\S]*?)\n---\s*$/mu.exec(text)
  const fenced = /```yaml\s*\n([\s\S]*?)\n```/u.exec(text)
  const match = dashed ?? fenced
  if (match === null) return null
  try {
    const parsed = safeLoad(match[1] ?? '')
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    return null
  }
}

/** Collect baseline_frozen symbols from plan frontmatter. */
function collectBaselineSymbols(planData: unknown): Set<string> {
  const names = new Set<string>()
  if (!isRecord(planData)) return names
  const bf = planData.baseline_frozen
  if (!isRecord(bf)) return names
  const addName = (value: unknown): void => {
    if (pyTruthy(value)) names.add(pyStr(value))
  }
  const addStrings = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string') names.add(item)
    }
  }
  for (const entry of Array.isArray(bf.public_apis) ? bf.public_apis : []) {
    if (isRecord(entry)) addName(entry.name)
  }
  for (const entry of Array.isArray(bf.public_structs) ? bf.public_structs : []) {
    if (!isRecord(entry)) continue
    addName(entry.name)
    addStrings(entry.fields)
  }
  for (const entry of Array.isArray(bf.public_enums) ? bf.public_enums : []) {
    if (!isRecord(entry)) continue
    addName(entry.name)
    addStrings(entry.values)
  }
  for (const entry of Array.isArray(bf.module_decl) ? bf.module_decl : []) {
    if (!isRecord(entry)) continue
    for (const key of ['create_module_id_macro', 'init_fn', 'start_fn', 'uninit_fn']) {
      const value = entry[key]
      if (typeof value === 'string') names.add(value)
    }
  }
  return names
}

/** Collect all symbols declared or referenced by plan frontmatter. */
function collectPlanDeclaredSymbols(planData: unknown): Set<string> {
  const names = collectBaselineSymbols(planData)
  if (!isRecord(planData)) return names
  const records = (key: string): JsonRecord[] => {
    const value = planData[key]
    return Array.isArray(value) ? value.filter(isRecord) : []
  }
  for (const entry of records('id_contract')) {
    const macro = entry.module_id_macro
    if (typeof macro === 'string' && IDENT_RE.test(macro)) names.add(macro)
  }
  for (const entry of records('shared_type_contract')) {
    const raw = entry.name
    if (typeof raw !== 'string') continue
    for (const part of raw.split(/\s*\/\s*/u)) {
      const token = part.trim()
      if (token !== '' && IDENT_RE.test(token)) names.add(token)
    }
  }
  for (const entry of records('pp_additions')) {
    const value = entry.enum_name
    if (typeof value === 'string' && IDENT_RE.test(value)) names.add(value)
  }
  for (const key of ['cross_module_api_contract', 'upstream_apis']) {
    for (const entry of records(key)) {
      const fn = entry.function
      if (typeof fn !== 'string') continue
      const trimmed = fn.trim()
      if (trimmed !== '' && IDENT_RE.test(trimmed)) names.add(trimmed)
    }
  }
  return names
}

/** Resolve the newest registry JSON sibling of the arch file. */
function registryPathFor(archFile: string, cwd: string): { path: string | null; warnings: string[] } {
  const warnings: string[] = []
  const archAbs = isAbsolute(archFile) ? archFile : resolve(cwd, archFile)
  const dir = dirname(archAbs)
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
      .filter(name => name.startsWith('sw-contract-registry-') && name.endsWith('.json'))
      .sort()
  } catch (_error) {
    entries = []
  }
  if (entries.length === 0) return { path: null, warnings }
  const candidates = entries.map(name => join(dir, name))
  if (candidates.length > 1) {
    let latest = candidates[0] ?? ''
    let latestMtime = -Infinity
    for (const candidate of candidates) {
      let mtime = -Infinity
      try {
        mtime = statSync(candidate).mtimeMs
      } catch (_error) {
        // Missing candidate keeps -Infinity; Python stat would raise.
      }
      if (mtime > latestMtime) {
        latestMtime = mtime
        latest = candidate
      }
    }
    const latestName = basename(latest)
    const others = candidates
      .filter(candidate => candidate !== latest)
      .map(candidate => basename(candidate))
    warnings.push(
      `Registry 多命中(${candidates.length}个)，取 mtime 最新 ${latestName}；`
      + `其余: [${others.map(name => `'${name.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`).join(', ')}]`,
    )
    return { path: latest, warnings }
  }
  return { path: candidates[0] ?? null, warnings }
}

/** Return the git blob SHA of a file, or an empty string when unavailable. */
function gitBlobSha(path: string, cwd: string): string {
  try {
    const result = spawnSync('git', ['hash-object', path], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    })
    if (result.status === 0 && typeof result.stdout === 'string') return result.stdout.trim()
  } catch (_error) {
    // Missing git or non-repository workspaces produce an empty baseline anchor.
    void _error
  }
  return ''
}

/** Read file lines using Python splitlines-like behavior for presence checks. */
function readLines(path: string): string[] {
  const text = readFileSync(path, 'utf8')
  if (text === '') return []
  const lines = text.split(/\r\n|\n|\r/u)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Assemble inputs and run all seven rules.
 * @param planFile - plan markdown path (relative to cwd or absolute).
 * @param configPath - checklist YAML path (relative to cwd or absolute).
 * @param indexFile - reserved INDEX path (currently unused).
 * @param cwd - workspace root.
 * @returns result object and numeric exit code.
 */
export async function runPlanLint(
  planFile: string,
  configPath: string,
  indexFile: string | null,
  cwd: string,
): Promise<{ result: JsonRecord; exitCode: number }> {
  void indexFile
  await Promise.resolve()
  try {
    const planPath = isAbsolute(planFile) ? planFile : resolve(cwd, planFile)
    if (!isFile(planPath)) {
      return {
        result: { error: 'plan_file 不存在', plan_file: planFile },
        exitCode: EXIT_CODE.FILE_NOT_FOUND,
      }
    }
    const configAbs = isAbsolute(configPath) ? configPath : resolve(cwd, configPath)
    const config = loadConfig(configAbs)
    if (config === null) {
      return {
        result: { error: 'config 不存在或非法', config: configPath },
        exitCode: EXIT_CODE.FILE_NOT_FOUND,
      }
    }

    const planText = readFileSync(planPath, 'utf8')
    const fm = extractFrontmatterYaml(planText)
    if (fm === null) {
      return {
        result: { error: 'plan frontmatter 解析失败', plan_file: planFile },
        exitCode: EXIT_CODE.INVALID_ARGS,
      }
    }

    const moduleId = pyTruthy(fm.module_id) ? pyStr(fm.module_id) : ''
    const moduleName = pyTruthy(fm.module_name) ? pyStr(fm.module_name) : ''
    let rulesCfg: JsonRecord
    try {
      rulesCfg = resolveRules(config, moduleName)
    } catch (error) {
      return {
        result: { error: `规则参数非法: ${errorMessage(error)}`, config: configPath },
        exitCode: EXIT_CODE.INVALID_ARGS,
      }
    }

    const tasks = pyTruthy(fm.tasks) ? fm.tasks : []
    const swrs = pyTruthy(fm.swrs) ? fm.swrs : []

    const declaredSymbols = new Set<string>()
    const declaredWithModule: JsonRecord[] = []
    const knownModuleNames = new Set<unknown>()
    const riPathRaw = fm.repo_interfaces_file
    if (pyTruthy(riPathRaw)) {
      const riPath = resolve(cwd, pyStr(riPathRaw))
      if (isFile(riPath)) {
        const riRaw: unknown = JSON.parse(readFileSync(riPath, 'utf8'))
        const ri = isRecord(riRaw) ? riRaw : {}
        const symbols = Array.isArray(ri.declared_symbols) ? ri.declared_symbols : []
        for (const symbol of symbols) {
          if (isRecord(symbol) && pyTruthy(symbol.name)) {
            declaredSymbols.add(pyStr(symbol.name))
            declaredWithModule.push(symbol)
          }
        }
        const headers = Array.isArray(ri.resolved_headers) ? ri.resolved_headers : []
        for (const header of headers) {
          if (typeof header === 'string') {
            const stem = basename(header, extname(header))
            if (stem !== '') knownModuleNames.add(stem)
          }
        }
      }
    }

    const planDeclaredSymbols = collectPlanDeclaredSymbols(fm)

    let registry: JsonRecord = {}
    let registryWarnings: string[] = []
    const archFile = pyTruthy(fm.arch_file) ? pyStr(fm.arch_file) : ''
    const reg = registryPathFor(archFile, cwd)
    const regPath = reg.path
    registryWarnings = reg.warnings
    if (regPath !== null) {
      const registryRaw: unknown = JSON.parse(readFileSync(regPath, 'utf8'))
      registry = isRecord(registryRaw) ? registryRaw : {}
    }

    const interfaceContractRaw = registry.interface_contract
    const interfaceContract = isRecord(interfaceContractRaw) ? interfaceContractRaw : {}
    for (const entries of Object.values(interfaceContract)) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (isRecord(entry) && typeof entry.function === 'string') {
          const fn = entry.function.trim()
          if (fn !== '') planDeclaredSymbols.add(fn)
        }
      }
    }

    const validationRaw = registry.validation
    const validation = isRecord(validationRaw) ? validationRaw : {}
    const semantic = validation.semantic
    const registryHasSemantic = (isRecord(semantic) || typeof semantic === 'string') && pyTruthy(semantic)

    const mcRaw = registry.module_catalog
    let mcItems: unknown[] = []
    if (isRecord(mcRaw)) mcItems = Object.values(mcRaw)
    else if (Array.isArray(mcRaw)) mcItems = mcRaw
    for (const item of mcItems) {
      if (isRecord(item) && pyTruthy(item.module_name)) {
        knownModuleNames.add(item.module_name)
      }
    }

    const commonTaskIds = new Set<string>()
    const commonPath = join(dirname(planPath), 'coding-plan-common.md')
    if (isFile(commonPath)) {
      const cfm = extractFrontmatterYaml(readFileSync(commonPath, 'utf8'))
      const cfmTasks = cfm !== null && Array.isArray(cfm.tasks) ? cfm.tasks : []
      for (const task of cfmTasks) {
        if (isRecord(task) && pyTruthy(task.task_id)) commonTaskIds.add(pyStr(task.task_id))
      }
    }

    const srsLines: string[] = []
    const srsFileRaw = fm.srs_file
    if (pyTruthy(srsFileRaw)) {
      const srsPath = resolve(cwd, pyStr(srsFileRaw))
      if (isFile(srsPath)) srsLines.push(...readLines(srsPath))
    }

    const archLines: string[] = []
    if (archFile !== '') {
      const archAbs = isAbsolute(archFile) ? archFile : resolve(cwd, archFile)
      if (isFile(archAbs)) archLines.push(...readLines(archAbs))
    }

    const msgMacros = new Set<string>()
    const srcRootRaw = pyTruthy(fm.project_path) ? pyStr(fm.project_path) : 'project/source/app_src'
    const srcRootAbs = isAbsolute(srcRootRaw) ? srcRootRaw : resolve(cwd, srcRootRaw)
    const srcRootExists = existsSync(srcRootAbs)
    if (srcRootExists) {
      let msgFiles: string[] = []
      collectFilesBySuffix(srcRootAbs, '_msg_def.h', msgFiles)
      const coreIf = join(srcRootAbs, 'common', 'core', 'msg_bus_if.h')
      if (isFile(coreIf)) msgFiles = [...msgFiles, coreIf]
      for (const file of msgFiles) {
        try {
          const text = readFileSync(file, 'utf8')
          for (const match of text.matchAll(/#\s*define\s+(MSG_[A-Z0-9_]+)/gu)) {
            msgMacros.add(match[1] ?? '')
          }
        } catch (_error) {
          // Unreadable message definition files are skipped.
          void _error
        }
      }
    }

    const selfPrefixes = toStringList(rulesCfg.self_symbol_prefixes)
    const externalPrefixes = toStringList(rulesCfg.external_symbol_prefixes)
    const frameworkPrefixes = toStringList(rulesCfg.framework_symbol_prefixes)
    const proseAnnotationPatternsRaw = rulesCfg.prose_annotation_patterns
    const proseAnnotationPatterns = proseAnnotationPatternsRaw === undefined || proseAnnotationPatternsRaw === null
      ? undefined
      : toStringList(proseAnnotationPatternsRaw)

    const r1 = ruleR1SymbolExistence(
      tasks,
      declaredSymbols,
      [],
      planDeclaredSymbols,
      selfPrefixes,
      externalPrefixes,
      frameworkPrefixes,
      {
        proseAnnotationPatterns,
        knownModuleNames,
        msgMacros,
        sourceRoot: srcRootExists ? srcRootAbs : null,
      },
    )
    const r2 = ruleR2Placeholder(tasks, toStringList(rulesCfg.placeholder_patterns), {
      exemptionPatterns: toStringList(rulesCfg.placeholder_exemption_context_patterns),
      winBefore: typeof rulesCfg.placeholder_exemption_window_before === 'number'
        ? rulesCfg.placeholder_exemption_window_before
        : 30,
      winAfter: typeof rulesCfg.placeholder_exemption_window_after === 'number'
        ? rulesCfg.placeholder_exemption_window_after
        : 50,
    })
    const r3 = ruleR3ContractDrift(
      fieldDefault(fm, 'cross_module_api_contract', null),
      interfaceContract,
      registryHasSemantic,
    )
    const dependencyContractRaw = registry.dependency_contract
    const r4 = ruleR4DelegationReview(
      moduleId,
      pyTruthy(dependencyContractRaw) ? dependencyContractRaw : [],
      declaredWithModule,
      toStringList(rulesCfg.delegation_keywords),
      tasks,
      selfPrefixes,
      frameworkPrefixes,
    )
    const r5 = ruleR5Granularity(
      tasks,
      swrs,
      Number(rulesCfg.granularity_divisor),
      Number(rulesCfg.target_files_max),
    )
    const assemblyRaw = fm.assembly
    const assemblyRefs = isRecord(assemblyRaw) && Object.hasOwn(assemblyRaw, 'common_task_ref')
      ? assemblyRaw.common_task_ref
      : null
    const r6 = ruleR6CommonRefs(
      fieldDefault(fm, 'common_deps', null),
      assemblyRefs,
      commonTaskIds,
    )
    const r7 = ruleR7Anchors(
      archLines,
      fieldDefault(fm, 'arch_anchor_line', null),
      moduleId,
      swrs,
      srsLines,
    )

    const rulesOut: JsonRecord = {
      R1_symbol_existence: r1,
      R2_placeholder: r2,
      R3_contract_drift: r3,
      R4_delegation_review: r4,
      R5_granularity: r5,
      R6_common_refs: r6,
      R7_anchors: r7,
    }
    const violationCount = Object.entries(rulesOut).filter(([key, value]) => (
      key !== 'R4_delegation_review' && isRecord(value) && value.status === 'violation'
    )).length
    const needsReview = isRecord(r4) && r4.status === 'needs_human_review' ? 1 : 0
    const skipped = Object.values(rulesOut).filter(value => (
      isRecord(value) && value.status === 'skipped'
    )).length

    const result: JsonRecord = {
      module_id: moduleId,
      module_name: moduleName,
      plan_file: planFile,
      baseline: {
        plan_sha: gitBlobSha(planPath, cwd),
        registry_sha: regPath !== null ? gitBlobSha(regPath, cwd) : '',
      },
      warnings: registryWarnings,
      rules: rulesOut,
      summary: {
        violations: violationCount,
        needs_human_review: needsReview,
        skipped,
      },
    }
    return {
      result,
      exitCode: violationCount > 0 ? EXIT_CODE.PLAN_LINT_VIOLATION : EXIT_CODE.SUCCESS,
    }
  } catch (error) {
    return {
      result: { error: errorMessage(error) },
      exitCode: EXIT_CODE.INVALID_ARGS,
    }
  }
}

/** Model-facing description of the plan lint gate. */
export const description = '编码计划审查机械门禁 GATE-PLAN-LINT'

/** Operation parameters mirroring the original `plan_lint.py` CLI flags. */
export const parameters = {
  planFile: {
    type: 'string',
    required: true,
    description: '编码计划 markdown 文件路径。',
  },
  config: {
    type: 'string',
    required: true,
    description: 'review-swe_coding_plan.yaml（meta.lint_rules 规则参数源）。',
  },
  indexFile: {
    type: 'string',
    description: 'coding-plan-index.md（预留，当前未用）。',
  },
  pretty: {
    type: 'boolean',
    description: '缩进输出 JSON。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the plan lint gate through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const { result, exitCode } = await runPlanLint(
    args.planFile,
    args.config,
    args.indexFile ?? null,
    ctx.cwd,
  )
  const output = args.pretty === true
    ? JSON.stringify(result, null, 2)
    : pyJsonCompact(result)
  return { exitCode, output, data: result }
}
