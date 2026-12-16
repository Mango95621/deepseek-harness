/**
 * A repository root a request is anchored at (ADR-0048).
 *
 * A project's declared root that no cwd-relative selector reaches — another
 * Windows drive, a UNC share — is listed and chosen by its absolute path. The
 * request carries it as `repoRoot`, the host admits it only against the
 * project's own declaration of its roots, and it then *is* the directory the
 * request works from: the list, the snapshot, the query endpoint and the file
 * browser all answer for that root and the repositories below it, not for the
 * session's working directory.
 *
 * The fixtures are real repositories (`git init` through a real subprocess) and
 * a real filesystem, because the admission decision is a realpath plus a `.git`
 * probe plus `git rev-parse`.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { listSessionRepos, normalizeConfig, resolveWorkspace, snapshotForSession } from '../src/host/index.ts'
import { canAddressCheckout, resolveBrowseRoot, type SnapshotDeps } from '../src/host/core.ts'
import { runQuery } from '../src/host/queries.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { PROJECT_ROOTS_MAX } from '../src/host/project-roots.ts'
import { gitRunner, runGit } from './git-fixture.host.ts'
import { result, tableRunner, type RunAnswer } from './host-core-support.host.ts'
import type { ConfiguredProject } from '../src/host/project-roots.ts'
import type { AbsoluteRepoRoot, GitRepoEntry } from '../src/types.ts'
import { isAbsoluteRepoPath } from '../src/types.ts'

const SID = 'anchored'

let tmp: string
/** The project's declared roots, primary first. */
let hub: string
let rootA: string
let rootB: string
let outside: string

/** A repository on `main` with one commit, at `dir`. */
async function repoAt (dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true })
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.co'])
  await runGit(dir, ['config', 'user.name', 'Tester'])
  await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
  return realpathSync.native(dir)
}

