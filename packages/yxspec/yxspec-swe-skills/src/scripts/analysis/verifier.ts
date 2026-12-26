/**
 * Step 8 quality checks (V1-V45) over an assembled SW-SRS document.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/verifier
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  aliasMatch,
  asArray,
  asRecord,
  countOccurrences,
  escapeRegExp,
  extractSwrFields,
  isRecord,
  normalizePath,
  NUMERIC_UNIT_ALTS,
  parentJoin,
  pyRepr,
  pyStem,
  pyStrValue,
  pyTruthy,
  pyUnquote,
  resolveDocPath,
  sliceChars,
  SWR_FIELDS_WITH_RELATED,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import {
  CHAIN_SEGMENTS,
  UXU_RE,
  loadMatrix,
  parseChainBlocks,
  resolveChannel,
  tokensIn,
} from './uiue-link.ts'
import type { ChainBlock } from './uiue-link.ts'
import { loadIndex, normalizeToken, resolveToken } from './signal-index.ts'
import type { SignalIndex } from './signal-index.ts'

/** Canonical SWR categories checked by the verifier. */
export const CATS = ['FUN', 'IF'] as const

/** Ordered SWR fields expected once per requirement (17-field merged schema). */
export const FIELDS: readonly string[] = SWR_FIELDS_WITH_RELATED

/** Anti-fabrication keywords that reject speculation markers. */
export const NAIVE_KW = [
  '业界惯例', '经验值', '典型值',
  '参考值（推断）', '参考值(推断)',
  '建议默认', '按经验',
  '推测',
  '默认参考',
  '应当合理',
]

const ABS_END = '(?![\\s\\S])'
const W = '[\\p{L}\\p{N}_]'

/** One verification check result. */
export interface VerifyCheck {
  name: string
  pass: boolean
  msg: string
  severity: 'fail' | 'warn'
}

/** Verification result payload. */
export interface VerifyResult {
  summary: Record<string, unknown>
  results: VerifyCheck[]
  report: string
}

/**
 * GitHub-flavored anchor slug used to compare PRD headings with link anchors.
 * @param text - heading title.
 * @returns anchor slug.
 */
export function slug(text: string): string {
  let t = text.trim().toLowerCase()
  t = t.replace(/[(){}（）\[\],，.]/g, '')
  t = t.replace(/[~～]/g, '')
  t = t.replace(/\s+/g, '-')
  return t
}

function matchAllGroups(text: string, pattern: string, flags = 'g'): RegExpExecArray[] {
  return [...text.matchAll(new RegExp(pattern, flags))]
}

function countMatches(text: string, pattern: string, flags = 'g'): number {
  return matchAllGroups(text, pattern, flags).length
}

const V21_BODY_FIELDS = ['功能描述', '处理规则', '预期输出', '异常处理', '约束条件', '性能要求', '安全要求']

function v21NumUnitRe(): RegExp {
  return new RegExp(
    `(?<![${W.replaceAll('[', '').replaceAll(']', '')}./])(\\d+(?:\\.\\d+)?\\s*`
      + `(?:${NUMERIC_UNIT_ALTS}))`
      + `(?![${W.replaceAll('[', '').replaceAll(']', '')}])`,
    'gu',
  )
}

/**
 * V18 — every SWR 需求来源 cites an existing file under parsed/raw/baselines.
 * @param swrBlocks - split SWR blocks.
 * @param specId - stage spec id.
 * @param outputDir - directory containing the SW-SRS output.
 * @returns failure count and sample messages.
 */
export function computeV18(
  swrBlocks: readonly string[],
  specId: string,
  outputDir: string,
): [number, string[]] {
  let fails = 0
  const examples: string[] = []
  const hidRe = new RegExp(`^#### (${escapeRegExp(specId)}-SWR-[A-Z]+-\\d{4})`)
  const srcRe = new RegExp(`\\*\\*需求来源\\*\\*\\s*[:：]\\s*(.+?)(?=\\n- \\*\\*|\\n#### |\\n### |${ABS_END})`, 's')
  const linkRe = /\]\(<?((?:\.\.\/)+(?:inputs\/(?:parsed|parsed_ui_ue|raw|baselines)|specs\/parsed_ui_ue|baselines)\/[^>]+?\.md)>?\)/g
  for (const original of swrBlocks) {
    const blk = original.split('\n#### ')[0] ?? ''
    const hid = hidRe.exec(blk)
    const fid = hid?.[1] ?? '?'
    const srcMatch = srcRe.exec(blk)
    if (!srcMatch || !(srcMatch[1] ?? '').trim()) {
      fails += 1
      if (examples.length < 3) examples.push(`${fid}: missing 需求来源`)
      continue
    }
    const links = matchAllGroups(srcMatch[1] ?? '', linkRe.source)
      .map(match => match[1] ?? '')
    if (links.length === 0) {
      fails += 1
      if (examples.length < 3) {
        examples.push(`${fid}: no inputs/parsed|parsed_ui_ue|raw|baselines link in 需求来源`)
      }
      continue
    }
    const anyExists = links.some(link => existsSync(resolve(outputDir, pyUnquote(link))))
    if (!anyExists) {
      fails += 1
      if (examples.length < 3) {
        examples.push(`${fid}: 需求来源 link(s) ${sliceChars(links[0] ?? '', 60)}... not found on disk`)
      }
    }
  }
  return [fails, examples]
}

/**
 * V21 — numeric+unit values in critical body fields need a §/TBD/link citation.
 * @param swrBlocksFull - split SWR blocks.
 * @param specId - stage spec id.
 * @returns failure count and sample messages.
 */
export function computeV21(
  swrBlocksFull: readonly string[],
  specId: string,
): [number, string[]] {
  let fails = 0
  const examples: string[] = []
  const hidRe = new RegExp(`^#### (${escapeRegExp(specId)}-SWR-[A-Z]+-\\d{4})`)
  const numRe = v21NumUnitRe()
  for (const original of swrBlocksFull) {
    const blk = original.split('\n#### ')[0] ?? ''
    const hid = hidRe.exec(blk)
    const fid = hid?.[1] ?? '?'
    for (const field of V21_BODY_FIELDS) {
      const fpat = new RegExp(
        `^- \\*\\*${escapeRegExp(field)}\\*\\*\\s*[:：]\\s*(.+?)(?=^- \\*\\*|${ABS_END})`,
        'ms',
      )
      const fm = fpat.exec(blk)
      if (!fm) continue
      const val = fm[1] ?? ''
      if (val.trim().startsWith('N/A')) continue
      const nums: string[] = []
      for (const match of val.matchAll(new RegExp(numRe.source, numRe.flags))) {
        nums.push(match[1] ?? '')
      }
      if (nums.length === 0) continue
      const hasCite = /§\S+/.test(val)
        || val.includes('TBD-UNRESOLVED')
        || /\]\([^)]+\)/.test(val)
      if (hasCite) continue
      const srcMatch = new RegExp(
        `\\*\\*需求来源\\*\\*\\s*[:：]\\s*(.+?)(?=\\n- \\*\\*|${ABS_END})`,
        's',
      ).exec(blk)
      const srcHasCite = srcMatch !== null && /§\S+/.test(srcMatch[1] ?? '')
      if (!srcHasCite) {
        fails += 1
        if (examples.length < 3) {
          examples.push(`${fid} [${field}]: ${nums[0] ?? ''} without citation`)
        }
      }
    }
  }
  return [fails, examples]
}

interface V27Uncovered {
  name: string
  critical: boolean
  covered: number
  total: number
  missing: string[]
}

interface V42Uncovered {
  name: string
  parsed: string
  covered: number
  total: number
  missing: string[]
}

/**
 * Run V1-V45 checks, write the markdown report, and return the summary.
 * @param outputPath - SW-SRS markdown path.
 * @param prdPath - PRD markdown path.
 * @param specId - stage spec id.
 * @param prdIdPattern - detected PRD id pattern.
 * @param configObj - loaded track config.
 * @param signalBindingPath - optional signal-binding JSON path.
 * @param uiueMatrixPath - optional UIUE link matrix path.
 * @param cwd - workspace root for relative paths.
 * @returns summary, per-check results, and report path.
 */
