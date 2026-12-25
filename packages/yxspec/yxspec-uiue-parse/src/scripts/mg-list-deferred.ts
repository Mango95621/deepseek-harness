/**
 * Extract clarification answers that carry scope notes into a separate checklist.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-list-deferred
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'

const CATS = [
  {
    name: '范围外/新增需求（交需求或工业设计确认）',
    keywords: ['属新增需求', '新增需求', '交需求', '交工业设计', '交设计'],
  },
  {
    name: '权威在别处（以整机键位表/整车定义为准）',
    keywords: ['以整机键位表为准', '以整车', '整车故障定义', '以整车故障列表为准'],
  },
  {
    name: '设计侧未给定（需工业设计补值）',
    keywords: ['需工业设计给定', '待工业设计', '需设计给定', '请工业设计确认', '设计稿未给'],
  },
] as const

type CategoryName = (typeof CATS)[number]['name']

interface DeferredRow {
  dom: string
  screen: string
  id: string
  answer: string
}

/** Model-facing description of the deferred-items extraction operation. */
export const description = 'Extract clarification answers with scope notes into a separate deferred-items checklist.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  out: {
    type: 'string',
    required: true,
    description: 'Path of the markdown checklist to write.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a UTF-8 file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isdir.
    return false
  }
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Return a regex capture group, defaulting to an empty string when unmatched. */
function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? ''
}

/** Truncate to the first `count` Unicode code points, matching Python slicing. */
function prefixChars(value: string, count: number): string {
  return Array.from(value).slice(0, count).join('')
}

/**
 * Run the deferred-items extraction operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (isMissing(args.out)) {
    return {
      exitCode: 2,
      output: [
        'usage: mg_list_deferred.py [-h] [--root ROOT] --out OUT',
        'mg_list_deferred.py: error: the following arguments are required: --out',
      ].join('\n'),
    }
  }
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const out = args.out
    const base = join(root, '澄清')
    const buckets = new Map<CategoryName, DeferredRow[]>(
      CATS.map(category => [category.name, []]),
    )
    const itemPattern = /\*\*([ABCY]\d+|C\d+)\｜([^\n]*)\n(.*?)(?=\n\*\*|$)/gs
    const answerPattern = /答：\s*(.*?)(?=\n\s*(?:>|##|$))/s
    for (const dom of readdirSync(base).sort()) {
      const domainDir = join(base, dom)
      if (!isDirectory(domainDir)) continue
      for (const file of readdirSync(domainDir).sort()) {
        const path = join(domainDir, file)
        const text = readText(path)
        const screen = file.slice(0, -'-澄清.md'.length)
        for (const match of text.matchAll(itemPattern)) {
          const body = group(match, 3)
          const answerMatch = answerPattern.exec(body)
          if (answerMatch === null) continue
          const answer = group(answerMatch, 1).trim().replaceAll('\n', ' ')
          for (const category of CATS) {
            if (category.keywords.some(keyword => answer.includes(keyword))) {
              buckets.get(category.name)?.push({
                dom,
                screen,
                id: group(match, 1),
                answer,
              })
              break
            }
          }
        }
      }
    }
    let total = 0
    for (const rows of buckets.values()) total += rows.length
    const content: string[] = [
      '# 澄清「范围提示」清单（已答，非未答项）',
      '',
      '> 由 `mg_list_deferred.py` 从 `澄清/**` 抽取。这些条目**均已作答**，',
      '> 只是在结论后附带了范围提示；单列供 SWE.1 / 工业设计 / 需求 对照。',
      `> 合计 **${total}** 条。`,
      '',
    ]
    for (const category of CATS) {
      const rows = buckets.get(category.name) ?? []
      content.push(`## ${category.name}（${rows.length}）`)
      content.push('')
      if (rows.length === 0) {
        content.push('（无）')
        content.push('')
        continue
      }
      content.push('| 域 | 屏 | 条目 | 答案摘录 |')
      content.push('|---|---|---|---|')
      for (const row of rows) {
        const excerpt = prefixChars(row.answer, 200).replaceAll('|', '/')
        content.push(`| ${row.dom} | ${row.screen} | ${row.id} | ${excerpt} |`)
      }
      content.push('')
    }
    writeFileSync(resolve(ctx.cwd, out), `${content.join('\n')}\n`, 'utf8')
    lines.push(`[mg_list_deferred] 合计 ${total} 条 → ${out}`)
    for (const category of CATS) {
      lines.push(`[mg_list_deferred]   ${category.name} = ${buckets.get(category.name)?.length ?? 0}`)
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
