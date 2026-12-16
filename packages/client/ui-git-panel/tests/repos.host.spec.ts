/**
 * Nested-repository discovery (issue #83): the cwd scan, the cwd-relative
 * selector resolution, and the host endpoints that expose them. Directories are
 * real (temp dir); git calls use a child-process stand-in like the host
 * integration test, so the assertions run against production wiring.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { linkOrSkip } from './fs-helpers.ts'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { listSessionRepos, resolveBrowseRoot, resolveWorkspace } from '../src/host/core.ts'
import type { SnapshotDeps, WorktreeCertCacheEntry } from '../src/host/core.ts'
import { repoDirCertified, repoDirExternal, repoDirFor, scanRepos } from '../src/host/repos.ts'
import { PROJECT_ROOTS_MAX } from '../src/host/project-roots.ts'
import { DEFAULT_CONFIG, normalizeConfig, runAction, runQuery, snapshotForSession } from '../src/host/index.ts'
import { failed, succeeded } from './result-helpers.ts'
import type { GitFailure, GitQueryResponse, GitQueryResult, GitRepoEntry } from '../src/types.ts'
import { gitRunner, runGit } from './git-fixture.host.ts'

/**
 * The deps face these cases build on. Several tests re-point `run` at a
 * stand-in for one command, so the runner slot is writable here even though
 * production wiring keeps it readonly.
 */
type TestDeps = { -readonly [K in keyof SnapshotDeps]: SnapshotDeps[K] }

/** A deps face locked to `dir`, using the production wiring. */
function depsAt (dir: string): TestDeps {
  return {
    run: gitRunner(),
    fs: createFsDeps(),
    sessions: { liveCwd: () => dir, persistedMeta: async () => undefined },
  }
}

/** One row of a by-path index; every case here asserts the list carries it. */
function rowOf (byPath: ReadonlyMap<string, GitRepoEntry>, path: string): GitRepoEntry {
  const row = byPath.get(path)
  if (row === undefined) throw new Error(`expected a row for ${JSON.stringify(path)}`)
  return row
}

/** The one row this predicate selects; every case here asserts the list carries it. */
function rowWhere (rows: readonly GitRepoEntry[], match: (row: GitRepoEntry) => boolean): GitRepoEntry {
  const row = rows.find(match)
  if (row === undefined) throw new Error('expected a matching repository row')
  return row
}

/** The `repo-list` member of a query response. */
function repoListOf (res: GitQueryResponse): Extract<GitQueryResult, { kind: 'repo-list' }> {
  const value = succeeded(res).value
  if (value.kind !== 'repo-list') throw new Error(`expected a repo-list result, got ${value.kind}`)
  return value
}

/** The `dir-list` member of a query response. */
function dirListOf (res: GitQueryResponse): Extract<GitQueryResult, { kind: 'dir-list' }> {
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error(`expected a dir-list result, got ${value.kind}`)
  return value
}

/** The `file-content` member of a query response. */
function fileContentOf (res: GitQueryResponse): Extract<GitQueryResult, { kind: 'file-content' }> {
  const value = succeeded(res).value
  if (value.kind !== 'file-content') throw new Error(`expected a file-content result, got ${value.kind}`)
  return value
}

/** The failure's unverified mark: only an `invalid-repo` refusal can carry it. */
function unverifiedMark (error: GitFailure): true | undefined {
  return error.code === 'invalid-repo' ? error.unverified : undefined
}

const SID = 'test-session'
let tmp: string
let ws: string
let outer: string
let wtRepo: string
let hub: string

beforeAll(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-repos-')))
  ws = join(tmp, 'ws')
  // A plain workspace directory holding repositories instead of being one.
  for (const dir of ['site', 'api', 'group/deep', 'node_modules/pkg', 'a/b/c/d']) {
    mkdirSync(join(ws, dir, '.git'), { recursive: true })
  }
  mkdirSync(join(ws, 'plain'), { recursive: true })

  outer = join(tmp, 'outer')
  mkdirSync(outer)
  await runGit(outer, ['init', '-q'])
  await runGit(outer, ['config', 'user.email', 't@t.co'])
  await runGit(outer, ['config', 'user.name', 'Tester'])
  await runGit(outer, ['commit', '--allow-empty', '-qm', 'init'])
  mkdirSync(join(outer, 'sub'))
  await runGit(join(outer, 'sub'), ['init', '-q'])

  // Scenario B: a repository that owns the cwd and has more checkouts — one
  // inside the cwd (selectable), one outside it (visible but disabled), plus an
  // unrelated repository nested below for the mixed case.
  wtRepo = join(tmp, 'wt-repo')
  mkdirSync(join(wtRepo, '.agents', 'worktrees'), { recursive: true })
  await runGit(wtRepo, ['init', '-q', '-b', 'main'])
  await runGit(wtRepo, ['config', 'user.email', 't@t.co'])
  await runGit(wtRepo, ['config', 'user.name', 'Tester'])
  await runGit(wtRepo, ['commit', '--allow-empty', '-qm', 'init'])
  mkdirSync(join(wtRepo, 'vendor', 'lib', '.git'), { recursive: true })
  await runGit(wtRepo, ['worktree', 'add', '-q', '-b', 'wt-a', join(wtRepo, '.agents', 'worktrees', 'feat-a')])
  await runGit(wtRepo, ['worktree', 'add', '-q', '-b', 'wt-out', join(tmp, 'wt-outside')])

  // Scenario C (issue #121): a hub directory whose project model is a
  // `.code-workspace` file naming repositories beside it. `other` is a sibling
  // the file does not name, so it must stay unreachable.
  hub = join(tmp, 'hub')
  mkdirSync(hub, { recursive: true })
  mkdirSync(join(hub, 'inner'), { recursive: true })
  await runGit(join(hub, 'inner'), ['init', '-q'])
  mkdirSync(join(tmp, 'other'), { recursive: true })
  await runGit(join(tmp, 'other'), ['init', '-q'])
  writeFileSync(join(hub, 'hub.code-workspace'), JSON.stringify({
    folders: [
      { path: '../outer', name: 'api' },
      { path: '../wt-repo' },
      { path: 'inner' },
      { path: '..' },
    ],
  }))
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

it('scanRepos lists repository roots below the cwd and skips dependency dirs', async () => {
  const found = await scanRepos(createFsDeps(), ws)
  expect(found.map(r => r.path)).toEqual(['api', 'group/deep', 'site'])
  expect(found[0]!.name).toBe('api')
  expect(found[0]!.root).toBe(realpathSync.native(join(ws, 'api')))
})

it('scanRepos stops at the depth ceiling', async () => {
  // a/b/c/d/.git sits four levels down: the default scan (depth 3) never
  // reaches it, so a deep-but-unrelated tree cannot slow every panel mount.
  const shallow = await scanRepos(createFsDeps(), ws)
  expect(shallow.some(r => r.path.includes('c/d'))).toBe(false)
  const deep = await scanRepos(createFsDeps(), ws, { depth: 6 })
  expect(deep.some(r => r.path === 'a/b/c/d')).toBe(true)
})

it('scanRepos honors the result ceiling', async () => {
  const one = await scanRepos(createFsDeps(), ws, { resultLimit: 1 })
  expect(one.length).toBe(1)
})

it('repoDirFor accepts safe cwd-relative paths only', async () => {
  const fs = createFsDeps()
  expect(await repoDirFor(fs, ws, 'site')).toEqual({ ok: true, dir: realpathSync.native(join(ws, 'site')) })
  for (const bad of ['', '.', '..', '../outside', 'site/.git', join(ws, 'site'), 'missing']) {
    expect(await repoDirFor(fs, ws, bad), 'must reject ' + JSON.stringify(bad)).toEqual({ ok: false })
  }
})

it('listSessionRepos reports the workspace repository plus nested ones', async () => {
  const listed = await listSessionRepos(depsAt(outer), SID, true)
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.cwd).toBe(realpathSync.native(outer))
  const entries = succeeded(listed).value.repos.map(r => [r.path, r.kind, r.name])
  expect(entries).toEqual([
    ['', 'workspace', 'outer'],
    ['sub', 'nested', 'sub'],
  ])
})

it('a cwd outside any repository reports only nested repositories', async () => {
  const listed = await listSessionRepos(depsAt(ws), SID, true)
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.repos.map(r => r.kind)).toEqual(['nested', 'nested', 'nested'])
})

it('detectCheckouts off skips both probes: the list is the cwd repository alone', async () => {
  const deps = depsAt(wtRepo)
  const runs: string[][] = []
  const inner = deps.run.run.bind(deps.run)
  deps.run = { run: async (argv, opts) => { runs.push([...argv]); return inner(argv, opts) } }
  const listed = await listSessionRepos(deps, SID, false)
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.repos.map(r => [r.path, r.kind])).toEqual([['', 'workspace']])
  expect(runs.some(argv => argv.includes('worktree')), 'git worktree list never runs').toBe(false)
})

it('detectCheckouts off in a plain workspace lists no repositories at all', async () => {
  const listed = await listSessionRepos(depsAt(ws), SID, false)
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.repos, 'the filesystem scan is off, so nothing is offered').toEqual([])
})

it('the repo-list endpoint obeys the probe switch', async () => {
  const off = await runQuery(depsAt(wtRepo), { ...DEFAULT_CONFIG, detectCheckouts: false }, {
    sessionId: SID,
    query: { kind: 'repo-list' },
  })
  expect(off.ok).toBe(true)
  expect(repoListOf(off).repos.map(r => r.path)).toEqual([''])
})

