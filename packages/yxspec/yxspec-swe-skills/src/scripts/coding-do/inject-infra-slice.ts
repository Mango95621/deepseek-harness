/**
 * Slice infrastructure API reference sections matched by a context pack's upstream_apis.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/inject-infra-slice
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One `###` section slice with inclusive start and exclusive end indexes. */
export interface H3Slice {
  start: number
  title: string
  end: number
}

/** One heading position and level discovered while scanning markdown. */
interface Heading {
  index: number
  level: number
}

/** Scan markdown lines into `###` section slices up to the next `##`/`###`.
 * @param lines - parameter.
 * @returns H3Slice[].
 */
export function scanH3Slices(lines: readonly string[]): H3Slice[] {
  const headings: Heading[] = []
  lines.forEach((line, index) => {
    const stripped = line.trimStart()
    if (stripped.startsWith('### ')) headings.push({ index, level: 3 })
    else if (stripped.startsWith('## ')) headings.push({ index, level: 2 })
  })
  const slices: H3Slice[] = []
  for (let k = 0; k < headings.length; k += 1) {
    const heading = headings[k]
    if (heading === undefined || heading.level !== 3) continue
    let end = lines.length
    for (let j = k + 1; j < headings.length; j += 1) {
      const next = headings[j]
      if (next !== undefined && next.index > heading.index) {
        end = next.index
        break
      }
    }
    slices.push({
      start: heading.index,
      title: (lines[heading.index] ?? '').trimStart(),
      end,
    })
  }
  return slices
}

/** Extract deduplicated non-empty upstream API function names from a context pack.
 * @param contextPackPath - parameter.
 * @returns string[].
 */
export function collectFunctions(contextPackPath: string): string[] {
  const cp: unknown = JSON.parse(readFileSync(contextPackPath, 'utf8'))
  const funcs = new Set<string>()
  if (typeof cp !== 'object' || cp === null || Array.isArray(cp)) return []
  const upstream = (cp as Record<string, unknown>).upstream_apis
  if (!Array.isArray(upstream)) return []
  for (const item of upstream) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const fn = (item as Record<string, unknown>).function
    if (typeof fn === 'string' && fn.trim()) funcs.add(fn.trim())
  }
  return [...funcs].sort()
}

/** Model-facing description of the infrastructure slice generator. */
export const description = 'Extract matching 模块 API 速查 ### sections for a module\'s upstream_apis '
  + 'and write infra_slice_{mid}.md; writes an empty file when nothing matches.'

/** Operation parameters mirroring the original `inject_infra_slice.py` CLI flags. */
export const parameters = {
  contextPack: {
    type: 'string',
    required: true,
    description: 'context_{mid}.json produced by plan_io extract-context-pack.',
  },
  apiRef: {
    type: 'string',
    required: true,
    description: 'Path to the 模块 API 速查 reference document.',
  },
  map: {
    type: 'string',
    required: true,
    description: 'Path to infra_slice_map.json.',
  },
  output: {
    type: 'string',
    required: true,
    description: 'Output path for infra_slice_{mid}.md.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the infrastructure slice generator through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log line, and output metadata.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const contextPackPath = resolve(ctx.cwd, args.contextPack)
  const apiRefPath = resolve(ctx.cwd, args.apiRef)
  const mapPath = resolve(ctx.cwd, args.map)
  const outputPath = resolve(ctx.cwd, args.output)

  const functions = collectFunctions(contextPackPath)
  const mapText = readFileSync(mapPath, 'utf8')
    .split(/\r\n|[\n\r]/)
    .filter(line => !line.trimStart().startsWith('#'))
    .join('\n')
  const parsedMap: unknown = JSON.parse(mapText)
  const mapping = typeof parsedMap === 'object' && parsedMap !== null && !Array.isArray(parsedMap)
    ? parsedMap as Record<string, unknown>
    : {}

  const fragments = new Set<string>()
  for (const fn of functions) {
    for (const [prefix, rawList] of Object.entries(mapping)) {
      if (prefix.startsWith('_')) continue
      if (!fn.startsWith(prefix)) continue
      if (Array.isArray(rawList)) {
        for (const item of rawList) {
          if (typeof item === 'string') fragments.add(item)
        }
      } else if (typeof rawList === 'string') {
        fragments.add(rawList)
      }
    }
  }

  mkdirSync(dirname(outputPath), { recursive: true })
  if (fragments.size === 0) {
    writeFileSync(outputPath, '', 'utf8')
    return {
      exitCode: 0,
      output: `[infra_slice] no match (functions=${functions.length}) -> empty slice`,
      data: { matched: 0, output: args.output },
    }
  }

  const lines = readFileSync(apiRefPath, 'utf8').split(/\r\n|[\n\r]/)
  const slices = scanH3Slices(lines)
  const seen = new Set<number>()
  const matched: H3Slice[] = []
  for (const slice of slices) {
    if (![...fragments].some(fragment => slice.title.includes(fragment))) continue
    if (seen.has(slice.start)) continue
    seen.add(slice.start)
    matched.push(slice)
  }
  matched.sort((a, b) => a.start - b.start)

  const out: string[] = [
    '# 基础设施用法速查切片（inject_infra_slice.py 自动抽取自 模块 API 速查）',
    '',
    `> 依据模块 upstream_apis（${functions.length} 条）匹配基础设施前缀抽取。`,
    '> 编码红线见 编码规则（必加载）；本文件是详细签名 + 踩坑明细速查。',
    '',
  ]
  for (const slice of matched) {
    out.push('---', '', ...lines.slice(slice.start, slice.end), '')
  }
  writeFileSync(outputPath, out.join('\n'), 'utf8')
  return {
    exitCode: 0,
    output: `[infra_slice] matched ${matched.length} sections -> ${args.output}`,
    data: { matched: matched.length, output: args.output },
  }
}
