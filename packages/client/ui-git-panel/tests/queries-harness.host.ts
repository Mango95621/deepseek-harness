/**
 * Scaffolding shared by the read-only query endpoint suites (`src/host/queries.ts`).
 *
 * `runQuery` reaches git through the same `SnapshotDeps` face production wires,
 * so each case here answers git by argv and reads the filesystem through the
 * production `createFsDeps` face over real temp directories. Scripting git — as
 * opposed to spawning it — is what makes the cancelled, timed-out, lossy, and
 * spawn-failure arms reachable per endpoint; the real-`git` suites hold the
 * end-to-end behavior of the same endpoints.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect } from 'vitest'

import { DEFAULT_CONFIG, runQuery } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { GitPanelConfig, SnapshotDeps } from '../src/host/core.ts'
import type { GitRunResult, GitRunner } from '../src/host/git.ts'
import type { GitQuery, GitQueryRequest, GitQueryResponse, GitQueryResult } from '../src/types.ts'

/** The session every case in these suites queries as. */
export const SID = 'queries-session'

export type RunOpts = Parameters<GitRunner['run']>[1]

/** A scripted answer for one command: a result, or a callback that may throw. */
export type Reaction = GitRunResult | ((argv: readonly string[], opts: RunOpts) => GitRunResult | Promise<GitRunResult>)

/** Whether one argv names one git command (and, optionally, given tokens). */
export type Matcher = (argv: readonly string[]) => boolean

/** A run that exited 0 with `stdout`. */
export function okResult (stdout: string, over: Partial<GitRunResult> = {}): GitRunResult {
  return { exitCode: 0, stdout, stderr: '', timedOut: false, cancelled: false, stdoutLossy: false, ...over }
}

/** A run that exited non-zero with `stderr`. */
export function errorResult (stderr = '', exitCode = 1, over: Partial<GitRunResult> = {}): GitRunResult {
  return { exitCode, stdout: '', stderr, timedOut: false, cancelled: false, stdoutLossy: false, ...over }
}

/** A run the caller's own signal aborted. */
export function cancelledResult (): GitRunResult {
  return { exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true, stdoutLossy: false }
}

/** A run that hit the runner's per-command timeout. */
export function timedOutResult (): GitRunResult {
  return { exitCode: null, stdout: '', stderr: '', timedOut: true, cancelled: false, stdoutLossy: false }
}

/** A read that dropped the head of the stream at the collect ceiling. */
export function lossyResult (stdout: string): GitRunResult {
  return okResult(stdout, { stdoutLossy: true })
}

/**
 * A matcher for `git <subcommand>` plus the given argv tokens.
 * @param subcommand - the git subcommand, matched anywhere in argv (`-c` may precede it).
 * @param tokens - argv tokens the command must also carry, to separate commands that share a subcommand.
 * @returns whether an argv names that command.
 */
export function invoked (subcommand: string, ...tokens: string[]): Matcher {
  return argv => argv[0] === 'git' && argv.includes(subcommand) && tokens.every(token => argv.includes(token))
}

/**
 * One scripted git runner. Rules are consulted in registration order; a command
 * no rule answers while a `top` is set still resolves the work tree, and any
 * other unrouted command both throws (the spawn-failure arm) and is remembered
 * so a case can prove it scripted everything the endpoint asked for.
 */
export class Script {
  private readonly rules: { readonly match: Matcher; readonly react: Reaction }[] = []
  /** Every argv this runner was asked for, in order. */
  readonly calls: string[][] = []
  /** Every argv no rule answered, in order. */
  readonly missed: string[] = []

  constructor (
    /** The work-tree top `rev-parse --show-toplevel` answers with; null = no default. */
    private readonly top: string | null,
    private readonly fsFace: SnapshotDeps['fs'] = createFsDeps(),
  ) {}

  /** Answer every argv matching `match` with `react`. */
  when (match: Matcher, react: Reaction): this {
    this.rules.push({ match, react })
    return this
  }

  /** Answer the work-tree probe with git's "not a repository" refusal. */
  noRepo (): this {
    return this.when(
      invoked('rev-parse', '--show-toplevel'),
      errorResult('fatal: not a git repository (or any of the parent directories): .git\n', 128),
    )
  }

