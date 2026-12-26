/**
 * Stamp the architecture freeze status and `confirmed_at` into the preview markdown.
 * Converted from `arch_freeze_stamp.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/arch-freeze-stamp
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** The four mapping freeze scopes. */
const MAPPING_SCOPE = ['module_catalog', 'module_action', 'swr_primary_mapping', 'quality_decisions']

/** Valid catalog module actions. */
const VALID_CATALOG_ACTIONS = new Set(['retain', 'new', 'evolve', 'reuse', 'deprecated', 'remove'])

/** Quality decision dimensions. */
const QD_DIMS = ['C1', 'C2', 'C3', 'C4', 'C5'] as const

/** SWR ID pattern used by mapping validation. */
const SWR_ID_RE = /SWR-(?:FUN|SAF|PERF|RES|IF)-\d{4}/

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Escape a literal string for use inside a regular expression. */
function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Auto-derive the expected module action from the layering decision matrix. */
function autoModuleAction(entry: JsonRecord, business: number, iface: number, noBaseline: boolean): string | null {
  const layer = String(entry.layer ?? '').toUpperCase()
  if (!layer || layer === 'UNKNOWN') return null
  const hasSwr = business + iface > 0
  const hasIdentity = entry.id_source === 'baseline'
    || entry.code_status === 'existing_mod'
    || entry.code_identity === 'existing_mod'
  if (!hasIdentity) {
    if (noBaseline) return 'new'
    return hasSwr ? 'new' : 'retain'
  }
  if (!hasSwr) return 'retain'
  if (layer === 'APP') return 'evolve'
  const grant = entry.primary_allowed === true
  const rationale = String(entry.primary_allowed_rationale ?? entry.primary_allowed_reason ?? '').trim()
  return grant && rationale ? 'evolve' : 'retain'
}

/**
 * Re-run the mapping-validate error checks that gate freeze stamping.
 * Warnings and derived-document cross-checks do not affect the exit code, so they are omitted.
 * @param payload - parsed mapping object.
 * @param requireArchComplete - whether `--require-arch-complete` checks run.
 * @returns validation error strings.
 */
