/**
 * Deterministic PRD merge engine: group extract entries by anchor, collapse
 * duplicates losslessly, detect conflicts/duplicates, derive T entries, and
 * emit prd-merged.md and the merge drift report.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/merger
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  pyLen,
  pyPercent,
  pyRepr,
  pyRound,
  pyStr,
  pyTruthy,
  readUtf8,
  toFloat,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml } from './yaml-io.ts'
import { loadAnchorTemplates } from './anchor-index.ts'
import { loadPartialEntries, nowTs } from './partial-io.ts'
import { addGap } from './gap-registry.ts'

const T_DERIVATION_RULES_PATH = join(dirname(fileURLToPath(import.meta.url)), 't_derivation_rules.yaml')

const SEMANTIC_DIVERGENCE_THRESHOLD = 0.30

// oxlint-disable-next-line @stylistic/max-len
const HARD_TOKEN_RE = /0[xX][0-9A-Fa-f]{2,4}|TL_[SA]\/[A-Z0-9_]+|N_BMS[A-Z_]*|BMS_TLVINFO|GB_ALARM|CHARGER_SERIALINFO|BMS_SERIALINFO|BMS_RAWINFO|CLQ-\d+|OI-\d+|AMB-\d+/g

const TEST_KEYWORDS = [
  '盐雾', '振动', '冲击', '跌落', '拉脱', '拉拔', '温度循环', '高低温冲击',
  '湿热', '高温', '低温', '老化', '耐久', '防水', '防尘', '燃烧', '阻燃',
]

const AUTHORITY_ORDER: Record<string, number> = { DEFINITIVE: 3, PRIMARY: 2, SECONDARY: 1, UNKNOWN: 0 }

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortedStrings(values: Iterable<unknown>): string[] {
  return [...values].map(pyStr).sort(compareStrings)
}

/**
 * Normalize a section reference to `§N.N` form.
 * @param sec - raw section text.
 * @returns normalized section reference.
 */
export function normalizeSection(sec: string): string {
  if (!sec) return 'unknown'
  const cleaned = pyStr(sec).trim().replace(/^[§S]+/, '')
  return `§${cleaned}`
}

/**
 * Compute token-level Jaccard similarity between two titles.
 * @param t1 - first title.
 * @param t2 - second title.
 * @returns similarity in [0, 1].
 */
export function titleSimilarity(t1: string, t2: string): number {
  const tokens = (s: string): Set<string> => {
    const out = new Set<string>()
    const chars = Array.from(s)
    for (let i = 0; i < chars.length - 1; i += 1) out.add(`${chars[i]}${chars[i + 1]}`)
    for (const m of s.toLowerCase().matchAll(/[A-Za-z0-9]+/g)) out.add(m[0])
    return out
  }
  const a = tokens(t1)
  const b = tokens(t2)
  if (a.size === 0 || b.size === 0) return 0.0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter / (a.size + b.size - inter)
}

function hardTokenSet(desc: unknown): Set<string> {
  const out = new Set<string>()
  for (const m of pyStr(desc || '').matchAll(HARD_TOKEN_RE)) out.add(m[0].toUpperCase())
  return out
}

function semanticDivergenceScore(entries: readonly JsonRecord[]): number | null {
  if (entries.length < 2) return null
  const tokenSets = entries.map(e => hardTokenSet(e.description ?? ''))
  if (tokenSets.some(ts => ts.size === 0)) return null
  let minJ = 1.0
  for (let i = 0; i < tokenSets.length; i += 1) {
    for (let j = i + 1; j < tokenSets.length; j += 1) {
      const a = tokenSets[i] ?? new Set<string>()
      const b = tokenSets[j] ?? new Set<string>()
      let inter = 0
      for (const x of a) if (b.has(x)) inter += 1
      const union = a.size + b.size - inter
      const jaccard = union > 0 ? inter / union : 1.0
      minJ = Math.min(minJ, jaccard)
    }
  }
  return minJ
}

function charJaccard(a: string, b: string): number {
  if (!a || !b) return 0.0
  const sa = new Set(Array.from(a))
  const sb = new Set(Array.from(b))
  const union = new Set<string>([...sa, ...sb])
  if (union.size === 0) return 0.0
  let inter = 0
  for (const x of sa) if (sb.has(x)) inter += 1
  return inter / union.size
}

/**
 * Deterministically classify potential duplicate pairs into auto-merge or
 * manual-review verdicts.
 * @param dupRecords - potential duplicate pair records.
 * @param entries - all extract entries.
 * @returns resolution records.
 */
export function resolvePotentialDups(
  dupRecords: readonly JsonRecord[] | null,
  entries: readonly JsonRecord[] | null,
): JsonRecord[] {
  const byId = new Map<string, JsonRecord>()
  for (const e of entries ?? []) {
    const tid = pyStr(e.temp_id || e.req_id || '')
    if (tid) byId.set(tid, e)
  }
  const results: JsonRecord[] = []
  for (const dRaw of dupRecords ?? []) {
    const d = asRecord(dRaw)
    const e1 = byId.get(pyStr(d.temp_id_1 ?? '')) ?? {}
    const e2 = byId.get(pyStr(d.temp_id_2 ?? '')) ?? {}
    const desc1 = pyStr(e1.description || '')
    const desc2 = pyStr(e2.description || '')
    const sim = toFloat(d.similarity ?? 0.0)
    const dsim = charJaccard(desc1, desc2)
    let verdict: string
    let conf: string
    if (sim >= 0.85 && dsim >= 0.60) {
      verdict = 'auto_merge'
      conf = 'high'
    } else if (sim >= 0.80 && dsim >= 0.45) {
      verdict = 'auto_merge'
      conf = 'medium'
    } else {
      verdict = 'manual_review'
      conf = 'low'
    }
    results.push({
      anchor_id: d.anchor_id ?? '',
      temp_id_1: d.temp_id_1 ?? '',
      temp_id_2: d.temp_id_2 ?? '',
      title_1: d.title_1 ?? '',
      title_2: d.title_2 ?? '',
      similarity: pyRound(sim, 3),
      desc_similarity: pyRound(dsim, 3),
      section_1: d.section_1 ?? '',
      section_2: d.section_2 ?? '',
      verdict,
      confidence: conf,
      reason: verdict === 'auto_merge'
        ? `标题相似${pyPercent(sim)}+描述重叠${pyPercent(dsim)}，证据${conf === 'high' ? '强' : '中'}可自动合并`
        : `标题相似${pyPercent(sim)}+描述重叠${pyPercent(dsim)}，证据不足需人工审核`,
    })
  }
  return results
}

function entrySourceFiles(e: JsonRecord): Set<string> {
  const files = new Set<string>()
  let d: unknown = e.derived_from ?? []
  if (isRecord(d)) d = [d]
  for (const s of asArray(d)) {
    if (isRecord(s)) {
      const f = pyTruthy(s.source_path) ? s.source_path : s.file
      if (pyTruthy(f)) files.add(pyStr(f))
    } else if (typeof s === 'string') {
      files.add(s)
    }
  }
  return files
}

function normDesc(e: JsonRecord): string {
  return pyStr(e.description ?? '').replace(/[\s\-_/:：,，。.()（）]+/g, '').toLowerCase()
}

/**
 * Whether entries from one anchor group come from different sources with
 * different normalized descriptions.
 * @param entries - entries in one anchor+title group.
 * @returns true when the group is a cross-source conflict.
 */
export function isCrossSourceConflict(entries: readonly JsonRecord[]): boolean {
  if (entries.length < 2) return false
  const allFiles = new Set<string>()
  const descs = new Set<string>()
  for (const e of entries) {
    for (const f of entrySourceFiles(e)) allFiles.add(f)
    descs.add(normDesc(e))
  }
  return allFiles.size >= 2 && descs.size >= 2
}

function testNameKey(title: unknown): string {
  const t = pyStr(title || '')
  for (const kw of TEST_KEYWORDS) {
    if (t.includes(kw)) return kw
  }
  return ''
}

