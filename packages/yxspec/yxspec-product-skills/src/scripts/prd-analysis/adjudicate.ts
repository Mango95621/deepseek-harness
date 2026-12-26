/**
 * Merge semantic adjudication preparation and application: extract candidate
 * slices for AI decisions and apply MERGE/RESOLVE/SPLIT/ASSIGN decisions.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/adjudicate
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  pyStr,
  pyTruthy,
  rawDecodeJson,
  readUtf8,
  toFloat,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import { loadMergedEntries, normalize } from './source-loop.ts'

const DESC_MAX = 200
const PARAM_MAX = 8
const SAFE_ANCHOR_PREFIXES = ['UNMATCHED', 'UNANCHORED', 'PENDING']

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const ak = Object.keys(a)
    const bk = Object.keys(b)
    return ak.length === bk.length && ak.every(k => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]))
  }
  return Number.isNaN(a) && Number.isNaN(b)
}

function includeEqual(list: readonly unknown[], value: unknown): boolean {
  return list.some(item => jsonEqual(item, value))
}

function cloneJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null))
}

/**
 * Load merged entries from prd-merged.md.
 * @param path - merged document path.
 * @returns metadata and entries.
 */
export function loadMerged(path: string): [JsonRecord, JsonRecord[]] {
  return loadMergedEntries(path)
}

function loadDrift(driftPath: string | null): JsonRecord {
  if (!driftPath || !existsSync(driftPath)) return {}
  try {
    const d = loadYaml(readUtf8(driftPath))
    return isRecord(d) ? d : {}
  } catch (_error) {
    // Unreadable drift reports degrade to an empty table.
    return {}
  }
}

function snippet(e: JsonRecord): JsonRecord {
  const params: JsonRecord = {}
  for (const [k, p] of Object.entries(asRecord(e.params))) {
    if (Object.keys(params).length >= PARAM_MAX) break
    if (isRecord(p)) {
      params[k] = {
        value: pyStr(p.value ?? '').slice(0, 60),
        unit: p.unit ?? '',
        source: p.source ?? '',
      }
    } else {
      params[k] = { value: pyStr(p).slice(0, 60) }
    }
  }
  let dfs: unknown = e.derived_from || []
  if (isRecord(dfs)) dfs = [dfs]
  const dfList = Array.isArray(dfs) ? dfs : []
  const dfSlim = dfList.slice(0, 3)
    .filter(isRecord)
    .map(d => ({
      file: pyStr(d.file ?? '').slice(0, 80),
      section: pyStr(d.section ?? '').slice(0, 40),
    }))
  return {
    req_id: e.req_id ?? '',
    temp_id: e.temp_id ?? '',
    anchor_id: e.anchor_id ?? '',
    title: pyStr(e.title ?? '').slice(0, 120),
    description: pyStr(e.description ?? '').slice(0, DESC_MAX),
    params,
    derived_from: dfSlim,
    tags: asArray(e.tags).slice(0, 4),
  }
}

function normDomain(typeCode: string, domain: string): string {
  const tc = pyStr(typeCode || '').trim().toUpperCase()
  const dom = pyStr(domain || '').trim().replace(/^:+|:+$/g, '')
  if (!dom) return ''
  if (dom.includes(':')) return tc === 'H' ? dom.toUpperCase() : dom
  if (/^\d{1,2}$/.test(dom) && tc) return `${tc}:${String(Number.parseInt(dom, 10)).padStart(2, '0')}`
  const m = /^([A-Z])0?(\d{1,2})$/.exec(dom)
  if (m !== null) return `${m[1] ?? ''}:${String(Number.parseInt(m[2] ?? '0', 10)).padStart(2, '0')}`
  return dom
}

function valueSig(e: JsonRecord): string[] {
  const sigs: string[] = []
  for (const p of Object.values(asRecord(e.params))) {
    if (isRecord(p) && p.source === 'extracted') {
      const v = pyStr(p.value || '')
      if (v) sigs.push(normalize(v))
    }
  }
  return sigs.sort()
}

function isFormal(e: JsonRecord): boolean {
  const aid = pyStr(e.anchor_id ?? '').toUpperCase()
  return pyTruthy(e.req_id) && !SAFE_ANCHOR_PREFIXES.some(p => aid.startsWith(p)) && Boolean(aid)
}

