/**
 * Wrapper for MasterGo staging: assert exportScale, stage cutouts at 1x through
 * `stage-mastergo-assets`, and report import_list and PNG counts.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/staging-mastergo
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isDirectory,
  isFile,
  isRecord,
  pyJsonDumps,
  pyRepr,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import * as stageMastergoAssets from './stage-mastergo-assets.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const EXIT_OK = 0
const EXIT_INPUT = 2
const EXIT_SCALE = 3
const EXIT_RESIZE = 4
const OPS = ['stage'] as const

/** Model-facing description of the MasterGo staging wrapper. */
export const description = 'Assert the cutout package exportScale, stage MasterGo assets at 1x, and '
  + 'report import_list, layer, unique, duplicate, and PNG counts.'

/** Operation parameters mirroring the original `staging-mastergo.py` flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run (stage).',
  },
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
  exportScaleExpected: {
    type: 'integer',
    description: 'Expected manifest.exportScale (default 2 = @2x).',
  },
  importListName: {
    type: 'string',
    description: 'Import list file name (default import_list.json).',
  },
  nameMap: {
    type: 'string',
    description: 'Optional {z: assetName} JSON overriding names.',
  },
  resizeScript: {
    type: 'string',
    description: 'Accepted for CLI parity; sharp handles resizing.',
  },
  designerHome: {
    type: 'string',
    description: 'Designer installation directory (accepted for parity).',
  },
  json: {
    type: 'boolean',
    description: 'Emit only the protocol JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Convert a value with Python `int()` semantics for finite numeric input. */
function pyInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : null
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^[+-]?\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Assert exportScale and manifest basics. */
function assertExportScale(srcDisplay: string, srcAbs: string, expected: number): { rc: number; reason: string } {
  const manifestDisplay = join(srcDisplay, 'manifest.json')
  const manifestPath = resolve(srcAbs, 'manifest.json')
  if (!isFile(manifestPath)) return { rc: EXIT_INPUT, reason: `缺 manifest.json: ${manifestDisplay}` }
  let man: unknown
  try {
    man = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { rc: EXIT_INPUT, reason: `manifest.json 不可解析: ${errorMessage(error)}` }
  }
  if (!isRecord(man)) return { rc: EXIT_INPUT, reason: 'manifest.json 顶层不是对象' }
  for (const key of ['canvas', 'elements']) {
    if (!pyTruthy(man[key])) return { rc: EXIT_INPUT, reason: `manifest.json 缺 ${key}（坐标权威不成立）` }
  }
  const got = man.exportScale
  const gotInt = pyInt(got)
  if (gotInt === null) {
    return { rc: EXIT_SCALE, reason: `exportScale 缺失或非整数: ${pyRepr(got)}（期望 ${expected}）` }
  }
  if (gotInt !== expected) {
    return {
      rc: EXIT_SCALE,
      reason: `exportScale=${gotInt} ≠ ${expected}：切图包不是 @2x 导出，`
        + '1x 逻辑坐标口径不成立——重新导出或改 --export-scale-expected',
    }
  }
  return { rc: EXIT_OK, reason: '' }
}

/** Extract the last JSON object line from captured output. */
function lastJsonLine(text: string): JsonRecord {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0).reverse()
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) return parsed
    } catch (_error) {
      // Non-JSON lines are skipped.
      continue
    }
  }
  return {}
}

/** Emit one single-line JSON record. */
function emit(payload: JsonRecord): string {
  return pyJsonDumps(payload)
}

/**
 * Run the staging wrapper.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const srcDisplay = args.src
  const srcAbs = resolve(ctx.cwd, args.src)
  if (!isDirectory(srcAbs)) {
    const payload = { ok: false, rc: EXIT_INPUT, error: `cutout_src_not_found: ${srcDisplay}` }
    return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
  }
  const expected = args.exportScaleExpected ?? 2
  const assertion = assertExportScale(srcDisplay, srcAbs, expected)
  if (assertion.rc !== EXIT_OK) {
    const payload = { ok: false, rc: assertion.rc, error: assertion.reason, cutout_src: srcDisplay }
    return { exitCode: assertion.rc, output: emit(payload), data: payload }
  }
  const outAbs = resolve(ctx.cwd, args.out)
  const importListName = args.importListName ?? 'import_list.json'
  const child = await stageMastergoAssets.run({
    src: args.src,
    out: args.out,
    nameMap: args.nameMap ?? '',
    resizeScript: args.resizeScript ?? '',
  }, ctx)
  let rc = child.exitCode
  let captured = child.output
  const summary = lastJsonLine(captured)
  const listDisplay = join(args.out, importListName)
  const listPath = resolve(outAbs, importListName)
  let layers: unknown[] = []
  if (isFile(listPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(listPath, 'utf8'))
      layers = Array.isArray(parsed) ? parsed : []
    } catch (_error) {
      // Unreadable import lists count as empty.
      layers = []
    }
  }
  const uniq = layers.filter(layer => isRecord(layer) && !layer.dup_of)
  const dups = layers.filter(layer => isRecord(layer) && Boolean(layer.dup_of))
  let pngCount = 0
  try {
    pngCount = readdirSync(outAbs).filter(name => name.endsWith('.png')).length
  } catch (_error) {
    // Missing staging directories have no PNGs.
    pngCount = 0
  }
  if (rc === EXIT_OK && !isFile(listPath)) {
    rc = EXIT_RESIZE
    captured += `\n[ERR] 未产出 ${listDisplay}\n`
  }
  const payload = {
    ok: rc === EXIT_OK,
    rc,
    cutout_src: srcDisplay,
    staging: args.out,
    import_list: listDisplay,
    export_scale_expected: expected,
    layer_count: layers.length,
    unique_count: uniq.length,
    dup_count: dups.length,
    png_count: pngCount,
    ops_summary: summary,
  }
  const lines: string[] = []
  if (rc === EXIT_OK && args.json !== true) {
    lines.push(captured.trimEnd())
  } else if (rc !== EXIT_OK && captured.trim().length > 0) {
    lines.push(captured)
  }
  lines.push(emit(payload))
  return { exitCode: rc, output: lines.join('\n'), data: payload }
}
