/**
 * Soft zone-count assertion for sw-shared-types classification output.
 * Converted from `if_zone_assert.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/if-zone-assert
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Zone list field names. */
const ZONE_LISTS = ['new_definitions', 'existing_shared_types', 'upstream_gaps'] as const

/** Expected summary count key per zone. */
const ZONE_COUNT_KEYS: Record<(typeof ZONE_LISTS)[number], string> = {
  new_definitions: 'new_count',
  existing_shared_types: 'existing_count',
  upstream_gaps: 'upstream_gap_count',
}

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style repr of a list of strings. */
function pyList(items: string[]): string {
  const repr = (value: string): string => {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  return `[${items.map(item => repr(item)).join(', ')}]`
}

/** Extract a type name from a zone item. */
function typeName(item: unknown): string {
  if (isRecord(item)) return String(item.type_name || item.name || item)
  return String(item)
}

/** Model-facing description of the zone-count assertion. */
export const description = 'Assert that sw-shared-types-classify zone list lengths match summary counts '
  + 'and that the three zones do not overlap.'

/** Operation parameters mirroring the original `if_zone_assert.py` CLI flags. */
export const parameters = {
  classifyJson: {
    type: 'string',
    required: true,
    description: 'Path to sw-shared-types-classify.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the zone assertion.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and diagnostic line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const path = resolve(ctx.cwd, args.classifyJson)
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { exitCode: 2, output: `FAIL:missing ${args.classifyJson}` }
  }
  let data: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    data = isRecord(parsed) ? parsed : {}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `FAIL:classify 解析失败 ${message}` }
  }
  const summary = isRecord(data.summary) ? data.summary : {}
  const errors: string[] = []
  const counts: Record<string, number> = {}
  const zoneNames: Record<string, Set<string>> = {}
  for (const zone of ZONE_LISTS) {
    const items = data[zone]
    counts[zone] = Array.isArray(items) ? items.length : 0
    zoneNames[zone] = Array.isArray(items) ? new Set(items.map(typeName)) : new Set()
    const want = summary[ZONE_COUNT_KEYS[zone]]
    if (typeof want === 'number' && Number.isInteger(want) && want !== counts[zone]) {
      errors.push(`${zone}:len=${counts[zone]} summary.${ZONE_COUNT_KEYS[zone]}=${want}`)
    }
  }
  for (let i = 0; i < ZONE_LISTS.length; i += 1) {
    for (let j = i + 1; j < ZONE_LISTS.length; j += 1) {
      const za = ZONE_LISTS[i] ?? ''
      const zb = ZONE_LISTS[j] ?? ''
      const left = zoneNames[za] ?? new Set<string>()
      const right = zoneNames[zb] ?? new Set<string>()
      const overlap = [...left].filter(item => right.has(item)).sort()
      if (overlap.length > 0) {
        errors.push(`zone_overlap ${za}&${zb}:${pyList(overlap.slice(0, 5))}`)
      }
    }
  }
  if (errors.length > 0) {
    return { exitCode: 1, output: `zone_count_mismatch ${errors.join(';')}`, data: { errors } }
  }
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0)
  return {
    exitCode: 0,
    output: `✓ zone-assert pass (new=${counts.new_definitions ?? 0} `
      + `existing=${counts.existing_shared_types ?? 0} `
      + `upstream_gaps=${counts.upstream_gaps ?? 0} total=${total})`,
  }
}
