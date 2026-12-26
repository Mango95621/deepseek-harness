/**
 * Generate the SYS CLQ index with three-stage coverage, writeback rows, and pending rows
 * from the solidified answered matrix, and check answered items locate their PRD entries.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/writeback-prd-index
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  pyCharSlice,
  pyRound,
  pyTruthy,
  resolvePath,
  stripChars,
} from '../clarify/yxspec-common.ts'
import { loadSysTemplate } from './templates.ts'

/** Model-facing description of the PRD index writeback. */
export const description = 'Generate clq-index.md from the answered SYS matrix: verify answered '
  + 'items locate their PRD entries, compute stage coverage, and render writeback/pending rows.'

/** Operation parameters mirroring the original `writeback-prd-index.py` CLI flags. */
export const parameters = {
  matrixDir: {
    type: 'string',
    required: true,
    description: 'Directory containing the answered matrix.',
  },
  prdDir: {
    type: 'string',
    required: true,
    description: 'PRD directory containing prd-*.md files.',
  },
  indexOut: {
    type: 'string',
    required: true,
    description: 'clq-index.md output path.',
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
const LABEL_RE = /\[(SYS\.2-P\d|SYS\.3-P\d|IFACE-P\d)\]/
const PENDING_RE = /\[CLQ-PENDING\]/
const PRD_ID_RE_SOURCE = '(?<![\\p{L}\\p{N}_])(?:REQ|NFR|FR|EXT)-[A-Z0-9]+(?:-[A-Z0-9]+)*(?![\\p{L}\\p{N}_])'
const SOURCE_ROW_RE = /\*{0,2}来源\*{0,2}\s*\|?\s*\|?\s*\[?[^\n]*/

/** One parsed row from the answered matrix. */
interface AnsweredItem {
  clq_id: string
  title: string
  answer: string
  phase_label: string
  prd_ids: string[]
  pending: boolean
}

/** Per-stage coverage counters. */
interface StageStats {
  total: number
  answered: number
  open: number
  rate: string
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

/** Count Unicode code points in a string. */
function codePointLength(text: string): number {
  return Array.from(text).length
}

/** Parse answered matrix rows with answer, label, PRD ids, and pending flag. */
function parseAnswered(text: string): AnsweredItem[] {
  const heads = [...text.matchAll(new RegExp(CLQ_HEAD_SOURCE, 'gm'))]
  const items: AnsweredItem[] = []
  for (const [index, head] of heads.entries()) {
    const start = head.index + head[0].length
    const end = index + 1 < heads.length ? (heads[index + 1]?.index ?? text.length) : text.length
    const segment = text.slice(start, end)
    const answerMatch = ANSWER_RE.exec(segment)
    let answer = answerMatch === null ? '' : (answerMatch[1] ?? '').trim()
    if (stripChars(answer, '_—- ') === '') answer = ''
    const labelMatch = LABEL_RE.exec(segment)
    const sourceMatch = SOURCE_ROW_RE.exec(segment)
    const prdPattern = new RegExp(PRD_ID_RE_SOURCE, 'gu')
    const ids = sourceMatch === null
      ? []
      : [...sourceMatch[0].matchAll(prdPattern)].map(match => match[0])
    const clqId = head[1] ?? ''
    items.push({
      clq_id: clqId,
      title: (head[2] ?? '').trim(),
      answer,
      phase_label: labelMatch === null ? '' : (labelMatch[1] ?? ''),
      prd_ids: ids.filter(id => id !== clqId).slice(0, 3),
      pending: PENDING_RE.test(segment) && !answer,
    })
  }
  return items
}

/** Derive the stage name from a phase label. */
function stageOf(label: string): string {
  if (!label) return 'SYS.2'
  return label.split('-')[0] ?? ''
}

/** Fallback empty coverage record for a stage. */
function emptyStage(): StageStats {
  return { total: 0, answered: 0, open: 0, rate: '—' }
}

/**
 * Generate the CLQ index and verify answered items locate their PRD entries.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  const displayDir = displayPath(args.matrixDir)
  const dirAbs = resolvePath(ctx.cwd, args.matrixDir)
  if (!isDir(dirAbs)) {
    return emit({ ok: false, error: `matrix_dir_missing: ${displayDir}` }, jsonOut, 2)
  }
  const answeredFiles = readdirSync(dirAbs)
    .filter(name => matchesStarPattern(name, 'clq-sys-matrix-', '-answered.md'))
    .sort(compareStrings)
  if (answeredFiles.length === 0) {
    return emit({
      ok: false,
      error: 'answered_matrix_missing',
      hint: '先跑 answer-import 固化作答（--goto answer-import）',
    }, jsonOut, 2)
  }
  const sourceName = answeredFiles.at(-1) ?? ''
  const displaySource = displayJoin(displayDir, sourceName)
  const text = readFileSync(join(dirAbs, sourceName), 'utf8')
  const items = parseAnswered(text)
  if (items.length === 0) {
    return emit({ ok: false, error: `answered_matrix_unparsable: ${displaySource}` }, jsonOut, 2)
  }

  const prdAbs = resolvePath(ctx.cwd, args.prdDir)
  let prdText = ''
  if (isDir(prdAbs)) {
    const prdNames = readdirSync(prdAbs)
      .filter(name => matchesStarPattern(name, 'prd-', '.md'))
      .sort(compareStrings)
    for (const name of prdNames) {
      prdText += readFileSync(join(prdAbs, name), 'utf8')
    }
  }
  const unmatched = items
    .filter(item =>
      item.answer !== ''
      && item.prd_ids.length > 0
      && prdText !== ''
      && !item.prd_ids.some(id => prdText.includes(id)))
    .map(item => item.clq_id)
  if (unmatched.length > 0) {
    return emit({
      ok: false,
      stop: 'writeback_unmatched',
      unmatched: unmatched.slice(0, 20),
      hint: '已答条目 derived_from 在 PRD 中定位不到：对账 PRD 结构或条目引用后重跑本步',
    }, jsonOut, 3)
  }

  const stages = new Map<string, StageStats>()
  for (const item of items) {
    const stage = stageOf(item.phase_label)
    let stats = stages.get(stage)
    if (stats === undefined) {
      stats = emptyStage()
      stages.set(stage, stats)
    }
    stats.total += 1
    if (item.answer !== '') stats.answered += 1
  }
  for (const stats of stages.values()) {
    stats.open = stats.total - stats.answered
    stats.rate = stats.total > 0
      ? `${String(pyRound((stats.answered / stats.total) * 100, 0))}%`
      : '—'
  }

  const rows: string[] = []
  for (const item of items) {
    if (item.answer === '') continue
    const summary = pyCharSlice(item.answer, 40) + (codePointLength(item.answer) > 40 ? '…' : '')
    const target = item.prd_ids.length > 0
      ? item.prd_ids.join(', ')
      : '（PRD 级决策，无单条目锚点）'
    rows.push(`| ${item.clq_id} | ${summary} | ${target} | written |`)
  }
  const pendingRows = items
    .filter(item => item.pending)
    .map(item => `| ${item.clq_id} | ${item.phase_label || '-'} | ${item.title} |`)

  let rendered = loadSysTemplate(ctx.cwd, 'clq-index.md.tpl')
  const replacements: Array<[string, string]> = [
    ['{{matrix_id}}', pathStem(sourceName).replaceAll('-answered', '')],
    ['{{generated_at}}', now()],
    ['{{source_matrix}}', displaySource],
    ['{{total}}', String(items.length)],
    ['{{answered}}', String(items.filter(item => item.answer !== '').length)],
    ['{{open}}', String(items.filter(item => item.answer === '').length)],
    ['{{pending}}', String(pendingRows.length)],
    ['{{writeback_rows}}', rows.join('\n') || '_（无已答条目）_'],
    ['{{pending_rows}}', pendingRows.join('\n') || '_（无 pending 项）_'],
  ]
  for (const [key, value] of replacements) rendered = rendered.replaceAll(key, value)
  for (const stage of ['SYS.2', 'SYS.3', 'IFACE']) {
    const stats = stages.get(stage) ?? emptyStage()
    const variable = stage.replaceAll('.', '').toLowerCase()
    rendered = rendered.replaceAll(`{{${variable}_total}}`, String(stats.total))
    rendered = rendered.replaceAll(`{{${variable}_answered}}`, String(stats.answered))
    rendered = rendered.replaceAll(`{{${variable}_open}}`, String(stats.open))
    rendered = rendered.replaceAll(`{{${variable}_rate}}`, stats.rate)
  }

  const displayOut = displayPath(args.indexOut)
  const outAbs = resolvePath(ctx.cwd, args.indexOut)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, rendered, 'utf8')
  const answeredCount = items.filter(item => pyTruthy(item.answer)).length
  return emit({
    ok: true,
    source_matrix: displaySource,
    clq_index_md: displayOut,
    total: items.length,
    answered: answeredCount,
    pending: pendingRows.length,
    coverage: {
      'SYS.2': stages.get('SYS.2') ?? emptyStage(),
      'SYS.3': stages.get('SYS.3') ?? emptyStage(),
      IFACE: stages.get('IFACE') ?? emptyStage(),
    },
  }, jsonOut)
}
