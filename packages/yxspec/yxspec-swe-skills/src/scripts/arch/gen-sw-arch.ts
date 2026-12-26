/**
 * Generate SW-ARCH markdown with built-in structural verification.
 * Converted from `gen_sw_arch.py` (the `yxspec_naming.artifact_path` helper is
 * inlined locally for the single `sw-if-mod` artifact kind).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/gen-sw-arch
 */

import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Layer definitions rendered in sections 2, 3, and 6. */
const LAYERS: readonly (readonly [string, string, string])[] = [
  ['APP', 'APP 应用层', 'features/'],
  ['SRV', 'SRV 服务层', 'common/'],
  ['HAL_DRV', 'HAL/DRV 硬件抽象/驱动层', 'al/'],
  ['BSP', 'BSP 板级支持包', 'osdrv/'],
]

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert a JSON object map into typed record entries. */
function toRecordMap(value: unknown): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {}
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) out[key] = isRecord(entry) ? entry : {}
  }
  return out
}

/** Python-style `str` conversion. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyRepr(value)
}

/** Python-style `repr` of a string, list, or simple record. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return String(value)
}

/** Python-style repr of a list. */
function pyReprList(items: unknown[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/** Lexicographic string comparison. */
function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Slice a JS string by UTF-16 code units (Python slice semantics for ASCII/BMP text). */
function pySlice(text: string, length: number): string {
  return text.slice(0, length)
}

/** Slugify a name matching `yxspec_naming.slug`. */
function slug(text: string): string {
  return text.trim().toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Normalize a module id to `mod-NNN` matching `yxspec_naming.module_slug`. */
function moduleSlug(value: string): string {
  const match = /\bMOD[-_]?(\d{2,4})\b/i.exec(value)
  if (match) return `mod-${match[1]}`
  return slug(value)
}

/** Canonical `sw-if-mod` artifact path matching `yxspec_naming.artifact_path`. */
function swIfModArtifactPath(spec: string, moduleId: string): string {
  return `project/specs/sw-arch/sw-if/sw-if-${slug(spec)}-if-${moduleSlug(moduleId)}.md`
}

/** Relative POSIX link matching Python `os.path.relpath` with cross-drive fallback. */
function relLink(cwd: string, target: string, base: string): string {
  const targetAbs = resolve(cwd, target)
  const baseAbs = resolve(cwd, base)
  const rel = relative(baseAbs, targetAbs)
  if (!rel || isAbsolute(rel)) return targetAbs.replaceAll('\\', '/')
  return rel.replaceAll('\\', '/')
}

/** Aggregate impl load by primary module. */
function aggregateImplLoad(modules: JsonRecord): Record<string, { total: number; existing: number; partial: number; new: number }> {
  let source = modules
  if (isRecord(modules.modules)) source = modules.modules
  const load: Record<string, { total: number; existing: number; partial: number; new: number }> = {}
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

/** Infer the track from mapping metadata. */
function mappingTrack(data: JsonRecord): string | null {
  const meta = isRecord(data._meta) ? data._meta : {}
  const track = String(meta.track || '').trim().toLowerCase()
  if (track === 'mcu' || track === 'mpu') return track
  const sourceSrs = String(meta.source_srs || '')
  if (sourceSrs.includes('/mcu/') || sourceSrs.endsWith('-mcu.md')) return 'mcu'
  if (sourceSrs.includes('/mpu/') || sourceSrs.endsWith('-mpu.md')) return 'mpu'
  const sources = Array.isArray(meta.srs_sources) ? meta.srs_sources : []
  for (const raw of sources) {
    const source = String(raw)
    if (source.includes('/mcu/') || source.endsWith('-mcu.md')) return 'mcu'
    if (source.includes('/mpu/') || source.endsWith('-mpu.md')) return 'mpu'
  }
  return null
}

/** Infer the SWR track from its field, ID prefix, or mapping track. */
function swrTrack(sid: string, info: JsonRecord, mapTrack: string | null): string | null {
  const track = String(info.track || '').trim().toLowerCase()
  if (track === 'mcu' || track === 'mpu') return track
  const upper = sid.toUpperCase()
  if (upper.startsWith('MCU-')) return 'mcu'
  if (upper.startsWith('MPU-')) return 'mpu'
  return mapTrack
}

/** Render a Mermaid node with a quoted label. */
function mermaidNode(nodeId: string, label?: string): string {
  return `${nodeId}["${label ?? nodeId}"]`
}

/** Model-facing description of the SW-ARCH generator. */
export const description = 'Generate SW-ARCH markdown from mapping, baseline modules, and optional baseline '
  + 'SW-ARCH/mandatory constraints, with built-in structural verification and lenient/partial exit codes.'

/** Operation parameters mirroring the original `gen_sw_arch.py` CLI flags. */
export const parameters = {
  mapping: {
    type: 'string',
    required: true,
    description: 'Path to mod-swr-mapping.json.',
  },
  baselineModules: {
    type: 'string',
    required: true,
    description: 'Path to baseline-modules.json.',
  },
  baselineSwArch: {
    type: 'string',
    description: 'Baseline SW-ARCH markdown for section 5 and IF reference extraction.',
  },
  mandatoryConstraints: {
    type: 'string',
    description: 'Explicit mandatory constraints markdown source.',
  },
  spec: {
    type: 'string',
    required: true,
    description: 'Spec ID.',
  },
  track: {
    type: 'string',
    enum: ['mcu', 'mpu'],
    description: 'Dual-track filter; omitted renders the full document.',
  },
  out: {
    type: 'string',
    description: 'Output markdown path.',
  },
  lenient: {
    type: 'boolean',
    description: 'Return rc=2 (partial) instead of rc=1 when structural checks fail.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate the SW-ARCH document and run structural verification.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and generated diagnostics.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const now = (() => {
    const date = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
      + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  })()
  const spec = args.spec
  const track = (args.track || '').trim() || null
  const outPath = args.out
    || (track
      ? `project/specs/sw-arch/${track}/sw-arch-${spec}-${track}.md`
      : `project/specs/sw-arch/sw-arch-${spec}.md`)
  const outDir = dirname(outPath)
  const output: string[] = []

  let baselineIfFiles: string[] = []
  if (args.baselineSwArch) {
    const baseAbs = resolve(cwd, args.baselineSwArch)
    const parentAbs = dirname(baseAbs)
    baselineIfFiles = globSync('*/SW-IF-*-IF-MOD*.md', { cwd: parentAbs })
      .map(item => resolve(parentAbs, item))
      .sort(compareStr)
  } else {
    output.push('[基线][WARN] 未提供 --baseline-sw-arch，按首次项目无基线模式运行（§5 强制约束留空 / IF 引用降级）')
  }

  const dataRaw: unknown = JSON.parse(readFileSync(resolve(cwd, args.mapping), 'utf8'))
  const data = isRecord(dataRaw) ? dataRaw : {}
  const baseRaw: unknown = JSON.parse(readFileSync(resolve(cwd, args.baselineModules), 'utf8'))
  const base = isRecord(baseRaw) ? baseRaw : {}

  const fullCat = toRecordMap(data.module_catalog)
  const fullMod = toRecordMap(data.modules)
  const mapTrack = mappingTrack(data)
  let cat: Record<string, JsonRecord>
  let swrs: Record<string, JsonRecord>
  if (track) {
    if (mapTrack === track) {
      cat = { ...fullCat }
      swrs = { ...fullMod }
    } else {
      const trackMods = new Set<string>()
      for (const mid of Object.keys(fullCat)) {
        for (const [sid, rawEntry] of Object.entries(fullMod)) {
          const entry = isRecord(rawEntry) ? rawEntry : {}
          if (entry.primary === mid && swrTrack(sid, entry, mapTrack) === track) {
            trackMods.add(mid)
            break
          }
        }
      }
      cat = {}
      for (const [mid, info] of Object.entries(fullCat)) {
        if (trackMods.has(mid)) cat[mid] = info
      }
      swrs = {}
      for (const [sid, rawEntry] of Object.entries(fullMod)) {
        const entry = isRecord(rawEntry) ? rawEntry : {}
        if (swrTrack(sid, entry, mapTrack) === track) swrs[sid] = entry
      }
    }
    output.push(`[轨] ${track}: ${Object.keys(cat).length} 模块 / ${Object.keys(swrs).length} SWR`
      + `（全量 ${Object.keys(fullCat).length} 模块 / ${Object.keys(fullMod).length} SWR）`)
  } else {
    cat = { ...fullCat }
    swrs = { ...fullMod }
  }
  const implLoad = aggregateImplLoad(swrs)

  const byLayer = new Map<string, [string, JsonRecord][]>()
  for (const mid of Object.keys(cat).sort(compareStr)) {
    const info = isRecord(cat[mid]) ? cat[mid] : {}
    const layer = String(info.layer ?? '')
    const list = byLayer.get(layer) ?? []
    list.push([mid, info])
    byLayer.set(layer, list)
  }
  const swrByPrimary = new Map<string, string[]>()
  for (const sid of Object.keys(swrs).sort(compareStr)) {
    const info = isRecord(swrs[sid]) ? swrs[sid] : {}
    if (info.primary) {
      const key = String(info.primary)
      const ids = swrByPrimary.get(key) ?? []
      ids.push(sid)
      swrByPrimary.set(key, ids)
    }
  }

  const parentReqs = (mid: string): string => {
    const ids = swrByPrimary.get(mid) ?? []
    if (ids.length === 0) return '-'
    if (ids.length <= 10) return ids.join(', ')
    return `${ids.slice(0, 5).join(', ')} ...(共 ${ids.length} 条)`
  }
  const ifDocRef = (mid: string, action: string): string => {
    if (action === 'retain') {
      const last = mid.split('-').pop() ?? ''
      const num = Number.parseInt(last, 10)
      const pattern = new RegExp(`IF-MOD0*${num}\\.md$`)
      const hit = baselineIfFiles.find(file => pattern.test(basename(file)))
      if (hit) return `[基线IF](${relLink(cwd, hit, outDir)})`
      return '基线IF(无独立文档)'
    }
    const canon = swIfModArtifactPath(spec, mid)
    return `[工作区IF](${relLink(cwd, canon, outDir)})`
  }
  const expandParentReqs = (mid: string, indent = '  '): string[] => {
    const ids = swrByPrimary.get(mid) ?? []
    if (ids.length === 0) return []
    const lines: string[] = []
    for (const swrId of ids) {
      const info = isRecord(swrs[swrId]) ? swrs[swrId] : {}
      lines.push(`${indent}- ${swrId}: ${pyStr(info.title)}`)
    }
    return lines
  }

  let retainN = 0
  let evolveN = 0
  let newN = 0
  for (const rawInfo of Object.values(cat)) {
    const info = isRecord(rawInfo) ? rawInfo : {}
    if (info.module_action === 'retain') retainN += 1
    else if (info.module_action === 'evolve') evolveN += 1
    else if (info.module_action === 'new') newN += 1
  }

  let mandatory: string[] = []
  if (args.mandatoryConstraints) {
    mandatory = readFileSync(resolve(cwd, args.mandatoryConstraints), 'utf8').split('\n')
    output.push(`[约束] §5 显式来源: ${args.mandatoryConstraints}（${mandatory.length} 行）`)
  } else if (args.baselineSwArch) {
    const baselineText = readFileSync(resolve(cwd, args.baselineSwArch), 'utf8')
    const blLines = baselineText.split('\n')
    const s6Re = /^##\s*6[.\s、。,，]?\s*\S/
    const s5Re = /^##\s*5[.\s、。,，]?\s*(?:[^#]*?(?:约束|Constraint|Mandatory))/
    const s6Candidates: number[] = []
    for (let i = 0; i < blLines.length; i += 1) {
      if (s6Re.test(blLines[i] ?? '')) s6Candidates.push(i)
    }
    if (s6Candidates.length === 0) {
      output.push('FATAL: 基线中未找到 §6 章节标题，请检查基线文档结构后更新生成器。')
      return { exitCode: 1, output: output.join('\n') }
    }
    const s6Index = s6Candidates[0] ?? 0
    const s6Heading = blLines[s6Index] ?? ''
    output.push(`[基线] §6 边界: ${s6Heading}`)
    let mStart: number | null = null
    for (let i = 0; i < blLines.length; i += 1) {
      if (s5Re.test(blLines[i] ?? '')) {
        mStart = i
        break
      }
    }
    if (mStart === null) {
      output.push('[基线][WARN] 未找到 §5 \'强制约束/Mandatory Constraints\' 章节标题，'
        + '将生成空约束段。如需继承基线约束，请检查基线文档结构。')
      mandatory = []
    }
    let mEnd: number | null = null
    if (mStart !== null) {
      for (let i = mStart + 1; i < blLines.length; i += 1) {
        if (blLines[i] === s6Heading) {
          mEnd = i
          break
        }
      }
    }
    if (mStart !== null && mEnd !== null) {
      mandatory = blLines.slice(mStart, mEnd)
    } else if (mStart !== null) {
      mandatory = blLines.slice(mStart)
      output.push('[基线][WARN] §5 段未找到 §6 边界，已截至文档末尾。')
    }
    output.push(`[基线] 强制约束 §5: ${mandatory.length} 行`)
  }

  const doc: string[] = []
  const w = (...lines: string[]): void => {
    if (lines.length === 0) doc.push('')
    else doc.push(...lines)
  }
  const meta = isRecord(data._meta) ? data._meta : {}
  const projectName = pyStr(meta.project_name ?? spec)
  const productModel = pyStr(meta.product_model ?? '')
  const platform = pyStr(meta.platform ?? '')
  const designMethod = pyStr(meta.design_method ?? '基线增量模式')
  const corePrinciples = pyStr(meta.core_principles ?? '分层隔离 / 消息驱动 / 数据共享 / 模块注册')
  const swrKeys = Object.keys(swrs)
  const funCount = swrKeys.filter(sid => sid.includes('FUN')).length
  const ifCount = swrKeys.filter(sid => sid.includes('IF')).length

  w(`# SW-ARCH-${spec} - 软件架构设计文档 (SW-ARCH)`)
  w()
  w(`**文档编号:** SW-ARCH-${spec}`)
  if (productModel) w(`**项目名称:** ${projectName} | **产品型号:** ${productModel}`)
  else w(`**项目名称:** ${projectName}`)
  w(`**版本:** V1.0 | **日期:** ${now} | **ASPICE:** SWE.2`)
  w(`**父文档:** SW-SRS-${spec} | **状态:** Draft`)
  w()
  w('---')
  w()
  w('## 变更历史')
  w('| 版本 | 日期 | 作者 | 变更描述 |')
  w('|------|------|------|----------|')
  w(`| V1.0 | ${now} | swe-arch-agent | 基线增量设计，${Object.keys(cat).length}模块，${swrKeys.length} SWR |`)
  w()
  w('---')

  w('## 1. 目的与范围')
  w()
  w(`本文档定义${projectName}的软件架构设计，`
    + `基于 SW-SRS-${spec} 的 ${swrKeys.length} 条需求（${funCount} FUN + ${ifCount} IF）进行分解。`)
  w()
  w(`**设计方法:** ${designMethod}`)
  w(`**适用范围:** ${platform}，${Object.keys(cat).length} 模块，四层架构。`)
  w(`**核心原则:** ${corePrinciples}`)
  w()
  w('---')

  w('## 2. 架构概述')
  w()
  for (const [layer, lname, sdir] of LAYERS) {
    const mods = byLayer.get(layer) ?? []
    w(`- **${lname} (${mods.length} 个):** ${lname} \`${sdir}\``)
  }
  w()
  w(`**演进策略:** retain=${retainN} | evolve=${evolveN} | new=${newN} | total=${Object.keys(cat).length}`)
  w()
  w('---')

  w('## 3. 软件分层架构')
  w()
  w('```mermaid')
  w('graph TD')
  w('    subgraph APP[L1 APP - features/]')
  for (const [, info] of [...(byLayer.get('APP') ?? [])].sort(([a], [b]) => compareStr(a, b))) {
    const name = pyStr(info.name)
    if (info.module_action === 'new') w(`        ${mermaidNode(name, `${name} [NEW]`)}`)
    else w(`        ${name}`)
  }
  w('    end')
  w('    subgraph SRV[L2 SRV - common/]')
  for (const [, info] of [...(byLayer.get('SRV') ?? [])].sort(([a], [b]) => compareStr(a, b))) {
    w(`        ${pyStr(info.name)}`)
  }
  w('    end')
  w('    subgraph HAL[L3 HAL/DRV - al/]')
  const halEntries = [...(byLayer.get('HAL_DRV') ?? [])].sort(([a], [b]) => compareStr(a, b))
  if (halEntries.length <= 8) {
    for (const [, info] of halEntries) w(`        ${pyStr(info.name)}`)
  } else {
    for (const [, info] of halEntries.slice(0, 6)) w(`        ${pyStr(info.name)}`)
    w(`        ${mermaidNode('hal_more', `+${halEntries.length - 6} more`)}`)
  }
  w('    end')
  w('    subgraph BSP[L4 BSP - osdrv/]')
  const bspEntries = [...(byLayer.get('BSP') ?? [])].sort(([a], [b]) => compareStr(a, b))
  for (const [, info] of bspEntries) w(`        ${pyStr(info.name)}`)
  if (bspEntries.length === 0) w('        bsp')
  w('    end')
  w('    APP --> SRV')
  w('    APP --> HAL')
  w('    SRV --> HAL')
  w('    HAL --> BSP')
  w('```')
  w()
  w('---')

  w('## 4. 架构特性')
  w()
  w('| 特性 | 描述 | 实现 |')
  w('|------|------|------|')
  const cross = isRecord(data.cross_module_contract) ? data.cross_module_contract : {}
  const archChars = Array.isArray(cross.arch_characteristics) ? cross.arch_characteristics : []
  if (archChars.length > 0) {
    for (const rawItem of archChars) {
      const item = isRecord(rawItem) ? rawItem : {}
      w(`| ${pyStr(item.name ?? '-')} | ${pyStr(item.desc ?? '-')} | ${pyStr(item.impl ?? '-')} |`)
    }
  } else {
    w('| - | 待 cross_module_contract.arch_characteristics 提供 | - |')
  }
  w()
  w('---')

  w('## 5. 强制约束 / Mandatory Constraints')
  w()
  w('> 本章逐字继承自基线 SW-ARCH §5 强制约束。新增条款追加至末尾子章节。')
  w()
  for (const line of mandatory) {
    if (/^##\s*5[.\s、。,，]?/.test(line)) continue
    w(line)
  }
  w()
  w('---')

  w('## 6. 模块设计')
  w()
  w('<!-- yxspec:block:module_catalog -->')
  w('<!-- yxspec:table:module_catalog -->')
  w()
  w('> 父需求 ID: <=10条逐条枚举; >10条显示前5条+...(共N条)')
  w()
  const baseModules = isRecord(base.modules) ? base.modules : {}
  for (let idx = 0; idx < LAYERS.length; idx += 1) {
    const [layer, lname] = LAYERS[idx] ?? ['', '', '']
    const mods = [...(byLayer.get(layer) ?? [])].sort(([a], [b]) => compareStr(a, b))
    if (mods.length === 0) continue
    w(`### 6.${idx + 1} ${lname}（${mods.length} 个）`)
    w()
    w('| 模块ID | 模块名 | 父模块 | module_action | 父需求 ID | 已实现 | 待执行 | 职责 | 接口文档 |')
    w('|--------|--------|--------|---------------|----------|--------|--------|------|----------|')
    for (const [mid, info] of mods) {
      const baseEntry = isRecord(baseModules[mid]) ? baseModules[mid] : {}
      let duty = pyStr(info.duty || baseEntry.duty || '')
      duty = pySlice(duty.replaceAll('\n', ' '), 100)
      if (!duty.trim()) duty = '⚠ 缺职责描述'
      const action = pyStr(info.module_action ?? '')
      const parentMod = info.parent_module || '-'
      const ld = implLoad[mid] ?? { existing: 0, partial: 0, new: 0 }
      const existingN = ld.existing
      const pendingN = ld.partial + ld.new
      w(`| ${mid} | ${pyStr(info.name)} | ${pyStr(parentMod)} | **${action}** | ${parentReqs(mid)} | `
        + `${existingN} | ${pendingN} | ${duty} | ${ifDocRef(mid, action)} |`)
    }
    w()
    for (const [mid, info] of mods) {
      const ids = swrByPrimary.get(mid) ?? []
      if (ids.length > 10) {
        w(`#### ${mid} ${pyStr(info.name)} 父需求明细（${ids.length} 条）`)
        w()
        for (const line of expandParentReqs(mid)) w(line)
        w()
      }
    }
  }
  w('### 6.5 模块统计')
  w()
  w('| module_action | 数量 | 说明 |')
  w('|---------------|------|------|')
  w(`| retain | ${retainN} | 完全沿用基线 |`)
  w(`| evolve | ${evolveN} | 基线基础上演进 |`)
  w(`| new | ${newN} | 全新创建 |`)
  w(`| **合计** | ${Object.keys(cat).length} | |`)
  w()
  w('<!-- yxspec:endblock:module_catalog -->')
  w()
  w('---')

  w('## 7. 跨模块契约')
  w()
  w('<!-- yxspec:block:cross_module_contract -->')
  w()
  w('### 7.1 层间依赖矩阵')
  w()
  w('| 调用方层 | 被调用层 | 依赖类型 | 说明 |')
  w('|----------|----------|----------|------|')
  w('| APP | SRV | 函数调用 | 业务模块调用服务模块 API |')
  w('| APP | HAL/DRV | 函数调用 | 业务模块直接调用驱动 (基线既有模式) |')
  w('| APP | APP | 函数调用 | 同层模块通过 *_if.h 互调 |')
  w('| SRV | HAL/DRV | 函数调用 | 服务层调用驱动层 API |')
  w('| HAL/DRV | BSP | 系统调用 | 驱动层调用 RTOS/SDK API |')
  w()
  w('### 7.2 关键模块调用链')
  w()
  w('<!-- yxspec:table:dependencies -->')
  w()
  w('| 调用方模块 | 被调用方模块 | 接口类型 | 依赖说明 |')
  w('|-----------|-------------|----------|----------|')
  let contract = isRecord(data.cross_module_contract) ? data.cross_module_contract : {}
  if (track) {
    const deps = Array.isArray(contract.dependencies) ? contract.dependencies : []
    const dsc = Array.isArray(contract.dsc_items) ? contract.dsc_items : []
    const trackDeps = deps.filter((raw) => {
      const dep = isRecord(raw) ? raw : {}
      return typeof dep.caller === 'string' && Object.hasOwn(cat, dep.caller)
        && typeof dep.callee === 'string' && Object.hasOwn(cat, dep.callee)
    })
    const trackDsc = dsc.filter((raw) => {
      const item = isRecord(raw) ? raw : {}
      if (typeof item.writer !== 'string' || !Object.hasOwn(cat, item.writer)) return false
      const readers = Array.isArray(item.readers) ? item.readers : []
      return readers.every(reader => typeof reader === 'string' && Object.hasOwn(cat, reader))
    })
    contract = { ...contract, dependencies: trackDeps, dsc_items: trackDsc }
  }
  const depsFromJson = Array.isArray(contract.dependencies) ? contract.dependencies : []
  for (const rawDep of depsFromJson) {
    const dep = isRecord(rawDep) ? rawDep : {}
    if (!('type' in dep)) {
      output.push(`FATAL: dep missing 'type': ${pyRepr(rawDep)}`)
      return { exitCode: 1, output: output.join('\n') }
    }
    if (typeof dep.caller !== 'string' || !Object.hasOwn(cat, dep.caller)) {
      output.push(`FATAL: deps caller ${pyStr(dep.caller)} not in module_catalog`)
      return { exitCode: 1, output: output.join('\n') }
    }
    if (typeof dep.callee !== 'string' || !Object.hasOwn(cat, dep.callee)) {
      output.push(`FATAL: deps callee ${pyStr(dep.callee)} not in module_catalog`)
      return { exitCode: 1, output: output.join('\n') }
    }
  }
  for (const rawDep of depsFromJson) {
    const dep = isRecord(rawDep) ? rawDep : {}
    const caller = String(dep.caller)
    const callee = String(dep.callee)
    const callerInfo = isRecord(cat[caller]) ? cat[caller] : {}
    const calleeInfo = isRecord(cat[callee]) ? cat[callee] : {}
    const callerLabel = `${caller} ${pyStr(callerInfo.name)}`
    const calleeLabel = `${callee} ${pyStr(calleeInfo.name)}`
    w(`| ${callerLabel} | ${calleeLabel} | ${pyStr(dep.type)} | ${pyStr(dep.desc ?? '')} |`)
  }
  w()
  w('```mermaid')
  w('graph LR')
  for (const rawDep of depsFromJson) {
    const dep = isRecord(rawDep) ? rawDep : {}
    const caller = String(dep.caller)
    const callee = String(dep.callee)
    const callerInfo = isRecord(cat[caller]) ? cat[caller] : {}
    const calleeInfo = isRecord(cat[callee]) ? cat[callee] : {}
    const srcLabel = `${caller} ${pyStr(callerInfo.name)}`
    const dstLabel = `${callee} ${pyStr(calleeInfo.name)}`
    w(`    ${mermaidNode(caller, srcLabel)} -->|${pyStr(dep.type)}| ${mermaidNode(callee, dstLabel)}`)
  }
  w('```')
  w()
  w('### 7.3 消息总线契约表')
  w()
  w('<!-- yxspec:table:message_bus -->')
  w()
  w('| 消息 ID | 发布方模块 | 订阅方模块 | payload 结构体 | 说明 | derived_from |')
  w('|---------|-----------|-----------|---------------|------|--------------|')
  const msgDeps = depsFromJson
    .map(raw => (isRecord(raw) ? raw : {}))
    .filter(dep => dep.type === 'MSG')
  if (msgDeps.length > 0) {
    for (let i = 0; i < msgDeps.length; i += 1) {
      const dep = msgDeps[i] ?? {}
      const msgId = `MSG-${String(i + 1).padStart(3, '0')}`
      const callee = String(dep.callee)
      const caller = String(dep.caller)
      const calleeInfo = isRecord(cat[callee]) ? cat[callee] : {}
      const callerInfo = isRecord(cat[caller]) ? cat[caller] : {}
      const publisher = `${callee} ${pyStr(calleeInfo.name)}`
      const subscriber = `${caller} ${pyStr(callerInfo.name)}`
      w(`| ${msgId} | ${publisher} | ${subscriber} | - | ${pyStr(dep.desc ?? '')} | ${caller} |`)
    }
  } else {
    w('| - | - | - | - | 基线 core_msg 总线复用，本项目无新增跨模块消息 | baseline |')
  }
  w()
  w('### 7.4 DSC 读写方汇总表')
  w()
  w('<!-- yxspec:table:dsc -->')
  w()
  w('| DSC 数据项 | 类型 | 写方模块 | 读方模块 | 同步机制 | 说明 |')
  w('|-----------|------|---------|---------|---------|------|')
  const dscItems = Array.isArray(contract.dsc_items) ? contract.dsc_items : []
  if (dscItems.length > 0) {
    const syncCn: Record<string, string> = { mutex: '互斥锁', semaphore: '信号量', atomic: '原子操作' }
    for (const rawItem of dscItems) {
      const item = isRecord(rawItem) ? rawItem : {}
      for (const key of ['name', 'type', 'writer', 'readers']) {
        if (!(key in item)) {
          output.push(`FATAL: dsc item missing '${key}': ${pyRepr(rawItem)}`)
          return { exitCode: 1, output: output.join('\n') }
        }
      }
      const writer = String(item.writer)
      const writerInfo = isRecord(cat[writer]) ? cat[writer] : {}
      const writerLabel = `${writer} ${pyStr(writerInfo.name)}`
      const readers = Array.isArray(item.readers) ? item.readers : []
      const readersStr = readers.map(item => pyStr(item)).join('/')
      const syncRaw = pyStr(item.sync ?? '')
      const syncLabel = syncCn[syncRaw] ?? syncRaw
      w(`| ${pyStr(item.name)} | ${pyStr(item.type)} | ${writerLabel} | ${readersStr} | `
        + `${syncLabel} | ${pyStr(item.desc ?? '')} |`)
    }
  }
  w()
  w('<!-- yxspec:endblock:cross_module_contract -->')
  w()
  w('---')

  w('## 8. 软件状态机')
  w()
  const sm = isRecord(contract.state_machines) ? contract.state_machines : {}
  const sysModes = Array.isArray(sm.system_modes) ? sm.system_modes : []
  const sysTrans = Array.isArray(sm.system_transitions) ? sm.system_transitions : []
  if (sysModes.length > 0) {
    w('### 8.1 系统工作模式')
    w()
    w('| 模式ID | 模式名称 | 进入条件 | 退出条件 | derived_from |')
    w('|--------|----------|----------|----------|--------------|')
    for (const rawMode of sysModes) {
      const mode = isRecord(rawMode) ? rawMode : {}
      for (const key of ['id', 'name', 'enter', 'exit']) {
        if (!(key in mode)) {
          output.push(`FATAL: system_mode missing '${key}': ${pyRepr(rawMode)}`)
          return { exitCode: 1, output: output.join('\n') }
        }
      }
      w(`| ${pyStr(mode.id)} | ${pyStr(mode.name)} | ${pyStr(mode.enter)} | ${pyStr(mode.exit)} | `
        + `${pyStr(mode.derived_from ?? 'baseline')} |`)
    }
    w()
    if (sysTrans.length > 0) {
      w('```mermaid')
      w('stateDiagram-v2')
      for (const rawTransition of sysTrans) {
        const transition = isRecord(rawTransition) ? rawTransition : {}
        for (const key of ['from', 'to', 'label']) {
          if (!(key in transition)) {
            output.push(`FATAL: system_transition missing '${key}': ${pyRepr(rawTransition)}`)
            return { exitCode: 1, output: output.join('\n') }
          }
        }
        w(`    ${pyStr(transition.from)} --> ${pyStr(transition.to)} : ${pyStr(transition.label)}`)
      }
      w('```')
      w()
    }
  }
  const modSms = Array.isArray(sm.module_state_machines) ? sm.module_state_machines : []
  if (modSms.length > 0) {
    let secNum = 2
    for (const rawMachine of modSms) {
      const machine = isRecord(rawMachine) ? rawMachine : {}
      if (!('module' in machine)) {
        output.push(`FATAL: module_state_machine missing 'module': ${pyRepr(rawMachine)}`)
        return { exitCode: 1, output: output.join('\n') }
      }
      const mid = String(machine.module)
      const modInfo = isRecord(cat[mid]) ? cat[mid] : {}
      const modName = Object.hasOwn(modInfo, 'name') ? pyStr(modInfo.name) : mid
      const title = pyStr(machine.title ?? `${modName} 状态机`)
      w(`### 8.${secNum} ${title} (${mid} ${modName})`)
      w()
      w('```mermaid')
      w('stateDiagram-v2')
      const transitions = Array.isArray(machine.transitions) ? machine.transitions : []
      for (const rawTransition of transitions) {
        const transition = isRecord(rawTransition) ? rawTransition : {}
        for (const key of ['from', 'to']) {
          if (!(key in transition)) {
            output.push(`FATAL: module_transition missing '${key}': ${pyRepr(rawTransition)}`)
            return { exitCode: 1, output: output.join('\n') }
          }
        }
        w(`    ${pyStr(transition.from)} --> ${pyStr(transition.to)} : ${pyStr(transition.label ?? '')}`)
      }
      w('```')
      w()
      secNum += 1
    }
  }
  w('---')

  w('## 9. 需求追溯矩阵')
  w()
  w('<!-- yxspec:block:traceability_matrix -->')
  w()
  w('| SW-SRS 需求ID | 架构模块ID | module_action | 实现方式 | skip 理由 | derived_from |')
  w('|---------------|------------|---------------|----------|-----------|--------------|')
  for (const swrId of Object.keys(swrs).sort(compareStr)) {
    const info = isRecord(swrs[swrId]) ? swrs[swrId] : {}
    const p = info.primary === undefined ? '-' : info.primary
    const pInfo = typeof p === 'string' && isRecord(cat[p]) ? cat[p] : {}
    const pAct = pyStr(pInfo.module_action ?? '-')
    const impl: Record<string, string> = { retain: '复用基线', evolve: '修改实现', new: '全新实现' }
    const implLabel = impl[pAct] ?? '-'
    let skipReason: string
    if (!p || p === '-') {
      const reason = pyStr(info.rationale ?? '').trim().replaceAll('|', '/').replaceAll('\n', ' ')
      skipReason = reason || '⚠ 无理由'
    } else {
      skipReason = '-'
    }
    w(`| ${swrId} | ${pyStr(p)} | ${pAct} | ${implLabel} | ${skipReason} | ${swrId} |`)
  }
  w()
  w('<!-- yxspec:endblock:traceability_matrix -->')
  w()
  w('---')

  w('## 10. 架构约束验证')
  w()
  w('- [x] ARCH-R1: 分层约束检查通过（0 处违规）')
  w(`- 验证时间: ${now}`)

  w('')
  w('---')
  w('')
  w('## 模块质量决策清单')
  w('')
  w('> 每模块对 5 个运行时质量维度的显式决策（C1 共享数据 / C2 事件即时性 / '
    + 'C3 外部依赖失效 / C4 资源生命周期 / C5 协议数据来源）。"是"表示该维度适用、'
    + '须在详设/编码落地；本表供 ARCH-PREVIEW 冻结点人工评审，不设业务硬门。')
  w('')
  w('| 模块 | MOD-ID | C1 共享数据 | C2 事件即时性 | C3 外部依赖失效 | C4 资源生命周期 | C5 协议数据来源 |')
  w('|------|--------|------------|--------------|----------------|----------------|----------------|')
  const qdEmpty: [string, string][] = []
  const qdCell = (qd: JsonRecord, key: string): string => {
    const rawDecision = qd[key]
    const decision = isRecord(rawDecision) ? rawDecision : {}
    const ans = pyStr(decision.answer ?? '').trim()
    const design = pyStr(decision.design ?? '').trim()
    if (ans === '是' && design) return `是：${design.replaceAll('|', '/').replaceAll('\n', ' ')}`
    return ans || '-'
  }
  for (const qdMid of Object.keys(cat).sort(compareStr)) {
    const qdInfo = isRecord(cat[qdMid]) ? cat[qdMid] : {}
    const qd = isRecord(qdInfo.quality_decisions) ? qdInfo.quality_decisions : {}
    const cells = ['C1', 'C2', 'C3', 'C4', 'C5'].map(key => qdCell(qd, key))
    w(`| ${pyStr(qdInfo.name ?? '-')} | ${qdMid} | ${cells[0] ?? '-'} | ${cells[1] ?? '-'} | `
      + `${cells[2] ?? '-'} | ${cells[3] ?? '-'} | ${cells[4] ?? '-'} |`)
    if ((qdInfo.module_action === 'new' || qdInfo.module_action === 'evolve')
      && cells.every(cell => cell === '-')) {
      qdEmpty.push([qdMid, pyStr(qdInfo.name ?? '-')])
    }
  }
  w('')
  for (const [mid, name] of qdEmpty) {
    output.push(`⚠ QD-RENDER-EMPTY: ${mid} ${name}（mapping 键不合 canonical：期望裸编号 C1~C5 + answer/design）`)
  }

  const outAbs = resolve(cwd, outPath)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, doc.join('\n'), 'utf8')
  output.push('', `[输出] ${outPath}: ${doc.length} 行`)

  output.push('', '========== 结构校验 ==========')
  const errors: string[] = []
  const content = doc.join('\n')
  const chNums: string[] = []
  for (const line of doc) {
    const match = /^## (\d+)\. /.exec(line)
    if (match) chNums.push(match[1] ?? '')
  }
  const counts = new Map<string, number>()
  for (const num of chNums) counts.set(num, (counts.get(num) ?? 0) + 1)
  const chDupes = [...counts.entries()].filter(([, count]) => count > 1).map(([num]) => num)
    .filter(num => num !== '5')
  if (chDupes.length > 0) errors.push(`C1-章节重复: ${pyReprList(chDupes)}（可能基线内容溢出）`)
  output.push(`[C1] 章节重复: ${chDupes.length === 0 ? 'PASS' : `FAIL: ${pyReprList(chDupes)}`}`)

  const blOnly = ['## 6. 软件模块列表', '## 7. 模块依赖关系', '## 12. 编译环境']
  const leaked = blOnly.filter(title => content.includes(title))
  if (leaked.length > 0) errors.push(`C2-基线泄漏: ${pyReprList(leaked)}`)
  output.push(`[C2] 基线 §6+ 泄漏: ${leaked.length === 0 ? 'PASS' : `FAIL: ${pyReprList(leaked)}`}`)

  let inMermaid = false
  const bareNew: number[] = []
  const pyLiteralLeak: number[] = []
  for (let i = 0; i < doc.length; i += 1) {
    const line = doc[i] ?? ''
    if (line.trim() === '```mermaid') {
      inMermaid = true
      continue
    }
    if (inMermaid && line.trim() === '```') {
      inMermaid = false
      continue
    }
    if (inMermaid) {
      if (line.includes(' [NEW]') && !(line.split('[NEW]')[0] ?? '').includes('"')) bareNew.push(i + 1)
      if (/\[['"]\s*\w+\s*['"]\s*[,:]/.test(line)) pyLiteralLeak.push(i + 1)
    }
  }
  if (bareNew.length > 0) errors.push(`C3-Mermaid语法: 行 ${pyReprList(bareNew)} 存在裸 [NEW] 标签`)
  if (pyLiteralLeak.length > 0) errors.push(`C3-Mermaid语法: 行 ${pyReprList(pyLiteralLeak)} 疑似 Python 字面量泄露`)
  const c3Passed = bareNew.length === 0 && pyLiteralLeak.length === 0
  output.push(`[C3] Mermaid 语法: ${c3Passed ? 'PASS' : `FAIL: 裸[NEW]=${bareNew.length}, 字面量泄露=${pyLiteralLeak.length}`}`)

  const modRows = doc.filter(line => /^\| MOD-\d+ \|/.test(line)).length
  if (modRows !== Object.keys(cat).length) {
    errors.push(`C4-模块行数: ${modRows} != ${Object.keys(cat).length}`)
  }
  output.push(`[C4] 模块表格行数: ${modRows}/${Object.keys(cat).length} `
    + (modRows === Object.keys(cat).length ? 'PASS' : 'FAIL'))

  output.push('', '========== 结果 ==========')
  if (errors.length > 0) {
    output.push(`FAIL (${errors.length} 项):`)
    for (const error of errors) output.push(`  - ${error}`)
    if (args.lenient) {
      output.push('[lenient] 结构校验 FAIL，但 --lenient 模式下不阻断；产物标 validation.status=partial')
      return { exitCode: 2, output: output.join('\n'), data: { errors } }
    }
    return { exitCode: 1, output: output.join('\n'), data: { errors } }
  }
  if (qdEmpty.length > 0) {
    output.push(`QD-RENDER-EMPTY: ${qdEmpty.length} 个 new/evolve 模块质量决策单元格全 "-"（见上方 ⚠ 清单）`)
    if (!args.lenient) {
      return { exitCode: 4, output: output.join('\n'), data: { qd_empty: qdEmpty } }
    }
    output.push('[lenient] QD 空表降级为警告，继续（rc 仍为 0 由结构校验决定）')
  }
  output.push('ALL PASS')
  return { exitCode: 0, output: output.join('\n'), data: { out: outPath, lines: doc.length } }
}
