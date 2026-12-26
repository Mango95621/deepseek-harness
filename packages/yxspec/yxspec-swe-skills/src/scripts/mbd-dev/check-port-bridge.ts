/**
 * Verify that each rte_contract signal's storage_class matches the symbols
 * actually exported by generated model code (fail-closed).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/check-port-bridge
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { asArray, isRecord, pyBool, pyJsonDumps } from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const CTYPE_NORM: Readonly<Record<string, string>> = {
  uint8_t: 'u8',
  uint8_T: 'u8',
  uint16_t: 'u16',
  uint16_T: 'u16',
  uint32_t: 'u32',
  uint32_T: 'u32',
  int8_t: 's8',
  int8_T: 's8',
  int16_t: 's16',
  int16_T: 's16',
  int32_t: 's32',
  int32_T: 's32',
  boolean_t: 'bool',
  boolean_T: 'bool',
  bool: 'bool',
}

/**
 * Normalize a C type spelling to its width/signedness key.
 * @param type - raw C type text.
 * @returns normalized ctype.
 */
export function normCtype(type: string): string {
  const trimmed = String(type).trim()
  return CTYPE_NORM[trimmed] ?? trimmed.toLowerCase()
}

/**
 * Load and validate an rte_contract.json (v2+ with storage_class).
 * @param path - contract path.
 * @returns parsed contract record.
 */
export function loadContract(path: string): JsonRecord {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(raw)) throw new Error('契约根节点必须为对象')
  const schema = typeof raw.schema === 'string' ? raw.schema : ''
  if (!schema.startsWith('yxspec.rte-contract/v')) {
    throw new Error(`契约 schema 非法: ${schema}（本工具消费 rte-contract/v2+）`)
  }
  const majorText = schema.slice(schema.lastIndexOf('/v') + 2).split('.')[0] ?? ''
  const major = Number.parseInt(majorText, 10)
  if (major < 2) {
    throw new Error(`契约 schema=${schema} 无 storage_class 字段（F1-G1 起才有）——先重跑 gen_rte_contract`)
  }
  return raw
}

/** Symbols extracted from generated model headers/sources. */
export interface GeneratedSymbols {
  /** Bare global declarations by symbol name. */
  bare_global: JsonRecord
  /** Struct member names by ExtU/ExtY kind. */
  struct_members: { ExtU: string[]; ExtY: string[] }
}

/**
 * Extract actual symbol forms from generated `.h`/`.c` files.
 * @param genRoot - generated code root.
 * @param module - module name directory.
 * @param model - model base name.
 * @returns bare globals and ExtU/ExtY struct members.
 */
export function collectGeneratedSymbols(genRoot: string, module: string, model: string): GeneratedSymbols {
  const gdir = resolve(genRoot, module)
  let source = ''
  for (const filename of [`${model}.h`, `${model}.c`, `${model}_private.h`]) {
    const path = join(gdir, filename)
    try {
      if (statSync(path).isFile()) source += `${readFileSync(path, 'utf8')}\n`
    } catch (_error) {
      // Missing generated files contribute no symbols.
    }
  }
  const out: GeneratedSymbols = { bare_global: {}, struct_members: { ExtU: [], ExtY: [] } }
  const structBodies: string[] = []
  for (const kind of ['ExtU', 'ExtY'] as const) {
    const re = new RegExp(`typedef struct\\s*\\{([^}]*)\\}\\s*${kind}[A-Za-z0-9_]*_T;`, 's')
    const match = re.exec(source)
    if (match === null) continue
    const body = match[1] ?? ''
    structBodies.push(body)
    const memberRe = /(?:uint\d+_T|int\d+_T|boolean_T)\s+(\w+)\s*;/g
    for (const member of body.matchAll(memberRe)) {
      out.struct_members[kind].push(member[1] ?? '')
    }
  }
  const bareRe = /(?:extern\s+)?(uint\d+_T|int\d+_T|boolean_T)\s+(\w+)\s*;/g
  for (const match of source.matchAll(bareRe)) {
    const whole = match[0].trim()
    if (structBodies.some(body => body.includes(whole))) continue
    out.bare_global[match[2] ?? ''] = match[1] ?? ''
  }
  return out
}

/**
 * Adjudicate one module's signals against the generated symbols.
 * @param module - contract module record.
 * @param _genRoot - generated code root.
 * @param symbols - extracted symbols.
 * @returns per-signal rows and failing rows.
 */
