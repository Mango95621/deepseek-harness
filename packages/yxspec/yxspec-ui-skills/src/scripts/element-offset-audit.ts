/**
 * Per-element template position finder using masked SSD search; reports declared
 * versus best-matching offsets for every slice. Converted from `element_offset_audit.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/element-offset-audit
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyFloat,
  pyRound,
  pyText,
  readRgbImage,
  readRgbaImage,
  resizeRgbaImage,
} from './uiue-verify.ts'
import type { Manifest, ManifestElement, RgbImage, RgbaImage } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Default search radius in pixels. */
const SEARCH = 72
/** Default allowed offset in pixels. */
const TOL = 8

/** One masked source pixel from a resized slice. */
interface MaskedPixel {
  x: number
  y: number
  r: number
  g: number
  b: number
}

/**
 * Find the best SSD offset within `anchor ± search` for a masked slice.
 * @param eff - full screenshot RGB image.
 * @param pixels - masked slice pixels.
 * @param maskCount - number of masked pixels.
 * @param tileWidth - slice width.
 * @param tileHeight - slice height.
 * @param anchor - declared anchor `[x, y]`.
 * @param search - search radius.
 * @returns `[dx, dy, score, n]`.
 */
export function bestOffset(
  eff: RgbImage,
  pixels: readonly MaskedPixel[],
  maskCount: number,
  tileWidth: number,
  tileHeight: number,
  anchor: readonly [number, number],
  search: number,
): [number, number, number, number] {
  const width = eff.width
  const height = eff.height
  const y0 = Math.max(0, anchor[1] - search)
  const y1 = Math.min(height - tileHeight, anchor[1] + search)
  const x0 = Math.max(0, anchor[0] - search)
  const x1 = Math.min(width - tileWidth, anchor[0] + search)
  if (y1 < y0 || x1 < x0) return [0, 0, 1e9, 0]
  let best = Number.POSITIVE_INFINITY
  let bestX = x0
  let bestY = y0
  for (let ay = y0; ay <= y1; ay += 1) {
    for (let ax = x0; ax <= x1; ax += 1) {
      let sum = 0
      for (const pixel of pixels) {
        const index = ((ay + pixel.y) * width + (ax + pixel.x)) * 3
        const dr = (eff.data[index] ?? 0) - pixel.r
        const dg = (eff.data[index + 1] ?? 0) - pixel.g
        const db = (eff.data[index + 2] ?? 0) - pixel.b
        sum += dr * dr + dg * dg + db * db
      }
      if (sum < best) {
        best = sum
        bestX = ax
        bestY = ay
      }
    }
  }
  const score = best / Math.max(1, maskCount)
  return [bestX - anchor[0], bestY - anchor[1], score, maskCount]
}

/** Truncate a string by code points and pad it to a fixed width. */
function nameColumn(value: unknown): string {
  const points = Array.from(pyText(value))
  const short = points.slice(0, 26)
  while (short.length < 26) short.push(' ')
  return short.join('')
}

/** Format a two-number Python tuple. */
function tuple2(values: readonly number[]): string {
  return `(${values[0] ?? 0}, ${values[1] ?? 0})`
}

/** Build the masked pixel list and RGB buffer from a resized RGBA tile. */
function prepareMask(tile: RgbaImage): { pixels: MaskedPixel[]; count: number } {
  const pixels: MaskedPixel[] = []
  for (let y = 0; y < tile.height; y += 1) {
    for (let x = 0; x < tile.width; x += 1) {
      const index = y * tile.width + x
      const alpha = tile.data[index * 4 + 3] ?? 0
      if (alpha > 128) {
        pixels.push({
          x,
          y,
          r: tile.data[index * 4] ?? 0,
          g: tile.data[index * 4 + 1] ?? 0,
          b: tile.data[index * 4 + 2] ?? 0,
        })
      }
    }
  }
  return { pixels, count: pixels.length }
}

/** Model-facing description of the element offset audit. */
export const description = 'Locate each image slice by masked SSD search around its declared position and '
  + 'report offsets, RMSE scores, nearly transparent slices, and bad matches.'

