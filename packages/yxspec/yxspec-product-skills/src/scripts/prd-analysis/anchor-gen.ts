/**
 * Deterministic anchor post-generation helpers: cluster pending entries,
 * validate AI decisions, allocate anchor ids, and apply overlay/backfill.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/anchor-gen
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  pyStr,
  pyTruthy,
  rawDecodeJson,
  readUtf8,
  toFloat,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml } from './yaml-io.ts'
import { loadMergedEntries, normalize } from './source-loop.ts'

const ID_RE = /^A-([FPHMTR])-(\d{2})-(\d{3})$/

/** Anchor id format pattern. */
export const ANCHOR_ID_RE = ID_RE

/** Similarity threshold for grouping pending entries into one cluster. */
export const SHINGLE_SIM_MIN = 0.34

function entryText(e: JsonRecord): string {
  const parts: string[] = [
    pyStr(e.title || ''),
    pyStr(e.description || ''),
  ]
  for (const pRaw of Object.values(asRecord(e.params))) {
    if (isRecord(pRaw)) parts.push(pyStr(pRaw.value || ''))
  }
  return normalize(parts.join(' '))
}

function shingles(text: string): Set<string> {
  const chars = Array.from(text)
  const out = new Set<string>()
  if (chars.length > 1) {
    for (let i = 0; i < chars.length - 1; i += 1) out.add(`${chars[i]}${chars[i + 1]}`)
  } else {
    out.add(text)
  }
  return out
}

function intersectionSize(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0
  for (const x of a) if (b.has(x)) count += 1
  return count
}

function unionSize(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const union = new Set<string>(a)
  for (const x of b) union.add(x)
  return union.size
}

function judgeDomainMap(judgeDir: string): Record<string, { domain: string; confidence: number }> {
  const out: Record<string, { domain: string; confidence: number }> = {}
  if (!existsSync(judgeDir) || !statSync(judgeDir).isDirectory()) return out
  const files = readdirSync(judgeDir).sort()
  for (const name of files) {
    let arr: unknown
    try {
      arr = JSON.parse(readUtf8(`${judgeDir}/${name}`))
    } catch (_error) {
      continue
    }
    if (!Array.isArray(arr)) continue
    for (const itemRaw of arr) {
      const it = asRecord(itemRaw)
      const confidence = toFloat(it.confidence || 0)
      if (confidence >= 0.70 && it.suggested_domain !== null
        && it.suggested_domain !== undefined && it.suggested_domain !== 'UNKNOWN') {
        out[pyStr(it.entry_id)] = {
          domain: pyStr(it.suggested_domain),
          confidence: toFloat(it.confidence),
        }
      }
    }
  }
  return out
}

/**
 * Collect pending/unmatched entries and cluster them by domain and shingle similarity.
 * @param mergedPath - prd-merged.md path.
 * @param outJson - cluster candidate JSON output path.
 * @param judgeDir - domain-judge result directory.
 * @param minCluster - minimum cluster size for CLUSTER action.
 * @returns pending, cluster, and singleton counts.
 */
