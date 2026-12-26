/**
 * F0 pre-extract gap scan: compare SOR parsed sections and function-enum rows
 * against anchor template categories, reporting uncovered areas.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/pre-extract-gap-scan
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  pyFixed,
  pyFloatStr,
  pyRound,
  pyStr,
  pyTruthy,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { loadAnchorTemplates, type AnchorIndex } from './anchor-index.ts'
import { addGap } from './gap-registry.ts'

/** Model-facing description of the F0 gap scan. */
export const description = 'F0: Pre-Extract SOR vs anchor-template gap scan'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  parsedDir: {
    type: 'string',
    required: true,
    description: 'SOR parsed directory.',
  },
  anchorTemplates: {
    type: 'string',
    required: true,
    description: 'Anchor template directory (anchor-templates).',
  },
  productType: {
    type: 'string',
    description: 'Product form family (default tbox).',
  },
  out: {
    type: 'string',
    description: 'Optional output report path.',
  },
  noEnumRow: {
    type: 'boolean',
    description: 'Disable W1 function-enum row scanning.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const TOPIC_RE = /TL_[SA]\/[A-Z0-9_]+/
const HEX_CODE_RE = /0[xX][0-9A-Fa-f]{2,4}/g
const ENUM_ROW_MAX_PER_TABLE = 50
const ENUM_ROW_MAX_PER_FILE = 200
const SKIP_EXACT = new Set([
  '目录', '目次', '前言', '概述', '常见问题', 'FAQ', '范围', '适用范围',
  '引用文件', '规范性引用文件', '术语和定义', '术语', '定义', '缩略语',
  '符号', '修订记录', '修订履历', '签署页', '参考文献',
  '封面', '变更履历', '文档', '送检', '原理框图', '图例', '外观', '示意图',
  '标签样式', '连接器视图', '尺寸图',
  'Clarification Notes', 'Notes', 'Contents', 'Introduction',
  'Overview', 'References', 'Scope',
])
const SKIP_PREFIX = ['常见问题']
const SKIP_SUBSTR = ['试验', '参考']

function isTableHeaderLine(line: string): boolean {
  const stripped = line.trim()
  if (!stripped.startsWith('|')) return false
  const cells = stripped.split('|').slice(1, -1).map(c => c.trim())
  if (cells.every(c => c === '' || /^[-:]*$/.test(c))) return false
  return cells.some(c => /[\u4e00-\u9fff]/.test(c))
}

function extractSectionTitle(line: string): string | null {
  const m = /^#{1,4}\s+(.+)$/.exec(line.trim())
  return m === null ? null : (m[1] ?? '').trim()
}

function isEnumFunctionRow(cells: readonly string[]): boolean {
  const joined = cells.join(' ')
  if (TOPIC_RE.test(joined)) return true
  HEX_CODE_RE.lastIndex = 0
  const hexCount = [...joined.matchAll(HEX_CODE_RE)].length
  return hexCount >= 1 && /[\u4e00-\u9fff]{2,}/.test(joined)
}

function enumRowTitle(cells: readonly string[]): string {
  const nonEmpty = cells.map(c => c.trim()).filter(c => c.length > 0)
  return nonEmpty.slice(0, 2).join(' | ').slice(0, 100)
}

function fnmatchCase(name: string, pattern: string): boolean {
  let regex = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') regex += '.*'
    else if (ch === '?') regex += '.'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i) {
        let cls = pattern.slice(i + 1, end)
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
        regex += `[${cls}]`
        i = end
      } else {
        regex += '\\['
      }
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regex += '$'
  return new RegExp(regex).test(name)
}

