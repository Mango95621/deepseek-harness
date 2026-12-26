/**
 * Compute LVGL label coordinates, sizes, font sizes, and letter spacing from a design ink box.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/label-fit
 */

import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import sharp from 'sharp'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, formatIntTuple, pyRound } from './script-utils.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** CJK and full-width character matcher used for the simhei calibration note. */
export const CJK = /[\u3000-\u9fff\uff00-\uffef]/

/** Inclusive design or predicted ink box coordinates `[x0, y0, x1, y1]`. */
export type InkBox = [number, number, number, number]

/** Horizontal label alignment. */
export type LabelAlign = 'left' | 'center' | 'right'

/** Font-wide metrics loaded from the head and hhea tables. */
export interface FontMetrics {
  /** Units per em from the head table. */
  upem: number
  /** Ascender in font units. */
  ascender: number
  /** Descender in font units (normally negative). */
  descender: number
  /** Line gap in font units. */
  lineGap: number
}

/** Bounding box of a TrueType glyph in font units. */
interface GlyphBox {
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  hasOutline: boolean
}

/** Parsed cmap subtable format 4. */
interface CmapFormat4 {
  format: 4
  segCount: number
  endCode: number
  startCode: number
  idDelta: number
  idRangeOffset: number
}

/** Parsed cmap subtable format 12. */
interface CmapFormat12 {
  format: 12
  groups: number
  groupCount: number
}

/** Active Unicode cmap lookup table. */
type CmapTable = CmapFormat4 | CmapFormat12

/** Parsed font tables shared across sizes of the same font file. */
interface ParsedFont {
  buffer: Buffer
  upem: number
  ascender: number
  descender: number
  lineGap: number
  family: string
  style: string
  numGlyphs: number
  numberOfHMetrics: number
  hmtx: number
  loca: number
  glyf: number | null
  hasGlyf: boolean
  locaFormat: number
  cmap: CmapTable | null
}

/** Rendered glyph image returned by sharp. */
interface GlyphRender {
  data: Buffer
  width: number
  height: number
  channels: number
}

/** Parsed font cache keyed by font path. */
const parsedFonts = new Map<string, ParsedFont>()

/** Read a big-endian unsigned 16-bit value, returning 0 when out of bounds. */
function u16(buffer: Buffer, offset: number): number {
  if (offset < 0 || offset + 2 > buffer.length) return 0
  return buffer.readUInt16BE(offset)
}

/** Read a big-endian signed 16-bit value, returning 0 when out of bounds. */
function i16(buffer: Buffer, offset: number): number {
  if (offset < 0 || offset + 2 > buffer.length) return 0
  return buffer.readInt16BE(offset)
}

/** Read a big-endian unsigned 32-bit value, returning 0 when out of bounds. */
function u32(buffer: Buffer, offset: number): number {
  if (offset < 0 || offset + 4 > buffer.length) return 0
  return buffer.readUInt32BE(offset)
}

/** Decode UTF-16BE bytes from a font name record. */
function decodeUtf16be(buffer: Buffer, offset: number, length: number): string {
  const slice = Buffer.from(buffer.subarray(offset, offset + length))
  slice.swap16()
  return slice.toString('utf16le')
}

/** Parse the font family and style names from the name table. */
function parseFamily(buffer: Buffer, nameOffset: number): { family: string; style: string } {
  if (nameOffset === 0) return { family: 'sans', style: '' }
  const count = u16(buffer, nameOffset + 2)
  const stringOffset = u16(buffer, nameOffset + 4)
  let family = ''
  let familyScore = -1
  let style = ''
  let styleScore = -1
  for (let i = 0; i < count; i += 1) {
    const record = nameOffset + 6 + i * 12
    const platform = u16(buffer, record)
    const language = u16(buffer, record + 4)
    const nameId = u16(buffer, record + 6)
    const length = u16(buffer, record + 8)
    const offset = u16(buffer, record + 10)
    if (nameId !== 1 && nameId !== 2) continue
    let text = ''
    if (platform === 3 || platform === 0) {
      text = decodeUtf16be(buffer, nameOffset + stringOffset + offset, length)
    } else if (platform === 1) {
      text = buffer.subarray(nameOffset + stringOffset + offset, nameOffset + stringOffset + offset + length).toString('latin1')
    } else {
      continue
    }
    const score = platform === 3 && language === 0x0409 ? 100 : platform === 3 ? 90 : platform === 0 ? 80 : 70
    if (nameId === 1 && score > familyScore) {
      family = text
      familyScore = score
    } else if (nameId === 2 && score > styleScore) {
      style = text
      styleScore = score
    }
  }
  return { family: family.length > 0 ? family : 'sans', style }
}