beforeAll(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-anchor-')))
  hub = await repoAt(join(tmp, 'hub'))
  rootA = await repoAt(join(tmp, 'root-a'))
  await repoAt(join(rootA, 'site'))
  rootB = await repoAt(join(tmp, 'root-b'))
  outside = await repoAt(join(tmp, 'outside'))
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** The project the fixtures declare: every root above, named. */
function declaredProject (): ConfiguredProject {
  return { roots: [hub, rootA, rootB], title: 'baseline' }
}

/** Deps whose session sits in `hub` (or `cwd`) and whose project is `project`;
 * `'none'` composes no configured-root source at all, and `null` is one that
 * cannot answer. */
function depsWith (
  project: ConfiguredProject | null | 'none' = declaredProject(),
  options: {
    readonly cwd?: string
    readonly run?: SnapshotDeps['run']
    readonly fs?: SnapshotDeps['fs']
    readonly signal?: AbortSignal
  } = {},
): SnapshotDeps {
  const cwd = options.cwd ?? hub
  return {
    run: options.run ?? gitRunner(),
    fs: options.fs ?? createFsDeps(),
    sessions: { liveCwd: () => cwd, persistedMeta: async () => undefined },
    ...(project === 'none' ? {} : { projectRoots: async () => project }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    worktreeCache: new Map(),
    rootNegCache: new Map(),
    codeWorkspaceCache: new Map(),
  }
}

/** The production filesystem face with one predicate's paths denied, so an
 * unreadable path is distinguishable from a missing one. */
function deniedFs (deny: (path: string) => boolean): SnapshotDeps['fs'] {
  const real = createFsDeps()
  const denied = (): never => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
  return {
    ...real,
    realpath: async (path: string) => deny(path) ? denied() : await real.realpath(path),
    stat: async (path: string) => deny(path) ? denied() : await real.stat(path),
  }
}

/** A runner answering `rev-parse --show-toplevel` as production does for the
 * declared roots, and with the case's own answer for `dir`; anything else
 * cannot spawn. */
function probeRunner (dir: string, answer: RunAnswer): SnapshotDeps['run'] {
  return tableRunner({
    [hub]: { 'rev-parse --show-toplevel': result(0, hub) },
    [rootA]: { 'rev-parse --show-toplevel': result(0, rootA) },
    [rootB]: { 'rev-parse --show-toplevel': result(0, rootB) },
    [dir]: { 'rev-parse --show-toplevel': answer },
  }, () => 'reject')
}

/** The anchor a client would send for `dir`. */
function at (dir: string): AbsoluteRepoRoot {
  return dir as AbsoluteRepoRoot
}

/** The rows of an anchored list, or the session's own when `root` is absent. */
async function rowsAt (deps: SnapshotDeps, root?: string): Promise<readonly GitRepoEntry[]> {
  const listed = await listSessionRepos(deps, SID, true, undefined, 'off', root === undefined ? undefined : at(root))
  if (!listed.ok) throw new Error('the list failed: ' + JSON.stringify(listed.error))
  return listed.value.repos
}

it('lists the anchored root and the repositories below it, each by its own absolute path', async () => {
  const deps = depsWith()
  const rows = await rowsAt(deps, rootA)
  // The anchor's own repository first, itself addressed absolutely: the
  // selectors this view computes are relative to *this* root, and a request
  // resolves its `repo` against the session directory, so its own spelling is
  // not what a client can send back. The scan below the anchor then finds the
  // sub-repository, and the project's other roots stay listed so there is a way
  // back to them.
  expect(rows.map(row => row.path)).toEqual([rootA, '', join(rootA, 'site'), rootB])
  expect(rows.filter(row => row.path !== '').every(row => isAbsoluteRepoPath(row.path)), 'every row of an anchored list but the session one is addressed absolutely').toBe(true)
  expect(rows.map(row => row.kind)).toEqual(['workspace', 'workspace', 'nested', 'external'])
  expect(rows.map(row => row.disabled), 'nothing an anchored view lists is unchoosable').toEqual([undefined, undefined, undefined, undefined])
  // The session's own repository keeps the empty selector — that is the one a
  // request sends to leave the anchor — and the project's own name rides it, as
  // it rides the primary root in the session view.
  expect(rows[1]!.root).toBe(hub)
  expect(rows[1]!.label).toBe('baseline')
  const listed = await listSessionRepos(deps, SID, true, undefined, 'off', at(rootA))
  expect(listed.ok && listed.value.cwd, 'the list states the directory it was built from').toBe(rootA)
})

it('keeps the session list unchanged when no root is carried', async () => {
  const rows = await rowsAt(depsWith())
  expect(rows.map(row => row.path)).toEqual(['', '../root-a', '../root-b'])
  expect(rows[0]!.root, 'the workspace row is the session directory itself').toBe(hub)
  expect(rows.map(row => row.kind)).toEqual(['workspace', 'external', 'external'])
  expect(rows.map(row => row.disabled), 'the relative list is unchanged').toEqual([undefined, undefined, undefined])
})

it('does not repeat the session row when the anchor is the session repository', async () => {
  // Anchoring at the session's own root is the same directory twice: one row
  // says the view is there, and the empty selector already means it.
  const rows = await rowsAt(depsWith(), hub)
  expect(rows.map(row => row.path)).toEqual([hub, rootA, rootB])
  expect(rows.map(row => row.kind)).toEqual(['workspace', 'external', 'external'])
})

it('the list and the door agree on every row of an anchored view', async () => {
  // The rule the whole "row says selectable, the door admits it" model exists
  // for, applied to the anchored view: a row resolves when the request sends the
  // field its own spelling implies — the empty selector for the session's row,
  // the absolute root for every other.
  const deps = depsWith()
  for (const row of await rowsAt(deps, rootA)) {
    const resolved = row.path === ''
      ? await resolveWorkspace(deps, SID, undefined, 'off')
      : await resolveWorkspace(deps, SID, undefined, 'off', at(row.path))
    expect(resolved.ok, 'the anchored row resolves: ' + row.path).toBe(true)
  }
})

it('the session row of an anchored view returns to the session repository', async () => {
  const deps = depsWith()
  const rows = await rowsAt(deps, rootA)
  const session = rows.find(row => row.path === '')
  expect(session?.root, 'the empty selector names the session directory repository').toBe(hub)
  const back = await resolveWorkspace(deps, SID, undefined, 'off')
  expect(back.ok && back.root, 'which is what a request without a root reads').toBe(hub)
})

it('anchors the snapshot, the browser and the reachability question at the carried root', async () => {
  const deps = depsWith()
  const sample = await snapshotForSession(deps, normalizeConfig({}), SID, { repoRoot: at(rootA) })
  expect(sample.ok && sample.value.root, 'the snapshot describes the anchored repository').toBe(rootA)
  const browse = await resolveBrowseRoot(deps, SID, undefined, 'off', at(rootA))
  expect(browse.ok && browse.root).toBe(rootA)
  // A checkout under the anchor is reachable; the same question against the
  // session directory is not, because that is not the tree this request lists.
  expect(await canAddressCheckout(deps, hub, 'off', join(rootA, 'site'), at(rootA))).toBe(true)
  expect(await canAddressCheckout(deps, hub, 'off', join(rootA, 'site'))).toBe(false)
  // A refused anchor leaves the session's own directory as the baseline, so the
  // answer still describes the tree the panel would fall back to.
  expect(await canAddressCheckout(deps, hub, 'off', join(rootA, 'site'), at(outside))).toBe(false)
})

it('a request carries the root into the query endpoint', async () => {
  const answer = await runQuery(depsWith(), normalizeConfig({}), {
    sessionId: SID,
    query: { kind: 'repo-list' },
    repoRoot: at(rootA),
  })
  expect(answer.ok && answer.value.kind === 'repo-list' && answer.value.cwd).toBe(rootA)
  expect(answer.ok && answer.value.kind === 'repo-list' && answer.value.repos.map(row => row.path)).toEqual([rootA, '', join(rootA, 'site'), rootB])
})

it('refuses a directory the project does not declare', async () => {
  const deps = depsWith()
  const refused = await resolveWorkspace(deps, SID, undefined, 'off', at(outside))
  expect(refused.ok, 'a repository no declared root covers is not admitted').toBe(false)
  expect(refused.ok === false && refused.failure.error.code).toBe('invalid-repo')
  expect(refused.ok === false && refused.failure.error.code === 'invalid-repo' && refused.failure.error.unverified, 'the refusal rests on the declaration, not on an unanswered probe').toBeUndefined()
  // A relative string is not an anchor at all: it would be resolved against the
  // host process's own working directory.
  expect((await resolveWorkspace(deps, SID, undefined, 'off', '../root-a' as AbsoluteRepoRoot)).ok).toBe(false)
})

it('anchors at a repository below a declared root, whose own rows are then the ones offered', async () => {
  // The mechanism that makes the sub-repositories of an anchored view
  // selectable: a work-tree top inside a declared root is admitted in turn, and
  // the list follows it. The project's roots stay listed, the session's own row
  // keeps the empty selector, and the row set is that root's tree.
  const deps = depsWith()
  const site = join(rootA, 'site')
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(site))).ok).toBe(true)
  const rows = await rowsAt(deps, site)
  expect(rows.map(row => row.path)).toEqual([site, '', rootA, rootB])
  expect(rows[1]!.label, 'the session row keeps the project name').toBe('baseline')
})

