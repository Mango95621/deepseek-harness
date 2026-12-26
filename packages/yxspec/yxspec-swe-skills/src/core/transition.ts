/**
 * Orchestrator-side atomic module state transition: optional review gate,
 * INDEX row update, submodule-aware git commit, pipeline-state mark calls, and
 * bulk task completion from a coding result.
 *
 * Merged from `transition.py` across yxspec-swe-coding-do / -plan / -verify
 * (identical superset: `--source-root` defaults from INDEX `project_path`,
 * vendored submodule commit fallback) and yxspec-swe-coding-verify-pc (older
 * subset with a fixed `project/source/app_src` source root and host-only
 * submodule commit path).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/transition
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  INDEX_STATUS_VALUES,
  isRecord,
  nowStr,
  parseYamlSubset,
  pyStr,
  pyTruthy,
  readIndex,
  writeIndexRow,
  writeTaskStatus,
} from './plan-io.ts'
import type { YamlRecord } from './plan-io.ts'
import { checkOrphanFunctions, checkTbdResidueWithMeta } from './coding-review.ts'
import {
  resolveIndexFile,
  run as runPipelineState,
} from './pipeline-state.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Convert a path to POSIX separators. */
function toPosix(path: string): string {
  return path.replace(/\\/g, '/')
}

/** Message text from an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Current timestamp in the project-wide `YYYY-MM-DD HH:MM:SS` format.
 * @returns formatted local timestamp.
 */
export function getTimestamp(): string {
  return nowStr()
}

/**
 * Choose the timestamp field written for a target status.
 * @param targetStatus - destination module status.
 * @returns field name, or null when no timestamp is derived.
 */
export function deriveTimeFieldName(targetStatus: string): string | null {
  const mapping: Record<string, string | null> = {
    planned: 'plan_done_at',
    coding: 'coding_start',
    done: 'coding_done_at',
    partial_done: 'coding_done_at',
    failed: 'coding_done_at',
    verified: 'verify_done_at',
    verify_stuck: 'verify_done_at',
    blocked: null,
    review_failed: null,
    review_cleared: null,
  }
  return Object.hasOwn(mapping, targetStatus) ? mapping[targetStatus] ?? null : null
}

/**
 * Read `.gitmodules` path entries sorted by descending length.
 * @param repoRoot - repository root.
 * @returns submodule paths, longest first.
 */
export function parseGitmodulesPaths(repoRoot: string): string[] {
  const gm = join(repoRoot, '.gitmodules')
  if (!existsSync(gm)) return []
  const text = readFileSync(gm, 'utf8')
  const paths: string[] = []
  const pattern = /^\s*path\s*=\s*(.+?)\s*$/gm
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    paths.push((match[1] ?? '').trim())
  }
  paths.sort((left, right) => right.length - left.length)
  return paths
}

/**
 * Normalize file paths from main-repo/submodule/absolute coordinates to
 * main-repo-relative POSIX paths.
 * @param files - input paths.
 * @param repoRoot - repository root.
 * @returns resolved main-repo paths and unresolved inputs.
 */
export function normalizeRepoPaths(
  files: readonly string[],
  repoRoot: string,
): { resolved: string[]; missing: string[] } {
  const rootAbs = resolve(repoRoot)
  const subRoots = parseGitmodulesPaths(rootAbs)
  const resolved: string[] = []
  const missing: string[] = []
  for (const raw of files) {
    let file = raw.trim().replace(/\\/g, '/')
    if (file === '') continue
    if (isAbsolute(file)) {
      const rel = relative(rootAbs, resolve(file))
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        missing.push(file)
        continue
      }
      file = toPosix(rel)
    }
    const candidates = [file, ...subRoots.map(subRoot => `${subRoot}/${file}`)]
    const hit = candidates.find(candidate => existsSync(join(rootAbs, candidate)))
    if (hit !== undefined) resolved.push(hit)
    else missing.push(file)
  }
  return { resolved, missing }
}

/** One git command result used by submodule commit. */
interface CommitGitResult {
  rc: number
  stdout: string
  stderr: string
}

/** Run one git command with a 30-second timeout. */
function commitGit(args: readonly string[], cwd: string): CommitGitResult {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  })
  return {
    rc: result.status ?? -1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  }
}

