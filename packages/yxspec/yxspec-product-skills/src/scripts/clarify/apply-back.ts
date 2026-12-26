/**
 * Apply answered CLQs back to parsed Markdown copies by replacing AMB lines with CLARIFIED entries.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/apply-back
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { loadClqIndex } from './clq-io.ts'
import type { ClqItem } from './clq-io.ts'
import {
  compareStrings,
  displayJoin,
  displayPath,
  emit,
  escapeRegExp,
  getFieldText,
  isDir,
  pathSuffix,
  pyStr,
  pyTruthy,
  resolvePath,
  withSuffix,
} from './yxspec-common.ts'

/** Model-facing description of the apply-back operation. */
export const description = 'Apply answered CLQs back to parsed Markdown copies by replacing '
  + 'AMB lines with CLARIFIED entries.'

/** Operation parameters mirroring the original `apply-back.py` CLI flags. */
export const parameters = {
  clq: {
    type: 'string',
    required: true,
    description: 'CLQ index JSON path.',
  },
  parsed: {
    type: 'string',
    required: true,
    description: 'Parsed Markdown root directory.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Group answered CLQ items by source path, preserving first-seen order. */
function groupAnswered(items: readonly ClqItem[]): Map<string, ClqItem[]> {
  const grouped = new Map<string, ClqItem[]>()
  for (const item of items) {
    if (item['status'] !== 'answered') continue
    const key = pyStr(item['source_path'] ?? '')
    const group = grouped.get(key)
    if (group === undefined) grouped.set(key, [item])
    else group.push(item)
  }
  return grouped
}

/** Build the replacement block for one answered CLQ item. */
function replacementFor(item: ClqItem): string {
  const ambId = getFieldText(item, 'derived_from')
  const rawAnswer = item['answer']
  const answerText = pyTruthy(rawAnswer) ? pyStr(rawAnswer) : ''
  const answerLines = answerText.trim().split('\n').map(line => line.trimEnd())
  while (answerLines.length > 0 && (answerLines.at(-1) ?? '').trim() === '') answerLines.pop()
  const first = answerLines[0] ?? ''
  const meta = `  (severity=${getFieldText(item, 'severity')}, `
    + `by=${getFieldText(item, 'answered_by')}, at=${getFieldText(item, 'answered_at')})`
  let replacement = `- [CLARIFIED: ${getFieldText(item, 'clq_id')} | ${ambId}] ${first}${meta}`
  for (const continuation of answerLines.slice(1)) {
    replacement += continuation.trim() ? `\n  ${continuation}` : '\n'
  }
  return replacement
}

/**
 * Apply answered CLQ decisions to parsed Markdown files.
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
  const displayParsed = displayPath(args.parsed)
  const parsedAbs = resolvePath(ctx.cwd, args.parsed)
  if (!isDir(parsedAbs)) {
    return emit({ ok: false, error: `parsed_root_not_found: ${displayParsed}` }, jsonOut, 2)
  }

  const answered = items.filter(item => item['status'] === 'answered')
  const byFile = groupAnswered(answered)
  const touched: Array<Record<string, unknown>> = []
  const skipped: Array<Record<string, unknown>> = []

  for (const relPath of [...byFile.keys()].sort(compareStrings)) {
    const clqs = byFile.get(relPath) ?? []
    let targetAbs = join(parsedAbs, relPath)
    let displayTarget = displayJoin(displayParsed, relPath)
    if (!existsSync(targetAbs)) {
      const candidateAbs = withSuffix(targetAbs, '.md')
      if (existsSync(candidateAbs)) {
        targetAbs = candidateAbs
        displayTarget = withSuffix(displayTarget, '.md')
      } else {
        skipped.push({ path: relPath, reason: 'parsed_missing' })
        continue
      }
    }
    if (pathSuffix(targetAbs).toLowerCase() !== '.md') {
      skipped.push({ path: relPath, reason: 'not_md' })
      continue
    }
    const text = readFileSync(targetAbs, 'utf8')
    let updated = text
    for (const item of clqs) {
      const ambId = getFieldText(item, 'derived_from')
      const pattern = new RegExp(
        '^-\\s*' + escapeRegExp(ambId) + '\\s*\\[[^\\]]*\\][^\\n]*',
        'gm',
      )
      const replacement = replacementFor(item)
      updated = updated.replace(pattern, () => replacement)
    }
    if (updated !== text) {
      writeFileSync(targetAbs, updated, 'utf8')
      touched.push({ path: displayTarget, clq_count: clqs.length })
    } else {
      skipped.push({ path: relPath, reason: 'no_match' })
    }
  }

  return emit({
    ok: true,
    files_touched: touched.length,
    files_skipped: skipped.length,
    touched: touched.slice(0, 10),
    skipped: skipped.slice(0, 5),
  }, jsonOut)
}