function domainAnchorCandidates(
  anchorIndexPath: string | null,
  normalizedDomain: string,
  limit = 10,
): JsonRecord[] {
  if (!normalizedDomain || !anchorIndexPath || !existsSync(anchorIndexPath)) return []
  let aidx: JsonRecord
  try {
    aidx = asRecord(JSON.parse(readUtf8(anchorIndexPath)))
  } catch (_error) {
    return []
  }
  let wantType = ''
  let want = normalizedDomain
  if (normalizedDomain.includes(':')) {
    const idx = normalizedDomain.indexOf(':')
    wantType = normalizedDomain.slice(0, idx)
    want = normalizedDomain.slice(idx + 1)
  }
  const out: JsonRecord[] = []
  const umbrellas: JsonRecord[] = []
  for (const [aid, infoRaw] of Object.entries(asRecord(aidx.entries))) {
    if (!isRecord(infoRaw)) continue
    if (pyStr(infoRaw.domain ?? '') !== want) continue
    if (wantType && pyStr(infoRaw.type_code ?? '') !== wantType) continue
    const item: JsonRecord = {
      anchor_id: aid,
      name: pyStr(infoRaw.name ?? '').slice(0, 60),
      keywords: asArray(infoRaw.keywords).slice(0, 5).map(pyStr),
    }
    if (pyTruthy(infoRaw.is_umbrella)) {
      umbrellas.push(item)
      continue
    }
    out.push(item)
    if (out.length >= limit) break
  }
  out.push(...umbrellas)
  return out
}

/**
 * Deterministically extract adjudication candidates with inline context.
 * @param mergedPath - prd-merged.md path.
 * @param outJson - candidate JSON output path.
 * @param unmatchedConfMin - minimum domain-judge confidence.
 * @param driftPath - optional merge drift report path.
 * @param anchorIndexPath - optional anchor_index.json path.
 * @param priorityHint - optional project adjudication priority hint.
 * @returns counts keyed by candidate slice.
 */
