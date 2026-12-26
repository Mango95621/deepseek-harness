/**
 * IF-INDEX mechanical aggregator: render baseline statistics, the interface action table,
 * and the module interface index from IF-MOD markdown.
 * Converted from `if_index_aggregate.py` (layer constants inlined from `scan_arch.py`).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/if-index-aggregate
 */

import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Layer order shared with scan_arch (inlined to avoid depending on the core variant). */
const LAYER_ORDER = ['APP', 'SRV', 'HAL_DRV', 'BSP', 'HAL', 'DRV']

/** Layer display names shared with scan_arch. */
const LAYER_NAME: Record<string, string> = {
  APP: 'APP 应用层',
  SRV: 'SRV 服务层',
  HAL_DRV: 'HAL/DRV 硬件抽象/驱动层',
  BSP: 'BSP 板级支持包',
  HAL: 'HAL 硬件抽象层',
  DRV: 'DRV 驱动层',
}

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One parsed IF-MOD interface row. */
interface ApiRow {
  api: string
  desc: string
  action: string
  swrs: string
}

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read and parse a JSON file. */
function loadJson(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return isRecord(parsed) ? parsed : {}
}

/** Parse the numeric suffix of an API range start. */
function apiNum(start: unknown): number | null {
  const match = /(\d+)/.exec(String(start))
  return match ? Number.parseInt(match[1] ?? '0', 10) : null
}

/** Parse the interface list table from an IF-MOD markdown document. */
function parseIfModApis(text: string): ApiRow[] {
  const lines = text.split(/\r\n|\n|\r/)
  let inTable = false
  const rows: ApiRow[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('## ')) {
      inTable = trimmed.includes('接口列表')
      continue
    }
    if (!inTable || !trimmed.startsWith('|')) continue
    const cells = trimmed.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length < 4) continue
    if (cells.every(cell => /^:?-{2,}:?$/.test(cell))) continue
    const head = cells.map(cell => cell.toLowerCase())
    if (head.some(cell => ['接口名称（函数名）', '接口名称', '接口id', 'api id', 'api_id', 'function'].includes(cell))) {
      continue
    }
    const api = (cells[0] ?? '').replace(/^[`*]+|[`*]+$/g, '').trim()
    if (!/^~?[A-Za-z_][A-Za-z0-9_]*(?:::[~]?[A-Za-z_][A-Za-z0-9_]*)*$/.test(api)
      || api.endsWith('_t') || api.endsWith('_e')) {
      continue
    }
    rows.push({
      api,
      desc: cells[1] ?? '',
      action: (cells[2] ?? '').trim(),
      swrs: (cells[3] ?? '').trim(),
    })
  }
  return rows
}

/** Derive MOD-NNN from an IF-MOD filename. */
function moduleFromFilename(name: string): string | null {
  const match = /mod-(\d{3})\.md$/.exec(basename(name))
  if (!match) return null
  return `MOD-${String(Number.parseInt(match[1] ?? '0', 10)).padStart(3, '0')}`
}

/** All APIs collected across IF-MOD files. */
interface CollectedApi {
  module_id: string
  layer: unknown
  module_name: unknown
  module_action: unknown
  api: string
  desc: string
  action: string
  swrs: string
  api_id: string
}

/**
 * Aggregate IF-MOD documents into the rendered IF-INDEX markdown.
 * @param cwd - workspace root.
 * @param ifDir - IF-MOD directory.
 * @param planPath - sw-if-plan.json path.
 * @param contractPath - sw-arch-if-contract.json path.
 * @param allocationPath - api-id-allocation.json path.
 * @param spec - spec ID.
 * @returns rendered markdown, missing-range entries, and irregular filenames.
 */
