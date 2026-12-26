/**
 * Detect UI element positions from screenshots or LVGL dump logs and discover
 * bright-region candidates across a full screenshot.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/ui-pos-detect
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import sharp from 'sharp'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const DUMP_RE = /\[DUMP\]\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+src="([^"]*)")?(?:\s+text="([^"]*)")?/
const USAGE = 'usage: ui_pos_detect.py [-h] [--shot FILE] [--spec FILE] [--out FILE] [--discover FILE] [--top TOP] [--dump LOG]'

type JsonRecord = Record<string, unknown>

/** Decoded RGB raster used by the pixel detection paths. */
interface RgbImage {
  width: number
  height: number
  data: Uint8Array
}

/** Axis-aligned rectangle. */
interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Connected component bounds in pixel coordinates. */
interface Blob {
  area: number
  x0: number
  y0: number
  x1: number
  y1: number
}

/** One parsed `[DUMP]` object record. */
interface DumpObject {
  x: number
  y: number
  w: number
  h: number
  cls: string
  src: string
  text: string
}

/** Pixel-mask detection outcome. */
interface MaskDetection {
  box: Box | null
  reason: string | null
  conf: number
}

/** Error carrying an argparse-style process exit code. */
class CliError extends Error {
  /** Process exit code; 2 mirrors argparse usage errors. */
  readonly exitCode: number

  constructor(message: string, exitCode: number) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

/** Model-facing description of the position detector. */
export const description = 'Detect UI element positions from a PPM/PNG screenshot, '
  + 'a LVGL [DUMP] log, or discover bright-region candidates across a screenshot.'

/** Operation parameters mirroring the original `ui_pos_detect.py` CLI flags. */
export const parameters = {
  shot: {
    type: 'string',
    description: 'Screenshot (PPM/PNG) for pixel detection.',
  },
  spec: {
    type: 'string',
    description: 'Position spec JSON; not needed for discover mode.',
  },
  out: {
    type: 'string',
    description: 'Output detected JSON path; printed to stdout when omitted.',
  },
  discover: {
    type: 'string',
    description: 'Screenshot to scan for bright-region candidate positions.',
  },
  top: {
    type: 'integer',
    default: 30,
    description: 'Maximum number of candidates in discover mode.',
  },
  dump: {
    type: 'string',
    description: 'LVGL [DUMP] log used for dump-channel detection.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/* jscpd:ignore-end */

/** Read a numeric field, or fall back when the key is absent or not numeric. */
function numberField(record: JsonRecord, key: string, fallback: number): number {
  if (!Object.hasOwn(record, key)) return fallback
  const value = record[key]
  return typeof value === 'number' ? value : fallback
}

/** Split text into lines like Python's `readlines()`/`splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/* jscpd:ignore-start -- Python-compat rounding helpers intentionally mirror the other converted script modules. */
/** Round to an integer using Python's round-half-even rule. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value)
  const fraction = value - floor
  if (fraction < 0.5) return floor
  if (fraction > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/** Round to a fixed number of decimals using half-even at exact ties. */
function roundToDigits(value: number, digits: number): number {
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  if (Math.abs(diff - 0.5) < 1e-9) return (floor % 2 === 0 ? floor : floor + 1) / factor
  return Math.round(scaled) / factor
}
/* jscpd:ignore-end */

/** Whether a byte is ASCII whitespace. */
function isPpmWhitespace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0b || byte === 0x0c
}

/** Read the next PPM header/data token, skipping whitespace and comments. */
function readPpmToken(data: Uint8Array, state: { index: number }): string | null {
  while (state.index < data.length) {
    const byte = data[state.index]
    if (byte === 0x23) {
      while (state.index < data.length) {
        const current = data[state.index]
        if (current === 0x0a || current === 0x0d) break
        state.index += 1
      }
    } else if (isPpmWhitespace(byte)) {
      state.index += 1
    } else {
      break
    }
  }
  if (state.index >= data.length) return null
  const start = state.index
  while (state.index < data.length) {
    const byte = data[state.index]
    if (isPpmWhitespace(byte) || byte === 0x23) break
    state.index += 1
  }
  return Buffer.from(data.subarray(start, state.index)).toString('latin1')
}

/** Parse one positive decimal header field. */
function ppmInteger(token: string | null, name: string): number {
  if (token === null || !/^\d+$/.test(token)) throw new Error(`invalid PPM ${name}`)
  const value = Number.parseInt(token, 10)
  if (value <= 0) throw new Error(`invalid PPM ${name}`)
  return value
}

/** Decode a binary (P6) or ASCII (P3) PPM image; null when the input is not PPM. */
function parsePpm(data: Buffer): RgbImage | null {
  const state = { index: 0 }
  const magic = readPpmToken(data, state)
  if (magic !== 'P6' && magic !== 'P3') return null
  const width = ppmInteger(readPpmToken(data, state), 'width')
  const height = ppmInteger(readPpmToken(data, state), 'height')
  const maxval = ppmInteger(readPpmToken(data, state), 'maxval')
  if (maxval > 65535) throw new Error('invalid PPM maxval')
  const sampleCount = width * height * 3
  const out = new Uint8Array(sampleCount)
  const scale = (value: number): number => (maxval === 255 ? value : Math.round((value * 255) / maxval))

  if (magic === 'P3') {
    for (let i = 0; i < sampleCount; i += 1) {
      const token = readPpmToken(data, state)
      if (token === null || !/^\d+$/.test(token)) throw new Error('invalid PPM data')
      out[i] = scale(Number.parseInt(token, 10))
    }
    return { width, height, data: out }
  }

  if (data[state.index] === 0x0d && data[state.index + 1] === 0x0a) {
    state.index += 2
  } else if (isPpmWhitespace(data[state.index])) {
    state.index += 1
  }
  const bytesPerSample = maxval > 255 ? 2 : 1
  const required = sampleCount * bytesPerSample
  if (data.length - state.index < required) throw new Error('truncated PPM data')
  if (bytesPerSample === 1) {
    for (let i = 0; i < sampleCount; i += 1) {
      out[i] = scale(data[state.index + i] ?? 0)
    }
  } else {
    for (let i = 0; i < sampleCount; i += 1) {
      const hi = data[state.index + i * 2] ?? 0
      const lo = data[state.index + i * 2 + 1] ?? 0
      out[i] = scale((hi << 8) | lo)
    }
  }
  return { width, height, data: out }
}

/** Decode a PPM, PNG, or other sharp-supported image into an RGB raster. */
async function loadImage(displayPath: string, cwd: string): Promise<RgbImage> {
  const raw = readFileSync(resolve(cwd, displayPath))
  const ppm = parsePpm(raw)
  if (ppm) return ppm
  const decoded = await sharp(raw).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })
  if (decoded.info.channels !== 3) throw new Error(`unsupported image channel count: ${decoded.info.channels}`)
  return { width: decoded.info.width, height: decoded.info.height, data: decoded.data }
}

