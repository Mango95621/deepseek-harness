/**
 * Anchor-template loading and deterministic L1 matching engine for the PRD
 * analysis pipeline.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/anchor-index
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  asArray,
  asRecord,
  asRecordArray,
  isRecord,
  jsonDumps,
  pyInt,
  pyStr,
  pyTruthy,
  toInt,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml, YamlError } from './yaml-io.ts'

/** One flattened anchor entry. */
export interface AnchorEntry {
  anchor_id: string
  type_code: string
  dimension: string
  template_file: string
  domain: string
  domain_name: string
  category: string
  category_name: string
  name: string
  keywords: string[]
  is_umbrella: boolean
  mandatory: boolean
  priority: string
  note: string
  channels: string[]
  typical_count: unknown
  typical_count_placeholder?: string
  disambiguation: unknown
  scope_boundary: unknown
  value_anchors: unknown
  route_to_fc: unknown
  route_to_nfr: unknown
  route_to_nfr_anchor: unknown
  applies_to: string[]
  form_excluded: boolean
  [key: string]: unknown
}

/** anchor_id → flattened anchor entry. */
export type AnchorIndex = Record<string, AnchorEntry>

/** keyword (lowercase) → anchor ids. */
export type KeywordIndex = Record<string, string[]>

/** One category/domain metadata record. */
export interface DomainInfo {
  type_code: string
  domain_code: string
  domain_name: string
  description: string
  anchor_count: number
  excluded_count: number
  [key: string]: unknown
}

/** Metadata returned alongside the loaded templates. */
export interface AnchorTemplatesMeta {
  templates_dir: string
  product_type: string
  form_factor: string
  function_template: string
  form_excluded: Array<{ anchor_id: string; applies_to: string[] }>
  common_loaded: boolean
  typical_count_unresolved?: Array<{ anchor_id: string; placeholder: string }>
  overlay_added?: number
}

/** dimension → type_code mapping for the six fixed anchors families. */
export const DIMENSION_TYPE_MAP: Record<string, string> = {
  function: 'F',
  performance: 'P',
  hardware: 'H',
  structure: 'M',
  test: 'T',
  regulation: 'R',
}

/** Type ordering used when sorting domains. */
export const TYPE_ORDER: Record<string, number> = { F: 0, P: 1, H: 2, M: 3, T: 4, R: 5 }

/** Function template filename pattern. */
export const FUNCTION_TEMPLATE_FMT = '{product_type}-function-anchor-template.yaml'

/** Fixed NFR template filenames. */
export const NFR_TEMPLATES: Record<string, string> = {
  performance: 'performance-anchor-template.yaml',
  hardware: 'hardware-anchor-template.yaml',
  structure: 'structure-anchor-template.yaml',
  test: 'test-anchor-template.yaml',
  regulation: 'regulation-anchor-template.yaml',
}

/** Shared template filename. */
export const COMMON_FILE = 'anchor-common.yaml'

/**
 * Normalize a keyword for matching: string form, strip, lowercase.
 * @param kw - raw keyword value.
 * @returns normalized keyword.
 */
export function kwNormalize(kw: unknown): string {
  return kw === null || kw === undefined ? '' : pyStr(kw).trim().toLowerCase()
}

// ── Requirement-sentence detector ─────────────────────────────────────────

interface ReqFeature {
  name: string
  pattern: RegExp
  weight: number
}

const META_HEADING_RE = /^#{1,6}\s/
const META_TOC_RE = /(?:\.{4,}|\.\s*\.\s*)\s*\d{1,4}\s*$|^\s*\d+(?:[.．]\d+)+[.．]?\s*\S[^\n]{0,100}?\.?\s*\d{1,4}\s*$/
const META_CHANGELOG_RE = /^\s*\|.*(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}|V?\d+[.]\d+(?:[.]\d+)?).*(?:|.*)$/i
const META_DATE_ONLY_RE = /20\d{2}[-/]\d{1,2}[-/]\d{1,2}/
const SENT_SPLIT_RE = /[。；;！？\n]/
const L1_SUBSTR_MAX = 8
const WEAK_KW_RE = /^(?:0x[0-9a-f]{1,4}|[0-9a-f]{1,2}|.{1,3})$/i

const DEFAULT_REQ_FEATURES: ReqFeature[] = [
  { name: 'hex', pattern: /0[xX][0-9A-Fa-f]{1,4}\b/, weight: 2 },
  {
    name: 'modal',
    pattern: /\bSHALL\b|必须|应当|需要|不得|禁止|不允许|应(?=[支具处执检发上收传储控保显提判运进完响])/,
    weight: 2,
  },
  { name: 'topic', pattern: /\b[A-Za-z][A-Za-z0-9_]{1,31}\/[A-Za-z0-9_/]{1,63}\b/, weight: 2 },
  {
    name: 'unit',
    // oxlint-disable-next-line @stylistic/max-len
    pattern: /\d(?:\.\d+)?\s*(?:kV|mV|mA|kHz|MHz|km\/h|kW|kB|MB|GB|ms|us|V|A|Ah|W|Hz|s|min|h|km|mm|cm|m|dB|%|℃|°C|Ω|字节|Byte|位|次|级|秒|分钟|小时|毫安|伏|瓦)/i,
    weight: 1,
  },
  {
    name: 'verb',
    pattern: /支持|具备|实现|执行|触发|检测|判定|拒绝|上报|采集|解析|转发|发送|接收|存储|记录|校验|监听|控制|提示|报警|告警|唤醒|休眠|重启|恢复|清除|更新|同步|保护|断开|闭合|点亮|熄灭|显示|响应|处理|完成|输出/,
    weight: 1,
  },
]

