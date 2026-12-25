/**
 * Run the six BSP tag gate checks, converge facts, render the tag message, and tag/push the SDK.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/tag-bsp
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { executeVersionState, pyRepr, pyStr, runGit } from './version-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const BSP_VERSION_RE = /^\d+\.\d{2}$/
const PLATFORM_BRANCH_RE = /^develop\/platform\/(?<platform>[^/]+)$/
const CUSTOMER_BRANCH_RE = /^develop\/customer\/(?<platform>[^/]+)\/[^/]+$/

/** Structured result emitted by the bsp-tag command. */
interface TagResult {
  ok: boolean
  gate: Record<string, boolean>
  facts: Record<string, unknown>
  counts: Record<string, number>
  issues: string[]
}

/** Model-facing description of the bsp-tag command. */
export const description = 'Check the six BSP tag gates, reconcile version state and macros, '
  + 'render the annotated tag message, create and push bsp/<platform>/v<A.BC>, and write '
  + 'the tag credential record.'

/** Operation parameters mirroring the original `tag-bsp.py` CLI flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    required: true,
    description: 'Workspace root.',
  },
  sdkSubmodule: {
    type: 'string',
    required: true,
    description: 'SDK submodule path.',
  },
  mainRepo: {
    type: 'string',
    required: true,
    description: 'Main repository path used for branch and chip_version checks.',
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
  state: {
    type: 'string',
    required: true,
    description: 'Version ledger path relative to the workspace root.',
  },
  runtimeDir: {
    type: 'string',
    required: true,
    description: 'In-repo runtime directory for generated changes and tag message files.',
  },
  template: {
    type: 'string',
    required: true,
    description: 'Tag message template path.',
  },
  bspVersion: {
    type: 'string',
    required: true,
    description: 'Target BSP version in A.BC form (empty when not configured).',
  },
  platform: {
    type: 'string',
    description: 'Platform name; empty infers it from the branch.',
  },
  message: {
    type: 'string',
    description: 'Explicit tag message; empty renders the template.',
  },
  remote: {
    type: 'string',
    description: 'Push remote; defaults to origin.',
  },
  allowCustomerBranch: {
    type: 'string',
    description: 'true allows develop/customer/<platform>/<name>; false enforces platform-only.',
  },
  logLimit: {
    type: 'integer',
    description: 'Git log limit when no previous BSP tag exists; defaults to 50.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for the bsp-tag credential JSON.',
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
function failureText(result: { stdout: string; stderr: string }): string {
  return (result.stderr.length > 0 ? result.stderr : result.stdout).trim()
}

/** Write text with a trailing newline, creating parent directories. */
function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
}

/** Replace `{{KEY}}` placeholders in a template. */
function renderMessage(template: string, values: Record<string, string>): string {
  let text = template
  for (const [key, value] of Object.entries(values)) text = text.replaceAll(`{{${key}}}`, value)
  return text
}

