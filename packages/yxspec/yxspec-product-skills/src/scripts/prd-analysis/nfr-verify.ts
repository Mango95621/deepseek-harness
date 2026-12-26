/**
 * Block D NFR semantic re-verification gate: verify and merge worker-rendered
 * NFR table rows with the deterministic scripted rows.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/nfr-verify
 */

import { asRecord, isRecord, pySplitLines, pyStr, type JsonRecord } from './py-compat.ts'
import { PLACEHOLDER_RE, normalize, valueTokens } from './source-loop.ts'

const ROW_RE = /^\|\s*((?:REQ|MERGED)-[PHMTR]-[A-Za-z0-9\-]+)\s*\|/

/** Statistics recorded by {@link verifyAndMergeBlockD}. */
export interface BlockDStats {
  total: number
  worker_rows: number
  verified: number
  fallback: Array<{ req_id: string; reason: string }>
  missing: string[]
}

function splitRow(line: string): string[] {
  return line.trim().replace(/^\|+/, '').replace(/\|+$/, '').split('|').map(c => c.trim())
}

function isUnanchored(e: JsonRecord): boolean {
  const aid = pyStr(e.anchor_id ?? '').toUpperCase()
  return aid.startsWith('UNMATCHED') || aid.startsWith('UNANCHORED')
}

function entryParamsTokens(e: JsonRecord): string[][] {
  const out: string[][] = []
  for (const pRaw of Object.values(asRecord(e.params))) {
    if (!isRecord(pRaw) || pyStr(pRaw.source ?? '') !== 'extracted') continue
    const v = pyStr(pRaw.value || '')
    if (!v || PLACEHOLDER_RE.test(v)) continue
    const toks = valueTokens(v)
    out.push([...toks.quant, ...toks.ident])
  }
  return out
}

/**
 * Verify worker Block D rows against merged entries and scripted rows, falling
 * back per row when a row misses required tokens or columns.
 * @param blockDText - worker-rendered Block D markdown.
 * @param mergedEntries - merged entries from prd-merged.md.
 * @param scriptedNfrMd - deterministic scripted NFR sections.
 * @returns final NFR markdown and verification stats.
 */
export function verifyAndMergeBlockD(
  blockDText: string,
  mergedEntries: unknown[],
  scriptedNfrMd: string,
): [string, BlockDStats] {
  const mergedMap = new Map<string, JsonRecord>()
  for (const raw of mergedEntries) {
    if (!isRecord(raw)) continue
    const typeCode = raw._type_code
    if (typeCode !== 'P' && typeCode !== 'H' && typeCode !== 'M' && typeCode !== 'T' && typeCode !== 'R') continue
    if (isUnanchored(raw)) continue
    mergedMap.set(pyStr(raw.req_id ?? ''), raw)
  }

  const scriptedRows = new Map<string, [string, string[]]>()
  for (const ln of pySplitLines(scriptedNfrMd)) {
    const m = ROW_RE.exec(ln)
    if (m !== null && m[1] !== undefined) scriptedRows.set(m[1], [ln, splitRow(ln)])
  }

  const workerRows = new Map<string, string[]>()
  for (const ln of pySplitLines(blockDText)) {
    const m = ROW_RE.exec(ln)
    if (m !== null && m[1] !== undefined) workerRows.set(m[1], splitRow(ln))
  }

  const stats: BlockDStats = {
    total: mergedMap.size,
    worker_rows: workerRows.size,
    verified: 0,
    fallback: [],
    missing: [],
  }
  const rebuilt = new Map<string, string>()
  for (const [rid, entry] of mergedMap) {
    const sc = scriptedRows.get(rid)
    if (sc === undefined) {
      stats.missing.push(rid)
      continue
    }
    const wr = workerRows.get(rid)
    if (wr === undefined || wr.length < 5) {
      stats.fallback.push({ req_id: rid, reason: 'row-missing-or-malformed' })
      continue
    }
    let composed = normalize(`${wr[2] ?? ''}|${wr[4] ?? ''}`)
    composed = composed.replaceAll('|', '')
    let ok = true
    let reason = ''
    for (const toks of entryParamsTokens(entry)) {
      const missingToks = toks.filter(t => !(composed.includes(t) || composed.replaceAll('|', '').includes(t)))
      if (missingToks.length > 0) {
        ok = false
        reason = `token-miss:${missingToks.slice(0, 3).join(',')}`
        break
      }
    }
    if (!ok) {
      stats.fallback.push({ req_id: rid, reason })
      continue
    }
    const scCells = sc[1]
    const newCells = [...wr]
    if (newCells.length < 7) {
      stats.fallback.push({ req_id: rid, reason: 'cell-count<7' })
      continue
    }
    newCells[0] = rid
    if (scCells.length >= 7) {
      newCells[3] = scCells[3] ?? ''
      newCells[5] = scCells[5] ?? ''
      newCells[6] = scCells[6] ?? ''
    }
    rebuilt.set(rid, `| ${newCells.join(' | ')} |`)
    stats.verified += 1
  }

  const outLines: string[] = []
  for (const ln of pySplitLines(scriptedNfrMd)) {
    const m = ROW_RE.exec(ln)
    const rid = m?.[1]
    if (rid !== undefined && rebuilt.has(rid)) outLines.push(rebuilt.get(rid) ?? ln)
    else outLines.push(ln)
  }
  return [outLines.join('\n'), stats]
}

/** Alias of {@link verifyAndMergeBlockD} using the original script name. */
export const verify_and_merge_block_d = verifyAndMergeBlockD
