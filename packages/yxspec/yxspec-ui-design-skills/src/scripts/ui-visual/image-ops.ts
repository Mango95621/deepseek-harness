/**
 * Pillow-compatible raster operations for the converted UI scripts: sharp
 * decoding and PNG encoding plus Pillow-equivalent premultiplied bicubic
 * resampling, alpha-dropping paste, rectangle outlines, and Pango text labels.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-visual/image-ops
 */

import { existsSync } from 'node:fs'
import sharp from 'sharp'
import { pyJoin } from './py-compat.ts'

/** One decoded RGB image, three bytes per pixel. */
export interface RgbImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major RGB bytes. */
  data: Uint8Array
}

/** One decoded RGBA image, four bytes per pixel. */
export interface RgbaImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major RGBA bytes. */
  data: Uint8Array
}

/** One 8-bit RGB color. */
export type RgbColor = [number, number, number]

/** Rendered text coverage mask. */
export interface TextMask {
  /** Mask width in pixels. */
  width: number
  /** Mask height in pixels. */
  height: number
  /** Row-major 8-bit coverage values. */
  alpha: Uint8Array
}

/** Cache of rendered text masks keyed by label text. */
export type TextMaskCache = Map<string, TextMask | null>

/**
 * Parse a `#RGB` or `#RRGGBB` hex color.
 * @param color - CSS hex color text.
 * @returns the red, green, and blue channels.
 */
export function parseHexColor(color: string): RgbColor {
  const hex = color.startsWith('#') ? color.slice(1) : color
  const full = hex.length === 3
    ? hex.split('').map(char => `${char}${char}`).join('')
    : hex
  if (!/^[0-9A-Fa-f]{6}$/.test(full)) throw new Error(`invalid hex color: ${color}`)
  const value = Number.parseInt(full, 16)
  return [(value >> 16) & 0xFF, (value >> 8) & 0xFF, value & 0xFF]
}

/** Clamp a resampled channel to Pillow's rounded 8-bit range. */
function clip8(value: number): number {
  if (value <= 0) return 0
  if (value >= 255) return 255
  return Math.trunc(value + 0.5)
}

/** Pillow's bicubic filter kernel with a = -0.5. */
function bicubic(x: number): number {
  const a = -0.5
  const t = x < 0 ? -x : x
  if (t < 1) return ((a + 2) * t - (a + 3)) * t * t + 1
  if (t < 2) return (((a * t - 5 * a) * t + 8 * a) * t - 4 * a)
  return 0
}

/** Precomputed source range and normalized weights for one output coordinate. */
interface FilterCoeff {
  /** First source coordinate. */
  start: number
  /** Normalized weights for consecutive source coordinates. */
  weights: number[]
}

/** Compute Pillow's bicubic coefficients for one axis. */
function precomputeCoeffs(inSize: number, outSize: number): FilterCoeff[] {
  const scale = inSize / outSize
  const filterScale = Math.max(scale, 1)
  const support = 2 * filterScale
  const ss = 1 / filterScale
  const result: FilterCoeff[] = []
  for (let out = 0; out < outSize; out += 1) {
    const center = (out + 0.5) * scale
    const start = Math.max(0, Math.trunc(center - support + 0.5))
    const end = Math.min(inSize, Math.trunc(center + support + 0.5))
    const weights: number[] = []
    let total = 0
    for (let source = start; source < end; source += 1) {
      const weight = bicubic((source - center + 0.5) * ss)
      weights.push(weight)
      total += weight
    }
    for (let index = 0; index < weights.length; index += 1) {
      weights[index] = (weights[index] ?? 0) / total
    }
    result.push({ start, weights })
  }
  return result
}

/**
 * Resize interleaved 8-bit channels with Pillow's default bicubic filter.
 * The intermediate horizontal pass is rounded to 8 bits like Pillow's two-pass resample.
 * @param data - row-major source bytes.
 * @param width - source width in pixels.
 * @param height - source height in pixels.
 * @param channels - bytes per pixel.
 * @param outWidth - target width in pixels.
 * @param outHeight - target height in pixels.
 * @returns row-major resized bytes.
 */