export function prepClusters(
  mergedPath: string,
  outJson: string,
  judgeDir = '',
  minCluster = 2,
): JsonRecord {
  const [, entries] = loadMergedEntries(mergedPath)
  const jmap = judgeDir ? judgeDomainMap(judgeDir) : {}
  interface Pending {
    req_id: unknown
    temp_id: string
    type_code: string
    domain_hint: string
    text: string
  }
  const pending: Pending[] = []
  for (const e of entries) {
    const aid = pyStr(e.anchor_id ?? '').toUpperCase()
    if (aid.startsWith('UNMATCHED') || aid.startsWith('UNANCHORED') || aid.startsWith('PENDING')) {
      const tid = pyStr(e.temp_id ?? '')
      const judge = jmap[tid]
      const dom = judge?.domain || pyStr(e.suggested_domain || '') || 'UNKNOWN'
      pending.push({
        req_id: e.req_id ?? '',
        temp_id: tid,
        type_code: pyStr(e._type_code || 'F'),
        domain_hint: dom,
        text: entryText(e),
      })
    }
  }
  interface Cluster {
    type_code: string
    domain_hint: string
    req_ids: unknown[]
    _sh: Set<string>
    texts: string[]
    size?: number
    action_hint?: string
  }
  const clusters: Cluster[] = []
  for (const p of pending) {
    let placed = false
    const sh = shingles(p.text)
    for (const c of clusters) {
      if (c.type_code === p.type_code && c.domain_hint === p.domain_hint) {
        const sim = intersectionSize(sh, c._sh) / Math.max(unionSize(sh, c._sh), 1)
        if (sim >= SHINGLE_SIM_MIN) {
          c.req_ids.push(p.req_id)
          c.texts.push(p.text)
          for (const x of sh) c._sh.add(x)
          placed = true
          break
        }
      }
    }
    if (!placed) {
      clusters.push({
        type_code: p.type_code,
        domain_hint: p.domain_hint,
        req_ids: [p.req_id],
        _sh: new Set(sh),
        texts: [p.text],
      })
    }
  }
  const publicClusters = clusters.map((c) => {
    const { _sh: _ignored, ...rest } = c
    return {
      ...rest,
      size: c.req_ids.length,
      action_hint: c.req_ids.length >= minCluster ? 'CLUSTER' : 'SINGLETON',
    }
  })
  publicClusters.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  const out: JsonRecord = {
    total_pending: pending.length,
    min_cluster: minCluster,
    clusters: publicClusters,
  }
  mkdirSync(dirname(outJson), { recursive: true })
  writeFileSync(outJson, jsonDumps(out, 1), 'utf8')
  const nCluster = publicClusters.filter(c => c.action_hint === 'CLUSTER').length
  return { pending: pending.length, clusters: nCluster, singletons: publicClusters.length - nCluster }
}

function keywordSet(keywords: unknown): Set<string> {
  const out = new Set<string>()
  for (const k of asArray(keywords)) {
    if (pyStr(k).trim()) out.add(normalize(pyStr(k)))
  }
  return out
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0.0
  return intersectionSize(a, b) / unionSize(a, b)
}

function loadOverlay(path: string): JsonRecord {
  if (!existsSync(path)) return {}
  const parsed = asRecord(loadYaml(readUtf8(path)))
  const anchors = parsed.anchors
  return pyTruthy(anchors) && isRecord(anchors) ? anchors : {}
}

function allocateId(index: Record<string, unknown>, tc: string, dom: string): string {
  let mx = 0
  const pat = new RegExp(`^A-${tc}-${dom}-(\\d{3})$`)
  for (const aid of Object.keys(index)) {
    const m = pat.exec(aid)
    if (m !== null) mx = Math.max(mx, Number.parseInt(m[1] ?? '0', 10))
  }
  return `A-${tc}-${dom}-${String(mx + 1).padStart(3, '0')}`
}

/**
 * Validate AI anchor decisions and allocate deterministic new anchor ids.
 * @param decisionsJson - AI decision JSON path.
 * @param anchorIndexPath - anchor_index.json path.
 * @param overlayPath - project overlay YAML path.
 * @param domainWhitelist - allowed domain codes (or `type:domain` pairs).
 * @param simMaxJaccard - maximum keyword Jaccard similarity for new anchors.
 * @returns valid decisions, errors, and resulting in-memory index size.
 */
