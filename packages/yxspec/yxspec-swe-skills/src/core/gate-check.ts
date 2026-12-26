/**
 * Coordinator pre-gate for the plan / do / verify commands: required-file and
 * contract-registry checks, submodule initialization, reconcile, module-status
 * distribution, unresolved blocking scan, review gate, and recommendation.
 * Converted from the identical 534-line `gate_check.py` in the SWE coding skills.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/gate-check
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  PlanFileNotFoundError,
  pyRepr,
  pyStr,
  pyTruthy,
  readIndex,
  readResolution,
} from './plan-io.ts'
import type { YamlRecord } from './plan-io.ts'
import { reconcilePipelineState, resolveStateFile } from './pipeline-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Timeout for `git submodule status`. */
const SUBMODULE_STATUS_TIMEOUT = 10

/** Resolve a possibly relative path against a root directory. */
function resolveAt(path: string, rootDir: string): string {
  return resolve(rootDir, path)
}

/** Message text from an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Run pipeline reconcile for the gate, converting failures into the wrapper
 * result object the original subprocess wrapper produced.
 * @param root - workspace root.
 * @param readOnly - pass dry-run to reconcile.
 * @returns reconcile summary (or an error-wrapper mapping).
 */
export function reconcileForGate(root: string, readOnly = false): YamlRecord {
  try {
    const outcome = reconcilePipelineState({ root, dryRun: readOnly })
    return outcome.summary
  } catch (error) {
    const exitCode = error instanceof PlanFileNotFoundError ? 2 : 1
    return { drift: [], exit_code: exitCode, stderr: errorText(error) }
  }
}

/**
 * Validate the SWE.4 contract registry (existence, schema, validation status, fields).
 * @param registryFile - registry path as provided by the caller.
 * @param rootDir - base directory for relative paths.
 * @returns status and detail message.
 */
export function checkRegistry(registryFile: string, rootDir = process.cwd()): YamlRecord {
  if (!pyTruthy(registryFile)) {
    return { status: 'skip', detail: '未指定 --registry-file，跳过契约注册表校验' }
  }
  const path = resolveAt(registryFile, rootDir)
  if (!existsSync(path)) {
    return {
      status: 'missing',
      detail: `契约注册表不存在：${registryFile}（先执行软件接口规范流程 yxspec-swe-arch-if）`,
    }
  }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { status: 'invalid', detail: `契约注册表解析失败：${errorText(error)}` }
  }
  const record = isRecord(data) ? data : {}
  if (record.schema !== 'yxspec.sw-contract-registry/v1') {
    return { status: 'invalid', detail: 'schema 不符 yxspec.sw-contract-registry/v1' }
  }
  const validation = record.validation
  const validationStatus = isRecord(validation) ? validation.status : null
  if (validationStatus !== 'pass' && validationStatus !== 'pass_with_override') {
    return {
      status: 'invalid',
      detail: `validation.status=${pyRepr(validationStatus)}，`
        + '需 pass/pass_with_override（先执行软件接口规范流程 yxspec-swe-arch-if）',
    }
  }
  if (!(pyTruthy(record.module_catalog) && pyTruthy(record.swr_ownership))) {
    return { status: 'invalid', detail: '缺 module_catalog 或 swr_ownership' }
  }
  if (!Object.hasOwn(record, 'interface_contract') || record.interface_contract === null) {
    return { status: 'invalid', detail: '缺 interface_contract' }
  }
  return { status: 'ok', detail: 'contract registry ready' }
}

/**
 * Verify required input files for the selected command.
 * @param command - plan, do, or verify.
 * @param archFile - SW-ARCH path.
 * @param srsFile - SW-SRS path.
 * @param indexFile - INDEX path.
 * @param registryFile - contract registry path (plan only).
 * @param rootDir - base directory for relative paths.
 * @returns status map.
 */
export function checkRequiredFiles(
  command: string,
  archFile: string,
  srsFile: string,
  indexFile: string,
  registryFile = '',
  rootDir = process.cwd(),
): YamlRecord {
  const result: YamlRecord = {}
  const exists = (path: string): boolean => pyTruthy(path) && existsSync(resolveAt(path, rootDir))
  if (command === 'plan') {
    result.arch = exists(archFile) ? 'ok' : 'missing'
    result.srs = exists(srsFile) ? 'ok' : 'missing'
    result.index = 'ok'
    const reg = checkRegistry(registryFile, rootDir)
    result.registry = reg.status
    result.registry_detail = reg.detail
  } else if (command === 'do') {
    result.index = existsSync(resolveAt(indexFile, rootDir)) ? 'ok' : 'missing'
    result.arch = exists(archFile) ? 'ok' : 'optional'
    result.srs = exists(srsFile) ? 'ok' : 'optional'
  } else if (command === 'verify') {
    result.index = existsSync(resolveAt(indexFile, rootDir)) ? 'ok' : 'missing'
    result.arch = 'optional'
    result.srs = 'optional'
  }
  return result
}

