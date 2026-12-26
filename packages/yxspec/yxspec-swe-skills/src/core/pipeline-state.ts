/**
 * SWE.4 pipeline state ledger: reconcile the authoritative module states from
 * INDEX, plans, result files and git worktrees, plus mark/restore/classify
 * operations.
 *
 * Merged from the identical `pipeline_state.py` copies in
 * yxspec-swe-coding-do / -plan / -verify / -verify-pc and
 * `spawn_sliding_window_pipeline_state.py` (header comment only difference).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/pipeline-state
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from './coding-batch.ts'
import {
  atomicWriteText,
  escapeRegExp,
  extractFrontmatterYaml,
  isRecord,
  nowStr,
  parseYamlSubset,
  PlanFileNotFoundError,
  PlanRuntimeError,
  pyRepr,
  pyStr,
  pyTruthy,
  readTextFile,
  VERIFIED_PREV_ALLOWED,
} from './plan-io.ts'
import type { YamlRecord } from './plan-io.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** State ledger schema version. */
export const SCHEMA_VERSION = 'pipeline-state/v1'

/** Canonical top-level INDEX path. */
export const DEFAULT_INDEX_FILE = 'project/tasks/coding-plan/coding-plan-index.md'
/** Legacy uppercase INDEX path used as a fallback on historical workspaces. */
export const LEGACY_INDEX_FILE = 'project/tasks/coding-plan/coding-plan-INDEX.md'
/** Fallback coding-do directory. */
export const DEFAULT_DO_DIR = 'project/tasks/coding-do'
/** Git modules file name. */
export const DEFAULT_GITMODULES = '.gitmodules'

/** Number of archived failed result files kept per module. */
export const ARCHIVE_KEEP_N = 3
/** Subdirectory holding archived failed result files. */
export const ARCHIVE_SUBDIR = 'archive'

/** Resolve a path relative to the current working directory when needed. */
function absPath(path: string): string {
  return isAbsolute(path) ? path : resolve(path)
}

/** Locate the current batch INDEX file, if one exists. */
function currentBatchIndex(root: string): string | null {
  try {
    const batch = currentBatch(root)
    if (batch !== '') {
      const candidate = join(root, 'project', 'tasks', `coding-${batch}`, 'coding-plan-index.md')
      if (existsSync(candidate)) return candidate
    }
  } catch (_error) {
    // Unreadable batch directories fall back to the canonical index path.
    void _error
  }
  return null
}

/**
 * Resolve the coding INDEX file: explicit path, current batch, canonical, or legacy.
 * @param root - workspace root.
 * @param given - explicit path when provided.
 * @returns INDEX path.
 */
export function resolveIndexFile(root: string, given?: string | null): string {
  if (pyTruthy(given)) return pyStr(given)
  const batchIndex = currentBatchIndex(root)
  if (batchIndex !== null) return batchIndex
  const canonical = join(root, DEFAULT_INDEX_FILE)
  if (existsSync(canonical)) return canonical
  const legacy = join(root, LEGACY_INDEX_FILE)
  if (existsSync(legacy)) return legacy
  return canonical
}

/**
 * Resolve the current batch's `pipeline_state.json` for reading.
 * @param root - workspace root.
 * @param given - explicit path when provided.
 * @returns state file path; throws when no batch/state exists.
 */
export function resolveStateFile(root: string, given?: string | null): string {
  if (pyTruthy(given)) return pyStr(given)
  const batch = currentBatch(root)
  if (batch === '') {
    throw new PlanFileNotFoundError(
      "no active coding batch; pipeline_state.json is batch-scoped (F' 顶层不保留)",
    )
  }
  const candidate = join(root, 'project', 'tasks', `coding-${batch}`, 'pipeline_state.json')
  if (!existsSync(candidate)) {
    throw new PlanFileNotFoundError(
      `batch pipeline_state.json not found: ${candidate}（批次 ${batch} 尚未 reconcile）`,
    )
  }
  return candidate
}

/**
 * Resolve the current batch's `pipeline_state.json` for writing.
 * @param root - workspace root.
 * @param given - explicit path when provided.
 * @returns state file path; throws when no active batch exists.
 */
export function resolveStateFileForWrite(root: string, given?: string | null): string {
  if (pyTruthy(given)) return pyStr(given)
  const batch = currentBatch(root)
  if (batch === '') {
    throw new PlanFileNotFoundError(
      "no active coding batch; pipeline_state.json is batch-scoped (F' 顶层不保留)",
    )
  }
  return join(root, 'project', 'tasks', `coding-${batch}`, 'pipeline_state.json')
}

