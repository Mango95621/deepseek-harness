/**
 * PPM image comparison utilities: baseline-vs-snapshot pixel diffs, region sampling,
 * checklist verdicts, and multi-frame movement detection.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-visual-diff
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  isDir,
  isFile,
  isRecord,
  pyInt,
  pyJsonDumps,
  pyReadText,
  pyRepr,
  pyRound,
  pyStr,
  pyTruthy,
  parseSimpleYaml,
  resolveFrom,
} from './pc-verify-shared.ts'

/** Report schema version. */
export const version = '1.0.0'

/** Region sampling statistics. */
export interface SampleStats {
  /** Dominant bucket-center color, or null. */
  dominant: number[] | null
  /** Average RGB color, or null. */
  avg: number[] | null
  /** Number of sampled pixels. */
  pixel_count: number
  /** Region coverage relative to requested area. */
  coverage: number
  /** Distinct color buckets. */
  bucket_count: number
  /** Luma range. */
  luma_range: number
  /** Dominant bucket share. */
  dominant_share: number
}

/** PPM image wrapper supporting P6 raw bytes and lazily decoded P3 text pixels. */
export class PPMImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Source path. */
  path: string
  /** Raw P6 pixel bytes, or null for P3 images. */
  raw: Buffer | null
  /** Cached/decoded pixel grid. */
  private pixelCache: number[][][] | null

  /**
   * Create an image wrapper.
   * @param width - Image width.
   * @param height - Image height.
   * @param path - Source path.
   * @param rawBytes - Raw P6 pixel bytes.
   * @param pixels - Pre-decoded pixels for P3 images.
   */
  constructor(
    width: number,
    height: number,
    path: string,
    rawBytes: Buffer | null = null,
    pixels: number[][][] | null = null,
  ) {
    this.width = width
    this.height = height
    this.path = path
    this.raw = rawBytes
    this.pixelCache = pixels
  }

  /** Decoded row-major pixel grid; throws for undecoded images. */
  get pixels(): number[][][] {
    if (this.pixelCache === null) {
      if (this.raw === null) throw new Error(`${this.path}: P3 懒构造不支持`)
      const data = this.raw
      const width = this.width
      const height = this.height
      const pixels: number[][][] = []
      let position = 0
      for (let y = 0; y < height; y += 1) {
        const row: number[][] = []
        for (let x = 0; x < width; x += 1) {
          row.push([data[position] ?? 0, data[position + 1] ?? 0, data[position + 2] ?? 0])
          position += 3
        }
        pixels.push(row)
      }
      this.pixelCache = pixels
    }
    return this.pixelCache
  }

  /**
   * Decode a P3 or P6 PPM file.
   * @param fp - PPM file path.
   * @returns Decoded image wrapper.
   */
  static fromFile(fp: string): PPMImage {
    const raw = readFileSync(fp)
    const headerRe = /(P3|P6)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]*/
    const match = headerRe.exec(raw.toString('latin1'))
    if (!match) throw new Error(`${fp}: PPM 头格式错误`)
    const magic = match[1] ?? ''
    const width = Number.parseInt(match[2] ?? '0', 10)
    const height = Number.parseInt(match[3] ?? '0', 10)
    const position = match.index + match[0].length
    if (magic === 'P6') {
      const need = width * height * 3
      const data = raw.subarray(position, position + need)
      if (data.length < need) {
        throw new Error(`PPM 数据不足 (${data.length}<${need})`)
      }
      return new PPMImage(width, height, fp, Buffer.from(data))
    }
    const tokens = raw
      .subarray(position)
      .toString('latin1')
      .split(/[ \t\n\r\f\v]+/)
      .filter(token => token.length > 0)
    const need = width * height * 3
    if (tokens.length < need) throw new Error('P3 数据不足')
    const values = tokens.slice(0, need).map(token => Number.parseInt(token, 10))
    const pixels: number[][][] = []
    for (let y = 0; y < height; y += 1) {
      const row: number[][] = []
      for (let x = 0; x < width; x += 1) {
        const base = (y * width + x) * 3
        row.push([values[base] ?? 0, values[base + 1] ?? 0, values[base + 2] ?? 0])
      }
      pixels.push(row)
    }
    return new PPMImage(width, height, fp, null, pixels)
  }
}