function anchorDomain(aid: unknown): string {
  const s = pyStr(aid || '')
  const parts = s.split('-')
  if (parts.length >= 3 && parts[0] && 'FPHMTR'.includes(parts[0])) return parts[1] ?? ''
  return ''
}

function crossTypeDupDetect(mergedEntries: readonly JsonRecord[]): JsonRecord[] {
  const groups = new Map<string, Map<string, Set<string>>>()
  for (const e of mergedEntries) {
    const aid = pyStr(e.anchor_id || e.fingerprint || '')
    if (aid === '' || aid === 'UNMATCHED') continue
    const tc = pyTruthy(e._type_code)
      ? e._type_code
      : (aid.length > 0 && 'FPHMTR'.includes(aid[0] ?? '') ? (aid[0] ?? '?') : '?')
    const params = e.params ?? {}
    if (!isRecord(params)) continue
    for (const pvRaw of Object.values(params)) {
      if (!isRecord(pvRaw)) continue
      const val = pyStr(pvRaw.value ?? '').trim()
      const unit = pyStr(pvRaw.unit ?? '').trim()
      if (!val || !unit || pyLen(val) > 16) continue
      if (!/\d/.test(val)) continue
      const key = `${val.toLowerCase()}\u0000${unit.toLowerCase()}`
      let tcMap = groups.get(key)
      if (tcMap === undefined) {
        tcMap = new Map<string, Set<string>>()
        groups.set(key, tcMap)
      }
      const tcKey = pyStr(tc)
      let set = tcMap.get(tcKey)
      if (set === undefined) {
        set = new Set<string>()
        tcMap.set(tcKey, set)
      }
      set.add(`${pyStr(e.temp_id ?? '')}|${aid}`)
    }
  }
  const findings: JsonRecord[] = []
  for (const [key, tcMap] of groups) {
    if (tcMap.size <= 1) continue
    const [val = '', unit = ''] = key.split('\u0000')
    const typeCodes = sortedStrings(tcMap.keys())
    const entries: Record<string, string[]> = {}
    for (const [tc, s] of tcMap) entries[tc] = sortedStrings(s)
    findings.push({ value: val, unit, type_codes: typeCodes, entries })
  }
  return findings
}

function crossDomainDupDetect(
  mergedEntries: readonly JsonRecord[],
  threshold = 0.7,
  exemptions: readonly (readonly string[])[] | null = null,
): JsonRecord[] {
  const ex = new Set<string>()
  for (const pair of exemptions ?? []) {
    if (pair.length === 2) {
      const a = pyStr(pair[0])
      const b = pyStr(pair[1])
      ex.add(`${a < b ? a : b}\u0000${a < b ? b : a}`)
    }
  }
  const byType = new Map<string, JsonRecord[]>()
  for (const e of mergedEntries) {
    const aid = pyStr(e.anchor_id || e.fingerprint || '')
    if (aid === '' || aid === 'UNMATCHED') continue
    const tc = pyStr(pyTruthy(e._type_code)
      ? e._type_code
      : (aid.length > 0 && 'FPHMTR'.includes(aid[0] ?? '') ? (aid[0] ?? '?') : '?'))
    const list = byType.get(tc) ?? []
    list.push(e)
    byType.set(tc, list)
  }
  const tkey = (t: unknown): string => pyStr(t).replace(/[\s\-_/:：,，。.()（）]+/g, '').toLowerCase()
  const findings: JsonRecord[] = []
  for (const [tc, es] of byType) {
    for (let i = 0; i < es.length; i += 1) {
      for (let j = i + 1; j < es.length; j += 1) {
        const e1 = es[i] ?? {}
        const e2 = es[j] ?? {}
        if (e1._domain === e2._domain) continue
        const sim = titleSimilarity(pyStr(e1.title ?? ''), pyStr(e2.title ?? ''))
        if (sim < threshold) continue
        const k1 = tkey(e1.title ?? '')
        const k2 = tkey(e2.title ?? '')
        const pairKey = `${k1 < k2 ? k1 : k2}\u0000${k1 < k2 ? k2 : k1}`
        if (ex.has(pairKey)) continue
        findings.push({
          type_code: tc,
          title_1: pyStr(e1.title ?? ''),
          title_2: pyStr(e2.title ?? ''),
          domain_1: Object.hasOwn(e1, '_domain') ? e1._domain : '?',
          domain_2: Object.hasOwn(e2, '_domain') ? e2._domain : '?',
          req_1: pyTruthy(e1.req_id) ? e1.req_id : (Object.hasOwn(e1, 'temp_id') ? e1.temp_id : '?'),
          req_2: pyTruthy(e2.req_id) ? e2.req_id : (Object.hasOwn(e2, 'temp_id') ? e2.temp_id : '?'),
          similarity: pyRound(sim, 3),
        })
        const p1 = asArray(e1._potential_cross_domain_dup)
        e1._potential_cross_domain_dup = p1
        p1.push(Object.hasOwn(e2, 'temp_id') ? e2.temp_id : '?')
        const p2 = asArray(e2._potential_cross_domain_dup)
        e2._potential_cross_domain_dup = p2
        p2.push(Object.hasOwn(e1, 'temp_id') ? e1.temp_id : '?')
      }
    }
  }
  return findings
}

function crossTypeAbsorptionDetect(mergedEntries: readonly JsonRecord[]): JsonRecord[] {
  const norm = (t: unknown): string => pyStr(t || '').replace(/\s+/g, '').slice(0, 200)
  const bySrc = new Map<string, Map<string, JsonRecord>>()
  for (const e of mergedEntries) {
    const src = norm(e.source_text ?? '')
    if (src.length < 20) continue
    const aid = pyStr(e.anchor_id || e.fingerprint || '')
    if (aid === '' || aid === 'UNMATCHED') continue
    const tc = pyStr(pyTruthy(e._type_code)
      ? e._type_code
      : (aid.length > 0 && 'FPHMTR'.includes(aid[0] ?? '') ? (aid[0] ?? '?') : '?'))
    let tcMap = bySrc.get(src)
    if (tcMap === undefined) {
      tcMap = new Map<string, JsonRecord>()
      bySrc.set(src, tcMap)
    }
    if (!tcMap.has(tc)) tcMap.set(tc, e)
  }
  const findings: JsonRecord[] = []
  for (const [src, tcMap] of bySrc) {
    if (tcMap.size < 2) continue
    const tcs = sortedStrings(tcMap.keys())
    const entries: Record<string, unknown> = {}
    const titles: Record<string, string> = {}
    for (const [tc, e] of tcMap) {
      entries[tc] = pyTruthy(e.req_id) ? e.req_id : (Object.hasOwn(e, 'temp_id') ? e.temp_id : '?')
      titles[tc] = pyStr(e.title ?? '').slice(0, 50)
    }
    findings.push({
      type_codes: tcs,
      source_excerpt: src.slice(0, 120),
      entries,
      titles,
    })
  }
  return findings
}

