/**
 * UIUE document verifier: assemble a page from its manifest, diff against the
 * reference image at 32px block granularity, and run document health checks.
 * Converted from `uiue_verify.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/uiue-verify
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import sharp from 'sharp'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Fixed diff grid width and height in pixels. */
const BLOCK = 32
/** Per-block mean difference above which a block is a hot spot. */
const DIFF_THRESHOLD = 8

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/** One decoded RGB image (3 bytes per pixel). */
export interface RgbImage {
  width: number
  height: number
  data: Uint8Array
}

/** One decoded RGBA image (4 bytes per pixel). */
export interface RgbaImage {
  width: number
  height: number
  data: Uint8Array
}

/** One manifest element with resolved asset location attached. */
export interface ManifestElement extends JsonRecord {
  name?: string
  type?: string
  file?: string
  x?: number
  y?: number
  w?: number
  h?: number
  z?: number
  text?: string
  sem?: string
  base?: string
  dyn?: string
  src_layer?: string
  _abs?: string | null
  _base?: string | null
}

/** Parsed manifest document. */
export interface Manifest extends JsonRecord {
  screen?: string
  canvas?: { w?: number; h?: number }
  elements?: ManifestElement[]
  gate?: JsonRecord
  annotation_layer?: Array<{ mask?: unknown }>
}

/** One hot diff block. */
export interface DiffBlock {
  x: number
  y: number
  diff: number
  cover: string[]
  class: 'text-only' | 'real'
}

/** Partitioned diff statistics. */
export interface DiffStats {
  mean_all: number
  mean_text: number | null
  mean_struct: number | null
  mean_excl: number | null
  text_frac: number
  excl_frac: number
  exclude: number[][]
  resample: 'LANCZOS'
}

/** Result of assembling a page. */
export interface AssembleResult {
  image: RgbaImage
  skipped: ManifestElement[]
  missing: ManifestElement[]
  warnings: string[]
}

/** Error carrying a process-style exit code for script-style failures. */
export class ScriptExitError extends Error {
  /** Process exit code. */
  readonly exitCode: number

  /**
   * Create an exit-style error.
   * @param message - message written to output.
   * @param exitCode - process exit code.
   */
  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'ScriptExitError'
    this.exitCode = exitCode
  }
}

/** Model-facing description of the UIUE document verifier. */
export const description = 'Assemble UIUE page slices by manifest z-order, diff the composite against the '
  + 'reference image with block-level hot spots, partition residual metrics, and run document health checks.'