it('refuses a directory inside a declared root that is not a repository top', async () => {
  const deps = depsWith()
  const plain = join(rootA, 'plain')
  mkdirSync(plain, { recursive: true })
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(plain))).ok, 'no `.git` entry, no repository').toBe(false)
  // A repository nested inside the declared root is not a top either when the
  // root asked for is below it: git resolves that to an ancestor, and an anchor
  // must be the top itself.
  const deepest = join(rootA, 'site', 'src')
  mkdirSync(deepest, { recursive: true })
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(deepest))).ok).toBe(false)
})

it('refuses an anchor while the project source cannot answer', async () => {
  const unknown = await listSessionRepos(depsWith(null), SID, true, undefined, 'off', at(rootA))
  expect(unknown.ok, 'an unreadable declaration admits nothing').toBe(false)
  expect(unknown.ok === false && unknown.error.code).toBe('invalid-repo')
  // A deployment whose registry declares no root at all is the same answer: the
  // directory is not in a declaration, so it is not admitted.
  const unconfigured = await listSessionRepos(depsWith({ roots: [] }), SID, true, undefined, 'off', at(rootA))
  expect(unconfigured.ok).toBe(false)
  // The refusal of an unanswered source is not evidence that the root is gone:
  // the client keeps its pick for this load (ADR-0038).
  const unverified = await resolveWorkspace(depsWith(null), SID, undefined, 'off', at(rootA))
  expect(unverified.ok === false && unverified.failure.error.code === 'invalid-repo' && unverified.failure.error.unverified).toBe(true)
})