let reqFeatures: ReqFeature[] = DEFAULT_REQ_FEATURES.map(feature => ({ ...feature }))
let reqEnableFieldDef = true
let reqEnableSymbol = true
let reqEnableTableField = true
let reqExtraPatterns: Array<{ name: string; pattern: RegExp; weight: number }> = []
let reqAdmitThreshold = 1
let reqStrongThreshold = 2

const REQ_FIELD_DEF_RE = /\b[A-Z][A-Za-z0-9_]{3,}\s*[:：]\s*(?:0[xX][0-9A-Fa-f]+|\d+[A-Za-z%℃°Ω]*|[A-Za-z][A-Za-z0-9_]{1,})/
const REQ_SYMBOL_RE = /\b[A-Z][A-Z0-9_]{2,}(?:\s*[:：]|\s*[=])/
const REQ_TBL_SYM_RE = /\*\*[A-Za-z][A-Za-z0-9_]{3,}\*\*|\b[A-Z][A-Za-z0-9_]{3,}(?:\[\d+\])?\s*[|]/
const REQ_TBL_HEX_RE = /\b0[xX][0-9A-Fa-f]{2,}\b/

/** Configuration accepted by {@link configureDetector}. */
export interface DetectorConfig {
  admit_threshold?: number
  strong_threshold?: number
  feature_weights?: Record<string, number>
  enable_field_def?: boolean
  enable_symbol?: boolean
  enable_table_field?: boolean
  extra_patterns?: Array<{ name?: string; pattern?: string; weight?: number }>
}

/**
 * Configure detector thresholds, weights, and extra patterns.
 * @param detectorCfg - configuration object from `config.requirement_detector`.
 */
export function configureDetector(detectorCfg: DetectorConfig | null | undefined): void {
  if (!detectorCfg || typeof detectorCfg !== 'object') return
  reqAdmitThreshold = toInt(detectorCfg.admit_threshold ?? reqAdmitThreshold, reqAdmitThreshold)
  reqStrongThreshold = toInt(detectorCfg.strong_threshold ?? reqStrongThreshold, reqStrongThreshold)
  reqEnableFieldDef = Boolean(detectorCfg.enable_field_def ?? reqEnableFieldDef)
  reqEnableSymbol = Boolean(detectorCfg.enable_symbol ?? reqEnableSymbol)
  reqEnableTableField = Boolean(detectorCfg.enable_table_field ?? reqEnableTableField)
  const weights = asRecord(detectorCfg.feature_weights)
  reqFeatures = reqFeatures.map(feature => ({
    ...feature,
    weight: toInt(weights[feature.name] ?? feature.weight, feature.weight),
  }))
  const extras = asArray(detectorCfg.extra_patterns)
  reqExtraPatterns = []
  for (const item of extras) {
    const ep = asRecord(item)
    if (!pyTruthy(ep.pattern)) continue
    try {
      reqExtraPatterns.push({
        name: pyStr(ep.name ?? 'extra'),
        pattern: new RegExp(pyStr(ep.pattern)),
        weight: toInt(ep.weight ?? 1, 1),
      })
    } catch (_error) {
      // Invalid project-level regexes are skipped without blocking.
      continue
    }
  }
}

/**
 * Strong threshold used by C-G5-8 and source-recall checks.
 * @returns configured strong threshold.
 */
export function getStrongThreshold(): number {
  return reqStrongThreshold
}

/**
 * Admission threshold for unmatched-requirement capture.
 * @returns configured admission threshold.
 */
export function getAdmitThreshold(): number {
  return reqAdmitThreshold
}

/**
 * Score requirement-sentence features in the provided text.
 * @param text - text to score.
 * @returns weighted feature score.
 */
export function requirementScore(text: string): number {
  if (!text) return 0
  let score = 0
  for (const feature of reqFeatures) {
    if (feature.pattern.test(text)) score += feature.weight
  }
  if (reqEnableFieldDef && REQ_FIELD_DEF_RE.test(text)) score += 1
  if (reqEnableSymbol && REQ_SYMBOL_RE.test(text)) score += 1
  if (reqEnableTableField && REQ_TBL_SYM_RE.test(text) && REQ_TBL_HEX_RE.test(text)) score += 1
  for (const extra of reqExtraPatterns) {
    if (extra.pattern.test(text)) score += extra.weight
  }
  return score
}

/**
 * Whether text meets the admission threshold for requirement sentences.
 * @param text - text to test.
 * @returns true when the score reaches the admission threshold.
 */
export function isRequirementSentence(text: string): boolean {
  return requirementScore(text) >= reqAdmitThreshold
}

