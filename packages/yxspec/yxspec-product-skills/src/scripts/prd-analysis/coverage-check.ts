/**
 * Parsed-document × anchor-keyword coverage gap reporting.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/coverage-check
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  nowTimestamp,
  pyPercent,
  pyRound,
  pyStr,
  readUtf8,
  toInt,
  type JsonRecord,
} from './py-compat.ts'
import { loadConfig } from './config.ts'

/** Hex command-code pattern. */
export const HEX_CMD_RE = /\b0x[0-9A-Fa-f]{2}\b/g

/** Context patterns excluded from hex command extraction. */
export const EXCLUDE_CONTEXTS: readonly string[] = [
  '寄存器.*0x[0-9A-Fa-f]{2}',
  '地址.*0x[0-9A-Fa-f]{2,}',
  '内存.*0x[0-9A-Fa-f]{2,}',
]

/**
 * Extract uppercase hex command codes from a parsed document.
 * @param filePath - parsed markdown path.
 * @returns set of uppercase hex codes.
 */
export function extractHexCommands(filePath: string): Set<string> {
  let text = readUtf8(filePath)
  for (const pattern of EXCLUDE_CONTEXTS) {
    text = text.replace(new RegExp(pattern, 'gi'), '')
  }
  const commands = new Set<string>()
  for (const line of text.split('\n')) {
    const stripped = line.trim()
    if (stripped.includes('|') || stripped.startsWith('#') || stripped.includes('§')
      || stripped.includes('命令') || stripped.includes('0x')) {
      for (const m of stripped.matchAll(HEX_CMD_RE)) commands.add((m[0] ?? '').toUpperCase())
    }
  }
  return commands
}

/** Keyword reverse-index entry. */
export interface AnchorKeywordInfo {
  anchor_id: string
  domain: string
  type: string
  name: string
}

/**
 * Load anchor keywords and names keyed by lowercase keyword.
 * @param anchorIndexPath - anchor_index.json path.
 * @returns keyword → anchor info map.
 */
export function loadAnchorKeywords(anchorIndexPath: string): Record<string, AnchorKeywordInfo> {
  const idx = asRecord(JSON.parse(readUtf8(anchorIndexPath)))
  const keywordsMap: Record<string, AnchorKeywordInfo> = {}
  for (const [aid, entRaw] of Object.entries(asRecord(idx.entries))) {
    if (!isRecord(entRaw)) continue
    const typeCode = pyStr(entRaw.type_code || '')
    const domainCode = pyStr(entRaw.domain || '')
    const name = pyStr(entRaw.name || '')
    const kws = asArray(entRaw.keywords).slice()
    if (name && name.length >= 2) kws.push(name)
    for (const kwRaw of kws) {
      let kwLower = pyStr(kwRaw).trim().toLowerCase()
      if (kwLower && kwLower.length >= 2) {
        if (kwLower.startsWith('0x')) kwLower = kwLower.toUpperCase()
        keywordsMap[kwLower] = {
          anchor_id: aid,
          domain: domainCode,
          type: typeCode,
          name,
        }
      }
    }
  }
  return keywordsMap
}

/**
 * Load F-type domain metadata from anchor_index.json.
 * @param anchorIndexPath - anchor_index.json path.
 * @returns domain code → summary metadata.
 */
export function loadAnchorDomains(anchorIndexPath: string): Record<string, JsonRecord> {
  const idx = asRecord(JSON.parse(readUtf8(anchorIndexPath)))
  const domains: Record<string, JsonRecord> = {}
  for (const domRaw of asArray(idx.domains)) {
    const dom = asRecord(domRaw)
    if (dom.type_code !== 'F') continue
    const dc = pyStr(dom.domain_code || '')
    if (!dc) continue
    domains[dc] = {
      fc: dc.length >= 2 ? dc : dc.padStart(2, '0'),
      description: pyStr(dom.description || '').slice(0, 80),
      anchor_count: toInt(dom.anchor_count || 0, 0),
    }
  }
  return domains
}

/**
 * Detect hex codes appearing in multiple domains.
 * @param keywordsMap - keyword → anchor info map.
 * @returns collision records.
 */
export function detectHexCollisions(keywordsMap: Record<string, AnchorKeywordInfo>): JsonRecord[] {
  const hexDomains = new Map<string, AnchorKeywordInfo[]>()
  for (const [kw, info] of Object.entries(keywordsMap)) {
    if (kw.startsWith('0X')) {
      const list = hexDomains.get(kw) ?? []
      list.push(info)
      hexDomains.set(kw, list)
    }
  }
  const collisions: JsonRecord[] = []
  for (const [hexCode, entries] of hexDomains) {
    const domains = [...new Set(entries.map(e => e.domain))].sort()
    if (domains.length >= 2) {
      collisions.push({
        hex_code: hexCode,
        domains,
        entries: entries.map(e => ({ anchor_id: e.anchor_id, name: e.name })),
      })
    }
  }
  return collisions
}

