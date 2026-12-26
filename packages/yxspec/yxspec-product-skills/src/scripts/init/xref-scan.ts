/**
 * Cross-document reference scanning, component grouping, and summary extraction
 * for the yxspec-init pipeline.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/xref-scan
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { isRecord, pySplitLines, readYamlRecord, type JsonRecord } from '../../core/yxspec-common.ts'

/** Knowledge index path relative to the repository root. */
export const KNOWLEDGE_INDEX = 'project/knowledge/index.md'

/** Normalization rules used to compare candidate references with document names. */
export interface NormalizeRules {
  strip_extensions: string[]
  strip_version_pattern: string
}

/** One resolved cross-document reference. */
export interface XrefRef {
  from: string
  to: string
  hint: string
  line: number
}

/** One knowledge index entry. */
export interface KnowledgeEntry {
  summary: string
  topics: string
}

/** Knowledge entries keyed by source path. */
export type KnowledgeIndex = Record<string, KnowledgeEntry>

/** Framework default reference patterns loaded from `xref-patterns.yaml`. */
const DEFAULT_PATTERNS: readonly string[] = [
  '见\\s*[《「『]?([^》」』\\s。；;]{2,40})[》」』]?',
  '参[见照考]\\s*[《「『]?([^》」』\\s。；;]{2,40})[》」』]?',
  '(?:按|依[据照]?|符合|满足)\\s*([A-Za-z]{1,5}[/\\s]?\\s*[A-Za-z]?\\s*\\d+[\\w.\\-]*)',
  '详?见\\s*第?\\s*(\\d+(?:\\.\\d+){0,3})\\s*[章节条款]',
  '引[用自]\\s*[《「『]?([^》」』\\s。；;]{2,40})[》」』]?',
  '(?:see|refer(?:ence)?\\s+to|per|according\\s+to|as\\s+defined\\s+in)\\s+([A-Za-z][\\w\\-. ]{2,40})',
]

/** Default extensions stripped during document-name normalization. */
const DEFAULT_STRIP_EXTENSIONS: readonly string[] = [
  '.md', '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.txt', '.pptx',
]

/** Default version suffix pattern stripped during normalization. */
const DEFAULT_STRIP_VERSION_PATTERN = '[\\s_\\-]*[VA]?\\d+(?:\\.\\d+){1,3}(?:\\.\\d+)?(?:\\s*\\d{8})?(?:\\s*解密)?$'

/** Embedded framework default rules from `xref-patterns.yaml`. */
const DEFAULT_XREF_CONFIG: JsonRecord = {
  patterns: [...DEFAULT_PATTERNS],
  normalize: {
    strip_extensions: [...DEFAULT_STRIP_EXTENSIONS],
    strip_version_pattern: DEFAULT_STRIP_VERSION_PATTERN,
  },
}

/** Characters ignored when normalizing document names. */
const NAME_JUNK_RE = new RegExp('[\\s_\\-/\\\\（）()《》「」『』\\[\\]【】.]+', 'g')

/** Resolve a config-relative path against an optional workspace root. */
function configPath(projectConfigDir: string, filename: string, cwd?: string): string {
  return cwd === undefined ? join(projectConfigDir, filename) : resolve(cwd, projectConfigDir, filename)
}

/** Compile a Python-style regex source, translating leading inline flags. */
function compilePattern(source: string): RegExp | null {
  let pattern = source
  let flags = 'g'
  const inline = /^\(\?([aiLmsux]+)\)/.exec(pattern)
  if (inline !== null) {
    for (const letter of inline[1] ?? '') {
      if (letter === 'i') flags += 'i'
      else if (letter === 'm') flags += 'm'
      else if (letter === 's') flags += 's'
    }
    pattern = pattern.slice(inline[0].length)
  }
  try {
    return new RegExp(pattern, flags)
  } catch (_error) {
    // Invalid project patterns are skipped, matching re.compile error handling.
    return null
  }
}

/**
 * Load reference regex patterns, letting a project config override the
 * framework defaults.
 * @param projectConfigDir - optional directory containing `xref-patterns.yaml`.
 * @param cwd - optional workspace root for resolving relative config paths.
 * @returns compiled global regex patterns.
 */
export function loadXrefPatterns(projectConfigDir?: string, cwd?: string): RegExp[] {
  let data: JsonRecord = DEFAULT_XREF_CONFIG
  if (projectConfigDir !== undefined && projectConfigDir.length > 0) {
    const projectData = readYamlRecord(configPath(projectConfigDir, 'xref-patterns.yaml', cwd)) ?? {}
    const projectPatterns = projectData.patterns
    if (Array.isArray(projectPatterns) && projectPatterns.length > 0) data = projectData
  }
  const patterns = data.patterns
  if (!Array.isArray(patterns)) return []
  const out: RegExp[] = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') throw new Error('xref pattern must be a string')
    const compiled = compilePattern(pattern)
    if (compiled !== null) out.push(compiled)
  }
  return out
}

