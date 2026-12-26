/**
 * Raw input scanning, SHA-256 hashing, and manifest persistence for the
 * yxspec-init-scan-manifest skill variant (three file kinds, no ignore paths).
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init-scan-manifest/manifest-io
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import { TextDecoder } from 'node:util'
import { pyRstrip } from '../../core/yxspec-common.ts'
import {
  ATTACHMENT_EXT_DEFAULTS,
  buildManifestPayload,
  CLARIFICATION_RE,
  CONVERT_EXT_DEFAULTS,
  NATIVE_EXT_DEFAULTS,
  scanEntries,
  sha256Of,
} from '../init/manifest-io.ts'
import type { ManifestEntry } from '../init/manifest-io.ts'

export { diffManifests, filterByKind, loadManifest, manifestEntries, sha256Of } from '../init/manifest-io.ts'
export type { ManifestEntry, RawFile } from '../init/manifest-io.ts'

/** File kind assigned by extension classification. */
export type FileKind = 'native' | 'convert' | 'attachment' | 'unknown'

/** Native text-like input extensions. */
export const NATIVE_EXTS = new Set<string>(NATIVE_EXT_DEFAULTS)
/** Documents requiring conversion. */
export const CONVERT_EXTS = new Set<string>(CONVERT_EXT_DEFAULTS)
/** Binary attachments copied without conversion. */
export const ATTACHMENT_EXTS = new Set<string>(ATTACHMENT_EXT_DEFAULTS)

/** Decode a buffer as strict UTF-8 while preserving a leading BOM. */
function readUtf8Strict(path: string): string {
  const bytes = readFileSync(path)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

/**
 * Classify an extension into its manifest kind.
 * @param ext - file extension, with or without leading dot.
 * @returns the manifest kind name.
 */
export function classify(ext: string): FileKind {
  const lower = ext.toLowerCase()
  if (NATIVE_EXTS.has(lower)) return 'native'
  if (CONVERT_EXTS.has(lower)) return 'convert'
  if (ATTACHMENT_EXTS.has(lower)) return 'attachment'
  return 'unknown'
}

/**
 * Compute the normalized SHA-256 of a markdown copy: when a
 * `## Clarification Notes` section is present it is stripped and trailing
 * whitespace collapses to one newline; otherwise the raw-byte digest is used.
 * @param path - file path.
 * @returns lowercase hexadecimal digest.
 */
export function sha256OfContent(path: string): string {
  if (extname(path).toLowerCase() !== '.md') return sha256Of(path)
  let text: string
  try {
    text = readUtf8Strict(path)
  } catch (_error) {
    // Undecodable markdown files fall back to the raw-byte digest.
    return sha256Of(path)
  }
  if (!text.includes('## Clarification Notes')) return sha256Of(path)
  const stripped = `${pyRstrip(text.replace(CLARIFICATION_RE, ''))}\n`
  return createHash('sha256').update(stripped, 'utf8').digest('hex')
}

/**
 * Scan a raw input directory into manifest entries.
 * @param rawRoot - raw input root directory.
 * @returns manifest entries with SHA-256, size, extension, kind, and parse status.
 */
export function scanRaw(rawRoot: string): ManifestEntry[] {
  return scanEntries(rawRoot, classify)
}

/**
 * Persist a manifest JSON file with kind counts.
 * @param entries - manifest entries to write.
 * @param outPath - destination manifest path.
 * @param rawRoot - raw root label stored in the manifest.
 */
export function saveManifest(
  entries: readonly ManifestEntry[],
  outPath: string,
  rawRoot = 'project/inputs/raw/',
): void {
  mkdirSync(dirname(outPath), { recursive: true })
  const payload = buildManifestPayload(
    entries,
    rawRoot,
    ['native', 'convert', 'attachment', 'unknown'],
  )
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
}