function deriveTEntries(mergedEntries: JsonRecord[]): JsonRecord[] {
  if (!existsSync(T_DERIVATION_RULES_PATH)) return []
  const rulesData = asRecord(loadYaml(readUtf8(T_DERIVATION_RULES_PATH)))
  const rules = asArray(rulesData.rules).map(asRecord)
  if (rules.length === 0) return []
  const existingAids = new Set<string>()
  for (const e of mergedEntries) {
    const aid = pyStr(e.anchor_id || '')
    if (aid) existingAids.add(aid)
  }
  const triggerMap = new Map<string, JsonRecord>()
  for (const e of mergedEntries) {
    const aid = pyStr(e.anchor_id || '')
    if (aid && !triggerMap.has(aid)) triggerMap.set(aid, e)
  }
  const derivedLog: JsonRecord[] = []
  let derivedCount = 0
  for (const rule of rules) {
    const triggerAid = pyStr(rule.trigger_anchor_id || '')
    if (!triggerAid) continue
    const derivedObj = asRecord(rule.derived)
    const derivedAid = pyStr(derivedObj.anchor_id || '')
    if (!derivedAid) continue
    if (!triggerMap.has(triggerAid)) continue
    if (existingAids.has(derivedAid)) continue
    const triggerEntry = triggerMap.get(triggerAid) ?? {}
    const descContains = rule.trigger_desc_contains ?? ''
    if (pyTruthy(descContains)) {
      const descText = pyStr(triggerEntry.description ?? '')
      const titleText = pyStr(triggerEntry.title ?? '')
      const combined = `${titleText} ${descText}`.toLowerCase()
      const keywords = pyStr(descContains).split('|').map(kw => kw.trim())
      if (!keywords.some(kw => combined.includes(kw.toLowerCase()))) continue
    }
    const derivedTitle = pyStr(derivedObj.title ?? '')
    const derivedKey = testNameKey(derivedTitle)
    if (derivedKey) {
      const derivedDom = anchorDomain(derivedAid)
      let dupAid = ''
      for (const e of mergedEntries) {
        const eaid = pyStr(e.anchor_id || '')
        if (!eaid.startsWith('T-')) continue
        if (derivedDom && anchorDomain(eaid) !== derivedDom) continue
        if (testNameKey(pyStr(pyTruthy(e.title) ? e.title : (e.name ?? ''))) === derivedKey) {
          dupAid = eaid
          break
        }
      }
      if (dupAid) {
        derivedLog.push({
          action: 't_derive_skip_semantic_dup',
          rule_trigger: triggerAid,
          derived_anchor_id: derivedAid,
          skipped_due_to: dupAid,
          reason: `同域[${derivedDom}]同试验核心词[${derivedKey}]已有 T 条目 ${dupAid}，跳过派生避免双轨`,
        })
        continue
      }
    }
    derivedCount += 1
    const tempId = `T-DERIVED-${String(derivedCount).padStart(3, '0')}`
    const newEntry: JsonRecord = {
      temp_id: tempId,
      anchor_id: derivedAid,
      title: Object.hasOwn(derivedObj, 'title') ? derivedObj.title : derivedAid,
      description: derivedObj.description ?? '',
      source_text: `[T-DERIVED from ${triggerAid}] ${pyStr(triggerEntry.title ?? '')}: ${pyStr(triggerEntry.description ?? '').slice(0, 200)}`,
      acceptance_criteria: derivedObj.acceptance_criteria ?? 'PASS/FAIL',
      priority: 'MUST',
      confidence: 0.85,
      derived_from: [{
        file: Object.hasOwn(triggerEntry, '_source_file') ? triggerEntry._source_file : 'unknown',
        section: 'T-DERIVED',
        source_path: `derived from ${triggerAid}`,
      }],
      params: {
        standard_ref: derivedObj.standard_ref ?? '',
        derivation_rule: rule.id ?? '',
        derived_from_anchor: triggerAid,
      },
      tags: ['[T-DERIVED]', `[DERIVED-FROM:${triggerAid}]`],
      _type_code: 'T',
      _domain: anchorDomain(derivedAid) || 'UNKNOWN',
      _source_file: `T-DERIVATION-RULE:${pyStr(rule.id ?? '?')}`,
      _derived: true,
    }
    mergedEntries.push(newEntry)
    existingAids.add(derivedAid)
    derivedLog.push({
      anchor_id: derivedAid,
      action: 'derived',
      source_count: 1,
      merged_from: [tempId],
      sections: ['T-DERIVED'],
      reason: `规则 ${pyStr(rule.id ?? '?')}: ${triggerAid} -> ${derivedAid}`,
    })
  }
  return derivedLog
}

function paramAuthority(paramVal: unknown): number {
  if (!isRecord(paramVal)) return 0.0
  let score = 0.0
  if (pyStr(paramVal.source ?? '').toLowerCase() === 'extracted') score += 2.0
  const auth = pyStr(paramVal._authority ?? 'UNKNOWN').toUpperCase()
  score += AUTHORITY_ORDER[auth] ?? 0
  return score
}

function normParamValue(v: unknown): string {
  if (isRecord(v)) return pyStr(v.value ?? '').trim().toLowerCase()
  return pyStr(v).trim().toLowerCase()
}

const UNIT_WORDS = 'seconds?|sec|s|min|ms|us|h|hz|khz|mhz|bytes?|bits?|count|times?|index|byte_index|mm|cm|km|m|v|a|w|kΩ|mΩ|Ω|格|个'
const UNIT_WORDS_SORTED = UNIT_WORDS.split('|').sort((a, b) => b.length - a.length)

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isEmptyParamValue(v: unknown): boolean {
  let value = v
  if (isRecord(value)) value = Object.hasOwn(value, 'value') ? value.value : ''
  const s = pyStr(pyTruthy(value) ? value : '').trim()
  if (!s || ['-', '—', 'TBD', 'TODO', 'N/A'].includes(s)) return true
  const re = new RegExp(`<[^>]*>|${UNIT_WORDS_SORTED.map(escapeRegExp).join('|')}`, 'gi')
  let residual = s.replace(re, '')
  residual = residual.replace(/[\s\-—/%℃_]/g, '')
  return residual.length === 0
}

const NUM_UNIT_RE_F2 = /(-?\d+(?:\.\d+)?)\s*([a-zA-ZΩ%℃]{1,4})/g
const FAMILY_MAP: Record<string, string> = {
  v: 'V', mv: 'V', kv: 'V', a: 'A', ma: 'A', ua: 'A',
  s: 'T', ms: 'T', us: 'T', min: 'T', h: 'T',
  '%': 'P', '℃': 'C', c: 'C', hz: 'F', khz: 'F', mhz: 'F',
  w: 'W', kw: 'W', m: 'L', mm: 'L', cm: 'L', km: 'L',
}

function numUnitFamilySet(v: unknown): Set<string> {
  let value = v
  if (isRecord(value)) value = `${pyStr(value.value ?? '')}${pyStr(value.unit ?? '')}`
  const s = pyStr(pyTruthy(value) ? value : '')
  const out = new Set<string>()
  for (const m of s.matchAll(NUM_UNIT_RE_F2)) {
    const num = m[1] ?? ''
    const unit = (m[2] ?? '').toLowerCase()
    out.add(`${num}\u0000${FAMILY_MAP[unit] ?? unit}`)
  }
  return out
}

function equivParamValue(a: unknown, b: unknown): boolean {
  const sa = numUnitFamilySet(a)
  const sb = numUnitFamilySet(b)
  if (sa.size === 0) return false
  if (sa.size !== sb.size) return false
  for (const x of sa) if (!sb.has(x)) return false
  return true
}