/**
 * Sample region statistics within a bbox.
 * @param img - Source image.
 * @param bbox - `[x, y, w, h]` region.
 * @returns Region sample statistics.
 */
export function sampleBbox(img: PPMImage, bbox: readonly unknown[]): SampleStats {
  const values = bbox.map(item => pyInt(item))
  const x = Math.max(0, values[0] ?? 0)
  const y = Math.max(0, values[1] ?? 0)
  const w = values[2] ?? 0
  const h = values[3] ?? 0
  const x2 = Math.min(img.width, x + w)
  const y2 = Math.min(img.height, y + h)
  if (x2 <= x || y2 <= y) {
    return {
      dominant: null,
      avg: null,
      pixel_count: 0,
      coverage: 0.0,
      bucket_count: 0,
      luma_range: 0,
      dominant_share: 0.0,
    }
  }
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>()
  let total = 0
  let rs = 0
  let gs = 0
  let bs = 0
  let lumaMin = 255
  let lumaMax = 0
  for (let rowIndex = y; rowIndex < y2; rowIndex += 1) {
    const row = img.pixels[rowIndex]
    if (row === undefined) continue
    for (let colIndex = x; colIndex < x2; colIndex += 1) {
      const pixel = row[colIndex]
      if (pixel === undefined) continue
      const r = pixel[0] ?? 0
      const g = pixel[1] ?? 0
      const b = pixel[2] ?? 0
      const qr = r >> 3
      const qg = g >> 3
      const qb = b >> 3
      const key = (qr << 10) | (qg << 5) | qb
      const entry = buckets.get(key)
      if (entry === undefined) buckets.set(key, { count: 1, r: qr, g: qg, b: qb })
      else entry.count += 1
      rs += r
      gs += g
      bs += b
      total += 1
      const luma = Math.floor((r * 299 + g * 587 + b * 114) / 1000)
      if (luma < lumaMin) lumaMin = luma
      if (luma > lumaMax) lumaMax = luma
    }
  }
  if (total === 0) {
    return {
      dominant: null,
      avg: null,
      pixel_count: 0,
      coverage: 0.0,
      bucket_count: 0,
      luma_range: 0,
      dominant_share: 0.0,
    }
  }
  let dominantBucket: { count: number; r: number; g: number; b: number } | null = null
  for (const bucket of buckets.values()) {
    if (dominantBucket === null || bucket.count > dominantBucket.count) dominantBucket = bucket
  }
  const domQ = dominantBucket ?? { count: 1, r: 0, g: 0, b: 0 }
  return {
    dominant: [(domQ.r << 3) | 0x07, (domQ.g << 3) | 0x07, (domQ.b << 3) | 0x07],
    avg: [Math.floor(rs / total), Math.floor(gs / total), Math.floor(bs / total)],
    pixel_count: total,
    coverage: total / Math.max(1, w * h),
    bucket_count: buckets.size,
    luma_range: Math.max(0, lumaMax - lumaMin),
    dominant_share: pyRound(domQ.count / total, 4),
  }
}

/**
 * Normalize a bbox value to `[x, y, w, h]`.
 * @param bbox - Input values of length 2 or 4.
 * @returns Normalized four-value bbox.
 */
export function normBbox(bbox: readonly unknown[]): number[] {
  const values = bbox.map(item => pyInt(item))
  if (values.length === 2) return [values[0] ?? 0, values[1] ?? 0, 1, 1]
  if (values.length === 4) return values
  return [...values, 1, 1]
}

/** Result of comparing two images. */
export interface DiffResult {
  /** Error marker when image sizes differ. */
  error?: string
  /** First image size when sizes differ. */
  a?: [number, number]
  /** Second image size when sizes differ. */
  b?: [number, number]
  /** Image size. */
  size?: [number, number]
  /** Number of differing pixels. */
  diff_pixels?: number
  /** Fraction of differing pixels. */
  diff_rate?: number
  /** Top hot cells. */
  hot_top?: Array<{ bbox: number[]; count: number }>
  /** Per-pixel visualization grid. */
  visual?: number[][][]
}

/**
 * Compare two images pixel-by-pixel and compute hot regions and a visual grid.
 * @param a - First image.
 * @param b - Second image.
 * @param exclude - Excluded `[x, y, w, h]` regions.
 * @param tol - Per-channel difference tolerance.
 * @returns Diff statistics and visualization grid.
 */