/** Read one mapping field with Python `.get(key, default)` semantics. */
function field(record: YamlRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Convert a value the way Python `int(value or 0)` would for numeric fields. */
function intOrZero(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value.trim(), 10)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

/** Message text from an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Timezone-independent timestamp used in archive file names (`%Y%m%d-%H%M%S-%f`). */
function archiveTimestamp(): string {
  const d = new Date()
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
    + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-`
    + `${pad(d.getMilliseconds(), 3)}000`
}

/** One git command result. */
export interface GitRunResult {
  /** Process exit code. */
  rc: number
  /** Captured standard output. */
  stdout: string
  /** Captured standard error. */
  stderr: string
}

/**
 * Run one git command and capture UTF-8 output.
 * @param args - git arguments (without the leading binary).
 * @param cwd - working directory.
 * @param check - throw when the command exits non-zero.
 * @returns exit code and captured streams.
 */
export function runGit(args: readonly string[], cwd?: string, check = false): GitRunResult {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
  const rc = result.status ?? -1
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string'
    ? result.stderr
    : (result.error !== undefined ? result.error.message : '')
  if (check && rc !== 0) {
    throw new PlanRuntimeError(
      `git ${args.join(' ')} failed (rc=${rc}): ${stderr.trim()}`,
    )
  }
  return { rc, stdout, stderr }
}

/**
 * Read submodule paths from `.gitmodules`.
 * @param repoRoot - repository root.
 * @returns submodule paths in file order.
 */
export function loadGitmodules(repoRoot: string): string[] {
  const gmf = join(repoRoot, DEFAULT_GITMODULES)
  if (!existsSync(gmf)) return []
  const text = readFileSync(gmf, 'utf8')
  const paths: string[] = []
  const pattern = /^\s*path\s*=\s*(.+?)\s*$/gm
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    paths.push((match[1] ?? '').trim())
  }
  return paths
}

/**
 * Find the longest submodule path containing `filePath`.
 * @param filePath - POSIX/Windows relative path.
 * @param submodulePaths - submodule roots.
 * @returns owning submodule path, or null.
 */
export function findSubmoduleRoot(filePath: string, submodulePaths: readonly string[]): string | null {
  const norm = filePath.replace(/\\/g, '/')
  let best: string | null = null
  for (const subPath of submodulePaths) {
    const spNorm = subPath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (norm === spNorm || norm.startsWith(`${spNorm}/`)) {
      if (best === null || spNorm.length > best.length) best = spNorm
    }
  }
  return best
}

/**
 * Group file paths by owning repository.
 * @param filePaths - paths relative to the main repository.
 * @param submodules - submodule roots.
 * @returns map from repository key (`'.'` or submodule path) to files.
 */
export function groupFilesByRepo(
  filePaths: readonly string[],
  submodules: readonly string[],
): Record<string, string[]> {
  const groups: Record<string, string[]> = {}
  for (const fp of filePaths) {
    const sub = findSubmoduleRoot(fp, submodules)
    const norm = fp.replace(/\\/g, '/')
    if (sub === null) {
      groups['.'] = groups['.'] ?? []
      groups['.'].push(norm)
    } else {
      const subNorm = sub.replace(/\/+$/, '')
      let rel: string
      if (norm.startsWith(`${subNorm}/`)) rel = norm.slice(subNorm.length + 1)
      else if (norm === subNorm) rel = ''
      else rel = norm
      groups[subNorm] = groups[subNorm] ?? []
      groups[subNorm].push(rel)
    }
  }
  return Object.fromEntries(Object.entries(groups).filter(([, files]) => files.length > 0))
}

/* ------------------------------------------------------------------------- */
/* State / index / result file loading                                       */
/* ------------------------------------------------------------------------- */

/** Empty state ledger shape. */
function emptyState(): YamlRecord {
  return {
    schema: SCHEMA_VERSION,
    generated_at: nowStr(),
    spec_id: '',
    modules: {},
    drift: [],
  }
}

/**
 * Load `pipeline_state.json`, returning an empty ledger when missing.
 * @param stateFile - state file path.
 * @returns parsed state ledger.
 */
export function loadState(stateFile: string): YamlRecord {
  if (!existsSync(stateFile)) return emptyState()
  try {
    const parsed: unknown = JSON.parse(readTextFile(stateFile))
    return isRecord(parsed) ? parsed : emptyState()
  } catch (error) {
    throw new PlanRuntimeError(`failed to parse ${stateFile}: ${errorText(error)}`)
  }
}

/**
 * Write a state ledger with refreshed `generated_at`.
 * @param stateFile - state file path.
 * @param state - ledger to persist.
 */
export function saveState(stateFile: string, state: YamlRecord): void {
  state.generated_at = nowStr()
  atomicWriteText(absPath(stateFile), `${JSON.stringify(state, null, 2)}\n`)
}

/**
 * Load the INDEX header frontmatter for pipeline state operations.
 * @param indexFile - INDEX markdown path.
 * @returns parsed header mapping.
 */
export function loadIndex(indexFile: string): YamlRecord {
  const text = readTextFile(absPath(indexFile), indexFile)
  const match = /^## /m.exec(text)
  const headerText = match?.index === undefined ? text : text.slice(0, match.index)
  const yamlLines: string[] = []
  for (const line of headerText.split('\n')) {
    if (line.trim().startsWith('#')) continue
    yamlLines.push(line)
  }
  let parsed: unknown
  try {
    parsed = parseYamlSubset(yamlLines.join('\n'))
  } catch (error) {
    throw new PlanRuntimeError(`failed to parse index frontmatter: ${errorText(error)}`)
  }
  if (!isRecord(parsed)) return {}
  return parsed
}

/** Strip leading markdown prose from a bare YAML result file. */
function stripMdIntro(text: string): string {
  const lines = text.split('\n')
  let yamlStart = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const stripped = line.trim()
    if (stripped === '') continue
    if (stripped.startsWith('#') || stripped.startsWith('>') || stripped.startsWith('-')) continue
    if (/^[A-Za-z_]\w*\s*:/.test(stripped)) {
      yamlStart = i
      break
    }
  }
  return lines.slice(yamlStart).join('\n')
}

/**
 * Tolerantly read a result file's YAML frontmatter (fenced, dashed, or bare).
 * @param path - result markdown path.
 * @returns parsed mapping or null.
 */
export function loadResultYaml(path: string): YamlRecord | null {
  if (!existsSync(path)) return null
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    // Unreadable result files count as absent.
    return null
  }
  const fromBlock = extractFrontmatterYaml(text)
  if (fromBlock !== null && Object.keys(fromBlock).length > 0) return fromBlock
  const frontmatter = /^---\s*\n([\s\S]*?)\n---\s*\n/.exec(text)
  if (frontmatter !== null) {
    try {
      const parsed = parseYamlSubset(frontmatter[1] ?? '')
      if (isRecord(parsed)) return parsed
    } catch (_error) {
      // Fall through to bare YAML parsing.
      void _error
    }
  }
  try {
    const parsed = parseYamlSubset(stripMdIntro(text))
    if (isRecord(parsed)) return parsed
  } catch (_error) {
    // Malformed result YAML is treated as absent.
    void _error
  }
  return null
}

/* ------------------------------------------------------------------------- */
/* Source path resolution and worktree operations                            */
/* ------------------------------------------------------------------------- */

/**
 * Resolve source files from plan frontmatter, result frontmatter, or prior state.
 * @param moduleMeta - INDEX module row.
 * @param repoRoot - repository root.
 * @param doDir - coding-do directory.
 * @param prevModuleState - previous state record for the module.
 * @returns source file paths.
 */
export function readSourceFiles(
  moduleMeta: YamlRecord,
  repoRoot: string,
  doDir: string,
  prevModuleState: YamlRecord,
): string[] {
  const planFiles = moduleMeta.source_files
  if (Array.isArray(planFiles) && planFiles.length > 0) return planFiles.map(item => pyStr(item))

  const planFile = moduleMeta.plan_file
  if (pyTruthy(planFile)) {
    const candidate = join(repoRoot, pyStr(planFile))
    if (existsSync(candidate)) {
      const data = loadResultYaml(candidate)
      if (data !== null && Array.isArray(data.source_files)) {
        return data.source_files.map(item => pyStr(item))
      }
    }
  }

  const moduleId = moduleMeta.module_id
  if (pyTruthy(moduleId)) {
    const resultPath = join(doDir, `coding-result-${pyStr(moduleId)}.md`)
    const result = loadResultYaml(resultPath)
    if (result !== null && Array.isArray(result.source_files)) {
      return result.source_files.map(item => pyStr(item))
    }
  }

  const lastFiles = Array.isArray(prevModuleState.last_success_files)
    ? prevModuleState.last_success_files
    : []
  return lastFiles.map(item => pyStr(item))
}

/**
 * Inspect git status for the given files across repositories.
 * @param filePaths - source paths.
 * @param repoRoot - repository root.
 * @param submodules - submodule roots.
 * @returns `'clean'`, `'dirty'`, or `'unknown'`.
 */
export function detectWorktreeStatus(
  filePaths: readonly string[],
  repoRoot: string,
  submodules: readonly string[],
): 'clean' | 'dirty' | 'unknown' {
  if (filePaths.length === 0) return 'unknown'
  const groups = groupFilesByRepo(filePaths, submodules)
  for (const [sub, files] of Object.entries(groups)) {
    const cwd = sub === '.' ? repoRoot : join(repoRoot, sub)
    if (!existsSync(cwd)) return 'unknown'
    const { rc, stdout } = runGit(['status', '--porcelain', '--', ...files], cwd)
    if (rc !== 0) return 'unknown'
    if (stdout.trim() !== '') return 'dirty'
  }
  return 'clean'
}

/**
 * Restore files to a commit across the main repo and responsible submodules.
 * @param sha - target commit sha.
 * @param filePaths - source paths.
 * @param repoRoot - repository root.
 * @param submodules - submodule roots.
 * @param dryRun - compute actions without running git.
 * @returns action records.
 */
export function restoreFiles(
  sha: string,
  filePaths: readonly string[],
  repoRoot: string,
  submodules: readonly string[],
  dryRun: boolean,
): YamlRecord[] {
  const actions: YamlRecord[] = []
  if (!sha || filePaths.length === 0) return actions
  const groups = groupFilesByRepo(filePaths, submodules)
  for (const [sub, files] of Object.entries(groups)) {
    const cwd = sub === '.' ? repoRoot : join(repoRoot, sub)
    const cmdStr = `git checkout ${sha} -- ${files.join(' ')}`
    const entry: YamlRecord = {
      action: 'git_checkout',
      cwd: sub,
      sha,
      files,
      cmd: cmdStr,
    }
    if (!dryRun) {
      const { rc, stderr } = runGit(['checkout', sha, '--', ...files], cwd)
      if (rc !== 0) entry.error = stderr.trim() || `rc=${rc}`
    }
    actions.push(entry)
  }
  return actions
}

/**
 * Remove half-written files when no successful commit checkpoint exists.
 * @param filePaths - source paths relative to the repository root.
 * @param repoRoot - repository root.
 * @param dryRun - compute actions without deleting.
 * @returns action records.
 */
export function cleanupUnborn(
  filePaths: readonly string[],
  repoRoot: string,
  dryRun: boolean,
): YamlRecord[] {
  const actions: YamlRecord[] = []
  for (const fp of filePaths) {
    const full = isAbsolute(fp) ? fp : join(repoRoot, fp)
    if (!existsSync(full)) continue
    const entry: YamlRecord = { action: 'rm', file: fp }
    if (!dryRun) {
      try {
        unlinkSync(full)
      } catch (error) {
        entry.error = errorText(error)
      }
    }
    actions.push(entry)
  }
  return actions
}

/**
 * Delete result and checkpoint files for a module.
 * @param moduleId - module id.
 * @param doDir - coding-do directory.
 * @param dryRun - compute actions without deleting.
 * @returns action records.
 */
export function deleteResultCheckpoint(moduleId: string, doDir: string, dryRun: boolean): YamlRecord[] {
  const actions: YamlRecord[] = []
  for (const name of [`coding-result-${moduleId}.md`, `coding-checkpoint-${moduleId}.md`]) {
    const path = join(doDir, name)
    if (!existsSync(path)) continue
    const entry: YamlRecord = { action: 'rm', file: path }
    if (!dryRun) {
      try {
        unlinkSync(path)
      } catch (error) {
        entry.error = errorText(error)
      }
    }
    actions.push(entry)
  }
  return actions
}

/**
 * Archive a failed result file and delete its checkpoint, keeping the newest
 * {@link ARCHIVE_KEEP_N} archives per module.
 * @param moduleId - module id.
 * @param doDir - coding-do directory.
 * @param dryRun - compute actions without moving/deleting.
 * @returns action records.
 */
export function archiveResultCheckpoint(moduleId: string, doDir: string, dryRun: boolean): YamlRecord[] {
  const actions: YamlRecord[] = []
  const archiveDir = join(doDir, ARCHIVE_SUBDIR)

  const resultPath = join(doDir, `coding-result-${moduleId}.md`)
  if (existsSync(resultPath)) {
    const ts = archiveTimestamp()
    const archivePath = join(archiveDir, `coding-result-${moduleId}.failed-${ts}.md`)
    const entry: YamlRecord = { action: 'archive', src: resultPath, dst: archivePath }
    if (!dryRun) {
      try {
        mkdirSync(archiveDir, { recursive: true })
        renameSync(resultPath, archivePath)
      } catch (error) {
        entry.error = errorText(error)
      }
    }
    actions.push(entry)
  }

  const checkpointPath = join(doDir, `coding-checkpoint-${moduleId}.md`)
  if (existsSync(checkpointPath)) {
    const entry: YamlRecord = { action: 'rm', file: checkpointPath }
    if (!dryRun) {
      try {
        unlinkSync(checkpointPath)
      } catch (error) {
        entry.error = errorText(error)
      }
    }
    actions.push(entry)
  }

  if (existsSync(archiveDir)) {
    const pattern = new RegExp(`^coding-result-${escapeRegExp(moduleId)}\\.failed-.*\\.md$`)
    let archives: string[] = []
    try {
      archives = readdirSync(archiveDir).filter(name => pattern.test(name)).sort().reverse()
    } catch (_error) {
      archives = []
    }
    for (const name of archives.slice(ARCHIVE_KEEP_N)) {
      const old = join(archiveDir, name)
      const entry: YamlRecord = { action: 'rm_archive', file: old }
      if (!dryRun) {
        try {
          unlinkSync(old)
        } catch (error) {
          entry.error = errorText(error)
        }
      }
      actions.push(entry)
    }
  }

  return actions
}

/* ------------------------------------------------------------------------- */
/* Reconcile                                                                 */
/* ------------------------------------------------------------------------- */

const DO_DIR_FROM_PLAN = /^(.*coding-\d{8}-\d{3}\/)plan/

/** Derive the coding-do directory from a plan file path. */
function deriveDoDir(planFileRel: string, repoRoot: string): string {
  if (planFileRel) {
    const match = DO_DIR_FROM_PLAN.exec(planFileRel.replace(/\\/g, '/'))
    if (match !== null) return join(repoRoot, `${match[1] ?? ''}do`)
  }
  return join(repoRoot, DEFAULT_DO_DIR)
}

/** Evidence block describing the module's observable files and worktree. */
function moduleEvidence(
  planExists: boolean,
  selfCheck: unknown,
  resultPath: string,
  checkpoint: YamlRecord | null,
  checkpointPath: string,
  worktree: string,
): YamlRecord {
  let resultFile: string
  if (selfCheck !== null && selfCheck !== undefined) resultFile = `self_check=${pyStr(selfCheck)}`
  else resultFile = existsSync(resultPath) ? 'parse_error' : 'missing'
  let checkpointFile: string
  if (checkpoint !== null) {
    const nextTask = Object.hasOwn(checkpoint, 'next_task') ? pyStr(checkpoint.next_task) : 'null'
    checkpointFile = `next_task=${nextTask}`
  } else {
    checkpointFile = existsSync(checkpointPath) ? 'parse_error' : 'missing'
  }
  return {
    plan_file: planExists ? 'exists' : 'missing',
    result_file: resultFile,
    checkpoint_file: checkpointFile,
    worktree_clean: worktree === 'clean',
    worktree,
  }
}

/**
 * Converge one module's state from INDEX, plan, result/checkpoint and worktree.
 * @param moduleMeta - INDEX module row.
 * @param prevModules - previous state `modules` map.
 * @param repoRoot - repository root.
 * @param submodules - submodule roots.
 * @param dryRun - compute actions without touching files/git.
 * @returns new module state and drift entries.
 */
export function reconcileModule(
  moduleMeta: YamlRecord,
  prevModules: YamlRecord,
  repoRoot: string,
  submodules: readonly string[],
  dryRun: boolean,
): { state: YamlRecord; drift: YamlRecord[] } {
  const moduleId = pyStr(moduleMeta.module_id ?? '')
  const rawStatus = field(moduleMeta, 'status', '')
  const declaredStatus = pyTruthy(rawStatus) ? pyStr(rawStatus) : 'unknown'
  const prevRaw = pyTruthy(prevModules[moduleId]) && isRecord(prevModules[moduleId])
    ? prevModules[moduleId]
    : {}
  const prev: YamlRecord = { ...prevRaw }

  const planFileRel = pyStr(field(moduleMeta, 'plan_file', ''))
  const planPath = planFileRel !== '' ? join(repoRoot, planFileRel) : null
  const doDir = deriveDoDir(planFileRel, repoRoot)
  const resultPath = join(doDir, `coding-result-${moduleId}.md`)
  const checkpointPath = join(doDir, `coding-checkpoint-${moduleId}.md`)

  const planExists = planPath !== null && existsSync(planPath)
  const result = loadResultYaml(resultPath)
  const checkpoint = loadResultYaml(checkpointPath)

  const selfCheck = result !== null && Object.hasOwn(result, 'self_check')
    ? result.self_check
    : null
  const nextTask = result !== null && pyTruthy(result.next_task) ? result.next_task : ''

  const lastSuccessSha = pyTruthy(prev.last_success_sha) ? pyStr(prev.last_success_sha) : ''
  const lastSuccessSubmoduleSha = pyTruthy(prev.last_success_submodule_sha)
    ? pyStr(prev.last_success_submodule_sha)
    : ''
  const lastSuccessAt = pyTruthy(prev.last_success_at) ? pyStr(prev.last_success_at) : ''
  const lastSuccessFiles = Array.isArray(prev.last_success_files) ? prev.last_success_files : []

  const sourceFiles = readSourceFiles(moduleMeta, repoRoot, doDir, prev)
  const worktree = detectWorktreeStatus(sourceFiles, repoRoot, submodules)

  let actions: YamlRecord[] = []
  const warnings: string[] = []
  let autoHealedReviewFailed = false

  if (pyTruthy(prev.review_failed)) {
    if (declaredStatus === 'done' && selfCheck === 'passed') {
      autoHealedReviewFailed = true
      warnings.push(
        'auto_cleared_stale_review_failed: index=done + self_check=passed '
        + '→ review_failed 粘性标志自动清除（可能由编排器异常中断导致残留）',
      )
    } else {
      actions = actions.concat(cleanupUnborn(sourceFiles, repoRoot, dryRun))
      actions = actions.concat(archiveResultCheckpoint(moduleId, doDir, dryRun))
      const newStatus = 'failed'
      const drift: YamlRecord[] = []
      if (newStatus !== declaredStatus) {
        drift.push({
          module_id: moduleId,
          from: declaredStatus,
          to: newStatus,
          reason: 'review_failed=true (sticky; forced failed regardless of self_check)',
        })
      }
      const fixHistory = field(prev, 'fix_history', [])
      const state: YamlRecord = {
        status: newStatus,
        last_success_sha: '',
        last_success_submodule_sha: '',
        last_success_at: lastSuccessAt,
        last_success_files: [],
        evidence: moduleEvidence(planExists, selfCheck, resultPath, checkpoint, checkpointPath, worktree),
        fix_history: fixHistory,
        warnings: [...warnings, 'review_failed sticky flag set; status forced failed'],
        reconcile_actions: actions,
        review_failed: true,
        review_failed_at: field(prev, 'review_failed_at', ''),
        review_failed_summary: field(prev, 'review_failed_summary', ''),
      }
      return { state, drift }
    }
  }

  let newStatus: string
  if (prev.status === 'verified' && declaredStatus === 'verified' && selfCheck !== 'failed') {
    newStatus = 'verified'
    if (worktree !== 'clean') {
      warnings.push(
        'verified module has uncommitted changes after verify '
        + '(manual_diff; re-verify if changes affect verified scope)',
      )
    }
  } else if (selfCheck === 'passed' && lastSuccessSha !== '' && worktree === 'clean') {
    newStatus = 'done'
  } else if (selfCheck === 'partial') {
    newStatus = 'partial_done'
    if (!pyTruthy(nextTask)) warnings.push('partial without next_task')
  } else if (selfCheck === 'failed') {
    if (lastSuccessSha !== '' && sourceFiles.length > 0) {
      actions = actions.concat(restoreFiles(lastSuccessSha, sourceFiles, repoRoot, submodules, dryRun))
    } else {
      actions = actions.concat(cleanupUnborn(sourceFiles, repoRoot, dryRun))
    }
    actions = actions.concat(archiveResultCheckpoint(moduleId, doDir, dryRun))
    newStatus = 'planned'
  } else if (result === null) {
    if (lastSuccessSha !== '' && worktree === 'clean') {
      newStatus = 'done'
    } else if (lastSuccessSha === '' && (worktree === 'clean' || worktree === 'unknown')) {
      newStatus = declaredStatus === 'planned' ? declaredStatus : 'planned'
    } else {
      newStatus = pyTruthy(declaredStatus) ? declaredStatus : 'planned'
      warnings.push(
        `no result file but worktree=${worktree} (sha=${lastSuccessSha !== '' ? 'set' : 'empty'})`,
      )
    }
  } else if (selfCheck === 'passed' && worktree === 'dirty') {
    newStatus = 'done'
    warnings.push('manual_diff: worktree has uncommitted changes after passed')
  } else {
    newStatus = declaredStatus
  }

  const drift: YamlRecord[] = []
  if (autoHealedReviewFailed) {
    drift.push({
      module_id: moduleId,
      from: 'failed (review_failed sticky)',
      to: newStatus,
      reason: 'auto_cleared stale review_failed flag (index=done + self_check=passed)',
    })
  }
  if (newStatus !== declaredStatus) {
    drift.push({
      module_id: moduleId,
      from: declaredStatus,
      to: newStatus,
      reason: `self_check=${pyStr(selfCheck)}, worktree=${worktree}, `
        + `sha=${lastSuccessSha !== '' ? 'set' : 'empty'}`,
    })
  }

  const state: YamlRecord = {
    status: newStatus,
    last_success_sha: lastSuccessSha,
    last_success_submodule_sha: lastSuccessSubmoduleSha,
    last_success_at: lastSuccessAt,
    last_success_files: lastSuccessFiles,
    evidence: moduleEvidence(planExists, selfCheck, resultPath, checkpoint, checkpointPath, worktree),
    fix_history: field(prev, 'fix_history', []),
    warnings,
    reconcile_actions: actions,
  }
  if (!autoHealedReviewFailed && Object.hasOwn(prev, 'review_failed')) {
    state.review_failed = prev.review_failed
  }
  if (!autoHealedReviewFailed && pyTruthy(prev.review_failed_at)) {
    state.review_failed_at = prev.review_failed_at
  }
  if (!autoHealedReviewFailed && pyTruthy(prev.review_failed_summary)) {
    state.review_failed_summary = prev.review_failed_summary
  }
  if (newStatus === 'verified' && pyTruthy(prev.verified_at)) {
    state.verified_at = prev.verified_at
  }
  return { state, drift }
}

/** Options for {@link reconcilePipelineState}. */
export interface ReconcileOptions {
  /** Repository/workspace root. */
  root: string
  /** INDEX path override; defaults to {@link DEFAULT_INDEX_FILE}. */
  modules?: string
  /** State file override; defaults to the current batch state file. */
  stateFile?: string | null
  /** Compute drift and actions without writing state or executing git. */
  dryRun?: boolean
}

/** Result of one reconcile run. */
export interface ReconcileOutcome {
  /** Summary payload printed by the CLI. */
  summary: YamlRecord
  /** Full state ledger written to disk. */
  state: YamlRecord
  /** Resolved state file path. */
  stateFile: string
}

/**
 * Reconcile all INDEX modules into a pipeline state ledger.
 * @param options - root, index, state path, and dry-run settings.
 * @returns summary payload and full state ledger.
 */
export function reconcilePipelineState(options: ReconcileOptions): ReconcileOutcome {
  const root = resolve(options.root)
  const modulesArg = options.modules ?? DEFAULT_INDEX_FILE
  let indexPath = isAbsolute(modulesArg) ? modulesArg : join(root, modulesArg)
  if (!existsSync(indexPath) && modulesArg === DEFAULT_INDEX_FILE) {
    indexPath = resolveIndexFile(root)
  }
  if (!existsSync(indexPath)) throw new PlanFileNotFoundError(`index file not found: ${indexPath}`)

  const stateArg = pyTruthy(options.stateFile)
    ? pyStr(options.stateFile)
    : resolveStateFileForWrite(root)
  const statePath = isAbsolute(stateArg) ? stateArg : join(root, stateArg)

  const indexData = loadIndex(indexPath)
  const modulesList = Array.isArray(indexData.modules) ? indexData.modules : []
  const specId = field(indexData, 'spec_id', '')

  const prevState = loadState(statePath)
  const prevModules = isRecord(prevState.modules) ? prevState.modules : {}
  const submodules = loadGitmodules(root)

  const newModules: YamlRecord = {}
  const driftAll: YamlRecord[] = []
  for (const moduleMeta of modulesList) {
    if (!isRecord(moduleMeta)) continue
    const moduleId = moduleMeta.module_id
    if (!pyTruthy(moduleId)) continue
    const { state, drift } = reconcileModule(
      moduleMeta, prevModules, root, submodules, Boolean(options.dryRun),
    )
    newModules[pyStr(moduleId)] = state
    driftAll.push(...drift)
  }

  const out: YamlRecord = {
    schema: SCHEMA_VERSION,
    generated_at: nowStr(),
    spec_id: specId,
    modules: newModules,
    drift: driftAll,
  }
  if (!options.dryRun) saveState(statePath, out)

  const summary: YamlRecord = {
    state_file: statePath,
    modules_processed: Object.keys(newModules).length,
    drift_count: driftAll.length,
    drift: driftAll,
    dry_run: Boolean(options.dryRun),
  }
  return { summary, state: out, stateFile: statePath }
}

/* ------------------------------------------------------------------------- */
/* M2: error classification                                                  */
/* ------------------------------------------------------------------------- */

/** Recognized GCC/ld error input shapes. */
const ERROR_FORMS = [
  /^(?<file>.+?):(?<line>\d+):(?<col>\d+):\s*(?:fatal\s+)?error:\s*(?<msg>.*)$/,
  /^(?<file>.+?):(?<line>\d+):\s*(?:fatal\s+)?error:\s*(?<msg>.*)$/,
  /^(?:[^:]+:\s+)?(?<file>[^:\s]+(?:\/[^:\s]+)*\.[ch]\w*)(?::\(.*?\))?:\s*(?<msg>.*)$/,
]

/** Parsed compiler error line. */
export interface ParsedError {
  /** Source file path. */
  file: string
  /** 1-based line number, or 0. */
  line: number
  /** 1-based column number, or 0. */
  col: number
  /** Error message. */
  msg: string
}

/** One message-to-category matching rule. */
interface CategoryRule {
  pattern: RegExp
  category: string
  group: number
}

const CATEGORY_RULES: readonly CategoryRule[] = [
  { pattern: /undefined reference to[\s`']+([^\s`']+)/i, category: 'undefined_reference', group: 1 },
  { pattern: /implicit declaration of function\s+['`]([^'`]+)['`]/, category: 'implicit_declaration', group: 1 },
  { pattern: /['`]([^'`]+)['`]\s*undeclared/i, category: 'undeclared_identifier', group: 1 },
  {
    pattern: /(?:too few arguments|too many arguments|incompatible argument|passing argument).*?(?:to function|of)\s+['`]([^'`]+)['`]/,
    category: 'argument_mismatch',
    group: 1,
  },
  {
    pattern: /(?:incompatible types?|invalid conversion|cannot convert|assignment to .* from incompatible)/i,
    category: 'incompatible_type',
    group: -1,
  },
  { pattern: /(?:redefinition|multiple definition) of\s+['`]([^'`]+)['`]/, category: 'multiple_definition', group: 1 },
  {
    pattern: /['`<]?([^'`>:\s]+\.h)['`>]?:\s*No such file or directory/,
    category: 'header_not_found',
    group: 1,
  },
  { pattern: /No such file or directory/, category: 'header_not_found', group: -1 },
]