function mergeSameSection(entries: readonly JsonRecord[]): JsonRecord {
  const sortedEntries = [...entries].sort(
    (a, b) => toFloat(b.confidence ?? 0.5) - toFloat(a.confidence ?? 0.5),
  )
  const best: JsonRecord = { ...(sortedEntries[0] ?? {}) }
  const allSources = new Set<string>()
  const allSourceDicts: JsonRecord[] = []
  for (const e of entries) {
    const derived = e.derived_from ?? []
    if (Array.isArray(derived)) {
      for (const d of derived) {
        if (isRecord(d)) {
          const key = JSON.stringify([
            Object.hasOwn(d, 'file') ? d.file : '',
            Object.hasOwn(d, 'source_path') ? d.source_path : '',
            Object.hasOwn(d, 'section') ? d.section : '',
            Object.hasOwn(d, 'paragraph_id') ? d.paragraph_id : '',
          ])
          if (!allSources.has(key)) {
            allSources.add(key)
            allSourceDicts.push({
              file: Object.hasOwn(d, 'file') ? d.file : '',
              source_path: Object.hasOwn(d, 'source_path') ? d.source_path : '',
              version: Object.hasOwn(d, 'version') ? d.version : '',
              section: Object.hasOwn(d, 'section') ? d.section : '',
              section_title: Object.hasOwn(d, 'section_title') ? d.section_title : '',
              paragraph_id: Object.hasOwn(d, 'paragraph_id') ? d.paragraph_id : '',
            })
          }
        } else {
          const key = JSON.stringify([pyStr(d), '', '', ''])
          if (!allSources.has(key)) {
            allSources.add(key)
            allSourceDicts.push({ file: pyStr(d), source_path: '', section: '', paragraph_id: '' })
          }
        }
      }
    } else if (isRecord(derived)) {
      const key = JSON.stringify([
        Object.hasOwn(derived, 'file') ? derived.file : '',
        Object.hasOwn(derived, 'source_path') ? derived.source_path : '',
        Object.hasOwn(derived, 'section') ? derived.section : '',
        Object.hasOwn(derived, 'paragraph_id') ? derived.paragraph_id : '',
      ])
      if (!allSources.has(key)) {
        allSources.add(key)
        allSourceDicts.push({
          file: Object.hasOwn(derived, 'file') ? derived.file : '',
          source_path: Object.hasOwn(derived, 'source_path') ? derived.source_path : '',
          version: Object.hasOwn(derived, 'version') ? derived.version : '',
          section: Object.hasOwn(derived, 'section') ? derived.section : '',
          section_title: Object.hasOwn(derived, 'section_title') ? derived.section_title : '',
          paragraph_id: Object.hasOwn(derived, 'paragraph_id') ? derived.paragraph_id : '',
        })
      }
    }
  }
  best.derived_from = allSourceDicts.length === 1 ? allSourceDicts[0] : allSourceDicts

  const mergedParams: JsonRecord = {}
  for (const e of entries) {
    const params = e.params ?? {}
    if (isRecord(params)) {
      for (const [k, v] of Object.entries(params)) {
        if (!Object.hasOwn(mergedParams, k)) {
          mergedParams[k] = v
        } else if (isRecord(v) && isRecord(mergedParams[k])) {
          const a1 = isRecord(v) ? (v._authority ?? 'UNKNOWN') : 'UNKNOWN'
          const a2 = isRecord(mergedParams[k]) ? ((mergedParams[k])._authority ?? 'UNKNOWN') : 'UNKNOWN'
          if ((AUTHORITY_ORDER[pyStr(a1)] ?? 0) > (AUTHORITY_ORDER[pyStr(a2)] ?? 0)) {
            mergedParams[k] = v
          }
        }
      }
    }
  }
  best.params = mergedParams

  const allTags = new Set<unknown>()
  for (const e of entries) {
    const tags = e.tags ?? []
    if (Array.isArray(tags)) for (const t of tags) allTags.add(t)
  }
  best.tags = sortedStrings(allTags)
  best._dedup_status = 'dedup_merged'
  best._dedup_source_count = entries.length

  const mergedNotes: string[] = []
  for (const e of entries) {
    if (e === best) continue
    const st = pyStr(e.source_text ?? '').trim()
    const sd = pyStr(e.description ?? '').trim()
    if (st && !mergedNotes.includes(st)) mergedNotes.push(st)
    else if (sd && !mergedNotes.includes(sd)) mergedNotes.push(sd)
  }
  if (mergedNotes.length > 0) best._merged_sources = mergedNotes

  const sourceFiles = new Set<unknown>()
  for (const e of entries) {
    const df = e.derived_from ?? {}
    if (isRecord(df)) sourceFiles.add(Object.hasOwn(df, 'file') ? df.file : '')
    else if (Array.isArray(df)) {
      for (const d of df) {
        if (isRecord(d)) sourceFiles.add(Object.hasOwn(d, 'file') ? d.file : '')
      }
    }
  }
  best._cross_doc = sourceFiles.size > 1
  if (best._cross_doc) {
    best._cross_doc_sources = sortedStrings(sourceFiles)
    best.tags = sortedStrings(new Set([...asArray(best.tags), '[CROSS-DOC]']))
  }
  return best
}

function collapseToUnique(entries: readonly JsonRecord[], aid: string): JsonRecord {
  void aid
  const base = mergeSameSection(entries)
  const keyValues = new Map<string, Array<[unknown, JsonRecord]>>()
  for (const e of entries) {
    for (const [k, v] of Object.entries(asRecord(e.params))) {
      const list = keyValues.get(k) ?? []
      list.push([v, e])
      keyValues.set(k, list)
    }
  }
  const mergedParams: JsonRecord = {}
  let droppedEmpty = 0
  let mergedEquiv = 0
  for (const [k, vals] of keyValues) {
    const valsSorted = [...vals].sort((a, b) => paramAuthority(b[0]) - paramAuthority(a[0]))
    let primaryRaw = valsSorted[0]?.[0]
    if (isEmptyParamValue(primaryRaw)) {
      for (let i = 1; i < valsSorted.length; i += 1) {
        const v = valsSorted[i]?.[0]
        if (!isEmptyParamValue(v)) {
          primaryRaw = v
          break
        }
      }
    }
    const primary: JsonRecord = isRecord(primaryRaw) ? { ...primaryRaw } : { value: primaryRaw }
    const seen = new Set<string>([normParamValue(primaryRaw)])
    const alternatives: JsonRecord[] = []
    for (let i = 1; i < valsSorted.length; i += 1) {
      const item = valsSorted[i]
      if (item === undefined) continue
      const [v, e] = item
      if (isEmptyParamValue(v)) {
        droppedEmpty += 1
        continue
      }
      const nv = normParamValue(v)
      if (seen.has(nv)) continue
      if (equivParamValue(primaryRaw, v) || alternatives.some(a => equivParamValue(a, v))) {
        mergedEquiv += 1
        continue
      }
      seen.add(nv)
      const alt: JsonRecord = isRecord(v) ? { ...v } : { value: v }
      alt._from = e.temp_id ?? '?'
      alternatives.push(alt)
    }
    if (alternatives.length > 0) primary._value_alternatives = alternatives
    mergedParams[k] = primary
  }
  base.params = mergedParams
  base._merged_from_ids = entries.map(e => e.temp_id ?? '?')
  base._dedup_status = 'collapsed_to_unique'
  base._dedup_source_count = entries.length
  if (droppedEmpty > 0 || mergedEquiv > 0) {
    base._f3_noise_reduced = { empty_dropped: droppedEmpty, equiv_merged: mergedEquiv }
  }
  return base
}

function assertCollapseLossless(
  inputGroups: Record<string, JsonRecord[]>,
  mergedEntries: readonly JsonRecord[],
): JsonRecord[] {
  const mergedByAid = new Map<string, JsonRecord[]>()
  for (const e of mergedEntries) {
    const aid = pyStr(e.anchor_id || '')
    if (aid && aid !== 'UNMATCHED') {
      const list = mergedByAid.get(aid) ?? []
      list.push(e)
      mergedByAid.set(aid, list)
    }
  }
  const losses: JsonRecord[] = []
  const outValObjs = new Map<string, Map<string, unknown[]>>()
  for (const [aid, inEntries] of Object.entries(inputGroups)) {
    if (inEntries.length <= 1) continue
    const outs = mergedByAid.get(aid) ?? []
    if (outs.length !== 1) continue
    const out = outs[0] ?? {}
    const outVals = new Set<string>()
    let aidMap = outValObjs.get(aid)
    if (aidMap === undefined) {
      aidMap = new Map<string, unknown[]>()
      outValObjs.set(aid, aidMap)
    }
    for (const [k, v] of Object.entries(asRecord(out.params))) {
      const list = aidMap.get(k) ?? []
      aidMap.set(k, list)
      if (isRecord(v)) {
        list.push(v)
        const pv = normParamValue(v)
        if (pv) outVals.add(pv)
        for (const alt of asArray(v._value_alternatives)) {
          list.push(alt)
          const av = normParamValue(alt)
          if (av) outVals.add(av)
        }
      } else {
        list.push(v)
        const pv = normParamValue(v)
        if (pv) outVals.add(pv)
      }
    }
    for (const e of inEntries) {
      for (const [k, v] of Object.entries(asRecord(e.params))) {
        const iv = normParamValue(v)
        const candidates = outValObjs.get(aid)?.get(k) ?? []
        if (iv && !outVals.has(iv) && !candidates.some(ov => equivParamValue(v, ov))) {
          losses.push({
            anchor_id: aid,
            param: k,
            lost_value: iv.slice(0, 50),
            from: e.temp_id ?? '?',
          })
        }
      }
    }
  }
  return losses
}

