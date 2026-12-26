/**
 * Step 2a PRD structural parser: detect the PRD-ID pattern, scan headings,
 * identify functional domains, extract table entries and reference documents.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/prd-parser
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  jsonPretty,
  normalizePath,
  pyListRepr,
  pySplitLines,
  readTextAt,
} from './swr-io.ts'

/** Candidate PRD-ID patterns ordered for coverage comparison. */
export const ID_CANDIDATES = [
  'REQ-[A-Z]-\\d+',
  'F-\\d{6}',
  'PRD-FD\\d+-\\d+',
  'PRD-[A-Z]+-\\d+',
  'REQ-\\d+',
  'FR-\\d+',
  'NFR-\\d+',
]

/**
 * Find the candidate pattern with the most unique matches in text.
 * @param text - PRD markdown.
 * @returns best pattern (or null) and unique match count.
 */
export function detectIdPattern(text: string): [string | null, number] {
  let best: string | null = null
  let bestCount = 0
  for (const pattern of ID_CANDIDATES) {
    const re = new RegExp(pattern, 'g')
    const matches = new Set<string>()
    for (const match of text.matchAll(re)) matches.add(match[0])
    if (matches.size > bestCount) {
      best = pattern
      bestCount = matches.size
    }
  }
  return [best, bestCount]
}

const CLASS_FROM_ID_RE = /([A-Za-z]+)-?\d+$/

/**
 * Extract the class letter immediately before a trailing numeric run.
 * @param prdId - PRD identifier.
 * @returns uppercase class letter, or null when undecidable.
 */
export function extractClassLetter(prdId: string): string | null {
  const match = CLASS_FROM_ID_RE.exec(prdId || '')
  return match ? (match[1] ?? '').toUpperCase() : null
}

/**
 * Extract the 2-digit performance sub-domain prefix for P-class ids.
 * @param prdId - PRD identifier.
 * @returns two-digit prefix, or null.
 */
export function extractPerfPrefix(prdId: string): string | null {
  const match = /(\d{2})\d*$/.exec(prdId || '')
  return match ? (match[1] ?? null) : null
}

const SLUG_DROP = /[^\p{L}\p{N}_\- ]+/gu

/**
 * Convert a markdown heading into a GitHub-style anchor.
 * @param title - heading text.
 * @returns slugified anchor.
 */
export function slugify(title: string): string {
  let s = title.trim().toLowerCase()
  s = s.replace(SLUG_DROP, '')
  s = s.replace(/\s+/g, '-')
  return s.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/

/** One scanned markdown heading. */
export interface HeadingRecord {
  /** Heading level (1-6). */
  level: number
  /** Heading text. */
  title: string
  /** 1-based line number. */
  line_no: number
  /** Slug anchor. */
  anchor: string
}

/**
 * Scan all markdown headings in document order.
 * @param text - markdown text.
 * @returns heading records.
 */
export function scanHeadings(text: string): HeadingRecord[] {
  const out: HeadingRecord[] = []
  for (const [index, line] of pySplitLines(text).entries()) {
    const match = HEADING_RE.exec(line)
    if (!match) continue
    const level = (match[1] ?? '').length
    const title = (match[2] ?? '').trim()
    out.push({ level, title, line_no: index + 1, anchor: slugify(title) })
  }
  return out
}

const DOMAIN_TITLE_RE = /^(\d+(?:\.\d+)+)\s+(.+?)\s*\(\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)\s*[~～\-]\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)\s*\)\s*$/
const PLAIN_DOMAIN_RE = /^(3\.2\.\S+)\s+(.+)$/

/** One functional domain identified from PRD headings. */
export interface FunctionalDomain {
  /** Domain id (`FD01`, ...). */
  id: string
  /** Domain name. */
  name: string
  /** Section number. */
  section: string
  /** Anchor slug. */
  anchor: string
  /** First PRD id in the declared range, or null for positional domains. */
  prd_id_start: string | null
  /** Last PRD id in the declared range, or null. */
  prd_id_end: string | null
  /** Heading line number. */
  line_no: number
  /** Entry count derived later. */
  entry_count: number
}

function fullMatch(pattern: string, value: string): boolean {
  return new RegExp(`^(?:${pattern})$`).test(value)
}