/** Fix hints keyed by error category. */
export const FIX_HINT_BY_CATEGORY: Readonly<Record<string, string>> = {
  undefined_reference: '检查 {symbol} 是否实现，或 .c 文件是否加入编译',
  implicit_declaration: '在对应 .h 补函数声明 {symbol}',
  undeclared_identifier: '检查 {symbol} 类型定义或 #include 头文件',
  argument_mismatch: '对齐函数 {symbol} 的调用与签名',
  incompatible_type: '修正类型转换或赋值兼容性',
  multiple_definition: '改重复定义 {symbol} 为声明 / 加 static',
  header_not_found: '修正 #include {symbol} 路径',
  other: '见原始 error 信息',
}

/**
 * Parse a GCC/ld error string into file/line/col/msg.
 * @param errorStr - error text.
 * @returns parsed fields, or null when unrecognized.
 */
export function parseError(errorStr: string): ParsedError | null {
  const text = errorStr.trim()
  for (const pattern of ERROR_FORMS) {
    const match = pattern.exec(text)
    if (match === null) continue
    const groups = match.groups ?? {}
    return {
      file: (groups.file ?? '').trim(),
      line: intOrZero(groups.line),
      col: intOrZero(groups.col),
      msg: (groups.msg ?? '').trim(),
    }
  }
  return null
}

