/**
 * doc-anchor-index strategy: pre-scan raw-document headings into `doc_anchor_index.json`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/index-doc-anchor
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { buildDocAnchorIndex } from './doc-mapper.ts'
import {
  asArray,
  errorMessage,
  isRecord,
  loadConfig,
  normalizePath,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the anchor-index operation. */
export const description = 'Scan H1-H4 anchors from every config-declared parsed document, '
  + 'write doc_anchor_index.json, and report doc/anchor counts as JSON.'

/** Operation parameters mirroring the original `index-doc-anchor.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'Path to swe-swr-config.yaml (io.inputs.config).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for doc_anchor_index.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Result payload printed by the operation. */
interface IndexResult {
  ok: boolean
  stats: Record<string, unknown>
  issues: string[]
}

/**
 * Run the anchor-index build.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const result: IndexResult = { ok: false, stats: {}, issues: [] }
  let cfg: JsonRecord
  try {
    cfg = loadConfig(args.config, ctx.cwd)
  } catch (error) {
    result.issues.push(`config 装载失败: ${errorMessage(error)}`)
    const text = JSON.stringify(result, null, 2)
    return { exitCode: 1, output: text, data: result }
  }
  const index = buildDocAnchorIndex(cfg, ctx.cwd)
  const outPath = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(index, null, 2), 'utf8')

  let declaredDocs = 0
  for (const domain of asArray(cfg.domains)) {
    if (!isRecord(domain)) continue
    declaredDocs += asArray(domain.docs).length
  }
  result.stats = {
    declared_docs: declaredDocs,
    out: normalizePath(args.out),
    doc_count: index.stats.doc_count,
    anchor_count: index.stats.anchor_count,
  }
  if (index.stats.doc_count === 0) {
    result.issues.push(
      '0 个文档扫到锚点（docs 路径不可解析或无 H1~H4 标题）——'
      + 'brief §2.1 将不渲染、V29 降级 skip（不阻断，可修 config 后重跑）',
    )
  }
  result.ok = true
  const text = JSON.stringify(result, null, 2)
  return { exitCode: 0, output: text, data: result }
}
