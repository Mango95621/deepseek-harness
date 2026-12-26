/**
 * Generate `clarify-log.md` (the final clarification log) from `clq_index.json`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/log-gen
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { loadClqIndex } from './clq-io.ts'
import { summarizeSeverity } from './priority-rules.ts'
import {
  compareStrings,
  displayPath,
  emit,
  getFieldText,
  isRecord,
  now,
  pyCharSlice,
  pyStr,
  pyTruthy,
  resolvePath,
} from './yxspec-common.ts'

/** Model-facing description of the clarification log generator. */
export const description = 'Generate clarify-log.md from clq_index.json with session status, '
  + 'blocking summary, and per-CLQ details.'

/** Operation parameters mirroring the original `log-gen.py` CLI flags. */
export const parameters = {
  clq: {
    type: 'string',
    required: true,
    description: 'CLQ index JSON path.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'clarify-log.md output path.',
  },
  projectName: {
    type: 'string',
    description: 'Project name shown in the log.',
  },
  author: {
    type: 'string',
    description: 'Author shown in the log.',
  },
  projectConfig: {
    type: 'string',
    description: 'yxspec.json path used to read product_scope.product when projectName is absent.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const DEFAULT_PRODUCT_CONFIG = 'project/config/yxspec.json'

/** Load the project name from a yxspec config file. */
function loadProjectName(configPath: string, cwd: string): string {
  const display = displayPath(configPath)
  const abs = resolvePath(cwd, display)
  if (!existsSync(abs)) return '（未指定）'
  try {
    const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'))
    if (!isRecord(parsed)) return '（未指定）'
    const scope = parsed['product_scope']
    if (isRecord(scope) && pyTruthy(scope['product'])) return pyStr(scope['product'])
    return '（未指定）'
  } catch (_error) {
    // Unreadable or malformed config falls back to the unspecified marker.
    return '（未指定）'
  }
}

/**
 * Generate the clarification log Markdown and summary payload.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  const displayClq = displayPath(args.clq)
  const clqAbs = resolvePath(ctx.cwd, args.clq)
  if (!existsSync(clqAbs)) {
    return emit({ ok: false, error: `clq_index_missing: ${displayClq}` }, jsonOut, 2)
  }
  const items = loadClqIndex(clqAbs)
  if (items.length === 0) {
    return emit({ ok: false, error: 'clq_index_empty' }, jsonOut, 3)
  }
  const summary = summarizeSeverity(items)
  const answered = items.filter(item => item['status'] === 'answered')
  const defaultAccepted = items.filter(
    item => item['status'] === 'answered' && item['answer_confidence'] === 'default_accepted',
  )
  const explicitAnswered = items.filter(
    item => item['status'] === 'answered' && item['answer_confidence'] !== 'default_accepted',
  )
  const deferred = items.filter(item => item['status'] === 'deferred')
  const skipped = items.filter(item => item['status'] === 'skipped')
  const openBlocking = items.filter(
    item => item['severity'] === 'blocking' && item['status'] === 'open',
  )
  const timestamp = now()

  const configArg = args.projectConfig && args.projectConfig.length > 0
    ? args.projectConfig
    : DEFAULT_PRODUCT_CONFIG
  const projectName = args.projectName && args.projectName.length > 0
    ? args.projectName
    : loadProjectName(configArg, ctx.cwd)
  const author = args.author && args.author.length > 0 ? args.author : 'yxspec-clarify pipeline'
  const canAdvance = openBlocking.length === 0

  const lines: string[] = []
  lines.push('# 澄清日志 — clarify-log')
  lines.push('')
  lines.push('**类型：** clarify_log')
  lines.push(`**日期：** ${timestamp}`)
  lines.push(`**项目名称：** ${projectName}`)
  lines.push(`**作者：** ${author}`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 会话状态')
  lines.push('')
  lines.push('| 指标 | 值 |')
  lines.push('|---|---|')
  lines.push(`| 总 CLQ 数 | ${items.length} |`)
  lines.push(`| 显式回答 | ${explicitAnswered.length} |`)
  lines.push(`| 接受默认推荐 | ${defaultAccepted.length} |`)
  lines.push(`| 已跳过（skip） | ${skipped.length} |`)
  lines.push(`| 已推迟（deferred） | ${deferred.length} |`)
  lines.push(`| 仍未处理（open） | ${items.length - answered.length - deferred.length - skipped.length} |`)
  lines.push(`| blocking 未处理 | ${openBlocking.length} |`)
  lines.push(`| 可继续推进 | ${canAdvance ? 'true' : 'false（建议补答 blocking 项）'} |`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 阻塞项汇总')
  lines.push('')
  lines.push(`- **blocking 总数**：${summary.blocking}`)
  lines.push(`- **blocking 已处理**：${summary.blocking - openBlocking.length}`)
  lines.push(`- **blocking 未处理**：${openBlocking.length}`)
  if (openBlocking.length > 0) {
    lines.push('- **未处理 ID 列表**（前 50 条）：')
    for (const item of openBlocking.slice(0, 50)) {
      const question = pyCharSlice(getFieldText(item, 'suggested_question'), 80)
      lines.push(`  - ${getFieldText(item, 'clq_id')} (${getFieldText(item, 'bucket_id')}) ${question}`)
    }
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 澄清问题明细（按 CLQ-ID 升序）')
  lines.push('')
  const sortedItems = [...items].sort((left, right) =>
    compareStrings(getFieldText(left, 'clq_id'), getFieldText(right, 'clq_id')))
  for (const item of sortedItems) {
    lines.push(`### ${getFieldText(item, 'clq_id')}`)
    lines.push('')
    lines.push(`- **优先级**：${getFieldText(item, 'severity')}`)
    lines.push(`- **类别**：${getFieldText(item, 'clq_category')}`)
    lines.push(`- **问题描述**：${getFieldText(item, 'description')}`)
    lines.push(`- **问题背景**：追溯 ${getFieldText(item, 'derived_from')} / ${getFieldText(item, 'local_id')}`)
    lines.push(`- **来源文件**：${getFieldText(item, 'source_path')}`)
    lines.push(`- **来源位置**：${getFieldText(item, 'line_hint')}`)
    lines.push(`- **提问对象**：${getFieldText(item, 'audience')}`)
    lines.push(`- **状态**：${getFieldText(item, 'status')}`)
    const question = pyTruthy(item['suggested_question'])
      ? pyStr(item['suggested_question'])
      : '(待补)'
    lines.push(`- **问题**：${question}`)
    if (pyTruthy(item['default'])) {
      lines.push(`- **默认推荐**：${getFieldText(item, 'default')}`)
    }
    if (item['status'] === 'answered') {
      lines.push(`- **回答内容**：${getFieldText(item, 'answer')}`)
      lines.push(`- **回答日期**：${getFieldText(item, 'answered_at')}`)
      lines.push(`- **回答人**：${getFieldText(item, 'answered_by')}`)
      const confidence = pyTruthy(item['answer_confidence'])
        ? pyStr(item['answer_confidence'])
        : '-'
      lines.push(`- **答案置信度**：${confidence}`)
    }
    if (pyTruthy(item['impact'])) {
      lines.push(`- **影响描述**：${getFieldText(item, 'impact')}`)
    }
    lines.push('')
  }

  const displayOut = displayPath(args.out)
  const outAbs = resolvePath(ctx.cwd, args.out)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, lines.join('\n'), 'utf8')
  return emit({
    ok: true,
    clarify_log: displayOut,
    summary: {
      total: items.length,
      explicit_answered: explicitAnswered.length,
      default_accepted: defaultAccepted.length,
      skipped: skipped.length,
      deferred: deferred.length,
      remaining_blocking_open: openBlocking.length,
      can_advance: canAdvance,
    },
  }, jsonOut)
}