/**
 * Classify an error message into a category and extracted symbol.
 * @param msg - compiler error message.
 * @returns category and symbol (empty when unavailable).
 */
export function classifyMsg(msg: string): [string, string] {
  for (const rule of CATEGORY_RULES) {
    const match = rule.pattern.exec(msg)
    if (match === null) continue
    const symbol = rule.group > 0 ? (match[rule.group] ?? '') : ''
    return [rule.category, symbol]
  }
  return ['other', '']
}

/**
 * Map a compiler error file path to the owning module id.
 * @param filePath - error file path.
 * @param modules - module metadata rows with `source_files`.
 * @returns module id or null.
 */
export function fileToModule(filePath: string, modules: readonly YamlRecord[]): string | null {
  if (!filePath || modules.length === 0) return null
  const norm = filePath.replace(/\\/g, '/')
  const base = norm.split('/').pop() ?? norm
  for (const module of modules) {
    const files = Array.isArray(module.source_files) ? module.source_files : []
    for (const item of files) {
      const fn = pyStr(item).replace(/\\/g, '/')
      if (fn === norm || (fn.endsWith(`/${base}`) && (fn.split('/').pop() ?? '') === base)) {
        return module.module_id === undefined ? null : pyStr(module.module_id)
      }
    }
  }
  const byName: string[] = []
  for (const module of modules) {
    const files = Array.isArray(module.source_files) ? module.source_files : []
    for (const item of files) {
      const fn = pyStr(item).replace(/\\/g, '/').split('/').pop() ?? ''
      if (fn === base) {
        byName.push(module.module_id === undefined ? '' : pyStr(module.module_id))
        break
      }
    }
  }
  if (byName.length === 1) {
    const only = byName[0]
    return only !== undefined && only !== '' ? only : null
  }
  const withSlash = `/${norm}`
  for (const module of modules) {
    const name = pyStr(module.module_name ?? '').trim()
    if (name !== '' && withSlash.includes(`/${name}/`)) {
      return module.module_id === undefined ? null : pyStr(module.module_id)
    }
  }
  return null
}