export function resampleBicubic(
  data: Uint8Array,
  width: number,
  height: number,
  channels: number,
  outWidth: number,
  outHeight: number,
): Uint8Array {
  if (width === outWidth && height === outHeight) return new Uint8Array(data)
  const coeffX = precomputeCoeffs(width, outWidth)
  const coeffY = precomputeCoeffs(height, outHeight)
  const horizontal = new Uint8Array(outWidth * height * channels)
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * width * channels
    const outRowBase = y * outWidth * channels
    for (let outX = 0; outX < outWidth; outX += 1) {
      const coeff = coeffX[outX]
      if (coeff === undefined) continue
      for (let channel = 0; channel < channels; channel += 1) {
        let sum = 0
        for (let index = 0; index < coeff.weights.length; index += 1) {
          const weight = coeff.weights[index] ?? 0
          const source = (rowBase + (coeff.start + index) * channels) + channel
          sum += (data[source] ?? 0) * weight
        }
        horizontal[outRowBase + outX * channels + channel] = clip8(sum)
      }
    }
  }
  const output = new Uint8Array(outWidth * outHeight * channels)
  for (let outY = 0; outY < outHeight; outY += 1) {
    const coeff = coeffY[outY]
    if (coeff === undefined) continue
    const outRowBase = outY * outWidth * channels
    for (let x = 0; x < outWidth; x += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        let sum = 0
        for (let index = 0; index < coeff.weights.length; index += 1) {
          const weight = coeff.weights[index] ?? 0
          const source = ((coeff.start + index) * outWidth + x) * channels + channel
          sum += (horizontal[source] ?? 0) * weight
        }
        output[outRowBase + x * channels + channel] = clip8(sum)
      }
    }
  }
  return output
}

/**
 * Decode any sharp-readable image to RGBA with sRGB channels.
 * @param path - image file path.
 * @returns the decoded RGBA image.
 */
export async function decodeRgba(path: string): Promise<RgbaImage> {
  const { data, info } = await sharp(path)
    .ensureAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true })
  const pixels = info.width * info.height
  if (info.channels === 4) {
    return { width: info.width, height: info.height, data: new Uint8Array(data) }
  }
  const output = new Uint8Array(pixels * 4)
  for (let index = 0; index < pixels; index += 1) {
    const source = index * info.channels
    const target = index * 4
    if (info.channels === 3) {
      output[target] = data[source] ?? 0
      output[target + 1] = data[source + 1] ?? 0
      output[target + 2] = data[source + 2] ?? 0
      output[target + 3] = 255
    } else if (info.channels === 2) {
      const gray = data[source] ?? 0
      output[target] = gray
      output[target + 1] = gray
      output[target + 2] = gray
      output[target + 3] = data[source + 1] ?? 0
    } else {
      const gray = data[source] ?? 0
      output[target] = gray
      output[target + 1] = gray
      output[target + 2] = gray
      output[target + 3] = 255
    }
  }
  return { width: info.width, height: info.height, data: output }
}

/**
 * Resize RGBA pixels the way Pillow resizes `RGBA` images: premultiply alpha,
 * bicubic-resample all channels, then un-premultiply.
 * @param image - source RGBA image.
 * @param targetWidth - target width in pixels.
 * @param targetHeight - target height in pixels.
 * @returns the resized RGBA image.
 */
