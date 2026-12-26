/**
 * Read per-track swe-arch configuration and emit one field, code-inventory args, or constraints.
 * Converted from `arch_track_cfg.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/arch-track-cfg
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Track configuration path relative to the workspace root. */
const CFG = 'project/config/swe-arch-tracks.json'

/** Track marker path relative to the workspace root. */
const TRACK_FILE = 'project/runtime/swe-arch/track_current'

/** Fallback configuration when no track entry is declared. */
const FALLBACK: Record<string, unknown> = {
  baseline_doc: '',
  src_root: 'project/source/mpu/app',
  features_dirs: ['project/source/mpu/app/project/src/app'],
  common_dirs: [],
  sdk_dirs: [],
  sdk_modules: [],
  user_constraints: [],
}

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style `str` conversion for scalar JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return String(value)
}

/** POSIX shell quoting matching Python `shlex.quote`. */
function shlexQuote(value: string): string {
  if (value === '') return `${String.fromCharCode(39)}${String.fromCharCode(39)}`
  if (/^[\p{L}\p{N}_@%+=:,./-]+$/u.test(value)) return value
  return `'${value.replaceAll("'", '\'"\'"\'')}'`
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Model-facing description of the track config reader. */
export const description = 'Read the current swe-arch track configuration from project/config/swe-arch-tracks.json '
  + 'and emit one field, code-inventory arguments, or user constraints.'

/** Operation parameters mirroring the original `arch_track_cfg.py` CLI flags. */
export const parameters = {
  track: {
    type: 'string',
    description: 'Track override (mcu/mpu); defaults to the current track marker.',
  },
  field: {
    type: 'string',
    description: 'Single value or newline-joined list field to print.',
  },
  inventoryArgs: {
    type: 'boolean',
    description: 'Print quoted code-inventory arguments.',
  },
  constraints: {
    type: 'boolean',
    description: 'Print the user_constraints JSON array.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Load the track config and emit the selected view.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and emitted text.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const selected = [Boolean(args.field), Boolean(args.inventoryArgs), Boolean(args.constraints)]
    .filter(Boolean).length
  if (selected !== 1) {
    return {
      exitCode: 2,
      output: 'arch_track_cfg: --field / --inventory-args / --constraints 必须且只能指定一个',
    }
  }
  const cfgPath = resolve(ctx.cwd, CFG)
  const trackPath = resolve(ctx.cwd, TRACK_FILE)
  const track = args.track
    || (existsSync(trackPath) ? readFileSync(trackPath, 'utf8').trim() : '')

  let cfg: JsonRecord = { ...FALLBACK }
  if (existsSync(cfgPath)) {
    let tracks: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(cfgPath, 'utf8'))
      const tracksRaw = isRecord(parsed) ? parsed.tracks : undefined
      tracks = isRecord(tracksRaw) ? tracksRaw : {}
    } catch (error) {
      return { exitCode: 1, output: `arch_track_cfg: ${CFG} 非法 JSON: ${errorMessage(error)}` }
    }
    if (typeof track === 'string' && Object.hasOwn(tracks, track) && isRecord(tracks[track])) {
      cfg = { ...FALLBACK, ...tracks[track] }
    }
  }

  if (args.field) {
    const value = cfg[args.field] ?? ''
    return {
      exitCode: 0,
      output: Array.isArray(value) ? value.map(item => pyStr(item)).join('\n') : pyStr(value),
    }
  }
  if (args.inventoryArgs) {
    const parts: string[] = []
    const pairs: [string, string][] = [
      ['--features-dir', 'features_dirs'],
      ['--common-dir', 'common_dirs'],
      ['--sdk-dir', 'sdk_dirs'],
      ['--sdk-module', 'sdk_modules'],
    ]
    for (const [flag, key] of pairs) {
      const values = cfg[key]
      if (!Array.isArray(values)) continue
      for (const value of values) {
        parts.push(flag, shlexQuote(pyStr(value)))
      }
    }
    return { exitCode: 0, output: parts.join(' ') }
  }
  const source = `project/config/swe-arch-tracks.json#${track || '(default)'}`
  const constraints = Array.isArray(cfg.user_constraints) ? cfg.user_constraints : []
  return {
    exitCode: 0,
    output: JSON.stringify(constraints.map(item => `[${source}] ${pyStr(item)}`), null, 2),
  }
}