it('repo-list is served by the query endpoint', async () => {
  const res = await runQuery(depsAt(outer), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'repo-list' },
  })
  expect(res.ok).toBe(true)
  expect(succeeded(res).value.kind).toBe('repo-list')
  expect(repoListOf(res).repos.map(r => r.path)).toEqual(['', 'sub'])
})

it('repo-list spends the configured ceiling', async () => {
  // Twelve repository roots so the normalized minimum (10) is observable: this
  // pins config.repoLimit through the whole endpoint, not just the raw
  // argument, while normalizeConfig (host-integration) owns the 10–100 clamp.
  const many = join(tmp, 'many')
  for (let i = 0; i < 12; i += 1) mkdirSync(join(many, `r${String(i).padStart(2, '0')}`, '.git'), { recursive: true })
  const capped = await runQuery(depsAt(many), normalizeConfig({ repoLimit: 10 }), {
    sessionId: SID,
    query: { kind: 'repo-list' },
  })
  expect(capped.ok).toBe(true)
  expect(repoListOf(capped).repos.length, 'the list stops at the configured ceiling').toBe(10)
  const full = await runQuery(depsAt(many), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'repo-list' },
  })
  expect(full.ok).toBe(true)
  expect(repoListOf(full).repos.length, 'the default ceiling leaves this workspace whole').toBe(12)
})

it('a snapshot samples the selected nested repository', async () => {
  const snap = await snapshotForSession(depsAt(outer), DEFAULT_CONFIG, SID, { repo: 'sub' })
  expect(snap.ok).toBe(true)
  expect(succeeded(snap).value.root).toBe(realpathSync.native(join(outer, 'sub')))
})

it('an unknown or escaping selector fails as invalid-repo', async () => {
  for (const repo of ['missing', '../outer/sub', join(outer, 'sub')]) {
    const resolved = await resolveWorkspace(depsAt(outer), SID, repo)
    expect(resolved.ok, 'must reject ' + JSON.stringify(repo)).toBe(false)
    expect(failed(resolved).failure.error.code).toBe('invalid-repo')
    const snap = await snapshotForSession(depsAt(outer), DEFAULT_CONFIG, SID, { repo })
    expect(snap.ok).toBe(false)
    expect(failed(snap).error.code).toBe('invalid-repo')
  }
})

it('a directory that is not a repository fails as invalid-repo', async () => {
  mkdirSync(join(outer, 'plain'), { recursive: true })
  const snap = await snapshotForSession(depsAt(outer), DEFAULT_CONFIG, SID, { repo: 'plain' })
  expect(snap.ok).toBe(false)
  expect(failed(snap).error.code).toBe('invalid-repo')
})

it('a stale selector fails instead of browsing the workspace', async () => {
  // The file tree follows the panel: a selector the host rejects must not decay
  // into "browse the cwd" — that tree is a different one, and the list would
  // still mark another entry as current.
  mkdirSync(join(outer, 'plain'), { recursive: true })
  const browsed = await resolveBrowseRoot(depsAt(outer), SID, 'plain')
  expect(browsed.ok).toBe(false)
  expect(failed(browsed).error.code).toBe('invalid-repo')
})

it('without git, file listings fall back to the cwd even with a selector', async () => {
  // Nothing can confirm a selector when git never runs; rejecting every listing
  // would leave the browser dead with no way back to the default repository.
  // The selector cannot make this worse than the unselected case, so both fall
  // back to the plain cwd.
  const deps = depsAt(outer)
  deps.run = { run: async () => { throw new Error('spawn git ENOENT') } }
  for (const repo of [undefined, 'sub']) {
    const browsed = await resolveBrowseRoot(deps, SID, repo)
    expect(browsed.ok, 'must browse with repo ' + JSON.stringify(repo)).toBe(true)
    expect(succeeded(browsed).root).toBe(realpathSync.native(outer))
    expect(succeeded(browsed).isGitRepo).toBe(false)
  }
})

it('a symlink escaping the workspace cannot become a repository', async (t) => {
  // repoDirFor is the one door from a wire path to a directory git runs in: a
  // link must be resolved and rejected when its real target is outside the cwd,
  // or the panel would read (and write) a work tree the session never owned.
  const outside = join(tmp, 'outside')
  mkdirSync(join(outside, '.git'), { recursive: true })
  const link = join(ws, 'escape')
  if (!linkOrSkip(t, outside, link, 'dir')) return
  try {
    const fs = createFsDeps()
    // The scan cannot offer it: the entry is not a directory to descend into,
    // and its real target is not inside the cwd.
    const scanned = await scanRepos(fs, ws)
    expect(scanned.some(r => r.path === 'escape')).toBe(false)
    // A hand-written selector cannot reach it either.
    expect(await repoDirFor(fs, ws, 'escape')).toEqual({ ok: false })
    const resolved = await resolveWorkspace(depsAt(ws), SID, 'escape')
    expect(resolved.ok).toBe(false)
    expect(failed(resolved).failure.error.code).toBe('invalid-repo')
    const snap = await snapshotForSession(depsAt(ws), DEFAULT_CONFIG, SID, { repo: 'escape' })
    expect(snap.ok).toBe(false)
    expect(failed(snap).error.code).toBe('invalid-repo')
  } finally {
    rmSync(link, { recursive: true, force: true })
  }
})

it('a repository lists its family: workspace, worktrees inside, worktrees outside, foreign repos', async () => {
  const listed = await listSessionRepos(depsAt(wtRepo), SID, true)
  expect(listed.ok).toBe(true)
  const rows = succeeded(listed).value.repos
  // Every row is selectable now (ADR-0035), so the family sorts by path: the
  // workspace row first, then the checkouts git listed, then the scan's.
  expect(rows.map(r => r.path)).toEqual(['', '../wt-outside', '.agents/worktrees/feat-a', 'vendor/lib'])

  const byPath = new Map(rows.map(row => [row.path, row]))

  // The workspace row carries the family identity git reported for it.
  const workspaceRow = rowOf(byPath, '')
  expect(workspaceRow.kind).toBe('workspace')
  expect(workspaceRow.role).toBe('main')
  expect(workspaceRow.branch).toBe('main')

  // Inside the cwd: selectable, with the branch for free — the reason scenario
  // B does not depend on the filesystem scan's depth ceiling.
  const inside = rowOf(byPath, '.agents/worktrees/feat-a')
  expect(inside.kind).toBe('nested')
  expect(inside.role).toBe('linked')
  expect(inside.branch).toBe('wt-a')
  expect(inside.disabled).toBe(undefined)

  // Outside the cwd: a checkout of this same repository, so its record
  // certifies it and the row is choosable — with the branch for free.
  const outside = rowOf(byPath, '../wt-outside')
  expect(outside.disabled, 'a worktree of the own repository is choosable').toBe(undefined)
  expect(outside.role).toBe('linked')
  expect(outside.branch).toBe('wt-out')

  // An unrelated repository below the cwd keeps the old behavior: kind nested,
  // no branch claim (nobody sampled it).
  const foreign = rowOf(byPath, 'vendor/lib')
  expect(foreign.kind).toBe('nested')
  expect(foreign.role).toBe('repo')
  expect(foreign.branch).toBe(undefined)
})

it('a worktree session lists the repository root as a choosable row', async () => {
  // The session moved into the linked worktree, so the workspace row is the
  // worktree itself and the main checkout sits above the cwd. That one row is
  // what keeps the panel from being stranded; every other checkout outside the
  // cwd stays unchoosable (it is one hop from the root).
  const inWorktree = join(wtRepo, '.agents', 'worktrees', 'feat-a')
  const listed = await listSessionRepos(depsAt(inWorktree), SID, true)
  expect(listed.ok).toBe(true)
  const rows = succeeded(listed).value.repos
  expect(rows.map(r => r.path)).toEqual(['', '../../..', '../../../../wt-outside'])

  const own = rows[0]!
  expect(own.kind).toBe('workspace')
  expect(own.role, 'the session checkout is the linked worktree').toBe('linked')

  const root = rows[1]!
  expect(root.role).toBe('main')
  expect(root.name).toBe('wt-repo')
  expect(root.disabled, 'the repository root is choosable').toBe(undefined)

  const sibling = rows[2]!
  expect(sibling.role).toBe('linked')
  expect(sibling.disabled, 'a sibling checkout is a record of the same repository').toBe(undefined)
})

it('a selector may leave the cwd for any checkout git reports', async () => {
  // The session's own checkout is the worktree; the primary work tree is its
  // parent. Selecting it is what lets a worktree session go back — and it is
  // the only directory a selector may reach from outside the cwd.
  const inWorktree = join(wtRepo, '.agents', 'worktrees', 'feat-a')
  const deps = depsAt(inWorktree)

  const back = await resolveWorkspace(deps, SID, '../../..')
  expect(back.ok, 'the repository root is reachable from a linked worktree').toBe(true)
  expect(succeeded(back).root).toBe(realpathSync.native(wtRepo))

  // From the root the family is inside its cwd again — the way down needs no
  // second door. The one checkout above the root stays unchoosable from there
  // too: it is outside every cwd the panel ever holds.
  const fromRoot = depsAt(wtRepo)
  const down = await resolveWorkspace(fromRoot, SID, '.agents/worktrees/feat-a')
  expect(down.ok, 'a worktree below the root is an ordinary nested selector').toBe(true)
  expect(succeeded(down).root).toBe(realpathSync.native(inWorktree))
  const above = await resolveWorkspace(fromRoot, SID, '../wt-outside')
  expect(above.ok, 'a sibling worktree is a record of the same repository').toBe(true)
  expect(succeeded(above).root).toBe(realpathSync.native(join(tmp, 'wt-outside')))

  // Everything else stays refused: an unrelated repository, the plain parent
  // directory, an absolute path, and a traversal on nothing.
  const outside = [
    '../../../../group',            // a plain directory above the repository
    '../../../../../',              // the temp root
    '../..',                        // the repository's own .agents directory
    join(wtRepo),                   // absolute paths are not selectors
    'missing',
  ]
  for (const bad of outside) {
    const ws = await resolveWorkspace(deps, SID, bad)
    expect(ws.ok, 'must refuse ' + JSON.stringify(bad)).toBe(false)
    expect(failed(ws).failure.error.code, JSON.stringify(bad)).toBe('invalid-repo')
  }
})

