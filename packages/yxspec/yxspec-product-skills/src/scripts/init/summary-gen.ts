/**
 * Parse-summary generation CLI: render `parse-summary.md` from the manifest,
 * ambiguity index, and bucket plan.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/summary-gen
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  displayPosix,
  emit,
  errorMessage,
  formatSizeKb,
  isRecord,
  now,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from '../../core/yxspec-common.ts'
import { loadManifest, manifestEntries, type ManifestEntry } from './manifest-io.ts'

/** Inputs consumed by the shared summary generator. */
export interface SummaryGenRequest {
  manifest: string
  amb: string
  bucketPlan: string
  out: string
  projectName?: string | undefined
  author?: string | undefined
  firstFull?: string | undefined
  json: boolean
}

/** Variant-specific output differences. */
export interface SummaryGenVariant {
  /** Emit the audio row inside the overview kind counts. */
  includeAudioKind: boolean
}

/** Model-facing description of the parse-summary generator. */
export const description = 'Generate parse-summary.md from the raw manifest, ambiguity index, '
  + 'and bucket plan, including file mapping, bucket statistics, and next-step advice.'

/** Operation parameters mirroring the original `summary-gen.py` CLI flags. */
export const parameters = {
  manifest: {
    type: 'string',
    required: true,
    description: 'Manifest JSON path (= artifact.manifest).',
  },
  amb: {
    type: 'string',
    required: true,
    description: 'Ambiguity index JSON path (= artifact.amb_index).',
  },
  bucketPlan: {
    type: 'string',
    required: true,
    description: 'Bucket plan JSON path (= artifact.bucket_plan).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Destination parse-summary markdown path.',
  },
  projectName: {
    type: 'string',
    description: 'Project name override.',
  },
  author: {
    type: 'string',
    description: 'Summary author override.',
  },
  firstFull: {
    type: 'string',
    description: 'First full-run timestamp override.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Load `project/config/yxspec.json` from the workspace, degrading to empty. */
function loadSummaryConfig(cwd: string): JsonRecord {
  const path = resolve(cwd, 'project/config/yxspec.json')
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Unreadable or malformed configs degrade to empty.
    return {}
  }
}

/** Require a JSON object root. */
function requireRecord(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`${label} is not a JSON object`)
  return value
}

/** Require an own property on a record. */
function requireField(record: JsonRecord, key: string): unknown {
  if (!Object.hasOwn(record, key)) throw new Error(`missing field: ${key}`)
  return record[key]
}

/** Load JSON array items from an `items`-bearing file, or return empty when absent. */
function loadItemsFile(path: string, label: string): JsonRecord[] {
  if (!existsSync(path)) return []
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const root = requireRecord(parsed, label)
  const items = Object.hasOwn(root, 'items') ? root.items : []
  if (!Array.isArray(items)) throw new Error(`${label} items must be an array`)
  return items.map((item, index) => {
    if (!isRecord(item)) throw new Error(`${label} item ${index} is not an object`)
    return item
  })
}

