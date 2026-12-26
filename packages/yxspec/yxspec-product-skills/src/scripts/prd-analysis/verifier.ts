/**
 * PRD verification engine: EQ/MQ/GQ/RQ layers, G5 deterministic self-checks,
 * worker partial verification, and gate-result envelopes.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/verifier
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  normalizePath,
  nowTimestamp,
  pyFloatStr,
  pyLen,
  pyPercent,
  pyRegExp,
  pyRepr,
  pyRound,
  pyStr,
  pyTruthy,
  readUtf8,
  toFloat,
  toInt,
  type JsonRecord,
} from './py-compat.ts'
import { hasMultipleYamlDocuments, loadYaml, loadYamlAll, YamlError } from './yaml-io.ts'
import { loadPartialEntries, loadPrdMerged, fillTableCells, nowTs } from './partial-io.ts'
import { requirementScore } from './anchor-index.ts'
import { titleSimilarity } from './merger.ts'
import { addGap } from './gap-registry.ts'

const SAFE_ANCHOR_VALUES = new Set(['', 'UNANCHORED', 'UNMATCHED'])

/** Warning threshold for unanchored entry ratio. */
export const UNANCHORED_RATE_WARN = 0.20

/** Blocking threshold for unanchored entry ratio. */
export const UNANCHORED_RATE_MAX = 0.40

/** Gate-result envelope schema identifier. */
export const GATE_RESULT_SCHEMA = 'yxspec-gate-result/v1'

/** Sign-off envelope schema identifier. */
export const SIGN_OFF_SCHEMA = 'yxspec-sign-off/v1'

/** Directory holding persisted gate results. */
export const GATE_RESULTS_DIRNAME = 'gate-results'

/** Verify gate layers. */
export const VERIFY_GATE_LAYERS = ['EQ', 'MQ', 'GQ', 'RQ'] as const

/** Review-report filename globs. */
export const REVIEW_REPORT_GLOBS = ['review-report-*.md', 'review-sys_elicitation-*.md'] as const

const FUZZY_WORDS = ['良好', '优秀', '稳定', '可靠', '正常', '顺畅', '高效']

/** Placeholder patterns scanned by RQ-6b. */
export const PLACEHOLDER_PATTERNS: readonly string[] = [
  '<!--\\s*AI_FILL\\b[^>]*-->',
  '<!--\\s*Verifier\\s*填充\\s*-->',
  '<!--\\s*由 GQ-[\\d]+\\s*[^\\n]*填充\\s*-->',
  '<!--\\s*§?\\s*[\\dA-Za-z.]+\\s*by pipeline[^>]*-->',
  '<!--\\s*A\\.5\\s*placeholder[^>]*-->',
  '\\[[A-Za-z0-9_-]*PENDING\\]',
  '<!--\\s*TBD\\s*-->',
  '<PARAM>|<>|\\[TODO\\]|\\[TBD\\]',
]

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'string') return 'str'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (isRecord(value)) return 'dict'
  return typeof value
}

function entryAnchor(e: JsonRecord): string {
  return pyStr(e.anchor_id || e.fingerprint || '').trim()
}

function loadAnchorUniverse(config: JsonRecord, cwd = '.'): Record<string, JsonRecord> {
  const p = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json'))
  if (!existsSync(p)) return {}
  try {
    const data = asRecord(JSON.parse(readUtf8(p)))
    const ents = data.entries
    return isRecord(ents) ? (ents as Record<string, JsonRecord>) : {}
  } catch (_error) {
    return {}
  }
}

/**
 * EQ layer: deterministic partial-extract quality checks.
 * @param config - pipeline config.
 * @param cwd - workspace root.
 * @returns layer result.
 */
export function checkEq(config: JsonRecord, cwd = '.'): JsonRecord {
  const issues: string[] = []
  const warnings: string[] = []
  const stats: JsonRecord = {}
  const partialDir = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'partial'))
  const partialFiles = existsSync(partialDir) && statSync(partialDir).isDirectory()
    ? readdirSync(partialDir).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort()
    : []
  if (partialFiles.length === 0) {
    issues.push('[EQ-0] partial/ 目录无 partial-extract 文件')
    return { passed: false, stats, issues, warnings, _layer: 'EQ' }
  }
  let totalEntries = 0
  let unanchored = 0
  let parseFailures = 0
  let missingDerived = 0
  let invalidFp = 0
  const anchorUniverse = loadAnchorUniverse(config, cwd)
  for (const name of partialFiles) {
    try {
      const entries = loadPartialEntries(join(partialDir, name))
      totalEntries += entries.length
      for (const e of entries) {
        const aid = entryAnchor(e)
        if (SAFE_ANCHOR_VALUES.has(aid)) unanchored += 1
        else if (Object.keys(anchorUniverse).length > 0 && !Object.hasOwn(anchorUniverse, aid)) invalidFp += 1
        if (!pyTruthy(e.derived_from)) missingDerived += 1
      }
    } catch (_error) {
      parseFailures += 1
    }
  }
  stats.eq_total_entries = totalEntries
  stats.eq_unanchored = unanchored
  stats.eq_parse_failures = parseFailures
  stats.eq_file_count = partialFiles.length
  stats.eq_missing_derived = missingDerived
  stats.eq_invalid_fp = invalidFp
  if (parseFailures > 0) issues.push(`[EQ-1] ${parseFailures}/${partialFiles.length} 文件 yaml.safe_load 失败`)
  if (totalEntries < 10) issues.push(`[EQ-2] 总条目数 ${totalEntries} < 10`)
  if (missingDerived > 0) issues.push(`[EQ-3] ${missingDerived} 条目 derived_from 缺失`)
  const unanchoredRate = totalEntries > 0 ? unanchored / totalEntries : 0
  if (unanchoredRate > UNANCHORED_RATE_WARN) {
    issues.push(`[EQ-4] UNANCHORED 率 ${unanchored}/${totalEntries} = ${pyPercent(unanchoredRate, 1)} > ${pyPercent(UNANCHORED_RATE_WARN)}`)
  }
  if (unanchoredRate > 0.05) {
    warnings.push(`[EQ-4B] UNANCHORED 留存率 ${pyPercent(unanchoredRate, 1)} > 5% — `
      + '建议检查 UNMATCHED 类别登记 / 运行 `pipeline.py supplement-plan` 补提取')
  }
  if (invalidFp > 0) issues.push(`[EQ-5] ${invalidFp} 条目 anchor_id 不在锚点索引中（先跑 build-anchor-index）`)
  const passed = issues.length === 0 && parseFailures === 0
  return { passed, stats, issues, warnings, _layer: 'EQ' }
}

/**
 * MQ layer: deterministic merged-document quality checks.
 * @param config - pipeline config.
 * @param cwd - workspace root.
 * @returns layer result.
 */
export function checkMq(config: JsonRecord, cwd = '.'): JsonRecord {
  const issues: string[] = []
  const warnings: string[] = []
  const stats: JsonRecord = {}
  const extracted = resolve(cwd, pyStr(config.extracted_dir ?? ''))
  const mergedPath = join(extracted, 'prd-merged.md')
  const driftPath = join(extracted, 'merge-drift-report.md')
  if (!existsSync(mergedPath)) {
    issues.push('[MQ-1] prd-merged.md 不存在')
    return { passed: false, stats, issues, warnings, _layer: 'MQ' }
  }
  const mergedData = loadPrdMerged(mergedPath)
  const entries = asArray(mergedData.entries).filter(isRecord)
  stats.mq_entry_count = entries.length
  if (entries.length === 0) {
    issues.push('[MQ-1] prd-merged.md entries 为空')
    return { passed: false, stats, issues, warnings, _layer: 'MQ' }
  }
  const reqIds = entries.filter(e => pyTruthy(e.req_id)).map(e => e.req_id)
  const idCounts = new Map<unknown, number>()
  for (const rid of reqIds) idCounts.set(rid, (idCounts.get(rid) ?? 0) + 1)
  const dups = [...idCounts.entries()].filter(([, v]) => v > 1)
  if (dups.length > 0) issues.push(`[MQ-2] 重复 REQ-ID: ${dups.length} 个`)
  stats.mq_req_id_count = reqIds.length
  const anchorUniverse = loadAnchorUniverse(config, cwd)
  const typeCounts = new Map<string, number>()
  for (const e of entries) {
    const aid = entryAnchor(e)
    if (!aid || SAFE_ANCHOR_VALUES.has(aid)) continue
    let tc = pyStr(e._type_code || '').trim()
    if (!tc && Object.hasOwn(anchorUniverse, aid)) tc = pyStr(anchorUniverse[aid]?.type_code ?? '')
    if (['F', 'P', 'H', 'M', 'T', 'R'].includes(tc)) typeCounts.set(tc, (typeCounts.get(tc) ?? 0) + 1)
  }
  const missingTypes = ['F', 'P', 'H', 'M', 'T', 'R'].filter(tc => !typeCounts.has(tc))
  if (missingTypes.length > 0) issues.push(`[MQ-3] 缺失 type_code: ${pyRepr(missingTypes)}`)
  stats.mq_type_counts = Object.fromEntries(typeCounts)
  if (existsSync(driftPath)) stats.mq_has_drift = true
  else warnings.push('[MQ-4] merge-drift-report.md 未生成')
  if (existsSync(driftPath)) {
    try {
      const drift = asRecord(loadYaml(readUtf8(driftPath)))
      const retention = drift.retention_rate ?? 100
      stats.mq_retention = retention
      if (Number(retention) < 30) issues.push(`[MQ-5] 条目保留率 ${pyStr(retention)}% < 30%`)
    } catch (_error) {
      // Unparseable drift reports skip MQ-5.
      void _error
    }
  }
  const fpCounts = new Map<string, number>()
  for (const e of entries) {
    const aid = entryAnchor(e)
    if (aid && !SAFE_ANCHOR_VALUES.has(aid)) fpCounts.set(aid, (fpCounts.get(aid) ?? 0) + 1)
  }
  const violations = [...fpCounts.entries()].filter(([, c]) => c > 1)
  stats.mq_fp_uniqueness_violations = violations.length
  const gates = asRecord(config.quality_gates)
  const uniqFail = pyTruthy(Object.hasOwn(gates, 'anchor_unique_fail')
    ? gates.anchor_unique_fail
    : gates.fp_unique_fail)
  if (violations.length > 0 && uniqFail) issues.push(...checkFpUniqueness(entries))
  else warnings.push(...checkFpUniqueness(entries))
  if (existsSync(driftPath)) {
    try {
      const drift = asRecord(loadYaml(readUtf8(driftPath)))
      stats.mq_collapse_loss = asArray(drift.collapse_loss_report).length
      issues.push(...checkCollapseLossless(drift))
    } catch (_error) {
      // Unparseable drift reports skip MQ-7.
      void _error
    }
  }
  return { passed: issues.length === 0, stats, issues, warnings, _layer: 'MQ' }
}

function gq5Score(
  prdText: string,
  reqRows: number,
  mergedCount: number,
  sourceEmpty: number,
  placeholderCount: number,
  config: JsonRecord,
): JsonRecord {
  const gates = asRecord(config.quality_gates)
  const w = asRecord(Object.hasOwn(gates, 'gq5_weights')
    ? gates.gq5_weights
    : { CMP: 0.20, VER: 0.20, CON: 0.20, TRC: 0.20, CLR: 0.15, PRI: 0.05 })
  const coverage = mergedCount > 0 ? Math.min(1.0, reqRows / Math.max(1, mergedCount)) : 0.0
  const fuzzy = (prdText.match(new RegExp(FUZZY_WORDS.join('|'), 'g')) ?? []).length
  const allIds = [...prdText.matchAll(/^\| REQ-[FPHMTR]-\d{6}/gm)].map(m => m[0])
  const dupIds = allIds.length - new Set(allIds).size
  const acQuant = (prdText.match(/\| MUST \|.*?[\d.]+(?:ms|s|min|h|V|A|%|℃|dBm|km\/h)/g) ?? []).length
  const reqRowsAll = allIds.length
  const trcRatio = Math.min(1.0, 1.0 - sourceEmpty / Math.max(1, reqRowsAll))
  const clamp = (x: number): number => Math.max(0, Math.min(100, x))
  const cmpScore = clamp(100 * coverage - placeholderCount * 3)
  const verScore = clamp(100 - fuzzy * 2)
  const conScore = clamp(100 - dupIds * 10)
  const trcScore = clamp(100 * trcRatio)
  const clrScore = clamp(100 - placeholderCount * 5)
  const priScore = acQuant >= 0 ? 100 : 80
  const scores: Record<string, number> = {
    CMP: pyRound(cmpScore, 1),
    VER: pyRound(verScore, 1),
    CON: pyRound(conScore, 1),
    TRC: pyRound(trcScore, 1),
    CLR: pyRound(clrScore, 1),
    PRI: pyRound(priScore, 1),
  }
  let weighted = 0
  for (const [k, weight] of Object.entries(w)) weighted += (scores[k] ?? 0) * toFloat(weight)
  const threshold = Object.hasOwn(gates, 'gq5_pass_threshold') ? gates.gq5_pass_threshold : 75
  const vetoFloor = Object.hasOwn(gates, 'gq5_veto_floor') ? gates.gq5_veto_floor : 20
  const vetoed: Record<string, number> = {}
  for (const [k, v] of Object.entries(scores)) {
    if (v < Number(vetoFloor)) vetoed[k] = v
  }
  const passed = weighted >= Number(threshold) && Object.keys(vetoed).length === 0
  return {
    scores,
    weighted: pyRound(weighted, 1),
    threshold,
    veto_floor: vetoFloor,
    vetoed,
    passed,
  }
}

function loadSlotSchemas(config: JsonRecord, cwd = '.'): Record<string, Set<string>> {
  const schemas: Record<string, Set<string>> = {}
  for (const [aid, entry] of Object.entries(loadAnchorUniverse(config, cwd))) {
    const req = new Set<string>()
    for (const vaRaw of asArray(entry.value_anchors)) {
      if (isRecord(vaRaw)) {
        const nm = pyStr(vaRaw.param || '').trim()
        if (nm) req.add(nm)
      }
    }
    if (req.size > 0) schemas[aid] = req
  }
  return schemas
}

function parseA6Index(prdText: string): JsonRecord[] {
  const m = /^##\s*A\.6\b[\s\S]*?```ya?ml\s*\n([\s\S]*?)```/m.exec(prdText)
  if (m === null) return []
  let data: unknown
  try {
    data = loadYaml(m[1] ?? '')
  } catch (_error) {
    return []
  }
  const a6 = isRecord(data) ? data.a6_index : null
  if (!Array.isArray(a6)) return []
  for (const entRaw of a6) {
    if (isRecord(entRaw) && !Object.hasOwn(entRaw, 'anchor_id') && Object.hasOwn(entRaw, 'fingerprint')) {
      entRaw.anchor_id = entRaw.fingerprint ?? null
    }
  }
  return a6.filter(isRecord)
}

/**
 * Audit A.6 value-anchor parameter filling.
 * @param config - pipeline config.
 * @param prdText - final PRD text.
 * @param cwd - workspace root.
 * @returns audit totals and mismatches.
 */
export function auditValueAnchorsStats(config: JsonRecord, prdText: string, cwd = '.'): JsonRecord {
  const schemas = loadSlotSchemas(config, cwd)
  const a6Entries = parseA6Index(prdText)
  if (Object.keys(schemas).length === 0 || a6Entries.length === 0) {
    return { total: 0, pass: 0, fail: 0, mismatches: [] }
  }
  const fpFilled = new Map<string, Set<string>>()
  for (const ent of a6Entries) {
    const fp = entryAnchor(ent)
    if (!fp || !Object.hasOwn(schemas, fp)) continue
    const params = ent.params
    if (!isRecord(params)) continue
    let filled = fpFilled.get(fp)
    if (filled === undefined) {
      filled = new Set<string>()
      fpFilled.set(fp, filled)
    }
    for (const [pname, val] of Object.entries(params)) {
      const sval = val === null || val === undefined ? '' : pyStr(val)
      if (sval && !/^\s*<[A-Z0-9_]+>\s*$/.test(sval)) filled.add(pyStr(pname))
    }
  }
  let total = 0
  let pass = 0
  const mismatches: string[] = []
  for (const [fp, req] of Object.entries(schemas)) {
    const filled = fpFilled.get(fp)
    if (filled === undefined) continue
    for (const pname of [...req].sort(compareStrings)) {
      total += 1
      if (filled.has(pname)) pass += 1
      else mismatches.push(`${fp}.${pname}`)
    }
  }
  return { total, pass, fail: total - pass, mismatches: mismatches.slice(0, 20) }
}