it('repoDirCertified itself refuses a selector landing inside the cwd', async () => {
  // resolveWorkspace asks repoDirFor first, so an inside-cwd path is claimed by
  // that door before the certified one sees it. This calls the certified door
  // directly to pin its own guarantee: a selector resolving inside the cwd is
  // refused there too — the two doors partition the path space, they do not
  // overlap.
  const inWorktree = join(wtRepo, '.agents', 'worktrees', 'feat-a')
  const fs = createFsDeps()
  const root = realpathSync.native(wtRepo)
  const sibling = realpathSync.native(join(tmp, 'wt-outside'))
  const roots = [root, sibling]
  for (const inside of ['subdir', '..', '../..']) {
    const res = await repoDirCertified(fs, inWorktree, inside, roots)
    expect(res.ok, 'must refuse ' + JSON.stringify(inside)).toBe(false)
  }
  const admitted = await repoDirCertified(fs, inWorktree, '../../..', roots)
  expect(admitted.ok, 'the repository root itself is admitted').toBe(true)
  expect(succeeded(admitted).dir).toBe(root)
  const other = await repoDirCertified(fs, inWorktree, '../../../../wt-outside', roots)
  expect(other.ok, 'so is any other checkout git listed for the repository').toBe(true)
  expect(succeeded(other).dir).toBe(sibling)
  // An empty set admits nothing: the door has no source of truth to compare to.
  const none = await repoDirCertified(fs, inWorktree, '../../..', [])
  expect(none.ok).toBe(false)
})

it('a worktree directory is claimed once, never re-listed as a nested repository', async () => {
  const listed = await listSessionRepos(depsAt(wtRepo), SID, true)
  expect(listed.ok).toBe(true)
  const same = succeeded(listed).value.repos.filter(r => r.path === '.agents/worktrees/feat-a')
  expect(same.length, 'the scanner reads a worktree .git file, but git already owns that row').toBe(1)
})

it('when git worktree list fails, discovery degrades to the plain scan', async () => {
  // An old git, a broken worktree admin dir or any other refusal must cost
  // exactly the worktree data — never the list itself (PR #85 behavior).
  const deps = depsAt(wtRepo)
  const inner = deps.run.run.bind(deps.run)
  deps.run = {
    run: async (argv, opts) => {
      if (argv.includes('worktree')) throw new Error('git worktree is unsupported here')
      return inner(argv, opts)
    },
  }
  const listed = await listSessionRepos(deps, SID, true)
  expect(listed.ok).toBe(true)
  const rows = succeeded(listed).value.repos
  const workspace = rowWhere(rows, r => r.path === '')
  expect(workspace.kind).toBe('workspace')
  expect(workspace.role, 'no worktree data means no identity claim').toBe(undefined)
  expect(workspace.branch).toBe(undefined)
  // The worktree directory falls back to what the scan sees — a nested row with
  // a .git file, selectable but carrying no family information.
  const degraded = rowWhere(rows, r => r.path === '.agents/worktrees/feat-a')
  expect(degraded.kind).toBe('nested')
  expect(degraded.role).toBe('repo')
})

it('a git that refuses -z still reports its worktrees through the newline form', async () => {
  const deps = depsAt(wtRepo)
  const inner = deps.run.run.bind(deps.run)
  const seen: string[] = []
  deps.run = {
    run: async (argv, opts) => {
      if (argv.includes('worktree')) seen.push(argv.join(' '))
      if (argv.includes('worktree') && argv.includes('-z')) {
        return { exitCode: 129, stdout: '', stderr: 'error: unknown switch `z\'', timedOut: false, cancelled: false, stdoutLossy: false }
      }
      return inner(argv, opts)
    },
  }
  const listed = await listSessionRepos(deps, SID, true)
  expect(listed.ok).toBe(true)
  expect(seen, 'the NUL form first, the newline form as the fallback').toEqual(['git worktree list --porcelain -z', 'git worktree list --porcelain'])
  const linked = rowWhere(succeeded(listed).value.repos, r => r.path === '.agents/worktrees/feat-a')
  expect(linked.role, 'the fallback keeps the family identity').toBe('linked')
  expect(linked.branch).toBe('wt-a')
})

it('a worktree path holding a newline is one row, not a phantom of its prefix', async (t) => {
  const odd = join(wtRepo, 'docs\nevil')
  try {
    await runGit(wtRepo, ['worktree', 'add', '-q', '-b', 'nl-b', odd])
  } catch {
    t.skip('this filesystem refuses a newline in a directory name')
    return
  }
  mkdirSync(join(wtRepo, 'docs'), { recursive: true })
  try {
    const listed = await listSessionRepos(depsAt(wtRepo), SID, true)
    expect(listed.ok).toBe(true)
    const rows = succeeded(listed).value.repos
    expect(rows.some(r => r.path === 'docs'), 'the plain docs directory is no worktree').toBe(false)
    const nl = rows.find(r => r.path === 'docs\nevil')
    expect(nl?.role, 'the real worktree keeps its identity').toBe('linked')
    expect(nl?.branch).toBe('nl-b')
  } finally {
    await runGit(wtRepo, ['worktree', 'remove', '--force', odd])
    rmSync(join(wtRepo, 'docs'), { recursive: true, force: true })
  }
})

it('checkouts do not use up the repository ceiling the scan needs', async () => {
  const repo = join(tmp, 'quota-repo')
  mkdirSync(repo)
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
  // BFS meets the checkouts (depth 1) before the foreign repository (depth 2).
  for (const name of ['a-wt', 'b-wt', 'c-wt']) {
    await runGit(repo, ['worktree', 'add', '-q', '-b', name, join(repo, name)])
  }
  mkdirSync(join(repo, 'z', 'lib', '.git'), { recursive: true })
  // Two repositories are the ceiling: the cwd's own and one scanned one. The
  // three checkouts are rows of the first, not repositories, so they cannot
  // spend the second's slot — that is what `repoLimit` used to do.
  const listed = await listSessionRepos(depsAt(repo), SID, true, 2)
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.repos.map(r => [r.path, r.role]), 'the scanned repository is still found beside three checkouts').toEqual([
    ['', 'main'], ['a-wt', 'linked'], ['b-wt', 'linked'], ['c-wt', 'linked'], ['z/lib', 'repo'],
  ])
  // The ceiling itself still holds: on one, the cwd's own repository is all
  // that fits, and every checkout of it is still listed.
  const tight = await listSessionRepos(depsAt(repo), SID, true, 1)
  expect(succeeded(tight).value.repos.map(r => r.path), 'a checkout is not a repository and is not counted against the ceiling').toEqual(['', 'a-wt', 'b-wt', 'c-wt'])
})

// ── repository roots the session's project configures ─────────────────────

/** The hub session over a project that declares `outer` one of its repositories. */
function projectDeps (): TestDeps {
  return { ...depsAt(hub), projectRoots: async () => ({ roots: [realpathSync.native(outer)] }) }
}

it('lists a repository the project configures and admits its selector with no workspace file', async () => {
  const deps = projectDeps()
  const listed = await listSessionRepos(deps, SID, true, undefined, 'off')
  expect(listed.ok).toBe(true)
  const row = rowWhere(succeeded(listed).value.repos, entry => entry.root === realpathSync.native(outer))
  expect(row.kind, 'it is outside the cwd, which is what external means').toBe('external')
  expect(row.certifiedBy, 'the row says which configuration put it there').toBe('project')
  expect(row.path).toBe('../outer')
  expect(row.disabled).toBe(undefined)

  const snap = await snapshotForSession(deps, DEFAULT_CONFIG, SID, { repo: row.path })
  expect(snap.ok, JSON.stringify(snap)).toBe(true)
  expect(succeeded(snap).value.root).toBe(realpathSync.native(outer))

  // The same selector without the project: the configuration is what certifies
  // it, not the layout.
  const bare = await snapshotForSession(depsAt(hub), DEFAULT_CONFIG, SID, { repo: '../outer' })
  expect(bare.ok).toBe(false)
  expect(failed(bare).error.code).toBe('invalid-repo')
})

it('lists the workspace file roots with their own provenance', async () => {
  const listed = await listSessionRepos(projectDeps(), SID, true, undefined, 'auto')
  expect(listed.ok).toBe(true)
  const rows = succeeded(listed).value.repos
  expect(rowWhere(rows, entry => entry.root === realpathSync.native(outer)).certifiedBy, 'the project claims it first').toBe('project')
  expect(rowWhere(rows, entry => entry.root === realpathSync.native(wtRepo)).certifiedBy, 'only the file names this one').toBe('code-workspace')
})

