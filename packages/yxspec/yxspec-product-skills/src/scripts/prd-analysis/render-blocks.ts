/**
 * Deterministic markdown table rendering for PRD body sections and NFR
 * chapters, plus parameter label/unit translation helpers.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/render-blocks
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import { F_DOMAIN_NAMES, sortFDomains } from './domains.ts'

/** Functional-section table header (7 columns). */
export const F_HEADER_7COL = '| REQ-ID | 名称 | 描述 | 优先级 | 验收准则 | 来源 | 知识库ID |'

/** Functional-section table separator. */
export const F_SEP_7COL = '|---|---|---|:---:|---|---|---|'

/** NFR-section table header (7 columns). */
export const NFR_HEADER_7COL = '| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 | 知识库ID |'

/** NFR-section table separator. */
export const NFR_SEP_7COL = '|---|---|---|:---:|---|---|---|'

/** Prefix used for source hyperlinks. */
export const SOURCE_PREFIX = '../../inputs/'

/** Placeholder shown when no knowledge-base id exists. */
export const KB_DASH = '—'

/** NFR chapters: type code, chapter number, and chapter title. */
export const NFR_CHAPTERS: ReadonlyArray<readonly [string, number, string]> = [
  ['P', 4, '性能需求 — P类'],
  ['H', 5, '硬件需求 — H类'],
  ['M', 6, '结构需求 — M类'],
  ['T', 7, '试验验证 — T类'],
  ['R', 8, '法规认证 — R类'],
]

/** Parameter Chinese-translation dictionary filename. */
export const PARAM_ZH_MAP_FILENAME = 'slot-param-zh-map.yaml'

/** Four-section translation dictionary loaded from anchor templates. */
export interface ParamZhMap {
  params: Record<string, string>
  tokens: Record<string, string>
  qualifiers: Record<string, string>
  units: Record<string, string>
}

/** Per-anchor spec/AC template map. */
export type SpecTplMap = Record<string, { spec_value_tpl: string; acceptance_tpl: string }>

function entryAnchor(e: JsonRecord): string {
  return pyStr(e.anchor_id || e.fingerprint || '').trim()
}

function normalizeDerivedFrom(e: JsonRecord): JsonRecord[] {
  const df = e.derived_from
  if (isRecord(df)) return [df]
  if (Array.isArray(df)) return df.filter(isRecord)
  return []
}

function sourceLink(e: JsonRecord): string {
  const parts: string[] = []
  for (const d of normalizeDerivedFrom(e)) {
    const fileRaw = d.file || d.file_name || ''
    const fileName = pyStr(fileRaw)
    const sp = pyStr(d.source_path || '')
    const sec = pyStr(d.section || '').replace(/^§+/, '').trim()
    const partialFile = Boolean(fileName)
      && (fileName.includes('partial-extract') || /[\\/]partial[\\/]/.test(fileName))
    const derivedSp = Boolean(sp) && (sp.toLowerCase().includes('derived from') || !/[\\/]/.test(sp))
    if (partialFile || derivedSp) {
      let realFname = partialFile
        ? fileName.replace(/^.*partial-extract-\d+-?/, '')
        : fileName
      realFname = realFname ? realFname.replaceAll('\\', '/').split('/').at(-1) ?? '' : (fileName || '未知')
      const dm = /derived\s+from\s+(\S+)/i.exec(sp.trim())
      let deriv: string
      if (dm !== null) deriv = `派生自 ${dm[1] ?? ''}`
      else deriv = derivedSp ? sp : '派生条目'
      const label = sec ? `${realFname} §${sec}` : realFname
      parts.push(`${label}（${deriv}）`)
      continue
    }
    if (!sp) {
      parts.push(fileName ? `[SOURCE-PATH-PENDING]${fileName}` : '[SOURCE-PENDING]')
      continue
    }
    const pid = pyStr(d.paragraph_id || d.paragraph_ids || '').trim()
    const secPart = pid ? (sec ? `§${sec} ${pid}` : pid) : (sec ? `§${sec}` : '')
    const label = secPart ? `${fileName} ${secPart}`.trim() : fileName
    parts.push(`[${label}](${SOURCE_PREFIX}${sp})`)
  }
  const seen = new Set<string>()
  const uniq: string[] = []
  for (const p of parts) {
    if (!seen.has(p)) {
      seen.add(p)
      uniq.push(p)
    }
  }
  return uniq.length > 0 ? uniq.join(' + ') : '[SOURCE-PENDING]'
}

