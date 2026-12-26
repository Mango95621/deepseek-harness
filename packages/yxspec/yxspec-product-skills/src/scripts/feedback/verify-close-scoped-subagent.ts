/**
 * UF verify execution strategy: status gate, verification path selection, and
 * verify-brief rendering with SHA-256 hashing (or halt on ambiguity).
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/feedback/verify-close-scoped-subagent
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as F from './feedback-ops.ts'
import type { JsonRecord } from './feedback-ops.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Verification path table keyed by origin stage. */
const VERIFY_PATHS: Readonly<Record<string, readonly [string, string]>> = {
  sqt_auto_test: ['A', '重跑 downstream.validation_command（如对应行为标签的 behave 自动化测试），新 TEST_REPORT 作 evidence'],
  sqt_script_gen: ['A', '重新 sync_tc + behave，sync_report + TEST_REPORT 作 evidence'],
  swe_unit_verify: ['A', '重跑对应验证能力，报告作 evidence'],
  swe_integration_verify: ['A', '重跑对应验证能力，报告作 evidence'],
  swe_arch: ['B', '重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产出物核对（路径 B）'],
  swe_analysis: ['B', '重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产出物核对（路径 B）'],
  swe_arch_if: ['B', '重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产出物核对（路径 B）'],
  swe_coding_plan: ['B', '重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产物核对（路径 B）'],
}

/** Verification approach for tooling-layer root causes. */
const TOOLING_PATH: readonly [string, string] = [
  'A',
  '重跑受影响的生成器命令产一份新样本，确认 §2.3 缺陷不再复现（路径 A）；'
    + '无法重跑时核对被改 command/skill/agent 文件是否已落实计划修正（路径 B）',
]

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

/** Render `{{KEY}}` placeholders with literal replacement values. */
function renderTemplate(text: string, values: Readonly<Record<string, string>>): string {
  let out = text
  for (const [key, value] of Object.entries(values)) {
    out = out.replaceAll(`{{${key}}}`, () => value)
  }
  return out
}

/** Build a JSON failure result. */
function fail(stop: string, issues: string[], rc = 2): ScriptResult {
  const payload = { ok: false, stop, issues }
  return { exitCode: rc, output: JSON.stringify(payload, null, 2), data: payload }
}

