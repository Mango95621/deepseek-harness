/**
 * Group a file list by `.gitmodules` submodule paths and commit each group
 * inside its own repository, leaving submodule pointers to the release flow.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/submodule-commit
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** One emitted commit group. */
interface CommitGroup {
  target: string
  files: string[]
  sha: string | null
  skipped_reason?: string
  commit_message?: string
}

/** One blocker recorded in the summary. */
interface Blocker {
  type: string
  path?: string
  target?: string
}

/** Summary printed by the commit operation. */
interface CommitSummary {
  status: string
  main_sha: string | null
  submodule_shas: Record<string, string | null>
  files_committed: number
  groups: CommitGroup[]
  blockers: Blocker[]
}

/* jscpd:ignore-start -- Python-compatible diagnostics and timing helpers. */

/** Read the message text of a thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Render a value like Python `repr` for blocker diagnostics. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = ''
    for (const character of value) {
      const code = character.codePointAt(0) ?? 0
      if (character === '\\') out += '\\\\'
      else if (character === quote) out += `\\${quote}`
      else if (character === '\n') out += '\\n'
      else if (character === '\r') out += '\\r'
      else if (character === '\t') out += '\\t'
      else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
      else out += character
    }
    return `${quote}${out}${quote}`
  }
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return ''
}

/** Sleep synchronously for a number of milliseconds. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/* jscpd:ignore-end */

/** Model-facing description of the submodule-aware commit operation. */
export const description = 'Group files by .gitmodules submodule paths and commit each group inside '
  + 'its own repository; the main repository commit contains only its own files and never updates '
  + 'submodule pointers.'