export function validateAndAllocate(
  decisionsJson: string,
  anchorIndexPath: string,
  overlayPath: string,
  domainWhitelist: readonly string[],
  simMaxJaccard = 0.5,
): JsonRecord {
  const indexDoc = asRecord(JSON.parse(readUtf8(anchorIndexPath)))
  const idx: Record<string, unknown> = { ...asRecord(indexDoc.entries) }
  const overlay = loadOverlay(overlayPath)
  for (const [aid, entry] of Object.entries(overlay)) {
    if (!Object.hasOwn(idx, aid)) idx[aid] = entry
  }
  const wl = new Set(domainWhitelist.map(d => pyStr(d).trim()))
  const decisions = asRecord(JSON.parse(readUtf8(decisionsJson)))
  const valid: JsonRecord[] = []
  const errors: Array<{ decision: unknown; error: string }> = []
  for (const decRaw of asArray(decisions.decisions)) {
    const dec = asRecord(decRaw)
    const act = pyStr(dec.action ?? '').toUpperCase()
    if (act === 'MATCH_EXISTING') {
      const aid = pyStr(dec.anchor_id ?? '')
      if (Object.hasOwn(idx, aid)) {
        valid.push({
          action: 'MATCH_EXISTING',
          req_ids: dec.req_ids ?? [],
          anchor_id: aid,
          rationale: dec.rationale ?? '',
        })
      } else {
        errors.push({ decision: dec, error: `anchor_id 不存在: ${aid}` })
      }
    } else if (act === 'GEN_NEW') {
      const name = pyStr(dec.name ?? '').trim()
      const kws = asArray(dec.keywords).map(k => pyStr(k).trim()).filter(k => k.length > 0)
      const tc = pyStr(dec.type_code ?? '')
      const dom = pyStr(dec.domain ?? '')
      if (!name) {
        errors.push({ decision: dec, error: 'name 为空' })
        continue
      }
      if (kws.length < 2) {
        errors.push({ decision: dec, error: 'keywords < 2' })
        continue
      }
      if (!wl.has(`${tc}:${dom}`) && !wl.has(dom)) {
        errors.push({ decision: dec, error: `domain 不在白名单: ${tc}:${dom}` })
        continue
      }
      const kset = keywordSet(kws)
      let dup: string | null = null
      for (const [aid2, e2Raw] of Object.entries(idx)) {
        const e2 = asRecord(e2Raw)
        if (pyStr(e2.type_code) === tc && pyStr(e2.domain) === dom) {
          if (jaccard(kset, keywordSet(e2.keywords)) >= simMaxJaccard) {
            dup = aid2
            break
          }
        }
      }
      if (dup !== null) {
        errors.push({
          decision: dec,
          error: `与同域既有锚点 ${dup} keywords 相似度过高（防同义重复）`,
        })
        continue
      }
      const newId = allocateId(idx, tc, dom)
      idx[newId] = { anchor_id: newId, name, keywords: kws, type_code: tc, domain: dom }
      valid.push({
        action: 'GEN_NEW',
        req_ids: dec.req_ids ?? [],
        anchor_id: newId,
        name,
        keywords: kws,
        type_code: tc,
        domain: dom,
        rationale: dec.rationale ?? '',
      })
    } else if (act === 'DOMAIN_PLACEHOLDER') {
      valid.push({
        action: 'DOMAIN_PLACEHOLDER',
        req_ids: dec.req_ids ?? [],
        type_code: dec.type_code ?? null,
        domain: dec.domain ?? null,
        rationale: dec.rationale ?? '',
      })
    } else {
      errors.push({ decision: dec, error: `未知 action: ${act}` })
    }
  }
  return { valid, errors, index_size: Object.keys(idx).length }
}

/**
 * Apply validated decisions: append overlay entries, backfill merged anchors,
 * and write an audit log line.
 * @param validated - result of {@link validateAndAllocate}.
 * @param mergedPath - prd-merged.md path.
 * @param overlayPath - project overlay YAML path.
 * @param logPath - audit log append path.
 * @returns overlay count, assignment counts, and error count.
 */
