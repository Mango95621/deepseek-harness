/**
 * Designer page-build batch budget planner and readback reconciler: generate
 * z-ordered add_component_tree batches from manifest plus import log, then
 * reconcile build/readback results into page-build-report.json.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/page-build-record
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  formatDateTime,
  isRecord,
  pyFloatRepr,
  pyJsonDumps,
  pyRepr,
  pyStr,
  roundTo,
  textOf,
  writeJsonFile,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const EXIT_OK = 0
const EXIT_ISSUES = 1
const EXIT_INPUT = 2
const CREATED_COUNT: Readonly<Record<string, number>> = { image: 4, label: 7 }
const ASCII_OK = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_')
const OPS = ['plan', 'record'] as const

/** Model-facing description of the page-build planner and reconciler. */
export const description = 'Generate z-ordered Designer page-build batches from a manifest and import '
  + 'log, or reconcile recorded build/readback results into page-build-report.json.'

/** Operation parameters mirroring the original `page_build_record.py` flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run.',
  },
  manifest: {
    type: 'string',
    required: true,
    description: 'Screen manifest.json path.',
  },
  log: {
    type: 'string',
    description: 'asset-import-log.json path supplying z_to_asset assetName values.',
  },
  namePrefix: {
    type: 'string',
    description: 'ASCII prefix for component names (for example domain/screen prefix).',
  },
  maxOps: {
    type: 'integer',
    description: 'Maximum components per batch (default 40).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Plan or report JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit protocol JSON instead of human-readable lines.',
  },
  calls: {
    type: 'string',
    description: 'Recorded build results JSON path for record.',
  },
  readback: {
    type: 'string',
    description: 'Readback components JSON path (array or `{components:[...]}`) for record.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read and parse JSON, returning null on failure or JSON null. */
function loadJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Unreadable or invalid JSON files load as null.
    return null
  }
}