function mappingErrors(payload: JsonRecord, requireArchComplete: boolean): string[] {
  const mods = isRecord(payload.modules) ? payload.modules : {}
  const catalog = isRecord(payload.module_catalog) ? payload.module_catalog : {}
  const errors: string[] = []
  if (Object.keys(catalog).length === 0) {
    errors.push('module_catalog 缺失或为空；必须内嵌冻结模块身份目录')
  }
  for (const [sid, rawEntry] of Object.entries(mods)) {
    const entry = isRecord(rawEntry) ? rawEntry : {}
    for (const field of ['title', 'primary', 'secondary', 'skipped']) {
      if (!(field in entry)) errors.push(`${sid}: 缺字段 ${field}`)
    }
    if (entry.skipped && entry.primary !== null && entry.primary !== undefined) {
      errors.push(`${sid}: skipped=true 但 primary=${String(entry.primary)} 不为 null`)
    }
    const primary = entry.primary
    if (primary !== null && primary !== undefined) {
      const prim = String(primary)
      if (!/^MOD-\d{3}$/.test(prim)) {
        errors.push(`${sid}: primary='${prim}' 格式错误，应为 MOD-NNN`)
      } else if (Object.keys(catalog).length > 0 && !(prim in catalog)) {
        errors.push(`${sid}: primary='${prim}' 未出现在 module_catalog`)
      } else if (Object.keys(catalog).length > 0) {
        const primaryEntry = isRecord(catalog[prim]) ? catalog[prim] : {}
        const layer = String(primaryEntry.layer ?? '').toUpperCase()
        const allowed = primaryEntry.primary_allowed === true
        if (layer && layer !== 'APP' && !allowed) {
          errors.push(`${sid}: ${prim} 非 APP 层模块作为 primary 必须显式 primary_allowed=true`
            + '（请确认该模块是「功能能力型」→设 primary_allowed=true + primary_allowed_rationale'
            + '注明 SRV-primary-exception；或「业务编排型」→ primary 上移到 APP 层模块）')
        }
      }
    }
    const secondary = entry.secondary ?? []
    if (!Array.isArray(secondary)) {
      errors.push(`${sid}: secondary 必须为列表`)
    } else {
      for (const item of secondary) {
        const sec = String(item)
        if (!/^MOD-\d{3}$/.test(sec)) {
          errors.push(`${sid}: secondary 项 '${sec}' 格式错误，应为 MOD-NNN`)
        } else if (Object.keys(catalog).length > 0 && !(sec in catalog)) {
          errors.push(`${sid}: secondary='${sec}' 未出现在 module_catalog`)
        }
      }
    }
  }
  for (const [mid, rawEntry] of Object.entries(catalog)) {
    if (!/^MOD-\d{3}$/.test(mid)) {
      errors.push(`module_catalog: key '${mid}' 格式错误，应为 MOD-NNN`)
      continue
    }
    const entry = isRecord(rawEntry) ? rawEntry : {}
    if (entry.id && entry.id !== mid) {
      errors.push(`module_catalog.${mid}: id 字段与 key 不一致`)
    }
    const action = entry.module_action
    if (typeof action !== 'string' || !VALID_CATALOG_ACTIONS.has(action)) {
      errors.push(`module_catalog.${mid}: module_action 非法: ${String(action)}`)
    }
    const hasExistingIdentity = entry.code_status === 'existing_mod' || entry.code_identity === 'existing_mod'
    const hasBaselineIdentity = entry.id_source === 'baseline'
    if (action === 'new' && hasExistingIdentity) {
      errors.push(`module_catalog.${mid}: new 不能对应 existing_mod`)
    }
    if (action === 'evolve' && !(hasExistingIdentity || hasBaselineIdentity)) {
      errors.push(`module_catalog.${mid}: evolve 必须复用已有 MOD 身份`)
    }
    if (action === 'new' && hasBaselineIdentity && !hasExistingIdentity) {
      errors.push(`module_catalog.${mid}: baseline 模块标记为 new 但代码未找到 —— `
        + '应为 retain（沿用基线）或确认模块身份真实不存在')
    }
    if (entry.new_type === 'split_from_parent') {
      if (!entry.parent_module) errors.push(`module_catalog.${mid}: split_from_parent 缺 parent_module`)
      if (!entry.reuse_source) errors.push(`module_catalog.${mid}: split_from_parent 缺 reuse_source`)
    }
  }
  if (requireArchComplete) {
    for (const [mid, rawEntry] of Object.entries(catalog)) {
      const entry = isRecord(rawEntry) ? rawEntry : {}
      const action = entry.module_action
      if (action === 'new' || action === 'evolve') {
        const qd = entry.quality_decisions
        if (!isRecord(qd) || Object.keys(qd).length === 0) {
          errors.push(`module_catalog.${mid}: ${String(action)} 模块缺 quality_decisions（new/evolve 必填，见 swe-arch 任务 7.3；canonical 样例见 rules/freeze/preview-format.md §模块质量决策初判表）`)
        } else {
          for (const dim of QD_DIMS) {
            const decision = qd[dim]
            if (!isRecord(decision) || !pyTruthy(decision.answer)) {
              errors.push(`module_catalog.${mid}: quality_decisions.${dim} 缺失或无 answer（C1~C5 必齐全，键名须为裸编号 C1~C5；样例见 rules/freeze/preview-format.md）`)
            } else if (!['是', '否'].includes(String(decision.answer).trim())) {
              errors.push(`module_catalog.${mid}: quality_decisions.${dim}.answer 非法 '${String(decision.answer)}'（须 是|否）`)
            }
          }
        }
      }
      if (action === 'new' && !String(entry.duty ?? '').trim()) {
        errors.push(`module_catalog.${mid}: new 模块缺 duty 职责描述（new 无基线兜底，catalog.duty 为唯一源）`)
      }
    }
  }
  const cmc = payload.cross_module_contract
  if (isRecord(cmc)) {
    const dscItems = Array.isArray(cmc.dsc_items) ? cmc.dsc_items : []
    for (const rawItem of dscItems) {
      const item = isRecord(rawItem) ? rawItem : {}
      const kind = item.type
      if (kind !== null && kind !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(kind))) {
        errors.push(`cross_module_contract.dsc_items[${String(item.name ?? '?')}]: type='${String(kind)}' 非法`
          + '（须 C 标识符 ^[A-Za-z_][A-Za-z0-9_]*$；中文/自然语言描述放 desc，见 rules/contract/contract-schema.md）')
      }
    }
  }
  const bizCount = new Map<string, number>()
  const ifaceCount = new Map<string, number>()
  for (const [sid, rawEntry] of Object.entries(mods)) {
    const entry = isRecord(rawEntry) ? rawEntry : {}
    const primary = entry.primary
    if (!primary || entry.skipped) continue
    const mid = String(primary)
    const match = SWR_ID_RE.exec(sid)
    const category = match ? (sid.split('-')[1] ?? null) : null
    if (category === 'IF') {
      ifaceCount.set(mid, (ifaceCount.get(mid) ?? 0) + 1)
    } else {
      bizCount.set(mid, (bizCount.get(mid) ?? 0) + 1)
    }
  }
  const noBaseline = !Object.values(catalog).some((raw) => {
    if (!isRecord(raw)) return false
    return raw.id_source === 'baseline' || raw.code_status === 'existing_mod' || raw.code_identity === 'existing_mod'
  })
  for (const [mid, rawEntry] of Object.entries(catalog)) {
    const entry = isRecord(rawEntry) ? rawEntry : {}
    const expected = autoModuleAction(entry, bizCount.get(mid) ?? 0, ifaceCount.get(mid) ?? 0, noBaseline)
    if (expected === null) {
      errors.push(`module_catalog.${mid}: 层级未知（layer=${String(entry.layer)}），`
        + '无法判定 module_action，请补全 layer 字段')
      continue
    }
    if (entry.module_action !== expected) {
      errors.push(`module_catalog.${mid}: module_action=${String(entry.module_action)} 与分层判定矩阵不符，`
        + `应为 ${expected}（layer=${String(entry.layer)}，`
        + `business=${bizCount.get(mid) ?? 0}，iface=${ifaceCount.get(mid) ?? 0}）。`
        + '可用 mapping-validate --fix 自动回填')
    }
  }
  return errors
}