  /** A runner whose every command fails at the spawn level (git not installed). */
  spawnFailure (): this {
    return this.when(() => true, () => { throw new Error('spawn git ENOENT') })
  }

  /** The host capabilities one case queries through. */
  deps (over: Partial<SnapshotDeps> = {}): SnapshotDeps {
    const run: GitRunner = {
      run: async (argv, opts) => {
        this.calls.push([...argv])
        for (const rule of this.rules) {
          if (rule.match(argv)) {
            return typeof rule.react === 'function' ? await rule.react(argv, opts) : rule.react
          }
        }
        if (this.top !== null && argv.includes('--show-toplevel')) return okResult(`${this.top}\n`)
        this.missed.push(argv.join(' '))
        throw new Error(`no scripted answer for: ${argv.join(' ')}`)
      },
    }
    return {
      run,
      fs: this.fsFace,
      sessions: { liveCwd: () => this.top ?? '', persistedMeta: async () => undefined },
      ...over,
    }
  }
}

/** The members of `SnapshotDeps['fs']`, with selected members replaced. */
export function fsWith (over: Partial<SnapshotDeps['fs']>): SnapshotDeps['fs'] {
  return { ...createFsDeps(), ...over }
}

/** The panel config, with selected fields replaced. */
export function configWith (over: Partial<GitPanelConfig> = {}): GitPanelConfig {
  return { ...DEFAULT_CONFIG, ...over }
}

const tempDirs: string[] = []

/** A fresh temp directory (realpath'd, so path comparisons in the host hold). */
export function tempDir (prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

/** Remove every temp directory a suite created. */
export function cleanTempDirs (): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** Write one file below a temp directory, creating its parents. */
export function writeFileIn (dir: string, path: string, content: string | Buffer): string {
  const file = join(dir, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

/** Create one directory below a temp directory, creating its parents. */
export function mkdirIn (dir: string, path: string): string {
  const target = join(dir, path)
  mkdirSync(target, { recursive: true })
  return target
}

/** A query answer whose success payload is narrowed to the kind it asked for. */
export type Answer<K extends GitQueryResult['kind']> =
  | { readonly ok: true; readonly value: Extract<GitQueryResult, { kind: K }> }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message?: string } }

/**
 * Run one query through the production entry point.
 * @param script - the scripted host capabilities.
 * @param query - the query to run; its `kind` selects the payload.
 * @param config - the panel config the query reads.
 * @param request - request fields besides `query` (`repo`).
 * @returns the host answer, narrowed by the query's kind.
 * @throws when git was asked something the case did not script.
 */
export async function ask<K extends GitQuery['kind']> (
  script: Script,
  query: GitQuery & { readonly kind: K },
  config: GitPanelConfig = DEFAULT_CONFIG,
  request: Omit<GitQueryRequest, 'query' | 'sessionId'> = {},
): Promise<Answer<K>> {
  const res = await runQuery(script.deps(), config, { sessionId: SID, query, ...request })
  expect(script.missed, 'the case must script every command the endpoint runs').toEqual([])
  if (!res.ok) return res
  // The client helper `queryAs` narrows the same way, but this harness belongs to
  // the host aggregate and may not import the client half.
  const value = res.value.kind === query.kind ? res.value as Extract<GitQueryResult, { kind: K }> : null
  if (value === null) throw new Error(`expected a ${query.kind} query payload`)
  return { ok: true, value }
}

/** The success payload of a response already asserted to be `ok`. */
export function payloadOf<K extends GitQueryResult['kind']> (
  res: GitQueryResponse,
  kind: K,
): Extract<GitQueryResult, { kind: K }> {
  // A refusal has no payload to read: the caller asserts the response was ok.
  if (!res.ok) throw new Error(`expected an ok response for ${kind}`)
  // The client helper `queryAs` narrows the same way, but this harness belongs to
  // the host aggregate and may not import the client half.
  const value = res.value.kind === kind ? res.value as Extract<GitQueryResult, { kind: K }> : null
  if (value === null) throw new Error(`expected a ${kind} payload`)
  return value
}

/** The argv of every recorded call whose command matches `match`. */
export function callsMatching (script: Script, match: Matcher): string[][] {
  return script.calls.filter(match)
}