export function diffImages(
  a: PPMImage,
  b: PPMImage,
  exclude: readonly number[][] = [],
  tol = 8,
): DiffResult {
  if (a.width !== b.width || a.height !== b.height) {
    return { error: 'size mismatch', a: [a.width, a.height], b: [b.width, b.height] }
  }
  const width = a.width
  const height = a.height
  const gw = 64
  const gh = 36
  const grid = new Array<number>(gw * gh).fill(0)
  const diffs: number[][][] = []
  for (let y = 0; y < height; y += 1) {
    const row: number[][] = []
    for (let x = 0; x < width; x += 1) row.push([0, 0, 0])
    diffs.push(row)
  }
  const total = width * height
  let diffPix = 0
  const ra = a.raw
  const rb = b.raw
  if (ra !== null && rb !== null) {
    const blockSize = 16
    for (let by = 0; by < height; by += blockSize) {
      const bh = Math.min(blockSize, height - by)
      for (let bx = 0; bx < width; bx += blockSize) {
        const bw = Math.min(blockSize, width - bx)
        const o0 = by * width * 3 + bx * 3
        const o1 = o0 + bh * width * 3
        const segA = ra.subarray(o0, o1)
        const segB = rb.subarray(o0, o1)
        let skip = false
        for (const ex of exclude) {
          const ex0 = ex[0] ?? 0
          const ey0 = ex[1] ?? 0
          const ew = ex[2] ?? 0
          const eh = ex[3] ?? 0
          if (bx < ex0 + ew && bx + bw > ex0 && by < ey0 + eh && by + bh > ey0) {
            skip = true
            break
          }
        }
        if (skip) continue
        if (Buffer.compare(segA, segB) === 0) continue
        for (let yy = by; yy < by + bh; yy += 1) {
          const base3 = (yy * width + bx) * 3
          const row = diffs[yy]
          if (row === undefined) continue
          const gy = Math.floor((yy * gh) / height)
          for (let xx = bx; xx < bx + bw; xx += 1) {
            const pa3 = base3 + (xx - bx) * 3
            const diff = Math.max(
              Math.abs((ra[pa3] ?? 0) - (rb[pa3] ?? 0)),
              Math.abs((ra[pa3 + 1] ?? 0) - (rb[pa3 + 1] ?? 0)),
              Math.abs((ra[pa3 + 2] ?? 0) - (rb[pa3 + 2] ?? 0)),
            )
            if (diff <= tol) continue
            row[xx] = diff > 40 ? [255, 0, 0] : [0, 64, 255]
            const gx = Math.floor((xx * gw) / width)
            const cell = gy * gw + gx
            grid[cell] = (grid[cell] ?? 0) + 1
          }
        }
      }
    }
    diffPix = grid.reduce((sum, count) => sum + count, 0)
  } else {
    for (let yy = 0; yy < height; yy += 1) {
      const rowA = a.pixels[yy]
      const rowB = b.pixels[yy]
      const rowD = diffs[yy]
      if (rowA === undefined || rowB === undefined || rowD === undefined) continue
      for (let xx = 0; xx < width; xx += 1) {
        const pa = rowA[xx] ?? [0, 0, 0]
        const pb = rowB[xx] ?? [0, 0, 0]
        const diff = Math.max(
          Math.abs((pa[0] ?? 0) - (pb[0] ?? 0)),
          Math.abs((pa[1] ?? 0) - (pb[1] ?? 0)),
          Math.abs((pa[2] ?? 0) - (pb[2] ?? 0)),
        )
        if (diff <= tol) continue
        let excluded = false
        for (const ex of exclude) {
          const ex0 = ex[0] ?? 0
          const ey0 = ex[1] ?? 0
          const ew = ex[2] ?? 0
          const eh = ex[3] ?? 0
          if (ex0 <= xx && xx < ex0 + ew && ey0 <= yy && yy < ey0 + eh) {
            excluded = true
            break
          }
        }
        if (excluded) continue
        diffPix += 1
        rowD[xx] = diff > 40 ? [255, 0, 0] : [0, 64, 255]
      }
    }
  }
  const hot: Array<{ bbox: number[]; count: number }> = []
  for (let gy = 0; gy < gh; gy += 1) {
    for (let gx = 0; gx < gw; gx += 1) {
      const count = grid[gy * gw + gx] ?? 0
      if (count === 0) continue
      const x0 = Math.floor((gx * width) / gw)
      const y0 = Math.floor((gy * height) / gh)
      const x1 = Math.floor(((gx + 1) * width) / gw)
      const y1 = Math.floor(((gy + 1) * height) / gh)
      hot.push({ bbox: [x0, y0, x1 - x0, y1 - y0], count })
    }
  }
  hot.sort((left, right) => right.count - left.count)
  const merged: Array<{ bbox: number[]; count: number }> = []
  let seen = 0
  for (const entry of hot) {
    if (seen >= diffPix * 0.95) break
    merged.push(entry)
    seen += entry.count
  }
  return {
    size: [width, height],
    diff_pixels: diffPix,
    diff_rate: pyRound(diffPix / Math.max(1, total), 5),
    hot_top: merged.slice(0, 12),
    visual: diffs,
  }
}

