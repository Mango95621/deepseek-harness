/**
 * Asset metric library for the MasterGo-to-LVGL pipeline: md5, alpha masks,
 * IoU, masked mean RGB difference, degenerate-asset classification, plus the
 * shared sharp-backed pixel helpers and Python-compatible formatting utilities
 * used by the converted scripts.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/asset-metrics
 */

import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import sharp from 'sharp'

/** Alpha-mask threshold shared by every metric. */
export const ALPHA_TH = 128
/** Minimum IoU for the same-size identity decision. */
export const IOU_MIN = 0.85
/** Minimum absolute mask intersection in pixels for same-size decisions. */
export const INK_MIN = 20
/** Looser mask-intersection floor for cross-size candidate detection. */
export const INK_MIN_CROSS = 8
/** Maximum mean RGB difference inside the mask intersection for same-size decisions. */
export const MD_MAX = 2.0
/** Looser mean RGB difference ceiling for cross-size candidate detection only. */
export const MD_MAX_CROSS = 4.0
/** Per-channel standard-deviation ceiling below which an asset is uniform-color. */
export const UNIFORM_STD = 2.0

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/** Decoded 8-bit RGB image. */
export interface RgbImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major RGB bytes, three per pixel. */
  data: Uint8Array
}

/** Decoded 8-bit RGBA image. */
export interface RgbaImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major RGBA bytes, four per pixel. */
  data: Uint8Array
}

/** Cropped RGB and alpha grids of one asset. */
export interface CroppedImage {
  /** Row-major RGB floats, three per pixel. */
  rgb: Float64Array
  /** Row-major alpha floats, one per pixel. */
  alpha: Float64Array
  /** Cropped width in pixels. */
  width: number
  /** Cropped height in pixels. */
  height: number
}

/** Initializer fields for {@link Asset}. */
export interface AssetInit {
  /** Source file path. */
  path: string
  /** File basename. */
  name: string
  /** Image width in pixels. */
  w: number
  /** Image height in pixels. */
  h: number
  /** File size in bytes. */
  bytes: number
  /** File byte md5. */
  md5: string
  /** Decoded RGBA pixel md5. */
  md5Px: string
  /** Full-canvas RGB floats, or null when pixels were skipped. */
  rgb: Float64Array | null
  /** Full-canvas alpha floats, or null when pixels were skipped. */
  alpha: Float64Array | null
  /** Count of pixels with alpha above the threshold, or -1 when skipped. */
  ink: number
}

/** One connected component: area, xmin, ymin, xmax, ymax. */
export type BlobTuple = [number, number, number, number, number]

/** Options for {@link comparePair}. */
export interface ComparePairOptions {
  /** Alpha IoU floor. */
  iouMin?: number
  /** Masked mean RGB difference ceiling. */
  mdMax?: number
  /** Absolute mask-intersection floor. */
  inkMin?: number
  /** Crop both assets to their alpha bounding boxes before comparing. */
  crop?: boolean
}

/** Options for {@link compareCross}. */
export interface CompareCrossOptions {
  /** Resized alpha IoU floor. */
  iouMin?: number
  /** Resized masked mean RGB difference ceiling. */
  mdMax?: number
  /** Absolute mask-intersection floor. */
  inkMin?: number
}

/** Result of {@link comparePair}. */
export interface PairCompareResult {
  /** Rounded masked mean RGB difference. */
  md: number
  /** Rounded alpha IoU. */
  iou: number
  /** Intersection pixel count. */
  inter_px: number
}

/** Result of {@link compareCross}. */
export interface CrossCompareResult extends PairCompareResult {
  /** First asset size as `[width, height]`. */
  size_a: [number, number]
  /** Second asset size as `[width, height]`. */
  size_b: [number, number]
}

/** Options for {@link pyJsonDumps}. */
export interface PyJsonOptions {
  /** Indentation width; omitted for single-line Python default spacing. */
  indent?: number
}

/** Whether a value is a plain JSON object record.
 * @param value - parameter.
 * @returns result.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Stat a path without throwing. */
function statOrNull(path: string): Stats | null {
  try {
    return statSync(path)
  } catch (_error) {
    // Missing or inaccessible paths have no stats.
    return null
  }
}

/**
 * Whether a path exists and is a regular file.
 * @param path - path to test.
 * @returns true when the path is a file.
 */
