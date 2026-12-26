/**
 * PRD sign-off mechanical gate: validate the review report verdict, require a
 * human sign-off record bound to the report's SHA-256, and record signed
 * verdicts written after the user decides.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-signoff
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  nowTimestamp,
  pyRepr,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import { get as configGet, takeDecodeNotices } from './prd-config.ts'
import {
  envelope,
  envelopeResult,
  parseFrontmatter,
  readSpecId,
  readTextSafe,
  runCli,
  sha256Hex,
  stripPythonQuotes,
  unknownCommandFailure,
} from './flow-common.ts'

/** Workspace-relative PRD specs directory. */
export const PRD_DIR_REL = join('project', 'specs', 'prd')

/** Valid human sign-off verdicts. */
export const VALID_VERDICT: readonly string[] = ['passed', 'conditional', 'rejected']

/** Valid review-report verdicts after normalization. */
export const VALID_REVIEW_VERDICT: readonly string[] = ['passed', 'completed_with_warnings']

/** Frontmatter keys carrying a review verdict across report producers. */
export const VERDICT_KEYS: readonly string[] = ['final_verdict', 'review_status', 'verdict']

const VERDICT_NORMALIZE: Readonly<Record<string, string>> = {
  passed: 'passed',
  pass: 'passed',
  ok: 'passed',
  completed_with_warnings: 'completed_with_warnings',
  pass_with_warnings: 'completed_with_warnings',
  needs_fix: 'needs_fix',
  escalated: 'escalated',
  fail: 'fail',
  failed: 'fail',
  blocked: 'blocked',
}

/**
 * Normalize a raw review verdict string.
 * @param value - raw verdict value.
 * @returns normalized verdict, or null when unrecognized or empty.
 */
export function normalizeReviewVerdict(value: unknown): string | null {
  if (!pyTruthy(value)) return null
  const key = stripPythonQuotes(pyStr(value)).toLowerCase()
  return Object.hasOwn(VERDICT_NORMALIZE, key) ? (VERDICT_NORMALIZE[key] ?? null) : null
}

/**
 * Parse YAML frontmatter key/value pairs, stripping surrounding quotes from values.
 * @param text - markdown text.
 * @returns frontmatter mapping.
 */
export function frontmatter(text: string): Record<string, string> {
  return parseFrontmatter(text)
}

/**
 * Extract and normalize every review verdict producer key in a report, failing
 * closed on conflicting frontmatter values.
 * @param text - review report text.
 * @returns normalized verdict and source key chain, or `[null, null]`.
 */
export function extractReviewVerdict(text: string): [string | null, string | null] {
  const meta = frontmatter(text)
  const collected: Array<[string, string]> = []
  for (const key of [...VERDICT_KEYS, 'review_result.verdict']) {
    const raw = meta[key]
    if (!pyTruthy(raw)) continue
    const normalized = normalizeReviewVerdict(raw)
    collected.push([normalized ?? 'unrecognized', key])
  }
  const reviewResult = meta.review_result ?? ''
  const flowMatch = /\{[^}]*verdict\s*:\s*"?([A-Za-z_]+)"?[^}]*\}/.exec(reviewResult)
  if (flowMatch !== null) {
    const normalized = normalizeReviewVerdict(flowMatch[1])
    collected.push([normalized ?? 'unrecognized', 'review_result{verdict}'])
  }
  if (collected.length > 0) {
    const keys = collected.map(([, key]) => key).join('|')
    const distinct = new Set(collected.map(([value]) => value))
    if (distinct.size > 1) return ['conflict', keys]
    const first = collected[0]
    return [first === undefined ? null : first[0], keys]
  }
  const nested = /review_result\s*:\s*\n\s+verdict\s*:\s*"?([A-Za-z_]+)"?/.exec(text)
  if (nested !== null) return [normalizeReviewVerdict(nested[1]), 'review_result.verdict']
  for (const key of VERDICT_KEYS) {
    const match = new RegExp(`${key}\\s*:\\s*"?([A-Za-z_]+)"?`).exec(text)
    if (match !== null) return [normalizeReviewVerdict(match[1]), `${key}@body`]
  }
  return [null, null]
}

function metaValue(meta: Record<string, string>, key: string): string | null {
  return meta[key] ?? null
}

function reviewPaths(root: string, specId: string): [string, string] {
  const prdDir = join(root, PRD_DIR_REL)
  return [
    join(prdDir, `review-report-prd-${specId}.md`),
    join(prdDir, `signoff-prd-${specId}.md`),
  ]
}

/**
 * Evaluate the sign-off gate against the review report and sign-off record.
 * @param root - workspace root.
 * @returns tuple of pass flag, stats record, and issue messages.
 */