/**
 * Run the UF verify strategy.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const dispatchRootAbs = isAbsolute(args.dispatchRoot) ? args.dispatchRoot : resolve(cwd, args.dispatchRoot)
  const ufDisplay = join(args.feedbackDir, `${args.uf}.md`)
  const ufAbs = isAbsolute(ufDisplay) ? ufDisplay : resolve(cwd, ufDisplay)

  if (!existsSync(ufAbs)) {
    return fail('uf_not_found', [`${ufDisplay} 不存在`])
  }

  const [data] = F.loadUf(ufAbs)
  const status = pyTruthy(data.status) ? pyStr(data.status) : ''
  if (status !== 'fixed') {
    return fail('status_not_verifiable', [`status=${pyRepr(status)}≠fixed（verify 只允许 fixed 起手）`])
  }

  const origin = isRecord(data.origin) ? data.origin : {}
  const upstream = isRecord(data.upstream) ? data.upstream : {}
  const downstream = isRecord(data.downstream) ? data.downstream : {}
  const fix = isRecord(data.fix) ? data.fix : {}
  const originStage = pyTruthy(origin.stage) ? pyStr(origin.stage) : ''
  const layer = pyTruthy(upstream.root_cause_layer) ? pyStr(upstream.root_cause_layer) : 'artifact'
  const fixedArtifacts = F.normalizeList(fix.fixed_artifacts)
  const validationSource = pyTruthy(args.validationCommand)
    ? pyStr(args.validationCommand)
    : (pyTruthy(downstream.validation_command) ? pyStr(downstream.validation_command) : '')
  const validationCommand = validationSource

  let selected: readonly [string, string] | null = null
  if (layer === 'tooling') {
    selected = TOOLING_PATH
  } else if (Object.hasOwn(VERIFY_PATHS, originStage)) {
    const entry = VERIFY_PATHS[originStage]
    if (entry === undefined) throw new Error(`missing verify path: ${originStage}`)
    selected = entry
  } else if (fixedArtifacts.length > 0) {
    selected = ['B', '无可重跑命令但产物可判定：核对 fix.fixed_artifacts 是否满足 §2.3 期望（路径 B）']
  } else {
    const payload = {
      ok: true,
      halt: true,
      halt_reason: 'no_verifiable_path',
      uf: args.uf,
      status_kept: 'fixed',
      verify_path: 'none',
      detail: '既无可重跑命令、也无 fixed_artifacts 可判定',
      note: '半停询问，不落状态：按 HALF-STOP 格式回报用户（保持 fixed 不流转）',
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }
  const path = selected[0]
  const how = selected[1]

  if (path === 'A' && validationCommand === '') {
    const payload = {
      ok: true,
      halt: true,
      halt_reason: 'missing_validation_command',
      uf: args.uf,
      status_kept: 'fixed',
      verify_path: 'A',
      detail: '路径 A 需要重跑命令，但 UF 未声明 downstream.validation_command / origin.command',
      note: '半停询问验收方式，不落状态（保持 fixed）；或提供 --validation-command 后重跑本步',
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }

  const tplPath = resolveFeedbackAsset(
    cwd,
    join('verify-close-scoped-subagent', 'uf-verify-brief.md.tpl'),
  )
  let template: string
  try {
    template = readFileSync(tplPath, 'utf8')
  } catch (error) {
    return fail('brief_template_unreadable', [errorMessage(error), toPosix(tplPath)])
  }
  const dispatchRootDisplay = args.dispatchRoot.replace(/[\\/]+$/u, '')
  const brief = renderTemplate(template, {
    UF_ID: args.uf,
    STATUS: status,
    ORIGIN_STAGE: originStage,
    UPSTREAM_STAGE: pyTruthy(upstream.stage) ? pyStr(upstream.stage) : '',
    LAYER: layer,
    VERIFY_PATH: `路径 ${path} —— ${how}`,
    FIXED_ARTIFACTS: fixedArtifacts.join(', ') || '（空）',
    VALIDATION_COMMAND: validationCommand || '（未声明；路径 A 不可用，请走路径 B 或半停）',
    UF_PATH: ufDisplay,
    DISPATCH_DIR: dispatchRootDisplay,
  })
  mkdirSync(dispatchRootAbs, { recursive: true })
  const briefAbs = join(dispatchRootAbs, `uf-verify-${args.uf}.md`)
  writeFileSync(briefAbs, brief, 'utf8')
  const sha = createHash('sha256').update(brief, 'utf8').digest('hex')
  const payload = {
    ok: true,
    mode: 'verify',
    uf: args.uf,
    status,
    origin_stage: originStage,
    layer,
    verify_path: path,
    how,
    fixed_artifacts: fixedArtifacts,
    validation_command: validationCommand,
    prompt_file: toPosix(resolve(briefAbs)),
    prompt_sha256: sha,
    prompt_bytes: Buffer.byteLength(brief, 'utf8'),
    next: '同一条 assistant 消息内派发 subagent（或路径 A 直跑重跑命令）；拿到真实证据后调 record 槽记账',
  }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

/** Model-facing description of the UF verify execution strategy. */
export const description = 'UF verify 执行档机械段：门控 + 验收路径选择 + 核定 brief 落盘'

/** Operation parameters mirroring the original `verify-close-scoped-subagent.py` CLI flags. */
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
  dispatchRoot: {
    type: 'string',
    required: true,
    description: '核定 brief 落点（project/traceability/dispatch）。',
  },
  validationCommand: {
    type: 'string',
    description: '覆盖/补充 UF 的 downstream.validation_command。',
  },
  fixedArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: '覆盖 UF 的 fix.fixed_artifacts（可选）。',
  },
  json: {
    type: 'boolean',
    description: 'JSON 输出（默认亦为 JSON）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>
