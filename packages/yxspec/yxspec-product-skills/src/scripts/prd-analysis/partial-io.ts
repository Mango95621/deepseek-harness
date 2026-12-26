/**
 * Shared partial-extract / partial-merge / prd-merged file I/O helpers.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/partial-io
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  nowTimestamp,
  pyStr,
  pyTruthy,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml, YamlError } from './yaml-io.ts'

/** Standard PRD entry fields. */
export const ENTRY_FIELDS: readonly string[] = [
  'req_id',
  'anchor_id',
  'name',
  'description',
  'priority',
  'acceptance_criteria',
  'source',
  'kb_id',
]

/** Extra metadata fields carried by partial-extract entries. */
export const EXTRACT_META_FIELDS: readonly string[] = [
  'source_file',
  'batch_id',
  'line_range',
  'match_method',
  'confidence',
  'params',
  'tags',
  'derived_from',
  'unmatched_category',
]

/**
 * Current timestamp formatted as `YYYY-MM-DD HH:MM:SS`.
 * @returns formatted timestamp.
 */
export function nowTs(): string {
  return nowTimestamp()
}

function tryLoadYaml(text: string): unknown {
  try {
    return loadYaml(text)
  } catch (error) {
    if (error instanceof YamlError) return undefined
    throw error
  }
}

function entriesFromDoc(data: unknown): JsonRecord[] | null {
  if (isRecord(data) && Object.hasOwn(data, 'entries')) {
    return asArray(data.entries).filter(isRecord)
  }
  return null
}

/**
 * Load entries from a partial markdown document.
 * @param filePath - partial extract/merge path.
 * @returns entry records (empty when the file is missing or has no entries).
 */