/**
 * Find modules whose header files mention a symbol as a whole word.
 * @param symbol - symbol name.
 * @param modules - module metadata rows.
 * @param repoRoot - repository root.
 * @returns matching module ids.
 */
export function grepSymbolInModuleHeaders(
  symbol: string,
  modules: readonly YamlRecord[],
  repoRoot: string,
): string[] {
  if (!symbol || modules.length === 0) return []
  const pattern = new RegExp(`\\b${escapeRegExp(symbol)}\\b`)
  const hits: string[] = []
  for (const module of modules) {
    const mid = module.module_id
    if (!pyTruthy(mid)) continue
    const files = Array.isArray(module.source_files) ? module.source_files : []
    for (const item of files) {
      const fn = pyStr(item)
      if (!fn.endsWith('.h')) continue
      const path = isAbsolute(fn) ? fn : join(repoRoot, fn)
      if (!existsSync(path)) continue
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch (_error) {
        continue
      }
      if (pattern.test(text)) {
        const id = pyStr(mid)
        if (!hits.includes(id)) hits.push(id)
        break
      }
    }
  }
  return hits
}

/**
 * Assign a high/medium/low confidence level from a categorized error.
 * @param category - error category.
 * @param candidates - candidate module ids.
 * @param parsed - parsed error location fields.
 * @returns confidence level.
 */
export function deriveConfidence(
  category: string,
  candidates: readonly string[],
  parsed: Pick<ParsedError, 'file' | 'line'>,
): string {
  if (category === 'other') return 'low'
  const hasLoc = pyTruthy(parsed.file) && (parsed.line || 0) > 0
  if (candidates.length === 0) return hasLoc ? 'medium' : 'low'
  if (candidates.length === 1 && hasLoc) return 'high'
  return 'medium'
}

/**
 * Classify one compiler error and select candidate modules.
 * @param root - resolved workspace root.
 * @param indexArg - explicit INDEX path, or empty for dynamic resolution.
 * @param errorInput - compiler error text.
 * @returns classification payload.
 */
export function classifyFix(root: string, indexArg: string, errorInput: string): YamlRecord {
  const parsed = parseError(errorInput)
  if (parsed === null || !pyTruthy(parsed.msg)) {
    const [categoryFb, symbolFb] = classifyMsg(errorInput)
    const hint = FIX_HINT_BY_CATEGORY[categoryFb] ?? FIX_HINT_BY_CATEGORY.other ?? ''
    const out: YamlRecord = {
      category: categoryFb,
      confidence: 'low',
      candidate_modules: [],
      fix_hint: hint.replaceAll('{symbol}', symbolFb || '<symbol>'),
      symbol: symbolFb,
      file: '',
      line: 0,
      col: 0,
      msg: errorInput,
      note: 'unable to parse file:line; confidence downgraded to low',
    }
    if ((categoryFb === 'undefined_reference' || categoryFb === 'implicit_declaration') && symbolFb) {
      const indexFile = resolveIndexFile(root, indexArg)
      if (existsSync(indexFile)) {
        try {
          const data = loadIndex(indexFile)
          const modules = (Array.isArray(data.modules) ? data.modules : []).filter(isRecord)
          const hits = grepSymbolInModuleHeaders(symbolFb, modules, root)
          if (hits.length > 0) out.candidate_modules = hits
        } catch (_error) {
          // Missing/unreadable index leaves no candidates.
          void _error
        }
      }
    }
    return out
  }

  const [category, symbol] = classifyMsg(parsed.msg)
  const indexFile = resolveIndexFile(root, indexArg)
  let modules: YamlRecord[] = []
  if (existsSync(indexFile)) {
    try {
      const data = loadIndex(indexFile)
      modules = (Array.isArray(data.modules) ? data.modules : []).filter(isRecord)
    } catch (_error) {
      modules = []
    }
  }
  const errorModule = modules.length > 0 ? fileToModule(parsed.file, modules) : null
  const candidates: string[] = []
  if ((category === 'undefined_reference' || category === 'implicit_declaration') && symbol) {
    for (const candidate of grepSymbolInModuleHeaders(symbol, modules, root)) {
      if (!candidates.includes(candidate)) candidates.push(candidate)
    }
    if (errorModule !== null && !candidates.includes(errorModule)) candidates.push(errorModule)
  } else if (category === 'undeclared_identifier') {
    if (errorModule !== null) candidates.push(errorModule)
    if (symbol) {
      for (const candidate of grepSymbolInModuleHeaders(symbol, modules, root)) {
        if (!candidates.includes(candidate)) candidates.push(candidate)
      }
    }
  } else if (category === 'header_not_found' && symbol) {
    const base = symbol.split('/').pop() ?? symbol
    for (const module of modules) {
      const files = Array.isArray(module.source_files) ? module.source_files : []
      for (const item of files) {
        const fn = pyStr(item).replace(/\\/g, '/')
        if (fn.endsWith(`/${base}`) || (fn.split('/').pop() ?? '') === base) {
          const mid = module.module_id
          if (pyTruthy(mid) && !candidates.includes(pyStr(mid))) candidates.push(pyStr(mid))
          break
        }
      }
    }
    if (errorModule !== null && !candidates.includes(errorModule)) candidates.push(errorModule)
  } else if (errorModule !== null) {
    candidates.push(errorModule)
  }

  const confidence = deriveConfidence(category, candidates, parsed)
  const hint = FIX_HINT_BY_CATEGORY[category] ?? FIX_HINT_BY_CATEGORY.other ?? ''
  return {
    category,
    confidence,
    candidate_modules: candidates,
    fix_hint: hint.replaceAll('{symbol}', symbol || '<symbol>'),
    symbol,
    file: parsed.file,
    line: parsed.line,
    col: parsed.col,
    msg: parsed.msg,
  }
}

/* ------------------------------------------------------------------------- */
/* State operation outcomes                                                  */
/* ------------------------------------------------------------------------- */

/** Exit code plus JSON payload for one state operation. */
export interface OperationOutcome {
  /** Process-style exit code. */
  exitCode: number
  /** Structured payload printed as JSON. */
  payload: YamlRecord
}

/** Default state record used when a module has no prior entry. */
function defaultModuleRecord(status: string): YamlRecord {
  return {
    status,
    last_success_sha: '',
    last_success_submodule_sha: '',
    last_success_at: '',
    last_success_files: [],
    evidence: {},
    fix_history: [],
    warnings: [],
    reconcile_actions: [],
  }
}

/** Ensure the state's `modules` map is a mutable record. */
function stateModules(state: YamlRecord): YamlRecord {
  if (!isRecord(state.modules)) state.modules = {}
  return state.modules as YamlRecord
}

/**
 * Record a successful commit checkpoint for a module.
 * @param stateFile - state file path.
 * @param module - module id.
 * @param sha - main repository commit sha.
 * @param submoduleSha - submodule commit sha.
 * @param filesText - comma-separated committed files.
 * @returns exit code and summary payload.
 */