/** Choose the best Unicode cmap subtable from the cmap table. */
function parseCmap(buffer: Buffer, cmapOffset: number): CmapTable | null {
  const count = u16(buffer, cmapOffset + 2)
  let bestScore = -1
  let bestOffset = 0
  let bestFormat = 0
  for (let i = 0; i < count; i += 1) {
    const record = cmapOffset + 4 + i * 8
    const platform = u16(buffer, record)
    const encoding = u16(buffer, record + 2)
    const subOffset = cmapOffset + u32(buffer, record + 4)
    const format = u16(buffer, subOffset)
    let score = -1
    if (format === 12 && platform === 3 && encoding === 10) score = 100
    else if (format === 12 && platform === 0) score = 95
    else if (format === 4 && platform === 3 && (encoding === 1 || encoding === 10)) score = 80
    else if (format === 4 && platform === 0) score = 70
    if (score > bestScore) {
      bestScore = score
      bestOffset = subOffset
      bestFormat = format
    }
  }
  if (bestFormat === 12) {
    return {
      format: 12,
      groups: bestOffset + 16,
      groupCount: u32(buffer, bestOffset + 12),
    }
  }
  if (bestFormat === 4) {
    const segCount = u16(buffer, bestOffset + 6) / 2
    const endCode = bestOffset + 14
    const startCode = endCode + segCount * 2 + 2
    const idDelta = startCode + segCount * 2
    const idRangeOffset = idDelta + segCount * 2
    return { format: 4, segCount, endCode, startCode, idDelta, idRangeOffset }
  }
  return null
}

/** Load and parse the subset of TTF/TTC tables needed by the label model. */
function loadFont(path: string): ParsedFont {
  const cached = parsedFonts.get(path)
  if (cached !== undefined) return cached
  const buffer = readFileSync(path)
  let base = 0
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('latin1') === 'ttcf') {
    base = u32(buffer, 12)
  }
  const numTables = u16(buffer, base + 4)
  const tables = new Map<string, number>()
  for (let i = 0; i < numTables; i += 1) {
    const record = base + 12 + i * 16
    const tag = buffer.subarray(record, record + 4).toString('latin1')
    tables.set(tag, u32(buffer, record + 8))
  }
  const head = tables.get('head')
  const hhea = tables.get('hhea')
  if (head === undefined || hhea === undefined) throw new Error(`invalid font: missing head/hhea in ${path}`)
  const upem = u16(buffer, head + 18)
  const ascender = i16(buffer, hhea + 4)
  const descender = i16(buffer, hhea + 6)
  const lineGap = i16(buffer, hhea + 8)
  const locaFormat = i16(buffer, head + 50)
  const maxp = tables.get('maxp')
  const numGlyphs = maxp === undefined ? 0 : u16(buffer, maxp + 4)
  const numberOfHMetrics = u16(buffer, hhea + 34)
  const { family, style } = parseFamily(buffer, tables.get('name') ?? 0)
  const glyf = tables.get('glyf') ?? null
  const loca = tables.get('loca') ?? 0
  const hmtx = tables.get('hmtx') ?? 0
  const cmap = tables.get('cmap') === undefined ? null : parseCmap(buffer, tables.get('cmap') ?? 0)
  const parsed: ParsedFont = {
    buffer,
    upem,
    ascender,
    descender,
    lineGap,
    family,
    style,
    numGlyphs,
    numberOfHMetrics,
    hmtx,
    loca,
    glyf,
    hasGlyf: glyf !== null,
    locaFormat,
    cmap,
  }
  parsedFonts.set(path, parsed)
  return parsed
}