export function adjudicateModule(
  module: JsonRecord,
  _genRoot: string,
  symbols: GeneratedSymbols,
): JsonRecord {
  const rows: JsonRecord[] = []
  for (const rawSignal of asArray(module.signals)) {
    if (!isRecord(rawSignal)) continue
    const signal = rawSignal
    const name = typeof signal.name === 'string' ? signal.name : ''
    const storageClass = typeof signal.storage_class === 'string' ? signal.storage_class : ''
    const port = typeof signal.model_port === 'string' && signal.model_port.length > 0
      ? signal.model_port
      : name
    const ctype = typeof signal.ctype === 'string' ? signal.ctype : ''
    const row: JsonRecord = {
      signal: name,
      storage_class: storageClass,
      model_port: port,
      verdict: 'pass',
      evidence: '',
    }
    if (!storageClass) {
      row.verdict = 'missing_contract'
      row.evidence = '契约缺 storage_class（重跑 gen_rte_contract）'
    } else if (storageClass === 'Default') {
      const kind = signal.direction === 'IN' ? 'ExtU' : 'ExtY'
      const hit = symbols.struct_members[kind].includes(port)
      row.evidence = `${kind} 结构体成员含 ${port}: ${pyBool(hit)}`
      if (!hit) row.verdict = 'missing'
    } else {
      const declared = symbols.bare_global[port]
      const declText = typeof declared === 'string' ? declared : null
      const hit = declText !== null && normCtype(declText) === normCtype(ctype)
      row.evidence = `裸全局 ${port}[${declText ?? '缺失'}] 期望 ${ctype}: ${pyBool(hit)}`
      if (declText === null) row.verdict = 'missing'
      else if (!hit) row.verdict = 'ctype_mismatch'
    }
    rows.push(row)
  }
  return {
    module: module.module,
    module_id: module.module_id,
    rows,
    fail: rows.filter(row => row.verdict !== 'pass'),
  }
}

/** Model-facing description of the port bridge check. */
export const description = 'Verify rte_contract storage_class declarations against generated model symbols '
  + 'and write the per-signal derivation table.'

/** Operation parameters mirroring the original `check_port_bridge.py` CLI flags. */
export const parameters = {
  rteContract: {
    type: 'string',
    required: true,
    description: 'rte_contract.json path.',
  },
  genRoot: {
    type: 'string',
    description: 'Generated code root (default project/source/app_src/mbd_gen).',
  },
  out: {
    type: 'string',
    description: 'Output JSON path (default project/tasks/mbd-dev/.spawn/port-bridge-derivation.json).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the port bridge check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and the derivation report.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const genRoot = resolve(ctx.cwd, args.genRoot ?? 'project/source/app_src/mbd_gen')
  const outDisplay = args.out ?? 'project/tasks/mbd-dev/.spawn/port-bridge-derivation.json'
  const outPath = resolve(ctx.cwd, outDisplay)
  let rtc: JsonRecord
  try {
    rtc = loadContract(resolve(ctx.cwd, args.rteContract))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[check_port_bridge] BLOCK: ${message}` }
  }

  const derivation: JsonRecord = { schema: 'yxspec.mbd-port-bridge/v1', modules: [], fail_count: 0 }
  const modulesOut: JsonRecord[] = []
  let failCount = 0
  for (const rawModule of asArray(rtc.modules)) {
    if (!isRecord(rawModule)) continue
    const module = rawModule
    const mn = typeof module.module === 'string' ? module.module : ''
    let model: string | null = null
    const manifestPath = resolve(genRoot, mn, 'mbd_codegen_manifest.json')
    try {
      if (statSync(manifestPath).isFile()) {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
        if (isRecord(parsed) && typeof parsed.model === 'string') {
          model = parsed.model.endsWith('.slx') ? parsed.model.slice(0, -4) : parsed.model
        }
      }
    } catch (_error) {
      model = null
    }
    if (!model) {
      return { exitCode: 2, output: `[check_port_bridge] BLOCK: ${mn} 缺 manifest/模型名` }
    }
    const symbols = collectGeneratedSymbols(genRoot, mn, model)
    const result = adjudicateModule(module, genRoot, symbols)
    modulesOut.push(result)
    failCount += asArray(result.fail).length
  }
  derivation.modules = modulesOut
  derivation.fail_count = failCount
  writeFileSync(outPath, pyJsonDumps(derivation, { indent: 1 }), 'utf8')
  const output = `[check_port_bridge] ${modulesOut.length} modules / `
    + `fail=${failCount} → ${outDisplay}`
  return { exitCode: failCount > 0 ? 2 : 0, output, data: derivation }
}
