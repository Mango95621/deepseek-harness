/**
 * Scripted-runner scaffolding for the `src/host/core.ts` coverage specs.
 *
 * The host endpoints spawn git through one injected `GitRunner`, so a suite can
 * answer every command from a table instead of building real repositories: the
 * runner resolves the shape production resolves and rejects only a spawn-level
 * failure, which is exactly the contract `runCommand` distinguishes. Real
 * directories are still used wherever `core.ts` reads the filesystem, because
 * the production face (`createFsDeps`) is the thing under test there.
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { GitRunResult, GitRunner } from '../src/host/git.ts'
import type { SnapshotDeps } from '../src/host/core.ts'

/** The options object `GitRunner.run` receives, spelled out for assertions. */
export interface RunOptions {
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly stdinData?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly collectMaxBytes?: number
  readonly spill?: false
}

/** One recorded `run` call, so a case can assert the command, cwd and options. */
export interface RecordedRun {
  readonly argv: readonly string[]
  readonly options: RunOptions
}

/** A runner that records its calls; used to assert what the host asked for. */
export interface RecordingRunner extends GitRunner {
  readonly calls: RecordedRun[]
}

/** A command result git produced. */
export function result (exitCode: number, stdout = '', stderr = ''): GitRunResult {
  return { exitCode, stdout, stderr, timedOut: false, cancelled: false, stdoutLossy: false }
}

/** A result with one field flipped, for the cancelled / timed-out / lossy arms. */
export function withField (base: GitRunResult, field: Partial<GitRunResult>): GitRunResult {
  return { ...base, ...field }
}

/** The result a cancelled run reports: no exit code and `cancelled: true`. */
export function cancelledResult (): GitRunResult {
  return { exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true, stdoutLossy: false }
}

/** The result a timed-out run reports: no exit code and `timedOut: true`. */
export function timedOutResult (): GitRunResult {
  return { exitCode: null, stdout: '', stderr: '', timedOut: true, cancelled: false, stdoutLossy: false }
}

/** What a handler returns; `'reject'` models a spawn-level failure. */
export type RunAnswer = GitRunResult | 'reject'

/** Answers one command; the `argv` is the full command line the host built. */
export type RunHandler = (argv: readonly string[], options: RunOptions) => RunAnswer | Promise<RunAnswer>

/**
 * Build a `GitRunner` from a handler.
 * @param handler - answers each command; `'reject'` rejects the returned promise.
 * @returns the runner plus the calls it recorded, in order.
 */
export function stubRunner (handler: RunHandler): RecordingRunner {
  const calls: RecordedRun[] = []
  return {
    calls,
    async run (argv, opts) {
      calls.push({ argv, options: opts })
      const answer = await handler(argv, opts)
      if (answer === 'reject') throw new Error(`spawn failed: ${argv[1] ?? argv[0] ?? 'git'}`)
      return answer
    },
  }
}

/** A runner that answers every command with one fixed result. */
export function constantRunner (answer: RunAnswer): RecordingRunner {
  return stubRunner(() => answer)
}

/** The deps a case hands the host: the fields it swaps are writable. */
export type TestDeps = { -readonly [K in keyof SnapshotDeps]: SnapshotDeps[K] }

/** Dependencies for one case: the runner, a cwd lookup and the real fs face. */
export interface DepsOptions {
  readonly cwd?: string
  readonly liveCwd?: (sessionId: string) => string | undefined
  readonly persistedMeta?: (sessionId: string) => Promise<{ cwd?: string } | undefined>
  readonly fs?: SnapshotDeps['fs']
}

/**
 * Build `SnapshotDeps` from a runner plus the session lookups a case needs.
 * @param run - the git runner the host will call.
 * @param options - the cwd and any session lookup overrides.
 * @returns writable deps with the production filesystem face.
 */
export function depsFor (run: GitRunner, options: DepsOptions = {}): TestDeps {
  const cwd = options.cwd
  return {
    run,
    fs: options.fs ?? createFsDeps(),
    sessions: {
      liveCwd: options.liveCwd ?? (() => cwd),
      persistedMeta: options.persistedMeta ?? (async () => undefined),
    },
  }
}

/** The `argv[1]` of a recorded command (the git subcommand). */
export function subcommand (call: RecordedRun): string | undefined {
  return call.argv[1]
}

/** Whether `argv` contains a flag. */
export function hasFlag (call: RecordedRun, flag: string): boolean {
  return call.argv.includes(flag)
}

/** A runner answering by `cwd` and the command line after the program name. */
export function tableRunner (
  table: Record<string, Record<string, RunAnswer>>,
  fallback: RunHandler = () => result(0),
): RecordingRunner {
  return stubRunner((argv, options) => {
    const command = argv.slice(1).join(' ')
    return table[options.cwd]?.[command] ?? fallback(argv, options)
  })
}

/**
 * Create `dir` as a primary work tree: a `.git` *directory* holding `HEAD`, so
 * the identity check resolves it to the common dir the host derives.
 * @param dir - the checkout directory to create.
 * @returns the realpath of the created directory.
 */
export function makePrimaryCheckout (dir: string): string {
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  return realpathSync.native(dir)
}

/**
 * Create `dir` as a linked worktree of the repository whose common git dir is
 * `commonDir`: a `.git` file naming `<commonDir>/worktrees/<id>`, which itself
 * holds the `HEAD` and `commondir` records git needs to resolve a work tree.
 * @param dir - the checkout directory to create.
 * @param commonDir - the repository's common git dir.
 * @param id - the worktree record id (`git worktree add` uses the directory name).
 * @returns the realpath of the created directory.
 */
export function makeLinkedCheckout (dir: string, commonDir: string, id: string): string {
  const gitdir = join(commonDir, 'worktrees', id)
  mkdirSync(gitdir, { recursive: true })
  writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/linked\n')
  writeFileSync(join(gitdir, 'commondir'), '../..\n')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.git'), `gitdir: ${gitdir}\n`)
  return realpathSync.native(dir)
}

/** Write a `.code-workspace` file into `dir` holding `folders`. */
export function writeWorkspaceFile (
  dir: string,
  name: string,
  folders: ReadonlyArray<{ readonly path: string; readonly name?: string }>,
): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, JSON.stringify({ folders }))
  return realpathSync.native(dir)
}