it('propagates a project-read failure that is not a cancellation', async () => {
  // The abort arm of the admission is the one that becomes a coded failure; any
  // other throw is the endpoint's own error and must reach the caller.
  const controller = new AbortController()
  Object.defineProperty(controller.signal, 'throwIfAborted', {
    value: () => { throw new Error('unexpected probe failure') },
  })
  const deps = depsWith(declaredProject(), { signal: controller.signal })
  await expect(resolveWorkspace(deps, SID, undefined, 'off', at(rootA))).rejects.toThrow('unexpected probe failure')
})

it('refuses a missing anchor and a `.git` directory', async () => {
  const deps = depsWith()
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(join(rootA, 'gone')))).ok).toBe(false)
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(join(rootA, '.git')))).ok, 'a git dir is not a work tree').toBe(false)
})

it('reads a probe that could not answer as unknown rather than as a refusal', async () => {
  // A spawn-level failure, a permission error and a cancelled request all say
  // nothing about the anchor: the client must keep its pick for this load
  // (ADR-0038) instead of forgetting a root that is still there.
  const site = join(rootA, 'site')
  const spawn = await resolveWorkspace(depsWith(declaredProject(), { run: probeRunner(site, 'reject') }), SID, undefined, 'off', at(site))
  expect(spawn.ok === false && spawn.failure.error.code === 'invalid-repo' && spawn.failure.error.unverified, 'git never answered').toBe(true)
  const said = await resolveWorkspace(depsWith(declaredProject(), { run: probeRunner(site, result(128, '', 'fatal: not a git repository (or any of the parent directories): .git')) }), SID, undefined, 'off', at(site))
  expect(said.ok, 'git answered that it is no work tree').toBe(false)
  expect(said.ok === false && said.failure.error.code === 'invalid-repo' && said.failure.error.unverified, 'so the refusal is definitive').toBeUndefined()
  const unreadable = await resolveWorkspace(depsWith(declaredProject(), { fs: deniedFs(path => path === site) }), SID, undefined, 'off', at(site))
  expect(unreadable.ok === false && unreadable.failure.error.code === 'invalid-repo' && unreadable.failure.error.unverified, 'the realpath was denied').toBe(true)
  const noGitEntry = await resolveWorkspace(depsWith(declaredProject(), { fs: deniedFs(path => path === join(site, '.git')) }), SID, undefined, 'off', at(site))
  expect(noGitEntry.ok === false && noGitEntry.failure.error.code === 'invalid-repo' && noGitEntry.failure.error.unverified, 'the `.git` probe was denied').toBe(true)
})