/** Operation parameters mirroring the original `element_offset_audit.py` CLI flags. */
export const parameters = {
  pages: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page directories to audit (positional).',
  },
  search: {
    type: 'integer',
    description: 'Search radius in pixels (default 72).',
  },
  tol: {
    type: 'integer',
    description: 'Allowed offset in pixels (default 8).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the element offset audit for each page.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and per-page findings.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const search = args.search ?? SEARCH
  const tol = args.tol ?? TOL
  const lines: string[] = []
  const pages = args.pages ?? []
  try {
    for (const pageArg of pages) {
      const page = resolve(ctx.cwd, pageArg)
      const manifestPath = join(page, 'manifest.json')
      const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const manifest: Manifest = isRecord(raw) ? raw as Manifest : {}
      const elements: ManifestElement[] = Array.isArray(manifest.elements) ? manifest.elements : []
      const uiRoot = resolve(page, '..', '..')
      const eff = await readRgbImage(join(page, '效果图.png'))
      lines.push('', `═══ ${basename(page)} ═══`)
      const fixed: Array<{ z: unknown; name: unknown; anchor: [number, number]; delta: [number, number]; az: number; sc: number }> = []
      const bad: Array<{ z: unknown; name: unknown; az: number; sc: number }> = []
      const skipped: Array<{ z: unknown; name: unknown; size: [number, number]; count: number }> = []
      let ok = 0
      for (const element of elements) {
        const file = pyText(element.file ?? '')
        if (file.startsWith('text:')) continue
        let path = join(uiRoot, file)
        if (!existsSync(path)) path = join(page, file)
        if (!existsSync(path)) continue
        const original = await readRgbaImage(path)
        const fw = original.width
        const fh = original.height
        const x = Math.trunc(Number(element.x ?? 0))
        const y = Math.trunc(Number(element.y ?? 0))
        const w = Math.trunc(Number(element.w ?? 0))
        const h = Math.trunc(Number(element.h ?? 0))
        let size: [number, number]
        let anchor: [number, number]
        if (Math.abs(fw - 2 * w) <= 2 && Math.abs(fh - 2 * h) <= 2) {
          size = [w, h]
          anchor = [x, y]
        } else {
          size = [Math.max(1, pyRound(fw / 2)), Math.max(1, pyRound(fh / 2))]
          anchor = [x + Math.floor(w / 2) - Math.floor(size[0] / 2), y + Math.floor(h / 2) - Math.floor(size[1] / 2)]
        }
        const resized = await resizeRgbaImage(original, size[0], size[1])
        const { pixels, count } = prepareMask(resized)
        if (count < 24) {
          skipped.push({ z: element.z, name: element.name, size, count })
          continue
        }
        const result = bestOffset(eff, pixels, count, size[0], size[1], anchor, search)
        const dx = result[0]
        const dy = result[1]
        let sc = result[2]
        const az = Math.max(0, bestOffset(eff, pixels, count, size[0], size[1], anchor, 0)[2])
        sc = Math.max(0, sc)
        const imp = Math.sqrt(az) - Math.sqrt(sc)
        if (Math.max(Math.abs(dx), Math.abs(dy)) > tol && imp > 5) {
          fixed.push({ z: element.z, name: element.name, anchor, delta: [dx, dy], az, sc })
        } else {
          ok += 1
        }
        if (Math.sqrt(az) > 60) {
          bad.push({ z: element.z, name: element.name, az, sc })
        }
      }
      lines.push(`  定位一致(≤${tol}px): ${ok}  需修正: ${fixed.length}  匹配差(RMSE>60): ${bad.length}  `
        + `切片近乎全透明: ${skipped.length}`)
      if (skipped.length > 0) {
        lines.push('  ── 切片近乎全透明（引用疑似指向遮罩层而非可视层）──')
        for (const item of skipped) {
          lines.push(`   z${pyText(item.z)} ${nameColumn(item.name)} 1x ${tuple2(item.size)} 不透明像素仅 ${item.count}`)
        }
      }
      lines.push('  ── 需修正坐标 ──')
      for (const item of fixed) {
        lines.push(`   z${pyText(item.z)} ${nameColumn(item.name)} ${tuple2(item.anchor)} → +${tuple2(item.delta)}`
          + `  RMSE ${pyFloat(pyRound(Math.sqrt(item.az), 1))}→${pyFloat(pyRound(Math.sqrt(item.sc), 1))}`)
      }
      lines.push('  ── 匹配差（切片非本屏/被遮挡/非替换型）──')
      const badSorted = [...bad].sort((left, right) => right.az - left.az).slice(0, 16)
      for (const item of badSorted) {
        lines.push(`   z${pyText(item.z)} ${nameColumn(item.name)} `
          + `RMSE ${pyFloat(pyRound(Math.sqrt(item.az), 1))} → 最佳 ${pyFloat(pyRound(Math.sqrt(item.sc), 1))}`)
      }
    }
    return { exitCode: 0, output: lines.join('\n'), data: { pages } }
  } catch (error) {
    return {
      exitCode: 1,
      output: `[ERR] element_offset_audit 异常: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
