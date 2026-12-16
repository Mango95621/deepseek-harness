import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { DEFAULT_CONFIG, resolveWorkspace } from '../src/host/core.ts'
import { runQuery } from '../src/host/queries.ts'
import { gitRunner, runGit } from './git-fixture.host.ts'
import { failed, succeeded } from './result-helpers.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunResult, GitRunner } from '../src/host/git.ts'
import type { GitFailure, GitQueryRequest, GitQueryResponse, GitQueryResult } from '../src/types.ts'

const normal = gitRunner()
let tmp: string, hub: string, a: string, b: string
beforeAll(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-workspace-partial-')))
  hub = join(tmp, 'hub'); a = join(tmp, 'a'); b = join(tmp, 'b')
  for (const dir of [hub, a, b]) mkdirSync(dir)
  for (const dir of [a, b]) await runGit(dir, ['init', '-q'])
  writeFileSync(join(hub, 'lab.code-workspace'), JSON.stringify({ folders: [{ path: '../a' }, { path: '../b' }] }))
})
afterAll(() => {
  expect(basename(tmp).startsWith('gp-workspace-partial-')).toBeTruthy()
  expect(realpathSync.native(tmp)).toBe(tmp)
  rmSync(tmp, { recursive: true, force: true })
})

/** The deps a case hands the host: the fields it swaps (a run, an fs probe)
 * writable rather than readonly. */
type TestDeps = { -readonly [K in keyof SnapshotDeps]: SnapshotDeps[K] }

/** Those deps with the caches this suite sizes or replaces seeded. */
type SeededDeps = TestDeps & Required<Pick<TestDeps, 'codeWorkspaceCache' | 'rootCache' | 'rootNegCache' | 'worktreeCache'>>

function depsAt (run: GitRunner): SeededDeps {
  return {
    run, fs: createFsDeps(),
    sessions: { liveCwd: () => hub, persistedMeta: async () => undefined },
    codeWorkspaceCache: new Map(), rootCache: new Map(), rootNegCache: new Map(), worktreeCache: new Map(),
  }
}
const config = { ...DEFAULT_CONFIG, codeWorkspace: 'auto' }
const request = (sessionId: string): GitQueryRequest => ({ sessionId, query: { kind: 'repo-list' } })
/** A run git never answered — the shape the partial-scan cases inject. */
const stalled = (mode: string): GitRunResult => ({ exitCode: null, stdout: '', stderr: '', timedOut: mode === 'timeout', cancelled: mode === 'cancelled', stdoutLossy: false })

/** The `unverified` flag of a refusal: only the `invalid-repo` member carries
 * one, and a refusal that names another reason never claims it. */
const unverified = (error: GitFailure): boolean | undefined => error.code === 'invalid-repo' ? error.unverified : undefined

/** The repository-list payload of a response the case asserts succeeded. */
function repoList (res: GitQueryResponse): Extract<GitQueryResult, { kind: 'repo-list' }> {
  const value = succeeded(res).value
  if (value.kind !== 'repo-list') throw new Error('the query answers a repository list')
  return value
}

for (const mode of ['timeout', 'cancelled', 'spawn-failure']) {
  it(`${mode}: incomplete allow-list is not cached or treated as a definitive refusal`, async () => {
    let faulty = true
    const deps = depsAt({ run: async (argv, opts) => {
      if (faulty && opts.cwd === b && argv[1] === 'rev-parse') {
        if (mode === 'spawn-failure') throw Object.assign(new Error('injected ENOENT'), { code: 'ENOENT' })
        return stalled(mode)
      }
      return normal.run(argv, opts)
    } })
    const first = await runQuery(deps, config, request('first'))
    expect(first.ok).toBe(true)
    const list = repoList(first)
    expect(list.codeWorkspace).toEqual({ state: 'applied', file: join(hub, 'lab.code-workspace'), roots: 1, partial: true })
    expect(list.repos.map(row => row.path)).toEqual(['../a'])
    expect(deps.codeWorkspaceCache.size).toBe(0)
    const denied = failed(await resolveWorkspace(deps, 'first', '../b', 'auto'))
    expect(denied.ok).toBe(false)
    expect(denied.failure.error.code).toBe('invalid-repo')
    expect(unverified(denied.failure.error)).toBe(true)
    expect(deps.rootNegCache.has(hub + '\0../b'), 'unanswered folders must not arm the selector negative cache').toBe(false)
    const known = succeeded(await resolveWorkspace(deps, 'first', '../a', 'auto'))
    expect(known.ok, 'partial does not disable already certified roots').toBe(true)
    faulty = false
    const next = repoList(await runQuery(deps, config, request('another-session-same-cwd')))
    expect(next.codeWorkspace?.roots).toBe(2)
    expect(next.codeWorkspace?.partial).toBe(undefined)
    expect(next.repos.map(row => row.path)).toEqual(['../a', '../b'])
    const recovered = succeeded(await resolveWorkspace(deps, 'first', '../b', 'auto'))
    expect(recovered.ok, 'healthy recovery needs no TTL wait or negative-cache clearing').toBe(true)
    expect(recovered.root).toBe(b)
  })
}

