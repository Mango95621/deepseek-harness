/**
 * Converge version facts and run the four release bump gate checks.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/version-bump-macro
 */

import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { executeVersionState, pyRepr, runGit } from './version-state.ts'
import type { VersionStateCommandResult } from './version-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

interface BumpResult {
  ok: boolean
  gate: Record<string, boolean>
  facts: Record<string, unknown>
  issues: string[]
}

/** Model-facing description of the bump-macro gate operation. */
export const description = 'Converge version_state gates/macros and check APP_VERSION parsing, '
  + 'bsp_synced, protected branch, clean worktree, and macro-file existence for release bumping.'

/** Operation parameters mirroring the original `version-bump-macro.py` CLI flags. */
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
  protected: {
    type: 'string',
    description: 'Comma-separated branches that must not be bumped; defaults to main,master.',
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

/** Derive the workspace root from the state ledger path. */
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

/** Run one version-state subcommand against the derived project root. */
function runVstate(command: 'gate-scan' | 'reconcile' | 'parse', root: string, appVer?: string): VersionStateCommandResult {
  return executeVersionState(
    command === 'parse' ? { command, appVer: appVer ?? '' } : { command },
    root,
    root,
  )
}

/** Emit a result with a process-style exit code. */
function finish(result: BumpResult, rc: number): ScriptResult {
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}

/** Append one issue and emit with exit code 2. */
function fail2(result: BumpResult, message: string): ScriptResult {
  result.issues.push(message)
  return finish(result, 2)
}

/**
 * Run the bump-macro gate operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const statePath = resolve(ctx.cwd, args.state)
  const appSrc = resolve(ctx.cwd, args.appSrc)
  const appVerIf = resolve(ctx.cwd, args.appVerIf)
  const root = deriveRoot(statePath)
  const result: BumpResult = { ok: false, gate: {}, facts: {}, issues: [] }
  const issues = result.issues

  let priorGates: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
    if (isRecord(parsed) && isRecord(parsed.gates)) priorGates = parsed.gates
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    if (!missing) return fail2(result, `state 账本不可读/不可解析（${args.state}）: ${errorMessage(error)}`)
  }
  const bspSynced = priorGates.bsp_synced === undefined ? null : priorGates.bsp_synced

  for (const command of ['gate-scan', 'reconcile'] as const) {
    const res = runVstate(command, root)
    if (res.rc !== 0) return fail2(result, `version_state.py ${command} 失败: ${failureText(res)}`)
    let payload: unknown
    try {
      payload = JSON.parse(res.stdout)
    } catch (error) {
      return fail2(result, `version_state.py ${command} 输出不可解析: ${errorMessage(error)}`)
    }
    if (!isRecord(payload)) return fail2(result, `version_state.py ${command} 输出不可解析: JSON 根不是对象`)
    if (command === 'gate-scan') result.facts.gates = payload
    else result.facts.current = isRecord(payload.current) ? payload.current : {}
  }

  const current = isRecord(result.facts.current) ? result.facts.current : {}
  const appVerRaw = current.app_ver_str
  const appVer = typeof appVerRaw === 'string' ? appVerRaw : ''
  const parseRes = runVstate('parse', root, appVer)
  const parseOk = appVer.length > 0 && parseRes.rc === 0
  result.gate.app_ver_parse = parseOk
  if (!parseOk) {
    issues.push(`APP_VERSION ${pyRepr(appVerRaw ?? '')} 不合法或不可 parse: ${failureText(parseRes).slice(0, 120)}`)
  } else {
    try {
      const parsed: unknown = JSON.parse(parseRes.stdout)
      result.facts.parsed = isRecord(parsed) ? parsed : {}
    } catch (_error) {
      // An unparseable payload leaves the parsed facts empty.
      result.facts.parsed = {}
    }
  }

  result.facts.bsp_synced = bspSynced
  result.gate.bsp_synced = bspSynced === true
  if (bspSynced !== true) {
    issues.push(
      `gates.bsp_synced = ${pyRepr(bspSynced)}（需 true）——先执行 /yxspec-swe-sdk-release：`
      + `它给 SDK 子模块打 BSP tag、同步主仓 CHIP_VERSION 宏，并置 ${args.state} 的 `
      + 'gates.bsp_synced=true，完成后再回来发版',
    )
  }

  const branchRes = runGit(['branch', '--show-current'], appSrc)
  const branch = branchRes.stdout.trim()
  result.facts.branch = branch
  const protectedList = (args.protected ?? 'main,master')
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  result.gate.branch_allowed = !protectedList.includes(branch)
  if (!result.gate.branch_allowed) {
    issues.push(`当前分支 ${pyRepr(branch)} 不允许发版（保护分支: ${pyRepr(protectedList)}）`)
  }

  const statusRes = runGit(['status', '--porcelain'], appSrc)
  result.gate.workspace_clean = statusRes.rc === 0 && statusRes.stdout.trim() === ''
  if (!result.gate.workspace_clean) {
    issues.push(`app_src 工作区不 clean: ${statusRes.stdout.trim().slice(0, 200)}`)
  }

  if (!isFile(appVerIf)) return fail2(result, `APP_VERSION 宏文件不存在: ${args.appVerIf}`)
  result.gate.macro_file_exists = true

  result.ok = Object.values(result.gate).every(Boolean)
  return finish(result, result.ok ? 0 : 1)
}