/** Look up a glyph id for a Unicode code point in the parsed cmap table. */
function glyphId(font: ParsedFont, codePoint: number): number {
  const cmap = font.cmap
  if (cmap === null) return 0
  const buffer = font.buffer
  if (cmap.format === 12) {
    let lo = 0
    let hi = cmap.groupCount - 1
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      const group = cmap.groups + mid * 12
      const start = u32(buffer, group)
      const end = u32(buffer, group + 4)
      if (codePoint < start) hi = mid - 1
      else if (codePoint > end) lo = mid + 1
      else return u32(buffer, group + 8) + (codePoint - start)
    }
    return 0
  }
  if (codePoint > 0xffff) return 0
  let lo = 0
  let hi = cmap.segCount - 1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const end = u16(buffer, cmap.endCode + mid * 2)
    if (codePoint > end) lo = mid + 1
    else hi = mid - 1
  }
  if (lo >= cmap.segCount) return 0
  const start = u16(buffer, cmap.startCode + lo * 2)
  if (codePoint < start) return 0
  const delta = i16(buffer, cmap.idDelta + lo * 2)
  const rangeOffset = u16(buffer, cmap.idRangeOffset + lo * 2)
  if (rangeOffset === 0) return (codePoint + delta) & 0xffff
  const address = cmap.idRangeOffset + lo * 2 + rangeOffset + (codePoint - start) * 2
  const glyph = u16(buffer, address)
  return glyph === 0 ? 0 : (glyph + delta) & 0xffff
}

/** Look up a glyph's raw advance width in font units. */
function rawAdvance(font: ParsedFont, gid: number): number {
  if (font.numberOfHMetrics === 0 || font.hmtx === 0) return 0
  const resolved = gid < 0 || gid >= font.numGlyphs ? 0 : gid
  const index = resolved < font.numberOfHMetrics ? resolved : font.numberOfHMetrics - 1
  return u16(font.buffer, font.hmtx + index * 4)
}

/** Look up a glyph's bounding box from the glyf header and loca table. */
function glyphBox(font: ParsedFont, gid: number): GlyphBox {
  const empty: GlyphBox = { xMin: 0, yMin: 0, xMax: 0, yMax: 0, hasOutline: false }
  if (!font.hasGlyf || font.glyf === null || font.loca === 0) return empty
  if (gid < 0 || gid >= font.numGlyphs) return empty
  const buffer = font.buffer
  const start = font.locaFormat === 0
    ? u16(buffer, font.loca + gid * 2) * 2
    : u32(buffer, font.loca + gid * 4)
  const end = font.locaFormat === 0
    ? u16(buffer, font.loca + (gid + 1) * 2) * 2
    : u32(buffer, font.loca + (gid + 1) * 4)
  if (end <= start) return empty
  const glyphOffset = font.glyf + start
  const numberOfContours = i16(buffer, glyphOffset)
  if (numberOfContours === 0) return empty
  const xMin = i16(buffer, glyphOffset + 2)
  const yMin = i16(buffer, glyphOffset + 4)
  const xMax = i16(buffer, glyphOffset + 6)
  const yMax = i16(buffer, glyphOffset + 8)
  if (xMax <= xMin || yMax <= yMin) return empty
  return { xMin, yMin, xMax, yMax, hasOutline: true }
}

/**
 * Read unitsPerEm, ascender, descender, and lineGap from the head and hhea tables.
 * @param path - TTF/TTC font file path.
 * @returns extracted font metrics.
 */
export function ttfMetrics(path: string): FontMetrics {
  const font = loadFont(path)
  return {
    upem: font.upem,
    ascender: font.ascender,
    descender: font.descender,
    lineGap: font.lineGap,
  }
}