/** Read an own field with Python dict.get-style default. */
function getField(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Truncate a JSON number to an integer. */
function intOf(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.trunc(number)
}

/** ASCII-safe component name. */
function asciiName(name: string, prefix = ''): string {
  let out = ''
  for (const character of `${prefix}${name}`) {
    out += ASCII_OK.has(character) ? character : '_'
  }
  while (out.includes('__')) out = out.replaceAll('__', '_')
  out = out.replace(/^_+|_+$/g, '')
  if (out.length === 0) return 'c'
  if (/^\d/.test(out)) return `c_${out}`
  return out
}

/** Parent directory basename like Python `Path(path).parent.name`. */
function parentName(value: string): string {
  const cleaned = value.replace(/[\\/]+$/, '')
  const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  if (slash < 0) return ''
  const parent = cleaned.slice(0, slash)
  const parentSlash = Math.max(parent.lastIndexOf('/'), parent.lastIndexOf('\\'))
  const name = parentSlash < 0 ? parent : parent.slice(parentSlash + 1)
  return name === '.' ? '' : name
}

/** Return the first truthy array field, else an empty array. */
function firstArray(record: JsonRecord, keys: readonly string[]): unknown[] {
  for (const key of keys) {
    const value = record[key]
    if (Array.isArray(value) && value.length > 0) return value
  }
  return []
}

/** Sorted manifest elements. */
function sortedElements(manifest: JsonRecord): JsonRecord[] {
  const raw = Array.isArray(manifest.elements) ? manifest.elements : []
  return raw.filter(isRecord).sort((a, b) => Number(a.z ?? 0) - Number(b.z ?? 0))
}

/** Execute plan. */
function cmdPlan(args: Args, cwd: string): ScriptResult {
  const asJson = args.json === true
  const man = loadJson(resolve(cwd, args.manifest))
  const log = (args.log ?? '').length > 0 ? loadJson(resolve(cwd, args.log ?? '')) : {}
  if (!isRecord(man)) {
    const payload = { ok: false, error: `manifest_unreadable: ${args.manifest}` }
    return { exitCode: EXIT_INPUT, output: asJson ? pyJsonDumps(payload, { indent: 1 }) : '', data: payload }
  }
  const zmapRaw = isRecord(log) ? log.z_to_asset : undefined
  const zmap: JsonRecord = isRecord(zmapRaw) ? zmapRaw : {}
  const els = sortedElements(man)
  const prefix = args.namePrefix ?? ''
  const maxOps = args.maxOps ?? 40
  if (maxOps <= 0) throw new Error('max_ops must be positive')
  const ops: JsonRecord[] = []
  const used = new Map<string, number>()
  for (const element of els) {
    const z = element.z ?? null
    let nm = asciiName(pyStr(getField(element, 'name', 'el')), prefix)
    const count = (used.get(nm) ?? 0) + 1
    used.set(nm, count)
    if (count > 1) nm = `${nm}_${count}`
    const zKey = pyStr(z)
    const entryRaw = Object.hasOwn(zmap, zKey) ? zmap[zKey] : undefined
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {}
    const assetRaw = entry.assetName
    const asset = typeof assetRaw === 'string' ? assetRaw : assetRaw ? pyStr(assetRaw) : ''
    const rec: JsonRecord = {
      z,
      component_name: `img_${nm}`,
      componentType: 'image',
      x: intOf(element.x, 0),
      y: intOf(element.y, 0),
      width: intOf(element.w, 0),
      height: intOf(element.h, 0),
      img_path: asset,
      layer_name: element.name ?? null,
    }
    if (asset.length === 0) {
      rec.warn = '无 assetName（未入库或未对账）——本层 img_path 缺失，建出来是无源图'
    }
    ops.push({
      type: 'add_component_tree',
      tree: {
        componentType: 'image',
        name: rec.component_name,
        x: rec.x,
        y: rec.y,
        properties: {
          width: rec.width,
          height: rec.height,
          img_path: rec.img_path,
        },
      },
    })
  }
  const batches: JsonRecord[][] = []
  for (let index = 0; index < ops.length; index += maxOps) batches.push(ops.slice(index, index + maxOps))
  const estPayload = batches.map(batch => roundTo(pyJsonDumps(batch).length / 1024, 2))
  const screen = man.screen
  const page = screen ? textOf(screen) : parentName(args.manifest)
  const plan = {
    schema: 'yxspec.mastergo-page-build-plan/1',
    generated: formatDateTime(),
    page,
    manifest: args.manifest,
    layer_count: ops.length,
    batch_count: batches.length,
    max_ops: maxOps,
    batch_sizes: batches.map(batch => batch.length),
    est_payload_kb_per_batch: estPayload,
    note: '操作数组顺序 = z 序（先背景后前景，后添加者在上）；多页严禁合并进一个 batch；'
      + 'batch_update 无页面参数——建页后先 switch_page，或给每个 op 带 pageId',
    layers: ops,
    batches: batches.map((batch, index) => ({ index: index + 1, op_count: batch.length, ops: batch })),
  }
  if (args.out.length > 0) writeJsonFile(resolve(cwd, args.out), plan, 1)
  const payload = {
    ok: true,
    rc: EXIT_OK,
    op: 'plan',
    page,
    layer_count: plan.layer_count,
    batch_count: plan.batch_count,
    batch_sizes: plan.batch_sizes,
    out: args.out,
  }
  const lines: string[] = []
  if (!asJson) {
    const estText = `[${estPayload.map(pyFloatRepr).join(', ')}]`
    lines.push(`  ${page}: ${plan.layer_count} 层 → ${plan.batch_count} 批 （每批 ≤${maxOps}；载荷 ${estText} KB）`)
  } else {
    lines.push(pyJsonDumps(payload, { indent: 1 }))
  }
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}

/** Execute record. */
function cmdRecord(args: Args, cwd: string): ScriptResult {
  const asJson = args.json === true
  const man = loadJson(resolve(cwd, args.manifest))
  const callsRaw = loadJson(resolve(cwd, args.calls ?? ''))
  if (!isRecord(man) || callsRaw === null) {
    const payload = { ok: false, error: `unreadable: ${args.manifest} | ${args.calls ?? ''}` }
    return { exitCode: EXIT_INPUT, output: asJson ? pyJsonDumps(payload, { indent: 1 }) : '', data: payload }
  }
  let calls: unknown[]
  if (isRecord(callsRaw)) calls = firstArray(callsRaw, ['calls', 'layers'])
  else if (Array.isArray(callsRaw)) calls = callsRaw
  else calls = []

  let readback: unknown[] | null = null
  if ((args.readback ?? '').length > 0) {
    const rb = loadJson(resolve(cwd, args.readback ?? ''))
    if (Array.isArray(rb)) {
      readback = rb
    } else if (isRecord(rb)) {
      const components = firstArray(rb, ['components', 'tree'])
      readback = components
    }
  }
  const prefix = args.namePrefix ?? ''
  const issues: string[] = []
  const planned = sortedElements(man)
  const built = calls.filter(isRecord)
  if (built.length !== planned.length) {
    issues.push(`建页成功数 ${built.length} ≠ 计划层数 ${planned.length}`
      + '（⚠ 超时≠失败：先 get_page_tree 读回核实，按缺失项补建；**直接重发整批会重复创建同组件**）')
  }
  const byName = new Map<string, JsonRecord>()
  for (const call of built) {
    const keyRaw = call.name || call.component_name
    const key = pyStr(keyRaw ?? null)
    byName.set(key, call)
  }
  for (const call of built) {
    const createdCount = call.createdCount
    const ctRaw = call.componentType || call.type || 'image'
    const ct = pyStr(ctRaw)
    const expected = Object.hasOwn(CREATED_COUNT, ct) ? CREATED_COUNT[ct] : undefined
    if (typeof createdCount === 'number' && Number.isInteger(createdCount)
      && expected !== undefined && createdCount !== expected) {
      issues.push(`createdCount=${createdCount} ≠ ${expected}（${ct}）: ${pyStr(call.name ?? null)} —— `
        + 'img_path/properties 很可能丢层级（返回 ok:true 但静默失败）')
    }
    const nmRaw = call.name || call.component_name || ''
    const nm = pyStr(nmRaw)
    if (nm.length > 0 && !/^[A-Za-z0-9_]*$/.test(nm)) {
      issues.push(`组件名含非 ASCII 字符: ${pyRepr(nm)}`)
    }
    if (call.ok === false) {
      issues.push(`建页失败: ${nm} —— ${pyStr(call.error ?? null)}`)
    }
  }

  const mismatches: string[] = []
  if (Array.isArray(readback) && readback.length > 0) {
    for (const element of planned) {
      const nm = `img_${asciiName(pyStr(getField(element, 'name', 'el')), prefix)}`
      const got = byName.get(nm)
      const rb = readback.find(item => isRecord(item) && pyStr(item.name ?? null) === nm)
      if (!isRecord(rb)) {
        mismatches.push(`读回缺组件: ${nm}`)
        continue
      }
      const checks: Array<[string, number]> = [
        ['x', intOf(element.x, 0)],
        ['y', intOf(element.y, 0)],
        ['width', intOf(element.w, 0)],
        ['height', intOf(element.h, 0)],
      ]
      for (const [key, want] of checks) {
        let have: unknown = null
        if (Object.hasOwn(rb, key)) {
          have = rb[key] ?? null
        } else if (isRecord(rb.properties) && Object.hasOwn(rb.properties, key)) {
          have = rb.properties[key] ?? null
        }
        if (have !== null && have !== undefined) {
          const haveNumber = Number(have)
          if (!Number.isFinite(haveNumber)) continue
          if (Math.trunc(haveNumber) !== want) {
            mismatches.push(`${nm}.${key}: 读回 ${pyStr(have)} ≠ manifest ${want}`)
          }
        }
      }
      if (got === undefined) {
        mismatches.push(`${nm}: 建页记录缺失（读回却有）——按最新状态重建，不重试原操作`)
      }
    }
  } else {
    issues.push('未提供 --readback：**建页证据链不完整**（三件套 = 全部成功 n/n + 读回逐项与 manifest 一致 + 当前页缩略图目检）')
  }
  issues.push(...mismatches)

  const screen = man.screen
  const page = screen ? textOf(screen) : parentName(args.manifest)
  const report = {
    schema: 'yxspec.mastergo-page-build/1',
    generated: formatDateTime(),
    page,
    manifest: args.manifest,
    planned_count: planned.length,
    built_count: built.length,
    readback_count: Array.isArray(readback) ? readback.length : 0,
    created_count_expect: CREATED_COUNT,
    issues,
    note: '文本类元素走贴图模式时 componentType=image；走文本控件模式时 label/digitalclock '
      + '（见 text-mode 策略）。每轮改完必须提醒用户在 Designer 点保存（AI 改动是事务性的）。',
  }
  if (args.out.length > 0) writeJsonFile(resolve(cwd, args.out), report, 1)
  const payload = {
    ok: issues.length === 0,
    rc: issues.length === 0 ? EXIT_OK : EXIT_ISSUES,
    planned_count: planned.length,
    built_count: built.length,
    readback_count: report.readback_count,
    issue_count: issues.length,
    issues: issues.slice(0, 20),
    out: args.out,
  }
  const lines: string[] = []
  if (!asJson) {
    for (const issue of issues) lines.push(`  [ERR] ${issue}`)
    if (issues.length === 0) {
      lines.push(`  ${page}: 建页 ${built.length}/${planned.length}，读回 ${report.readback_count} 条，无问题`)
    }
  } else {
    lines.push(pyJsonDumps(payload, { indent: 1 }))
  }
  return { exitCode: issues.length === 0 ? EXIT_OK : EXIT_ISSUES, output: lines.join('\n'), data: payload }
}

/** Validate required arguments per subcommand. */
function validateArgs(args: Args): string | undefined {
  const missing: string[] = []
  if (args.op === 'record' && args.calls === undefined) missing.push('--calls')
  if (missing.length > 0) return `ERROR: the following arguments are required: ${missing.join(', ')}`
  return undefined
}

/**
 * Run one page-build planner/reconciler subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const invalid = validateArgs(args)
  if (invalid !== undefined) return { exitCode: EXIT_INPUT, output: invalid }
  try {
    if (args.op === 'plan') return cmdPlan(args, ctx.cwd)
    return cmdRecord(args, ctx.cwd)
  } catch (error) {
    return { exitCode: 1, output: `${error instanceof Error ? error.name : 'Error'}: ${errorMessage(error)}` }
  }
}
