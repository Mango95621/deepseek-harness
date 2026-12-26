/**
 * SYS.3 brief-gen consolidated strategy: upstream gate, binding staleness check,
 * input inventory, and Worker briefing-pack generation.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-arch/brief-consolidated
 */

import { existsSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  findAnchorTemplate,
  getDefault,
  globPaths,
  isFile,
  isRecord,
  nowStamp,
  pyList,
  pyRepr,
  pyStr,
  readSpecIdConfig,
  readText,
  toPosix,
  writeText,
} from './helpers.ts'
import type { JsonRecord } from './helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Human sign-off file suffix. */
export const SIGNOFF_SUFFIX = '-signoff.md'
/** Blocking CLQ closed status words. */
export const CLQ_CLOSED_WORDS = ['answered', 'closed', 'resolved', 'dismissed', 'skipped'] as const
/** Briefing-pack frontmatter field names. */
export const BRIEF_FIELDS = ['spec_id', 'generated_at', 'worker_role', 'inputs', 'binding_warning', 'retry_note'] as const

const DEFAULT_PASSED_WORDS = 'passed,approved,conditional,通过,通过（带条件）,附条件'
const DEFAULT_BLOCKING_WORDS = 'rejected,blocked,驳回,不通过'

/** CLQ Matrix inventory stats. */
export interface ClqStats {
  /** `found` or `not_found`. */
  clq_matrix: string
  /** Selected matrix file basename. */
  clq_matrix_file: string
  /** Whether an answered variant was selected. */
  clq_answered_variant: boolean
  /** Number of candidate matrix files. */
  clq_total_files: number
  /** Total CLQ item count when a matrix exists. */
  clq_items_total?: number
  /** Answered CLQ item count when a matrix exists. */
  clq_items_answered?: number
}

/** SR inventory stats. */
export interface SrStats {
  /** Total SR headings/rows. */
  sr_total: number
  /** SR count grouped by class prefix. */
  sr_types: Record<string, number>
}

/** Whether a display path names an existing path relative to the workspace. */
function existsPath(display: string, cwd: string): boolean {
  return display.length > 0 && existsSync(resolve(cwd, display))
}

/** Resolve the sys-req document for a spec id with sorted fallback notes. */
function resolveSysReq(
  specId: string,
  sysReqDir: string,
  cwd: string,
): { file: string | null; notes: string[] } {
  const exact = join(sysReqDir, `sys-req-${pyStr(specId)}.md`)
  if (existsPath(exact, cwd)) return { file: exact, notes: [] }
  const hits = globPaths(join(sysReqDir, 'sys-req-*.md'), cwd)
    .filter(file => !file.includes('.bak'))
    .sort()
  if (hits.length === 1) {
    return {
      file: hits[0] ?? null,
      notes: [`spec_id=${pyStr(specId)} 未精确命中 sys-req，目录唯一匹配回退: ${basename(hits[0] ?? '')}`],
    }
  }
  if (hits.length > 1) {
    const latest = hits.at(-1) ?? ''
    return {
      file: latest,
      notes: [`sys-req 多候选（${hits.length}），取最新: ${basename(latest)}——请核对 spec_id`],
    }
  }
  return { file: null, notes: [] }
}

/** Determine the upstream review verdict from the latest review report. */
function reviewVerdict(
  reviewFiles: readonly string[],
  passedWords: readonly string[],
  blockingWords: readonly string[],
  cwd: string,
): { ok: boolean; verdict: string; issues: string[] } {
  if (reviewFiles.length === 0) return { ok: true, verdict: 'skipped', issues: [] }
  const signoffs = reviewFiles.filter(file => basename(file).endsWith(SIGNOFF_SUFFIX))
  const candidates = (signoffs.length > 0 ? signoffs : [...reviewFiles]).sort()
  const latest = candidates.at(-1) ?? ''
  const text = readText(resolve(cwd, latest))
  const match = /^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)/m.exec(text)
    ?? /^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**/m.exec(text)
  const verdict = (match?.[1] ?? 'unknown').trim().toLowerCase()
  for (const word of blockingWords) {
    if (word.toLowerCase() === verdict) {
      return {
        ok: false,
        verdict,
        issues: [`审查 verdict 命中阻塞判定 ${pyRepr(word)}: ${basename(latest)}`],
      }
    }
  }
  if (verdict !== 'unknown' && !passedWords.some(word => verdict.includes(word.toLowerCase()))) {
    return {
      ok: false,
      verdict,
      issues: [`审查 verdict=${pyRepr(verdict)} 不在通过词表: ${basename(latest)}`],
    }
  }
  return { ok: true, verdict: verdict || 'passed', issues: [] }
}