it('a request abandoned while the project was read reports the cancellation', async () => {
  const controller = new AbortController()
  controller.abort()
  const deps = depsWith(declaredProject(), { signal: controller.signal })
  const resolved = await resolveWorkspace(deps, SID, undefined, 'off', at(rootA))
  expect(resolved.ok).toBe(false)
  expect(resolved.ok === false && resolved.failure.error.code).toBe('cancelled')
  // The list answers the same way: an abandoned request is not an empty list.
  const listed = await listSessionRepos(deps, SID, true, undefined, 'off', at(rootA))
  expect(listed.ok).toBe(false)
  expect(listed.ok === false && listed.error.code).toBe('cancelled')
})

it('refuses a path outside the declaration however close its spelling is', async () => {
  const deps = depsWith()
  // The declaration is a directory tree, not a prefix of a spelling: a sibling
  // whose name merely starts with a declared root's name is outside it, and so
  // is the declared root's own parent.
  const sibling = await repoAt(join(tmp, 'root-a-extra'))
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(sibling))).ok).toBe(false)
  expect((await resolveWorkspace(deps, SID, undefined, 'off', at(dirname(rootA)))).ok).toBe(false)
})

it('leaves the session directory as the anchor when no root is carried', async () => {
  const plain = await resolveWorkspace(depsWith(), SID, undefined, 'off')
  expect(plain.ok, 'the default view still resolves').toBe(true)
  expect(plain.ok && plain.root).toBe(hub)
})

it('a worktree-stats query answers for the anchored root', async () => {
  // The stats ride the snapshot, so this endpoint is where an unanchored
  // resolution would silently report the session's repository instead.
  const deps = depsWith()
  // One uncommitted file, in the anchored root only: the sample that sees it is
  // the one that ran there.
  writeFileSync(join(rootB, 'anchored-only.txt'), 'x')
  try {
    const anchored = await runQuery(deps, normalizeConfig({}), { sessionId: SID, query: { kind: 'worktree-stats' }, repoRoot: at(rootB) })
    expect(anchored.ok && anchored.value.kind === 'worktree-stats' && anchored.value.stats.fileCount, 'the anchored repository is the one sampled').toBe(1)
    const session = await runQuery(deps, normalizeConfig({}), { sessionId: SID, query: { kind: 'worktree-stats' } })
    expect(session.ok && session.value.kind === 'worktree-stats' && session.value.stats.fileCount, 'and the session view is untouched by it').toBe(0)
  } finally {
    rmSync(join(rootB, 'anchored-only.txt'), { force: true })
  }
})

it('an anchored view of a session that works in no repository lists no session row', async () => {
  // The hub layout: a project directory that is itself no checkout. The empty
  // selector names the browser root there rather than a repository, so there is
  // no session row to carry, and the anchored tree is still listed in full.
  const bare = join(tmp, 'bare-hub')
  mkdirSync(bare, { recursive: true })
  const deps = depsWith({ roots: [bare, rootA, rootB], title: 'baseline' }, { cwd: bare })
  const rows = await rowsAt(deps, rootA)
  expect(rows.map(row => row.path)).toEqual([rootA, join(rootA, 'site'), rootB])
  expect(rows.some(row => row.path === ''), 'no empty selector names this session').toBe(false)
})

it('reports the same ceilings in an anchored view as in the session one', async () => {
  // The cap is the declaration's, not the view's: a project declaring more
  // roots than the ceiling still says so when the list is anchored elsewhere.
  const many = Array.from({ length: PROJECT_ROOTS_MAX + 1 }, (_, index) => join(tmp, 'gone', String(index)))
  const listed = await listSessionRepos(depsWith({ roots: [rootA, ...many] }), SID, true, undefined, 'off', at(rootA))
  expect(listed.ok && listed.value.rootsTruncated, 'the ceiling still reports itself').toBe(true)
})
