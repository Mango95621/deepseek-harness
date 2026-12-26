/**
 * Sharp-backed image decoding, resizing, and PNG writing for the LVGL Pro design replica scripts.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/image-io
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import sharp from 'sharp'

/** One decoded RGB image (3 bytes per pixel, row-major). */
export interface RgbImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major RGB bytes. */
  data: Uint8Array
}

/** One decoded RGBA image (4 bytes per pixel, row-major). */
export interface RgbaImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major RGBA bytes. */
  data: Uint8Array
}

/** Raw buffer metadata returned by sharp. */
interface RawInfo {
  width: number
  height: number
  channels: number
}

/** Unpack a sharp raw buffer into RGB bytes, dropping alpha like Pillow `convert("RGB")`. */
function unpackRgb(data: Uint8Array, info: RawInfo): RgbImage {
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

/** Unpack a sharp raw buffer into RGBA bytes. */
function unpackRgba(data: Uint8Array, info: RawInfo): RgbaImage {
  const pixels = info.width * info.height
  const out = new Uint8Array(pixels * 4)
  const channels = info.channels
  for (let index = 0; index < pixels; index += 1) {
    const src = index * channels
    out[index * 4] = data[src] ?? 0
    out[index * 4 + 1] = data[src + (channels > 1 ? 1 : 0)] ?? 0
    out[index * 4 + 2] = data[src + (channels > 2 ? 2 : 0)] ?? 0
    out[index * 4 + 3] = data[src + (channels > 3 ? 3 : 255)] ?? 255
  }
  return { width: info.width, height: info.height, data: out }
}

/**
 * Decode an image file to RGB bytes.
 * @param path - image file path.
 * @returns decoded RGB image.
 */
export async function readRgbImage(path: string): Promise<RgbImage> {
  const { data, info } = await sharp(path).toColourspace('srgb').ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgb(data, info)
}

/**
 * Decode an image file to RGBA bytes.
 * @param path - image file path.
 * @returns decoded RGBA image.
 */
export async function readRgbaImage(path: string): Promise<RgbaImage> {
  const { data, info } = await sharp(path).toColourspace('srgb').ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgba(data, info)
}

/**
 * Resize an in-memory RGBA image with Lanczos3 resampling.
 * @param image - source RGBA image.
 * @param width - target width.
 * @param height - target height.
 * @returns resized RGBA image.
 */
export async function resizeRgba(image: RgbaImage, width: number, height: number): Promise<RgbaImage> {
  const { data, info } = await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 4 },
  }).resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgba(data, info)
}

/**
 * Resize an in-memory RGB image with Lanczos3 resampling.
 * @param image - source RGB image.
 * @param width - target width.
 * @param height - target height.
 * @returns resized RGB image.
 */
export async function resizeRgb(image: RgbImage, width: number, height: number): Promise<RgbImage> {
  const { data, info } = await sharp(Buffer.from(image.data), {
    raw: { width: image.width, height: image.height, channels: 3 },
  }).resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).raw()
    .toBuffer({ resolveWithObject: true })
  return unpackRgb(data, info)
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