/** Whether a directory has a `.git` entry (directory or submodule file). */
function isGitRepo(path: string): boolean {
  return existsSync(join(path, '.git'))
}

/** Whether the repository index has staged changes. */
function hasStagedChanges(cwd: string): boolean {
  return commitGit(['diff', '--cached', '--quiet'], cwd).rc === 1
}

/** Wait up to five seconds for `.git/index.lock` to disappear. */
function waitIndexLock(repoRoot: string, timeoutSeconds = 5): boolean {
  const lock = join(repoRoot, '.git', 'index.lock')
  const deadline = Date.now() + timeoutSeconds * 1000
  while (Date.now() < deadline) {
    if (!existsSync(lock)) return true
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  }
  return !existsSync(lock)
}

/** Core submodule-aware commit matching `submodule_commit.py --json`. */
function submoduleCommit(
  files: readonly string[],
  prefix: string,
  messageBody: string,
  repoRoot: string,
): { summary: YamlRecord; exitCode: number } {
  const summary: YamlRecord = {
    status: 'ok',
    main_sha: null,
    submodule_shas: {},
    files_committed: 0,
    groups: [],
    blockers: [],
  }
  const blockers = summary.blockers as YamlRecord[]
  const groups = summary.groups as YamlRecord[]
  const submoduleShas = summary.submodule_shas as YamlRecord

  if (!isGitRepo(repoRoot)) {
    summary.status = 'failed'
    blockers.push({ type: 'not_a_git_repo', path: repoRoot })
    return { summary, exitCode: 2 }
  }
  if (files.length === 0) {
    summary.status = 'failed'
    blockers.push({ type: 'empty_files_arg' })
    return { summary, exitCode: 2 }
  }

  const subPaths = parseGitmodulesPaths(repoRoot)
  const grouped: Record<string, string[]> = { main: [] }
  for (const raw of files) {
    let file = raw.trim()
    if (file === '') continue
    if (isAbsolute(file)) {
      const rel = relative(repoRoot, resolve(file))
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        blockers.push({ type: 'file_not_found', path: file })
        continue
      }
      file = rel
    }
    const posix = toPosix(file)
    if (!existsSync(join(repoRoot, posix))) {
      blockers.push({ type: 'file_not_found', path: posix })
      continue
    }
    let matched: string | null = null
    for (const sub of subPaths) {
      const subNorm = sub.replace(/\/+$/, '')
      if (posix === subNorm || posix.startsWith(`${subNorm}/`)) {
        matched = subNorm
        break
      }
    }
    if (matched !== null) {
      const bucket = grouped[matched] ?? []
      bucket.push(posix)
      grouped[matched] = bucket
    } else {
      const bucket = grouped.main ?? []
      bucket.push(posix)
      grouped.main = bucket
    }
  }
  const cleanGroups = Object.fromEntries(
    Object.entries(grouped).filter(([, list]) => list.length > 0),
  )
  const commitMessage = `${prefix}: ${messageBody}`

  if (!waitIndexLock(repoRoot)) {
    blockers.push({
      type: 'index_lock_timeout',
      path: join(repoRoot, '.git', 'index.lock'),
    })
    summary.status = 'blocked'
    return { summary, exitCode: 0 }
  }

  const gitAdd = (targets: readonly string[], cwd: string): boolean => {
    if (targets.length === 0) return true
    const { rc } = commitGit(['add', '--', ...targets], cwd)
    return rc === 0
  }
  const gitCommit = (cwd: string): [string | null, boolean] => {
    const commit = commitGit(['commit', '-m', commitMessage], cwd)
    if (commit.rc !== 0) return [null, false]
    const head = commitGit(['rev-parse', 'HEAD'], cwd)
    if (head.rc !== 0) return [null, false]
    return [head.stdout.trim().slice(0, 10), true]
  }

  let anyGroupCommitted = false
  const subGroupNames = Object.keys(cleanGroups).filter(name => name !== 'main').sort()
  for (const subPath of subGroupNames) {
    const subFiles = cleanGroups[subPath] ?? []
    if (subFiles.length === 0) continue
    const subAbs = join(repoRoot, subPath)
    if (!isGitRepo(subAbs)) {
      blockers.push({ type: 'submodule_not_initialized', path: subPath })
      groups.push({
        target: `submodule:${subPath}`,
        files: subFiles,
        sha: null,
        skipped_reason: 'submodule_not_initialized',
      })
      continue
    }
    const subRel = subFiles.map(file => toPosix(relative(subPath, file)))
    if (!gitAdd(subRel, subAbs)) {
      blockers.push({ type: 'git_add_failed', target: `submodule:${subPath}` })
      continue
    }
    if (!hasStagedChanges(subAbs)) {
      groups.push({
        target: `submodule:${subPath}`,
        files: subFiles,
        sha: null,
        skipped_reason: 'nothing_to_commit',
      })
      continue
    }
    const [sha, ok] = gitCommit(subAbs)
    if (!ok || sha === null) {
      blockers.push({ type: 'git_commit_failed', target: `submodule:${subPath}` })
      continue
    }
    submoduleShas[subPath] = sha
    groups.push({
      target: `submodule:${subPath}`,
      files: subFiles,
      sha,
      commit_message: commitMessage,
    })
    summary.files_committed = Number(summary.files_committed) + subFiles.length
    anyGroupCommitted = true
  }

  const mainFiles = cleanGroups.main ?? []
  if (mainFiles.length > 0) {
    if (!gitAdd(mainFiles, repoRoot)) {
      blockers.push({ type: 'git_add_failed', target: 'main' })
    } else if (!hasStagedChanges(repoRoot)) {
      groups.push({
        target: 'main',
        files: mainFiles,
        sha: null,
        skipped_reason: 'nothing_to_commit',
      })
    } else {
      const [sha, ok] = gitCommit(repoRoot)
      if (!ok || sha === null) {
        blockers.push({ type: 'git_commit_failed', target: 'main' })
      } else {
        summary.main_sha = sha
        groups.push({
          target: 'main',
          files: mainFiles,
          sha,
          commit_message: commitMessage,
        })
        summary.files_committed = Number(summary.files_committed) + mainFiles.length
        anyGroupCommitted = true
      }
    }
  }

  const hasBlockers = blockers.length > 0
  if (!anyGroupCommitted && summary.main_sha === null) {
    summary.status = hasBlockers ? 'failed' : 'nothing_to_commit'
  } else if (hasBlockers) {
    summary.status = 'partial'
  } else {
    summary.status = 'ok'
  }

  if (summary.status === 'ok') return { summary, exitCode: 0 }
  if (summary.status === 'partial' || summary.status === 'nothing_to_commit') {
    return { summary, exitCode: 1 }
  }
  return { summary, exitCode: 2 }
}

