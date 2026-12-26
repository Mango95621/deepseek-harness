/**
 * Measure ink bounding boxes and peak ink colors inside regions of design renders or captures.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/ink-boxes
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, formatIntTuple } from './script-utils.ts'
import { readRgbImage } from './image-io.ts'
import type { RgbImage } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Region of an RGB image used by ink measurements. */
interface Region {
  width: number
  height: number
  data: Uint8Array
}

/** Ink bounding box in the source image, inclusive coordinates. */
type InkBox = [number, number, number, number]

/** Extracted region and its origin formula offset. */
interface ExtractedRegion {
  region: Region
  mask: Uint8Array
  originX: number
  originY: number
}

/** Parse a comma-separated integer list with an expected arity. */
function parseIntList(raw: string, expected: number): number[] {
  const parts = raw.split(',')
  if (parts.length !== expected) throw new Error(`expected ${expected} comma-separated integers: ${raw}`)
  return parts.map((part) => {
    const text = part.trim()
    if (!/^[+-]?\d+$/.test(text)) throw new Error(`invalid integer: ${part}`)
    return Number.parseInt(text, 10)
  })
}

/** Sample a pixel with Python-style negative indexing. */
function samplePixel(image: RgbImage, x: number, y: number): [number, number, number] {
  const px = x < 0 ? image.width + x : x
  const py = y < 0 ? image.height + y : y
  if (px < 0 || px >= image.width || py < 0 || py >= image.height) {
    throw new Error(`pixel index (${x}, ${y}) out of bounds`)
  }
  const offset = (py * image.width + px) * 3
  return [image.data[offset] ?? 0, image.data[offset + 1] ?? 0, image.data[offset + 2] ?? 0]
}

/** Extract a region and its ink mask (channel difference above threshold from background). */
function inkMask(image: RgbImage, box: InkBox, thr: number, bg: [number, number, number]): ExtractedRegion {
  const [boxX0, boxY0, boxX1, boxY1] = box
  const startX = Math.max(0, boxX0)
  const startY = Math.max(0, boxY0)
  const endX = Math.min(image.width - 1, boxX1)
  const endY = Math.min(image.height - 1, boxY1)
  const width = Math.max(0, endX - startX + 1)
  const height = Math.max(0, endY - startY + 1)
  const data = new Uint8Array(width * height * 3)
  const mask = new Uint8Array(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const src = ((startY + y) * image.width + (startX + x)) * 3
      const dst = (y * width + x) * 3
      const r = image.data[src] ?? 0
      const g = image.data[src + 1] ?? 0
      const b = image.data[src + 2] ?? 0
      data[dst] = r
      data[dst + 1] = g
      data[dst + 2] = b
      const diff = Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2]))
      mask[y * width + x] = diff > thr ? 1 : 0
    }
  }
  return { region: { width, height, data }, mask, originX: boxX0, originY: boxY0 }
}

/** Format an RGB triple as lowercase hex color. */
function formatColor(r: number, g: number, b: number): string {
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
}

/** Find the brightest (maximum RGB sum) masked pixel in a region, first in row-major order on ties. */
function peak(region: Region, mask: Uint8Array): string {
  let bestSum = -1
  let bestR = 0
  let bestG = 0
  let bestB = 0
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = y * region.width + x
      if (mask[index] === 0) continue
      const offset = index * 3
      const r = region.data[offset] ?? 0
      const g = region.data[offset + 1] ?? 0
      const b = region.data[offset + 2] ?? 0
      const sum = r + g + b
      if (sum > bestSum) {
        bestSum = sum
        bestR = r
        bestG = g
        bestB = b
      }
    }
  }
  return formatColor(bestR, bestG, bestB)
}

