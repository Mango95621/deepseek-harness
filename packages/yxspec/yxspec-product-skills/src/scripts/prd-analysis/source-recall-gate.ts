/**
 * Forward source-to-PRD recall gate and sentence-level reconciliation plus
 * derived_from paragraph-location accuracy checks.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/source-recall-gate
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  pyLen,
  pyRegExp,
  pyStr,
  pyTruthy,
  rawDecodeJson,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'

const SENT_SPLIT = /[。；;！!？?\n]|(?<=[^\dA-Za-z])\.(?![\dA-Za-z])/

const REQ_PATTERNS: RegExp[] = [
  pyRegExp('\\b(shall|must|should|需要?|必须|应(?:当|该)?|支持|具备|提供|不超过?|不低于?|不得|禁止)\\b', 'i'),
  /[≥≤>＜<]\s*\d|至少\s*\d|最多\s*\d|范围[为是]?\s*\d|\d\s*(?:~|～|-|—)\s*\d/,
  pyRegExp('\\d+(?:\\.\\d+)?\\s*(?:ms|s\\b|min|h\\b|V\\b|mV|A\\b|mA|kW|W\\b|%|℃|°C|km/h|dBm|Hz|kHz|MHz|bps|kbps)'),
  pyRegExp('\\b[A-Z][A-Za-z0-9_]{3,}\\s*[:：]\\s*(?:0[xX][0-9A-Fa-f]+|\\d+[A-Za-z%℃°Ω]*|[A-Za-z][A-Za-z0-9_]{1,})'),
  /\*\*[A-Za-z][A-Za-z0-9_]{3,}\*\*/,
]

const SKIP_PATTERNS: RegExp[] = [
  /^\s*(\||#|-{3,}|\*|\[!\[|!\[|<|\))/,
  pyRegExp('^\\s*(版本|日期|作者|修订|目录|chapter|contents)\\b', 'i'),
  pyRegExp('^\\s*[\\w\\-]*(?:\\.png|\\.jpg|\\.gif|\\.svg)\\s*$', 'i'),
  /^\s*[0-9.]{1,10}\s*$/,
  pyRegExp('^\\s*\\d+\\s+(?:msb|lsb)\\b', 'i'),
  pyRegExp('\\b(?:msb|lsb)\\b\\s*[-—]{2,}', 'i'),
  /\[CLARIFIED:|\(位置:\s*L\d+/,
  /^\s*[-*]\s*部件\s*[:：]|^\s*>?\s*-\s*内容结构/,
  /`[^`]+`|^\s*>\s*\d+\.\s*|^-\s*\*\*\d/,
]

const METHOD_SENT = /^\s*\d+(?:\.\d+){1,3}\s+.{0,12}(?:先在|检验|测量|试验|测试)|(?:保温|保持不少于|取出箱外|放入.{0,6}箱|读取指示值|按规定)/

const MIN_SENT_LEN = 8
const MAX_TOKEN = 12

function keyTokens(sent: string): string[] {
  const norm = sent.replace(/\s+/g, '')
  const toks: string[] = []
  for (const m of norm.matchAll(/\d+(?:\.\d+)?\s*(?:ms|s\b|min|h\b|V\b|mV|A\b|mA|kW|W\b|%|℃|°C|km\/h|dBm|Hz|bps|kbps)/gi)) {
    toks.push(m[0].toLowerCase())
  }
  for (const m of norm.matchAll(/[\u4e00-\u9fff]{3,}/g)) {
    const t = m[0]
    if (!toks.includes(t)) toks.push(t)
  }
  for (const m of norm.matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}/g)) {
    const t = m[0].toLowerCase()
    if (!toks.includes(t)) toks.push(t)
  }
  return toks.slice(0, MAX_TOKEN)
}

/**
 * Extract demand sentences from a parsed source document.
 * @param text - source text.
 * @param sourceName - source file display name.
 * @returns demand-sentence records.
 */
export function extractDemandSentences(text: string, sourceName: string): JsonRecord[] {
  const out: JsonRecord[] = []
  const lines = text.split('\n')
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1
    const s = (lines[idx] ?? '').trim()
    if (!s || SKIP_PATTERNS.some(p => p.test(s))) continue
    for (const raw of s.split(SENT_SPLIT)) {
      const t = raw.replace(/\s+/g, '')
      if (pyLen(t) < MIN_SENT_LEN) continue
      if (METHOD_SENT.test(raw)) continue
      if (!REQ_PATTERNS.some(p => p.test(raw))) continue
      const toks = keyTokens(raw)
      if (toks.length === 0) continue
      out.push({
        sid: `${sourceName}:L${lineNo}#${out.length + 1}`,
        source: sourceName,
        line: lineNo,
        text: raw.trim().slice(0, 120),
        tokens: toks,
      })
    }
  }
  return out
}