function checkCrossBatchConsistency(
  mergedEntries: readonly JsonRecord[],
  unanchored: readonly JsonRecord[],
  threshold = 0.80,
): JsonRecord[] {
  const normText = (t: unknown): string => pyStr(t).replace(/\s+/g, '').replace(/[|:：=]/g, '').toLowerCase()
  const textOverlap = (t1: unknown, t2: unknown): number => {
    const n1 = normText(t1)
    const n2 = normText(t2)
    if (!n1 || !n2) return 0.0
    const bigrams = (s: string): Set<string> => {
      const chars = Array.from(s)
      const out = new Set<string>()
      for (let i = 0; i < chars.length - 1; i += 1) out.add(`${chars[i]}${chars[i + 1]}`)
      return out
    }
    const b1 = bigrams(n1)
    const b2 = bigrams(n2)
    if (b1.size === 0 || b2.size === 0) return 0.0
    let inter = 0
    for (const x of b1) if (b2.has(x)) inter += 1
    return inter / (b1.size + b2.size - inter)
  }
  const drift: JsonRecord[] = []
  const anchoredBaseline = mergedEntries.filter((ae) => {
    const fp = Object.hasOwn(ae, 'fingerprint') ? ae.fingerprint : ''
    return fp !== 'UNANCHORED' && fp !== '' && fp !== null && fp !== undefined
  })
  for (const ue of unanchored) {
    const ueText = pyStr(ue.source_text ?? '')
    if (!ueText) continue
    let bestSim = 0.0
    let bestAe: JsonRecord | null = null
    for (const ae of anchoredBaseline) {
      if (ae === ue) continue
      const aeText = pyStr(ae.source_text ?? '')
      if (!aeText) continue
      const sim = textOverlap(ueText, aeText)
      if (sim > bestSim) {
        bestSim = sim
        bestAe = ae
      }
    }
    if (bestSim >= threshold && bestAe !== null) {
      drift.push({
        unanchored_temp_id: ue.temp_id ?? '',
        anchored_fingerprint: Object.hasOwn(bestAe, 'fingerprint') ? bestAe.fingerprint : '',
        anchored_temp_id: bestAe.temp_id ?? '',
        similarity: pyRound(bestSim, 3),
        suggestion: `UNANCHORED 条目 '${pyStr(ue.title ?? '').slice(0, 60)}' `
          + `可能应归入 ${pyStr(Object.hasOwn(bestAe, 'fingerprint') ? bestAe.fingerprint : '')} `
          + `(source_text 相似度 ${bestSim.toFixed(2)})`,
      })
    }
  }
  return drift
}

function annotateAcContract(entry: JsonRecord): void {
  const params = entry.params ?? {}
  if (!isRecord(params)) return
  const mustCover: JsonRecord[] = []
  const shouldCover: JsonRecord[] = []
  for (const [k, v] of Object.entries(params)) {
    if (!isRecord(v)) continue
    const val = Object.hasOwn(v, 'value') ? v.value : ''
    const unit = Object.hasOwn(v, 'unit') ? v.unit : ''
    if (!pyTruthy(val)) continue
    if (pyTruthy(unit)) {
      mustCover.push({
        param: k,
        expected_value: pyStr(val),
        expected_unit: pyStr(unit),
        hint: `MUST mention '${pyStr(val)}${pyStr(unit)}' in acceptance criteria`,
      })
    } else if (pyLen(pyStr(val)) < 40) {
      shouldCover.push({
        param: k,
        expected_value: pyStr(val),
        hint: `SHOULD mention '${pyStr(val)}' in acceptance criteria`,
      })
    }
  }
  if (mustCover.length > 0 || shouldCover.length > 0) {
    entry._ac_contract = { must_cover: mustCover, should_cover: shouldCover }
  }
}

function guessTypeCode(entry: JsonRecord): string {
  const cat = pyStr(entry.unmatched_category || '').trim().toUpperCase()
  if (['F', 'P', 'H', 'M', 'T', 'R'].includes(cat)) return cat
  const fp = pyStr(entry.fingerprint ?? '')
  if (fp.startsWith('F:')) return 'F'
  if (fp.startsWith('P:')) return 'P'
  if (fp.startsWith('H:')) return 'H'
  if (fp.startsWith('M:')) return 'M'
  if (fp.startsWith('T:')) return 'T'
  if (fp.startsWith('R:')) return 'R'
  return 'F'
}

function writeMergedOutput(
  outPath: string,
  entries: JsonRecord[],
  idMap: Record<string, string>,
  extractCount: number,
  mergedCount: number,
  dedupLog: JsonRecord[],
  typeBreakdown: Record<string, number>,
  unmatchedCount: number,
  cwd = '.',
): void {
  const abs = resolve(cwd, outPath)
  mkdirSync(dirname(abs), { recursive: true })
  const output = {
    _meta: {
      generated_at: nowTs(),
      extract_count: extractCount,
      merged_count: mergedCount,
      dedup_count: dedupLog.length,
      unmatched_count: unmatchedCount,
      type_breakdown: typeBreakdown,
      dedup_log: dedupLog,
      id_map: idMap,
    },
    entries,
  }
  const jsonText = jsonDumps(output, 2)
  writeFileSync(abs, `# PRD Merged — ${nowTs()}\n\n${jsonText}\n`, 'utf8')
}

/**
 * Merge all partial extracts into `prd-merged.md` and optional drift report.
 * @param partialDir - directory of partial-extract files.
 * @param batchPlanPath - batch-plan.yaml path.
 * @param anchorTemplatesDir - anchor template directory.
 * @param productType - product form family.
 * @param outMerged - output prd-merged.md path.
 * @param outDrift - optional drift report path.
 * @param domainDupExemptions - adjudicated cross-domain duplicate exemptions.
 * @param cwd - workspace root.
 * @param outputLines - optional collector for printed output.
 * @returns merge drift payload.
 */