function countReqIdGaps(reqIds: ReadonlyArray<readonly [string, string, string]>): number {
  const byTcfc = new Map<string, Set<number>>()
  for (const [tc, fc, seq] of reqIds) {
    const key = `${tc}:${fc}`
    let set = byTcfc.get(key)
    if (set === undefined) {
      set = new Set<number>()
      byTcfc.set(key, set)
    }
    set.add(Number.parseInt(seq, 10))
  }
  let gaps = 0
  for (const seqSet of byTcfc.values()) {
    const seqs = [...seqSet].sort((a, b) => a - b)
    for (let i = 1; i < seqs.length; i += 1) {
      if (seqs[i] !== (seqs[i - 1] ?? 0) + 1) gaps += 1
    }
  }
  return gaps
}

function checkFpUniqueness(entries: readonly JsonRecord[]): string[] {
  const fpCounts = new Map<string, number>()
  for (const e of entries) {
    const fp = entryAnchor(e)
    if (fp && !SAFE_ANCHOR_VALUES.has(fp)) fpCounts.set(fp, (fpCounts.get(fp) ?? 0) + 1)
  }
  const violations = [...fpCounts.entries()].filter(([, c]) => c > 1).map(([fp]) => fp).sort(compareStrings)
  if (violations.length === 0) return []
  return [`[FP-UNIQUE] ${violations.length} 个锚点对应多 REQ（待拆分/合并裁决）: ${pyRepr(violations.slice(0, 8))}`]
}

function checkCollapseLossless(driftDict: JsonRecord): string[] {
  const loss = asArray(driftDict.collapse_loss_report)
  if (loss.length === 0) return []
  return [`[COLLAPSE-LOSS] 折叠丢失 ${loss.length} 个指标值（违反零丢失不变式）: ${pyRepr(loss.slice(0, 3))}`]
}

function gq8ValueAnchorsAudit(config: JsonRecord, prdText: string, cwd = '.'): string[] {
  const issues: string[] = []
  const stats = auditValueAnchorsStats(config, prdText, cwd)
  if (stats.total === 0) {
    issues.push('[GQ-8] 无可审计项（A.6 中无 FP 带 slot 必填参数，或 slot schema 未加载 / PRD A.6 解析失败）')
    return issues
  }
  if (Number(stats.fail) > 0) {
    issues.push(`[GQ-8] ${pyStr(stats.fail)} 项必填参数未填充（空/占位符/缺失）: ${pyRepr(stats.mismatches)}`)
  }
  return issues
}