export function prepCandidates(
  mergedPath: string,
  outJson: string,
  unmatchedConfMin = 0.70,
  driftPath: string | null = null,
  anchorIndexPath: string | null = null,
  priorityHint = '',
): JsonRecord {
  const [, entries] = loadMerged(mergedPath)
  const byReq = new Map<string, JsonRecord>()
  const byTmp = new Map<string, JsonRecord>()
  for (const e of entries) {
    if (isRecord(e)) byReq.set(pyStr(e.req_id ?? ''), e)
  }
  for (const e of entries) {
    if (!isRecord(e)) continue
    const ids: unknown[] = []
    if (pyTruthy(e.temp_id)) ids.push(e.temp_id)
    ids.push(...asArray(e._merged_sources))
    for (const tid of ids) {
      if (pyTruthy(tid)) byTmp.set(pyStr(tid), e)
    }
  }

  const bySig: Record<string, string[]> = {}
  for (const e of entries) {
    if (!isFormal(e)) continue
    const sigs = valueSig(e)
    if (sigs.length >= 2) (bySig[sigs.join('|')] ??= []).push(pyStr(e.req_id ?? ''))
  }
  const crossAnchor: JsonRecord[] = []
  for (const ids of Object.values(bySig)) {
    if (ids.length < 2) continue
    const anchors = [...new Set(ids.map((id) => {
      const idx = id.lastIndexOf('-')
      return idx >= 0 ? id.slice(0, idx) : id
    }))].sort()
    if (anchors.length < 2) continue
    crossAnchor.push({
      req_ids: ids,
      anchor_ids: anchors,
      entry_snippets: ids.filter(id => byReq.has(id)).map(id => snippet(byReq.get(id) ?? {})),
    })
  }

  const diverged: JsonRecord[] = []
  for (const e of entries) {
    if (isRecord(e) && pyTruthy(e._suspect_semantic_divergence)) {
      diverged.push({
        req_id: e.req_id ?? '',
        anchor_id: e.anchor_id ?? '',
        titles: e._merged_titles || [],
        entry_snippet: snippet(e),
        merged_sources: asArray(e._merged_sources).slice(0, 6).map(s => pyStr(s).slice(0, 120)),
      })
    }
  }

  const highConf: JsonRecord[] = []
  const judgeDir = join(dirname(mergedPath), 'domain_judge_results')
  if (existsSync(judgeDir) && statSync(judgeDir).isDirectory()) {
    for (const f of readdirSync(judgeDir).sort()) {
      let arrRaw: unknown
      try {
        arrRaw = JSON.parse(readUtf8(join(judgeDir, f)))
      } catch (_error) {
        continue
      }
      let items: unknown[]
      if (isRecord(arrRaw)) {
        const results = arrRaw.results
        const entriesField = arrRaw.entries
        items = Array.isArray(results) && results.length > 0
          ? results
          : Array.isArray(entriesField) ? entriesField : []
      } else {
        items = Array.isArray(arrRaw) ? arrRaw : []
      }
      for (const itRaw of items) {
        const it = asRecord(itRaw)
        const conf = toFloat(it.confidence || it.domain_confidence || 0)
        const domRaw = pyStr(it.suggested_domain || '')
        if (conf < unmatchedConfMin || domRaw === 'UNKNOWN' || !domRaw) continue
        const norm = normDomain(pyStr(it.domain_type_code ?? ''), domRaw)
        const e = byTmp.get(pyStr(it.entry_id ?? ''))
        highConf.push({
          entry_id: it.entry_id ?? null,
          req_id: e?.req_id ?? '',
          suggested_domain: domRaw,
          normalized_domain: norm,
          confidence: conf,
          judge_reason: pyStr(it.reason ?? '').slice(0, 160),
          entry_snippet: e ? snippet(e) : null,
          domain_anchor_candidates: domainAnchorCandidates(anchorIndexPath, norm),
        })
      }
    }
  }

  const drift = loadDrift(driftPath || join(dirname(mergedPath), 'merge-drift-report.md'))
  const manualReview: JsonRecord[] = []
  const autoMerge: JsonRecord[] = []
  for (const rRaw of asArray(drift.dup_resolutions)) {
    if (!isRecord(rRaw)) continue
    const r = rRaw
    const t1 = pyStr(r.temp_id_1 ?? '')
    const t2 = pyStr(r.temp_id_2 ?? '')
    const e1 = byTmp.get(t1)
    const e2 = byTmp.get(t2)
    const sourceFiles = new Set<string>()
    for (const e of [e1, e2]) {
      if (!e) continue
      const df = e.derived_from
      if (Array.isArray(df)) {
        const first = df.length > 0 ? asRecord(df[0]).file ?? '' : ''
        sourceFiles.add(df.length === 0 ? '[]' : pyStr(first))
      } else {
        sourceFiles.add('')
      }
    }
    const base: JsonRecord = {
      temp_id_1: t1,
      temp_id_2: t2,
      req_id_1: e1?.req_id ?? '',
      req_id_2: e2?.req_id ?? '',
      title_similarity: pyTruthy(r.title_similarity) ? r.title_similarity : (r.similarity ?? null),
      desc_jaccard: r.desc_jaccard ?? null,
      verdict: r.verdict ?? null,
      confidence: r.confidence ?? null,
      entry_snippets: [e1 ? snippet(e1) : null, e2 ? snippet(e2) : null].filter((s): s is JsonRecord => s !== null),
      source_files: [...sourceFiles].sort(),
    }
    if (r.verdict === 'auto_merge') autoMerge.push(base)
    else if (r.verdict === 'manual_review') manualReview.push(base)
  }

  const byAnchor = new Map<string, JsonRecord[]>()
  for (const e of entries) {
    if (!isFormal(e)) continue
    const aid = pyStr(e.anchor_id ?? '')
    const group = byAnchor.get(aid) ?? []
    group.push(e)
    byAnchor.set(aid, group)
  }
  const anchorDups: JsonRecord[] = [...byAnchor.entries()]
    .filter(([, group]) => group.length >= 2)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([aid, group]) => ({
      anchor_id: aid,
      req_ids: group.map(e => e.req_id ?? ''),
      count: group.length,
      entry_snippets: group.slice(0, 8).map(snippet),
    }))

  const crossSource: JsonRecord[] = []
  for (const ccRaw of asArray(drift.cross_source_conflicts)) {
    if (!isRecord(ccRaw)) continue
    const cc: JsonRecord = { ...ccRaw }
    const valsRaw = pyTruthy(cc.values) ? cc.values : (pyTruthy(cc.entries) ? cc.entries : [])
    if (Array.isArray(valsRaw)) {
      cc.values = valsRaw.slice(0, 6).map(v => (isRecord(v) ? v : { value: pyStr(v).slice(0, 60) }))
    }
    crossSource.push(cc)
  }
  const crossDomain = asArray(drift.cross_domain_dups).filter(isRecord)

  const out: JsonRecord = {
    cross_anchor_same_values: crossAnchor,
    semantic_divergence_groups: diverged,
    unmatched_high_confidence: highConf,
    manual_review_dups: manualReview,
    auto_merge_dups: autoMerge,
    anchor_dups: anchorDups,
    cross_source_conflicts: crossSource,
    cross_domain_dups: crossDomain,
    counts: {
      cross_anchor: crossAnchor.length,
      divergence: diverged.length,
      unmatched_high: highConf.length,
      manual_review: manualReview.length,
      auto_merge: autoMerge.length,
      anchor_dups: anchorDups.length,
      anchor_dup_entries: anchorDups.reduce((acc, a) => acc + Number(a.count ?? 0), 0),
      cross_source: crossSource.length,
      cross_domain: crossDomain.length,
    },
    adjudication_priority_hint: priorityHint
      || '法规 > 客户规格 > 协议 > 企标 > 基线；通信时序以协议为准；OTA/安全取保守值',
  }
  mkdirSync(dirname(outJson), { recursive: true })
  writeFileSync(outJson, jsonDumps(out, 1), 'utf8')
  return { ...asRecord(out.counts) }
}

