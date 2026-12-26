/**
 * Build or refresh `clq_index.json` from `amb_index.json`: allocate CLQ ids, inherit existing
 * answers, and apply severity/audience/category rules.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/ingest-clq
 */

import { existsSync, readFileSync } from 'node:fs'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { loadClqIndex, saveClqIndex } from './clq-io.ts'
import type { ClqItem } from './clq-io.ts'
import {
  configure,
  inferAudience,
  inferCategory,
  inferSeverity,
  summarizeSeverity,
} from './priority-rules.ts'
import {
  displayPath,
  emit,
  isRecord,
  pyStr,
  pyTruthy,
  resolvePath,
} from './yxspec-common.ts'

/** Model-facing description of CLQ ingestion. */
export const description = 'Build clq_index.json from amb_index.json with CLQ numbering, answer '
  + 'inheritance, and rule-based severity/audience/category tagging.'

/** Operation parameters mirroring the original `ingest-clq.py` CLI flags. */
export const parameters = {
  amb: {
    type: 'string',
    required: true,
    description: 'AMB index JSON path.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'CLQ index JSON output path.',
  },
  config: {
    type: 'array',
    items: { type: 'string' },
    description: 'Rule source overrides in priority order (repeatable).',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a required mapping key, mirroring Python `record[key]`. */
function required(record: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(record, key)) throw new Error(`KeyError: ${key}`)
  return record[key]
}

/** Read `record.get(key, fallback)`. */
function optional(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/**
 * Ingest AMB entries into a CLQ index and classify each item.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  configure(args.config ?? null, ctx.cwd)
  const displayAmb = displayPath(args.amb)
  const ambAbs = resolvePath(ctx.cwd, args.amb)
  if (!existsSync(ambAbs)) {
    return emit({ ok: false, error: `amb_index_missing: ${displayAmb}` }, jsonOut, 2)
  }
  const ambParsed: unknown = JSON.parse(readFileSync(ambAbs, 'utf8'))
  if (!isRecord(ambParsed)) throw new Error('amb index root is not an object')
  const ambItems = Object.hasOwn(ambParsed, 'items') ? ambParsed['items'] : []
  if (!pyTruthy(ambItems)) {
    return emit({ ok: false, error: 'no_amb_items' }, jsonOut, 3)
  }
  if (!Array.isArray(ambItems)) throw new Error('amb index items is not a list')

  const displayOut = displayPath(args.out)
  const outAbs = resolvePath(ctx.cwd, args.out)
  let oldByAmb = new Map<string, ClqItem>()
  let maxClqSeq = 0
  if (existsSync(outAbs)) {
    try {
      for (const item of loadClqIndex(outAbs)) {
        const ambId = item['derived_from']
        if (pyTruthy(ambId)) oldByAmb.set(pyStr(ambId), item)
        const clqIdValue = Object.hasOwn(item, 'clq_id') ? item['clq_id'] : ''
        if (typeof clqIdValue !== 'string') throw new Error('clq_id is not a string')
        const match = /^CLQ-(\d+)/.exec(clqIdValue)
        if (match !== null) {
          const value = Number.parseInt(match[1] ?? '0', 10)
          if (value > maxClqSeq) maxClqSeq = value
        }
      }
    } catch (_error) {
      // Unreadable or malformed existing index restarts numbering from scratch.
      oldByAmb = new Map<string, ClqItem>()
      maxClqSeq = 0
    }
  }

  const items: ClqItem[] = []
  let inherited = 0
  let newAllocated = 0
  for (const rawItem of ambItems) {
    if (!isRecord(rawItem)) throw new Error('AMB item is not an object')
    const ambId = required(rawItem, 'global_id')
    const old = oldByAmb.get(pyStr(ambId))
    if (old !== undefined) {
      const merged: ClqItem = { ...old }
      merged['derived_from'] = ambId
      merged['bucket_id'] = required(rawItem, 'bucket_id')
      merged['local_id'] = optional(rawItem, 'local_id', optional(merged, 'local_id', ''))
      merged['source_path'] = required(rawItem, 'source_path')
      merged['line_hint'] = optional(rawItem, 'line_hint', optional(merged, 'line_hint', ''))
      merged['category'] = required(rawItem, 'category')
      merged['description'] = required(rawItem, 'description')
      merged['impact'] = optional(rawItem, 'impact', optional(merged, 'impact', ''))
      merged['suggested_question'] = optional(
        rawItem,
        'suggested_question',
        optional(merged, 'suggested_question', ''),
      )
      items.push(merged)
      inherited += 1
    } else {
      maxClqSeq += 1
      items.push({
        clq_id: `CLQ-${String(maxClqSeq).padStart(4, '0')}`,
        derived_from: ambId,
        bucket_id: required(rawItem, 'bucket_id'),
        local_id: optional(rawItem, 'local_id', ''),
        source_path: required(rawItem, 'source_path'),
        line_hint: optional(rawItem, 'line_hint', ''),
        category: required(rawItem, 'category'),
        description: required(rawItem, 'description'),
        impact: optional(rawItem, 'impact', ''),
        suggested_question: optional(rawItem, 'suggested_question', ''),
        default: '',
        severity: null,
        audience: null,
        clq_category: null,
        status: 'open',
        answer: '',
        answer_confidence: '',
        answered_at: '',
        answered_by: '',
      })
      newAllocated += 1
    }
  }

  for (const item of items) {
    item['severity'] = inferSeverity(item)
    item['audience'] = inferAudience(item)
    item['clq_category'] = inferCategory(item)
  }

  saveClqIndex(items, outAbs)
  return emit({
    ok: true,
    clq_index: displayOut,
    clq_count: items.length,
    inherited,
    new_allocated: newAllocated,
    severity: summarizeSeverity(items),
    source_amb: displayAmb,
  }, jsonOut)
}