function expandAbbrevEndId(idA: string, idB: string, pattern: string): string | null {
  if (fullMatch(pattern, idB)) return idB
  if (!fullMatch(pattern, idA)) return null
  if (!/^\d+$/.test(idB)) return null
  const match = /\d+$/.exec(idA)
  if (!match || match.index === undefined) return null
  const tail = match[0]
  if (idB.length > tail.length) return null
  const newTail = tail.slice(0, tail.length - idB.length) + idB
  const expanded = idA.slice(0, match.index) + newTail
  return fullMatch(pattern, expanded) ? expanded : null
}

/**
 * Identify functional domains from scanned headings.
 * @param headings - scanned headings.
 * @param prdIdPattern - detected PRD-ID pattern.
 * @returns functional domain records.
 */
export function identifyDomains(
  headings: readonly HeadingRecord[],
  prdIdPattern: string,
): FunctionalDomain[] {
  const domains: FunctionalDomain[] = []
  let idx = 1
  for (const heading of headings) {
    const title = heading.title
    const match = DOMAIN_TITLE_RE.exec(title)
    if (match) {
      const section = match[1] ?? ''
      const name = match[2] ?? ''
      const idA = match[3] ?? ''
      const idB = match[4] ?? ''
      const idBFull = expandAbbrevEndId(idA, idB, prdIdPattern)
      if (idBFull === null) continue
      domains.push({
        id: `FD${String(idx).padStart(2, '0')}`,
        name: name.trim(),
        section,
        anchor: heading.anchor,
        prd_id_start: idA,
        prd_id_end: idBFull,
        line_no: heading.line_no,
        entry_count: 0,
      })
      idx += 1
      continue
    }
    const plain = PLAIN_DOMAIN_RE.exec(title)
    if (plain) {
      const section = plain[1] ?? ''
      let name = (plain[2] ?? '').trim().replace(/\s*\[[^\]]*\]\s*$/, '').trim()
      if (!name) continue
      name = name.trim()
      domains.push({
        id: `FD${String(idx).padStart(2, '0')}`,
        name,
        section,
        anchor: heading.anchor,
        prd_id_start: null,
        prd_id_end: null,
        line_no: heading.line_no,
        entry_count: 0,
      })
      idx += 1
    }
  }
  return domains
}

/** One document reference parsed from a PRD 来源 cell. */
export interface SourceDoc {
  /** Document name. */
  name: string
  /** Referenced sections. */
  sections: string[]
  /** Link path (empty for prose). */
  path: string
}

const MD_LINK_RE = /\[([^\]]+?)\]\((?:<([^>]+)>|([^()]*(?:\([^()]*\)[^()]*)*))\)/
const SEC_SUFFIX_RE = /\s*§[^,\]\|]+(?:\s*,\s*§[^,\]\|]+)*/

/**
 * Parse a PRD 来源 table cell into document references.
 * @param cell - cell text.
 * @returns parsed source documents.
 */
export function parseSourceCell(cell: string): SourceDoc[] {
  if (!cell) return []
  const placeholders: string[] = []
  const stash = (match: string): string => {
    placeholders.push(match)
    return `\x00URL${placeholders.length - 1}\x00`
  }
  let buf = cell.replace(/<([^>]+)>/g, match => stash(match))
  buf = buf.replace(/\[[^\]]+?\]\([^)]+?\)/g, match => stash(match))
  const rawRefs = buf.split(/\s+\+\s+/).map(part => part.trim()).filter(part => part !== '')
  const out: SourceDoc[] = []
  for (let ref of rawRefs) {
    for (;;) {
      const restored = ref.replace(/\x00URL(\d+)\x00/g, (_all, index: string) =>
        placeholders[Number.parseInt(index, 10)] ?? '')
      if (restored === ref) break
      ref = restored
    }
    const match = MD_LINK_RE.exec(ref)
    if (match) {
      const label = (match[1] ?? '').trim()
      const path = (match[2] ?? match[3] ?? '').trim()
      const secMatch = SEC_SUFFIX_RE.exec(label)
      let sections: string[]
      let name: string
      if (secMatch && secMatch.index !== undefined) {
        sections = secMatch[0].trim().split(/\s*,\s*/)
        name = label.slice(0, secMatch.index).trim()
      } else {
        sections = []
        name = label
      }
      out.push({ name, sections, path })
    } else {
      const secMatch = SEC_SUFFIX_RE.exec(ref)
      let sections: string[]
      let name: string
      if (secMatch && secMatch.index !== undefined) {
        sections = secMatch[0].trim().split(/\s*,\s*/)
        name = ref.slice(0, secMatch.index).trim()
      } else {
        sections = []
        name = ref
      }
      out.push({ name, sections, path: '' })
    }
  }
  return out
}