export function resizeRgbaPillow(image: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  if (image.width === targetWidth && image.height === targetHeight) {
    return { width: image.width, height: image.height, data: new Uint8Array(image.data) }
  }
  const pixels = image.width * image.height
  const premultiplied = new Uint8Array(pixels * 4)
  for (let index = 0; index < pixels; index += 1) {
    const source = index * 4
    const red = image.data[source] ?? 0
    const green = image.data[source + 1] ?? 0
    const blue = image.data[source + 2] ?? 0
    const alpha = image.data[source + 3] ?? 0
    premultiplied[source] = Math.floor((red * alpha + 127) / 255)
    premultiplied[source + 1] = Math.floor((green * alpha + 127) / 255)
    premultiplied[source + 2] = Math.floor((blue * alpha + 127) / 255)
    premultiplied[source + 3] = alpha
  }
  const resized = resampleBicubic(
    premultiplied,
    image.width,
    image.height,
    4,
    targetWidth,
    targetHeight,
  )
  const output = new Uint8Array(targetWidth * targetHeight * 4)
  for (let index = 0; index < targetWidth * targetHeight; index += 1) {
    const offset = index * 4
    const alpha = resized[offset + 3] ?? 0
    const premulRed = resized[offset] ?? 0
    const premulGreen = resized[offset + 1] ?? 0
    const premulBlue = resized[offset + 2] ?? 0
    output[offset + 3] = alpha
    if (alpha === 0) continue
    output[offset] = Math.min(255, Math.floor((premulRed * 255) / alpha))
    output[offset + 1] = Math.min(255, Math.floor((premulGreen * 255) / alpha))
    output[offset + 2] = Math.min(255, Math.floor((premulBlue * 255) / alpha))
  }
  return { width: targetWidth, height: targetHeight, data: output }
}

/**
 * Decode and resize an image file like `Image.open(path).resize((w, h))`.
 * @param path - image file path.
 * @param width - target width in pixels.
 * @param height - target height in pixels.
 * @returns the resized RGBA image.
 */
export async function resizeImageFileToRgba(path: string, width: number, height: number): Promise<RgbaImage> {
  const decoded = await decodeRgba(path)
  return resizeRgbaPillow(decoded, width, height)
}

/**
 * Create a solid-color RGB canvas.
 * @param width - canvas width in pixels.
 * @param height - canvas height in pixels.
 * @param color - fill color.
 * @returns the new RGB image.
 */
export function createRgbImage(width: number, height: number, color: RgbColor): RgbImage {
  const data = new Uint8Array(width * height * 3)
  for (let offset = 0; offset < data.length; offset += 3) {
    data[offset] = color[0]
    data[offset + 1] = color[1]
    data[offset + 2] = color[2]
  }
  return { width, height, data }
}

/** Copy the first three channels of a source image onto an RGB canvas with clipping. */
function pastePixels(
  destination: RgbImage,
  source: RgbImage | RgbaImage,
  sourceChannels: number,
  offsetX: number,
  offsetY: number,
): void {
  const dx = Math.trunc(offsetX)
  const dy = Math.trunc(offsetY)
  const startX = Math.max(0, -dx)
  const startY = Math.max(0, -dy)
  const endX = Math.min(source.width, destination.width - dx)
  const endY = Math.min(source.height, destination.height - dy)
  for (let y = startY; y < endY; y += 1) {
    for (let x = startX; x < endX; x += 1) {
      const sourceOffset = (y * source.width + x) * sourceChannels
      const destinationOffset = ((y + dy) * destination.width + (x + dx)) * 3
      destination.data[destinationOffset] = source.data[sourceOffset] ?? 0
      destination.data[destinationOffset + 1] = source.data[sourceOffset + 1] ?? 0
      destination.data[destinationOffset + 2] = source.data[sourceOffset + 2] ?? 0
    }
  }
}

/**
 * Paste an RGBA source onto an RGB canvas at an integer offset, dropping alpha
 * like Pillow's `Image.paste` onto an RGB destination.
 * @param destination - RGB canvas, mutated in place.
 * @param source - RGBA image to paste.
 * @param offsetX - horizontal offset, truncated toward zero.
 * @param offsetY - vertical offset, truncated toward zero.
 */
export function pasteRgba(destination: RgbImage, source: RgbaImage, offsetX: number, offsetY: number): void {
  pastePixels(destination, source, 4, offsetX, offsetY)
}

/**
 * Paste an RGB source onto an RGB canvas at an integer offset with bounds clipping.
 * @param destination - RGB canvas, mutated in place.
 * @param source - RGB image to paste.
 * @param offsetX - horizontal offset, truncated toward zero.
 * @param offsetY - vertical offset, truncated toward zero.
 */
