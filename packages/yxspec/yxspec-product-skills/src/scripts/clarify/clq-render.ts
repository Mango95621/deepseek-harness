/**
 * Render CLQ answer templates and the global CLQ index, and parse template answer lines.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/clq-render
 */

import { existsSync, readFileSync } from 'node:fs'
import { formatTemplate, now, pyCharSlice, pyStr, pyTruthy, sortedStrings } from './yxspec-common.ts'
import type { ClqItem } from './clq-io.ts'

/** Severity counts used by the index renderer. */
export interface SeveritySummary {
  /** Number of blocking CLQs. */
  blocking: number
  /** Number of important CLQs. */
  important: number
  /** Number of minor CLQs. */
  minor: number
}

/** Template answer placeholder prefix. */
export const PLACEHOLDER_RE = /^[（(]留空=接受默认[^）)]*[）)][:：]\s*/

const ANSWER_LINE_SOURCE = '(?:^|\\n)[ \\t]*-[ \\t]*\\*\\*answer\\*\\*[ \\t]*(?:[（(][^）)\\n]*[）)])?[ \\t]*[:：]?[ \\t]*([^\\n]*)'
const DEFAULT_QUESTION_RE = /[-—]\s*默认推荐\s*[:：]\s*(.+?)(?:\n|$)/
const BARE_DEFAULT_RE = /默认推荐\s*[:：]\s*(.+?)(?:\n|$)/

/** Read a record field in Python f-string style (`""` when the key is absent). */
function fieldText(item: ClqItem, key: string): string {
  const value = item[key]
  return value === undefined ? '' : pyStr(value)
}

/** Read a record field using Python truthiness and a fallback. */
function truthyText(item: ClqItem, key: string, fallback: string): string {
  const value = item[key]
  return pyTruthy(value) ? pyStr(value) : fallback
}

/**
 * Extract the trailing `默认推荐: ...` default answer from a suggested question.
 * @param question - suggested question text.
 * @returns the default value string, or an empty string.
 */
export function extractDefault(question: string): string {
  if (!question) return ''
  const dashed = DEFAULT_QUESTION_RE.exec(question)
  if (dashed !== null) return (dashed[1] ?? '').trim()
  const bare = BARE_DEFAULT_RE.exec(question)
  if (bare !== null) return (bare[1] ?? '').trim()
  return ''
}

/**
 * Strip a template placeholder prefix from an answer: a placeholder-only value is empty,
 * a value with a placeholder prefix keeps the remaining answer, everything else is unchanged.
 * @param answer - raw answer text.
 * @returns the cleaned answer.
 */
export function stripPlaceholder(answer: string): string {
  if (answer) {
    const full = PLACEHOLDER_RE.exec(answer)
    if (full !== null && full[0].length === answer.length) return ''
    return answer.replace(PLACEHOLDER_RE, '').trim()
  }
  return ''
}

/**
 * Find the first `**answer**` line in a batch template body and return its answer text.
 * @param text - batch template or item body text.
 * @returns the raw captured answer line, or null when absent.
 */
export function findAnswerLine(text: string): string | null {
  const match = new RegExp(ANSWER_LINE_SOURCE).exec(text)
  return match === null ? null : (match[1] ?? '')
}

/**
 * Whether a batch file already contains a non-placeholder answer line.
 * @param path - batch template file path.
 * @returns true when the file exists and has a real answer.
 */
export function batchHasAnswer(path: string): boolean {
  if (!existsSync(path)) return false
  const text = readFileSync(path, 'utf8')
  const pattern = new RegExp(ANSWER_LINE_SOURCE, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const answer = (match[1] ?? '').trim()
    if (stripPlaceholder(answer)) return true
  }
  return false
}

/**
 * Render one CLQ block for a batch answer template.
 * @param item - CLQ item.
 * @returns the rendered Markdown block.
 */
