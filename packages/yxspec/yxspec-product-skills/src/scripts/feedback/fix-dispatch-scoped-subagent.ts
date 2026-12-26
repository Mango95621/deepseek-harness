/**
 * UF fix execution strategy: gates, root-cause layer routing, dispatch-table
 * lookup, and brief/tooling-plan rendering with SHA-256 hashes.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/feedback/fix-dispatch-scoped-subagent
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as F from './feedback-ops.ts'
import type { JsonRecord } from './feedback-ops.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** UF statuses from which fix execution may start. */
const FIXABLE_STATUSES = ['open', 'verify_failed'] as const

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Type guard for arrays whose elements are all JSON object records. */
function isRecordArray(value: unknown): value is JsonRecord[] {
  return Array.isArray(value) && value.every(item => isRecord(item))
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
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

/** Python-style repr for status messages. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const escaped = value
      .replaceAll('\\', '\\\\')
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\t', '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replaceAll("'", "\\'")}'`
  }
  return pyStr(value)
}

/** Python-style list repr for status messages. */
function pyListRepr(items: readonly unknown[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

const SOURCE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..')

/** Resolve an internal feedback asset from workspace candidates. */
function resolveFeedbackAsset(cwd: string, asset: string): string {
  const candidates = [
    resolve(cwd, 'project/traceability/mounts/assets', asset),
    resolve(cwd, '.agents/skills/yxspec-feedback/assets', asset),
    resolve(cwd, '.claude/skills/yxspec-feedback/assets', asset),
    resolve(cwd, 'yxspec-skills/yxspec/yxspec-feedback/assets', asset),
    resolve(SOURCE_REPO_ROOT, 'yxspec-skills/yxspec/yxspec-feedback/assets', asset),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[candidates.length - 1] ?? resolve(cwd, asset)
}

/** Resolve a path for I/O against cwd. */
function resolveIo(path: string, cwd: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/** Render `{{KEY}}` placeholders with literal replacement values. */
function renderTemplate(text: string, values: Readonly<Record<string, string>>): string {
  let out = text
  for (const [key, value] of Object.entries(values)) {
    out = out.replaceAll(`{{${key}}}`, () => value)
  }
  return out
}

/** Build a failure result preserving JSON or text output. */
function fail(stop: string, issues: string[], asJson: boolean, rc = 2): ScriptResult {
  const payload = { ok: false, stop, issues }
  const output = asJson
    ? JSON.stringify(payload, null, 2)
    : [`[STOP] ${stop}`, ...issues.map(issue => `  - ${issue}`)].join('\n')
  return { exitCode: rc, output, data: payload }
}

/** Mutable parameter view with predictable defaults. */
interface DispatchArgs {
  uf: string
  feedbackDir: string
  repoRoot: string
  mode: string
  dispatchTable: string
  dispatchRoot: string
  planDir: string
  scope: string
  fixedArtifact: string[]
  force: boolean
  json: boolean
}

/**
 * Run the UF fix dispatch strategy.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const work: DispatchArgs = {
    uf: args.uf,
    feedbackDir: args.feedbackDir,
    repoRoot: args.repoRoot,
    mode: args.mode ?? 'execute',
    dispatchTable: args.dispatchTable,
    dispatchRoot: args.dispatchRoot,
    planDir: args.planDir,
    scope: args.scope ?? '',
    fixedArtifact: [...(args.fixedArtifact ?? [])],
    force: args.force === true,
    json: args.json === true,
  }
  const cwd = ctx.cwd
  const dispatchRootAbs = resolveIo(work.dispatchRoot, cwd)
  const ufDisplay = join(work.feedbackDir, `${work.uf}.md`)
  const ufAbs = resolveIo(ufDisplay, cwd)

  if (!existsSync(ufAbs)) {
    return fail('uf_not_found', [`${ufDisplay} 不存在`], work.json)
  }

  const [data] = F.loadUf(ufAbs)
  const statusRaw = data.status
  const status = pyTruthy(statusRaw) ? pyStr(statusRaw) : ''
  if (!(FIXABLE_STATUSES as readonly string[]).includes(status)) {
    return fail(
      'status_not_fixable',
      [`status=${pyRepr(status)} 不在 ${pyListRepr(FIXABLE_STATUSES)}（fix 只允许 open|verify_failed 起手）`],
      work.json,
    )
  }

  const origin = isRecord(data.origin) ? data.origin : {}
  const upstream = isRecord(data.upstream) ? data.upstream : {}
  const downstream = isRecord(data.downstream) ? data.downstream : {}
  const layerRaw = upstream.root_cause_layer
  const layer = pyTruthy(layerRaw) ? pyStr(layerRaw) : 'artifact'
  const upstreamStageRaw = upstream.stage
  const upstreamStage = pyTruthy(upstreamStageRaw) ? pyStr(upstreamStageRaw) : ''
  const itemIds = F.normalizeList(upstream.item_ids)
  const upstreamArtifacts = F.normalizeList(upstream.artifacts)
  const toolingTargets = F.normalizeList(upstream.tooling_targets)

  if (work.mode === 'record-only') {
    if (work.fixedArtifact.length === 0) {
      return fail(
        'missing_fixed_artifact',
        ['--fixed-artifact ≥1（记账档必填，真实改动文件）'],
        work.json,
      )
    }
    const payload = {
      ok: true,
      mode: 'record-only',
      uf: work.uf,
      status,
      layer,
      fixed_artifacts: [...work.fixedArtifact],
      next: '调 record 槽记账落 fixed',
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }

  if (layer === 'tooling') {
    if (toolingTargets.length === 0) {
      return fail(
        'missing_tooling_targets',
        ['root_cause_layer=tooling 须有 upstream.tooling_targets（生成器定义文件）'],
        work.json,
      )
    }
    const planDirAbs = resolveIo(work.planDir, cwd)
    const planDisplay = join(work.planDir, `${work.uf}-fix-plan.md`)
    const planAbs = resolveIo(planDisplay, cwd)
    if (existsSync(planAbs) && !work.force) {
      const payload = {
        ok: true,
        mode: 'tooling-plan',
        halt: true,
        halt_reason: 'plan_exists',
        plan: planDisplay,
        status_kept: status,
        note: '计划已存在，保持 HALT：等人工批准；批准后人工编辑工具文件，再跑 record 槽记账',
      }
      return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
    }
    const tplPath = resolveFeedbackAsset(
      cwd,
      join('fix-dispatch-scoped-subagent', 'uf-tooling-plan.md.tpl'),
    )
    let template: string
    try {
      template = readFileSync(tplPath, 'utf8')
    } catch (error) {
      return fail(
        'plan_template_unreadable',
        [errorMessage(error), toPosix(tplPath)],
        work.json,
        2,
      )
    }
    const body = renderTemplate(template, {
      UF_ID: work.uf,
      STATUS: status,
      ORIGIN_STAGE: pyTruthy(origin.stage) ? pyStr(origin.stage) : '',
      UPSTREAM_STAGE: upstreamStage,
      UF_PATH: ufDisplay,
      TOOLING_TARGETS: toolingTargets.map(target => `  - ${target}`).join('\n') || '  - （无）',
    })
    mkdirSync(planDirAbs, { recursive: true })
    writeFileSync(planAbs, body, 'utf8')
    const targetHashes: Record<string, string> = {}
    for (const target of toolingTargets) {
      const targetAbs = resolveIo(target, cwd)
      try {
        if (statSync(targetAbs).isFile()) {
          targetHashes[target] = createHash('sha256')
            .update(readFileSync(targetAbs))
            .digest('hex')
            .slice(0, 16)
        } else {
          targetHashes[target] = 'missing'
        }
      } catch (_error) {
        targetHashes[target] = 'missing'
      }
    }
    const payload = {
      ok: true,
      mode: 'tooling-plan',
      halt: true,
      halt_reason: 'await_human_approval',
      plan: planDisplay,
      tooling_targets: toolingTargets,
      target_hashes: targetHashes,
      status_kept: status,
      note: '强制人工审核门：批准前不触碰任何工具文件、状态不流转；'
        + '批准后人工编辑 → 跑 uf-fix record 槽（--plan-summary/--plan-approved-at）落 fixed',
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }

  if (itemIds.length === 0) {
    return fail(
      'missing_item_ids',
      ['root_cause_layer=artifact 须有 upstream.item_ids（scoped 修复范围）'],
      work.json,
    )
  }
  const scope = work.scope !== ''
    ? work.scope
    : `item_ids = ${itemIds.join(', ')}（叠加 UF 正文 §2.3 期望修复结果）`

  const dispatchTableAbs = resolveIo(work.dispatchTable, cwd)
  let table: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(dispatchTableAbs, 'utf8'))
    if (!isRecord(parsed)) throw new Error('dispatch table root must be an object')
    table = parsed
  } catch (error) {
    return fail('dispatch_table_unreadable', [errorMessage(error), work.dispatchTable], work.json, 2)
  }
  const entriesRaw = table.entries
  const entries = isRecordArray(entriesRaw) ? entriesRaw : []
  const entry = entries.find(candidate => candidate.upstream_stage === upstreamStage)
  if (entry === undefined) {
    const fallbackRaw = table.fallback
    const fallback = pyTruthy(fallbackRaw) ? fallbackRaw : 'record-only'
    const fallbackHint = Object.hasOwn(table, 'fallback_hint') ? table.fallback_hint : ''
    const payload = {
      ok: false,
      stop: 'no_fix_command',
      fallback,
      fallback_hint: fallbackHint,
      issues: [`upstream.stage=${pyRepr(upstreamStage)} 不在 fix 派发表 → 回退记账档，提示人工修复`],
    }
    return { exitCode: 2, output: JSON.stringify(payload, null, 2), data: payload }
  }
  const fixCommand = pyTruthy(entry.fix_command) ? pyStr(entry.fix_command) : ''
  const altRaw = entry.alt
  const alt = Array.isArray(altRaw) ? altRaw : (pyTruthy(altRaw) ? Array.from(pyStr(altRaw)) : [])
  const fixCommandFull = alt.length > 0
    ? [fixCommand, ...alt.map(item => pyStr(item))].join(' / ')
    : fixCommand

  const tplPath = resolveFeedbackAsset(cwd, join('fix-dispatch-scoped-subagent', 'uf-fix-brief.md.tpl'))
  let template: string
  try {
    template = readFileSync(tplPath, 'utf8')
  } catch (error) {
    return fail('brief_template_unreadable', [errorMessage(error), toPosix(tplPath)], work.json, 2)
  }
  const validationRaw = downstream.validation_command
  const validationCommand = pyTruthy(validationRaw) ? pyStr(validationRaw) : '（未声明）'
  const dispatchRootDisplay = work.dispatchRoot.replace(/[\\/]+$/u, '')
  const brief = renderTemplate(template, {
    UF_ID: work.uf,
    STATUS: status,
    ORIGIN_STAGE: pyTruthy(origin.stage) ? pyStr(origin.stage) : '',
    UPSTREAM_STAGE: upstreamStage,
    FIX_COMMAND: fixCommandFull,
    SCOPE: scope,
    UF_PATH: ufDisplay,
    UPSTREAM_ARTIFACTS: upstreamArtifacts.join(', ') || '（空）',
    UPSTREAM_ITEM_IDS: itemIds.join(', '),
    VALIDATION_COMMAND: validationCommand,
    DISPATCH_DIR: dispatchRootDisplay,
  })
  mkdirSync(dispatchRootAbs, { recursive: true })
  const briefAbs = join(dispatchRootAbs, `uf-fix-${work.uf}.md`)
  writeFileSync(briefAbs, brief, 'utf8')
  const sha = createHash('sha256').update(brief, 'utf8').digest('hex')
  const payload = {
    ok: true,
    mode: 'artifact-scoped',
    uf: work.uf,
    status,
    upstream_stage: upstreamStage,
    fix_command: fixCommandFull,
    item_ids: itemIds,
    scope,
    prompt_file: toPosix(resolve(briefAbs)),
    prompt_sha256: sha,
    prompt_bytes: Buffer.byteLength(brief, 'utf8'),
    record_trace: `${dispatchRootDisplay}/${work.uf}.invocation.json`,
    next: '同一条 assistant 消息内派发 subagent；回报 ok + 真实改动文件后调 record 槽记账落 fixed',
  }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

/** Model-facing description of the UF fix execution strategy. */
export const description = 'UF fix 执行档机械段：门控 + 派发表路由 + brief/plan 落盘'

/** Operation parameters mirroring the original `fix-dispatch-scoped-subagent.py` CLI flags. */
export const parameters = {
  uf: {
    type: 'string',
    required: true,
    description: 'UF-ID（如 UF-20260529-001）。',
  },
  feedbackDir: {
    type: 'string',
    required: true,
    description: 'Feedback directory (project/feedback).',
  },
  repoRoot: {
    type: 'string',
    required: true,
    description: 'Workspace root.',
  },
  mode: {
    type: 'string',
    enum: ['execute', 'record-only'],
    default: 'execute',
    description: 'execute=执行档（默认）；record-only=记账档门控。',
  },
  dispatchTable: {
    type: 'string',
    required: true,
    description: 'fix 派发表 JSON（assets/fix-dispatch-table.json）。',
  },
  dispatchRoot: {
    type: 'string',
    required: true,
    description: '派发 brief 落点（project/traceability/dispatch）。',
  },
  planDir: {
    type: 'string',
    required: true,
    description: 'tooling 修改计划落点（project/feedback/plans）。',
  },
  scope: {
    type: 'string',
    description: '覆盖默认 scope（默认取 upstream.item_ids + §2.3 期望）。',
  },
  fixedArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: '记账档门控：真实改动文件（≥1）。',
  },
  force: {
    type: 'boolean',
    description: '已存在 plan 时重写（默认：存在即保持 HALT）。',
  },
  json: {
    type: 'boolean',
    description: 'JSON 输出（默认亦为 JSON）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>
