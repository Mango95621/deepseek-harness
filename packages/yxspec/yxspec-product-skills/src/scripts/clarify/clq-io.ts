/**
 * Read, write, group, filter, and number CLQ index and batch JSON data.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/clq-io
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isRecord, pyJsonDumps, pyStr } from './yxspec-common.ts'

/** One CLQ index or batch item record. */
export type ClqItem = Record<string, unknown>

/** Parse JSON text and require a top-level object. */
function parseJsonObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text)
  if (!isRecord(parsed)) throw new Error('CLQ JSON root is not an object')
  return parsed
}

/**
 * Save a CLQ index as `{ count, items }` with two-space indentation.
 * @param items - CLQ items to persist.
 * @param outPath - destination JSON path; parent directories are created.
 */
export function saveClqIndex(items: readonly ClqItem[], outPath: string): void {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(
    outPath,
    pyJsonDumps({ count: items.length, items }, { ensureAscii: false, indent: 2 }),
    'utf8',
  )
}

/**
 * Load the `items` array from a CLQ index JSON file.
 * @param path - CLQ index JSON path.
 * @returns the item records, or an empty array when `items` is absent.
 */
export function loadClqIndex(path: string): ClqItem[] {
  const root = parseJsonObject(readFileSync(path, 'utf8'))
  const rawItems = root['items']
  if (rawItems === undefined) return []
  if (!Array.isArray(rawItems)) throw new Error('CLQ index items is not a list')
  const items: ClqItem[] = []
  for (const item of rawItems) {
    if (!isRecord(item)) throw new Error('CLQ index item is not an object')
    items.push(item)
  }
  return items
}

/**
 * Group CLQ items by `bucket_id`, preserving first-seen order.
 * @param items - CLQ items to group.
 * @returns records keyed by bucket id.
 */
export function groupByBucket(items: readonly ClqItem[]): Record<string, ClqItem[]> {
  const out: Record<string, ClqItem[]> = {}
  for (const item of items) {
    const key = pyStr(item['bucket_id'] ?? '')
    const bucket = out[key]
    if (bucket === undefined) out[key] = [item]
    else bucket.push(item)
  }
  return out
}

/**
 * Group CLQ items by `source_path`, preserving first-seen order.
 * @param items - CLQ items to group.
 * @returns records keyed by source path.
 */
export function groupByFile(items: readonly ClqItem[]): Record<string, ClqItem[]> {
  const out: Record<string, ClqItem[]> = {}
  for (const item of items) {
    const key = pyStr(item['source_path'] ?? '')
    const group = out[key]
    if (group === undefined) out[key] = [item]
    else group.push(item)
  }
  return out
}

/**
 * Select CLQ items whose severity matches exactly.
 * @param items - CLQ items to filter.
 * @param severity - severity value to match.
 * @returns matching items.
 */
export function filterBySeverity(items: readonly ClqItem[], severity: string): ClqItem[] {
  return items.filter(item => item['severity'] === severity)
}

/**
 * Compute the next numeric CLQ sequence from existing `CLQ-NNNN` ids.
 * @param existing - existing CLQ items.
 * @returns one past the largest numeric suffix, or 1 when none parse.
 */
export function nextClqSeq(existing: readonly ClqItem[]): number {
  let max = Number.NEGATIVE_INFINITY
  let found = false
  for (const item of existing) {
    const id = item['clq_id']
    if (typeof id !== 'string' || !id.startsWith('CLQ-')) continue
    const suffix = id.slice(4).trim()
    if (!/^[+-]?\d+$/.test(suffix)) continue
    const value = Number.parseInt(suffix, 10)
    if (!Number.isSafeInteger(value)) continue
    if (!found || value > max) {
      max = value
      found = true
    }
  }
  return found ? max + 1 : 1
}