/** Escape text so Pango markup interprets glyph characters literally. */
function escapeMarkup(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Escape text for an XML attribute value. */
function escapeAttribute(value: string): string {
  return escapeMarkup(value).replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

/** Build a Pango font description for a parsed font at one pixel size. */
function pangoFontSpec(font: ParsedFont, size: number): string {
  const stylePart = /italic|oblique/i.test(font.style) ? ' Italic' : /bold/i.test(font.style) ? ' Bold' : ''
  return `${font.family}${stylePart} ${size}`
}

/** Render one glyph with Pango through sharp and return its RGBA buffer. */
async function renderGlyph(fontPath: string, font: ParsedFont, size: number, ch: string): Promise<GlyphRender | null> {
  try {
    const { data, info } = await sharp({
      text: {
        text: escapeMarkup(ch),
        font: pangoFontSpec(font, size),
        fontfile: fontPath,
        dpi: 72,
        rgba: true,
      },
    }).raw().toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height, channels: info.channels }
  } catch (_error) {
    // Whitespace and glyphs without renderable ink produce no text image.
    return null
  }
}

/**
 * LVGL tiny_ttf text layout model for one font file and pixel size.
 */
export class LvFont {
  /** Font file path. */
  readonly path: string
  /** Pixel font size. */
  readonly size: number
  /** Units per em from the font head table. */
  readonly upem: number
  /** Font ascender in font units. */
  readonly asc: number
  /** Font descender in font units. */
  readonly desc: number
  /** Font line gap in font units. */
  readonly gap: number
  /** LVGL label line height in pixels. */
  readonly lineHeight: number
  /** LVGL baseline offset from the bottom of the line box. */
  readonly baseLine: number
  /** Baseline position relative to the label top. */
  readonly baseline: number
  /** Size divided by units per em. */
  readonly scale: number
  /** Parsed font tables shared with other sizes of the same file. */
  private readonly font: ParsedFont
  /** Per-glyph render cache for this font size. */
  private readonly glyphCache: Map<string, Promise<GlyphRender | null>>

  /**
   * Load font metrics and LVGL layout values for one pixel size.
   * @param path - TTF/TTC font file path.
   * @param size - pixel font size.
   */
  constructor(path: string, size: number) {
    this.path = path
    this.size = size
    this.font = loadFont(path)
    this.upem = this.font.upem
    this.asc = this.font.ascender
    this.desc = this.font.descender
    this.gap = this.font.lineGap
    const s = size / this.upem
    this.scale = s
    this.lineHeight = Math.trunc(s * (this.asc - this.desc + this.gap))
    this.baseLine = Math.trunc(s * (this.gap - this.desc))
    this.baseline = this.lineHeight - this.baseLine
    this.glyphCache = new Map()
  }

  /**
   * Compute the LVGL glyph advance in pixels for one character.
   * @param ch - one character (first code point is used).
   * @returns rounded advance in pixels.
   */
  adv(ch: string): number {
    const codePoint = ch.codePointAt(0) ?? 0
    const gid = glyphId(this.font, codePoint)
    return Math.trunc(this.scale * rawAdvance(this.font, gid) + 0.5)
  }

  /**
   * Compute the total text advance in pixels including letter spacing.
   * @param text - label text.
   * @param ls - letter spacing in pixels (default 0).
   * @returns total advance in pixels.
   */
  advance(text: string, ls = 0): number {
    const chars = Array.from(text)
    if (chars.length === 0) return 0
    let width = 0
    for (const ch of chars) width += this.adv(ch)
    return width + ls * (chars.length - 1)
  }

  /** Render one glyph at this font size, caching the sharp result. */
  private glyphRender(ch: string): Promise<GlyphRender | null> {
    const cached = this.glyphCache.get(ch)
    if (cached !== undefined) return cached
    const result = renderGlyph(this.path, this.font, this.size, ch)
    this.glyphCache.set(ch, result)
    return result
  }

  /** Apply the simhei 20px CJK calibration to an ink box. */
  private calibrate(text: string, box: InkBox): InkBox {
    if (
      this.size === 20
      && CJK.test(text)
      && basename(this.path).toLowerCase().includes('simhei')
    ) {
      box[1] -= 1
    }
    return box
  }

  /** Render all characters in one SVG with explicit baseline positions (CFF/OTF fallback). */
  private async inkWithSvg(
    text: string,
    chars: string[],
    ls: number,
    thr: number,
    width: number,
    height: number,
  ): Promise<InkBox | null> {
    const fontSpec = pangoFontSpec(this.font, this.size)
    const warmChar = chars.find(ch => (ch.codePointAt(0) ?? 0) > 32) ?? 'A'
    try {
      await sharp({
        text: {
          text: escapeMarkup(warmChar),
          font: fontSpec,
          fontfile: this.path,
          dpi: 72,
          rgba: true,
        },
      }).raw().toBuffer()
    } catch (_error) {
      // A font that Pango cannot load produces no glyphs.
      return null
    }
    const family = escapeAttribute(this.font.family)
    const italic = /italic|oblique/i.test(this.font.style)
    const bold = /bold/i.test(this.font.style)
    const styleAttrs = `${italic ? ' font-style="italic"' : ''}${bold ? ' font-weight="bold"' : ''}`
    const baselineY = 10 + this.baseline - 1
    let cursor = 10
    const pieces: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
      '<rect width="100%" height="100%" fill="black"/>',
    ]
    for (const ch of chars) {
      pieces.push(
        `<text x="${cursor}" y="${baselineY}" font-family="${family}" font-size="${this.size}" `
        + `fill="white"${styleAttrs}>${escapeMarkup(ch)}</text>`,
      )
      cursor += this.adv(ch) + ls
    }
    pieces.push('</svg>')
    try {
      const { data, info } = await sharp(Buffer.from(pieces.join(''), 'utf8'))
        .raw().toBuffer({ resolveWithObject: true })
      const channels = info.channels
      let minX = Infinity
      let minY = Infinity
      let maxX = -1
      let maxY = -1
      for (let y = 0; y < info.height; y += 1) {
        for (let x = 0; x < info.width; x += 1) {
          const value = data[(y * info.width + x) * channels] ?? 0
          if (value <= thr) continue
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        }
      }
      if (maxX < 0) return null
      return this.calibrate(text, [minX - 10, minY - 10, maxX - 10, maxY - 10])
    } catch (_error) {
      // An SVG rasterization failure behaves like unrenderable text.
      return null
    }
  }

  /**
   * Measure the ink box relative to the label's top-left corner (left aligned, one line).
   * @param text - label text.
   * @param ls - letter spacing in pixels (default 0).
   * @param thr - alpha threshold above which a pixel counts as ink (default 100).
   * @returns inclusive ink box, or null when no pixels exceed the threshold.
   */
  async ink(text: string, ls = 0, thr = 100): Promise<InkBox | null> {
    const chars = Array.from(text)
    const width = Math.trunc(this.size * 1.3 * chars.length + Math.abs(ls) * chars.length + 40)
    const height = this.size * 2 + 40
    if (width <= 0 || height <= 0) return null
    if (!this.font.hasGlyf) return this.inkWithSvg(text, chars, ls, thr, width, height)
    const canvas = new Uint8Array(width * height)
    const baselineY = 10 + this.baseline - 1
    let cursor = 10
    for (const ch of chars) {
      const codePoint = ch.codePointAt(0) ?? 0
      const gid = glyphId(this.font, codePoint)
      const box = glyphBox(this.font, gid)
      if (box.hasOutline) {
        const rendered = await this.glyphRender(ch)
        if (rendered !== null) {
          const left = Math.floor(box.xMin * this.scale)
          const top = -Math.ceil(box.yMax * this.scale)
          const destX = cursor + left
          const destY = baselineY + top
          const channels = rendered.channels
          for (let sy = 0; sy < rendered.height; sy += 1) {
            const dy = destY + sy
            if (dy < 0 || dy >= height) continue
            for (let sx = 0; sx < rendered.width; sx += 1) {
              const dx = destX + sx
              if (dx < 0 || dx >= width) continue
              const alpha = rendered.data[(sy * rendered.width + sx) * channels + (channels - 1)] ?? 0
              if (alpha === 0) continue
              const index = dy * width + dx
              const existing = canvas[index] ?? 0
              canvas[index] = Math.round(existing + (255 - existing) * (alpha / 255))
            }
          }
        }
      }
      cursor += this.adv(ch) + ls
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -1
    let maxY = -1
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if ((canvas[y * width + x] ?? 0) <= thr) continue
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
    if (maxX < 0) return null
    return this.calibrate(text, [minX - 10, minY - 10, maxX - 10, maxY - 10])
  }
}

/**
 * Compute label x, y, and width so its predicted ink lands on the design ink box.
 * @param font - loaded LVGL font model.
 * @param text - label text.
 * @param ls - letter spacing in pixels.
 * @param box - design ink box.
 * @param align - horizontal alignment.
 * @param width - explicit label width, or undefined to derive one.
 * @returns label x, y, width, and predicted ink box, or null when the text has no ink.
 */
export async function place(
  font: LvFont,
  text: string,
  ls: number,
  box: InkBox,
  align: LabelAlign,
  width: number | undefined,
): Promise<{ x: number; y: number; w: number; pred: InkBox } | null> {
  const ink = await font.ink(text, ls)
  if (ink === null) return null
  const adv = font.advance(text, ls)
  const [x0, y0, x1] = box
  const y = y0 - ink[1]
  let x: number
  let w: number
  let start: number
  if (align === 'left') {
    w = width !== undefined && width !== 0 ? width : adv + 4
    x = x0 - ink[0]
    start = x
  } else if (align === 'right') {
    w = width !== undefined && width !== 0 ? width : adv + 4
    x = x1 - ink[2] - (w - adv)
    start = x + w - adv
  } else {
    w = width !== undefined && width !== 0 ? width : adv + 8
    const cx = (x0 + x1) / 2
    start = pyRound(cx - (ink[0] + ink[2]) / 2)
    x = start - Math.floor((w - adv) / 2)
  }
  const pred: InkBox = [start + ink[0], y + ink[1], start + ink[2], y + ink[3]]
  return { x, y, w, pred }
}

/**
 * Alias of {@link ttfMetrics} preserving the original Python export name.
 * @param path - TTF/TTC font file path.
 * @returns extracted font metrics.
 */
export function ttf_metrics(path: string): FontMetrics {
  return ttfMetrics(path)
}

/**
 * Format an lv_label XML opening tag.
 * @param text - label text.
 * @param x - label x coordinate.
 * @param y - label y coordinate.
 * @param w - label width.
 * @param h - label height.
 * @param align - horizontal alignment.
 * @param ls - letter spacing.
 * @returns XML opening tag.
 */
export function fmtLabel(
  text: string,
  x: number,
  y: number,
  w: number,
  h: number,
  align: LabelAlign,
  ls: number,
): string {
  const alignment = align !== 'left' ? ` style_text_align="${align}"` : ''
  const letterSpace = ls !== 0 ? ` style_text_letter_space="${ls}"` : ''
  return `<lv_label x="${x}" y="${y}" width="${w}" height="${h}" text="${text}"${alignment}${letterSpace}>`
}

/**
 * Alias of {@link fmtLabel} preserving the original Python export name.
 * @param text - label text.
 * @param x - label x coordinate.
 * @param y - label y coordinate.
 * @param w - label width.
 * @param h - label height.
 * @param align - horizontal alignment.
 * @param ls - letter spacing.
 * @returns XML opening tag.
 */
export function fmt_label(
  text: string,
  x: number,
  y: number,
  w: number,
  h: number,
  align: LabelAlign,
  ls: number,
): string {
  return fmtLabel(text, x, y, w, h, align, ls)
}

/** Parse a comma-separated integer tuple with an expected arity. */
function parseInts(raw: string, expected: number, name: string): number[] {
  const parts = raw.split(',')
  if (parts.length !== expected) throw new Error(`invalid ${name}: ${raw}`)
  return parts.map((part) => {
    const text = part.trim()
    if (!/^[+-]?\d+$/.test(text)) throw new Error(`invalid ${name}: ${raw}`)
    return Number.parseInt(text, 10)
  })
}

/** Parse a box argument into four inclusive coordinates. */
function parseBox(raw: string): InkBox {
  const values = parseInts(raw, 4, 'box')
  return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 0]
}