/**
 * Load document-name normalization rules.
 * @param projectConfigDir - optional directory containing `xref-patterns.yaml`.
 * @param cwd - optional workspace root for resolving relative config paths.
 * @returns extension and version-suffix stripping rules.
 */
export function loadNormalizeRules(projectConfigDir?: string, cwd?: string): NormalizeRules {
  let data: JsonRecord = DEFAULT_XREF_CONFIG
  if (projectConfigDir !== undefined && projectConfigDir.length > 0) {
    const projectData = readYamlRecord(configPath(projectConfigDir, 'xref-patterns.yaml', cwd))
    if (projectData !== null && Object.keys(projectData).length > 0) data = projectData
  }
  const norm = isRecord(data.normalize) ? data.normalize : {}
  const rawExtensions = norm.strip_extensions
  const stripExtensions = Array.isArray(rawExtensions)
    ? rawExtensions.filter((item): item is string => typeof item === 'string')
    : ['.md', '.pdf', '.docx', '.txt']
  const rawVersion = norm.strip_version_pattern
  return {
    strip_extensions: stripExtensions,
    strip_version_pattern: typeof rawVersion === 'string' ? rawVersion : '',
  }
}

/** Normalize a document name by stripping extensions, version suffixes, punctuation, and case. */
function normName(name: string, rules: NormalizeRules): string {
  let value = name.trim()
  for (const decoration of rules.strip_extensions) {
    if (value.toLowerCase().endsWith(decoration.toLowerCase())) {
      value = decoration.length === 0 ? '' : value.slice(0, -decoration.length)
    }
  }
  if (rules.strip_version_pattern.length > 0) {
    try {
      value = value.replace(new RegExp(rules.strip_version_pattern, 'gi'), '')
    } catch (_error) {
      // Invalid normalization patterns are ignored.
    }
  }
  value = value.replace(NAME_JUNK_RE, '')
  return value.normalize('NFKC').toLowerCase()
}

/** Count Unicode code points in a string. */
function pyLength(value: string): number {
  return Array.from(value).length
}

/** Longest common subsequence ratio between two code-point sequences. */
function lcsRatio(left: string, right: string): number {
  const a = Array.from(left)
  const b = Array.from(right)
  if (a.length === 0 || b.length === 0) return 0
  const m = a.length
  const n = b.length
  let prev = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= m; i += 1) {
    const cur = new Array<number>(n + 1).fill(0)
    for (let j = 1; j <= n; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = (prev[j - 1] ?? 0) + 1
      } else {
        cur[j] = Math.max(prev[j] ?? 0, cur[j - 1] ?? 0)
      }
    }
    prev = cur
  }
  return (prev[n] ?? 0) / Math.max(m, n)
}

/**
 * Fuzzy-match a candidate reference name against the document path list.
 * @param candidate - extracted reference candidate.
 * @param docPaths - document paths relative to the parsed root.
 * @param normRules - normalization rules.
 * @param threshold - minimum similarity score.
 * @returns the best matching document path, or null.
 */
export function matchDoc(
  candidate: string,
  docPaths: readonly string[],
  normRules: NormalizeRules,
  threshold = 0.6,
): string | null {
  const cand = normName(candidate, normRules)
  if (pyLength(cand) < 2) return null
  let best: string | null = null
  let bestScore = 0.0
  for (const path of docPaths) {
    const base = normName(basename(path), normRules)
    if (base.length === 0) continue
    let score: number
    if (cand.includes(base) || base.includes(cand)) {
      const candLength = pyLength(cand)
      const baseLength = pyLength(base)
      score = Math.min(candLength, baseLength) / Math.max(candLength, baseLength)
    } else {
      score = lcsRatio(cand, base)
    }
    if (score > bestScore) {
      bestScore = score
      best = path
    }
  }
  return best !== null && bestScore >= threshold ? best : null
}

/** Run one regex over a line with Python `finditer` semantics. */
function matchAllPatterns(pattern: RegExp, line: string): RegExpExecArray[] {
  const cleanFlags = pattern.flags.replaceAll('y', '')
  const flags = cleanFlags.includes('g') ? cleanFlags : `${cleanFlags}g`
  let regex: RegExp
  try {
    regex = new RegExp(pattern.source, flags)
  } catch (_error) {
    return []
  }
  const matches: RegExpExecArray[] = []
  let match = regex.exec(line)
  while (match !== null) {
    matches.push(match)
    if (match[0].length === 0) regex.lastIndex += 1
    match = regex.exec(line)
  }
  return matches
}

/** Slice a string by Unicode code points. */
function sliceCodePoints(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join('')
}