/** Operation parameters mirroring the original `uiue_verify.py` CLI flags. */
export const parameters = {
  pageDir: {
    type: 'string',
    required: true,
    description: 'Page directory containing manifest.json.',
  },
  uiRoot: {
    type: 'string',
    description: 'UI tree root; defaults to two directories above the page directory.',
  },
  expect: {
    type: 'string',
    description: 'Reference image name or path (default 效果图).',
  },
  out: {
    type: 'string',
    description: 'Output directory; defaults to <page>/_verify.',
  },
  font: {
    type: 'string',
    description: 'TTF font file used to render text: elements (optional).',
  },
  mode: {
    type: 'string',
    enum: ['assemble', 'diff', 'check', 'all'],
    description: 'Verification mode (default all).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a value is a JSON object record.
 * @param value - parameter.
 * @returns result.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a path exists as a regular file.
 * @param path - parameter.
 * @returns result.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists as a directory.
 * @param path - parameter.
 * @returns result.
 */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Join a path, discarding the base when the child is absolute (Python `os.path.join`).
 * @param base - parameter.
 * @param child - parameter.
 * @returns result.
 */
export function pyJoin(base: string, child: string): string {
  return isAbsolute(child) ? child : join(base, child)
}

/** Python-style truthiness for JSON values.
 * @param value - parameter.
 * @returns result.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python round-half-even rounding.
 * @param value - parameter.
 * @param digits - parameter.
 * @returns result.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const lower = Math.floor(scaled)
  const diff = scaled - lower
  if (Math.abs(diff - 0.5) < 1e-9) {
    const rounded = lower % 2 === 0 ? lower : lower + 1
    return rounded / factor
  }
  return Math.round(scaled) / factor
}

/** Format a number like Python `f"{value:.{digits}f}"`.
 * @param value - parameter.
 * @param digits - parameter.
 * @returns result.
 */
export function pyFixed(value: number, digits: number): string {
  return pyRound(value, digits).toFixed(digits)
}

/** Format a float like Python `str(float)`, preserving a trailing `.0` for integral values.
 * @param value - parameter.
 * @returns result.
 */
export function pyFloat(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/** Python `str()` for scalar and container values used in messages.
 * @param value - parameter.
 * @returns result.
 */
export function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyRepr(value)
}

/** Python `repr()` for scalar and container values.
 * @param value - parameter.
 * @returns result.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
    const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `'${escaped}'`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    return `{${entries.map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return String(value)
}

/** Python list repr for an array of values.
 * @param values - parameter.
 * @returns result.
 */
export function pyListRepr(values: readonly unknown[]): string {
  return `[${values.map(item => pyRepr(item)).join(', ')}]`
}

/** Format a local timestamp as `YYYY-MM-DD HH:MM:SS`.
 * @param date - parameter.
 * @returns result.
 */
export function formatTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Read and parse a JSON file, returning null on missing or unparseable input.
 * @param path - parameter.
 * @returns result.
 */
export function readJsonSafe(path: string): unknown {
  if (!isFile(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed
  } catch (_error) {
    // Unreadable or malformed JSON degrades to null for callers that probe optional artifacts.
    return null
  }
}

/** Write UTF-8 text, creating the parent directory when needed.
 * @param path - parameter.
 * @param content - parameter.
 */
export function writeTextFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

/** Extract a source file from a sharp raw buffer into an RGB image. */
function unpackRgb(data: Uint8Array, info: { width: number; height: number; channels: number }): RgbImage {
  const pixels = info.width * info.height
  const out = new Uint8Array(pixels * 3)
  const channels = info.channels
  for (let index = 0; index < pixels; index += 1) {
    const src = index * channels
    out[index * 3] = data[src] ?? 0
    out[index * 3 + 1] = data[src + (channels > 1 ? 1 : 0)] ?? 0
    out[index * 3 + 2] = data[src + (channels > 2 ? 2 : 0)] ?? 0
  }
  return { width: info.width, height: info.height, data: out }
}

/** Extract RGBA channels from a sharp raw buffer. */
function unpackRgba(data: Uint8Array, info: { width: number; height: number; channels: number }): RgbaImage {
  const pixels = info.width * info.height
  const out = new Uint8Array(pixels * 4)
  const channels = info.channels
  for (let index = 0; index < pixels; index += 1) {
    const src = index * channels
    out[index * 4] = data[src] ?? 0
    out[index * 4 + 1] = data[src + (channels > 1 ? 1 : 0)] ?? 0
    out[index * 4 + 2] = data[src + (channels > 2 ? 2 : 0)] ?? 0
    out[index * 4 + 3] = data[src + (channels > 3 ? 3 : 0)] ?? 255
  }
  return { width: info.width, height: info.height, data: out }
}

/**
 * Decode an image to RGB using the same channel-dropping semantics as Pillow `convert("RGB")`.
 * @param path - image file path.
 * @returns decoded RGB image.
 */
export async function readRgbImage(path: string): Promise<RgbImage> {
  const { data, info } = await sharp(path).ensureAlpha().toColourspace('srgb').raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgb(data, info)
}

/**
 * Decode an image to RGBA, ensuring an alpha channel exists.
 * @param path - image file path.
 * @returns decoded RGBA image.
 */
export async function readRgbaImage(path: string): Promise<RgbaImage> {
  const { data, info } = await sharp(path).ensureAlpha().toColourspace('srgb').raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgba(data, info)
}

/**
 * Decode an image and resize it to the requested dimensions with Lanczos resampling.
 * @param path - image file path.
 * @param width - target width.
 * @param height - target height.
 * @returns resized RGBA image.
 */
export async function readRgbaImageResized(path: string, width: number, height: number): Promise<RgbaImage> {
  const targetWidth = Math.max(1, Math.trunc(width))
  const targetHeight = Math.max(1, Math.trunc(height))
  const { data, info } = await sharp(path).ensureAlpha().toColourspace('srgb')
    .resize(targetWidth, targetHeight, { fit: 'fill', kernel: 'lanczos3' })
    .raw().toBuffer({ resolveWithObject: true })
  return unpackRgba(data, info)
}

/**
 * Resize an in-memory RGBA image with Lanczos resampling.
 * @param image - source RGBA image.
 * @param width - target width.
 * @param height - target height.
 * @returns resized RGBA image.
 */
export async function resizeRgbaImage(image: RgbaImage, width: number, height: number): Promise<RgbaImage> {
  const targetWidth = Math.max(1, Math.trunc(width))
  const targetHeight = Math.max(1, Math.trunc(height))
  const { data, info } = await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 4 },
  }).resize(targetWidth, targetHeight, { fit: 'fill', kernel: 'lanczos3' }).raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgba(data, info)
}