/**
 * Whether text meets the strict strong-requirement threshold.
 * @param text - text to test.
 * @returns true when the score reaches the strong threshold.
 */
export function isStrongRequirement(text: string): boolean {
  return requirementScore(text) >= reqStrongThreshold
}

/**
 * Whether a keyword is a strong signal (Chinese >= 2 chars or alphanumeric >= 4).
 * @param kw - keyword text.
 * @returns true for strong keywords.
 */
export function isStrongKw(kw: string): boolean {
  const k = kw.trim().toLowerCase()
  if (!k || WEAK_KW_RE.test(k)) return false
  if (/[\u4e00-\u9fff]{2,}/.test(k)) return true
  return /^[a-z0-9_/:.\-]{4,}$/.test(k)
}

// oxlint-disable-next-line @stylistic/max-len
const REQ_BEHAVIOR_CELL_RE = /(?:支持|具备|实现|执行|触发|检测|判定|上报|采集|解析|转发|发送|接收|控制|提示|报警|告警|唤醒|休眠|重启|恢复|清除|更新|同步|保护|显示|响应|处理|输出|关闭|开启|上报|下发|等级|要求|范围|上限|下限|阈值|标准|须|应|不得|禁止|规定)/

function tableRowHasBehavior(cells: readonly string[]): boolean {
  return cells.some(cell => cell.length > 0 && REQ_BEHAVIOR_CELL_RE.test(cell))
}

function parseLineRange(lineRange: string | null | undefined, total: number): [number, number] {
  if (!lineRange) return [0, total - 1]
  const match = /^L(\d+)\s*-\s*L?(\d+)$/.exec(String(lineRange).trim())
  if (match === null) return [0, total - 1]
  const s = Number.parseInt(match[1] ?? '0', 10)
  const e = Number.parseInt(match[2] ?? '0', 10)
  return [Math.max(0, s - 1), Math.min(total - 1, e - 1)]
}

function matchCellText(
  cellText: string,
  kwSet: ReadonlySet<string>,
  anchorsByKw: Record<string, string[]>,
  memo: Record<string, Set<string>>,
): Set<string> {
  const key = cellText.slice(0, 120)
  const cached = memo[key]
  if (cached !== undefined) return cached
  const anchorsHit = new Set<string>()
  for (const segment of cellText.split('<br>').map(s => s.trim())) {
    if (!segment) continue
    const segLower = segment.toLowerCase()
    for (const kw of kwSet) {
      if (/^\d+$/.test(kw)) continue
      if (segLower.includes(kw)) {
        for (const aid of anchorsByKw[kw] ?? []) anchorsHit.add(aid)
      }
    }
  }
  memo[key] = anchorsHit
  return anchorsHit
}

// ── Anchor template loading ───────────────────────────────────────────────

/**
 * Resolve form_factor from explicit override or product-type mapping.
 * @param productType - product form family.
 * @param commonCfg - parsed anchor-common.yaml.
 * @param explicit - explicit form_factor argument.
 * @returns resolved form factor.
 */
export function resolveFormFactor(
  productType: string,
  commonCfg: JsonRecord | null = {},
  explicit = '',
): string {
  if (explicit) return explicit
  let mapping: JsonRecord = {}
  if (commonCfg) {
    const rules = asRecord(commonCfg.applies_to_rules)
    mapping = asRecord(rules.product_type_mapping)
  }
  const pt = (productType || '').trim()
  return pyStr(Object.hasOwn(mapping, pt) ? mapping[pt] : pt)
}

function iterTemplateAnchors(
  data: JsonRecord,
  typeCode: string,
  templateFile: string,
  formFactor: string,
): {
  items: Array<[string, AnchorEntry | null, DomainInfo | null]>
  excluded: Array<{ anchor_id: string; applies_to: string[] }>
} {
  const out: Array<[string, AnchorEntry | null, DomainInfo | null]> = []
  const excluded: Array<{ anchor_id: string; applies_to: string[] }> = []
  for (const catRaw of asArray(data.categories)) {
    if (!isRecord(catRaw)) continue
    const cat = catRaw
    const catId = pyStr(cat.id ?? '').trim()
    const catName = pyStr(cat.name ?? '').trim()
    const catDesc = pyStr(cat.description ?? '').trim()
    let anchorCount = 0
    let excludedCount = 0
    for (const aRaw of asArray(cat.anchors)) {
      if (!isRecord(aRaw)) continue
      const a = aRaw
      const aid = pyStr(a.anchor_id ?? '').trim()
      if (!aid) continue
      const appliesTo = asArray(a.applies_to).map(x => pyStr(x))
      const formExcluded = appliesTo.length > 0 && !appliesTo.includes(formFactor)
      const entry: AnchorEntry = {
        anchor_id: aid,
        type_code: typeCode,
        dimension: pyStr(data.dimension ?? ''),
        template_file: templateFile,
        domain: catId,
        domain_name: catName,
        category: catId,
        category_name: catName,
        name: pyStr(a.name ?? ''),
        keywords: asArray(a.keywords).map(k => pyStr(k)),
        is_umbrella: Boolean(a.is_umbrella ?? false),
        mandatory: Boolean(a.mandatory ?? false),
        priority: pyStr(a.priority ?? ''),
        note: pyStr(a.note ?? ''),
        channels: asArray(a.channels).map(c => pyStr(c)),
        typical_count: a.typical_count ?? null,
        disambiguation: a.disambiguation ?? '',
        scope_boundary: pyTruthy(a.scope_boundary) ? a.scope_boundary : {},
        value_anchors: pyTruthy(a.value_anchors) ? a.value_anchors : [],
        route_to_fc: a.route_to_fc ?? '',
        route_to_nfr: a.route_to_nfr ?? '',
        route_to_nfr_anchor: a.route_to_nfr_anchor ?? '',
        applies_to: appliesTo,
        form_excluded: formExcluded,
      }
      out.push([aid, entry, null])
      anchorCount += 1
      if (formExcluded) {
        excludedCount += 1
        excluded.push({ anchor_id: aid, applies_to: appliesTo })
      }
    }
    const domainInfo: DomainInfo = {
      type_code: typeCode,
      domain_code: catId,
      domain_name: catName,
      description: catDesc,
      anchor_count: anchorCount,
      excluded_count: excludedCount,
    }
    out.push(['__domain__', null, domainInfo])
  }
  return { items: out, excluded }
}

