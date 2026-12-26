/**
 * Per-bucket worker brief generation: render a bucket brief template with
 * product scope, exclusion rules, cross-bucket reference summaries, and the
 * file table, then write it to disk.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/dispatch-sliding-window
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  displayJoin,
  displayPosix,
  emit,
  errorMessage,
  formatSizeKb,
  isRecord,
  now,
  pyRstrip,
  pyStr,
  pyTruthy,
  readYamlRecord,
  type JsonRecord,
} from '../../core/yxspec-common.ts'
import {
  loadKnowledgeIndex,
  summarizeDoc,
  type KnowledgeIndex,
} from './xref-scan.ts'

/** Default parsed document root relative to the workspace. */
export const DEFAULT_PARSED = 'project/inputs/parsed'
/** Default bucket plan path relative to the workspace. */
export const DEFAULT_BUCKET_PLAN = 'project/inputs/bucket_plan.json'
/** Default project config path relative to the workspace. */
export const DEFAULT_CONFIG = 'project/config/yxspec.json'
/** Default project config directory relative to the workspace. */
export const DEFAULT_CONFIG_DIR = 'project/config'

/** Model-facing description of the per-bucket brief generator. */
export const description = 'Generate a per-bucket worker brief markdown file from the bucket '
  + 'plan with product scope, exclusion rules, cross-bucket reference summaries, and file mapping.'

/** Operation parameters mirroring the original `dispatch-sliding-window.py` CLI flags. */
export const parameters = {
  bucketId: {
    type: 'string',
    required: true,
    description: 'Bucket id to render (for example INIT-W01).',
  },
  out: {
    type: 'string',
    description: 'Brief output path (default brief-<id>.md; worker JSON is placed alongside it).',
  },
  briefTpl: {
    type: 'string',
    description: 'Optional worker brief template path.',
  },
  exclusions: {
    type: 'string',
    description: 'Optional ambiguity-exclusions.yaml framework default path.',
  },
  bucketPlan: {
    type: 'string',
    description: 'Bucket plan JSON path (default project/inputs/bucket_plan.json).',
  },
  config: {
    type: 'string',
    description: 'Project config JSON path (default project/config/yxspec.json).',
  },
  configDir: {
    type: 'string',
    description: 'Project config directory (default project/config).',
  },
  parsed: {
    type: 'string',
    description: 'Parsed document root (default project/inputs/parsed).',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** List values the way Python iterates a container. */
function iterableValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return Array.from(value)
  if (isRecord(value)) return Object.keys(value)
  return []
}

/** Load the project config JSON, degrading to an empty record when absent or malformed. */
function loadProjectConfig(configPath: string | undefined, cwd: string): JsonRecord {
  const pathArg = configPath !== undefined && configPath.length > 0 ? configPath : DEFAULT_CONFIG
  const path = resolve(cwd, pathArg)
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Unreadable or malformed configs degrade to empty.
    return {}
  }
}

/** Render the product-scope section, returning an empty string when absent. */
function renderProductScope(config: JsonRecord): string {
  const rawScope = config.product_scope
  const scope = pyTruthy(rawScope) ? rawScope : {}
  if (!pyTruthy(scope) || !isRecord(scope)) return ''
  const lines: string[] = ['## 产品责任范围（识别边界）', '']
  if (pyTruthy(scope.product)) {
    lines.push(`**产品定位**：${pyStr(scope.product)}`)
    lines.push('')
  }
  if (pyTruthy(scope.in_scope)) {
    lines.push('**本产品负责（in_scope）**——仅在此范围内的模糊/矛盾/缺失才属需求歧义：')
    for (const item of iterableValues(scope.in_scope)) lines.push(`- ${pyStr(item)}`)
    lines.push('')
  }
  if (pyTruthy(scope.out_of_scope)) {
    lines.push('**职责范围外（out_of_scope）**——即便 TBD/缺失也**禁止上报**为歧义：')
    for (const item of iterableValues(scope.out_of_scope)) lines.push(`- ${pyStr(item)}`)
    lines.push('')
  }
  const defaultNote = 'out_of_scope 列举项即便 TBD/缺失，也不属于本产品需求歧义，禁止上报。'
  const note = Object.hasOwn(scope, 'note') ? pyStr(scope.note) : defaultNote
  lines.push(`> **范围外不报**：${note}`)
  return lines.join('\n')
}