/**
 * Resize an in-memory RGB image with Lanczos resampling.
 * @param image - source RGB image.
 * @param width - target width.
 * @param height - target height.
 * @returns resized RGB image.
 */
export async function resizeRgbImage(image: RgbImage, width: number, height: number): Promise<RgbImage> {
  const { data, info } = await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 3 },
  }).resize(Math.max(1, Math.trunc(width)), Math.max(1, Math.trunc(height)), {
    fit: 'fill',
    kernel: 'lanczos3',
  }).raw().toBuffer({ resolveWithObject: true })
  return unpackRgb(data, info)
}

/**
 * Write an RGB image as PNG.
 * @param path - output file path.
 * @param image - RGB image data.
 */
export async function writeRgbPng(path: string, image: RgbImage): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 3 },
  }).png().toFile(path)
}

/**
 * Write an RGBA image as PNG.
 * @param path - output file path.
 * @param image - RGBA image data.
 */
export async function writeRgbaPng(path: string, image: RgbaImage): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 4 },
  }).png().toFile(path)
}

/**
 * Alpha-composite a source RGBA image onto a destination RGBA image at an offset.
 * @param destination - mutated destination image.
 * @param source - source RGBA image.
 * @param offsetX - horizontal offset in destination pixels.
 * @param offsetY - vertical offset in destination pixels.
 */
export function alphaCompositeRgba(
  destination: RgbaImage,
  source: RgbaImage,
  offsetX: number,
  offsetY: number,
): void {
  for (let sy = 0; sy < source.height; sy += 1) {
    const dy = offsetY + sy
    if (dy < 0 || dy >= destination.height) continue
    for (let sx = 0; sx < source.width; sx += 1) {
      const dx = offsetX + sx
      if (dx < 0 || dx >= destination.width) continue
      const si = (sy * source.width + sx) * 4
      const di = (dy * destination.width + dx) * 4
      const sa = (source.data[si + 3] ?? 0) / 255
      const da = (destination.data[di + 3] ?? 0) / 255
      const outA = sa + da * (1 - sa)
      if (outA <= 0) {
        destination.data[di] = 0
        destination.data[di + 1] = 0
        destination.data[di + 2] = 0
        destination.data[di + 3] = 0
        continue
      }
      for (let channel = 0; channel < 3; channel += 1) {
        const value = ((source.data[si + channel] ?? 0) * sa
          + (destination.data[di + channel] ?? 0) * da * (1 - sa)) / outA
        destination.data[di + channel] = Math.max(0, Math.min(255, Math.round(value)))
      }
      destination.data[di + 3] = Math.max(0, Math.min(255, Math.round(outA * 255)))
    }
  }
}

/**
 * Resolve a manifest `file` path against the page directory and then the UI root.
 * @param rel - manifest file value.
 * @param pageDir - page directory.
 * @param uiRoot - UI tree root.
 * @returns resolved absolute path and which base matched.
 */
export function resolveAsset(rel: string, pageDir: string, uiRoot: string): { path: string | null; base: string | null } {
  if (isAbsolute(rel)) {
    return existsSync(rel) ? { path: rel, base: 'page_dir' } : { path: null, base: null }
  }
  const candidates: string[] = []
  if (pageDir) candidates.push(join(pageDir, rel))
  if (uiRoot) candidates.push(join(uiRoot, rel))
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const first = candidates[0] ?? candidate
      const base = relative(first, candidate).startsWith('..') ? 'ui_root' : 'page_dir'
      return { path: candidate, base }
    }
  }
  return { path: null, base: null }
}

/**
 * Load a page manifest and attach resolved asset paths to each element.
 * @param pageDir - page directory.
 * @param uiRoot - UI tree root.
 * @returns parsed manifest and its element list.
 */
