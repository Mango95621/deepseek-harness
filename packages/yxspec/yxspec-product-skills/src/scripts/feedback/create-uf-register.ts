/**
 * UF registration strategy (`create` step): payload expansion, gate checks,
 * next-id allocation, template rendering, self-validation, and index rebuild.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/feedback/create-uf-register
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as F from './feedback-ops.ts'
import type { JsonRecord } from './feedback-ops.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Payload fields mapped to CLI destinations. */
const PAYLOAD_FIELDS: Readonly<Record<string, readonly [string, boolean]>> = {
  from: ['fromStage', false],
  to: ['toStage', false],
  severity: ['severity', false],
  issue_type: ['issueType', false],
  root_cause_layer: ['rootCauseLayer', false],
  title: ['title', false],
  origin_command: ['originCommand', false],
  origin_artifact: ['originArtifact', false],
  origin_anchor: ['originAnchor', true],
  upstream_command: ['upstreamCommand', false],
  upstream_artifact: ['upstreamArtifact', true],
  upstream_id: ['upstreamId', true],
  tooling_target: ['toolingTarget', true],
  blocked_stage: ['blockedStage', true],
  blocked_artifact: ['blockedArtifact', true],
  evidence: ['evidence', true],
  why_not_local_fix: ['whyNotLocalFix', false],
  validation_command: ['validationCommand', false],
}