function formatParamConflicts(params: JsonRecord, paramZh: ParamZhMap | null = null): string {
  const notes: string[] = []
  for (const [k, vRaw] of Object.entries(params)) {
    if (!isRecord(vRaw)) continue
    const alts = asArray(vRaw._value_alternatives)
    if (alts.length === 0) continue
    const altVals: string[] = []
    for (const aRaw of alts) {
      if (!isRecord(aRaw)) continue
      const av = pyStr(aRaw.value ?? '')
      const au = pyStr(translateUnit(pyStr(aRaw.unit ?? ''), paramZh))
      altVals.push(au && !av.includes(au) ? `${av}${au}` : av)
    }
    if (altVals.length > 0) {
      const kZh = translateParam(k, paramZh) || k
      notes.push(`${kZh}备选${altVals.slice(0, 3).join('/')}`)
    }
  }
  return notes.length > 0 ? ` [CONFLICT: ${notes.join('; ')}]` : ''
}

/**
 * Build the parameter translation dictionary from the anchor template directory.
 * @param anchorTemplatesDir - anchor template directory.
 * @returns dictionary, or null when the map is absent or empty.
 */
export function buildParamZhMap(anchorTemplatesDir: string): ParamZhMap | null {
  if (!anchorTemplatesDir || !existsSync(anchorTemplatesDir) || !statSync(anchorTemplatesDir).isDirectory()) {
    return null
  }
  const mapPath = join(anchorTemplatesDir.replace(/[\\/]+$/, ''), PARAM_ZH_MAP_FILENAME)
  const zhMap: ParamZhMap = { params: {}, tokens: {}, qualifiers: {}, units: {} }
  if (existsSync(mapPath)) {
    try {
      const data = asRecord(loadYaml(readFileSync(mapPath, 'utf8')))
      for (const sec of ['params', 'tokens', 'qualifiers', 'units'] as const) {
        const v = data[sec]
        if (isRecord(v)) {
          zhMap[sec] = {}
          for (const [k, v2] of Object.entries(v)) zhMap[sec][k] = pyStr(v2)
        }
      }
    } catch (_error) {
      return null
    }
  }
  if (!(['params', 'tokens', 'qualifiers', 'units'] as const).some(k => Object.keys(zhMap[k]).length > 0)) return null
  return zhMap
}

/**
 * Translate an English parameter key to its Chinese label using exact entries,
 * suffix qualifiers, and token composition.
 * @param name - parameter key.
 * @param paramZh - translation dictionary.
 * @returns Chinese label, or null when no translation applies.
 */
export function translateParam(name: string, paramZh: ParamZhMap | null): string | null {
  if (!name || !paramZh) return null
  const exact = paramZh.params || {}
  if (Object.hasOwn(exact, name)) return exact[name] ?? null
  const toks = paramZh.tokens || {}
  const quals = paramZh.qualifiers || {}
  const parts = name.split('_')
  let suffix = ''
  while (parts.length > 1 && Object.hasOwn(quals, parts.at(-1) ?? '')) {
    const popped = parts.pop() ?? ''
    suffix = `（${quals[popped] ?? ''}）${suffix}`
  }
  const fieldRule = parts.length > 0 && parts[0] === 'field'
  const body = fieldRule ? parts.slice(1) : parts
  const zhParts = body.map(p => (Object.hasOwn(toks, p) ? toks[p] : undefined))
  if (body.length === 0 || zhParts.some(z => z === undefined)) return null
  const joined = zhParts.map(z => z ?? '').join('')
  if (fieldRule) return `${joined}字段${suffix}`
  return joined || suffix ? `${joined}${suffix}` : null
}

/**
 * Translate an English unit into Chinese when it is in the dictionary.
 * @param unit - unit text.
 * @param paramZh - translation dictionary.
 * @returns translated unit or the original text.
 */
export function translateUnit(unit: unknown, paramZh: ParamZhMap | null): unknown {
  if (!unit || typeof unit !== 'string' || !paramZh) return unit
  const units = paramZh.units || {}
  const key = unit.trim().toLowerCase()
  return Object.hasOwn(units, key) ? units[key] : unit
}

const AC_KEY_EQ_RE = /(?<![A-Za-z0-9_])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*=/g
const AC_UNIT_TAIL_RE = /(\d)\s?(seconds|minutes|hours|days|ms|us|bytes|bits)\b/g

