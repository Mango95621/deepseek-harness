/**
 * Make 1x LVGL images from @2x design slices, keeping the originals in `images_2x_backup`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/downscale-2x
 */

import { copyFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage } from './script-utils.ts'
import { readRgbaImage, resizeRgba, writeRgbaPng } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Usage text printed when no slice arguments are supplied. */
const USAGE = `Make 1x LVGL images from @2x design slices.

RGBA + LANCZOS to half size: the same method the project's existing 1x
images were made with (it reproduces them exactly). The @2x original is copied
to UI_DIR/images_2x_backup/NAME.png, the 1x result goes to UI_DIR/images/NAME.png.
Register each NAME in globals.xml afterwards:
  <data name="NAME" src_path="images/NAME.png" color_format="argb8888" />

usage:
  python downscale_2x.py UI_DIR NAME=PATH_TO_2X_SLICE.png [NAME=... ...]

NAME must be a valid C identifier (no spaces), e.g.
  python downscale_2x.py E:/proj/ui "qt_scrollbar=D:/design/通话记录/图片/qt_progress bar.png"`

/** Model-facing description of the @2x downscaler. */
export const description = 'Downscale @2x RGBA design slices to 1x LVGL images with Lanczos resampling, '
  + 'backing up the originals under images_2x_backup.'

/** Operation parameters mirroring the original `downscale_2x.py` CLI arguments. */
export const parameters = {
  uiDir: {
    type: 'string',
    required: true,
    description: 'LVGL Pro project UI directory.',
  },
  slices: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'NAME=PATH_TO_2X_SLICE.png entries to downscale.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run @2x slice downscaling.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and converted slice names.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const slices = args.slices
  if (slices.length === 0) {
    return { exitCode: 1, output: USAGE }
  }
  const uiDir = resolve(ctx.cwd, args.uiDir)
  mkdirSync(join(uiDir, 'images'), { recursive: true })
  mkdirSync(join(uiDir, 'images_2x_backup'), { recursive: true })
  const lines: string[] = []
  const converted: string[] = []
  try {
    for (const arg of slices) {
      const eq = arg.indexOf('=')
      if (eq < 0) throw new Error('not enough values to unpack (expected 2, got 1)')
      const name = arg.slice(0, eq)
      const srcArg = arg.slice(eq + 1)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`bad name '${name}': use letters, digits and _ only`)
      }
      const src = resolve(ctx.cwd, srcArg)
      const two = await readRgbaImage(src)
      if (two.width % 2 !== 0 || two.height % 2 !== 0) {
        throw new Error(`${srcArg}: (${two.width}, ${two.height}) is not an even @2x size`)
      }
      const size: [number, number] = [Math.floor(two.width / 2), Math.floor(two.height / 2)]
      copyFileSync(src, join(uiDir, 'images_2x_backup', `${name}.png`))
      const resized = await resizeRgba(two, size[0], size[1])
      await writeRgbaPng(join(uiDir, 'images', `${name}.png`), resized)
      converted.push(name)
      lines.push(`${name}: (${two.width}, ${two.height}) -> (${size[0]}, ${size[1]})`)
    }
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: { converted },
    }
  } catch (error) {
    const message = errorMessage(error)
    lines.push(message)
    return {
      exitCode: 1,
      output: lines.join('\n'),
      data: { ok: false, error: message, converted },
    }
  }
}