it('reports a project that declares more roots than the list carries', async () => {
  const declared = Array.from({ length: PROJECT_ROOTS_MAX + 1 }, (_, index) => join(tmp, 'absent', String(index)))
  const listed = await listSessionRepos({ ...depsAt(hub), projectRoots: async () => ({ roots: declared }) }, SID, true, undefined, 'off')
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.rootsTruncated, 'a ceiling, not a failed probe').toBe(true)
  expect(succeeded(listed).value.worktrees).toBe('ok')
})

// ── external roots from a .code-workspace file (issue #121, ADR-0030) ──────

/** The hub config: the workspace file is discovered, not named. */
const HUB_CONFIG = { ...DEFAULT_CONFIG, codeWorkspace: 'auto' }

it('repoDirExternal admits only an allow-listed directory outside the cwd', async () => {
  const fs = createFsDeps()
  const allow = [realpathSync.native(outer), realpathSync.native(wtRepo)]
  expect(await repoDirExternal(fs, hub, '../outer', allow)).toEqual({ ok: true, dir: realpathSync.native(outer) })
  for (const bad of ['', '.', '..', 'inner', '../other', '../outer/sub', join(outer), realpathSync.native(outer), '../outer/.git']) {
    expect(await repoDirExternal(fs, hub, bad, allow), 'must refuse ' + JSON.stringify(bad)).toEqual({ ok: false })
  }
})

it('the workspace file adds external rows the scan cannot reach', async () => {
  const listed = await listSessionRepos(depsAt(hub), SID, true, undefined, 'auto')
  expect(listed.ok).toBe(true)
  const rows = succeeded(listed).value.repos.map(r => [r.path, r.kind])
  // An external root is an anchor like any other: its own worktree family is
  // listed under it, so a flow worktree created in that repository is a row the
  // user can pick (ADR-0035). Both rows come from the same `git worktree list`
  // — one inside the pool, one created beside the checkout by hand.
  expect(rows).toEqual([
    ['inner', 'nested'],
    ['../outer', 'external'],
    ['../wt-repo', 'external'],
    ['../wt-outside', 'nested'],
    ['../wt-repo/.agents/worktrees/feat-a', 'nested'],
  ])
  const api = rowWhere(succeeded(listed).value.repos, r => r.path === '../outer')
  expect(api.label, 'folders[].name becomes the row label').toBe('api')
  expect(api.role).toBe('repo')
  expect(api.name).toBe('outer')
  const family = succeeded(listed).value.repos.find(r => r.path === '../wt-outside')
  expect(family?.anchorPath, 'the row names the repository it belongs to').toBe('../wt-repo')
  expect(family?.role).toBe('linked')
  expect(family?.disabled, 'a checkout the anchor owns is selectable').toBe(undefined)
})

it('repo-list reports how the workspace file was recognised', async () => {
  const applied = await listSessionRepos(depsAt(hub), SID, true, undefined, 'auto')
  expect(applied.ok).toBe(true)
  expect(succeeded(applied).value.codeWorkspace).toEqual({
    state: 'applied',
    file: realpathSync.native(join(hub, 'hub.code-workspace')),
    // How many roots the file produced. The client needs it because a root the
    // list already carries (a worktree of the session's own repository) merges
    // into that row instead of adding an `external` one, so the rows alone
    // cannot tell "names nothing" from "names something already listed".
    roots: 2,
  })

  // `off` with a workspace file in the cwd is no longer silent: the switcher
  // offers to turn the feature on instead of hiding that the file exists
  // (ADR-0035). Nothing is enabled by the state itself.
  const off = await listSessionRepos(depsAt(hub), SID, true, undefined, 'off')
  expect(off.ok).toBe(true)
  expect(succeeded(off).value.codeWorkspace).toEqual({
    state: 'available',
    file: realpathSync.native(join(hub, 'hub.code-workspace')),
    count: 1,
  })
  expect(succeeded(off).value.repos.some(row => row.kind === 'external'), 'an offer adds no roots').toBe(false)

  // A cwd with no workspace file stays silent under `off`: there is nothing to
  // offer, and "not configured" is not a failure.
  const silent = await listSessionRepos(depsAt(ws), SID, true, undefined, 'off')
  expect(silent.ok).toBe(true)
  expect(succeeded(silent).value.codeWorkspace).toBe(undefined)

  const missing = await listSessionRepos(depsAt(hub), SID, true, undefined, 'typo.code-workspace')
  expect(missing.ok).toBe(true)
  expect(succeeded(missing).value.codeWorkspace?.state).toBe('missing')
  expect(succeeded(missing).value.codeWorkspace?.file).toBe(join(realpathSync.native(hub), 'typo.code-workspace'))

  const invalid = await listSessionRepos(depsAt(hub), SID, true, undefined, '../outside.code-workspace')
  expect(invalid.ok).toBe(true)
  expect(succeeded(invalid).value.codeWorkspace?.state).toBe('invalid')
  expect(succeeded(invalid).value.codeWorkspace?.file).toBe(undefined)
})

it('the repo-list query carries the recognition state to the client', async () => {
  // `runQuery` is the only path the panel fetches repo-list through: a field
  // dropped while rebuilding the value never reaches anyone.
  const applied = await runQuery(depsAt(hub), HUB_CONFIG, { sessionId: SID, query: { kind: 'repo-list' } })
  expect(applied.ok).toBe(true)
  expect(succeeded(applied).value.kind).toBe('repo-list')
  expect(repoListOf(applied).codeWorkspace?.state).toBe('applied')
  expect(repoListOf(applied).codeWorkspace?.file).toBe(realpathSync.native(join(hub, 'hub.code-workspace')))
  expect(repoListOf(applied).repos.some(row => row.kind === 'external')).toBe(true)

  const typo = await runQuery(depsAt(hub), { ...DEFAULT_CONFIG, codeWorkspace: 'typo.code-workspace' }, {
    sessionId: SID,
    query: { kind: 'repo-list' },
  })
  expect(typo.ok).toBe(true)
  expect(repoListOf(typo).codeWorkspace?.state).toBe('missing')
})

it('the setting keeps a malformed value so the session can report it', () => {
  expect(normalizeConfig({}).codeWorkspace).toBe('off')
  expect(normalizeConfig({ codeWorkspace: 'auto' }).codeWorkspace).toBe('auto')
  expect(normalizeConfig({ codeWorkspace: '  hub.code-workspace ' }).codeWorkspace).toBe('hub.code-workspace')
  expect(normalizeConfig({ codeWorkspace: 'hub.json' }).codeWorkspace, 'a typo is reported, not coerced to off').toBe('hub.json')
  expect(normalizeConfig({ codeWorkspace: '' }).codeWorkspace).toBe('off')
})

it('the workspace file stays off by default', async () => {
  const listed = await listSessionRepos(depsAt(hub), SID, true)
  expect(succeeded(listed).value.repos.map(r => [r.path, r.kind])).toEqual([['inner', 'nested']])
})

it('an external root is selectable only when the setting is on', async () => {
  const on = await snapshotForSession(depsAt(hub), HUB_CONFIG, SID, { repo: '../outer' })
  expect(on.ok).toBe(true)
  expect(succeeded(on).value.root).toBe(realpathSync.native(outer))

  const off = await snapshotForSession(depsAt(hub), DEFAULT_CONFIG, SID, { repo: '../outer' })
  expect(off.ok).toBe(false)
  expect(failed(off).error.code).toBe('invalid-repo')
})

it('the allow-list is compared by realpath equality, not by prefix', async () => {
  // `outer-extra` shares the `outer` prefix: a startsWith-based membership test
  // would admit it. The door must not.
  const near = join(tmp, 'outer-extra')
  mkdirSync(near, { recursive: true })
  await runGit(near, ['init', '-q'])
  const allow = [realpathSync.native(outer)]
  expect(await repoDirExternal(createFsDeps(), hub, '../outer-extra', allow)).toEqual({ ok: false })
})

it('a sibling the workspace file does not name stays unreachable', async () => {
  // `other` exists next to the hub and is a repository, but no folder entry
  // names it: the selector must fail rather than let a `..` guess a directory.
  const snap = await snapshotForSession(depsAt(hub), HUB_CONFIG, SID, { repo: '../other' })
  expect(snap.ok).toBe(false)
  expect(failed(snap).error.code).toBe('invalid-repo')
})

it('a symlink inside the cwd cannot stand in for an external selector', async (t) => {
  if (!linkOrSkip(t, join(tmp, 'other'), join(hub, 'linked'), 'dir')) return
  for (const repo of ['linked', '../linked']) {
    const snap = await snapshotForSession(depsAt(hub), HUB_CONFIG, SID, { repo })
    expect(snap.ok, 'must refuse ' + repo).toBe(false)
    expect(failed(snap).error.code).toBe('invalid-repo')
  }
})

it('the file browser follows an external root', async () => {
  writeFileSync(join(outer, 'notes.md'), '# notes\n')
  const browsed = await resolveBrowseRoot(depsAt(hub), SID, '../outer', 'auto')
  expect(browsed.ok).toBe(true)
  expect(succeeded(browsed).root).toBe(realpathSync.native(outer))
  expect(succeeded(browsed).isGitRepo).toBe(true)

  const listed = await runQuery(depsAt(hub), HUB_CONFIG, {
    sessionId: SID,
    repo: '../outer',
    query: { kind: 'dir-list', path: '' },
  })
  expect(listed.ok).toBe(true)
  expect(dirListOf(listed).entries.some(entry => entry.name === 'notes.md')).toBeTruthy()
})

