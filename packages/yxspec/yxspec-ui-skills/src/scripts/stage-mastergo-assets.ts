/**
 * Stage MasterGo cutout assets at 1x, deduplicate them by decoded pixel md5,
 * and write import_list.json plus the unique PNG files.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/stage-mastergo-assets
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isDirectory,
  isFile,
  isRecord,
  pyJsonDumps,
  readImageSize,
  readPngRgba,
  resizeImageToPng,
  splitext,
  textOf,
  writeJsonFile,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Known semantic asset names by layer z; unknown layers fall back to zNN_<ascii>. */
export const DEFAULT_NAMES: Readonly<Record<number, string>> = {
  1: 'bg_red_glow',
  2: 'bg_main_mask',
  3: 'icon_phone',
  4: 'icon_bt',
  5: 'signal_bar_4',
  6: 'signal_bar_3',
  7: 'signal_bar_2',
  8: 'signal_bar_1',
  9: 'net_4g',
  10: 'wifi_dot',
  11: 'wifi_arc3',
  12: 'wifi_arc2',
  13: 'wifi_arc1',
  14: 'ind_turn_left',
  15: 'ind_low_beam',
  16: 'ind_turn_right',
  17: 'text_clock_2030',
  18: 'seat_heat_lv3',
  19: 'seat_heat_base1',
  20: 'seat_heat_base2',
  21: 'seat_heat_base3',
  22: 'seat_heat_line1',
  23: 'seat_heat_line2',
  24: 'seat_heat_line3',
  25: 'icon_gps',
  26: 'bottom_frame_left',
  27: 'bottom_frame_right',
  28: 'battery_track',
  29: 'battery_fill',
  30: 'text_range_000',
  31: 'unit_km_range',
  32: 'text_soc_100',
  33: 'unit_percent',
  34: 'title_trip',
  35: 'text_trip_val',
  36: 'unit_km_trip',
  37: 'title_odo',
  38: 'unit_km_odo',
  39: 'text_odo_val',
  40: 'handlebar_left',
  41: 'handlebar_right',
  42: 'unit_kw',
  43: 'text_pwr_50',
  44: 'text_kw_3_2',
  45: 'unit_pct_pwr',
  46: 'gauge_ring',
  47: 'gear_p',
}

/** Designer install directory candidates for resize-script discovery. */
const DESIGNER_ROOTS = [
  ...['f', 'e', 'd', 'g', 'c'].flatMap(drive => ['lvgl_designer', 'lvgl_ui_designer'].map(sub => `/mnt/${drive}/${sub}`)),
  'C:\\lvgl_designer',
  'D:\\lvgl_designer',
  'E:\\lvgl_designer',
  'F:\\lvgl_designer',
]

const FALLBACK_TRANS: ReadonlyArray<readonly [string, string]> = [
  ['蒙版', 'mask'],
  ['椭圆形', 'ellipse'],
  ['路径', 'path'],
  ['直线', 'line'],
  ['组', 'group'],
  ['矩形', 'rect'],
  ['左', 'left'],
  ['右', 'right'],
  ['上', 'top'],
  ['下', 'bottom'],
  ['中', 'mid'],
  ['图', 'img'],
  ['标', 'icon'],
]

/** Model-facing description of the MasterGo asset staging step. */
export const description = 'Stage MasterGo cutouts at 1x, deduplicate by decoded pixel md5, and write '
  + 'import_list.json with the unique PNG files (sharp performs the resize).'

