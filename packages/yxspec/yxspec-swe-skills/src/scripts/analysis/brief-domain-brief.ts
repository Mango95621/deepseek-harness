/**
 * swe-analysis brief-gen strategy: render one worker brief per config domain.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/brief-domain-brief
 */

import { join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { genAllBriefs, type WrittenBrief } from './brief-gen.ts'
import {
  asArray,
  autoAttachPreClarify,
  errorMessage,
  existsAt,
  isRecord,
  jsonPretty,
  loadConfig,
  normalizePath,
  posixPath,
  pyListRepr,
  pyTruthy,
  readTextAt,
  resolvePrdPath,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the brief generator. */
export const description = 'swe-analysis brief-gen（旧 gen-briefs）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'swe-swr-config.yaml 路径（= 本步 io.inputs.config）',
  },
  prdIndex: {
    type: 'string',
    required: true,
    description: 'prd_index.json 路径（= 本步 io.inputs.prd_index）',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'brief 输出目录（= io.outputs.brief_dir）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function findAnchorIndex(outDir: string, cwd: string): JsonRecord | null {
  const candidates = [
    join(outDir, 'doc_anchor_index.json'),
    'project/inputs/extracted/swe-swr/doc_anchor_index.json',
  ]
  for (const candidate of candidates) {
    if (!existsAt(cwd, candidate)) continue
    try {
      const parsed: unknown = JSON.parse(readTextAt(cwd, candidate))
      if (isRecord(parsed)) return parsed
    } catch (_error) {
      // Unreadable or invalid anchor indexes fall through to the next candidate.
      void _error
    }
  }
  return null
}

/**
 * Generate briefs for every config domain.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: {
    ok: boolean
    stats: Record<string, unknown>
    issues: string[]
  } = { ok: false, stats: {}, issues: [] }
  const finish = (exitCode: number): ScriptResult => ({
    exitCode,
    output: jsonPretty(result),
    data: result,
  })

  let cfg: JsonRecord
  try {
    cfg = loadConfig(args.config, cwd)
  } catch (error) {
    result.issues.push(`config 装载失败: ${errorMessage(error)}`)
    return finish(1)
  }
  let prdIndex: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readTextAt(cwd, args.prdIndex))
    if (!isRecord(parsed)) throw new TypeError('prd_index root is not an object')
    prdIndex = parsed
  } catch (error) {
    result.issues.push(`prd_index 装载失败: ${errorMessage(error)}（先跑 parse-prd 步）`)
    return finish(1)
  }
  const domains = asArray(cfg.domains)
  if (domains.length === 0) {
    result.issues.push('config 无 domains——无 brief 可生成')
    return finish(1)
  }

  autoAttachPreClarify(cfg, cwd)
  cfg.prd_file = resolvePrdPath(cfg, cwd)
  const outDir = normalizePath(args.outDir)
  const anchor = findAnchorIndex(outDir, cwd)

  const matrixPath = normalizePath(join(outDir, 'uiue_link_matrix.json'))
  let matrix: JsonRecord | null = null
  if (existsAt(cwd, matrixPath)) {
    try {
      const parsed: unknown = JSON.parse(readTextAt(cwd, matrixPath))
      if (!isRecord(parsed)) throw new TypeError('uiue_link_matrix root is not an object')
      parsed._path = posixPath(matrixPath)
      matrix = parsed
    } catch (error) {
      result.issues.push(`uiue_link_matrix.json 不可读: ${errorMessage(error)}（重跑 uiue-link 步）`)
      return finish(1)
    }
    const stats = isRecord(matrix.stats) ? matrix.stats : {}
    if (pyTruthy(stats.redispatch)) {
      result.issues.push('挂接矩阵仍有未通过任务（redispatch 非空）——回 uiue-link 步重派后再生成 brief')
      return finish(1)
    }
  }

  const prdMtime = typeof prdIndex.prd_mtime === 'number' ? prdIndex.prd_mtime : 0
  const written: WrittenBrief[] = genAllBriefs(
    prdIndex,
    cfg,
    outDir,
    prdMtime,
    anchor,
    matrix,
    cwd,
  )
  const empty = written.filter(item => !item.prd_count).map(item => item.shard_id)
  result.ok = true
  result.stats = {
    out_dir: outDir,
    briefs: written.length,
    total_chars: written.reduce((sum, item) => sum + item.chars, 0),
    doc_anchor_index_loaded: anchor !== null,
    pre_clarify_attached: Boolean(cfg._pre_clarify_present),
    uiue_matrix_loaded: matrix !== null,
    empty_domains: empty,
  }
  if (empty.length > 0) {
    result.issues.push(
      `${empty.length} 个域 0 条 PRD（${pyListRepr(empty.slice(0, 5))}）——检查 config.domains[*].prd_ids`,
    )
  }
  return finish(0)
}