/** Find the brightest masked pixel across a column range of a region. */
function peakColumns(region: Region, mask: Uint8Array, startCol: number, endCol: number): string {
  let bestSum = -1
  let bestR = 0
  let bestG = 0
  let bestB = 0
  for (let y = 0; y < region.height; y += 1) {
    for (let x = startCol; x <= endCol; x += 1) {
      const index = y * region.width + x
      if (mask[index] === 0) continue
      const offset = index * 3
      const r = region.data[offset] ?? 0
      const g = region.data[offset + 1] ?? 0
      const b = region.data[offset + 2] ?? 0
      const sum = r + g + b
      if (sum > bestSum) {
        bestSum = sum
        bestR = r
        bestG = g
        bestB = b
      }
    }
  }
  return formatColor(bestR, bestG, bestB)
}

/** Measure the ink bounding box and peak color for one region. */
function measureInk(
  image: RgbImage,
  box: InkBox,
  thr: number,
  bg: [number, number, number],
): { box: InkBox | null; color: string | null } {
  const extracted = inkMask(image, box, thr, bg)
  const { region, mask, originX, originY } = extracted
  let minX = Infinity
  let minY = Infinity
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      if (mask[y * region.width + x] === 0) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return { box: null, color: null }
  return {
    box: [originX + minX, originY + minY, originX + maxX, originY + maxY],
    color: peak(region, mask),
  }
}