export function merge(
  partialDir: string,
  batchPlanPath: string,
  anchorTemplatesDir: string,
  productType: string,
  outMerged: string,
  outDrift: string | null = null,
  domainDupExemptions: readonly (readonly string[])[] | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const lines = outputLines ?? []
  const [anchorIdx] = loadAnchorTemplates(resolve(cwd, anchorTemplatesDir), productType)
  const plan = asRecord(loadYaml(readUtf8(resolve(cwd, batchPlanPath))))
  if (Object.keys(plan).length === 0 || !Object.hasOwn(plan, 'numbering')) {
    throw new Error('batch-plan.yaml 格式异常：缺少 numbering 段')
  }
  const partialAbs = resolve(cwd, partialDir)
  if (!existsSync(partialAbs) || !statSync(partialAbs).isDirectory()) {
    throw new Error(`partial 目录不存在：${partialDir}`)
  }
  const allEntries: JsonRecord[] = []
  const files = readdirSync(partialAbs)
    .filter(name => name.startsWith('partial-extract-') && name.endsWith('.md'))
    .sort(compareStrings)
  for (const name of files) {
    const full = join(partialAbs, name)
    let stat
    try {
      stat = statSync(full)
    } catch (_error) {
      continue
    }
    if (!stat.isFile()) continue
    const display = join(partialDir, name)
    const entries = loadPartialEntries(full)
    for (const e of entries) e._source_file = display
    allEntries.push(...entries)
  }
  const extractCount = allEntries.length
  if (extractCount === 0) throw new Error(`partial 目录无有效条目：${partialDir}`)

  const anchorGroups = new Map<string, JsonRecord[]>()
  for (const e of allEntries) {
    const aid = pyStr(e.anchor_id || '') || 'UNMATCHED'
    const group = anchorGroups.get(aid) ?? []
    group.push(e)
    anchorGroups.set(aid, group)
  }

  const mergedEntries: JsonRecord[] = []
  const dedupLog: JsonRecord[] = []
  const unmatched: JsonRecord[] = []
  const crossSourceConflicts: JsonRecord[] = []
  const semanticDivergences: JsonRecord[] = []

  for (const aid of [...anchorGroups.keys()].sort(compareStrings)) {
    const group = anchorGroups.get(aid) ?? []
    if (aid === 'UNMATCHED') {
      for (const e of group) {
        e._dedup_status = 'unmatched'
        const cat = pyStr(e.unmatched_category || '').trim().toUpperCase()
        if (['F', 'P', 'H', 'M', 'T', 'R'].includes(cat)) {
          if (e._type_code !== cat) {
            e._type_code = cat
            const tags = asArray(e.tags)
            e.tags = tags
            tags.push(`[U-CHECK: type_code 按 unmatched_category 修正 → ${cat}]`)
          }
        } else if (!pyTruthy(e._type_code)) {
          e._type_code = 'F'
        }
        unmatched.push(e)
      }
      continue
    }
    if (group.length === 1) {
      mergedEntries.push(group[0] ?? {})
      continue
    }
    const normTitle = (t: unknown): string => {
      const stripped = pyStr(t).replace(/[（(][^）)]*[)）]/g, '')
      return stripped.replace(/[\s\-_/:：,，。.()（）]+/g, '').toLowerCase()
    }
    const titleGroups = new Map<string, JsonRecord[]>()
    for (const e of group) {
      const nt = normTitle(e.title ?? '')
      const tg = titleGroups.get(nt) ?? []
      tg.push(e)
      titleGroups.set(nt, tg)
    }
    for (const tg of titleGroups.values()) {
      if (tg.length === 1) {
        mergedEntries.push(tg[0] ?? {})
        continue
      }
      const collapsed = collapseToUnique(tg, aid)
      const div = semanticDivergenceScore(tg)
      if (div !== null && div < SEMANTIC_DIVERGENCE_THRESHOLD) {
        collapsed._suspect_semantic_divergence = {
          min_pairwise_jaccard: pyRound(div, 3),
          source_count: tg.length,
          titles: tg.map(e => pyStr(e.title ?? '').slice(0, 50)),
        }
        semanticDivergences.push({
          anchor_id: aid,
          min_pairwise_jaccard: pyRound(div, 3),
          merged_from: tg.map(e => e.temp_id ?? '?'),
          titles: tg.map(e => pyStr(e.title ?? '').slice(0, 60)),
        })
      }
      mergedEntries.push(collapsed)
      const paramSignatures = new Set<string>()
      for (const e of tg) {
        const items = Object.entries(asRecord(e.params)).sort(([a], [b]) => compareStrings(a, b))
        paramSignatures.add(JSON.stringify(items))
      }
      if (paramSignatures.size > 1) {
        const allFiles = new Set<string>()
        for (const e of tg) {
          for (const f of entrySourceFiles(e)) allFiles.add(f)
        }
        const isCross = allFiles.size >= 2
        const pmap = new Map<string, Array<{ value: string; unit: string; source: string }>>()
        for (const e of tg) {
          const sf = sortedStrings(entrySourceFiles(e))
          const primarySf = sf[0] ?? '?'
          for (const [k, pv] of Object.entries(asRecord(e.params))) {
            let val: unknown
            let unit: unknown
            if (isRecord(pv)) {
              val = Object.hasOwn(pv, 'value') ? pv.value : ''
              unit = Object.hasOwn(pv, 'unit') ? pv.unit : ''
            } else {
              val = pv
              unit = ''
            }
            const list = pmap.get(pyStr(k)) ?? []
            list.push({ value: pyStr(val), unit: pyStr(unit), source: primarySf })
            pmap.set(pyStr(k), list)
          }
        }
        const genuine: string[] = []
        for (const [k, vs] of pmap) {
          if (new Set(vs.map(v => v.value)).size > 1) genuine.push(k)
        }
        const base = {
          anchor_id: aid,
          source_count: tg.length,
          merged_from: tg.map(e => e.temp_id ?? '?'),
          sources: sortedStrings(allFiles).slice(0, 4),
        }
        for (const k of genuine) {
          const seenValues = new Set<string>()
          const vals: Array<{ value: string; unit: string; source: string }> = []
          for (const v of pmap.get(k) ?? []) {
            if (seenValues.has(v.value)) continue
            seenValues.add(v.value)
            vals.push(v)
          }
          crossSourceConflicts.push({
            ...base,
            action: isCross ? 'CROSS-SOURCE-VALUE-CONFLICT' : 'SAME-SOURCE-VALUE-CONFLICT',
            conflict_kind: 'value_differs',
            param: k,
            values: vals,
            reason: '同锚点+同 param 跨源取值不同 → 按 priority_hint 取信（winner_value 必须来自 values 列表）',
          })
        }
        if (genuine.length === 0) {
          crossSourceConflicts.push({
            ...base,
            action: 'PARAM-SET-DIFFERS',
            conflict_kind: 'param_set_differs',
            param: '',
            values: [],
            reason: '同锚点多条【参数集不同】而非取值冲突（多 REQ 共享锚点的派生现象）→ 不适用 RESOLVE，应回到 anchor_dups/SPLIT 议题裁决',
          })
        }
      }
      dedupLog.push({
        anchor_id: aid,
        action: 'collapsed_to_unique',
        source_count: tg.length,
        merged_from: tg.map(e => e.temp_id ?? '?'),
        reason: `同锚点+同标题 ${tg.length} 条无损折叠为 1（严格唯一性）`,
      })
    }
  }

  const potentialDups: JsonRecord[] = []
  for (const aid of [...anchorGroups.keys()].sort(compareStrings)) {
    if (aid === 'UNMATCHED' || aid === '') continue
    const group = anchorGroups.get(aid) ?? []
    const titles: Array<[string, unknown]> = group.map(e => [pyStr(e.title ?? ''), e.temp_id ?? '?'])
    for (let i = 0; i < titles.length; i += 1) {
      for (let j = i + 1; j < titles.length; j += 1) {
        const sim = titleSimilarity(titles[i]?.[0] ?? '', titles[j]?.[0] ?? '')
        if (sim >= 0.999) continue
        if (sim >= 0.7) {
          const si = group[i]?.derived_from ?? {}
          const sj = group[j]?.derived_from ?? {}
          const secI = isRecord(si) ? normalizeSection(pyStr(si.section ?? '')) : ''
          const secJ = isRecord(sj) ? normalizeSection(pyStr(sj.section ?? '')) : ''
          if (secI !== secJ) {
            potentialDups.push({
              anchor_id: aid,
              title_1: titles[i]?.[0] ?? '',
              title_2: titles[j]?.[0] ?? '',
              temp_id_1: titles[i]?.[1] ?? '?',
              temp_id_2: titles[j]?.[1] ?? '?',
              similarity: pyRound(sim, 3),
              section_1: secI,
              section_2: secJ,
              action: 'POTENTIAL-DUP',
              reason: `标题相似度${pyPercent(sim, 1)} >= 70%, 不同来源节, 建议人工审核是否合并`,
            })
            for (const e of group) {
              const tid = e.temp_id
              if (tid === titles[i]?.[1] || tid === titles[j]?.[1]) {
                const pd = asArray(e._potential_dup_with)
                e._potential_dup_with = pd
                pd.push(tid === titles[i]?.[1] ? titles[j]?.[1] : titles[i]?.[1])
              }
            }
          }
        }
      }
    }
  }

  mergedEntries.push(...unmatched)
  const tDerivedLog = deriveTEntries(mergedEntries)
  for (const d of tDerivedLog) dedupLog.push(d)

  if (crossSourceConflicts.length > 0) {
    try {
      const gapPath = resolve(cwd, join(dirname(outMerged), 'gap_registry.json'))
      for (const cc of crossSourceConflicts) {
        const ccAid = pyStr(cc.anchor_id || '?')
        addGap({
          registryPath: gapPath,
          source: 'F3',
          title: `${pyStr(cc.action ?? 'CROSS-SOURCE-CONFLICT')}: ${ccAid}`,
          description: `同 anchor_id ${ccAid} `
            + `(${cc.action !== 'SAME-SOURCE-CONFLICT' ? '不同源文件取值不同' : '同源不同语义(同标题但 param 值不同)'})，`
            + `已折叠保备选（不丢值）。来源: ${pyStr(cc.sources ?? '')}。`
            + '需 ADL 裁决取信口径 / 拆分锚点（勿静默取一值）。',
          severity: 'P2',
          suggestion: '人工确认冲突取信口径并记录到 A.4 ADL；同源冲突建议人工编辑锚点模板拆分',
          relatedFingerprint: ccAid,
        })
      }
      lines.push(`  Gap->OI: ${crossSourceConflicts.length} CROSS-SOURCE conflicts written to gap_registry`)
    } catch (error) {
      lines.push(`  Gap->OI: cross-source gap write skipped (${errorMessage(error)})`)
    }
  }

  const crossTypeDups = crossTypeDupDetect(mergedEntries)
  if (crossTypeDups.length > 0) {
    try {
      const gapPath = resolve(cwd, join(dirname(outMerged), 'gap_registry.json'))
      for (const cd of crossTypeDups) {
        addGap({
          registryPath: gapPath,
          source: 'F4',
          title: `CROSS-TYPE-DUP: ${pyStr(cd.value)}${pyStr(cd.unit)}`,
          description: `同参数值 ${pyStr(cd.value)}${pyStr(cd.unit)} 跨类出现: ${pyRepr(cd.type_codes)}。`
            + '可能跨类重复（如 P 直流电压 vs H 电源硬件、防护 IPX6 跨 M/P/R）。'
            + `条目: ${pyRepr(cd.entries)}。需人工确认语义是否相同。`,
          severity: 'P3',
          suggestion: '确认跨类同参数语义相同→保留主类(P>H>R>T>M>F)其余引用；不同→保留独立勿合并。',
        })
      }
      lines.push(`  Gap->OI: ${crossTypeDups.length} cross-type dups written to gap_registry (advisory)`)
    } catch (error) {
      lines.push(`  Gap->OI: cross-type dup write skipped (${errorMessage(error)})`)
    }
  }

  const crossDomainDups = crossDomainDupDetect(mergedEntries, 0.7, domainDupExemptions)
  if (crossDomainDups.length > 0) {
    try {
      const gapPath = resolve(cwd, join(dirname(outMerged), 'gap_registry.json'))
      for (const cd of crossDomainDups) {
        addGap({
          registryPath: gapPath,
          source: 'MERGE',
          title: `DOMAIN-DUP: ${pyStr(cd.title_1).slice(0, 40)} ~ ${pyStr(cd.title_2).slice(0, 40)}`,
          description: `同 type ${pyStr(cd.type_code)} 跨域疑似重复（相似度 ${pyStr(cd.similarity)}）：`
            + `[${pyStr(cd.domain_1)}] ${pyStr(cd.req_1)} '${pyStr(cd.title_1).slice(0, 40)}' vs `
            + `[${pyStr(cd.domain_2)}] ${pyStr(cd.req_2)} '${pyStr(cd.title_2).slice(0, 40)}'。`
            + '域边界交叉章节可能合法双条目，人工定主从。',
          severity: 'P3',
          suggestion: '确认同义→保留主条目其余改引用（同 REQ-xxx）；合法双条目→加入 merge.domain_dup_exemptions 豁免',
        })
      }
      lines.push(`  Gap->OI: ${crossDomainDups.length} cross-domain dups written to gap_registry [W6]`)
    } catch (error) {
      lines.push(`  Gap->OI: W6 cross-domain gap write skipped (${errorMessage(error)})`)
    }
  }

  const crossTypeAbsorptions = crossTypeAbsorptionDetect(mergedEntries)
  if (crossTypeAbsorptions.length > 0) {
    try {
      const gapPath = resolve(cwd, join(dirname(outMerged), 'gap_registry.json'))
      for (const ca of crossTypeAbsorptions) {
        addGap({
          registryPath: gapPath,
          source: 'MERGE',
          title: `CROSS-TYPE-ABSORPTION: ${asArray(ca.type_codes).map(pyStr).join('/')}`,
          description: `同源文本跨 type 出现（${pyRepr(ca.type_codes)}）：${pyRepr(ca.titles)}。`
            + '疑似规格书参数表+功能清单双写被拆归两类（AGPS F/P 吸收模式）。'
            + '需 ADL 裁决：F/P 双条目互引 或 显式裁决单边。',
          severity: 'P2',
          suggestion: '人工确认双视角是否都需保留；F 功能语义缺失的单侧吸收由 golden set 断言（expect_type）另行拦截',
        })
      }
      lines.push(`  Gap->OI: ${crossTypeAbsorptions.length} cross-type absorptions written to gap_registry [W3]`)
    } catch (error) {
      lines.push(`  Gap->OI: W3 absorption gap write skipped (${errorMessage(error)})`)
    }
  }

  let annotatedCount = 0
  for (const e of mergedEntries) {
    if (!(pyStr(e.anchor_id || '') === 'UNMATCHED' || pyStr(e.anchor_id || '') === '')) {
      annotateAcContract(e)
      if (pyTruthy(asRecord(e._ac_contract).must_cover)) annotatedCount += 1
    }
  }
  if (annotatedCount > 0) {
    lines.push(`  [AC] AC contract: ${annotatedCount} entries annotated with must_cover params`)
  }

  const typedEntries = new Map<string, JsonRecord[]>()
  for (const e of mergedEntries) {
    const aid = pyStr(e.anchor_id || '') || 'UNMATCHED'
    const entry: JsonRecord = anchorIdx[aid] ?? {}
    const tc = pyStr(entry.type_code || '') || guessTypeCode(e)
    const domain = pyStr(entry.domain || '') || anchorDomain(aid) || 'UNKNOWN'
    e._type_code = tc
    e._domain = domain
    const list = typedEntries.get(tc) ?? []
    list.push(e)
    typedEntries.set(tc, list)
  }

  const formalEntries: JsonRecord[] = []
  const idMap: Record<string, string> = {}
  const domainSeq = new Map<string, number>()
  const typeOrder = ['F', 'P', 'H', 'M', 'T', 'R']
  for (const tc of typeOrder) {
    const tcEntries = [...(typedEntries.get(tc) ?? [])]
    tcEntries.sort((a, b) => compareStrings(pyStr(a._domain ?? ''), pyStr(b._domain ?? ''))
      || compareStrings(pyStr(a.temp_id ?? ''), pyStr(b.temp_id ?? '')))
    for (const e of tcEntries) {
      const dom = e._domain ?? 'UNK'
      const aid = pyStr(e.anchor_id || '')
      const domForId = !aid || aid === 'UNMATCHED' ? 'UNMATCHED' : pyStr(dom)
      const key = `${tc}:${domForId}`
      const seq = (domainSeq.get(key) ?? 0) + 1
      domainSeq.set(key, seq)
      const placeholderId = `MERGED-${tc}-${domForId}-${String(seq).padStart(3, '0')}`
      const tempId = Object.hasOwn(e, 'temp_id') ? pyStr(e.temp_id) : `TMP-${String(seq).padStart(3, '0')}`
      idMap[tempId] = placeholderId
      e.req_id = placeholderId
      formalEntries.push(e)
    }
  }

  writeMergedOutput(
    outMerged,
    formalEntries,
    idMap,
    extractCount,
    formalEntries.length,
    dedupLog,
    Object.fromEntries(typeOrder.map(tc => [tc, (typedEntries.get(tc) ?? []).length])),
    unmatched.length,
    cwd,
  )

  const inputGroups: Record<string, JsonRecord[]> = {}
  for (const [aid, es] of anchorGroups) {
    if (aid !== 'UNMATCHED' && aid !== '') inputGroups[aid] = es
  }
  const lossReport = assertCollapseLossless(inputGroups, formalEntries)
  if (lossReport.length > 0) {
    lines.push(`  [WARN][L1] 折叠丢失检测: ${lossReport.length} 个指标值未保留（应 0）: ${pyRepr(lossReport.slice(0, 3))}`)
  }
  const mergedByAidL3 = new Map<string, JsonRecord[]>()
  for (const e of formalEntries) {
    const aid = pyStr(e.anchor_id || '')
    if (aid && aid !== 'UNMATCHED') {
      const list = mergedByAidL3.get(aid) ?? []
      list.push(e)
      mergedByAidL3.set(aid, list)
    }
  }
  const anchorUniqueViolations: Record<string, number> = {}
  for (const [aid, es] of mergedByAidL3) {
    if (es.length > 1) anchorUniqueViolations[aid] = es.length
  }
  if (Object.keys(anchorUniqueViolations).length > 0) {
    lines.push(`  [INFO][L3] 严格唯一性: ${Object.keys(anchorUniqueViolations).length} 个锚点仍多 REQ（待人工拆分/重映射）`)
  }

  try {
    const gapPath = resolve(cwd, join(dirname(outMerged), 'gap_registry.json'))
    for (const [aid, cnt] of Object.entries(anchorUniqueViolations)
      .sort(([a], [b]) => compareStrings(a, b))) {
      addGap({
        registryPath: gapPath,
        source: 'MERGE',
        title: `ANCHOR-DUP: ${aid}`,
        description: `锚点唯一性违规：${aid} 对应 ${cnt} 个 REQ（OI-057/058 模式，同锚点多义）。`
          + '需人工裁决拆分或确认合并；裁决前 sign-off P3 计数不归零。',
        severity: 'P2',
        suggestion: '人工编辑锚点模板拆分粗粒度锚点（走 review 提交），或确认多条为同功能合并',
        relatedFingerprint: aid,
      })
    }
    for (const sd of semanticDivergences) {
      addGap({
        registryPath: gapPath,
        source: 'MERGE',
        title: `COLLAPSE-SEMANTIC-DIVERGENCE: ${pyStr(sd.anchor_id)}`,
        description: `同锚点+同归一化标题折叠但描述差异度 ${pyStr(sd.min_pairwise_jaccard)}`
          + ` < ${SEMANTIC_DIVERGENCE_THRESHOLD}（疑似同标题不同功能被吸收）。`
          + `标题: ${pyRepr(asArray(sd.titles).slice(0, 3))}。次要语义仅存 _merged_sources，未进正文。`,
        severity: 'P2',
        suggestion: '人工确认是否为不同功能；是则编辑锚点模板拆分（走 review 提交；N_BMS 多包/HEARTBEAT 3合1 模式）',
        relatedFingerprint: pyStr(sd.anchor_id || ''),
      })
    }
    if (Object.keys(anchorUniqueViolations).length > 0 || semanticDivergences.length > 0) {
      lines.push(`  Gap->OI: ${Object.keys(anchorUniqueViolations).length} ANCHOR-DUP + `
        + `${semanticDivergences.length} SEMANTIC-DIVERGENCE written to gap_registry [W2]`)
    }
  } catch (error) {
    lines.push(`  Gap->OI: W2 gap write skipped (${errorMessage(error)})`)
  }

  const dupResolutions = resolvePotentialDups(potentialDups, allEntries)
  const drift: JsonRecord = {
    extract_count: extractCount,
    merged_count: formalEntries.length,
    dedup_count: dedupLog.length,
    unmatched_count: unmatched.length,
    potential_dup_count: potentialDups.length,
    dup_auto_merge_count: dupResolutions.filter(r => r.verdict === 'auto_merge').length,
    dup_manual_review_count: dupResolutions.filter(r => r.verdict === 'manual_review').length,
    retention_rate: extractCount > 0 ? pyRound((formalEntries.length / extractCount) * 100, 1) : 0,
    dedup_log: dedupLog,
    potential_dups: potentialDups,
    dup_resolutions: dupResolutions,
    cross_source_conflicts: crossSourceConflicts,
    collapse_loss_report: lossReport,
    anchor_uniqueness_violations: anchorUniqueViolations,
    semantic_divergences: semanticDivergences,
    cross_domain_dups: crossDomainDups,
    cross_type_absorptions: crossTypeAbsorptions,
  }
  if (outDrift) {
    const driftAbs = resolve(cwd, outDrift)
    mkdirSync(dirname(driftAbs), { recursive: true })
    writeFileSync(driftAbs, dumpYaml(drift, { sortKeys: false }), 'utf8')
  }
  return drift
}

