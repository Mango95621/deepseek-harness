/**
 * IF-MOD step: entry gate and spawn/template/missing dispatch classification.
 * Converted from `ifmod-delta-parallel.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/ifmod-delta-parallel
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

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

/** Model-facing description of the ifmod entry/plan operation. */
export const description = 'Run the ifmod entry gate or classify contract evolve/new modules into '
  + 'spawn, template, and missing dispatch lists.'

/** Operation parameters mirroring the original `ifmod-delta-parallel.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'plan'],
    required: true,
    description: 'Operation mode: entry or plan.',
  },
  plan: {
    type: 'string',
    required: true,
    description: 'Path to sw-if-plan.json.',
  },
  contract: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-if-contract.json.',
  },
  out: {
    type: 'string',
    description: 'Optional dispatch list output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the entry gate or dispatch classification.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.mode === 'plan') {
    const planRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.plan), 'utf8'))
    const contractRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.contract), 'utf8'))
    const plan = isRecord(planRaw) ? planRaw : {}
    const contract = isRecord(contractRaw) ? contractRaw : {}
    const contractModules = Array.isArray(contract.modules) ? contract.modules.filter(isRecord) : []
    const planModules = Array.isArray(plan.modules) ? plan.modules.filter(isRecord) : []
    const cmods = new Map<string, JsonRecord>()
    for (const module of contractModules) {
      if (typeof module.module_id === 'string') cmods.set(module.module_id, module)
    }
    const pmods = new Map<string, JsonRecord>()
    for (const module of planModules) {
      if (typeof module.module_id === 'string') pmods.set(module.module_id, module)
    }
    const contractEn = new Set<string>()
    for (const [mid, module] of cmods) {
      if (module.module_action === 'evolve' || module.module_action === 'new') contractEn.add(mid)
    }
    const spawn: JsonRecord[] = []
    const template: JsonRecord[] = []
    const missing: string[] = []
    for (const mid of [...contractEn].sort()) {
      const m = pmods.get(mid)
      if (m === undefined) {
        missing.push(mid)
        continue
      }
      const c = cmods.get(mid) ?? {}
      const entry = {
        module_id: mid,
        module_name: m.module_name || c.module_name || mid,
        module_action: m.module_action || c.module_action || '',
        public_api_delta: m.public_api_delta === undefined ? 'none' : m.public_api_delta,
        output_file: `project/specs/sw-arch/sw-if/sw-if-${String(plan.spec_id ?? '')}`
          + `-if-mod-${mid.split('-').pop() ?? mid}.md`,
      }
      if (entry.public_api_delta === 'changed') spawn.push(entry)
      else template.push(entry)
    }
    const payload: JsonRecord = {
      ok: true,
      mode: 'plan',
      spawn,
      template,
      missing,
      spawn_count: spawn.length,
      template_count: template.length,
      missing_count: missing.length,
    }
    if (args.out) {
      const outp = resolve(ctx.cwd, args.out)
      mkdirSync(dirname(outp), { recursive: true })
      writeFileSync(outp, JSON.stringify(payload, null, 2), 'utf8')
      payload.out = args.out
    }
    return emit(payload, Boolean(args.json))
  }

  const planPath = resolve(ctx.cwd, args.plan)
  if (!existsSync(planPath) || !statSync(planPath).isFile()) {
    return {
      exitCode: 2,
      output: `[ifmod] BLOCK：前置产物缺失 ${args.plan.replaceAll('\\', '/')}（先执行 if-plan 步）`,
    }
  }
  let plan: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(planPath, 'utf8'))
    plan = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 2, output: `[ifmod] BLOCK：sw-if-plan.json 解析失败 ${errorMessage(error)}` }
  }
  const count = Array.isArray(plan.modules) ? plan.modules.length : 0
  return emit({ ok: true, mode: 'entry', plan_modules: count }, Boolean(args.json))
}