export function gate(root: string): [boolean, JsonRecord, string[]] {
  const specId = readSpecId(root)
  const [reportPath, signoffPath] = reviewPaths(root, specId)
  const reportText = readTextSafe(reportPath)
  const signoffText = readTextSafe(signoffPath)
  const signoffMeta = frontmatter(signoffText)
  const [reportVerdict, verdictSource] = extractReviewVerdict(reportText)
  const reportSha = reportText.length > 0 ? sha256Hex(reportText) : ''
  const stats: JsonRecord = {
    spec_id: specId,
    review_report: reportPath,
    review_report_exists: reportText.length > 0,
    review_verdict: reportVerdict,
    review_verdict_source: verdictSource,
    report_sha256: reportSha,
    signoff_file: signoffPath,
    signoff_exists: signoffText.length > 0,
    signoff_verdict: metaValue(signoffMeta, 'verdict'),
    signed_by: metaValue(signoffMeta, 'signed_by'),
    signed_at: metaValue(signoffMeta, 'signed_at'),
    recorded_report_sha256: metaValue(signoffMeta, 'report_sha256'),
    signoff_required: pyTruthy(configGet('signoff_required', root)),
  }
  const issues: string[] = []
  if (stats.signoff_required !== true) {
    stats.note = 'SIGNOFF_DISABLED_BY_CONFIG'
    return [true, stats, issues]
  }
  if (reportText.length === 0) {
    issues.push(`SIGNOFF_NO_REVIEW_REPORT: 审查报告不存在: ${reportPath}`)
    return [false, stats, issues]
  }
  if (reportVerdict === null || !VALID_REVIEW_VERDICT.includes(reportVerdict)) {
    issues.push(
      `SIGNOFF_REVIEW_VERDICT_INVALID: final_verdict=${pyStr(reportVerdict)}`
      + `（来源 ${pyStr(verdictSource)}；合法值 ${pyRepr([...VALID_REVIEW_VERDICT])}）`,
    )
    return [false, stats, issues]
  }
  if (signoffText.length === 0) {
    issues.push(
      `SIGNOFF_MISSING: 缺少人工签署记录 ${signoffPath}；禁止机器放行，`
      + '须由用户给出裁决后调用 prd_signoff.py record',
    )
    return [false, stats, issues]
  }
  const signoffVerdict = metaValue(signoffMeta, 'verdict')
  if (signoffVerdict === null || !VALID_VERDICT.includes(signoffVerdict)) {
    issues.push(
      `SIGNOFF_VERDICT_INVALID: verdict=${pyStr(signoffVerdict)}`
      + `（合法值 ${pyRepr([...VALID_VERDICT])}）`,
    )
  }
  if (signoffVerdict === 'rejected') {
    issues.push('SIGNOFF_REJECTED: 用户裁决为驳回，禁止 finalize，须按 routing 回修')
  }
  if (metaValue(signoffMeta, 'report_sha256') !== reportSha) {
    issues.push(
      'SIGNOFF_STALE: 签署绑定的审查报告 sha256 与当前报告不一致'
      + '（报告在签署后被修改），签署失效，须重新签署',
    )
  }
  if (!pyTruthy(metaValue(signoffMeta, 'signed_by'))) {
    issues.push('SIGNOFF_NO_SIGNER: 签署记录缺少 signed_by（禁止匿名/机器签名）')
  }
  return [issues.length === 0, stats, issues]
}

/**
 * Build the check subcommand envelope.
 * @param root - workspace root.
 * @returns check envelope.
 */
export function cmdCheck(root: string): JsonRecord {
  const [passed, stats, issues] = gate(root)
  return envelope(passed, stats, issues)
}

/**
 * Write a human sign-off record bound to the current review report hash, then
 * re-run the gate.
 * @param root - workspace root.
 * @param verdict - human verdict.
 * @param by - signer name.
 * @param conditions - semicolon-separated conditions.
 * @returns record/gate envelope.
 */
