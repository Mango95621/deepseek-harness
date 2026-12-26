/**
 * Deterministic SYS.3 quality-gate subset checks: data-source binding, section
 * structure, cost words, TBD markers, estimated-value tags, and SR allocation coverage.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-arch/aq-verify
 */

import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { globPaths, pyList, readText, splitLines } from './helpers.ts'

/** Cost-related words checked by AQ-22. */
export const COST_WORDS = ['¥', '$', '成本', '单价', '报价', '供应商'] as const
/** Declaration or negation markers exempted from AQ-22 cost hits. */
export const COST_DECL_MARKERS = ['成本声明', '不含', '不写', '不列出', '不出现', '零出现', '禁止', '不落', 'AQ-22'] as const
/** Upstream SR trace row prefix exempted from AQ-22 cost hits. */
export const COST_TRACE_ROW_RE = /^\|\s*SYS-[A-Z]{1,3}-\d{4,6}\s*\|/
/** Real monetary amounts that are never exempted from AQ-22. */
export const COST_FIGURE_RE = /[¥$]\s*\d|\d+(?:\.\d+)?\s*(?:元|万元|块|RMB|USD)/
/** SR identifier pattern (`SYS-{CLASS}-{NNNN}`). */
export const SR_ID_RE = 'SYS-[A-Z]{1,3}-\\d{4,6}\\b'
/** Required SYS.3 architecture section headings for AQ-21. */
export const REQUIRED_SECTIONS = ['1. 文档目的与范围', '2. 硬件原理框图', '3. 子系统划分',
  '4. 硬件架构', '5. 系统接口设计', '6. 运行模式与状态机',
  '7. 需求分配矩阵', '8. 变更历史'] as const
/** Legacy ADR words forbidden by AQ-21. */
export const ADR_WORDS = ['ADR', '架构决策记录'] as const

/** One deterministic AQ check result. */
export interface AqCheck {
  /** Check identifier (`AQ-00`, `AQ-21`, ...). */
  id: string
  /** Severity (`blocking` or `advisory`). */
  severity: 'blocking' | 'advisory'
  /** Whether the check passed. */
  pass: boolean
  /** Human-readable detail line. */
  detail: string
}

/** Optional inputs accepted by {@link runChecks}. */
export interface AqVerifyOptions {
  /** SYS-AQ rules file path (accepted for signature parity). */
  aqRules?: string
  /** BASELINE-BINDING file path checked by AQ-00. */
  binding?: string
  /** sys-req directory checked by AQ-18. */
  sysReqDir?: string
  /** CLQ Matrix directory checked by AQ-23. */
  clqDir?: string
}

/** Escape a literal for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Count matches of a pattern in a text. */
function countMatches(pattern: RegExp, text: string): number {
  return [...text.matchAll(pattern)].length
}

/** Latest non-backup sys-req file's SR count, or null when absent/empty. */
function srTotal(sysReqDir: string): number | null {
  const hits = globPaths(join(sysReqDir, 'sys-req-*.md'))
    .filter(file => !file.includes('.bak'))
    .sort()
  const latest = hits.at(-1)
  if (latest === undefined) return null
  const text = readText(latest)
  let count = countMatches(new RegExp(`^####\\s*${SR_ID_RE}`, 'gm'), text)
  if (count === 0) count = countMatches(new RegExp(`^\\|\\s*${SR_ID_RE}`, 'gm'), text)
  return count === 0 ? null : count
}

/** Find AQ-22 cost hits, exempting declarations and upstream trace rows. */
function costHits(archText: string): string[] {
  const hits: string[] = []
  const lines = splitLines(archText)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (!COST_WORDS.some(word => line.includes(word))) continue
    if (COST_FIGURE_RE.test(line)) {
      hits.push(`L${index + 1}(金额)`)
      continue
    }
    if (COST_DECL_MARKERS.some(marker => line.includes(marker))) continue
    if (COST_TRACE_ROW_RE.test(line)) continue
    hits.push(`L${index + 1}`)
  }
  return hits
}

/**
 * Run the deterministic SYS.3 AQ check subset against an architecture document.
 * @param archDoc - architecture document path (accepted for signature parity).
 * @param archText - architecture document text.
 * @param options - binding, sys-req, and CLQ input locations.
 * @returns ordered check results.
 */
