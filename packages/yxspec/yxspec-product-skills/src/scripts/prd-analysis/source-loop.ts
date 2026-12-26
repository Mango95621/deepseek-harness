/**
 * Source-loop verification gate: verify that extracted parameter values trace
 * back to their declared source sections.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/source-loop
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  normalizePath,
  pyLen,
  pyRound,
  pySplitLines,
  pyStr,
  pyTruthy,
  rawDecodeJson,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'

const HEADING_RE = /^(#{1,6})\s+(.*)$/
const SECTION_TOKEN_RE = /§?\s*([0-9]+(?:\.[0-9]+)+|[0-9]+\.[0-9]+|变更履历(?:#[0-9]+)?|附录\s*[A-Z0-9.]*|[A-Z]\.[0-9]+(?:\.[0-9]+)*)/g

/** Placeholder patterns excluded from source-loop checks. */
export const PLACEHOLDER_RE = /<[^>]+>|^TBD|^TODO|^\s*$/i

/** Numeric token pattern shared with RQ-9b acceptance-criteria checks. */
export const AC_NUM_RE = /\d+(?:\.\d+)?\s*(?:m?[VAW]|km\/h|kmh|ppm|%|ms|µs|us|Hz|kHz|MHz|rpm|℃|°C|nits|cd|bar|kPa|Pa)\b/gi

const MAX_SECTION_LINES = 400

const CJK_RUN = /[\u4e00-\u9fff]{2,}/g
const IDENT_RUN = /[A-Za-z_][A-Za-z0-9_]{2,}/g
const QUANT_RUN = /[0-9][0-9A-Za-z./:%±]*(?:[0-9][A-Za-z%℃Ω°])?/g

/**
 * Normalize text for source-loop comparison (NFKC, dashes, units, separators).
 * @param s - input text.
 * @returns normalized text.
 */
export function normalize(s: string): string {
  let text = (s || '').normalize('NFKC')
  text = text.replace(/[~～−–—―]/g, '-')
  text = text.replaceAll('℃', '°c').replaceAll('°C', '°c')
  text = text.replace(/[；;、，,/]/g, ',')
  text = text.replaceAll('\u00ad', '').replaceAll('。', '.')
  return text.replace(/\s+/g, '').toLowerCase()
}

function dedup(xs: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const x of xs) {
    if (!seen.has(x)) {
      seen.add(x)
      out.push(x)
    }
  }
  return out
}

/** Token classes produced by {@link valueTokens}. */
export interface ValueTokens {
  quant: string[]
  ident: string[]
  cjk: string[]
}

/**
 * Decompose a parameter value into quant, identifier, and CJK tokens.
 * @param v - raw value text.
 * @returns token lists.
 */
export function valueTokens(v: string): ValueTokens {
  const nv = normalize(v)
  const idents = dedup((nv.match(IDENT_RUN) ?? []).map(m => normalize(m)))
  const rest = nv.replace(IDENT_RUN, ' ')
  const quants = dedup((rest.match(QUANT_RUN) ?? [])
    .filter(m => pyLen(m) >= 2 && /\d/.test(m)))
  const rest2 = rest.replace(QUANT_RUN, ' ')
  const cjks = dedup((rest2.match(CJK_RUN) ?? []).map(m => normalize(m)))
  return { quant: quants, ident: idents, cjk: cjks }
}

function bodyVariants(body: string): string[] {
  const v1 = body.replaceAll('|', '').replaceAll('｜', '')
  return [body, v1]
}

function cjkTokenHit(tok: string, bodies: readonly string[]): boolean {
  if (pyLen(tok) <= 4) return bodies.some(b => b.includes(tok))
  const chars = Array.from(tok)
  const shingles: string[] = []
  for (let i = 0; i < chars.length - 1; i += 1) shingles.push(`${chars[i]}${chars[i + 1]}`)
  const hits = shingles.filter(s => bodies.some(b => b.includes(s))).length
  return hits / shingles.length >= 0.6
}

/**
 * Check whether one parameter value loops back into a source body.
 * @param v - value text.
 * @param body - normalized source section body.
 * @returns hit result and missing tokens.
 */