/** One PRD requirement entry extracted from tables. */
export interface PrdEntry {
  /** PRD requirement id. */
  prd_id: string
  /** Entry title. */
  title: string
  /** Full description cell. */
  description: string
  /** First 100 characters of description. */
  description_summary: string
  /** Owning functional domain id. */
  domain_id: string | null
  /** Owning functional domain name. */
  domain_name: string | null
  /** Owning domain section. */
  section: string | null
  /** Owning domain anchor. */
  anchor: string | null
  /** Priority cell. */
  priority: string
  /** Acceptance criterion cell. */
  ref_section: string
  /** Raw 来源 cell. */
  source_raw: string
  /** Parsed source documents. */
  source_docs: SourceDoc[]
}

/**
 * Extract PRD entries from markdown tables.
 * @param text - PRD markdown.
 * @param prdIdPattern - detected PRD-ID pattern.
 * @param domains - identified functional domains.
 * @returns extracted entries.
 */
export function extractEntriesFromTable(
  text: string,
  prdIdPattern: string,
  domains: readonly FunctionalDomain[],
): PrdEntry[] {
  const idRe = new RegExp(`^(?:${prdIdPattern})$`)
  const findDomain = (prdId: string): FunctionalDomain | null => {
    for (const d of domains) {
      if (d.prd_id_start === null) continue
      if (d.prd_id_start <= prdId && prdId <= (d.prd_id_end ?? '')) return d
    }
    return null
  }
  const positional = domains
    .filter(d => d.prd_id_start === null)
    .slice()
    .sort((a, b) => a.line_no - b.line_no)
  const findDomainByLine = (lineNo: number): FunctionalDomain | null => {
    let current: FunctionalDomain | null = null
    for (const d of positional) {
      if (d.line_no <= lineNo) current = d
      else break
    }
    return current
  }

  const entries: PrdEntry[] = []
  let colMap = new Map<string, number>()
  for (const [index, line] of pySplitLines(text).entries()) {
    if (!line.startsWith('|')) continue
    const cols = line.split(/(?<!\\)\|/).slice(1, -1).map(col => col.trim().replaceAll('\\|', '|'))
    if (cols.length === 0) continue
    if (cols[0] === 'REQ-ID') {
      colMap = new Map(cols.map((name, i) => [name, i]))
      continue
    }
    if (!idRe.test(cols[0] ?? '')) continue
    const prdId = cols[0] ?? ''
    const col = (name: string, fallback: number): number => colMap.get(name) ?? fallback
    const at = (index: number): string => (cols.length > index ? cols[index] ?? '' : '')
    const title = at(col('名称', 1))
    const desc = at(col('描述', 2))
    const prio = at(col('优先级', 3))
    const refIdx = colMap.has('验收准则')
      ? colMap.get('验收准则') ?? 6
      : colMap.get('验收准则/判据') ?? 6
    const refSection = at(refIdx)
    const sourceIdx = colMap.get('来源') ?? cols.length - 1
    const sourceRaw = at(sourceIdx)
    const sourceDocs = parseSourceCell(sourceRaw)
    const descSummary = Array.from(desc).slice(0, 100).join('')
    let domain = findDomain(prdId)
    if (domain === null && extractClassLetter(prdId) === 'F') {
      domain = findDomainByLine(index + 1)
    }
    entries.push({
      prd_id: prdId,
      title,
      description: desc,
      description_summary: descSummary,
      domain_id: domain ? domain.id : null,
      domain_name: domain ? domain.name : null,
      section: domain ? domain.section : null,
      anchor: domain ? domain.anchor : null,
      priority: prio,
      ref_section: refSection,
      source_raw: sourceRaw,
      source_docs: sourceDocs,
    })
  }
  return entries
}

const REF_TABLE_TITLE_RE = /^##+\s+1\.2[^\n]*引用文件/

/** One reference document listed in PRD §1.2. */
export interface RefDoc {
  /** Sequence number. */
  seq: string
  /** Document id. */
  doc_id: string
  /** Document name. */
  doc_name: string
  /** Link path. */
  path: string
}

/**
 * Extract reference documents from the PRD §1.2 table.
 * @param text - PRD markdown.
 * @returns reference document records.
 */