function coverRatio(sentTokens: string[], prdNorm: string): [number, string[]] {
  if (sentTokens.length === 0) return [1.0, []]
  const numToks = sentTokens.filter(t => /\d/.test(t))
  const cjkToks = sentTokens.filter(t => !/\d/.test(t))
  const missNum = numToks.filter(t => !prdNorm.includes(t.toLowerCase()))
  let cjkRatio = 1.0
  if (cjkToks.length > 0) {
    const cjkHit = cjkToks.filter((t) => {
      if (prdNorm.includes(t)) return true
      for (let i = 0; i < t.length - 1; i += 1) {
        if (prdNorm.includes(t.slice(i, i + 2))) return true
      }
      return false
    }).length
    cjkRatio = cjkHit / cjkToks.length
  }
  const covered = missNum.length === 0 && cjkRatio >= 0.5
  const miss = missNum.length > 0 ? missNum : cjkToks.filter(t => !prdNorm.includes(t))
  return [covered ? 1.0 : 0.0, covered ? [] : miss.slice(0, 5)]
}

function walkMarkdown(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
    }
  }
  walk(dir)
  return out.sort()
}

/**
 * Check derived_from paragraph-location accuracy against source lines.
 * @param config - pipeline configuration.
 * @param parsedDir - parsed directory override.
 * @param sampleLimit - optional failure sample cap.
 * @returns check statistics and failed entries.
 */
export function checkParagraphLocation(
  config: JsonRecord,
  parsedDir = '',
  sampleLimit = 0,
): JsonRecord {
  let pdir = parsedDir
  if (!pdir) {
    pdir = Object.hasOwn(config, 'parsed_dir') ? pyStr(config.parsed_dir) : 'project/inputs/parsed'
  }
  const results: JsonRecord = { checked: 0, failed: [], no_paragraph_id: 0 }
  const mergedPath = join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  if (!existsSync(mergedPath) || !statSync(mergedPath).isFile()) {
    return { error: `merged 不存在: ${mergedPath}` }
  }
  const text = readUtf8(mergedPath, true)
  const i = text.indexOf('{')
  const [objRaw] = rawDecodeJson(text, i)
  const obj = asRecord(objRaw)
  for (const eRaw of asArray(obj.entries)) {
    const e = asRecord(eRaw)
    const df = e.derived_from
    const dfs: JsonRecord[] = isRecord(df) ? [df] : (Array.isArray(df) ? df.filter(isRecord) : [])
    const rid = pyStr(e.req_id || e.temp_id || '?')
    const kws = asArray(e.keywords).slice(0, 5).map(pyStr)
    const evSrc = pyStr(e.source_text ?? '') + pyStr(e.description ?? '').slice(0, 100)
    const ev = [...evSrc.matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}|[\u4e00-\u9fff]{3,}|\d+(?:\.\d+)?(?:V|A|mA|ms|s|min|kW|W|%|℃)/g)]
      .map(m => m[0]).slice(0, 6)
    let anyHit = false
    const dfResults: Array<[string, boolean]> = []
    for (const d of dfs) {
      const pid = pyStr(d.paragraph_id || '').trim()
      const sp = pyStr(d.source_path || '').trim()
      if (!pid) {
        results.no_paragraph_id = (results.no_paragraph_id as number) + 1
        continue
      }
      if (!sp) continue
      let fp = isAbsolute(sp) ? sp : join(dirname(pdir), sp)
      if (!existsSync(fp)) fp = join(pdir, basename(sp))
      if (!existsSync(fp)) continue
      let lines: string[]
      try {
        lines = readUtf8(fp, true).split(/\r?\n/)
      } catch (_error) {
        continue
      }
      results.checked = (results.checked as number) + 1
      const m = /^L(\d+)/.exec(pid)
      if (m === null) continue
      const ln = Number.parseInt(m[1] ?? '0', 10)
      const window = lines.slice(Math.max(0, ln - 3), ln + 2).join('\n')
      const hit = (ev.length > 0 && ev.some(t => window.toLowerCase().includes(t.toLowerCase())))
        || (kws.length > 0 && kws.some(k => window.includes(k)))
      dfResults.push([pid, hit])
      if (hit) anyHit = true
    }
    const entries = asArray(results._entries)
    results._entries = entries
    entries.push(rid)
    if (dfResults.length > 0 && !anyHit) {
      const failed = results.failed as JsonRecord[]
      failed.push({
        req_id: rid,
        sources: dfResults.map(([p]) => p),
        evidence: ev.slice(0, 3),
      })
      if (sampleLimit && failed.length >= sampleLimit) return results
    }
  }
  return results
}