/** Alias of {@link normalizeSection} using the original script name. */
export const _normalize_section = normalizeSection

/** Alias of {@link titleSimilarity} using the original script name. */
export const _title_similarity = titleSimilarity

/** Alias of {@link semanticDivergenceScore} using the original script name. */
export const _semantic_divergence_score = semanticDivergenceScore

/** Alias of {@link resolvePotentialDups} using the original script name. */
export const resolve_potential_dups = resolvePotentialDups

/** Alias of {@link entrySourceFiles} using the original script name. */
export const _entry_source_files = entrySourceFiles

/** Alias of {@link isCrossSourceConflict} using the original script name. */
export const _is_cross_source_conflict = isCrossSourceConflict

/** Alias of {@link testNameKey} using the original script name. */
export const _test_name_key = testNameKey

/** Alias of {@link anchorDomain} using the original script name. */
export const _anchor_domain = anchorDomain

/** Alias of {@link crossTypeDupDetect} using the original script name. */
export const _cross_type_dup_detect = crossTypeDupDetect

/** Alias of {@link crossDomainDupDetect} using the original script name. */
export const _cross_domain_dup_detect = crossDomainDupDetect

/** Alias of {@link crossTypeAbsorptionDetect} using the original script name. */
export const _cross_type_absorption_detect = crossTypeAbsorptionDetect

