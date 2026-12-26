/**
 * Compose numbered simcap captures into one contact sheet image for visual checking.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/contact-sheet
 */

import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import sharp from 'sharp'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage } from './script-utils.ts'
import { readRgbImage, resizeRgb, writeRgbPng } from './image-io.ts'
import type { RgbImage } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Escape a literal string for use in a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Escape text so Pango markup does not interpret label characters as markup. */
function escapeMarkup(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Blit an RGB source image onto the destination at an offset, clipping to bounds. */
function blitRgb(destination: RgbImage, source: RgbImage, offsetX: number, offsetY: number): void {
  for (let sy = 0; sy < source.height; sy += 1) {
    const dy = offsetY + sy
    if (dy < 0 || dy >= destination.height) continue
    for (let sx = 0; sx < source.width; sx += 1) {
      const dx = offsetX + sx
      if (dx < 0 || dx >= destination.width) continue
      const src = (sy * source.width + sx) * 3
      const dst = (dy * destination.width + dx) * 3
      destination.data[dst] = source.data[src] ?? 0
      destination.data[dst + 1] = source.data[src + 1] ?? 0
      destination.data[dst + 2] = source.data[src + 2] ?? 0
    }
  }
}

/** Fill a filled rectangle in an RGB image, clipping to bounds. */
function fillRgbRect(
  image: RgbImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: [number, number, number],
): void {
  const startX = Math.max(0, x0)
  const startY = Math.max(0, y0)
  const endX = Math.min(image.width - 1, x1)
  const endY = Math.min(image.height - 1, y1)
  for (let y = startY; y <= endY; y += 1) {
    for (let x = startX; x <= endX; x += 1) {
      const offset = (y * image.width + x) * 3
      image.data[offset] = color[0]
      image.data[offset + 1] = color[1]
      image.data[offset + 2] = color[2]
    }
  }
}

/** Draw one label onto the RGB sheet using sharp's Pango text renderer. */
async function drawLabel(sheet: RgbImage, text: string, x: number, y: number): Promise<void> {
  let rendered: { data: Uint8Array; width: number; height: number; channels: number }
  try {
    const { data, info } = await sharp({
      text: { text: escapeMarkup(text), font: 'sans 11', dpi: 72, rgba: true },
    }).raw().toBuffer({ resolveWithObject: true })
    rendered = { data, width: info.width, height: info.height, channels: info.channels }
  } catch (_error) {
    // Empty labels and unavailable text rendering leave the sheet unchanged.
    return
  }
  for (let sy = 0; sy < rendered.height; sy += 1) {
    const dy = y + sy
    if (dy < 0 || dy >= sheet.height) continue
    for (let sx = 0; sx < rendered.width; sx += 1) {
      const dx = x + sx
      if (dx < 0 || dx >= sheet.width) continue
      const alpha = rendered.data[(sy * rendered.width + sx) * rendered.channels + (rendered.channels - 1)] ?? 0
      if (alpha === 0) continue
      const offset = (dy * sheet.width + dx) * 3
      const weight = alpha / 255
      sheet.data[offset] = Math.round(255 * weight)
      sheet.data[offset + 1] = Math.round(255 * weight)
    }
  }
}

/** Model-facing description of the capture contact-sheet composer. */
export const description = 'Compose numbered simcap captures into one labelled contact sheet image.'

/** Operation parameters mirroring the original `contact_sheet.py` CLI arguments. */
export const parameters = {
  prefix: {
    type: 'string',
    required: true,
    description: 'The -OutPrefix given to simcap.ps1.',
  },
  keys: {
    type: 'string',
    default: '',
    description: 'Comma-separated -Keys values used to label steps.',
  },
  cols: {
    type: 'integer',
    default: 4,
    description: 'Number of columns in the sheet (default 4).',
  },
  scale: {
    type: 'number',
    default: 0.5,
    description: 'Scale factor applied to each capture (default 0.5).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run contact-sheet composition.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output line, and sheet metadata.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const prefix = args.prefix
    const cols = args.cols ?? 4
    const scale = args.scale ?? 0.5
    if (cols <= 0) throw new Error('columns must be positive')
    const prefixDir = resolve(ctx.cwd, dirname(prefix))
    const prefixBase = basename(prefix)
    const pattern = new RegExp(`^${escapeRegExp(prefixBase)}_(\\d+)\\.png$`)
    const files: Array<{ step: number; display: string; abs: string }> = []
    let entries: string[] = []
    try {
      entries = readdirSync(prefixDir)
    } catch (_error) {
      // A missing capture directory produces the same no-captures exit as an empty one.
      entries = []
    }
    for (const entry of entries) {
      const match = pattern.exec(entry)
      if (match === null) continue
      const abs = join(prefixDir, entry)
      try {
        if (!statSync(abs).isFile()) continue
      } catch (_error) {
        // Unreadable entries cannot be captures.
        continue
      }
      const step = Number.parseInt(match[1] ?? '0', 10)
      files.push({
        step,
        display: prefix.includes('/') || prefix.includes('\\')
          ? join(dirname(prefix), entry)
          : entry,
        abs,
      })
    }
    files.sort((a, b) => (a.step - b.step) || (a.display < b.display ? -1 : a.display > b.display ? 1 : 0))
    if (files.length === 0) {
      throw new Error(`no captures ${prefix}_<n>.png`)
    }
    const keys = ['start', ...(args.keys ?? '').split(',').filter(value => value.length > 0)]
    const firstMeta = await sharp(files[0]?.abs ?? '').metadata()
    const firstWidth = firstMeta.width
    const firstHeight = firstMeta.height
    const w = Math.trunc(firstWidth * scale)
    const h = Math.trunc(firstHeight * scale)
    if (w <= 0 || h <= 0) throw new Error(`scaled capture size is empty: (${w}, ${h})`)
    const rows = Math.floor((files.length + cols - 1) / cols)
    const sheet: RgbImage = {
      width: cols * w,
      height: rows * (h + 18),
      data: new Uint8Array(cols * w * rows * (h + 18) * 3),
    }
    for (let index = 0; index < sheet.data.length; index += 3) {
      sheet.data[index] = 255
      sheet.data[index + 1] = 0
      sheet.data[index + 2] = 255
    }
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      if (file === undefined) continue
      const x = (i % cols) * w
      const y = Math.floor(i / cols) * (h + 18)
      const capture = await readRgbImage(file.abs)
      const tile = capture.width === w && capture.height === h
        ? capture
        : await resizeRgb(capture, w, h)
      blitRgb(sheet, tile, x, y + 18)
      const label = file.step < keys.length ? `${file.step}: ${keys[file.step] ?? ''}` : String(file.step)
      fillRgbRect(sheet, x, y, x + w - 1, y + 17, [0, 0, 0])
      await drawLabel(sheet, label, x + 4, y + 3)
    }
    const out = `${prefix}_sheet.png`
    const outAbs = resolve(ctx.cwd, out)
    await writeRgbPng(outAbs, sheet)
    return {
      exitCode: 0,
      output: `${out} ${files.length} captures`,
      data: { out, captures: files.length, width: sheet.width, height: sheet.height },
    }
  } catch (error) {
    const message = errorMessage(error)
    return { exitCode: 1, output: message, data: { ok: false, error: message } }
  }
}