/** Dilate a flat binary mask `passes` times using 8-neighbour connectivity. */
function dilate(mask: Uint8Array, width: number, height: number, passes = 2): Uint8Array {
  let current = mask.slice()
  for (let pass = 0; pass < passes; pass += 1) {
    const next = current.slice()
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (current[y * width + x]) continue
        let hit = false
        for (let dy = -1; dy <= 1 && !hit; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue
            const nx = x + dx
            const ny = y + dy
            if (nx >= 0 && nx < width && ny >= 0 && ny < height && current[ny * width + nx]) {
              hit = true
              break
            }
          }
        }
        if (hit) next[y * width + x] = 1
      }
    }
    current = next
  }
  return current
}

/** Find 8-connected components in a flat binary mask, scanning row-major. */
function blobsFromMask(mask: Uint8Array, width: number, height: number): Blob[] {
  const visited = new Uint8Array(width * height)
  const blobs: Blob[] = []
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const start = y * width + x
      if (!mask[start] || visited[start]) continue
      const stack: number[] = [start]
      visited[start] = 1
      let minx = x
      let maxx = x
      let miny = y
      let maxy = y
      let count = 0
      while (stack.length > 0) {
        const current = stack.pop()
        if (current === undefined) continue
        const cy = Math.floor(current / width)
        const cx = current - cy * width
        count += 1
        if (cx < minx) minx = cx
        if (cx > maxx) maxx = cx
        if (cy < miny) miny = cy
        if (cy > maxy) maxy = cy
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue
            const nx = cx + dx
            const ny = cy + dy
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue
            const next = ny * width + nx
            if (mask[next] && !visited[next]) {
              visited[next] = 1
              stack.push(next)
            }
          }
        }
      }
      blobs.push({ area: count, x0: minx, y0: miny, x1: maxx, y1: maxy })
    }
  }
  return blobs
}