function loadOneTemplate(
  path: string,
  typeCode: string,
  anchorIndex: AnchorIndex,
  keywordIndex: KeywordIndex,
  domainsMap: Map<string, DomainInfo>,
  formExcluded: Array<{ anchor_id: string; applies_to: string[] }>,
  formFactor: string,
): void {
  const parsed = loadYaml(readFileSync(path, 'utf8'))
  const data = isRecord(parsed) ? parsed : {}
  const { items, excluded } = iterTemplateAnchors(data, typeCode, basename(path), formFactor)
  formExcluded.push(...excluded)
  for (const [aid, entry, domainInfo] of items) {
    if (aid === '__domain__') {
      if (domainInfo === null) continue
      const di = domainInfo
      const key = `${di.type_code}\u0000${di.domain_code}`
      const prev = domainsMap.get(key)
      if (prev !== undefined) {
        prev.anchor_count += di.anchor_count
        prev.excluded_count += di.excluded_count ?? 0
      } else {
        domainsMap.set(key, di)
      }
      continue
    }
    if (entry === null) continue
    const existing = anchorIndex[aid]
    if (existing !== undefined) {
      throw new Error(
        `anchor_id 全库冲突：${aid} 已存在于 ${existing.template_file}，又出现在 ${basename(path)}`,
      )
    }
    anchorIndex[aid] = entry
    for (const kw of entry.keywords) {
      const k = kwNormalize(kw)
      if (k) (keywordIndex[k] ??= []).push(aid)
    }
  }
}

const TC_PLACEHOLDER_RE = /^<([A-Za-z0-9_]+)>$/

function resolveTypicalCountPlaceholders(
  anchorIndex: AnchorIndex,
  templatesDir: string,
  formFactor: string,
): Array<{ anchor_id: string; placeholder: string }> {
  const paramsFile = join(templatesDir, 'form-factor-params.yaml')
  let ffParams: Record<string, unknown> = {}
  if (existsSync(paramsFile)) {
    try {
      const allp = asRecord(loadYaml(readFileSync(paramsFile, 'utf8')))
      const blk = allp[formFactor]
      if (isRecord(blk)) {
        ffParams = {}
        for (const [k, v] of Object.entries(blk)) ffParams[k.toLowerCase()] = v
      }
    } catch (error) {
      if (error instanceof YamlError) ffParams = {}
      else throw error
    }
  }
  const unresolved: Array<{ anchor_id: string; placeholder: string }> = []
  for (const [aid, entry] of Object.entries(anchorIndex)) {
    const tc = entry.typical_count
    if (typeof tc !== 'string') continue
    const match = TC_PLACEHOLDER_RE.exec(tc.trim())
    if (match === null) continue
    const placeholder = match[1] ?? ''
    const key = placeholder.toLowerCase()
    const val = ffParams[key]
    if (typeof val === 'number' && Number.isInteger(val) && val > 0) {
      entry.typical_count = val
    } else {
      entry.typical_count = null
      entry.typical_count_placeholder = placeholder
      unresolved.push({ anchor_id: aid, placeholder })
    }
  }
  return unresolved
}

/**
 * Load the six anchor template families and build the flattened index.
 * @param templatesDir - anchor template directory.
 * @param productType - product form family selecting the function template.
 * @param formFactor - explicit form factor code (empty = derive from product type).
 * @returns anchor index, keyword index, domains, and metadata.
 */
