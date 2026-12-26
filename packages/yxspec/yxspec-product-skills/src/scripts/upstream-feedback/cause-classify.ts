/**
 * Root-cause ownership classification (`local` / `upstream` / `scope_change` /
 * `unknown`): validates classification inputs, recommends the upstream stage
 * and typical artifacts, and writes the idempotent root-cause assessment JSON.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/upstream-feedback/cause-classify
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Valid root-cause owner values. */
export const OWNER_VALUES = ['local', 'upstream', 'scope_change', 'unknown'] as const
/** Valid root-cause layer values. */
export const LAYER_VALUES = ['artifact', 'tooling'] as const

interface StageTableRow {
  stage: string
  artifacts: readonly string[]
  problem: string
  keywords: readonly string[]
}

/** Upstream problem type to recommended stage/artifact table. */
export const STAGE_TABLE: readonly StageTableRow[] = [
  {
    stage: 'sys_elicitation',
    artifacts: ['project/specs/prd/prd-{spec_id}.md'],
    problem: 'PRD/SOR 条目缺失或客户范围变化',
    keywords: ['prd', 'sor', '客户范围', '需求范围', '范围变化', 'elicitation'],
  },
  {
    stage: 'change',
    artifacts: ['project/specs/prd/prd-{spec_id}.md'],
    problem: '客户/SOR/需求范围变化（走变更管理建 CR）',
    keywords: ['变更', 'cr', 'change', '范围变更'],
  },
  {
    stage: 'sys_analysis',
    artifacts: ['project/specs/sys/sys-req-{spec_id}.md'],
    problem: 'SYS 需求矛盾/不可追溯',
    keywords: ['sys-req', '系统需求', 'sys 需求', 'sr-', 'sys_analysis'],
  },
  {
    stage: 'swe_analysis',
    artifacts: ['project/specs/sw-srs/sw-srs-{spec_id}.md'],
    problem: 'SW-SRS / SWR 漏写、歧义、错误',
    keywords: ['swr', 'sw-srs', 'swe_analysis', '软件需求'],
  },
  {
    stage: 'swe_arch',
    artifacts: ['project/specs/sw-arch/sw-arch-{spec_id}.md'],
    problem: 'SW-ARCH / SW-IF / Registry / mapping 错误',
    keywords: ['sw-arch', 'sw-if', 'registry', 'mapping', '接口契约', '模块映射', 'derived_from'],
  },
  {
    stage: 'sqt_strategy',
    artifacts: ['project/specs/sqt/sqt-tp-{spec_id}.md'],
    problem: '测试策略上游错误',
    keywords: ['sqt-tp', '测试策略', 'sqt_strategy'],
  },
  {
    stage: 'sqt_case_design',
    artifacts: ['project/specs/sqt/sqt-tc-{spec_id}.md'],
    problem: '测试用例/脚本上游错误',
    keywords: ['sqt-tc', '测试用例', '用例设计', 'sqt_case_design'],
  },
]

/** Owner to follow-up routing table. */
export const ROUTING: Readonly<Record<string, Readonly<{ action: string; command: string; stage: string }>>> = {
  upstream: { action: 'feedback_candidate', command: '{prefix}:feedback create', stage: '' },
  scope_change: { action: 'change_request', command: '{prefix}:change', stage: 'change' },
  local: { action: 'fix_local', command: '', stage: '' },
  unknown: { action: 'collect_evidence', command: '', stage: '' },
}