export function applyDecisions(
  validated: JsonRecord,
  mergedPath: string,
  overlayPath: string,
  logPath: string,
): JsonRecord {
  const overlay = loadOverlay(overlayPath)
  let added = 0
  const valid = asArray(validated.valid).map(asRecord)
  for (const v of valid) {
    if (v.action === 'GEN_NEW') {
      const aid = pyStr(v.anchor_id ?? '')
      if (Object.hasOwn(overlay, aid)) continue
      overlay[aid] = {
        anchor_id: v.anchor_id,
        name: v.name,
        keywords: v.keywords,
        type_code: v.type_code,
        domain: v.domain,
        auto_generated: true,
        generated_at_req_ids: v.req_ids,
      }
      added += 1
    }
  }
  mkdirSync(dirname(overlayPath), { recursive: true })
  writeFileSync(overlayPath, dumpYaml({
    _meta: {
      append_only: true,
      p2_note: 'auto-anchor 条目无 params 契约，下游以 derived_from 回读原文为准，不得依赖 A.6 params 完整性',
    },
    anchors: overlay,
  }, { sortKeys: false }), 'utf8')

  const [, entries] = loadMergedEntries(mergedPath)
  const byReq = new Map<string, JsonRecord>()
  for (const e of entries) byReq.set(pyStr(e.req_id ?? ''), e)
  const assigned: Record<string, number> = { MATCH_EXISTING: 0, GEN_NEW: 0, DOMAIN_PLACEHOLDER: 0 }
  for (const v of valid) {
    let aid: string | null = null
    if (pyTruthy(v.anchor_id)) aid = pyStr(v.anchor_id)
    else if (v.action === 'DOMAIN_PLACEHOLDER') {
      aid = `PENDING-${pyStr(v.type_code)}-${pyStr(v.domain || '00')}`
    }
    for (const ridRaw of asArray(v.req_ids)) {
      const e = byReq.get(pyStr(ridRaw))
      if (e !== undefined && aid !== null) {
        e.anchor_id = aid
        const tags = asArray(e.tags)
        e.tags = tags
        tags.push('[AUTO-ANCHOR]')
        const action = pyStr(v.action ?? '')
        assigned[action] = (assigned[action] ?? 0) + 1
      }
    }
  }
  const text = readUtf8(mergedPath)
  const i = text.indexOf('{')
  const [objRaw, end] = rawDecodeJson(text, i)
  const obj = asRecord(objRaw)
  obj.entries = entries
  const meta = asRecord(obj._meta)
  obj._meta = meta
  meta.anchor_gen_applied = assigned
  const newText = text.slice(0, i) + jsonDumps(obj, 2) + text.slice(end)
  writeFileSync(mergedPath, newText, 'utf8')

  mkdirSync(dirname(logPath), { recursive: true })
  appendFileSync(logPath, `${jsonDumps({
    validated: valid,
    errors: validated.errors ?? [],
    assigned,
    overlay_added: added,
  })}\n`, 'utf8')
  return {
    overlay_added: added,
    assigned,
    errors: asArray(validated.errors).length,
  }
}

/**
 * Compute the Unicode shingle set used for cluster similarity.
 * @param text - normalized entry text.
 * @returns unique 2-char shingles (or the whole text when len <= 1).
 */
export function textShingles(text: string): Set<string> {
  return shingles(text)
}

/** Similarity helper retained for tests of the allocation module. */
export const anchorShingleSimMin = SHINGLE_SIM_MIN

/** Alias of {@link prepClusters} using the original script name. */
export const prep_clusters = prepClusters

/** Alias of {@link validateAndAllocate} using the original script name. */
export const validate_and_allocate = validateAndAllocate

/** Alias of {@link applyDecisions} using the original script name. */
export const apply_decisions = applyDecisions

/** Alias of {@link allocateId} using the original script name. */
export const _allocate_id = allocateId

/** Alias of {@link keywordSet} using the original script name. */
export const _kw_set = keywordSet

/** Alias of {@link jaccard} using the original script name. */
export const _jaccard = jaccard

/** Alias of {@link loadOverlay} using the original script name. */
export const _load_overlay = loadOverlay