function listMarkdownFiles(dir: string): string[] {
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
 * Scan SOR parsed documents for heading, table-header, and enum-row sections.
 * @param parsedDir - parsed directory.
 * @param enumRowScan - enable W1 function-enum row scanning.
 * @param excludePatterns - filename globs excluded from enum-row collection.
 * @returns section records.
 */
export function scanSorSections(
  parsedDir: string,
  enumRowScan = true,
  excludePatterns: readonly string[] | null = null,
): JsonRecord[] {
  const results: JsonRecord[] = []
  if (!existsSync(parsedDir) || !statSync(parsedDir).isDirectory()) return results
  const excl = excludePatterns !== null ? [...excludePatterns] : ['*mapping*.md']
  for (const mdFile of listMarkdownFiles(resolve(parsedDir))) {
    const fname = basename(mdFile)
    const skipEnum = excl.some(pat => fnmatchCase(fname, pat))
    let lines: string[]
    try {
      lines = readUtf8(mdFile).split('\n')
    } catch (_error) {
      continue
    }
    let currentSection = ''
    let inTable = false
    let enumInTable = 0
    let enumInFile = 0
    const enumOn = enumRowScan && !skipEnum

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      const tryCollectEnumRow = (rawLine: string): void => {
        if (!enumOn || enumInFile >= ENUM_ROW_MAX_PER_FILE) return
        const cells = rawLine.trim().split('|').slice(1, -1).map(c => c.trim())
        if (cells.length === 0 || cells.every(c => c === '' || /^[-: ]*$/.test(c))) return
        for (let ci = 0; ci < cells.length; ci += 1) {
          const cell = cells[ci] ?? ''
          if (!cell.includes('<br>')) continue
          const parts = cell.split('<br>').map(p => p.trim()).filter(p => p.length > 0)
          HEX_CODE_RE.lastIndex = 0
          const hexParts = parts.filter((p) => {
            HEX_CODE_RE.lastIndex = 0
            return HEX_CODE_RE.test(p)
          })
          if (hexParts.length >= 3) {
            for (const p of parts) {
              if (enumInFile >= ENUM_ROW_MAX_PER_FILE || enumInTable >= ENUM_ROW_MAX_PER_TABLE) break
              const sub = [p, ...cells.filter((_c, cj) => cj !== ci).slice(0, 1)]
              if (isEnumFunctionRow(sub)) {
                results.push({
                  file: mdFile,
                  line_no: i + 1,
                  type: 'enum_row',
                  title: p.slice(0, 100),
                  parent_section: currentSection,
                })
                enumInTable += 1
                enumInFile += 1
              }
            }
            return
          }
        }
        if (isEnumFunctionRow(cells) && enumInTable < ENUM_ROW_MAX_PER_TABLE) {
          results.push({
            file: mdFile,
            line_no: i + 1,
            type: 'enum_row',
            title: enumRowTitle(cells),
            parent_section: currentSection,
          })
          enumInTable += 1
          enumInFile += 1
        }
      }

      const sec = extractSectionTitle(line)
      if (sec !== null) {
        currentSection = sec
        inTable = false
        enumInTable = 0
        results.push({
          file: mdFile,
          line_no: i + 1,
          type: 'heading',
          title: sec,
          parent_section: '',
        })
      } else if (!line.trim().startsWith('|')) {
        inTable = false
        enumInTable = 0
      } else if (inTable) {
        tryCollectEnumRow(line)
      } else if (isTableHeaderLine(line)) {
        results.push({
          file: mdFile,
          line_no: i + 1,
          type: 'table_header',
          title: line.trim().slice(0, 120),
          parent_section: currentSection,
        })
        inTable = true
      } else {
        tryCollectEnumRow(line)
        inTable = true
      }
    }
  }
  return results
}

interface DomainCoverage {
  desc: string
  keywords: Set<string>
  anchor_names: Set<string>
}

function collectTemplateCoverage(
  anchorIdx: AnchorIndex,
  domains: readonly JsonRecord[],
): Record<string, Record<string, DomainCoverage>> {
  const coverage: Record<string, Record<string, DomainCoverage>> = {}
  for (const d of domains) {
    const tc = pyStr(d.type_code ?? '')
    const dc = pyStr(d.domain_code ?? '')
    if (!tc || !dc) continue
    coverage[tc] ??= {}
    coverage[tc][dc] ??= {
      desc: pyStr(d.description || ''),
      keywords: new Set<string>(),
      anchor_names: new Set<string>(),
    }
    if (pyTruthy(d.domain_name)) coverage[tc][dc]?.keywords.add(pyStr(d.domain_name))
  }
  for (const e of Object.values(anchorIdx)) {
    const tc = pyStr(e.type_code ?? '')
    const dc = pyStr(e.domain ?? '')
    if (!tc || !dc || coverage[tc]?.[dc] === undefined) continue
    const bucket = coverage[tc][dc]
    if (bucket === undefined) continue
    for (const k of asArray(e.keywords)) bucket.keywords.add(pyStr(k))
    if (pyTruthy(e.name)) bucket.anchor_names.add(pyStr(e.name))
  }
  return coverage
}

