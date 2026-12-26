/**
 * SYS.2 brief-gen gate plus PRD functional-domain greedy batching and
 * sys-briefing.yaml generation.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-analysis/batching-domain-greedy
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  getDefault,
  globPaths,
  isRecord,
  nowStamp,
  pyList,
  pyStr,
  readText,
  toPosix,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const CLOSED_STATUSES = ['answered', 'closed', 'resolved', 'dismissed'] as const
const FC_RE = /\bFC-(\d{2})\b/g
const FC_ID_RE = /\bFC-\d{2}\b/g
const FC_ID_FULL_RE = /^\bFC-\d{2}\b$/
const REQ_F_DOMAIN_RE = /^REQ-F-(\d{2})/
const NFR_CLASSES = ['P', 'H', 'M', 'T', 'R'] as const
const REQ_NFR_RE = /\bREQ-([PHMTR])-(\d{4,})\b/g

/** One worker batch in the briefing pack. */
export interface Batch {
  /** 1-based batch id. */
  batch_id: number
  /** Categories assigned to the batch. */
  assigned_categories: string[]
  /** Requirement entry ids in the batch. */
  entry_ids: string[]
  /** Total entry count. */
  entry_count: number
}

/** Batch integrity assertion outcome. */
export interface BatchIntegrity {
  /** Whether all categories are covered exactly once. */
  ok: boolean
  /** Diagnostic messages. */
  issues: string[]
  /** Structured integrity stats. */
  stats: JsonRecord
}

/** Read spec_id from yxspec.json, defaulting to `unknown`. */
function loadSpecId(configFile: string, cwd: string): string {
  try {
    const parsed: unknown = JSON.parse(readText(resolve(cwd, configFile)))
    if (!isRecord(parsed)) return 'unknown'
    return pyStr(getDefault(parsed, 'spec_id', 'unknown'))
  } catch (_error) {
    // Missing or invalid config falls back to unknown like the original script.
    return 'unknown'
  }
}

/** Resolve the PRD document for a spec id with non-backup fallback. */
function findPrd(prdDir: string, specId: string, cwd: string): string {
  const exact = join(prdDir, `prd-${specId}.md`)
  if (existsSync(resolve(cwd, exact))) return exact
  const candidates = globPaths(join(prdDir, 'prd-*.md'), cwd)
    .filter(file => !file.includes('.bak'))
  return candidates[0] ?? ''
}

/** Count unclosed blocking CLQ entries when the sys matrix and index exist. */
function clqBlocking(
  clqRoot: string,
  stats: JsonRecord,
  issues: string[],
  cwd: string,
): number {
  const matrices = globPaths(join(clqRoot, 'clq_sys', 'clq-sys-matrix-*.md'), cwd)
  stats.clq_matrix = matrices.length > 0 ? 'found' : 'not_found'
  if (matrices.length === 0) return 0
  const indexFiles = globPaths(join(clqRoot, '**', 'clq_index.json'), cwd)
  if (indexFiles.length === 0) return 0
  let items: unknown[] = []
  try {
    const parsed: unknown = JSON.parse(readText(resolve(cwd, indexFiles[0] ?? '')))
    if (isRecord(parsed) && Array.isArray(parsed.items)) items = parsed.items
  } catch (error) {
    issues.push(`CLQ 索引解析异常（警告，不阻塞）: ${errorMessage(error)}`)
    return 0
  }
  const records = items.filter(isRecord)
  stats.clq_blocking_total = records.filter(item => item.severity === 'blocking').length
  return records.filter(item => item.severity === 'blocking'
    && !(typeof item.status === 'string'
      && (CLOSED_STATUSES as readonly string[]).includes(item.status))).length
}

/** Group NFR entries by class in fixed class order. */
function groupNfr(text: string): Record<string, string[]> {
  const groups: Record<string, string[]> = {}
  for (const match of text.matchAll(REQ_NFR_RE)) {
    const cls = match[1] ?? ''
    const rid = match[0]
    const key = `NFR-${cls}`
    const bucket = groups[key]
    if (bucket === undefined) groups[key] = [rid]
    else if (!bucket.includes(rid)) bucket.push(rid)
  }
  const ordered: Record<string, string[]> = {}
  for (const cls of NFR_CLASSES) {
    const key = `NFR-${cls}`
    const bucket = groups[key]
    if (bucket !== undefined) ordered[key] = bucket
  }
  return ordered
}

