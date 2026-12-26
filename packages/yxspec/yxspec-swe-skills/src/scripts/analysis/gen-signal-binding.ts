/**
 * gen-signal-binding strategy: generate/refresh the signal-to-requirement
 * binding table used as the V39 coverage denominator, preserving human
 * `unused_reason` values and existing consumers.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/gen-signal-binding
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { DEFAULT_PROTOCOLS_DIR, loadIndex } from './signal-index.ts'
import {
  isRecord,
  normalizePath,
  pyRepr,
  pyStrValue,
  pyTruthy,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Default output path for the binding table. */
export const DEFAULT_BINDING_PATH = 'project/config/signal-binding.json'

/** Model-facing description of the signal-binding operation. */
export const description = 'Build or refresh project/config/signal-binding.json from protocol '
  + 'JSON receive-side signals, preserving existing consumers and unused_reason entries.'

/** Operation parameters mirroring the original `gen-signal-binding.py` CLI flags. */
export const parameters = {
  protocolsDir: {
    type: 'string',
    description: 'Protocol JSON directory (default project/specs/protocols).',
  },
  buses: {
    type: 'string',
    description: 'Comma-separated buses to include (default CAN).',
  },
  out: {
    type: 'string',
    description: `Binding table output path (default ${DEFAULT_BINDING_PATH}).`,
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the signal-binding generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON summary, and the summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const protocolsDisplay = pyTruthy(args.protocolsDir)
    ? pyStrValue(args.protocolsDir)
    : DEFAULT_PROTOCOLS_DIR
  const index = loadIndex(pyTruthy(args.protocolsDir) ? pyStrValue(args.protocolsDir) : null, cwd)
  if (Object.keys(index).length === 0) {
    const payload = {
      ok: false,
      error: `protocols 目录无可用协议 JSON: ${protocolsDisplay}`,
    }
    return { exitCode: 1, output: JSON.stringify(payload, null, 2), data: payload }
  }
  const buses = pyTruthy(args.buses)
    ? pyStrValue(args.buses)
      .split(',')
      .map(part => part.trim())
      .filter(part => part !== '')
      .map(part => part.toUpperCase())
    : ['CAN']
  const tokens: string[] = []
  for (const bus of buses) {
    if (!Object.hasOwn(index, bus)) {
      const payload = {
        ok: false,
        error: `未知总线 ${bus}（可用：${pyRepr(Object.keys(index).sort())}）`,
      }
      return { exitCode: 1, output: JSON.stringify(payload, null, 2), data: payload }
    }
    tokens.push(...(index[bus]?.rx_tokens ?? []))
  }
  const uniqueTokens = [...new Set(tokens)].sort()

  const outPath = pyTruthy(args.out)
    ? normalizePath(pyStrValue(args.out))
    : normalizePath(DEFAULT_BINDING_PATH)
  const outAbs = resolve(cwd, outPath)
  let prev: JsonRecord = {}
  if (existsSync(outAbs)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(outAbs, 'utf8'))
      if (isRecord(parsed) && isRecord(parsed.signals)) prev = parsed.signals
    } catch (_error) {
      // Unreadable or invalid previous tables degrade to an empty prior map.
      void _error
    }
  }
  const signals: Record<string, { consumers: unknown; unused_reason: unknown }> = {}
  for (const token of uniqueTokens) {
    const oldValue = prev[token]
    const old = isRecord(oldValue) ? oldValue : {}
    const consumers = pyTruthy(old.consumers) ? old.consumers : []
    const unusedReason = old.unused_reason === undefined ? null : old.unused_reason
    signals[token] = { consumers, unused_reason: unusedReason }
  }
  const removed = Object.keys(prev).filter(key => !Object.hasOwn(signals, key)).sort()
  const added = Object.keys(signals).filter(key => !Object.hasOwn(prev, key)).sort()

  const protocols: Record<string, string> = {}
  for (const bus of buses) {
    const entry = index[bus]
    if (entry !== undefined) protocols[bus] = entry.doc
  }
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, JSON.stringify({
    schema: 'signal-binding/v1',
    scope_buses: buses,
    protocols,
    signal_count: uniqueTokens.length,
    _howto: '每个信号要么被 ≥1 条 SWR「触发源」字段引用，要么在此填 '
      + 'unused_reason（软件不使用的理由）；V39 据此校验。',
    signals,
  }, null, 2), 'utf8')

  const resolved = Object.values(signals)
    .filter(value => pyTruthy(value.consumers) || pyTruthy(value.unused_reason))
    .length
  const summary = {
    ok: true,
    out: outPath,
    buses,
    signal_count: uniqueTokens.length,
    added: added.length,
    removed: removed.length,
    already_resolved: resolved,
    pending: uniqueTokens.length - resolved,
    sample: uniqueTokens.slice(0, 5),
  }
  return { exitCode: 0, output: JSON.stringify(summary, null, 2), data: summary }
}