export function isFile(path: string): boolean {
  return statOrNull(path)?.isFile() === true
}

/**
 * Whether a path exists and is a directory.
 * @param path - path to test.
 * @returns true when the path is a directory.
 */
export function isDirectory(path: string): boolean {
  return statOrNull(path)?.isDirectory() === true
}

/** Read a message from an unknown thrown value.
 * @param error - parameter.
 * @returns result.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Convert a JSON-derived value to display text without object stringification.
 * @param value - value to render.
 * @returns the value as text, or an empty string for null/undefined.
 */
export function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value)
  }
  if (value === null || value === undefined) return ''
  const encoded = JSON.stringify(value)
  return typeof encoded === 'string' ? encoded : ''
}

/** Format a value like Python's `str()` for JSON-derived values.
 * @param value - parameter.
 * @returns result.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyRepr(value)
}

/** Format a string as Python's `repr()` does. */
function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return `${quote}${out}${quote}`
}

/** Format a value like Python's `repr()`.
 * @param value - parameter.
 * @returns result.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') return pyStringRepr(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  return textOf(value)
}

/** Format a list like Python's `repr()` of a list.
 * @param items - parameter.
 * @returns result.
 */
export function pyListRepr(items: readonly unknown[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/** Format a float like Python's `repr()` (keeps `.0` for whole numbers).
 * @param value - parameter.
 * @returns result.
 */
export function pyFloatRepr(value: number): string {
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/** Format a date with local time as `YYYY-MM-DD HH:MM:SS`.
 * @param date - parameter.
 * @returns result.
 */
export function formatDateTime(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Round a number to fixed decimal digits.
 * @param value - parameter.
 * @param digits - parameter.
 * @returns result.
 */
export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Encode a value like Python `json.dumps(..., ensure_ascii=False)`. */
function encodePythonJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'NaN'
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(item => encodePythonJson(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${JSON.stringify(key)}: ${encodePythonJson(item)}`)
    return `{${entries.join(', ')}}`
  }
  return JSON.stringify(value)
}

/**
 * Serialize JSON like Python's `json.dumps(..., ensure_ascii=False)`.
 * @param value - value to serialize.
 * @param options - optional indentation width.
 * @returns the JSON text.
 */
export function pyJsonDumps(value: unknown, options: PyJsonOptions = {}): string {
  if (options.indent !== undefined) return JSON.stringify(value, null, options.indent)
  return encodePythonJson(value)
}

/**
 * Split the last extension like Python `os.path.splitext`.
 * @param path - file name or path.
 * @returns the stem and extension including the dot.
 */
export function splitext(path: string): [string, string] {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const tail = path.slice(slash + 1)
  const dot = tail.lastIndexOf('.')
  if (dot <= 0) return [path, '']
  const cut = slash + 1 + dot
  return [path.slice(0, cut), path.slice(cut)]
}

/** Expand a glob pattern against a working directory, sorted like Python `glob.glob`.
 * @param pattern - parameter.
 * @param cwd - parameter.
 * @returns result.
 */
export function globPaths(pattern: string, cwd: string): string[] {
  if (pattern.length === 0) return []
  const normalized = pattern.replaceAll('\\', '/')
  if (!/[*?[]/.test(normalized)) {
    return existsSync(resolve(cwd, normalized)) ? [pattern] : []
  }
  try {
    const found = globSync(normalized, { cwd }).map(item => item.replaceAll('\\', '/'))
    return found.sort()
  } catch (_error) {
    // Invalid or inaccessible patterns match nothing.
    return []
  }
}

/** Write a JSON file with parent directory creation.
 * @param path - parameter.
 * @param value - parameter.
 * @param indent - parameter.
 */
export function writeJsonFile(path: string, value: unknown, indent = 1): void {
  const parent = dirname(path)
  if (parent.length > 0) mkdirSync(parent, { recursive: true })
  writeFileSync(path, pyJsonDumps(value, { indent }), 'utf8')
}

/** Decode a PNG (or other sharp-readable image) to RGBA bytes.
 * @param path - parameter.
 * @returns result.
 */
export async function readPngRgba(path: string): Promise<RgbaImage> {
  const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  if (info.channels !== 4) throw new Error(`expected 4 channels, got ${info.channels}`)
  return { width: info.width, height: info.height, data: new Uint8Array(data) }
}

/** Decode an image to RGB bytes, dropping alpha like PIL `convert('RGB')`.
 * @param path - parameter.
 * @returns result.
 */
export async function readPngRgb(path: string): Promise<RgbImage> {
  const rgba = await readPngRgba(path)
  const pixels = rgba.width * rgba.height
  const data = new Uint8Array(pixels * 3)
  for (let index = 0; index < pixels; index++) {
    const source = index * 4
    const target = index * 3
    data[target] = rgba.data[source] ?? 0
    data[target + 1] = rgba.data[source + 1] ?? 0
    data[target + 2] = rgba.data[source + 2] ?? 0
  }
  return { width: rgba.width, height: rgba.height, data }
}

/** Encode RGBA bytes as a PNG file.
 * @param path - parameter.
 * @param image - parameter.
 */
export async function writePngRgba(path: string, image: RgbaImage): Promise<void> {
  await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 4 },
  }).png().toFile(path)
}

/** Read image dimensions through sharp metadata.
 * @param path - parameter.
 * @returns result.
 */
export async function readImageSize(path: string): Promise<{ width: number; height: number }> {
  const meta = await sharp(path).metadata()
  return { width: meta.width, height: meta.height }
}

/** Return the bundled sharp version string.
 * @returns result.
 */
export function sharpVersion(): string {
  return sharp.versions.sharp
}

/** Resize raw RGB bytes with Lanczos to an exact size.
 * @param data - parameter.
 * @param width - parameter.
 * @param height - parameter.
 * @param targetWidth - parameter.
 * @param targetHeight - parameter.
 * @returns result.
 */
export async function resizeRawRgb(
  data: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
): Promise<Uint8Array> {
  const { data: output, info } = await sharp(Buffer.from(data), {
    raw: { width, height, channels: 3 },
  }).resize(targetWidth, targetHeight, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  if (info.channels === 3) return new Uint8Array(output)
  const pixels = targetWidth * targetHeight
  const converted = new Uint8Array(pixels * 3)
  for (let index = 0; index < pixels; index++) {
    const source = index * info.channels
    converted[index * 3] = output[source] ?? 0
    converted[index * 3 + 1] = output[source + 1] ?? 0
    converted[index * 3 + 2] = output[source + 2] ?? 0
  }
  return converted
}

/** Resize a single-channel alpha grid with Lanczos to an exact size.
 * @param alpha - parameter.
 * @param width - parameter.
 * @param height - parameter.
 * @param targetWidth - parameter.
 * @param targetHeight - parameter.
 * @returns result.
 */
export async function resizeRawAlpha(
  alpha: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
): Promise<Uint8Array> {
  const pixels = width * height
  const replicated = new Uint8Array(pixels * 3)
  for (let index = 0; index < pixels; index++) {
    const value = alpha[index] ?? 0
    replicated[index * 3] = value
    replicated[index * 3 + 1] = value
    replicated[index * 3 + 2] = value
  }
  const resized = await resizeRawRgb(replicated, width, height, targetWidth, targetHeight)
  const result = new Uint8Array(targetWidth * targetHeight)
  for (let index = 0; index < result.length; index++) {
    result[index] = resized[index * 3] ?? 0
  }
  return result
}

/** Resize a source image to an exact size and write it as PNG.
 * @param source - parameter.
 * @param target - parameter.
 * @param width - parameter.
 * @param height - parameter.
 */
export async function resizeImageToPng(
  source: string,
  target: string,
  width: number,
  height: number,
): Promise<void> {
  await sharp(source).resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).png().toFile(target)
}

/** File byte md5 of one file.
 * @param path - parameter.
 * @returns result.
 */
export function md5Of(path: string): string {
  const digest = createHash('md5')
  digest.update(readFileSync(path))
  return digest.digest('hex')
}

/** Count non-zero entries of a 0/1 mask. */
function maskCount(mask: Uint8Array): number {
  let count = 0
  for (let index = 0; index < mask.length; index++) {
    if ((mask[index] ?? 0) !== 0) count++
  }
  return count
}

/**
 * One asset's metric snapshot. Pixels are stored as full-canvas RGB and alpha
 * float grids so every metric matches the original numpy implementation.
 */
export class Asset {
  /** Source file path. */
  readonly path: string
  /** File basename. */
  readonly name: string
  /** Image width in pixels. */
  readonly w: number
  /** Image height in pixels. */
  readonly h: number
  /** File byte md5. */
  readonly md5: string
  /** Decoded RGBA pixel md5. */
  readonly md5Px: string
  /** Full-canvas RGB floats, or null when pixels were not kept. */
  readonly rgb: Float64Array | null
  /** Full-canvas alpha floats, or null when pixels were not kept. */
  readonly alpha: Float64Array | null
  /** Pixel count above the alpha threshold, or -1 when pixels were not kept. */
  readonly ink: number
  /** File size in bytes. */
  readonly bytes: number

  /**
   * Build an asset snapshot from already-decoded fields.
   * @param init - decoded asset fields.
   */
  constructor(init: AssetInit) {
    this.path = init.path
    this.name = init.name
    this.w = init.w
    this.h = init.h
    this.md5 = init.md5
    this.md5Px = init.md5Px
    this.rgb = init.rgb
    this.alpha = init.alpha
    this.ink = init.ink
    this.bytes = init.bytes
  }

  /**
   * Decode one asset file and compute its metrics.
   * @param path - image path.
   * @param keepPixels - retain RGB and alpha grids for pairwise comparison.
   * @returns the loaded asset.
   */
  static async load(path: string, keepPixels = true): Promise<Asset> {
    const rgba = await readPngRgba(path)
    const pixels = rgba.width * rgba.height
    let rgb: Float64Array | null = null
    let alpha: Float64Array | null = null
    let ink = -1
    if (keepPixels) {
      rgb = new Float64Array(pixels * 3)
      alpha = new Float64Array(pixels)
      ink = 0
      for (let index = 0; index < pixels; index++) {
        const source = index * 4
        rgb[index * 3] = rgba.data[source] ?? 0
        rgb[index * 3 + 1] = rgba.data[source + 1] ?? 0
        rgb[index * 3 + 2] = rgba.data[source + 2] ?? 0
        const value = rgba.data[source + 3] ?? 0
        alpha[index] = value
        if (value > ALPHA_TH) ink++
      }
    }
    const digest = createHash('md5').update(rgba.data).digest('hex')
    return new Asset({
      path,
      name: basename(path),
      w: rgba.width,
      h: rgba.height,
      bytes: statSync(path).size,
      md5: md5Of(path),
      md5Px: digest,
      rgb,
      alpha,
      ink,
    })
  }

  /** Width/height pair, matching the Python `size` property. */
  get size(): [number, number] {
    return [this.w, this.h]
  }

  /**
   * Return the RGB and alpha grids cropped to the alpha bounding box.
   * @returns the cropped grids and their dimensions.
   */
  cropped(): CroppedImage {
    if (this.rgb === null || this.alpha === null) {
      throw new Error('asset pixels are not loaded')
    }
    return cropToBbox(this.rgb, this.alpha, this.w, this.h)
  }

  /** Human-readable snapshot, matching the Python `__repr__`.
 * @returns result.
 */
  toString(): string {
    return `<Asset ${this.name} ${this.w}x${this.h} ink=${this.ink}>`
  }
}

/**
 * Load every PNG in a directory, sorted by filename.
 * @param assetsDir - directory to scan.
 * @param keepPixels - retain pixel grids.
 * @returns loaded assets in filename order.
 */
export async function loadAssets(assetsDir: string, keepPixels = true): Promise<Asset[]> {
  const names = readdirSync(assetsDir).sort()
  const out: Asset[] = []
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.png')) continue
    out.push(await Asset.load(resolve(assetsDir, name), keepPixels))
  }
  return out
}

/**
 * Crop RGB and alpha grids to the alpha > threshold bounding box.
 * @param rgb - full-canvas RGB floats.
 * @param alpha - full-canvas alpha floats.
 * @param width - canvas width.
 * @param height - canvas height.
 * @param th - alpha threshold.
 * @returns cropped grids; unchanged when there is no ink.
 */
export function cropToBbox(
  rgb: Float64Array,
  alpha: Float64Array,
  width: number,
  height: number,
  th = ALPHA_TH,
): CroppedImage {
  let y0 = height
  let y1 = -1
  let x0 = width
  let x1 = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((alpha[y * width + x] ?? 0) <= th) continue
      if (y < y0) y0 = y
      if (y > y1) y1 = y
      if (x < x0) x0 = x
      if (x > x1) x1 = x
    }
  }
  if (y1 < 0) return { rgb, alpha, width, height }
  const croppedWidth = x1 - x0 + 1
  const croppedHeight = y1 - y0 + 1
  const outRgb = new Float64Array(croppedWidth * croppedHeight * 3)
  const outAlpha = new Float64Array(croppedWidth * croppedHeight)
  for (let y = 0; y < croppedHeight; y++) {
    for (let x = 0; x < croppedWidth; x++) {
      const source = (y0 + y) * width + (x0 + x)
      const target = y * croppedWidth + x
      outRgb[target * 3] = rgb[source * 3] ?? 0
      outRgb[target * 3 + 1] = rgb[source * 3 + 1] ?? 0
      outRgb[target * 3 + 2] = rgb[source * 3 + 2] ?? 0
      outAlpha[target] = alpha[source] ?? 0
    }
  }
  return { rgb: outRgb, alpha: outAlpha, width: croppedWidth, height: croppedHeight }
}

/**
 * Alpha-mask IoU for two equal-length 0/1 masks.
 * @param maskA - first mask.
 * @param maskB - second mask.
 * @returns IoU in 0..1, or 0 for an empty union.
 */
export function iou(maskA: Uint8Array, maskB: Uint8Array): number {
  let union = 0
  let inter = 0
  for (let index = 0; index < maskA.length; index++) {
    const a = (maskA[index] ?? 0) !== 0
    const b = (maskB[index] ?? 0) !== 0
    if (a || b) union++
    if (a && b) inter++
  }
  if (union === 0) return 0.0
  return inter / union
}

/**
 * Mean RGB difference over an intersection mask (averaged across channels per pixel).
 * @param rgbA - RGB floats of the first crop.
 * @param rgbB - RGB floats of the second crop.
 * @param inter - 0/1 intersection mask.
 * @param count - number of set mask entries.
 * @returns the mean absolute channel difference.
 */
export function maskedMeanDiff(rgbA: Float64Array, rgbB: Float64Array, inter: Uint8Array, count: number): number {
  if (count === 0) return 0.0
  let total = 0
  for (let index = 0; index < inter.length; index++) {
    if ((inter[index] ?? 0) === 0) continue
    const offset = index * 3
    total += Math.abs((rgbA[offset] ?? 0) - (rgbB[offset] ?? 0))
    total += Math.abs((rgbA[offset + 1] ?? 0) - (rgbB[offset + 1] ?? 0))
    total += Math.abs((rgbA[offset + 2] ?? 0) - (rgbB[offset + 2] ?? 0))
  }
  return total / 3 / count
}

/** Build alpha > ALPHA_TH masks and their counts. */
function masksOf(alphaA: Float64Array, alphaB: Float64Array): { maskA: Uint8Array; maskB: Uint8Array } {
  const maskA = new Uint8Array(alphaA.length)
  const maskB = new Uint8Array(alphaB.length)
  for (let index = 0; index < alphaA.length; index++) {
    maskA[index] = (alphaA[index] ?? 0) > ALPHA_TH ? 1 : 0
    maskB[index] = (alphaB[index] ?? 0) > ALPHA_TH ? 1 : 0
  }
  return { maskA, maskB }
}

/**
 * Decide whether two same-size assets are the same graphic.
 * @param a - first asset.
 * @param b - second asset.
 * @param options - comparison thresholds.
 * @returns match metrics or null when the pair is not a hit.
 */
export function comparePair(a: Asset, b: Asset, options: ComparePairOptions = {}): PairCompareResult | null {
  const iouMin = options.iouMin ?? IOU_MIN
  const mdMax = options.mdMax ?? MD_MAX
  const inkMin = options.inkMin ?? INK_MIN
  if (a.w !== b.w || a.h !== b.h) {
    throw new Error('compare_pair 要求同尺寸；跨尺寸请用 compare_cross()')
  }
  const aCropped = options.crop === true ? a.cropped() : { rgb: a.rgb, alpha: a.alpha, width: a.w, height: a.h }
  const bCropped = options.crop === true ? b.cropped() : { rgb: b.rgb, alpha: b.alpha, width: b.w, height: b.h }
  if (aCropped.rgb === null || aCropped.alpha === null || bCropped.rgb === null || bCropped.alpha === null) {
    throw new Error('asset pixels are not loaded')
  }
  if (options.crop === true && (aCropped.width !== bCropped.width || aCropped.height !== bCropped.height)) {
    return null
  }
  const { maskA, maskB } = masksOf(aCropped.alpha, bCropped.alpha)
  const vIou = iou(maskA, maskB)
  if (vIou < iouMin) return null
  const inter = new Uint8Array(maskA.length)
  let nInter = 0
  for (let index = 0; index < maskA.length; index++) {
    if ((maskA[index] ?? 0) !== 0 && (maskB[index] ?? 0) !== 0) {
      inter[index] = 1
      nInter++
    }
  }
  const nMin = Math.min(maskCount(maskA), maskCount(maskB))
  if (nInter < 0.5 * nMin || nInter < inkMin) return null
  const md = maskedMeanDiff(aCropped.rgb, bCropped.rgb, inter, nInter)
  if (md >= mdMax) return null
  return { md: roundTo(md, 3), iou: roundTo(vIou, 3), inter_px: nInter }
}

/** Uint8 conversion for a float grid. */
function toUint8(values: Float64Array): Uint8Array {
  const out = new Uint8Array(values.length)
  for (let index = 0; index < values.length; index++) {
    const value = Math.trunc(values[index] ?? 0)
    out[index] = value < 0 ? 0 : value > 255 ? 255 : value
  }
  return out
}

/** Normalize one asset to a target size with independent RGB and alpha resizing. */
async function normalizeAsset(
  asset: Asset,
  targetWidth: number,
  targetHeight: number,
): Promise<{ rgb: Float64Array; alpha: Float64Array }> {
  if (asset.rgb === null || asset.alpha === null) throw new Error('asset pixels are not loaded')
  const resizedRgb = await resizeRawRgb(toUint8(asset.rgb), asset.w, asset.h, targetWidth, targetHeight)
  const resizedAlpha = await resizeRawAlpha(toUint8(asset.alpha), asset.w, asset.h, targetWidth, targetHeight)
  const rgb = new Float64Array(resizedRgb.length)
  for (let index = 0; index < resizedRgb.length; index++) rgb[index] = resizedRgb[index] ?? 0
  const alpha = new Float64Array(resizedAlpha.length)
  for (let index = 0; index < resizedAlpha.length; index++) alpha[index] = resizedAlpha[index] ?? 0
  return { rgb, alpha }
}

/**
 * Find cross-size candidate duplicates by normalizing both assets to the smaller size.
 * Output is only a candidate list; it cannot decide equivalence.
 * @param a - first asset.
 * @param b - second asset.
 * @param options - candidate thresholds.
 * @returns candidate metrics or null when the pair is not a candidate.
 */
export async function compareCross(
  a: Asset,
  b: Asset,
  options: CompareCrossOptions = {},
): Promise<CrossCompareResult | null> {
  const iouMin = options.iouMin ?? 0.90
  const mdMax = options.mdMax ?? MD_MAX_CROSS
  const inkMin = options.inkMin ?? INK_MIN_CROSS
  if (a.w === b.w && a.h === b.h) return null
  const useA = a.w * a.h <= b.w * b.h
  const targetWidth = useA ? a.w : b.w
  const targetHeight = useA ? a.h : b.h
  const na = await normalizeAsset(a, targetWidth, targetHeight)
  const nb = await normalizeAsset(b, targetWidth, targetHeight)
  const { maskA, maskB } = masksOf(na.alpha, nb.alpha)
  const vIou = iou(maskA, maskB)
  if (vIou < iouMin) return null
  const inter = new Uint8Array(maskA.length)
  let nInter = 0
  for (let index = 0; index < maskA.length; index++) {
    if ((maskA[index] ?? 0) !== 0 && (maskB[index] ?? 0) !== 0) {
      inter[index] = 1
      nInter++
    }
  }
  const nMin = Math.min(maskCount(maskA), maskCount(maskB))
  if (nInter < 0.4 * nMin || nInter < inkMin) return null
  const md = maskedMeanDiff(na.rgb, nb.rgb, inter, nInter)
  if (md >= mdMax) return null
  return {
    md: roundTo(md, 3),
    iou: roundTo(vIou, 3),
    size_a: [a.w, a.h],
    size_b: [b.w, b.h],
    inter_px: nInter,
  }
}

/**
 * Explain why an asset's mask metric is unreliable, or return null for a normal asset.
 * @param asset - asset to classify.
 * @param maxWidth - bbox width/height below which the asset is thin.
 * @param uniformStd - channel standard-deviation ceiling for uniform-color assets.
 * @returns the reason string, or null.
 */
export function degenerateReason(asset: Asset, maxWidth = 3, uniformStd = UNIFORM_STD): string | null {
  if (asset.alpha === null || asset.rgb === null) return null
  let count = 0
  let minX = asset.w
  let maxX = -1
  let minY = asset.h
  let maxY = -1
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let sumSqR = 0
  let sumSqG = 0
  let sumSqB = 0
  for (let y = 0; y < asset.h; y++) {
    for (let x = 0; x < asset.w; x++) {
      const index = y * asset.w + x
      if ((asset.alpha[index] ?? 0) <= ALPHA_TH) continue
      count++
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      const r = asset.rgb[index * 3] ?? 0
      const g = asset.rgb[index * 3 + 1] ?? 0
      const b = asset.rgb[index * 3 + 2] ?? 0
      sumR += r
      sumG += g
      sumB += b
      sumSqR += r * r
      sumSqG += g * g
      sumSqB += b * b
    }
  }
  if (count === 0) return `mask-empty(alpha 全 <= ${ALPHA_TH}，含低不透明度件)`
  const bw = maxX - minX + 1
  const bh = maxY - minY + 1
  if (bw < maxWidth || bh < maxWidth) return `thin(${bw}x${bh})`
  const stdOf = (sum: number, sumSq: number): number => {
    const mean = sum / count
    return Math.sqrt(Math.max(0, sumSq / count - mean * mean))
  }
  const maxStd = Math.max(stdOf(sumR, sumSqR), stdOf(sumG, sumSqG), stdOf(sumB, sumSqB))
  if (maxStd < uniformStd) return `uniform-color(std=${maxStd.toFixed(2)})`
  return null
}

/**
 * Boolean wrapper around {@link degenerateReason}.
 * @param asset - asset to classify.
 * @param maxWidth - thin-asset width/height floor.
 * @param uniformStd - uniform-color standard-deviation ceiling.
 * @returns true when the asset is degenerate.
 */
export function isDegenerate(asset: Asset, maxWidth = 3, uniformStd = UNIFORM_STD): boolean {
  return degenerateReason(asset, maxWidth, uniformStd) !== null
}

/**
 * Find 4-connected blobs of a 0/1 mask, sorted descending by tuple fields.
 * @param mask - row-major mask (width * height).
 * @param width - mask width.
 * @param height - mask height.
 * @param minArea - minimum blob pixel count.
 * @returns `[area, xmin, ymin, xmax, ymax]` tuples, largest first.
 */
export function findBlobs(mask: Uint8Array, width: number, height: number, minArea = 60): BlobTuple[] {
  const seen = new Uint8Array(mask.length)
  const out: BlobTuple[] = []
  const stack: number[] = []
  for (let y0 = 0; y0 < height; y0++) {
    for (let x0 = 0; x0 < width; x0++) {
      const start = y0 * width + x0
      if ((mask[start] ?? 0) === 0 || (seen[start] ?? 0) !== 0) continue
      seen[start] = 1
      stack.push(start)
      let area = 0
      let minX = x0
      let maxX = x0
      let minY = y0
      let maxY = y0
      while (stack.length > 0) {
        const current = stack.pop() ?? 0
        const y = Math.floor(current / width)
        const x = current % width
        area++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        const neighbors: Array<[number, number]> = [[y + 1, x], [y - 1, x], [y, x + 1], [y, x - 1]]
        for (const [ny, nx] of neighbors) {
          if (ny < 0 || ny >= height || nx < 0 || nx >= width) continue
          const index = ny * width + nx
          if ((mask[index] ?? 0) === 0 || (seen[index] ?? 0) !== 0) continue
          seen[index] = 1
          stack.push(index)
        }
      }
      if (area >= minArea) out.push([area, minX, minY, maxX, maxY])
    }
  }
  out.sort((a, b) => {
    for (let index = 0; index < 5; index++) {
      const diff = (b[index] ?? 0) - (a[index] ?? 0)
      if (diff !== 0) return diff
    }
    return 0
  })
  return out
}