export function loadAnchorTemplates(
  templatesDir: string,
  productType: string,
  formFactor = '',
): [AnchorIndex, KeywordIndex, DomainInfo[], AnchorTemplatesMeta] {
  if (!existsSync(templatesDir) || !statSync(templatesDir).isDirectory()) {
    throw new Error(`锚点模板目录不存在：${templatesDir}`)
  }
  let commonCfg: JsonRecord = {}
  const commonPath = join(templatesDir, COMMON_FILE)
  if (existsSync(commonPath)) {
    const parsed = loadYaml(readFileSync(commonPath, 'utf8'))
    commonCfg = isRecord(parsed) ? parsed : {}
  }
  const ff = resolveFormFactor(productType, commonCfg, formFactor)
  const anchorIndex: AnchorIndex = {}
  const keywordIndex: KeywordIndex = {}
  const domainsMap = new Map<string, DomainInfo>()
  const formExcluded: Array<{ anchor_id: string; applies_to: string[] }> = []

  const funcFile = FUNCTION_TEMPLATE_FMT.replace('{product_type}', productType)
  const funcPath = join(templatesDir, funcFile)
  if (!existsSync(funcPath)) {
    throw new Error(
      `功能锚点模板不存在：${funcPath}（product_type=${productType}；`
      + `可用形态族见 ${COMMON_FILE} / 现有 *-function-anchor-template.yaml）`,
    )
  }
  loadOneTemplate(funcPath, 'F', anchorIndex, keywordIndex, domainsMap, formExcluded, ff)

  for (const [dim, fname] of Object.entries(NFR_TEMPLATES)) {
    const p = join(templatesDir, fname)
    if (!existsSync(p)) throw new Error(`NFR 锚点模板缺失：${p}`)
    loadOneTemplate(p, DIMENSION_TYPE_MAP[dim] ?? '?', anchorIndex, keywordIndex, domainsMap, formExcluded, ff)
  }

  const domains = [...domainsMap.values()].sort((a, b) => {
    const ta = TYPE_ORDER[a.type_code] ?? 99
    const tb = TYPE_ORDER[b.type_code] ?? 99
    return ta - tb || a.domain_code.localeCompare(b.domain_code)
  })
  const meta: AnchorTemplatesMeta = {
    templates_dir: templatesDir,
    product_type: productType,
    form_factor: ff,
    function_template: funcFile,
    form_excluded: formExcluded,
    common_loaded: pyTruthy(commonCfg),
  }
  meta.typical_count_unresolved = resolveTypicalCountPlaceholders(anchorIndex, templatesDir, ff)
  return [anchorIndex, keywordIndex, domains, meta]
}

/**
 * Build and write `anchor_index.json`, optionally merging a project overlay.
 * @param templatesDir - anchor template directory.
 * @param outPath - output JSON path.
 * @param productType - product form family.
 * @param formFactor - explicit form factor code.
 * @param overlayPath - optional auto-anchor overlay YAML path.
 * @returns the index document written to disk.
 */
export function buildAnchorIndexFile(
  templatesDir: string,
  outPath: string,
  productType: string,
  formFactor = '',
  overlayPath = '',
): JsonRecord {
  const [anchorIndex, , loadedDomains, meta] = loadAnchorTemplates(templatesDir, productType, formFactor)
  let domains = loadedDomains
  let overlayAdded = 0
  if (overlayPath && existsSync(overlayPath)) {
    const parsed = asRecord(loadYaml(readFileSync(overlayPath, 'utf8')))
    const overlay = asRecord(parsed.anchors)
    const dimMap: Record<string, string> = {
      F: 'function', P: 'performance', H: 'hardware', M: 'structure', T: 'test', R: 'regulation',
    }
    for (const entryRaw of Object.values(overlay)) {
      const e0 = asRecord(entryRaw)
      const tc0 = pyStr(e0.type_code ?? 'F')
      const dom0 = pyStr(e0.domain ?? '') || '00'
      const hit = domains.find(d => d.type_code === tc0 && d.domain_code === dom0)
      if (hit !== undefined) {
        hit.anchor_count = toInt(hit.anchor_count ?? 0, 0) + 1
      } else {
        domains.push({
          type_code: tc0,
          domain_code: dom0,
          domain_name: pyStr(e0.domain_name ?? '') || 'Overlay 域',
          description: `项目 overlay 域（${pyStr(e0.domain_name ?? '') || dom0}）`,
          anchor_count: 1,
          excluded_count: 0,
        })
      }
    }
    domains = [...domains].sort((a, b) => {
      const ta = TYPE_ORDER[a.type_code] ?? 99
      const tb = TYPE_ORDER[b.type_code] ?? 99
      return ta - tb || a.domain_code.localeCompare(b.domain_code)
    })
    for (const [aid, entryRaw] of Object.entries(overlay)) {
      if (Object.hasOwn(anchorIndex, aid)) throw new Error(`overlay 锚点与模板冲突：${aid}`)
      const e = { ...asRecord(entryRaw) }
      const tc = pyStr(e.type_code ?? 'F')
      e.anchor_id ??= aid
      e.type_code ??= tc
      e.dimension ??= dimMap[tc] ?? 'function'
      e.template_file ??= 'anchor-overlay(project)'
      e.domain ??= pyStr(e.domain ?? '00')
      e.domain_name ??= 'Overlay 自动生成域'
      e.category ??= e.domain
      e.category_name ??= e.domain_name
      e.name ??= ''
      e.keywords ??= []
      e.mandatory ??= false
      e.priority ??= 'should'
      e.note ??= 'auto-generated (anchor-gen)'
      e.channels ??= []
      e.typical_count ??= null
      e.disambiguation ??= ''
      e.scope_boundary ??= {}
      e.value_anchors ??= []
      e.route_to_fc ??= ''
      e.route_to_nfr ??= ''
      e.route_to_nfr_anchor ??= ''
      e.applies_to ??= []
      e.form_excluded ??= false
      anchorIndex[aid] = e as AnchorEntry
      overlayAdded += 1
    }
  }
  meta.overlay_added = overlayAdded

  const typeSummary: Record<string, { domains: Set<string> | number; anchors: number; mandatory_anchors: number }> = {}
  for (const entry of Object.values(anchorIndex)) {
    const tc = entry.type_code
    if (typeSummary[tc] === undefined) {
      typeSummary[tc] = { domains: new Set<string>(), anchors: 0, mandatory_anchors: 0 }
    }
    const bucket = typeSummary[tc]
    ;(bucket.domains as Set<string>).add(entry.domain)
    bucket.anchors += 1
    if (entry.mandatory) bucket.mandatory_anchors += 1
  }
  for (const bucket of Object.values(typeSummary)) {
    bucket.domains = (bucket.domains as Set<string>).size
  }

  const result: JsonRecord = {
    anchor_templates_dir: meta.templates_dir,
    product_type: meta.product_type,
    form_factor: meta.form_factor,
    function_template: meta.function_template,
    total_anchors: Object.keys(anchorIndex).length,
    total_excluded: meta.form_excluded.length,
    total_domains: domains.length,
    type_summary: typeSummary,
    domains,
    entries: anchorIndex,
    overlay_added: meta.overlay_added ?? 0,
    typical_count_unresolved: meta.typical_count_unresolved ?? [],
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, jsonDumps(result, 2), 'utf8')
  return result
}