/** Inventory CLQ matrix files and answer counts. */
function clqStats(clqDir: string, cwd: string): ClqStats {
  const files = globPaths(join(clqDir, 'clq-sys-matrix-*.md'), cwd)
    .filter(file => !file.includes('.bak'))
    .sort()
  const answered = files.filter(file => basename(file).toLowerCase().includes('-answered'))
  const picked = answered.length > 0
    ? answered.at(-1) ?? null
    : (files.length > 0 ? files.at(-1) ?? null : null)
  const stats: ClqStats = {
    clq_matrix: picked !== null ? 'found' : 'not_found',
    clq_matrix_file: picked !== null ? basename(picked) : '',
    clq_answered_variant: answered.length > 0,
    clq_total_files: files.length,
  }
  if (picked !== null) {
    const text = readText(resolve(cwd, picked))
    stats.clq_items_total = [...text.matchAll(/^###\s*CLQ-/gm)].length
    const match = /^answer_status:\s*\n\s*answered\s*[:：]\s*(\d+)/m.exec(text)
    const answeredCount = match !== null
      ? Number.parseInt(match[1] ?? '0', 10)
      : [...text.matchAll(/^\s*\**回答\**\s*[:：]/gim)].length
    stats.clq_items_answered = answeredCount
  }
  return stats
}

/** Run the upstream gate mode. */
function cmdGate(
  cwd: string,
  specConfig: string,
  sysReqDir: string,
  clqDir: string,
  binding: string,
  reviewGlobs: readonly string[],
  passedWords: readonly string[],
  blockingWords: readonly string[],
): { result: JsonRecord; rc: number } {
  const stats: JsonRecord = {}
  const issues: string[] = []
  const result: JsonRecord = { ok: true, stats, issues }
  let specId: unknown = 'unknown'
  try {
    const parsed: unknown = JSON.parse(readText(resolve(cwd, specConfig)))
    if (isRecord(parsed)) specId = getDefault(parsed, 'spec_id', 'unknown')
  } catch (error) {
    issues.push(`yxspec.json 读取失败（按 unknown 兜底，禁止臆造）: ${errorMessage(error)}`)
  }
  stats.spec_id = specId

  const { file: sysReq, notes } = resolveSysReq(pyStr(specId), sysReqDir, cwd)
  issues.push(...notes)
  if (sysReq === null) {
    result.ok = false
    issues.push('sys-req-{spec_id}.md 不存在，请先执行上游 SYS.2（yxspec:sys-analysis）')
    return { result, rc: 1 }
  }
  stats.sys_req = basename(sysReq)

  const reviewFiles: string[] = []
  for (const pattern of reviewGlobs) {
    reviewFiles.push(...globPaths(pattern, cwd).filter(file => !file.includes('.bak')))
  }
  const verdictResult = reviewVerdict(reviewFiles, passedWords, blockingWords, cwd)
  stats.review_verdict = verdictResult.verdict
  stats.review_found = reviewFiles.length > 0
  issues.push(...verdictResult.issues)
  if (!verdictResult.ok) {
    result.ok = false
    return { result, rc: 1 }
  }

  const clq = clqStats(clqDir, cwd)
  Object.assign(stats, clq)
  if (clq.clq_matrix !== 'found') {
    issues.push('CLQ Matrix 缺失（clq-sys-matrix-*.md）——SYS 侧澄清缺席，降级继续：'
      + '按无 SYS 澄清作业，Worker 标 [CLQ-MISSING]')
    stats.clq_degraded = true
  }

  stats.binding = existsPath(binding, cwd) ? 'ok' : 'missing'
  if (stats.binding === 'missing') {
    issues.push('sys-baseline-binding.md 不存在，建议执行 yxspec:sys-clarify 的 gen-binding（警告不阻塞）')
  }
  if (clq.clq_matrix !== 'found' || stats.binding === 'missing') return { result, rc: 2 }
  return { result, rc: 0 }
}

/** Run the binding staleness check mode. */
function cmdBinding(
  _specConfig: string,
  binding: string,
  parsedIndex: string,
  cwd: string,
): { result: JsonRecord; rc: number } {
  const stats: JsonRecord = {}
  const issues: string[] = []
  const result: JsonRecord = { ok: true, stats, issues }
  if (!existsPath(binding, cwd)) {
    stats.binding = 'missing'
    return { result, rc: 0 }
  }
  stats.binding = 'ok'
  if (!existsPath(parsedIndex, cwd)) {
    stats.index_yaml = 'missing'
    return { result, rc: 0 }
  }
  const bindingMtime = statSync(resolve(cwd, binding)).mtimeMs / 1000
  const indexMtime = statSync(resolve(cwd, parsedIndex)).mtimeMs / 1000
  stats.binding_mtime = Math.trunc(bindingMtime)
  stats.index_mtime = Math.trunc(indexMtime)
  if (indexMtime > bindingMtime) {
    issues.push('parsed/sys/index.yaml 比 sys-baseline-binding.md 更新，binding 可能过期，'
      + '建议重跑 yxspec:sys-clarify gen-binding（advisory 不阻塞）')
    return { result, rc: 1 }
  }
  return { result, rc: 0 }
}

/** Count SR entries by class prefix. */
function srStats(sysReq: string, cwd: string): SrStats {
  const text = readText(resolve(cwd, sysReq))
  const types: Record<string, number> = {}
  const headings = [...text.matchAll(/^####\s*SYS-([A-Z]+)-(\d{4,6})\b/gm)]
  if (headings.length > 0) {
    for (const match of headings) {
      const type = match[1] ?? ''
      types[type] = (types[type] ?? 0) + 1
    }
    return { sr_total: headings.length, sr_types: types }
  }
  for (const match of text.matchAll(/^\|\s*SYS-([A-Z]+)-(\d{4,6})\b/gm)) {
    const type = match[1] ?? ''
    types[type] = (types[type] ?? 0) + 1
  }
  return { sr_total: Object.values(types).reduce((sum, count) => sum + count, 0), sr_types: types }
}

/** Run the briefing-pack generation mode. */
function cmdBrief(
  cwd: string,
  specConfig: string,
  sysReqDir: string,
  clqDir: string,
  baselinesDir: string,
  binding: string,
  archTemplate: string,
  aqRules: string,
  out: string,
  passedWords: readonly string[],
  blockingWords: readonly string[],
  reviewGlobs: readonly string[],
  anchorDirs: readonly string[],
  parsedIndex: string,
  anchorPrefix: string,
): { result: JsonRecord; rc: number } {
  const stats: JsonRecord = {}
  const issues: string[] = []
  const result: JsonRecord = { ok: true, stats, issues }
  const specId = readSpecIdConfig(cwd, specConfig)
  const { file: sysReq, notes } = resolveSysReq(pyStr(specId), sysReqDir, cwd)
  issues.push(...notes)
  if (sysReq === null) {
    result.ok = false
    issues.push('briefing pack 硬输入缺失：sys-req（先跑 --mode gate）')
    return { result, rc: 1 }
  }

  const clq = clqStats(clqDir, cwd)
  const sr = srStats(sysReq, cwd)

  const anchor = findAnchorTemplate(anchorDirs, anchorPrefix, cwd)
  if (anchor === '') {
    const dirsTxt = anchorDirs.filter(directory => directory).join(' / ') || '未传 --anchor-dir'
    result.ok = false
    issues.push(`锚点模板缺失（${dirsTxt}/*-anchor-template.yaml）——Worker I3 硬门禁`)
    return { result, rc: 1 }
  }

  const baselineFiles = globPaths(join(baselinesDir, '**', '*'), cwd)
    .sort()
    .filter(file => isFile(resolve(cwd, file)) && !file.includes('.bak'))

  const bindingOk = existsPath(binding, cwd)
  const reviewFiles: string[] = []
  for (const pattern of reviewGlobs) {
    reviewFiles.push(...globPaths(pattern, cwd).filter(file => !file.includes('.bak')))
  }
  const verdict = reviewVerdict(reviewFiles, passedWords, blockingWords, cwd).verdict

  const bindingOutcome = cmdBinding(specConfig, binding, parsedIndex, cwd)
  const bindingIssuesRaw = bindingOutcome.result.issues
  const bindingIssues = Array.isArray(bindingIssuesRaw) ? bindingIssuesRaw.map(item => pyStr(item)) : []
  let bindingWarning = bindingIssues.length > 0 ? bindingIssues.join('；') : ''
  if (!bindingOk) {
    bindingWarning = `${bindingWarning.length > 0 ? `${bindingWarning}；` : ''}BINDING-MISSING（Worker 回退 baselines/ 直接读取）`
  }

  stats.spec_id = specId
  stats.sys_req = basename(sysReq)
  stats.review_verdict = verdict
  stats.sr_total = sr.sr_total
  stats.sr_types = sr.sr_types
  stats.clq_matrix = clq.clq_matrix
  stats.clq_matrix_file = clq.clq_matrix_file
  stats.clq_answered_variant = clq.clq_answered_variant
  stats.clq_total_files = clq.clq_total_files
  if (clq.clq_items_total !== undefined) stats.clq_items_total = clq.clq_items_total
  if (clq.clq_items_answered !== undefined) stats.clq_items_answered = clq.clq_items_answered
  stats.anchor_template = basename(anchor)
  stats.baseline_count = baselineFiles.length
  stats.binding = bindingOk ? 'ok' : 'missing'
  stats.arch_template = basename(archTemplate)

  const lines = [
    '---',
    `spec_id: ${pyStr(specId)}`,
    `generated_at: ${nowStamp()}`,
    'worker_role: sys-arch-worker',
    `sr_total: ${sr.sr_total}`,
    `clq_matrix: ${clq.clq_matrix_file || 'missing'}`,
    `clq_answered_variant: ${String(clq.clq_answered_variant).toLowerCase()}`,
    `binding: ${bindingOk ? 'ok' : 'missing'}`,
    `anchor_template: ${basename(anchor)}`,
    `baseline_count: ${baselineFiles.length}`,
    `binding_warning: "${bindingWarning}"`,
    'retry_note: RED 回退 ≤3 轮，超过 escalated 停步人工',
    '---',
    '',
    '# SYS.3 Worker Briefing Pack（brief-gen 产物 · arch-spawn 派发输入）',
    '',
    '> 本文件由 brief-gen 策略 run.py 生成；字段对齐 Worker 输入项 I1~I9。',
    '> Worker 派发时本文件路径作为 run_parameters.brief 注入，具体路径以注入值为准。',
    '',
    '## I1 SYS-REQ',
    `- 路径: \`${toPosix(sysReq)}\`（${sr.sr_total} 条 SR；分类: `
      + (Object.keys(sr.sr_types).sort().map(key => `${key}×${sr.sr_types[key] ?? 0}`).join(', ')
        || '见文档 §1.1') + '）',
    '',
    '## I2 CLQ-Matrix SYS.3 视图',
    `- 文件: \`${clq.clq_matrix_file || 'missing'}\`（回答变体: ${pyStr(clq.clq_answered_variant)}；`
      + `条目: ${clq.clq_items_total ?? '-'} / 已答: ${clq.clq_items_answered ?? '-'}）`,
    '- 未回答项 → 使用 NOTIONAL 默认值 + 标注 `[TBD-HUMAN-REVIEW]`（不阻塞）',
    '',
    '## I3 锚点模板',
    `- 文件: \`${toPosix(anchor)}\`（产品目录优先发现，同目录内多命中时优先 anchor_prefix 前缀）`,
    '- 禁止回退到发现目录之外的锚点目录',
    '',
    '## I4 BASELINE-BINDING',
    `- 文件: \`${toPosix(binding)}\`（${bindingOk ? '可用' : '缺失——回退 baselines/ 直接读取，标 [BINDING-MISSING]'}）`,
    '',
    `## I5~I9 baselines/（${baselineFiles.length} 个文件）`,
    ...baselineFiles.slice(0, 40).map(file => `- \`${toPosix(file)}\``),
    ...(baselineFiles.length > 40 ? [`- …共 ${baselineFiles.length} 个（其余见目录）`] : []),
    '',
    '## 模板与质量门规则',
    `- arch_template: \`${archTemplate}\``,
    `- aq_rules: \`${aqRules}\``,
    '',
  ]
  writeText(resolve(cwd, out), lines.join('\n'))
  stats.brief = toPosix(out)
  return { result, rc: (!bindingOk || bindingIssues.length > 0) ? 2 : 0 }
}

/** Model-facing description of the SYS.3 brief-gen strategy. */
export const description = 'SYS.3 brief-gen: run the upstream gate, check baseline binding staleness, '
  + 'inventory inputs, and generate the Worker briefing pack (sys-arch-brief.md).'

/** Operation parameters mirroring the original `brief-consolidated.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['gate', 'binding', 'brief'],
    required: true,
    description: 'Operation mode: gate, binding staleness check, or briefing pack.',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'yxspec.json path (single source of spec_id).',
  },
  sysReqDir: {
    type: 'string',
    description: 'Directory holding sys-req documents (required for gate/brief).',
  },
  clqDir: {
    type: 'string',
    description: 'CLQ Matrix directory (required for gate/brief).',
  },
  baselinesDir: {
    type: 'string',
    description: 'Baseline inputs directory (required for brief).',
  },
  anchorPrefix: {
    type: 'string',
    default: '',
    description: 'Preferred anchor-template filename prefix (empty selects the first sorted hit).',
  },
  anchorDir: {
    type: 'array',
    items: { type: 'string' },
    description: 'Anchor-template discovery directories (repeatable; required for brief).',
  },
  binding: {
    type: 'string',
    description: 'sys-baseline-binding.md path (advisory input).',
  },
  archTemplate: {
    type: 'string',
    description: 'sys-arch.md.tpl path (required for brief).',
  },
  aqRules: {
    type: 'string',
    description: 'SYS-AQ-rules.yaml path (required for brief).',
  },
  parsedIndex: {
    type: 'string',
    description: 'parsed/sys/index.yaml (staleness comparison source; missing skips).',
  },
  out: {
    type: 'string',
    description: 'Briefing pack output path (required for brief).',
  },
  reviewGlob: {
    type: 'array',
    items: { type: 'string' },
    description: 'Upstream review report globs (repeatable; absent skips review).',
  },
  reviewPassedWords: {
    type: 'string',
    default: DEFAULT_PASSED_WORDS,
    description: 'Comma-separated review verdict pass words.',
  },
  reviewBlockingWords: {
    type: 'string',
    default: DEFAULT_BLOCKING_WORDS,
    description: 'Comma-separated review verdict blocking words.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one brief-consolidated mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const passedWords = (args.reviewPassedWords ?? DEFAULT_PASSED_WORDS)
      .split(',')
      .map(word => word.trim())
      .filter(word => word.length > 0)
    const blockingWords = (args.reviewBlockingWords ?? DEFAULT_BLOCKING_WORDS)
      .split(',')
      .map(word => word.trim())
      .filter(word => word.length > 0)
    const reviewGlobs = args.reviewGlob ?? []
    let outcome: { result: JsonRecord; rc: number }
    if (args.mode === 'binding') {
      outcome = cmdBinding(args.specConfig, args.binding ?? '', args.parsedIndex ?? '', ctx.cwd)
    } else if (args.mode === 'gate') {
      const missing: string[] = []
      if (!args.sysReqDir) missing.push('sys-req-dir')
      if (!args.clqDir) missing.push('clq-dir')
      if (missing.length > 0) {
        const error = { ok: false, error: `--mode gate 缺必填参数: ${pyList(missing)}` }
        return failureResult(error, 2)
      }
      outcome = cmdGate(
        ctx.cwd,
        args.specConfig,
        args.sysReqDir ?? '',
        args.clqDir ?? '',
        args.binding ?? '',
        reviewGlobs,
        passedWords,
        blockingWords,
      )
    } else {
      const missing: string[] = []
      if (!args.sysReqDir) missing.push('sys-req-dir')
      if (!args.clqDir) missing.push('clq-dir')
      if (!args.baselinesDir) missing.push('baselines-dir')
      if (!args.archTemplate) missing.push('arch-template')
      if (!args.aqRules) missing.push('aq-rules')
      if (!args.anchorDir || args.anchorDir.length === 0) missing.push('anchor-dir')
      if (!args.out) missing.push('out')
      if (missing.length > 0) {
        const error = { ok: false, error: `--mode brief 缺必填参数: ${pyList(missing)}` }
        return failureResult(error, 2)
      }
      outcome = cmdBrief(
        ctx.cwd,
        args.specConfig,
        args.sysReqDir ?? '',
        args.clqDir ?? '',
        args.baselinesDir ?? '',
        args.binding ?? '',
        args.archTemplate ?? '',
        args.aqRules ?? '',
        args.out ?? '',
        passedWords,
        blockingWords,
        reviewGlobs,
        args.anchorDir ?? [],
        args.parsedIndex ?? '',
        args.anchorPrefix ?? '',
      )
    }
    const output = JSON.stringify(outcome.result, null, 2)
    return { exitCode: outcome.rc, output, data: outcome.result }
  } catch (error) {
    return failureResult({ ok: false, error: errorMessage(error) })
  }
}