const DEFAULT_UPSTREAM_SOURCE = '未声明（本轮由调用方未提供；请在 --problem-source 给出发现处命令/stage/产物）'

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python `str()` for scalar values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyStr(item)).join(', ')}]`
  if (typeof value === 'object') return JSON.stringify(value)
  return ''
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Python-style JSON (sorted keys and default separators) used for input hashing. */
function pyJsonDumps(value: unknown, sortKeys: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(item => pyJsonDumps(item, sortKeys)).join(', ')}]`
  if (isRecord(value)) {
    let keys = Object.keys(value).filter(key => value[key] !== undefined)
    if (sortKeys) keys = keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${keys.map(key => `${JSON.stringify(key)}: ${pyJsonDumps(value[key], sortKeys)}`).join(', ')}}`
  }
  return 'null'
}

/** Emit a result as pretty or Python-compact JSON. */
function emit(obj: JsonRecord, asJson: boolean, rc: number): ScriptResult {
  const output = asJson ? JSON.stringify(obj, null, 2) : pyJsonDumps(obj, false)
  return { exitCode: rc, output, data: obj }
}

/** Local ISO timestamp with second precision. */
function nowIsoSeconds(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** SHA-256 hex digest of UTF-8 text. */
function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Normalize a path to repo-relative POSIX when absolute and inside the repo. */
function normPath(raw: string, repoRoot: string | null): string {
  if (raw === '') return ''
  const s = raw.replaceAll('\\', '/').trim()
  if (repoRoot !== null) {
    try {
      if (isAbsolute(s)) {
        const resolved = resolve(s)
        const rel = relative(repoRoot, resolved)
        if (rel === '') return '.'
        if (!rel.startsWith('..') && !isAbsolute(rel)) return toPosix(rel)
      }
    } catch (_error) {
      return s
    }
  }
  return s
}

/** Suggest candidate upstream stages from problem text keywords. */
function stageHint(text: string): string[] {
  const low = (text || '').toLowerCase()
  const hits: string[] = []
  for (const row of STAGE_TABLE) {
    if (row.keywords.some(keyword => low.includes(keyword.toLowerCase()))) {
      if (!hits.includes(row.stage)) hits.push(row.stage)
    }
  }
  return hits
}

/** Return typical artifacts for a stage. */
function typicalArtifacts(stage: string): string[] {
  for (const row of STAGE_TABLE) {
    if (row.stage === stage) return [...row.artifacts]
  }
  return []
}

/**
 * Run root-cause classification.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and classification summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const repoRoot = isAbsolute(args.repoRoot) ? resolve(args.repoRoot) : resolve(cwd, args.repoRoot)
  const outAbs = isAbsolute(args.out) ? args.out : resolve(repoRoot, args.out)
  const outDisplay = toPosix(outAbs)
  const problem = (args.problem ?? '').trim()
  const jsonOut = args.json === true
  if (problem === '') {
    return emit({ ok: false, error: '缺 --problem（当前问题描述为空）' }, jsonOut, 2)
  }

  const owner = args.owner
  const layer = args.layer
  const routingBase = ROUTING[owner]
  const routing: JsonRecord = routingBase !== undefined ? { ...routingBase } : {}
  const routingPrefix = args.routingPrefix ?? 'yxspec'
  routing.command = pyStr(routing.command).replaceAll('{prefix}', routingPrefix)
  const upstreamStage = args.upstreamStage ?? ''
  if (owner === 'scope_change') {
    routing.stage = 'change'
  } else if (owner === 'upstream') {
    routing.stage = upstreamStage
  }

  if ((owner === 'upstream' || owner === 'scope_change') && upstreamStage === '') {
    return emit({
      ok: false,
      error: `owner=${owner} 必须给 --upstream-stage（推荐上游阶段）`,
      issues: ['missing:upstream_stage'],
    }, jsonOut, 2)
  }

  const blockingQuestionRaw = args.blockingQuestion ?? ''
  if (owner === 'unknown' && upstreamStage === '') {
    return emit({
      ok: false,
      stopped: true,
      error: 'owner=unknown 且无推定上游阶段：证据不足，按设计停步（补齐 --problem-source/'
        + '--upstream-stage 或定位证据锚点后重跑）',
      missing_required_fields: ['upstream_stage', 'origin_anchors'],
      blocking_question: blockingQuestionRaw || '请补：该问题对应的上游权威产物路径与上游条目 ID（或生成器文件路径）。',
    }, jsonOut, 3)
  }

  const issueType = args.issueType ?? ''
  const originStage = args.originStage ?? ''
  const originCommand = args.originCommand ?? ''
  const originArtifact = args.originArtifact ?? ''
  const originAnchor = [...(args.originAnchor ?? [])]
  const upstreamArtifactRaw = [...(args.upstreamArtifact ?? [])]
  const upstreamIdRaw = [...(args.upstreamId ?? [])]
  const hints = stageHint(`${problem} ${issueType} ${originArtifact}`)
  const recStage = upstreamStage !== '' ? upstreamStage : (hints[0] ?? '')
  let upstreamArtifacts = upstreamArtifactRaw
    .filter(item => item.trim() !== '')
    .map(item => normPath(item, repoRoot))
  if (
    upstreamArtifacts.length === 0
    && recStage !== ''
    && (owner === 'upstream' || owner === 'scope_change')
  ) {
    upstreamArtifacts = typicalArtifacts(recStage)
  }

  const feedbackReady = owner === 'upstream'
  const anchors = originAnchor.filter(item => item.trim() !== '')
  const inputPayload = {
    problem,
    owner,
    layer,
    stage: recStage,
    origin: [originStage, originCommand, originArtifact, originAnchor],
    upstream: [upstreamArtifactRaw, upstreamIdRaw],
  }
  const doc: JsonRecord = {
    schema: 'yxspec.upstream-feedback-cause/v1',
    generated_at: nowIsoSeconds(),
    root_cause_owner: owner,
    root_cause_layer: layer,
    recommended_upstream_stage: recStage,
    recommended_upstream_artifacts: upstreamArtifacts,
    feedback_command_ready: feedbackReady,
    reason: problem,
    problem_source: (args.problemSource ?? '') || DEFAULT_UPSTREAM_SOURCE,
    issue_type_hint: issueType,
    stage_hints: hints,
    origin: {
      stage: originStage,
      command: originCommand,
      artifact: normPath(originArtifact, repoRoot),
      anchors,
      evidence_summary: args.evidence ?? '',
    },
    upstream: {
      stage: recStage,
      artifacts: upstreamArtifacts,
      item_ids: upstreamIdRaw.filter(item => item.trim() !== ''),
    },
    routing,
    blocking_question: blockingQuestionRaw,
    input_sha256: sha256Text(pyJsonDumps(inputPayload, true)),
    written_by: 'cause/classify',
  }

  if (existsSync(outAbs) && args.force !== true) {
    let prev: JsonRecord = {}
    try {
      const raw: unknown = JSON.parse(readFileSync(outAbs, 'utf8'))
      prev = isRecord(raw) ? raw : {}
    } catch (_error) {
      prev = {}
    }
    if (prev.input_sha256 === doc.input_sha256) {
      return emit({
        ok: true,
        skipped: 'idempotent',
        out: normPath(outDisplay, repoRoot),
        root_cause_owner: owner,
        root_cause_layer: layer,
        recommended_upstream_stage: recStage,
        feedback_command_ready: feedbackReady,
        anchors: anchors.length,
        upstream_artifacts: upstreamArtifacts.length,
      }, jsonOut, 0)
    }
    return emit({
      ok: false,
      error: `判定件已存在且输入不同：${outDisplay}（重判请先删除该产物，或用 --force 显式覆盖）`,
    }, jsonOut, 2)
  }

  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  const rc = owner === 'local' ? 3 : 0
  return emit({
    ok: true,
    out: normPath(outDisplay, repoRoot),
    root_cause_owner: owner,
    root_cause_layer: layer,
    recommended_upstream_stage: recStage,
    feedback_command_ready: feedbackReady,
    anchors: anchors.length,
    upstream_artifacts: upstreamArtifacts.length,
    stopped: owner === 'local',
    note: owner === 'local'
      ? 'owner=local：本命令完成即止，不产候选——直接修当前阶段（判定件已留痕供回溯）'
      : '',
  }, jsonOut, rc)
}

/** Model-facing description of the root-cause classifier. */
export const description = '根因归属判定（cause/classify）'

/** Operation parameters mirroring the original `cause-classify.py` CLI flags. */
export const parameters = {
  problem: {
    type: 'string',
    description: '当前问题描述（失败门禁/审查偏离/unresolved 条目）。',
  },
  problemSource: {
    type: 'string',
    description: '现象来源（命令/stage/产物路径）。',
  },
  owner: {
    type: 'string',
    enum: [...OWNER_VALUES],
    required: true,
    description: '根因归属。',
  },
  layer: {
    type: 'string',
    enum: [...LAYER_VALUES],
    required: true,
    description: '根因层级。',
  },
  upstreamStage: {
    type: 'string',
    description: '推荐上游阶段（owner=upstream/scope_change 必填）。',
  },
  originStage: {
    type: 'string',
    description: '发现问题的阶段。',
  },
  originCommand: {
    type: 'string',
    description: '发现问题的命令（如 yxspec:swe-arch）。',
  },
  originArtifact: {
    type: 'string',
    description: '发现问题的下游产物或中间产物路径。',
  },
  originAnchor: {
    type: 'array',
    items: { type: 'string' },
    description: '证据锚点（章节/行号/Step 名，可重复）。',
  },
  evidence: {
    type: 'string',
    description: '一句话证据摘要。',
  },
  upstreamArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: '典型上游权威产物路径（可重复）。',
  },
  upstreamId: {
    type: 'array',
    items: { type: 'string' },
    description: '上游条目 ID（如 SWR/SR/PRD ID，可重复）。',
  },
  blockingQuestion: {
    type: 'string',
    description: '要求用户补齐的最小必要信息。',
  },
  issueType: {
    type: 'string',
    description: '问题类型提示（missing/ambiguous/conflict/trace_gap/contract_gap/stale_input/wrong_level/protocol_gap/other）。',
  },
  out: {
    type: 'string',
    required: true,
    description: '判定件落盘路径（config.cause_file）。',
  },
  repoRoot: {
    type: 'string',
    required: true,
    description: '工作区根（绝对路径归一用；禁默认值）。',
  },
  routingPrefix: {
    type: 'string',
    default: 'yxspec',
    description: '命令引用前缀（config.routing_prefix）。',
  },
  force: {
    type: 'boolean',
    description: '显式覆盖已存在的判定件（默认幂等跳过）。',
  },
  json: {
    type: 'boolean',
    description: 'stdout 吐判定计数（台账数据源）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>