// ── Matching engine ───────────────────────────────────────────────────────

/**
 * Match a file against anchor keywords for L1 candidate discovery.
 * @param filePath - source document path.
 * @param anchorIndex - anchor index.
 * @param keywordIndex - keyword reverse index.
 * @param maxPreviewChars - optional character limit for previews.
 * @returns anchor ids ordered by descending hit count.
 */
export function matchFileToAnchors(
  filePath: string,
  anchorIndex: AnchorIndex,
  keywordIndex: KeywordIndex,
  maxPreviewChars: number | null = null,
): string[] {
  if (!existsSync(filePath)) return []
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n')
  } catch (_error) {
    return []
  }
  const text = (maxPreviewChars ? raw.slice(0, maxPreviewChars) : raw).toLowerCase()
  const hits: Record<string, number> = {}
  for (const [kw, aids] of Object.entries(keywordIndex)) {
    if (text.includes(kw)) {
      for (const aid of aids) {
        const e = anchorIndex[aid]
        if (e !== undefined && (e.form_excluded || e.is_umbrella)) continue
        hits[aid] = (hits[aid] ?? 0) + 1
      }
    }
  }
  return Object.entries(hits)
    .sort((a, b) => b[1] - a[1])
    .map(([aid]) => aid)
}

/** Options for {@link matchSentencesToAnchors}. */
export interface MatchSentencesOptions {
  scopeAnchors?: string[] | null
  lineRange?: string | null
  maxHitsPerAnchor?: number
  unmatchedReqCap?: number
}

/**
 * Run sentence-level deterministic L1 matching and build a hit map.
 * @param filePath - parsed source document path.
 * @param anchorIndex - anchor index.
 * @param keywordIndex - keyword reverse index.
 * @param options - scope, line range, and capture limits.
 * @returns hits, stats, unmatched requirement sentences, and line register.
 */
