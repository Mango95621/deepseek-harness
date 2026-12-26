/**
 * Export answered CLQs to `answered-decisions.md`, the downstream single source of truth.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/export-decisions
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { loadClqIndex } from './clq-io.ts'
import type { ClqItem } from './clq-io.ts'
import {
  compareStrings,
  displayPath,
  emit,
  getFieldText,
  pyStr,
  pyTruthy,
  resolvePath,
} from './yxspec-common.ts'

/** Model-facing description of the decisions export. */
export const description = 'Export answered CLQs as answered-decisions.md, grouped by blocking '
  + 'and source document.'

/** Operation parameters mirroring the original `export-decisions.py` CLI flags. */
export const parameters = {
  clq: {
    type: 'string',
    required: true,
    description: 'CLQ index JSON path.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'answered-decisions.md output path.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Render one answered CLQ item as a Markdown list block. */
function renderItem(item: ClqItem): string {
  const rawAnswer = item['answer']
  const answerText = pyTruthy(rawAnswer) ? pyStr(rawAnswer) : ''
  const answerLines = answerText.trim().split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.trim() !== '')
  let ansBlock = answerLines[0] ?? '(无答案文本)'
  if (answerLines.length === 0) ansBlock = '(无答案文本)'
  for (const continuation of answerLines.slice(1)) ansBlock += `\n    ${continuation}`
  const lineHint = pyTruthy(item['line_hint']) ? pyStr(item['line_hint']) : '—'
  return [
    `- **[${getFieldText(item, 'clq_id')} | ${getFieldText(item, 'derived_from')}]** `
      + `\`${getFieldText(item, 'severity')}\` · ${getFieldText(item, 'category')} · 位置: ${lineHint}`,
    `  - 歧义: ${getFieldText(item, 'description')}`,
    `  - 决策: ${ansBlock}`,
    `  - 回答: ${getFieldText(item, 'answered_by')} @ ${getFieldText(item, 'answered_at')} `
      + `(confidence=${getFieldText(item, 'answer_confidence')})`,
  ].join('\n')
}

/**
 * Export answered CLQ decisions to a Markdown file.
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
  const answered = items.filter(item => item['status'] === 'answered')
  const blocking = answered.filter(item => item['severity'] === 'blocking')
  const others = answered.filter(item => item['severity'] !== 'blocking')

  const outLines = [
    '# 澄清决策（answered-decisions）',
    '',
    `> 由 yxspec-clarify 命令 clq-export 步自动生成。共 ${answered.length} 条已澄清决策`
      + `（blocking ${blocking.length} / 其它 ${others.length}）。`,
    '> **下游消费规则**：本文件为澄清答案的单一事实源，优先级高于原始文档。'
      + 'PRD/SYS-REQ/SW-SRS 生成时，凡与本文件决策冲突的原始描述，以本文件为准并标注 `[CLQ-xxxx]`。',
    '',
    '---',
    '',
  ]

  if (blocking.length > 0) {
    outLines.push('## 一、硬决策（blocking，必须遵循）', '')
    for (const item of blocking) {
      outLines.push(renderItem(item))
      outLines.push('')
    }
    outLines.push('---', '')
  }

  const byFile = new Map<string, ClqItem[]>()
  for (const item of others) {
    const key = item['source_path'] === undefined ? '(未知来源)' : pyStr(item['source_path'])
    const group = byFile.get(key)
    if (group === undefined) byFile.set(key, [item])
    else group.push(item)
  }
  outLines.push('## 二、按来源文档归组', '')
  for (const relPath of [...byFile.keys()].sort(compareStrings)) {
    outLines.push(`### \`${relPath}\``, '')
    for (const item of byFile.get(relPath) ?? []) {
      outLines.push(renderItem(item))
      outLines.push('')
    }
  }

  const displayOut = displayPath(args.out)
  const outAbs = resolvePath(ctx.cwd, args.out)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, outLines.join('\n'), 'utf8')
  return emit({
    ok: true,
    out: displayOut,
    answered_count: answered.length,
    blocking_count: blocking.length,
  }, jsonOut)
}