/** Select the blob whose centre is closest to the expected centre. */
function pickBlob(blobs: Blob[], exC: number, eyC: number, minArea = 6): Blob | null {
  let best: Blob | null = null
  let bestDistance: number | null = null
  for (const blob of blobs) {
    if (blob.area < minArea) continue
    const cx = (blob.x0 + blob.x1) / 2.0
    const cy = (blob.y0 + blob.y1) / 2.0
    const distance = (cx - exC) ** 2 + (cy - eyC) ** 2
    if (bestDistance === null || distance < bestDistance) {
      best = blob
      bestDistance = distance
    }
  }
  return best
}

/** Run one threshold mask over the search window around the expected centre. */
function detectMask(
  img: RgbImage,
  exC: number,
  eyC: number,
  window: number,
  maskFn: (r: number, g: number, b: number) => boolean,
  expectedArea: number,
): MaskDetection {
  const x0 = Math.max(0, Math.trunc(exC) - window)
  const x1 = Math.min(img.width - 1, Math.trunc(exC) + window)
  const y0 = Math.max(0, Math.trunc(eyC) - window)
  const y1 = Math.min(img.height - 1, Math.trunc(eyC) + window)
  if (x1 <= x0 || y1 <= y0) return { box: null, reason: 'window_empty', conf: 0.0 }

  const boxW = x1 - x0 + 1
  const boxH = y1 - y0 + 1
  const mask = new Uint8Array(boxW * boxH)
  let hit = 0
  for (let yy = 0; yy < boxH; yy += 1) {
    for (let xx = 0; xx < boxW; xx += 1) {
      const pixel = ((y0 + yy) * img.width + (x0 + xx)) * 3
      const r = img.data[pixel] ?? 0
      const g = img.data[pixel + 1] ?? 0
      const b = img.data[pixel + 2] ?? 0
      if (maskFn(r, g, b)) {
        mask[yy * boxW + xx] = 1
        hit += 1
      }
    }
  }
  const total = boxW * boxH
  const frac = total !== 0 ? hit / total : 0.0
  if (frac > 0.60) {
    for (let i = 0; i < mask.length; i += 1) mask[i] = mask[i] ? 0 : 1
  }

  const dilated = dilate(mask, boxW, boxH)
  const blobs = blobsFromMask(dilated, boxW, boxH)
  const blob = pickBlob(blobs, exC - x0, eyC - y0)
  if (blob === null) return { box: null, reason: 'no_blob', conf: Math.max(frac, 1.0 - frac) }
  const ax = blob.x0 + x0
  const ay = blob.y0 + y0
  const aw = blob.x1 - blob.x0 + 1
  const ah = blob.y1 - blob.y0 + 1
  const conf = 0.6 + 0.4 * Math.min(1.0, blob.area / Math.max(expectedArea * 0.2, 240))
  return { box: { x: ax, y: ay, w: aw, h: ah }, reason: null, conf: roundToDigits(conf, 2) }
}