/**
 * Write a P6 PPM file from a pixel grid.
 * @param path - Output path.
 * @param pixels - Row-major RGB pixels.
 * @param width - Image width.
 * @param height - Image height.
 * @param _mode - Accepted for signature parity; output is always P6.
 */
export function writePpm(
  path: string,
  pixels: number[][][],
  width: number,
  height: number,
  _mode = 'P6',
): void {
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'latin1')
  const body = Buffer.alloc(width * height * 3)
  let position = 0
  for (let y = 0; y < height; y += 1) {
    const row = pixels[y] ?? []
    for (let x = 0; x < width; x += 1) {
      const pixel = row[x] ?? [0, 0, 0]
      body[position] = pixel[0] ?? 0
      body[position + 1] = pixel[1] ?? 0
      body[position + 2] = pixel[2] ?? 0
      position += 3
    }
  }
  writeFileSync(path, Buffer.concat([header, body]))
}

/** Parse a `#rrggbb` or numeric hex color into RGB channels. */
function hexToRgb(value: string): number[] {
  let hex = value.replace(/0x/g, '').replace(/#/g, '').replace(/^0+/, '')
  if (hex.length < 6) hex = hex.padStart(6, '0')
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ]
}

/** Whether a sample contains foreground content. */
function matchContent(sample: SampleStats, minLumaRange = 24, maxDominantShare = 0.995): boolean {
  if (sample.pixel_count <= 0) return false
  return !(sample.luma_range < minLumaRange && sample.dominant_share >= maxDominantShare)
}

/**
 * Evaluate one checklist entry against an image.
 * @param img - Decoded image, or null for wildcard checks.
 * @param entry - Checklist entry object.
 * @returns Tag, per-region samples, and failure descriptions.
 */