export function renderClqBlock(item: ClqItem): string {
  const defaultText = truthyText(item, 'default', '(暂无推荐)')
  const status = item['status'] === undefined ? 'open' : pyStr(item['status'])
  const answer = fieldText(item, 'answer')
  const confidence = fieldText(item, 'answer_confidence')
  const answeredBy = fieldText(item, 'answered_by')

  const bullets = (answerLine: string, confidenceLine: string): string =>
    `- **来源**：\`${fieldText(item, 'source_path')}\` (${fieldText(item, 'line_hint')})\n`
    + `- **追溯**：${fieldText(item, 'derived_from')} / ${fieldText(item, 'local_id')}\n`
    + `- **描述**：${fieldText(item, 'description')}\n`
    + `- **影响**：${fieldText(item, 'impact')}\n`
    + `- **提问对象**：${fieldText(item, 'audience')}\n`
    + `- **问题**：${truthyText(item, 'suggested_question', '(待补)')}\n`
    + `- **default**: ${defaultText}\n`
    + `${answerLine}\n${confidenceLine}`

  const title = `## ${fieldText(item, 'clq_id')}  [${fieldText(item, 'severity')}]  [${fieldText(item, 'category')}]`
  if (status === 'answered') {
    let marker = '✅ 已回答'
    if (confidence === 'default_accepted') marker += '（接受默认）'
    else if (confidence === 'batch_code_wins') marker += '（编排器批量应答 — 以代码为准）'
    return `${title}  ${marker}\n\n`
      + bullets(
        `- **answer** (留空=接受默认, skip=跳过, deferred=推迟): ${answer}`,
        `- **confidence**: ${confidence}\n- **answered_by**: ${answeredBy}`,
      )
  }
  if (status === 'skipped' || status === 'deferred') {
    const marker = status === 'skipped' ? '⏭ 已跳过' : '⏸ 推迟'
    return `${title}  ${marker}\n\n`
      + bullets(
        `- **answer** (留空=接受默认, skip=跳过, deferred=推迟): ${status}`,
        '- **confidence**: \n',
      )
  }
  return `${title}\n\n`
    + bullets(
      '- **answer** (留空=接受默认, skip=跳过, deferred=推迟): ',
      '- **confidence**: \n',
    )
}

/**
 * Render a bucket batch template from its CLQ items, grouped by severity.
 * @param template - batch template text.
 * @param bucketId - bucket id.
 * @param clqs - CLQ items in the bucket.
 * @returns the rendered batch Markdown.
 */
export function renderBatch(template: string, bucketId: string, clqs: readonly ClqItem[]): string {
  const bySeverity: Record<string, ClqItem[]> = { blocking: [], important: [], minor: [] }
  const sorted = [...clqs].sort((left, right) => {
    const a = fieldText(left, 'clq_id')
    const b = fieldText(right, 'clq_id')
    return a < b ? -1 : a > b ? 1 : 0
  })
  for (const item of sorted) {
    const severity = fieldText(item, 'severity')
    const bucket = bySeverity[severity]
    if (bucket === undefined) bySeverity[severity] = [item]
    else bucket.push(item)
  }
  const renderSection = (items: readonly ClqItem[] | undefined): string => {
    if (items === undefined || items.length === 0) return '_本段无条目。_\n'
    return items.map(renderClqBlock).join('\n')
  }
  return formatTemplate(template, {
    bucket_id: bucketId,
    clq_count: String(clqs.length),
    blocking_count: String(bySeverity['blocking']?.length ?? 0),
    important_count: String(bySeverity['important']?.length ?? 0),
    minor_count: String(bySeverity['minor']?.length ?? 0),
    generated_at: now(),
    blocking_blocks: renderSection(bySeverity['blocking']),
    important_blocks: renderSection(bySeverity['important']),
    minor_blocks: renderSection(bySeverity['minor']),
  })
}

/**
 * Render the global CLQ index Markdown body into its template.
 * @param template - index template text.
 * @param items - all CLQ items.
 * @param summary - severity counts.
 * @param byBucket - CLQ items grouped by bucket id.
 * @param batchFiles - batch file paths for the bucket table.
 * @param injectRun - stepper command path shown in the recovery instructions.
 * @returns the rendered index Markdown.
 */