/** Detect one spec element by its configured pixel mask method. */
function detectElement(img: RgbImage, el: JsonRecord): MaskDetection {
  const det = isRecord(el.detect) ? el.detect : {}
  const method = Object.hasOwn(det, 'method') ? det.method : 'bright_region'
  const exp = isRecord(el.expected) ? el.expected : {}
  const ew = numberField(exp, 'w', 40)
  const eh = numberField(exp, 'h', 30)
  const ex = numberField(exp, 'x', 0)
  const ey = numberField(exp, 'y', 0)
  const exC = ex + ew / 2.0
  const eyC = ey + eh / 2.0
  const expectedArea = Math.max(ew * eh, 240)
  const window = Math.trunc(numberField(det, 'window', 40))

  if (method === 'color_mask') {
    const rgbRaw = Object.hasOwn(det, 'rgb') ? det.rgb : [255, 255, 255]
    const rgb = Array.isArray(rgbRaw) ? rgbRaw : [255, 255, 255]
    const r0 = typeof rgb[0] === 'number' ? rgb[0] : 255
    const g0 = typeof rgb[1] === 'number' ? rgb[1] : 255
    const b0 = typeof rgb[2] === 'number' ? rgb[2] : 255
    const tol = Math.trunc(numberField(det, 'tol', 40))
    return detectMask(
      img,
      exC,
      eyC,
      window,
      (r, g, b) => Math.abs(r - r0) <= tol && Math.abs(g - g0) <= tol && Math.abs(b - b0) <= tol,
      expectedArea,
    )
  }
  const thresh = Math.trunc(numberField(det, 'thresh', 150))
  return detectMask(
    img,
    exC,
    eyC,
    window,
    (r, g, b) => r > thresh && g > thresh && b > thresh,
    expectedArea,
  )
}

/** Sort blobs in descending tuple order to match Python's reverse sort. */
function compareBlobsDescending(left: Blob, right: Blob): number {
  const leftValues = [left.area, left.x0, left.y0, left.x1, left.y1]
  const rightValues = [right.area, right.x0, right.y0, right.x1, right.y1]
  for (let i = 0; i < leftValues.length; i += 1) {
    const a = leftValues[i] ?? 0
    const b = rightValues[i] ?? 0
    if (a !== b) return a < b ? 1 : -1
  }
  return 0
}

/** Discover bright-region candidate positions across the full image. */
function discover(img: RgbImage, top: number): JsonRecord[] {
  const thresh = 150
  const mask = new Uint8Array(img.width * img.height)
  for (let yy = 0; yy < img.height; yy += 1) {
    for (let xx = 0; xx < img.width; xx += 1) {
      const pixel = (yy * img.width + xx) * 3
      const r = img.data[pixel] ?? 0
      const g = img.data[pixel + 1] ?? 0
      const b = img.data[pixel + 2] ?? 0
      if (r > thresh && g > thresh && b > thresh) mask[yy * img.width + xx] = 1
    }
  }
  const blobs = blobsFromMask(mask, img.width, img.height)
  blobs.sort(compareBlobsDescending)
  const cands: JsonRecord[] = []
  for (const blob of blobs.slice(0, top)) {
    if (blob.area < 12) break
    cands.push({
      center: {
        x: roundHalfEven((blob.x0 + blob.x1) / 2),
        y: roundHalfEven((blob.y0 + blob.y1) / 2),
      },
      bbox: {
        x: blob.x0,
        y: blob.y0,
        w: blob.x1 - blob.x0 + 1,
        h: blob.y1 - blob.y0 + 1,
      },
      area: blob.area,
    })
  }
  return cands
}

/** Directory-qualified image tail after `/rodata/img/` (or `/img/`). */
/* jscpd:ignore-start -- Same lookup contract as ui-pos-diff's source-tail helper. */
function srcTail(src: string): string {
  const rodata = /(?:^|\/)rodata\/img\/(.+)$/.exec(src)
  if (rodata) return rodata[1] ?? ''
  const img = /\/img\/(.+)$/.exec(src)
  if (img) return img[1] ?? ''
  return src
}
/* jscpd:ignore-end */

/** Keep only the last `[DUMP] BEGIN..END` section when markers exist. */
function lastDumpSection(lines: string[]): string[] {
  const begins: number[] = []
  const ends: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.includes('[DUMP] BEGIN')) begins.push(index)
    if (line.includes('[DUMP] END')) ends.push(index)
  }
  if (begins.length === 0 || ends.length === 0) return lines
  const lo = begins[begins.length - 1] ?? 0
  const hi = ends[ends.length - 1] ?? 0
  if (hi <= lo) return lines.slice(lo + 1)
  return lines.slice(lo + 1, hi)
}

