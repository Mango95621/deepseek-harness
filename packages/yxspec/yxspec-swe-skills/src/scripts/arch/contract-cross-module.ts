/**
 * Contract-step gates: mapping freeze entry check, ARCH-R1 layering check, and
 * docgen contract assertion.
 * Converted from `contract-cross-module.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/contract-cross-module
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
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

/** Read and parse a JSON file. */
function loadJson(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return isRecord(parsed) ? parsed : {}
}

/** Emit a JSON payload only when requested. */
function emit(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/**
 * Parse `KEY:VALUE,KEY:VALUE` into a numeric order map.
 * @param value - comma-separated layer order string.
 * @returns layer order map.
 */
function parseLayerOrder(value: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const pair of value.split(',')) {
    const separator = pair.indexOf(':')
    const key = (separator < 0 ? pair : pair.slice(0, separator)).trim()
    const raw = separator < 0 ? '' : pair.slice(separator + 1)
    if (key) out.set(key, Number.parseInt(raw.trim(), 10))
  }
  return out
}

/** Model-facing description of the contract cross-module gates. */
export const description = 'Run contract-step gates: entry freeze check, ARCH-R1 dependency layer check, '
  + 'or the docgen contract assertion.'

/** Operation parameters mirroring the original `contract-cross-module.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'layer', 'assert'],
    required: true,
    description: 'Gate mode: entry, layer, or assert.',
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
  ifContract: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-if-contract.json.',
  },
  layerOrder: {
    type: 'string',
    required: true,
    description: 'Layer order map, e.g. APP:3,SRV:2.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the selected contract gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.mode === 'entry') {
    const previewPath = resolve(ctx.cwd, args.preview)
    const ok = existsSync(previewPath) && statSync(previewPath).isFile()
      && readFileSync(previewPath, 'utf8').includes('freeze_status: confirmed')
    if (!ok) {
      return {
        exitCode: 2,
        output: '[contract] BLOCK：preview 无 freeze_status: confirmed（❄ 冻结点一未过，先执行 freeze 步）',
      }
    }
    return emit({ ok: true, mode: 'entry' }, Boolean(args.json))
  }

  if (args.mode === 'layer') {
    const mappingPath = resolve(ctx.cwd, args.mapping)
    if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
      return { exitCode: 2, output: `[contract] BLOCK：${args.mapping} 缺失` }
    }
    const mapping = loadJson(mappingPath)
    const catalog = isRecord(mapping.module_catalog) ? mapping.module_catalog : {}
    const contract = isRecord(mapping.cross_module_contract) ? mapping.cross_module_contract : {}
    const deps = Array.isArray(contract.dependencies) ? contract.dependencies : []
    const order = parseLayerOrder(args.layerOrder)
    const violations: JsonRecord[] = []
    let checked = 0
    for (const rawDep of deps) {
      const dep = isRecord(rawDep) ? rawDep : {}
      const caller = dep.caller
      const callee = dep.callee
      const callerEntry = isRecord(catalog[String(caller)]) ? catalog[String(caller)] as JsonRecord : {}
      const calleeEntry = isRecord(catalog[String(callee)]) ? catalog[String(callee)] as JsonRecord : {}
      const callerLayer = callerEntry.layer
      const calleeLayer = calleeEntry.layer
      if (typeof callerLayer !== 'string' || typeof calleeLayer !== 'string') continue
      if (!order.has(callerLayer) || !order.has(calleeLayer)) continue
      checked += 1
      const callerOrder = order.get(callerLayer) ?? 0
      const calleeOrder = order.get(calleeLayer) ?? 0
      if (callerOrder < calleeOrder) {
        violations.push({
          caller,
          caller_layer: callerLayer,
          callee,
          callee_layer: calleeLayer,
          type: dep.type,
          desc: dep.desc ?? '',
        })
      }
    }
    const lines: string[] = []
    if (violations.length > 0) {
      lines.push(`⚠ ARCH-R1 分层违规 ${violations.length} 条（处置：跳过 + layer_violation_skipped=true `
        + `+ UF + continue）：${JSON.stringify(violations.slice(0, 10))}`)
    }
    const payload = {
      ok: true,
      mode: 'layer',
      checked,
      violations: violations.length,
      detail: violations.slice(0, 20),
    }
    if (args.json) lines.push(JSON.stringify(payload))
    return { exitCode: 0, output: lines.join('\n'), data: payload }
  }

  const contractPath = resolve(ctx.cwd, args.ifContract)
  if (!existsSync(contractPath) || !statSync(contractPath).isFile()) {
    return { exitCode: 2, output: `FAIL:missing ${args.ifContract}` }
  }
  let contract: JsonRecord
  try {
    contract = loadJson(contractPath)
  } catch (error) {
    return { exitCode: 2, output: `FAIL:cmd=contract-assert 读取失败 ${errorMessage(error)}` }
  }
  const errors: string[] = []
  const freeze = isRecord(contract.freeze) ? contract.freeze : {}
  if (freeze.confirmed !== true) errors.push('freeze.confirmed != True')
  if (!contract.modules) errors.push('modules 为空')
  if (!contract.cross_module_contract) errors.push('cross_module_contract 缺失')
  if (errors.length > 0) {
    const lines = [`FAIL:cmd=contract-assert rc=1 ${pyList(errors)}`]
    if (args.json) lines.push(JSON.stringify({ ok: false, mode: 'assert', errors }))
    return {
      exitCode: 1,
      output: lines.join('\n'),
      data: { ok: false, mode: 'assert', errors },
    }
  }
  return emit({ ok: true, mode: 'assert' }, Boolean(args.json))
}