export function extractRefDocs(text: string): RefDoc[] {
  const lines = pySplitLines(text)
  let start: number | null = null
  for (const [index, line] of lines.entries()) {
    if (REF_TABLE_TITLE_RE.test(line)) {
      start = index
      break
    }
  }
  if (start === null) return []
  const docs: RefDoc[] = []
  for (const line of lines.slice(start, start + 200)) {
    if (!line.startsWith('|')) continue
    const cols = line.split('|').slice(1, -1).map(col => col.trim())
    if (cols.length < 3) continue
    const first = cols[0] ?? ''
    if (first === '序号' || first === '---' || first === ':---' || first.startsWith('-')) continue
    if (!/^\d+$/.test(first)) continue
    const docId = cols[1] ?? ''
    const nameCell = cols[2] ?? ''
    const match = /\[([^\]]+?)\]\(([^)]+?)\)/.exec(nameCell)
    const docName = match ? match[1] ?? '' : nameCell
    const path = match ? match[2] ?? '' : ''
    docs.push({ seq: first, doc_id: docId, doc_name: docName, path })
  }
  return docs
}

const VERSION_STRIP_RE = /_?[VA]\d+(?:\.\d+)*/

/**
 * Split a document name into (base, version), stripping a trailing `.md`.
 * @param name - document name.
 * @returns base name and version marker.
 */
export function splitDocName(name: string): [string, string] {
  let trimmed = name.trim()
  if (trimmed.endsWith('.md')) trimmed = trimmed.slice(0, -3)
  const match = VERSION_STRIP_RE.exec(trimmed)
  if (match && match.index !== undefined) {
    const base = trimmed.slice(0, match.index).replace(/[_\- ]+$/, '')
    const version = match[0].replace(/^[_\-]+/, '')
    return [base, version]
  }
  return [trimmed, '']
}

/** Full parsed PRD payload written to prd_index.json. */
export interface ParsedPrd {
  /** PRD file path as passed. */
  prd_file: string
  /** PRD modification time in whole seconds. */
  prd_mtime: number
  /** Detected PRD-ID pattern. */
  prd_id_pattern: string
  /** Number of unique ids matched by the pattern. */
  prd_id_match_count: number
  /** Total extracted entries. */
  total_entries: number
  /** Identified functional domains. */
  functional_domains: FunctionalDomain[]
  /** Extracted requirement entries. */
  entries: PrdEntry[]
  /** Reference documents from §1.2. */
  ref_docs: RefDoc[]
}

/**
 * Parse a PRD file into its structured representation.
 * @param prdPath - PRD path (relative to cwd or absolute).
 * @param cwd - workspace root.
 * @returns parsed PRD payload.
 */
export function parsePrd(prdPath: string, cwd: string): ParsedPrd {
  const display = normalizePath(prdPath)
  const text = readTextAt(cwd, prdPath)
  const [prdIdPattern, matchCount] = detectIdPattern(text)
  if (prdIdPattern === null) {
    throw new Error(
      `未在 ${display} 中识别出任何 PRD 编号模式 (尝试: ${pyListRepr(ID_CANDIDATES)})`,
    )
  }
  const headings = scanHeadings(text)
  const domains = identifyDomains(headings, prdIdPattern)
  const entries = extractEntriesFromTable(text, prdIdPattern, domains)
  const refDocs = extractRefDocs(text)
  const domainCount = new Map<string, number>()
  for (const entry of entries) {
    if (entry.domain_id) {
      domainCount.set(entry.domain_id, (domainCount.get(entry.domain_id) ?? 0) + 1)
    }
  }
  for (const domain of domains) {
    domain.entry_count = domainCount.get(domain.id) ?? 0
  }
  const mtime = statSync(resolve(cwd, prdPath)).mtimeMs
  return {
    prd_file: display,
    prd_mtime: Math.trunc(mtime / 1000),
    prd_id_pattern: prdIdPattern,
    prd_id_match_count: matchCount,
    total_entries: entries.length,
    functional_domains: domains,
    entries,
    ref_docs: refDocs,
  }
}

/**
 * Write a parsed PRD payload as pretty JSON.
 * @param parsed - parsed PRD payload.
 * @param outPath - output path.
 * @param cwd - workspace root.
 */
export function save(parsed: ParsedPrd, outPath: string, cwd: string): void {
  const target = resolve(cwd, outPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, jsonPretty(parsed), 'utf8')
}