/** Whether a dump object's src/text identity matches the element's declaration. */
function identityMatch(el: JsonRecord, obj: DumpObject): boolean {
  const wantSrcRaw = el.src
  const wantTextRaw = el.text
  const wantSrc = typeof wantSrcRaw === 'string' ? wantSrcRaw : ''
  const wantText = typeof wantTextRaw === 'string' ? wantTextRaw : ''
  if (pyTruthy(wantSrcRaw)) {
    const objSrc = obj.src || ''
    if (!objSrc || objSrc === '<var>') return false
    if (srcTail(objSrc) === srcTail(wantSrc)) return true
    if (!srcTail(wantSrc).includes('/')) return wantSrc.includes(objSrc) || objSrc.includes(wantSrc)
    return false
  }
  if (pyTruthy(wantTextRaw)) return (obj.text || '') === wantText
  return false
}

/** Build one found dump-channel result payload. */
function foundDumpResult(id: unknown, obj: DumpObject, conf: number): JsonRecord {
  return {
    id,
    actual: { x: obj.x, y: obj.y, w: obj.w, h: obj.h },
    found: true,
    method: 'lvgl_dump',
    class: obj.cls,
    src: obj.src,
    text: obj.text,
    conf,
  }
}

/** Detect all spec elements from a LVGL `[DUMP]` log and count image instances. */
function detectFromDump(
  logPath: string,
  spec: JsonRecord,
  cwd: string,
): { results: JsonRecord[]; srcCounts: Record<string, number> } {
  const rawText = readFileSync(resolve(cwd, logPath), 'utf8')
  const rawLines = splitLines(rawText)
  const objs: DumpObject[] = []
  for (const line of lastDumpSection(rawLines)) {
    const match = DUMP_RE.exec(line)
    if (!match) continue
    const x = Number.parseInt(match[1] ?? '0', 10)
    const y = Number.parseInt(match[2] ?? '0', 10)
    const w = Number.parseInt(match[3] ?? '0', 10)
    const h = Number.parseInt(match[4] ?? '0', 10)
    objs.push({
      x,
      y,
      w,
      h,
      cls: match[5] ?? '',
      src: match[6] ?? '',
      text: match[7] ?? '',
    })
  }
  if (objs.length === 0) throw new CliError(`--dump 日志无 [DUMP] 行: ${logPath}`, 1)
  if (!Array.isArray(spec.elements)) throw new Error('spec 缺少 elements 数组')

  const results: JsonRecord[] = []
  for (const rawEl of spec.elements) {
    if (!isRecord(rawEl)) throw new Error('elements 的每个元素必须是对象')
    const el = rawEl
    if (!Object.hasOwn(el, 'id')) throw new Error("'id'")
    const id = el.id
    const exp = isRecord(el.expected) ? el.expected : {}
    const ew = numberField(exp, 'w', 40)
    const eh = numberField(exp, 'h', 30)
    const exC = numberField(exp, 'x', 0) + ew / 2.0
    const eyC = numberField(exp, 'y', 0) + eh / 2.0
    const radius = Math.floor(Math.max(ew, eh) / 2) + 60
    const kindValue = Object.hasOwn(el, 'kind') ? el.kind : 'text'
    const prefCls = kindValue === 'text' ? 'label' : kindValue === 'image' ? 'image' : null

    const nearest = (candidates: DumpObject[], r2: number): DumpObject | null => {
      let best: DumpObject | null = null
      let bestDistance: number | null = null
      for (const obj of candidates) {
        const cx = obj.x + obj.w / 2.0
        const cy = obj.y + obj.h / 2.0
        const distance = (cx - exC) ** 2 + (cy - eyC) ** 2
        if (distance <= r2 && (bestDistance === null || distance < bestDistance)) {
          best = obj
          bestDistance = distance
        }
      }
      return best
    }
    const radiusSq = radius * radius

    if (pyTruthy(el.src) || pyTruthy(el.text)) {
      const idR2 = (radius * 4) ** 2
      const idCands = objs.filter(obj => identityMatch(el, obj))
      const best = nearest(idCands, idR2)
      if (best === null) {
        const prefCandidates = prefCls === null ? [] : objs.filter(obj => obj.cls === prefCls)
        const nearObj = nearest(prefCandidates, radiusSq) ?? nearest(objs, radiusSq)
        const near = nearObj === null
          ? null
          : {
            x: nearObj.x,
            y: nearObj.y,
            w: nearObj.w,
            h: nearObj.h,
            class: nearObj.cls,
            src: nearObj.src || '',
            text: nearObj.text || '',
          }
        results.push({
          id,
          actual: null,
          found: false,
          method: 'lvgl_dump',
          reason: 'no_obj_identity（期望 src/text 未渲染，或不在位置范围内）',
          near,
        })
        continue
      }
      results.push(foundDumpResult(id, best, 0.98))
      continue
    }

    const inRadius = objs.filter(obj =>
      ((obj.x + obj.w / 2.0) - exC) ** 2 + ((obj.y + obj.h / 2.0) - eyC) ** 2 <= radiusSq)
    const prefOnly = prefCls === null
      ? null
      : nearest(inRadius.filter(obj => obj.cls === prefCls), radiusSq)
    const best = prefOnly ?? nearest(inRadius, radiusSq)
    if (best === null) {
      results.push({
        id,
        actual: null,
        found: false,
        method: 'lvgl_dump',
        reason: 'no_obj',
      })
    } else {
      results.push(foundDumpResult(id, best, 0.95))
    }
  }

  const srcCounts: Record<string, number> = {}
  for (const obj of objs) {
    if (obj.cls === 'image' && obj.src && obj.src !== '<var>') {
      const tail = srcTail(obj.src)
      srcCounts[tail] = (srcCounts[tail] ?? 0) + 1
    }
  }
  return { results, srcCounts }
}