function fuzzyMatchAny(text: string, candidates: readonly string[]): [boolean, number, string] {
  let bestScore = 0.0
  let bestCandidate = ''
  for (const c of candidates) {
    const textChars = new Set(Array.from(text))
    const cChars = new Set(Array.from(c))
    if (textChars.size === 0 || cChars.size === 0) continue
    let inter = 0
    for (const ch of textChars) if (cChars.has(ch)) inter += 1
    const overlap = inter / Math.min(textChars.size, cChars.size)
    if (overlap > bestScore) {
      bestScore = overlap
      bestCandidate = c
    }
  }
  return [bestScore >= 0.4, bestScore, bestCandidate]
}

function tokenizeChinese(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const m of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) tokens.add(m[0])
  for (const m of text.toLowerCase().matchAll(/[A-Za-z0-9]+/g)) tokens.add(m[0])
  return tokens
}

function setOverlapRatio(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter
}

/**
 * Cross-check SOR sections against template category coverage.
 * @param sorSections - sections from {@link scanSorSections}.
 * @param templateCoverage - coverage map from template categories.
 * @returns gap records.
 */
export function crossCheck(
  sorSections: readonly JsonRecord[],
  templateCoverage: Record<string, Record<string, DomainCoverage>>,
): JsonRecord[] {
  const gaps: JsonRecord[] = []
  const enumUnmatched = new Map<string, { file: string; parent: string; rows: JsonRecord[] }>()

  const allDomainTexts: Array<[string, string, string]> = []
  for (const [tc, domains] of Object.entries(templateCoverage)) {
    for (const [dc, info] of Object.entries(domains)) {
      const combined = `${info.desc} ${[...info.keywords].join(' ')} ${[...info.anchor_names].join(' ')}`
      allDomainTexts.push([tc, dc, combined])
    }
  }
  const domBest = new Map<string, number>()
  const updateDomBest = (tc: string, dc: string, overlap: number): void => {
    const key = `${tc}:${dc}`
    if (overlap > (domBest.get(key) ?? 0.0)) domBest.set(key, overlap)
  }

  for (const sec of sorSections) {
    const title = pyStr(sec.title ?? '')
    if (!title) continue
    if (sec.type === 'enum_row') {
      let best = 0.0
      let bestDc = ''
      const rowTokens = tokenizeChinese(title)
      if (rowTokens.size > 0) {
        for (const [tc, dc, text] of allDomainTexts) {
          const textTokens = tokenizeChinese(text)
          if (textTokens.size === 0) continue
          const overlap = setOverlapRatio(rowTokens, textTokens) / rowTokens.size
          updateDomBest(tc, dc, overlap)
          if (overlap > best) {
            best = overlap
            bestDc = dc
          }
        }
      }
      if (best < 0.30) {
        const file = pyStr(sec.file ?? '')
        const parent = pyStr(sec.parent_section ?? '')
        const key = `${file}\u0000${parent}`
        let entry = enumUnmatched.get(key)
        if (entry === undefined) {
          entry = { file, parent, rows: [] }
          enumUnmatched.set(key, entry)
        }
        entry.rows.push({
          line_no: sec.line_no ?? 0,
          title,
          best_match_score: pyRound(best, 3),
          best_domain: bestDc,
        })
      }
      continue
    }
    if (sec.type === 'table_header') continue
    if (SKIP_EXACT.has(title) || SKIP_PREFIX.some(p => title.startsWith(p))
      || SKIP_SUBSTR.some(p => title.includes(p))) continue
    const titleTokens = tokenizeChinese(title)
    if (titleTokens.size < 2) continue

    let bestScore = 0.0
    let bestTc = ''
    let bestDc = ''
    for (const [tc, dc, text] of allDomainTexts) {
      const textTokens = tokenizeChinese(text)
      if (textTokens.size === 0) continue
      const overlap = setOverlapRatio(titleTokens, textTokens) / titleTokens.size
      updateDomBest(tc, dc, overlap)
      if (overlap > bestScore) {
        bestScore = overlap
        bestTc = tc
        bestDc = dc
      }
    }
    if (bestScore < 0.20) {
      gaps.push({
        type: 'unmatched_section',
        section: title,
        file: sec.file ?? '',
        line_no: sec.line_no ?? 0,
        parent_section: sec.parent_section ?? '',
        best_match_score: pyRound(bestScore, 3),
        suggestion: `SOR 章节 '${title.slice(0, 60)}' 在锚点模板中无匹配类别 `
          + `(best=${bestTc}:${bestDc}, score=${pyFixed(bestScore, 3)})。`
          + '建议人工编辑锚点模板，在对应 type 下补充类别 keywords 或新增锚点',
      })
    } else if (bestScore < 0.30) {
      gaps.push({
        type: 'weak_match',
        section: title,
        file: sec.file ?? '',
        line_no: sec.line_no ?? 0,
        parent_section: sec.parent_section ?? '',
        best_match: `${bestTc}:${bestDc}`,
        best_match_score: pyRound(bestScore, 3),
        suggestion: `SOR 章节 '${title.slice(0, 60)}' 与 ${bestTc}:${bestDc} 弱匹配 `
          + `(score=${pyFixed(bestScore, 3)})，建议人工确认或追加 keywords`,
      })
    }
  }

  const enumEntries = [...enumUnmatched.values()]
    .filter(entry => entry.rows.length > 0)
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.parent < b.parent ? -1 : a.parent > b.parent ? 1 : 0)))
  for (const entry of enumEntries) {
    gaps.push({
      type: 'enum_row_uncovered',
      file: entry.file,
      parent_section: entry.parent,
      row_count: entry.rows.length,
      rows: entry.rows.slice(0, 8),
      suggestion: `功能枚举表 ${entry.rows.length} 行未被锚点模板覆盖（表格行双盲区，DIRECT_CMD 模式）。`
        + '建议为该表对应功能在模板中新增锚点或确认 out-of-scope',
    })
  }

  const allCategories: Array<{ tc: string; dc: string; info: DomainCoverage }> = []
  for (const [tc, domains] of Object.entries(templateCoverage)) {
    for (const [dc, info] of Object.entries(domains)) allCategories.push({ tc, dc, info })
  }
  allCategories.sort((a, b) => (a.tc < b.tc ? -1 : a.tc > b.tc ? 1 : (a.dc < b.dc ? -1 : a.dc > b.dc ? 1 : 0)))
  for (const { tc, dc, info } of allCategories) {
    const best = domBest.get(`${tc}:${dc}`) ?? 0.0
    if (best >= 0.20) continue
    gaps.push({
      type: 'zero_hit_category',
      type_code: tc,
      domain_code: dc,
      name: pyStr(info.desc || dc).slice(0, 40),
      best_score: pyRound(best, 3),
      suggestion: `模板类别 ${tc}:${dc} 在全部 SOR 文档零有效命中——确认本项目不含该域，`
        + '或为关键词缺口（补模板 keywords / 登记 golden-claims 必保断言）',
    })
  }
  return gaps
}