export function evaluateEntry(img: PPMImage | null, entry: Record<string, unknown>): Record<string, unknown> {
  const expect = isRecord(entry.expect) ? entry.expect : {}
  const regionSpecs = Array.isArray(entry.regions) && entry.regions.length > 0
    ? entry.regions
    : [
      Object.prototype.hasOwnProperty.call(entry, 'region')
        ? entry.region
        : [0, 0, img?.width ?? 0, img?.height ?? 0],
    ]
  const samples: Array<[number[], SampleStats]> = []
  const failures: string[] = []
  for (const regionSpec of regionSpecs) {
    let bbox: number[]
    if (typeof regionSpec === 'string') bbox = normBbox(regionSpec.split(','))
    else if (Array.isArray(regionSpec)) bbox = normBbox(regionSpec)
    else bbox = normBbox([])
    const sample: SampleStats = img === null
      ? {
        dominant: null,
        avg: null,
        pixel_count: 0,
        coverage: 0.0,
        bucket_count: 0,
        luma_range: 0,
        dominant_share: 0.0,
      }
      : sampleBbox(img, bbox)
    samples.push([bbox, sample])
  }
  samples.forEach(([bbox, sample], index) => {
    const prefix = `[r${index} ${pyRepr(bbox)}] `
    if (pyTruthy(expect.content)) {
      const minLumaRaw = Object.prototype.hasOwnProperty.call(entry, 'min_luma_range')
        ? entry.min_luma_range
        : 24
      const minLuma = pyInt(minLumaRaw, 24)
      if (!matchContent(sample, minLuma)) failures.push(`${prefix}content: 区域无前景内容`)
    }
    if (pyTruthy(expect.bg_color)) {
      const want = hexToRgb(pyStr(expect.bg_color))
      const dominantRaw = sample.dominant
      const dom = Array.isArray(dominantRaw) && dominantRaw.length > 0
        ? dominantRaw
        : [0, 0, 0]
      const tolRaw = Object.prototype.hasOwnProperty.call(expect, 'tol') ? expect.tol : 5
      const tol = pyInt(tolRaw, 5)
      let maxDelta = 0
      for (let channel = 0; channel < 3; channel += 1) {
        const delta = Math.abs(((dom[channel] ?? 0) >> 3) - ((want[channel] ?? 0) >> 3))
        if (delta > maxDelta) maxDelta = delta
      }
      if (maxDelta > tol) {
        failures.push(`${prefix}bg_color: dom=${pyRepr(dom)} want=${pyRepr(want)} tol=${tol}`)
      }
    }
    if (expect.dark !== undefined && expect.dark !== null) {
      const dominantRaw = sample.dominant
      const dom = Array.isArray(dominantRaw) && dominantRaw.length > 0
        ? dominantRaw
        : [0, 0, 0]
      const luma = Math.floor(
        ((dom[0] ?? 0) * 299 + (dom[1] ?? 0) * 587 + (dom[2] ?? 0) * 114) / 1000,
      )
      const wantsDark = Boolean(expect.dark)
      if (wantsDark !== (luma < 64)) {
        failures.push(`${prefix}dark: dom luma=${luma} (expect ${wantsDark ? '<64' : '>=64'})`)
      }
    }
    if (pyTruthy(expect.text)) {
      const lumaRange = sample.luma_range
      const domShare = sample.dominant_share
      if (!(lumaRange >= 24 && domShare < 0.995)) {
        failures.push(
          `${prefix}text: 无文字状前景 (luma_range=${pyStr(lumaRange)}, `
            + `dom_share=${pyStr(domShare)})`,
        )
      }
    }
  })
  return {
    tag: entry.tag ?? null,
    regions: samples.map(([bbox, sample]) => ({
      bbox,
      sample: {
        dominant: sample.dominant,
        avg: sample.avg ?? null,
        luma_range: sample.luma_range,
        dominant_share: sample.dominant_share,
      },
    })),
    failures,
  }
}

/** Parse the checklist/masks YAML subset without external dependencies. */
function loadYamlSimple(path: string): unknown {
  return parseSimpleYaml(pyReadText(path))
}

/** List top-level PPM filenames in a directory. */
function listPpmNames(dir: string): string[] {
  if (!isDir(dir)) return []
  try {
    return readdirSync(dir).filter(name => name.endsWith('.ppm')).sort()
  } catch (_error) {
    return []
  }
}

interface DiffArgs {
  command: string
  base?: string
  new?: string
  tol?: number | string
  thresh?: number | string
  exclude?: string[]
  excludeFrom?: string
  out?: string
  json?: string
  img?: string
  region?: string[]
  spec?: string
  imgDir?: string
  dir?: string
  tag?: string
}