it('a cancelled request cannot seed the shared scan cache for the next request', async () => {
  const abort = new AbortController()
  const deps = depsAt({ run: async (argv, opts) => {
    if (opts.cwd === b && argv[1] === 'rev-parse') {
      abort.abort()
      return stalled('cancelled')
    }
    return normal.run(argv, opts)
  } })
  const cancelled = failed(await runQuery({ ...deps, signal: abort.signal }, config, request('cancelled')))
  expect(cancelled).toEqual({ ok: false, error: { code: 'cancelled' } })
  expect(deps.codeWorkspaceCache.size).toBe(0)
  const healthy = repoList(await runQuery({ ...deps, run: normal }, config, request('fresh')))
  expect(healthy.codeWorkspace?.roots).toBe(2)
  expect(healthy.codeWorkspace?.partial).toBe(undefined)
})

for (const code of ['EACCES', 'EIO']) {
  it(`${code}: an unreadable existing root stays unverified and recovers without negative-cache delay`, async () => {
    const deps = depsAt(normal)
    const base = deps.fs
    let unreadable = true
    deps.fs = { ...base, realpath: async (path) => {
      if (unreadable && path === b) throw Object.assign(new Error('unreadable'), { code })
      return base.realpath(path)
    } }
    const listed = repoList(await runQuery(deps, config, request('permissions')))
    expect(listed.codeWorkspace?.partial).toBe(true)
    const denied = failed(await resolveWorkspace(deps, 'permissions', '../b', 'auto'))
    expect(denied.ok).toBe(false)
    expect(unverified(denied.failure.error)).toBe(true)
    expect(deps.rootNegCache.has(hub + '\0../b')).toBe(false)
    const absent = failed(await resolveWorkspace(deps, 'permissions', '../absent', 'auto'))
    expect(absent.ok).toBe(false)
    expect(unverified(absent.failure.error), 'ENOENT is definitive even during a partial scan').toBe(undefined)
    unreadable = false
    const recovered = succeeded(await resolveWorkspace(deps, 'permissions', '../b', 'auto'))
    expect(recovered.ok).toBe(true)
    expect(recovered.root).toBe(b)
  })
}

for (const stderr of [
  'fatal: detected dubious ownership in repository at \'/tmp/b\'\n',
  'fatal: cannot chdir to \'/tmp/b\': Permission denied\n',
]) {
  it(`git refusing for a reason other than "not a repository" stays partial: ${stderr.slice(0, 32)}`, async () => {
    const cache: SeededDeps['codeWorkspaceCache'] = new Map()
    const deps = depsAt({ run: async (argv, opts) => {
      if (opts.cwd === b && argv[1] === 'rev-parse') {
        return { exitCode: 128, stdout: '', stderr, timedOut: false, cancelled: false, stdoutLossy: false }
      }
      return normal.run(argv, opts)
    } })
    deps.codeWorkspaceCache = cache
    const listed = repoList(await runQuery(deps, config, request('git-refusal')))
    expect(listed.codeWorkspace?.partial).toBe(true)
    expect(cache.size, 'an unexplained git failure is never cached as a complete scan').toBe(0)
    const denied = failed(await resolveWorkspace(deps, 'git-refusal', '../b', 'auto'))
    expect(unverified(denied.failure.error)).toBe(true)
    expect(deps.rootNegCache.has(hub + '\0../b')).toBe(false)
  })
}

it('git answering "not a git repository" is definitive and cacheable', async () => {
  const cache: SeededDeps['codeWorkspaceCache'] = new Map()
  const deps = depsAt({ run: async (argv, opts) => {
    if (opts.cwd === b && argv[1] === 'rev-parse') {
      return { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', timedOut: false, cancelled: false, stdoutLossy: false }
    }
    return normal.run(argv, opts)
  } })
  deps.codeWorkspaceCache = cache
  const listed = repoList(await runQuery(deps, config, request('not-repo')))
  expect(listed.codeWorkspace?.partial).toBe(undefined)
  expect(cache.size).toBe(1)
  const denied = failed(await resolveWorkspace(deps, 'not-repo', '../b', 'auto'))
  expect(unverified(denied.failure.error)).toBe(undefined)
})