/** Group entries by REQ-F domain prefix. */
function groupByReqDomain(entries: readonly string[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {}
  for (const rid of entries) {
    const match = REQ_F_DOMAIN_RE.exec(rid)
    if (match !== null) {
      const key = `FC-${match[1] ?? ''}`
      const bucket = groups[key]
      if (bucket === undefined) groups[key] = [rid]
      else bucket.push(rid)
    }
  }
  return groups
}

/** Split entries evenly across category labels as a last-resort grouping. */
function evenSplit(entries: readonly string[], fcs: readonly string[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {}
  const count = fcs.length || 1
  for (let index = 0; index < entries.length; index += 1) {
    const rid = entries[index] ?? ''
    const key = `FC-${fcs[index % count] ?? ''}`
    const bucket = groups[key]
    if (bucket === undefined) groups[key] = [rid]
    else bucket.push(rid)
  }
  return groups
}

/** Extract the PRD §3.1 functional list section text. */
function section31(text: string): string | null {
  const startMatch = /^##\s*3\.1\b/m.exec(text)
  if (startMatch === null) return null
  const start = startMatch.index
  const rest = text.slice(start + 1)
  const next = /^##\s/m.exec(rest)
  return next === null ? text.slice(start) : text.slice(start, start + 1 + next.index)
}

/** Parse PRD entries, FC/NFR groups, and the FC id universe. */
function parsePrdEntries(
  prdFile: string,
  stats: JsonRecord,
  cwd: string,
): { groups: Record<string, string[]>; nfrGroups: Record<string, string[]>; fcIds: string[] } {
  const text = readText(resolve(cwd, prdFile))
  const reqIds = [...text.matchAll(/\bREQ-[FPMHTR]-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*\b/g)]
  stats.req_entry_count = reqIds.length
  const fEntries: string[] = []
  for (const match of text.matchAll(/\b(REQ-F-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*)\b/g)) {
    const rid = match[1] ?? ''
    if (!fEntries.includes(rid)) fEntries.push(rid)
  }
  stats.f_entry_count = fEntries.length
  const fcs = [...new Set([...text.matchAll(FC_RE)].map(match => match[1] ?? ''))].sort()
  stats.category_count = fcs.length
  const sec31Text = section31(text)
  const sec31Ids = sec31Text === null
    ? []
    : [...new Set([...sec31Text.matchAll(FC_ID_RE)].map(match => match[0]))].sort()
  stats.fc_ids_source = sec31Ids.length > 0 ? 'prd-3.1' : 'fallback-fc-and-req-domain'
  const fcSet = new Set(sec31Ids)
  for (const rid of fEntries) {
    const match = REQ_F_DOMAIN_RE.exec(rid)
    if (match !== null) fcSet.add(`FC-${match[1] ?? ''}`)
  }
  const fcIds = [...fcSet].sort()
  stats.fc_ids = fcIds
  let groups = groupByReqDomain(fEntries)
  if (Object.keys(groups).length < 2 && fEntries.length > 1) {
    if (fcs.length > 0) {
      const segs = [...text.matchAll(FC_RE)]
        .map(match => ({ fc: Number.parseInt(match[1] ?? '0', 10), pos: match.index }))
        .sort((left, right) => left.pos - right.pos)
      groups = {}
      for (const rid of fEntries) {
        const pos = text.indexOf(rid)
        let fcNum = segs[0]?.fc ?? 0
        for (const seg of segs) {
          if (seg.pos <= pos) fcNum = seg.fc
          else break
        }
        const key = `FC-${String(fcNum).padStart(2, '0')}`
        const bucket = groups[key]
        if (bucket === undefined) groups[key] = [rid]
        else bucket.push(rid)
      }
    }
    if (Object.keys(groups).length < 2) {
      const labels = fcs.length > 0
        ? fcs
        : Array.from({ length: Math.min(6, Math.max(1, fEntries.length)) }, (_, index) =>
          String(index + 1).padStart(2, '0'))
      groups = evenSplit(fEntries, labels)
    }
  }
  const nfrGroups = groupNfr(text)
  stats.nfr_entry_count = Object.values(nfrGroups).reduce((sum, values) => sum + values.length, 0)
  stats.nfr_category_count = Object.keys(nfrGroups).length
  const nfrCounts: Record<string, number> = {}
  for (const [key, values] of Object.entries(nfrGroups)) nfrCounts[key] = values.length
  stats.nfr_counts = nfrCounts
  return { groups, nfrGroups, fcIds }
}

/** Greedily pack categories into bounded, ratio-balanced batches. */
function greedyBatches(
  groups: Record<string, string[]>,
  categoriesMax: number,
  ratioMax: number,
): Batch[] {
  const items = Object.entries(groups)
    .filter(([, entries]) => entries.length > 0)
    .sort((left, right) => right[1].length - left[1].length)
  const batches: Batch[] = []
  let current: Array<[string, string[]]> = []
  let currentTotal = 0
  const closeBatch = (): void => {
    if (current.length === 0) return
    batches.push({
      batch_id: batches.length + 1,
      assigned_categories: current.map(([key]) => key),
      entry_ids: current.flatMap(([, entries]) => entries),
      entry_count: currentTotal,
    })
    current = []
    currentTotal = 0
  }
  for (const [key, entries] of items) {
    let place: Array<[string, string[]]> | null = null
    if (current.length > 0 && current.length < categoriesMax) {
      const lengths = [currentTotal, entries.length, ...current.map(([, values]) => values.length)]
      const newMin = Math.min(...lengths)
      const newMax = Math.max(...lengths)
      if (currentTotal === 0 || (newMax / Math.max(1, newMin)) <= ratioMax) place = current
    }
    if (place === null) {
      closeBatch()
      current = [[key, entries]]
      currentTotal = entries.length
    } else {
      place.push([key, entries])
      currentTotal += entries.length
    }
  }
  closeBatch()
  return batches
}

/** Assert batch coverage of every PRD category without overlap. */
function assertBatchIntegrity(batches: readonly Batch[], fcIds: readonly string[]): BatchIntegrity {
  const assigned: string[] = []
  const perBatch: Record<string, number[]> = {}
  for (const batch of batches) {
    for (const category of batch.assigned_categories) {
      if (FC_ID_FULL_RE.test(category)) {
        assigned.push(category)
        const bucket = perBatch[category]
        if (bucket === undefined) perBatch[category] = [batch.batch_id]
        else bucket.push(batch.batch_id)
      }
    }
  }
  const union = new Set(assigned)
  const need = new Set(fcIds)
  const missing = [...need].filter(category => !union.has(category)).sort()
  const overlap: Record<string, number[]> = {}
  for (const [category, ids] of Object.entries(perBatch)) {
    const unique = [...new Set(ids)].sort((left, right) => left - right)
    if (unique.length > 1) overlap[category] = unique
  }
  const issues: string[] = []
  if (missing.length > 0) issues.push(`分批缺分类: ${pyList(missing)}`)
  if (Object.keys(overlap).length > 0) issues.push(`分类重复落入两批: ${pyStr(overlap)}`)
  return {
    ok: issues.length === 0,
    issues,
    stats: {
      fc_need: [...need].sort(),
      fc_assigned: [...union].sort(),
      fc_missing: missing,
      fc_overlap: overlap,
    },
  }
}

/** Model-facing description of the SYS.2 brief-gen domain batching operation. */
export const description = 'SYS.2 brief-gen: check upstream PRD/CLQ/binding/review preconditions, '
  + 'greedily batch PRD functional domains, assert batch integrity, and write sys-briefing.yaml.'

/** Operation parameters mirroring the original `batching-domain-greedy.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'yxspec.json path (source of spec_id).',
  },
  prdDir: {
    type: 'string',
    required: true,
    description: 'PRD directory (prd-{spec_id}.md).',
  },
  clqRoot: {
    type: 'string',
    required: true,
    description: 'Clarification output root (clq_sys/ probe).',
  },
  bindingFile: {
    type: 'string',
    required: true,
    description: 'sys-baseline-binding.md path (advisory).',
  },
  parsedIndex: {
    type: 'string',
    required: true,
    description: 'parsed/sys/index.yaml (binding staleness comparison).',
  },
  reviewDir: {
    type: 'string',
    required: true,
    description: 'Upstream review artifact directory (statistics only).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'sys-briefing.yaml output path.',
  },
  categoriesMax: {
    type: 'integer',
    required: true,
    description: 'Maximum categories per batch.',
  },
  ratioMax: {
    type: 'number',
    required: true,
    description: 'Maximum entry-count max/min ratio inside a batch.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Validate upstream inputs, build batches, and write the SYS.2 briefing pack.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const stats: JsonRecord = {}
    const issues: string[] = []

    const specId = loadSpecId(args.specConfig, cwd)
    stats.spec_id = specId

    const prdFile = findPrd(args.prdDir, specId, cwd)
    if (prdFile === '') {
      issues.push('prd-{spec_id}.md 不存在，请先执行 yxspec-prd-analysis（SYS.1 PRD 生成）')
      const result = { ok: false, stats, issues, batches: [] }
      return { exitCode: 1, output: JSON.stringify(result, null, 2), data: result }
    }
    stats.prd_file = basename(prdFile)

    const blocking = clqBlocking(args.clqRoot, stats, issues, cwd)
    if (blocking > 0) {
      issues.push(`存在 ${blocking} 条 blocking CLQ 未关闭（clq_sys），请先走需求澄清`)
    }

    const bindingExists = args.bindingFile.length > 0 && existsSync(resolve(cwd, args.bindingFile))
    if (bindingExists) {
      stats.binding = 'ok'
      if (args.parsedIndex.length > 0
        && existsSync(resolve(cwd, args.parsedIndex))
        && statSync(resolve(cwd, args.parsedIndex)).mtimeMs
          > statSync(resolve(cwd, args.bindingFile)).mtimeMs) {
        stats.binding_stale = true
        issues.push('parsed/sys/index.yaml 比 sys-baseline-binding.md 更新，binding 可能过期'
          + '（advisory WARN，不阻塞；建议重执行澄清 GEN-BINDING）')
      }
    } else {
      stats.binding = 'missing'
      issues.push('sys-baseline-binding.md 不存在，建议执行系统澄清 GEN-BINDING（advisory，不阻塞）')
    }

    const reviewFiles: string[] = []
    for (const pattern of [
      'review-sys_elicitation-*.md',
      'review-prd_analysis-*.md',
      'review-prd-analysis-*.md',
      'review-report-prd-*.md',
    ]) {
      reviewFiles.push(...globPaths(join(args.reviewDir, pattern), cwd)
        .filter(file => !file.includes('.bak')))
    }
    stats.review_found = reviewFiles.length > 0
    stats.review_files = reviewFiles.map(file => basename(file)).sort()

    const ok = !issues.some(issue => issue.includes('blocking CLQ'))
    if (!ok) {
      const result = { ok: false, stats, issues, batches: [] }
      return { exitCode: 1, output: JSON.stringify(result, null, 2), data: result }
    }

    const outPath = resolve(cwd, args.out)
    if (existsSync(outPath)) {
      let head = ''
      try {
        head = readFileSync(outPath, 'utf8').slice(0, 4096)
      } catch (_error) {
        // Unreadable existing output falls through to regeneration.
      }
      if (head.includes(`spec_id: ${specId}`) || head.includes(`spec_id: "${specId}"`)) {
        stats.briefing = 'existing（幂等跳过）'
        const result = { ok: true, stats, issues, batches: [] }
        return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
      }
    }

    const parsedPrd = parsePrdEntries(prdFile, stats, cwd)
    const batches = greedyBatches(parsedPrd.groups, args.categoriesMax, args.ratioMax)
    for (const batch of greedyBatches(parsedPrd.nfrGroups, args.categoriesMax, args.ratioMax)) {
      batch.batch_id = batches.length + 1
      batches.push(batch)
    }
    const integrity = assertBatchIntegrity(batches, parsedPrd.fcIds)
    stats.batch_integrity = integrity.stats
    if (!integrity.ok) {
      issues.push(...integrity.issues)
      const result = { ok: false, stats, issues, batches }
      return { exitCode: 2, output: JSON.stringify(result, null, 2), data: result }
    }
    mkdirSync(dirname(outPath) || '.', { recursive: true })
    const prdRel = toPosix(relative(cwd, resolve(cwd, prdFile)))
    const bindingRel = bindingExists ? toPosix(relative(cwd, resolve(cwd, args.bindingFile))) : ''
    const lines = [
      '---',
      `spec_id: ${specId}`,
      `prd_file: ${prdRel}`,
      `binding_file: ${bindingRel}`,
      `batch_total: ${batches.length}`,
      `generated_at: ${nowStamp()}`,
      '---',
      '',
      '# SYS.2 worker 批次方案（briefing pack）',
      '',
      '| batch_id | assigned_categories | entry_count |',
      '|---|---|---|',
    ]
    for (const batch of batches) {
      lines.push(`| ${batch.batch_id} | ${batch.assigned_categories.join(', ')} | ${batch.entry_count} |`)
    }
    lines.push('', '```yaml', 'batches:')
    for (const batch of batches) {
      lines.push(`  - batch_id: ${batch.batch_id}`)
      lines.push(`    assigned_categories: [${batch.assigned_categories.join(', ')}]`)
      lines.push(`    entry_ids: [${batch.entry_ids.join(', ')}]`)
      lines.push(`    entry_count: ${batch.entry_count}`)
    }
    lines.push('```')
    writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8')

    stats.batch_total = batches.length
    stats.briefing = outPath
    const result = { ok: true, stats, issues, batches }
    return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
  } catch (error) {
    return failureResult({ ok: false, error: errorMessage(error) })
  }
}
