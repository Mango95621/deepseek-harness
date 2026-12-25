/**
 * Converge macros and state, run the four promote gate checks, apply the stage
 * gate, compute the promoted version, and write APP_VERSION.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/version-promote-macro
 */

import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { executeVersionState, pyRepr, pyStr, pyTruthy, runGit } from './version-state.ts'
import type { Args as VersionStateArgs, VersionStateCommandResult } from './version-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const STAGE_ORDER = ['alpha', 'beta', 'rc', 'release'] as const

/** Structured result emitted by the promote-macro command. */
interface PromoteResult {
  ok: boolean
  promote: Record<string, unknown>
  gate: Record<string, boolean>
  facts: Record<string, unknown>
  issues: string[]
}

/** Model-facing description of the promote-macro command. */
export const description = 'Converge version_state gates/macros, check APP_VERSION parsing, '
  + 'bsp_synced, protected branch, clean worktree, legal transition, and the stage gate, '
  + 'then write APP_VERSION and emit the promote record.'

/** Operation parameters mirroring the original `version-promote-macro.py` CLI flags. */
export const parameters = {
  appSrc: {
    type: 'string',
    required: true,
    description: 'app_src submodule used as the branch/worktree root.',
  },
  appVerIf: {
    type: 'string',
    required: true,
    description: 'APP_VERSION macro header file.',
  },
  state: {
    type: 'string',
    required: true,
    description: 'version-state.json path; its ancestor locates the workspace root.',
  },
  to: {
    type: 'string',
    enum: STAGE_ORDER,
    required: true,
    description: 'Target stage.',
  },
  confirm: {
    type: 'boolean',
    description: 'Required for rc to release promotion.',
  },
  protected: {
    type: 'string',
    description: 'Comma-separated branches that must not be promoted from.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a value is a JSON object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path is a directory. */
function isDirectory(path: string): boolean {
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

/** Captured failure text matching Python's `(stderr or stdout).strip()`. */
function failureText(result: VersionStateCommandResult): string {
  return (result.stderr.length > 0 ? result.stderr : result.stdout).trim()
}

/** Run one version-state subcommand against the derived project root. */
function runVstate(subcmd: VersionStateArgs, root: string): VersionStateCommandResult {
  return executeVersionState(subcmd, root, root)
}

/** Derive the repository root from the state ledger path. */
function deriveRoot(statePath: string): string {
  let current = dirname(statePath)
  for (let i = 0; i < 8; i += 1) {
    if (isDirectory(join(current, 'project'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirname(dirname(dirname(statePath)))
}

/** Emit the result with a process-style exit code. */
function finish(result: PromoteResult, rc: number): ScriptResult {
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}

/** Append an issue and emit the result with exit code 2. */
function fail2(result: PromoteResult, message: string): ScriptResult {
  result.issues.push(message)
  return finish(result, 2)
}

/**
 * Run the promote-macro command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const statePath = resolve(ctx.cwd, args.state)
  const appSrc = resolve(ctx.cwd, args.appSrc)
  const appVerIf = resolve(ctx.cwd, args.appVerIf)
  const root = deriveRoot(statePath)
  const toStage = args.to
  const result: PromoteResult = { ok: false, promote: {}, gate: {}, facts: {}, issues: [] }
  const issues = result.issues

  // 0. Preserve gates.bsp_synced: only sdk-release sets it, and gate-scan does not refresh it.
  let priorGates: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
    if (isRecord(parsed) && isRecord(parsed.gates)) priorGates = parsed.gates
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    if (!missing) return fail2(result, `state 账本不可读/不可解析（${args.state}）: ${errorMessage(error)}`)
  }
  const bspSynced = priorGates.bsp_synced === undefined ? null : priorGates.bsp_synced

  // 1. Converge: gate-scan refreshes UT/IT/static, then reconcile adopts macros.
  for (const command of ['gate-scan', 'reconcile'] as const) {
    const res = runVstate({ command }, root)
    if (res.rc !== 0) {
      issues.push(`version_state.py ${command} 失败: ${failureText(res)}`)
      return fail2(result, `version_state.py ${command} 失败`)
    }
    let payload: unknown
    try {
      payload = JSON.parse(res.stdout)
    } catch (error) {
      return fail2(result, `version_state.py ${command} 输出不可解析: ${errorMessage(error)}`)
    }
    if (!isRecord(payload)) return fail2(result, `version_state.py ${command} 输出不可解析: 根不是 JSON 对象`)
    if (command === 'gate-scan') result.facts.gates = payload
    else result.facts.current = isRecord(payload.current) ? payload.current : {}
  }

  const current = isRecord(result.facts.current) ? result.facts.current : {}
  const appVer = current.app_ver_str === undefined ? '' : current.app_ver_str
  const appVerText = typeof appVer === 'string' ? appVer : pyStr(appVer)

  // 2a. Gate 1: APP_VERSION parses.
  const parseRes = runVstate({ command: 'parse', appVer: appVerText }, root)
  let parseOk = pyTruthy(appVer) && parseRes.rc === 0
  let parsed: Record<string, unknown> = {}
  if (parseOk) {
    try {
      const value: unknown = JSON.parse(parseRes.stdout)
      if (isRecord(value)) parsed = value
      else parseOk = false
    } catch (_error) {
      parseOk = false
    }
  }
  if (!parseOk) {
    issues.push(`APP_VERSION ${pyRepr(appVer)} 不合法或不可 parse: ${failureText(parseRes).slice(0, 120)}`)
  }
  result.gate.app_ver_parse = parseOk
  result.facts.parsed = parsed
  const curStage = pyTruthy(parsed.stage) ? pyStr(parsed.stage) : 'release'

  // 2b. Gate 2: bsp_synced is required for targets at or beyond rc.
  const stageNeedsBsp = STAGE_ORDER.indexOf(toStage) >= STAGE_ORDER.indexOf('rc')
  result.facts.bsp_synced = bspSynced
  result.gate.bsp_synced = stageNeedsBsp ? bspSynced === true : true
  if (stageNeedsBsp && bspSynced !== true) {
    issues.push(
      `gates.bsp_synced = ${pyRepr(bspSynced)}（需 true，目标 stage ≥ rc 时要求）——先执行 `
      + '/yxspec-swe-sdk-release：它给 SDK 子模块打 BSP tag、同步主仓 CHIP_VERSION 宏，并置 '
      + `${args.state} 的 gates.bsp_synced=true，完成后再回来做阶段过渡（--to ${toStage}）`,
    )
  }

  // 2c. Gate 3: current branch is not protected.
  const branchRes = runGit(['branch', '--show-current'], appSrc)
  const branch = branchRes.stdout.trim()
  result.facts.branch = branch
  const protectedList = (args.protected ?? 'main,master')
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  result.gate.branch_allowed = !protectedList.includes(branch)
  if (protectedList.includes(branch)) {
    issues.push(`当前分支 ${pyRepr(branch)} 不允许做阶段过渡（保护分支: ${pyRepr(protectedList)}）`)
  }

  // 2d. Gate 4: app_src worktree is clean.
  const statusRes = runGit(['status', '--porcelain'], appSrc)
  result.gate.workspace_clean = statusRes.rc === 0 && statusRes.stdout.trim() === ''
  if (!result.gate.workspace_clean) {
    issues.push(`app_src 工作区不 clean: ${statusRes.stdout.trim().slice(0, 200)}`)
  }

  // The target macro file must exist before any promotion work.
  if (!isFile(appVerIf)) return fail2(result, `APP_VERSION 宏文件不存在: ${args.appVerIf}`)
  result.gate.macro_file_exists = true

  // 3. Legal transition and promoted version calculation.
  const promoteRes = runVstate({ command: 'promote', to: toStage }, root)
  if (promoteRes.rc !== 0) {
    result.gate.transition_legal = false
    issues.push(
      `阶段过渡不合法（${curStage} → ${toStage}）: ${failureText(promoteRes).slice(0, 160)}；`
      + '只允许 alpha→beta→rc→release 的相邻后继；回退请用 `/yxspec-swe-release --bump upgrade` 起新 ver',
    )
  } else {
    result.gate.transition_legal = true
    try {
      const value: unknown = JSON.parse(promoteRes.stdout)
      if (!isRecord(value)) throw new Error('根不是 JSON 对象')
      result.promote = value
    } catch (error) {
      return fail2(result, `version_state.py promote 输出不可解析: ${errorMessage(error)}`)
    }
  }

  const promote = result.promote
  const newVerRaw = promote.to === undefined ? '' : promote.to
  const newVer = typeof newVerRaw === 'string' ? newVerRaw : pyStr(newVerRaw)
  const parsedRaw = isRecord(promote.parsed) ? promote.parsed : {}
  const newParsed: Record<string, unknown> = { ...parsedRaw }
  const newStage = pyTruthy(newParsed.stage) ? pyStr(newParsed.stage) : toStage
  newParsed.stage = newStage

  // 4. Stage gate, graded by the target stage.
  const gates = isRecord(result.facts.gates) ? result.facts.gates : {}
  const stageGate: Record<string, unknown> = { to_stage: toStage }
  if (toStage === 'beta') {
    stageGate.required = []
  } else {
    const problems: string[] = []
    if (gates.ut_passed !== true) {
      const verdict = Object.hasOwn(gates, '_ut_verdict') ? gates._ut_verdict : gates.ut_passed
      problems.push(`UT: ${pyStr(verdict)}（需 100% pass）`)
    }
    if (gates.it_passed !== true) {
      const verdict = Object.hasOwn(gates, '_it_verdict') ? gates._it_verdict : gates.it_passed
      problems.push(`IT: ${pyStr(verdict)}（需 100% pass）`)
    }
    if (gates.static_clean !== true) {
      const verdict = Object.hasOwn(gates, '_static_critical') ? gates._static_critical : gates.static_clean
      problems.push(`static: critical=${pyStr(verdict)}（需 0-critical）`)
    }
    const crit = gates.critical_defect_count
    if (crit === null || crit === undefined || crit === true || (typeof crit === 'number' && crit > 0)) {
      problems.push(`open critical defect: ${pyStr(crit)}（需 0）`)
    }
    if (toStage === 'release' && args.confirm !== true) {
      problems.push('rc→release 需 --confirm 显式确认（对外正式版必须人工最终把关）')
    }
    const required = ['ut_passed', 'it_passed', 'static_clean', 'critical_defect_count']
    if (toStage === 'release') required.push('confirm')
    stageGate.required = required
    stageGate.problems = problems
    stageGate.passed = problems.length === 0
    if (problems.length > 0) {
      issues.push(
        `阶段门控未通过（--to ${toStage}）：\n  - ${problems.join('\n  - ')}`
        + '\n请先修复，或运行 /yxspec-swe-coding-verify、/yxspec-swe-integration-verify、'
        + '/swe-static-verify 重生成报告',
      )
    }
  }
  if (toStage === 'beta') {
    stageGate.passed = true
    stageGate.problems = []
  }
  result.gate.stage_gate = stageGate.passed === true
  result.facts.stage_gate = stageGate

  // Any failed gate stops before the macro is written or the promote record is stamped.
  if (!Object.values(result.gate).every(value => value)) {
    result.ok = false
    return finish(result, 1)
  }

  // 5. Write APP_VERSION and read back for verification.
  const writeRes = runVstate({ command: 'write-macro', key: 'APP_VERSION', value: newVer }, root)
  if (writeRes.rc !== 0) {
    return fail2(result, `write-macro 失败（APP_VERSION → ${newVer}）: ${failureText(writeRes)}`)
  }
  const readRes = runVstate({ command: 'read-macros' }, root)
  if (readRes.rc !== 0) return fail2(result, `read-macros 回读失败: ${failureText(readRes)}`)
  let readback: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(readRes.stdout)
    if (!isRecord(value)) throw new Error('根不是 JSON 对象')
    readback = value
  } catch (error) {
    return fail2(result, `read-macros 输出不可解析: ${errorMessage(error)}`)
  }
  const readbackApp = readback.APP_VERSION === undefined ? null : readback.APP_VERSION
  if (readbackApp !== newVer) {
    const fromRaw = promote.from === undefined ? '' : promote.from
    runVstate({
      command: 'write-macro',
      key: 'APP_VERSION',
      value: typeof fromRaw === 'string' ? fromRaw : pyStr(fromRaw),
    }, root)
    return fail2(
      result,
      `write-macro 回读不一致（期望 ${pyRepr(newVer)}，实际 ${pyRepr(readbackApp)}）`
      + `——已还原宏到 ${pyRepr(promote.from === undefined ? null : promote.from)}`,
    )
  }
  result.gate.macro_written = true

  // 6. Promote record consumed by downstream steps.
  promote.kind = 'promote'
  promote.parsed = newParsed
  promote.from_stage = curStage
  promote.new_stage = newStage
  promote.confirmed = args.confirm === true
  promote.current = {
    app_ver_str: readback.APP_VERSION === undefined ? null : readback.APP_VERSION,
    plat_var_version: readback.CHIP_VERSION === undefined ? null : readback.CHIP_VERSION,
    plat_firmware_version: readback.FIRMWARE_VERSION === undefined ? null : readback.FIRMWARE_VERSION,
  }
  promote.branch = branch
  promote.bsp_synced = bspSynced
  promote.gates = {
    ut_passed: gates.ut_passed === undefined ? null : gates.ut_passed,
    it_passed: gates.it_passed === undefined ? null : gates.it_passed,
    static_clean: gates.static_clean === undefined ? null : gates.static_clean,
    critical_defect_count: gates.critical_defect_count === undefined ? null : gates.critical_defect_count,
  }
  result.ok = true
  return finish(result, 0)
}