export function matchSentencesToAnchors(
  filePath: string,
  anchorIndex: AnchorIndex,
  keywordIndex: KeywordIndex,
  options: MatchSentencesOptions = {},
): {
  hits: Record<string, Array<Record<string, unknown>>>
  stats: Record<string, unknown>
  unmatched_req?: Array<Record<string, unknown>>
  line_register?: Array<Record<string, unknown>>
} {
  const scopeAnchors = options.scopeAnchors ?? null
  const lineRange = options.lineRange ?? null
  const maxHitsPerAnchor = options.maxHitsPerAnchor ?? 40
  const unmatchedReqCap = options.unmatchedReqCap ?? 500
  if (!existsSync(filePath)) {
    return { hits: {}, stats: { error: `file not found: ${filePath}` } }
  }
  const lines = readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n').split('\n')
  const scopeSet = scopeAnchors ? new Set(scopeAnchors) : null
  const anchorsByKw: Record<string, string[]> = {}
  for (const [kw, aids] of Object.entries(keywordIndex)) {
    if (!kw) continue
    const kept: string[] = []
    for (const aid of aids) {
      if (scopeSet !== null && !scopeSet.has(aid)) continue
      const e = anchorIndex[aid]
      if (e !== undefined && (e.form_excluded || e.is_umbrella)) continue
      kept.push(aid)
    }
    if (kept.length > 0) anchorsByKw[kw] = kept
  }
  const kwSet = new Set(Object.keys(anchorsByKw))
  const longKws = [...kwSet].filter(kw => kw.length > L1_SUBSTR_MAX)

  const hits: Record<string, Array<Record<string, unknown>>> = {}
  const stats: Record<string, unknown> = {
    total_lines: 0,
    table_lines: 0,
    body_lines: 0,
    meta_lines: 0,
    candidate_anchor_count: scopeSet !== null ? scopeSet.size : Object.keys(anchorIndex).length,
    anchor_hit_count: 0,
    hit_rate: 0.0,
    hit_sentences: 0,
    total_sentences: 0,
    kw_dict_size: kwSet.size,
  }
  const unmatchedReq: Array<Record<string, unknown>> = []
  const lineRegister: Array<Record<string, unknown>> = []
  const cellMemo: Record<string, Set<string>> = {}
  const [start, end] = parseLineRange(lineRange, lines.length)

  for (let i = start; i <= end; i += 1) {
    const raw = lines[i] ?? ''
    const stripped = raw.trim()
    if (!stripped) continue
    stats.total_lines = (stats.total_lines as number) + 1

    if (META_HEADING_RE.test(stripped) || META_TOC_RE.test(stripped)) {
      stats.meta_lines = (stats.meta_lines as number) + 1
      continue
    }
    const isTable = stripped.startsWith('|')
    if (isTable) {
      stats.table_lines = (stats.table_lines as number) + 1
      if (META_CHANGELOG_RE.test(stripped) && META_DATE_ONLY_RE.test(stripped)) {
        stats.meta_lines = (stats.meta_lines as number) + 1
        lineRegister.push({
          line_no: i + 1,
          kind: 'table',
          disposition: 'skip',
          reason: 'changelog',
          sentence: stripped.slice(0, 80),
        })
        continue
      }
      const cells = stripped.split('|').slice(1, -1).map(c => c.trim())
      if (cells.every(c => c === '' || /^[-: ]*$/.test(c))) continue
      const anchorsHit = new Set<string>()
      for (const c of cells) {
        if (c) {
          for (const aid of matchCellText(c, kwSet, anchorsByKw, cellMemo)) anchorsHit.add(aid)
        }
      }
      const rowReq = isRequirementSentence(stripped)
      const lineNo = i + 1
      if (anchorsHit.size > 0) {
        for (const aid of [...anchorsHit].sort()) {
          const existingHits = hits[aid] ?? []
          if (existingHits.length >= maxHitsPerAnchor) continue
          const kwsHit = [...kwSet]
            .filter(kw => cells.some(c => c !== '' && c.toLowerCase().includes(kw)) && !/^\d+$/.test(kw))
            .sort()
          ;(hits[aid] ??= []).push({
            line_no: lineNo,
            sentence: stripped.slice(0, 80),
            matched_kws: kwsHit.slice(0, 6),
            strong: kwsHit.some(k => isStrongKw(k)),
            req: rowReq,
            line_class: 'table',
            is_table: true,
          })
        }
        if (rowReq || tableRowHasBehavior(cells)) {
          lineRegister.push({
            line_no: lineNo,
            kind: 'table',
            req_score: requirementScore(stripped),
            strong: isStrongRequirement(stripped),
            anchors: [...anchorsHit].sort(),
            disposition: 'unmatched_candidate',
            sentence: stripped.slice(0, 80),
          })
        } else {
          lineRegister.push({
            line_no: lineNo,
            kind: 'table',
            disposition: 'skip',
            reason: 'pure_data',
            sentence: stripped.slice(0, 80),
          })
        }
      } else if (rowReq || tableRowHasBehavior(cells)) {
        lineRegister.push({
          line_no: lineNo,
          kind: 'table',
          req_score: requirementScore(stripped),
          strong: isStrongRequirement(stripped),
          anchors: [],
          disposition: 'unmatched_candidate',
          sentence: stripped.slice(0, 80),
        })
        if (rowReq && unmatchedReq.length < unmatchedReqCap) {
          unmatchedReq.push({ line_no: lineNo, kind: 'table', sentence: stripped.slice(0, 80) })
        }
      } else {
        lineRegister.push({
          line_no: lineNo,
          kind: 'table',
          disposition: 'skip',
          reason: 'non_demand',
          sentence: stripped.slice(0, 80),
        })
      }
    } else {
      stats.body_lines = (stats.body_lines as number) + 1
      const lineHitSents: { any: boolean; strong: boolean; anchors: Set<string> } = {
        any: false,
        strong: false,
        anchors: new Set(),
      }
      for (const sentRaw of raw.split(SENT_SPLIT_RE)) {
        const sent = sentRaw.trim()
        if (sent.length < 2) continue
        stats.total_sentences = (stats.total_sentences as number) + 1
        const sentLower = sent.toLowerCase()
        const sentKws = new Set<string>()
        const n = sentLower.length
        for (let a = 0; a < n - 1; a += 1) {
          const upper = Math.min(L1_SUBSTR_MAX, n - a)
          for (let l = 2; l <= upper; l += 1) {
            const sub = sentLower.slice(a, a + l)
            if (kwSet.has(sub)) sentKws.add(sub)
          }
        }
        for (const kw of longKws) {
          if (sentLower.includes(kw)) sentKws.add(kw)
        }
        if (sentKws.size > 0) {
          stats.hit_sentences = (stats.hit_sentences as number) + 1
          const anchorsHit = new Set<string>()
          for (const kw of sentKws) {
            for (const aid of anchorsByKw[kw] ?? []) anchorsHit.add(aid)
          }
          const strongSent = [...sentKws].some(k => isStrongKw(k))
          const sentReq = isRequirementSentence(sent)
          lineHitSents.any = true
          lineHitSents.strong = lineHitSents.strong || strongSent
          for (const aid of anchorsHit) lineHitSents.anchors.add(aid)
          for (const aid of [...anchorsHit].sort()) {
            const existingHits = hits[aid] ?? []
            if (existingHits.length >= maxHitsPerAnchor) continue
            ;(hits[aid] ??= []).push({
              line_no: i + 1,
              sentence: sent.slice(0, 80),
              matched_kws: [...sentKws].sort().slice(0, 6),
              strong: strongSent,
              req: sentReq,
              line_class: 'body',
              is_table: false,
            })
          }
        } else if (isRequirementSentence(sent) && unmatchedReq.length < unmatchedReqCap) {
          unmatchedReq.push({ line_no: i + 1, kind: 'body', sentence: sent.slice(0, 80) })
          lineHitSents.any = true
        }
      }
      const lineNo = i + 1
      if (lineHitSents.any) {
        lineRegister.push({
          line_no: lineNo,
          kind: 'body',
          req_score: requirementScore(raw),
          strong: lineHitSents.strong,
          anchors: [...lineHitSents.anchors].sort(),
          disposition: lineHitSents.anchors.size > 0 ? 'anchor_hit' : 'unmatched_candidate',
          sentence: raw.trim().slice(0, 80),
        })
      } else if (isRequirementSentence(raw)) {
        lineRegister.push({
          line_no: lineNo,
          kind: 'body',
          req_score: requirementScore(raw),
          strong: isStrongRequirement(raw),
          anchors: [],
          disposition: 'unmatched_candidate',
          sentence: raw.trim().slice(0, 80),
        })
      } else {
        lineRegister.push({
          line_no: lineNo,
          kind: 'body',
          disposition: 'skip',
          reason: 'non_demand',
          sentence: raw.trim().slice(0, 80),
        })
      }
    }
  }

  stats.anchor_hit_count = Object.keys(hits).length
  stats.strong_anchor_count = Object.values(hits).filter(hl => hl.some(h => h.strong)).length
  stats.req_sentence_count = unmatchedReq.length
  stats.registered_lines = lineRegister.length
  stats.unmatched_candidate_count = lineRegister.filter(r => r.disposition === 'unmatched_candidate').length
  stats.anchor_hit_line_count = lineRegister.filter(r => r.disposition === 'anchor_hit').length
  stats.skip_count = lineRegister.filter(r => r.disposition === 'skip').length
  const cand = (stats.candidate_anchor_count as number) || 1
  stats.hit_rate = Math.round((Object.keys(hits).length / cand) * 10000) / 10000
  return { hits, stats, unmatched_req: unmatchedReq, line_register: lineRegister }
}