function normalizeAcMachineKeys(ac: string, paramZh: ParamZhMap | null): string {
  if (!ac || !paramZh) return ac
  let text = ac.replace(AC_KEY_EQ_RE, (match, key: string) => {
    const zh = translateParam(key, paramZh)
    return zh ? `${zh}为` : match
  })
  text = text.replace(AC_UNIT_TAIL_RE, (_match, num: string, unit: string) => {
    return `${num}${pyStr(translateUnit(unit, paramZh))}`
  })
  return text
}

const DUP_CJK_UNIT_RE = /([\u4e00-\u9fa5])\1/g
const DUP_EN_UNIT_RE = /(?<![A-Za-z])(kHz|MHz|min|mm|cm|km|ms|us|dB|Hz|mV|mA|kV|kW|KB|MB|GB|V|A|W|K|k|h|s)\1(?![A-Za-z])/g

function collapseDupUnits(text: string): string {
  let out = text.replace(DUP_CJK_UNIT_RE, '$1')
  out = out.replace(DUP_EN_UNIT_RE, '$1')
  for (let i = 0; i < 2; i += 1) {
    out = out.replace(/([\u4e00-\u9fa5]{2,3})\1/g, '$1')
  }
  return out
}

function pyFormatStrict(template: string, values: Record<string, string>): string {
  let out = template.replace(/\{\{|\}\}/g, m => (m === '{{' ? '{' : '}'))
  out = out.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`missing placeholder: ${key}`)
    return values[key] ?? ''
  })
  return out
}

function renderParams(e: JsonRecord, specTplMap: SpecTplMap | null = null, paramZh: ParamZhMap | null = null): string {
  const params = e.params
  if (!isRecord(params) || Object.keys(params).length === 0) {
    return pyStr(e.description || '')
  }
  let rendered: string | null = null
  if (specTplMap && Object.keys(specTplMap).length > 0) {
    const fp = entryAnchor(e)
    const tpl = specTplMap[fp]?.spec_value_tpl ?? ''
    if (tpl) {
      try {
        const fill: Record<string, string> = {}
        for (const [k, v] of Object.entries(params)) {
          const val = isRecord(v) ? pyStr(v.value ?? '') : pyStr(v)
          const unit = isRecord(v) ? pyStr(v.unit ?? '') : ''
          fill[k] = unit && !val.includes(unit) ? `${val}${unit}` : val
        }
        let out = pyFormatStrict(tpl, fill)
        out = out.replace(/\{[^}]+\}/g, '').trim()
        out = collapseDupUnits(out)
        if (out) rendered = out
      } catch (_error) {
        // Template failures fall back to the default parameter dump.
        void _error
      }
    }
  }
  const dfKeys = ['derived_from_anchor', 'derived_from_fingerprint']
  if (rendered === null && dfKeys.some(k => Object.hasOwn(params, k))) {
    const dfKey = dfKeys.find(k => Object.hasOwn(params, k)) ?? ''
    const df = params[dfKey]
    const dfv = pyStr((isRecord(df) ? df.value : df) || '')
    const parts = [`由 ${dfv} 派生`.trim()]
    const rule = params.derivation_rule
    const rv = (isRecord(rule) ? rule.value : rule) || ''
    if (pyStr(rv).trim()) parts.push(`规则 ${pyStr(rv)}`)
    for (const [k, v] of Object.entries(params)) {
      if (dfKeys.includes(k) || k === 'derivation_rule') continue
      const val = isRecord(v) ? v.value : v
      if (!pyStr(val || '').trim()) continue
      if (k === 'standard_ref') parts.push(`引用标准 ${pyStr(val)}`)
      else parts.push(`${translateParam(k, paramZh) || k}: ${pyStr(val)}`)
    }
    rendered = parts.join('；')
  }
  if (rendered === null) {
    const segs: string[] = []
    for (const [k, v] of Object.entries(params)) {
      let val: string
      let unit: string
      if (isRecord(v)) {
        val = pyStr(v.value ?? '')
        unit = pyStr(v.unit ?? '')
      } else {
        val = pyStr(v)
        unit = ''
      }
      if (!val.trim()) continue
      const kZh = translateParam(k, paramZh) || k
      const txt = unit && !val.includes(unit) ? `${val}${unit}` : val
      segs.push(k === 'value' && val.length > 12 ? txt : `${kZh}: ${txt}`)
    }
    rendered = segs.join('；')
  }
  const conf = formatParamConflicts(params, paramZh)
  return conf ? rendered + conf : rendered
}

const TITLE_CLEAN_RE = /\[NEEDS\s+CLARIFICATION[^\]]*\]|\[NEEDS-QUANTIFICATION\]/g