export function pasteRgb(destination: RgbImage, source: RgbImage, offsetX: number, offsetY: number): void {
  pastePixels(destination, source, 3, offsetX, offsetY)
}

/** Decode, resize, and paste one asset file, reporting failure without throwing. */
async function pasteResizedAsset(
  destination: RgbImage,
  assetPath: string,
  targetWidth: number,
  targetHeight: number,
  offsetX: number,
  offsetY: number,
): Promise<boolean> {
  const resized = await resizeImageFileToRgba(assetPath, targetWidth, targetHeight)
  pasteRgba(destination, resized, offsetX, offsetY)
  return true
}

/**
 * Decode, resize, and paste an asset file, swallowing unreadable-image errors
 * like the original Pillow try/except blocks.
 * @param destination - RGB canvas, mutated in place on success.
 * @param assetPath - source image path.
 * @param targetWidth - resized width in pixels.
 * @param targetHeight - resized height in pixels.
 * @param offsetX - horizontal paste offset.
 * @param offsetY - vertical paste offset.
 * @returns true when the asset was pasted, false when decoding failed.
 */
export async function pasteAssetFile(
  destination: RgbImage,
  assetPath: string,
  targetWidth: number,
  targetHeight: number,
  offsetX: number,
  offsetY: number,
): Promise<boolean> {
  try {
    return await pasteResizedAsset(destination, assetPath, targetWidth, targetHeight, offsetX, offsetY)
  } catch (_error) {
    // Unreadable or malformed assets are skipped so callers try the next candidate.
    return false
  }
}

/**
 * Paste the first existing and readable asset from a candidate list.
 * @param destination - RGB canvas, mutated in place on success.
 * @param mgdir - directory that relative asset paths resolve against.
 * @param assetFiles - candidate relative asset paths in priority order.
 * @param targetWidth - resized width in pixels.
 * @param targetHeight - resized height in pixels.
 * @param offsetX - horizontal paste offset.
 * @param offsetY - vertical paste offset.
 * @returns true when one candidate was pasted, false when none succeeded.
 */
export async function pasteFirstAssetFile(
  destination: RgbImage,
  mgdir: string,
  assetFiles: readonly string[] | undefined,
  targetWidth: number,
  targetHeight: number,
  offsetX: number,
  offsetY: number,
): Promise<boolean> {
  for (const rel of assetFiles ?? []) {
    const assetPath = pyJoin(mgdir, rel)
    if (!existsSync(assetPath)) continue
    const pasted = await pasteAssetFile(destination, assetPath, targetWidth, targetHeight, offsetX, offsetY)
    if (pasted) return true
  }
  return false
}

/** Fill one horizontal span on an RGB canvas. */
function fillSpan(image: RgbImage, y: number, fromX: number, toX: number, color: RgbColor): void {
  if (y < 0 || y >= image.height) return
  const start = Math.max(0, fromX)
  const end = Math.min(image.width - 1, toX)
  for (let x = start; x <= end; x += 1) {
    const offset = (y * image.width + x) * 3
    image.data[offset] = color[0]
    image.data[offset + 1] = color[1]
    image.data[offset + 2] = color[2]
  }
}

/**
 * Draw an inward rectangle outline like Pillow's `ImageDraw.rectangle(..., width=w)`.
 * Coordinates are truncated toward zero and clipped to the canvas.
 * @param image - RGB canvas, mutated in place.
 * @param x0 - first corner x coordinate.
 * @param y0 - first corner y coordinate.
 * @param x1 - opposite corner x coordinate.
 * @param y1 - opposite corner y coordinate.
 * @param color - outline color.
 * @param width - outline thickness in pixels.
 */