it('a file inside an external root is readable, a traversal path is not', async () => {
  const ok = await runQuery(depsAt(hub), HUB_CONFIG, {
    sessionId: SID,
    repo: '../outer',
    query: { kind: 'file-content', path: 'notes.md' },
  })
  expect(ok.ok).toBe(true)
  expect(fileContentOf(ok).content).toMatch(/notes/)

  for (const path of ['../other/notes.md', join(tmp, 'other', 'notes.md')]) {
    const bad = await runQuery(depsAt(hub), HUB_CONFIG, {
      sessionId: SID,
      repo: '../outer',
      query: { kind: 'file-content', path },
    })
    expect(bad.ok, 'must refuse ' + path).toBe(false)
    expect(failed(bad).error.code).toBe('invalid-path')
  }
})

it('the endpoint drops an external row once the workspace file stops naming it', async () => {
  const deps = depsAt(hub)
  deps.codeWorkspaceCache = new Map()
  const before = await listSessionRepos(deps, SID, true, undefined, 'auto')
  expect(before.ok).toBe(true)
  expect(succeeded(before).value.repos.some(r => r.path === '../outer')).toBe(true)

  writeFileSync(join(hub, 'hub.code-workspace'), JSON.stringify({ folders: [{ path: '../wt-repo' }] }))
  const after = await listSessionRepos(deps, SID, true, undefined, 'auto')
  expect(after.ok).toBe(true)
  expect(succeeded(after).value.repos.some(r => r.path === '../outer'), 'the removed entry is gone').toBe(false)
  const rejected = await snapshotForSession(deps, HUB_CONFIG, SID, { repo: '../outer' })
  expect(rejected.ok).toBe(false)
  expect(failed(rejected).error.code).toBe('invalid-repo')

  // Restore for the tests that follow.
  writeFileSync(join(hub, 'hub.code-workspace'), JSON.stringify({
    folders: [{ path: '../outer', name: 'api' }, { path: '../wt-repo' }, { path: 'inner' }, { path: '..' }],
  }))
})

it('a commit inside an external repository goes through the selected root', async () => {
  writeFileSync(join(outer, 'committed.txt'), 'external work\n')
  const staged = await runAction(depsAt(hub), HUB_CONFIG, {
    sessionId: SID,
    repo: '../outer',
    action: { kind: 'stage', paths: ['committed.txt'] },
  })
  expect(staged.ok).toBe(true)
  const committed = await runAction(depsAt(hub), HUB_CONFIG, {
    sessionId: SID,
    repo: '../outer',
    action: { kind: 'commit', message: 'chore: external commit', paths: ['committed.txt'] },
  })
  expect(committed.ok).toBe(true)
  const snap = await snapshotForSession(depsAt(hub), HUB_CONFIG, SID, { repo: '../outer' })
  expect(snap.ok).toBe(true)
  expect(succeeded(snap).value.lastCommit?.subject).toBe('chore: external commit')
  expect(succeeded(snap).value.changes.some(change => change.path === 'committed.txt'), 'the committed file left the change list').toBe(false)
})

it('the off setting offers every workspace file the cwd holds, and names none of several', async () => {
  const two = join(tmp, 'two-candidates')
  mkdirSync(two, { recursive: true })
  writeFileSync(join(two, 'a.code-workspace'), '{"folders":[]}')
  writeFileSync(join(two, 'b.code-workspace'), '{"folders":[]}')
  const listed = await listSessionRepos(depsAt(two), SID, true, undefined, 'off')
  expect(listed.ok).toBe(true)
  expect(succeeded(listed).value.codeWorkspace, 'no single file to name').toEqual({ state: 'available', count: 2 })
  // A directory named like a workspace file is not one: the shape is the same
  // rule discovery applies, so the offer cannot advertise a directory.
  rmSync(join(two, 'b.code-workspace'))
  mkdirSync(join(two, 'b.code-workspace'))
  const one = await listSessionRepos(depsAt(two), SID, true, undefined, 'off')
  expect(succeeded(one).value.codeWorkspace?.count).toBe(1)
  expect(succeeded(one).value.codeWorkspace?.state).toBe('available')
})

it('a workspace file label lands on the worktree row it names', async () => {
  const root = join(tmp, 'label-fixture')
  const app = join(root, 'app')
  const wt = join(root, 'wt')
  mkdirSync(app, { recursive: true })
  await runGit(app, ['init', '-q', '-b', 'main'])
  await runGit(app, ['config', 'user.email', 't@t.co'])
  await runGit(app, ['config', 'user.name', 'Tester'])
  await runGit(app, ['commit', '--allow-empty', '-qm', 'init'])
  await runGit(app, ['worktree', 'add', '-q', '-b', 'wt', wt])
  writeFileSync(join(app, 'app.code-workspace'), JSON.stringify({ folders: [{ path: '../wt', name: 'FEATURE' }] }))

  const listed = await listSessionRepos(depsAt(app), SID, true, undefined, 'auto')
  expect(listed.ok).toBe(true)
  const row = rowWhere(succeeded(listed).value.repos, entry => entry.root === realpathSync.native(wt))
  expect(row, 'the worktree is one row').toBeTruthy()
  expect(row.role, 'it stays a checkout of the session repository').toBe('linked')
  expect(row.kind, 'the list says where it came from; not a foreign repository').toBe('nested')
  expect(row.label, 'the editor name wins over the directory name').toBe('FEATURE')
  const duplicates = succeeded(listed).value.repos.filter(entry => entry.root === realpathSync.native(wt))
  expect(duplicates.length, 'one root is one row, whichever sources name it').toBe(1)
})

it('the certified set is read once per window, not per request', async () => {
  const deps: TestDeps = { ...depsAt(wtRepo), worktreeCache: new Map() }
  const spawns: string[][] = []
  const inner = deps.run.run.bind(deps.run)
  deps.run = { run: async (argv, opts) => { if (argv[1] === 'worktree') spawns.push([...argv]); return inner(argv, opts) } }
  const first = await resolveWorkspace(deps, SID, '../wt-outside')
  expect(first.ok).toBe(true)
  const second = await resolveWorkspace(deps, SID, '../wt-outside')
  expect(second.ok).toBe(true)
  expect(spawns.length, 'the second resolve serves the cached set').toBe(1)

  // Without the cache the answer is the same; only the spawn count differs.
  const uncached = depsAt(wtRepo)
  const again = await resolveWorkspace(uncached, SID, '../wt-outside')
  expect(again.ok).toBe(true)
  expect(succeeded(again).root).toBe(succeeded(first).root)
})

it('a workspace file that is a symlink out of the cwd is not offered', async (t) => {
  const root = join(tmp, 'link-offer')
  mkdirSync(root, { recursive: true })
  const outside = join(tmp, 'outside.code-workspace')
  writeFileSync(outside, '{"folders":[]}')
  const link = join(root, 'sneaky.code-workspace')
  const linked = linkOrSkip(t, outside, link)
  if (linked) {
    const listed = await listSessionRepos(depsAt(root), SID, true, undefined, 'off')
    expect(succeeded(listed).value.codeWorkspace, 'a link out of the cwd is not a candidate').toBe(undefined)
  }
  // The real file next to it still is: the offer is per file, not all-or-nothing.
  writeFileSync(join(root, 'real.code-workspace'), '{"folders":[]}')
  const again = await listSessionRepos(depsAt(root), SID, true, undefined, 'off')
  expect(succeeded(again).value.codeWorkspace?.state).toBe('available')
  expect(succeeded(again).value.codeWorkspace?.count).toBe(1)
})

// ── Certification identity (ADR-0035) ─────────────────────────────────────────
// A record is not evidence: `git worktree list` replays the path a plain writable
// file names. These pin what makes a checkout this repository's own.

/** A deps face with the two caches the host wires in production. */
function cachedDepsAt (dir: string): CachedDeps {
  return { ...depsAt(dir), worktreeCache: new Map(), rootNegCache: new Map() }
}

/** The deps face those cases wire: both caches the host keeps are present. */
type CachedDeps = TestDeps & {
  readonly worktreeCache: Map<string, WorktreeCertCacheEntry>
  readonly rootNegCache: Map<string, number>
}

/** A path as git writes it in a `gitdir:` line or a record: forward slashes,
 * on every platform. */
function gitPath (path: string): string {
  return path.split(sep).join('/')
}

/** Replace a record git owns. git marks its `gitdir` records read-only, which
 * Windows refuses to open for writing — clearing the write bit first is exactly
 * what a hand-edit (or a copy that landed on another machine) does. */
function overwriteGitFile (path: string, text: string): void {
  chmodSync(path, 0o644)
  writeFileSync(path, text)
}

/** Point a repository record at another directory, the way a hand-written or
 * copied `.git/worktrees/<id>/gitdir` does. */
function repointRecord (commonDir: string, id: string, targetDir: string): void {
  overwriteGitFile(join(commonDir, 'worktrees', id, 'gitdir'), gitPath(join(targetDir, '.git')) + '\n')
}

