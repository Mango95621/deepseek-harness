/**
 * CLQ rule engine: resolve severity, audience, and category from configurable partition,
 * audience, category, and blocking-keyword rules.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/priority-rules
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  displayPath,
  errorMessage,
  isRecord,
  pathSuffix,
  pyStr,
  pyTruthy,
  resolvePath,
} from './yxspec-common.ts'
import { isYamlRecord, parseYamlDocument } from './yaml-lite.ts'
import { FALLBACK_TABLE } from './fallback-table.ts'

/** Section key holding CLQ priority rules. */
export const RULES_KEY = 'clq_priority_rules'

/** Default product configuration path relative to the workspace root. */
export const DEFAULT_PRODUCT_CONFIG = 'project/config/yxspec.json'

/** Fallback asset file name. */
export const FALLBACK_FILENAME = 'partition-fallback.json'

const TABLE_KEYS = [
  'customer_partitions',
  'interface_partitions',
  'safety_partitions',
  'requirement_partitions',
  'audience_rules',
  'audience_map',
  'category_rules',
  'category_map',
  'blocking_keywords',
] as const

/** Framework built-in semantic defaults used when every configured rule source is unavailable. */
export const FRAMEWORK_DEFAULTS_TABLE: Record<string, unknown> = {
  customer_partitions: [
    '客户输入', '产品需求', '需求规格', '产品规格', '开发协议', '法规', '标准',
  ],
  audience_map: [
    {
      match: ['协议', '通讯', '通信', '报文', '接口', 'CAN', 'RS485'],
      audience: '客户/系统工程师',
    },
    { match: ['硬件', '资源', '引脚', 'GPIO', '电路'], audience: '硬件工程师' },
    {
      match: ['需求', '规格', '方案', '功能', '清单', '配置', 'SOR'],
      audience: '客户/PM',
    },
    { match: ['企标', '企业标准'], audience: '客户/标准化' },
    { match: ['法规', '标准', '国标', 'GB', '认证'], audience: '合规/PM' },
    { match: ['结构', '包装'], audience: '客户/结构' },
  ],
  category_rules: [
    {
      category: 'interface',
      src: ['协议', '通讯', '通信', '报文', '接口', 'CAN', 'RS485', 'sw-if', 'm2m', 'mqtt', 'topic', 'uart'],
      desc: ['协议', '通讯', '通信', '报文', '接口', 'can', 'rs485', 'sw-if', 'm2m', 'mqtt', 'topic', 'uart'],
    },
    {
      category: 'safety',
      src: ['法规', '安全', 'asil', 'gb', '防火', '电气'],
      desc: ['法规', '安全', 'asil', 'gb', '防火', '电气'],
    },
    {
      category: 'architecture',
      src: ['sw-arch', 'arch', '架构'],
      desc: ['sw-arch', 'arch', '架构'],
    },
    {
      category: 'requirement',
      src: ['需求', '规格', '产品'],
      desc: ['需求', '规格', '产品'],
    },
  ],
  blocking_keywords: [
    '合规', '法规', 'GB ', 'GB_', 'GB17', 'GB/',
    'ASIL', '安全', 'safety', 'Safety',
    '加密', '鉴权', 'CRC', '校验',
    '冲突', '错位', '矛盾', '互相矛盾',
    '致命', 'fatal', 'boot_loop',
    '拼写',
  ],
}

/** Resolved runtime rule table. */
export interface RuleTable {
  /** Customer partition names. */
  customer_partitions: string[]
  /** Ordered audience match/value pairs. */
  audience_rules: Array<[string, string]>
  /** Ordered category rule records. */
  category_rules: Array<Record<string, unknown>>
  /** Fallback category match/value pairs. */
  category_map: Array<[string, string]>
  /** Interface partition names. */
  interface_partitions: string[]
  /** Safety partition names. */
  safety_partitions: string[]
  /** Requirement partition names. */
  requirement_partitions: string[]
  /** Blocking keyword list. */
  blocking_keywords: string[]
}