export function runChecks(
  archDoc: string,
  archText: string,
  options: AqVerifyOptions = {},
): AqCheck[] {
  void archDoc
  const aqRules = options.aqRules ?? ''
  void aqRules
  const binding = options.binding ?? ''
  const sysReqDir = options.sysReqDir ?? ''
  const clqDir = options.clqDir ?? ''
  const checks: AqCheck[] = []

  const bindingOk = binding.length > 0 && existsSync(binding)
  checks.push({
    id: 'AQ-00',
    severity: 'advisory',
    pass: bindingOk,
    detail: bindingOk
      ? 'BASELINE-BINDING 存在'
      : 'Binding 缺失 [BINDING-MISSING]——建议补 binding 或 baselines/ 协议文档',
  })

  const heads = new Set(
    [...archText.matchAll(/^#{1,3}\s*([^\n]+)/gm)].map(match => (match[1] ?? '').trim()),
  )
  const missingSecs = REQUIRED_SECTIONS.filter(section => ![...heads].some(head => head.includes(section)))
  const adrHits = ADR_WORDS.filter(word =>
    new RegExp(`^#+\\s*.*${escapeRegExp(word)}`, 'm').test(archText))
  const ok21 = missingSecs.length === 0 && adrHits.length === 0
  const detail21 = ok21
    ? '§1~§8 章节齐备，无 ADR 残留'
    : `缺章节 ${pyList(missingSecs)}${adrHits.length > 0 ? `；ADR 残留 ${pyList(adrHits)}` : ''}`
  checks.push({ id: 'AQ-21', severity: 'blocking', pass: ok21, detail: detail21 })

  const cost = costHits(archText)
  checks.push({
    id: 'AQ-22',
    severity: 'blocking',
    pass: cost.length === 0,
    detail: cost.length === 0
      ? '无成本/单价关键词（豁免成本声明行/否定式声明）'
      : `命中成本词: ${pyList(cost)}`,
  })

  const estimated = countMatches(/（估计）|\(估计\)/g, archText)
  checks.push({
    id: 'AQ-28',
    severity: 'blocking',
    pass: estimated === 0,
    detail: `(估计) 计数 = ${estimated}（要求 0；无源数值应标 [TBD]）`,
  })

  const tbdCount = countMatches(/\[TBD-HUMAN-REVIEW\]/g, archText)
  let clqUnanswered: number | null = null
  if (clqDir.length > 0) {
    const files = globPaths(join(clqDir, 'clq-sys-matrix-*.md'))
      .filter(file => !file.includes('.bak'))
      .sort()
    const answered = files.filter(file => basename(file).toLowerCase().includes('-answered'))
    const candidates = answered.length > 0 ? answered : (files.length > 0 ? files : [''])
    const picked = candidates.at(-1) ?? ''
    if (picked.length > 0) {
      const text = readText(picked)
      const total = countMatches(/^###\s*CLQ-/gm, text)
      const answerMatch = /^answer_status:\s*\n\s*answered\s*[:：]\s*(\d+)/m.exec(text)
      const answeredCount = answerMatch !== null
        ? Number.parseInt(answerMatch[1] ?? '0', 10)
        : countMatches(/^\s*\**回答\**\s*[:：]/gim, text)
      clqUnanswered = Math.max(total - answeredCount, 0)
    }
  }
  let ok23 = true
  let detail23 = `[TBD-HUMAN-REVIEW] 标注 ${tbdCount} 处`
  if (clqUnanswered !== null && clqUnanswered !== 0) {
    ok23 = tbdCount > 0 || clqUnanswered === 0
    detail23 += `；CLQ 未回答 ${clqUnanswered} 项（>0 时文档须有 TBD 标注）`
  }
  checks.push({ id: 'AQ-23', severity: 'advisory', pass: ok23, detail: detail23 })

  const totalSr = sysReqDir.length > 0 ? srTotal(sysReqDir) : null
  let detail18 = 'sys-req 缺失，跳过覆盖率比对（上游门禁应已拦截）'
  let ok18 = true
  if (totalSr !== null && totalSr !== 0) {
    const alloc = countMatches(new RegExp(`^\\|\\s*${SR_ID_RE}\\s*\\|`, 'gm'), archText)
    ok18 = alloc >= totalSr
    detail18 = `sys-req SR=${totalSr}，分配明细行=${alloc}${ok18 ? '' : '（覆盖率 <100%，AQ-18 blocking）'}`
  }
  checks.push({ id: 'AQ-18', severity: 'blocking', pass: ok18, detail: detail18 })

  return checks
}