/**
 * Validate the mapping and return the exit code plus violation count.
 * @param mappingPath - resolved mapping path.
 * @param requireArchComplete - whether architecture-complete checks run.
 * @returns process-style exit code and violation count (-1 when output is not parseable).
 */
function runMappingValidate(mappingPath: string, requireArchComplete: boolean): { rc: number; violations: number } {
  if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
    return { rc: 2, violations: -1 }
  }
  let payload: JsonRecord
  try {
    const raw: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
    payload = isRecord(raw) ? raw : {}
  } catch (_error) {
    return { rc: 1, violations: -1 }
  }
  const errors = mappingErrors(payload, requireArchComplete)
  return { rc: errors.length > 0 ? 1 : 0, violations: errors.length }
}

/** Whether the preview contains the quality-decisions initial table section. */
function previewHasQdTable(text: string): boolean {
  const lines = text.split(/\r\n|\n|\r/)
  for (let i = 0; i < lines.length; i += 1) {
    if (/^#+\s*模块质量决策初判表/.test(lines[i] ?? '')) {
      for (const line of lines.slice(i + 1, i + 11)) {
        if (/\|\s*-{3,}/.test(line)) return true
      }
      return false
    }
  }
  return false
}

/** Idempotently replace or append one YAML key block. */
function ensureBlock(text: string, block: string): string {
  const firstKey = (block.split(/\r\n|\n|\r/)[0] ?? '').split(':')[0] ?? ''
  const keyPattern = new RegExp(`^\\**\\s*${regexEscape(firstKey)}\\s*\\*{0,2}\\s*:`, 'm')
  if (keyPattern.test(text)) {
    const sibs = block.split(/\r\n|\n|\r/)
      .filter(line => line.includes(':'))
      .map(line => regexEscape((line.split(':')[0] ?? '').trim()))
      .join('|')
    const unit = `(?:[ \\t][^\\n]*|(?:${sibs})\\s*:[^\\n]*)\\n`
    const pattern = new RegExp(`^${regexEscape(firstKey)}\\s*:[^\\n]*\\n(?:${unit})*`, 'm')
    return text.replace(pattern, () => `${block.replace(/\s+$/, '')}\n\n`)
  }
  const sep = text.endsWith('\n') ? '' : '\n'
  return `${text}${sep}${block.replace(/\s+$/, '')}\n`
}