it('a record naming another repository is not certified', async () => {
  const root = join(tmp, 'identity')
  const repo = join(root, 'repo')
  const victim = join(root, 'victim')
  const worktree = join(root, 'wt')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
  mkdirSync(victim, { recursive: true })
  await runGit(victim, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['worktree', 'add', '-q', '--detach', worktree])

  // The attack: a record claims a directory this repository does not own. git
  // replays whatever the record says, so `git worktree list` names the victim;
  // the checkout's own `.git` is a plain clone's directory, not a record under
  // this repository's `worktrees/`, so the identity check refuses it.
  repointRecord(join(repo, '.git'), basename(worktree), victim)
  const deps = cachedDepsAt(repo)
  const rows = succeeded(await listSessionRepos(deps, SID, true, undefined, 'off')).value.repos
  const claimed = rows.find(entry => entry.root === realpathSync.native(victim))
  // git may decline to replay a record whose target it cannot accept on this
  // platform; the security property is the refusal below, which holds either way.
  if (claimed !== undefined) {
    expect(claimed.disabled, 'the row states why the door will refuse it').toBe('uncertified')
  }
  expect((await resolveWorkspace(deps, SID, '../victim')).ok, 'the door refuses a repository this one does not own').toBe(false)

  // The same substitution from the other side: the record is genuine, the
  // checkout's `.git` was rewritten to point at the other repository. The row
  // is still listed by git and must be unchoosable.
  const repo2 = join(root, 'repo2')
  mkdirSync(repo2, { recursive: true })
  await runGit(repo2, ['init', '-q', '-b', 'main'])
  await runGit(repo2, ['config', 'user.email', 't@t.co'])
  await runGit(repo2, ['config', 'user.name', 'Tester'])
  await runGit(repo2, ['commit', '--allow-empty', '-qm', 'init'])
  const wt2 = join(root, 'wt2')
  await runGit(repo2, ['worktree', 'add', '-q', '--detach', wt2])
  // git marks a worktree's `.git` read-only, and Windows refuses to open such a
  // file for writing even after clearing the bit. Rebuild the directory instead:
  // the record survives, the checkout now names the other repository.
  rmSync(wt2, { recursive: true, force: true })
  mkdirSync(wt2, { recursive: true })
  writeFileSync(join(wt2, '.git'), `gitdir: ${gitPath(join(victim, '.git'))}\n`)
  const deps2 = cachedDepsAt(repo2)
  const rows2 = succeeded(await listSessionRepos(deps2, SID, true, undefined, 'off')).value.repos
  const rewritten = rowWhere(rows2, entry => entry.root === realpathSync.native(wt2))
  expect(rewritten, 'git still lists the recorded checkout').toBeTruthy()
  // `uncertified` is the reason: the entry no longer points into this
  // repository. A platform that marked the record prunable reports `stale`
  // instead, and either way the row must not promise a switch the door refuses.
  expect(rewritten.disabled, 'a repointed checkout is not selectable').not.toBe(undefined)
  expect(rewritten.disabled === 'uncertified' || rewritten.disabled === 'stale', 'the row states why it cannot be chosen, got ' + String(rewritten.disabled)).toBeTruthy()
  expect((await resolveWorkspace(deps2, SID, '../wt2')).ok).toBe(false)
})

it('a copied repository does not inherit the original checkouts', async () => {
  const root = join(tmp, 'copied')
  const repo = join(root, 'repo')
  const worktree = join(root, 'wt')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
  await runGit(repo, ['worktree', 'add', '-q', '-b', 'feat', worktree])
  // `cp -R` of a repository carries `.git/worktrees`, and those records keep the
  // machine-absolute paths they were written with: the copy then lists a
  // checkout it has no claim to.
  const copy = join(root, 'copy')
  cpSync(repo, copy, { recursive: true, verbatimSymlinks: true })

  const copyDeps = cachedDepsAt(copy)
  const rows = succeeded(await listSessionRepos(copyDeps, SID, true, undefined, 'off')).value.repos
  const copied = rowWhere(rows, entry => entry.root === realpathSync.native(worktree))
  expect(copied, 'the copied record still names the original checkout').toBeTruthy()
  expect(copied.disabled, 'the copy does not own it: the .git entry points elsewhere').toBe('uncertified')
  expect((await resolveWorkspace(copyDeps, SID, copied.path)).ok).toBe(false)

  // The original repository still owns it: the check is about identity, not
  // about copied records being suspicious on principle.
  const originDeps = cachedDepsAt(repo)
  const originalRow = rowWhere(
    succeeded(await listSessionRepos(originDeps, SID, true, undefined, 'off')).value.repos,
    entry => entry.root === realpathSync.native(worktree),
  )
  expect(originalRow.disabled).toBe(undefined)
  expect((await resolveWorkspace(originDeps, SID, originalRow.path)).ok).toBe(true)
})

it('the certified ceiling keeps the list honest', async () => {
  const root = join(tmp, 'many')
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
  // 69 real checkouts: the ceiling is 64 (primary included), so six rows fall
  // past it. Built with git rather than by hand so the record format is git's
  // own on every platform; a detached HEAD keeps each add cheap.
  for (let i = 0; i < 69; i++) {
    await runGit(repo, ['worktree', 'add', '-q', '--detach', join(root, `w${i}`)])
  }

  const deps = cachedDepsAt(repo)
  const rows = succeeded(await listSessionRepos(deps, SID, true, undefined, 'off')).value.repos
    .filter(entry => entry.path !== '')
  const selectable = rows.filter(entry => entry.disabled === undefined)
  const uncertified = rows.filter(entry => entry.disabled === 'uncertified')
  expect(rows.length, 'every record is a row').toBe(69)
  expect(selectable.length, 'the ceiling is 64 checkouts including the primary').toBe(63)
  expect(uncertified.length, 'the rest say they cannot be chosen instead of promising it').toBe(6)

  // The door is the authority: every row claiming selectable is admitted by it,
  // and every row marked unchoosable is refused.
  // The first selector builds the door's own set: the list reads each repository
  // family itself, so the door is warmed here rather than by the list.
  expect((await resolveWorkspace(deps, SID, '../w0')).ok, 'warm the door').toBe(true)
  const cached = deps.worktreeCache?.values().next().value
  if (cached === undefined) throw new Error('expected a cached certified set')
  expect(cached.checkouts.length, 'the certified set is capped, not the rows').toBe(64)
  for (const row of [...selectable.slice(0, 3), ...selectable.slice(-2)]) {
    expect((await resolveWorkspace(deps, SID, row.path)).ok, row.path + ' is selectable and reaches git').toBe(true)
  }
  for (const row of uncertified) {
    expect((await resolveWorkspace(deps, SID, row.path)).ok, row.path + ' is refused').toBe(false)
  }
})

it('a cancelled worktree read is not remembered as "no worktrees"', async () => {
  const deps = cachedDepsAt(wtRepo)
  const inner = deps.run.run.bind(deps.run)
  let cancels = 2 // the -z attempt and, if it were reached, the fallback
  deps.run = {
    run: async (argv, opts) => {
      if (argv[1] === 'worktree' && argv[2] === 'list' && cancels > 0) {
        cancels -= 1
        return { exitCode: 0, stdout: '', stderr: '', cancelled: true, timedOut: false, stdoutLossy: false }
      }
      return inner(argv, opts)
    },
  }
  const unanswered = await resolveWorkspace(deps, SID, '../wt-outside')
  expect(unanswered.ok, 'this request has no answer').toBe(false)
  // The refusal says it is not evidence, so the client keeps a remembered pick.
  expect(failed(unanswered).failure.error.code).toBe('invalid-repo')
  expect(unverifiedMark(failed(unanswered).failure.error)).toBe(true)
  // The same mark has to survive the endpoint the client actually calls: the
  // snapshot is what the panel reads, not `resolveWorkspace`.
  cancels = 2
  const sample = await snapshotForSession(deps, DEFAULT_CONFIG, SID, { repo: '../wt-outside' })
  expect(sample.ok).toBe(false)
  expect(failed(sample).error.code).toBe('invalid-repo')
  expect(unverifiedMark(failed(sample).error), 'the wire carries the distinction').toBe(true)
  // The next request runs git again: a cancelled read is "unknown", not "the
  // repository has no worktrees", and caching it would refuse every such row
  // for a whole window.
  expect((await resolveWorkspace(deps, SID, '../wt-outside')).ok).toBe(true)
})

it('a worktree added after the window opened is selectable on the first click', async () => {
  const deps = cachedDepsAt(wtRepo)
  const row = '../wt-outside'
  expect((await resolveWorkspace(deps, SID, row)).ok, 'warm the window').toBe(true)
  const late = join(tmp, 'wt-late')
  await runGit(wtRepo, ['worktree', 'add', '-q', '-b', 'wt-late', late])
  // The row is in the list immediately (it comes from git, not from the cache);
  // a click inside the window re-reads once instead of reporting invalid-repo.
  expect((await resolveWorkspace(deps, SID, '../wt-late')).ok).toBe(true)
})

it('a path reused by another repository is refused inside the window', async () => {
  const root = join(tmp, 'reuse')
  const repo = join(root, 'repo')
  const worktree = join(root, 'wt')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
  await runGit(repo, ['worktree', 'add', '-q', '-b', 'feat', worktree])
  const deps = cachedDepsAt(repo)
  expect((await resolveWorkspace(deps, SID, '../wt')).ok).toBe(true)
  // Remove the worktree and turn the same path into an unrelated repository.
  await runGit(repo, ['worktree', 'remove', '--force', worktree])
  await runGit(repo, ['worktree', 'prune'])
  rmSync(worktree, { recursive: true, force: true })
  mkdirSync(worktree, { recursive: true })
  await runGit(worktree, ['init', '-q', '-b', 'other'])
  // Same path, but its `.git` entry no longer resolves into this repository's
  // records: the cached entry is re-verified, not trusted because the string
  // matches.
  expect((await resolveWorkspace(deps, SID, '../wt')).ok).toBe(false)
})

it('a refusal git answered is definitive: no unverified mark', async () => {
  const deps = cachedDepsAt(wtRepo)
  const refused = await resolveWorkspace(deps, SID, 'no-such-checkout')
  expect(refused.ok).toBe(false)
  expect(failed(refused).failure.error.code).toBe('invalid-repo')
  expect(unverifiedMark(failed(refused).failure.error)).toBe(undefined)
  const snap = await snapshotForSession(deps, DEFAULT_CONFIG, SID, { repo: 'no-such-checkout' })
  expect(snap.ok).toBe(false)
  expect(unverifiedMark(failed(snap).error)).toBe(undefined)
})

