/**
 * PRD functional-domain specification constants derived from the functional
 * anchor template categories.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/domains
 */

import { existsSync, readFileSync } from 'node:fs'
import { asRecord, pyStr, type JsonRecord } from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import { loadAnchorTemplates, type DomainInfo } from './anchor-index.ts'

/** Canonical functional-domain order (populated by `initFromAnchorIndex`). */
export const F_DOMAIN_ORDER: string[] = []

/** Functional-domain code → Chinese display name. */
export const F_DOMAIN_NAMES: Record<string, string> = {}

/** Functional-domain code → description text. */
export const F_DOMAIN_DESC: Record<string, string> = {}

let loaded = false

function clearState(): void {
  F_DOMAIN_ORDER.length = 0
  for (const key of Object.keys(F_DOMAIN_NAMES)) Reflect.deleteProperty(F_DOMAIN_NAMES, key)
  for (const key of Object.keys(F_DOMAIN_DESC)) Reflect.deleteProperty(F_DOMAIN_DESC, key)
}

/**
 * Derive the domain specification from the functional anchor template categories.
 * @param anchorTemplatesDir - anchor template directory, or null/empty.
 * @param productType - product form family selecting the function template.
 * @param overlayPath - optional project overlay YAML path.
 * @returns true when at least one F category was loaded.
 */
export function initFromAnchorIndex(
  anchorTemplatesDir: string | null,
  productType = '',
  overlayPath = '',
): boolean {
  clearState()
  loaded = true
  if (!anchorTemplatesDir || !existsSync(anchorTemplatesDir)) return false
  try {
    const [, , loadedDomains] = loadAnchorTemplates(anchorTemplatesDir, productType)
    const doms: DomainInfo[] = [...loadedDomains]
    if (overlayPath && existsSync(overlayPath)) {
      const overlayRaw = loadYaml(readFileSync(overlayPath, 'utf8'))
      const overlay = asRecord(asRecord(overlayRaw).anchors)
      const seen = new Set(doms.map(d => `${pyStr(d.type_code)}:${pyStr(d.domain_code)}`))
      for (const entry of Object.values(overlay)) {
        const e0 = asRecord(entry)
        const tc = pyStr(e0.type_code ?? 'F')
        const rawDomain = e0.domain === undefined || e0.domain === null || e0.domain === ''
          ? '00'
          : pyStr(e0.domain)
        const key = `${tc}:${rawDomain}`
        if (!seen.has(key)) {
          const domainName = pyStr(e0.domain_name ?? '') || 'Overlay 域'
          doms.push({
            type_code: tc,
            domain_code: rawDomain,
            domain_name: domainName,
            description: `项目 overlay 域（${pyStr(e0.domain_name ?? '') || rawDomain}）`,
            anchor_count: 0,
            excluded_count: 0,
          })
          seen.add(key)
        }
      }
    }
    const fDomains = doms.filter(d => d.type_code === 'F')
    if (fDomains.length === 0) return false
    for (const d of fDomains) {
      const code = pyStr(d.domain_code)
      F_DOMAIN_ORDER.push(code)
      F_DOMAIN_NAMES[code] = pyStr(d.domain_name ?? '')
      F_DOMAIN_DESC[code] = pyStr(d.description ?? '') || ''
    }
    return F_DOMAIN_ORDER.length > 0
  } catch (_error) {
    // Template loading failures leave the empty fallback state.
    clearState()
    return false
  }
}

/**
 * Sort functional-domain codes by template category order, appending unknown
 * domains in their original order.
 * @param domains - domain codes to sort.
 * @returns deduplicated, ordered domain codes.
 */
export function sortFDomains(domains: ReadonlyArray<string | null | undefined>): string[] {
  const seen: string[] = []
  for (const d of domains) {
    if (d && !seen.includes(d)) seen.push(d)
  }
  if (F_DOMAIN_ORDER.length === 0) return seen
  const ordered = F_DOMAIN_ORDER.filter(d => seen.includes(d))
  const extra = seen.filter(d => !F_DOMAIN_ORDER.includes(d))
  return [...ordered, ...extra]
}

/** Alias of {@link initFromAnchorIndex} using the original script name. */
export const init_from_anchor_index = initFromAnchorIndex

/** Alias of {@link sortFDomains} using the original script name. */
export const sort_f_domains = sortFDomains

/**
 * Whether {@link initFromAnchorIndex} has been called at least once.
 * @returns true after initialization.
 */
export function isDomainsLoaded(): boolean {
  return loaded
}

/**
 * Snapshot the current domain tables.
 * @returns copies of the order list, names map, and description map.
 */
export function domainsState(): JsonRecord {
  return {
    order: [...F_DOMAIN_ORDER],
    names: { ...F_DOMAIN_NAMES },
    desc: { ...F_DOMAIN_DESC },
  }
}