export function aggregate(
  cwd: string,
  ifDir: string,
  planPath: string,
  contractPath: string,
  allocationPath: string,
  spec: string,
): { text: string; missingRange: [string, string][]; nameIrregular: string[] } {
  const contract = loadJson(resolve(cwd, contractPath))
  const contractModules = Array.isArray(contract.modules) ? contract.modules : []
  const cmods = new Map<string, JsonRecord>()
  for (const rawModule of contractModules) {
    const module = isRecord(rawModule) ? rawModule : {}
    if (typeof module.module_id === 'string') cmods.set(module.module_id, module)
  }
  const plan = planPath ? loadJson(resolve(cwd, planPath)) : {}
  const planModules = Array.isArray(plan.modules) ? plan.modules : []
  const pmods = new Map<string, JsonRecord>()
  for (const rawModule of planModules) {
    const module = isRecord(rawModule) ? rawModule : {}
    if (typeof module.module_id === 'string') pmods.set(module.module_id, module)
  }
  const allocation = allocationPath ? loadJson(resolve(cwd, allocationPath)) : {}
  const ranges = new Map<string, number>()
  const allocationModules = Array.isArray(allocation.modules) ? allocation.modules : []
  for (const rawItem of allocationModules) {
    const item = isRecord(rawItem) ? rawItem : {}
    const mid = item.module_id
    const start = apiNum(item.id_range_start)
    if (mid && start !== null) ranges.set(String(mid), start)
  }

  const dirAbs = resolve(cwd, ifDir)
  const modFiles = existsSync(dirAbs) && statSync(dirAbs).isDirectory()
    ? globSync('sw-if-*-if-mod-*.md', { cwd: dirAbs }).map(item => item.replaceAll('\\', '/')).sort()
    : []
  const nameIrregular = modFiles.filter(file =>
    !/^sw-if-[a-z0-9_-]+-if-mod-\d{3}\.md$/.test(basename(file)))
  const allApis: CollectedApi[] = []
  const modApiCount = new Map<string, number>()
  const missingRange: [string, string][] = []
  for (const file of modFiles) {
    const mid = moduleFromFilename(file)
    if (!mid) continue
    const text = readFileSync(resolve(dirAbs, file), 'utf8')
    const cmod = cmods.get(mid) ?? {}
    const start = ranges.get(mid)
    const rows = parseIfModApis(text)
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx] as ApiRow
      let apiId = ''
      if (start !== undefined) apiId = `API${String(start + idx).padStart(3, '0')}`
      else missingRange.push([mid, row.api])
      allApis.push({
        module_id: mid,
        layer: cmod.layer ?? '-',
        module_name: cmod.module_name ?? mid,
        module_action: cmod.module_action ?? '-',
        api: row.api,
        desc: row.desc,
        action: row.action,
        swrs: row.swrs,
        api_id: apiId,
      })
    }
    modApiCount.set(mid, (modApiCount.get(mid) ?? 0) + rows.length)
  }

  const actionCount: Record<string, number> = { retain: 0, evolve: 0, new: 0 }
  for (const rawModule of contractModules) {
    const module = isRecord(rawModule) ? rawModule : {}
    const action = String(module.module_action ?? '-')
    actionCount[action] = (actionCount[action] ?? 0) + 1
  }
  const totalMods = Object.values(actionCount).reduce((sum, value) => sum + value, 0)
  const changedApis = allApis.length

  const out: string[] = []
  out.push(`# ${spec.toUpperCase()}-IF — 软件接口规范索引 (SW-IF INDEX)`)
  out.push('')
  out.push('> §1.1/§1.2/§2 由 `if_index_aggregate.py` 从 IF-MOD md（单一事实源）机械渲染；')
  out.push('> §1.3 接口拓扑由 AI 编写（占位标记 AI-TOPOLOGY）。聚合区禁止手改（消除双写漂移）。')
  out.push('')
  out.push('---')
  out.push('')
  out.push('## 1. 接口变更总览 / Interface Change Overview')
  out.push('')
  out.push('### 1.1 基线引用统计 / Baseline Reference Statistics')
  out.push('')
  out.push('> 基于 sw-arch-if-contract.modules 的 module_action 汇总。retain 模块接口以基线文档为准，本次不重复列出。')
  out.push('')
  out.push('| 统计项 | 数值 |')
  out.push('|--------|------|')
  out.push(`| 总模块数 | ${totalMods} |`)
  out.push(`| retain（不变）模块数 | ${actionCount.retain ?? 0} |`)
  out.push(`| evolve（演进）模块数 | ${actionCount.evolve ?? 0} |`)
  out.push(`| new（新增）模块数 | ${actionCount.new ?? 0} |`)
  out.push(`| 本次变更接口数 | ${changedApis} |`)
  out.push('')
  out.push('### 1.2 接口动作表（接口级 interface_action）')
  out.push('')
  out.push('> derived_from 格式：`contract.api_id → SWR-XXXX`（api_id 取自 api-id-allocation 模块 range 内顺序分配）。')
  out.push('')
  out.push('| 接口名称（函数名） | 所属模块 | interface_action | derived_from |')
  out.push('|------------------|----------|------------------|--------------|')
  for (const api of allApis) {
    const swrs = api.swrs || '-'
    const df = api.api_id ? `${api.api_id} → ${swrs}` : `<!-- no range --> → ${swrs}`
    out.push(`| ${api.api} | ${api.module_id} | ${api.action} | ${df} |`)
  }
  out.push('')
  out.push('### 1.3 接口拓扑图 / Interface Topology')
  out.push('')
  out.push('<!-- AI:TOPOLOGY：基于 contract.cross_module_contract.dependencies 绘制模块间接口拓扑 Mermaid（节点标签 MOD-NNN_模块名，换行用 <br/>） -->')
  out.push('')
  out.push('---')
  out.push('')
  out.push('## 2. 模块接口索引 / Module Interface Index')
  out.push('')
  const byLayer = new Map<string, JsonRecord[]>()
  for (const rawModule of contractModules) {
    const module = isRecord(rawModule) ? rawModule : {}
    const layer = String(module.layer ?? '-')
    const list = byLayer.get(layer) ?? []
    list.push(module)
    byLayer.set(layer, list)
  }
  for (const layer of LAYER_ORDER) {
    const mods = [...(byLayer.get(layer) ?? [])].sort((a, b) => {
      const left = String(a.module_id ?? '')
      const right = String(b.module_id ?? '')
      return left < right ? -1 : left > right ? 1 : 0
    })
    if (mods.length === 0) continue
    out.push(`### ${layer} — ${LAYER_NAME[layer] ?? layer}（${mods.length} 个）`)
    out.push('')
    out.push('| 模块ID | 模块名 | module_action | 接口索引 |')
    out.push('|--------|--------|---------------|----------|')
    for (const module of mods) {
      const mid = String(module.module_id ?? '')
      const act = String(module.module_action ?? '-')
      const name = String(module.module_name ?? mid)
      let ref: string
      if (act === 'retain') {
        ref = `接口定义见基线（retain，本次不变；source_dir=${String(module.source_dir ?? '-')}）`
      } else {
        const delta = String(pmods.get(mid)?.public_api_delta ?? 'none')
        if (delta === 'none') {
          ref = `无新接口（delta=none，接口见基线/源码 _if.h；source_dir=${String(module.source_dir ?? '-')}）`
        } else {
          const cnt = modApiCount.get(mid) ?? 0
          const link = `sw-if-${spec}-if-mod-${mid.split('-').pop() ?? mid}`
          ref = cnt > 0 ? `[${link}](${link})（${cnt} 接口）` : `[${link}](${link})`
        }
      }
      out.push(`| ${mid} | ${name} | **${act}** | ${ref} |`)
    }
    out.push('')
  }
  return { text: `${out.join('\n')}\n`, missingRange, nameIrregular }
}

