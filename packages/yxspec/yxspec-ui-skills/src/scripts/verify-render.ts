/**
 * Assembly acceptance check: compose the expected image from staged 1x layers at
 * manifest coordinates and compare it with the official assembled render.
 * Converted from `verify_render.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/verify-render
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  alphaCompositeRgba,
  isRecord,
  pyRound,
  readRgbImage,
  readRgbaImage,
  resizeRgbImage,
  rgbaToRgb,
  writeRgbPng,
} from './uiue-verify.ts'
import type { JsonRecord, Manifest, ManifestElement, RgbaImage } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Create an opaque black RGBA canvas. */
function createCanvas(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4)
  for (let index = 3; index < data.length; index += 4) data[index] = 255
  return { width, height, data }
}

/** Model-facing description of the render verification. */
export const description = 'Compose staged 1x layers at manifest coordinates and compare the expected RGB image '
  + 'with the official assembled render; passes when mean_abs_diff <= threshold.'

/** Operation parameters mirroring the original `verify_render.py` CLI flags. */
export const parameters = {
  src: {
    type: 'string',
    required: true,
    description: 'Cutout directory containing manifest.json.',
  },
  staging: {
    type: 'string',
    required: true,
    description: 'Staging directory containing import_list.json.',
  },
  official: {
    type: 'string',
    description: 'Official assembled render PNG; defaults to <src>/组装渲染.png.',
  },
  threshold: {
    type: 'number',
    description: 'Passing mean absolute difference threshold (default 2.0).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the render verification.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON summary line, and structured summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const threshold = args.threshold ?? 2.0
  const src = resolve(ctx.cwd, args.src)
  const staging = resolve(ctx.cwd, args.staging)
  try {
    const manifestRaw: unknown = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8'))
    const manifest: Manifest = isRecord(manifestRaw) ? manifestRaw as Manifest : {}
    const elements: ManifestElement[] = Array.isArray(manifest.elements) ? manifest.elements : []
    const xy = new Map<unknown, [number, number]>()
    for (const element of elements) {
      xy.set(element.z, [Math.trunc(Number(element.x ?? 0)), Math.trunc(Number(element.y ?? 0))])
    }
    const canvasInfo = isRecord(manifest.canvas) ? manifest.canvas : {}
    const width = Math.trunc(Number(canvasInfo.w ?? 0))
    const height = Math.trunc(Number(canvasInfo.h ?? 0))
    const layersRaw: unknown = JSON.parse(readFileSync(join(staging, 'import_list.json'), 'utf8'))
    const layers: JsonRecord[] = Array.isArray(layersRaw) ? layersRaw.filter(isRecord) : []
    const canvas = createCanvas(width, height)
    const ordered = [...layers].sort((left, right) => Number(left.z ?? 0) - Number(right.z ?? 0))
    for (const layer of ordered) {
      const layerPath = resolve(ctx.cwd, String(layer.path ?? ''))
      const image = await readRgbaImage(layerPath)
      const coordinate = xy.get(layer.z)
      if (coordinate === undefined) throw new Error(`KeyError: ${String(layer.z)}`)
      alphaCompositeRgba(canvas, image, coordinate[0], coordinate[1])
    }
    const expected = rgbaToRgb(canvas)
    const compositePath = join(staging, 'expected_composite.png')
    await writeRgbPng(compositePath, expected)
    const officialPath = args.official ? resolve(ctx.cwd, args.official) : join(src, '组装渲染.png')
    let official = await readRgbImage(officialPath)
    if (official.width !== expected.width || official.height !== expected.height) {
      official = await resizeRgbImage(official, expected.width, expected.height)
    }
    let sum = 0
    const pixels = Math.min(expected.width * expected.height, official.width * official.height)
    for (let index = 0; index < pixels; index += 1) {
      const offset = index * 3
      sum += Math.abs((expected.data[offset] ?? 0) - (official.data[offset] ?? 0))
        + Math.abs((expected.data[offset + 1] ?? 0) - (official.data[offset + 1] ?? 0))
        + Math.abs((expected.data[offset + 2] ?? 0) - (official.data[offset + 2] ?? 0))
    }
    const mean = sum / (pixels * 3)
    const payload = {
      mean_abs_diff: pyRound(mean, 3),
      pass: mean <= threshold,
      composite: compositePath,
      official: officialPath,
      note: 'mean<=threshold 视为坐标/素材还原正确',
    }
    return { exitCode: 0, output: JSON.stringify(payload), data: payload }
  } catch (error) {
    return {
      exitCode: 1,
      output: `[ERR] verify_render 异常: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