export function markSuccessOutcome(
  stateFile: string,
  module: string,
  sha: string,
  submoduleSha = '',
  filesText = '',
): OperationOutcome {
  const statePath = absPath(stateFile)
  const state = loadState(statePath)
  const modules = stateModules(state)
  const files = filesText
    ? filesText.split(',').map(item => item.trim()).filter(item => item.length > 0)
    : []
  const existing = modules[module]
  const rec: YamlRecord = isRecord(existing) && pyTruthy(existing)
    ? existing
    : defaultModuleRecord('done')
  rec.status = 'done'
  rec.last_success_sha = sha
  rec.last_success_submodule_sha = submoduleSha || ''
  rec.last_success_at = nowStr()
  if (files.length > 0) rec.last_success_files = files
  modules[module] = rec
  state.modules = modules
  saveState(statePath, state)
  const payload: YamlRecord = {
    module,
    last_success_sha: sha,
    last_success_submodule_sha: submoduleSha || '',
    last_success_files: rec.last_success_files,
    state_file: statePath,
  }
  return { exitCode: 0, payload }
}

/**
 * Mark a module as failed by the review gate, setting the sticky `review_failed` flag.
 * @param stateFile - state file path.
 * @param module - module id.
 * @param summary - review failure summary.
 * @returns exit code and summary payload.
 */
export function markReviewFailedOutcome(
  stateFile: string,
  module: string,
  summary: string,
): OperationOutcome {
  const statePath = absPath(stateFile)
  const state = loadState(statePath)
  const modules = stateModules(state)
  const existing = modules[module]
  const rec: YamlRecord = isRecord(existing) && pyTruthy(existing)
    ? existing
    : defaultModuleRecord('failed')
  const ts = nowStr()
  rec.review_failed = true
  rec.review_failed_at = ts
  rec.review_failed_summary = summary
  rec.last_success_sha = ''
  rec.last_success_submodule_sha = ''
  rec.last_success_files = []
  rec.status = 'failed'
  modules[module] = rec
  state.modules = modules
  saveState(statePath, state)
  return {
    exitCode: 0,
    payload: {
      module,
      review_failed: true,
      review_failed_at: ts,
      state_file: statePath,
    },
  }
}

/**
 * Clear the sticky review failure fields without changing the module status.
 * @param stateFile - state file path.
 * @param module - module id.
 * @returns exit code and cleared-fields payload.
 */
export function markReviewClearedOutcome(stateFile: string, module: string): OperationOutcome {
  const statePath = absPath(stateFile)
  const state = loadState(statePath)
  const modules = isRecord(state.modules) ? state.modules : {}
  const rec = modules[module]
  if (!pyTruthy(rec) || !isRecord(rec)) {
    return {
      exitCode: 1,
      payload: {
        error: `module ${pyRepr(module)} not found in ${statePath}`,
      },
    }
  }
  const cleared: string[] = []
  if (Object.hasOwn(rec, 'review_failed')) {
    delete rec.review_failed
    cleared.push('review_failed')
  }
  if (Object.hasOwn(rec, 'review_failed_at')) {
    delete rec.review_failed_at
    cleared.push('review_failed_at')
  }
  if (Object.hasOwn(rec, 'review_failed_summary')) {
    delete rec.review_failed_summary
    cleared.push('review_failed_summary')
  }
  modules[module] = rec
  state.modules = modules
  saveState(statePath, state)
  return {
    exitCode: 0,
    payload: {
      module,
      cleared_fields: cleared.sort(),
      state_file: statePath,
    },
  }
}

/**
 * Restore a module's source files to its last successful commit.
 * @param stateFile - state file path.
 * @param root - resolved workspace root.
 * @param module - module id.
 * @param dryRun - compute actions without running git.
 * @returns exit code and action payload.
 */
export function restoreOutcome(
  stateFile: string,
  root: string,
  module: string,
  dryRun: boolean,
): OperationOutcome {
  const statePath = absPath(stateFile)
  const state = loadState(statePath)
  const modules = isRecord(state.modules) ? state.modules : {}
  const rec = modules[module]
  if (!pyTruthy(rec) || !isRecord(rec)) {
    return {
      exitCode: 1,
      payload: { error: `module ${pyRepr(module)} not found in ${statePath}` },
    }
  }
  const sha = pyTruthy(rec.last_success_sha) ? pyStr(rec.last_success_sha) : ''
  const filesRaw = rec.last_success_files
  if (sha === '') {
    return {
      exitCode: 1,
      payload: {
        error: `module ${pyRepr(module)} has no last_success_sha; nothing to restore`,
        hint: 'this module has never been mark-success-ed',
      },
    }
  }
  const files = Array.isArray(filesRaw) ? filesRaw.map(item => pyStr(item)) : []
  if (files.length === 0) {
    return {
      exitCode: 1,
      payload: { error: `module ${pyRepr(module)} has no last_success_files; nothing to restore` },
    }
  }
  const submodules = loadGitmodules(root)
  const actions = restoreFiles(sha, files, root, submodules, dryRun)
  const payload: YamlRecord = {
    module,
    sha,
    files,
    dry_run: dryRun,
    actions,
  }
  const hasError = actions.some(action => Object.hasOwn(action, 'error'))
  return { exitCode: hasError ? 1 : 0, payload }
}

/** Normalize one error record for fix history storage. */
function normalizeErrorForHistory(error: YamlRecord): YamlRecord {
  return {
    file: field(error, 'file', ''),
    line: intOrZero(pyTruthy(error.line) ? error.line : 0),
    symbol: field(error, 'symbol', ''),
    category: field(error, 'category', 'other'),
  }
}

/** Canonical sortable keys for stuck detection. */
function stuckKeys(errors: readonly unknown[]): string[] {
  const keys = new Set<string>()
  for (const item of errors) {
    if (!isRecord(item)) continue
    keys.add(JSON.stringify([
      field(item, 'file', ''),
      field(item, 'symbol', ''),
      field(item, 'category', ''),
    ]))
  }
  return [...keys].sort()
}

/** Compare two sorted key arrays. */
function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * Append a fix-history round and detect repeated identical errors.
 * @param stateFile - state file path.
 * @param module - module id.
 * @param round - fix round number.
 * @param errorsJson - errors JSON path (relative to `rootDir` or absolute).
 * @param resultFile - result markdown path (relative to `rootDir` or absolute).
 * @param rootDir - base directory for relative paths.
 * @returns exit code and summary payload.
 */
export function markFixRoundOutcome(
  stateFile: string,
  module: string,
  round: number,
  errorsJson: string,
  resultFile: string,
  rootDir: string,
): OperationOutcome {
  const statePath = absPath(stateFile)
  const errorsPath = isAbsolute(errorsJson) ? errorsJson : resolve(rootDir, errorsJson)
  if (!existsSync(errorsPath)) {
    throw new PlanFileNotFoundError(`errors-json not found: ${errorsJson}`)
  }
  let errorsData: unknown
  try {
    errorsData = JSON.parse(readFileSync(errorsPath, 'utf8'))
  } catch (error) {
    throw new PlanRuntimeError(`errors-json parse failed: ${errorText(error)}`)
  }
  let errorsRaw: unknown[]
  if (isRecord(errorsData)) {
    if (Object.hasOwn(errorsData, 'errors') && Array.isArray(errorsData.errors)) {
      errorsRaw = errorsData.errors
    } else {
      errorsRaw = [errorsData]
    }
  } else if (Array.isArray(errorsData)) {
    errorsRaw = errorsData
  } else {
    throw new PlanRuntimeError('errors-json must be a JSON object or array')
  }
  const normalized = errorsRaw.filter(isRecord).map(normalizeErrorForHistory)

  const resultPath = isAbsolute(resultFile) ? resultFile : resolve(rootDir, resultFile)
  const result = existsSync(resultPath) ? loadResultYaml(resultPath) : null
  let triggerVp: unknown = ''
  if (result !== null) {
    if (pyTruthy(result.trigger_vp)) triggerVp = result.trigger_vp
    else if (pyTruthy(result.vp_id)) triggerVp = result.vp_id
  }
  const verdict: unknown = result !== null && pyTruthy(result.self_check)
    ? result.self_check
    : 'unknown'

  const state = loadState(statePath)
  const modules = stateModules(state)
  const existing = modules[module]
  if (!pyTruthy(existing) || !isRecord(existing)) {
    return {
      exitCode: 1,
      payload: {
        module,
        error: 'mark-fix-round 拒绝:模块在 state 中不存在,不能凭空创建',
        state_file: statePath,
      },
    }
  }
  const rec = existing
  const fixHistory: unknown[] = Array.isArray(rec.fix_history) && pyTruthy(rec.fix_history)
    ? rec.fix_history
    : []
  const newEntry: YamlRecord = {
    round,
    trigger_vp: triggerVp,
    errors: normalized,
    verdict,
    result_file: resultFile,
  }
  fixHistory.push(newEntry)
  rec.fix_history = fixHistory

  let stuck = false
  if (fixHistory.length >= 2) {
    const prevEntry = fixHistory[fixHistory.length - 2]
    const prevErrors = isRecord(prevEntry) && Array.isArray(prevEntry.errors) ? prevEntry.errors : []
    const prevKeys = stuckKeys(prevErrors)
    const currKeys = stuckKeys(normalized)
    if (prevKeys.length > 0 && sameKeys(prevKeys, currKeys)) {
      stuck = true
      rec.status = 'verify_stuck'
      const warnings: unknown[] = Array.isArray(rec.warnings) && pyTruthy(rec.warnings)
        ? rec.warnings
        : []
      const prevRound = isRecord(prevEntry) ? field(prevEntry, 'round', null) : null
      warnings.push(
        `verify_stuck: round ${pyStr(round)} errors identical to round `
        + `${pyStr(prevRound)} (by file+symbol+category)`,
      )
      rec.warnings = warnings
    }
  }

  modules[module] = rec
  state.modules = modules
  saveState(statePath, state)
  return {
    exitCode: 0,
    payload: {
      module,
      round,
      errors_count: normalized.length,
      verdict,
      trigger_vp: triggerVp,
      fix_history_len: fixHistory.length,
      verify_stuck: stuck,
      state_file: statePath,
    },
  }
}