function listMarkdown(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
    }
  }
  walk(dir)
  return out.sort()
}

/**
 * Run the anchor-keyword coverage check against parsed documents.
 * @param config - pipeline configuration.
 * @param strict - return blocking verdict on CRITICAL findings.
 * @param cwd - workspace root used to resolve relative paths.
 * @returns coverage report.
 */
export function runCoverageCheck(config: JsonRecord, strict = false, cwd = '.'): JsonRecord {
  const parsedDir = pyStr(config.parsed_dir ?? '')
  const extractedDir = Object.hasOwn(config, 'extracted_dir')
    ? pyStr(config.extracted_dir)
    : 'project/inputs/extracted/prd'
  const anchorIndexPath = join(extractedDir, 'anchor_index.json')

  const keywordsMap = loadAnchorKeywordsFromCwd(cwd, anchorIndexPath)
  const allKeywordsSet = new Set(Object.keys(keywordsMap))
  const fpDomains = loadAnchorDomainsFromCwd(cwd, anchorIndexPath)
  const domainFilter = asRecord(config.domain_filter)
  const included = asArray(domainFilter.include).map(pyStr)
  const excluded = asArray(domainFilter.exclude).map(pyStr)

  const parsedAbs = resolve(cwd, parsedDir)
  const mdFiles = existsSync(parsedAbs) && statSync(parsedAbs).isDirectory()
    ? listMarkdown(parsedAbs)
    : []
  const fileCommands: Record<string, Set<string>> = {}
  const fileNames: Record<string, string> = {}
  for (const mdFile of mdFiles) {
    const fname = basename(mdFile)
    fileNames[fname] = mdFile
    const commands = extractHexCommands(mdFile)
    if (commands.size > 0) fileCommands[fname] = commands
  }

  let mergedText = ''
  const mergedPath = resolve(cwd, join(extractedDir, 'prd-merged.md'))
  if (existsSync(mergedPath)) {
    try {
      mergedText = readUtf8(mergedPath, true).toLowerCase()
    } catch (_error) {
      mergedText = ''
    }
  }

  const critical: JsonRecord[] = []
  const warnings: JsonRecord[] = []

  for (const [fname, commands] of Object.entries(fileCommands).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const matched = new Set<string>()
    const unmatched = new Set<string>()
    const matchedDomains = new Map<string, string[]>()
    for (const cmd of commands) {
      if (allKeywordsSet.has(cmd) || allKeywordsSet.has(cmd.toLowerCase())) {
        matched.add(cmd)
        const info: Partial<AnchorKeywordInfo> = keywordsMap[cmd] ?? keywordsMap[cmd.toLowerCase()] ?? {}
        const domain = info.domain ?? '?'
        const list = matchedDomains.get(domain) ?? []
        list.push(cmd)
        matchedDomains.set(domain, list)
      } else if (mergedText && mergedText.includes(cmd.toLowerCase())) {
        matched.add(cmd)
        const list = matchedDomains.get('(merged desc)') ?? []
        list.push(cmd)
        matchedDomains.set('(merged desc)', list)
      } else {
        unmatched.add(cmd)
      }
    }
    const total = commands.size
    const coverage = total > 0 ? matched.size / total : 1.0
    const matchedList = [...matched].sort()
    const unmatchedList = [...unmatched].sort()
    if (coverage === 0.0 && unmatchedList.length >= 3) {
      critical.push({
        id: 'C1',
        file: fname,
        total_commands: total,
        matched_commands: matchedList,
        unmatched_commands: unmatchedList,
        coverage: 0.0,
        suggestion: `锚点索引中 ${unmatchedList.length} 个命令码无一匹配。`
          + '很可能缺少对应的功能域。建议：'
          + '1) 在锚点模板新增对应类别和锚点 '
          + '2) 或确认该文件是否属于 domain_filter 要排除的域。',
      })
    } else if (coverage < 0.6) {
      const md: Record<string, string[]> = {}
      for (const [k, v] of matchedDomains) md[k] = [...v].sort()
      warnings.push({
        id: 'W1',
        file: fname,
        total_commands: total,
        matched_commands: matchedList,
        unmatched_commands: unmatchedList,
        coverage: pyRound(coverage, 2),
        matched_domains: md,
        suggestion: `覆盖率仅 ${pyPercent(coverage)}。${unmatchedList.length} 个命令码未匹配。`
          + '建议检查相关域的 keywords 是否需要增强。',
      })
    }
  }

  const collisions = detectHexCollisions(keywordsMap)
  if (collisions.length > 0) {
    warnings.push({
      id: 'W3',
      count: collisions.length,
      collisions,
      suggestion: `发现 ${collisions.length} 个 hex 码在多个域中语义不同。`
        + '确认各域中的 hex 码含义是否一致。若为跨协议歧义，'
        + '建议 keywords 加域前缀区分。',
    })
  }

  const allDomainCodes = new Set(Object.keys(fpDomains))
  for (const d of included) {
    if (!allDomainCodes.has(d)) {
      critical.push({
        id: 'C2',
        domain: d,
        suggestion: `domain_filter.include 中的 '${d}' 不在锚点索引中。`
          + '请检查域名拼写或先创建该域。',
      })
    }
  }

  const domainList = included.length > 0 ? [...included].sort() : [...allDomainCodes].sort()
  const coverageMatrix: Record<string, Record<string, number>> = {}
  for (const [fname, commands] of Object.entries(fileCommands).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const row: Record<string, number> = {}
    for (const d of domainList) {
      const dKws = new Set(Object.entries(keywordsMap).filter(([, v]) => v.domain === d).map(([k]) => k))
      let hits = 0
      for (const cmd of commands) if (dKws.has(cmd)) hits += 1
      const denominator = commands.size > 0 ? commands.size : 1
      row[d] = denominator > 0 ? pyRound(hits / denominator, 2) : 0.0
    }
    coverageMatrix[fname] = row
  }

  const keywordSuggestions: JsonRecord[] = []
  for (const [fname, commands] of Object.entries(fileCommands).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const unmatched = [...commands].filter(c => !allKeywordsSet.has(c)).sort()
    if (unmatched.length > 0) {
      keywordSuggestions.push({
        file: fname,
        unmatched_commands: unmatched,
        note: '以下 hex 码在锚点索引中无匹配，建议人工确认是否需要新增锚点或增强 keywords',
      })
    }
  }

  const excludedWithHits: JsonRecord[] = []
  for (const d of excluded) {
    const dKws = new Set(Object.entries(keywordsMap).filter(([, v]) => v.domain === d).map(([k]) => k))
    for (const [fname, commands] of Object.entries(fileCommands)) {
      const hits = [...commands].filter(c => dKws.has(c)).sort()
      if (hits.length > 0) {
        excludedWithHits.push({ domain: d, file: fname, matched_commands: hits })
      }
    }
  }

  const domainFilterSnapshot: JsonRecord = {
    included: included.length > 0 ? [...included].sort() : [...allDomainCodes].sort(),
    excluded: [...excluded].sort(),
    excluded_with_hits: excludedWithHits,
    note: 'excluded_with_hits 的域被排除但在文档中有引用，请确认排除是否合理',
  }

  const hasCritical = critical.length > 0
  const hasWarnings = warnings.length > 0
  let verdictLevel: string
  let summary: string
  if (hasCritical) {
    verdictLevel = 'critical'
    summary = `${critical.length} CRITICAL + ${warnings.length} WARNING。建议先修复 CRITICAL 再 extract。`
  } else if (hasWarnings) {
    verdictLevel = 'warn'
    summary = `${warnings.length} WARNING。建议人工确认后继续。`
  } else {
    verdictLevel = 'ok'
    summary = '覆盖检查通过。所有 hex 命令码在锚点索引中均有匹配。'
  }

  let totalUnmatched = 0
  for (const commands of Object.values(fileCommands)) {
    for (const c of commands) if (!allKeywordsSet.has(c)) totalUnmatched += 1
  }
  const estimatedUnanchored = Math.max(0, Math.floor(totalUnmatched / 2))

  return {
    generated_at: nowTimestamp(),
    parsed_files: mdFiles.length,
    files_with_commands: Object.keys(fileCommands).length,
    fingerprint_domains: allDomainCodes.size,
    included_domains: included.length > 0 ? [...included].sort() : [...allDomainCodes].sort(),
    excluded_domains: [...excluded].sort(),
    critical,
    warnings,
    info: {
      coverage_matrix: coverageMatrix,
      keyword_suggestions: keywordSuggestions,
      domain_filter_snapshot: domainFilterSnapshot,
    },
    verdict: {
      level: verdictLevel,
      blocking: strict && hasCritical,
      summary,
      estimated_extract_unanchored: estimatedUnanchored,
    },
    passed: !(strict && hasCritical),
  }
}