export function loadManifest(pageDir: string, uiRoot: string): { manifest: Manifest; elements: ManifestElement[] } {
  const manifestPath = join(pageDir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new ScriptExitError(`[ERR] 找不到 ${manifestPath}`)
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!isRecord(parsed)) throw new ScriptExitError(`[ERR] manifest.json 根节点不是对象：${manifestPath}`)
  const manifest = parsed as Manifest
  const elements = Array.isArray(manifest.elements) ? manifest.elements : []
  manifest.elements = elements
  for (const element of elements) {
    const file = typeof element.file === 'string' ? element.file : ''
    if (file && !file.startsWith('text:')) {
      const resolved = resolveAsset(file, pageDir, uiRoot)
      element._abs = resolved.path
      element._base = resolved.base
    } else {
      element._abs = null
      element._base = file.startsWith('text:') ? 'text' : null
    }
  }
  return { manifest, elements }
}

/** Create a blank opaque-black RGBA canvas. */
function createCanvas(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4)
  for (let index = 3; index < data.length; index += 4) data[index] = 255
  return { width, height, data }
}

/**
 * Assemble element slices in manifest z-order onto an opaque canvas.
 * @param elements - manifest elements with resolved asset paths.
 * @param canvas - canvas dimensions (default 1024x600).
 * @returns composite image, skipped text elements, missing elements, and warning lines.
 */