function cleanTitle(e: JsonRecord): string {
  return pyStr(e.title || '').replace(TITLE_CLEAN_RE, '').trim()
}

function priorityLabel(e: JsonRecord): string {
  const raw = pyStr(e.priority || '')
  const p = raw.trim().toLowerCase()
  if (p === 'must') return 'MUST'
  if (p === 'should') return 'SHOULD'
  if (p === 'could') return 'COULD'
  return raw.toUpperCase() || 'MUST'
}

function enforceAcContract(
  e: JsonRecord,
  specTplMap: SpecTplMap | null = null,
  paramZh: ParamZhMap | null = null,
): string | null {
  let ac = pyStr(e.acceptance_criteria || '')
  if (!ac.trim() && specTplMap && Object.keys(specTplMap).length > 0) {
    const fp = entryAnchor(e)
    const atpl = specTplMap[fp]?.acceptance_tpl ?? ''
    if (atpl) {
      try {
        const fill: Record<string, string> = {}
        for (const [k, v] of Object.entries(asRecord(e.params))) {
          const val = isRecord(v) ? pyStr(v.value ?? '') : pyStr(v)
          const unit = isRecord(v) ? pyStr(v.unit ?? '') : ''
          fill[k] = unit && !val.includes(unit) ? `${val}${unit}` : val
        }
        const atpl2 = atpl.replace(/\{([^}]+)\}/g, (match: string, key: string): string => {
          return Object.hasOwn(fill, key) ? match : ''
        })
        let out = pyFormatStrict(atpl2, fill).trim()
        out = collapseDupUnits(out)
        if (out) ac = out
      } catch (_error) {
        // Template failures leave the original acceptance criteria untouched.
        void _error
      }
    }
  }
  const contractRaw = e._ac_contract
  const contract = isRecord(contractRaw) ? contractRaw : {}
  if (Object.keys(contract).length === 0) return normalizeAcMachineKeys(ac, paramZh)
  const mustCover = asArray(contract.must_cover).filter(isRecord)
  if (mustCover.length > 0 && !ac.trim() && mustCover.length >= 5) return null
  ac = normalizeAcMachineKeys(ac, paramZh)
  const acNorm = ac.replace(/\s/g, '')
  const extra: string[] = []
  for (const mc of mustCover) {
    const ev = pyStr(mc.expected_value ?? '')
    const eu = pyStr(mc.expected_unit ?? '')
    const target = (ev + eu).replace(/\s/g, '')
    if (!target) continue
    const targetZh = (ev + pyStr(translateUnit(eu, paramZh))).replace(/\s/g, '')
    if (!acNorm.includes(target) && !acNorm.includes(targetZh)) {
      const labelRaw = mc.param || mc.label || '参数'
      const label = pyStr(labelRaw)
      const zh = translateParam(label, paramZh)
      const euZh = pyStr(translateUnit(eu, paramZh))
      let euSuffix = ''
      if (eu && !ev.includes(eu) && !ev.includes(euZh)) euSuffix = euZh
      if (zh) extra.push(`验证${zh}为${ev}${euSuffix}`)
      else extra.push(`验证${label}=${ev}${euSuffix}`)
    }
  }
  if (extra.length > 0) {
    const joined = extra.join('；')
    return ac.trim() ? `${ac.replace(/[；;。. ]+$/, '')}；${joined}` : joined
  }
  return ac
}

function domainDisplayName(tc: string, dom: string, nameMap: Record<string, string>): string {
  if (dom === 'UNKNOWN' || dom === '_UNKNOWN' || dom === '') return '未锚定'
  if (tc === 'F') return Object.hasOwn(F_DOMAIN_NAMES, dom) ? (F_DOMAIN_NAMES[dom] ?? dom) : dom
  const key = `${tc}:${dom}`
  return Object.hasOwn(nameMap, key) ? (nameMap[key] ?? dom) : dom
}

function isUnanchored(e: JsonRecord): boolean {
  const fp = entryAnchor(e)
  return fp === 'UNANCHORED' || fp === 'UNMATCHED' || pyStr(e.req_id || '').includes('UNANCHORED')
}

function seqOf(reqId: string): number {
  const m = /(\d+)$/.exec(reqId || '')
  return m === null ? 0 : Number.parseInt(m[1] ?? '0', 10)
}

/**
 * Build the `(type_code, domain_code)` → Chinese display-name map from anchor_index.json.
 * @param anchorIndexPath - anchor_index.json path.
 * @returns display-name map keyed by `type:domain`.
 */