function loadAnchorKeywordsFromCwd(cwd: string, path: string): Record<string, AnchorKeywordInfo> {
  return loadAnchorKeywords(resolve(cwd, path))
}

function loadAnchorDomainsFromCwd(cwd: string, path: string): Record<string, JsonRecord> {
  return loadAnchorDomains(resolve(cwd, path))
}

/**
 * CLI handler for the `coverage-check` subcommand.
 * @param args - config path, strict flag, and optional report path.
 * @param cwd - workspace root.
 * @param outputLines - optional collector for printed lines.
 * @returns process exit code.
 */
export function cmdCoverageCheck(
  args: { config: string | null; strict?: boolean; out?: string | null },
  cwd = '.',
  outputLines: string[] | null = null,
): number {
  const config = loadConfig(args.config, cwd)
  const strict = args.strict === true
  const out = args.out || join(pyStr(config.extracted_dir ?? ''), 'coverage-check-report.json')
  const lines = outputLines ?? []
  lines.push('='.repeat(60))
  lines.push('PRD Analysis -- Coverage Check')
  lines.push('='.repeat(60))
  lines.push(`  parsed_dir:       ${pyStr(config.parsed_dir ?? '')}`)
  lines.push(`  anchor_index:     ${join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')}`)
  lines.push(`  mode:             ${strict ? 'strict (blocking)' : 'warn (non-blocking)'}`)
  lines.push('')
  const report = runCoverageCheck(config, strict, cwd)
  lines.push(`Files scanned: ${pyStr(report.files_with_commands)}`)
  lines.push(`Domains:       ${pyStr(report.fingerprint_domains)} total, `
    + `${asArray(report.included_domains).length} included, `
    + `${asArray(report.excluded_domains).length} excluded`)
  lines.push('')
  const critical = asArray(report.critical).map(asRecord)
  if (critical.length > 0) {
    lines.push(`--- CRITICAL (${critical.length}) ---`)
    for (const c of critical) {
      lines.push(`  [${pyStr(c.id)}] ${pyStr(c.file ?? c.domain ?? '')}`)
      lines.push(`    → ${pyStr(c.suggestion ?? '').slice(0, 120)}`)
    }
    lines.push('')
  }
  const warnings = asArray(report.warnings).map(asRecord)
  if (warnings.length > 0) {
    lines.push(`--- WARNINGS (${warnings.length}) ---`)
    for (const w of warnings) {
      const wFile = pyTruthyValue(w.file) ? pyStr(w.file) : `${pyStr(w.count ?? '?')} collisions`
      lines.push(`  [${pyStr(w.id)}] ${wFile}`)
      if (Object.hasOwn(w, 'coverage')) {
        lines.push(`    coverage: ${pyPercent(Number(w.coverage ?? 0))}, `
          + `matched: ${asArray(w.matched_commands).length}/${pyStr(w.total_commands ?? 0)}`)
      }
      if (Object.hasOwn(w, 'suggestion')) {
        lines.push(`    → ${pyStr(w.suggestion ?? '').slice(0, 120)}`)
      }
    }
    lines.push('')
  }
  const verdict = asRecord(report.verdict)
  lines.push(`Verdict: ${pyStr(verdict.level ?? '').toUpperCase()}`)
  lines.push(`  ${pyStr(verdict.summary ?? '')}`)
  lines.push(`  Estimated UNANCHORED: ~${pyStr(verdict.estimated_extract_unanchored ?? 0)}`)
  lines.push(`\nReport: ${out}`)
  const outAbs = resolve(cwd, out)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, jsonDumps(report, 2), 'utf8')
  return strict && critical.length > 0 ? 1 : 0
}

function pyTruthyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  return true
}

/** Alias of {@link extractHexCommands} using the original script name. */
export const extract_hex_commands = extractHexCommands

/** Alias of {@link loadAnchorKeywords} using the original script name. */
export const load_anchor_keywords = loadAnchorKeywords

/** Alias of {@link loadAnchorDomains} using the original script name. */
export const load_anchor_domains = loadAnchorDomains

/** Alias of {@link detectHexCollisions} using the original script name. */
export const detect_hex_collisions = detectHexCollisions

/** Alias of {@link runCoverageCheck} using the original script name. */
export const run_coverage_check = runCoverageCheck

/** Alias of {@link cmdCoverageCheck} using the original script name. */
export const cmd_coverage_check = cmdCoverageCheck