/** Operation parameters mirroring the original `stage_mastergo_assets.py` flags. */
export const parameters = {
  src: {
    type: 'string',
    required: true,
    description: 'Cutout directory containing manifest.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Staging output directory.',
  },
  nameMap: {
    type: 'string',
    description: 'Optional JSON mapping {"z": "asset_name"} overriding names.',
  },
  resizeScript: {
    type: 'string',
    description: 'Accepted for CLI parity; resizing is handled by sharp without spawning Python.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Locate the official resize-image.py (kept for diagnostics and CLI parity).
 * @param explicit - explicit path override.
 * @returns the first existing candidate path, or null.
 */
export function findResizeScript(explicit?: string): string | null {
  const rel = join('scripts', 'resize-image.py')
  const candidates: string[] = []
  if (explicit !== undefined && explicit.length > 0) candidates.push(explicit)
  if ((process.env.LVGL_RESIZE_SCRIPT ?? '').length > 0) {
    candidates.push(process.env.LVGL_RESIZE_SCRIPT ?? '')
  }
  candidates.push(join(homedir(), '.claude', 'skills', 'beken-lvgl-ui-designer', rel))
  candidates.push(join(homedir(), '.zcode', 'skills', 'beken-lvgl-ui-designer', rel))
  const homes = (process.env.LVGL_DESIGNER_HOME ?? '').length > 0 ? [process.env.LVGL_DESIGNER_HOME ?? ''] : []
  for (const root of [...homes, ...DESIGNER_ROOTS]) {
    if (!isDirectory(root)) continue
    let names: string[] = []
    try {
      names = readdirSync(root).sort()
    } catch (_error) {
      // Unreadable designer roots contribute no candidates.
      continue
    }
    for (const name of names) {
      candidates.push(join(root, name, 'resources', 'ai-skill', 'beken-lvgl-ui-designer', rel))
    }
  }
  for (const candidate of candidates) {
    if (candidate.length > 0 && isFile(candidate)) return candidate
  }
  return null
}

/**
 * Translate an original layer name into a C-safe asset name.
 * @param raw - original MasterGo name.
 * @returns the ASCII-safe lowercase asset name.
 */
export function asciiName(raw: string): string {
  let value = raw
  for (const [cn, en] of FALLBACK_TRANS) value = value.replaceAll(cn, en)
  value = value.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '').toLowerCase()
  return value.length > 0 ? value : 'img'
}

/** Coerce a value to an integer. */
function intOf(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.trunc(number)
}

/** Print a single-line JSON error and stop with exit code 1. */
function errorResult(payload: JsonRecord): ScriptResult {
  return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
}

/**
 * Stage cutouts, resize to manifest dimensions, deduplicate by pixel md5, and
 * write import_list.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary/error line, and structured summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const srcAbs = resolve(ctx.cwd, args.src)
  const outAbs = resolve(ctx.cwd, args.out)
  try {
    const manifestPath = resolve(srcAbs, 'manifest.json')
    const manifestRaw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isRecord(manifestRaw)) throw new Error('manifest.json 顶层不是对象')
    const manifest = manifestRaw
    const nameMap = new Map<number, string>()
    if ((args.nameMap ?? '').length > 0) {
      const parsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.nameMap ?? ''), 'utf8'))
      if (!isRecord(parsed)) throw new Error('name map must be an object')
      for (const [key, value] of Object.entries(parsed)) {
        const numericKey = Number(key)
        if (Number.isNaN(numericKey)) throw new Error(`invalid name-map key: ${key}`)
        nameMap.set(numericKey, typeof value === 'string' ? value : String(value))
      }
    }
    mkdirSync(outAbs, { recursive: true })
    const used = new Set<string>()
    const results: JsonRecord[] = []
    const seenHash = new Map<string, string>()
    const elementsRaw = Array.isArray(manifest.elements) ? manifest.elements : []
    const elements = elementsRaw.filter(isRecord).sort((a, b) => Number(a.z ?? 0) - Number(b.z ?? 0))
    for (const element of elements) {
      const zRaw = element.z
      const zNumber = Number(zRaw)
      const file = textOf(element.file)
      const fallback = asciiName(`z${String(zNumber).padStart(2, '0')}_${splitext(basename(file))[0]}`)
      let name = nameMap.get(zNumber) || DEFAULT_NAMES[zNumber] || fallback
      const base = name
      let suffix = 2
      while (used.has(name)) {
        name = `${base}_${suffix}`
        suffix++
      }
      used.add(name)
      const srcPath = resolve(srcAbs, file)
      const outPath = resolve(outAbs, `${name}.png`)
      const w = intOf(element.w, 0)
      const h = intOf(element.h, 0)
      let existingMatches = false
      if (isFile(outPath)) {
        try {
          const size = await readImageSize(outPath)
          existingMatches = size.width === w && size.height === h
        } catch (_error) {
          // Unreadable existing outputs are recreated.
          existingMatches = false
        }
      }
      if (!existingMatches) {
        try {
          await resizeImageToPng(srcPath, outPath, w, h)
        } catch (error) {
          return errorResult({ error: 'resize 失败', z: zRaw ?? null, detail: { ok: false, error: errorMessage(error) } })
        }
      }
      const rgba = await readPngRgba(outPath)
      const digest = createHash('md5').update(rgba.data).digest('hex')
      const dupOf = seenHash.get(digest) ?? null
      if (dupOf === null) seenHash.set(digest, name)
      results.push({
        z: zRaw ?? null,
        name,
        asset: `${name}.png`,
        path: join(args.out, `${name}.png`),
        w,
        h,
        dup_of: dupOf,
      })
    }
    const listPath = resolve(outAbs, 'import_list.json')
    writeJsonFile(listPath, results, 1)
    const uniq = results.filter(item => !item.dup_of)
    const dups = results.filter(item => Boolean(item.dup_of)).map(item => [item.z, item.name, item.dup_of])
    const summary = {
      total: results.length,
      unique: uniq.length,
      dedup: dups,
      assets: uniq.map(item => item.name),
    }
    return { exitCode: 0, output: pyJsonDumps(summary), data: summary }
  } catch (error) {
    return { exitCode: 1, output: `${error instanceof Error ? error.name : 'Error'}: ${errorMessage(error)}` }
  }
}
