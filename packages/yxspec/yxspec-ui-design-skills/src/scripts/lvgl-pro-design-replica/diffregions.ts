/**
 * Report differing regions and grid hot spots between a base image and a comparison image.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/diffregions
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, formatIntTuple, pyFixed } from './script-utils.ts'
import { readRgbImage, resizeRgb, writeRgbPng } from './image-io.ts'
import type { RgbImage } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Convert an RGB difference triple to Pillow's ITU-R 601-2 luma value. */
function luma(r: number, g: number, b: number): number {
  return (r * 19595 + g * 38470 + b * 7471 + 32768) >> 16
}

/** Model-facing description of the diff region reporter. */
export const description = 'Diff two images with a tolerance and report the difference bounding box, '
  + 'significant pixel count, and grid hot spots.'

/** Operation parameters mirroring the original `diffregions.py` CLI arguments. */
export const parameters = {
  base: {
    type: 'string',
    required: true,
    description: 'Base image path.',
  },
  comp: {
    type: 'string',
    required: true,
    description: 'Comparison image path.',
  },
  tol: {
    type: 'integer',
    default: 8,
    description: 'Luma difference tolerance (default 8).',
  },
  grid: {
    type: 'integer',
    default: 16,
    description: 'Number of hot-spot grid cells per axis (default 16).',
  },
  out: {
    type: 'string',
    default: '',
    description: 'Optional visualization output path with a red bounding-box outline.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One hot-spot grid count with its first-seen order. */
interface HotCell {
  gx: number
  gy: number
  count: number
  order: number
}

/**
 * Run image region diffing.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and structured diff summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const tol = args.tol ?? 8
    const grid = args.grid ?? 16
    if (grid <= 0) throw new Error('grid must be positive')
    const a = await readRgbImage(resolve(ctx.cwd, args.base))
    let b = await readRgbImage(resolve(ctx.cwd, args.comp))
    const lines: string[] = []
    if (a.width !== b.width || a.height !== b.height) {
      b = await resizeRgb(b, a.width, a.height)
      lines.push(
        `⚠ 对比图 (${b.width}, ${b.height})→(${a.width}, ${a.height}) 已缩放适配`
        + '(结果含插值噪声,热点定位 ±2px)',
      )
    }
    const width = a.width
    const height = a.height
    let bbox: [number, number, number, number] | null = null
    let count = 0
    const hot = new Map<string, HotCell>()
    let order = 0
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 3
        const r = Math.abs((a.data[offset] ?? 0) - (b.data[offset] ?? 0))
        const g = Math.abs((a.data[offset + 1] ?? 0) - (b.data[offset + 1] ?? 0))
        const bl = Math.abs((a.data[offset + 2] ?? 0) - (b.data[offset + 2] ?? 0))
        if (luma(r, g, bl) > tol) {
          count += 1
          if (bbox === null) bbox = [x, y, x, y]
          else {
            if (x < bbox[0]) bbox[0] = x
            if (y < bbox[1]) bbox[1] = y
            if (x > bbox[2]) bbox[2] = x
            if (y > bbox[3]) bbox[3] = y
          }
          const gx = Math.floor((x * grid) / width)
          const gy = Math.floor((y * grid) / height)
          const key = `${gx},${gy}`
          const cell = hot.get(key)
          if (cell === undefined) hot.set(key, { gx, gy, count: 1, order })
          else cell.count += 1
          order += 1
        }
      }
    }
    if (bbox === null) {
      lines.push('no differences')
      return {
        exitCode: 0,
        output: lines.join('\n'),
        data: { bbox: null, count: 0, tolerance: tol, hotspots: [] },
      }
    }
    const percent = pyFixed((count * 100.0) / (width * height), 2)
    lines.push(`差异 bbox: ${formatIntTuple(bbox)}  显著像素 ${count} (${percent}%)  容差 ${tol}`)
    const top = [...hot.values()]
      .sort((left, right) => (right.count - left.count) || (left.order - right.order))
      .slice(0, 5)
    for (const cell of top) {
      const x0 = Math.floor((cell.gx * width) / grid)
      const y0 = Math.floor((cell.gy * height) / grid)
      const x1 = Math.floor(((cell.gx + 1) * width) / grid)
      const y1 = Math.floor(((cell.gy + 1) * height) / grid)
      lines.push(
        `  热点网格 (${cell.gx},${cell.gy})/(${grid}x${grid}) 区域≈`
        + `(${x0},${y0})~(${x1},${y1}) 差异 ${cell.count}px`,
      )
    }
    if (args.out !== undefined && args.out.length > 0) {
      const vis: RgbImage = { width: b.width, height: b.height, data: b.data.slice() }
      const [x0, y0, x1, y1] = bbox
      for (let y = Math.max(0, y0); y <= Math.min(vis.height - 1, y1); y += 1) {
        for (let x = Math.max(0, x0); x <= Math.min(vis.width - 1, x1); x += 1) {
          if (x < x0 + 3 || x > x1 - 3 || y < y0 + 3 || y > y1 - 3) {
            const offset = (y * vis.width + x) * 3
            vis.data[offset] = 255
            vis.data[offset + 1] = 0
            vis.data[offset + 2] = 0
          }
        }
      }
      await writeRgbPng(resolve(ctx.cwd, args.out), vis)
      lines.push(`可视化 → ${args.out}`)
    }
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: {
        bbox,
        count,
        tolerance: tol,
        hotspots: top.map(cell => ({ gx: cell.gx, gy: cell.gy, count: cell.count })),
        visualization: args.out ?? '',
      },
    }
  } catch (error) {
    const message = errorMessage(error)
    return { exitCode: 1, output: message, data: { ok: false, error: message } }
  }
}