function mergeInto(
  winner: JsonRecord,
  loser: JsonRecord,
  tag = '[RESOLVED: adjudication-merge]',
): void {
  const lid = pyStr(loser.temp_id || loser.req_id || '')
  if (lid) {
    const mf = asArray(winner._merged_from_ids)
    winner._merged_from_ids = mf
    if (!mf.includes(lid)) mf.push(lid)
  }
  for (const [k, p] of Object.entries(asRecord(loser.params))) {
    const wp = asRecord(winner.params)[k]
    if (wp === undefined || wp === null) {
      const wparams = asRecord(winner.params)
      winner.params = wparams
      wparams[k] = p
      continue
    }
    if (isRecord(wp) && isRecord(p)) {
      if (pyStr(wp.value) !== pyStr(p.value)) {
        const alts = asArray(wp._value_alternatives)
        wp._value_alternatives = alts
        const alt = { value: p.value ?? null, _from: lid }
        if (pyTruthy(p.unit) && !pyTruthy(wp.unit)) wp.unit = p.unit
        if (!includeEqual(alts, alt)) alts.push(alt)
      }
    } else if (pyStr(wp) !== pyStr(p)) {
      if (isRecord(wp)) {
        const alts = asArray(wp._value_alternatives)
        wp._value_alternatives = alts
        const alt = { value: p, _from: lid }
        if (!includeEqual(alts, alt)) alts.push(alt)
      }
    }
  }
  for (const fld of ['description', 'acceptance_criteria']) {
    const lv = pyStr(loser[fld] ?? '').trim()
    const wv = pyStr(winner[fld] ?? '').trim()
    if (lv && lv !== wv) {
      const oi = asArray(winner.open_issues)
      winner.open_issues = oi
      const rec = {
        oi_id: `OI-MERGE-${lid}-${fld}`,
        reason: `MERGE 吸收 ${lid} 的 ${fld} 语义差异（U-07 无损留痕）`,
        loser_text: lv.slice(0, 200),
      }
      if (!includeEqual(oi, rec)) oi.push(rec)
    }
  }
  const wdf = winner.derived_from
  const ldf = loser.derived_from
  if (Array.isArray(wdf) && Array.isArray(ldf)) {
    for (const d of ldf) {
      if (!includeEqual(wdf, d)) wdf.push(d)
    }
  } else if (isRecord(wdf) && isRecord(ldf)) {
    winner.derived_from = [wdf, ldf]
  }
  const tags = asArray(winner.tags)
  winner.tags = tags
  tags.push(tag)
}