/**
 * List uninitialized git submodules (lines starting with `-`).
 * @param rootDir - repository root.
 * @returns submodule paths.
 */
export function checkSubmodules(rootDir = process.cwd()): string[] {
  const result = spawnSync('git', ['submodule', 'status'], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: SUBMODULE_STATUS_TIMEOUT * 1000,
    windowsHide: true,
  })
  if (result.error !== undefined || result.status !== 0) return []
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const uninit: string[] = []
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('-')) continue
    const parts = line.slice(1).trim().split(/\s+/).filter(part => part.length > 0)
    if (parts.length >= 2 && parts[1] !== undefined) uninit.push(parts[1])
  }
  return uninit
}

/**
 * Scan plan files referenced by INDEX for unresolved items with severity `blocking`.
 * @param indexFile - INDEX path (relative to `rootDir` or absolute).
 * @param rootDir - base directory for relative paths.
 * @returns blocking-item records.
 */
export function scanUnresolvedBlocking(indexFile: string, rootDir = process.cwd()): YamlRecord[] {
  const blocking: YamlRecord[] = []
  const indexAbs = resolveAt(indexFile, rootDir)
  if (!existsSync(indexAbs)) return blocking
  let data: YamlRecord
  try {
    data = readIndex(indexAbs, { rootDir })
  } catch (_error) {
    return blocking
  }
  const modules = Array.isArray(data.modules) ? data.modules : []
  for (const module of modules) {
    if (!isRecord(module)) continue
    const planFile = module.plan_file
    if (!pyTruthy(planFile)) continue
    const planText = pyStr(planFile)
    const planAbs = resolveAt(planText, rootDir)
    if (!existsSync(planAbs)) continue
    try {
      const res = readResolution(planAbs, { rootDir })
      const pending = Array.isArray(res.unresolved_pending) ? res.unresolved_pending : []
      for (const item of pending) {
        if (!isRecord(item)) continue
        if (item.severity !== 'blocking') continue
        const rawTopic = pyTruthy(item.topic) ? pyStr(item.topic) : ''
        blocking.push({
          plan_file: planText,
          u_id: Object.hasOwn(item, 'id') ? item.id : 'U-?',
          topic: rawTopic.slice(0, 80),
          severity: 'blocking',
        })
      }
    } catch (_error) {
      // Malformed plan files are skipped, matching the warning-only original.
      continue
    }
  }
  return blocking
}

/**
 * Normalize a module id for review-gate matching.
 * @param modId - module id in any punctuation/case form.
 * @returns uppercase alphanumeric id.
 */