it('repo-list says whether the worktree probe answered', async () => {
  const deps = cachedDepsAt(wtRepo)
  expect(succeeded(await listSessionRepos(deps, SID, true, undefined, 'off')).value.worktrees).toBe('ok')
  // The probe switched off is a definitive "no worktree rows", not a failure.
  expect(succeeded(await listSessionRepos(deps, SID, false, undefined, 'off')).value.worktrees).toBe('ok')

  const inner = deps.run.run.bind(deps.run)
  deps.run = {
    run: async (argv, opts) => {
      if (argv[1] === 'worktree' && argv[2] === 'list') {
        return { exitCode: null, stdout: '', stderr: '', cancelled: false, timedOut: true, stdoutLossy: false }
      }
      return inner(argv, opts)
    },
  }
  const listed = succeeded(await listSessionRepos(deps, SID, true, undefined, 'off')).value
  expect(listed.worktrees, 'a timed-out probe cannot prove a checkout is gone').toBe('failed')
  expect(listed.repos.some(entry => entry.path === '../wt-outside'), 'the row is missing for now').toBe(false)

  // A cwd outside any repository is an answer: no worktrees to miss.
  expect(succeeded(await listSessionRepos(depsAt(ws), SID, true, undefined, 'off')).value.worktrees).toBe('ok')
})

it('a workspace file that cannot be read leaves the refusal unverified', async () => {
  // The half of the refusal the worktree door cannot speak for: a folder only
  // the `.code-workspace` allow-list admits is refused while that file is
  // unreadable, but the folder is still there — the client must only fall back
  // for this load, not forget the pick.
  const file = join(hub, 'hub.code-workspace')
  const good = readFileSync(file, 'utf8')
  const deps: TestDeps = { ...depsAt(hub), rootNegCache: new Map() }
  try {
    writeFileSync(file, '{ not json')
    const broken = await resolveWorkspace(deps, SID, '../outer', 'auto')
    expect(broken.ok).toBe(false)
    expect(failed(broken).failure.error.code).toBe('invalid-repo')
    expect(unverifiedMark(failed(broken).failure.error), 'the allow-list could not be built').toBe(true)
    // No negative cache either: the next request after the repair resolves,
    // where a definitive refusal would have poisoned the window.
    writeFileSync(file, good)
    const repaired = await resolveWorkspace(deps, SID, '../outer', 'auto')
    expect(repaired.ok, 'the refusal was not remembered').toBe(true)

    // A named file that is not there is the same shape of answer: the setting
    // names it, so the file may come back (renamed, restored) at any time.
    const missing = await resolveWorkspace({ ...depsAt(hub), rootNegCache: new Map() }, SID, '../outer', 'typo.code-workspace')
    expect(missing.ok).toBe(false)
    expect(unverifiedMark(failed(missing).failure.error)).toBe(true)

    // Several candidates and no choice is equally "we could not build it".
    const second = join(hub, 'second.code-workspace')
    writeFileSync(second, JSON.stringify({ folders: [] }))
    try {
      const ambiguous = await resolveWorkspace({ ...depsAt(hub), rootNegCache: new Map() }, SID, '../outer', 'auto')
      expect(ambiguous.ok).toBe(false)
      expect(unverifiedMark(failed(ambiguous).failure.error)).toBe(true)
    } finally {
      rmSync(second, { force: true })
    }
  } finally {
    writeFileSync(file, good)
  }
})

it('a workspace file that parses and omits the folder is a definitive refusal', async () => {
  // The allow-list was built and the folder is not in it: the user edited the
  // file, so the pick really is gone — forgetting it is the right repair.
  const listed = await resolveWorkspace({ ...depsAt(hub), rootNegCache: new Map() }, SID, '../other', 'auto')
  expect(listed.ok).toBe(false)
  expect(failed(listed).failure.error.code).toBe('invalid-repo')
  expect(unverifiedMark(failed(listed).failure.error)).toBe(undefined)
})

it('a selector that resolves to nothing is definitive whatever the doors could read', async () => {
  // A deleted nested repository (or a `../` one) is refused by every door no
  // matter what the workspace file or git would say, so an unreadable setting
  // must not keep the tab's pick alive forever.
  const second = join(hub, 'second.code-workspace')
  writeFileSync(second, JSON.stringify({ folders: [] }))
  try {
    for (const repo of ['gone-sub', '../never-existed']) {
      const deps = { ...depsAt(hub), rootNegCache: new Map() }
      const refused = await resolveWorkspace(deps, SID, repo, 'auto')
      expect(refused.ok, repo).toBe(false)
      expect(failed(refused).failure.error.code, repo).toBe('invalid-repo')
      expect(unverifiedMark(failed(refused).failure.error), repo + ' is gone, not unanswered').toBe(undefined)
      // Only a selector inside the cwd is remembered. An outward one is
      // certified by records and by a file the user edits, and the list re-reads
      // both on every request: a remembered refusal would be the one place where
      // the row says selectable and the click says invalid-repo (a checkout
      // created a moment ago must not be refused because the selector was
      // refused before it existed).
      expect(deps.rootNegCache.size, repo + ' refusal caching').toBe(repo === 'gone-sub' ? 1 : 0)
    }
  } finally {
    rmSync(second, { force: true })
  }
  // Same where git never answers: nothing outside the cwd carries that name.
  const deps = cachedDepsAt(wtRepo)
  deps.run = { run: async () => { throw new Error('spawn git ENOENT') } }
  const silent = await resolveWorkspace(deps, SID, '../never-existed')
  expect(failed(silent).failure.error.code).toBe('invalid-repo')
  expect(unverifiedMark(failed(silent).failure.error)).toBe(undefined)
})

it('an unknown allow-list does not spend a git run on the certified door', async () => {
  const second = join(hub, 'second.code-workspace')
  writeFileSync(second, JSON.stringify({ folders: [] }))
  try {
    const deps: TestDeps = { ...depsAt(hub), rootNegCache: new Map() }
    const inner = deps.run.run.bind(deps.run)
    let toplevels = 0
    deps.run = {
      run: async (argv, opts) => {
        if (argv[1] === 'rev-parse' && argv[2] === '--show-toplevel' && samePathAs(opts.cwd, hub)) toplevels += 1
        return inner(argv, opts)
      },
    }
    const refused = await resolveWorkspace(deps, SID, '../outer', 'auto')
    expect(unverifiedMark(failed(refused).failure.error)).toBe(true)
    expect(toplevels, 'the verdict was already "unverified"').toBe(0)
  } finally {
    rmSync(second, { force: true })
  }
})

it('the certified door reuses the cached default repository instead of asking git', async () => {
  const deps: TestDeps = { ...cachedDepsAt(wtRepo), rootCache: new Map() }
  expect((await resolveWorkspace(deps, SID)).ok, 'the default repository is resolved first').toBe(true)
  const inner = deps.run.run.bind(deps.run)
  let toplevels = 0
  deps.run = {
    run: async (argv, opts) => {
      if (argv[1] === 'worktree' && argv[2] === 'list') {
        return { exitCode: null, stdout: '', stderr: '', cancelled: false, timedOut: true, stdoutLossy: false }
      }
      if (argv[1] === 'rev-parse' && argv[2] === '--show-toplevel') toplevels += 1
      return inner(argv, opts)
    },
  }
  const refused = await resolveWorkspace(deps, SID, '../wt-outside')
  expect(unverifiedMark(failed(refused).failure.error)).toBe(true)
  expect(toplevels, 'the cwd is known to be a repository').toBe(0)
})

it('git missing leaves an existing external selector unverified', async () => {
  const deps = cachedDepsAt(wtRepo)
  deps.run = { run: async () => { throw new Error('spawn git ENOENT') } }
  const refused = await resolveWorkspace(deps, SID, '../wt-outside')
  expect(refused.ok).toBe(false)
  expect(failed(refused).failure.error.code).toBe('invalid-repo')
  expect(unverifiedMark(failed(refused).failure.error), 'git could not say whether the cwd owns it').toBe(true)
  expect(deps.rootNegCache.size).toBe(0)
})

it('repo-list marks the probe failed when git cannot place the workspace repository', async () => {
  for (const [label, outcome] of [
    ['timeout', { exitCode: null, stdout: '', stderr: '', cancelled: false, timedOut: true, stdoutLossy: false }],
    ['cancelled', { exitCode: null, stdout: '', stderr: '', cancelled: true, timedOut: false, stdoutLossy: false }],
    ['git missing', null],
  ] as const) {
    const deps = cachedDepsAt(wtRepo)
    const inner = deps.run.run.bind(deps.run)
    deps.run = {
      run: async (argv, opts) => {
        if (argv[1] === 'rev-parse' && argv[2] === '--show-toplevel') {
          if (outcome === null) throw new Error('spawn git ENOENT')
          return outcome
        }
        return inner(argv, opts)
      },
    }
    const probed = await listSessionRepos(deps, SID, true, undefined, 'off')
    expect(succeeded(probed).value.worktrees, label + ': the probe never got to run').toBe('failed')
    const off = await listSessionRepos(deps, SID, false, undefined, 'off')
    expect(succeeded(off).value.worktrees, label + ': no probe was asked for').toBe('ok')
  }
})

