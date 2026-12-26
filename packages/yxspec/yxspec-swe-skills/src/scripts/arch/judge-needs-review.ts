/**
 * Impl-judge entry gate, pending-module listing, and impl_status validation.
 * Converted from `judge-needs-review.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/judge-needs-review
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Recognized impl_status values. */
const SKIPPED_SWR_STATUS = new Set(['existing', 'partial', 'new', 'unknown', 'skipped'])

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Python-style list repr for string items. */
function pyList(items: string[]): string {
  const repr = (value: string): string => {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  return `[${items.map(item => repr(item)).join(', ')}]`
}

/** Emit a payload only when `--json` is set. */
function emit(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/**
 * List modules with pending needs_ai_review SWRs.
 * @param mapping - parsed mapping object.
 * @returns sorted pending module entries.
 */
function pendingModules(mapping: JsonRecord): { module_id: string; swr_ids: string[] }[] {
  const mods = new Map<string, string[]>()
  const source = isRecord(mapping.modules) ? mapping.modules : {}
  for (const [sid, rawEntry] of Object.entries(source)) {
    if (!isRecord(rawEntry) || rawEntry.skipped) continue
    if (SKIPPED_SWR_STATUS.has(String(rawEntry.impl_status))) continue
    const primary = rawEntry.primary
    if (!primary) continue
    const key = String(primary)
    const ids = mods.get(key) ?? []
    ids.push(sid)
    mods.set(key, ids)
  }
  return [...mods.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([mid, ids]) => ({ module_id: mid, swr_ids: ids }))
}

/** Model-facing description of the impl-judge gate. */
export const description = 'Run the impl-judge entry gate and list pending needs_ai_review modules, '
  + 'or validate that every non-skipped SWR has impl_status (exit 5 when missing).'

/** Operation parameters mirroring the original `judge-needs-review.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'validate'],
    required: true,
    description: 'Operation mode: entry or validate.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON payload to stdout.',
  },
  mapping: {
    type: 'string',
    required: true,
    description: 'Path to mod-swr-mapping.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the entry gate or impl_status validation.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const mappingPath = resolve(ctx.cwd, args.mapping)
  if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
    return { exitCode: 2, output: `[impl-judge] BLOCK：${args.mapping} 缺失（先执行 mapping 步）` }
  }
  let mapping: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
    mapping = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 2, output: `[impl-judge] BLOCK：mapping 解析失败：${errorMessage(error)}` }
  }

  if (args.mode === 'entry') {
    const pending = pendingModules(mapping)
    return emit({
      ok: true,
      mode: 'entry',
      pending_modules: pending,
      pending_count: pending.length,
    }, Boolean(args.json))
  }

  const missing: string[] = []
  let total = 0
  const modules = isRecord(mapping.modules) ? mapping.modules : {}
  for (const [sid, rawEntry] of Object.entries(modules)) {
    if (!isRecord(rawEntry) || rawEntry.skipped) continue
    total += 1
    if (!SKIPPED_SWR_STATUS.has(String(rawEntry.impl_status))) missing.push(sid)
  }
  if (missing.length > 0) {
    const lines = [
      `[impl-judge] ${missing.length}/${total} 条 SWR 缺 impl_status（重跑召回→brief→spawn→重校验，`
        + `1 轮后降级 unknown + UF）：${pyList(missing.slice(0, 10))}`,
    ]
    const payload = { ok: false, mode: 'validate', total, missing: missing.slice(0, 20) }
    if (args.json) lines.push(JSON.stringify(payload))
    return { exitCode: 5, output: lines.join('\n'), data: payload }
  }
  return emit({ ok: true, mode: 'validate', total, missing: 0 }, Boolean(args.json))
}
