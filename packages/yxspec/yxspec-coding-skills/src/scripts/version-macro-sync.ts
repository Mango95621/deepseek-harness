/**
 * Sync CHIP_VERSION to the bsp-tag record, commit both repositories, and push with staged rollback.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/version-macro-sync
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { executeVersionState, pyRepr, pyStr, pyTruthy, runGit } from './version-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Structured result emitted by the macro-sync command. */
interface SyncResult {
  ok: boolean
  facts: Record<string, unknown>
  counts: Record<string, number>
  issues: string[]
}

/** Model-facing description of the macro-sync command. */
export const description = 'Write CHIP_VERSION from the bsp-tag record, commit the macro and '
  + 'submodule pointers in both repositories, push app_src then the root repo, and write '
  + 'the commit/push credential record.'

/** Operation parameters mirroring the original `version-macro-sync.py` CLI flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    required: true,
    description: 'Workspace root.',
  },
  mainRepo: {
    type: 'string',
    required: true,
    description: 'Main repository path holding the macro header.',
  },
  chipVersion: {
    type: 'string',
    required: true,
    description: 'chip_version.h path relative to --main-repo.',
  },
  sdkPointer: {
    type: 'string',
    required: true,
    description: 'SDK submodule pointer path relative to the workspace root.',
  },
  record: {
    type: 'string',
    required: true,
    description: 'Upstream bsp-tag credential path relative to the workspace root.',
  },
  remote: {
    type: 'string',
    description: 'Push remote name; defaults to origin.',
  },
  commitMessage: {
    type: 'string',
    required: true,
    description: 'Commit message template; {bsp_version} is replaced from the record.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for the commit/push credential JSON.',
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

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Captured failure text matching Python's `(stderr or stdout).strip()`. */
function failureText(result: { stdout: string; stderr: string }): string {
  return (result.stderr.length > 0 ? result.stderr : result.stdout).trim()
}

/** Write text with a trailing newline, creating parent directories. */
function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
}

/** Read one macro through version_state's read-macros command. */
function readMacroValue(ws: string, key: string): { value: unknown; error: string } {
  const res = executeVersionState({ command: 'read-macros' }, ws, ws)
  if (res.rc !== 0) {
    return { value: null, error: `version_state.py read-macros 失败: ${failureText(res).slice(0, 200)}` }
  }
  try {
    const parsed: unknown = JSON.parse(res.stdout)
    if (!isRecord(parsed)) return { value: null, error: 'read-macros 输出不可解析: 根不是 JSON 对象' }
    const value = parsed[key]
    return { value: value === undefined ? '' : value, error: '' }
  } catch (error) {
    return { value: null, error: `read-macros 输出不可解析: ${errorMessage(error)}` }
  }
}

/** Write one macro through version_state's write-macro command. */
function writeMacroValue(ws: string, key: string, value: unknown): string {
  const text = typeof value === 'string' ? value : pyStr(value)
  const res = executeVersionState({ command: 'write-macro', key, value: text }, ws, ws)
  return res.rc === 0 ? '' : `version_state.py write-macro 失败: ${failureText(res).slice(0, 200)}`
}