/**
 * Run the forward source-recall gate over all parsed documents.
 * @param config - pipeline configuration.
 * @param prdPath - generated PRD path.
 * @param reportPath - report JSON output path.
 * @param parsedDir - parsed directory override.
 * @param strict - strict mode flag (recorded for parity).
 * @returns gate result payload.
 */
export function runSourceRecallGate(
  config: JsonRecord,
  prdPath: string,
  reportPath = '',
  parsedDir = '',
  strict = true,
): JsonRecord {
  void strict
  let pdir = parsedDir
  if (!pdir) {
    pdir = Object.hasOwn(config, 'parsed_dir') ? pyStr(config.parsed_dir) : 'project/inputs/parsed'
  }
  let rpath = reportPath
  if (!rpath) {
    const extractedDir = Object.hasOwn(config, 'extracted_dir') ? pyStr(config.extracted_dir) : '.'
    rpath = join(extractedDir, 'source-recall-gate.json')
  }
  const prdText = readUtf8(prdPath, true)
  const prdNorm = prdText.replace(/[|｜\s]+/g, '').toLowerCase()

  const sentences: JsonRecord[] = []
  if (!existsSync(pdir) || !statSync(pdir).isDirectory()) {
    return { passed: false, error: `parsed_dir 不存在: ${pdir}` }
  }
  for (const fp of walkMarkdown(pdir)) {
    let txt: string
    try {
      txt = readUtf8(fp, true)
    } catch (_error) {
      continue
    }
    sentences.push(...extractDemandSentences(txt, basename(fp)))
  }
  const total = sentences.length

  const uncovered: JsonRecord[] = []
  for (const s of sentences) {
    const [ratio, miss] = coverRatio(asArray(s.tokens) as string[], prdNorm)
    if (ratio < 1.0) {
      uncovered.push({
        sid: s.sid,
        source: s.source,
        line: s.line,
        text: s.text,
        miss_tokens: miss,
      })
    }
  }

  const seenRows = new Map<string, number>()
  const rowRe = pyRegExp('^\\|\\s*(REQ-[FPHMTR][\\w-]*)\\s*\\|([^|]*)\\|([^|]*)\\|', 'gm')
  for (const m of prdText.matchAll(rowRe)) {
    const rid = m[1] ?? ''
    const base = rid.replace(/-(?:S|N)\d+$/, '')
    const desc = (m[3] ?? '').replace(/\s+/g, '').slice(0, 80)
    const key = `${base}\u0000${desc}`
    seenRows.set(key, (seenRows.get(key) ?? 0) + 1)
  }
  const dupGroup: Record<string, number> = {}
  for (const [key, n] of seenRows) {
    const [base, desc] = key.split('\u0000')
    if (n > 1 && desc) {
      dupGroup[base ?? ''] = (dupGroup[base ?? ''] ?? 0) + n
    }
  }
  const dupDesc = Object.entries(dupGroup)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([base, rows]) => ({ base_id: base, rows }))

  const passed = uncovered.length === 0 && dupDesc.length === 0
  const result: JsonRecord = {
    gate: 'U-10 source-recall-gate',
    generated_gate: 'FB-PRD-REGR-CONS-001/REG-11',
    passed_strict: passed,
    total_sentences: total,
    covered: total - uncovered.length,
    uncovered_count: uncovered.length,
    uncovered_sample: uncovered.slice(0, 40),
    dup_desc_count: dupDesc.length,
    dup_desc_sample: dupDesc.slice(0, 20),
    threshold_note: '句子覆盖=数值token全中 ∧ 中文token命中率≥0.5；豁免走配置 source_recall.waive_sources',
  }
  mkdirSync(dirname(rpath), { recursive: true })
  writeFileSync(rpath, jsonDumps(result, 1), 'utf8')
  return result
}

/** Alias of {@link extractDemandSentences} using the original script name. */
export const _extract_demand_sentences = extractDemandSentences

/** Alias of {@link checkParagraphLocation} using the original script name. */
export const check_paragraph_location = checkParagraphLocation

/** Alias of {@link runSourceRecallGate} using the original script name. */
export const run_source_recall_gate = runSourceRecallGate

/** Exposed key token extraction for focused tests. */
export const extractKeyTokens = keyTokens

/** Exposed coverage ratio helper for focused tests. */
export const sentenceCoverRatio = coverRatio

/** Record truthiness helper kept for compatibility with internal callers. */
export const sourceRecallTruthy = pyTruthy