/** Format a signed integer with an explicit plus sign like Python `{value:+d}`. */
function signedInt(value: number): string {
  return `${value >= 0 ? '+' : ''}${value}`
}

/** Model-facing description of the label fitter. */
export const description = 'Compute LVGL lv_label coordinates, font size, and letter spacing from a design text ink box, '
  + 'or suggest fitting font sizes for a box.'

/** Operation parameters mirroring the original `label_fit.py` CLI flags. */
export const parameters = {
  font: {
    type: 'string',
    required: true,
    description: 'TTF used by the tiny_ttf font (for example ui/fonts/simhei.ttf).',
  },
  text: {
    type: 'string',
    required: true,
    description: 'Label text.',
  },
  box: {
    type: 'string',
    required: true,
    description: 'Design ink box x0,y0,x1,y1 in inclusive screen coordinates.',
  },
  size: {
    type: 'integer',
    description: 'Font size; omit to get suggestions.',
  },
  ls: {
    type: 'integer',
    default: 0,
    description: 'Letter spacing (style_text_letter_space).',
  },
  align: {
    type: 'string',
    enum: ['left', 'center', 'right'],
    default: 'left',
    description: 'Horizontal text alignment (default left).',
  },
  width: {
    type: 'integer',
    description: 'Label width, needed for center/right data labels.',
  },
  origin: {
    type: 'string',
    default: '0,0',
    description: 'Parent container screen position, for example 30,158.',
  },
  maxLs: {
    type: 'integer',
    default: 3,
    description: 'Largest absolute letter spacing to suggest (default 3).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run label sizing or coordinate calculation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and structured label result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const box = parseBox(args.box)
    const originValues = parseInts(args.origin ?? '0,0', 2, 'origin')
    const ox = originValues[0] ?? 0
    const oy = originValues[1] ?? 0
    const W = box[2] - box[0] + 1
    const H = box[3] - box[1] + 1
    const chars = Array.from(args.text)
    const n = chars.length - 1
    const fontPath = resolve(ctx.cwd, args.font)
    const ls = args.ls ?? 0
    const align: LabelAlign = args.align ?? 'left'
    const maxLs = args.maxLs ?? 3

    if (args.size === undefined) {
      const lo = Math.max(6, Math.trunc(H * 0.6))
      const hi = Math.trunc(H * 2.2) + 4
      const candidates: Array<{
        dh: number
        dw: number
        size: number
        h: number
        w: number
        ls: number
        lsExact: number
      }> = []
      for (let size = lo; size <= hi; size += 1) {
        const font = new LvFont(fontPath, size)
        const ink = await font.ink(args.text)
        if (ink === null) continue
        const h = ink[3] - ink[1] + 1
        const w = ink[2] - ink[0] + 1
        const lsExact = n !== 0 ? pyRound((W - w) / n) : 0
        const candidateLs = Math.max(-maxLs, Math.min(maxLs, lsExact))
        candidates.push({
          dh: Math.abs(h - H),
          dw: Math.abs(w + candidateLs * n - W),
          size,
          h,
          w,
          ls: candidateLs,
          lsExact,
        })
      }
      candidates.sort((a, b) => (
        (a.dh - b.dh)
        || (a.dw - b.dw)
        || (a.size - b.size)
        || (a.h - b.h)
        || (a.w - b.w)
        || (a.ls - b.ls)
        || (a.lsExact - b.lsExact)
      ))
      const lines = [
        `design ink ${W}x${H}. Best sizes (height first, then width with |ls| <= ${maxLs}):`,
      ]
      for (const candidate of candidates.slice(0, 4)) {
        const note = candidate.lsExact !== candidate.ls
          ? ` (exact width needs ls ${candidate.lsExact})`
          : ''
        lines.push(
          `  size ${String(candidate.size).padStart(3, ' ')}: ink ${candidate.w}x${candidate.h}`
          + ` -> with ls ${signedInt(candidate.ls)} width ${candidate.w + candidate.ls * n}${note}`,
        )
      }
      lines.push('Then rerun with --size N [--ls L] [--align ...] to get the coordinates.')
      return {
        exitCode: 0,
        output: lines.join('\n'),
        data: { box: { width: W, height: H }, candidates: candidates.slice(0, 4) },
      }
    }

    const size = args.size
    const font = new LvFont(fontPath, size)
    const placed = await place(font, args.text, ls, box, align, args.width)
    if (placed === null) throw new Error('text has no ink')
    const h = font.lineHeight
    const delta: InkBox = [
      placed.pred[0] - box[0],
      placed.pred[1] - box[1],
      placed.pred[2] - box[2],
      placed.pred[3] - box[3],
    ]
    const lines = [
      `font ${basename(args.font)} ${size}px: line height ${h}, text advance ${font.advance(args.text, ls)}`,
    ]
    const calibrated = size === 20
      && CJK.test(args.text)
      && args.font.toLowerCase().includes('simhei')
    if (calibrated) {
      lines.push('note: simhei 20px CJK calibration applied (ink 1px higher than the plain model)')
    }
    lines.push(`label (screen) x=${placed.x} y=${placed.y} width=${placed.w} height=${h}`)
    if (ox !== 0 || oy !== 0) {
      lines.push(`label (inside parent at ${ox},${oy}) x=${placed.x - ox} y=${placed.y - oy}`)
    }
    lines.push(
      `predicted ink ${formatIntTuple(placed.pred)}  design ${formatIntTuple(box)}`
      + `  delta ${formatIntTuple(delta)}`,
    )
    lines.push(fmtLabel(args.text, placed.x - ox, placed.y - oy, placed.w, h, align, ls))
    const warning = args.width !== undefined && args.width !== 0
      && args.width < font.advance(args.text, ls)
    if (warning) {
      lines.push('WARNING: width is smaller than the text: the label would wrap or clip')
    }
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: {
        x: placed.x,
        y: placed.y,
        width: placed.w,
        height: h,
        predicted: placed.pred,
        design: box,
        delta,
        label: fmtLabel(args.text, placed.x - ox, placed.y - oy, placed.w, h, align, ls),
        warning,
      },
    }
  } catch (error) {
    const message = errorMessage(error)
    return { exitCode: 1, output: message, data: { ok: false, error: message } }
  }
}