export function renderIndex(
  template: string,
  items: readonly ClqItem[],
  summary: SeveritySummary,
  byBucket: Readonly<Record<string, readonly ClqItem[]>>,
  batchFiles: readonly string[],
  injectRun: string,
): string {
  const answered = items.filter(item => item['status'] === 'answered').length
  const openTotal = items.filter(item => item['status'] === 'open').length
  const skipped = items.filter(item => item['status'] === 'skipped').length
  const deferred = items.filter(item => item['status'] === 'deferred').length
  const openBlocking = items.filter(
    item => item['severity'] === 'blocking' && item['status'] === 'open',
  ).length

  const lines: string[] = []
  lines.push('')
  lines.push('## 总体统计')
  lines.push('')
  lines.push('| 指标 | 值 |')
  lines.push('|---|---|')
  lines.push(`| 总 CLQ 条数 | ${items.length} |`)
  lines.push(`| blocking | ${summary.blocking} |`)
  lines.push(`| important | ${summary.important} |`)
  lines.push(`| minor | ${summary.minor} |`)
  lines.push(`| 覆盖桶数 | ${Object.keys(byBucket).length} |`)
  lines.push(`| 答题批次文件数 | ${batchFiles.length} |`)
  lines.push('')
  lines.push('## 应答状态')
  lines.push('')
  lines.push('| 状态 | 数量 |')
  lines.push('|---|---|')
  lines.push(`| ✅ 已回答 (answered) | ${answered} |`)
  lines.push(`| ⬜ 待回答 (open) | ${openTotal} |`)
  lines.push(`| ⏭ 已跳过 (skipped) | ${skipped} |`)
  lines.push(`| ⏸ 推迟 (deferred) | ${deferred} |`)
  lines.push(`| ⚠ blocking 待回答 | ${openBlocking} |`)
  lines.push('')
  lines.push('## 按桶拆分（答题批次）')
  lines.push('')
  lines.push('> blocking/important/minor 列分子=待答(open)、分母=该 severity 总数；批次状态：✅ 已全部处理 / ◐ 部分待答 / ⬜ 全部待答')
  lines.push('')
  lines.push('| bucket_id | CLQ 总数 | 已答 | 待答 | blocking 待答 | important 待答 | minor 待答 | 批次状态 | 批次文件 |')
  lines.push('|---|---|---|---|---|---|---|---|---|')
  for (const bucketId of sortedStrings(Object.keys(byBucket))) {
    const clqs = byBucket[bucketId] ?? []
    const total = clqs.length
    const bTotal = clqs.filter(c => c['severity'] === 'blocking').length
    const iTotal = clqs.filter(c => c['severity'] === 'important').length
    const mTotal = clqs.filter(c => c['severity'] === 'minor').length
    const bOpen = clqs.filter(c => c['severity'] === 'blocking' && c['status'] === 'open').length
    const iOpen = clqs.filter(c => c['severity'] === 'important' && c['status'] === 'open').length
    const mOpen = clqs.filter(c => c['severity'] === 'minor' && c['status'] === 'open').length
    const bucketAnswered = clqs.filter(c => c['status'] === 'answered').length
    const bucketOpen = clqs.filter(c => c['status'] === 'open').length
    let badge: string
    if (bucketOpen === 0) badge = '✅'
    else if (bucketAnswered === 0) badge = '⬜'
    else badge = '◐'
    const fp = `batches/clq-batch-${bucketId.toLowerCase()}.md`
    lines.push(
      `| ${bucketId} | ${total} | ${bucketAnswered} | ${bucketOpen} | `
      + `${bOpen}/${bTotal} | ${iOpen}/${iTotal} | ${mOpen}/${mTotal} | `
      + `${badge} | [${fp}](./${fp}) |`,
    )
  }
  lines.push('')
  lines.push('## Blocking 项速览（仍待回答前 20 条）')
  lines.push('')
  lines.push('| CLQ-ID | bucket | 来源 | 问题摘要 |')
  lines.push('|---|---|---|---|')
  const openBlockingItems = items.filter(
    item => item['severity'] === 'blocking' && item['status'] === 'open',
  )
  if (openBlockingItems.length > 0) {
    for (const item of openBlockingItems.slice(0, 20)) {
      const rawDesc = pyTruthy(item['suggested_question'])
        ? pyStr(item['suggested_question'])
        : fieldText(item, 'description')
      const desc = pyCharSlice(rawDesc.replaceAll('\n', ' ').replaceAll('|', '／'), 80)
      const sourcePath = fieldText(item, 'source_path')
      const src = pyCharSlice(sourcePath.split('/').at(-1) ?? '', 40)
      lines.push(`| ${fieldText(item, 'clq_id')} | ${fieldText(item, 'bucket_id')} | ${src} | ${desc} |`)
    }
  } else {
    lines.push('| _所有 blocking 项已处理_ | | | |')
  }
  lines.push('')
  lines.push('## 使用说明')
  lines.push('')
  lines.push('1. 优先打开"批次状态 ⬜ 或 ◐"的桶（仍有 open 项需要决策）')
  lines.push('2. 已标 ✅ 的桶里 CLQ 会显示"✅ 已回答（编排器批量应答 — 以代码为准）"，无需重答')
  lines.push('3. open 项可三种填法：')
  lines.push('   - `answer:` 留空 → 自动接受 default 推荐值（confidence=default_accepted）')
  lines.push('   - `answer: <自定义文字>` → 覆盖默认')
  lines.push('   - `answer: skip` / `deferred` → 跳过 / 推迟')
  lines.push(`4. 收齐后重入 clarify 命令回收段：\`python3 ${injectRun} --stage clarify --goto clq-import\``)
  lines.push('')
  const derived = new Set<string>()
  for (const item of items) {
    if (pyTruthy(item['derived_from'])) derived.add(pyStr(item['derived_from']))
  }
  const ambCount = derived.size > 0 ? derived.size : items.length
  return formatTemplate(template, {
    generated_at: now(),
    total: String(items.length),
    amb_count: String(ambCount),
    blocking: String(summary.blocking),
    important: String(summary.important),
    minor: String(summary.minor),
    body: lines.join('\n'),
  })
}