/** Mutable working arguments after defaults and payload expansion. */
interface WorkArgs {
  feedbackDir: string
  repoRoot: string
  template: string
  toolingTargetPrefixes: string[]
  fromStage: string
  toStage: string
  severity: string
  issueType: string
  rootCauseLayer: string
  title: string
  originCommand: string
  originArtifact: string
  originAnchor: string[]
  upstreamCommand: string
  upstreamArtifact: string[]
  upstreamId: string[]
  toolingTarget: string[]
  blockedStage: string[]
  blockedArtifact: string[]
  evidence: string[]
  whyNotLocalFix: string
  validationCommand: string
  payload: string
  checkTemplate: boolean
  date: string
  json: boolean
  [key: string]: string | string[] | boolean
}

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python `str()` for payload scalar values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyStr(item)).join(', ')}]`
  if (typeof value === 'object') return JSON.stringify(value)
  return ''
}

/** Python-style list repr for diagnostics. */
function pyListRepr(items: readonly unknown[]): string {
  const quote = (value: unknown): string => {
    if (typeof value !== 'string') return pyStr(value)
    const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
    return `'${escaped}'`
  }
  return `[${items.map(quote).join(', ')}]`
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Escape a string for use in a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Format JSON with two-space indentation. */
function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/** Build a failure payload with `ok: false` appended, matching `_fail`. */
function fail(base: JsonRecord, rc: number): { exitCode: number; payload: JsonRecord } {
  const payload: JsonRecord = { ...base, ok: false }
  return { exitCode: rc, payload }
}

/** Resolve a path for I/O against cwd. */
function resolveIo(path: string, cwd: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/** Return a relative POSIX path when inside root, else the display path. */
function relativeOrDisplay(absPath: string, absRoot: string, displayPath: string): string {
  const rel = relative(absRoot, absPath)
  if (rel === '') return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return toPosix(rel)
  return displayPath
}

/** Expand a payload file into missing CLI values. */
function applyPayload(
  work: WorkArgs,
  cwd: string,
): { rc: number; json?: JsonRecord; prefix: string[] } | null {
  if (work.payload === '') return null
  const payloadAbs = resolveIo(work.payload, cwd)
  let data: unknown
  try {
    data = JSON.parse(readFileSync(payloadAbs, 'utf8'))
  } catch (error) {
    return {
      rc: 2,
      json: { stop: 'payload_unreadable', error: errorMessage(error), payload: work.payload },
      prefix: [],
    }
  }
  if (!isRecord(data)) {
    return { rc: 2, json: { stop: 'payload_not_object', payload: work.payload }, prefix: [] }
  }
  const known = new Set(Object.keys(PAYLOAD_FIELDS))
  const unknown = Object.keys(data).filter(key => !known.has(key)).sort()
  for (const [key, [dest, isList]] of Object.entries(PAYLOAD_FIELDS)) {
    if (!Object.hasOwn(data, key)) continue
    const value = data[key]
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
      continue
    }
    if (isList) {
      const current = work[dest]
      const merged: string[] = Array.isArray(current) ? [...current] : []
      const items = Array.isArray(value) ? value : [value]
      merged.push(...items.map(item => pyStr(item)))
      work[dest] = merged
    } else {
      const current = work[dest]
      if (!pyTruthy(current)) work[dest] = pyStr(value)
    }
  }
  const prefix = unknown.length > 0
    ? [prettyJson({ stop: 'payload_unknown_fields', unknown })]
    : []
  return { rc: 0, prefix }
}

/** Check the root-cause layer criteria. */
function checkLayer(
  layer: string,
  upstreamArtifacts: readonly string[],
  upstreamIds: readonly string[],
  toolingTargets: readonly string[],
  prefixes: readonly string[],
  whyNotLocalFix: string,
  issues: string[],
): void {
  if (layer === 'tooling') {
    if (toolingTargets.length === 0) {
      issues.push('missing upstream.tooling_targets (required when root_cause_layer=tooling)')
    }
    for (const target of toolingTargets) {
      const normalized = target.replaceAll('\\', '/')
      if (!prefixes.some(prefix => normalized.includes(prefix))) {
        issues.push(
          `upstream.tooling_targets[${target}] must point under one of ${pyListRepr(prefixes)}`,
        )
      }
    }
    if (!whyNotLocalFix) {
      issues.push('missing why_not_local_fix (tooling 层须说明为何是生成器系统性缺陷)')
    }
  } else {
    if (upstreamArtifacts.length === 0) {
      issues.push('missing upstream.artifacts (required when root_cause_layer=artifact)')
    }
    if (upstreamIds.length === 0) {
      issues.push('missing upstream.item_ids (required when root_cause_layer=artifact)')
    }
  }
}

/** Render template placeholders (`{{NAME}}` and enumerated `{{NAME:...}}`). */
function renderTemplate(text: string, values: Readonly<Record<string, string>>): string {
  let out = text
  for (const [name, value] of Object.entries(values)) {
    out = out.replaceAll(`{{${name}}}`, () => value)
    const pattern = new RegExp(`\\{\\{${escapeRegExp(name)}:[^{}]*\\}\\}`, 'gu')
    out = out.replace(pattern, () => value)
  }
  return out
}

/**
 * Run the UF registration flow.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const work: WorkArgs = {
    feedbackDir: args.feedbackDir ?? '',
    repoRoot: args.repoRoot ?? '',
    template: args.template,
    toolingTargetPrefixes: [...(args.toolingTargetPrefixes ?? [])],
    fromStage: args.fromStage ?? '',
    toStage: args.toStage ?? '',
    severity: args.severity ?? '',
    issueType: args.issueType ?? '',
    rootCauseLayer: args.rootCauseLayer ?? 'artifact',
    title: args.title ?? '',
    originCommand: args.originCommand ?? '',
    originArtifact: args.originArtifact ?? '',
    originAnchor: [...(args.originAnchor ?? [])],
    upstreamCommand: args.upstreamCommand ?? '',
    upstreamArtifact: [...(args.upstreamArtifact ?? [])],
    upstreamId: [...(args.upstreamId ?? [])],
    toolingTarget: [...(args.toolingTarget ?? [])],
    blockedStage: [...(args.blockedStage ?? [])],
    blockedArtifact: [...(args.blockedArtifact ?? [])],
    evidence: [...(args.evidence ?? [])],
    whyNotLocalFix: args.whyNotLocalFix ?? '',
    validationCommand: args.validationCommand ?? '',
    payload: args.payload ?? '',
    checkTemplate: args.checkTemplate === true,
    date: args.date ?? '',
    json: args.json === true,
  }

  if (work.checkTemplate) {
    const result = F.validateTemplateFile(work.template, ctx.cwd)
    return { exitCode: result.exitCode, output: result.output }
  }

  const missingCommon: string[] = []
  if (work.feedbackDir === '') missingCommon.push('--feedback-dir')
  if (work.repoRoot === '') missingCommon.push('--repo-root')
  if (missingCommon.length > 0) {
    return {
      exitCode: 2,
      output: `the following arguments are required: ${missingCommon.join(', ')}`,
    }
  }

  const cwd = ctx.cwd
  const feedbackDirAbs = resolveIo(work.feedbackDir, cwd)
  const repoRootAbs = resolveIo(work.repoRoot, cwd)
  const issues: string[] = []

  const payloadOutcome = applyPayload(work, cwd)
  if (payloadOutcome !== null) {
    if (payloadOutcome.json !== undefined) {
      return { exitCode: payloadOutcome.rc, output: prettyJson(payloadOutcome.json) }
    }
  }
  const prefixLines = payloadOutcome?.prefix ?? []

  const simpleRequired: Array<[string, unknown]> = [
    ['from', work.fromStage],
    ['to', work.toStage],
    ['severity', work.severity],
    ['issue_type', work.issueType],
    ['title', work.title],
    ['origin_command', work.originCommand],
    ['origin_artifact', work.originArtifact],
    ['evidence', work.evidence],
    ['why_not_local_fix', work.whyNotLocalFix],
  ]
  for (const [key, value] of simpleRequired) {
    if (!pyTruthy(value)) issues.push(`missing required param: --${key.replaceAll('_', '-')}`)
  }
  const layer = work.rootCauseLayer
  if (!F.VALID_ROOT_CAUSE_LAYERS.has(layer)) {
    issues.push(`--root-cause-layer must be one of ${pyListRepr([...F.VALID_ROOT_CAUSE_LAYERS].sort())}`)
  } else if (F.VALID_SEVERITIES.has(work.severity)) {
    checkLayer(
      layer,
      work.upstreamArtifact,
      work.upstreamId,
      work.toolingTarget,
      work.toolingTargetPrefixes,
      work.whyNotLocalFix,
      issues,
    )
  }
  if (
    F.BLOCKING_SEVERITIES.has(work.severity)
    && work.blockedStage.length === 0
    && work.blockedArtifact.length === 0
  ) {
    issues.push('severity=blocking|major requires --blocked-stage or --blocked-artifact')
  }
  if (issues.length > 0) {
    const failure = fail({ stop: 'gate_failed', issues }, 2)
    return {
      exitCode: failure.exitCode,
      output: [...prefixLines, prettyJson(failure.payload)].join('\n'),
      data: failure.payload,
    }
  }

  const feedbackId = F.nextIdText(feedbackDirAbs, work.date)
  const now = F.now()

  const ufDisplayPath = join(work.feedbackDir, `${feedbackId}.md`)
  const ufAbsPath = resolveIo(ufDisplayPath, cwd)
  const templateAbs = resolveIo(work.template, cwd)
  let template: string
  try {
    template = readFileSync(templateAbs, 'utf8')
  } catch (error) {
    const failure = fail(
      { stop: 'template_unreadable', error: errorMessage(error), template: work.template },
      4,
    )
    return {
      exitCode: failure.exitCode,
      output: [...prefixLines, prettyJson(failure.payload)].join('\n'),
      data: failure.payload,
    }
  }
  try {
    const values: Record<string, string> = {
      feedback_id: feedbackId,
      TITLE: work.title,
      SEVERITY: work.severity,
      ISSUE_TYPE: work.issueType,
      ROOT_CAUSE_LAYER: layer,
      DATETIME: now,
      ORIGIN_STAGE: work.fromStage,
      ORIGIN_COMMAND: work.originCommand,
      ORIGIN_ARTIFACT: work.originArtifact,
      ORIGIN_ANCHOR: work.originAnchor.join(' / '),
      EVIDENCE_SUMMARY: work.evidence.join('；'),
      WHY_NOT_LOCAL_FIX: work.whyNotLocalFix,
      UPSTREAM_STAGE: work.toStage,
      UPSTREAM_COMMAND: work.upstreamCommand || '',
      UPSTREAM_ARTIFACT: work.upstreamArtifact.join(', '),
      UPSTREAM_ITEM_IDS: work.upstreamId.join(', '),
      TOOLING_TARGETS: work.toolingTarget.join(', '),
      BLOCKED_STAGE: work.blockedStage.join(', '),
      BLOCKED_ARTIFACT: work.blockedArtifact.join(', '),
      BLOCKING_REASON: work.title,
      VALIDATION_COMMAND: work.validationCommand || '',
    }
    const rendered = renderTemplate(template, values)
    const [fmText, parsedBody] = F.splitFrontmatter(rendered)
    const data = F.parseFrontmatter(fmText)
    const body = parsedBody
    data.feedback_id = feedbackId
    data.status = 'open'
    data.created_at = now
    data.updated_at = now
    if (!isRecord(data.origin)) data.origin = {}
    const origin = data.origin
    if (!isRecord(origin)) throw new Error('origin section is not an object')
    origin.anchors = [...work.originAnchor]
    if (!isRecord(data.upstream)) data.upstream = {}
    const upstream = data.upstream
    if (!isRecord(upstream)) throw new Error('upstream section is not an object')
    upstream.artifacts = [...work.upstreamArtifact]
    upstream.item_ids = [...work.upstreamId]
    upstream.tooling_targets = [...work.toolingTarget]
    if (!isRecord(data.downstream)) data.downstream = {}
    const downstream = data.downstream
    if (!isRecord(downstream)) throw new Error('downstream section is not an object')
    downstream.blocked_stages = [...work.blockedStage]
    downstream.blocked_artifacts = [...work.blockedArtifact]
    F.saveUf(ufAbsPath, data, body)
  } catch (error) {
    const failure = fail({ stop: 'render_failed', error: errorMessage(error) }, 4)
    return {
      exitCode: failure.exitCode,
      output: [...prefixLines, prettyJson(failure.payload)].join('\n'),
      data: failure.payload,
    }
  }

  const [data2] = F.loadUf(ufAbsPath)
  const errs = F.validateUfData(data2)
  if (errs.length > 0) {
    const failure = fail({ stop: 'uf_validate_failed', file: ufDisplayPath, issues: errs }, 4)
    return {
      exitCode: failure.exitCode,
      output: [...prefixLines, prettyJson(failure.payload)].join('\n'),
      data: failure.payload,
    }
  }

  const index = F.writeIndex(feedbackDirAbs, repoRootAbs)
  const payload = {
    ok: true,
    feedback_id: feedbackId,
    file: relativeOrDisplay(ufAbsPath, repoRootAbs, ufDisplayPath),
    status: 'open',
    root_cause_layer: layer,
    next_action: 'fix',
    uf_count: Array.isArray(index.items) ? index.items.length : 0,
  }
  return {
    exitCode: 0,
    output: [...prefixLines, prettyJson(payload)].join('\n'),
    data: payload,
  }
}

/** Model-facing description of the UF registration strategy. */
export const description = '登记上游反馈 UF（create 步策略）'

/** Operation parameters mirroring the original `create-uf-register.py` CLI flags. */
export const parameters = {
  feedbackDir: {
    type: 'string',
    description: 'Feedback directory (project/feedback).',
  },
  repoRoot: {
    type: 'string',
    description: 'Workspace root (relative file field derives from it).',
  },
  template: {
    type: 'string',
    required: true,
    description: 'UF template path (templates/upstream-feedback.md.tpl).',
  },
  toolingTargetPrefixes: {
    type: 'array',
    items: { type: 'string' },
    description: 'tooling repair target whitelist prefixes (TOOLING_TARGET_PREFIXES).',
  },
  fromStage: {
    type: 'string',
    description: '发现问题的下游阶段（--from）。',
  },
  toStage: {
    type: 'string',
    description: '负责修复的上游阶段（--to）。',
  },
  severity: {
    type: 'string',
    enum: ['advisory', 'blocking', 'major', 'minor'],
    description: 'UF severity.',
  },
  issueType: {
    type: 'string',
    enum: ['ambiguous', 'conflict', 'contract_gap', 'missing', 'other', 'protocol_gap', 'stale_input', 'trace_gap', 'wrong_level'],
    description: 'Upstream issue type.',
  },
  rootCauseLayer: {
    type: 'string',
    enum: ['artifact', 'tooling'],
    default: 'artifact',
    description: 'Root cause layer (default artifact).',
  },
  title: {
    type: 'string',
    description: 'UF title.',
  },
  originCommand: {
    type: 'string',
    description: 'Command that raised the issue.',
  },
  originArtifact: {
    type: 'string',
    description: 'Downstream artifact or intermediate artifact where the issue appeared.',
  },
  originAnchor: {
    type: 'array',
    items: { type: 'string' },
    description: 'Evidence anchor（可重复）。',
  },
  upstreamCommand: {
    type: 'string',
    description: 'Upstream command.',
  },
  upstreamArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: 'Upstream authoritative artifact paths（可重复）。',
  },
  upstreamId: {
    type: 'array',
    items: { type: 'string' },
    description: 'Upstream item ids（可重复）。',
  },
  toolingTarget: {
    type: 'array',
    items: { type: 'string' },
    description: 'Tooling generator definition files（可重复）。',
  },
  blockedStage: {
    type: 'array',
    items: { type: 'string' },
    description: 'Blocked stages（可重复）。',
  },
  blockedArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: 'Blocked artifacts（可重复）。',
  },
  evidence: {
    type: 'array',
    items: { type: 'string' },
    description: 'Evidence summaries（可重复）。',
  },
  whyNotLocalFix: {
    type: 'string',
    description: 'Why the issue cannot be fixed locally.',
  },
  validationCommand: {
    type: 'string',
    description: 'Downstream validation command.',
  },
  payload: {
    type: 'string',
    description: 'feedback_candidate payload JSON file（只补缺；旧 create 参数表末行）。',
  },
  checkTemplate: {
    type: 'boolean',
    description: '只校验模板契约（--check-template）后退出。',
  },
  date: {
    type: 'string',
    description: 'YYYYMMDD date prefix（缺省今天；补录旧 UF 时用）。',
  },
  json: {
    type: 'boolean',
    description: 'JSON 输出。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>