export function paramHit(v: string, body: string): [boolean, ValueTokens] {
  const bodies = bodyVariants(body)
  const toks = valueTokens(v)
  const miss: ValueTokens = { quant: [], ident: [], cjk: [] }
  for (const t of toks.quant) {
    if (!bodies.some(b => b.includes(t))) miss.quant.push(t)
  }
  for (const t of toks.ident) {
    if (!bodies.some(b => b.includes(t))) miss.ident.push(t)
  }
  const cjkHits = toks.cjk.filter(t => cjkTokenHit(t, bodies)).length
  const cjkRatio = toks.cjk.length > 0 ? cjkHits / toks.cjk.length : 1.0
  const ok = miss.quant.length === 0 && miss.ident.length === 0 && cjkRatio >= 0.5
  if (!ok) miss.cjk = toks.cjk.filter(t => !cjkTokenHit(t, bodies))
  return [ok, miss]
}

/**
 * Extract the embedded JSON object from a merged markdown document.
 * @param path - prd-merged.md path.
 * @returns embedded `_meta` and `entries`.
 */
export function loadMergedEntries(path: string): [JsonRecord, JsonRecord[]] {
  const text = readUtf8(path)
  const i = text.indexOf('{')
  if (i < 0) throw new Error(`merged 文件内未找到 JSON 对象: ${path}`)
  const [obj] = rawDecodeJson(text, i)
  const meta = isRecord(obj) ? asRecord(obj._meta) : {}
  const entries = isRecord(obj) ? asArray(obj.entries).filter(isRecord) : []
  return [meta, entries]
}

function iterDf(df: unknown): JsonRecord[] {
  if (isRecord(df)) return [df]
  if (Array.isArray(df)) return df.filter(isRecord)
  return []
}