/** Render exclusion rules from project override and framework defaults. */
function renderExclusionRules(
  configDir: string | undefined,
  frameworkPath: string | undefined,
  cwd: string,
): string {
  let frameworkRules: unknown[] = []
  if (frameworkPath !== undefined && frameworkPath.length > 0) {
    const frameworkFile = resolve(cwd, frameworkPath)
    if (existsSync(frameworkFile)) {
      const data = readYamlRecord(frameworkFile)
      const rules = data?.rules
      if (Array.isArray(rules)) frameworkRules = rules
    }
  }
  let rules: unknown[] | null = null
  if (configDir !== undefined && configDir.length > 0) {
    const projectFile = resolve(cwd, configDir, 'ambiguity-exclusions.yaml')
    if (existsSync(projectFile)) {
      const data = readYamlRecord(projectFile)
      if (data !== null) {
        const projectRules = data.rules
        if (Array.isArray(projectRules)) rules = projectRules
      }
    }
  }
  const activeRules = rules ?? frameworkRules
  if (activeRules.length === 0) return ''
  const lines: string[] = ['## 不视为歧义的类别（排除清单）', '']
  for (const rule of activeRules) {
    if (!isRecord(rule)) throw new Error('exclusion rule must be a mapping')
    const description = Object.hasOwn(rule, 'description') ? rule.description : ''
    const category = Object.hasOwn(rule, 'category')
      ? rule.category
      : Object.hasOwn(rule, 'id')
        ? rule.id
        : ''
    lines.push(`- **${pyStr(category)}**：${pyStr(description)}`)
  }
  return lines.join('\n')
}

/** Render summaries for documents referenced across bucket boundaries. */
function renderXrefContext(
  target: JsonRecord,
  parsedRoot: string,
  knowledge: KnowledgeIndex,
  cwd: string,
): string {
  const rawRefs = target.cross_bucket_refs
  const xrefs = Array.isArray(rawRefs) ? rawRefs : []
  if (xrefs.length === 0) return ''
  const lines: string[] = [
    '## 桶外被引用文档摘要',
    '',
    '> 本桶文档引用了以下**桶外**文档。判定"引用了不存在的章节/定义不全"类歧义前，'
      + '**必须先核对这里的摘要**；摘要已能说明被引用内容的，不得上报。',
    '',
  ]
  const seen = new Set<string>()
  for (const ref of xrefs) {
    if (!isRecord(ref)) throw new Error('cross-bucket reference must be an object')
    const toRaw = Object.hasOwn(ref, 'to') ? ref.to : ''
    const to = pyTruthy(toRaw) ? pyStr(toRaw) : ''
    if (to.length === 0 || seen.has(to)) continue
    seen.add(to)
    const summary = summarizeDoc(parsedRoot, to, knowledge, 8, cwd)
    const hintRaw = Object.hasOwn(ref, 'hint') ? ref.hint : ''
    const hint = pyTruthy(hintRaw) ? pyStr(hintRaw) : ''
    lines.push(`### 被引用：\`${to}\`` + (hint.length > 0 ? `（引用线索：${hint}）` : ''))
    lines.push('')
    lines.push(summary.length > 0 ? summary : '_（无可提取摘要）_')
    lines.push('')
  }
  return pyRstrip(lines.join('\n'))
}

/** Fallback brief template used when no custom template file is supplied. */
function fallbackBriefTemplate(): string {
  return '# Bucket Brief — {bucket_id}\n\n'
    + '- 类型：{kind}\n- 分区：{partition}\n- 文件数：{file_count}\n- 体量：{total_kb} KB\n\n'
    + '{product_scope}\n\n{exclusions}\n\n{xref_context}\n\n'
    + '## 文件清单\n\n| 源文件（相对 raw/） | 副本（相对项目根） |\n|---|---|\n{file_table}\n\n'
    + '## 输出\n\n请将识别到的歧义项以 JSON 形式写入 `{output_json}`。\n'
}

/** Format a brief template with named Python-style placeholders. */
function formatBriefTemplate(template: string, values: Record<string, string>): string {
  let out = ''
  for (let index = 0; index < template.length; index += 1) {
    const char = template[index] ?? ''
    if (char === '{') {
      if (template[index + 1] === '{') {
        out += '{'
        index += 1
        continue
      }
      const close = template.indexOf('}', index + 1)
      if (close === -1) throw new Error('invalid brief template: unmatched {')
      const field = template.slice(index + 1, close)
      const name = (field.split('!')[0] ?? '').split(':')[0]?.trim() ?? ''
      if (!Object.hasOwn(values, name)) throw new Error(`brief template missing placeholder: ${field}`)
      out += values[name] ?? ''
      index = close
    } else if (char === '}') {
      if (template[index + 1] === '}') {
        out += '}'
        index += 1
        continue
      }
      throw new Error('invalid brief template: unmatched }')
    } else {
      out += char
    }
  }
  return out
}