/**
 * Load and parse any YAML document used by anchor tooling.
 * @param text - YAML text.
 * @returns parsed value.
 */
export function parseAnchorYaml(text: string): unknown {
  return loadYaml(text)
}

/**
 * Dump a value for an anchor tooling file.
 * @param value - value to serialize.
 * @returns YAML text.
 */
export function dumpAnchorYaml(value: unknown): string {
  return dumpYaml(value, { sortKeys: false })
}

/** Alias of {@link kwNormalize} using the original script name. */
export const _kw_normalize = kwNormalize

/** Alias of {@link isStrongKw} using the original script name. */
export const _is_strong_kw = isStrongKw

/** Alias of {@link configureDetector} using the original script name. */
export const configure_detector = configureDetector

/** Alias of {@link getStrongThreshold} using the original script name. */
export const get_strong_threshold = getStrongThreshold

/** Alias of {@link getAdmitThreshold} using the original script name. */
export const get_admit_threshold = getAdmitThreshold

/** Alias of {@link requirementScore} using the original script name. */
export const requirement_score = requirementScore

/** Alias of {@link isRequirementSentence} using the original script name. */
export const is_requirement_sentence = isRequirementSentence

/** Alias of {@link isStrongRequirement} using the original script name. */
export const is_strong_requirement = isStrongRequirement

/** Alias of {@link resolveFormFactor} using the original script name. */
export const resolve_form_factor = resolveFormFactor

/** Alias of {@link loadAnchorTemplates} using the original script name. */
export const load_anchor_templates = loadAnchorTemplates

/** Alias of {@link buildAnchorIndexFile} using the original script name. */
export const build_anchor_index_file = buildAnchorIndexFile

/** Alias of {@link matchFileToAnchors} using the original script name. */
export const match_file_to_anchors = matchFileToAnchors

/** Alias of {@link matchSentencesToAnchors} using the original script name. */
export const match_sentences_to_anchors = matchSentencesToAnchors

/** Re-exported Python-style integer coercion for sibling modules. */
export const pythonInt = pyInt

/** Re-exported Python-style string conversion for sibling modules. */
export const pythonStr = pyStr

/** Re-exported record coercion for sibling modules. */
export const pythonRecord = asRecordArray