/** Split a mask region into column runs and return each run's ink box and peak color. */
function groupsMask(
  region: Region,
  mask: Uint8Array,
  originX: number,
  originY: number,
  gap: number,
): Array<{ box: InkBox; color: string }> {
  const runs: Array<[number, number]> = []
  let start: number | null = null
  let last = 0
  for (let x = 0; x < region.width; x += 1) {
    let hasInk = false
    for (let y = 0; y < region.height; y += 1) {
      if (mask[y * region.width + x] !== 0) {
        hasInk = true
        break
      }
    }
    if (hasInk) {
      if (start === null) start = x
      last = x
    } else if (start !== null && x - last >= gap) {
      runs.push([start, last])
      start = null
    }
  }
  if (start !== null) runs.push([start, last])
  const out: Array<{ box: InkBox; color: string }> = []
  for (const [s, e] of runs) {
    let minY = Infinity
    let maxY = -1
    for (let y = 0; y < region.height; y += 1) {
      for (let x = s; x <= e; x += 1) {
        if (mask[y * region.width + x] === 0) continue
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
    out.push({
      box: [originX + s, originY + minY, originX + e, originY + maxY],
      color: peakColumns(region, mask, s, e),
    })
  }
  return out
}

/** Measure ink groups in a region, optionally splitting top-to-bottom. */
function measureGroups(
  image: RgbImage,
  box: InkBox,
  thr: number,
  bg: [number, number, number],
  gap: number,
  rows: boolean,
): Array<{ box: InkBox; color: string }> {
  const extracted = inkMask(image, box, thr, bg)
  const { region, mask } = extracted
  if (!rows) return groupsMask(region, mask, box[0], box[1], gap)
  const oriented: Region = {
    width: region.height,
    height: region.width,
    data: new Uint8Array(region.data.length),
  }
  const orientedMask = new Uint8Array(mask.length)
  for (let u = 0; u < region.height; u += 1) {
    for (let v = 0; v < region.width; v += 1) {
      const src = (v * region.width + u) * 3
      const dst = (u * oriented.width + v) * 3
      oriented.data[dst] = region.data[src] ?? 0
      oriented.data[dst + 1] = region.data[src + 1] ?? 0
      oriented.data[dst + 2] = region.data[src + 2] ?? 0
      orientedMask[u * oriented.width + v] = mask[v * region.width + u] ?? 0
    }
  }
  return groupsMask(oriented, orientedMask, box[1], box[0], gap).map(item => ({
    box: [item.box[1], item.box[0], item.box[3], item.box[2]],
    color: item.color,
  }))
}

/** Format an optional ink box the way Python prints a tuple or None. */
function formatOptionalBox(box: InkBox | null): string {
  return box === null ? 'None' : formatIntTuple(box)
}

/** Model-facing description of the ink box measurer. */
export const description = 'Measure ink bounding boxes and peak ink colors inside image regions, '
  + 'optionally splitting by columns or rows and comparing against a reference image.'

/** Operation parameters mirroring the original `ink_boxes.py` CLI flags. */
export const parameters = {
  image: {
    type: 'string',
    required: true,
    description: 'Image to measure.',
  },
  regions: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Inclusive x0,y0,x1,y1 regions to measure.',
  },
  ref: {
    type: 'string',
    description: 'Reference image measured at the same regions for deltas.',
  },
  thr: {
    type: 'integer',
    default: 40,
    description: 'Channel difference from the background that counts as ink (default 40).',
  },
  bg: {
    type: 'string',
    default: '5,200',
    description: 'Background sample pixel X,Y (default 5,200).',
  },
  split: {
    type: 'integer',
    default: 0,
    description: 'Split ink into groups separated by at least GAP empty columns.',
  },
  rows: {
    type: 'integer',
    default: 0,
    description: 'Split ink into groups separated by at least GAP empty rows.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run ink box measurements.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and per-region measurements.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const thr = args.thr ?? 40
    const [bx, by] = parseIntList(args.bg ?? '5,200', 2)
    const image = await readRgbImage(resolve(ctx.cwd, args.image))
    const ref = args.ref !== undefined ? await readRgbImage(resolve(ctx.cwd, args.ref)) : null
    const bg = samplePixel(image, bx ?? 0, by ?? 0)
    const refBg = ref !== null ? samplePixel(ref, bx ?? 0, by ?? 0) : null
    const lines: string[] = []
    const results: Array<Record<string, unknown>> = []
    const splitGap = args.split ?? 0
    const rowsGap = args.rows ?? 0
    const useGroups = splitGap !== 0 || rowsGap !== 0
    const rowsMode = rowsGap !== 0
    const gap = rowsMode ? rowsGap : splitGap
    for (const regionText of args.regions) {
      const values = parseIntList(regionText, 4)
      const box: InkBox = [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 0]
      if (useGroups) {
        lines.push(`${regionText}:`)
        const groups = measureGroups(image, box, thr, bg, gap, rowsMode)
        for (const group of groups) {
          lines.push(`    ink ${formatIntTuple(group.box)} peak ${group.color}`)
        }
        if (ref !== null && refBg !== null) {
          lines.push('  ref:')
          for (const group of measureGroups(ref, box, thr, refBg, gap, rowsMode)) {
            lines.push(`    ink ${formatIntTuple(group.box)} peak ${group.color}`)
          }
        }
        results.push({
          region: regionText,
          groups: groups.map(group => ({ box: group.box, peak: group.color })),
        })
        continue
      }
      const measured = measureInk(image, box, thr, bg)
      let line = `${regionText.padEnd(22, ' ')} ink ${formatOptionalBox(measured.box)} peak ${measured.color ?? 'None'}`
      let refMeasured: { box: InkBox | null; color: string | null } | null = null
      if (ref !== null && refBg !== null) {
        refMeasured = measureInk(ref, box, thr, refBg)
        const delta = measured.box !== null && refMeasured.box !== null
          ? formatIntTuple([
            measured.box[0] - refMeasured.box[0],
            measured.box[1] - refMeasured.box[1],
            measured.box[2] - refMeasured.box[2],
            measured.box[3] - refMeasured.box[3],
          ])
          : 'None'
        line += ` | ref ${formatOptionalBox(refMeasured.box)} peak ${refMeasured.color ?? 'None'} | delta ${delta}`
      }
      lines.push(line)
      results.push({
        region: regionText,
        box: measured.box,
        peak: measured.color,
        ref: refMeasured === null ? null : { box: refMeasured.box, peak: refMeasured.color },
      })
    }
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: { regions: results },
    }
  } catch (error) {
    const message = errorMessage(error)
    return { exitCode: 1, output: message, data: { ok: false, error: message } }
  }
}
