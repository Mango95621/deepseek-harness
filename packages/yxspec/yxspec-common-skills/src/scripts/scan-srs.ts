/**
 * Scan a SW-SRS document for PRD planning: count FUN/IF entries per functional
 * subsection, sample titles, and write the human-readable inventory file.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/scan-srs
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isFile,
  normalizePath,
  osErrorText,
  pyJsonDumps,
  pyRepr,
  splitLines,
} from './commit-helpers.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SEC_RE = /^## (4|5)\.(\d+) (.+)$/gm
const ENT_RE = /^#### (\S+)-SWR-(FUN|IF)-(\d{4})：(.+)$/gm

/** One parsed SRS subsection. */
interface SectionMatch {
  pos: number
  chapter: string
  number: string
  name: string
}

/** One parsed SRS entry. */
interface EntryMatch {
  pos: number
  spec: string
  cat: string
  seq: string
  title: string
}

/** Per-domain counts and title samples. */
interface DomainSummary {
  fun: number
  if: number
  sample: string[]
}

/** Model-facing description of the SRS inventory scan. */
export const description = 'Scan a SW-SRS document and write a Phase 0 inventory: FUN/IF entry counts '
  + 'per subsection, title samples, and the total entry summary.'

/** Operation parameters mirroring the original `scan_srs.py` CLI flags. */
export const parameters = {
  srsFile: {
    type: 'string',
    required: true,
    description: 'SW-SRS document produced by code-to-srs.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Inventory Markdown output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Parse `4.x`/`5.x` subsection keys into Python-style integer tuples. */
function sectionSortKey(section: string): number[] {
  const head = section.split('|')[0] ?? ''
  return head.split('.').map((part) => {
    if (!/^[+-]?\d+$/.test(part)) {
      throw new Error(`invalid literal for int() with base 10: ${pyRepr(part)}`)
    }
    return Number.parseInt(part, 10)
  })
}

/** Compare two integer tuples like Python tuple ordering. */
function compareNumberTuples(left: readonly number[], right: readonly number[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    if (index >= left.length) return -1
    if (index >= right.length) return 1
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a - b
  }
  return 0
}

/** Split one `section|name` key into its parts. */
function splitSectionKey(section: string): [string, string] {
  const separator = section.indexOf('|')
  if (separator === -1) return [section, '']
  return [section.slice(0, separator), section.slice(separator + 1)]
}

/**
 * Scan the SRS and write the inventory file.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, single-line JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const srsPath = resolve(ctx.cwd, args.srsFile)
    if (!isFile(srsPath)) {
      const payload = { ok: false, error: 'srs_file_not_found', path: normalizePath(args.srsFile) }
      return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
    }
    let text: string
    try {
      text = readFileSync(srsPath, 'utf8')
    } catch (error) {
      const payload = { ok: false, error: 'srs_file_unreadable', detail: osErrorText(error, args.srsFile) }
      return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
    }

    const entries: EntryMatch[] = []
    for (const match of text.matchAll(ENT_RE)) {
      entries.push({
        pos: match.index,
        spec: match[1] ?? '',
        cat: match[2] ?? '',
        seq: match[3] ?? '',
        title: (match[4] ?? '').trim(),
      })
    }
    if (entries.length === 0) {
      const payload = {
        ok: false,
        error: 'srs_skeleton_no_entries',
        hint: 'SRS 无 SWR 条目（骨架态）——先运行 code-to-srs（含 Phase 4 merge）再运行本 skill',
        path: normalizePath(args.srsFile),
      }
      return { exitCode: 2, output: pyJsonDumps(payload), data: payload }
    }

    const sections: SectionMatch[] = []
    for (const match of text.matchAll(SEC_RE)) {
      sections.push({
        pos: match.index,
        chapter: match[1] ?? '',
        number: match[2] ?? '',
        name: (match[3] ?? '').trim(),
      })
    }

    const bySection = new Map<string, { FUN: string[]; IF: string[] }>()
    for (const entry of entries) {
      let section: string | null = null
      for (const candidate of sections) {
        if (candidate.pos <= entry.pos) {
          section = `${candidate.chapter}.${candidate.number}|${candidate.name}`
        } else {
          break
        }
      }
      const key = section ?? '?|（无子节）'
      let bucket = bySection.get(key)
      if (bucket === undefined) {
        bucket = { FUN: [], IF: [] }
        bySection.set(key, bucket)
      }
      const list = entry.cat === 'IF' ? bucket.IF : bucket.FUN
      list.push(`${entry.seq} ${entry.title.slice(0, 36)}`)
    }

    const domains = new Map<string, DomainSummary>()
    for (const [key, value] of bySection) {
      domains.set(key, {
        fun: value.FUN.length,
        if: value.IF.length,
        sample: [...value.FUN, ...value.IF].slice(0, 3),
      })
    }

    const funCount = entries.filter(entry => entry.cat === 'FUN').length
    const ifCount = entries.length - funCount
    const lines = [
      '# SRS 盘点（swr-srs-to-prd Phase 0）',
      '',
      `- 上游：\`${normalizePath(args.srsFile)}\`（${splitLines(text).length} 行）`,
      `- 条目总数：${entries.length}（FUN ${funCount} / IF ${ifCount}）`,
      `- 功能域子节：${bySection.size} 个`,
      '',
      '| SRS 子节 | FUN | IF | 标题抽样 |',
      '|---|---:|---:|---|',
    ]
    const orderedSections = [...domains.keys()].sort((left, right) =>
      compareNumberTuples(sectionSortKey(left), sectionSortKey(right)))
    for (const section of orderedSections) {
      const [number, name] = splitSectionKey(section)
      const domain = domains.get(section)
      if (domain === undefined) continue
      const sample = domain.sample.length > 0 ? domain.sample.join('；') : '—'
      lines.push(`| §${number} ${name} | ${domain.fun} | ${domain.if} | ${sample} |`)
    }
    lines.push(
      '',
      '> 分组依据 srs_domain_hints（references/prd-anchor-spec.yaml）；',
      '> 每组吸收条目 ≤60，超出按条目语义面拆组。',
    )

    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8')

    const payload = {
      ok: true,
      total: entries.length,
      fun: funCount,
      if: ifCount,
      sections: bySection.size,
      out: normalizePath(args.out),
    }
    return { exitCode: 0, output: pyJsonDumps(payload), data: payload }
  } catch (error) {
    const payload = { ok: false, error: errorMessage(error) }
    return { exitCode: 1, output: pyJsonDumps(payload), data: payload }
  }
}