/**
 * Run the per-bucket worker brief generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const bucketPlanArg = args.bucketPlan !== undefined ? args.bucketPlan : DEFAULT_BUCKET_PLAN
    const bucketPlanAbs = resolve(ctx.cwd, bucketPlanArg)
    if (!existsSync(bucketPlanAbs)) {
      return emit({ ok: false, error: 'bucket_plan_missing' }, args.json === true, 2)
    }
    const planRaw: unknown = JSON.parse(readFileSync(bucketPlanAbs, 'utf8'))
    if (!isRecord(planRaw)) throw new Error('bucket plan root is not a JSON object')
    const rawBuckets = planRaw.buckets
    if (!Array.isArray(rawBuckets)) throw new Error('bucket plan buckets must be an array')
    let target: JsonRecord | undefined
    for (const bucket of rawBuckets) {
      if (!isRecord(bucket)) continue
      if (bucket.bucket_id === args.bucketId) {
        target = bucket
        break
      }
    }
    if (target === undefined) {
      return emit({ ok: false, error: `bucket_not_found: ${args.bucketId}` }, args.json === true, 2)
    }

    const tplPath = args.briefTpl !== undefined && args.briefTpl.length > 0
      ? resolve(ctx.cwd, args.briefTpl)
      : null
    const template = tplPath !== null && existsSync(tplPath)
      ? readFileSync(tplPath, 'utf8')
      : fallbackBriefTemplate()

    const bucketKind = target.kind
    if (typeof bucketKind !== 'string') throw new Error('bucket kind must be a string')
    const partition = target.partition
    if (typeof partition !== 'string') throw new Error('bucket partition must be a string')
    const rawFiles = target.files
    if (!Array.isArray(rawFiles)) throw new Error('bucket files must be an array')
    const files: string[] = rawFiles.map((item, index) => {
      if (typeof item !== 'string') throw new Error(`bucket file ${index} must be a string`)
      return item
    })
    const rawTotalSize = target.total_size
    if (typeof rawTotalSize !== 'number') throw new Error('bucket total_size must be a number')
    const bucketId = typeof target.bucket_id === 'string' ? target.bucket_id : args.bucketId

    const fileTableRows: string[] = []
    for (const rel of files) {
      const parsedRel = bucketKind === 'convert'
        ? rel.replace(/\.(xlsx|xls|docx|doc|pdf|pptx|ppt)$/i, '.md')
        : rel
      fileTableRows.push(`| \`${rel}\` | \`project/inputs/parsed/${parsedRel}\` |`)
    }

    const config = loadProjectConfig(args.config, ctx.cwd)
    const productScope = renderProductScope(config)
    const configDir = args.configDir !== undefined ? args.configDir : DEFAULT_CONFIG_DIR
    const exclusions = renderExclusionRules(configDir, args.exclusions, ctx.cwd)
    const knowledge = loadKnowledgeIndex(ctx.cwd)
    const parsedArg = args.parsed !== undefined ? args.parsed : DEFAULT_PARSED
    const parsedDisplay = displayPosix(parsedArg)
    const xrefContext = renderXrefContext(target, parsedDisplay, knowledge, ctx.cwd)

    const bucketIdLower = bucketId.toLowerCase()
    const outArg = args.out !== undefined && args.out.length > 0
      ? args.out
      : `brief-${bucketIdLower}.md`
    const outAbs = resolve(ctx.cwd, outArg)
    const outDisplay = displayPosix(outArg)
    const ambFilename = `bucket_ambiguity_${bucketIdLower}.json`
    const ambDisplay = displayJoin(posix.dirname(outDisplay), ambFilename)

    const content = formatBriefTemplate(template, {
      bucket_id: bucketId,
      kind: bucketKind,
      partition,
      file_count: String(files.length),
      total_kb: formatSizeKb(rawTotalSize),
      file_table: fileTableRows.join('\n'),
      output_json: ambDisplay,
      generated_at: now(),
      product_scope: productScope,
      exclusions,
      xref_context: xrefContext,
    })
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, content, 'utf8')
    const crossBucketRefs = Array.isArray(target.cross_bucket_refs) ? target.cross_bucket_refs.length : 0
    return emit({
      ok: true,
      brief: outDisplay,
      bucket_id: bucketId,
      file_count: files.length,
      has_product_scope: productScope.length > 0,
      cross_bucket_refs: crossBucketRefs,
    }, args.json === true)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