export function verify(
  outputPath: string,
  prdPath: string,
  specId: string,
  prdIdPattern: string,
  configObj: JsonRecord | null = null,
  signalBindingPath: string | null = null,
  uiueMatrixPath: string | null = null,
  cwd = '.',
): VerifyResult {
  const text = readFileSync(resolve(cwd, outputPath), 'utf8')
  const prd = readFileSync(resolve(cwd, prdPath), 'utf8')
  const escapedSpec = escapeRegExp(specId)

  const results: VerifyCheck[] = []
  const chk = (
    name: string,
    ok: boolean,
    msg = '',
    severity: 'fail' | 'warn' = 'fail',
  ): void => {
    results.push({ name, pass: ok, msg, severity })
  }

  // V1 — categories present (definition headers only).
  for (const cat of CATS) {
    const n = countMatches(text, `^#### ${escapedSpec}-SWR-${cat}-\\d{4}`, 'gm')
    chk(`V1[${cat}]`, n > 0, `${n} SWR definitions`)
  }

  // V1b — chapter grouping.
  const order: string[] = []
  for (const match of matchAllGroups(text, `^#### ${escapedSpec}-SWR-(FUN|IF|SAF|PERF|RES)-\\d{4}`, 'gm')) {
    const cat = match[1] ?? ''
    if (order.length === 0 || order.at(-1) !== cat) order.push(cat)
  }
  const distinct = [...new Set(order)]
  chk(
    'V1b chapter grouping',
    order.length === distinct.length,
    `transitions=${order.length} distinct=${distinct.length} order=${pyRepr(order)}`,
  )

  // V2 — numeric continuity within each category.
  for (const cat of CATS) {
    const nums = [...new Set(matchAllGroups(text, `^#### ${escapedSpec}-SWR-${cat}-(\\d{4})`, 'gm')
      .map(match => Number.parseInt(match[1] ?? '0', 10)))]
      .sort((a, b) => a - b)
    const expected = nums.map((_, index) => index + 1)
    const same = nums.length === expected.length && nums.every((value, index) => value === expected[index])
    chk(
      `V2[${cat}]`,
      same,
      nums.length > 0
        ? `count=${nums.length} range=0001..${String(nums.at(-1) ?? 0).padStart(4, '0')}`
        : '0',
    )
  }

  // V3 — ASIL distribution.
  const asilCounts: Record<string, number> = {}
  for (const match of matchAllGroups(text, '\\*\\*ASIL等级\\*\\*:\\s*([A-Za-z0-9\\-]+)')) {
    const value = (match[1] ?? '').trim()
    asilCounts[value] = (asilCounts[value] ?? 0) + 1
  }
  chk('V3 ASIL distribution', true, pyRepr(asilCounts))

  // V4 — traceability.
  const swrCount = countMatches(text, `^#### ${escapedSpec}-SWR-`, 'gm')
  const traceCount = countMatches(
    text,
    '^- \\*\\*上层追溯\\*\\*\\s*[:：]\\s*(?!N/A|n/a|None|none|-)',
    'gm',
  )
  chk(
    'V4 traceability (上层追溯 non-empty + non-N/A)',
    swrCount === traceCount,
    `SWR=${swrCount} non-empty-traces=${traceCount}`,
  )

  // V5 — standard fields present once per SWR.
  for (const field of FIELDS) {
    const n = countMatches(text, `^- \\*\\*${escapeRegExp(field)}\\*\\*`, 'gm')
    if (field === '触发源' && n === 0) {
      chk(
        `V5[${field}]`,
        true,
        `${n}/${swrCount}（触发源字段整体缺失：worker V2.13.2 未产 V2.17 字段，降级 warn）`,
        'warn',
      )
    } else {
      chk(`V5[${field}]`, n === swrCount, `${n}/${swrCount}`)
    }
  }

  // V7 — PRD coverage.
  const configPrdIds = new Set<string>()
  if (configObj) {
    for (const rawDomain of asArray(configObj.domains)) {
      if (!isRecord(rawDomain)) continue
      for (const pid of asArray(rawDomain.prd_ids)) configPrdIds.add(pyStrValue(pid))
    }
  }
  const prdIds = configPrdIds.size > 0
    ? configPrdIds
    : new Set(matchAllGroups(prd, prdIdPattern).map(match => match[0]))
  const covered = new Set([...prdIds].filter(fid => text.includes(fid)))
  const missing = [...prdIds].filter(fid => !covered.has(fid))
  chk(
    'V7 PRD coverage',
    missing.length === 0,
    `covered ${covered.size}/${prdIds.size}; missing=${pyRepr(missing.slice().sort().slice(0, 5))}`,
  )

  // V8a/b — source-link path prefix.
  const srcLinks = countMatches(text, 'inputs/(?:parsed|parsed_ui_ue|raw)')
  const wrong = countMatches(text, '\\]\\(\\.\\./inputs/')
  chk('V8a source links count', srcLinks > 0, `${srcLinks}`)
  chk('V8b path prefix', wrong === 0, `${wrong} wrong-prefix instances`)

  // V9 — PRD trace IDs present.
  const prdTrace = matchAllGroups(text, prdIdPattern).length
  chk('V9 PRD trace IDs', prdTrace >= swrCount, `${prdTrace} ID references`)

  // V10 — TBD count.
  const tbdCount = countMatches(text, 'TBD-UNRESOLVED|(?<![\\p{L}\\p{N}_])TBD(?![\\p{L}\\p{N}_])', 'gu')
  chk('V10 TBD-UNRESOLVED', true, `${tbdCount} TBDs (to resolve in SWE.2)`)

  // V12 — chapter-category match.
  let curChapter: string | null = null
  let v12Fails = 0
  const v12HeaderRe = new RegExp(`^#### ${escapedSpec}-SWR-(FUN|IF)-\\d{4}`)
  for (const line of text.split('\n')) {
    if (/^# 第4章/.test(line)) {
      curChapter = 'FUN'
      continue
    }
    if (/^# 第5章/.test(line)) {
      curChapter = 'IF'
      continue
    }
    if (/^# 第\d+章/.test(line)) {
      curChapter = null
      continue
    }
    const match = v12HeaderRe.exec(line)
    if (match && curChapter !== null && match[1] !== curChapter) v12Fails += 1
  }
  chk('V12 chapter-category match', v12Fails === 0, `${v12Fails} mismatched`)

  // V13 — FUN 接口依赖 field whitelist.
  const funBlocks = text.split(new RegExp(`(?=^#### ${escapedSpec}-SWR-FUN-)`, 'm')).slice(1)
  let v13Fails = 0
  for (const original of funBlocks) {
    const blk = original.split('\n#### ')[0] ?? ''
    const match = /- \*\*接口依赖\*\*\s*[:：]\s*(.+)/.exec(blk)
    if (!match) continue
    const val = (match[1] ?? '').trim()
    if (val.startsWith('N/A') || val.startsWith('n/a')
      || val.startsWith('见 ') || val.startsWith('见SW')
      || val.startsWith('见D') || val.startsWith('None')
      || val.startsWith('（') || val.startsWith('[')) continue
    v13Fails += 1
  }
  chk(
    'V13 FUN field-fill matrix (接口依赖 must be N/A or 见 IF-... or [SW-SRS-...](#))',
    v13Fails === 0,
    `${v13Fails} violations`,
  )

  // V14 — anchor reality.
  const prdAnchors = new Set<string>()
  for (const match of matchAllGroups(prd, '^#+\\s+(.+?)\\s*$', 'gm')) {
    prdAnchors.add(slug(match[1] ?? ''))
  }
  for (const match of matchAllGroups(prd, '<a id="([^"]+)"')) prdAnchors.add(match[1] ?? '')
  const refs = matchAllGroups(text, 'specs/[Pp][Rr][Dd]/[^#)]+#([^)\\s>]+)')
    .map(match => match[1] ?? '')
  const badRefs = [...new Set(refs)].filter(ref => !prdAnchors.has(ref))
  chk(
    'V14 PRD anchor reality',
    badRefs.length === 0,
    `${badRefs.length} bad (sample: ${pyRepr(badRefs.slice(0, 3))})`,
    badRefs.length > 0 && badRefs.length <= 5 ? 'warn' : 'fail',
  )

  // V15 — anti-fabrication.
  let naiveHits = 0
  for (const keyword of NAIVE_KW) naiveHits += countOccurrences(text, keyword)
  chk('V15 anti-fabrication', naiveHits === 0, `${naiveHits} naive-keyword hits`)

  // V16 — §4~§5 subsection alignment.
  const secSubs = new Map<number, Map<number, string>>()
  let currentChapter: number | null = null
  for (const line of text.split('\n')) {
    const m1 = /^# 第(\d+)章/.exec(line)
    if (m1) {
      currentChapter = Number.parseInt(m1[1] ?? '0', 10)
      if (currentChapter === 4 || currentChapter === 5) secSubs.set(currentChapter, new Map())
      continue
    }
    if (currentChapter === 4 || currentChapter === 5) {
      const m2 = new RegExp(`^## ${currentChapter}\\.(\\d+)\\s+(.+?)\\s*$`).exec(line)
      if (m2) secSubs.get(currentChapter)?.set(Number.parseInt(m2[1] ?? '0', 10), (m2[2] ?? '').trim())
    }
  }
  const allKeys = new Set<number>()
  for (const chapter of [4, 5]) {
    for (const key of secSubs.get(chapter)?.keys() ?? []) allKeys.add(key)
  }
  let v16Fails = 0
  for (const key of [...allKeys].sort((a, b) => a - b)) {
    const names = [4, 5].map(chapter => secSubs.get(chapter)?.get(key) ?? '—')
    const unique = new Set(names.filter(name => name !== '—'))
    if (unique.size > 1) v16Fails += 1
  }
  chk('V16 chapter alignment', v16Fails === 0, `${v16Fails} mismatched sub-numbers`)

  // V17 — stray category dividers inside §4~§5.
  const strayRe = /^##\s+(?:\d+[\.、]\s*)?(?:功能|性能|安全|接口|资源)需求(?:（[A-Z]+）)?\s*$/
  let cur17: number | null = null
  let fails17 = 0
  const examples17: string[] = []
  for (const line of text.split('\n')) {
    const m1 = /^# 第(\d+)章/.exec(line)
    if (m1) {
      cur17 = Number.parseInt(m1[1] ?? '0', 10)
      continue
    }
    if ((cur17 === 4 || cur17 === 5) && strayRe.test(line)) {
      fails17 += 1
      if (examples17.length < 3) examples17.push(line.trim())
    }
  }
  chk('V17 stray dividers', fails17 === 0, `${fails17} stray (examples: ${pyRepr(examples17)})`)

  // V18 — evidence check.
  const swrBlocks = text.split(new RegExp(`(?=^#### ${escapedSpec}-SWR-)`, 'm')).slice(1)
  const outputDirAbs = resolve(cwd, dirname(outputPath))
  const [v18Fails, v18Examples] = computeV18(swrBlocks, specId, outputDirAbs)
  chk(
    'V18 evidence (需求来源 → existing source file)',
    v18Fails === 0,
    `${v18Fails} SWRs lack valid source link (examples: ${pyRepr(v18Examples)})`,
  )

  // V19 — PRD forward coverage.
  const upstreamTraces = new Map<string, Set<string>>()
  for (const pid of prdIds) upstreamTraces.set(pid, new Set())
  const swrBlocksFull = text.split(new RegExp(`(?=^#### ${escapedSpec}-SWR-)`, 'm')).slice(1)
  const hidRe = new RegExp(`^#### (${escapedSpec}-SWR-[A-Z]+-\\d{4})`)
  for (const original of swrBlocksFull) {
    const blk = original.split('\n#### ')[0] ?? ''
    const hid = hidRe.exec(blk)
    const fid = hid?.[1] ?? '?'
    const upMatch = /\*\*上层追溯\*\*\s*[:：]\s*(.+)/.exec(blk)
    if (!upMatch) continue
    for (const match of matchAllGroups(upMatch[1] ?? '', prdIdPattern)) {
      const pid = match[0]
      const set = upstreamTraces.get(pid) ?? new Set<string>()
      upstreamTraces.set(pid, set)
      set.add(fid)
    }
  }
  const uncoveredPrd = [...prdIds].filter(pid => (upstreamTraces.get(pid)?.size ?? 0) === 0)
  chk(
    'V19 PRD forward coverage (each PRD-ID traced by ≥1 SWR)',
    uncoveredPrd.length === 0,
    `${uncoveredPrd.length} PRD-IDs not traced (sample: ${pyRepr(uncoveredPrd.slice().sort().slice(0, 5))})`,
  )

  // V20 — orphan SWR detection.
  let v20Orphans = 0
  const v20Examples: string[] = []
  for (const original of swrBlocksFull) {
    const blk = original.split('\n#### ')[0] ?? ''
    const hid = hidRe.exec(blk)
    const fid = hid?.[1] ?? '?'
    const upMatch = /\*\*上层追溯\*\*\s*[:：]\s*(.+)/.exec(blk)
    if (!upMatch || !new RegExp(prdIdPattern).test(upMatch[1] ?? '')) {
      v20Orphans += 1
      if (v20Examples.length < 3) v20Examples.push(fid)
    }
  }
  chk(
    'V20 no orphan SWR (every SWR has valid PRD trace)',
    v20Orphans === 0,
    `${v20Orphans} orphan SWRs (examples: ${pyRepr(v20Examples)})`,
  )

  // V21 — parameter citation.
  const [v21Fails, v21Examples] = computeV21(swrBlocksFull, specId)
  chk(
    'V21 parameter citation (数字+单位 must have § or TBD or link)',
    v21Fails === 0,
    `${v21Fails} numeric values without citation (examples: ${pyRepr(v21Examples)})`,
  )

  // V22 — raw doc coverage.
  const declaredDocPaths = new Set<string>()
  if (configObj) {
    for (const rawDomain of asArray(configObj.domains)) {
      if (!isRecord(rawDomain)) continue
      for (const rawDoc of asArray(rawDomain.docs)) {
        if (!isRecord(rawDoc)) continue
        for (const value of [rawDoc.parsed_path, rawDoc.raw_path]) {
          if (!pyTruthy(value)) continue
          const name = pyStrValue(value).replaceAll('\\', '/').split('/').at(-1) ?? ''
          declaredDocPaths.add(name)
        }
      }
    }
  }
  const citedBasenames = new Set<string>()
  for (const match of matchAllGroups(
    text,
    '\\]\\(<?(?:\\.\\./)+(?:specs/)?(?:inputs/)?(?:parsed|parsed_ui_ue|raw)/([^>]+?\\.md)>?\\)',
  )) {
    const decoded = pyUnquote(match[1] ?? '')
    citedBasenames.add(decoded.replaceAll('\\', '/').split('/').at(-1) ?? '')
  }
  const missingDocs = [...declaredDocPaths].filter(name => !citedBasenames.has(name))
  chk(
    'V22 raw doc coverage (each declared doc cited by ≥1 SWR)',
    missingDocs.length === 0,
    `${missingDocs.length} docs not cited (sample: ${pyRepr(missingDocs.slice().sort().slice(0, 3))})`,
    'warn',
  )

  // V23 — RTM completeness.
  const rtmSection = new RegExp(
    '^# 第\\d+章：需求追溯矩阵（RTM）\\s*$([\\s\\S]*?)(?=^# 第\\d+章：|^---\\s*$)',
    'm',
  ).exec(text)
  const rtmRowRe = new RegExp(
    `^\\|\\s*\\[?(${escapedSpec}-SWR-[A-Z]+-\\d{4})(?:\\]\\(#[^)]+\\))?\\s*\\|\\s*(.+?)\\s*\\|\\s*(.+?)\\s*\\|\\s*$`,
    'gm',
  )
  const v23Bad: Array<[string, string]> = []
  if (rtmSection) {
    for (const match of matchAllGroups(rtmSection[1] ?? '', rtmRowRe.source, 'gm')) {
      const swrId = match[1] ?? ''
      const trace = match[2] ?? ''
      const source = match[3] ?? ''
      if (trace.trim() === '—') v23Bad.push([swrId, '上层追溯=—'])
      else if (source.trim() === '—') v23Bad.push([swrId, '需求来源=—'])
    }
  }
  chk(
    'V23 RTM completeness (no placeholder dashes in RTM rows)',
    v23Bad.length === 0,
    `${v23Bad.length} RTM rows have placeholder '—' (sample: ${pyRepr(v23Bad.slice(0, 3).map(([id, reason]) => `${id}: ${reason}`))})`,
  )

  // V24 — RTM link integrity.
  const v24Bad: Array<[string, string]> = []
  if (rtmSection) {
    for (const match of matchAllGroups(rtmSection[1] ?? '', rtmRowRe.source, 'gm')) {
      const swrId = match[1] ?? ''
      const source = match[3] ?? ''
      const opensAngle = countOccurrences(source, '](<')
      const closesAngle = countOccurrences(source, '>)')
      if (opensAngle !== closesAngle) {
        v24Bad.push([swrId, `angle link open=${opensAngle} close=${closesAngle}`])
        continue
      }
      const opensPlain = countMatches(source, '\\]\\([^<]')
      const closesPlain = countMatches(source, '[^>]\\)')
      if (opensPlain > closesPlain) {
        v24Bad.push([swrId, `plain link open=${opensPlain} close=${closesPlain}`])
      }
    }
  }
  chk(
    'V24 RTM link integrity (no truncated markdown links)',
    v24Bad.length === 0,
    `${v24Bad.length} RTM rows have truncated markdown links (sample: ${pyRepr(v24Bad.slice(0, 3).map(([id, reason]) => `${id}: ${reason}`))})`,
  )

  // V25 — 关联需求 closure.
  const allSwrIds = new Set(matchAllGroups(text, `^#### (${escapedSpec}-SWR-[A-Z]+-\\d{4})`, 'gm')
    .map(match => match[1] ?? ''))
  const v25Bad: Array<[string, string]> = []
  for (const original of swrBlocksFull) {
    const blkBody = original.split('\n#### ')[0] ?? ''
    const hid = hidRe.exec(blkBody)
    const fid = hid?.[1] ?? '?'
    const relMatch = /^- \*\*关联需求\*\*\s*[:：]\s*(.+)$/m.exec(blkBody)
    if (!relMatch) {
      v25Bad.push([fid, 'missing 关联需求 field'])
      continue
    }
    const relVal = (relMatch[1] ?? '').trim()
    if (relVal.startsWith('N/A')) continue
    for (const lid of matchAllGroups(relVal, `${escapedSpec}-SWR-[A-Z]+-\\d{4}`).map(m => m[0])) {
      if (lid === fid) v25Bad.push([fid, `self-reference ${lid}`])
      else if (!allSwrIds.has(lid)) v25Bad.push([fid, `dangling ref to ${lid}`])
    }
  }
  chk(
    'V25 关联需求 closure (every listed ID exists in this document)',
    v25Bad.length === 0,
    `${v25Bad.length} dangling/self-refs (sample: ${pyRepr(v25Bad.slice(0, 3).map(([id, reason]) => `${id}: ${reason}`))})`,
  )

  // V26 — IF 功能描述 non-empty.
  const v26Bad: string[] = []
  for (const original of swrBlocksFull) {
    const blkBody = original.split('\n#### ')[0] ?? ''
    const hid = new RegExp(`^#### (${escapedSpec}-SWR-(IF)-\\d+)`).exec(blkBody)
    if (!hid) continue
    const fid = hid[1] ?? ''
    const funcMatch = /^- \*\*功能描述\*\*\s*[:：]\s*(.+?)$/m.exec(blkBody)
    if (!funcMatch) {
      v26Bad.push(`${fid}: missing 功能描述`)
      continue
    }
    const val = (funcMatch[1] ?? '').trim()
    if (val.startsWith('N/A') || val.startsWith('n/a') || Array.from(val).length < 8) {
      v26Bad.push(`${fid}: 功能描述=${sliceChars(val, 30)}`)
    }
  }
  chk(
    'V26 IF 功能描述 non-empty (no N/A in IF entries)',
    v26Bad.length === 0,
    `${v26Bad.length} IF blocks have N/A or too-short 功能描述 (sample: ${pyRepr(v26Bad.slice(0, 3))})`,
  )

  // V27 — raw doc section-level coverage.
  // oxlint-disable-next-line @stylistic/max-len
  const nonReqHeaders = /(目录|前言|编写说明|编写规范|修订(历史|记录|说明)|变更(历史|记录)|版本(历史|记录|履历|说明)|术语(表|定义)?|缩略(语|词)|引用(文件|文献|文档)|参考(文件|文献|文档)|致谢|封面|联系方式|联系人|审核|批准|发布说明|版权|about this document|table of contents|preface|foreword|revision history|change log|version history|glossary|acronyms|abbreviations|references|bibliography|acknowledgements?|document conventions|copyright)/i
  const secNumRe = /^(\d+(?:\.\d+)+\.?|表[A-Z]\.\d+)/
  const swrsSecRefs = new Set<string>()
  for (const match of matchAllGroups(text, '§\\s*(\\d+(?:\\.\\d+)+|表[A-Z]\\.\\d+)(?![A-Za-z0-9_])', 'g')) {
    swrsSecRefs.add((match[1] ?? '').replace(/\.+$/g, ''))
  }
  const excludeKeywords = new Set<string>()
  const preClarifyAbs = resolve(cwd, 'project/inputs/clarify/sw_srs/sw_srs_pre_clarify.md')
  if (existsSync(preClarifyAbs)) {
    try {
      const pcText = readFileSync(preClarifyAbs, 'utf8')
      // oxlint-disable-next-line @stylistic/max-len
      const exclCtxRe = /不需?要?[实现参与发送请求应答]|不实现|不参与|不发送|不应答|裁剪[掉]?|排除[在]?[外之]?|not\s+(required|needed|implement|in.scope)|out.of.scope|excluded?/i
      for (const line of pcText.split('\n')) {
        if (!exclCtxRe.test(line)) continue
        for (const match of matchAllGroups(line, '[「『"]([^」』"]+?)[」』"]')) {
          excludeKeywords.add(match[1] ?? '')
        }
        for (const chunk of line.split(/(?:不需要?实现|不实现|不参与|不发送|裁剪|排除)/)) {
          if (!chunk.trim()) continue
          for (const termRaw of chunk.trim().split(/[、，；。\s]+/)) {
            const term = termRaw.trim()
            if (Array.from(term).length >= 2 && Array.from(term).length <= 20
              && /[A-Za-z一-鿿]/.test(term)) {
              excludeKeywords.add(term)
            }
          }
        }
      }
    } catch (_error) {
      // Unreadable pre-clarify files contribute no exclusions.
      void _error
    }
  }
  /* jscpd:ignore-start -- V27/V42 share the config-doc iteration contract. */
  const v27Uncovered: V27Uncovered[] = []
  if (configObj) {
    for (const rawDomain of asArray(configObj.domains)) {
      if (!isRecord(rawDomain)) continue
      for (const rawDoc of asArray(rawDomain.docs)) {
        if (!isRecord(rawDoc)) continue
        const parsed = pyTruthy(rawDoc.parsed_path)
          ? pyStrValue(rawDoc.parsed_path)
          : (pyTruthy(rawDoc.raw_path) ? pyStrValue(rawDoc.raw_path) : '')
        if (!parsed) continue
        const critical = pyTruthy(rawDoc.critical)
        const realPath = resolveDocPath(parsed, cwd)
        if (realPath === null) continue
        let docText: string
        try {
          docText = readFileSync(resolve(cwd, realPath), 'utf8')
        } catch (_error) {
          continue
        }
        const allSections: Array<[string, string]> = []
        for (const match of matchAllGroups(docText, '^(#{1,4})\\s+(.+?)\\s*$', 'gm')) {
          const title = (match[2] ?? '').trim()
          if (nonReqHeaders.test(title)) continue
          const snm = secNumRe.exec(title)
          if (!snm) continue
          allSections.push([(snm[1] ?? '').replace(/\.+$/g, ''), title])
        }
        const excludedSecs = new Set<string>()
        if (excludeKeywords.size > 0) {
          for (const [sec, title] of allSections) {
            if ([...excludeKeywords].some(keyword => title.includes(keyword))) excludedSecs.add(sec)
          }
          for (const [sec] of allSections) {
            if (excludedSecs.has(sec)) continue
            let parent = sec
            while (parent.includes('.')) {
              parent = parent.slice(0, parent.lastIndexOf('.'))
              if (excludedSecs.has(parent)) {
                excludedSecs.add(sec)
                break
              }
            }
          }
        }
        const reqSections = allSections.filter(([sec]) => !excludedSecs.has(sec)).map(([sec]) => sec)
        if (reqSections.length === 0) continue
        const totalSec = reqSections.length
        const coveredCount = reqSections.filter(sec => swrsSecRefs.has(sec)).length
        const missingSecs = reqSections.filter(sec => !swrsSecRefs.has(sec))
        if (coveredCount < totalSec) {
          const docName = realPath.replaceAll('\\', '/').split('/').at(-1) ?? realPath
          v27Uncovered.push({
            name: docName,
            critical,
            covered: coveredCount,
            total: totalSec,
            missing: missingSecs.slice(0, 5),
          })
        }
      }
    }
  }
  /* jscpd:ignore-end */
  const v27CoreFails = v27Uncovered.filter(item =>
    item.critical && (item.total > 0 ? item.covered / item.total : 1.0) < 0.90)
  const v27Advisory = v27Uncovered.filter(item => !v27CoreFails.includes(item))
  if (v27CoreFails.length > 0) {
    const msg = `FAIL ${v27CoreFails.length} core docs <90% (重 spawn 必要): `
      + `${pyRepr(v27CoreFails.slice(0, 3).map(item => `${item.name}: ${item.covered}/${item.total}, missing=${pyRepr(item.missing)}`))}; `
      + `另 ${v27Advisory.length} advisory`
    chk('V27 raw doc section coverage (core docs 90% threshold; advisory: warn)', false, msg, 'fail')
  } else {
    const msgLines = v27Advisory.slice(0, 3).map(item =>
      `${item.name}: ${item.covered}/${item.total} covered, missing[0:5]=${pyRepr(item.missing)}`)
    chk(
      'V27 raw doc section coverage (core docs 90% threshold; advisory: warn)',
      v27Advisory.length === 0,
      `${v27Advisory.length} docs have uncovered sections (samples: ${pyRepr(msgLines)})`,
      'warn',
    )
  }

  // V28 — cross-SWR numeric consistency.
  const unitNorm: Record<string, string> = {
    秒: 's', S: 's',
    毫秒: 'ms', MS: 'ms',
    分钟: 'min', MIN: 'min',
    小时: 'hour', H: 'hour',
    Hz: 'hz', KHZ: 'khz', MHZ: 'mhz',
    KB: 'kb', MB: 'mb', GB: 'gb',
    MV: 'mv', V: 'v',
    MAH: 'mah', MA: 'ma',
    '%': '%',
  }
  const perfRe = /^- \*\*性能要求\*\*\s*[:：]\s*(.+?)$/m
  const numUnitSecRe = new RegExp(
    '(?<![\\p{L}\\p{N}_.])(\\d+(?:\\.\\d+)?)\\s*'
      + `(${NUMERIC_UNIT_ALTS}|S|KHZ|MHZ|MV)`
      + '(?![\\p{L}\\p{N}_])',
    'gu',
  )
  const contextKwRe = /[一-鿿]{2,}|[A-Za-z][A-Za-z0-9_]{2,}/g
  const buckets = new Map<string, {
    unit: string
    sec: string
    context: string
    values: Map<string, Set<string>>
  }>()
  for (const original of swrBlocksFull) {
    const blkBody = original.split('\n#### ')[0] ?? ''
    const hid = new RegExp(`^#### (${escapedSpec}-SWR-[A-Z]+-\\d+)`).exec(blkBody)
    const fid = hid?.[1] ?? '?'
    const perfMatch = perfRe.exec(blkBody)
    if (!perfMatch) continue
    const val = perfMatch[1] ?? ''
    const secRefs = matchAllGroups(val, '§\\s*(\\d+(?:\\.\\d+)+|表[A-Z]\\.\\d+)')
      .map(match => match[1] ?? '')
    const sec = secRefs.length > 0 ? (secRefs[0] ?? '').replace(/\.+$/g, '') : '?'
    for (const match of val.matchAll(new RegExp(numUnitSecRe.source, numUnitSecRe.flags))) {
      const num = match[1] ?? ''
      const unit = match[2] ?? ''
      const normalized = unitNorm[unit.toUpperCase()] ?? unit.toLowerCase()
      const start = match.index ?? 0
      const ctxWindow = val.slice(Math.max(0, start - 30), start)
      const kws = [...ctxWindow.matchAll(new RegExp(contextKwRe.source, 'g'))].map(m => m[0])
      const contextKey = kws.at(-1) ?? '_'
      const key = `${normalized}\u0000${sec}\u0000${contextKey}`
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = { unit: normalized, sec, context: contextKey, values: new Map() }
        buckets.set(key, bucket)
      }
      const fids = bucket.values.get(num) ?? new Set<string>()
      bucket.values.set(num, fids)
      fids.add(fid)
    }
  }
  const v28Conflicts: string[] = []
  for (const bucket of buckets.values()) {
    if (bucket.sec === '?') continue
    const numsCount = [...bucket.values.entries()].map(([num, fids]) => [num, fids.size] as [string, number])
    if (numsCount.length <= 1) continue
    const sortedCounts = [...numsCount].sort((a, b) => b[1] - a[1])
    const total = numsCount.reduce((sum, [, count]) => sum + count, 0)
    const majority = sortedCounts[0]
    if (!majority || majority[1] < 2 || total < 3) continue
    const minority = sortedCounts.slice(1).filter(([, count]) => count >= 1)
    if (minority.length === 0) continue
    const badFids = [...new Set(
      [...bucket.values.entries()]
        .filter(([num]) => num !== majority[0])
        .flatMap(([, fids]) => [...fids]),
    )].sort()
    v28Conflicts.push(
      `${bucket.unit}@§${bucket.sec}「${bucket.context}」: majority=${majority[0]}×${majority[1]}, `
        + `minority=${pyRepr(Object.fromEntries(minority))} cited by ${pyRepr(badFids.slice(0, 3))}`,
    )
  }
  chk(
    'V28 cross-SWR numeric consistency (same unit + same §section: minority value vs majority value)',
    v28Conflicts.length === 0,
    `${v28Conflicts.length} potential drift (sample: ${pyRepr(v28Conflicts.slice(0, 3))})`,
    'warn',
  )

  // V29 — source section reality.
  let docAnchorIndex: JsonRecord | null = null
  const track = configObj && pyTruthy(configObj.track) ? pyStrValue(configObj.track).trim() : ''
  const anchorIndexPath = `project/inputs/extracted/swe-swr${track ? `/${track}` : ''}/doc_anchor_index.json`
  const anchorAbs = resolve(cwd, anchorIndexPath)
  if (existsSync(anchorAbs)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(anchorAbs, 'utf8'))
      docAnchorIndex = isRecord(parsed) ? parsed : null
    } catch (_error) {
      docAnchorIndex = null
    }
  }
  if (docAnchorIndex === null) {
    chk(
      'V29 source-section reality (citations match doc anchors)',
      true,
      'skipped: doc_anchor_index.json not found (run `pipeline build-doc-anchor-index` to enable)',
      'warn',
    )
  } else {
    const docSections = new Map<string, Set<string>>()
    for (const [name, rawInfo] of Object.entries(asRecord(docAnchorIndex.documents))) {
      const sections = new Set<string>()
      const info = asRecord(rawInfo)
      for (const rawAnchor of asArray(info.anchors)) {
        const anchor = asRecord(rawAnchor)
        if (pyTruthy(anchor.section)) sections.add(pyStrValue(anchor.section).replace(/\.+$/g, ''))
      }
      docSections.set(name, sections)
    }
    const srcLinkRe = /\[([^\]]*?§\s*[^]]+)\]\(<?(?:\.\.\/)*inputs\/(?:parsed|parsed_ui_ue|raw)\/[^>\s]+\/([^/>\s]+?\.md)>?\)/g
    const v29Invalid: string[] = []
    let v29Stop = false
    for (const original of swrBlocksFull) {
      if (v29Stop) break
      const blkBody = original.split('\n#### ')[0] ?? ''
      const hid = new RegExp(`^#### (${escapedSpec}-SWR-[A-Z]+-\\d+)`).exec(blkBody)
      const fid = hid?.[1] ?? '?'
      const srcMatch = /\*\*需求来源\*\*\s*[:：]\s*(.+)/.exec(blkBody)
      if (!srcMatch) continue
      for (const lm of (srcMatch[1] ?? '').matchAll(new RegExp(srcLinkRe.source, srcLinkRe.flags))) {
        const linkText = lm[1] ?? ''
        const basename = lm[2] ?? ''
        const secRefs = matchAllGroups(linkText, '§\\s*(\\d+(?:\\.\\d+)+|表[A-Z]\\.\\d+|附录[A-Z])')
          .map(match => match[1] ?? '')
        if (secRefs.length === 0) continue
        if (!docSections.has(basename)) continue
        for (const rawSec of secRefs) {
          const sec = rawSec.replace(/\.+$/g, '')
          const known = docSections.get(basename)
          if (known?.has(sec)) continue
          let parent = sec
          let matchedParent = false
          while (parent.includes('.')) {
            parent = parent.slice(0, parent.lastIndexOf('.'))
            if (known?.has(parent)) {
              matchedParent = true
              break
            }
          }
          if (!matchedParent) {
            v29Invalid.push(`${fid}: §${sec} not in ${basename}`)
            if (v29Invalid.length >= 50) break
          }
        }
        if (v29Invalid.length >= 50) {
          v29Stop = true
          break
        }
      }
    }
    chk(
      'V29 source-section reality (citations match doc anchors)',
      v29Invalid.length === 0,
      `${v29Invalid.length} citations point to non-existent sections (sample: ${pyRepr(v29Invalid.slice(0, 3))})`,
      'fail',
    )
  }

  // V30 — body-field self-containment.
  let bodyForV30 = text
  const rtmIndexV30 = text.indexOf('追溯矩阵')
  if (rtmIndexV30 !== -1) bodyForV30 = text.slice(0, rtmIndexV30)
  const swrBlockPattern = new RegExp(
    `<a id="(SW-SRS-[^"]+)"></a>(.*?)(?=<a id="SW-SRS-|## \\d|${ABS_END})`,
    'gs',
  )
  const designJumpFields = new Set(['接口依赖', '关联需求', '上层追溯', '需求来源'])
  const v30Violations: string[] = []
  const fieldLineRe = /^\s*-\s*\*\*([^*]+)\*\*\s*[:：]\s*(.*)$/gm
  const explicitJumpRe = /见\s+(?:SW-SRS-[A-Za-z0-9-]+-SWR-[A-Z]+-\d{4}|[Dd]\d+[A-Za-z]?-SWR-(?:FUN|IF)-T\d+)/
  const anchorJumpRe = /\[SW-SRS-[A-Za-z0-9-]+-SWR-[A-Z]+-\d{4}\]\(#SW-SRS-/
  for (const blockMatch of bodyForV30.matchAll(new RegExp(swrBlockPattern.source, swrBlockPattern.flags))) {
    const swrId = blockMatch[1] ?? ''
    const block = blockMatch[2] ?? ''
    for (const lineMatch of block.matchAll(new RegExp(fieldLineRe.source, 'gm'))) {
      const fname = (lineMatch[1] ?? '').trim()
      const fval = lineMatch[2] ?? ''
      if (designJumpFields.has(fname)) continue
      if (explicitJumpRe.test(fval) || anchorJumpRe.test(fval)) v30Violations.push(`${swrId}「${fname}」`)
      if (v30Violations.length >= 500) break
    }
    if (v30Violations.length >= 500) break
  }
  chk(
    'V30 body-field self-containment (no cross-SWR jumps outside 接口依赖/关联需求/上层追溯/需求来源)',
    v30Violations.length === 0,
    `${v30Violations.length} body fields contain cross-SWR jumps (sample: ${pyRepr(v30Violations.slice(0, 5))})`,
    'fail',
  )

  // V31 — 关联需求 N/A rate.
  let naCount = 0
  let totalRelated = 0
  for (const match of matchAllGroups(text, '^- \\*\\*关联需求\\*\\*\\s*[:：]\\s*(.+)$', 'gm')) {
    totalRelated += 1
    if (['N/A', 'NONE', '-'].includes((match[1] ?? '').trim().toUpperCase())) naCount += 1
  }
  const naRate = totalRelated > 0 ? (naCount / totalRelated) * 100 : 0
  chk(
    'V31 关联需求 N/A rate (structural derivation effectiveness, ≤30% N/A expected)',
    naRate <= 30.0,
    `${naCount}/${totalRelated} SWRs have N/A 关联需求 (${naRate.toFixed(1)}%)`,
    'warn',
  )

  // V32 — 接口依赖 strict ID-only link format.
  const ifDepStrict = new RegExp(
    `^(?:N/A|\\[${escapedSpec}-SWR-(?:FUN|IF)-\\d{4}\\]`
      + `\\(#${escapedSpec}-SWR-(?:FUN|IF)-\\d{4}\\)`
      + `(?:;\\s*\\[${escapedSpec}-SWR-(?:FUN|IF)-\\d{4}\\]`
      + `\\(#${escapedSpec}-SWR-(?:FUN|IF)-\\d{4}\\))*)\\s*$`,
  )
  const ifDepFieldRe = /^- \*\*接口依赖\*\*\s*[:：]\s*(.+)$/m
  const v32Violations: string[] = []
  for (const blockMatch of bodyForV30.matchAll(new RegExp(swrBlockPattern.source, swrBlockPattern.flags))) {
    const swrId = blockMatch[1] ?? ''
    const block = blockMatch[2] ?? ''
    const fieldMatch = ifDepFieldRe.exec(block)
    if (!fieldMatch) continue
    const val = (fieldMatch[1] ?? '').trim()
    if (!ifDepStrict.test(val)) {
      v32Violations.push(`${swrId}: ${sliceChars(val, 80)}`)
      if (v32Violations.length >= 200) break
    }
  }
  chk(
    'V32 接口依赖 strict ID-only link format (N/A or [SW-SRS-...](#); ... only)',
    v32Violations.length === 0,
    `${v32Violations.length} 接口依赖 fields violate strict format (sample: ${pyRepr(v32Violations.slice(0, 3))})`,
    'fail',
  )

  // V33 — external URL angle-bracket wrap.
  const badUrlRe = /\]\(([^<#][^)]*\s[^)]*)\)/g
  const v33Bad: string[] = []
  for (const match of text.matchAll(new RegExp(badUrlRe.source, badUrlRe.flags))) {
    v33Bad.push(sliceChars(match[1] ?? '', 80))
    if (v33Bad.length >= 50) break
  }
  chk(
    'V33 external URL angle-bracket wrap (URLs with spaces must be `[text](<url>)`)',
    v33Bad.length === 0,
    `${v33Bad.length} URLs with space not wrapped (sample: ${pyRepr(v33Bad.slice(0, 3))})`,
    'fail',
  )

  // V34 — protocol_anchors residual misses.
  const paConfig = asRecord(configObj?.protocol_anchors)
  const paCodes = asRecord(paConfig.codes)
  const paTerms = asRecord(paConfig.terms)
  if (Object.keys(paCodes).length === 0 && Object.keys(paTerms).length === 0) {
    chk(
      'V34 protocol_anchors residual misses (跨域协议引用补全)',
      true,
      'skipped: no protocol_anchors configured',
      'fail',
    )
  } else {
    const v34Violations: string[] = []
    let bodyForV34 = text
    const rtmIndexV34 = text.indexOf('追溯矩阵')
    if (rtmIndexV34 !== -1) bodyForV34 = text.slice(0, rtmIndexV34)
    const swrBlockReV34 = new RegExp(
      `<a id="(SW-SRS-[^"]+)"></a>(.*?)(?=<a id="SW-SRS-|## \\d|\\n# 第|${ABS_END})`,
      'gs',
    )
    let v34Stop = false
    for (const blockMatch of bodyForV34.matchAll(new RegExp(swrBlockReV34.source, swrBlockReV34.flags))) {
      if (v34Stop) break
      const swrId = blockMatch[1] ?? ''
      const block = blockMatch[2] ?? ''
      const fields = extractSwrFields(block)
      const src = fields['需求来源'] ?? ''
      const rest = Object.entries(fields)
        .filter(([name]) => name !== '需求来源' && name !== '上层追溯')
        .map(([, value]) => value)
        .join('\n')
      const pickedDocs = new Set<string>()
      for (const [code, rawInfo] of Object.entries(paCodes)) {
        const doc = asRecord(rawInfo).doc
        if (!pyTruthy(doc)) continue
        const docName = pyStrValue(doc)
        if (aliasMatch(docName, src)) continue
        if (new RegExp(`\\b${escapeRegExp(code)}\\b`, 'i').test(rest)) {
          v34Violations.push(`${swrId}: code ${code} → ${docName}`)
          pickedDocs.add(docName)
          if (v34Violations.length >= 100) break
        }
      }
      if (v34Violations.length >= 100) {
        v34Stop = true
        break
      }
      for (const [term, rawInfo] of Object.entries(paTerms)) {
        const doc = asRecord(rawInfo).doc
        if (!pyTruthy(doc)) continue
        const docName = pyStrValue(doc)
        if (pickedDocs.has(docName)) continue
        if (aliasMatch(docName, src)) continue
        if (new RegExp(escapeRegExp(term), 'i').test(rest)) {
          v34Violations.push(`${swrId}: term '${term}' → ${docName}`)
          if (v34Violations.length >= 100) break
        }
      }
      if (v34Violations.length >= 100) {
        v34Stop = true
        break
      }
    }
    chk(
      'V34 protocol_anchors residual misses (跨域协议引用补全)',
      v34Violations.length === 0,
      `${v34Violations.length} SWRs miss protocol citation (sample: ${pyRepr(v34Violations.slice(0, 3))})`,
      'fail',
    )
  }

  // V35 — body-field document name completeness.
  const fullDocNames = new Set<string>()
  const uiueDocNames = new Set<string>()
  if (configObj) {
    for (const rawDomain of asArray(configObj.domains)) {
      if (!isRecord(rawDomain)) continue
      for (const rawDoc of asArray(rawDomain.docs)) {
        if (!isRecord(rawDoc)) continue
        let nm = pyTruthy(rawDoc.name) ? pyStrValue(rawDoc.name).trim() : ''
        if (!nm) continue
        if (nm.endsWith('.md')) nm = nm.slice(0, -3)
        fullDocNames.add(nm)
        const parsedPath = pyTruthy(rawDoc.parsed_path) ? pyStrValue(rawDoc.parsed_path) : ''
        if (parsedPath.includes('parsed_ui_ue')) uiueDocNames.add(nm)
      }
    }
  }
  const bodyDocRefRe = new RegExp(
    '(?:[（(]|(?<![\\p{L}\\p{N}_])|[\\s,;，；])([一-鿿][一-鿿A-Za-z0-9_\\-.]{2,49}?)\\s*§\\d',
    'gu',
  )
  const nonDocWords = new Set([
    '协议', '文档', '标准', '规范', '需求', '规格', '产品',
    '见', '参见', '参考', '依据', '按照', '根据',
  ])
  const v35Violations: string[] = []
  if (fullDocNames.size > 0) {
    let v35Stop = false
    for (const original of swrBlocksFull) {
      if (v35Stop) break
      const blk = original.split('\n#### ')[0] ?? ''
      const hid = hidRe.exec(blk)
      const fid = hid?.[1] ?? '?'
      const bodyParts: string[] = []
      for (const [fieldName, fieldValue] of Object.entries(extractSwrFields(blk))) {
        if (['需求来源', '上层追溯', '接口依赖', '关联需求'].includes(fieldName)) continue
        bodyParts.push(fieldValue)
      }
      const bodyText = bodyParts.join('\n')
      for (const match of bodyText.matchAll(new RegExp(bodyDocRefRe.source, bodyDocRefRe.flags))) {
        let refName = (match[1] ?? '').trim()
        if (nonDocWords.has(refName)) continue
        if (Array.from(refName).length < 4) continue
        if (refName.endsWith('.md')) refName = refName.slice(0, -3)
        if (fullDocNames.has(refName)) continue
        for (const fullName of fullDocNames) {
          if (!fullName.includes(refName)) continue
          if (bodyText.includes(fullName)) break
          if (uiueDocNames.has(fullName)) break
          v35Violations.push(`${fid}: '${refName}' → use '${fullName}'`)
          break
        }
        if (v35Violations.length >= 50) {
          v35Stop = true
          break
        }
      }
    }
  }
  chk(
    'V35 body-field doc name completeness (full names required per rule 12a)',
    v35Violations.length === 0,
    `${v35Violations.length} abbreviated doc names in body fields (sample: ${pyRepr(v35Violations.slice(0, 5))})`,
    'fail',
  )

  // V36 — UI+UE+protocol triple-source linkage.
  const v36TitleKw = '显示|表|灯|图标|进度条|面板|菜单|界面|提示|弹窗|状态栏|顶栏|底栏|指示灯|电量表|车速表|胎压|里程|倒计时'
  const v36BodyKw = '界面坐标|显示条件|用户操作|界面跳转|图标可见性|界面状态切换'
  const v36ChainKw = '显示|点亮|熄灭|亮起|切换|弹出|隐藏|跳转'
  const v36UeRe = /(?:inputs|specs)\/parsed_ui_ue\/(?:[^)>]*[/])?ue\/[^)>]*\.md/
  const v36UiRe = /(?:inputs|specs)\/parsed_ui_ue\/(?:[^)>]*[/])?ui\/[^)>]*/
  const v36ProtoRe = /inputs\/(?:parsed|raw|baselines)\/[^)>]*/g
  const v36Field = (block: string, field: string): string => {
    const match = new RegExp(
      `\\*\\*${escapeRegExp(field)}\\*\\*\\s*[:：]\\s*(.+?)(?=\\n- \\*\\*|${ABS_END})`,
      's',
    ).exec(block)
    return match?.[1] ?? ''
  }
  let v36Fails = 0
  const v36Examples: string[] = []
  const uiLocalEntries: string[] = []
  const uiueDomains = new Set<string>()
  const domainOrder: string[] = []
  if (configObj) {
    for (const rawDomain of asArray(configObj.domains)) {
      if (!isRecord(rawDomain)) continue
      const name = pyTruthy(rawDomain.name) ? pyStrValue(rawDomain.name) : ''
      domainOrder.push(name)
      if (asArray(rawDomain.docs).some((rawDoc) => {
        const doc = asRecord(rawDoc)
        return (pyTruthy(doc.parsed_path) ? pyStrValue(doc.parsed_path) : '').includes('parsed_ui_ue')
      })) {
        uiueDomains.add(name)
      }
    }
  }
  let curDomain: string | null = domainOrder[0] ?? null
  const v36DomSecRe = /^##\s*4\.\d+\s+(.+)$/m
  for (const original of swrBlocksFull) {
    const effectiveDomain = curDomain
    const dm = new RegExp(v36DomSecRe.source, 'm').exec(original)
    if (dm) curDomain = (dm[1] ?? '').trim()
    const head = original.split('\n')[0] ?? ''
    const fidMatch = new RegExp(`^#### (${escapedSpec}-SWR-FUN-\\d{4})`).exec(head)
    if (!fidMatch) continue
    if (effectiveDomain !== null && effectiveDomain !== '' && !uiueDomains.has(effectiveDomain)) continue
    const fid = fidMatch[1] ?? ''
    const title = head.slice(`#### ${fid}`.length).replace(/^[：: ]+/, '')
    const blkMain = original.split('\n#### ')[0] ?? ''
    if (!(new RegExp(v36TitleKw).test(title) || new RegExp(v36BodyKw).test(blkMain))) continue
    if (v36Field(blkMain, '约束条件').includes('[UI-LOCAL')) {
      uiLocalEntries.push(fid)
      continue
    }
    const srcVal = v36Field(blkMain, '需求来源')
    if (!srcVal.includes('parsed_ui_ue')) continue
    const missing: string[] = []
    if (!v36UeRe.test(srcVal)) missing.push('UE链')
    if (!v36UiRe.test(srcVal)) missing.push('UI链')
    let hasProto = false
    for (const match of srcVal.matchAll(new RegExp(v36ProtoRe.source, 'g'))) {
      if (!(match[0] ?? '').includes('parsed_ui_ue')) {
        hasProto = true
        break
      }
    }
    if (!hasProto) missing.push('协议链')
    const rulVal = v36Field(blkMain, '处理规则')
    if (!(/§\S+/.test(rulVal) && new RegExp(v36ChainKw).test(rulVal))) {
      missing.push('触发链(处理规则)')
    }
    if (missing.length > 0) {
      v36Fails += 1
      if (v36Examples.length < 5) v36Examples.push(`${fid}: 缺 ${missing.join('+')}`)
    }
  }
  chk(
    'V36 UI+UE+协议 三源挂钩 (interface-display FUN triple-source linkage, rule 12e / V2.13)',
    v36Fails === 0,
    `${v36Fails} interface-display FUNs lack required links/chain (sample: ${pyRepr(v36Examples)}); `
      + `[UI-LOCAL] entries: ${uiLocalEntries.length} (listed at report tail for review CHK-UI-LOCAL)`,
    'fail',
  )

  // V38/V39 — trigger-source closure.
  const sigIdx: SignalIndex = loadIndex(null, cwd)
  const trigTokens: Array<[string, string]> = []
  for (const original of swrBlocksFull) {
    const blkBody = original.split('\n#### ')[0] ?? ''
    const hid = new RegExp(`^#### (${escapedSpec}-SWR-[A-Z]+-\\d{4})`).exec(blkBody)
    const fid = hid?.[1] ?? '?'
    const tm = /^-\s*\*\*触发源\*\*\s*[:：]\s*(.+)$/m.exec(blkBody)
    if (!tm) continue
    const val = (tm[1] ?? '').trim()
    if (val.startsWith('N/A') || val.startsWith('n/a')) continue
    for (const rawTok of val.split(/[；;、,]\s*/)) {
      let tok = rawTok.trim().replaceAll('`', '').trim()
      tok = tok.replace(/[。；;，、.!?]+$/g, '').trim()
      if (['N/A', 'NA', 'NONE', '—', '-'].includes(tok.toUpperCase())) continue
      if (tok) trigTokens.push([fid, tok])
    }
  }
  if (Object.keys(sigIdx).length === 0) {
    chk(
      'V38 触发源 token 可解析 (trigger-source resolvable)',
      true,
      'skipped: project/specs/protocols/*.json 不存在',
      'warn',
    )
  } else {
    const v38Bad: string[] = []
    for (const [fid, tok] of trigTokens) {
      const [okTok, why] = resolveToken(tok, sigIdx)
      if (!okTok) v38Bad.push(`${fid}: ${tok} — ${why}`)
    }
    chk(
      'V38 触发源 token 可解析 (trigger-source resolvable)',
      v38Bad.length === 0,
      `${v38Bad.length} 个触发源无法在协议 JSON 中解析 (sample: ${pyRepr(v38Bad.slice(0, 3))}); 共检 ${trigTokens.length} 个 token`,
      'fail',
    )
  }

  let binding: JsonRecord | null = null
  const bindingAbs = signalBindingPath === null ? null : resolve(cwd, signalBindingPath)
  if (bindingAbs !== null && existsSync(bindingAbs)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(bindingAbs, 'utf8'))
      binding = isRecord(parsed) ? parsed : null
    } catch (_error) {
      binding = null
    }
  }
  const v39Uncovered: string[] = []
  if (binding === null || Object.keys(binding).length === 0) {
    chk(
      'V39 信号反向覆盖 (every rx signal consumed or justified)',
      true,
      'skipped: 无 signal-binding.json（先跑 gen-signal-binding 策略）',
      'warn',
    )
  } else {
    const consumed = new Set(trigTokens.map(([, token]) => normalizeToken(token)))
    const consumedMsgs = new Set<string>()
    for (const [, token] of trigTokens) {
      const parts = token.split('/').filter(part => part.trim() !== '')
      if (parts.length >= 2) consumedMsgs.add(`${(parts[0] ?? '').toUpperCase()}/${parts[1] ?? ''}`)
    }
    const sigs = asRecord(binding.signals)
    for (const [tok, rawMeta] of Object.entries(sigs)) {
      if (consumed.has(normalizeToken(tok))) continue
      const parts = tok.split('/')
      if (parts.length >= 2
        && consumedMsgs.has(`${(parts[0] ?? '').toUpperCase()}/${parts[1] ?? ''}`)) continue
      const meta = asRecord(rawMeta)
      if (pyTruthy(meta.unused_reason)) continue
      v39Uncovered.push(tok)
    }
    const coveredN = Object.keys(sigs).length - v39Uncovered.length
    chk(
      'V39 信号反向覆盖 (every rx signal consumed or justified)',
      v39Uncovered.length === 0,
      `${v39Uncovered.length}/${Object.keys(sigs).length} 个接收侧信号既无 SWR 消费也无 `
        + 'unused_reason（触发方式缺失的直接证据）'
        + `(sample: ${pyRepr(v39Uncovered.slice().sort().slice(0, 5))}); 已闭合 ${coveredN}`,
      'fail',
    )
  }

  // V42 — product-level implicit requirement coverage.
  /* jscpd:ignore-start -- mirrors the V27 config-doc iteration. */
  const implUncovered: V42Uncovered[] = []
  if (configObj) {
    for (const rawDomain of asArray(configObj.domains)) {
      if (!isRecord(rawDomain)) continue
      for (const rawDoc of asArray(rawDomain.docs)) {
        if (!isRecord(rawDoc)) continue
        const parsed = pyTruthy(rawDoc.parsed_path)
          ? pyStrValue(rawDoc.parsed_path)
          : (pyTruthy(rawDoc.raw_path) ? pyStrValue(rawDoc.raw_path) : '')
        if (!parsed.includes('implicit-prd')) continue
        const realPath = resolveDocPath(parsed, cwd)
        if (realPath === null) continue
        let implText: string
        try {
          implText = readFileSync(resolve(cwd, realPath), 'utf8')
        } catch (_error) {
          continue
        }
        const implSecs: string[] = []
        for (const match of matchAllGroups(implText, '^(#{1,4})\\s+(.+?)\\s*$', 'gm')) {
          const title = (match[2] ?? '').trim()
          if (nonReqHeaders.test(title)) continue
          const snm = secNumRe.exec(title)
          if (snm) implSecs.push((snm[1] ?? '').replace(/\.+$/g, ''))
        }
        if (implSecs.length === 0) continue
        const coveredN = implSecs.filter(sec => swrsSecRefs.has(sec)).length
        const missingN = implSecs.filter(sec => !swrsSecRefs.has(sec))
        const rawName = rawDoc.name
        const name = rawName === undefined ? '?' : pyStrValue(rawName)
        implUncovered.push({
          name,
          parsed,
          covered: coveredN,
          total: implSecs.length,
          missing: missingN,
        })
      }
    }
  }
  /* jscpd:ignore-end */
  if (implUncovered.length > 0) {
    const badImpl = implUncovered.filter(item => item.covered !== item.total)
    const lines = badImpl.map(item =>
      `${item.name}: ${item.covered}/${item.total} 覆盖，缺 ${pyRepr(item.missing.slice(0, 5))}`)
    chk(
      'V42 隐性需求条目覆盖 (已挂载 implicit-prd 的每条需求型小节被 ≥1 SWR 引用)',
      badImpl.length === 0,
      badImpl.length > 0
        ? `隐性需求未覆盖 ${lines.join('；')}`
        : `隐性需求全条目覆盖（${implUncovered.length} 域挂载 implicit-prd）`,
      'fail',
    )
  } else {
    chk(
      'V42 隐性需求条目覆盖 (未挂载 implicit-prd → skip)',
      true,
      '未挂载产品级隐性需求文档（未产出/未注入），本检查跳过零阻塞',
      'fail',
    )
  }

  // V43-V45 — UIUE interaction units.
  const uxuStats = {
    uxu_total: 0,
    uxu_carried: 0,
    uxu_not_carried: 0,
    chain_tbd: 0,
  }
  const carryRows: string[] = []
  const matrix = uiueMatrixPath === null ? null : loadMatrix(resolve(cwd, uiueMatrixPath))
  if (matrix === null || Object.keys(matrix).length === 0) {
    for (const name of [
      'V43 UXU 覆盖 (UIUE interaction-unit coverage)',
      'V44 交互链完整 (interaction chain ①~⑤ + resolvable ③)',
      'V45 PRD 挂接一致 (carrier SWR traces matrix REQ)',
    ]) {
      chk(name, true, 'skipped: 无 uiue_link_matrix.json（未接入 UIUE 挂接链）', 'warn')
    }
  } else {
    const domNames = new Set<unknown>()
    for (const rawDomain of asArray(configObj?.domains)) {
      domNames.add(isRecord(rawDomain) ? rawDomain.name : undefined)
    }
    const denom = new Map<string, JsonRecord>()
    for (const [uid, rawUnit] of Object.entries(asRecord(matrix.units))) {
      if (!isRecord(rawUnit)) continue
      if (!domNames.has(rawUnit.owner_domain)) continue
      if (rawUnit.disposition !== 'link' && rawUnit.disposition !== 'prd_gap') continue
      denom.set(uid, rawUnit)
    }
    const fld = (block: string, name: string): string => {
      const match = new RegExp(
        `^-\\s*\\*\\*${escapeRegExp(name)}\\*\\*\\s*[:：]\\s*(.*?)(?=^-\\s*\\*\\*|${ABS_END})`,
        'ms',
      ).exec(block)
      return match?.[1] ?? ''
    }
    const cited = new Map<string, string[]>()
    const chained = new Map<string, Array<[string, ChainBlock]>>()
    const traces: Record<string, string> = {}
    for (const original of swrBlocksFull) {
      const body = original.split('\n#### ')[0] ?? ''
      const hm = new RegExp(`^#### (${escapedSpec}-SWR-[A-Z]+-\\d{4})`).exec(body)
      const sid = hm?.[1] ?? '?'
      traces[sid] = fld(body, '上层追溯')
      const sourceUnits = [...new Set(
        matchAllGroups(fld(body, '需求来源'), UXU_RE.source, 'g').map(match => match[0]),
      )]
      for (const uid of sourceUnits) {
        const list = cited.get(uid) ?? []
        cited.set(uid, list)
        list.push(sid)
      }
      for (const cb of parseChainBlocks(fld(body, '处理规则'))) {
        for (const uid of cb.units) {
          const list = cited.get(uid) ?? []
          cited.set(uid, list)
          list.push(sid)
          const chainList = chained.get(uid) ?? []
          chained.set(uid, chainList)
          chainList.push([sid, cb])
        }
      }
    }
    const notCarried = new Set<string>()
    let summaryFiles: string[] = []
    if (uiueMatrixPath !== null) {
      const matrixDir = resolve(cwd, dirname(uiueMatrixPath))
      try {
        summaryFiles = readdirSync(matrixDir)
          .filter(name => /^swe-swr-partial-.*-summary\.md$/.test(name))
          .sort()
      } catch (_error) {
        summaryFiles = []
      }
    }
    for (const name of summaryFiles) {
      const summaryText = readFileSync(resolve(cwd, dirname(uiueMatrixPath ?? ''), name), 'utf8')
      const notCarriedRe = new RegExp(
        `uxu_not_carried\\s*[:：](.*?)(?=^\\s*[A-Za-z_]+\\s*[:：]|${ABS_END})`,
        'ms',
      )
      for (const match of summaryText.matchAll(new RegExp(notCarriedRe.source, notCarriedRe.flags))) {
        for (const uidMatch of matchAllGroups(match[1] ?? '', UXU_RE.source, 'g')) {
          notCarried.add(uidMatch[0])
        }
      }
    }
    const v43Bad = [...denom.keys()].filter(uid => !cited.has(uid) && !notCarried.has(uid))
    const v44Bad: string[] = []
    const v45Bad: string[] = []
    for (const [uid, unit] of denom) {
      if (unit.disposition !== 'link' || notCarried.has(uid)) continue
      const blocks = chained.get(uid) ?? []
      let good = false
      for (const [, cb] of blocks) {
        const segs = cb.segments
        if (!CHAIN_SEGMENTS.every(mk => (segs[mk] ?? '').trim() !== '')) continue
        const third = segs['③'] ?? ''
        const toks = tokensIn(third)
        uxuStats.chain_tbd += countMatches(third, 'TBD')
        const badTok = toks.filter(token => !resolveChannel(token, sigIdx)[0])
        if ((toks.length > 0 || third.includes('TBD')) && badTok.length === 0) {
          good = true
          break
        }
      }
      if (!good) v44Bad.push(uid)
      const carriers = new Set(cited.get(uid) ?? [])
      const prdList = asArray(unit.prd)
      let matchedPrd = false
      for (const sid of carriers) {
        const trace = traces[sid] ?? ''
        for (const prdId of prdList) {
          if (trace.includes(pyStrValue(prdId))) matchedPrd = true
        }
      }
      if (!matchedPrd) v45Bad.push(uid)
      const sortedCarriers = [...carriers].sort()
      const mainPrd = prdList.length > 0 ? pyStrValue(prdList[0]) : '—'
      const channels = asArray(unit.chains)
        .flatMap(item => asArray(asRecord(item).channel).map(pyStrValue))
        .join('、')
      carryRows.push(
        `| ${uid} | ${sortedCarriers.join('、') || '—'} | ${mainPrd} | `
          + `${sliceChars(channels, 120)} |`,
      )
    }
    uxuStats.uxu_total = denom.size
    uxuStats.uxu_carried = [...denom.keys()].filter(uid => cited.has(uid)).length
    uxuStats.uxu_not_carried = [...denom.keys()]
      .filter(uid => notCarried.has(uid) && !cited.has(uid)).length
    chk(
      'V43 UXU 覆盖 (UIUE interaction-unit coverage)',
      v43Bad.length === 0,
      `${v43Bad.length}/${denom.size} 个 UXU 既无 SWR 承接也未登记 uxu_not_carried (sample: ${pyRepr(v43Bad.slice(0, 8))})`,
      'fail',
    )
    chk(
      'V44 交互链完整 (interaction chain ①~⑤ + resolvable ③)',
      v44Bad.length === 0,
      `${v44Bad.length} 个 link 类 UXU 缺五段齐全且 ③ token 可解析的交互链块 (sample: ${pyRepr(v44Bad.slice(0, 8))})`,
      'fail',
    )
    chk(
      'V45 PRD 挂接一致 (carrier SWR traces matrix REQ)',
      v45Bad.length === 0,
      `${v45Bad.length} 个 link 类 UXU 的承接 SWR 上层追溯不含矩阵主 REQ (sample: ${pyRepr(v45Bad.slice(0, 8))})`,
      'fail',
    )
  }

  const summary: Record<string, unknown> = {
    total_checks: results.length,
    pass: results.filter(result => result.pass).length,
    fail: results.filter(result => !result.pass && result.severity === 'fail').length,
    warn: results.filter(result => !result.pass && result.severity === 'warn').length,
    swr_total: swrCount,
    prd_coverage: `${covered.size}/${prdIds.size}`,
    prd_forward_coverage: `${prdIds.size - uncoveredPrd.length}/${prdIds.size}`,
    orphan_swrs: v20Orphans,
    tbd_count: tbdCount,
    asil: asilCounts,
    prd_id_pattern: prdIdPattern,
    ui_local_count: uiLocalEntries.length,
    trigger_tokens: trigTokens.length,
    signal_uncovered: v39Uncovered.length,
    ...uxuStats,
  }

  const stem = pyStem(outputPath)
  const reportDisplay = normalizePath(parentJoin(outputPath, `verify-${stem}.md`))
  const reportLines = [
    `# Verify Report — ${outputPath.replaceAll('\\', '/').split('/').at(-1) ?? outputPath}`,
    `- total: ${pyStrValue(summary.total_checks)}, pass: ${pyStrValue(summary.pass)}, `
      + `fail: ${pyStrValue(summary.fail)}, warn: ${pyStrValue(summary.warn)}`,
    `- SWR: ${swrCount}, PRD coverage: ${pyStrValue(summary.prd_coverage)}`,
    `- prd_id_pattern: \`${prdIdPattern}\``,
    '',
    '| Check | Result | Detail |',
    '|---|---|---|',
  ]
  for (const result of results) {
    const flag = result.pass ? 'PASS' : (result.severity === 'warn' ? 'WARN' : 'FAIL')
    reportLines.push(`| ${result.name} | ${flag} | ${result.msg} |`)
  }
  if (uiLocalEntries.length > 0) {
    reportLines.push(
      '',
      '## UI-LOCAL 条目清单（无协议触发本地行为 — 供 review CHK-UI-LOCAL 人工终审）',
      '',
      `共 **${uiLocalEntries.length}** 条。每条须人工确认「确无协议触发」判定正确；`,
      '若实际由协议信号触发，应补 UI+UE+协议 三链来源后重跑 merge+verify。',
      '',
    )
    reportLines.push(...uiLocalEntries.map(entry => `- ${entry}`))
  }
  if (carryRows.length > 0) {
    const carryHeader = ['| UXU | 承接 SWR | 主 REQ | ③ 通道 token |', '|---|---|---|---|']
    reportLines.push(
      '',
      '## UIUE 承接矩阵（V43~V45；全表见同目录 uiue-carry-*.md）',
      '',
      `UXU ${uxuStats.uxu_total} 个：承接 ${uxuStats.uxu_carried}、`
        + `登记不承接 ${uxuStats.uxu_not_carried}、交互链 TBD ${uxuStats.chain_tbd}。`,
      '',
    )
    reportLines.push(...carryHeader, ...carryRows.slice(0, 40))
    const carryDisplay = normalizePath(parentJoin(outputPath, `uiue-carry-${stem}.md`))
    const carryFileName = outputPath.replaceAll('\\', '/').split('/').at(-1) ?? outputPath
    writeFileSync(
      resolve(cwd, carryDisplay),
      `${[`# UIUE 承接矩阵 — ${carryFileName}`, '', ...carryHeader, ...carryRows].join('\n')}\n`,
      'utf8',
    )
  }
  writeFileSync(resolve(cwd, reportDisplay), `${reportLines.join('\n')}\n`, 'utf8')
  return { summary, results, report: reportDisplay }
}
