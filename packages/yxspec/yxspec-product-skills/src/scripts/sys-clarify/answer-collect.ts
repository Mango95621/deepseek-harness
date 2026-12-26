/**
 * Collect answered SYS CLQ matrix rows, enforce the answer/48h backoff stop gate, and
 * solidify the `-answered.md` copy.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/answer-collect
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  compareStrings,
  displayJoin,
  displayPath,
  emit,
  isDir,
  now,
  pathStem,
  pyFormatFixed,
  pyRound,
  resolvePath,
  stripChars,
} from '../clarify/yxspec-common.ts'
import { loadSysTemplate } from './templates.ts'

/** Model-facing description of the answer collector. */
export const description = 'Collect answered SYS CLQ matrix rows, validate answers, apply the '
  + '48h timeout backoff, and solidify the -answered.md copy.'

/** Operation parameters mirroring the original `answer-collect.py` CLI flags. */
export const parameters = {
  matrixDir: {
    type: 'string',
    required: true,
    description: 'Matrix directory (artifact.matrix_dir).',
  },
  staleHours: {
    type: 'integer',
    required: true,
    description: 'Timeout threshold in hours (for example 48).',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const CLQ_HEAD_SOURCE = '^### (CLQ-SYS-\\d+)\\s*·\\s*(.+)$'
const ANSWER_RE = /\*\*回答[：:]\*\*[ \t]*([^\n]*)/
const ANSWERED_BY_RE = /^\*\*全局回答人[：:]\*\*[ \t]*(\S+)/m
const ANSWERED_AT_RE = /^\*\*全局回答日期[：:]\*\*[ \t]*(\S+)/m
const GENERATED_AT_RE = /^generated_at:\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/m
const LABEL_RE = /\[(SYS\.2-P\d|SYS\.3-P\d|IFACE-P\d)\]/

/** One parsed CLQ row from a matrix document. */
interface MatrixItem {
  clq_id: string
  title: string
  answer: string
  phase_label: string
}

/** Parse a matrix document's `generated_at` into a local Date. */
function parseGeneratedAt(text: string): Date | null {
  const match = GENERATED_AT_RE.exec(text)
  if (match === null) return null
  const raw = (match[1] ?? '').replace('T', ' ')
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw)
  if (parts === null) return null
  const year = Number(parts[1])
  const month = Number(parts[2])
  const day = Number(parts[3])
  const hour = Number(parts[4])
  const minute = Number(parts[5])
  const second = Number(parts[6])
  const date = new Date(year, month - 1, day, hour, minute, second)
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
    || date.getHours() !== hour
    || date.getMinutes() !== minute
    || date.getSeconds() !== second
  ) {
    return null
  }
  return date
}

/** Parse a matrix document into its text and per-CLQ rows. */
function collectMatrix(matrixPath: string): { text: string; items: MatrixItem[] } {
  const text = readFileSync(matrixPath, 'utf8')
  const heads = [...text.matchAll(new RegExp(CLQ_HEAD_SOURCE, 'gm'))]
  const items: MatrixItem[] = []
  for (const [index, head] of heads.entries()) {
    const start = head.index + head[0].length
    const end = index + 1 < heads.length ? (heads[index + 1]?.index ?? text.length) : text.length
    const segment = text.slice(start, end)
    const answerMatch = ANSWER_RE.exec(segment)
    let answer = answerMatch === null ? '' : (answerMatch[1] ?? '').trim()
    if (stripChars(answer, '_—- ') === '') answer = ''
    const labelMatch = LABEL_RE.exec(segment)
    items.push({
      clq_id: head[1] ?? '',
      title: (head[2] ?? '').trim(),
      answer,
      phase_label: labelMatch === null ? '' : (labelMatch[1] ?? ''),
    })
  }
  return { text, items }
}

/** Whether a file name matches `prefix*suffix`. */
function matchesStarPattern(name: string, prefix: string, suffix: string): boolean {
  const compared = process.platform === 'win32' ? name.toLowerCase() : name
  const lowerPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix
  const lowerSuffix = process.platform === 'win32' ? suffix.toLowerCase() : suffix
  return compared.startsWith(lowerPrefix)
    && compared.endsWith(lowerSuffix)
    && compared.length >= lowerPrefix.length + lowerSuffix.length
}