export function cmdRecord(
  root: string,
  verdict: string | undefined,
  by: string | undefined,
  conditions: string | undefined,
): JsonRecord {
  if (verdict === undefined || !VALID_VERDICT.includes(verdict)) {
    return envelope(false, {}, [
      `INVALID_VERDICT: ${pyStr(verdict)}（合法值 ${pyRepr([...VALID_VERDICT])}）`,
    ])
  }
  if (!pyTruthy(by)) {
    return envelope(false, {}, ['SIGNOFF_NO_SIGNER: --by 必填（禁止匿名/机器签名）'])
  }
  const signer = typeof by === 'string' ? by : pyStr(by)
  const specId = readSpecId(root)
  const [reportPath, signoffPath] = reviewPaths(root, specId)
  const reportText = readTextSafe(reportPath)
  if (reportText.length === 0) {
    return envelope(false, {}, [`SIGNOFF_NO_REVIEW_REPORT: 审查报告不存在: ${reportPath}`])
  }
  const [reportVerdict, verdictSource] = extractReviewVerdict(reportText)
  if (reportVerdict === null || !VALID_REVIEW_VERDICT.includes(reportVerdict)) {
    return envelope(
      false,
      {
        review_report: reportPath,
        review_verdict: reportVerdict,
        review_verdict_source: verdictSource,
      },
      [
        `SIGNOFF_REVIEW_VERDICT_INVALID: 审查报告 verdict=${pyStr(reportVerdict)}`
        + `（来源 ${pyStr(verdictSource)}；合法值 ${pyRepr([...VALID_REVIEW_VERDICT])}），`
        + '拒绝落盘签署记录',
      ],
    )
  }
  const condList = (conditions ?? '')
    .split(';')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  mkdirSync(dirname(signoffPath), { recursive: true })
  const reportRel = relative(root, reportPath).replaceAll('\\', '/')
  const body = [
    '---',
    'schema: yxspec-prd-signoff/v1',
    `spec_id: ${specId}`,
    `verdict: ${verdict}`,
    `signed_by: ${signer}`,
    `signed_at: ${nowTimestamp()}`,
    `review_report: ${reportRel}`,
    `review_verdict: ${reportVerdict}`,
    `report_sha256: ${sha256Hex(reportText)}`,
    `conditions: [${condList.map(item => `"${item}"`).join(', ')}]`,
    '---',
    '',
    `# PRD Sign off 记录（spec_id=${specId}）`,
    '',
    `- 裁决：${verdict}`,
    `- 签署人：${signer}`,
    `- 签署时间：${nowTimestamp()}`,
    `- 审查报告：${reportRel}（verdict=${reportVerdict}）`,
    `- 条件：${condList.length > 0 ? condList.join('；') : '无'}`,
    '',
    '> 本记录由 controller 在用户给出裁决后调用 `scripts/prd_signoff.py record` 落盘；',
    '> 脚本不产生裁决，AI 不得代填签名。',
    '',
  ]
  writeFileSync(signoffPath, body.join('\n'), 'utf8')
  const [passed, stats, issues] = gate(root)
  return envelope(passed, stats, issues)
}

/**
 * Build the status subcommand envelope.
 * @param root - workspace root.
 * @returns status envelope.
 */
export function cmdStatus(root: string): JsonRecord {
  const specId = readSpecId(root)
  const [, signoffPath] = reviewPaths(root, specId)
  const meta = frontmatter(readTextSafe(signoffPath))
  const exists = Object.keys(meta).length > 0
  return envelope(
    exists,
    { signoff_file: signoffPath, signoff: meta },
    exists ? [] : ['SIGNOFF_MISSING: 尚无签署记录'],
  )
}

const SIGNOFF_COMMANDS = ['check', 'record', 'status'] as const

/** Model-facing description of the PRD sign-off gate tool. */
export const description = 'Check or record the PRD sign-off gate: validate the review verdict, '
  + 'bind a human sign-off record to the report SHA-256, or report sign-off status.'

/** Operation parameters mirroring the original `prd_signoff.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...SIGNOFF_COMMANDS],
    required: true,
    description: 'prd_signoff subcommand to run.',
  },
  verdict: {
    type: 'string',
    description: 'Human verdict: passed, conditional, or rejected (record).',
  },
  by: {
    type: 'string',
    description: 'Signer name (record; required).',
  },
  conditions: {
    type: 'string',
    description: 'Semicolon-separated sign-off conditions (record).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one prd_signoff subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and envelope data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return runCli(args, ctx, '用法: prd_signoff.py <check|record|status> [args]', (command, root) => {
    let result: JsonRecord
    switch (command) {
      case 'check':
        result = cmdCheck(root)
        break
      case 'record':
        result = cmdRecord(root, args.verdict, args.by, args.conditions)
        break
      case 'status':
        result = cmdStatus(root)
        break
      default:
        return unknownCommandFailure(command)
    }
    return envelopeResult(result, takeDecodeNotices())
  })
}

/** Alias of {@link cmdCheck} using the original script name. */
export const cmd_check = cmdCheck

/** Alias of {@link cmdRecord} using the original script name. */
export const cmd_record = cmdRecord

/** Alias of {@link cmdStatus} using the original script name. */
export const cmd_status = cmdStatus