/**
 * Mark a module verified when its previous status is eligible.
 * @param stateFile - state file path.
 * @param module - module id.
 * @returns exit code and status payload.
 */
export function markVerifiedOutcome(stateFile: string, module: string): OperationOutcome {
  const statePath = absPath(stateFile)
  const state = loadState(statePath)
  const modules = stateModules(state)
  const existing = modules[module]
  const previous = isRecord(existing) && Object.hasOwn(existing, 'status') ? existing.status : null
  if (!pyTruthy(existing) || !isRecord(existing)
    || typeof previous !== 'string' || !VERIFIED_PREV_ALLOWED.has(previous)) {
    return {
      exitCode: 1,
      payload: {
        module,
        error: 'mark-verified 拒绝:模块前置状态需 ∈ '
          + `${pyRepr([...VERIFIED_PREV_ALLOWED].sort())},实际为 ${pyRepr(previous)}`,
        state_file: statePath,
      },
    }
  }
  const rec = existing
  const verifiedAt = nowStr()
  rec.status = 'verified'
  rec.verified_at = verifiedAt
  modules[module] = rec
  state.modules = modules
  saveState(statePath, state)
  return {
    exitCode: 0,
    payload: { module, status: 'verified', verified_at: verifiedAt, state_file: statePath },
  }
}

/* ------------------------------------------------------------------------- */
/* build-s1-errors                                                           */
/* ------------------------------------------------------------------------- */

const ASSERT_SYMBOL_RE = new RegExp(
  '(?<symbol>ASSERT\\((?:[^()]|\\([^()]*\\))*\\)|assert\\s+failed'
  + '|Assert\\s+type:\\s*\\d+|system\\s+(?:reset|power\\s+off)\\s+now'
  + '|try\\s+reset\\s+(?:modem|mpu))',
  'i',
)
const ASSERT_FILE_LINE_RE = /(?<file>[\w./-]+\.(?:c|h|cpp))(?::(?<line>\d+))?/i

/**
 * Extract `(file, symbol, line)` from an assertion log line.
 * @param assertLine - log line text.
 * @param involvedFiles - fallback source files.
 * @returns tuple of file, symbol, and line number.
 */
export function parseAssertEvidence(
  assertLine: string,
  involvedFiles: unknown,
): [string, string, number] {
  const symMatch = ASSERT_SYMBOL_RE.exec(assertLine)
  const fileMatch = ASSERT_FILE_LINE_RE.exec(assertLine)
  const files = Array.isArray(involvedFiles)
    ? involvedFiles.map(item => pyStr(item))
    : []
  if (symMatch !== null || fileMatch !== null) {
    const fileName = fileMatch !== null
      ? (fileMatch.groups?.file ?? '')
      : (files[0] ?? '')
    const symbol = ((symMatch?.groups?.symbol ?? '') || '').trim() || 'assert'
    const lineNo = fileMatch?.groups?.line
      ? Number.parseInt(fileMatch.groups.line, 10)
      : 0
    return [fileName, symbol, lineNo]
  }
  return [files[0] ?? '', 'assert', 0]
}

/**
 * Build an errors-json array from an `s1_stability.json` report.
 * @param s1Json - s1 stability JSON path (relative to `rootDir` or absolute).
 * @param involvedFiles - comma-separated fallback files.
 * @param output - output path (relative to `rootDir` or absolute).
 * @param rootDir - base directory for relative paths.
 * @returns exit code and summary payload.
 */
export function buildS1ErrorsOutcome(
  s1Json: string,
  involvedFiles: string,
  output: string,
  rootDir: string,
): OperationOutcome {
  const s1Path = isAbsolute(s1Json) ? s1Json : resolve(rootDir, s1Json)
  if (!existsSync(s1Path)) throw new PlanFileNotFoundError(`s1_stability.json not found: ${s1Json}`)
  let s1Raw: unknown
  try {
    s1Raw = JSON.parse(readFileSync(s1Path, 'utf8'))
  } catch (error) {
    throw new PlanRuntimeError(`s1_stability.json parse failed: ${errorText(error)}`)
  }
  const s1 = isRecord(s1Raw) ? s1Raw : {}
  const crash = isRecord(s1.crash) ? s1.crash : {}
  const fatal = isRecord(s1.fatal) ? s1.fatal : {}
  const rawAssertHits: unknown = s1.assert_hits
  const assertHits: unknown[] = Array.isArray(rawAssertHits) ? (rawAssertHits as unknown[]) : []
  const sig = pyTruthy(crash.first_signature) ? pyStr(crash.first_signature) : ''
  const fatalLines = Array.isArray(fatal.first_lines) ? fatal.first_lines : []
  const fatalFirst: unknown = fatalLines.length > 0 ? fatalLines[0] : null
  const rawInvolvedFiles: unknown = s1.involved_files
  const involved: unknown[] = involvedFiles
    ? involvedFiles.split(',')
    : (Array.isArray(rawInvolvedFiles) ? (rawInvolvedFiles as unknown[]) : [])
  const firstInvolved = involved[0] ?? ''

  let category = 'stability'
  let lineNo = 0
  let fileName: string
  let symbol: string
  if (sig !== '' && sig.includes('|')) {
    const index = sig.indexOf('|')
    fileName = sig.slice(0, index).trim()
    symbol = sig.slice(index + 1).trim()
  } else if (pyTruthy(fatalFirst)) {
    fileName = pyStr(involved[0] ?? '')
    if (isRecord(fatalFirst)) {
      symbol = Object.hasOwn(fatalFirst, 'keyword') ? pyStr(fatalFirst.keyword) : ''
    } else {
      symbol = pyStr(fatalFirst)
    }
  } else if (assertHits.length > 0) {
    const firstAssert = assertHits[0]
    const assertLine = typeof firstAssert === 'string'
      ? firstAssert
      : (isRecord(firstAssert) ? pyStr(firstAssert.line ?? '') : pyStr(firstAssert))
    const [file, sym, line] = parseAssertEvidence(assertLine, involved)
    fileName = file
    symbol = sym
    lineNo = line
    category = 'assert'
  } else {
    fileName = psString(firstInvolved)
    symbol = 'reset_no_signature'
  }

  const reasons = Array.isArray(s1.reasons) ? s1.reasons : []
  const message = reasons.length > 0
    ? `S1 unstable: ${reasons.map(item => pyStr(item)).join(',')}`
    : 'S1 unstable'
  const errorsJson: YamlRecord[] = [{
    file: fileName,
    line: category === 'assert' ? lineNo : 0,
    symbol,
    category,
    message,
  }]
  const outputPath = isAbsolute(output) ? output : resolve(rootDir, output)
  mkdirSync(dirname(outputPath), { recursive: true })
  atomicWriteText(outputPath, `${JSON.stringify(errorsJson, null, 2)}\n`)

  const summary: YamlRecord = {
    output,
    errors_count: errorsJson.length,
    file: fileName,
    symbol,
    category,
  }
  return { exitCode: 0, payload: summary }
}

/** Convert a possibly-non-string value to text for summary fields. */
function psString(value: unknown): string {
  return typeof value === 'string' ? value : (pyTruthy(value) ? pyStr(value) : '')
}

/* ------------------------------------------------------------------------- */
/* CLI contract                                                              */
/* ------------------------------------------------------------------------- */

const PIPELINE_COMMANDS = [
  'reconcile', 'read', 'mark-success', 'mark-review-failed', 'mark-review-cleared',
  'restore', 'classify-fix', 'mark-fix-round', 'mark-verified', 'build-s1-errors',
] as const