/** Severity bucket counts. */
export interface SeveritySummary {
  /** Number of blocking items. */
  blocking: number
  /** Number of important items. */
  important: number
  /** Number of minor items. */
  minor: number
}

const WARNED = new Set<string>()

/** Print one de-duplicated warning line to stderr. */
function warn(message: string): void {
  if (WARNED.has(message)) return
  WARNED.add(message)
  process.stderr.write(`[priority_rules] ${message}\n`)
}

/** Read and parse one YAML rule file, returning an empty record on failure. */
function readYamlFile(path: string, display: string): Record<string, unknown> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    // Missing or unreadable files behave like an empty rule source.
    return {}
  }
  try {
    const parsed = parseYamlDocument(text)
    return isYamlRecord(parsed) ? parsed : {}
  } catch (error) {
    warn(`${display} 不可解析（${errorMessage(error)}）——退回下一级规则来源`)
    return {}
  }
}

/** Flatten nested rule sections into a single table of truthy rule keys. */
function flatten(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {}
  const table: Record<string, unknown> = {}
  for (const sectionKey of ['clarify_partitions', RULES_KEY]) {
    const section = raw[sectionKey]
    if (isRecord(section)) {
      for (const [key, value] of Object.entries(section)) table[key] = value
    }
  }
  for (const key of TABLE_KEYS) {
    const value = raw[key]
    if (Array.isArray(value) || isRecord(value)) {
      if (!Object.hasOwn(table, key)) table[key] = value
    }
  }
  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(table)) {
    if (pyTruthy(value)) filtered[key] = value
  }
  return filtered
}

/** Candidate fallback asset paths, in priority order. */
function fallbackAssetCandidates(cwd: string): string[] {
  return [
    resolve(cwd, 'project/traceability/mounts/assets/ingest-clq', FALLBACK_FILENAME),
    resolve(cwd, 'yxspec-skills/yxspec/yxspec-clarify/assets/ingest-clq', FALLBACK_FILENAME),
    resolve(cwd, 'yxspec-clarify/assets/ingest-clq', FALLBACK_FILENAME),
    resolve(cwd, 'assets/ingest-clq', FALLBACK_FILENAME),
    resolve(cwd, 'assets', FALLBACK_FILENAME),
  ]
}

/**
 * Resolve the rule table using the four-level source chain: explicit configs, product config,
 * fallback asset, then framework semantic defaults.
 * @param configPaths - explicit config paths in priority order.
 * @param cwd - workspace root for relative paths.
 * @returns the flattened rule table.
 */
export function loadRules(configPaths?: readonly string[] | null, cwd = process.cwd()): Record<string, unknown> {
  const candidates: Array<{ path: string; display: string }> = []
  for (const raw of configPaths ?? []) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    candidates.push({ path: resolvePath(cwd, trimmed), display: displayPath(trimmed) })
  }
  const productConfig = resolvePath(cwd, DEFAULT_PRODUCT_CONFIG)
  if (existsSync(productConfig)) {
    candidates.push({ path: productConfig, display: displayPath(DEFAULT_PRODUCT_CONFIG) })
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) {
      warn(`${candidate.display} 缺失——跳过该级规则来源`)
      continue
    }
    let table: Record<string, unknown>
    if (['.yaml', '.yml'].includes(pathSuffix(candidate.display).toLowerCase())) {
      table = flatten(readYamlFile(candidate.path, candidate.display))
    } else {
      try {
        const parsed: unknown = JSON.parse(readFileSync(candidate.path, 'utf8'))
        table = flatten(parsed)
      } catch (error) {
        warn(`${candidate.display} 不可解析（${errorMessage(error)}）——退回下一级规则来源`)
        continue
      }
    }
    if (Object.keys(table).length > 0) return table
    warn(`${candidate.display} 无规则键——退回下一级规则来源`)
  }

  let fallbackFound = false
  for (const fallback of fallbackAssetCandidates(cwd)) {
    if (!existsSync(fallback)) continue
    fallbackFound = true
    try {
      const parsed: unknown = JSON.parse(readFileSync(fallback, 'utf8'))
      if (isRecord(parsed)) return flatten(parsed)
    } catch (error) {
      warn(`${displayPath(fallback)} 不可解析（${errorMessage(error)}）`)
    }
    break
  }
  if (!fallbackFound) {
    const embedded = flatten(FALLBACK_TABLE)
    if (Object.keys(embedded).length > 0) return embedded
  }

  warn('显式 config / 产品配置 / fallback 资产三级来源均不可用——'
    + '退回框架内置语义默认（FRAMEWORK_DEFAULTS_TABLE 通用关键词基线）')
  return structuredClone(FRAMEWORK_DEFAULTS_TABLE)
}

