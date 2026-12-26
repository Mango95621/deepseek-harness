/**
 * Screenshot minus true background ink diff: reports per-element ink pixel counts
 * and flags elements that were not rendered at all. Converted from `ink_diff.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/ink-diff
 */

import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyJoin,
  pyText,
  readRgbImage,
} from './uiue-verify.ts'
import type { Manifest, ManifestElement } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_INPUT = 2

/** One element's ink measurement. */
interface InkRow {
  z: unknown
  name: unknown
  ink: number
  max_diff: number
  box: [number, number, number, number]
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Emit one compact JSON line and return the script result. */
function emitJson(payload: Record<string, unknown>, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(payload), data: payload }
}

/** Model-facing description of the ink diff. */
export const description = 'Diff the reference screenshot against a true background image and count ink pixels '
  + 'inside each declared element box; unrendered elements (ink == 0) should not be built.'

/** Operation parameters mirroring the original `ink_diff.py` CLI flags. */
export const parameters = {
  page: {
    type: 'string',
    required: true,
    description: 'Page directory containing manifest.json and 效果图.png.',
  },
  bg: {
    type: 'string',
    required: true,
    description: 'True background PNG with the same dimensions as the reference image.',
  },
  expect: {
    type: 'string',
    description: 'Reference image file name (default 效果图).',
  },
  threshold: {
    type: 'integer',
    description: 'Per-pixel max channel difference threshold (default 40).',
  },
  json: {
    type: 'boolean',
    description: 'Suppress the human-readable per-element list.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the ink diff.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (2 for unreadable inputs), per-element list, and JSON summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const expectArg = args.expect ?? '效果图'
  const threshold = args.threshold ?? 40
  const page = resolve(ctx.cwd, args.page)
  const manifestPath = join(page, 'manifest.json')
  if (!isFile(manifestPath)) {
    return emitJson({ ok: false, error: `manifest_not_found: ${manifestPath}` }, EXIT_INPUT)
  }
  const shotPath = pyJoin(page, expectArg.endsWith('.png') ? expectArg : `${expectArg}.png`)
  const bgResolved = resolve(ctx.cwd, args.bg)
  if (!isFile(shotPath) || !isFile(bgResolved)) {
    return emitJson({ ok: false, error: `image_not_found: ${shotPath} | ${args.bg}` }, EXIT_INPUT)
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const manifest: Manifest = isRecord(raw) ? raw as Manifest : {}
    const elements: ManifestElement[] = Array.isArray(manifest.elements) ? manifest.elements : []
    const shot = await readRgbImage(shotPath)
    const bg = await readRgbImage(bgResolved)
    if (shot.width !== bg.width || shot.height !== bg.height) {
      return emitJson({
        ok: false,
        error: `size_mismatch: 效果图 ${shot.width}x${shot.height} vs 底图 ${bg.width}x${bg.height}`,
      }, EXIT_INPUT)
    }
    const width = shot.width
    const height = shot.height
    const diff = new Uint8Array(width * height)
    for (let index = 0; index < width * height; index += 1) {
      const offset = index * 3
      const value = Math.max(
        Math.abs((shot.data[offset] ?? 0) - (bg.data[offset] ?? 0)),
        Math.abs((shot.data[offset + 1] ?? 0) - (bg.data[offset + 1] ?? 0)),
        Math.abs((shot.data[offset + 2] ?? 0) - (bg.data[offset + 2] ?? 0)),
      )
      diff[index] = value
    }
    const ordered = [...elements].sort((left, right) => Number(left.z ?? 0) - Number(right.z ?? 0))
    const rows: InkRow[] = []
    const unrendered: InkRow[] = []
    for (const element of ordered) {
      const x = Math.trunc(Number(element.x ?? 0))
      const y = Math.trunc(Number(element.y ?? 0))
      const w = Math.trunc(Number(element.w ?? 0))
      const h = Math.trunc(Number(element.h ?? 0))
      const x0 = Math.max(0, x)
      const y0 = Math.max(0, y)
      const x1 = Math.min(width, x + w)
      const y1 = Math.min(height, y + h)
      let ink = 0
      let maxDiff = 0
      if (x1 > x0 && y1 > y0) {
        for (let py = y0; py < y1; py += 1) {
          for (let px = x0; px < x1; px += 1) {
            const value = diff[py * width + px] ?? 0
            if (value > threshold) ink += 1
            if (value > maxDiff) maxDiff = value
          }
        }
      }
      const row: InkRow = {
        z: element.z ?? null,
        name: element.name ?? null,
        ink,
        max_diff: maxDiff,
        box: [x, y, w, h],
      }
      rows.push(row)
      if (ink === 0) unrendered.push(row)
    }
    const lines: string[] = []
    if (!args.json) {
      lines.push(`元素 ${rows.length}；未渲染（ink==0）${unrendered.length}`)
      for (const row of unrendered) {
        lines.push(`  ✗ z${pyText(row.z)} ${pyText(row.name)}  box=[${row.box[0]}, ${row.box[1]}, ${row.box[2]}, ${row.box[3]}]  max_diff=${row.max_diff}`
          + `（差分最大差 ${row.max_diff}、无一像素 >${threshold}）`)
      }
    }
    const payload = {
      ok: true,
      page,
      bg: args.bg,
      threshold,
      element_count: rows.length,
      unrendered_count: unrendered.length,
      unrendered,
      elements: rows,
      note: 'unrendered 的元素**不要建**（效果图上没画）；本判据必须逐屏跑，不能跨屏推断',
    }
    lines.push(JSON.stringify(payload))
    return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
  } catch (error) {
    return emitJson({
      ok: false,
      error: `exception: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    }, 1)
  }
}