function asciiSafe(text: string): string {
  return text.replace(/[^\x00-\x7F]/g, '?')
}

/**
 * Run the F0 pre-extract gap scan.
 * @param parsedDir - SOR parsed directory.
 * @param anchorTemplatesDir - anchor template directory.
 * @param productType - product form family.
 * @param outReport - optional report path.
 * @param enumRowScan - enable W1 enum-row scan.
 * @param excludePatterns - enum-row filename exclusion globs.
 * @param verbose - echo the report to output.
 * @param extractedDir - optional extracted directory for gap registry.
 * @param cwd - workspace root for relative paths.
 * @param outputLines - optional collector for printed output.
 * @returns scan result payload.
 */
export function runGapScan(
  parsedDir: string,
  anchorTemplatesDir: string,
  productType: string,
  outReport: string | null = null,
  enumRowScan = true,
  excludePatterns: readonly string[] | null = null,
  verbose = true,
  extractedDir: string | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const lines = outputLines ?? []
  const parsedAbs = resolve(cwd, parsedDir)
  const sections = scanSorSections(parsedAbs, enumRowScan, excludePatterns)
  if (sections.length === 0) {
    return {
      parsed_dir: parsedDir,
      sections_found: 0,
      gaps_found: 0,
      unmatched: [],
      weak_matches: [],
      enum_uncovered: [],
      report_lines: ['[F0] No SOR sections found — skip'],
    }
  }
  const templatesAbs = resolve(cwd, anchorTemplatesDir)
  if (!existsSync(templatesAbs)) {
    return {
      parsed_dir: parsedDir,
      sections_found: sections.length,
      gaps_found: 0,
      unmatched: [],
      weak_matches: [],
      report_lines: [`[F0] Template dir not found: ${anchorTemplatesDir}`],
    }
  }
  const [anchorIdx, , domains] = loadAnchorTemplates(templatesAbs, productType)
  const coverage = collectTemplateCoverage(anchorIdx, domains)
  const gaps = crossCheck(sections, coverage)
  const unmatched = gaps.filter(g => g.type === 'unmatched_section')
  const weak = gaps.filter(g => g.type === 'weak_match')
  const enumUnc = gaps.filter(g => g.type === 'enum_row_uncovered')
  const zeroHitCats = gaps.filter(g => g.type === 'zero_hit_category')
  const enumRowCount = sections.filter(s => s.type === 'enum_row').length
  const templateDomainCount = Object.values(coverage).reduce((acc, d) => acc + Object.keys(d).length, 0)
  const enumUncoveredRows = enumUnc.reduce((acc, g) => acc + Number(g.row_count ?? 0), 0)

  const reportLines = [
    `[F0] Pre-Extract Gap Scan — ${sections.length} SOR sections scanned`,
    `  Template domains: ${templateDomainCount}`,
    `  [W1] enum function rows: ${enumRowCount} scanned, ${enumUncoveredRows} uncovered in ${enumUnc.length} tables`,
  ]
  if (unmatched.length > 0) {
    reportLines.push(`  !! UNMATCHED (${unmatched.length}):`)
    for (const g of unmatched) {
      reportLines.push(`    - [${pyStr(g.file)}:L${pyStr(g.line_no)}] ${pyStr(g.section).slice(0, 80)}`)
      reportLines.push(`      -> ${pyStr(g.suggestion)}`)
    }
  }
  if (weak.length > 0) {
    reportLines.push(`  [WEAK] WEAK MATCH (${weak.length}):`)
    for (const g of weak) {
      reportLines.push(`    - [${pyStr(g.file)}:L${pyStr(g.line_no)}] ${pyStr(g.section).slice(0, 80)}`)
      reportLines.push(`      -> best: ${pyStr(g.best_match)} (score=${pyFloatStr(Number(g.best_match_score ?? 0))})`)
    }
  }
  if (zeroHitCats.length > 0) {
    reportLines.push(`  [ZERO-HIT] ${zeroHitCats.length} template categories with `
      + 'ZERO effective match across all SOR docs:')
    for (const g of zeroHitCats.slice(0, 15)) {
      reportLines.push(`    - ${pyStr(g.type_code)}:${pyStr(g.domain_code)} ${pyStr(g.name)}`)
    }
    if (zeroHitCats.length > 15) reportLines.push(`    ... and ${zeroHitCats.length - 15} more`)
    reportLines.push('      -> 人工二选一：确认本项目不含该域 / 补 keywords 或登记 golden-claims')
  }
  if (enumUnc.length > 0) {
    reportLines.push(`  [W1] ENUM-ROW UNCOVERED (${enumUnc.length} tables):`)
    for (const g of enumUnc.slice(0, 10)) {
      reportLines.push(`    - [${basename(pyStr(g.file))} §${pyStr(g.parent_section).slice(0, 40)}] ${pyStr(g.row_count)} rows uncovered`)
      for (const rRaw of asArray(g.rows).slice(0, 3)) {
        const r = asRecord(rRaw)
        reportLines.push(`        L${pyStr(r.line_no)}: ${pyStr(r.title).slice(0, 70)}`)
      }
    }
  }
  if (unmatched.length === 0 && weak.length === 0 && enumUnc.length === 0) {
    reportLines.push('  [OK] All SOR sections have reasonable template coverage')
  }
  const reportText = reportLines.join('\n')
  if (verbose) lines.push(asciiSafe(reportText))
  if (outReport) {
    const outAbs = resolve(cwd, outReport)
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, `${reportText}\n`, 'utf8')
  }

  const gapRegistryPath = resolve(
    cwd,
    extractedDir
      ? join(extractedDir, 'gap_registry.json')
      : join(dirname(parsedDir), 'extracted', 'prd', 'gap_registry.json'),
  )
  if (unmatched.length > 0 || weak.length > 0) {
    try {
      for (const g of unmatched) {
        addGap({
          registryPath: gapRegistryPath,
          source: 'F0',
          title: `SOR section unmatched: ${pyStr(g.section).slice(0, 60)}`,
          description: `SOR 章节 '${pyStr(g.section).slice(0, 80)}' 在锚点模板中无匹配类别 `
            + `(best score=${pyFixed(Number(g.best_match_score ?? 0), 3)})。`
            + `来源: ${basename(pyStr(g.file ?? ''))}:L${pyStr(g.line_no ?? 0)}`,
          severity: 'P2',
          suggestion: '建议人工编辑锚点模板，在对应 type 下补充类别 keywords 或新增锚点，'
            + '或确认该章节为 out-of-scope',
        })
      }
      for (const g of weak) {
        addGap({
          registryPath: gapRegistryPath,
          source: 'F0',
          title: `SOR section weak match: ${pyStr(g.section).slice(0, 60)}`,
          description: `SOR 章节 '${pyStr(g.section).slice(0, 80)}' 与 ${pyStr(g.best_match ?? '?')} `
            + `弱匹配 (score=${pyFixed(Number(g.best_match_score ?? 0), 3)})`,
          severity: 'P3',
          suggestion: '建议人工确认匹配是否正确，或追加 keywords 提高匹配度',
        })
      }
      lines.push(`  Gap->OI: ${unmatched.length + weak.length} F0 gaps written to ${gapRegistryPath}`)
    } catch (error) {
      lines.push(`  Gap->OI: F0 gap write skipped (${errorMessage(error)})`)
    }
  }
  if (enumUnc.length > 0) {
    try {
      for (const g of enumUnc) {
        const f = basename(pyStr(g.file))
        const rows = asArray(g.rows).map(asRecord)
        const rowsSample = rows.slice(0, 3)
          .map(r => `L${pyStr(r.line_no)} ${pyStr(r.title).slice(0, 30)}`).join('; ')
        const scores = rows.map(r => Number(r.best_match_score ?? 0))
        const minScore = scores.length > 0 ? Math.min(...scores) : 0
        addGap({
          registryPath: gapRegistryPath,
          source: 'F0',
          title: `ENUM-ROW-UNCOVERED: ${f} §${pyStr(g.parent_section).slice(0, 40)}`,
          description: `功能枚举表 ${pyStr(g.row_count)} 行未被锚点模板覆盖（表格行双盲区，`
            + `DIRECT_CMD 模式）。样例: ${rowsSample}。`
            + `匹配得分最低 ${minScore.toFixed(2)}`,
          severity: 'P3',
          suggestion: '为该表功能在锚点模板对应类别补充 keywords（人工编辑模板），'
            + '或确认 out-of-scope',
        })
      }
      lines.push(`  Gap->OI [W1]: ${enumUnc.length} enum-table gaps `
        + `(${enumUncoveredRows} rows) written to ${gapRegistryPath}`)
    } catch (error) {
      lines.push(`  Gap->OI [W1]: enum-row gap write skipped (${errorMessage(error)})`)
    }
  }

  return {
    parsed_dir: parsedDir,
    sections_found: sections.length,
    gaps_found: unmatched.length + weak.length + enumUnc.length,
    unmatched,
    weak_matches: weak,
    enum_uncovered: enumUnc,
    zero_hit_categories: zeroHitCats,
    report_lines: reportLines,
  }
}