/** Render the full summary markdown text. */
function buildSummaryLines(
  entries: readonly ManifestEntry[],
  data: JsonRecord,
  ambItems: readonly JsonRecord[],
  bucketSummary: JsonRecord,
  request: SummaryGenRequest,
  config: JsonRecord,
  variant: SummaryGenVariant,
  ts: string,
): { lines: string[]; projectName: string } {
  const mode = 'FULL'
  const rawScope = config.product_scope
  const configuredProduct = isRecord(rawScope) && pyTruthy(rawScope.product) ? pyStr(rawScope.product) : ''
  const projectName = request.projectName !== undefined && request.projectName !== ''
    ? request.projectName
    : configuredProduct !== ''
      ? configuredProduct
      : '（未指定）'
  const author = request.author !== undefined && request.author !== ''
    ? request.author
    : 'yxspec-init pipeline'

  const lines: string[] = []
  lines.push('# 解析摘要 — parse-summary')
  lines.push('')
  lines.push(`**文档编号：** parse-summary-${ts.replaceAll('-', '').replaceAll(':', '').replaceAll(' ', '-')}`)
  lines.push('**类型：** parse_summary')
  lines.push(`**日期：** ${ts}`)
  lines.push(`**项目名称：** ${projectName}`)
  lines.push(`**作者：** ${author}`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 运行模式')
  lines.push('')
  lines.push(`- **模式**：${mode}`)
  lines.push(`- **首次全量运行时间**：${request.firstFull !== undefined && request.firstFull !== '' ? request.firstFull : ts}`)
  lines.push(`- **最近一次运行时间**：${ts}`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 文件映射表')
  lines.push('')
  lines.push('> 每条记录对应一个 raw/ 输入文件及其解析状态。增量模式下用于 SHA-256 比对检测变更。')
  lines.push('')
  lines.push('| 原始文件路径 | SHA-256 | 文件类型 | 大小(KB) | 解析状态 | 解析时间 | 解析产物路径 |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const entry of entries) {
    const sizeKb = formatSizeKb(entry.size)
    const ext = entry.ext.replace(/^\.+/, '')
    let parsedRel = entry.path
    if (entry.kind === 'convert') {
      parsedRel = parsedRel.replace(/\.(xlsx|xls|docx|doc|pdf|pptx|ppt)$/i, '.md')
    }
    const status = entry.kind !== 'unknown' ? 'success' : 'skipped'
    lines.push(`| ${entry.path} | ${entry.sha256} | ${ext} | ${sizeKb} | ${status} | ${ts} | ${parsedRel} |`)
  }
  lines.push('')
  lines.push('---')
  lines.push('')

  const bsValue = (key: string): string => (Object.hasOwn(bucketSummary, key) ? pyStr(bucketSummary[key]) : '0')
  lines.push('## 桶并发统计')
  lines.push('')
  lines.push('| 指标 | 值 |')
  lines.push('|---|---|')
  lines.push(`| 总桶数 | ${bsValue('total_buckets')} |`)
  lines.push(`| native 桶 | ${bsValue('native_buckets')} |`)
  lines.push(`| convert 桶 | ${bsValue('convert_buckets')} |`)
  lines.push(`| attachment 桶 | ${bsValue('attachment_buckets')} |`)
  lines.push(`| worker 派发桶 | ${bsValue('worker_buckets')} |`)
  lines.push('')
  lines.push('---')
  lines.push('')

  const kinds = requireRecord(requireField(data, 'kinds'), 'manifest kinds')
  const kindCount = (key: string): string => pyStr(requireField(kinds, key))
  const audioCount = Object.hasOwn(kinds, 'audio') ? pyStr(kinds.audio) : '0'
  lines.push('## 统计概览')
  lines.push('')
  lines.push('| 指标 | 数量 |')
  lines.push('|---|---|')
  lines.push(`| raw/ 中扫描到的文件总数 | ${pyStr(requireField(data, 'entry_count'))} |`)
  lines.push(`| native（直接复制）| ${kindCount('native')} |`)
  lines.push(`| convert（需转换）| ${kindCount('convert')} |`)
  lines.push(`| attachment（附件）| ${kindCount('attachment')} |`)
  if (variant.includeAudioKind) lines.push(`| audio（音频资源）| ${audioCount} |`)
  lines.push(`| unknown（未识别格式）| ${kindCount('unknown')} |`)
  lines.push(`| 识别到的歧义项数量 | ${ambItems.length} |`)
  lines.push('')
  lines.push('---')
  lines.push('')

  lines.push('## 识别到的项目信息')
  lines.push('')
  lines.push(`- **项目名称**：${projectName}`)
  lines.push('- **车辆平台**：(由 sys-elicitation 阶段填充)')
  lines.push('- **ASIL 目标等级**：(待识别)')
  lines.push(`- **客户**：${pyTruthy(config.customer) ? pyStr(config.customer) : '（待确认）'}`)
  lines.push('')
  lines.push('---')
  lines.push('')

  lines.push('## 模糊/缺失项')
  lines.push('')
  if (ambItems.length === 0) {
    lines.push('_无歧义项。_')
  } else {
    for (const amb of ambItems) {
      const globalId = pyStr(requireField(amb, 'global_id'))
      const sourcePath = pyStr(requireField(amb, 'source_path'))
      const lineHint = requireField(amb, 'line_hint')
      lines.push(`### ${globalId}`)
      lines.push('')
      lines.push(`- **来源**：${sourcePath}` + (pyTruthy(lineHint) ? ` (${pyStr(lineHint)})` : ''))
      lines.push(`- **类别**：${pyStr(requireField(amb, 'category'))}`)
      lines.push(`- **描述**：${pyStr(requireField(amb, 'description'))}`)
      const impact = amb.impact
      if (pyTruthy(impact)) lines.push(`- **影响**：${pyStr(impact)}`)
      const suggestedQuestion = amb.suggested_question
      if (pyTruthy(suggestedQuestion)) lines.push(`- **建议澄清问题**：${pyStr(suggestedQuestion)}`)
      lines.push('')
    }
  }
  lines.push('---')
  lines.push('')

  lines.push('## 建议下一步')
  lines.push('')
  const nextAction = ambItems.length > 0 ? 'proceed_to_clarify' : 'proceed_to_sys_elicitation'
  lines.push(`- **推荐行动**：${nextAction}`)
  lines.push(`- **需要澄清**：${ambItems.length > 0 ? 'true' : 'false'}`)
  if (ambItems.length > 0) {
    const ambIds = ambItems
      .slice(0, 10)
      .map(item => pyStr(requireField(item, 'global_id')))
      .join(', ') + (ambItems.length > 10 ? '...' : '')
    lines.push(`- **澄清项列表**：${ambIds}`)
  }
  lines.push('')
  return { lines, projectName }
}

/**
 * Execute the parse-summary generation for the requested variant.
 * @param request - resolved summary inputs.
 * @param ctx - workspace root and cancellation.
 * @param variant - variant-specific output differences.
 * @returns exit code, JSON output, and structured payload.
 */
export function runSummaryGen(
  request: SummaryGenRequest,
  ctx: ScriptContext,
  variant: SummaryGenVariant,
): ScriptResult {
  try {
    const manifestAbs = resolve(ctx.cwd, request.manifest)
    if (!existsSync(manifestAbs)) {
      return emit({ ok: false, error: 'manifest_missing' }, request.json, 2)
    }
    const data = loadManifest(manifestAbs)
    const entries = manifestEntries(data)
    const ambItems = loadItemsFile(resolve(ctx.cwd, request.amb), 'amb index')
    const bucketPlanPath = resolve(ctx.cwd, request.bucketPlan)
    let bucketSummary: JsonRecord = {}
    if (existsSync(bucketPlanPath)) {
      const parsed: unknown = JSON.parse(readFileSync(bucketPlanPath, 'utf8'))
      const plan = requireRecord(parsed, 'bucket plan')
      const rawSummary = plan.summary
      bucketSummary = rawSummary === undefined ? {} : requireRecord(rawSummary, 'bucket plan summary')
    }
    const ts = now()
    const config = loadSummaryConfig(ctx.cwd)
    const built = buildSummaryLines(entries, data, ambItems, bucketSummary, request, config, variant, ts)
    const outAbs = resolve(ctx.cwd, request.out)
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, built.lines.join('\n'), 'utf8')
    return emit({
      ok: true,
      summary: displayPosix(request.out),
      mode: 'FULL',
      amb_count: ambItems.length,
    }, request.json)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}

/**
 * Run the parse-summary generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runSummaryGen({ ...args, json: args.json === true }, ctx, { includeAudioKind: true })
}