/**
 * Run the position detector.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation for the run.
 * @returns exit code, printed lines, and detected payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    let spec: JsonRecord | null = null
    if (args.spec) {
      const parsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.spec), 'utf8'))
      if (!isRecord(parsed)) throw new Error('spec 必须是 JSON 对象')
      spec = parsed
    }

    let out: JsonRecord
    if (args.dump) {
      if (spec === null) throw new Error('--dump 需要 --spec')
      const { results, srcCounts } = detectFromDump(args.dump, spec, ctx.cwd)
      out = {
        screen: Object.hasOwn(spec, 'screen') ? spec.screen : '',
        method: 'lvgl_dump',
        detected: results,
        identity: { src_counts: srcCounts },
      }
    } else if (args.discover) {
      const img = await loadImage(args.discover, ctx.cwd)
      const cands = discover(img, args.top ?? 30)
      out = {
        shot: args.discover,
        discovered: cands,
        note: '从截图反向提取的候选位置（供 spec 首稿/比对，非最终坐标）',
      }
    } else {
      if (!args.shot) {
        throw new CliError(`${USAGE}\nui_pos_detect.py: error: 需提供 --shot 或 --discover 或 --dump`, 2)
      }
      if (spec === null) throw new CliError(`${USAGE}\nui_pos_detect.py: error: 检测模式需 --spec`, 2)
      const img = await loadImage(args.shot, ctx.cwd)
      if (!Array.isArray(spec.elements)) throw new Error('spec 缺少 elements 数组')
      const results: JsonRecord[] = []
      for (const rawEl of spec.elements) {
        if (!isRecord(rawEl)) throw new Error('elements 的每个元素必须是对象')
        if (!Object.hasOwn(rawEl, 'id')) throw new Error("'id'")
        const det = isRecord(rawEl.detect) ? rawEl.detect : {}
        const method = Object.hasOwn(det, 'method') ? det.method : 'bright_region'
        const detected = detectElement(img, rawEl)
        if (detected.box === null) {
          results.push({
            id: rawEl.id,
            actual: null,
            found: false,
            method,
            reason: detected.reason,
          })
        } else {
          results.push({
            id: rawEl.id,
            actual: detected.box,
            found: true,
            method,
            conf: detected.conf,
          })
        }
      }
      out = {
        screen: Object.hasOwn(spec, 'screen') ? spec.screen : '',
        shot: args.shot,
        geometry: { w: img.width, h: img.height },
        detected: results,
      }
    }

    const text = JSON.stringify(out, null, 2)
    if (args.out) {
      writeFileSync(resolve(ctx.cwd, args.out), `${text}\n`, 'utf8')
      lines.push(`detected 已写 ${args.out}`)
    } else {
      lines.push(text)
    }
    return { exitCode: 0, output: lines.join('\n'), data: out }
  } catch (error) {
    if (error instanceof CliError) return { exitCode: error.exitCode, output: error.message }
    lines.push(errorMessage(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
