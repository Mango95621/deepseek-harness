/**
 * Zero-configuration manifest v4 batch rebuild: drop degenerate/duplicate
 * layers, auto-correct coordinates by template matching, fill coverage gaps,
 * crop per-element assets from the screen render, and write manifest.json.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/bulk-v4
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  findBlobs,
  isRecord,
  pyJsonDumps,
  pyStr,
  readPngRgba,
  readPngRgb,
  resizeRawAlpha,
  resizeRawRgb,
  writePngRgba,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import { baseOf, cropRgba, dynOf } from './v4-lib.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const LUM_BG_DEFAULT = 45
const MIN_BLOB_DEFAULT = 60
const SEARCH_DEFAULT = 48
const TOL_DEFAULT = 8
const GAIN_MAX_DEFAULT = 5.0

/** Options controlling one bulk rebuild run. */
export interface BulkOptions {
  /** Attempt slice template-matching coordinate correction. */
  locate: boolean
  /** Truncate output element count when positive. */
  limit: number
  /** Template-match search radius in pixels. */
  search: number
  /** Reserved coarse-to-fine step (unused in the source algorithm). */
  step: number
  /** Coordinate-change tolerance in pixels. */
  tol: number
  /** Maximum accepted match RMSE. */
  gainMax: number
  /** Minimum coverage-gap blob area in pixels. */
  minBlob: number
  /** Background luminance threshold. */
  lumBg: number
}

/** Default bulk rebuild options, matching the original module constants. */
export const DEFAULT_OPTIONS: BulkOptions = {
  locate: true,
  limit: 0,
  search: SEARCH_DEFAULT,
  step: 4,
  tol: TOL_DEFAULT,
  gainMax: GAIN_MAX_DEFAULT,
  minBlob: MIN_BLOB_DEFAULT,
  lumBg: LUM_BG_DEFAULT,
}

/** Model-facing description of the bulk v4 rebuild. */
export const description = 'Batch-rebuild v3 manifests into v4 without per-screen config: drop degenerate '
  + 'and duplicate layers, template-match coordinates, fill coverage gaps, and crop per-element assets.'