export async function assemble(
  elements: readonly ManifestElement[],
  canvas: { width: number; height: number } = { width: 1024, height: 600 },
): Promise<AssembleResult> {
  const image = createCanvas(canvas.width, canvas.height)
  const skipped: ManifestElement[] = []
  const missing: ManifestElement[] = []
  const warnings: string[] = []
  const ordered = [...elements].sort((a, b) => Number(a.z ?? 0) - Number(b.z ?? 0))
  for (const element of ordered) {
    const file = typeof element.file === 'string' ? element.file : ''
    if (!file || file.startsWith('text:')) {
      skipped.push(element)
      continue
    }
    if (!element._abs) {
      missing.push(element)
      continue
    }
    let tile: RgbaImage
    try {
      const w = Number(element.w ?? 0)
      const h = Number(element.h ?? 0)
      tile = await readRgbaImageResized(element._abs, Math.max(w, 1), Math.max(h, 1))
    } catch (error) {
      missing.push(element)
      warnings.push(`[WARN] 打开失败 ${element._abs}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const x = Number(element.x ?? 0)
    const y = Number(element.y ?? 0)
    alphaCompositeRgba(image, tile, Math.max(x, 0), Math.max(y, 0))
  }
  return { image, skipped, missing, warnings }
}

/**
 * Approximate text-element rendering in white at each element's declared position.
 * Uses sharp's Pango text input with the provided font file; failures leave the image unchanged.
 * @param image - composite canvas, mutated in place.
 * @param texts - text elements to render.
 * @param fontPath - TTF font file (empty skips rendering).
 * @returns the same canvas.
 */
export async function renderTexts(
  image: RgbaImage,
  texts: readonly ManifestElement[],
  fontPath: string | null | undefined,
): Promise<RgbaImage> {
  if (!fontPath) return image
  for (const element of texts) {
    const file = typeof element.file === 'string' ? element.file : ''
    const text = file.slice(5)
    const x = Number(element.x ?? 0)
    const y = Number(element.y ?? 0)
    const h = Number(element.h ?? 0)
    const size = Math.max(Math.trunc(h / 0.72), 8)
    try {
      const { data, info } = await sharp({
        text: { text, font: `sans ${size}`, fontfile: fontPath, dpi: 72, rgba: true },
      }).raw().toBuffer({ resolveWithObject: true })
      const layer: RgbaImage = { width: info.width, height: info.height, data: new Uint8Array(info.width * info.height * 4) }
      for (let index = 0; index < info.width * info.height; index += 1) {
        const alpha = data[index * info.channels + (info.channels - 1)] ?? 0
        layer.data[index * 4] = 255
        layer.data[index * 4 + 1] = 255
        layer.data[index * 4 + 2] = 255
        layer.data[index * 4 + 3] = alpha
      }
      alphaCompositeRgba(image, layer, x, y)
    } catch (_error) {
      // A missing or unreadable font behaves like Pillow's font load failure: stop rendering.
      return image
    }
  }
  return image
}

/** Convert a composite RGBA image to flat RGB (dropping alpha).
 * @param image - parameter.
 * @returns result.
 */
export function rgbaToRgb(image: RgbaImage): RgbImage {
  const data = new Uint8Array(image.width * image.height * 3)
  for (let index = 0; index < image.width * image.height; index += 1) {
    data[index * 3] = image.data[index * 4] ?? 0
    data[index * 3 + 1] = image.data[index * 4 + 1] ?? 0
    data[index * 3 + 2] = image.data[index * 4 + 2] ?? 0
  }
  return { width: image.width, height: image.height, data }
}

/** Normalize exclusion rectangles to integer 4-tuples. */
function normalizeExclude(raw: readonly unknown[]): number[][] {
  const out: number[][] = []
  for (const row of raw) {
    if (Array.isArray(row) && row.length === 4) {
      out.push(row.map(value => Math.trunc(Number(value))))
    }
  }
  return out
}

/**
 * Compute block-level diff, hot blocks, a heat map, and partitioned residual statistics.
 * @param composite - assembled RGBA composite.
 * @param expect - reference RGB image.
 * @param elements - manifest elements.
 * @param exclude - excluded rectangles `[x0, y0, x1, y1]`.
 * @returns overall mean error, hot blocks, heat map, and statistics.
 */
export async function diffBlocks(
  composite: RgbaImage,
  expect: RgbImage,
  elements: readonly ManifestElement[],
  exclude: readonly unknown[] = [],
): Promise<{ meanAll: number; blocks: DiffBlock[]; heat: RgbImage; stats: DiffStats }> {
  const width = composite.width
  const height = composite.height
  const a = rgbaToRgb(composite)
  const b = expect.width === width && expect.height === height
    ? expect
    : await resizeRgbImage(expect, width, height)
  const heatWidth = Math.floor(width / BLOCK) + 1
  const heatHeight = Math.floor(height / BLOCK) + 1
  const heatData = new Uint8Array(heatWidth * heatHeight * 3)

  const textBoxes = elements
    .filter((e) => {
      const file = typeof e.file === 'string' ? e.file : ''
      return file.startsWith('text:') || !file
    })
    .map(e => [Number(e.x ?? 0), Number(e.y ?? 0), Number(e.x ?? 0) + Number(e.w ?? 0), Number(e.y ?? 0) + Number(e.h ?? 0)] as const)
  const allBoxes = elements.map(e => [
    e.name === undefined ? '?' : pyText(e.name),
    [Number(e.x ?? 0), Number(e.y ?? 0), Number(e.x ?? 0) + Number(e.w ?? 0), Number(e.y ?? 0) + Number(e.h ?? 0)] as const,
  ] as const)
  const exclBoxes = normalizeExclude(exclude)

  const blocks: DiffBlock[] = []
  let total = 0
  let count = 0
  let textTotal = 0
  let textCount = 0
  let structTotal = 0
  let structCount = 0
  let exclTotal = 0
  let exclCount = 0
  for (let by = 0; by < height; by += BLOCK) {
    for (let bx = 0; bx < width; bx += BLOCK) {
      let sum = 0
      let n = 0
      const yEnd = Math.min(by + BLOCK, height)
      const xEnd = Math.min(bx + BLOCK, width)
      for (let yy = by; yy < yEnd; yy += 2) {
        for (let xx = bx; xx < xEnd; xx += 2) {
          const ai = (yy * width + xx) * 3
          const dd = Math.abs((a.data[ai] ?? 0) - (b.data[ai] ?? 0))
            + Math.abs((a.data[ai + 1] ?? 0) - (b.data[ai + 1] ?? 0))
            + Math.abs((a.data[ai + 2] ?? 0) - (b.data[ai + 2] ?? 0))
          sum += dd
          n += 3
          if (textBoxes.some(([tx1, ty1, tx2, ty2]) => tx1 <= xx && xx < tx2 && ty1 <= yy && yy < ty2)) {
            textTotal += dd
            textCount += 3
          } else if (exclBoxes.some((row) => {
            const [ex1, ey1, ex2, ey2] = [row[0] ?? 0, row[1] ?? 0, row[2] ?? 0, row[3] ?? 0]
            return ex1 <= xx && xx < ex2 && ey1 <= yy && yy < ey2
          })) {
            exclTotal += dd
            exclCount += 3
          } else {
            structTotal += dd
            structCount += 3
          }
        }
      }
      const d = sum / Math.max(n, 1)
      total += sum
      count += n
      const cx = bx + Math.floor(BLOCK / 2)
      const cy = by + Math.floor(BLOCK / 2)
      if (d > DIFF_THRESHOLD) {
        const cover = allBoxes
          .filter(([, [x1, y1, x2, y2]]) => x1 <= cx && cx < x2 && y1 <= cy && cy < y2)
          .map(([name]) => name)
        const inText = textBoxes.some(([tx1, ty1, tx2, ty2]) => tx1 <= cx && cx < tx2 && ty1 <= cy && cy < ty2)
        blocks.push({
          x: bx,
          y: by,
          diff: pyRound(d, 1),
          cover: cover.slice(0, 8),
          class: inText && d < 40 ? 'text-only' : 'real',
        })
        const gx = Math.floor(bx / BLOCK)
        const gy = Math.floor(by / BLOCK)
        const value = Math.min(255, Math.trunc(d * 4))
        const hi = (gy * heatWidth + gx) * 3
        heatData[hi] = value
        heatData[hi + 1] = value
        heatData[hi + 2] = value
      }
    }
  }
  const meanAll = total / Math.max(count, 1)
  const stats: DiffStats = {
    mean_all: pyRound(meanAll, 4),
    mean_text: textCount ? pyRound(textTotal / textCount, 4) : null,
    mean_struct: structCount && structCount >= 0.05 * Math.max(count, 1)
      ? pyRound(structTotal / structCount, 4)
      : null,
    mean_excl: exclCount ? pyRound(exclTotal / exclCount, 4) : null,
    text_frac: pyRound(textCount / Math.max(count, 1), 4),
    excl_frac: pyRound(exclCount / Math.max(count, 1), 4),
    exclude: exclBoxes,
    resample: 'LANCZOS',
  }
  const heat = await sharp(Buffer.from(heatData), {
    raw: { width: heatWidth, height: heatHeight, channels: 3 },
  }).resize(width, height, { fit: 'fill', kernel: 'cubic' }).raw()
    .toBuffer({ resolveWithObject: true }).then(result => unpackRgb(result.data, result.info))
  return { meanAll, blocks, heat, stats }
}

/**
 * Run document health checks against manifest elements.
 * @param manifest - parsed manifest.
 * @param elements - manifest elements with resolved paths.
 * @returns list of issue descriptions in check order.
 * @param _pageDir - parameter.
 * @param _uiRoot - parameter.
 */
export async function healthCheck(
  manifest: Manifest,
  elements: readonly ManifestElement[],
  _pageDir: string,
  _uiRoot: string,
): Promise<string[]> {
  const issues: string[] = []
  const names = new Map<string, unknown[]>()
  for (const element of elements) {
    const name = element.name === undefined ? '?' : pyText(element.name)
    const list = names.get(name)
    if (list === undefined) names.set(name, [element.z])
    else list.push(element.z)
  }
  for (const [name, zs] of names) {
    if (zs.length > 1) {
      issues.push(`[重名] 元素名「${name}」出现 ${zs.length} 次（z=${pyListRepr(zs)}）——`
        + 'LVGL 组件名必须页内唯一，下游需改名或加后缀')
    }
  }
  const fileOf = (element: ManifestElement): string => (typeof element.file === 'string' ? element.file : '')
  const broken = elements.filter(e => fileOf(e) && !fileOf(e).startsWith('text:') && !e._abs)
  for (const element of broken) {
    issues.push(`[断链] z${pyText(element.z)} 「${pyText(element.name)}」 file=${pyText(element.file)} `
      + '页面目录与 ui 根目录均解析失败')
  }
  for (const element of elements) {
    const file = fileOf(element)
    if (file && !file.startsWith('text:') && element._abs) {
      try {
        const meta = await sharp(element._abs).metadata()
        const ew = Number(element.w ?? 0)
        const eh = Number(element.h ?? 0)
        const actualWidth = meta.width ?? 0
        const actualHeight = meta.height ?? 0
        const ok1 = actualWidth === ew && actualHeight === eh
        const ok2 = Math.abs(actualWidth - 2 * ew) <= 1 && Math.abs(actualHeight - 2 * eh) <= 1
        if (!ok1 && !ok2) {
          issues.push(`[尺寸] z${pyText(element.z)} 「${pyText(element.name)}」 声明 ${ew}x${eh}，`
            + `实际 ${actualWidth}x${actualHeight}（非 1x/2x 对应）`)
        }
      } catch (_error) {
        // Unreadable images are reported by the broken-link check instead.
        void _error
      }
    }
  }
  const canvas = isRecord(manifest.canvas) ? manifest.canvas : {}
  let cw = Math.trunc(Number(canvas.w ?? 0)) || 0
  let ch = Math.trunc(Number(canvas.h ?? 0)) || 0
  if (!cw || !ch) {
    cw = 1024
    ch = 600
  }
  for (const element of elements) {
    const x = Number(element.x ?? 0)
    const y = Number(element.y ?? 0)
    const w = Number(element.w ?? 0)
    const h = Number(element.h ?? 0)
    if (x < 0 || y < 0 || x + w > cw || y + h > ch) {
      issues.push(`[越界] z${pyText(element.z)} 「${pyText(element.name)}」 (${x},${y}) ${w}x${h} 超出 ${cw}x${ch}`)
    }
  }
  const zs = elements.map(e => Number(e.z ?? 0)).sort((left, right) => left - right)
  if (zs.length > 0 && (zs[0] !== 1 || new Set(zs).size !== zs.length)) {
    issues.push(`[z序] z 序首项=${pyText(zs[0])}（应为1）或存在重复 z 值`)
  }
  return issues
}

/** Split captured output into non-empty original lines (leading spaces preserved). */
function nonEmptyLines(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  return trimmed.split(/\r\n|\r|\n/).filter(line => line.trim().length > 0)
}

/**
 * Run the UIUE verifier.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report output, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const mode = args.mode ?? 'all'
  const expectArg = args.expect ?? '效果图'
  const pageDir = resolve(ctx.cwd, args.pageDir)
  const uiRoot = args.uiRoot ? resolve(ctx.cwd, args.uiRoot) : resolve(pageDir, '..', '..')
  const outDir = args.out ? resolve(ctx.cwd, args.out) : join(pageDir, '_verify')
  mkdirSync(outDir, { recursive: true })
  const warnings: string[] = []
  try {
    const { manifest, elements } = loadManifest(pageDir, uiRoot)
    const expectPath = expectArg === '拼装图' || expectArg === '效果图'
      ? join(pageDir, `${expectArg}.png`)
      : resolve(ctx.cwd, expectArg)
    if (!existsSync(expectPath)) {
      return { exitCode: 1, output: `[ERR] 参照图不存在：${expectPath}` }
    }
    const expect = await readRgbImage(expectPath)
    const exclude: unknown[] = []
    if (isRecord(manifest.gate) && Array.isArray(manifest.gate.exclude)) {
      exclude.push(...manifest.gate.exclude)
    }
    if (Array.isArray(manifest.annotation_layer)) {
      for (const ann of manifest.annotation_layer) {
        if (isRecord(ann) && ann.mask) exclude.push(ann.mask)
      }
    }

    const screen = typeof manifest.screen === 'string'
      ? manifest.screen
      : (manifest.screen === undefined || manifest.screen === null ? basename(pageDir) : String(manifest.screen))
    const lines: string[] = [
      `# UIUE 文档验证报告 — ${screen}`,
      '',
      `- 页面目录：\`${pageDir}\``,
      `- 参照图：\`${expectPath}\``,
      `- 元素数：${elements.length}`,
      '',
    ]

    const issues = await healthCheck(manifest, elements, pageDir, uiRoot)
    const nBase = elements.filter(e => e._base === 'ui_root').length
    const nPage = elements.filter(e => e._base === 'page_dir').length
    const brokenCount = elements.filter((e) => {
      const file = typeof e.file === 'string' ? e.file : ''
      return e._base !== 'ui_root' && e._base !== 'page_dir' && file && !file.startsWith('text:')
    }).length
    lines.push(
      '## 一、路径基准',
      '',
      `- 相对 ui 根目录解析命中：${nBase} 个元素`,
      `- 相对页面目录解析命中：${nPage} 个元素`,
      `- 断链：${brokenCount} 个元素`,
      '',
    )
    if (nPage === 0 && nBase > 0) {
      lines.push('> ⚠ manifest 的 file 路径全部以 ui 根目录为基准；页面目录内解析不到。'
        + '下游若按页面目录解析将全部断链——建议统一改写为页面目录相对路径，'
        + '或在 manifest 顶层显式声明 `"path_root": "ui"`。', '')
    }
    lines.push('## 二、健康检查', '')
    if (issues.length > 0) {
      lines.push(`共 ${issues.length} 项：`, '', ...issues.map(issue => `- ${issue}`))
    } else {
      lines.push('全部通过 ✅')
    }
    lines.push('')

    let meanAll: number | null = null
    let blocks: DiffBlock[] = []
    let stats: DiffStats | null = null
    const heatPath = join(outDir, 'diff_heat.png')
    if (mode === 'assemble' || mode === 'all') {
      const assembled = await assemble(elements)
      warnings.push(...assembled.warnings)
      const compPath = join(outDir, 'composite.png')
      await writeRgbPng(compPath, rgbaToRgb(assembled.image))
      lines.push(
        '## 三、拼装',
        '',
        `- composite：\`${compPath}\``,
        `- 文本元素（未渲染）：${assembled.skipped.length} 个`,
        `- 拼装缺失（断链/打不开）：${assembled.missing.length} 个`,
        '',
      )
    }
    if (mode === 'diff' || mode === 'all') {
      const assembled = await assemble(elements)
      warnings.push(...assembled.warnings)
      const composite = await renderTexts(assembled.image, assembled.skipped, args.font ?? null)
      const diff = await diffBlocks(composite, expect, elements, exclude)
      meanAll = diff.meanAll
      blocks = diff.blocks
      stats = diff.stats
      const diffStats = diff.stats
      const diffBlocksList = diff.blocks
      await writeRgbPng(heatPath, diff.heat)
      const real = diffBlocksList.filter(block => block.class === 'real')
      const structS = diffStats.mean_struct !== null
        ? `**${pyFixed(diffStats.mean_struct, 3)}/255**（验收 ≤2）`
        : '—（结构区样本 <5%，该屏几乎全为 text: 元素）'
      const textS = diffStats.mean_text !== null
        ? `${pyFixed(diffStats.mean_text, 3)}/255（单列报数，不设线）`
        : '—（无 text: 元素：文字以设计切片交付，已计入结构区）'
      const exclS = diffStats.mean_excl !== null
        ? ` · 排除区 ${diffStats.exclude.length} 块 ${pyFixed(diffStats.mean_excl, 3)}/255`
          + `（${pyFixed(diffStats.excl_frac * 100, 2)}% 面积，批注层/冗余区，§8.24 不计验收）`
        : ''
      lines.push(
        '## 四、差异定位（composite vs 参照图）',
        '',
        `- 整体 mean_abs_diff：**${pyFixed(diff.meanAll, 3)}/255**`,
        `- **分区（§8.11）**：结构区 ${structS} · 文字区 ${textS} · `
          + `文字区面积占比 ${pyFixed(diffStats.text_frac * 100, 2)}%${exclS}`,
        `- 热区块（>${DIFF_THRESHOLD}/255）：${diffBlocksList.length} 块，`
          + `其中真实差异 ${real.length} 块、文本预期差异 ${diffBlocksList.length - real.length} 块`,
        `- 拼装重采样：@2x→1x \`${diffStats.resample}\``
          + '（**该指标对滤波器敏感**，同屏换滤波器实测摆动 0.6–0.8/255，见 SKILL.md §8.25）',
        `- 热区图：\`${heatPath}\``,
        '',
      )
      if (real.length > 0) {
        lines.push('| 块坐标 | diff | 覆盖元素 |', '|---|---|---|')
        const sorted = [...real].sort((left, right) => right.diff - left.diff).slice(0, 60)
        for (const block of sorted) {
          lines.push(`| (${block.x},${block.y}) | ${pyFloat(block.diff)} | ${block.cover.join(', ') || '—'} |`)
        }
        lines.push('')
      }
    }

    const reportPath = join(outDir, 'report.md')
    const blocksPath = join(outDir, 'blocks.json')
    writeFileSync(reportPath, lines.join('\n'), 'utf8')
    writeFileSync(blocksPath, JSON.stringify({
      mean: mode === 'diff' || mode === 'all' ? meanAll : null,
      stats: mode === 'diff' || mode === 'all' ? stats : null,
      blocks: mode === 'diff' || mode === 'all' ? blocks : [],
    }, null, 1), 'utf8')
    const outputLines = [...warnings, ...lines, '', `[DONE] 报告 → ${reportPath}`]
    return {
      exitCode: 0,
      output: outputLines.join('\n'),
      data: {
        mean: mode === 'diff' || mode === 'all' ? meanAll : null,
        stats: mode === 'diff' || mode === 'all' ? stats : null,
        blocks: mode === 'diff' || mode === 'all' ? blocks : [],
        report: reportPath,
      },
    }
  } catch (error) {
    if (error instanceof ScriptExitError) {
      return { exitCode: error.exitCode, output: [...warnings, error.message].join('\n') }
    }
    return {
      exitCode: 1,
      output: [...warnings, `[ERR] uiue_verify 异常: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`].join('\n'),
    }
  }
}

/** Trailing non-empty lines for wrapper summaries.
 * @param output - parameter.
 * @param limit - parameter.
 * @returns result.
 */
export function tailLines(output: string, limit: number): string[] {
  const lines = nonEmptyLines(output)
  return limit >= 0 ? lines.slice(-limit) : lines
}