function gq14BaselineDiff(prdText: string, baselinePath: string, cwd = '.'): JsonRecord {
  const result: JsonRecord = {
    DRIFT: 0, MISSING: 0, VALUE_SHIFT: 0,
    PRIORITY_REGRESSION: 0, ARCH_SHIFT: 0, APPENDIX_MISSING: 0,
    has_baseline: false,
  }
  if (!baselinePath || !existsSync(resolve(cwd, baselinePath))) return result
  result.has_baseline = true
  const baseText = readUtf8(resolve(cwd, baselinePath), true)
  const reqMap = (t: string): Map<string, [string, string]> => {
    const m = new Map<string, [string, string]>()
    for (const line of t.split('\n')) {
      if (!line.startsWith('| REQ-')) continue
      const cols = line.split('|').map(c => c.trim())
      if (cols.length < 8) continue
      m.set(cols[1] ?? '', [cols[5] ?? '', cols[4] ?? ''])
    }
    return m
  }
  const newMap = reqMap(prdText)
  const baseMap = reqMap(baseText)
  result.DRIFT = Math.abs(newMap.size - baseMap.size)
  result.MISSING = [...baseMap.keys()].filter(k => !newMap.has(k)).length
  const shift: string[] = []
  const prioReg: string[] = []
  for (const [rid, [ac, pri]] of baseMap) {
    const nm = newMap.get(rid)
    if (nm !== undefined) {
      if (nm[0] !== ac) shift.push(rid)
      if (nm[1] !== pri) prioReg.push(rid)
    }
  }
  result.VALUE_SHIFT = shift.length
  result.PRIORITY_REGRESSION = prioReg.length
  const baseA = new Set([...baseText.matchAll(/^## A\.\d+/gm)].map(m => m[0]))
  const newA = new Set([...prdText.matchAll(/^## A\.\d+/gm)].map(m => m[0]))
  const missingA = [...baseA].filter(x => !newA.has(x)).length
  result.ARCH_SHIFT = missingA
  result.APPENDIX_MISSING = missingA
  result._shift_ids = shift.slice(0, 8)
  return result
}

const PROTOCOL_TERM_CONFLICT_GROUPS_DEFAULT: string[][] = [
  ['MQTT', 'MQTTS'],
  ['AES/ECB', 'AES/CBC'],
  ['CRC-8', 'CRC-16'],
]

const SCOPE_CUT_PATTERN = /暂不实现|本版不做|本版暂不|暂不做|不在本版本|预留暂未/
const DECISION_REF_PATTERN = /CLQ-\d+|OI-GAP-\d+|OI-\d+|AMB-\d+/

function expandHexRange(m0: string, loHex: string, hiHex: string): string {
  const lo = Number.parseInt(loHex, 16)
  const hi = Number.parseInt(hiHex, 16)
  if (Number.isFinite(lo) && Number.isFinite(hi) && hi - lo >= 0 && hi - lo <= 64) {
    const parts: string[] = []
    for (let x = lo; x <= hi; x += 1) parts.push(`0x${x.toString(16).toUpperCase().padStart(2, '0')}`)
    return parts.join(' ')
  }
  return m0
}

function checkGq15EnumCount(prdText: string): string[] {
  const findings: string[] = []
  for (const line of prdText.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    const cols = line.split('|').map(c => c.trim())
    if (cols.length < 6) continue
    const desc = cols[3] ?? ''
    const ac = cols.length > 5 ? (cols[5] ?? '') : ''
    if (!/指令码|类型码|报警类型|命令码|模式枚举|指令集|状态码映射/.test(desc)) continue
    const descBare = desc.replace(/[（(][^）)]*[)）]/g, ' ')
    const expanded = descBare.replace(
      /0[xX]([0-9A-Fa-f]{2})\s*[~\-至]\s*0[xX]([0-9A-Fa-f]{2})/g,
      (m0, lo: string, hi: string) => expandHexRange(m0, lo, hi),
    )
    const codes = new Set([...expanded.matchAll(/0[xX][0-9A-Fa-f]{2,4}/g)].map(m => m[0]))
    if (codes.size < 3) continue
    const m = /共\s*(\d+)\s*[个项条种类]/.exec(ac) ?? /(\d+)\s*[个项条种类]/.exec(ac)
    if (m === null) continue
    const declared = Number.parseInt(m[1] ?? '0', 10)
    if (declared !== codes.size) {
      const rid = cols[1] ?? ''
      findings.push(`[GQ-15] ${rid}: 描述枚举 ${codes.size} 项 vs 验收声明 ${declared} `
        + `${declared > codes.size ? '多' : '少'}计（${pyRepr([...codes].sort(compareStrings).slice(0, 6))}...）`)
    }
  }
  return findings
}

function checkGq16ProtocolTerms(prdText: string, config: JsonRecord): string[] {
  const groups: string[][] = PROTOCOL_TERM_CONFLICT_GROUPS_DEFAULT.map(g => [...g])
  const extra = asArray(asRecord(config.quality_gates).protocol_term_conflict_groups)
  for (const g of extra) {
    if (Array.isArray(g) && g.length >= 2) groups.push(g.map(pyStr))
  }
  const body = prdText.includes('## A.') ? prdText.split('## A.')[0] ?? prdText : prdText
  const reqLines = body.split('\n').filter(l => l.startsWith('| REQ-'))
  const findings: string[] = []
  for (const grp of groups) {
    const present: Record<string, number> = {}
    for (const t of grp) present[t] = reqLines.filter(l => l.includes(t)).length
    const coexist = grp.filter(t => (present[t] ?? 0) > 0)
    if (coexist.length >= 2) {
      const coexistCounts: Record<string, number> = {}
      for (const t of coexist) coexistCounts[t] = present[t] ?? 0
      findings.push(`[GQ-16] 协议名词表冲突：${grp.join(' vs ')} 同文档共存 `
        + `(${pyRepr(coexistCounts)})——同对象两种写法需人工统一口径`)
    }
  }
  return findings
}

function checkGq17ScopeCutCitation(prdText: string): string[] {
  const findings: string[] = []
  for (const line of prdText.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    if (SCOPE_CUT_PATTERN.test(line) && !DECISION_REF_PATTERN.test(line)) {
      const cols = line.split('|').map(c => c.trim())
      const rid = cols.length > 1 ? (cols[1] ?? '?') : '?'
      findings.push(`[GQ-17] ${rid}: 含范围裁剪表述（暂不实现/本版不做类）但未引用 `
        + 'CLQ/OI/AMB 决议编号——裁剪必须有据可查')
    }
  }
  return findings
}

const REQ_ROW_RE_G18 = /^\|\s*(REQ-([FPHMTR])-(\d{2})\d{4})\s*\|\s*([^|]+)\|/

function checkGq18CrossDomainDup(prdText: string, threshold = 0.7): string[] {
  const rows: Array<[string, string, string, string]> = []
  for (const line of prdText.split('\n')) {
    const m = REQ_ROW_RE_G18.exec(line.trim())
    if (m !== null) rows.push([m[1] ?? '', m[2] ?? '', m[3] ?? '', (m[4] ?? '').trim()])
  }
  const findings: string[] = []
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const r1 = rows[i]
      const r2 = rows[j]
      if (r1 === undefined || r2 === undefined) continue
      if (r1[1] !== r2[1] || r1[2] === r2[2]) continue
      const sim = titleSimilarity(r1[3], r2[3])
      if (sim >= threshold) {
        findings.push(`[GQ-18] 跨域疑似重复: ${r1[0]} '${r1[3].slice(0, 30)}'(fc=${r1[2]}) vs `
          + `${r2[0]} '${r2[3].slice(0, 30)}'(fc=${r2[2]}) sim=${sim.toFixed(2)}——人工定主从或确认合法双条目`)
      }
    }
  }
  return findings
}

/**
 * GQ layer: deterministic checks on the final PRD document.
 * @param config - pipeline config.
 * @param prdPath - final PRD path.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns layer result.
 */
export function checkGq(
  config: JsonRecord,
  prdPath: string,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const printLines = outputLines ?? []
  const issues: string[] = []
  const warnings: string[] = []
  const stats: JsonRecord = {}
  const prdAbs = resolve(cwd, prdPath)
  if (!existsSync(prdAbs)) {
    issues.push(`[GQ-1] PRD 文件不存在: ${prdPath}`)
    return { passed: false, stats, issues, warnings, _layer: 'GQ' }
  }
  const text = readUtf8(prdAbs, true)
  stats.gq_prd_size = pyLen(text)
  stats.gq_prd_lines = (text.match(/\n/g) ?? []).length
  let appendixText = ''
  try {
    const base = basename(prdAbs)
    const dot = base.lastIndexOf('.')
    const stem = dot > 0 ? base.slice(0, dot) : base
    const apx = join(dirname(prdAbs), `${stem}-appendix.md`)
    if (existsSync(apx) && statSync(apx).isFile()) appendixText = readUtf8(apx, true)
  } catch (_error) {
    appendixText = ''
  }
  if (text.trim().length === 0) {
    issues.push('[GQ-1] PRD 文件为空')
    return { passed: false, stats, issues, warnings, _layer: 'GQ' }
  }
  const chapterPatterns: Array<[string, string]> = [
    ['(?:#\\s+第1章|##\\s+§1|##\\s+1\\.)', '文档信息'],
    ['(?:#\\s+第2章|##\\s+§2|##\\s+2\\.)', '产品概述'],
    ['(?:#\\s+第3章|##\\s+§3|##\\s+3\\.)', '需求规格'],
    ['(?:#\\s+第4章|##\\s+§4|##\\s+4\\.)', '性能需求'],
    ['(?:#\\s+第5章|##\\s+§5|##\\s+5\\.)', '硬件需求'],
    ['(?:#\\s+第6章|##\\s+§6|##\\s+6\\.)', '结构需求'],
    ['(?:#\\s+第7章|##\\s+§7|##\\s+7\\.)', '试验验证'],
    ['(?:#\\s+第8章|##\\s+§8|##\\s+8\\.)', '法规认证'],
  ]
  const foundSections = chapterPatterns.filter(([pat]) => new RegExp(pat, 'm').test(text)).length
  stats.gq_section_count = foundSections
  if (foundSections < 6) issues.push(`[GQ-2] 章节完整性不足: ${foundSections}/${chapterPatterns.length}（期望 >= 6）`)
  const reqRows = [...text.matchAll(/^\| REQ-[FPHMTR]-\d+/gm)].length
  stats.gq_req_rows = reqRows
  if (reqRows === 0) issues.push('[GQ-3] PRD 中无标准 REQ 表格行')
  const textNoComments = text.replace(/<!--[\s\S]*?-->/g, '')
  const links = [...textNoComments.matchAll(/\[.+?\]\((.+?)\)/g)].map(m => m[1] ?? '')
  stats.gq_link_count = links.length
  if (links.length === 0) warnings.push('[GQ-4] PRD 中无超链接')
  else {
    let broken = 0
    const prdDir = dirname(prdAbs)
    for (const link of links.slice(0, 200)) {
      if (!link.startsWith('http://') && !link.startsWith('https://') && !link.startsWith('#') && !link.startsWith('mailto:')) {
        const lp = link.includes('#') ? link.split('#')[0] ?? '' : link
        if (lp) {
          const resolved = resolve(prdDir, lp)
          if (!existsSync(resolved)) broken += 1
        }
      }
    }
    if (broken > 0) warnings.push(`[GQ-4] ${broken}/${Math.min(links.length, 200)} 内部链接目标不存在（从PRD目录解析）`)
  }
  const extractedAbs = resolve(cwd, pyStr(config.extracted_dir ?? ''))
  const mergedPath = join(extractedAbs, 'prd-merged.md')
  let mergedEntries: JsonRecord[] = []
  if (existsSync(mergedPath)) {
    mergedEntries = asArray(loadPrdMerged(mergedPath).entries).filter(isRecord)
    const mergedCount = mergedEntries.length
    if (mergedCount > 0) {
      const retention = reqRows / mergedCount
      stats.gq_retention = pyRound(retention, 3)
      if (retention < 0.70) issues.push(`[GQ-5] REQ 保留率 ${pyPercent(retention, 1)} < 70% (${reqRows}/${mergedCount})`)
      else if (retention < 0.85) warnings.push(`[GQ-5] REQ 保留率 ${pyPercent(retention, 1)} < 85% (${reqRows}/${mergedCount})`)
    }
  }
  if (existsSync(mergedPath)) {
    try {
      const gq5bMerged = loadPrdMerged(mergedPath)
      const gq5bEntries = asArray(gq5bMerged.entries).filter(isRecord)
      const rcFail = pyTruthy(Object.hasOwn(asRecord(config.quality_gates), 'reverse_coverage_fail')
        ? asRecord(config.quality_gates).reverse_coverage_fail
        : true)
      const gq5bText = appendixText ? `${text}\n${appendixText}` : text
      const silentLost: string[] = []
      for (const e of gq5bEntries) {
        const fp = entryAnchor(e)
        if (fp && !SAFE_ANCHOR_VALUES.has(fp) && !gq5bText.includes(fp)) silentLost.push(fp)
      }
      stats.gq5b_silent_lost_fp = silentLost.length
      if (silentLost.length > 0) {
        const msg = `[GQ-5b] 反向覆盖：${silentLost.length} 条 merged 锚点在 final PRD `
          + `中无任何出现（静默丢失）: ${pyRepr(silentLost.slice(0, 10))}`
        if (rcFail) issues.push(msg)
        else warnings.push(`${msg} [reverse_coverage_fail=false，降级 WARNING]`)
      }
      const mergedUnN = gq5bEntries.filter((e) => {
        const a = entryAnchor(e)
        return a === 'UNANCHORED' || a === 'UNMATCHED'
      }).length
      stats.gq5b_merged_unanchored = mergedUnN
      if (mergedUnN > 0) {
        const a2Parts = gq5bText.split(/^## A\.2\b/m)
        const a2 = a2Parts.length > 1 ? (a2Parts.at(-1) ?? '').split('## A.3')[0] ?? '' : ''
        const a2Carries = a2.includes('UNANCHORED') || a2.includes('UNMATCHED')
          || a2.includes('NEW-ANCHOR-CANDIDATE') || a2.includes('NEW-LEAF-CANDIDATE')
          || pyRegExp('\\bOI-\\d+\\b').test(a2)
        if (!a2Carries) {
          issues.push(`[GQ-5b] 反向覆盖：merged 有 ${mergedUnN} 条 UNANCHORED/UNMATCHED，`
            + '但 A.2 无 OI/UNANCHORED/UNMATCHED 承载（静默丢失）')
        }
      }
    } catch (error) {
      stats.gq5b_error = errorMessage(error)
    }
  }
  if (existsSync(mergedPath)) {
    const acMissing = checkAcCoverage(text, mergedEntries)
    if (acMissing.length > 0) {
      for (const m of acMissing) warnings.push(`[GQ-6] ${m}`)
      stats.gq_ac_missing = acMissing.length
      if (acMissing.length > 20) {
        issues.push(`[GQ-6] ${acMissing.length} entries have incomplete AC coverage `
          + '(missing mandatory param values in acceptance criteria)')
      }
      try {
        const gapPath = join(extractedAbs, 'gap_registry.json')
        for (const m of acMissing) {
          const parts = m.split(': ')
          const rid = parts[0] ?? '?'
          const desc = parts.length > 1 ? (parts[1] ?? m) : m
          addGap({
            registryPath: gapPath,
            source: 'F4',
            title: `AC coverage gap: ${rid}`,
            description: desc.slice(0, 200),
            severity: 'P2',
            suggestion: '检查 Generate Worker 是否遗漏了 mandatory param 的 AC 判据，或该参数应降级为 should_cover',
            relatedReqId: rid,
          })
        }
      } catch (_error) {
        // Gap-registry write failures do not block GQ.
        void _error
      }
    } else stats.gq_ac_missing = 0
  }
  const qg = asRecord(config.quality_gates)
  if (pyTruthy(Object.hasOwn(qg, 'gq_extra_checks') ? qg.gq_extra_checks : true)) {
    try {
      const gq15 = pyTruthy(Object.hasOwn(qg, 'gq15') ? qg.gq15 : true) ? checkGq15EnumCount(text) : []
      const gq16 = pyTruthy(Object.hasOwn(qg, 'gq16') ? qg.gq16 : true) ? checkGq16ProtocolTerms(text, config) : []
      const gq17 = pyTruthy(Object.hasOwn(qg, 'gq17') ? qg.gq17 : true) ? checkGq17ScopeCutCitation(text) : []
      const gq18 = pyTruthy(Object.hasOwn(qg, 'gq18') ? qg.gq18 : true) ? checkGq18CrossDomainDup(text) : []
      stats.gq15_enum_count_issues = gq15.length
      stats.gq16_protocol_term_issues = gq16.length
      stats.gq17_scope_cut_issues = gq17.length
      stats.gq18_cross_domain_dups = gq18.length
      issues.push(...gq15)
      issues.push(...gq17)
      warnings.push(...gq16)
      warnings.push(...gq18)
      for (const w of gq16) {
        try {
          addGap({
            registryPath: join(extractedAbs, 'gap_registry.json'),
            source: 'VERIFY',
            title: 'CROSS-FP-CONFLICT: 协议名词表冲突',
            description: w.slice(0, 200),
            severity: 'P2',
            suggestion: '人工统一协议名口径（源文档矛盾时登记 AMB 并在 A.4 ADL 记录取信）',
          })
        } catch (_error) {
          // Gap-registry write failures do not block GQ.
        }
      }
    } catch (error) {
      stats.gq_extra_error = errorMessage(error)
    }
  }
  const bodyText = text.includes('## A.') ? text.split('## A.')[0] ?? text : text
  let placeholderCount = 0
  for (const pat of PLACEHOLDER_PATTERNS) {
    placeholderCount += (bodyText.match(new RegExp(pat, 'g')) ?? []).length
  }
  const reqRowsAll = [...bodyText.matchAll(/REQ-[FPHMTR]-\d{6}/g)].length
  let sourceEmpty = 0
  for (const line of bodyText.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    const cols = line.split('|').map(c => c.trim())
    if (cols.length >= 8 && (!cols[6] || ['—', '-', 'N/A', ''].includes(cols[6] ?? ''))) sourceEmpty += 1
  }
  const gq5 = gq5Score(bodyText, reqRows, reqRowsAll, sourceEmpty, placeholderCount, config)
  stats.gq5 = gq5
  const gq5Fail = pyTruthy(Object.hasOwn(qg, 'gq5_fail') ? qg.gq5_fail : false)
  const scores = asRecord(gq5.scores)
  const conFatal = (scores.CON ?? 100) === 0
  if (!pyTruthy(gq5.passed)) {
    let msg: string
    const vetoed = asRecord(gq5.vetoed)
    if (Object.keys(vetoed).length > 0) {
      const vt = Object.entries(vetoed).map(([k, v]) => `${k}=${pyStr(v)}`).join(', ')
      msg = `[GQ-5] 单维否决：${vt} < veto_floor ${pyStr(gq5.veto_floor)}`
        + `（该维致命缺陷不受加权平均 ${pyStr(gq5.weighted)} ≥ 阈值 ${pyStr(gq5.threshold)} 稀释；`
        + `全维 CMP=${pyStr(scores.CMP)},VER=${pyStr(scores.VER)},`
        + `CON=${pyStr(scores.CON)},TRC=${pyStr(scores.TRC)},`
        + `CLR=${pyStr(scores.CLR)},PRI=${pyStr(scores.PRI)}）`
    } else {
      msg = `[GQ-5] 六维评分加权 ${pyStr(gq5.weighted)} < 阈值 ${pyStr(gq5.threshold)} `
        + `(CMP=${pyStr(scores.CMP)},VER=${pyStr(scores.VER)},`
        + `CON=${pyStr(scores.CON)},TRC=${pyStr(scores.TRC)},`
        + `CLR=${pyStr(scores.CLR)},PRI=${pyStr(scores.PRI)})`
    }
    if (gq5Fail || conFatal) {
      if (conFatal && !gq5Fail) msg += ' [U-14: CON=0 致命维度不受校准期豁免，硬阻断]'
      issues.push(msg)
    } else {
      warnings.push(`${msg} [校准期 WARNING，quality_gates.gq5_fail=true 后阻断]`)
    }
  }
  try {
    const a5Text = readUtf8(prdAbs)
    if (a5Text.includes('## A.5')) {
      const a5Sc = asRecord(gq5.scores)
      const a5Labels: Record<string, string> = {
        完整性: 'CMP', 可验证性: 'VER', 一致性: 'CON',
        追溯性: 'TRC', 明确性: 'CLR', 优先级: 'PRI', 加权总分: '加权总分',
      }
      const a5Note: Record<string, string> = {
        CMP: 'REQ 保留率与章节覆盖', VER: '模糊词密度与 AC 量化',
        CON: '重复 REQ-ID / 冲突候选', TRC: '来源为空比例',
        CLR: '占位符 / 未知标记', PRI: '量化 AC 存在与分布',
        加权总分: '≥75 PASS / <75 FAIL',
      }
      const a5Vals: Record<string, unknown[]> = {
        CMP: [a5Sc.CMP, a5Note.CMP],
        VER: [a5Sc.VER, a5Note.VER],
        CON: [a5Sc.CON, a5Note.CON],
        TRC: [a5Sc.TRC, a5Note.TRC],
        CLR: [a5Sc.CLR, a5Note.CLR],
        PRI: [a5Sc.PRI, a5Note.PRI],
        加权总分: [pyRound(Number(gq5.weighted ?? 0), 1), a5Note.加权总分],
      }
      const [a5New, a5Replaced] = fillTableCells(a5Text, '## A.5', a5Labels, 1, [4, 5], a5Vals)
      if (a5Replaced > 0) {
        const a5New2 = a5New.replace(/<!--\s*A\.5\s*placeholder[^>]*-->\n?/g, '')
        writeFileSync(prdAbs, a5New2, 'utf8')
        stats.n23_a5_filled = a5Replaced
        printLines.push(`  [N23] A.5 六维自评回填: ${a5Replaced} 处（CMP/VER/CON/TRC/CLR/PRI/加权 + 说明列）`)
      } else if (a5Text.includes('<!-- AI_FILL')) {
        stats.n23_a5_skeleton_missing = true
        warnings.push('[GQ-5b] A.5 六维自评表含 AI_FILL 占位符但 0 格回填'
          + '（行标签失配）——请检查 A.5 表结构与 _a5_labels 映射')
      } else {
        stats.n23_a5_already_filled = true
      }
    }
  } catch (error) {
    stats.n23_a5_error = errorMessage(error)
  }
  const gq8Text = appendixText ? `${text}\n${appendixText}` : text
  for (const item of gq8ValueAnchorsAudit(config, gq8Text, cwd)) warnings.push(item)
  const baselinePath = pyStr(config.prd_baseline ?? '')
  const gq14 = gq14BaselineDiff(text, baselinePath, cwd)
  stats.gq14 = gq14
  if (pyTruthy(gq14.has_baseline) && (Number(gq14.MISSING) > 0 || Number(gq14.VALUE_SHIFT) > 0)) {
    issues.push(`[GQ-14] 相对基线 ${basename(baselinePath)}: `
      + `DRIFT=${pyStr(gq14.DRIFT)}, MISSING=${pyStr(gq14.MISSING)}, `
      + `VALUE-SHIFT=${pyStr(gq14.VALUE_SHIFT)} ${pyRepr(gq14._shift_ids ?? [])} — `
      + '条目删减/值变化需人工确认')
  }
  if (baselinePath && !pyTruthy(gq14.has_baseline)) {
    warnings.push(`[GQ-14] 配置了基线 ${baselinePath} 但文件不存在，差分跳过`)
  }
  try {
    const g14Text = readUtf8(prdAbs)
    if (g14Text.includes('### GQ-14 差分门禁结果')) {
      const g14Keys = ['DRIFT', 'MISSING', 'VALUE-SHIFT', 'PRIORITY-REGRESSION', 'ARCH-SHIFT', 'APPENDIX-MISSING']
      const g14Labels: Record<string, string> = {}
      for (const k of g14Keys) g14Labels[k] = k
      const g14Vals: Record<string, unknown[]> = {}
      for (const k of g14Keys) {
        const cnt = toInt(gq14[k] ?? 0, 0)
        g14Vals[k] = [
          cnt,
          cnt === 0 ? '—' : (['VALUE-SHIFT', 'ARCH-SHIFT', 'PRIORITY-REGRESSION', 'APPENDIX-MISSING'].includes(k) ? '高' : '中'),
          cnt === 0 ? 'PASS' : 'WARN',
        ]
      }
      const [g14New, g14Replaced] = fillTableCells(g14Text, '### GQ-14 差分门禁结果', g14Labels, 1, [2, 3, 4], g14Vals)
      if (g14Replaced > 0) {
        writeFileSync(prdAbs, g14New, 'utf8')
        stats.n23_gq14_filled = g14Replaced
      }
    }
  } catch (error) {
    stats.n23_gq14_error = errorMessage(error)
  }
  return { passed: issues.length === 0, stats, issues, warnings, _layer: 'GQ' }
}

function checkAcCoverage(prdText: string, mergedEntries: readonly JsonRecord[]): string[] {
  const issues: string[] = []
  const reqAcMap = new Map<string, string>()
  for (const m of prdText.matchAll(/^\|\s*(REQ-[FPHMTR]-\d{6})\s*\|.*?\|.*?\|.*?\|(.*?)\|/gm)) {
    reqAcMap.set(m[1] ?? '', (m[2] ?? '').trim())
  }
  for (const entry of mergedEntries) {
    const reqId = pyStr(entry.req_id ?? '')
    if (!reqId) continue
    const contract = asRecord(entry._ac_contract)
    const mustCover = asArray(contract.must_cover).map(asRecord)
    if (mustCover.length === 0) {
      const params = entry.params
      if (isRecord(params)) {
        for (const [k, v] of Object.entries(params)) {
          if (isRecord(v)) {
            const val = v.value ?? ''
            const unit = v.unit ?? ''
            if (pyTruthy(val) && pyTruthy(unit)) {
              mustCover.push({ param: k, expected_value: pyStr(val), expected_unit: pyStr(unit) })
            }
          }
        }
      }
    }
    if (mustCover.length === 0) continue
    let acText = reqAcMap.get(reqId) ?? ''
    if (!acText) {
      for (const [rid, ac] of reqAcMap) {
        if (rid.replaceAll('-', '') === reqId.replaceAll('-', '')) {
          acText = ac
          break
        }
      }
    }
    if (!acText || ['—', '-', ''].includes(acText)) continue
    for (const paramSpec of mustCover) {
      const searchValue = pyStr(paramSpec.expected_value ?? '')
      const searchUnit = pyStr(paramSpec.expected_unit ?? '')
      const searchPattern = `${searchValue}${searchUnit}`
      if (!acText.includes(searchPattern) && !acText.includes(searchValue)) {
        const paramName = paramSpec.param ?? '?'
        issues.push(`${reqId}: AC missing param '${pyStr(paramName)}' `
          + `(expected '${searchPattern}' not found in AC: '${acText.slice(0, 80)}')`)
      }
    }
  }
  return issues
}

const RE_SUGGEST_CHECK = /建议\s*检查|请检查\s*[:：]?\s*(topic|status|param|字段)/
const UNIT_PAT = pyRegExp(
  '(?<!0x)(-?\\d+(?:\\.\\d+)?)\\s*(ms|s|min|h|V|A|mA|uA|%|℃|°C|dBm|dB|Hz|kHz|MHz|km/h|m/s|Ω|KΩ|kΩ|MΩ|'
  + 'Byte|byte|字节|分钟|秒|小时|毫秒|组|条|帧|次|个|位|通道|倍)(?!\\w)',
  'gi',
)
const HEX_PAT = pyRegExp('\\b0x[0-9A-Fa-f]{2,6}(?![0-9A-Fa-f])', 'g')
const UNIT_ALIAS: Record<string, string> = {
  秒: 's', 分钟: 'min', 小时: 'h', 毫秒: 'ms',
  毫安: 'ma', 兆欧: 'mohm', 字节: 'byte', 位: 'bit',
  组: 'group', 条: 'row', 帧: 'frame', 次: 'count', 个: 'count', 倍: 'x',
}
const SRC_NORM_MAP: Array<[string, string]> = [
  ['分钟', 'min'], ['秒', 's'], ['小时', 'h'], ['毫秒', 'ms'],
  ['字节', 'byte'], ['倍', 'x'], ['位', 'bit'], ['组', 'group'],
  ['条', 'row'], ['帧', 'frame'], ['次', 'count'], ['个', 'count'],
]

function normSourceText(t: string): string {
  let low = t.toLowerCase()
  for (const [zh, en] of SRC_NORM_MAP) low = low.replaceAll(zh, en)
  low = low.replaceAll(' ', '').replaceAll('\u3000', '')
  low = low.replace(/(\d),(\d{3})/g, '$1$2')
  low = low.replace(/(\d{2,})-(\d{2,})/g, '$1$2')
  low = low.replace(/(?<![a-zA-Z0-9])0+(?=[1-9])/g, '')
  return low
}

function normUnit(u: string): string {
  const trimmed = u.trim()
  const low = trimmed.toLowerCase()
  if (Object.hasOwn(UNIT_ALIAS, trimmed)) return UNIT_ALIAS[trimmed] ?? low
  return Object.hasOwn(UNIT_ALIAS, low) ? (UNIT_ALIAS[low] ?? low) : low
}

function extractAcTokens(ac: string): string[] {
  const tokens: string[] = []
  for (const m of ac.matchAll(UNIT_PAT)) {
    tokens.push(`${m[1] ?? ''}${normUnit(m[2] ?? '')}`)
  }
  for (const m of ac.matchAll(HEX_PAT)) tokens.push(m[0].toLowerCase())
  return tokens
}

function resolveSourceFiles(sourceCol: string): string[] {
  return [...sourceCol.matchAll(/inputs\/parsed\/[^\s\]]+\.md/g)].map(m => m[0])
}

function checkAcSourceValues(
  prdText: string,
  prdPath = '',
  cwd = '.',
): [string[], number, number] {
  const issues: string[] = []
  let rows = 0
  let checked = 0
  const lenientUnits = new Set(['byte', 'bit', 'group', 'row', 'frame', 'count', 'min', 's', 'h'])
  const prdDir = prdPath ? dirname(resolve(cwd, prdPath)) : resolve(cwd, '.')
  const srcCache = new Map<string, string | null>()
  for (const line of prdText.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    const cols = line.split('|').map(c => c.trim())
    if (cols.length < 8) continue
    const acCol = cols[5] ?? ''
    const sourceCol = cols[6] ?? ''
    const reqId = cols[1] ?? ''
    rows += 1
    if (['[NEEDS CLARIFICATION]', 'CLQ', 'AMB', '待澄清'].some(k => acCol.includes(k))) continue
    const tokens = extractAcTokens(acCol)
    if (tokens.length === 0) continue
    const srcs = resolveSourceFiles(sourceCol)
    if (srcs.length === 0) continue
    const srcTexts: string[] = []
    for (const s of srcs) {
      if (srcCache.has(s)) {
        const cached = srcCache.get(s)
        if (cached !== null && cached !== undefined) srcTexts.push(cached)
        continue
      }
      const candidates = [
        resolve(cwd, 'project', s),
        resolve(prdDir, '..', '..', s),
        resolve(cwd, s),
        resolve(prdDir, s),
      ]
      let found: string | null = null
      for (const c of candidates) {
        if (existsSync(c)) {
          found = c
          break
        }
      }
      if (found !== null) {
        const t = normSourceText(readUtf8(found, true))
        srcCache.set(s, t)
        srcTexts.push(t)
      } else {
        srcCache.set(s, null)
      }
    }
    if (srcTexts.length === 0) continue
    checked += 1
    const missing: string[] = []
    for (const tok of tokens) {
      if (srcTexts.some(st => st.includes(tok))) continue
      const m = /^(-?\d+(?:\.\d+)?)([a-z]+)$/.exec(tok)
      if (m !== null && lenientUnits.has(m[2] ?? '')) {
        const num = m[1] ?? ''
        const re = pyRegExp(`\\b${num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        if (srcTexts.some(st => re.test(st))) continue
      }
      missing.push(tok)
    }
    if (missing.length > 0) {
      issues.push(`[RQ-9b] ${reqId}: 验收准则数值在引用源中未找到 (HALLUCINATED-VALUE 候选): `
        + `${pyRepr(missing.slice(0, 6))}${missing.length > 6 ? '...' : ''} — 源: ${srcs[0] ?? ''}`)
    }
  }
  return [issues, rows, checked]
}

function checkPlaceholderResidue(prdText: string): string[] {
  const issues: string[] = []
  const textForCheck = prdText.replace(/\[(UNANCHORED|PARENT-DOC|VERSION|DOC-DATE|NAME|CUSTOMER|MODEL)[-_A-Z]*PENDING\]/g, '')
  for (const pat of PLACEHOLDER_PATTERNS) {
    const hits = [...textForCheck.matchAll(new RegExp(pat, 'g'))]
    if (hits.length > 0) {
      const first = hits[0]
      const start = first?.index ?? 0
      const end = start + (first?.[0]?.length ?? 0)
      const ctx = prdText.slice(Math.max(0, start - 40), end + 40).replaceAll('\n', ' ')
      issues.push(`[RQ-6b] 占位符残留 ${hits.length} 处 (模式 ${pyRepr(pat)}): ...${ctx}...`)
    }
  }
  return issues
}

function checkSuggestCheckResidue(prdText: string): string[] {
  const issues: string[] = []
  for (const line of prdText.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    const cols = line.split('|').map(c => c.trim())
    if (cols.length < 8) continue
    if (RE_SUGGEST_CHECK.test(cols[5] ?? '')) {
      issues.push(`[RQ-9a] ${cols[1] ?? ''}: 验收准则含'建议检查'指令文本（'建议'≠MUST，不可作判据）`)
    }
  }
  return issues
}

function checkRenderRate(prdText: string, a6ReqIds: ReadonlySet<string>, bodyReqIds: ReadonlySet<string>): string[] {
  const issues: string[] = []
  const a6Only = [...a6ReqIds].filter(r => !bodyReqIds.has(r))
  const a6OnlyReal = a6Only.filter(r => !/REQ-[FPHMTR]-990\d{3}/.test(r))
  if (a6OnlyReal.length > 0) {
    const a6Section = prdText.includes('## A.6') ? (prdText.split('## A.6').at(-1) ?? '') : ''
    const marked = ['supplement', 'UNRENDERED', 'shadow', '补充需求'].some(k => a6Section.includes(k))
    if (!marked) {
      issues.push(`[RQ-9c] A.6 含 ${a6OnlyReal.length} 条 body 中不可见的需求（supplement 影子），`
        + `且 A.6 未显式标注 supplement/UNRENDERED 拆分: ${pyRepr(a6OnlyReal.sort(compareStrings).slice(0, 5))}`
        + (a6OnlyReal.length > 5 ? '...' : ''))
    }
  }
  return issues
}

const RESERVED_MARKERS = ['暂不做', '暂不需要做', '暂无需支持', '暂不启用', '未启用']
const NEAR_DIST = 30

function sectionWindow(sourceText: string, secRef: string): string {
  const esc = secRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let m = new RegExp(`^(#{1,4})\\s+[^\\n]*${esc}(?![0-9])[^\\n]*$`, 'm').exec(sourceText)
  if (m === null) {
    m = pyRegExp(`^(#{1,4})\\s*[^\\n]*\\b${esc}(?![0-9])\\b[^\\n]*$`, 'm').exec(sourceText)
    if (m === null) return ''
  }
  const depth = (m[1] ?? '').length
  const start = m.index + m[0].length
  const nxt = new RegExp(`^(#{1,${depth}})\\s+`, 'm')
  const rest = sourceText.slice(start)
  const n = nxt.exec(rest)
  const end = n !== null ? start + n.index : sourceText.length
  return sourceText.slice(start, end)
}

function nearReservedMarker(window: string, token: string, dist = NEAR_DIST): boolean {
  const idx = window.indexOf(token)
  if (idx < 0) return false
  for (const marker of RESERVED_MARKERS) {
    const mi = window.indexOf(marker)
    if (mi >= 0 && Math.abs(mi - idx) <= dist) return true
  }
  return false
}

function checkReservedAsMust(prdText: string, prdPath = '', cwd = '.'): string[] {
  const issues: string[] = []
  const prdDir = prdPath ? dirname(resolve(cwd, prdPath)) : resolve(cwd, '.')
  for (const line of prdText.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    const cols = line.split('|').map(c => c.trim())
    if (cols.length < 8) continue
    const reqId = cols[1] ?? ''
    const prio = cols[4] ?? ''
    const sourceCol = cols[6] ?? ''
    if (prio !== 'MUST') continue
    const srcs = resolveSourceFiles(sourceCol)
    if (srcs.length === 0) continue
    let secs = [...sourceCol.matchAll(/§(\d+(?:\.\d+)*)/g)].map(m => m[1] ?? '')
    if (secs.length === 0) secs = [...sourceCol.matchAll(/(?<![\w.])(\d+\.\d+)(?![\d.])/g)].map(m => m[1] ?? '')
    if (secs.length === 0) continue
    const sec = secs.at(-1) ?? ''
    const s = srcs[0] ?? ''
    const candidates = [
      resolve(cwd, 'project', s),
      resolve(prdDir, '..', '..', s),
      resolve(cwd, s),
      resolve(prdDir, s),
    ]
    const found = candidates.find(c => existsSync(c))
    if (found === undefined) continue
    const srcText = readUtf8(found, true)
    const window = sectionWindow(srcText, sec)
    if (!window) continue
    const hexCodes = [...`${cols[2] ?? ''}${cols[5] ?? ''}`.matchAll(/0x[0-9A-Fa-f]{2,4}/g)].map(m => m[0])
    if (hexCodes.length > 0) {
      const hit = hexCodes.filter(c => nearReservedMarker(window, c.toLowerCase()))
      if (hit.length > 0) {
        issues.push(`[RQ-9d] ${reqId}: 源 §${sec} 中码 ${hit[0] ?? ''} 邻接'预留/暂不做'标记但优先级=MUST `
          + '— 应为 SHOULD 或挂 [NEEDS CLARIFICATION]')
      }
    } else if (pyLen(window) < 1500) {
      for (const marker of RESERVED_MARKERS) {
        if (window.includes(marker)) {
          issues.push(`[RQ-9d] ${reqId}: 引用源 §${sec} 含 '${marker}' 标记但优先级=MUST `
            + '— 应为 SHOULD 或挂 [NEEDS CLARIFICATION]')
          break
        }
      }
    }
  }
  return issues
}

function checkCg53bParamKeyLanguage(mergedData: JsonRecord, config: JsonRecord, cwd = '.'): JsonRecord {
  const contract: Record<string, Set<string>> = {}
  for (const [aid, e] of Object.entries(loadAnchorUniverse(config, cwd))) {
    if (!isRecord(e)) continue
    const names = new Set<string>()
    for (const v of asArray(e.value_anchors)) {
      if (isRecord(v) && pyTruthy(v.param)) names.add(pyStr(v.param).trim())
    }
    if (names.size > 0) contract[aid] = names
  }
  const SNAKE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
  const PROTOCOL_KEYS = new Set(['cmd_id', 'cmd', 'crc', 'tlv_tag', 'did', 'fid', 'msg_id', 'can_id', 'sid', 'nvm_addr'])
  const isProtocolLiteral = (k: string): boolean => {
    if (/[A-Z]/.test(k)) return true
    if (k.toLowerCase().startsWith('0x')) return true
    if (PROTOCOL_KEYS.has(k.toLowerCase())) return true
    for (const seg of k.split('_')) {
      if (seg && /\d/.test(seg) && /[A-Za-z]/.test(seg)) return true
    }
    return false
  }
  const errors: Array<[string, unknown]> = []
  const warns: Array<[string, unknown]> = []
  const seen = new Set<string>()
  const derivedMetaKeys = new Set(['derived_from_anchor', 'derived_from_fingerprint', 'derivation_rule', 'standard_ref'])
  for (const eRaw of asArray(mergedData.entries).filter(isRecord)) {
    const fp = entryAnchor(eRaw)
    if (SAFE_ANCHOR_VALUES.has(fp)) continue
    if (!fp || !'PHMTR'.includes(fp[0] ?? '')) continue
    const params = eRaw.params ?? {}
    if (!isRecord(params)) continue
    const tags = asArray(eRaw.tags)
    const isDerived = pyTruthy(eRaw._derived) || tags.includes('[T-DERIVED]')
      || pyStr(eRaw.source_text ?? '').startsWith('[T-DERIVED')
    const stext = pyStr(eRaw.source_text ?? '').toLowerCase()
    const ct = Object.hasOwn(contract, fp) ? contract[fp] : null
    for (const pk of Object.keys(params)) {
      const pkl = pyStr(pk).trim().toLowerCase()
      if (seen.has(pkl)) continue
      seen.add(pkl)
      if (isDerived && derivedMetaKeys.has(pk)) continue
      if (!SNAKE_RE.test(pkl)) continue
      if (stext.includes(pkl)) continue
      if (isProtocolLiteral(pk)) continue
      if (ct !== null && ct !== undefined) {
        if (!new Set([...ct].map(c => c.toLowerCase())).has(pkl)) warns.push([fp, pk])
      } else {
        errors.push([fp, pk])
      }
    }
  }
  return {
    errors,
    warns,
    stats: {
      cg53b_fabricated_keys: errors.length,
      cg53b_contract_variant_keys: warns.length,
      cg53b_scanned_keys: seen.size,
    },
  }
}

function checkRq8Hallucination(mergedData: JsonRecord, config: JsonRecord, cwd = '.'): Array<[string, unknown]> {
  const allow = new Set<string>()
  for (const e of Object.values(loadAnchorUniverse(config, cwd))) {
    if (!isRecord(e)) continue
    for (const t of asArray(e.keywords)) {
      const s = pyStr(t).trim().toLowerCase()
      if (s) allow.add(s)
    }
    for (const va of asArray(e.value_anchors)) {
      if (isRecord(va)) {
        const s = pyStr(va.param || '').trim().toLowerCase()
        if (s) allow.add(s)
      }
    }
  }
  const judgeWhitelist = asRecord(config.domain_judge).param_whitelist
  for (const pw of (pyTruthy(judgeWhitelist) ? asArray(judgeWhitelist) : asArray(config.param_whitelist))) {
    const s = pyStr(pw).trim().toLowerCase()
    if (s) allow.add(s)
  }
  const WORD_RE = /^[a-z][a-z0-9_]{2,}$/
  const FABRIC_RE = /(timeout|_min$|_max$|_sec$|_limit$|_threshold$|_interval$|_rate$|_cnt$|_count$)/
  const suspects: Array<[string, unknown]> = []
  const seen = new Set<string>()
  for (const eRaw of asArray(mergedData.entries).filter(isRecord)) {
    const fp = entryAnchor(eRaw)
    if (SAFE_ANCHOR_VALUES.has(fp)) continue
    const params = eRaw.params ?? {}
    if (!isRecord(params)) continue
    const stext = pyStr(eRaw.source_text ?? '').toLowerCase()
    for (const pk of Object.keys(params)) {
      const pkl = pyStr(pk).trim().toLowerCase()
      if (!WORD_RE.test(pkl)) continue
      if (seen.has(pkl)) continue
      if (allow.has(pkl) || stext.includes(pkl)) continue
      if (!FABRIC_RE.test(pkl)) continue
      seen.add(pkl)
      suspects.push([fp, pk])
    }
  }
  return suspects
}

const RQ10_KEY_RE = /(?<![A-Za-z0-9_./-])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:：=]/g
const RQ10_KEY_WHITELIST = new Set(['req_id', 'type_code', 'a6_index', 'fidelity_check'])
// oxlint-disable-next-line @stylistic/max-len
const RQ10_DUP_UNIT_RE = /\d(?:(?<u2>(?![xX]{2,})[A-Za-z]{2,4})\k<u2>(?![A-Za-z0-9])|(?<u1>[VWKshN])\k<u1>(?![A-Za-z0-9])|(?<cjk>[倍秒分时天伏安瓦赫兆])\k<cjk>)/g
const RQ10_DERIVED_FROM_RE = /derived\s+from/gi
const RQ10_UNKNOWN_CH_RE = /^#{2,3} [\d.]+\s*UNKNOWN\s*$/gm

function checkRq10LanguageQuality(prdText: string): JsonRecord {
  const issues: string[] = []
  const stats: JsonRecord = {}
  let bodyStart = prdText.indexOf('## 3.2')
  if (bodyStart < 0) bodyStart = prdText.indexOf('# 第3章')
  const bodyEndMatch = bodyStart >= 0 ? /^#{1,2} (?:附录|A\.)/m.exec(prdText.slice(bodyStart)) : null
  const bodyEnd = bodyEndMatch !== null && bodyEndMatch.index !== undefined ? bodyStart + bodyEndMatch.index : pyLen(prdText)
  let body = bodyStart >= 0 ? prdText.slice(bodyStart, bodyEnd) : ''
  body = body.replace(/```[\s\S]*?```/g, '')
  const bodyNobr = body.replace(/\[[^\]\n]*\]/g, '')
  const allKeys = [...bodyNobr.matchAll(RQ10_KEY_RE)].map(m => m[1] ?? '').filter(k => !RQ10_KEY_WHITELIST.has(k))
  const bodyKeySet = new Set([...body.matchAll(RQ10_KEY_RE)].map(m => m[1] ?? ''))
  const exempt = [...new Set([...bodyKeySet].filter(k => !allKeys.includes(k) && !RQ10_KEY_WHITELIST.has(k)))].sort(compareStrings)
  stats.rq10_en_machine_keys = allKeys.length
  stats.rq10_source_verbatim_exempt = exempt.length
  if (allKeys.length > 0) {
    issues.push(`[RQ-10a] 正文 ${allKeys.length} 处英文机器键残留（词典缺口/未中文化）: `
      + pyRepr([...new Set(allKeys)].sort(compareStrings).slice(0, 8)))
  }
  const dups = [...body.matchAll(RQ10_DUP_UNIT_RE)]
  stats.rq10_dup_units = dups.length
  if (dups.length > 0) issues.push(`[RQ-10b] 正文 ${dups.length} 处重复单位（模板字面单位×params 单位双写）`)
  const dfs = [...body.matchAll(RQ10_DERIVED_FROM_RE)].length
  stats.rq10_derived_from_notes = dfs
  if (dfs > 0) issues.push(`[RQ-10c] 正文 ${dfs} 处 'derived from' 英文尾注（应为「派生自」）`)
  const unks = [...body.matchAll(RQ10_UNKNOWN_CH_RE)].length
  stats.rq10_unknown_sections = unks
  if (unks > 0) issues.push(`[RQ-10d] 正文出现 UNKNOWN 兜底章节名 ${unks} 处（域兜底/待锚定应显式中文名）`)
  return { issues, stats }
}

/**
 * RQ layer: review-quality deterministic checks.
 * @param config - pipeline config.
 * @param prdPath - final PRD path.
 * @param mergedPath - merged document path.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns layer result.
 */
export function checkRq(
  config: JsonRecord,
  prdPath: string,
  mergedPath: string,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const printLines = outputLines ?? []
  const issues: string[] = []
  const warnings: string[] = []
  const stats: JsonRecord = {}
  const prdAbs = resolve(cwd, prdPath)
  if (!existsSync(prdAbs)) {
    issues.push(`[RQ-0] PRD 文件不存在: ${prdPath}`)
    return { passed: false, stats, issues, warnings, _layer: 'RQ' }
  }
  const text = readUtf8(prdAbs, true)
  stats.rq_prd_size = pyLen(text)
  stats.rq_prd_lines = (text.match(/\n/g) ?? []).length
  const chapterMarkers: Array<[string, string]> = [
    ['#\\s+第1章|##\\s+§1|##\\s+1\\.', '文档信息'],
    ['#\\s+第2章|##\\s+§2|##\\s+2\\.', '产品概述'],
    ['#\\s+第3章|##\\s+§3|##\\s+3\\.', '需求规格'],
    ['#\\s+第4章|##\\s+§4|##\\s+4\\.', '性能需求'],
    ['#\\s+第5章|##\\s+§5|##\\s+5\\.', '硬件需求'],
    ['#\\s+第6章|##\\s+§6|##\\s+6\\.', '结构需求'],
    ['#\\s+第7章|##\\s+§7|##\\s+7\\.', '试验验证'],
    ['#\\s+第8章|##\\s+§8|##\\s+8\\.', '法规认证'],
  ]
  for (const [marker, name] of chapterMarkers) {
    if (!new RegExp(marker).test(text)) warnings.push(`[RQ-1] 缺少章节: ${name}`)
  }
  stats.rq_section_count = chapterMarkers.filter(([m]) => new RegExp(m).test(text)).length
  const body = text.includes('## A.') ? text.split('## A.')[0] ?? text : text
  const reqIds: Array<[string, string, string]> = [...body.matchAll(/REQ-([FPHMTR])-(\d{2})(\d{4})/g)]
    .map(m => [m[1] ?? '', m[2] ?? '', m[3] ?? ''])
  stats.rq_req_id_count = reqIds.length
  const gaps = countReqIdGaps(reqIds)
  if (gaps > 0) warnings.push(`[RQ-2] ${gaps} 处 REQ-ID 跳号（按 type+fc 分段，已去重）`)
  stats.rq_req_id_gaps = gaps
  const sourceIssues: string[] = []
  const sourceStats = { total: 0, valid_link: 0, source_path_pending: 0, empty: 0, text_only: 0 }
  for (const line of text.split('\n')) {
    if (!line.startsWith('| REQ-')) continue
    const cols = line.split('|').map(c => c.trim())
    if (cols.length < 8) continue
    const sourceCol = cols[6] ?? ''
    const reqId = cols[1] ?? ''
    sourceStats.total += 1
    if (!sourceCol || ['—', '-', 'N/A', ''].includes(sourceCol)) {
      sourceStats.empty += 1
      sourceIssues.push(`[RQ-3a] ${reqId}: 来源列为空`)
    } else if (sourceCol.includes('SOURCE-PATH-PENDING')) {
      sourceStats.source_path_pending += 1
      sourceIssues.push(`[RQ-3b] ${reqId}: 来源标记为 SOURCE-PATH-PENDING`)
    } else if (sourceCol.startsWith('[') && sourceCol.includes('](../../inputs/')) {
      sourceStats.valid_link += 1
    } else {
      sourceStats.text_only += 1
    }
  }
  stats.rq_source = sourceStats
  const validOrText = sourceStats.valid_link + sourceStats.text_only
  const total = sourceStats.total
  if (total > 0) {
    const coveragePct = validOrText / total
    const emptyPct = sourceStats.empty / total
    const pendingPct = sourceStats.source_path_pending / total
    if (sourceStats.empty > 0) {
      issues.push(`[RQ-3-BLOCKING] ${sourceStats.empty}/${total} 条需求来源列为空 `
        + `(${pyPercent(emptyPct, 1)}) — 禁止通过，必须回修`)
    }
    if (pendingPct > 0.15) {
      issues.push(`[RQ-3-WARNING] ${sourceStats.source_path_pending}/${total} 条需求 `
        + `标记为 SOURCE-PATH-PENDING (${pyPercent(pendingPct, 1)}) > 15% 阈值`)
    }
    if (coveragePct < 0.85) {
      issues.push(`[RQ-3-INFO] 来源有效率 ${validOrText}/${total} = ${pyPercent(coveragePct, 1)} < 85%`)
    }
    printLines.push(`  RQ-3 来源覆盖: ${total} 条, 有效链接=${sourceStats.valid_link}, `
      + `纯文本=${sourceStats.text_only}, `
      + `PENDING=${sourceStats.source_path_pending}, `
      + `空=${sourceStats.empty} `
      + `→ 有效率=${pyPercent(coveragePct, 1)}`)
  }
  void sourceIssues
  let mergedData: JsonRecord = {}
  if (existsSync(resolve(cwd, mergedPath))) {
    mergedData = loadPrdMerged(resolve(cwd, mergedPath))
    const mergedFps = new Set(asArray(mergedData.entries).filter(isRecord).map(entryAnchor).filter(Boolean))
    const a6Fps = new Set<string>()
    const a6Match = /## A\.6[\s\S]*?\n```ya?ml\n([\s\S]*?)\n```/.exec(text)
    const a6Match2 = /a6_index:\s*\n((?:\s+-.*\n)+)/.exec(text)
    if (a6Match !== null) {
      try {
        const a6Data = asRecord(loadYaml(a6Match[1] ?? ''))
        const list = Object.hasOwn(a6Data, 'entries') ? a6Data.entries : (a6Data.a6_index ?? [])
        for (const e of asArray(list)) {
          const fp = isRecord(e) ? entryAnchor(e) : ''
          if (fp) a6Fps.add(fp)
        }
      } catch (_error) {
        // Malformed A.6 YAML skips RQ-4 anchor extraction.
        void _error
      }
    } else if (a6Match2 !== null) {
      try {
        const a6Data = asRecord(loadYaml(a6Match2[0] ?? ''))
        for (const e of asArray(a6Data.a6_index)) {
          const fp = isRecord(e) ? entryAnchor(e) : ''
          if (fp) a6Fps.add(fp)
        }
      } catch (_error) {
        // Malformed A.6 YAML skips RQ-4 anchor extraction.
        void _error
      }
    }
    const missingInA6 = [...mergedFps].filter(fp => !a6Fps.has(fp) && !SAFE_ANCHOR_VALUES.has(fp))
    stats.rq_merged_fps = mergedFps.size
    stats.rq_a6_fps = a6Fps.size
    if (missingInA6.length > 0) warnings.push(`[RQ-4] merged 中存在但 A.6 缺失的锚点: ${missingInA6.length} 个`)
    if (a6Fps.size > 0) {
      const extraInA6 = [...a6Fps].filter(fp => !mergedFps.has(fp))
      if (extraInA6.length > 0) warnings.push(`[RQ-4] A.6 中存在但 merged 无条目的锚点: ${extraInA6.length} 个`)
    }
  } else {
    warnings.push('[RQ-4] merged 文件不存在，跳过锚点对应检查')
  }
  stats.rq4b_id_format_ok = true
  stats.rq4c_body_to_a6_ok = true
  stats.rq4d_domain_ok = true
  stats.rq4e_body_row_ok = true
  const a6ReqIdSet = new Set<string>()
  const bodyReqIdsAll = new Set<string>()
  const a6Match = /## A\.6[\s\S]*?\n```ya?ml\n([\s\S]*?)\n```/.exec(text)
  if (a6Match !== null) {
    try {
      const a6DataFull = asRecord(loadYaml(a6Match[1] ?? ''))
      const a6EntriesFull = Object.hasOwn(a6DataFull, 'entries') ? asArray(a6DataFull.entries) : asArray(a6DataFull.a6_index)
      const mergedIdsInA6: string[] = []
      const unknownDomains: string[] = []
      for (const eRaw of a6EntriesFull) {
        if (!isRecord(eRaw)) continue
        const rid = pyStr(eRaw.req_id ?? '')
        if (rid) a6ReqIdSet.add(rid)
        if (rid.startsWith('MERGED-')) mergedIdsInA6.push(rid)
        const domain = pyStr(eRaw.domain ?? '')
        if (domain === 'UNKNOWN' || (!domain && rid.startsWith('REQ-'))) {
          unknownDomains.push(`${rid}(domain=${domain || 'EMPTY'})`)
        }
      }
      if (mergedIdsInA6.length > 0) {
        warnings.push(`[RQ-4b] A.6 中存在 ${mergedIdsInA6.length} 个 MERGED-* 格式的 req_id `
          + `(应为 REQ-* 格式，需重跑 splice renumber): ${pyRepr(mergedIdsInA6.slice(0, 5))}`)
        stats.rq4b_id_format_ok = false
      }
      if (unknownDomains.length > 0) {
        warnings.push(`[RQ-4d] A.6 中存在 ${unknownDomains.length} 个 domain=UNKNOWN 或为空的条目 `
          + `(应从锚点索引派生): ${pyRepr(unknownDomains.slice(0, 5))}`)
        stats.rq4d_domain_ok = false
      }
      const bodyTextA6 = text.includes('## A.') ? text.split('## A.')[0] ?? text : text
      for (const m of bodyTextA6.matchAll(/REQ-[FPHMTR]-\d{6}/g)) bodyReqIdsAll.add(m[0])
      const bodyNotInA6 = [...bodyReqIdsAll].filter(r => !a6ReqIdSet.has(r) && !/REQ-[FPHMTR]-990\d{3}/.test(r))
      if (bodyNotInA6.length > 0) {
        issues.push(`[RQ-4c] Body 中存在 ${bodyNotInA6.length} 个 REQ-ID 在 A.6 中无对应映射 `
          + `(A.6 缺失条目或 renumber 遗漏): ${pyRepr(bodyNotInA6.sort(compareStrings).slice(0, 5))}`)
        stats.rq4c_body_to_a6_ok = false
      }
    } catch (_error) {
      // Malformed A.6 YAML skips RQ-4b/c/d checks.
      void _error
    }
  }
  const bodyText = text.includes('## A.') ? text.split('## A.')[0] ?? text : text
  const malformedRows: string[] = []
  for (const m of bodyText.matchAll(/\| (REQ-[FPHMTR]-\d{6})\s*\|/g)) {
    const rid = m[1] ?? ''
    const rowStart = m.index ?? 0
    const rowEnd = bodyText.indexOf('\n', rowStart)
    const row = rowEnd > 0 ? bodyText.slice(rowStart, rowEnd) : bodyText.slice(rowStart, rowStart + 300)
    const cols = row.split('|').map(c => c.trim())
    const validCols = cols.filter(c => c && !c.startsWith('<!--'))
    if (pyLen(row) < 80 || validCols.length < 4) {
      malformedRows.push(`${rid}(cols=${validCols.length},len=${pyLen(row)})`)
    }
  }
  if (malformedRows.length > 0) {
    warnings.push(`[RQ-4e] Body 中存在 ${malformedRows.length} 个疑似残缺的 REQ 表格行 `
      + `(列数<4或行过短，可能为 IQ-16 升级残留): ${pyRepr(malformedRows.slice(0, 5))}`)
    stats.rq4e_body_row_ok = false
  }
  for (const it of checkPlaceholderResidue(text)) issues.push(it)
  for (const it of checkSuggestCheckResidue(text)) issues.push(it)
  const [acIssues, acRows, acChecked] = checkAcSourceValues(text, prdPath, cwd)
  const rq9bFail = pyTruthy(Object.hasOwn(asRecord(config.quality_gates), 'rq9b_fail') ? asRecord(config.quality_gates).rq9b_fail : false)
  if (rq9bFail) issues.push(...acIssues)
  else warnings.push(...acIssues)
  stats.rq9b_rows = acRows
  stats.rq9b_checked = acChecked
  for (const it of checkRenderRate(text, a6ReqIdSet, bodyReqIdsAll)) issues.push(it)
  for (const it of checkReservedAsMust(text, prdPath, cwd)) warnings.push(it)
  const clqIndexPath = resolve(cwd, pyStr(config.clq_index_path ?? 'project/inputs/clarify/clq_index.json'))
  stats.rq9e_key_clq = 0
  stats.rq9e_clq_lost = 0
  if (existsSync(clqIndexPath) && existsSync(resolve(cwd, mergedPath))) {
    try {
      const clqData: unknown = JSON.parse(readUtf8(clqIndexPath))
      const clqs = isRecord(clqData)
        ? (Object.hasOwn(clqData, 'items') ? asArray(clqData.items) : [])
        : (Array.isArray(clqData) ? clqData : [])
      const keyClqs = clqs.filter((c): c is JsonRecord => isRecord(c) && ['blocking', 'important'].includes(pyStr(c.severity ?? '').toLowerCase()))
      const clq2fp = new Map<string, Set<string>>()
      for (const e of asArray(loadPrdMerged(resolve(cwd, mergedPath)).entries).filter(isRecord)) {
        const fp = pyStr(e.fingerprint || '').trim()
        if (!fp || fp === 'UNANCHORED') continue
        let blob = asArray(e.tags).map(pyStr).join(' ')
        blob += ` ${pyStr(e.acceptance_criteria ?? '')} ${pyStr(e.description ?? '')}`
        for (const cid of new Set([...blob.matchAll(/CLQ-\d{4}/g)].map(m => m[0]))) {
          const set = clq2fp.get(cid) ?? new Set<string>()
          set.add(fp)
          clq2fp.set(cid, set)
        }
      }
      const prdText = existsSync(prdAbs) ? readUtf8(prdAbs) : ''
      const lost: string[] = []
      for (const c of keyClqs) {
        const cid = pyStr(c.clq_id ?? '').trim()
        if (!cid) continue
        const carrying = clq2fp.get(cid) ?? new Set<string>()
        if (carrying.size === 0) continue
        if (![...carrying].some(fp => prdText.includes(fp))) lost.push(cid)
      }
      stats.rq9e_key_clq = keyClqs.length
      stats.rq9e_clq_lost = lost.length
      if (lost.length > 0) {
        const fail = pyTruthy(Object.hasOwn(asRecord(config.quality_gates), 'unconsumed_clq_fail') ? asRecord(config.quality_gates).unconsumed_clq_fail : false)
        const msg = `[RQ-9e] ${lost.length} 个 blocking/important CLQ 的承载条目在 final PRD 中丢失`
          + `（决议静默丢失）: ${pyRepr(lost.slice(0, 10))}`
        if (fail) issues.push(msg)
        else warnings.push(`${msg} [unconsumed_clq_fail=false，advisory]`)
      }
    } catch (error) {
      stats.rq9e_error = errorMessage(error)
    }
  }
  const oiCount = (text.match(/OI-/g) ?? []).length
  const oiPending = (text.match(/OI-.*?(待确认|PENDING|open)/g) ?? []).length
  stats.rq_oi_total = oiCount
  stats.rq_oi_pending = oiPending
  const refTable = /## §1\.2.*?引用文件.*?\n((?:\|.*\n)+)/.exec(text)
  stats.rq_ref_file_count = refTable !== null ? (refTable[1] ?? '').trim().split('\n').length : 0
  if (existsSync(prdAbs)) {
    const prdContent = readUtf8(prdAbs)
    const unanchoredInPrd = (prdContent.match(/\[→/g) ?? []).length
    void unanchoredInPrd
    const unanchoredLegacy = (prdContent.match(/REQ-F-990\d{3}/g) ?? []).length
    if (unanchoredLegacy > 0) {
      issues.push(`[RQ-8] PRD 中存在 ${unanchoredLegacy} 条 REQ-F-990xxx 临时编号 — `
        + '正文不应承载 UNANCHORED（唯一承载=A.2.3），请检查渲染版本/历史残留')
    }
    const unanchoredIds = new Set([...prdContent.matchAll(/REQ-F-990\d{3}/g)].map(m => m[0]))
    const a2Parts = prdContent.split(/^## A\.2\b/m)
    const a2Section = a2Parts.length > 1 ? (a2Parts.at(-1) ?? '').split('## A.3')[0] ?? '' : ''
    const hasOiMarker = a2Section.includes('NEW-ANCHOR-CANDIDATE') || a2Section.includes('NEW-LEAF-CANDIDATE')
      || a2Section.includes('UNANCHORED')
    if (unanchoredIds.size > 0 && !hasOiMarker) {
      issues.push(`[RQ-8] 存在 ${unanchoredIds.size} 条 UNANCHORED (REQ-F-990xxx) 但 A.2 无 `
        + 'NEW-LEAF-CANDIDATE/UNANCHORED OI 追踪 — 需先 auto-anchor 处置或登记 OI')
    }
    const totalPrdEntries = (prdContent.match(/REQ-[FPHMTR]-\d{6}/g) ?? []).length
    if (totalPrdEntries > 0 && unanchoredLegacy / totalPrdEntries > 0.05) {
      const rate = unanchoredLegacy / totalPrdEntries
      issues.push(`[RQ-8] UNANCHORED 留存率 ${unanchoredLegacy}/${totalPrdEntries} = ${pyPercent(rate, 1)} > 5%`
        + ' — 阻断 Generate，请先运行 auto-anchor 处置')
    }
    stats.rq_unanchored_legacy = unanchoredLegacy
    try {
      const suspects = checkRq8Hallucination(mergedData, config, cwd)
      stats.rq8_suspect_fields = suspects.length
      if (suspects.length > 0) {
        warnings.push(`[RQ-8] ${suspects.length} 个可疑自创 param 字段名`
          + '（不在锚点 keywords/value_anchors/source_text，疑似臆造）: '
          + pyRepr(suspects.slice(0, 10).map(s => s[1])))
      }
    } catch (error) {
      stats.rq8_error = errorMessage(error)
    }
    try {
      const cg53b = checkCg53bParamKeyLanguage(mergedData, config, cwd)
      Object.assign(stats, asRecord(cg53b.stats))
      const errors = asArray(cg53b.errors) as Array<[string, unknown]>
      const warns = asArray(cg53b.warns) as Array<[string, unknown]>
      if (errors.length > 0) {
        issues.push(`[C-G5-3b] ${errors.length} 个 Mode B 生造英文键`
          + '（无契约条目键须源文原词中文，协议字面量除外）: '
          + pyRepr(errors.slice(0, 10).map(([, k]) => k)))
      }
      if (warns.length > 0) {
        warnings.push(`[C-G5-3b] ${warns.length} 个契约锚点近义变体键`
          + '（应逐字沿用契约 param 名）: '
          + pyRepr(warns.slice(0, 10).map(([, k]) => k)))
      }
    } catch (error) {
      stats.cg53b_error = errorMessage(error)
    }
  }
  try {
    const rq10 = checkRq10LanguageQuality(text)
    Object.assign(stats, asRecord(rq10.stats))
    issues.push(...asArray(rq10.issues).map(pyStr))
  } catch (error) {
    stats.rq10_error = errorMessage(error)
  }
  return { passed: issues.length === 0, stats, issues, warnings, _layer: 'RQ' }
}

/**
 * Verify partial-extract files after extraction.
 * @param partialDir - partial-extract directory.
 * @param workerReports - optional worker report records.
 * @param cwd - workspace root.
 * @returns verification result.
 */
export function verifyExtractPartials(
  partialDir: string,
  workerReports: readonly JsonRecord[] | null = null,
  cwd = '.',
): JsonRecord {
  const abs = resolve(cwd, partialDir)
  const partialFiles = existsSync(abs) && statSync(abs).isDirectory()
    ? readdirSync(abs).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort()
    : []
  if (partialFiles.length === 0) {
    return { passed: false, files_checked: 0, issues: ['无 partial-extract 文件'], stats: {} }
  }
  let totalEntries = 0
  let unanchored = 0
  const parseFailures: string[] = []
  const mismatchBatches: string[] = []
  const reportMap = new Map<string, number>()
  if (workerReports) {
    for (const r of workerReports) reportMap.set(pyStr(r.batch_id ?? '?'), toInt(r.extracted_count ?? -1, -1))
  }
  const AID_CLEAN = /^[A-Z]-\d{2}-\d{3}$/
  for (const fname of partialFiles) {
    try {
      const entries = loadPartialEntries(join(abs, fname))
      const actual = entries.length
      totalEntries += actual
      const invalidFps: string[] = []
      for (const e of entries) {
        const fp = entryAnchor(e)
        if (fp && !SAFE_ANCHOR_VALUES.has(fp) && !AID_CLEAN.test(fp)) invalidFps.push(fp)
      }
      if (invalidFps.length > 0) {
        const uniq = [...new Set(invalidFps)].sort(compareStrings)
        parseFailures.push(`${fname}: ${uniq.length} 个 anchor_id 格式非法: ${pyRepr(uniq.slice(0, 5))}`
          + '（应为 [A-Z]-\\d{2}-\\d{3}；无法锚定时标 UNMATCHED + unmatched_category）')
      }
      for (const e of entries) {
        if (SAFE_ANCHOR_VALUES.has(entryAnchor(e))) unanchored += 1
      }
      if (workerReports) {
        const bidMatch = /^partial-extract-(\d+)/.exec(fname)
        const bid = bidMatch !== null ? bidMatch[1] : null
        if (bid && reportMap.has(bid)) {
          const reported = reportMap.get(bid) ?? -1
          if (reported >= 0 && Math.max(1, reported) > 0) {
            const diff = Math.abs(actual - reported) / Math.max(1, reported)
            if (diff > 0.10) {
              mismatchBatches.push(`${fname}: worker报告${reported}条, 实际${actual}条 (差异${pyPercent(diff, 1)})`)
            }
          }
        }
      }
    } catch (error) {
      parseFailures.push(`${fname}: ${errorMessage(error)}`)
    }
  }
  const anchoredIssues: string[] = []
  const anchoredWarnings: string[] = []
  if (totalEntries > 0) {
    const unanchoredRate = unanchored / totalEntries
    const detail = '排查方向：① brief 候选锚点集是否覆盖不足（P0-1 禁读 anchor_index.json 后无兜底）'
      + '② worker 是否把可锚定内容误判为 UNMATCHED。'
      + '注意 UNMATCHED 经 domain-judge 只补『域』不补『锚点』，此损失不可下游回收。'
    if (unanchoredRate > UNANCHORED_RATE_MAX) {
      anchoredIssues.push(`[R4/EQ-4] 锚定率 ${pyPercent(1 - unanchoredRate, 1)}`
        + `（UNANCHORED ${unanchored}/${totalEntries} = ${pyPercent(unanchoredRate, 1)}`
        + ` > 阻断线 ${pyPercent(UNANCHORED_RATE_MAX)}）—— 大量内容未挂到锚点，可追溯性受损。${detail}`)
    } else if (unanchoredRate > UNANCHORED_RATE_WARN) {
      anchoredWarnings.push(`[R4/EQ-4] 锚定率 ${pyPercent(1 - unanchoredRate, 1)}`
        + `（UNANCHORED ${unanchored}/${totalEntries} = ${pyPercent(unanchoredRate, 1)}`
        + ` > 告警线 ${pyPercent(UNANCHORED_RATE_WARN)}，未达阻断线 ${pyPercent(UNANCHORED_RATE_MAX)}）`
        + `—— 与已验收基线 26.2% 同量级，属已知 T-1 遗留，仅告警不阻断。${detail}`)
    }
  }
  let passed = parseFailures.length === 0 && totalEntries > 0
  if (mismatchBatches.length > 0) passed = false
  if (anchoredIssues.length > 0) passed = false
  return {
    passed,
    files_checked: partialFiles.length,
    total_entries: totalEntries,
    unanchored,
    parse_failures: parseFailures,
    mismatch_batches: mismatchBatches,
    issues: [...parseFailures, ...mismatchBatches, ...anchoredIssues],
    warnings: anchoredWarnings,
    stats: {
      files: partialFiles.length,
      entries: totalEntries,
      unanchored,
      anchored_rate: totalEntries > 0 ? pyRound((totalEntries - unanchored) / totalEntries, 4) : 0.0,
      parse_ok: partialFiles.length - parseFailures.length,
    },
  }
}

/**
 * Verify generate-phase block partial files.
 * @param partialDir - partial directory.
 * @param workerReports - optional worker report records.
 * @param cwd - workspace root.
 * @returns verification result.
 */
export function verifyGeneratePartials(
  partialDir: string,
  workerReports: readonly JsonRecord[] | null = null,
  cwd = '.',
): JsonRecord {
  const abs = resolve(cwd, partialDir)
  const list = (prefix: string): string[] => (existsSync(abs) && statSync(abs).isDirectory()
    ? readdirSync(abs).filter(n => n.startsWith(prefix) && n.endsWith('.md')).sort()
    : [])
  const misnamed = list('prd-block-')
  if (misnamed.length > 0) {
    return {
      passed: false,
      files_checked: 0,
      issues: misnamed.map(f => `误命名文件 ${f}（缺 partial- 前缀），glob 漏匹配会丢 Block。应命名为 partial-${f}`),
      stats: {},
      misnamed_files: misnamed,
    }
  }
  const blockFiles = list('partial-prd-block-')
  if (blockFiles.length === 0) {
    return { passed: false, files_checked: 0, issues: ['无 partial-prd-block 文件'], stats: {} }
  }
  const emptyBlocks: string[] = []
  const noReqBlocks: string[] = []
  let allRendered = 0
  const metaBlockIds = new Set(['A', 'N'])
  const reportMap = new Map<string, number>()
  if (workerReports) {
    for (const r of workerReports) reportMap.set(pyStr(r.block_id ?? '?'), toInt(r.rendered_entries ?? -1, -1))
  }
  for (const fname of blockFiles) {
    try {
      const text = readUtf8(join(abs, fname), true)
      if (pyLen(text.trim()) < 100) emptyBlocks.push(`${fname}: 文件过小 (${pyLen(text)} bytes)`)
      const reqCount = [...text.matchAll(/(?:MERGED|REQ)-[FPHMTR]-[\w]+/g)].length
      const bidMatch0 = /^partial-prd-block-(A|B|C|D|N)\.md$/.exec(fname)
      const bid0: string | null = bidMatch0 !== null ? (bidMatch0[1] ?? null) : null
      const isMeta = bid0 !== null && metaBlockIds.has(bid0)
      const reported0 = bid0 !== null ? (reportMap.get(bid0) ?? -1) : -1
      if (reqCount === 0 && reported0 !== 0 && !isMeta) noReqBlocks.push(`${fname}: 无 REQ 表格行`)
      allRendered += reqCount
      const bid = bid0
      const reported = bid !== null ? (reportMap.get(bid) ?? -1) : -1
      if (reported === 0 || isMeta) continue
      if (bid !== null && reportMap.has(bid) && reported > 0 && reqCount === 0) {
        emptyBlocks.push(`${fname}: worker报告${reported}条但文件无REQ行`)
      }
    } catch (error) {
      emptyBlocks.push(`${fname}: 读取失败 - ${errorMessage(error)}`)
    }
  }
  const passed = emptyBlocks.length === 0 && noReqBlocks.length === 0
  return {
    passed,
    files_checked: blockFiles.length,
    total_rendered: allRendered,
    empty_blocks: emptyBlocks,
    no_req_blocks: noReqBlocks,
    issues: [...emptyBlocks, ...noReqBlocks],
    stats: {
      blocks: blockFiles.length,
      rendered: allRendered,
      empty: emptyBlocks.length,
      no_req: noReqBlocks.length,
    },
  }
}

/**
 * Run all four verify layers and optionally write a unified report.
 * @param config - pipeline config.
 * @param prdPath - final PRD path.
 * @param mergedPath - merged document path.
 * @param reportPath - optional report JSON path.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns unified report.
 */
export function verifyAll(
  config: JsonRecord,
  prdPath: string,
  mergedPath: string,
  reportPath: string | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const layers: Record<string, JsonRecord> = {}
  const wrap = (layer: string, fn: () => JsonRecord): void => {
    try {
      layers[layer] = fn()
    } catch (error) {
      const msg = errorMessage(error)
      layers[layer] = { passed: false, issues: [msg], stats: {}, _layer: layer, _error: msg }
    }
  }
  wrap('EQ', () => checkEq(config, cwd))
  wrap('MQ', () => checkMq(config, cwd))
  wrap('GQ', () => checkGq(config, prdPath, cwd, outputLines))
  wrap('RQ', () => checkRq(config, prdPath, mergedPath, cwd, outputLines))
  const allIssues: string[] = []
  const allWarnings: string[] = []
  for (const layer of Object.values(layers)) {
    allIssues.push(...asArray(layer.issues).map(pyStr))
    allWarnings.push(...asArray(layer.warnings).map(pyStr))
  }
  const allPassed = Object.values(layers).every(layer => pyTruthy(layer.passed))
  const report: JsonRecord = {
    passed: allPassed,
    generated_at: nowTs(),
    layers: Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, {
      passed: v.passed,
      issues: asArray(v.issues).length,
      warnings: asArray(v.warnings).length,
      stats: v.stats ?? {},
    }])),
    layer_issues: Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, asArray(v.issues).slice()])),
    summary: {
      total_checks: Object.values(layers).reduce((acc, v) => acc + asArray(v.issues).length + asArray(v.warnings).length, 0),
      passed: Object.values(layers).filter(v => pyTruthy(v.passed)).length,
      failed: Object.values(layers).filter(v => !pyTruthy(v.passed)).length,
      total_issues: allIssues.length,
      total_warnings: allWarnings.length,
    },
    issues: allIssues,
    warnings: allWarnings,
  }
  if (reportPath) {
    const abs = resolve(cwd, reportPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, jsonDumps(report, 2), 'utf8')
  }
  return report
}

const VALUE_ANCHOR_FB_CACHE = new Map<string, Map<string, Record<string, string>>>()

function buildValueAnchorFallbackIndex(anchorIndexPath: string, cwd = '.'): Map<string, Record<string, string>> {
  const abs = resolve(cwd, anchorIndexPath)
  const cached = VALUE_ANCHOR_FB_CACHE.get(abs)
  if (cached !== undefined) return cached
  const index = new Map<string, Record<string, string>>()
  try {
    const data = asRecord(JSON.parse(readUtf8(abs)))
    const ents = data.entries
    if (isRecord(ents)) {
      for (const [aid, entry] of Object.entries(ents)) {
        if (!isRecord(entry)) continue
        let pmap = index.get(aid)
        if (pmap === undefined) {
          pmap = {}
          index.set(aid, pmap)
        }
        for (const va of asArray(entry.value_anchors)) {
          if (isRecord(va) && pyTruthy(va.param)) pmap[pyStr(va.param)] = pyStr(va.value || '')
        }
      }
    }
  } catch (_error) {
    // Unreadable anchor indexes yield an empty sample-value map.
    void _error
  }
  VALUE_ANCHOR_FB_CACHE.set(abs, index)
  return index
}

function g5NormVal(s: unknown): string {
  const t = pyStr(s !== null && s !== undefined ? s : '').trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '').trim()
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return pyFloatStr(Number(t))
  return t
}

const SENT_CJK_RE = /[\u4e00-\u9fff]{2,}/g
const SENT_TOKEN_RE = /[A-Za-z][A-Za-z0-9_\-]{2,}/g
const SENT_STOP = new Set(['shall', 'must', 'should', 'support', 'provide', 'tbox', 'and', 'the', '必须', '应该', '支持', '提供', '可以', '要求'])
const CHANGELOG_RE = /V\d+\.\d+/
const DATE_RE = /\d{4}[/-]\d{1,2}[/-]\d{1,2}/

function sentinelWords(sentence: string, limit = 3): string[] {
  const s = sentence || ''
  let words: string[] = []
  for (const m of s.matchAll(SENT_CJK_RE)) {
    const seg = m[0]
    if (pyLen(seg) > 6) {
      const chars = Array.from(seg)
      for (let i = 0; i <= chars.length - 4; i += 2) words.push(chars.slice(i, i + 4).join(''))
    } else {
      words.push(seg)
    }
  }
  words.push(...[...s.matchAll(SENT_TOKEN_RE)].map(m => m[0]))
  words = words.filter(w => !SENT_STOP.has(w.toLowerCase()) && !/^\d+$/.test(w))
  words.sort((a, b) => pyLen(b) - pyLen(a))
  return words.slice(0, Math.max(limit, 8))
}

function reqNoise(sentence: string): boolean {
  const s = pyStr(sentence || '')
  if (CHANGELOG_RE.test(s) && DATE_RE.test(s)) return true
  if (s.includes('[CLARIFIED') || s.includes('[PENDING')) return true
  return false
}

function reqStrong(item: JsonRecord): boolean {
  if (pyStr(item.kind ?? '') === 'table') return true
  try {
    return requirementScore(pyStr(item.sentence ?? '')) >= 2
  } catch (_error) {
    return true
  }
}

/**
 * Extract the three-channel disposal ledger from one partial.
 * @param partialPath - partial path.
 * @returns ledger record.
 */
export function collectChannelLedger(partialPath: string): JsonRecord {
  let d: unknown = null
  try {
    d = loadYaml(readUtf8(resolve(partialPath)))
  } catch (_error) {
    d = null
  }
  const m = isRecord(d) ? asRecord(d._meta) : {}
  return {
    partial: basename(partialPath),
    l1_task_skips: m.l1_task_skips || [],
    table_row_skips: m.table_row_skips || [],
    marginal_match: m.marginal_match || [],
  }
}

function hitmapFiles(briefsDir: string, cwd = '.'): string[] {
  const abs = resolve(cwd, briefsDir)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return []
  return readdirSync(abs).filter(n => n.startsWith('l1-hitmap-') && n.endsWith('.json')).sort()
}

function listPartialFilesMatching(partialDir: string, bid: string, cwd = '.'): string[] {
  const abs = resolve(cwd, partialDir)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return []
  const prefix = `partial-extract-${bid}-`
  return readdirSync(abs).filter(n => n.startsWith(prefix) && n.endsWith('.md')).sort()
}

function partialSkipContext(
  partialAbs: string,
  names: readonly string[],
): { etext: string; skipLines: Set<number> } {
  let etext = ''
  const skipLines = new Set<number>()
  for (const name of names) {
    try {
      const d = asRecord(loadYaml(readUtf8(join(partialAbs, name))))
      etext += JSON.stringify(d.entries || []).toLowerCase()
      const m = asRecord(d._meta)
      for (const sk of asArray(m.l1_task_skips)) {
        if (isRecord(sk)) {
          const raw = pyStr(sk.hit_line_no ?? '')
          if (/^-?\d+$/.test(raw)) skipLines.add(Number.parseInt(raw, 10))
        }
      }
      for (const trs of asArray(m.table_row_skips)) {
        if (isRecord(trs)) {
          const raw = pyStr(trs.line_no ?? '')
          if (/^-?\d+$/.test(raw)) skipLines.add(Number.parseInt(raw, 10))
        }
      }
    } catch (_error) {
      continue
    }
  }
  return { etext, skipLines }
}

/**
 * Check source-recall rates across brief hit maps and partial disposals.
 * @param briefsDir - briefs directory.
 * @param partialDir - partial directory.
 * @param threshold - strong recall threshold (<= 0 disables hard gate).
 * @param unresolvedCap - cap on unresolved entries (<= 0 = all).
 * @param hitmapRequired - fail when no hit-map exists.
 * @param cwd - workspace root.
 * @returns recall summary.
 */
export function checkSourceRecall(
  briefsDir: string,
  partialDir: string,
  threshold = 0.85,
  unresolvedCap = 50,
  hitmapRequired = false,
  cwd = '.',
): JsonRecord {
  const totals = { strong: 0, strong_ok: 0, weak: 0, weak_ok: 0 }
  const unresolved: JsonRecord[] = []
  const hms = hitmapFiles(briefsDir, cwd)
  for (const hm of hms) {
    let hmj: JsonRecord
    try {
      hmj = asRecord(JSON.parse(readUtf8(resolve(cwd, briefsDir, hm))))
    } catch (_error) {
      continue
    }
    const bid = hm.replace(/^l1-hitmap-/, '').replace(/\.json$/, '')
    const pl = listPartialFilesMatching(partialDir, bid, cwd)
    const { etext, skipLines } = partialSkipContext(resolve(cwd, partialDir), pl)
    for (const it of asArray(hmj.unmatched_req)) {
      if (!isRecord(it)) continue
      const sentence = pyStr(it.sentence ?? '')
      if (reqNoise(sentence)) continue
      const ln = toInt(it.line_no ?? 0, 0)
      const sents = sentinelWords(sentence).map(w => w.toLowerCase())
      const ok = sents.some(w => etext.includes(w))
        || [...skipLines].some(sl => Math.abs(ln - sl) <= 3)
      const strong = reqStrong(it)
      const key = strong ? 'strong' : 'weak'
      totals[key] += 1
      if (ok) totals[strong ? 'strong_ok' : 'weak_ok'] += 1
      else if (strong) unresolved.push({ batch: bid, line_no: ln, sentence: sentence.slice(0, 60) })
    }
  }
  const strongRate = totals.strong > 0 ? pyRound(totals.strong_ok / totals.strong, 4) : 1.0
  const allRate = (totals.strong + totals.weak) > 0
    ? pyRound((totals.strong_ok + totals.weak_ok) / (totals.strong + totals.weak), 4)
    : 1.0
  const noHitmap = hms.length === 0
  const hitmapOk = !(hitmapRequired && noHitmap)
  return {
    generated_at: nowTimestamp(),
    threshold,
    counts: { ...totals },
    source_recall_strong: strongRate,
    source_recall_all: allRate,
    passed: hitmapOk && (threshold <= 0 ? true : strongRate >= threshold),
    hitmap_required: hitmapRequired,
    hitmap_present: !noHitmap,
    unresolved_strong: unresolvedCap <= 0 ? unresolved : unresolved.slice(0, unresolvedCap),
  }
}

/**
 * Check recall of zero-anchor line-register candidates.
 * @param briefsDir - briefs directory.
 * @param partialDir - partial directory.
 * @param unresolvedCap - cap on unresolved entries.
 * @param cwd - workspace root.
 * @returns register recall summary.
 */
export function checkLineRegisterRecall(
  briefsDir: string,
  partialDir: string,
  unresolvedCap = 50,
  cwd = '.',
): JsonRecord {
  const totals = { registered: 0, covered: 0 }
  const unresolved: JsonRecord[] = []
  const hms = hitmapFiles(briefsDir, cwd)
  for (const hm of hms) {
    let hmj: JsonRecord
    try {
      hmj = asRecord(JSON.parse(readUtf8(resolve(cwd, briefsDir, hm))))
    } catch (_error) {
      continue
    }
    const bid = hm.replace(/^l1-hitmap-/, '').replace(/\.json$/, '')
    const pl = listPartialFilesMatching(partialDir, bid, cwd)
    const { etext, skipLines } = partialSkipContext(resolve(cwd, partialDir), pl)
    for (const rRaw of asArray(hmj.line_register)) {
      if (!isRecord(rRaw) || rRaw.disposition !== 'unmatched_candidate') continue
      if (pyTruthy(rRaw.anchors)) continue
      const ln = toInt(rRaw.line_no ?? 0, 0)
      const sent = pyStr(rRaw.sentence ?? '')
      if (!sent || /^[\s|:：\-—]+$/.test(sent)) continue
      if (/^[\s|]*[\d\s|]+[\s|]*$/.test(sent)) continue
      if (/变更信息|填写此记录|详细记载|均需填写|保证其可追/.test(sent)) continue
      if (/\[CLARIFIED:|\(位置:\s*L\d+/.test(sent)) continue
      if (/^[\s|]*\|?[\s|]*$/.test(sent)) continue
      const sents = sentinelWords(sent).map(w => w.toLowerCase())
      const ok = sents.some(w => etext.includes(w))
        || [...skipLines].some(sl => Math.abs(ln - sl) <= 3)
      totals.registered += 1
      if (ok) totals.covered += 1
      else unresolved.push({ batch: bid, line_no: ln, sentence: sent.slice(0, 60) })
    }
  }
  const rate = totals.registered > 0 ? pyRound(totals.covered / totals.registered, 4) : 1.0
  return {
    generated_at: nowTimestamp(),
    counts: { ...totals },
    line_register_recall: rate,
    passed: totals.registered === 0 || totals.covered === totals.registered,
    unresolved_candidates: unresolvedCap <= 0 ? unresolved : unresolved.slice(0, unresolvedCap),
  }
}

/**
 * G5 deterministic self-check for one partial extract file.
 * @param partialPath - partial-extract file path.
 * @param anchorIndexPath - optional anchor_index.json path.
 * @param l1HitmapPath - optional L1 hit-map path.
 * @param hitmapRequired - fail when the hit-map is missing.
 * @param cwd - workspace root.
 * @returns check result with errors and counts.
 */
export function g5Check(
  partialPath: string,
  anchorIndexPath = '',
  l1HitmapPath = '',
  hitmapRequired = false,
  cwd = '.',
): JsonRecord {
  const errors: string[] = []
  const counts: JsonRecord = { entries: 0, unanchored: 0, f_entries: 0 }
  let raw: string
  try {
    raw = readUtf8(resolve(cwd, partialPath))
  } catch (error) {
    return { passed: false, errors: [`C-G5-1: partial 文件不可读: ${errorMessage(error)}`], counts }
  }
  const sepLines = raw.split(/\r?\n/).map((ln, i) => (ln.trim() === '---' ? i + 1 : null)).filter((x): x is number => x !== null)
  if (sepLines.length > 1) {
    errors.push(`C-G5-1: 检测到 ${sepLines.length} 个 '---' 行（位置 ${pyRepr(sepLines.slice(0, 5))}），要求单文档`)
  }
  let data: JsonRecord | null = null
  if (hasMultipleYamlDocuments(raw)) {
    let errMsg = ''
    try {
      loadYaml(raw)
    } catch (error) {
      errMsg = errorMessage(error)
    }
    errors.push(`C-G5-1: yaml.safe_load ComposerError（多文档）: ${errMsg}`)
    try {
      const mergedEntries: unknown[] = []
      const mergedMeta: JsonRecord = {}
      for (const d of loadYamlAllDocs(raw)) {
        if (isRecord(d)) {
          mergedEntries.push(...asArray(d.entries))
          if (isRecord(d._meta)) Object.assign(mergedMeta, d._meta)
        }
      }
      data = { _meta: mergedMeta, entries: mergedEntries }
    } catch (_error) {
      data = null
    }
  } else {
    try {
      const parsed = loadYaml(raw)
      data = parsed ? asRecord(parsed) : null
    } catch (error) {
      if (error instanceof YamlError) errors.push(`C-G5-1: yaml.safe_load 失败: ${errorMessage(error)}`)
      else throw error
    }
  }
  const validFps = new Set<string>()
  const aidType: Record<string, string> = {}
  if (anchorIndexPath && existsSync(resolve(cwd, anchorIndexPath))) {
    try {
      const aidxData = asRecord(JSON.parse(readUtf8(resolve(cwd, anchorIndexPath))))
      const ents = aidxData.entries
      if (isRecord(ents)) {
        for (const [aid, ent] of Object.entries(ents)) {
          if (!isRecord(ent)) continue
          validFps.add(aid)
          aidType[aid] = pyStr(ent.type_code || '')
        }
      }
    } catch (error) {
      errors.push(`C-G5-2: 锚点索引解析失败 ${anchorIndexPath}: ${errorMessage(error)}`)
    }
  }
  if (data === null) {
    errors.push('C-G5-1: YAML 解析返回 None（可能双 --- 致空文档）')
    return { passed: false, errors, counts }
  }
  const entries = asArray(data.entries)
  counts.entries = entries.length
  const placeholderRe = /<[A-Za-z_][A-Za-z0-9_]*>/
  const fbIndex = anchorIndexPath ? buildValueAnchorFallbackIndex(anchorIndexPath, cwd) : new Map<string, Record<string, string>>()
  entries.forEach((eRaw, idx) => {
    if (!isRecord(eRaw)) {
      errors.push(`C-G5-3: entries[${idx}] 非 dict（${pyTypeName(eRaw)}）`)
      return
    }
    const e = eRaw
    const fp = entryAnchor(e)
    if (SAFE_ANCHOR_VALUES.has(fp)) counts.unanchored = (counts.unanchored as number) + 1
    else if (validFps.size > 0 && !validFps.has(fp)) {
      errors.push(`C-G5-2: entries[${idx}] anchor_id '${fp}' 不在锚点索引（自创锚点，禁止输出）`)
    }
    const params = e.params || {}
    if (isRecord(params) && Object.hasOwn(params, 'numeric_values')) {
      errors.push(`C-G5-3: entries[${idx}] '${fp}' params 含禁止的 numeric_values 数组字段（须用 {param:{value,unit,source}}）`)
    }
    if (isRecord(params)) {
      const srcText = pyStr(e.source_text || '')
      for (const [pk, pv] of Object.entries(params)) {
        if (!isRecord(pv)) {
          errors.push(`C-G5-3: entries[${idx}] '${fp}' params.${pk} 必须为 {value,unit,source} 字典（当前 ${pyTypeName(pv)}）`)
          continue
        }
        const val = pyStr(pv.value ?? '')
        if (placeholderRe.test(val)) {
          errors.push(`C-G5-4: entries[${idx}] '${fp}' params.${pk}.value='${val}' 含 <XXX> 占位符（确无源值须改 value:''）`)
        }
        const fbMap = fbIndex.get(fp)
        const fb = fbMap !== undefined && Object.hasOwn(fbMap, pk) ? fbMap[pk] : undefined
        const unit = pyStr(pv.unit ?? '')
        if (fb !== undefined
          && pyStr(pv.source ?? '').toLowerCase() === 'extracted'
          && (g5NormVal(val) === g5NormVal(fb) || g5NormVal(`${val}${unit}`) === g5NormVal(fb))
          && !srcText.includes(val)
          && !srcText.includes(g5NormVal(val))) {
          errors.push(`C-G5-6: entries[${idx}] '${fp}' params.${pk}=${val} 与锚点模板样例值 `
            + `'${fb}' 一致且标 source=extracted，但 source_text 无该值——疑为样例值 `
            + '污染（须改 source 标记，或在 source_text 保留含值原文佐证）')
        }
      }
    }
    if (aidType[fp] === 'F') counts.f_entries = (counts.f_entries as number) + 1
  })
  const meta = isRecord(data._meta) ? data._meta : {}
  counts.l1_tasks = 0
  counts.l1_weak_tasks = 0
  counts.l1_skip_rate = 0.0
  if (l1HitmapPath && existsSync(resolve(cwd, l1HitmapPath))) {
    try {
      const hm = asRecord(JSON.parse(readUtf8(resolve(cwd, l1HitmapPath))))
      const hitMap = asRecord(hm.hits)
      const tasks = new Set<string>()
      for (const [fp, hlRaw] of Object.entries(hitMap)) {
        if (asArray(hlRaw).some((hRaw) => {
          const h = asRecord(hRaw)
          return pyTruthy(h.strong) && (h.req ?? true)
        })) tasks.add(fp)
      }
      counts.l1_tasks = tasks.size
      const done = new Set<string>()
      for (const eRaw of entries) {
        if (isRecord(eRaw)) {
          const fp = entryAnchor(eRaw)
          if (!SAFE_ANCHOR_VALUES.has(fp)) done.add(fp)
        }
      }
      const validRc = new Set(['out_of_scope', 'non_function', 'duplicate_covered', 'weak_signal'])
      const skips = asArray(meta.l1_task_skips)
      const skipFps = new Set<string>()
      skips.forEach((skRaw, si) => {
        if (!isRecord(skRaw) || !pyTruthy(skRaw.anchor)) {
          errors.push(`C-G5-7: _meta.l1_task_skips[${si}] 缺 anchor 字段（skip 须结构化: anchor/hit_line_no/reason_class/reason）`)
          return
        }
        const sk = skRaw
        if (!validRc.has(pyStr(sk.reason_class ?? ''))) {
          errors.push(`C-G5-7: _meta.l1_task_skips[${si}] anchor=${pyStr(sk.anchor)} reason_class 非法（合法: ${pyRepr([...validRc].sort(compareStrings))}）`)
        }
        if (!pyTruthy(sk.reason)) {
          errors.push(`C-G5-7: _meta.l1_task_skips[${si}] anchor=${pyStr(sk.anchor)} 缺 reason 说明`)
        }
        if (sk.reason_class === 'duplicate_covered') {
          const cb = pyStr(sk.covered_by || '').trim()
          if (!cb || !cb.includes('-')) {
            errors.push(`C-G5-7: _meta.l1_task_skips[${si}] anchor=${pyStr(sk.anchor)} duplicate_covered `
              + '缺 covered_by（须指向覆盖本内容的 anchor_id，如 A-01-002）——'
              + '单向断言不可核验，是全员 skip 全局缺失漏洞的根因')
          } else if (!done.has(cb)) {
            counts.l1_skip_covered_crossfile = toInt(counts.l1_skip_covered_crossfile ?? 0, 0) + 1
          }
        }
        skipFps.add(pyStr(sk.anchor))
      })
      if (tasks.size > 0) {
        const inter = [...skipFps].filter(x => tasks.has(x)).length
        counts.l1_skip_rate = pyRound(inter / tasks.size, 4)
      }
      const unresolved = [...tasks].filter(t => !done.has(t) && !skipFps.has(t)).sort(compareStrings)
      if (unresolved.length > 0) {
        const ex = unresolved.slice(0, 8).join(', ') + (unresolved.length > 8 ? '...' : '')
        errors.push(`C-G5-7: ${unresolved.length} 个 mandatory 锚点本文件有强 hit 信号但 entries 无条目且无结构化 skip`
          + `（任务未核销 → 漏提取）: ${ex}`)
      }
      const ureq = asArray(hm.unmatched_req)
      const entriesText = JSON.stringify(entries.filter(isRecord)).toLowerCase()
      const skipLines = new Set<number>()
      for (const sk of skips) {
        if (isRecord(sk)) {
          const rawNo = pyStr(sk.hit_line_no ?? '')
          if (/^-?\d+$/.test(rawNo)) skipLines.add(Number.parseInt(rawNo, 10))
        }
      }
      for (const trs of asArray(meta.table_row_skips)) {
        if (isRecord(trs)) {
          const rawNo = pyStr(trs.line_no ?? '')
          if (/^-?\d+$/.test(rawNo)) skipLines.add(Number.parseInt(rawNo, 10))
        }
      }
      let strongCnt = 0
      let weakCnt = 0
      const strongUnresolved: string[] = []
      for (const it of ureq) {
        if (!isRecord(it)) continue
        const sent = pyStr(it.sentence ?? '')
        if (reqNoise(sent)) continue
        if (!reqStrong(it)) {
          weakCnt += 1
          continue
        }
        strongCnt += 1
        const ln = toInt(it.line_no ?? 0, 0)
        if (sentinelWords(sent).some(w => entriesText.includes(w.toLowerCase()))) continue
        if ([...skipLines].some(sl => Math.abs(ln - sl) <= 3)) continue
        strongUnresolved.push(`L${ln}:${sent.slice(0, 40)}`)
      }
      counts.l1_req_strong = strongCnt
      counts.l1_req_weak = weakCnt
      counts.l1_req_unresolved = strongUnresolved.length
      const lrc = asArray(hm.line_register)
      const lrUnresolved: string[] = []
      let lrStrong = 0
      let lrWeak = 0
      for (const rRaw of lrc) {
        if (!isRecord(rRaw) || rRaw.disposition !== 'unmatched_candidate') continue
        if (pyTruthy(rRaw.anchors)) continue
        const rl = toInt(rRaw.line_no ?? 0, 0)
        const rs = pyStr(rRaw.sentence ?? '')
        if (reqNoise(rs)) continue
        if (pyTruthy(rRaw.strong)) lrStrong += 1
        else lrWeak += 1
        if (sentinelWords(rs).some(w => entriesText.includes(w.toLowerCase()))) continue
        if ([...skipLines].some(sl => Math.abs(rl - sl) <= 3)) continue
        lrUnresolved.push(`L${rl}:${rs.slice(0, 40)}`)
      }
      counts.l1_register_strong = lrStrong
      counts.l1_register_weak = lrWeak
      counts.l1_register_unresolved = lrUnresolved.length
      if (lrUnresolved.length > 0) {
        const ex3 = lrUnresolved.slice(0, 6).join('; ') + (lrUnresolved.length > 6 ? '...' : '')
        errors.push(`C-G5-8b: ${lrUnresolved.length} 条 line_register 零锚点候选行（含协议字段/表格行为语义）`
          + `无条目且未走 skip/table_row_skips 通道 → 静默漏提: ${ex3}`)
      }
    } catch (error) {
      errors.push(`C-G5-7: hit-map 文件不可读 ${l1HitmapPath}: ${errorMessage(error)}`)
    }
  } else if (hitmapRequired) {
    errors.push(`C-G5-7: hit-map 文件缺失（hitmap_required=true）：${l1HitmapPath || '(未提供)'}`
      + '——l1_deterministic 开启时 hit-map 必须存在，否则锚点对账/C-G5-8 强句对账静默跳过')
  }
  return { passed: errors.length === 0, errors, counts }
}

function loadYamlAllDocs(raw: string): unknown[] {
  return loadYamlAll(raw)
}

function sha256Short(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

function scriptSha(): string {
  try {
    return createHash('sha1').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 16)
  } catch (_error) {
    return ''
  }
}

/**
 * Envelope path root: three levels above `extracted_dir`.
 * @param config - pipeline config.
 * @param cwd - workspace root.
 * @returns project root path.
 */
export function projectRoot(config: JsonRecord, cwd = '.'): string {
  const extracted = pyTruthy(config.extracted_dir) ? pyStr(config.extracted_dir) : 'project/inputs/extracted/prd'
  return dirname(dirname(dirname(resolve(cwd, extracted))))
}

function relUnderRoot(path: string, root: string, cwd = '.'): string {
  try {
    return normalizePath(relative(resolve(cwd, root), resolve(cwd, path)))
  } catch (_error) {
    return normalizePath(resolve(cwd, path))
  }
}

function gateInputFiles(
  config: JsonRecord,
  configPath: string,
  prdPath: string,
  mergedPath: string,
  layer: string,
  cwd = '.',
): Record<string, string> {
  const extracted = resolve(cwd, pyTruthy(config.extracted_dir) ? pyStr(config.extracted_dir) : 'project/inputs/extracted/prd')
  const globPrefixed = (dir: string, prefix: string, suffix: string): string[] => {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
    return readdirSync(dir)
      .filter(n => n.startsWith(prefix) && n.endsWith(suffix))
      .sort()
      .map(n => join(dir, n))
  }
  const partials = [
    ...globPrefixed(extracted, 'partial-extract-', '.md'),
    ...globPrefixed(join(extracted, 'partial'), 'partial-extract-', '.md'),
  ].sort(compareStrings)
  const anchorIdx = join(extracted, 'anchor_index.json')
  const drift = join(extracted, 'merge-drift-report.md')
  const files: Record<string, string[]> = { EQ: [], MQ: [], GQ: [], RQ: [], ALL: [] }
  for (const k of Object.keys(files)) files[k]?.push(configPath)
  files.EQ?.push(...partials)
  if (existsSync(anchorIdx)) files.EQ?.push(anchorIdx)
  files.MQ?.push(mergedPath)
  if (existsSync(drift)) files.MQ?.push(drift)
  files.GQ?.push(prdPath, mergedPath)
  files.RQ?.push(prdPath, mergedPath)
  const all = new Set<string>([
    ...(files.EQ ?? []), ...(files.MQ ?? []), ...(files.GQ ?? []), ...(files.RQ ?? []),
  ])
  files.ALL = [...all].sort(compareStrings)
  const layerFiles = files[layer] ?? files.ALL ?? []
  const seen = new Set<string>()
  const out: Record<string, string> = {}
  for (const p of layerFiles) {
    const ap = resolve(cwd, p)
    if (!seen.has(ap) && existsSync(ap)) {
      seen.add(ap)
      out[relUnderRoot(ap, projectRoot(config, cwd), cwd)] = ap
    }
  }
  return out
}

/**
 * Build a yxspec-gate-result/v1 envelope with input hashes.
 * @param gate - gate name.
 * @param specId - project spec id.
 * @param passed - gate passed flag.
 * @param issues - hard-block issue messages.
 * @param warnings - warning messages.
 * @param stats - gate stats.
 * @param inputsAbs - relative path → absolute path input map.
 * @param root - project root (unused, signature parity).
 * @param argv - originating command argv.
 * @param configSource - config path.
 * @returns envelope record.
 */
export function buildGateEnvelope(
  gate: string,
  specId: string,
  passed: boolean,
  issues: readonly string[],
  warnings: readonly string[],
  stats: JsonRecord,
  inputsAbs: Record<string, string>,
  root: string,
  argv: readonly string[] | null = null,
  configSource = '',
): JsonRecord {
  void root
  const inputsHash: Record<string, string> = {}
  for (const [rel, ap] of Object.entries(inputsAbs)) {
    try {
      inputsHash[rel] = sha256Short(ap)
    } catch (_error) {
      inputsHash[rel] = 'UNREADABLE'
    }
  }
  return {
    schema: GATE_RESULT_SCHEMA,
    gate,
    spec_id: specId,
    generated_at: nowTs(),
    argv: [...(argv ?? [])],
    script_sha: scriptSha(),
    inputs_hash: inputsHash,
    config_source: configSource,
    passed: Boolean(passed),
    hard_blocks: [...(issues ?? [])],
    warnings_count: (warnings ?? []).length,
    stats: stats ?? {},
  }
}

/**
 * Atomically persist one gate-result envelope.
 * @param gate - gate name.
 * @param envelope - envelope record.
 * @param extractedDir - extracted directory.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns written path, or null on failure.
 */
export function persistGateResult(
  gate: string,
  envelope: JsonRecord,
  extractedDir: string,
  cwd = '.',
  outputLines: string[] | null = null,
): string | null {
  const display = join(extractedDir, GATE_RESULTS_DIRNAME, `${gate}.json`)
  const abs = resolve(cwd, display)
  const tmp = `${abs}.tmp`
  try {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(tmp, jsonDumps(envelope, 2), 'utf8')
    try {
      renameSync(tmp, abs)
    } catch (_renameError) {
      if (existsSync(abs)) unlinkSync(abs)
      renameSync(tmp, abs)
    }
    return display
  } catch (error) {
    const msg = `[WARN][gate-results] 信封写入失败 ${gate}: ${errorMessage(error)}`
    if (outputLines !== null) outputLines.push(msg)
    else process.stderr.write(`${msg}\n`)
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch (_error) {
      // Cleanup failures are ignored.
    }
    return null
  }
}

/**
 * Persist verify envelopes for each layer and the aggregate gate.
 * @param report - verify-all report.
 * @param config - pipeline config.
 * @param configPath - config path.
 * @param prdPath - PRD path.
 * @param mergedPath - merged path.
 * @param argv - originating argv.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns written envelope paths.
 */
export function persistVerifyEnvelopes(
  report: JsonRecord,
  config: JsonRecord,
  configPath: string,
  prdPath: string,
  mergedPath: string,
  argv: readonly string[] | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): string[] {
  const specId = pyStr(config._project_id ?? '')
  const extracted = pyTruthy(config.extracted_dir) ? pyStr(config.extracted_dir) : 'project/inputs/extracted/prd'
  const root = projectRoot(config, cwd)
  const written: string[] = []
  const faces: Record<string, Record<string, string>> = {}
  for (const layer of VERIFY_GATE_LAYERS) {
    faces[layer] = gateInputFiles(config, configPath, prdPath, mergedPath, layer, cwd)
  }
  faces.ALL = gateInputFiles(config, configPath, prdPath, mergedPath, 'ALL', cwd)
  const layers = asRecord(report.layers)
  const layerIssues = asRecord(report.layer_issues)
  for (const layer of VERIFY_GATE_LAYERS) {
    const lr = asRecord(layers[layer])
    const env = buildGateEnvelope(
      `verify-${layer.toLowerCase()}`, specId,
      pyTruthy(lr.passed),
      asArray(layerIssues[layer]).map(pyStr),
      [],
      asRecord(lr.stats),
      faces[layer] ?? {},
      root,
      argv,
      configPath,
    )
    const p = persistGateResult(`verify-${layer.toLowerCase()}`, env, extracted, cwd, outputLines)
    if (p !== null) written.push(p)
  }
  const envAll = buildGateEnvelope(
    'verify', specId, pyTruthy(report.passed),
    asArray(report.issues).map(pyStr), asArray(report.warnings).map(pyStr),
    asRecord(report.summary),
    faces.ALL ?? {}, root, argv, configPath,
  )
  const pAll = persistGateResult('verify', envAll, extracted, cwd, outputLines)
  if (pAll !== null) written.push(pAll)
  return written
}

/**
 * Check whether a persisted envelope is stale relative to current inputs.
 * @param envelope - gate-result envelope.
 * @param config - pipeline config.
 * @param cwd - workspace root.
 * @returns staleness reasons (empty when fresh).
 */
export function gateStaleReasons(envelope: JsonRecord, config: JsonRecord, cwd = '.'): string[] {
  const reasons: string[] = []
  const argv = asArray(envelope.argv)
  if (argv.some(a => ['-h', '--help'].includes(pyStr(a)))) reasons.push('argv 含 -h/--help（未真跑）')
  const ih = envelope.inputs_hash
  if (!isRecord(ih) || Object.keys(ih).length === 0) {
    reasons.push('inputs_hash 缺失或为空（旧版/异常信封）')
    return reasons
  }
  const root = projectRoot(config, cwd)
  let drift = 0
  for (const [rel, registered] of Object.entries(ih)) {
    const ap = resolve(cwd, root, rel)
    if (!existsSync(ap)) {
      reasons.push(`输入缺失: ${rel}`)
      continue
    }
    let current: string
    try {
      current = sha256Short(ap)
    } catch (_error) {
      reasons.push(`输入不可读: ${rel}`)
      continue
    }
    if (current !== registered) drift += 1
  }
  if (drift > 0) reasons.push(`input_hash_drift:${drift}（输入已变更未重跑 verify）`)
  return reasons
}

/** Re-exported timestamp helper for pipeline consumers. */
export const verifierNowTs = nowTs

/** Alias of {@link checkEq} using the original script name. */
export const check_eq = checkEq

/** Alias of {@link checkMq} using the original script name. */
export const check_mq = checkMq

/** Alias of {@link checkGq} using the original script name. */
export const check_gq = checkGq

/** Alias of {@link checkRq} using the original script name. */
export const check_rq = checkRq

/** Alias of {@link verifyAll} using the original script name. */
export const verify_all = verifyAll

/** Alias of {@link verifyExtractPartials} using the original script name. */
export const verify_extract_partials = verifyExtractPartials

/** Alias of {@link verifyGeneratePartials} using the original script name. */
export const verify_generate_partials = verifyGeneratePartials

/** Alias of {@link g5Check} using the original script name. */
export const g5_check = g5Check

/** Alias of {@link auditValueAnchorsStats} using the original script name. */
export const audit_value_anchors_stats = auditValueAnchorsStats

/** Alias of {@link checkSourceRecall} using the original script name. */
export const check_source_recall = checkSourceRecall

/** Alias of {@link checkLineRegisterRecall} using the original script name. */
export const check_line_register_recall = checkLineRegisterRecall

/** Alias of {@link collectChannelLedger} using the original script name. */
export const collect_channel_ledger = collectChannelLedger

/** Alias of {@link buildGateEnvelope} using the original script name. */
export const build_gate_envelope = buildGateEnvelope

/** Alias of {@link persistGateResult} using the original script name. */
export const persist_gate_result = persistGateResult

/** Alias of {@link persistVerifyEnvelopes} using the original script name. */
export const persist_verify_envelopes = persistVerifyEnvelopes

/** Alias of {@link gateStaleReasons} using the original script name. */
export const gate_stale_reasons = gateStaleReasons

/** Alias of {@link projectRoot} using the original script name. */
export const project_root = projectRoot

/** Alias of {@link checkRq8Hallucination} using the original script name. */
export const _check_rq8_hallucination = checkRq8Hallucination

/** Alias of {@link loadSlotSchemas} using the original script name. */
export const _load_slot_schemas = loadSlotSchemas

/** Alias of {@link checkGq15EnumCount} using the original script name. */
export const _check_gq15_enum_count = checkGq15EnumCount

/** Alias of {@link checkGq16ProtocolTerms} using the original script name. */
export const _check_gq16_protocol_terms = checkGq16ProtocolTerms

/** Alias of {@link checkGq17ScopeCutCitation} using the original script name. */
export const _check_gq17_scope_cut_citation = checkGq17ScopeCutCitation

/** Alias of {@link checkGq18CrossDomainDup} using the original script name. */
export const _check_gq18_cross_domain_dup = checkGq18CrossDomainDup

/** Alias of {@link gq14BaselineDiff} using the original script name. */
export const _gq14_baseline_diff = gq14BaselineDiff

/** Alias of {@link g5Score} using the original script name. */
export const _gq5_score = gq5Score

/** Alias of {@link entryAnchor} using the original script name. */
export const _entry_anchor = entryAnchor

/** Alias of {@link scriptSha} using the original script name. */
export const _script_sha = scriptSha

/** Alias of {@link loadYamlAllDocs} using the original script name. */
export const _load_yaml_all_docs = loadYamlAllDocs

/** Alias of {@link sha256Short} using the original script name. */
export const _sha256_short = sha256Short