/**
 * Run the F0 gap-scan CLI operation.
 * @param args - validated arguments.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and scan result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const lines: string[] = []
    const result = runGapScan(
      args.parsedDir,
      args.anchorTemplates,
      args.productType || 'tbox',
      args.out ? args.out : null,
      args.noEnumRow !== true,
      null,
      true,
      null,
      ctx.cwd,
      lines,
    )
    const gaps = Number(result.gaps_found ?? 0)
    if (gaps > 0) {
      lines.push(`\n[F0] ${gaps} gaps found — review before Extract`)
    } else {
      lines.push('\n[F0] No gaps — safe to proceed with Extract')
    }
    return { exitCode: 0, output: `${lines.join('\n')}\n`, data: result }
  } catch (error) {
    return { exitCode: 1, output: `${errorMessage(error)}\n` }
  }
}

/** Alias of {@link scanSorSections} using the original script name. */
export const scan_sor_sections = scanSorSections

/** Alias of {@link crossCheck} using the original script name. */
export const cross_check = crossCheck

/** Alias of {@link runGapScan} using the original script name. */
export const run_gap_scan = runGapScan

/** Exported glob helper for focused tests. */
export const fnmatch = fnmatchCase

/** Exported fuzzy match helper for focused tests. */
export const fuzzyMatch = fuzzyMatchAny

/** Alias of {@link isTableHeaderLine} using the original script name. */
export const _is_table_header_line = isTableHeaderLine

/** Alias of {@link extractSectionTitle} using the original script name. */
export const _extract_section_title = extractSectionTitle

/** Alias of {@link isEnumFunctionRow} using the original script name. */
export const _is_enum_function_row = isEnumFunctionRow