function splitAllocSeq(
  origin: JsonRecord,
  subIndex: number,
  byRid: Map<string, JsonRecord>,
  usedBySplit: Set<number> | null = null,
): string {
  const rid = pyStr(origin.req_id ?? '')
  const m = /^(REQ-[FPHMTR]-(\d{2}))(\d{4})$/.exec(rid)
  if (m === null) return subIndex ? `${rid}-N${subIndex + 1}` : rid
  if (subIndex === 0) return rid
  const prefix = m[1] ?? ''
  const fc = m[2] ?? ''
  const seq = Number.parseInt(m[3] ?? '0', 10)
  const taken = new Set<number>(usedBySplit ?? [])
  taken.delete(seq)
  for (const known of byRid.keys()) {
    const km = /^REQ-[FPHMTR]-(\d{2})(\d{4})$/.exec(known)
    if (km !== null && km[1] === fc) taken.add(Number.parseInt(km[2] ?? '0', 10))
  }
  let cand = seq
  while (taken.has(cand)) cand += 1
  return `${prefix}${String(cand).padStart(4, '0')}`
}

function removeEntry(entries: JsonRecord[], target: JsonRecord): void {
  const idx = entries.indexOf(target)
  if (idx >= 0) entries.splice(idx, 1)
}

/**
 * Apply an AI adjudication decision JSON to the merged document.
 * @param mergedPath - input prd-merged.md path.
 * @param adjudicationJson - decisions JSON path.
 * @param outMerged - output merged path.
 * @param outAudit - output audit JSON path.
 * @param prepJson - optional prep candidate JSON for auto-merge execution.
 * @param autoApplyDups - whether to execute auto_merge_dups pairs directly.
 * @returns applied counts, audit length, and remaining entry count.
 */
