/**
 * Write the SDK release facts back into version-state.json and emit the release summary.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/state-writeback
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { executeVersionState, nowStr, pyRepr, pyStr, pyTruthy } from './version-state.ts'
import type { VersionStateCommandResult } from './version-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Structured result emitted by the state-writeback command. */
interface WritebackResult {
  ok: boolean
  facts: Record<string, unknown>
  counts: Record<string, number>
  issues: string[]
}

/** Model-facing description of the state-writeback command. */
export const description = 'Reconcile version-state.json, record current.sdk and gates.bsp_synced, '
  + 'append the bsp_sync history event, verify the write, and emit the BSP release summary.'

/** Operation parameters mirroring the original `state-writeback.py` CLI flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    required: true,
    description: 'Workspace root.',
  },
  state: {
    type: 'string',
    required: true,
    description: 'Version ledger path relative to the workspace root.',
  },
  sdkSubmodule: {
    type: 'string',
    required: true,
    description: 'SDK submodule path (accepted for CLI parity; current.sdk comes from the tag record).',
  },
  bspTagRecord: {
    type: 'string',
    required: true,
    description: 'Upstream bsp-tag credential path relative to the workspace root.',
  },
  mainSyncRecord: {
    type: 'string',
    required: true,
    description: 'Upstream macro-sync credential path relative to the workspace root.',
  },
  event: {
    type: 'string',
    required: true,
    description: 'History event name (bsp_sync).',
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
function failureText(result: VersionStateCommandResult): string {
  return (result.stderr.length > 0 ? result.stderr : result.stdout).trim()
}

/** Load a JSON object file. */
function loadJson(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed)) throw new Error('根不是 JSON 对象')
  return parsed
}

/** Save the ledger with the same formatting as version_state.py. */
function saveState(path: string, state: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/** String field stripped the way Python's `str(value or "").strip()` does. */
function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return pyTruthy(value) ? pyStr(value).trim() : ''
}

