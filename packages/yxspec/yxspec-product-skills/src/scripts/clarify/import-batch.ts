/**
 * Parse filled batch answer templates, update `clq_index.json`, and refresh `clq-index.md`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/import-batch
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { groupByBucket, loadClqIndex, saveClqIndex } from './clq-io.ts'
import type { ClqItem } from './clq-io.ts'
import { findAnswerLine, renderIndex, stripPlaceholder } from './clq-render.ts'
import { summarizeSeverity } from './priority-rules.ts'
import { loadClarifyTemplate } from './templates.ts'
import {
  compareStrings,
  displayJoin,
  displayPath,
  emit,
  isDir,
  now,
  pyStr,
  pyTruthy,
  resolvePath,
} from './yxspec-common.ts'

/** Model-facing description of batch answer import. */
export const description = 'Import filled CLQ batch templates back into clq_index.json and '
  + 'refresh clq-index.md, stopping when no answers were filled.'

/** Operation parameters mirroring the original `import-batch.py` CLI flags. */
export const parameters = {
  clq: {
    type: 'string',
    required: true,
    description: 'CLQ index JSON path.',
  },
  batchDir: {
    type: 'string',
    required: true,
    description: 'Directory containing clq-batch-*.md templates.',
  },
  indexOut: {
    type: 'string',
    required: true,
    description: 'Global clq-index.md output path.',
  },
  answeredBy: {
    type: 'string',
    description: 'Name recorded as answered_by for imported answers.',
  },
  injectRun: {
    type: 'string',
    description: 'Stepper path written into the index recovery instructions.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const INJECT_PLACEHOLDER = '（由渲染层注入步进器路径）'
const CONFIDENCE_LINE_RE = /(?:^|\n)[ \t]*-[ \t]*\*\*confidence\*\*[ \t]*:[ \t]*([^\n]*)/

/** One parsed answer tuple from a batch template. */
interface ParsedAnswer {
  clqId: string
  answer: string
  confidence: string
}

/** Whether text starts with any of the given prefixes. */
function startsWithAny(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => text.startsWith(prefix))
}

/** Parse `(clq_id, answer, confidence)` tuples from one batch template. */
function parseBatchAnswers(text: string): ParsedAnswer[] {
  const blockRe = /##\s+(CLQ-\d+)[^\n]*\n([\s\S]*?)(?=\n##\s+CLQ-|(?![\s\S]))/g
  const parsed: ParsedAnswer[] = []
  let block: RegExpExecArray | null
  while ((block = blockRe.exec(text)) !== null) {
    const clqId = block[1] ?? ''
    const body = block[2] ?? ''
    const answerLine = findAnswerLine(body)
    const confidenceRaw = CONFIDENCE_LINE_RE.exec(body)
    let confidence = confidenceRaw === null ? '' : (confidenceRaw[1] ?? '').trim()
    if (
      !confidence
      || /^-{3,}$/.test(confidence)
      || startsWithAny(confidence, ['#', '>', '|', '`'])
    ) {
      confidence = ''
    }
    let answer = stripPlaceholder(answerLine === null ? '' : answerLine.trim())
    if (/^-{3,}$/.test(answer) || startsWithAny(answer, ['#', '>', '|', '`'])) {
      answer = ''
    }
    parsed.push({ clqId, answer, confidence })
  }
  return parsed
}

/** Whether a file name matches `clq-batch-*.md`, honoring Windows case-insensitivity. */
function matchesBatchName(name: string): boolean {
  const compared = process.platform === 'win32' ? name.toLowerCase() : name
  return compared.startsWith('clq-batch-') && compared.endsWith('.md')
    && compared.length >= 'clq-batch-'.length + '.md'.length
}

/**
 * Import filled answers from batch templates into the CLQ index.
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
  const indexById = new Map<string, ClqItem>()
  for (const item of items) {
    indexById.set(pyStr(item['clq_id'] ?? ''), item)
  }

  const displayBatchDir = displayPath(args.batchDir)
  const batchDirAbs = resolvePath(ctx.cwd, args.batchDir)
  const seen = new Map<string, { display: string; abs: string }>()
  if (isDir(batchDirAbs)) {
    for (const name of readdirSync(batchDirAbs)) {
      if (!matchesBatchName(name)) continue
      const display = displayJoin(displayBatchDir, name)
      seen.set(display.toLowerCase(), { display, abs: join(batchDirAbs, name) })
    }
  }
  const batchFiles = [...seen.values()].sort((left, right) =>
    compareStrings(left.display, right.display))
  if (batchFiles.length === 0) {
    return emit({
      ok: false,
      error: 'batch_dir_empty',
      batch_dir: displayBatchDir,
    }, jsonOut, 3)
  }

  let defaultAccepted = 0
  let explicit = 0
  let skippedCount = 0
  let deferredCount = 0
  const errors: Array<Record<string, unknown>> = []
  const answeredBy = args.answeredBy && args.answeredBy.length > 0 ? args.answeredBy : 'unknown'

  for (const file of batchFiles) {
    const text = readFileSync(file.abs, 'utf8')
    for (const parsed of parseBatchAnswers(text)) {
      const item = indexById.get(parsed.clqId)
      if (item === undefined) {
        errors.push({ file: file.display, clq_id: parsed.clqId, reason: 'clq_not_in_index' })
        continue
      }
      const ansClean = parsed.answer.trim()
      const low = ansClean.toLowerCase()
      const defaultVal = Object.hasOwn(item, 'default') ? item['default'] : ''

      if (low === 'skip') {
        item['status'] = 'skipped'
        item['answer'] = ''
        item['answer_confidence'] = 'skip'
        skippedCount += 1
      } else if (low === 'deferred') {
        item['status'] = 'deferred'
        item['answer'] = ''
        deferredCount += 1
      } else if (ansClean === '') {
        if (pyTruthy(defaultVal)) {
          item['status'] = 'answered'
          item['answer'] = defaultVal
          item['answer_confidence'] = 'default_accepted'
          item['answered_at'] = now()
          item['answered_by'] = answeredBy
          defaultAccepted += 1
        }
      } else {
        item['status'] = 'answered'
        item['answer'] = ansClean
        item['answer_confidence'] = (parsed.confidence || '').trim() || 'medium'
        item['answered_at'] = now()
        item['answered_by'] = answeredBy
        explicit += 1
      }
    }
  }

  if (explicit + skippedCount + deferredCount === 0) {
    return emit({
      ok: false,
      stop: 'batches_no_answers',
      batch_files: batchFiles.length,
      default_pending: defaultAccepted,
      hint: '答题模板未填写：向用户复述分发物路径与 blocking 分布，等填写后 --goto clq-import 重入',
    }, jsonOut, 3)
  }

  saveClqIndex(items, clqAbs)
  const summary = summarizeSeverity(items)
  const byBucket = groupByBucket(items)
  const indexTemplate = loadClarifyTemplate(ctx.cwd, 'clq-index.md.tpl')
  const indexContent = renderIndex(
    indexTemplate,
    items,
    summary,
    byBucket,
    batchFiles.map(file => file.display),
    args.injectRun || INJECT_PLACEHOLDER,
  )
  const displayIndexOut = displayPath(args.indexOut)
  const indexAbs = resolvePath(ctx.cwd, args.indexOut)
  mkdirSync(dirname(indexAbs), { recursive: true })
  writeFileSync(indexAbs, indexContent, 'utf8')

  const remainingBlocking = items.filter(
    item => item['severity'] === 'blocking' && item['status'] === 'open',
  )
  return emit({
    ok: true,
    explicit_count: explicit,
    default_accepted_count: defaultAccepted,
    skipped_count: skippedCount,
    deferred_count: deferredCount,
    remaining_blocking_open: remainingBlocking.length,
    clq_index_md: displayIndexOut,
    errors: errors.slice(0, 10),
  }, jsonOut)
}
