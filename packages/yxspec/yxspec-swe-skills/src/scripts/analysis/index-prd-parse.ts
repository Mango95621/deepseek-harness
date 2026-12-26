/**
 * parse-prd strategy: structurally parse the PRD into `prd_index.json` with a
 * modification-time freshness guard.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/index-prd-parse
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { parsePrd, save } from './index-prd-parse-prd-parser.ts'
import {
  asArray,
  errorMessage,
  isRecord,
  loadConfig,
  normalizePath,
  resolvePrdPath,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the PRD parse operation. */
export const description = 'Parse the configured PRD into prd_index.json (entries, functional '
  + 'domains, detected PRD-ID pattern, mtime); skip when the existing index is fresh.'

/** Operation parameters mirroring the original `index-prd-parse.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'Path to swe-swr-config.yaml (io.inputs.config).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for prd_index.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Result payload printed by the operation. */
interface ParseResult {
  ok: boolean
  stats: Record<string, unknown>
  issues: string[]
}

/**
 * Run the PRD parse operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: ParseResult = { ok: false, stats: {}, issues: [] }
  let cfg: JsonRecord
  let prdPath: string
  try {
    cfg = loadConfig(args.config, cwd)
    prdPath = resolvePrdPath(cfg, cwd)
  } catch (error) {
    result.issues.push(`config 装载失败: ${errorMessage(error)}`)
    const text = JSON.stringify(result, null, 2)
    return { exitCode: 1, output: text, data: result }
  }
  const prdAbs = resolve(cwd, prdPath)
  if (!existsSync(prdAbs)) {
    result.issues.push(`PRD 不存在: ${prdPath}（config.prd_file 容错解析后仍缺失）`)
    const text = JSON.stringify(result, null, 2)
    return { exitCode: 1, output: text, data: result }
  }

  const outAbs = resolve(cwd, args.out)
  if (existsSync(outAbs)) {
    try {
      const parsedExisting: unknown = JSON.parse(readFileSync(outAbs, 'utf8'))
      if (isRecord(parsedExisting)) {
        const currentMtime = Math.trunc(statSync(prdAbs).mtimeMs / 1000)
        if (parsedExisting.prd_mtime === currentMtime) {
          result.ok = true
          result.stats = {
            out: normalizePath(args.out),
            skipped: true,
            reason: `prd_index.json prd_mtime == PRD mtime (${currentMtime})`,
            prd_id_pattern: parsedExisting.prd_id_pattern ?? null,
            total_entries: parsedExisting.total_entries ?? null,
            domain_count: asArray(parsedExisting.functional_domains).length,
          }
          const text = JSON.stringify(result, null, 2)
          return { exitCode: 0, output: text, data: result }
        }
      }
    } catch (_error) {
      // Corrupt or unreadable indexes fall through to a fresh parse.
      void _error
    }
  }

  let parsed
  try {
    parsed = parsePrd(prdPath, cwd)
  } catch (error) {
    result.issues.push(errorMessage(error))
    const text = JSON.stringify(result, null, 2)
    return { exitCode: 1, output: text, data: result }
  }
  save(parsed, args.out, cwd)

  result.stats = {
    out: normalizePath(args.out),
    skipped: false,
    prd_id_pattern: parsed.prd_id_pattern,
    total_entries: parsed.total_entries,
    domain_count: parsed.functional_domains.length,
  }
  if (parsed.total_entries === 0) {
    result.issues.push(
      'parse-prd 0 entries — PRD 编号不在候选 pattern 中'
      + '（编辑本策略 scripts/ops/prd_parser.py 的 ID_CANDIDATES 加入新 pattern）',
    )
  }
  result.ok = result.issues.length === 0
  const text = JSON.stringify(result, null, 2)
  return { exitCode: result.ok ? 0 : 1, output: text, data: result }
}