export function loadPartialEntries(filePath: string): JsonRecord[] {
  if (!existsSync(filePath)) return []
  const text = readUtf8(filePath)

  const direct = entriesFromDoc(tryLoadYaml(text))
  if (direct !== null) return direct

  const parts = text.split('---')
  if (parts.length >= 3) {
    const data = tryLoadYaml(parts[1] ?? '')
    const entries = entriesFromDoc(data)
    if (entries !== null) return entries
  }

  let yamlText = text.trim()
  if (yamlText.startsWith('---')) yamlText = yamlText.slice(3).trim()
  if (yamlText.startsWith('_meta:') || yamlText.startsWith('entries:')) {
    const data = tryLoadYaml(yamlText)
    const entries = entriesFromDoc(data)
    if (entries !== null) return entries
  }

  const entries: JsonRecord[] = []
  const blocks = text.split(/\n(?=## )/)
  for (const block of blocks.slice(1)) {
    let entry: JsonRecord = {}
    const yamlMatch = /---\n([\s\S]*?)\n---/.exec(block)
    if (yamlMatch !== null) {
      const parsed = asRecord(tryLoadYaml(yamlMatch[1] ?? ''))
      entry = parsed
    }
    for (const field of [...ENTRY_FIELDS, ...EXTRACT_META_FIELDS]) {
      if (Object.hasOwn(entry, field)) continue
      const m = new RegExp(`\\*\\*${field}\\*\\*:\\s*(.+)`).exec(block)
      if (m !== null) entry[field] = (m[1] ?? '').trim()
    }
    if (Object.keys(entry).length > 0) entries.push(entry)
  }
  return entries
}

/**
 * Write a partial file in YAML-frontmatter format.
 * @param outputPath - output path.
 * @param entries - entry records.
 * @param meta - optional `_meta` object (mutated with defaults).
 * @param title - comment title line.
 */
export function writePartialFile(
  outputPath: string,
  entries: JsonRecord[],
  meta: JsonRecord | null = null,
  title = 'PRD Partial',
): void {
  mkdirSync(dirname(outputPath), { recursive: true })
  const metaObj: JsonRecord = meta === null ? {} : meta
  metaObj.generated_at ??= nowTs()
  metaObj.entry_count ??= entries.length
  const output = { _meta: metaObj, entries }
  const text = dumpYaml(output, { sortKeys: false })
  const header = `# ${title}\n\n`
  writeFileSync(outputPath, `${header}---\n${text}\n---\n`, 'utf8')
}

/**
 * Parse the file-mapping table from `parse-summary.md`.
 * @param parseSummaryPath - parse-summary.md path.
 * @returns mapped `.md` file records.
 */
export function loadParseSummary(parseSummaryPath: string): JsonRecord[] {
  if (!existsSync(parseSummaryPath)) return []
  const text = readUtf8(parseSummaryPath)
  const strictMatch = /## 文件映射表\s*\n(?:>.*?\n)?\s*\n\|(.+?)\|\s*\n\|[ -]+\|.*?\n((?:\|.*\n)+)/.exec(text)
  let rows: string[]
  if (strictMatch === null) {
    const loose = /## 文件映射表([\s\S]+?)(?=\n## |$)/.exec(text)
    if (loose === null) return []
    const section = loose[1] ?? ''
    rows = [...section.matchAll(/^\|(.+)\|$/gm)].map(m => m[1] ?? '')
  } else {
    rows = (strictMatch[2] ?? '').trim().split('\n').map(r => r.trim().replace(/^\|+/, '').replace(/\|+$/, ''))
  }
  const files: JsonRecord[] = []
  for (let line of rows) {
    line = line.trim().replace(/^\|+/, '').replace(/\|+$/, '')
    const cells = line.split('|').map(c => c.trim())
    if (cells.length >= 7 && cells[4] === 'success') {
      const parsedPath = cells[6] ?? ''
      if (!parsedPath.endsWith('.md')) continue
      let sizeKb = 0.0
      if (cells[3]) {
        const parsed = Number(cells[3])
        sizeKb = Number.isFinite(parsed) ? parsed : 0.0
      }
      files.push({
        raw_path: cells[0] ?? '',
        sha256: cells[1] ?? '',
        file_type: cells[2] ?? '',
        size_kb: sizeKb,
        status: cells[4] ?? '',
        parsed_time: cells[5] ?? '',
        parsed_path: parsedPath,
      })
    }
  }
  return files
}

/**
 * Normalize read-side entry shapes (`params` values and `derived_from`).
 * @param data - merged document record, mutated in place.
 * @returns the same document.
 */
export function normalizeEntryShapes<T extends JsonRecord>(data: T): T {
  const entries = data.entries
  if (!Array.isArray(entries)) return data
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const params = entry.params
    if (isRecord(params)) {
      for (const [k, v] of Object.entries(params)) {
        if (!isRecord(v)) params[k] = { value: v }
      }
    }
    const df = entry.derived_from
    if (isRecord(df)) entry.derived_from = [df]
  }
  return data
}

/**
 * Load `prd-merged.md`, accepting JSON-embedded or legacy YAML formats.
 * @param mergedPath - merged document path.
 * @returns `_meta` and `entries`.
 */
export function loadPrdMerged(mergedPath: string): JsonRecord {
  if (!existsSync(mergedPath)) return { _meta: {}, entries: [] }
  const text = readUtf8(mergedPath)
  const stripped = text.trim()
  if (stripped.startsWith('{') || (stripped.startsWith('#') && text.slice(0, 200).includes('{'))) {
    const jsonStart = text.indexOf('{')
    if (jsonStart >= 0) {
      try {
        const data: unknown = JSON.parse(text.slice(jsonStart))
        if (isRecord(data) && pyTruthy(data.entries)) return normalizeEntryShapes(data)
      } catch (_error) {
        // Fall through to the legacy YAML format.
        void _error
      }
    }
  }
  const parts = text.split('---')
  if (parts.length >= 3) {
    const yamlBody = parts.slice(1, -1).join('---')
    const data = tryLoadYaml(yamlBody)
    if (isRecord(data)) {
      if (pyTruthy(data.entries)) return normalizeEntryShapes(data)
    }
    const fallback = tryLoadYaml(parts[1] ?? '')
    if (isRecord(fallback)) return normalizeEntryShapes(fallback)
  }
  return { _meta: {}, entries: [] }
}

const AI_FILL_CELL_RE = '<!--\\s*AI_FILL\\b[^>]*-->'

/**
 * Replace `AI_FILL` placeholder cells in a markdown table section by row label.
 * @param text - full markdown text.
 * @param sectionMarker - section heading substring locating the table.
 * @param labelMap - display label → normalized key mapping.
 * @param labelCol - label column index in `split('|')`.
 * @param targetCols - target column indexes to fill.
 * @param values - normalized key → replacement values ordered like targetColumns.
 * @returns new text and number of replaced cells.
 */
export function fillTableCells(
  text: string,
  sectionMarker: string,
  labelMap: Record<string, string>,
  labelCol: number,
  targetCols: readonly number[],
  values: Record<string, unknown[]>,
): [string, number] {
  const lines = text.split('\n')
  let inSection = false
  let replaced = 0
  const maxCol = Math.max(labelCol, ...targetCols)
  const fillRe = new RegExp(AI_FILL_CELL_RE, 'g')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.includes(sectionMarker)) {
      inSection = true
      continue
    }
    if (inSection && /^#{1,4} /.test(line)) break
    if (!(inSection && line.startsWith('|'))) continue
    const parts = line.split('|')
    if (parts.length <= maxCol) continue
    const norm = (parts[labelCol] ?? '').trim().replace(/^\*+/, '').replace(/\*+$/, '')
    let key = Object.hasOwn(labelMap, norm) ? labelMap[norm] : undefined
    if (key === undefined) {
      const prefix = norm.split('（')[0]?.trim() ?? ''
      key = Object.hasOwn(labelMap, prefix) ? labelMap[prefix] : undefined
    }
    if (key === undefined || !Object.hasOwn(values, key)) continue
    const vals = values[key] ?? []
    for (let idx = 0; idx < targetCols.length && idx < vals.length; idx += 1) {
      const c = targetCols[idx] ?? 0
      const cell = parts[c] ?? ''
      const newCell = cell.replace(fillRe, pyStr(vals[idx]))
      if (newCell !== cell) {
        parts[c] = newCell
        replaced += 1
      }
    }
    lines[i] = parts.join('|')
  }
  return [lines.join('\n'), replaced]
}

/** Alias of {@link nowTs} using the original script name. */
export const now_ts = nowTs

/** Alias of {@link loadPartialEntries} using the original script name. */
export const load_partial_entries = loadPartialEntries

/** Alias of {@link writePartialFile} using the original script name. */
export const write_partial_file = writePartialFile

/** Alias of {@link loadParseSummary} using the original script name. */
export const load_parse_summary = loadParseSummary

/** Alias of {@link normalizeEntryShapes} using the original script name. */
export const normalize_entry_shapes = normalizeEntryShapes

/** Alias of {@link loadPrdMerged} using the original script name. */
export const load_prd_merged = loadPrdMerged

/** Alias of {@link fillTableCells} using the original script name. */
export const fill_table_cells = fillTableCells
