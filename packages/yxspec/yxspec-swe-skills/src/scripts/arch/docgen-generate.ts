/**
 * Docgen step gates plus impl load aggregation and spec_id lookup.
 * Converted from `docgen-generate.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/docgen-generate
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Impl load counters for one primary module. */
export interface ImplLoadSlot {
  total: number
  existing: number
  partial: number
  new: number
}

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Aggregate SWR-level impl_status load by primary module.
 * Missing or unexpected impl_status counts as `new`.
 * @param modules - mapping `modules` object or the whole mapping object.
 * @returns per-module totals and status counts.
 */
export function aggregateImplLoad(modules: unknown): Record<string, ImplLoadSlot> {
  let source: JsonRecord = {}
  if (isRecord(modules) && isRecord(modules.modules)) source = modules.modules
  else if (isRecord(modules)) source = modules
  const load: Record<string, ImplLoadSlot> = {}
  for (const entry of Object.values(source)) {
    if (!isRecord(entry)) continue
    const primary = entry.primary
    if (!primary) continue
    const key = String(primary)
    const slot = load[key] ?? { total: 0, existing: 0, partial: 0, new: 0 }
    slot.total += 1
    const status = entry.impl_status === undefined ? 'new' : entry.impl_status
    if (status === 'existing') slot.existing += 1
    else if (status === 'partial') slot.partial += 1
    else slot.new += 1
    load[key] = slot
  }
  return load
}

/** Emit a payload only when `--json` is set. */
function emit(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/** Model-facing description of the docgen gate and context aggregation. */
export const description = 'Run docgen entry gates (mapping + double freeze confirmed) or emit the spec_id '
  + 'and per-module impl load context.'

/** Operation parameters mirroring the original `docgen-generate.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'context'],
    required: true,
    description: 'Operation mode: entry or context.',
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
  preview: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-framework-preview.md.',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'Path to yxspec.json holding spec_id.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the docgen gate or context query.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and emitted lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const previewPath = resolve(ctx.cwd, args.preview)
  if (!existsSync(previewPath) || !statSync(previewPath).isFile()) {
    return { exitCode: 2, output: `[docgen] BLOCK：${args.preview} 缺失（先执行 freeze/contract 步）` }
  }
  const previewText = readFileSync(previewPath, 'utf8')
  if (!previewText.includes('freeze_status: confirmed')) {
    return { exitCode: 2, output: '[docgen] BLOCK：preview 无 freeze_status: confirmed' }
  }
  if (!previewText.includes('contract_freeze_status: confirmed')) {
    return {
      exitCode: 2,
      output: '[docgen] BLOCK：preview 无 contract_freeze_status: confirmed（❄ 冻结点二未过，先执行 contract 步）',
    }
  }
  const mappingPath = resolve(ctx.cwd, args.mapping)
  if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
    return { exitCode: 2, output: `[docgen] BLOCK：${args.mapping} 缺失` }
  }
  let mapping: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
    mapping = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }

  if (args.mode === 'entry') {
    return emit({ ok: true, mode: 'entry' }, Boolean(args.json))
  }

  let specId = ''
  const specPath = resolve(ctx.cwd, args.specConfig)
  if (existsSync(specPath) && statSync(specPath).isFile()) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(specPath, 'utf8'))
      if (isRecord(parsed) && parsed.spec_id) specId = String(parsed.spec_id)
    } catch (error) {
      return { exitCode: 1, output: errorMessage(error) }
    }
  }
  if (!specId) {
    return { exitCode: 2, output: `[docgen] BLOCK：${args.specConfig} 无 spec_id（先补项目配置）` }
  }
  const load = aggregateImplLoad(mapping.modules)
  const catalog = mapping.module_catalog
  const modulesTotal = isRecord(catalog)
    ? Object.keys(catalog).length
    : (Array.isArray(catalog) ? catalog.length : 0)
  return emit({
    ok: true,
    mode: 'context',
    spec_id: specId,
    impl_load: load,
    modules_total: modulesTotal,
  }, Boolean(args.json))
}