/** Compare baseline and new snapshot directories. */
function cmdCompare(args: DiffArgs, ctx: ScriptContext): ScriptResult {
  const baseDir = resolveFrom(ctx.cwd, args.base ?? '')
  const newDir = resolveFrom(ctx.cwd, args.new ?? '')
  const tol = pyInt(args.tol ?? 8, 8)
  const thresh = Number(args.thresh ?? 0.0002)
  const excludes: number[][] = (args.exclude ?? []).map(item => normBbox(item.split(',')))
  const tagMasks: Record<string, number[][]> = {}
  if (args.excludeFrom) {
    const data = loadYamlSimple(resolveFrom(ctx.cwd, args.excludeFrom))
    if (isRecord(data)) {
      const masks = Array.isArray(data.masks) ? data.masks : []
      for (const item of masks) {
        if (isRecord(item) && Array.isArray(item.region)) excludes.push(normBbox(item.region))
      }
      const masksByTag = isRecord(data.tag_masks) ? data.tag_masks : {}
      for (const [tag, regions] of Object.entries(masksByTag)) {
        tagMasks[tag] = Array.isArray(regions)
          ? regions.filter(Array.isArray).map(region => normBbox(region))
          : []
      }
    }
  }
  const outDisplay = args.out ?? 'pc_verify_out/diff'
  const outDir = resolveFrom(ctx.cwd, outDisplay)
  mkdirSync(outDir, { recursive: true })
  const report: Record<string, unknown> = {
    tool: 'pc_visual_diff',
    version,
    task: 'compare',
    tol,
    thresh,
    base: args.base ?? '',
    new: args.new ?? '',
    items: [],
  }
  const items = report.items as Array<Record<string, unknown>>
  const baseFiles = listPpmNames(baseDir)
  if (baseFiles.length === 0) {
    return { exitCode: 2, output: `基线目录无 ppm: ${baseDir}` }
  }
  let failed = 0
  for (const name of baseFiles) {
    const bp = join(baseDir, name)
    const np = join(newDir, name)
    const item: Record<string, unknown> = { file: name }
    if (!isFile(np)) {
      item.status = 'MISSING_NEW'
      failed += 1
      items.push(item)
      continue
    }
    let a: PPMImage
    let b: PPMImage
    try {
      a = PPMImage.fromFile(bp)
      b = PPMImage.fromFile(np)
    } catch (error) {
      item.status = 'DECODE_ERROR'
      item.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      failed += 1
      items.push(item)
      continue
    }
    let tag = '???'
    const tagMatch = /^sim_snapshot_(.+)\.ppm$/.exec(name)
    if (tagMatch) tag = tagMatch[1] ?? '???'
    const ex = [...excludes]
    for (const maskTag of [tag, '*']) ex.push(...(tagMasks[maskTag] ?? []))
    const result = diffImages(a, b, ex, tol)
    if (result.error !== undefined) {
      item.status = 'SIZE_MISMATCH'
      item.detail = result
      failed += 1
    } else {
      const rate = result.diff_rate ?? 0
      item.status = rate <= thresh ? 'PASS' : 'DIFF'
      if (item.status === 'DIFF') failed += 1
      item.diff_pixels = result.diff_pixels
      item.diff_rate = result.diff_rate
      item.hot = result.hot_top
      const visual = result.visual ?? []
      const vis: number[][][] = []
      for (let y = 0; y < a.height; y += 1) {
        const row: number[][] = []
        const srcRow = a.pixels[y] ?? []
        for (let x = 0; x < a.width; x += 1) {
          const pixel = srcRow[x] ?? [0, 0, 0]
          const gray = Math.trunc(((pixel[0] ?? 0) + (pixel[1] ?? 0) + (pixel[2] ?? 0)) / 3)
          const diffPixel = visual[y]?.[x] ?? [0, 0, 0]
          const isZero = diffPixel[0] === 0 && diffPixel[1] === 0 && diffPixel[2] === 0
          row.push(isZero ? [gray, gray, gray] : diffPixel)
        }
        vis.push(row)
      }
      writePpm(join(outDir, `diff_${name}`), vis, a.width, a.height)
    }
    items.push(item)
  }
  report.total = items.length
  report.failed = failed
  const lines: string[] = []
  if (args.json) {
    const jsonPath = resolveFrom(ctx.cwd, args.json)
    writeFileSync(jsonPath, pyJsonDumps(report, { ensureAscii: false, indent: 2 }), 'utf8')
    lines.push(`[pc_visual_diff] 报告: ${args.json}`)
  }
  for (const item of items) {
    if (item.status === 'PASS') continue
    const diffRate = item.diff_rate === undefined
      ? ''
      : (typeof item.diff_rate === 'string' ? item.diff_rate : pyRepr(item.diff_rate))
    const hot = item.hot === undefined
      ? ''
      : (typeof item.hot === 'string' ? item.hot : pyRepr(item.hot))
    lines.push(`  ${pyStr(item.status).padEnd(12)} ${pyStr(item.file)} ${diffRate} ${hot}`)
  }
  lines.push(
    `[pc_visual_diff] compare: ${items.length} 张, ${failed} 异常 `
      + `(tol=${tol}, 阈值 diff_rate>${thresh}), 可视化 → ${outDisplay}`,
  )
  return { exitCode: failed > 0 ? 1 : 0, output: lines.join('\n'), data: report }
}

/** Sample image regions and print JSON statistics. */
function cmdSample(args: DiffArgs, ctx: ScriptContext): ScriptResult {
  const imgPath = resolveFrom(ctx.cwd, args.img ?? '')
  const img = PPMImage.fromFile(imgPath)
  const out: Record<string, unknown> = {
    img: img.path,
    size: [img.width, img.height],
    regions: [],
  }
  const regions = out.regions as Array<Record<string, unknown>>
  for (const region of args.region ?? []) {
    const bbox = normBbox(region.split(','))
    const sample = sampleBbox(img, bbox)
    regions.push({ bbox, ...sample })
  }
  return { exitCode: 0, output: pyJsonDumps(out, { ensureAscii: false, indent: 2 }), data: out }
}

