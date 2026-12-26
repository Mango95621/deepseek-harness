/**
 * Index-types step: entry gate and shared-types markdown rendering from classify JSON.
 * Converted from `index-types-aggregate.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/index-types-aggregate
 */

import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** IF-MOD filename glob. */
const IF_MOD_GLOB = 'sw-if-*-if-mod-*.md'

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

/** Python-style string conversion. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (isRecord(value)) return `{${Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  return String(value)
}

/** Python-style repr for a scalar or list value. */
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
  return String(value)
}

/** Template interpolation escape: None→empty, list→comma joined, else str. */
function esc(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(item => pyStr(item)).join(', ')
  return pyStr(value)
}

/** First truthy field among keys, or the empty string. */
function pick(item: JsonRecord, ...keys: string[]): unknown {
  for (const key of keys) {
    if (item[key]) return item[key]
  }
  return ''
}

/** Substitute sequential `%s` placeholders like Python `%` formatting. */
function formatPct(template: string, values: string[]): string {
  const parts = template.split('%s')
  let out = parts[0] ?? ''
  for (let i = 0; i < values.length; i += 1) {
    out += values[i] ?? ''
    out += parts[i + 1] ?? ''
  }
  return out
}

/** Render a section table's rows filtered by origin. */
function rowsSection(
  items: unknown[],
  origin: string,
  rowTemplate: string,
  cells: (item: JsonRecord) => string[],
): string {
  const buf: string[] = []
  for (const rawItem of items) {
    const item = isRecord(rawItem) ? rawItem : {}
    if (origin && String(item.origin || '') !== origin) continue
    buf.push(formatPct(rowTemplate, cells(item)))
  }
  return buf.join('')
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Emit a payload only when `--json` is set. */
function emit(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: 0,
    output: asJson ? JSON.stringify(payload) : '',
    data: payload,
  }
}

/** Model-facing description of the index-types step. */
export const description = 'Run the index-types entry gate or render sw-shared-types.md from classify JSON '
  + 'using the shared-types template.'