/** Emit the result with a process-style exit code. */
function finish(result: WritebackResult, rc: number): ScriptResult {
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the state-writeback command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const ws = resolve(ctx.cwd, args.workspaceRoot)
  const statePath = resolve(ws, args.state)
  const tagRecordPath = resolve(ws, args.bspTagRecord)
  const syncRecordPath = resolve(ws, args.mainSyncRecord)
  const result: WritebackResult = { ok: false, facts: {}, counts: {}, issues: [] }
  const issues = result.issues

  const emit = (rc: number): ScriptResult => {
    const summary = result.facts.summary
    result.counts = {
      summary_lines: Array.isArray(summary) ? summary.length : 0,
      issues: issues.length,
    }
    return finish(result, rc)
  }
  const fail = (message: string, rc: number): ScriptResult => {
    issues.push(message)
    return emit(rc)
  }

  // 0. Upstream credentials.
  for (const [path, label] of [[tagRecordPath, 'bsp-tag'], [syncRecordPath, 'macro-sync']] as const) {
    if (!isFile(path)) {
      return fail(`上游 ${label} 凭据缺失: ${path}（先完成 ${label} 步——顺序不可倒）`, 2)
    }
  }
  let tagRecord: Record<string, unknown>
  let syncRecord: Record<string, unknown>
  try {
    tagRecord = loadJson(tagRecordPath)
    syncRecord = loadJson(syncRecordPath)
  } catch (error) {
    return fail(`上游凭据不可解析: ${errorMessage(error)}`, 2)
  }
  const platform = stringField(tagRecord, 'platform')
  const tag = stringField(tagRecord, 'tag')
  const ver = stringField(tagRecord, 'bsp_version')
  const verFrom = pyTruthy(syncRecord.macro_from)
    ? pyStr(syncRecord.macro_from)
    : (pyTruthy(tagRecord.plat_var_version_old) ? pyStr(tagRecord.plat_var_version_old) : '')
  const sdkSha = stringField(tagRecord, 'sdk_sha')
  if (!(platform && tag && ver)) {
    return fail('bsp-tag 凭据缺 platform/tag/bsp_version，无法回写账本', 2)
  }
  result.facts.platform = platform
  result.facts.tag = tag
  result.facts.bsp_version = ver
  result.facts.plat_var_version_from = verFrom
  result.facts.sdk_sha = sdkSha

  // 1. Reconcile macros into the ledger.
  const reconcileRes = executeVersionState({ command: 'reconcile' }, ws, ws)
  if (reconcileRes.rc !== 0) {
    return fail(`version_state.py reconcile 失败: ${failureText(reconcileRes).slice(0, 200)}`, 2)
  }

  // 2. Set current.sdk and gates.bsp_synced.
  if (!isFile(statePath)) return fail(`版本账本不存在（reconcile 未落盘）: ${args.state}`, 2)
  let state: Record<string, unknown>
  try {
    state = loadJson(statePath)
  } catch (error) {
    return fail(`版本账本不可解析: ${errorMessage(error)}`, 2)
  }
  const existingCurrent = state.current
  const current: Record<string, unknown> = isRecord(existingCurrent) ? existingCurrent : {}
  state.current = current
  current.sdk = {
    platform,
    bsp_tag: tag,
    submodule_sha: sdkSha,
    plat_var_version_from: verFrom,
    plat_var_version_to: ver,
    synced_at: nowStr(),
  }
  const existingGates = state.gates
  const gates: Record<string, unknown> = isRecord(existingGates) ? existingGates : {}
  state.gates = gates
  gates.bsp_synced = true
  saveState(statePath, state)

  // 3. Append the bsp_sync history event.
  const appendRes = executeVersionState({
    command: 'state-append-history',
    event: args.event,
    field: [
      `tag="${tag}"`,
      `platform="${platform}"`,
      `plat_var_version_from="${verFrom}"`,
      `plat_var_version_to="${ver}"`,
      `sdk_submodule_sha="${sdkSha}"`,
    ],
  }, ws, ws)
  if (appendRes.rc !== 0) {
    return fail(
      'state-append-history 失败（账本 current.sdk/gates 已写入，可重跑本步补记）: '
      + failureText(appendRes).slice(0, 200),
      2,
    )
  }

  // 4. Read back and verify the write.
  let back: Record<string, unknown>
  try {
    back = loadJson(statePath)
  } catch (error) {
    return fail(`账本回读失败: ${errorMessage(error)}`, 2)
  }
  const cur = isRecord(back.current) ? back.current : {}
  const sdkBlock = isRecord(cur.sdk) ? cur.sdk : {}
  const checks = {
    bsp_synced_true: isRecord(back.gates) ? back.gates.bsp_synced === true : false,
    current_sdk_tag: sdkBlock.bsp_tag === tag,
    current_plat_var_version: cur.plat_var_version === ver,
  }
  result.facts.checks = checks
  if (!Object.values(checks).every(value => value)) {
    return fail(
      `账本回读验证失败: ${pyRepr(checks)}（写失败不回滚已推送的 tag/commit，可重跑本步）`,
      1,
    )
  }

  // 5. Fixed-format release summary.
  const appCommit = pyTruthy(syncRecord.app_commit) ? pyStr(syncRecord.app_commit) : '(无)'
  const rootCommit = pyTruthy(syncRecord.root_commit) ? pyStr(syncRecord.root_commit) : '(无)'
  result.facts.summary = [
    'BSP 发布完成：',
    `  platform: ${platform}`,
    `  tag: ${tag}  (已 push)`,
    `  SDK 子模块 SHA: ${sdkSha}`,
    `  主仓 CHIP_VERSION: ${verFrom} → ${ver}`,
    `  主仓提交: ${appCommit} / 根仓提交: ${rootCommit}`,
    `  state: ${args.state}（event: ${args.event}）`,
    '  gates.bsp_synced = true',
  ]
  result.ok = true
  return emit(0)
}