export function applyAdjudication(
  mergedPath: string,
  adjudicationJson: string,
  outMerged: string,
  outAudit: string,
  prepJson: string | null = null,
  autoApplyDups = true,
): JsonRecord {
  const [, entries] = loadMerged(mergedPath)
  const byRid = new Map<string, JsonRecord>()
  for (const e of entries) byRid.set(pyStr(e.req_id ?? ''), e)
  const byTmp = new Map<string, JsonRecord>()
  for (const e of entries) {
    if (isRecord(e) && pyTruthy(e.temp_id)) byTmp.set(pyStr(e.temp_id), e)
  }

  const aidxMap: Record<string, JsonRecord> = {}
  const aidxPath = join(dirname(mergedPath), 'anchor_index.json')
  if (existsSync(aidxPath)) {
    try {
      const parsed = asRecord(JSON.parse(readUtf8(aidxPath)))
      for (const [aid, info] of Object.entries(asRecord(parsed.entries))) {
        if (isRecord(info)) aidxMap[aid] = info
      }
    } catch (_error) {
      // Missing or invalid anchor index leaves rehoming disabled.
      void _error
    }
  }
  const usedSeq = new Map<string, number>()

  const bucketMaxSeq = (tc: string, dom: string): number => {
    const pat = new RegExp(`^MERGED-${escapeRegExp(tc)}-${escapeRegExp(dom)}-(\\d{3})$`)
    let mx = 0
    for (const ent of entries) {
      const m = pat.exec(pyStr(ent.req_id ?? ''))
      if (m !== null) mx = Math.max(mx, Number.parseInt(m[1] ?? '0', 10))
    }
    return Math.max(mx, usedSeq.get(`${tc}:${dom}`) ?? 0)
  }

  const rehome = (e: JsonRecord, anchorId: string): string | null => {
    const info = aidxMap[anchorId]
    if (!info) return 'anchor-not-in-index'
    const tc = pyStr(info.type_code ?? '')
    const dom = pyStr(info.domain ?? '')
    if (!tc || !dom) return 'anchor-no-domain'
    e.anchor_id = anchorId
    e._type_code = tc
    e._domain = dom
    const nxt = bucketMaxSeq(tc, dom) + 1
    usedSeq.set(`${tc}:${dom}`, nxt)
    const oldRid = pyStr(e.req_id ?? '')
    e.req_id = `MERGED-${tc}-${dom}-${String(nxt).padStart(3, '0')}`
    const oldTags = asArray(e.tags)
    const newTags = oldTags.filter(t => t !== 'UNMATCHED'
      && !pyStr(t).startsWith('[U-CHECK')
      && !pyStr(t).startsWith('[ANCHOR-ASSIGNED'))
    e.tags = newTags
    newTags.push(`[REHOMED: ${anchorId} → ${tc}:${dom}]`)
    if (oldRid) byRid.delete(oldRid)
    byRid.set(pyStr(e.req_id), e)
    return null
  }

  const resolveTarget = (d: JsonRecord): JsonRecord | undefined => {
    for (const k of ['req_id', 'winner_req_id', 'loser_req_id']) {
      const v = pyStr(d[k] ?? '')
      const found = byRid.get(v)
      if (found !== undefined) return found
    }
    for (const k of ['req_id', 'winner_req_id', 'loser_req_id', 'temp_id']) {
      const v = pyStr(d[k] ?? '')
      const found = byTmp.get(v)
      if (found !== undefined) return found
    }
    return undefined
  }

  const applied: Record<string, number> = {
    MERGE: 0, RESOLVE: 0, KEEP_BOTH: 0, SPLIT: 0, ASSIGN_ANCHOR: 0, AUTO_MERGE: 0,
  }
  const audit: JsonRecord[] = []

  if (autoApplyDups && prepJson && existsSync(prepJson)) {
    let prep: JsonRecord = {}
    try {
      prep = asRecord(JSON.parse(readUtf8(prepJson)))
    } catch (_error) {
      prep = {}
    }
    for (const pairRaw of asArray(prep.auto_merge_dups)) {
      const pair = asRecord(pairRaw)
      const w = byRid.get(pyStr(pair.req_id_1 ?? '')) || byTmp.get(pyStr(pair.temp_id_1 ?? ''))
      const l = byRid.get(pyStr(pair.req_id_2 ?? '')) || byTmp.get(pyStr(pair.temp_id_2 ?? ''))
      const rec: JsonRecord = {
        decision: {
          action: 'AUTO_MERGE',
          pair: [pair.temp_id_1 ?? null, pair.temp_id_2 ?? null],
        },
        status: 'skipped',
      }
      try {
        if (w && l && w !== l) {
          mergeInto(w, l, '[RESOLVED: auto-merge dup_resolutions]')
          removeEntry(entries, l)
          applied.AUTO_MERGE = (applied.AUTO_MERGE ?? 0) + 1
          rec.status = 'applied'
        }
      } catch (ex) {
        rec.status = `error:${errorMessage(ex)}`
      }
      audit.push(rec)
    }
  }

  const decisions = asRecord(JSON.parse(readUtf8(adjudicationJson)))
  for (const dRaw of asArray(decisions.decisions)) {
    const d = asRecord(dRaw)
    const act = pyStr(d.action ?? '').toUpperCase()
    const rec: JsonRecord = { decision: d, status: 'skipped' }
    try {
      if (act === 'MERGE') {
        const winnerKey = pyStr(d.winner_req_id ?? '')
        const loserKey = pyStr(d.loser_req_id ?? '')
        const w = byRid.get(winnerKey) || byTmp.get(winnerKey)
        const l = byRid.get(loserKey) || byTmp.get(loserKey)
        if (w && l && w !== l) {
          mergeInto(w, l)
          removeEntry(entries, l)
          applied.MERGE = (applied.MERGE ?? 0) + 1
          rec.status = 'applied'
        }
      } else if (act === 'RESOLVE') {
        const e = resolveTarget(d)
        const pk = pyStr(d.param ?? '')
        const p = e ? asRecord(e.params)[pk] : undefined
        if (isRecord(p) && d.winner_value !== null && d.winner_value !== undefined) {
          const old = p.value
          p.value = d.winner_value
          const alts = asArray(p._value_alternatives)
          p._value_alternatives = alts
          if (pyTruthy(old) && old !== d.winner_value) alts.push(old)
          applied.RESOLVE = (applied.RESOLVE ?? 0) + 1
          rec.status = 'applied'
        }
      } else if (act === 'KEEP_BOTH' || act === 'CONFIRM') {
        const tgtRaw = pyTruthy(d.req_ids)
          ? d.req_ids
          : (pyTruthy(d.req_id) ? [d.req_id] : [])
        const tgt = Array.isArray(tgtRaw) ? tgtRaw : Array.from(String(tgtRaw))
        for (const rid of tgt) {
          const e = byRid.get(pyStr(rid)) || byTmp.get(pyStr(rid))
          if (e !== undefined) {
            const tags = asArray(e.tags)
            e.tags = tags
            tags.push('[ADJUDICATED: keep-both/confirm]')
          }
        }
        applied.KEEP_BOTH = (applied.KEEP_BOTH ?? 0) + 1
        rec.status = 'applied'
      } else if (act === 'SPLIT') {
        const e = resolveTarget(d)
        if (e) {
          const subs = asArray(d.sub_entries)
          const bad: number[] = []
          subs.forEach((subRaw, index) => {
            const sub = asRecord(subRaw)
            if (!(pyStr(sub.description ?? '').trim() && pyStr(sub.acceptance_criteria ?? '').trim())) {
              bad.push(index)
            }
          })
          if (bad.length > 0) {
            rec.status = 'rejected-sub-entry-incomplete:'
              + `sub_entries[${bad.join(',')}] 缺独立 description/`
              + 'acceptance_criteria——禁止机械复制原条目（U-05），请 merge-judge '
              + '补全子条目语义或改判 KEEP_BOTH；已登记 OI'
            const oi = asArray(e.open_issues)
            e.open_issues = oi
            oi.push({
              oi_id: `OI-SPLIT-REJECTED-${pyStr(d.req_id ?? '?')}`,
              reason: 'SPLIT 被拒：子条目缺独立语义（U-05 防深拷贝损坏）',
              action: 'merge-judge 补全或改判 KEEP_BOTH',
            })
          } else {
            const usedBySplit = new Set<number>()
            subs.forEach((subRaw, i) => {
              const sub = asRecord(subRaw)
              const ne = cloneJson(e) as JsonRecord
              ne.req_id = splitAllocSeq(e, i, byRid, usedBySplit)
              const m = /^REQ-[FPHMTR]-(\d{2})(\d{4})$/.exec(pyStr(ne.req_id))
              if (m !== null) usedBySplit.add(Number.parseInt(m[2] ?? '0', 10))
              ne.title = pyTruthy(sub.title) ? sub.title : (e.title ?? null)
              ne.description = pyStr(sub.description ?? '').trim()
              ne.acceptance_criteria = pyStr(sub.acceptance_criteria ?? '').trim()
              if (pyTruthy(sub.params)) ne.params = sub.params
              const tags = asArray(ne.tags)
              ne.tags = tags
              tags.push('[SPLIT: adjudication]')
              ne.derived_from = cloneJson(e.derived_from)
              entries.push(ne)
            })
            const removeOrigin = Object.hasOwn(d, 'remove_origin') ? pyTruthy(d.remove_origin) : true
            if (removeOrigin) removeEntry(entries, e)
            applied.SPLIT = (applied.SPLIT ?? 0) + 1
            rec.status = 'applied'
          }
        }
      } else if (act === 'ASSIGN_ANCHOR') {
        const e = resolveTarget(d)
        if (e && pyTruthy(d.anchor_id)) {
          const err = rehome(e, pyStr(d.anchor_id))
          if (err !== null) rec.status = `rehome-skipped:${err}`
          else {
            applied.ASSIGN_ANCHOR = (applied.ASSIGN_ANCHOR ?? 0) + 1
            rec.status = 'applied'
          }
        }
      }
    } catch (ex) {
      rec.status = `error:${errorMessage(ex)}`
    }
    audit.push(rec)
  }

  const text = readUtf8(mergedPath)
  const i = text.indexOf('{')
  const [objRaw, end] = rawDecodeJson(text, i)
  const obj = asRecord(objRaw)
  obj.entries = entries
  const meta = asRecord(obj._meta)
  obj._meta = meta
  meta.adjudication_applied = applied
  const newText = text.slice(0, i) + jsonDumps(obj, 2) + text.slice(end)
  mkdirSync(dirname(outMerged), { recursive: true })
  writeFileSync(outMerged, newText, 'utf8')
  mkdirSync(dirname(outAudit), { recursive: true })
  writeFileSync(outAudit, jsonDumps({ applied, audit }, 1), 'utf8')
  return {
    applied,
    total_decisions: audit.length,
    entries_after: entries.length,
  }
}

/** Alias of {@link prepCandidates} using the original script name. */
export const prep_candidates = prepCandidates

/** Alias of {@link applyAdjudication} using the original script name. */
export const apply_adjudication = applyAdjudication

/** Alias of {@link mergeInto} using the original script name. */
export const _merge_into = mergeInto

/** Alias of {@link splitAllocSeq} using the original script name. */
export const _split_alloc_seq = splitAllocSeq

/** Alias of {@link normDomain} using the original script name. */
export const _norm_domain = normDomain

/** Alias of {@link snippet} using the original script name. */
export const _snippet = snippet

/** Alias of {@link loadMerged} using the original script name. */
export const load_merged = loadMerged
