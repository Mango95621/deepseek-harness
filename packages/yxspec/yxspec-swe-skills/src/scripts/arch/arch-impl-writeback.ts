/**
 * Safely load an impl-judge worker output and optionally write its verdicts back
 * into mod-swr-mapping.json.
 * Converted from `arch_impl_writeback.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/arch-impl-writeback
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** SWR key detector matching both short and canonical SWR identifiers. */
const SWR_KEY_RE = /(?:^|-)SWR-/

/** Verdict fields copied into the mapping entry. */
const FIELDS = ['impl_status', 'impl_confidence', 'impl_evidence', 'impl_analyzed_at', 'impl_srs_version', 'impl_stale'] as const

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style `type(x).__name__`. */
function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (typeof value === 'string') return 'str'
  return 'dict'
}

/** Python-style repr of one string. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
  return `${quote}${escaped}${quote}`
}

/** Python-style list repr for string items. */
function pyList(items: string[]): string {
  return `[${items.map(item => pyReprString(item)).join(', ')}]`
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Model-facing description of the impl-judge output loader. */
export const description = 'Validate an impl-judge worker JSON output; print it as-is, or write its verdict fields '
  + 'back into mod-swr-mapping.json with exit-code signals for bad JSON or zero writes.'

/** Operation parameters mirroring the original `arch_impl_writeback.py` CLI flags. */
export const parameters = {
  outputFile: {
    type: 'string',
    required: true,
    description: 'Path to the worker-produced impl-judge-MOD-NNN.json.',
  },
  mapping: {
    type: 'string',
    description: 'Path to mod-swr-mapping.json for write-back mode.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the safe load/write-back operation.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const outputPath = resolve(ctx.cwd, args.outputFile)
  if (!existsSync(outputPath) || !statSync(outputPath).isFile()) {
    return { exitCode: 2, output: `✗ impl-judge 输出缺失：${args.outputFile}` }
  }
  let result: unknown
  try {
    result = JSON.parse(readFileSync(outputPath, 'utf8'))
  } catch (error) {
    const badPreview = readFileSync(outputPath, 'utf8').slice(0, 200)
    return {
      exitCode: 5,
      output: `✗ impl-judge 输出非合法 JSON：${errorMessage(error)}\n前 200 字符:\n${badPreview}`,
    }
  }
  if (!isRecord(result)) {
    return { exitCode: 5, output: `✗ impl-judge 输出非 JSON 对象：${pyTypeName(result)}` }
  }

  if (args.mapping) {
    const mappingPath = resolve(ctx.cwd, args.mapping)
    if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
      return { exitCode: 2, output: `✗ mapping 文件缺失：${args.mapping}` }
    }
    const parsed: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
    const mapping = isRecord(parsed) ? parsed : {}
    const mods = isRecord(mapping.modules) ? mapping.modules : {}
    let updated = 0
    const skipped: string[] = []
    const missed: string[] = []
    for (const [sid, verdict] of Object.entries(result)) {
      if (!SWR_KEY_RE.test(sid)) {
        skipped.push(sid)
        continue
      }
      const target = mods[sid]
      if (target !== undefined && Object.hasOwn(mods, sid) && isRecord(verdict) && isRecord(target)) {
        for (const field of FIELDS) {
          if (Object.hasOwn(verdict, field)) target[field] = verdict[field]
        }
        updated += 1
      } else {
        missed.push(sid)
      }
    }
    if (updated === 0) {
      return {
        exitCode: 6,
        output: `✗ 回写 0 条：输出含 ${Object.keys(result).length} 个 key 但无一命中 mapping modules`
          + `（非SWR key: ${pyList(skipped)}；SWR 形态未命中: ${pyList(missed)}）`
          + '——SWR-ID 形态/键名与 mapping 不一致，停步对账',
      }
    }
    writeFileSync(mappingPath, JSON.stringify(mapping, null, 2), 'utf8')
    return {
      exitCode: 0,
      output: `✓ 回写 ${updated} 条 SWR impl 判定到 ${basename(mappingPath)}（跳过非SWR key: ${pyList(skipped)}）`,
      data: { updated, skipped, missed },
    }
  }

  return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
}