/** Alias of {@link deriveTEntries} using the original script name. */
export const _derive_t_entries = deriveTEntries

/** Alias of {@link paramAuthority} using the original script name. */
export const _param_authority = paramAuthority

/** Alias of {@link normParamValue} using the original script name. */
export const _norm_param_value = normParamValue

/** Alias of {@link isEmptyParamValue} using the original script name. */
export const _is_empty_param_value = isEmptyParamValue

/** Alias of {@link numUnitFamilySet} using the original script name. */
export const _num_unit_family_set = numUnitFamilySet

/** Alias of {@link equivParamValue} using the original script name. */
export const _equiv_param_value = equivParamValue

/** Alias of {@link collapseToUnique} using the original script name. */
export const _collapse_to_unique = collapseToUnique

/** Alias of {@link assertCollapseLossless} using the original script name. */
export const _assert_collapse_lossless = assertCollapseLossless

/** Alias of {@link mergeSameSection} using the original script name. */
export const _merge_same_section = mergeSameSection

/** Alias of {@link checkCrossBatchConsistency} using the original script name. */
export const _check_cross_batch_consistency = checkCrossBatchConsistency

/** Alias of {@link annotateAcContract} using the original script name. */
export const _annotate_ac_contract = annotateAcContract

/** Alias of {@link guessTypeCode} using the original script name. */
export const _guess_type_code = guessTypeCode

/** Alias of {@link writeMergedOutput} using the original script name. */
export const _write_merged_output = writeMergedOutput