/** Convert a list of raw values to string pairs. */
function pairs(value: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = []
  if (!Array.isArray(value)) return out
  for (const item of value) {
    if (isRecord(item)) {
      const a = firstTruthy(item['match'], item['pattern'], item['src'])
      const b = firstTruthy(item['audience'], item['category'], item['value'])
      if (Array.isArray(a)) {
        for (const one of a) out.push([pyStr(one), pyStr(b)])
      } else if (a !== null && a !== undefined && b !== null && b !== undefined) {
        out.push([pyStr(a), pyStr(b)])
      }
    } else if (Array.isArray(item) && item.length >= 2) {
      out.push([pyStr(item[0]), pyStr(item[1])])
    }
  }
  return out
}

/** Return the first Python-truthy value, or the last value when all are falsy. */
function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (pyTruthy(value)) return value
  }
  return values.at(-1)
}

/** Convert a raw list value to strings. */
function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => pyStr(item))
}

/** Keep only mapping entries from a raw category-rule list. */
function categoryRulesOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is Record<string, unknown> => isRecord(item))
}

/** Iterate string probes the way Python iterates a filtered iterable. */
function stringProbes(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (typeof value === 'string') return Array.from(value)
  if (isRecord(value)) return Object.keys(value)
  return []
}

/**
 * Build the runtime rule table from the configured source chain.
 * @param configPaths - explicit config paths in priority order.
 * @param cwd - workspace root for relative paths.
 * @returns the resolved rule table.
 */
export function buildRules(configPaths?: readonly string[] | null, cwd = process.cwd()): RuleTable {
  const table = loadRules(configPaths, cwd)
  const audienceRules = pairs(table['audience_rules'])
  const audienceMap = audienceRules.length > 0 ? audienceRules : pairs(table['audience_map'])
  return {
    customer_partitions: stringsOf(table['customer_partitions']),
    audience_rules: audienceMap,
    category_rules: categoryRulesOf(table['category_rules']),
    category_map: pairs(table['category_map']),
    interface_partitions: stringsOf(table['interface_partitions']),
    safety_partitions: stringsOf(table['safety_partitions']),
    requirement_partitions: stringsOf(table['requirement_partitions']),
    blocking_keywords: stringsOf(table['blocking_keywords']),
  }
}

/** Active rules used by the inference helpers. */
export let DEFAULT_RULES: RuleTable = buildRules(null, process.cwd())

/**
 * Rebuild the active rule table from explicit config paths, or from `cwd`'s default chain.
 * @param configPaths - explicit config paths; when empty and `cwd` is given, reload defaults for `cwd`.
 * @param cwd - workspace root for relative paths.
 * @returns the active rule table.
 */
export function configure(configPaths?: readonly string[] | null, cwd?: string): RuleTable {
  if (configPaths && configPaths.length > 0) {
    DEFAULT_RULES = buildRules(configPaths, cwd ?? process.cwd())
  } else if (cwd !== undefined) {
    DEFAULT_RULES = buildRules(null, cwd)
  }
  return DEFAULT_RULES
}

/** Whether any blocking keyword occurs in the text. */
function hitKeyword(text: string): boolean {
  return DEFAULT_RULES.blocking_keywords.some(keyword => text.includes(keyword))
}

