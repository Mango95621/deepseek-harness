/**
 * Find the best offset of an opaque slice inside a render using brute-force mean error.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/find-image
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, pyFixed } from './script-utils.ts'
import { readRgbImage, readRgbaImage, resizeRgba } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Parse a comma-separated integer pair like `540,600`. */
function parseRange(raw: string): [number, number] {
  const parts = raw.split(',')
  if (parts.length !== 2) throw new Error(`invalid range: ${raw}`)
  const values = parts.map((part) => {
    const text = part.trim()
    if (!/^[+-]?\d+$/.test(text)) throw new Error(`invalid integer: ${part}`)
    return Number.parseInt(text, 10)
  })
  return [values[0] ?? 0, values[1] ?? 0]
}

/** Model-facing description of the slice locator. */
export const description = 'Locate a UI slice inside a design render or simulator capture by '
  + 'minimizing the mean absolute RGB error over the slice opaque pixels.'

/** Operation parameters mirroring the original `find_image.py` CLI arguments. */
export const parameters = {
  slice: {
    type: 'string',
    required: true,
    description: 'Slice image path.',
  },
  render: {
    type: 'string',
    required: true,
    description: 'Design render or simulator capture path.',
  },
  x: {
    type: 'string',
    default: '0,9999',
    description: 'Search range of the left edge, for example 540,600.',
  },
  y: {
    type: 'string',
    default: '0,9999',
    description: 'Search range of the top edge.',
  },
  half: {
    type: 'boolean',
    description: 'Resize an @2x slice to half size with Lanczos before matching.',
  },
  alpha: {
    type: 'number',
    default: 0.9,
    description: 'Slice pixels with alpha above this value are compared (default 0.9).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run brute-force slice offset matching.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, best-offset report, and candidate list.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    let slice = await readRgbaImage(resolve(ctx.cwd, args.slice))
    if (args.half) {
      slice = await resizeRgba(slice, Math.floor(slice.width / 2), Math.floor(slice.height / 2))
    }
    const alphaThreshold = args.alpha ?? 0.9
    const maskOffsets: number[] = []
    for (let index = 0; index < slice.width * slice.height; index += 1) {
      const alpha = slice.data[index * 4 + 3] ?? 0
      if (alpha / 255.0 > alphaThreshold) maskOffsets.push(index)
    }
    if (maskOffsets.length === 0) {
      throw new Error('the slice has no opaque pixels; lower --alpha')
    }
    const refR = new Uint8Array(maskOffsets.length)
    const refG = new Uint8Array(maskOffsets.length)
    const refB = new Uint8Array(maskOffsets.length)
    for (let i = 0; i < maskOffsets.length; i += 1) {
      const index = maskOffsets[i] ?? 0
      refR[i] = slice.data[index * 4] ?? 0
      refG[i] = slice.data[index * 4 + 1] ?? 0
      refB[i] = slice.data[index * 4 + 2] ?? 0
    }
    const render = await readRgbImage(resolve(ctx.cwd, args.render))
    const h = slice.height
    const w = slice.width
    const [rawX0, rawX1] = parseRange(args.x ?? '0,9999')
    const [rawY0, rawY1] = parseRange(args.y ?? '0,9999')
    const x0 = rawX0
    const y0 = rawY0
    const x1 = Math.min(rawX1, render.width - w)
    const y1 = Math.min(rawY1, render.height - h)
    const maskX: number[] = []
    const maskY: number[] = []
    for (const index of maskOffsets) {
      maskX.push(index % w)
      maskY.push(Math.floor(index / w))
    }
    const results: Array<{ error: number; x: number; y: number }> = []
    const startY = Math.max(0, y0)
    const startX = Math.max(0, x0)
    for (let y = startY; y <= y1; y += 1) {
      for (let x = startX; x <= x1; x += 1) {
        let sum = 0
        for (let i = 0; i < maskOffsets.length; i += 1) {
          const offset = ((y + (maskY[i] ?? 0)) * render.width + (x + (maskX[i] ?? 0))) * 3
          sum += Math.abs((render.data[offset] ?? 0) - (refR[i] ?? 0))
          sum += Math.abs((render.data[offset + 1] ?? 0) - (refG[i] ?? 0))
          sum += Math.abs((render.data[offset + 2] ?? 0) - (refB[i] ?? 0))
        }
        const error = sum / (maskOffsets.length * 3)
        results.push({ error, x, y })
      }
    }
    if (results.length === 0) throw new Error('empty search window')
    results.sort((left, right) => (left.error - right.error) || (left.x - right.x) || (left.y - right.y))
    const best = results[0]
    if (best === undefined) throw new Error('empty search window')
    const lines = [
      `${args.slice}: ${w}x${h}, best x=${best.x} y=${best.y}  mean error ${pyFixed(best.error, 2)}`,
    ]
    for (const candidate of results.slice(1, 4)) {
      lines.push(
        `    next: x=${candidate.x} y=${candidate.y}  mean error ${pyFixed(candidate.error, 2)}`,
      )
    }
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: {
        slice: args.slice,
        width: w,
        height: h,
        best: { x: best.x, y: best.y, mean_error: best.error },
        candidates: results.slice(1, 4).map(item => ({ x: item.x, y: item.y, mean_error: item.error })),
      },
    }
  } catch (error) {
    const message = errorMessage(error)
    return { exitCode: 1, output: message, data: { ok: false, error: message } }
  }
}
