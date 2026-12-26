/**
 * Unified gap registry shared by every PRD analysis stage.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/gap-registry
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  nowTimestamp,
  pyStr,
  type JsonRecord,
} from './py-compat.ts'

/**
 * Load a gap registry, returning an empty structure when the file is absent.
 * @param registryPath - gap_registry.json path.
 * @returns registry document.
 */
export function loadRegistry(registryPath: string): JsonRecord {
  if (existsSync(registryPath)) {
    const parsed: unknown = JSON.parse(readFileSync(registryPath, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  }
  return { _meta: { created_at: nowTimestamp(), version: '1.0' }, gaps: [] }
}

/**
 * Save a gap registry and update its meta counters.
 * @param registry - registry document to mutate and write.
 * @param registryPath - gap_registry.json path.
 */
export function saveRegistry(registry: JsonRecord, registryPath: string): void {
  const meta = asRecord(registry._meta)
  registry._meta = meta
  meta.updated_at = nowTimestamp()
  meta.total_gaps = asArray(registry.gaps).length
  mkdirSync(dirname(registryPath), { recursive: true })
  writeFileSync(registryPath, jsonDumps(registry, 2), 'utf8')
}

/** Input fields for {@link addGap}. */
export interface AddGapInput {
  registryPath: string
  source: string
  title: string
  description: string
  severity?: string
  suggestion?: string
  relatedFingerprint?: string
  relatedReqId?: string
}

/**
 * Append one deduplicated gap to the registry.
 * @param input - gap fields and registry path.
 * @returns assigned gap id, or the existing id for a duplicate source/title.
 */
export function addGap(input: AddGapInput): string {
  const registry = loadRegistry(input.registryPath)
  const gaps = asArray(registry.gaps)
  for (const item of gaps) {
    const g = asRecord(item)
    if (g.source === input.source && g.title === input.title) return pyStr(g.gap_id)
  }
  const gapId = `GAP-${String(gaps.length + 1).padStart(3, '0')}`
  const gap: JsonRecord = {
    gap_id: gapId,
    source: input.source,
    title: input.title.slice(0, 80),
    description: input.description.slice(0, 200),
    severity: input.severity ?? 'P2',
    suggestion: (input.suggestion ?? '').slice(0, 200),
    related_fingerprint: input.relatedFingerprint ?? '',
    related_req_id: input.relatedReqId ?? '',
    detected_at: nowTimestamp(),
  }
  gaps.push(gap)
  registry.gaps = gaps
  saveRegistry(registry, input.registryPath)
  return gapId
}

/**
 * Batch-add gaps to the registry.
 * @param registryPath - gap_registry.json path.
 * @param gapList - gap field objects.
 * @returns assigned gap ids in input order.
 */
export function addGapsBatch(registryPath: string, gapList: ReadonlyArray<JsonRecord>): string[] {
  const ids: string[] = []
  for (const item of gapList) {
    const g = asRecord(item)
    ids.push(addGap({
      registryPath,
      source: pyStr(g.source ?? 'UNKNOWN'),
      title: pyStr(g.title),
      description: pyStr(g.description),
      severity: pyStr(g.severity ?? 'P2'),
      suggestion: pyStr(g.suggestion),
      relatedFingerprint: pyStr(g.related_fingerprint),
      relatedReqId: pyStr(g.related_req_id),
    }))
  }
  return ids
}

/**
 * Convert all registry gaps into open-issue injection records.
 * @param registryPath - gap_registry.json path.
 * @returns OI-shaped gap entries.
 */
export function getGapsForOi(registryPath: string): JsonRecord[] {
  const registry = loadRegistry(registryPath)
  const gaps = asArray(registry.gaps)
  return gaps.map((item, index) => {
    const g = asRecord(item)
    return {
      oi_id: `OI-GAP-${String(index + 1).padStart(3, '0')}`,
      title: `[${pyStr(g.source)}] ${pyStr(g.title)}`,
      description: g.description,
      severity: g.severity ?? 'P2',
      source: g.source ?? '',
      req_id: g.related_req_id ?? '',
      suggestion: g.suggestion ?? '',
    }
  })
}

/**
 * Whether the registry contains at least one gap.
 * @param registryPath - gap_registry.json path.
 * @returns true when gaps exist.
 */
export function hasGaps(registryPath: string): boolean {
  return asArray(loadRegistry(registryPath).gaps).length > 0
}

/**
 * Summarize gap counts by source and severity.
 * @param registryPath - gap_registry.json path.
 * @returns summary counts.
 */
export function getSummary(registryPath: string): JsonRecord {
  const gaps = asArray(loadRegistry(registryPath).gaps)
  const bySource: Record<string, number> = {}
  const bySeverity: Record<string, number> = { P1: 0, P2: 0, P3: 0 }
  for (const item of gaps) {
    const g = asRecord(item)
    const src = pyStr(g.source ?? 'UNKNOWN')
    bySource[src] = (bySource[src] ?? 0) + 1
    const sev = pyStr(g.severity ?? 'P2')
    bySeverity[sev] = (bySeverity[sev] ?? 0) + 1
  }
  return { total: gaps.length, by_source: bySource, by_severity: bySeverity }
}

/** Alias of {@link loadRegistry} using the original script name. */
export const load_registry = loadRegistry

/** Alias of {@link saveRegistry} using the original script name. */
export const save_registry = saveRegistry

/**
 * Alias of {@link addGap} using the original script name.
 * @param registryPath - gap registry JSON path.
 * @param source - gap source identifier.
 * @param title - gap title.
 * @param description - gap description.
 * @param severity - gap severity.
 * @param suggestion - optional suggestion text.
 * @param relatedFingerprint - optional related fingerprint.
 * @param relatedReqId - optional related requirement id.
 * @returns registered gap id.
 */
export function add_gap(
  registryPath: string,
  source: string,
  title: string,
  description: string,
  severity = 'P2',
  suggestion = '',
  relatedFingerprint = '',
  relatedReqId = '',
): string {
  return addGap({
    registryPath,
    source,
    title,
    description,
    severity,
    suggestion,
    relatedFingerprint,
    relatedReqId,
  })
}

/** Alias of {@link addGapsBatch} using the original script name. */
export const add_gaps_batch = addGapsBatch

/** Alias of {@link getGapsForOi} using the original script name. */
export const get_gaps_for_oi = getGapsForOi

/** Alias of {@link hasGaps} using the original script name. */
export const has_gaps = hasGaps

/** Alias of {@link getSummary} using the original script name. */
export const get_summary = getSummary