it('repo-list marks the probe failed when the outside checkouts cannot be certified', async () => {
  const deps = cachedDepsAt(wtRepo)
  const inner = deps.run.run.bind(deps.run)
  deps.run = {
    run: async (argv, opts) => {
      if (argv[1] === 'rev-parse' && argv[2] === '--git-common-dir') {
        return { exitCode: null, stdout: '', stderr: '', cancelled: false, timedOut: true, stdoutLossy: false }
      }
      return inner(argv, opts)
    },
  }
  const listed = succeeded(await listSessionRepos(deps, SID, true, undefined, 'off')).value
  expect(listed.worktrees).toBe('failed')
  const outside = listed.repos.find(entry => entry.path === '../wt-outside')
  expect(outside?.disabled, 'the row is listed but cannot be chosen for now').toBe('uncertified')
})

function samePathAs (a: string, b: string): boolean {
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

it('an unknown allow-list only clouds the selectors its door takes', async (t) => {
  // A symlink inside the cwd that lands outside it is not an outward selector,
  // so the workspace-file door never sees it; with the certified door answered
  // (a plain hub has no worktree records) the refusal is definitive.
  const link = join(hub, 'link-outer')
  if (!linkOrSkip(t, outer, link, 'dir')) return
  const second = join(hub, 'second.code-workspace')
  writeFileSync(second, JSON.stringify({ folders: [] }))
  try {
    const refused = await resolveWorkspace({ ...depsAt(hub), rootNegCache: new Map() }, SID, 'link-outer', 'auto')
    expect(refused.ok).toBe(false)
    expect(failed(refused).failure.error.code).toBe('invalid-repo')
    expect(unverifiedMark(failed(refused).failure.error)).toBe(undefined)
  } finally {
    rmSync(second, { force: true })
    rmSync(link, { force: true })
  }
})

it('a checkout added to a certified external repository is selectable inside the window', async () => {
  // The list re-reads records on every request, so a checkout added to a
  // repository the workspace file certifies is listed immediately. The door must
  // not answer from the window's cached external half, or the row says yes while
  // the click says invalid-repo (and the client forgets the tab's pick).
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-ext-fresh-')))
  try {
    const cwd = join(base, 'ws')
    mkdirSync(cwd)
    await runGit(cwd, ['init', '-q', '-b', 'main'])
    await runGit(cwd, ['config', 'user.email', 't@t.co'])
    await runGit(cwd, ['config', 'user.name', 'Tester'])
    await runGit(cwd, ['commit', '--allow-empty', '-qm', 'init'])
    const ext = join(base, 'projects', 'ext')
    mkdirSync(ext, { recursive: true })
    await runGit(ext, ['init', '-q', '-b', 'main'])
    await runGit(ext, ['config', 'user.email', 't@t.co'])
    await runGit(ext, ['config', 'user.name', 'Tester'])
    await runGit(ext, ['commit', '--allow-empty', '-qm', 'init'])
    writeFileSync(join(cwd, 'dev.code-workspace'), JSON.stringify({ folders: [{ path: '../projects/ext' }] }))
    const deps: TestDeps = { ...depsAt(cwd), worktreeCache: new Map(), rootNegCache: new Map() }

    // Warm both cache layers through a selector under the external root. The
    // answer is a refusal (nothing exists there yet) and that empty external set
    // is remembered for the window.
    expect((await resolveWorkspace(deps, SID, '../projects/ext/nope', 'auto')).ok).toBe(false)

    const late = join(ext, '.agents', 'worktrees', 'feature', 'late')
    await runGit(ext, ['worktree', 'add', '-q', '-b', 'feature/late', late])

    const listed = await listSessionRepos(deps, SID, true, undefined, 'auto')
    expect(listed.ok).toBe(true)
    const row = rowWhere(succeeded(listed).value.repos, entry => entry.path === '../projects/ext/.agents/worktrees/feature/late')
    expect(row, 'the new checkout is a row: ' + JSON.stringify(succeeded(listed).value.repos.map(entry => entry.path))).toBeTruthy()
    expect(row.disabled, 'the list says selectable').toBe(undefined)

    const resolved = await resolveWorkspace(deps, SID, row.path, 'auto')
    expect(resolved.ok, 'the certificate asked for a fresh read, external half included: ' + JSON.stringify(resolved)).toBe(true)
    const snap = await snapshotForSession(deps, normalizeConfig({ codeWorkspace: 'auto' }), SID, { repo: row.path })
    expect(snap.ok, 'the checkout can be sampled, not only resolved: ' + JSON.stringify(snap)).toBe(true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('a list cut at the worktree row ceiling is truncated, not a failed probe', async () => {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-rows-cap-')))
  try {
    await runGit(repo, ['init', '-q', '-b', 'main'])
    await runGit(repo, ['config', 'user.email', 't@t.co'])
    await runGit(repo, ['config', 'user.name', 'Tester'])
    await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
    // Directories stand in for records: rows inside the cwd need no
    // certification, and the ceiling is what this test is about. 130 rows plus
    // the anchor is past REPO_WORKTREE_ROWS_MAX (128).
    const head = 'a'.repeat(40)
    const rows: string[] = []
    for (let i = 0; i < 130; i++) {
      const name = 'w' + String(i).padStart(3, '0')
      const dir = join(repo, name)
      mkdirSync(dir)
      rows.push(`worktree ${dir}\0HEAD ${head}\0branch refs/heads/${name}\0\0`)
    }
    const porcelain = `worktree ${repo}\0HEAD ${head}\0branch refs/heads/main\0\0` + rows.join('')
    const base = gitRunner()
    const deps: TestDeps = {
      ...depsAt(repo),
      // `deps.run` is the runner object, not the function: this face answers the
      // one command the test needs and forwards the rest.
      run: {
        run: async (argv, options) => {
          if (argv[1] === 'worktree' && argv[2] === 'list' && options.cwd === repo) {
            return { exitCode: 0, stdout: porcelain, stderr: '', cancelled: false, timedOut: false, stdoutLossy: false }
          }
          return base.run(argv, options)
        },
      },
      worktreeCache: new Map(),
      rootNegCache: new Map(),
    }
    const listed = await listSessionRepos(deps, SID, true)
    expect(listed.ok).toBe(true)
    expect(succeeded(listed).value.worktrees, 'git answered: the probe did not fail').toBe('ok')
    expect(succeeded(listed).value.worktreesTruncated, 'the list reports that it stopped early').toBe(true)
    expect(succeeded(listed).value.repos.length, 'the anchor row plus the accepted family rows').toBe(1 + 128)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

it('the worktree row ceiling is shared by every anchor, in switcher order', async () => {
  // One ceiling for the whole list (REPO_WORKTREE_ROWS_MAX), spent in anchor
  // order: the cwd's family first, then the nested repositories. The truncation
  // flag is what keeps a remembered pick from being read as removed.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-shared-cap-')))
  try {
    const repo = join(root, 'repo')
    const nested = join(repo, 'nested')
    mkdirSync(nested, { recursive: true })
    await runGit(repo, ['init', '-q', '-b', 'main'])
    await runGit(repo, ['config', 'user.email', 't@t.co'])
    await runGit(repo, ['config', 'user.name', 'Tester'])
    await runGit(repo, ['commit', '--allow-empty', '-qm', 'init'])
    mkdirSync(join(nested, '.git'), { recursive: true })
    // A non-cwd anchor is probed only when its pool exists (ADR-0035).
    mkdirSync(join(nested, '.agents', 'worktrees'), { recursive: true })
    const head = 'b'.repeat(40)
    const records = (base: string, count: number, prefix: string): string => {
      const rows = [`worktree ${base}\0HEAD ${head}\0branch refs/heads/main\0\0`]
      for (let i = 0; i < count; i++) {
        const name = prefix + String(i).padStart(3, '0')
        const dir = join(base, name)
        mkdirSync(dir, { recursive: true })
        rows.push(`worktree ${dir}\0HEAD ${head}\0branch refs/heads/${name}\0\0`)
      }
      return rows.join('')
    }
    const repoRecords = records(repo, 70, 'a')
    const nestedRecords = records(nested, 70, 'b')
    const base = gitRunner()
    const deps: TestDeps = {
      ...depsAt(repo),
      run: {
        run: async (argv, options) => {
          if (argv[1] === 'worktree' && argv[2] === 'list') {
            if (options.cwd === repo) return { exitCode: 0, stdout: repoRecords, stderr: '', cancelled: false, timedOut: false, stdoutLossy: false }
            if (options.cwd === nested) return { exitCode: 0, stdout: nestedRecords, stderr: '', cancelled: false, timedOut: false, stdoutLossy: false }
          }
          return base.run(argv, options)
        },
      },
      worktreeCache: new Map(),
      rootNegCache: new Map(),
    }
    const listed = await listSessionRepos(deps, SID, true)
    expect(listed.ok).toBe(true)
    expect(succeeded(listed).value.worktrees).toBe('ok')
    expect(succeeded(listed).value.worktreesTruncated, 'more rows exist than the ceiling carries').toBe(true)
    const anchors = succeeded(listed).value.repos.filter(entry => entry.anchorPath === undefined)
    const family = succeeded(listed).value.repos.filter(entry => entry.anchorPath !== undefined)
    expect(anchors.length, 'both repository rows survive the truncation').toBe(2)
    expect(family.length, 'and the families share the one ceiling').toBe(128)
    expect(family.filter(entry => entry.anchorPath === '').length, 'the cwd family spends its rows first').toBe(70)
    expect(family.filter(entry => entry.anchorPath === 'nested').length, 'the nested family gets what is left').toBe(58)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
