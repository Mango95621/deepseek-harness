/**
 * Verify defect-report AI enhancement anchors in generated reports.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/verify-defect-enhancement
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const REPORT_ANCHORS = ['def.summary.responsibility', 'def.location.statement'] as const
const SUMMARY_ANCHORS = [
  'batch.common_observations',
  'batch.uncertainties',
  'batch.priority_order',
  'batch.non_def_cases',
  'batch.methodology',
] as const
const IMMUTABLE_SUMMARY_HEADINGS = ['## 统计概览', '## 缺陷清单'] as const
const PLACEHOLDER_PATTERNS = ['AI 增强占位', '待补充'] as const
const DEFAULT_REPORT_PATTERNS = ['责任分类为 `', '按 `recommended_next_action` 执行', '必须基于 def-ctx'] as const
const EVIDENCE_REF_PATTERNS = [
  'def-ctx',
  'api_calls',
  'assertions',
  '§3',
  '§5',
  'execution_boundary',
  'classification_basis',
] as const
const REPORT_REQUIRED_LINES = ['判定:', '证据:', '下一步:'] as const
const PROCESS_ARTIFACT_PATTERNS = [
  'enhancement*.json',
  '*enhance*.py',
  '*enhancement*.py',
  'temp*enhance*',
  'temp*enhancement*',
] as const
const HEADING_BY_ANCHOR: Readonly<Record<string, readonly [string, string]>> = {
  'def.summary.responsibility': ['### 责任归属特别说明（AI 增强占位）', '### 责任归属特别说明'],
  'def.location.statement': ['### 显著声明（AI 增强占位）', '### 显著声明'],
  'batch.common_observations': ['## 共性观察（待 AI 增强）', '## 共性观察'],
  'batch.uncertainties': ['## 关键不确定性（待 AI 增强）', '## 关键不确定性'],
  'batch.priority_order': ['## 建议优先处理顺序（待 AI 增强）', '## 建议优先处理顺序'],
  'batch.non_def_cases': ['## 未纳入本批 DEF 的非通过用例（待 AI 增强）', '## 未纳入本批 DEF 的非通过用例'],
  'batch.methodology': ['## 方法学说明（待 AI 增强）', '## 方法学说明'],
}

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Escape a string for literal use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Read a report file as UTF-8 text. */
function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/** Build the anchor body extraction regex for one anchor id. */
function anchorPattern(anchorId: string): RegExp {
  const escaped = escapeRegExp(anchorId)
  return new RegExp(
    `<!--\\s*enhance:begin\\s+id=${escaped}\\b[^>]*-->([\\s\\S]*?)<!--\\s*enhance:end\\s+id=${escaped}\\s*-->`,
    'g',
  )
}

/** Verify one enhancement anchor and append errors. */
function verifyAnchor(
  text: string,
  anchorId: string,
  path: string,
  errors: string[],
  requireEnhanced = false,
): boolean {
  const matches = [...text.matchAll(anchorPattern(anchorId))].map(match => match[1] ?? '')
  if (matches.length !== 1) {
    errors.push(`${path}: anchor ${anchorId} count=${matches.length}`)
    return false
  }
  const body = (matches[0] ?? '').trim()
  if (!body) {
    errors.push(`${path}: anchor ${anchorId} is empty`)
    return false
  }
  const hasPlaceholder = PLACEHOLDER_PATTERNS.some(token => body.includes(token))
  if (requireEnhanced && hasPlaceholder) {
    errors.push(`${path}: anchor ${anchorId} still contains placeholder text`)
  }
  if (requireEnhanced && REPORT_ANCHORS.includes(anchorId as (typeof REPORT_ANCHORS)[number])) {
    const missing = REPORT_REQUIRED_LINES.filter(line => !body.includes(line))
    if (missing.length > 0) {
      errors.push(`${path}: anchor ${anchorId} missing required lines: ${missing.join(', ')}`)
    }
    if (DEFAULT_REPORT_PATTERNS.some(pattern => body.includes(pattern))) {
      errors.push(`${path}: anchor ${anchorId} still looks like generated default text`)
    }
    if (!EVIDENCE_REF_PATTERNS.some(pattern => body.includes(pattern))) {
      errors.push(`${path}: anchor ${anchorId} missing concrete evidence references`)
    }
  }
  return !hasPlaceholder
}

/** Verify the heading state matches the anchor's enhanced state. */
function verifyHeadingState(
  text: string,
  anchorId: string,
  path: string,
  errors: string[],
  enhanced: boolean,
): void {
  const pair = HEADING_BY_ANCHOR[anchorId]
  if (pair === undefined) return
  const [placeholderHeading, enhancedHeading] = pair
  if (enhanced && text.includes(placeholderHeading)) {
    errors.push(`${path}: anchor ${anchorId} is enhanced but heading still says placeholder`)
  }
  if (!enhanced && text.includes(enhancedHeading) && !text.includes(placeholderHeading)) {
    errors.push(`${path}: anchor ${anchorId} heading hides unenhanced placeholder state`)
  }
}

