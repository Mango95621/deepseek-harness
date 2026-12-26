/**
 * Coverage-gap audit: exclude true full-screen layers, recompute uncovered
 * content blobs on each screen render, and emit a JSON summary line.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/coverage-gap-audit
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  findBlobs,
  isRecord,
  pyJsonDumps,
  readPngRgb,
  roundTo,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const DEFAULT_LUM_BG = 45
const DEFAULT_MIN_BLOB = 60

/** Model-facing description of the coverage-gap audit. */
export const description = 'Recompute uncovered content after excluding true full-screen layers for each '
  + 'screen directory, reporting gap blobs and a JSON summary line.'

/** Operation parameters mirroring the original `coverage_gap_audit.py` flags and positionals. */
export const parameters = {
  pages: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page directories to audit (at least one).',
  },
  lumBg: {
    type: 'integer',
    description: `Background luminance threshold (default ${DEFAULT_LUM_BG}).`,
  },
  minBlob: {
    type: 'integer',
    description: `Minimum gap blob area in pixels (default ${DEFAULT_MIN_BLOB}).`,
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; the summary JSON is always printed.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Coerce a value to an integer. */
function intOf(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.trunc(number)
}

/** Python `os.path.basename` for a display path. */
function pythonBasename(value: string): string {
  if (value.endsWith('/') || value.endsWith('\\')) return ''
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  return slash < 0 ? value : value.slice(slash + 1)
}

/** Python `os.path.basename(page.rstrip('/\\'))`. */
function trimmedBasename(value: string): string {
  return pythonBasename(value.replace(/[\\/]+$/, ''))
}

/** Audit one page directory. */
async function auditPage(
  pageDisplay: string,
  cwd: string,
  lumBg: number,
  minBlob: number,
): Promise<{ lines: string[]; summary: JsonRecord }> {
  const pageDir = resolve(cwd, pageDisplay)
  const eff = await readPngRgb(resolve(pageDir, '效果图.png'))
  const W = eff.width
  const H = eff.height
  const manifestRaw: unknown = JSON.parse(readFileSync(resolve(pageDir, 'manifest.json'), 'utf8'))
  if (!isRecord(manifestRaw)) throw new Error('manifest.json 顶层不是对象')
  const manifest = manifestRaw
  const elements = Array.isArray(manifest.elements) ? manifest.elements.filter(isRecord) : []
  const full: JsonRecord[] = []
  const spec: JsonRecord[] = []
  for (const element of elements) {
    const w = intOf(element.w, 0)
    const h = intOf(element.h, 0)
    if (w >= W && h >= H) full.push(element)
    else spec.push(element)
  }
  const cover = new Uint8Array(W * H)
  for (const element of spec) {
    const x = intOf(element.x, 0)
    const y = intOf(element.y, 0)
    const w = intOf(element.w, 0)
    const h = intOf(element.h, 0)
    const x0 = Math.max(0, x)
    const y0 = Math.max(0, y)
    const x1 = Math.min(W, x + w)
    const y1 = Math.min(H, y + h)
    if (x1 <= x0 || y1 <= y0) continue
    for (let row = y0; row < y1; row++) {
      for (let col = x0; col < x1; col++) cover[row * W + col] = 1
    }
  }
  const gapMask = new Uint8Array(W * H)
  let contentCount = 0
  let gapCount = 0
  for (let index = 0; index < W * H; index++) {
    const source = index * 3
    const lum = ((eff.data[source] ?? 0) + (eff.data[source + 1] ?? 0) + (eff.data[source + 2] ?? 0)) / 3
    if (lum < lumBg) continue
    contentCount++
    if (cover[index] === 0) {
      gapMask[index] = 1
      gapCount++
    }
  }
  const pct = 100.0 * gapCount / Math.max(1, contentCount)
  const blobs = findBlobs(gapMask, W, H, minBlob)
  const lines: string[] = [
    '',
    `═══════ ${pythonBasename(pageDisplay)} ═══════`,
    `元素 ${elements.length}（全屏级 ${full.length} / 具体 ${spec.length}）；`
      + `有内容 ${contentCount}；**未被具体元素覆盖 ${gapCount} (${pct.toFixed(2)}%)**`,
    `缺口连通域（≥${minBlob}px）: ${blobs.length} 个`,
  ]
  for (const [area, x0, y0, x1, y1] of blobs.slice(0, 25)) {
    lines.push(
      `  area=${String(area).padStart(6)}  bbox=(${String(x0).padStart(4)},${String(y0).padStart(3)})`
      + `-(${String(x1).padStart(4)},${String(y1).padStart(3)})  ${x1 - x0 + 1}x${y1 - y0 + 1}`,
    )
  }
  const summary: JsonRecord = {
    page: trimmedBasename(pageDisplay),
    element_count: elements.length,
    full_count: full.length,
    spec_count: spec.length,
    content_px: contentCount,
    gap_px: gapCount,
    gap_pct: roundTo(pct, 2),
    gap_blobs: blobs.length,
    gap_boxes: blobs.slice(0, 25).map(([area, x0, y0, x1, y1]) => [area, x0, y0, x1, y1]),
  }
  return { lines, summary }
}

/**
 * Run the coverage-gap audit over page directories.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pages = args.pages ?? []
  if (pages.length === 0) return { exitCode: 2, output: '[ERR] 至少一个页面目录' }
  const lumBg = args.lumBg ?? DEFAULT_LUM_BG
  const minBlob = args.minBlob ?? DEFAULT_MIN_BLOB
  const lines: string[] = []
  const results: JsonRecord[] = []
  let failed = 0
  for (const page of pages) {
    try {
      const { lines: pageLines, summary } = await auditPage(page, ctx.cwd, lumBg, minBlob)
      lines.push(...pageLines)
      results.push(summary)
    } catch (error) {
      failed++
      const name = error instanceof Error ? error.name : 'Exception'
      results.push({ page: trimmedBasename(page), error: `${name}: ${errorMessage(error)}` })
      lines.push(`[ERR] ${page}: ${name}: ${errorMessage(error)}`)
    }
  }
  const payload = { total: pages.length, failed, results }
  lines.push(pyJsonDumps(payload))
  return { exitCode: failed > 0 ? 1 : 0, output: lines.join('\n'), data: payload }
}