/**
 * Invoke submodule-aware commit with the transition wrapper's partial-result
 * semantics (non-zero exit yields a `status: fail` wrapper record).
 * @param files - main-repo relative files.
 * @param prefix - commit message prefix.
 * @param messageBody - commit message body.
 * @param ctx - workspace root.
 * @returns commit summary or failure wrapper.
 */
export function commitViaSubmoduleAware(
  files: readonly string[],
  prefix: string,
  messageBody: string,
  ctx: ScriptContext,
): YamlRecord {
  const repoRoot = resolve(ctx.cwd)
  const { summary, exitCode } = submoduleCommit(files, prefix, messageBody, repoRoot)
  if (exitCode === 0) return summary
  return {
    status: 'fail',
    stderr: '',
    stdout: `${JSON.stringify(summary, null, 2)}\n`,
    exit_code: exitCode,
  }
}

/** Parse the YAML frontmatter of a coding-result file. */
function parseResultFrontmatter(path: string): YamlRecord {
  let text = readFileSync(path, 'utf8')
  if (text.startsWith('---')) {
    const parts = text.split('---')
    text = parts[1] ?? ''
  }
  const parsed = parseYamlSubset(text)
  return isRecord(parsed) ? parsed : {}
}

/** Build an early-exit result. */
function emit(output: YamlRecord, exitCode: number): ScriptResult {
  const text = JSON.stringify(output, null, 2)
  return { exitCode, output: text, data: output }
}