/** Verify one DEF report's anchors and required sections. */
function verifyReport(path: string, errors: string[], requireEnhanced = false): void {
  const text = readText(path)
  for (const anchorId of REPORT_ANCHORS) {
    const enhanced = verifyAnchor(text, anchorId, path, errors, requireEnhanced)
    verifyHeadingState(text, anchorId, path, errors, enhanced)
  }
  for (const required of ['## 基本信息', '## §1 缺陷摘要', '## §5 初步定位与修复建议', '## 追溯与反馈字段']) {
    if (!text.includes(required)) errors.push(`${path}: missing required section ${required}`)
  }
}

/** Verify one batch summary's anchors and immutable headings. */
function verifySummary(path: string, errors: string[], requireEnhanced = false): void {
  const text = readText(path)
  for (const anchorId of SUMMARY_ANCHORS) {
    const enhanced = verifyAnchor(text, anchorId, path, errors, requireEnhanced)
    verifyHeadingState(text, anchorId, path, errors, enhanced)
  }
  for (const heading of IMMUTABLE_SUMMARY_HEADINGS) {
    if (!text.includes(heading)) errors.push(`${path}: missing immutable heading ${heading}`)
  }
}

/** Convert a basename glob pattern to a regular expression. */
function globPattern(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** Walk a directory recursively and collect matching files. */
function walkFiles(dir: string, matches: (name: string) => boolean, out: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directories contribute no files.
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!entry.isSymbolicLink()) walkFiles(full, matches, out)
      continue
    }
    if (!entry.isFile()) continue
    if (matches(entry.name)) out.push(full)
  }
}

/** Verify no forbidden enhancement process artifacts remain in the batch. */
function verifyNoProcessArtifacts(batchDir: string, errors: string[]): void {
  const patterns = PROCESS_ARTIFACT_PATTERNS.map(globPattern)
  const leftovers: string[] = []
  walkFiles(batchDir, name => patterns.some(pattern => pattern.test(name)), leftovers)
  for (const path of [...new Set(leftovers)].sort()) {
    errors.push(`${path}: forbidden AI enhancement process artifact remains`)
  }
}

/** List immediate DEF report paths under def-/DEF- directories. */
function reportPaths(batchDir: string, prefix: string): string[] {
  let entries
  try {
    entries = readdirSync(batchDir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no reports.
    return []
  }
  const paths: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const report = join(batchDir, entry.name, 'report.md')
    if (isFile(report)) paths.push(report)
  }
  paths.sort()
  return paths
}

/** List immediate summary files matching either summary glob. */
function summaryPaths(batchDir: string): string[] {
  let entries
  try {
    entries = readdirSync(batchDir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no summaries.
    return []
  }
  return entries
    .filter(entry =>
      entry.isFile()
      && (entry.name.startsWith('defect-summary-') || entry.name.startsWith('DEFECT-SUMMARY-'))
      && entry.name.endsWith('.md'))
    .map(entry => join(batchDir, entry.name))
    .sort()
}

/** Model-facing description of the enhancement anchor verifier. */
export const description = 'Verify DEF report and batch summary enhancement anchors, heading states, '
  + 'required sections, and absence of leftover enhancement process artifacts.'

/** Operation parameters mirroring the original `verify_defect_enhancement.py` CLI flags. */
export const parameters = {
  batchDir: {
    type: 'string',
    required: true,
    description: 'defect-report batch directory.',
  },
  requireEnhanced: {
    type: 'boolean',
    description: 'Fail if placeholder text remains inside enhancement anchors.',
  },
  forbidProcessArtifacts: {
    type: 'boolean',
    description: 'Fail if enhancement JSON or private enhancement scripts remain in the batch directory.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the enhancement anchor verifier.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and verification lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  try {
    const batchDir = resolve(cwd, args.batchDir)
    const errors: string[] = []
    if (!isDir(batchDir)) {
      return { exitCode: 1, output: `batch dir not found: ${batchDir}` }
    }
    const reports = [...new Set([...reportPaths(batchDir, 'def-'), ...reportPaths(batchDir, 'DEF-')])].sort()
    if (reports.length === 0) errors.push(`${batchDir}: no def-*/report.md found`)
    for (const report of reports) verifyReport(report, errors, args.requireEnhanced === true)

    const summaries = summaryPaths(batchDir)
    if (summaries.length === 0) errors.push(`${batchDir}: no defect-summary-*.md found`)
    for (const summary of summaries) verifySummary(summary, errors, args.requireEnhanced === true)

    if (args.forbidProcessArtifacts === true) verifyNoProcessArtifacts(batchDir, errors)

    if (errors.length > 0) {
      return { exitCode: 1, output: errors.map(error => `ERROR: ${error}`).join('\n') }
    }
    return { exitCode: 0, output: `enhancement anchors ok: reports=${reports.length} summaries=${summaries.length}` }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
