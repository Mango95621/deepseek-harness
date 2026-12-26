/**
 * M1 MQTT pre-gate: determine whether the target IMEI is actively occupied by another session.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/check-imei-idle
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pyStr } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Parsed timestamp result preserving whether the original string carried a timezone. */
interface ParsedTime {
  time: number
}

/** Parse ISO-ish and local datetime strings.
 * @param ts - parameter.
 * @returns ParsedTime | null.
 */
export function parseTimestamp(ts: string): ParsedTime | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(ts.trim())
  if (iso) {
    const year = Number(iso[1])
    const month = Number(iso[2])
    const day = Number(iso[3])
    const hour = Number(iso[4])
    const minute = Number(iso[5])
    const second = Number(iso[6] ?? '0')
    const millis = iso[7] ? Number(iso[7].padEnd(3, '0').slice(0, 3)) : 0
    const zone = iso[8]
    if (zone === undefined) {
      const date = new Date(year, month - 1, day, hour, minute, second, millis)
      if (Number.isNaN(date.getTime())) return null
      return { time: date.getTime() }
    }
    if (zone === 'Z') {
      const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis))
      return Number.isNaN(date.getTime()) ? null : { time: date.getTime() }
    }
    const sign = zone.startsWith('-') ? -1 : 1
    const compact = zone.slice(1).replace(':', '')
    const offsetHours = Number(compact.slice(0, 2))
    const offsetMinutes = Number(compact.slice(2, 4))
    const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis)
    return { time: utc - sign * (offsetHours * 60 + offsetMinutes) * 60_000 }
  }
  const local = /^(\d{4})([-/])(\d{2})\2(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(ts.trim())
  if (local) {
    const date = new Date(
      Number(local[1]), Number(local[3]) - 1, Number(local[4]),
      Number(local[5]), Number(local[6]), Number(local[7]),
    )
    return Number.isNaN(date.getTime()) ? null : { time: date.getTime() }
  }
  return null
}

/** Check IMEI activity against the broker API.
 * @param baseUrl - parameter.
 * @param imei - parameter.
 * @param threshold - parameter.
 * @param timeout - parameter.
 * @param signal - parameter.
 * @returns Promise<ScriptResult>.
 */
export async function check(
  baseUrl: string,
  imei: string,
  threshold: number,
  timeout: number,
  signal?: AbortSignal,
): Promise<ScriptResult> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/logs/${imei}?limit=1`
  let data: unknown
  try {
    const composite = signal !== undefined
      ? AbortSignal.any([signal, AbortSignal.timeout(timeout * 1000)])
      : AbortSignal.timeout(timeout * 1000)
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: composite,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    data = JSON.parse(await response.text())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `idle (request_error: ${message})` }
  }

  const logs = typeof data === 'object' && data !== null && !Array.isArray(data)
    ? (data as Record<string, unknown>).logs
    : undefined
  if (!Array.isArray(logs) || logs.length === 0) {
    return { exitCode: 0, output: 'idle (no_history)' }
  }

  const latest: unknown = logs[0]
  let ts = ''
  if (typeof latest === 'object' && latest !== null && !Array.isArray(latest)) {
    const created = (latest as Record<string, unknown>).created_at
    if (typeof created === 'string') ts = created.trim()
    else if (created !== null && created !== undefined) ts = pyStr(created).trim()
  }
  if (!ts) {
    return { exitCode: 0, output: 'idle (no_timestamp_field)' }
  }
  const parsed = parseTimestamp(ts)
  if (parsed === null) {
    return { exitCode: 0, output: `idle (parse_failed: ${ts})` }
  }
  const age = (Date.now() - parsed.time) / 1000
  const ageInt = Math.trunc(age)
  if (age >= 0 && age < threshold) {
    return {
      exitCode: 1,
      output: `busy (age=${ageInt}s < threshold=${threshold}s, ts=${ts})`,
    }
  }
  return {
    exitCode: 0,
    output: `idle (age=${ageInt}s >= threshold=${threshold}s, ts=${ts})`,
  }
}

/** Model-facing description of the IMEI idle check. */
export const description = 'Check whether the target IMEI is currently busy (latest broker message '
  + 'within threshold seconds); exits 0 idle, 1 busy, 2 request/parse error (treated as idle).'

/** Operation parameters mirroring the original `check_imei_idle.py` CLI flags. */
export const parameters = {
  baseUrl: {
    type: 'string',
    required: true,
    description: 'mqtt-check web service base URL.',
  },
  imei: {
    type: 'string',
    required: true,
    description: 'Target device IMEI.',
  },
  threshold: {
    type: 'integer',
    description: 'Seconds threshold for busy classification; defaults to 120.',
  },
  timeout: {
    type: 'integer',
    description: 'HTTP request timeout in seconds; defaults to 10.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the IMEI idle check through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed diagnostic line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return check(
    args.baseUrl,
    args.imei,
    args.threshold ?? 120,
    args.timeout ?? 10,
    ctx.signal,
  )
}