const STATUS_CHOICES = [...INDEX_STATUS_VALUES].sort()
const COMMIT_PREFIX_CHOICES = ['Added', 'Fixed', 'Doc', 'Remove', 'Revert'] as const

/** Model-facing description of the atomic transition operation. */
export const description = 'Atomically transition one module status: optionally run the TBD/orphan review '
  + 'gate, update the coding INDEX row, commit changed files across submodules, and mark pipeline state.'

/** Operation parameters mirroring `transition.py`. */
export const parameters = {
  module: {
    type: 'string',
    required: true,
    description: 'Module id (MOD-XXX or COMMON).',
  },
  to: {
    type: 'string',
    enum: STATUS_CHOICES,
    required: true,
    description: 'Target INDEX status.',
  },
  extraField: {
    type: 'array',
    items: { type: 'string' },
    description: 'Repeatable key=value fields written on the INDEX row.',
  },
  commitFiles: {
    type: 'string',
    description: 'Comma-separated files to commit.',
  },
  commitPrefix: {
    type: 'string',
    enum: [...COMMIT_PREFIX_CHOICES],
    default: 'Added',
    description: 'Commit message prefix.',
  },
  commitMessageBody: {
    type: 'string',
    default: '',
    description: 'Commit message body.',
  },
  enableReviewGate: {
    type: 'boolean',
    description: 'Run the TBD/orphan review gate before writing.',
  },
  sourceFiles: {
    type: 'string',
    description: 'Comma-separated source files for the review gate.',
  },
  reviewSearchRoot: {
    type: 'string',
    description: 'Caller search root for the orphan-function gate.',
  },
  sinceCommit: {
    type: 'string',
    description: 'Review-gate diff-only mode scanning lines added after this commit.',
  },
  reuseExemptSymbols: {
    type: 'string',
    description: 'Comma-separated verified reusable function names exempt from the orphan gate.',
  },
  markSuccess: {
    type: 'boolean',
    description: 'Call pipeline_state mark-success after commit.',
  },
  markVerified: {
    type: 'boolean',
    description: 'Call pipeline_state mark-verified.',
  },
  markReviewFailed: {
    type: 'boolean',
    description: 'Call pipeline_state mark-review-failed.',
  },
  markReviewCleared: {
    type: 'boolean',
    description: 'Call pipeline_state mark-review-cleared.',
  },
  noTimeStamp: {
    type: 'boolean',
    description: 'Do not write a transition timestamp.',
  },
  indexFile: {
    type: 'string',
    description: 'Explicit INDEX path; defaults to the current batch INDEX.',
  },
  fromResult: {
    type: 'string',
    description: 'Coding result markdown path for bulk task completion.',
  },
  planFile: {
    type: 'string',
    description: 'Plan markdown path used with fromResult.',
  },
  sourceRoot: {
    type: 'string',
    description: 'Source root for done_assert validation; defaults to INDEX project_path or project/source/app_src.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one atomic state transition.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const indexFile = args.indexFile !== undefined && args.indexFile !== ''
    ? args.indexFile
    : resolveIndexFile(resolve(ctx.cwd))
  let sourceRoot = args.sourceRoot ?? ''
  if (sourceRoot === '') {
    try {
      const indexData = readIndex(indexFile, { rootDir: ctx.cwd })
      sourceRoot = pyTruthy(indexData.project_path) ? pyStr(indexData.project_path) : ''
    } catch (_error) {
      sourceRoot = ''
    }
    if (sourceRoot === '') sourceRoot = 'project/source/app_src'
  }

  const output: YamlRecord = { module: args.module, to: args.to }
  const ts = args.noTimeStamp ? null : getTimestamp()
  output.timestamp = ts

  let reviewStatus: string | null = null
  if (args.enableReviewGate && pyTruthy(args.sourceFiles)) {
    const rawList = (args.sourceFiles ?? '').split(',').filter(item => item.trim().length > 0)
    const { resolved: sourceList, missing: pathMissing } = normalizeRepoPaths(rawList, ctx.cwd)
    if (rawList.length > 0 && sourceList.length === 0) {
      output.status = 'error'
      output.error = `review-gate source_files 全部无法解析（路径坐标系错配）: ${pyStr(pathMissing)}`
      return emit(output, 2)
    }
    if (pathMissing.length > 0) output.review_skipped_files = pathMissing
    const sourceListAbs = sourceList.map(file => resolve(ctx.cwd, file))
    const sinceCommit = (args.sinceCommit ?? '').trim() || null
    const meta = checkTbdResidueWithMeta(sourceListAbs, sinceCommit)
    const residue = meta.failures
    output.review_scanned_files = meta.scanned
    let orphans: YamlRecord[] = []
    if ((args.reviewSearchRoot ?? '').trim() !== '') {
      const exempt = new Set(
        (args.reuseExemptSymbols ?? '')
          .split(',')
          .map(item => item.trim())
          .filter(item => item.length > 0),
      )
      const rootResolved = normalizeRepoPaths([(args.reviewSearchRoot ?? '').trim()], ctx.cwd).resolved
      if (rootResolved.length > 0 && rootResolved[0] !== undefined) {
        orphans = checkOrphanFunctions(sourceListAbs, resolve(ctx.cwd, rootResolved[0]), exempt)
      } else {
        output.review_search_root_unresolved = (args.reviewSearchRoot ?? '').trim()
      }
    }
    if (residue.length > 0 || orphans.length > 0) {
      reviewStatus = 'failed'
      const parts: string[] = []
      if (residue.length > 0) {
        const first = residue[0] ?? {}
        parts.push(
          `${residue.length} TBD/TODO/FIXME, `
          + `first at ${pyStr(first.file ?? '?')}:${pyStr(first.line ?? '?')}`,
        )
        output.review_residue = residue
      }
      if (orphans.length > 0) {
        const symbols = orphans.slice(0, 3).map(item => pyStr(item.symbol ?? '?')).join(',')
        parts.push(`${orphans.length} orphan fn (${symbols})`)
        output.review_orphans = orphans
      }
      output.review_failed_summary = `review_failed: ${parts.join('; ')}`.slice(0, 200)
    } else {
      reviewStatus = 'cleared'
    }
  }

  let effectiveTo = args.to
  if (reviewStatus === 'failed' && (args.to === 'done' || args.to === 'partial_done')) {
    effectiveTo = 'failed'
    output.forced_to_failed_by_review = true
  }

  if (args.markSuccess && args.enableReviewGate && reviewStatus === 'failed') {
    output.status = 'fail'
    output.error = 'mark-success 与 review-gate 互斥：review 失败时禁止同时 mark-success。'
      + '请二选一：(1) 先清掉源码 TBD/orphan 再 mark-success；'
      + '(2) 改用 --mark-review-failed。'
    output.review_failed_summary = Object.hasOwn(output, 'review_failed_summary')
      ? output.review_failed_summary
      : 'review_failed'
    return emit(output, 2)
  }

  if (pyTruthy(args.fromResult)) {
    if (!pyTruthy(args.planFile)) {
      output.from_result_error = '--from-result 必须配合 --plan-file 使用'
      output.status = 'fail'
      return emit(output, 1)
    }
    try {
      const resultPath = resolve(ctx.cwd, args.fromResult ?? '')
      const fm = parseResultFrontmatter(resultPath)
      const completed = Array.isArray(fm.completed_tasks) ? fm.completed_tasks : []
      const taskBlocked = Array.isArray(fm.task_blocked_unresolved) ? fm.task_blocked_unresolved : []
      const blockedIds = new Set(
        taskBlocked
          .filter(isRecord)
          .filter(item => pyTruthy(item.task_id))
          .map(item => item.task_id),
      )
      const bulkLog: YamlRecord[] = []
      for (const tid of completed) {
        if (blockedIds.has(tid)) continue
        try {
          writeTaskStatus(args.planFile ?? '', pyStr(tid), 'done', {
            sourceRoot,
            rootDir: ctx.cwd,
          })
          bulkLog.push({ task: tid, status: 'done' })
        } catch (error) {
          bulkLog.push({ task: tid, status: 'error', error: errorText(error) })
        }
      }
      output.from_result_bulk = bulkLog
    } catch (error) {
      output.from_result_error = errorText(error)
      output.status = 'fail'
      return emit(output, 1)
    }
  }

  const fields: YamlRecord = { status: effectiveTo }
  const timeField = deriveTimeFieldName(effectiveTo)
  if (ts !== null && timeField !== null) fields[timeField] = ts
  for (const entry of args.extraField ?? []) {
    if (!entry.includes('=')) continue
    const index = entry.indexOf('=')
    const key = entry.slice(0, index).trim()
    const value = entry.slice(index + 1).replace(/[\r\n]+$/, '')
    fields[key] = value
  }

  try {
    writeIndexRow(indexFile, args.module, fields, { rootDir: ctx.cwd })
    output.index_write = 'ok'
  } catch (error) {
    output.index_write = 'fail'
    output.index_error = errorText(error)
    output.status = 'fail'
    return emit(output, 1)
  }

  if (pyTruthy(args.commitFiles)) {
    const rawFiles = (args.commitFiles ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)
    const { resolved: files, missing: commitMissing } = normalizeRepoPaths(rawFiles, ctx.cwd)
    if (commitMissing.length > 0) {
      const warnings = Array.isArray(output.commit_warnings) ? output.commit_warnings : []
      warnings.push({ type: 'path_unresolved', files: commitMissing })
      output.commit_warnings = warnings
    }
    output.commit = commitViaSubmoduleAware(
      files,
      args.commitPrefix ?? 'Added',
      args.commitMessageBody ?? '',
      ctx,
    )
  }

  const commitBlock = isRecord(output.commit) ? output.commit : {}
  const commitStatus = typeof commitBlock.status === 'string' ? commitBlock.status : ''
  const commitFailed = ['failed', 'blocked', 'partial'].includes(commitStatus)
  const commitNoop = commitStatus === 'nothing_to_commit'
  const commitFilesProvided = pyTruthy(args.commitFiles)

  if (args.markSuccess && commitFilesProvided && commitFailed) {
    output.mark = 'skipped_commit_failed'
  } else if (args.markSuccess && commitFilesProvided && commitNoop) {
    output.mark = 'skipped_nothing_to_commit'
  } else if (args.markSuccess) {
    const mainShaRaw = Object.hasOwn(commitBlock, 'main_sha') ? commitBlock.main_sha : ''
    const subShas = isRecord(commitBlock.submodule_shas) ? commitBlock.submodule_shas : {}
    const subShaValues = Object.values(subShas)
    const subShaRaw = subShaValues.length > 0 ? subShaValues[0] : ''
    const sha = pyTruthy(mainShaRaw) ? pyStr(mainShaRaw) : (pyTruthy(subShaRaw) ? pyStr(subShaRaw) : '')
    await runPipelineState({
      command: 'mark-success',
      module: args.module,
      sha,
      submoduleSha: pyTruthy(subShaRaw) ? pyStr(subShaRaw) : '',
      files: commitFilesProvided ? (args.commitFiles ?? '') : '',
      json: true,
    }, ctx)
    output.mark = 'success'
  } else if (args.markVerified) {
    await runPipelineState({ command: 'mark-verified', module: args.module, json: true }, ctx)
    output.mark = 'verified'
  } else if (args.markReviewFailed) {
    const summary = Object.hasOwn(output, 'review_failed_summary')
      ? pyStr(output.review_failed_summary)
      : 'review_failed'
    await runPipelineState({
      command: 'mark-review-failed',
      module: args.module,
      summary,
      json: true,
    }, ctx)
    output.mark = 'review_failed'
  } else if (args.markReviewCleared) {
    await runPipelineState({ command: 'mark-review-cleared', module: args.module, json: true }, ctx)
    output.mark = 'review_cleared'
  }

  if (reviewStatus === 'failed' && !args.markReviewFailed) {
    const summary = Object.hasOwn(output, 'review_failed_summary')
      ? pyStr(output.review_failed_summary)
      : 'review_failed'
    await runPipelineState({
      command: 'mark-review-failed',
      module: args.module,
      summary,
      json: true,
    }, ctx)
    output.auto_marked_review_failed = true
  }

  output.status = commitFilesProvided && commitFailed ? 'partial' : 'ok'
  return emit(output, 0)
}