export function normMod(modId: string): string {
  return (modId || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
}

/**
 * Scan the newest `review-swe_coding_plan-*.md` report for its verdict and reviewed modules.
 * @param planDir - coding-plan task directory.
 * @param rootDir - base directory for relative paths.
 * @returns report path, verdict, and module id sets.
 */
export function scanCodingPlanReview(planDir: string, rootDir = process.cwd()): {
  report: string | null
  verdict: string | null
  reviewed_modules: Set<string>
  rejected_modules: Set<string>
} {
  const result = {
    report: null as string | null,
    verdict: null as string | null,
    reviewed_modules: new Set<string>(),
    rejected_modules: new Set<string>(),
  }
  const planAbs = resolveAt(planDir, rootDir)
  if (!existsSync(planAbs)) return result
  let names: string[]
  try {
    names = readdirSync(planAbs)
      .filter(name => name.startsWith('review-swe_coding_plan-') && name.endsWith('.md'))
      .sort()
  } catch (_error) {
    return result
  }
  if (names.length === 0) return result
  const latest = names[names.length - 1] ?? ''
  const reportAbs = join(planAbs, latest)
  result.report = planDir.endsWith('/') || planDir.endsWith('\\')
    ? `${planDir.replace(/\\/g, '/')}${latest}`
    : `${planDir.replace(/\\/g, '/')}/${latest}`
  let text: string
  try {
    text = readFileSync(reportAbs, 'utf8')
  } catch (_error) {
    return result
  }
  const verdictMatch = /审查结论.*?\b(approved|conditional|rejected)\b/i.exec(text)
  if (verdictMatch !== null && verdictMatch[1] !== undefined) {
    result.verdict = verdictMatch[1].toLowerCase()
  }
  const moduleRe = /\bMOD[-_]?(\d{2,4})\b/g
  let match: RegExpExecArray | null
  while ((match = moduleRe.exec(text)) !== null) {
    result.reviewed_modules.add(`MOD${match[1] ?? ''}`)
  }
  return result
}

/**
 * Load module status counts from the pipeline state file, falling back to INDEX.
 * @param statePath - pipeline_state.json path.
 * @param indexFile - INDEX path.
 * @param rootDir - base directory for relative paths.
 * @returns status counts and planned module ids.
 */
export function loadStatusCounts(
  statePath: string,
  indexFile: string,
  rootDir = process.cwd(),
): { modulesByStatus: Record<string, number>; plannedModuleIds: string[] } {
  const modulesByStatus: Record<string, number> = {}
  const plannedModuleIds: string[] = []

  const count = (mid: unknown, status: unknown) => {
    const statusKey = typeof status === 'string'
      ? status
      : (status === null ? 'null' : pyStr(status))
    modulesByStatus[statusKey] = (modulesByStatus[statusKey] ?? 0) + 1
    if (statusKey === 'planned') plannedModuleIds.push(pyStr(mid))
  }

  const stateAbs = resolveAt(statePath, rootDir)
  if (existsSync(stateAbs)) {
    let state: unknown = null
    try {
      state = JSON.parse(readFileSync(stateAbs, 'utf8'))
    } catch (_error) {
      state = null
    }
    if (state !== null) {
      const record = isRecord(state) ? state : {}
      const mods = record.modules ?? {}
      if (isRecord(mods)) {
        for (const [mid, moduleState] of Object.entries(mods)) {
          if (!isRecord(moduleState)) continue
          count(mid, Object.hasOwn(moduleState, 'status') ? moduleState.status : '?')
        }
      } else if (Array.isArray(mods)) {
        for (const item of mods) {
          if (!isRecord(item)) continue
          const mid = Object.hasOwn(item, 'module_id') ? item.module_id : '?'
          const status = Object.hasOwn(item, 'status') ? item.status : '?'
          count(mid, status)
        }
      }
      return { modulesByStatus, plannedModuleIds }
    }
  }

  try {
    const indexData = readIndex(resolveAt(indexFile, rootDir), { rootDir })
    const modules = Array.isArray(indexData.modules) ? indexData.modules : []
    for (const module of modules) {
      if (!isRecord(module)) continue
      const mid = Object.hasOwn(module, 'module_id') ? module.module_id : '?'
      const status = Object.hasOwn(module, 'status') ? module.status : '?'
      count(mid, status)
    }
  } catch (_error) {
    // Unreadable INDEX contributes no status counts.
    void _error
  }
  return { modulesByStatus, plannedModuleIds }
}

/** Review-gate state passed to {@link determineStatus}. */
export interface ReviewGateState {
  /** Review scan result. */
  scan: {
    report: string | null
    verdict: string | null
    reviewed_modules: Set<string>
    rejected_modules: Set<string>
  }
  /** Module ids this `do` run targets. */
  target_modules: string[]
}

/**
 * Decide whether the command may proceed and produce a recommendation.
 * @param command - plan, do, or verify.
 * @param requiredFiles - required file status map.
 * @param unresolvedBlocking - unresolved blocking items.
 * @param modulesByStatus - module status counts.
 * @param enforceResolution - whether blocking unresolved items block `do`.
 * @param reviewGate - optional review-gate state for `do`.
 * @returns status (`pass`/`block`) and recommendation.
 */
export function determineStatus(
  command: string,
  requiredFiles: YamlRecord,
  unresolvedBlocking: readonly YamlRecord[],
  modulesByStatus: Readonly<Record<string, number>>,
  enforceResolution: boolean,
  reviewGate: ReviewGateState | null = null,
): { status: string; recommendation: string } {
  for (const [key, value] of Object.entries(requiredFiles)) {
    if (value === 'missing') return { status: 'block', recommendation: `必需文件缺失：${key}` }
  }
  if (command === 'plan' && requiredFiles.registry === 'invalid') {
    return {
      status: 'block',
      recommendation: `契约注册表未就绪：${pyStr(requiredFiles.registry_detail ?? '')}`,
    }
  }
  if (command === 'do' && enforceResolution && unresolvedBlocking.length > 0) {
    const count = unresolvedBlocking.length
    return {
      status: 'block',
      recommendation: `请先决议 ${count} 个 blocking unresolved（运行 yxspec:swe-coding-plan 完成决议）`,
    }
  }
  if (command === 'do') {
    const resumable = (modulesByStatus.planned ?? 0)
      + (modulesByStatus.partial_done ?? 0)
      + (modulesByStatus.failed ?? 0)
    if (resumable === 0) {
      return {
        status: 'block',
        recommendation: '尚无可执行模块（planned/partial_done/failed 均为 0），请先执行 yxspec:swe-coding-plan',
      }
    }
  }
  if (command === 'do' && reviewGate !== null) {
    const scan = reviewGate.scan
    const targetModules = reviewGate.target_modules
    if (!pyTruthy(scan.report)) {
      return {
        status: 'block',
        recommendation: '编码计划审查未执行，请先执行编码计划审查（yxspec-review swe_coding_plan）',
      }
    }
    if (scan.verdict === 'rejected') {
      return {
        status: 'block',
        recommendation: '编码计划审查结论为 rejected，请修正偏离项后重新执行编码计划审查（yxspec-review swe_coding_plan）',
      }
    }
    const unreviewed = targetModules.filter(moduleId => !scan.reviewed_modules.has(normMod(moduleId)))
    if (unreviewed.length > 0) {
      const list = [...unreviewed].sort().join(', ')
      return {
        status: 'block',
        recommendation: `以下待编码模块尚未通过编码计划审查：${list}，请先执行编码计划审查（yxspec-review swe_coding_plan）`,
      }
    }
  }
  if (command === 'verify') {
    const done = (modulesByStatus.done ?? 0)
      + (modulesByStatus.done_with_blocked_tasks ?? 0)
      + (modulesByStatus.verified ?? 0)
    if (done === 0) {
      return { status: 'block', recommendation: '尚无 done 状态的模块，请先执行 yxspec:swe-coding-do' }
    }
  }
  return { status: 'pass', recommendation: '可以进入下一步' }
}

/** Model-facing description of the coordinator gate check. */
export const description = 'Check the coordinator pre-gates for plan/do/verify: required files, contract '
  + 'registry, submodule initialization, reconcile drift, module status distribution, unresolved '
  + 'blocking items, and coding-plan review coverage.'

/** Operation parameters mirroring `gate_check.py`. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['plan', 'do', 'verify'],
    required: true,
    description: 'Command being gated.',
  },
  indexFile: {
    type: 'string',
    default: 'project/tasks/coding-plan/coding-plan-index.md',
    description: 'Coding INDEX path.',
  },
  archFile: {
    type: 'string',
    description: 'SW-ARCH path.',
  },
  srsFile: {
    type: 'string',
    description: 'SW-SRS path.',
  },
  registryFile: {
    type: 'string',
    description: 'Contract registry path (plan command).',
  },
  enforceResolution: {
    type: 'boolean',
    description: 'Block do when blocking unresolved items remain.',
  },
  enforceReview: {
    type: 'boolean',
    description: 'Require target planned modules to be reviewed by swe_coding_plan.',
  },
  module: {
    type: 'string',
    description: 'Single module id to gate when limiting do to one module.',
  },
  all: {
    type: 'boolean',
    description: 'Explicit all-module mode; mutually exclusive with module.',
  },
  planDir: {
    type: 'string',
    default: 'project/tasks/coding-plan/',
    description: 'Directory scanned for review-swe_coding_plan reports.',
  },
  readOnly: {
    type: 'boolean',
    description: 'Run reconcile as dry-run without writing pipeline_state.json.',
  },
  json: {
    type: 'boolean',
    description: 'Print the gate result as JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the coordinator gate check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed result, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (args.all && pyTruthy(args.module)) {
    const message = '--all 与 --module 互斥：--all 等价于省略 --module（全模块模式）'
    return {
      exitCode: 2,
      output: JSON.stringify({ error: message }),
      data: { error: message },
    }
  }
  const command = args.command
  const indexFile = resolve(ctx.cwd, args.indexFile ?? 'project/tasks/coding-plan/coding-plan-index.md')
  const requiredFiles = checkRequiredFiles(
    command,
    args.archFile ?? '',
    args.srsFile ?? '',
    indexFile,
    args.registryFile ?? '',
    ctx.cwd,
  )

  if (command === 'do' || command === 'verify') {
    let uninit = checkSubmodules(ctx.cwd)
    let scope = ''
    try {
      const indexData = readIndex(indexFile, { rootDir: ctx.cwd })
      scope = pyStr(indexData.project_path ?? '').trim().replace(/\/+$/, '')
    } catch (_error) {
      scope = ''
    }
    if (scope !== '') {
      uninit = uninit.filter(path =>
        path === scope || scope.startsWith(`${path}/`) || path.startsWith(`${scope}/`))
    }
    if (uninit.length > 0) {
      const output: YamlRecord = {
        status: 'block',
        error_type: 'gate_block',
        recommendation: `子模块未初始化：${uninit.join(', ')}。请运行: git submodule update --init`,
        required_files: requiredFiles,
        reconcile_drift: [],
        unresolved_blocking: [],
        modules_by_status: {},
        review_gate: null,
        script_errors: [],
      }
      const text = args.json ? JSON.stringify(output, null, 2) : ''
      return { exitCode: 1, output: text, data: output }
    }
  }

  const scriptErrors: string[] = []
  let drift: unknown[] = []
  try {
    const reconcileResult = reconcileForGate(resolve(ctx.cwd), Boolean(args.readOnly))
    drift = Array.isArray(reconcileResult.drift) ? reconcileResult.drift : []
  } catch (error) {
    if (!(error instanceof PlanFileNotFoundError)) {
      scriptErrors.push(`reconcile 失败: ${errorText(error)}`)
    }
  }

  let modulesByStatus: Record<string, number> = {}
  let plannedModuleIds: string[] = []
  try {
    let stateFile: string | null = null
    try {
      stateFile = resolveStateFile(resolve(ctx.cwd))
    } catch (_error) {
      stateFile = null
    }
    if (stateFile !== null) {
      const loaded = loadStatusCounts(stateFile, indexFile, ctx.cwd)
      modulesByStatus = loaded.modulesByStatus
      plannedModuleIds = loaded.plannedModuleIds
    }
  } catch (error) {
    scriptErrors.push(`_load_status_counts 失败: ${errorText(error)}`)
    modulesByStatus = {}
    plannedModuleIds = []
  }

  const unresolvedBlocking = scanUnresolvedBlocking(indexFile, ctx.cwd)

  let reviewGate: ReviewGateState | null = null
  if (command === 'do' && args.enforceReview) {
    const scan = scanCodingPlanReview(args.planDir ?? 'project/tasks/coding-plan/', ctx.cwd)
    const targetModules = pyTruthy(args.module) ? [args.module ?? ''] : plannedModuleIds
    reviewGate = {
      scan,
      target_modules: targetModules.filter(item => pyTruthy(item)),
    }
  }

  const decision = determineStatus(
    command,
    requiredFiles,
    unresolvedBlocking,
    modulesByStatus,
    Boolean(args.enforceResolution),
    reviewGate,
  )

  let reviewSummary: YamlRecord | null = null
  if (reviewGate !== null) {
    const scan = reviewGate.scan
    reviewSummary = {
      report: scan.report,
      verdict: scan.verdict,
      reviewed_modules: [...scan.reviewed_modules].sort(),
      target_modules: reviewGate.target_modules,
    }
  }

  let projectPath: unknown = null
  try {
    const indexData = readIndex(indexFile, { rootDir: ctx.cwd })
    projectPath = Object.hasOwn(indexData, 'project_path') ? indexData.project_path : null
  } catch (error) {
    scriptErrors.push(`project_path 读取失败: ${errorText(error)}`)
  }

  let errorType: string
  if (scriptErrors.length > 0) {
    errorType = decision.status === 'pass' ? 'script_error' : 'gate_block+script_error'
  } else {
    errorType = decision.status === 'block' ? 'gate_block' : 'none'
  }

  const output: YamlRecord = {
    status: decision.status,
    error_type: errorType,
    project_path: projectPath,
    required_files: requiredFiles,
    reconcile_drift: drift,
    unresolved_blocking: unresolvedBlocking,
    modules_by_status: modulesByStatus,
    review_gate: reviewSummary,
    recommendation: decision.recommendation,
    script_errors: scriptErrors,
  }
  const lines: string[] = []
  if (args.json) {
    lines.push(JSON.stringify(output, null, 2))
  } else {
    lines.push(`status: ${decision.status}`)
    lines.push(`recommendation: ${decision.recommendation}`)
    if (unresolvedBlocking.length > 0) {
      lines.push(`blocking unresolved: ${unresolvedBlocking.length}`)
    }
  }
  return {
    exitCode: decision.status === 'pass' ? 0 : 1,
    output: lines.join('\n'),
    data: output,
  }
}
