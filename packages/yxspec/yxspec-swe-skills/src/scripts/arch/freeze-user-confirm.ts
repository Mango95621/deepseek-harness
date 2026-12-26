/**
 * Freeze-step entry gate plus mechanical load and quality-decision statistics.
 * Converted from `freeze-user-confirm.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/freeze-user-confirm
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Recognized implementation statuses. */
const IMPL_DONE = new Set(['existing', 'partial', 'new', 'unknown', 'skipped'])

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

/** Emit a payload only when `--json` is set. */
function emit(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/** Model-facing description of the freeze entry gate and statistics. */
export const description = 'Check the freeze entry gate (impl_status present, new/evolve quality decisions '
  + 'complete), guard re-entry, and compute module action and load statistics.'

/** Operation parameters mirroring the original `freeze-user-confirm.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'guard'],
    required: true,
    description: 'Operation mode: entry or guard.',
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
  thresholdM: {
    type: 'integer',
    required: true,
    description: 'Load threshold M.',
  },
  thresholdH: {
    type: 'integer',
    required: true,
    description: 'Load threshold H.',
  },
  thresholdUSpread: {
    type: 'integer',
    required: true,
    description: 'Load threshold U spread.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the freeze guard or entry gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted text, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const previewPath = resolve(ctx.cwd, args.preview)

  if (args.mode === 'guard') {
    const frozen = existsSync(previewPath) && statSync(previewPath).isFile()
      && readFileSync(previewPath, 'utf8').includes('freeze_status: confirmed')
    if (!frozen) {
      return { exitCode: 2, output: '[freeze] BLOCK：preview 无 freeze_status: confirmed（未冻结）' }
    }
    return emit({ ok: true, mode: 'guard', frozen: true }, Boolean(args.json))
  }

  const mappingPath = resolve(ctx.cwd, args.mapping)
  if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
    return { exitCode: 2, output: `[freeze] BLOCK：${args.mapping} 缺失（先执行 mapping）` }
  }
  let mapping: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
    mapping = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 2, output: `[freeze] BLOCK：mapping 解析失败：${errorMessage(error)}` }
  }
  const modules = isRecord(mapping.modules) ? mapping.modules : {}
  const hasImpl = Object.values(modules).some(entry =>
    isRecord(entry) && IMPL_DONE.has(String(entry.impl_status)))
  if (!hasImpl) {
    return {
      exitCode: 2,
      output: '[freeze] BLOCK：mod-swr-mapping.json 无 impl_status 字段（先执行 impl-judge）',
    }
  }

  const catalog = isRecord(mapping.module_catalog) ? mapping.module_catalog : {}
  const qdMissing: string[] = []
  for (const [mid, rawInfo] of Object.entries(catalog)) {
    if (!isRecord(rawInfo)) continue
    const action = rawInfo.module_action || 'retain'
    if (action !== 'new' && action !== 'evolve') continue
    const qd = isRecord(rawInfo.quality_decisions) ? rawInfo.quality_decisions : {}
    const bad = ['C1', 'C2', 'C3', 'C4', 'C5'].filter((key) => {
      const decision = qd[key]
      return !(isRecord(decision) && (decision.answer === '是' || decision.answer === '否'))
    })
    if (bad.length > 0) qdMissing.push(`${mid}(${bad.join('/')})`)
  }
  if (qdMissing.length > 0) {
    return {
      exitCode: 2,
      output: '[freeze] BLOCK：new/evolve 模块 quality_decisions 不齐（C1~C5 每项须有 answer∈{是,否}）：'
        + `${qdMissing.slice(0, 10).join(', ')}（共 ${qdMissing.length} 个；补齐后重入）`,
    }
  }

  const actionCount: Record<string, number> = { new: 0, evolve: 0, retain: 0 }
  for (const rawInfo of Object.values(catalog)) {
    const info = isRecord(rawInfo) ? rawInfo : {}
    const action = String(info.module_action || 'retain')
    const bucket = action in actionCount ? action : 'retain'
    actionCount[bucket] = (actionCount[bucket] ?? 0) + 1
  }
  const load = new Map<string, { total: number; existing: number }>()
  for (const rawEntry of Object.values(modules)) {
    if (!isRecord(rawEntry) || rawEntry.skipped) continue
    const primary = rawEntry.primary
    if (!primary) continue
    const key = String(primary)
    const slot = load.get(key) ?? { total: 0, existing: 0 }
    slot.total += 1
    if (rawEntry.impl_status === 'existing') slot.existing += 1
    load.set(key, slot)
  }
  const loads: JsonRecord[] = []
  for (const [mid, slot] of [...load.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const todo = slot.total - slot.existing
    const level = todo <= args.thresholdM ? 'N' : (todo <= args.thresholdH ? 'M' : 'H')
    loads.push({
      module_id: mid,
      swr_total: slot.total,
      existing: slot.existing,
      todo,
      level,
    })
  }
  let spread = 0
  if (loads.length > 0) {
    const todos = loads.map(item => Number(item.todo))
    spread = Math.max(...todos) - Math.min(...todos)
  }
  const uSpread = spread > args.thresholdUSpread
  for (const item of loads) item.base_level = item.level
  if (uSpread) {
    for (const item of loads) {
      if (item.base_level !== 'H') item.level = 'U'
    }
  }
  return emit({
    ok: true,
    mode: 'entry',
    modules_total: Object.keys(catalog).length,
    action_count: actionCount,
    loaded_modules: loads.length,
    load_spread: spread,
    u_spread: uSpread,
    load: loads,
  }, Boolean(args.json))
}
