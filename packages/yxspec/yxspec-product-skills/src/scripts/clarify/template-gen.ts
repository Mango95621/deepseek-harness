/**
 * Generate per-bucket CLQ answer templates and the global CLQ index from `clq_index.json`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/template-gen
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { groupByBucket, loadClqIndex, saveClqIndex } from './clq-io.ts'
import { batchHasAnswer, extractDefault, renderBatch, renderIndex } from './clq-render.ts'
import { summarizeSeverity } from './priority-rules.ts'
import { loadClarifyTemplate } from './templates.ts'
import {
  displayJoin,
  displayPath,
  emit,
  pyStr,
  pyTruthy,
  resolvePath,
  sortedStrings,
} from './yxspec-common.ts'

/** Model-facing description of the template generator. */
export const description = 'Generate per-bucket CLQ answer templates and the global CLQ index '
  + 'from clq_index.json, protecting batches that already contain answers.'

/** Operation parameters mirroring the original `template-gen.py` CLI flags. */
export const parameters = {
  clq: {
    type: 'string',
    required: true,
    description: 'CLQ index JSON path.',
  },
  batchDir: {
    type: 'string',
    required: true,
    description: 'Directory for per-bucket batch templates.',
  },
  indexOut: {
    type: 'string',
    required: true,
    description: 'Global clq-index.md output path.',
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

/**
 * Generate CLQ batch templates and the global index.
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
  const displayBatchDir = displayPath(args.batchDir)
  const batchDirAbs = resolvePath(ctx.cwd, args.batchDir)
  mkdirSync(batchDirAbs, { recursive: true })
  const byBucket = groupByBucket(items)

  const batchTemplate = loadClarifyTemplate(ctx.cwd, 'clq-batch.md.tpl')
  const indexTemplate = loadClarifyTemplate(ctx.cwd, 'clq-index.md.tpl')

  for (const item of items) {
    const question = pyTruthy(item['suggested_question']) ? pyStr(item['suggested_question']) : ''
    item['default'] = extractDefault(question)
  }

  const batchFiles: string[] = []
  let protectedCount = 0
  for (const bucketId of sortedStrings(Object.keys(byBucket))) {
    const clqs = byBucket[bucketId] ?? []
    const fileName = `clq-batch-${bucketId.toLowerCase()}.md`
    const displayFile = displayJoin(displayBatchDir, fileName)
    const fileAbs = join(batchDirAbs, fileName)
    if (batchHasAnswer(fileAbs)) {
      protectedCount += 1
    } else {
      writeFileSync(fileAbs, renderBatch(batchTemplate, bucketId, clqs), 'utf8')
    }
    batchFiles.push(displayFile)
  }

  saveClqIndex(items, clqAbs)

  const summary = summarizeSeverity(items)
  const indexContent = renderIndex(
    indexTemplate,
    items,
    summary,
    byBucket,
    batchFiles,
    args.injectRun || INJECT_PLACEHOLDER,
  )
  const displayIndexOut = displayPath(args.indexOut)
  const indexAbs = resolvePath(ctx.cwd, args.indexOut)
  mkdirSync(dirname(indexAbs), { recursive: true })
  writeFileSync(indexAbs, indexContent, 'utf8')
  return emit({
    ok: true,
    clq_index_md: displayIndexOut,
    batch_count: batchFiles.length,
    batch_dir: displayBatchDir,
    protected_batches: protectedCount,
    summary,
    default_available: items.filter(item => pyTruthy(item['default'])).length,
  }, jsonOut)
}