/** Run checklist entries against snapshot images. */
function cmdCheck(args: DiffArgs, ctx: ScriptContext): ScriptResult {
  const specDisplay = args.spec ?? ''
  const specPath = resolveFrom(ctx.cwd, specDisplay)
  if (!isFile(specPath)) {
    return { exitCode: 2, output: `缺 checklist: ${specDisplay}` }
  }
  const entriesRaw = loadYamlSimple(specPath)
  const entries = Array.isArray(entriesRaw) ? entriesRaw.filter(isRecord) : []
  const imgDirDisplay = args.imgDir ?? ''
  const imgDir = resolveFrom(ctx.cwd, imgDirDisplay)
  const results: Array<Record<string, unknown>> = []
  let failed = 0
  for (const entry of entries) {
    const tag = entry.tag === undefined ? '?' : pyStr(entry.tag)
    let p: string | null = null
    if (tag !== '*') {
      const direct = join(imgDir, `sim_snapshot_${tag}.ppm`)
      if (!isFile(direct)) {
        let names: string[] = []
        try {
          names = readdirSync(imgDir)
            .filter(name => name.startsWith(`sim_snapshot_${tag}_`) && name.endsWith('.ppm'))
            .sort()
        } catch (_error) {
          names = []
        }
        if (names.length === 0) {
          results.push({ tag, verdict: 'NO_IMG', path: direct })
          failed += 1
          continue
        }
        const first = names[0] ?? ''
        p = join(imgDir, first)
      } else {
        p = direct
      }
    }
    let img: PPMImage | null
    try {
      img = p === null ? null : PPMImage.fromFile(p)
    } catch (error) {
      results.push({
        tag,
        verdict: 'DECODE_ERROR',
        error: error instanceof Error ? error.message : String(error),
      })
      failed += 1
      continue
    }
    const result = evaluateEntry(img, entry)
    result.verdict = Array.isArray(result.failures) && result.failures.length > 0 ? 'FAIL' : 'PASS'
    if (result.verdict === 'FAIL') failed += 1
    results.push(result)
  }
  const payload = {
    tool: 'pc_visual_diff',
    task: 'check',
    spec: specDisplay,
    img_dir: imgDirDisplay,
    total: results.length,
    failed,
    results,
  }
  if (args.json) {
    writeFileSync(resolveFrom(ctx.cwd, args.json), pyJsonDumps(payload, { ensureAscii: false, indent: 2 }), 'utf8')
    return { exitCode: failed > 0 ? 1 : 0, output: '', data: payload }
  }
  return {
    exitCode: failed > 0 ? 1 : 0,
    output: pyJsonDumps(payload, { ensureAscii: false, indent: 2 }),
    data: payload,
  }
}