/** Emit the result with a process-style exit code. */
function finish(result: TagResult, rc: number): ScriptResult {
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the bsp-tag command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and the structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const ws = resolve(ctx.cwd, args.workspaceRoot)
  const sdk = resolve(ws, args.sdkSubmodule)
  const mainRepo = resolve(ws, args.mainRepo)
  const chipVer = resolve(mainRepo, args.chipVersion)
  const rt = resolve(ws, args.runtimeDir)
  const templatePath = resolve(ctx.cwd, args.template)
  const remote = args.remote ?? 'origin'
  const platformArg = args.platform ?? ''
  const messageArg = args.message ?? ''
  const logLimit = args.logLimit ?? 50
  const allowCustomer = ['1', 'true', 'yes', 'y'].includes(
    (args.allowCustomerBranch ?? 'true').trim().toLowerCase(),
  )
  const result: TagResult = { ok: false, gate: {}, facts: {}, counts: {}, issues: [] }
  const issues = result.issues

  const emit = (rc: number): ScriptResult => {
    const gateValues = Object.values(result.gate)
    result.counts = {
      gate_checks: Object.keys(result.gate).length,
      gate_passed: gateValues.filter(value => value).length,
      issues: issues.length,
    }
    return finish(result, rc)
  }
  const fail = (message: string, rc: number): ScriptResult => {
    issues.push(message)
    return emit(rc)
  }

  // 0. IO preconditions.
  if (!isFile(templatePath)) return fail(`tag 注释模板不存在: ${args.template}`, 2)
  if (!isDirectory(sdk)) return fail(`SDK 子模块不存在: ${args.sdkSubmodule}（rc=2 环境问题）`, 2)
  if (!isFile(chipVer)) {
    return fail(`CHIP_VERSION 宏文件不存在: ${join(args.mainRepo, args.chipVersion)}（rc=2 环境问题）`, 2)
  }

  // Gate 5: BSP version format is checked first so invalid tag names never reach later checks.
  const ver = args.bspVersion.trim()
  result.gate.bsp_version_valid = BSP_VERSION_RE.test(ver)
  if (!result.gate.bsp_version_valid) {
    issues.push(
      `--bsp-version 未配置或格式非法: ${pyRepr(args.bspVersion)}（须形如 A.BC：A 为数字、BC 为两位数字）。`
      + '版本号由工程师人工决定、本命令不自动递增——在 bsp-tag cell 的 strategy.yaml 把 bsp_version 填成目标值后重跑本步',
    )
  }

  // Gate 1: SDK submodule is a git work tree.
  let res = runGit(['rev-parse', '--is-inside-work-tree'], sdk)
  result.gate.sdk_is_git = res.rc === 0 && res.stdout.trim() === 'true'
  if (!result.gate.sdk_is_git) issues.push(`SDK 子模块不是 git 仓库: ${args.sdkSubmodule}`)

  // Gate 2: SDK submodule worktree is clean.
  res = runGit(['status', '--porcelain'], sdk)
  result.gate.sdk_clean = res.rc === 0 && res.stdout.trim() === ''
  if (!result.gate.sdk_clean) {
    issues.push(
      `SDK 子模块工作区不 clean（先在子模块内提交/回退改动再来打 tag）: ${res.stdout.trim().slice(0, 200)}`,
    )
  }

  // Gate 3: main repository branch shape and platform resolution.
  res = runGit(['branch', '--show-current'], mainRepo)
  const branch = res.stdout.trim()
  result.facts.branch = branch
  const platformMatch = PLATFORM_BRANCH_RE.exec(branch)
  const customerMatch = allowCustomer ? CUSTOMER_BRANCH_RE.exec(branch) : null
  const matched = platformMatch ?? customerMatch
  const branchPlatform = matched?.groups?.platform ?? ''
  const cfgPlatform = platformArg.trim()
  const platform = cfgPlatform.length > 0 ? cfgPlatform : branchPlatform
  result.gate.branch_allowed = matched !== null && !(cfgPlatform.length > 0 && cfgPlatform !== branchPlatform)
  if (!result.gate.branch_allowed) {
    issues.push(
      `主仓分支 ${pyRepr(branch)} 不允许 SDK/BSP 发布（须 develop/platform/<platform>`
      + (allowCustomer ? '或 develop/customer/<platform>/<name>' : '；严格 platform-only：allow_customer_branch=false')
      + (cfgPlatform.length > 0 ? `，且与 --platform ${pyRepr(cfgPlatform)} 一致` : '')
      + '）',
    )
  }
  result.facts.platform = platform

  // Gate 4: SDK pointer and chip_version.h are clean in their respective repositories.
  const resPtr = runGit(['status', '--porcelain', '--', args.sdkPointer], ws)
  const resMacro = runGit(['status', '--porcelain', '--', args.chipVersion], mainRepo)
  const ptrClean = resPtr.rc === 0 && resPtr.stdout.trim() === ''
  const macroClean = resMacro.rc === 0 && resMacro.stdout.trim() === ''
  result.gate.workspace_clean = ptrClean && macroClean
  if (!result.gate.workspace_clean) {
    const dirty = `${resPtr.stdout}${resMacro.stdout}`.trim().replaceAll('\n', ' ')
    issues.push(`工作区不干净（SDK 指针 ${args.sdkPointer} / 宏 ${args.chipVersion}）: ${dirty.slice(0, 200)}`)
  }

  // Gate 6: target tag does not already exist.
  const tag = platform.length > 0 && result.gate.bsp_version_valid ? `bsp/${platform}/v${ver}` : ''
  result.facts.tag = tag
  result.gate.tag_absent = false
  if (tag.length > 0) {
    res = runGit(['tag', '-l', tag], sdk)
    const exists = res.stdout.split(/\s+/).includes(tag)
    result.gate.tag_absent = !exists
    if (exists) {
      issues.push(
        `目标 tag 已存在: ${tag}——上次发布可能已落。版本号 parse 状态与 git tag 漂移：`
        + `用 \`git tag -l\` 对照 ${args.state} 的 history 人工诊断后再来（不静默续、不覆盖）`,
      )
    }
  }

  result.ok = Object.values(result.gate).every(value => value) && Object.keys(result.gate).length > 0
  if (!result.ok) return emit(1)

  // Facts convergence: reconcile plus old macro value and SDK HEAD.
  const reconcileRes = executeVersionState({ command: 'reconcile' }, ws, ws)
  if (reconcileRes.rc !== 0) {
    return fail(`version_state.py reconcile 失败: ${failureText(reconcileRes).slice(0, 200)}`, 2)
  }
  const readRes = executeVersionState({ command: 'read-macros' }, ws, ws)
  if (readRes.rc !== 0) {
    return fail(`version_state.py read-macros 失败: ${failureText(readRes).slice(0, 200)}`, 2)
  }
  let macros: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(readRes.stdout)
    if (!isRecord(value)) throw new Error('根不是 JSON 对象')
    macros = value
  } catch (error) {
    return fail(`read-macros 输出不可解析: ${errorMessage(error)}`, 2)
  }
  const platOld = macros.CHIP_VERSION === undefined ? '' : macros.CHIP_VERSION
  const platOldText = typeof platOld === 'string' ? platOld : pyStr(platOld)
  result.facts.plat_var_version_old = platOld

  const shaRes = runGit(['rev-parse', 'HEAD'], sdk)
  const sdkSha = shaRes.stdout.trim()
  result.facts.sdk_sha = sdkSha
  if (shaRes.rc !== 0 || sdkSha.length === 0) {
    return fail('读 SDK 子模块 HEAD 失败（子模块可能无提交）', 2)
  }

  // Tag message and change summary.
  mkdirSync(rt, { recursive: true })
  const tagsRes = runGit(['tag', '-l', `bsp/${platform}/v*`, '--sort=-v:refname'], sdk)
  const lastTag = tagsRes.stdout.split(/\s+/).find(item => item.length > 0) ?? ''
  const logRange = lastTag.length > 0 ? [`${lastTag}..HEAD`] : [`-${logLimit}`]
  const logRes = runGit(['log', ...logRange, '--format=- %s (%h)'], sdk)
  const changes = logRes.stdout.trim()
  const changesFile = join(rt, 'bsp-changes.txt')
  writeText(changesFile, changes)
  result.facts.changes_file = join(args.runtimeDir, 'bsp-changes.txt')
  result.facts.last_bsp_tag = lastTag
  const changesLines = changes.split(/\r?\n/).filter(line => line.trim().length > 0).length
  result.counts.changes_lines = changesLines

  let message: string
  if (messageArg.trim().length > 0) {
    message = messageArg.trim()
  } else {
    const template = readFileSync(templatePath, 'utf8')
    message = renderMessage(template, {
      PLATFORM: platform,
      BSP_VERSION: ver,
      CHANGES: changes.length > 0 ? changes : '(无区间提交)',
      SDK_SHA: sdkSha,
      OLD_VERSION: platOldText,
    })
  }
  const messageFile = join(rt, 'bsp-tag-message.txt')
  writeText(messageFile, message)
  result.facts.message_file = join(args.runtimeDir, 'bsp-tag-message.txt')

  // Create the annotated tag and push it; a push failure deletes the local tag.
  const tagRes = runGit(['tag', '-a', tag, '-F', messageFile], sdk)
  if (tagRes.rc !== 0) {
    return fail(`tag 创建失败: ${failureText(tagRes).slice(0, 200)}`, 1)
  }
  const pushRes = runGit(['push', remote, tag], sdk)
  if (pushRes.rc !== 0) {
    runGit(['tag', '-d', tag], sdk)
    result.facts.pushed = false
    return fail(
      `SDK 子模块 push 失败（已撤本地 tag ${tag}，远端未变更）: ${failureText(pushRes).slice(0, 200)}`,
      1,
    )
  }
  result.facts.pushed = true

  // Credential record consumed by macro-sync and state-writeback.
  const record = {
    platform,
    bsp_version: ver,
    tag,
    sdk_sha: sdkSha,
    sdk_sha_old: sdkSha,
    plat_var_version_old: platOld,
    pushed: true,
    branch,
    remote,
    message_file: result.facts.message_file,
    changes_file: result.facts.changes_file,
    last_bsp_tag: lastTag,
    changes_lines: changesLines,
  }
  writeText(resolve(ctx.cwd, args.out), JSON.stringify(record, null, 2))
  result.facts.record = args.out
  result.ok = true
  return emit(0)
}