/** Operation parameters mirroring the original `submodule_commit.py` CLI flags. */
export const parameters = {
  files: {
    type: 'string',
    required: true,
    description: 'Comma-separated file paths relative to the repository root.',
  },
  prefix: {
    type: 'string',
    required: true,
    enum: ['Added', 'Fixed', 'Doc', 'Remove', 'Revert'],
    description: 'Commit message prefix.',
  },
  messageBody: {
    type: 'string',
    required: true,
    description: 'Commit message subject body.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Print the plan without executing git.',
  },
  json: {
    type: 'boolean',
    description: 'Print the summary as JSON instead of human-readable lines.',
  },
  repoRoot: {
    type: 'string',
    description: 'Main repository root (default current directory).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One executed git command result. */
interface GitRunResult {
  rc: number
  stdout: string
  stderr: string
}

/** Whether a directory has a `.git` entry (file or directory). */
function isGitRepo(path: string): boolean {
  return existsSync(join(path, '.git'))
}

/** Run one git command with a 30-second timeout. */
function runGit(cmd: readonly string[], cwd: string): GitRunResult {
  const [executable, ...args] = cmd
  const result = spawnSync(executable ?? '', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  return {
    rc: result.status ?? -1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  }
}

/** Whether the repository index already has staged changes. */
function hasStagedChanges(cwd: string): boolean {
  return runGit(['git', 'diff', '--cached', '--quiet'], cwd).rc === 1
}

/** Stage files in one repository, reporting failures on the error line channel. */
function gitAdd(
  files: readonly string[],
  cwd: string,
  dryRun: boolean,
  errLines: string[],
): boolean {
  if (files.length === 0) return true
  if (dryRun) return true
  const result = runGit(['git', 'add', '--', ...files], cwd)
  if (result.rc !== 0) {
    errLines.push(`[submodule_commit] git add 失败 cwd=${cwd}: ${result.stderr}`)
    return false
  }
  return true
}

/** Commit staged changes and return the short HEAD sha and success flag. */
function gitCommit(
  message: string,
  cwd: string,
  dryRun: boolean,
  errLines: string[],
): [string | null, boolean] {
  if (dryRun) return ['dryrun', true]
  const result = runGit(['git', 'commit', '-m', message], cwd)
  if (result.rc !== 0) {
    errLines.push(`[submodule_commit] git commit 失败 cwd=${cwd}: ${result.stderr}`)
    return [null, false]
  }
  const head = runGit(['git', 'rev-parse', 'HEAD'], cwd)
  if (head.rc !== 0) return [null, false]
  return [head.stdout.trim().slice(0, 10), true]
}

/** Find the `git-ai bg run` process id when `pgrep` is available. */
function findGitaiPid(): number | null {
  const result = spawnSync('pgrep', ['-f', 'git-ai bg run'], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  })
  if (result.error !== undefined || result.status !== 0) return null
  const first = result.stdout.trim().split(/\r?\n/).find(line => line.length > 0)
  if (first === undefined) return null
  const value = first.trim()
  return /^\d+$/.test(value) ? Number.parseInt(value, 10) : null
}

/** Send SIGSTOP or SIGCONT to a background process, ignoring platform failures. */
function signalGitai(pid: number | null, signal: NodeJS.Signals): void {
  if (pid === null || process.platform === 'win32') return
  try {
    process.kill(pid, signal)
  } catch (_error) {
    // The process may have exited or the signal may be unsupported; mirror the Python no-op.
  }
}

/** Wait for `.git/index.lock` to disappear without force-removing it. */
function waitIndexLock(repoRoot: string, timeoutSeconds = 5): boolean {
  const lock = join(repoRoot, '.git', 'index.lock')
  const deadline = Date.now() + timeoutSeconds * 1000
  while (Date.now() < deadline) {
    if (!existsSync(lock)) return true
    sleepSync(200)
  }
  return !existsSync(lock)
}

/** Parse `.gitmodules` paths, longest first so nested submodules win. */
function parseGitmodules(repoRoot: string): string[] {
  const gitmodules = join(repoRoot, '.gitmodules')
  if (!existsSync(gitmodules)) return []
  const text = readFileSync(gitmodules, 'utf8')
  const paths: string[] = []
  for (const match of text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
    paths.push((match[1] ?? '').trim())
  }
  paths.sort((left, right) => right.length - left.length)
  return paths
}

/** Whether a resolved path lies inside a resolved repository root. */
function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false
  return !isAbsolute(rel)
}

/** Group files into the main repository and each matching submodule. */
function groupFiles(
  files: readonly string[],
  submodulePaths: readonly string[],
  repoRoot: string,
): { groups: Map<string, string[]>; missing: string[] } {
  const groups = new Map<string, string[]>([['main', []]])
  const missing: string[] = []
  const repoRootResolved = resolve(repoRoot)

  for (const rawFile of files) {
    let file = rawFile.trim()
    if (file.length === 0) continue
    if (isAbsolute(file)) {
      const resolved = resolve(file)
      if (!isInsideRoot(repoRootResolved, resolved)) {
        missing.push(file)
        continue
      }
      const rel = relative(repoRootResolved, resolved)
      file = rel === '' ? '.' : rel
    }
    const posixFile = file.replaceAll('\\', '/')
    if (!existsSync(resolve(repoRootResolved, posixFile))) {
      missing.push(posixFile)
      continue
    }
    let matched: string | null = null
    for (const submodulePath of submodulePaths) {
      const normalized = submodulePath.replace(/\/+$/, '')
      if (posixFile === normalized || posixFile.startsWith(`${normalized}/`)) {
        matched = normalized
        break
      }
    }
    if (matched !== null) {
      const bucket = groups.get(matched) ?? []
      bucket.push(posixFile)
      groups.set(matched, bucket)
    } else {
      groups.get('main')?.push(posixFile)
    }
  }
  return { groups, missing }
}

/** Build the human-readable summary lines. */
function humanSummary(summary: CommitSummary): string[] {
  const lines: string[] = [
    `status: ${summary.status}`,
    `main_sha: ${summary.main_sha ?? '-'}`,
    `files_committed: ${summary.files_committed}`,
  ]
  if (Object.keys(summary.submodule_shas).length > 0) {
    lines.push('submodule_shas:')
    for (const [path, sha] of Object.entries(summary.submodule_shas)) {
      lines.push(`  - ${path}: ${sha ?? '-'}`)
    }
  }
  if (summary.groups.length > 0) {
    lines.push('groups:')
    for (const group of summary.groups) {
      const tag = group.skipped_reason ?? group.sha ?? '-'
      lines.push(`  - ${group.target}: ${tag} (${group.files.length} files)`)
    }
  }
  if (summary.blockers.length > 0) {
    lines.push('blockers:')
    for (const blocker of summary.blockers) lines.push(`  - ${pyRepr(blocker)}`)
  }
  return lines
}

/** Emit the summary in JSON or human mode, keeping error diagnostics in the output. */
function emitResult(
  summary: CommitSummary,
  jsonMode: boolean,
  errLines: readonly string[],
  exitCode: number,
): ScriptResult {
  const body = jsonMode ? JSON.stringify(summary, null, 2) : humanSummary(summary).join('\n')
  const output = errLines.length > 0 ? `${errLines.join('\n')}\n${body}` : body
  return { exitCode, output, data: summary }
}

/**
 * Commit files grouped by `.gitmodules` submodule paths.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, summary output, and structured summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const repoRoot = resolve(ctx.cwd, args.repoRoot ?? '.')
  const dryRun = args.dryRun === true
  const jsonMode = args.json === true
  const summary: CommitSummary = {
    status: 'ok',
    main_sha: null,
    submodule_shas: {},
    files_committed: 0,
    groups: [],
    blockers: [],
  }

  if (!isGitRepo(repoRoot)) {
    summary.status = 'failed'
    summary.blockers.push({ type: 'not_a_git_repo', path: repoRoot })
    return emitResult(summary, jsonMode, [], 2)
  }

  const files = args.files.split(',').map(item => item.trim()).filter(item => item.length > 0)
  if (files.length === 0) {
    summary.status = 'failed'
    summary.blockers.push({ type: 'empty_files_arg' })
    return emitResult(summary, jsonMode, [], 2)
  }

  const submodulePaths = parseGitmodules(repoRoot)
  const { groups, missing } = groupFiles(files, submodulePaths, repoRoot)
  for (const path of missing) summary.blockers.push({ type: 'file_not_found', path })
  const commitMessage = `${args.prefix}: ${args.messageBody}`
  const errLines: string[] = []
  const gitaiPid = dryRun ? null : findGitaiPid()
  signalGitai(gitaiPid, 'SIGSTOP')

  try {
    if (!dryRun && !waitIndexLock(repoRoot)) {
      summary.blockers.push({
        type: 'index_lock_timeout',
        path: join(repoRoot, '.git', 'index.lock'),
      })
      summary.status = 'blocked'
      return emitResult(summary, jsonMode, errLines, 0)
    }

    let anyGroupCommitted = false

    for (const subPath of [...groups.keys()].filter(key => key !== 'main').sort()) {
      const subFiles = groups.get(subPath) ?? []
      if (subFiles.length === 0) continue
      const subAbs = join(repoRoot, subPath)
      if (!isGitRepo(subAbs)) {
        summary.blockers.push({ type: 'submodule_not_initialized', path: subPath })
        summary.groups.push({
          target: `submodule:${subPath}`,
          files: subFiles,
          sha: null,
          skipped_reason: 'submodule_not_initialized',
        })
        continue
      }
      const subRel = subFiles.map((file) => {
        const rel = posix.relative(subPath, file)
        return (rel === '' ? '.' : rel).replaceAll('\\', '/')
      })
      if (!gitAdd(subRel, subAbs, dryRun, errLines)) {
        summary.blockers.push({ type: 'git_add_failed', target: `submodule:${subPath}` })
        continue
      }
      if (!dryRun && !hasStagedChanges(subAbs)) {
        summary.groups.push({
          target: `submodule:${subPath}`,
          files: subFiles,
          sha: null,
          skipped_reason: 'nothing_to_commit',
        })
        continue
      }
      const [sha, ok] = gitCommit(commitMessage, subAbs, dryRun, errLines)
      if (!ok) {
        summary.blockers.push({ type: 'git_commit_failed', target: `submodule:${subPath}` })
        continue
      }
      summary.submodule_shas[subPath] = sha
      summary.groups.push({
        target: `submodule:${subPath}`,
        files: subFiles,
        sha,
        commit_message: commitMessage,
      })
      summary.files_committed += subFiles.length
      anyGroupCommitted = true
    }

    const mainFiles = groups.get('main') ?? []
    if (mainFiles.length > 0) {
      if (!gitAdd(mainFiles, repoRoot, dryRun, errLines)) {
        summary.blockers.push({ type: 'git_add_failed', target: 'main' })
      } else if (!dryRun && !hasStagedChanges(repoRoot)) {
        summary.groups.push({
          target: 'main',
          files: mainFiles,
          sha: null,
          skipped_reason: 'nothing_to_commit',
        })
      } else {
        const [sha, ok] = gitCommit(commitMessage, repoRoot, dryRun, errLines)
        if (!ok) {
          summary.blockers.push({ type: 'git_commit_failed', target: 'main' })
        } else {
          summary.main_sha = sha
          summary.groups.push({
            target: 'main',
            files: mainFiles,
            sha,
            commit_message: commitMessage,
          })
          summary.files_committed += mainFiles.length
          anyGroupCommitted = true
        }
      }
    }

    const hasBlockers = summary.blockers.length > 0
    if (!anyGroupCommitted && !summary.main_sha) {
      summary.status = summary.blockers.length > 0 ? 'failed' : 'nothing_to_commit'
    } else if (hasBlockers) {
      summary.status = 'partial'
    } else {
      summary.status = 'ok'
    }

    let exitCode = 2
    if (summary.status === 'ok') exitCode = 0
    else if (summary.status === 'partial' || summary.status === 'nothing_to_commit') exitCode = 1
    return emitResult(summary, jsonMode, errLines, exitCode)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error), data: summary }
  } finally {
    signalGitai(gitaiPid, 'SIGCONT')
  }
}