export function buildDomainNameMap(anchorIndexPath: string): Record<string, string> {
  const nameMap: Record<string, string> = {}
  if (anchorIndexPath && existsSync(anchorIndexPath)) {
    try {
      const idx = asRecord(JSON.parse(readFileSync(anchorIndexPath, 'utf8')))
      for (const dRaw of asArray(idx.domains)) {
        const d = asRecord(dRaw)
        const tc = pyStr(d.type_code ?? '')
        const dom = pyStr(d.domain_code ?? '')
        const nm = pyStr(d.domain_name ?? '')
        if ((tc === 'P' || tc === 'H' || tc === 'M' || tc === 'T' || tc === 'R')
          && dom && nm && nm !== dom) {
          nameMap[`${tc}:${dom}`] = nm
        }
      }
    } catch (_error) {
      // Unreadable index files leave the name map empty.
      void _error
    }
  }
  return nameMap
}

/**
 * Load per-anchor value/acceptance templates from anchor_index.json.
 * @param anchorIndexPath - anchor_index.json path.
 * @returns template map keyed by anchor id.
 */
export function buildSpecTplMap(anchorIndexPath: string): SpecTplMap {
  const tplMap: SpecTplMap = {}
  if (!anchorIndexPath || !existsSync(anchorIndexPath)) return tplMap
  let idx: JsonRecord
  try {
    idx = asRecord(JSON.parse(readFileSync(anchorIndexPath, 'utf8')))
  } catch (_error) {
    return tplMap
  }
  for (const [aid, infoRaw] of Object.entries(asRecord(idx.entries))) {
    if (!isRecord(infoRaw)) continue
    const sv = infoRaw.spec_value_tpl
    if (pyTruthy(sv)) {
      tplMap[aid] = {
        spec_value_tpl: pyStr(sv),
        acceptance_tpl: pyStr(infoRaw.acceptance_tpl ?? ''),
      }
    }
  }
  return tplMap
}

/**
 * Render the `## 3.2` functional-detail section.
 * @param mergedEntries - merged entry records.
 * @param includedDomains - optional active domain filter.
 * @param nameMap - NFR display-name map.
 * @param specTplMap - per-anchor templates.
 * @param paramZh - parameter translation dictionary.
 * @returns rendered markdown.
 */
export function renderSec32F(
  mergedEntries: readonly JsonRecord[],
  includedDomains: readonly string[] | null = null,
  nameMap: Record<string, string> | null = null,
  specTplMap: SpecTplMap | null = null,
  paramZh: ParamZhMap | null = null,
): string {
  const nm = nameMap ?? {}
  const fEntries = mergedEntries.filter(e => e._type_code === 'F' && !isUnanchored(e))
  const byDom = new Map<string, JsonRecord[]>()
  for (const e of fEntries) {
    const dom = pyStr(e._domain || '') || '_UNKNOWN'
    const bucket = byDom.get(dom) ?? []
    bucket.push(e)
    byDom.set(dom, bucket)
  }
  let orderedDoms = sortFDomains([...byDom.keys()])
  if (includedDomains && includedDomains.length > 0) {
    const inc = orderedDoms.filter(d => includedDomains.includes(d))
    orderedDoms = [...inc, ...orderedDoms.filter(d => !includedDomains.includes(d))]
  }
  const lines: string[] = ['## 3.2 功能详解', '']
  orderedDoms.forEach((dom, index) => {
    const entries = [...(byDom.get(dom) ?? [])].sort(
      (a, b) => seqOf(pyStr(a.req_id || '')) - seqOf(pyStr(b.req_id || '')),
    )
    lines.push(`### 3.2.${index + 1} ${domainDisplayName('F', dom, nm)}`)
    lines.push('')
    lines.push(F_HEADER_7COL)
    lines.push(F_SEP_7COL)
    for (const e of entries) {
      const ac = enforceAcContract(e, specTplMap, paramZh)
      if (ac === null) continue
      lines.push(`| ${pyStr(e.req_id ?? '')} | ${cleanTitle(e)} | ${pyStr(e.description || '')} | ${priorityLabel(e)} | ${ac} | ${sourceLink(e)} | ${KB_DASH} |`)
    }
    lines.push('')
  })
  return lines.join('\n')
}

/**
 * Render the `# 第4章`–`# 第8章` NFR sections.
 * @param mergedEntries - merged entry records.
 * @param nameMap - NFR display-name map.
 * @param specTplMap - per-anchor templates.
 * @param paramZh - parameter translation dictionary.
 * @returns rendered markdown.
 */