/**
 * Scan markdown documents for cross-document references and resolve them to
 * actual document paths.
 * @param parsedRoot - parsed document root directory.
 * @param docPaths - document paths relative to `parsedRoot`.
 * @param patterns - reference regex patterns.
 * @param normRules - normalization rules.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns resolved references without self-references.
 */
export function scanXrefs(
  parsedRoot: string,
  docPaths: readonly string[],
  patterns: readonly RegExp[],
  normRules: NormalizeRules,
  cwd?: string,
): XrefRef[] {
  const root = cwd === undefined ? parsedRoot : resolve(cwd, parsedRoot)
  const refs: XrefRef[] = []
  for (const rel of docPaths) {
    const file = join(root, rel)
    if (!existsSync(file) || extname(file).toLowerCase() !== '.md') continue
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (_error) {
      // Unreadable documents contribute no references.
      continue
    }
    const lines = pySplitLines(text)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      for (const pattern of patterns) {
        for (const match of matchAllPatterns(pattern, line)) {
          const candidate = (match[1] ?? '').trim()
          const target = matchDoc(candidate, docPaths, normRules)
          if (target !== null && target !== rel) {
            refs.push({
              from: rel,
              to: target,
              hint: sliceCodePoints(candidate, 60),
              line: index + 1,
            })
          }
        }
      }
    }
  }
  return refs
}

/** Find one element's root in a union-find map with path compression. */
function unionFind(parent: Map<string, string>, item: string): string {
  let current = item
  while (parent.get(current) !== current) {
    const direct = parent.get(current) ?? current
    const grand = parent.get(direct) ?? direct
    parent.set(current, grand)
    current = grand
  }
  return current
}

/**
 * Group documents into connected components based on resolved references.
 * @param docPaths - document paths.
 * @param refs - resolved references.
 * @returns mapping from each document path to its component root path.
 */
export function buildComponents(
  docPaths: readonly string[],
  refs: readonly { from: string; to: string }[],
): Record<string, string> {
  const parent = new Map<string, string>()
  for (const path of docPaths) parent.set(path, path)
  for (const ref of refs) {
    if (!parent.has(ref.from) || !parent.has(ref.to)) continue
    const fromRoot = unionFind(parent, ref.from)
    const toRoot = unionFind(parent, ref.to)
    if (fromRoot !== toRoot) parent.set(fromRoot, toRoot)
  }
  const out: Record<string, string> = {}
  for (const path of docPaths) out[path] = unionFind(parent, path)
  return out
}

/**
 * Load knowledge index summaries keyed by normalized source path.
 * @param repoRoot - repository root directory.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns knowledge entries keyed by source path.
 */
export function loadKnowledgeIndex(repoRoot: string, cwd?: string): KnowledgeIndex {
  const root = cwd === undefined ? repoRoot : resolve(cwd, repoRoot)
  const path = join(root, KNOWLEDGE_INDEX)
  if (!existsSync(path)) return {}
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    // Unreadable knowledge indexes degrade to empty.
    return {}
  }
  const out: KnowledgeIndex = {}
  for (const line of pySplitLines(text)) {
    if (!line.trim().startsWith('|')) continue
    const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length < 5) continue
    const source = cells[0] ?? ''
    if (!(source.startsWith('project/') || source.includes('/'))) continue
    out[source] = {
      summary: cells[3] ?? '',
      topics: cells[4] ?? '',
    }
  }
  return out
}

/**
 * Build a generic summary for a document, preferring a knowledge-index entry
 * and falling back to the first non-empty lines.
 * @param parsedRoot - parsed document root directory.
 * @param relPath - document path relative to `parsedRoot`.
 * @param knowledge - knowledge index entries.
 * @param maxLines - maximum fallback lines to collect.
 * @param cwd - optional workspace root for resolving relative paths.
 * @returns summary text, or empty when unavailable.
 */
export function summarizeDoc(
  parsedRoot: string,
  relPath: string,
  knowledge: KnowledgeIndex,
  maxLines = 8,
  cwd?: string,
): string {
  for (const prefix of ['project/inputs/parsed/', 'project/inputs/raw/', '']) {
    const key = prefix + relPath
    if (!Object.hasOwn(knowledge, key)) continue
    const info = knowledge[key]
    if (info === undefined) continue
    const parts: string[] = []
    if (info.summary.length > 0) parts.push(info.summary)
    if (info.topics.length > 0) parts.push(`关键主题: ${info.topics}`)
    if (parts.length > 0) return parts.join(' / ')
  }
  const root = cwd === undefined ? parsedRoot : resolve(cwd, parsedRoot)
  const file = join(root, relPath)
  if (!existsSync(file)) return ''
  let lines: string[]
  try {
    lines = pySplitLines(readFileSync(file, 'utf8'))
  } catch (_error) {
    // Unreadable or directory paths have no fallback summary.
    return ''
  }
  const picked: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    picked.push(trimmed)
    if (picked.length >= maxLines) break
  }
  return picked.join('\n')
}