/** Read a truthy field as text, or return an empty string. */
function truthyFieldText(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return pyTruthy(value) ? pyStr(value) : ''
}

/**
 * Infer CLQ severity from category, source path, description, impact, and keywords.
 * @param amb - AMB item record.
 * @returns `blocking`, `important`, or `minor`.
 */
export function inferSeverity(amb: Record<string, unknown>): string {
  const category = truthyFieldText(amb, 'category').toLowerCase()
  const sourcePath = truthyFieldText(amb, 'source_path')
  const text = `${truthyFieldText(amb, 'description')} ${truthyFieldText(amb, 'impact')}`
  const customerDoc = DEFAULT_RULES.customer_partitions.some(partition => sourcePath.includes(partition))

  if (category === 'conflict') return 'blocking'
  if (hitKeyword(text)) return 'blocking'
  if (customerDoc && category === 'incomplete') return 'blocking'
  if (customerDoc && category === 'ambiguous') return 'important'
  if (category === 'incomplete') return 'important'
  return 'minor'
}

/**
 * Infer the CLQ audience: source path rules first, then description/impact text,
 * then customer-partition fallback to `客户/PM`, then `PM`.
 * @param amb - AMB item record.
 * @returns the audience label.
 */
export function inferAudience(amb: Record<string, unknown>): string {
  const sourcePath = truthyFieldText(amb, 'source_path')
  const text = `${truthyFieldText(amb, 'description')} ${truthyFieldText(amb, 'impact')}`
  for (const [match, audience] of DEFAULT_RULES.audience_rules) {
    if (sourcePath.includes(match)) return audience
  }
  for (const [match, audience] of DEFAULT_RULES.audience_rules) {
    if (text.includes(match)) return audience
  }
  if (DEFAULT_RULES.customer_partitions.some(partition => sourcePath.includes(partition))) {
    return '客户/PM'
  }
  return 'PM'
}

/**
 * Infer the CLQ category from ordered category rules, category map, and partition heuristics.
 * @param amb - AMB item record.
 * @returns the category label.
 */
export function inferCategory(amb: Record<string, unknown>): string {
  const sourcePath = truthyFieldText(amb, 'source_path')
  const description = truthyFieldText(amb, 'description').toLowerCase()
  for (const rule of DEFAULT_RULES.category_rules) {
    if (stringProbes(rule['src']).some(probe => sourcePath.includes(probe))) {
      return pyTruthy(rule['category']) ? pyStr(rule['category']) : 'other'
    }
    if (stringProbes(rule['desc']).some(probe => description.includes(probe))) {
      return pyTruthy(rule['category']) ? pyStr(rule['category']) : 'other'
    }
  }
  for (const [pattern, category] of DEFAULT_RULES.category_map) {
    if (sourcePath.includes(pattern)) return category
  }
  if (DEFAULT_RULES.interface_partitions.some(partition => sourcePath.includes(partition))) {
    return 'interface'
  }
  if (DEFAULT_RULES.safety_partitions.some(partition => sourcePath.includes(partition))) {
    return 'safety'
  }
  if (DEFAULT_RULES.requirement_partitions.some(partition => sourcePath.includes(partition))) {
    return 'requirement'
  }
  return 'other'
}

/**
 * Count CLQ items by severity, treating a missing severity as `minor`.
 * @param items - CLQ items to summarize.
 * @returns counts of blocking, important, and minor items.
 */
export function summarizeSeverity(items: readonly Record<string, unknown>[]): SeveritySummary {
  const counts: Record<string, number> = { blocking: 0, important: 0, minor: 0 }
  for (const item of items) {
    const severity = item['severity'] === undefined ? 'minor' : pyStr(item['severity'])
    const current = counts[severity]
    if (current === undefined) throw new Error(`KeyError: ${severity}`)
    counts[severity] = current + 1
  }
  return {
    blocking: counts['blocking'] ?? 0,
    important: counts['important'] ?? 0,
    minor: counts['minor'] ?? 0,
  }
}