function resolveSourceFile(root: string, df: JsonRecord): string | null {
  for (const key of ['source_path', 'file', 'file_path']) {
    let v = pyStr(df[key] ?? '').trim()
    if (!v) continue
    v = v.replaceAll('\\', '/')
    const cand = isAbsolute(v) ? v : join(root, v)
    if (existsSync(cand) && statSync(cand).isFile()) return cand
    const base = basename(v)
    if (base) {
      const parsedRoot = join(root, 'project', 'inputs', 'parsed')
      const found = walkFiles(parsedRoot).find(path => path.endsWith(`/${base}`) || path.endsWith(`\\${base}`))
      if (found !== undefined) return found
    }
  }
  return null
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/**
 * Locate and normalize the union of source section bodies.
 * @param text - full source document text.
 * @param section - section reference string.
 * @returns normalized body and whether at least one section resolved.
 */
export function sectionBody(text: string, section: string): [string, boolean] {
  const rawRefs = (section || '').split(/[/、;；,，]|(?:\s+or\s+)/).filter(r => r.trim())
  const toks: string[] = []
  for (const r of rawRefs) {
    for (const match of r.matchAll(SECTION_TOKEN_RE)) {
      const token = match[1]
      if (token) toks.push(token)
    }
  }
  if (toks.length === 0) return [normalize(text), true]
  const lines = pySplitLines(text)
  const unionParts: string[] = []
  let resolvedAny = false
  for (const tok of toks) {
    const base = normalize(tok.replace(/#.*$/, ''))
    if (!base) continue
    let start: number | null = null
    let lvl = 1
    for (let i = 0; i < lines.length; i += 1) {
      const m = HEADING_RE.exec((lines[i] ?? '').trim())
      if (m === null) continue
      const hnorm = normalize(m[2] ?? '')
      if (hnorm.includes(base)) {
        start = i
        lvl = (m[1] ?? '').length
        break
      }
    }
    if (start === null) continue
    resolvedAny = true
    let end = lines.length
    const limit = Math.min(start + 1 + MAX_SECTION_LINES, lines.length)
    for (let j = start + 1; j < limit; j += 1) {
      const m = HEADING_RE.exec((lines[j] ?? '').trim())
      if (m !== null && (m[1] ?? '').length <= lvl) {
        end = j
        break
      }
    }
    unionParts.push(normalize(lines.slice(start, end).join('\n')))
  }
  if (unionParts.length > 0) return [unionParts.join(''), resolvedAny]
  return [normalize(text), false]
}

/** Checker that verifies merged entries against their source sections. */
export class SourceLoopChecker {
  /** Workspace root used to resolve documents. */
  readonly root: string
  /** Whether strict failure reporting is enabled. */
  readonly strict: boolean
  /** Waived check identifiers. */
  readonly waived = new Set<string>()
  private readonly fileCache = new Map<string, string>()
  private readonly secCache = new Map<string, [string, boolean]>()

  /**
   * Create a checker bound to a repository root.
   * @param repoRoot - workspace root.
   * @param waiverPath - optional waiver YAML path.
   * @param strict - strict mode flag.
   */
  constructor(repoRoot: string, waiverPath = '', strict = false) {
    this.root = repoRoot
    this.strict = strict
    if (waiverPath && existsSync(waiverPath)) {
      const w = asRecord(loadYaml(readUtf8(waiverPath)))
      for (const item of asArray(w.waived)) {
        if (isRecord(item)) this.waived.add(`${pyStr(item.req_id ?? '')}\u0000${pyStr(item.param ?? '')}`)
      }
    }
  }

  /**
   * Read and cache a source file.
   * @param path - source file path.
   * @returns file text.
   */
  fileText(path: string): string {
    let text = this.fileCache.get(path)
    if (text === undefined) {
      text = readUtf8(path, true)
      this.fileCache.set(path, text)
    }
    return text
  }

  /**
   * Resolve and cache one section body.
   * @param src - source file path or null.
   * @param section - section reference.
   * @returns normalized body and resolution flag, or null without a source.
   */
  sectionNorm(src: string | null, section: string): [string, boolean] | null {
    if (!src) return null
    const key = `${src}\u0000${section}`
    let got = this.secCache.get(key)
    if (got === undefined) {
      got = sectionBody(this.fileText(src), section)
      this.secCache.set(key, got)
    }
    return got
  }

  private checkOneValue(
    rid: string,
    pname: string,
    v: string,
    srcs: Array<[string | null, string]>,
    result: JsonRecord,
  ): void {
    if (!v || PLACEHOLDER_RE.test(v)) return
    const nv = normalize(v)
    if (pyLen(nv) < 2) return
    result.values_checked = (result.values_checked as number) + 1
    if (this.waived.has(`${rid}\u0000${pname}`) || this.waived.has(`${rid}\u0000*`)) return
    let hit = false
    let missBest: ValueTokens | null = null
    for (const [src, sec] of srcs) {
      const got = this.sectionNorm(src, sec)
      if (got === null) continue
      const [body, resolved] = got
      if (!resolved) (result.section_unresolved as string[]).push(`${pname}@${sec || '(空)'}`)
      const [ok, miss] = paramHit(v, body)
      if (ok) {
        hit = true
        break
      }
      if (missBest === null
        || (miss.quant.length + miss.ident.length) < (missBest.quant.length + missBest.ident.length)) {
        missBest = miss
      }
    }
    if (!hit) {
      const m: Partial<ValueTokens> = missBest ?? {}
      ;(result.loop_fail as JsonRecord[]).push({
        param: pname,
        value: v.slice(0, 80),
        miss_quant: (m.quant ?? []).slice(0, 5),
        miss_ident: (m.ident ?? []).slice(0, 5),
        miss_cjk: (m.cjk ?? []).slice(0, 5),
      })
    }
  }

  /**
   * Run the source-loop check for one merged entry.
   * @param e - merged entry record.
   * @returns entry-level result.
   */
  checkEntry(e: JsonRecord): JsonRecord {
    const rid = pyStr(e.req_id || e.temp_id || e.anchor_id || '?')
    const dfs = iterDf(e.derived_from)
    const params = asRecord(e.params)
    const result: JsonRecord = {
      req_id: rid,
      anchor_id: e.anchor_id ?? '',
      values_checked: 0,
      loop_fail: [],
      no_source: false,
      section_unresolved: [],
    }
    if (pyStr(e.tags ?? '').includes('waived') || pyTruthy(e.waived)) {
      result.status = 'waived'
      return result
    }
    if (dfs.length === 0) {
      result.no_source = true
      result.status = 'no_source'
      return result
    }
    const srcs: Array<[string | null, string]> = dfs.map(df => [
      resolveSourceFile(this.root, df),
      pyStr(df.section || ''),
    ])
    for (const [pname, pRaw] of Object.entries(params)) {
      if (!isRecord(pRaw)) continue
      if (pyStr(pRaw.source ?? '') !== 'extracted') continue
      const v = pyStr(pRaw.value || '')
      if (!v || PLACEHOLDER_RE.test(v)) continue
      const nv = normalize(v)
      if (pyLen(nv) < 2) continue
      this.checkOneValue(rid, pname, v, srcs, result)
    }
    const acVals: string[] = []
    for (const mcRaw of asArray(asRecord(e._ac_contract).must_cover)) {
      const mc = asRecord(mcRaw)
      if (pyTruthy(mc.expected_value)) acVals.push(pyStr(mc.expected_value))
    }
    const acText = pyStr(e.acceptance_criteria ?? '')
    AC_NUM_RE.lastIndex = 0
    for (const m of acText.matchAll(AC_NUM_RE)) acVals.push(m[0])
    for (const rawAv of [...new Set(acVals)]) {
      const av = rawAv.trim()
      if (PLACEHOLDER_RE.test(av)) continue
      if (av.includes('[NEEDS-CLARIFICATION]') || av.toUpperCase().includes('[NEEDS CLARIFICATION]')) continue
      this.checkOneValue(rid, `ac::${normalize(av).slice(0, 16)}`, av, srcs, result)
    }
    if ((result.loop_fail as JsonRecord[]).length > 0) result.status = 'loop_fail'
    else if (result.no_source) result.status = 'no_source'
    else result.status = 'ok'
    return result
  }
}

/**
 * Run the source-loop check over every entry in a merged document.
 * @param repoRoot - workspace root.
 * @param mergedPath - prd-merged.md path.
 * @param waiverPath - optional waiver YAML path.
 * @param strict - strict mode flag.
 * @param reportOut - optional JSON report path.
 * @returns summary with failures and source gaps.
 */
export function runCheck(
  repoRoot: string,
  mergedPath: string,
  waiverPath = '',
  strict = false,
  reportOut = '',
): JsonRecord {
  const [meta, entries] = loadMergedEntries(mergedPath)
  const checker = new SourceLoopChecker(repoRoot, waiverPath, strict)
  const results = entries.map(e => checker.checkEntry(e))
  const loopFail = results.filter(r => r.status === 'loop_fail')
  const summary: JsonRecord = {
    total: results.length,
    ok: results.filter(r => r.status === 'ok').length,
    waived: results.filter(r => r.status === 'waived').length,
    loop_fail: loopFail,
    no_source: results.filter(r => r.status === 'no_source'),
    values_checked: results.reduce((acc, r) => acc + Number(r.values_checked ?? 0), 0),
    merged_meta: {
      generated_at: meta.generated_at ?? null,
      merged_count: meta.merged_count ?? null,
      unmatched_count: meta.unmatched_count ?? null,
    },
  }
  summary.loop_fail_rate = pyRound(loopFail.length / Math.max(results.length, 1), 4)
  if (reportOut) {
    mkdirSync(dirname(reportOut), { recursive: true })
    const reportSummary: JsonRecord = {}
    for (const [k, v] of Object.entries(summary)) {
      if (k !== 'loop_fail') reportSummary[k] = v
    }
    writeFileSync(reportOut, jsonDumps({
      summary: reportSummary,
      loop_fail: loopFail,
      no_source: summary.no_source,
    }, 1), 'utf8')
  }
  return summary
}

/** Alias of {@link valueTokens} using the original script name. */
export const _value_tokens = valueTokens

/** Alias of {@link PLACEHOLDER_RE} using the original script name. */
export const _PLACEHOLDER_RE = PLACEHOLDER_RE

/** Alias of {@link loadMergedEntries} using the original script name. */
export const load_merged_entries = loadMergedEntries

/** Alias of {@link runCheck} using the original script name. */
export const run_check = runCheck

/** Re-exported normalized path helper for sibling modules. */
export const sourceLoopNormalizePath = normalizePath