/** Model-facing description of the pipeline-state operation. */
export const description = 'Reconcile the SWE.4 pipeline state ledger from INDEX/plan/result/worktree facts '
  + '(reconcile), read and mark module states (read, mark-success, mark-verified, mark-review-failed, '
  + 'mark-review-cleared), restore files, classify compiler errors, record fix rounds, and build S1 errors.'

/** Operation parameters mirroring `pipeline_state.py` subcommands and flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...PIPELINE_COMMANDS],
    required: true,
    description: 'pipeline_state subcommand to run.',
  },
  root: {
    type: 'string',
    description: 'Project root (default current directory) for reconcile/restore/classify-fix.',
  },
  modules: {
    type: 'string',
    description: 'Coding INDEX file path for reconcile.',
  },
  stateFile: {
    type: 'string',
    description: 'pipeline_state.json path; defaults to the current batch state file.',
  },
  module: {
    type: 'string',
    description: 'Module id (MOD-XXX or COMMON).',
  },
  field: {
    type: 'string',
    description: 'Module field to print for read.',
  },
  sha: {
    type: 'string',
    description: 'Success commit sha for mark-success.',
  },
  submoduleSha: {
    type: 'string',
    description: 'Submodule commit sha for mark-success.',
  },
  files: {
    type: 'string',
    description: 'Comma-separated committed files for mark-success.',
  },
  summary: {
    type: 'string',
    description: 'Review failure summary for mark-review-failed.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Compute actions without writing files or running git.',
  },
  error: {
    type: 'string',
    description: 'Compiler error line for classify-fix.',
  },
  index: {
    type: 'string',
    description: 'Coding INDEX path for classify-fix.',
  },
  round: {
    type: 'number',
    description: 'Fix round number for mark-fix-round.',
  },
  errorsJson: {
    type: 'string',
    description: 'Errors JSON file for mark-fix-round.',
  },
  resultFile: {
    type: 'string',
    description: 'Worker result file for mark-fix-round.',
  },
  s1Json: {
    type: 'string',
    description: 's1_stability.json path for build-s1-errors.',
  },
  involvedFiles: {
    type: 'string',
    description: 'Comma-separated fallback files for build-s1-errors.',
  },
  output: {
    type: 'string',
    description: 'Output errors-json path for build-s1-errors.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Format a payload as pretty JSON (all pipeline commands use indent=2). */
function jsonOutput(payload: unknown, exitCode = 0): ScriptResult {
  const output = JSON.stringify(payload, null, 2)
  return { exitCode, output, data: payload }
}

/** Resolve the state file for non-root subcommands. */
function resolveCommandStateFile(
  stateFile: string | undefined,
  cwd: string,
  forWrite: boolean,
): string {
  if (stateFile !== undefined && stateFile !== '') {
    return isAbsolute(stateFile) ? stateFile : resolve(cwd, stateFile)
  }
  const root = resolve(cwd)
  return forWrite ? resolveStateFileForWrite(root) : resolveStateFile(root)
}

/** Execute one pipeline-state subcommand. */
function execute(args: Args, ctx: ScriptContext): ScriptResult {
  const command = args.command
  switch (command) {
    case 'reconcile': {
      const root = resolve(ctx.cwd, args.root ?? '.')
      const options: ReconcileOptions = {
        root,
        dryRun: Boolean(args.dryRun),
      }
      if (args.modules !== undefined) options.modules = args.modules
      if (args.stateFile !== undefined && args.stateFile !== '') options.stateFile = args.stateFile
      const outcome = reconcilePipelineState(options)
      return jsonOutput(outcome.summary)
    }
    case 'read': {
      const moduleId = args.module ?? ''
      if (!pyTruthy(moduleId)) {
        return jsonOutput({ error: 'missing required argument: module' }, 2)
      }
      const statePath = resolveCommandStateFile(args.stateFile, ctx.cwd, false)
      const state = loadState(statePath)
      const modules = isRecord(state.modules) ? state.modules : {}
      if (!Object.hasOwn(modules, moduleId)) {
        return jsonOutput({
          error: `module ${pyRepr(moduleId)} not found in ${statePath}`,
        }, 1)
      }
      const rec = modules[moduleId]
      const fieldName = args.field ?? ''
      if (pyTruthy(fieldName) && isRecord(rec)) {
        if (!Object.hasOwn(rec, fieldName)) {
          return jsonOutput({
            error: `field ${pyRepr(fieldName)} not present`,
            available: Object.keys(rec).sort(),
          }, 1)
        }
        return jsonOutput({ [fieldName]: rec[fieldName] })
      }
      return jsonOutput(rec ?? {})
    }
    case 'mark-success': {
      const moduleId = args.module ?? ''
      const sha = args.sha
      if (!pyTruthy(moduleId) || sha === undefined) {
        return jsonOutput({ error: 'missing required argument: module/sha' }, 2)
      }
      const statePath = resolveCommandStateFile(args.stateFile, ctx.cwd, true)
      const outcome = markSuccessOutcome(
        statePath, moduleId, sha, args.submoduleSha ?? '', args.files ?? '',
      )
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    case 'mark-review-failed': {
      const moduleId = args.module ?? ''
      const summary = args.summary
      if (!pyTruthy(moduleId) || summary === undefined) {
        return jsonOutput({ error: 'missing required argument: module/summary' }, 2)
      }
      const statePath = resolveCommandStateFile(args.stateFile, ctx.cwd, true)
      const outcome = markReviewFailedOutcome(statePath, moduleId, summary)
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    case 'mark-review-cleared': {
      const moduleId = args.module ?? ''
      if (!pyTruthy(moduleId)) {
        return jsonOutput({ error: 'missing required argument: module' }, 2)
      }
      const statePath = resolveCommandStateFile(args.stateFile, ctx.cwd, true)
      const outcome = markReviewClearedOutcome(statePath, moduleId)
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    case 'restore': {
      const moduleId = args.module ?? ''
      if (!pyTruthy(moduleId)) {
        return jsonOutput({ error: 'missing required argument: module' }, 2)
      }
      const root = resolve(ctx.cwd, args.root ?? '.')
      const statePath = args.stateFile !== undefined && args.stateFile !== ''
        ? (isAbsolute(args.stateFile) ? args.stateFile : join(root, args.stateFile))
        : resolveStateFileForWrite(root)
      const outcome = restoreOutcome(statePath, root, moduleId, Boolean(args.dryRun))
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    case 'classify-fix': {
      if (args.error === undefined) {
        return jsonOutput({ error: 'missing required argument: error' }, 2)
      }
      const root = resolve(ctx.cwd, args.root ?? '.')
      const indexArg = args.index !== undefined && args.index !== ''
        ? resolve(ctx.cwd, args.index)
        : ''
      const payload = classifyFix(root, indexArg, args.error)
      return jsonOutput(payload)
    }
    case 'mark-fix-round': {
      const moduleId = args.module ?? ''
      const errorsJson = args.errorsJson ?? ''
      const resultFile = args.resultFile ?? ''
      const round = args.round
      if (!pyTruthy(moduleId) || round === undefined
        || !pyTruthy(errorsJson) || !pyTruthy(resultFile)) {
        return jsonOutput({ error: 'missing required argument: module/round/errors-json/result-file' }, 2)
      }
      const statePath = resolveCommandStateFile(args.stateFile, ctx.cwd, true)
      const outcome = markFixRoundOutcome(
        statePath,
        moduleId,
        Math.trunc(round),
        errorsJson,
        resultFile,
        ctx.cwd,
      )
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    case 'mark-verified': {
      const moduleId = args.module ?? ''
      if (!pyTruthy(moduleId)) {
        return jsonOutput({ error: 'missing required argument: module' }, 2)
      }
      const statePath = resolveCommandStateFile(args.stateFile, ctx.cwd, true)
      const outcome = markVerifiedOutcome(statePath, moduleId)
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    case 'build-s1-errors': {
      const s1Json = args.s1Json ?? ''
      const output = args.output ?? ''
      if (!pyTruthy(s1Json) || !pyTruthy(output)) {
        return jsonOutput({ error: 'missing required argument: s1-json/output' }, 2)
      }
      const outcome = buildS1ErrorsOutcome(
        s1Json,
        args.involvedFiles ?? '',
        output,
        ctx.cwd,
      )
      return jsonOutput(outcome.payload, outcome.exitCode)
    }
    default:
      return jsonOutput({ error: `unknown command: ${String(command)}` }, 2)
  }
}

/**
 * Run one pipeline-state operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    return execute(args, ctx)
  } catch (error) {
    const exitCode = error instanceof PlanFileNotFoundError ? 2 : 1
    const message = errorText(error)
    const output = JSON.stringify({ error: message }, null, 2)
    return { exitCode, output, data: { error: message } }
  }
}