/** Operation parameters mirroring the original `index-types-aggregate.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'shared-types'],
    required: true,
    description: 'Operation mode: entry or shared-types.',
  },
  ifDir: {
    type: 'string',
    required: true,
    description: 'IF-MOD/IF-INDEX directory.',
  },
  classifyJson: {
    type: 'string',
    description: 'Classify JSON path for --mode shared-types.',
  },
  template: {
    type: 'string',
    description: 'Template path for --mode shared-types.',
  },
  out: {
    type: 'string',
    description: 'Output sw-shared-types.md path for --mode shared-types.',
  },
  projectName: {
    type: 'string',
    description: 'Project name override.',
  },
  defaultDscHeader: {
    type: 'string',
    description: 'Default DSC header fallback text.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the entry gate or shared-types render.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.mode === 'shared-types') {
    if (!args.classifyJson) return { exitCode: 2, output: '[index-types] 用法错误：--mode shared-types 需要 --classify-json' }
    if (!args.template) return { exitCode: 2, output: '[index-types] 用法错误：--mode shared-types 需要 --template' }
    if (!args.out) return { exitCode: 2, output: '[index-types] 用法错误：--mode shared-types 需要 --out' }

    const classifyPath = resolve(ctx.cwd, args.classifyJson)
    const templatePath = resolve(ctx.cwd, args.template)
    if (!existsSync(classifyPath) || !statSync(classifyPath).isFile()) {
      return { exitCode: 2, output: `[index-types] FAIL:missing ${args.classifyJson.replaceAll('\\', '/')}` }
    }
    if (!existsSync(templatePath) || !statSync(templatePath).isFile()) {
      return { exitCode: 2, output: `[index-types] FAIL:missing ${args.template.replaceAll('\\', '/')}` }
    }
    let classify: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(classifyPath, 'utf8'))
      classify = isRecord(parsed) ? parsed : {}
    } catch (error) {
      return { exitCode: 1, output: errorMessage(error) }
    }
    const tpl = readFileSync(templatePath, 'utf8')
    const now = nowStr()
    const scalar: Record<string, unknown> = {
      spec_id: Object.hasOwn(classify, 'spec_id') ? classify.spec_id : '',
      project_name: args.projectName || classify.project_name || (Object.hasOwn(classify, 'spec_id') ? classify.spec_id : ''),
      author: Object.hasOwn(classify, 'author') ? classify.author : 'yxspec',
      major: Object.hasOwn(classify, 'major') ? classify.major : '1',
      minor: Object.hasOwn(classify, 'minor') ? classify.minor : '0',
      datetime: now,
      default_dsc_header: args.defaultDscHeader || '待 swe-coding-plan 编码契约定义（新增类型）',
    }
    let out = tpl
    out = out.replace('{{ project_name | default(spec_id, true) }}', esc(scalar.project_name))
    for (const [key, value] of Object.entries(scalar)) {
      out = out.replace(`{{ ${key} }}`, esc(value))
    }
    const newDefs = Array.isArray(classify.new_definitions) ? classify.new_definitions : []
    const existing = Array.isArray(classify.existing_shared_types) ? classify.existing_shared_types : []
    const gaps = Array.isArray(classify.upstream_gaps) ? classify.upstream_gaps : []
    const defaultHeader = String(scalar.default_dsc_header ?? '')
    const i1 = out.indexOf('## 1.')
    if (!out.includes('## 2.')) return { exitCode: 1, output: 'substring not found' }
    const i3 = out.indexOf('## 3.')
    if (i1 < 0 || i3 < 0) return { exitCode: 1, output: 'substring not found' }
    const tailMatch = /\n---\s*\n/.exec(out.slice(i3))
    const i3end = tailMatch ? i3 + tailMatch.index + 1 : out.length

    const sec1 = '## 1. 需新增的公共定义清单 / New Public Definitions [definition_status=new]\n\n'
      + '> 来源 classify JSON 的 `new_definitions[]`：源码 `project/source/app_src/**/*.h` 中未检索到定义的项。\n\n'
      + '### 1.1 接口签名引入的新类型 / New Types from IF Signatures\n\n'
      + '| 类型名 | 类别 | 引用模块 | 来源 API | 建议定义头文件 |\n'
      + '|--------|------|---------|---------|---------------|\n'
      + rowsSection(newDefs, 'if_signature', '| `%s` | %s | %s | %s | %s |\n', it => [
        esc(it.name ?? ''),
        esc(it.kind ?? ''),
        esc(pick(it, 'ref_modules')),
        esc(pick(it, 'derived_from')),
        esc(it.suggested_header || defaultHeader),
      ])
      + '\n### 1.2 跨模块共享数据块（DSC）/ Shared DSC Data Blocks\n\n'
      + '| DSC 数据项 | 类型 | 写方模块 | 读方模块 | 建议定义位置 | 说明 |\n'
      + '|-----------|------|---------|---------|-------------|------|\n'
      + rowsSection(newDefs, 'dsc_table', '| `%s` | %s | %s | %s | %s | %s：%s |\n', it => [
        esc(pick(it, 'type_name', 'name')),
        esc(it.kind ?? ''),
        esc(pick(it, 'publisher_modules')),
        esc(pick(it, 'subscriber_modules')),
        esc(it.suggested_header || defaultHeader),
        esc(it.name ?? ''),
        esc(it.description || ''),
      ])
      + '\n### 1.3 消息总线 payload（如上游已提供 message_bus）/ Message Bus Payloads\n\n'
      + '| payload 类型 | 消息 ID | 发布方 | 订阅方 | 建议定义位置 |\n'
      + '|-------------|---------|--------|--------|-------------|\n'
      + rowsSection(newDefs, 'message_bus_table', '| `%s` | %s | %s | %s | %s |\n', it => [
        esc(it.name ?? ''),
        esc(it.message_id || '—'),
        esc(pick(it, 'ref_modules')),
        esc(pick(it, 'ref_modules')),
        esc(it.suggested_header || defaultHeader),
      ])

    let r2 = '| 类型名 | 类别 | 定义位置 | 使用方模块 |\n|--------|------|---------|-----------|\n'
    for (const rawItem of existing) {
      const it = isRecord(rawItem) ? rawItem : {}
      r2 += formatPct('| `%s` | %s | `%s` | %s |\n', [
        esc(pick(it, 'type_name', 'name')),
        esc(it.kind ?? ''),
        esc(it.definition_at || '—'),
        esc(pick(it, 'ref_modules')),
      ])
    }
    const sec2 = '## 2. 已存在共享类型索引 / Existing Shared Type Index [definition_status=existing]\n\n'
      + '> 来源 classify JSON 的 `existing_shared_types[]`：源码已定义，仅索引不重复定义。\n\n'
      + r2
    let gapRows = ''
    for (const rawGap of gaps) {
      const gap = isRecord(rawGap) ? rawGap : {}
      gapRows += formatPct('| `%s` | %s | %s |\n', [
        esc(pick(gap, 'item', 'name') || '—'),
        esc(gap.status || '—'),
        esc(gap.reason || ''),
      ])
    }
    const sec3 = '## 3. 上游数据缺口 / Upstream Gaps\n\n'
      + '> 来源 classify JSON 的 `upstream_gaps[]`：上游 SW-ARCH 缺失的共享定义来源。\n\n'
      + '| 缺口项 | 状态 | 说明 |\n|--------|------|------|\n'
      + gapRows
    out = out.slice(0, i1) + sec1 + '\n' + sec2 + '\n' + sec3 + out.slice(i3end)

    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, out, 'utf8')
    return emit({
      ok: true,
      mode: 'shared-types',
      out: args.out,
      chars: out.length,
      new: newDefs.length,
      existing: existing.length,
      upstream_gaps: gaps.length,
    }, Boolean(args.json))
  }

  const ifDir = resolve(ctx.cwd, args.ifDir)
  const mods = existsSync(ifDir) && statSync(ifDir).isDirectory()
    ? globSync(IF_MOD_GLOB, { cwd: ifDir })
    : []
  if (mods.length === 0) {
    return {
      exitCode: 2,
      output: `[index-types] BLOCK：${args.ifDir.replaceAll('\\', '/')}/${IF_MOD_GLOB} 无任何 IF-MOD（先执行 ifmod 步）`,
    }
  }
  return emit({ ok: true, mode: 'entry', if_mod_count: mods.length }, Boolean(args.json))
}