export function renderNfrSections(
  mergedEntries: readonly JsonRecord[],
  nameMap: Record<string, string>,
  specTplMap: SpecTplMap | null = null,
  paramZh: ParamZhMap | null = null,
): string {
  const lines: string[] = []
  for (const [tc, chNum, chTitle] of NFR_CHAPTERS) {
    const bucket = mergedEntries.filter(e => e._type_code === tc && !isUnanchored(e))
    lines.push(`# 第${chNum}章：${chTitle}`)
    lines.push('')
    if (bucket.length === 0) {
      lines.push('')
      continue
    }
    const byDom = new Map<string, JsonRecord[]>()
    for (const e of bucket) {
      const dom = pyStr(e._domain || '') || '_UNKNOWN'
      const items = byDom.get(dom) ?? []
      items.push(e)
      byDom.set(dom, items)
    }
    let j = 0
    for (const [dom, entriesRaw] of byDom) {
      j += 1
      const entries = [...entriesRaw].sort(
        (a, b) => seqOf(pyStr(a.req_id || '')) - seqOf(pyStr(b.req_id || '')),
      )
      lines.push(`### ${chNum}.${j} ${domainDisplayName(tc, dom, nameMap)}`)
      lines.push('')
      lines.push(NFR_HEADER_7COL)
      lines.push(NFR_SEP_7COL)
      for (const e of entries) {
        const ac = enforceAcContract(e, specTplMap, paramZh)
        if (ac === null) continue
        const title = cleanTitle(e)
        const params = renderParams(e, specTplMap, paramZh)
        lines.push(`| ${pyStr(e.req_id ?? '')} | ${title} | ${params} | ${priorityLabel(e)} | ${ac} | ${sourceLink(e)} | ${KB_DASH} |`)
      }
      lines.push('')
    }
  }
  return lines.join('\n')
}

/**
 * Render the `## A.7` regulation compliance matrix.
 * @param mergedEntries - merged entry records.
 * @param nameMap - unused display-name map kept for signature parity.
 * @returns rendered markdown.
 */
export function renderRComplianceMatrix(
  mergedEntries: readonly JsonRecord[],
  nameMap: Record<string, string> | null = null,
): string {
  void nameMap
  const rEntries = mergedEntries.filter(e => e._type_code === 'R' && !isUnanchored(e))
  const lines = [
    '## A.7 法规合规矩阵（R 类合规交叉引用）', '',
    '> **生成说明**：S6 确定性渲染 R 类（法规认证）需求的合规交叉引用，确保 R 类需求可见、不悬空（治 死法B）。REQ-R-* 与法规文档来源逐条对应。', '',
    '| REQ-ID | 合规需求 | 优先级 | 来源（法规/认证文档） |',
    '|:---|:---|:---:|:---|',
  ]
  if (rEntries.length === 0) {
    lines.push('| — |（本项目无 R 类法规需求）| — | — |')
  }
  for (const e of [...rEntries].sort(
    (a, b) => seqOf(pyStr(a.req_id || '')) - seqOf(pyStr(b.req_id || '')),
  )) {
    lines.push(`| ${pyStr(e.req_id ?? '')} | ${cleanTitle(e)} | ${priorityLabel(e)} | ${sourceLink(e)} |`)
  }
  lines.push('')
  return lines.join('\n')
}

/** Alias of {@link buildParamZhMap} using the original script name. */
export const build_param_zh_map = buildParamZhMap

/** Alias of {@link translateParam} using the original script name. */
export const translate_param = translateParam

/** Alias of {@link translateUnit} using the original script name. */
export const translate_unit = translateUnit

/** Alias of {@link renderSec32F} using the original script name. */
export const render_sec32_f = renderSec32F

/** Alias of {@link renderNfrSections} using the original script name. */
export const render_nfr_sections = renderNfrSections

/** Alias of {@link renderRComplianceMatrix} using the original script name. */
export const render_r_compliance_matrix = renderRComplianceMatrix

/** Alias of {@link buildDomainNameMap} using the original script name. */
export const build_domain_name_map = buildDomainNameMap

/** Alias of {@link buildSpecTplMap} using the original script name. */
export const build_spec_tpl_map = buildSpecTplMap

/** Exported internal helpers for focused tests. */
export const renderHelpers = {
  cleanTitle,
  sourceLink,
  renderParams,
  enforceAcContract,
  collapseDupUnits,
  normalizeAcMachineKeys,
  priorityLabel,
}