export function drawRectOutline(
  image: RgbImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: RgbColor,
  width: number,
): void {
  const left = Math.min(Math.trunc(x0), Math.trunc(x1))
  const right = Math.max(Math.trunc(x0), Math.trunc(x1))
  const top = Math.min(Math.trunc(y0), Math.trunc(y1))
  const bottom = Math.max(Math.trunc(y0), Math.trunc(y1))
  const thickness = Math.trunc(width)
  if (thickness <= 0) return
  const startY = Math.max(0, top)
  const endY = Math.min(image.height - 1, bottom)
  for (let y = startY; y <= endY; y += 1) {
    if (y < top + thickness || y > bottom - thickness) {
      fillSpan(image, y, left, right, color)
    } else {
      fillSpan(image, y, left, left + thickness - 1, color)
      fillSpan(image, y, right - thickness + 1, right, color)
    }
  }
}

/**
 * Convert RGBA pixels to Pillow's 8-bit `L` grayscale channel.
 * @param image - decoded RGBA image.
 * @returns row-major 8-bit grayscale bytes.
 */
export function grayFromRgba(image: RgbaImage): Uint8Array {
  const pixels = image.width * image.height
  const gray = new Uint8Array(pixels)
  for (let index = 0; index < pixels; index += 1) {
    const source = index * 4
    const red = image.data[source] ?? 0
    const green = image.data[source + 1] ?? 0
    const blue = image.data[source + 2] ?? 0
    gray[index] = (red * 19595 + green * 38470 + blue * 7471 + 0x8000) >>> 16
  }
  return gray
}

/** Render one label to a coverage mask with sharp's Pango text input. */
async function renderTextMask(text: string): Promise<TextMask | null> {
  try {
    const { data, info } = await sharp({
      text: { text, font: 'sans 10', dpi: 72, rgba: true },
    }).raw().toBuffer({ resolveWithObject: true })
    const alpha = new Uint8Array(info.width * info.height)
    for (let index = 0; index < alpha.length; index += 1) {
      alpha[index] = data[index * info.channels + info.channels - 1] ?? 0
    }
    return { width: info.width, height: info.height, alpha }
  } catch (_error) {
    // Missing Pango support leaves labels undrawn instead of failing the render.
    return null
  }
}

/**
 * Draw a text label at the top-left offset using a cached Pango mask.
 * Rendering failures leave the canvas unchanged.
 * @param image - RGB canvas, mutated in place.
 * @param x - left coordinate, truncated toward zero.
 * @param y - top coordinate, truncated toward zero.
 * @param text - label text.
 * @param color - fill color.
 * @param cache - optional per-run mask cache.
 */
export async function drawText(
  image: RgbImage,
  x: number,
  y: number,
  text: string,
  color: RgbColor,
  cache?: TextMaskCache,
): Promise<void> {
  if (text.length === 0) return
  let mask: TextMask | null
  if (cache !== undefined && cache.has(text)) {
    mask = cache.get(text) ?? null
  } else {
    mask = await renderTextMask(text)
    cache?.set(text, mask)
  }
  if (mask === null) return
  const left = Math.trunc(x)
  // Pillow's default font places its first ink row two pixels below the requested top.
  const top = Math.trunc(y) + 2
  for (let row = 0; row < mask.height; row += 1) {
    const targetY = top + row
    if (targetY < 0 || targetY >= image.height) continue
    for (let column = 0; column < mask.width; column += 1) {
      const targetX = left + column
      if (targetX < 0 || targetX >= image.width) continue
      const alpha = mask.alpha[row * mask.width + column] ?? 0
      if (alpha === 0) continue
      const offset = (targetY * image.width + targetX) * 3
      for (let channel = 0; channel < 3; channel += 1) {
        const destination = image.data[offset + channel] ?? 0
        const source = color[channel] ?? 0
        image.data[offset + channel] = Math.trunc((source * alpha + destination * (255 - alpha) + 127) / 255)
      }
    }
  }
}

/**
 * Encode an RGB image as a PNG file.
 * @param path - output PNG path.
 * @param image - RGB image to encode.
 * @returns a promise that resolves when the file is written.
 */
export async function writePngRgb(path: string, image: RgbImage): Promise<void> {
  await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 3 },
  }).png().toFile(path)
}