/** Operation parameters mirroring the original `bulk_v4.py` arguments. */
export const parameters = {
  pages: {
    type: 'array',
    items: { type: 'string' },
    description: 'Screen directories passed as positional arguments.',
  },
  page: {
    type: 'array',
    items: { type: 'string' },
    description: 'Screen directories passed via repeatable --page.',
  },
  noLocate: {
    type: 'boolean',
    description: 'Skip template-match coordinate correction.',
  },
  limit: {
    type: 'integer',
    description: 'Limit output element count (0 = all).',
  },
  searchPx: {
    type: 'integer',
    description: `Template-match search radius in pixels (default ${SEARCH_DEFAULT}).`,
  },
  stepPx: {
    type: 'integer',
    description: 'Coarse-to-fine step reserved for parity (default 4).',
  },
  tolPx: {
    type: 'integer',
    description: `Coordinate-change tolerance in pixels (default ${TOL_DEFAULT}).`,
  },
  gainMax: {
    type: 'number',
    description: `Maximum accepted match RMSE (default ${GAIN_MAX_DEFAULT}).`,
  },
  minBlob: {
    type: 'integer',
    description: `Minimum coverage-gap blob area in pixels (default ${MIN_BLOB_DEFAULT}).`,
  },
  lumBg: {
    type: 'integer',
    description: `Background luminance threshold (default ${LUM_BG_DEFAULT}).`,
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Coerce a value to an integer with Python truncation. */
function intOf(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.trunc(number)
}

/** Python round-half-to-even for non-negative floats. */
function pyRound(value: number): number {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff < 0.5) return floor
  if (diff > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/** Read an own field with Python dict.get-style default. */
function getField(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Rectangle IoU on half-open `[x0, y0, x1, y1]` boxes. */
function iouBox(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ix0 = Math.max(a[0], b[0])
  const iy0 = Math.max(a[1], b[1])
  const ix1 = Math.min(a[2], b[2])
  const iy1 = Math.min(a[3], b[3])
  if (ix1 <= ix0 || iy1 <= iy0) return 0.0
  const inter = (ix1 - ix0) * (iy1 - iy0)
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)
}

/** Prepared template data for direct masked SSD search. */
interface MatchTemplate {
  h: number
  w: number
  maskU: Int32Array
  maskV: Int32Array
  maskRgbSum: Float64Array
  maskCount: number
  c2: number
}

/** Match result: offset and normalized score. */
interface MatchResult {
  dx: number
  dy: number
  score: number
}

/** Evaluate masked SSD at every offset in the search window around anchor. */
function bestOffset(
  effSum: Float64Array,
  e2: Float64Array,
  W: number,
  H: number,
  template: MatchTemplate,
  anchor: [number, number],
  search: number,
): MatchResult {
  const h = template.h
  const w = template.w
  const y0 = Math.max(0, anchor[1] - search)
  const y1 = Math.min(H - h, anchor[1] + search)
  const x0 = Math.max(0, anchor[0] - search)
  const x1 = Math.min(W - w, anchor[0] + search)
  if (y1 < y0 || x1 < x0) return { dx: 0, dy: 0, score: 1e9 }
  const nx = x1 - x0 + 1
  const ny = y1 - y0 + 1
  const scores = new Float64Array(nx * ny)
  for (let k = 0; k < template.maskCount; k++) {
    const u = template.maskU[k] ?? 0
    const v = template.maskV[k] ?? 0
    const rgbSum = template.maskRgbSum[k] ?? 0
    for (let iy = 0; iy < ny; iy++) {
      const rowBase = (y0 + iy + u) * W + x0 + v
      const scoreBase = iy * nx
      for (let ix = 0; ix < nx; ix++) {
        const index = rowBase + ix
        const value = (e2[index] ?? 0) - 2.0 * (effSum[index] ?? 0) * rgbSum
        scores[scoreBase + ix] = (scores[scoreBase + ix] ?? 0) + value
      }
    }
  }
  let bestIndex = 0
  let bestValue = Number.POSITIVE_INFINITY
  for (let index = 0; index < scores.length; index++) {
    const value = scores[index] ?? 0
    if (value < bestValue) {
      bestValue = value
      bestIndex = index
    }
  }
  const iy = Math.floor(bestIndex / nx)
  const ix = bestIndex % nx
  const total = bestValue + template.c2
  const score = Math.max(0.0, total / Math.max(1, template.maskCount))
  return { dx: (x0 + ix) - anchor[0], dy: (y0 + iy) - anchor[1], score }
}

/** Build a match template from resized RGB and alpha arrays. */
function buildTemplate(
  rgb: Uint8Array,
  alpha: Uint8Array,
  width: number,
  height: number,
): MatchTemplate {
  const maskU: number[] = []
  const maskV: number[] = []
  const maskRgbSum: number[] = []
  let c2 = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x
      if ((alpha[index] ?? 0) <= 128) continue
      const offset = index * 3
      const r = rgb[offset] ?? 0
      const g = rgb[offset + 1] ?? 0
      const b = rgb[offset + 2] ?? 0
      maskU.push(y)
      maskV.push(x)
      maskRgbSum.push(r + g + b)
      c2 += r * r + g * g + b * b
    }
  }
  return {
    h: height,
    w: width,
    maskU: Int32Array.from(maskU),
    maskV: Int32Array.from(maskV),
    maskRgbSum: Float64Array.from(maskRgbSum),
    maskCount: maskU.length,
    c2,
  }
}

/** Split RGBA bytes into RGB and alpha arrays. */
function splitRgba(rgba: { width: number; height: number; data: Uint8Array }): { rgb: Uint8Array; alpha: Uint8Array } {
  const pixels = rgba.width * rgba.height
  const rgb = new Uint8Array(pixels * 3)
  const alpha = new Uint8Array(pixels)
  for (let index = 0; index < pixels; index++) {
    const source = index * 4
    rgb[index * 3] = rgba.data[source] ?? 0
    rgb[index * 3 + 1] = rgba.data[source + 1] ?? 0
    rgb[index * 3 + 2] = rgba.data[source + 2] ?? 0
    alpha[index] = rgba.data[source + 3] ?? 0
  }
  return { rgb, alpha }
}

/**
 * Rebuild one screen manifest from v3 to v4.
 * @param page - screen directory path (relative paths resolve against `cwd`).
 * @param options - rebuild options.
 * @param cwd - directory relative paths resolve against.
 * @returns one-line summary, or the skip marker for an already-v4 manifest.
 */
export async function build(
  page: string,
  options: BulkOptions = DEFAULT_OPTIONS,
  cwd = '.',
): Promise<string> {
  const P = resolve(cwd, page)
  const manifestPath = join(P, 'manifest.json')
  const manifestRaw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!isRecord(manifestRaw)) throw new Error('manifest.json 顶层不是对象')
  const manifest = manifestRaw
  if (manifest.path_root === 'page' || Boolean(manifest.v4_note)) return '跳过（已 v4）'
  copyFileSync(manifestPath, join(P, 'manifest.v3.bak'))
  const eff = await readPngRgb(join(P, '效果图.png'))
  const W = eff.width
  const H = eff.height
  let effSum: Float64Array | null = null
  let e2: Float64Array | null = null
  if (options.locate) {
    effSum = new Float64Array(W * H)
    e2 = new Float64Array(W * H)
    for (let index = 0; index < W * H; index++) {
      const offset = index * 3
      const r = eff.data[offset] ?? 0
      const g = eff.data[offset + 1] ?? 0
      const b = eff.data[offset + 2] ?? 0
      effSum[index] = r + g + b
      e2[index] = r * r + g * g + b * b
    }
  }
  const elementsRaw = Array.isArray(manifest.elements) ? manifest.elements : []
  const elements = elementsRaw.filter(isRecord)
  const els = [...elements].sort((a, b) => Number(a.z ?? 0) - Number(b.z ?? 0))

  const keep: JsonRecord[] = []
  const dropped: Array<[unknown, unknown, string]> = []
  const seenKeys = new Set<string>()
  for (const element of els) {
    const x = intOf(element.x, 0)
    const y = intOf(element.y, 0)
    const w = intOf(element.w, 0)
    const h = intOf(element.h, 0)
    const z = element.z ?? null
    if (w <= 0 || h <= 0) {
      dropped.push([z, element.name ?? null, '退化 bbox'])
      continue
    }
    const key = JSON.stringify([z, x, y, w, h])
    if (seenKeys.has(key)) {
      dropped.push([z, element.name ?? null, '同 z 同位重复'])
      continue
    }
    seenKeys.add(key)
    keep.push({ ...element, x, y })
  }

  const byName = new Map<string, JsonRecord[]>()
  for (const element of keep) {
    const family = pyStr(getField(element, 'name', '')).replace(/_\d+$/, '')
    const group = byName.get(family)
    if (group === undefined) byName.set(family, [element])
    else group.push(element)
  }
  const dropSet = new Set<JsonRecord>()
  for (const group of byName.values()) {
    if (group.length < 2) continue
    const sorted = [...group].sort((a, b) => (intOf(b.w, 0) * intOf(b.h, 0)) - (intOf(a.w, 0) * intOf(a.h, 0)))
    const first = sorted[0]
    if (first === undefined) continue
    const aBox: [number, number, number, number] = [
      intOf(first.x, 0),
      intOf(first.y, 0),
      intOf(first.x, 0) + intOf(first.w, 0),
      intOf(first.y, 0) + intOf(first.h, 0),
    ]
    for (let index = 1; index < sorted.length; index++) {
      const item = sorted[index]
      if (item === undefined) continue
      const bBox: [number, number, number, number] = [
        intOf(item.x, 0),
        intOf(item.y, 0),
        intOf(item.x, 0) + intOf(item.w, 0),
        intOf(item.y, 0) + intOf(item.h, 0),
      ]
      if (iouBox(aBox, bBox) >= 0.85) {
        dropSet.add(item)
        dropped.push([item.z ?? null, item.name ?? null, '同名族同位副本'])
      }
    }
  }
  const kept = keep.filter(element => !dropSet.has(element))

  let fixes = 0
  if (options.locate && effSum !== null && e2 !== null) {
    for (const element of kept) {
      const file = String(getField(element, 'file', ''))
      if (file.startsWith('text:')) continue
      let slicePath = isAbsolute(file) ? file : join(dirname(dirname(P)), file)
      if (!existsSync(slicePath)) slicePath = join(P, file)
      if (!existsSync(slicePath)) continue
      const slice = await readPngRgba(slicePath)
      const fw = slice.width
      const fh = slice.height
      const w = intOf(element.w, 0)
      const h = intOf(element.h, 0)
      const x = intOf(element.x, 0)
      const y = intOf(element.y, 0)
      let size: [number, number]
      let anchor: [number, number]
      if (Math.abs(fw - 2 * w) <= 2 && Math.abs(fh - 2 * h) <= 2) {
        size = [w, h]
        anchor = [x, y]
      } else {
        size = [Math.max(1, pyRound(fw / 2)), Math.max(1, pyRound(fh / 2))]
        anchor = [
          x + Math.floor(w / 2) - Math.floor(size[0] / 2),
          y + Math.floor(h / 2) - Math.floor(size[1] / 2),
        ]
      }
      const parts = splitRgba(slice)
      const resizedRgb = await resizeRawRgb(parts.rgb, fw, fh, size[0], size[1])
      const resizedAlpha = await resizeRawAlpha(parts.alpha, fw, fh, size[0], size[1])
      const template = buildTemplate(resizedRgb, resizedAlpha, size[0], size[1])
      if (template.maskCount < 24) continue
      const match = bestOffset(effSum, e2, W, H, template, anchor, options.search)
      const baseMatch = bestOffset(effSum, e2, W, H, template, anchor, 0)
      const baseScore = Math.max(0.0, baseMatch.score)
      if (match.score <= options.gainMax && baseScore - match.score > 5
        && Math.max(Math.abs(match.dx), Math.abs(match.dy)) > options.tol) {
        element.x = anchor[0] + match.dx
        element.y = anchor[1] + match.dy
        fixes++
      }
    }
  }

  const cover = new Uint8Array(W * H)
  for (const element of kept) {
    const w = intOf(element.w, 0)
    const h = intOf(element.h, 0)
    if (w >= W && h >= H) continue
    const x = intOf(element.x, 0)
    const y = intOf(element.y, 0)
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
  for (let index = 0; index < W * H; index++) {
    const source = index * 3
    const lum = ((eff.data[source] ?? 0) + (eff.data[source + 1] ?? 0) + (eff.data[source + 2] ?? 0)) / 3
    if (lum >= options.lumBg && cover[index] === 0) gapMask[index] = 1
  }
  const gaps = findBlobs(gapMask, W, H, options.minBlob)
  const add: JsonRecord[] = gaps.map(([area, x0, y0, x1, y1], index) => ({
    name: `decor_gap${index + 1}`,
    x: x0,
    y: y0,
    w: x1 - x0 + 1,
    h: y1 - y0 + 1,
    sem: `装饰件（覆盖缺口补全，${area}px）`,
  }))

  let out: JsonRecord[] = []
  const used = new Map<string, number>()
  for (const element of [...kept, ...add]) {
    let nm = pyStr(getField(element, 'name', 'el'))
      .replace(/[^0-9A-Za-z_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
    if (nm.length === 0) nm = 'el'
    const count = (used.get(nm) ?? 0) + 1
    used.set(nm, count)
    if (count > 1) nm = `${nm}_${count}`
    const semRaw = element.sem ? element.sem : (Object.hasOwn(element, 'type') ? element.type ?? null : '')
    out.push({
      name: nm,
      x: intOf(element.x, 0),
      y: intOf(element.y, 0),
      w: intOf(element.w, 0),
      h: intOf(element.h, 0),
      sem: semRaw,
      src_slice: element.file ?? null,
    })
  }
  if (options.limit !== 0) out = out.slice(0, options.limit)

  const assetsDir = join(P, 'assets')
  mkdirSync(assetsDir, { recursive: true })
  for (const fileName of readdirSync(assetsDir)) {
    if (fileName.endsWith('.png')) unlinkSync(join(assetsDir, fileName))
  }
  let baseDone = false
  const finalElements: JsonRecord[] = []
  for (let index = 0; index < out.length; index++) {
    const element = out[index]
    if (element === undefined) continue
    const z = index + 1
    const name = pyStr(element.name ?? 'el')
    const fileName = `z${String(z).padStart(3, '0')}_${name}`
    const x = intOf(element.x, 0)
    const y = intOf(element.y, 0)
    const w = intOf(element.w, 0)
    const h = intOf(element.h, 0)
    const opaque: boolean = w >= W && h >= H && !baseDone
    baseDone = baseDone || opaque
    await writePngRgba(join(assetsDir, `${fileName}.png`), cropRgba(eff, x, y, w, h, opaque, options.lumBg))
    const srcSlice = element.src_slice ?? null
    const sem = opaque
      ? '整屏底图（不透明）'
      : (typeof srcSlice === 'string' && srcSlice.startsWith('text:')
        ? 'TEXT（原文本元素，验证页作贴图）'
        : element.sem)
    finalElements.push({
      name,
      x,
      y,
      w,
      h,
      sem,
      src_slice: srcSlice,
      z,
      type: 'IMAGE',
      file: `assets/${fileName}.png`,
      base: baseOf(name),
      dyn: dynOf(name),
    })
  }
  const note = 'v4 批量重建（bulk_v4，无逐屏配置）：剔除退化/同 z 同位/同名族同位副本；'
    + '坐标经切片模板匹配自动校正（仅采纳 RMSE≤5 的强匹配）；按覆盖缺口补全装饰件；'
    + '素材逐元素自本屏效果图裁切（亮度→alpha），页内自包含；path_root=page。'
    + '⚠ 素材源于效果图，拼装 diff 不构成独立验证（§8.11）。'
  const updated: JsonRecord = {
    ...manifest,
    elements: finalElements,
    path_root: 'page',
    exportScale: 1,
    v4_note: note,
  }
  writeFileSync(manifestPath, JSON.stringify(updated, null, 1), 'utf8')
  const reasons = [...new Set(dropped.map(item => item[2]))].sort().join('/')
  return `${els.length} → ${out.length} 元素（剔 ${dropped.length}：${reasons}`
    + `；坐标校正 ${fixes}；补缺口 ${gaps.length}）`
}

/**
 * Run the bulk v4 rebuild over page directories.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed log lines, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pages = [...(args.pages ?? []), ...(args.page ?? [])]
  const locate = args.noLocate !== true
  const options: BulkOptions = {
    locate,
    limit: args.limit ?? 0,
    search: args.searchPx ?? SEARCH_DEFAULT,
    step: args.stepPx ?? 4,
    tol: args.tolPx ?? TOL_DEFAULT,
    gainMax: args.gainMax ?? GAIN_MAX_DEFAULT,
    minBlob: args.minBlob ?? MIN_BLOB_DEFAULT,
    lumBg: args.lumBg ?? LUM_BG_DEFAULT,
  }
  const lines: string[] = []
  const results: JsonRecord[] = []
  let failed = 0
  for (const page of pages) {
    const name = basename(normalize(page))
    try {
      const summary = await build(page, options, ctx.cwd)
      results.push({ page: name, ok: true, skipped: summary.includes('跳过'), summary })
      lines.push(`${name.padEnd(34)} ${summary}`)
    } catch (error) {
      failed++
      const errorText = `${error instanceof Error ? error.name : 'Error'}: ${errorMessage(error)}`
      results.push({ page: name, ok: false, error: errorText })
      lines.push(`${name.padEnd(34)} ✗ ${errorText}`)
    }
  }
  const payload = {
    total: pages.length,
    ok: pages.length - failed,
    failed,
    skipped: results.filter(result => result.skipped === true).length,
    locate,
    results,
  }
  lines.push(pyJsonDumps(payload))
  return { exitCode: failed > 0 ? 1 : 0, output: lines.join('\n'), data: payload }
}