/** Model-facing description of the freeze stamp operation. */
export const description = 'Stamp mapping or contract freeze status plus confirmed_at into the SW-ARCH preview '
  + 'after running mapping validation and preview assertions; echoes confirmed_at.'

/** Operation parameters mirroring the original `arch_freeze_stamp.py` CLI flags. */
export const parameters = {
  preview: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-framework-preview.md.',
  },
  kind: {
    type: 'string',
    enum: ['mapping', 'contract'],
    required: true,
    description: 'Freeze kind: mapping or contract.',
  },
  at: {
    type: 'string',
    description: 'Known confirmed_at; empty uses the current local time.',
  },
  mapping: {
    type: 'string',
    description: 'Path to mod-swr-mapping.json; defaults next to the preview.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the freeze stamp.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and confirmed_at output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const previewPath = resolve(ctx.cwd, args.preview)
  if (!existsSync(previewPath) || !statSync(previewPath).isFile()) {
    return { exitCode: 2, output: `✗ preview 缺失：${args.preview}` }
  }
  const mappingDisplay = args.mapping || join(dirname(args.preview), 'mod-swr-mapping.json')
  const mappingPath = resolve(ctx.cwd, mappingDisplay)
  const refuse = (msg: string): ScriptResult => ({
    exitCode: 2,
    output: `✗ freeze refused: ${msg}`,
  })
  if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
    return refuse(`mapping not found: ${mappingDisplay}（盖章前置校验无法执行）`)
  }

  let text: string
  if (args.kind === 'mapping') {
    const { rc, violations } = runMappingValidate(mappingPath, true)
    if (rc !== 0) {
      return refuse(`require-arch-complete failed (${violations} violations) — 先修复 mapping 后再冻结`)
    }
    text = readFileSync(previewPath, 'utf8')
    if (!previewHasQdTable(text)) {
      return refuse('preview missing quality-decisions table（模块质量决策初判表章节缺失或空表）')
    }
  } else {
    const { rc, violations } = runMappingValidate(mappingPath, false)
    if (rc !== 0) {
      return refuse(`mapping-validate failed (${violations} violations) — 契约冻结前 mapping 须自洽`)
    }
    let payload: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
      payload = isRecord(parsed) ? parsed : {}
    } catch (error) {
      return refuse(`mapping JSON 解析失败: ${errorMessage(error)}`)
    }
    const cmc = payload.cross_module_contract
    if (!isRecord(cmc) || !pyTruthy(cmc.dependencies)) {
      return refuse('cross_module_contract.dependencies 缺失或为空 — 先完成任务 9 契约分析')
    }
    text = readFileSync(previewPath, 'utf8')
  }

  let confirmedAt = (args.at ?? '').trim() || nowStr()
  if (!confirmedAt) confirmedAt = nowStr()

  let block: string
  if (args.kind === 'mapping') {
    const scopeLines = MAPPING_SCOPE.map(item => `  - ${item}`).join('\n')
    block = `freeze_status: confirmed\nconfirmed_at: ${confirmedAt}\nconfirmed_scope:\n${scopeLines}\n`
  } else {
    block = `contract_freeze_status: confirmed\ncontract_confirmed_at: ${confirmedAt}\n`
  }

  writeFileSync(previewPath, ensureBlock(text, block), 'utf8')
  return { exitCode: 0, output: confirmedAt, data: { confirmed_at: confirmedAt, kind: args.kind } }
}