/** Detect frame-to-frame movement in a sequence of tagged PPM snapshots. */
function cmdFrames(args: DiffArgs, ctx: ScriptContext): ScriptResult {
  const imgDir = resolveFrom(ctx.cwd, args.dir ?? '')
  const tag = args.tag ?? ''
  let names: string[] = []
  try {
    names = readdirSync(imgDir)
      .filter(name => name.startsWith(`sim_snapshot_${tag}_`) && name.endsWith('.ppm'))
      .sort()
  } catch (_error) {
    names = []
  }
  if (names.length < 2) {
    try {
      names = readdirSync(imgDir)
        .filter(name => name.startsWith(`sim_snapshot_${tag}`) && name.endsWith('.ppm'))
        .sort()
    } catch (_error) {
      names = []
    }
  }
  if (names.length < 2) {
    return { exitCode: 2, output: `帧不足（需 ≥2）: ${tag}` }
  }
  const bbox = normBbox(String(args.region ?? '').split(','))
  const candidates = names.map(name => join(imgDir, name))
  const first = candidates[0]
  if (first === undefined) return { exitCode: 2, output: `帧不足（需 ≥2）: ${tag}` }
  let prev = PPMImage.fromFile(first)
  const diffs: number[] = []
  for (const file of candidates.slice(1)) {
    const cur = PPMImage.fromFile(file)
    const x = bbox[0] ?? 0
    const y = bbox[1] ?? 0
    const w = bbox[2] ?? 0
    const h = bbox[3] ?? 0
    const x2 = Math.min(prev.width, x + w)
    const y2 = Math.min(prev.height, y + h)
    let count = 0
    let total = 0
    for (let yy = Math.max(0, y); yy < y2; yy += 1) {
      for (let xx = Math.max(0, x); xx < x2; xx += 1) {
        const pa = prev.pixels[yy]?.[xx] ?? [0, 0, 0]
        const pb = cur.pixels[yy]?.[xx] ?? [0, 0, 0]
        const delta = Math.max(
          Math.abs((pa[0] ?? 0) - (pb[0] ?? 0)),
          Math.abs((pa[1] ?? 0) - (pb[1] ?? 0)),
          Math.abs((pa[2] ?? 0) - (pb[2] ?? 0)),
        )
        if (delta > 8) count += 1
        total += 1
      }
    }
    diffs.push(pyRound(count / Math.max(1, total), 5))
    prev = cur
  }
  const verdict = diffs.some(diff => diff > 0.01) ? 'MOVING' : 'STATIC'
  const payload = {
    tag,
    frames: candidates,
    region: bbox,
    frame_diffs: diffs,
    verdict,
  }
  return {
    exitCode: verdict === 'MOVING' ? 0 : 1,
    output: pyJsonDumps(payload, { ensureAscii: true, indent: 2 }),
    data: payload,
  }
}

/** Model-facing description of the PPM diff tool. */
export const description = 'Compare PPM baseline/snapshot directories, sample image regions, '
  + 'evaluate checklist assertions, or detect multi-frame movement.'

/** Operation parameters mirroring the original `pc_visual_diff.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['compare', 'sample', 'check', 'frames'],
    required: true,
    description: 'Subcommand: compare, sample, check, or frames.',
  },
  base: {
    type: 'string',
    description: 'compare: baseline PPM directory.',
  },
  new: {
    type: 'string',
    description: 'compare: new snapshot directory.',
  },
  tol: {
    type: 'number',
    description: 'Per-channel pixel tolerance (default 8).',
  },
  thresh: {
    type: 'number',
    description: 'compare: diff-rate threshold (default 0.0002).',
  },
  exclude: {
    type: 'array',
    items: { type: 'string' },
    description: 'compare: mask region "x,y,w,h"; repeatable.',
  },
  excludeFrom: {
    type: 'string',
    description: 'compare: YAML masks/tag_masks file.',
  },
  out: {
    type: 'string',
    description: 'compare: diff visualization output directory.',
  },
  json: {
    type: 'string',
    description: 'compare/check: JSON report output path.',
  },
  img: {
    type: 'string',
    description: 'sample: PPM image path.',
  },
  region: {
    type: 'array',
    items: { type: 'string' },
    description: 'sample/frames: "x,y,w,h" region; repeatable for sample.',
  },
  spec: {
    type: 'string',
    description: 'check: checklist YAML path.',
  },
  imgDir: {
    type: 'string',
    description: 'check: image directory.',
  },
  dir: {
    type: 'string',
    description: 'frames: image directory.',
  },
  tag: {
    type: 'string',
    description: 'frames: snapshot tag.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Dispatch a PPM diff subcommand through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured payload when available.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    if (args.command === 'compare') {
      if (!args.base || !args.new) {
        return { exitCode: 2, output: '[pc_visual_diff] compare 需要 --base 与 --new' }
      }
      return cmdCompare(args, ctx)
    }
    if (args.command === 'sample') {
      if (!args.img || !args.region || args.region.length === 0) {
        return { exitCode: 2, output: '[pc_visual_diff] sample 需要 --img 与 --region' }
      }
      return cmdSample(args, ctx)
    }
    if (args.command === 'check') {
      if (!args.spec || !args.imgDir) {
        return { exitCode: 2, output: '[pc_visual_diff] check 需要 --spec 与 --img-dir' }
      }
      return cmdCheck(args, ctx)
    }
    if (!args.dir || !args.tag || !args.region || args.region.length === 0) {
      return { exitCode: 2, output: '[pc_visual_diff] frames 需要 --dir、--tag 与 --region' }
    }
    return cmdFrames(args, ctx)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[pc_visual_diff] 错误: ${message}` }
  }
}