/** Emit the result with a process-style exit code. */
function finish(result: SyncResult, rc: number): ScriptResult {
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the macro-sync command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const ws = resolve(ctx.cwd, args.workspaceRoot)
  const mainRepo = resolve(ws, args.mainRepo)
  const chipVer = resolve(mainRepo, args.chipVersion)
  const recordPath = resolve(ws, args.record)
  const remote = args.remote ?? 'origin'
  const result: SyncResult = { ok: false, facts: {}, counts: {}, issues: [] }
  const issues = result.issues

  const emit = (rc: number): ScriptResult => {
    result.counts = {
      commits: (pyTruthy(result.facts.app_commit) ? 1 : 0)
        + (pyTruthy(result.facts.root_commit) ? 1 : 0),
      issues: issues.length,
    }
    return finish(result, rc)
  }
  const fail = (message: string, rc: number): ScriptResult => {
    issues.push(message)
    return emit(rc)
  }

  // 0. Upstream bsp-tag record is the sole source of the version number.
  if (!isFile(recordPath)) {
    return fail(`上游 bsp-tag 凭据缺失: ${args.record}（先完成 bsp-tag 步——顺序不可倒）`, 2)
  }
  let record: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('根不是 JSON 对象')
    record = parsed
  } catch (error) {
    return fail(`bsp-tag 凭据不可解析: ${errorMessage(error)}`, 2)
  }
  const ver = pyTruthy(record.bsp_version) ? pyStr(record.bsp_version).trim() : ''
  const tag = pyTruthy(record.tag) ? pyStr(record.tag).trim() : ''
  const platform = pyTruthy(record.platform) ? pyStr(record.platform).trim() : ''
  if (!ver || !tag) return fail(`bsp-tag 凭据缺 bsp_version/tag: ${recordPath}`, 2)
  result.facts.platform = platform
  result.facts.tag = tag
  result.facts.bsp_version = ver
  if (!isFile(chipVer)) {
    return fail(`CHIP_VERSION 宏文件不存在: ${join(args.mainRepo, args.chipVersion)}（rc=2 环境问题）`, 2)
  }

  // 1. Write CHIP_VERSION, keeping the old value as the rollback point.
  const fromRead = readMacroValue(ws, 'CHIP_VERSION')
  if (fromRead.error) return fail(fromRead.error, 2)
  const macroFrom = fromRead.value
  result.facts.macro_from = macroFrom
  result.facts.macro_to = ver
  if (macroFrom === ver) {
    result.facts.macro_written = false
  } else {
    const writeError = writeMacroValue(ws, 'CHIP_VERSION', ver)
    if (writeError) return fail(writeError, 2)
    const backRead = readMacroValue(ws, 'CHIP_VERSION')
    if (backRead.error) return fail(backRead.error, 2)
    if (backRead.value !== ver) {
      writeMacroValue(ws, 'CHIP_VERSION', macroFrom)
      return fail(
        `宏回读校验失败（写入 ${pyRepr(ver)} 回读 ${pyRepr(backRead.value)}）——已还原为 ${pyRepr(macroFrom)}，停步`,
        2,
      )
    }
    result.facts.macro_written = true
  }

  const message = args.commitMessage.replaceAll('{bsp_version}', ver)
  result.facts.commit_message = message
  const branchRes = runGit(['branch', '--show-current'], mainRepo)
  result.facts.branch = branchRes.stdout.trim()

  // 2. Commit 1: chip_version.h in the main repository.
  let res = runGit(['add', '--', args.chipVersion], mainRepo)
  if (res.rc !== 0) {
    return fail(`git add ${args.chipVersion} 失败: ${failureText(res).slice(0, 200)}`, 2)
  }
  const staged = runGit(['diff', '--cached', '--quiet', '--', args.chipVersion], mainRepo).rc !== 0
  let appCommit = ''
  if (staged) {
    res = runGit(['commit', '-m', message], mainRepo)
    if (res.rc !== 0) {
      writeMacroValue(ws, 'CHIP_VERSION', macroFrom)
      return fail(
        `main_repo commit 失败（宏已还原为 ${pyRepr(macroFrom)}）: ${failureText(res).slice(0, 200)}`,
        1,
      )
    }
    appCommit = runGit(['rev-parse', 'HEAD'], mainRepo).stdout.trim()
  }

  // 3. Commit 2: SDK pointer and app_src pointer in the workspace root.
  res = runGit(['add', '--', args.sdkPointer, args.mainRepo], ws)
  if (res.rc !== 0) {
    if (appCommit.length > 0) runGit(['reset', '--soft', 'HEAD~1'], mainRepo)
    return fail(
      `git add ${args.sdkPointer} ${args.mainRepo} 失败: ${failureText(res).slice(0, 200)}`,
      2,
    )
  }
  const rootStaged = runGit(['diff', '--cached', '--quiet', '--', args.sdkPointer, args.mainRepo], ws).rc !== 0
  let rootCommit = ''
  if (rootStaged) {
    res = runGit(['commit', '-m', message], ws)
    if (res.rc !== 0) {
      if (appCommit.length > 0) runGit(['reset', '--soft', 'HEAD~1'], mainRepo)
      writeMacroValue(ws, 'CHIP_VERSION', macroFrom)
      return fail(
        `工作区根 commit 失败（已回退到同步前状态：宏还原 ${pyRepr(macroFrom)}、未推送）: ${failureText(res).slice(0, 200)}`,
        1,
      )
    }
    rootCommit = runGit(['rev-parse', 'HEAD'], ws).stdout.trim()
  }
  result.facts.app_commit = appCommit
  result.facts.root_commit = rootCommit

  // 4. Push main repository first, then the workspace root; already-pushed repos are not rolled back.
  let appPushed = false
  let rootPushed = false
  if (appCommit.length > 0) {
    res = runGit(['push', remote, 'HEAD'], mainRepo)
    if (res.rc !== 0) {
      runGit(['reset', '--soft', 'HEAD~1'], mainRepo)
      result.facts.app_pushed = false
      return fail(
        'main_repo push 失败（已 reset --soft 回退 commit，宏改动保留在工作区）：'
        + `${failureText(res).slice(0, 200)}；检查网络后手动 push`,
        1,
      )
    }
    appPushed = true
  }
  if (rootCommit.length > 0) {
    res = runGit(['push', remote, 'HEAD'], ws)
    if (res.rc !== 0) {
      runGit(['reset', '--soft', 'HEAD~1'], ws)
      result.facts.app_pushed = appPushed
      result.facts.root_pushed = false
      return fail(
        '工作区根 push 失败（已 reset --soft 回退 commit，指针改动保留在工作区；'
        + `app_src 已推送不回滚）: ${failureText(res).slice(0, 200)}；检查网络后手动 push`,
        1,
      )
    }
    rootPushed = true
  }
  result.facts.app_pushed = appPushed
  result.facts.root_pushed = rootPushed

  const outRecord = {
    platform,
    tag,
    bsp_version: ver,
    macro_from: macroFrom,
    macro_to: ver,
    app_commit: appCommit,
    root_commit: rootCommit,
    app_pushed: appPushed,
    root_pushed: rootPushed,
    branch: result.facts.branch,
    commit_message: message,
    idempotent_noop: macroFrom === ver && !pyTruthy(appCommit) && !pyTruthy(rootCommit),
  }
  writeText(resolve(ctx.cwd, args.out), JSON.stringify(outRecord, null, 2))
  result.facts.record = args.out
  result.ok = true
  return emit(0)
}