/**
 * Collect matrix answers and produce the answered copy or a stop payload.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  const staleHours = args.staleHours
  const displayDir = displayPath(args.matrixDir)
  const dirAbs = resolvePath(ctx.cwd, args.matrixDir)
  if (!isDir(dirAbs)) {
    return emit({ ok: false, error: `matrix_dir_missing: ${displayDir}` }, jsonOut, 2)
  }
  const names = readdirSync(dirAbs)
  const candidates = names
    .filter(name => matchesStarPattern(name, 'clq-sys-matrix-', '.md') && !name.includes('-answered'))
    .sort(compareStrings)
  if (candidates.length === 0) {
    const answeredFiles = names
      .filter(name => matchesStarPattern(name, 'clq-sys-matrix-', '-answered.md'))
      .sort(compareStrings)
    if (answeredFiles.length > 0) {
      return emit({
        ok: true,
        mode: 'already_fixed',
        answered_matrix: displayJoin(displayDir, answeredFiles.at(-1) ?? ''),
        hint: '-answered.md 已在，直接 --goto prd-writeback',
      }, jsonOut)
    }
    return emit({
      ok: false,
      error: 'matrix_missing: 无 clq-sys-matrix-*.md（先跑 matrix-gen）',
    }, jsonOut, 2)
  }

  const sourceName = candidates.at(-1) ?? ''
  const displaySource = displayJoin(displayDir, sourceName)
  const parsed = collectMatrix(join(dirAbs, sourceName))
  const items = parsed.items
  if (items.length === 0) {
    return emit({ ok: false, error: `matrix_unparsable: ${displaySource}` }, jsonOut, 2)
  }

  const answered = items.filter(item => item.answer !== '')
  const openItems = items.filter(item => item.answer === '')
  const generatedAt = parseGeneratedAt(parsed.text)
  const hoursStale = generatedAt === null
    ? null
    : (Date.now() - generatedAt.getTime()) / 3600000

  const formatErrors: Array<Record<string, unknown>> = []
  for (const item of answered) {
    if (!item.answer) formatErrors.push({ clq_id: item.clq_id, reason: 'empty_answer' })
  }
  if (formatErrors.length > 0) {
    return emit({
      ok: false,
      stop: 'answer_format_invalid',
      errors: formatErrors.slice(0, 10),
      hint: '退回用户补答（回答字段为空），不得臆造答案',
    }, jsonOut, 2)
  }

  if (answered.length === 0 && !(hoursStale !== null && hoursStale > staleHours)) {
    return emit({
      ok: false,
      stop: 'answers_none',
      matrix: displaySource,
      total_clq: items.length,
      blocking_p0: items.filter(item => item.phase_label === 'SYS.2-P0').length,
      hours_since_generated: hoursStale === null ? null : pyRound(hoursStale, 1),
      stale_hours: staleHours,
      hint: 'Matrix 未作答：向用户复述路径与三阶段分工，等作答后 --goto answer-import 重入',
    }, jsonOut, 3)
  }

  const backoff = openItems.length > 0 && hoursStale !== null && hoursStale > staleHours
  const globalBy = ANSWERED_BY_RE.exec(parsed.text)
  const globalAt = ANSWERED_AT_RE.exec(parsed.text)
  const by = (globalBy === null ? '' : (globalBy[1] ?? ''))
    || (backoff ? 'BACKOFF-48h' : 'unknown')
  const at = (globalAt === null ? '' : (globalAt[1] ?? '')) || now()

  const sourceStem = pathStem(sourceName)
  const outName = `${sourceStem}-answered.md`
  const displayOut = displayJoin(displayDir, outName)
  const outAbs = join(dirAbs, outName)
  const headTemplate = loadSysTemplate(ctx.cwd, 'answered-header.md.tpl')
  const head = headTemplate
    .replaceAll('{{matrix_id}}', sourceStem)
    .replaceAll('{{answered_at}}', at)
    .replaceAll('{{source_matrix}}', displaySource)
    .replaceAll('{{answered}}', String(answered.length))
    .replaceAll('{{open}}', String(openItems.length))
    .replaceAll('{{pending}}', String(backoff ? openItems.length : 0))
  let tail = ''
  if (backoff) {
    const rows = openItems.map(item =>
      `| ${item.clq_id} | ${item.phase_label || '-'} | [CLQ-PENDING] | ${item.title} |`).join('\n')
    const staleText = pyFormatFixed(hoursStale, 1)
    tail = '\n\n## 附录：48h 超时退避清单（[CLQ-PENDING]）\n\n'
      + `> generated_at 距今 ${staleText}h > ${staleHours}h——按退避规则继续：`
      + '涉及值标记 [CLQ-PENDING]，下游质量门降级 YELLOW；answer 到达后重跑本步批量替换。\n\n'
      + '| CLQ | 阶段标签 | 状态 | 标题 |\n|---|---|---|---|\n' + rows + '\n'
  }
  writeFileSync(outAbs, `${head}\n${parsed.text}${tail}`, 'utf8')

  return emit({
    ok: true,
    mode: backoff ? 'backoff' : 'answered',
    source_matrix: displaySource,
    answered_matrix: displayOut,
    answered_count: answered.length,
    open_count: openItems.length,
    pending_backoff: backoff ? openItems.length : 0,
    hours_since_generated: hoursStale === null ? null : pyRound(hoursStale, 1),
    answered_by: by,
    answered_at: at,
  }, jsonOut)
}