/** Model-facing description of the IF-INDEX aggregator. */
export const description = 'Aggregate IF-MOD markdown into IF-INDEX sections 1.1, 1.2, and 2, reporting '
  + 'irregular filenames and APIs without an allocation range.'

/** Operation parameters mirroring the original `if_index_aggregate.py` CLI flags. */
export const parameters = {
  ifDir: {
    type: 'string',
    required: true,
    description: 'Directory holding IF-MOD markdown files.',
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
  allocation: {
    type: 'string',
    required: true,
    description: 'Path to api-id-allocation.json.',
  },
  spec: {
    type: 'string',
    required: true,
    description: 'Spec ID.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output IF-INDEX markdown path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate the IF-INDEX markdown.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and diagnostics.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const { text, missingRange, nameIrregular } = aggregate(
    ctx.cwd, args.ifDir, args.plan, args.contract, args.allocation, args.spec,
  )
  const outPath = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, text, 'utf8')
  const lines = [`if_index_aggregate: ${args.out} 已生成（${text.length} 字节）`]
  if (nameIrregular.length > 0) {
    lines.push(`⚠ IF-MOD-NAME-IRREGULAR: ${nameIrregular.length} 个文件名不匹配 sw-if-<spec>-if-mod-<nnn>.md（nnn=三位模块编号）：`)
    for (const name of nameIrregular.slice(0, 10)) lines.push(`  ${name}`)
    return { exitCode: 2, output: lines.join('\n'), data: { nameIrregular } }
  }
  if (missingRange.length > 0) {
    lines.push(`⚠ ${missingRange.length} 个 API 无 api-id range（模块未在 allocation 中）：`)
    for (const [mid, api] of missingRange.slice(0, 10)) lines.push(`  ${mid} ${api}`)
    return { exitCode: 1, output: lines.join('\n'), data: { missingRange } }
  }
  return { exitCode: 0, output: lines.join('\n') }
}
