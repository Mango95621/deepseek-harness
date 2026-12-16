/**
 * The workspace-resolution seams of `src/host/core.ts` that an ordinary
 * repository layout never reaches: a checkout record the repository only half
 * owns, a probe that answered nothing, a path that cannot be resolved, and the
 * two cache ceilings.
 *
 * Every git answer comes from a scripted runner over real directories, so "git
 * refused the flag", "the record names a directory that is gone" and "the probe
 * never answered" are reachable without a real git and without a filesystem
 * race. The doors decide by realpath, so the directories themselves are real.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import './tmp-ceiling.ts'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG,
  canAddressCheckout,
  gitCommonDir,
  listSessionRepos,
  primaryCheckout,
  readWorktreeInfos,
  resolveWorkspace,
  snapshotForSession,
} from '../src/host/core.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import {
  cancelledResult,
  depsFor,
  makeLinkedCheckout,
  makePrimaryCheckout,
  result,
  stubRunner,
  tableRunner,
  timedOutResult,
  withField,
  writeWorkspaceFile,
  type RunAnswer,
  type TestDeps,
} from './host-core-support.host.ts'
import type { GitRunner } from '../src/host/git.ts'
import type { GitRepoEntry } from '../src/types.ts'
import { failed, succeeded } from './result-helpers.ts'

const SID = 'core-edges'

let tmp: string
/** A plain directory outside every repository. */
let hub: string
/** The repository a case's cwd belongs to. */
let hubrepo: string
/** `hubrepo`'s common git dir, which owns every one of its worktree records. */
let hubrepoGit: string
/** A linked checkout of `hubrepo`, outside the cwd. */
let hubrepoWt: string
/** A subdirectory of `hubrepo`, whose enclosing work-tree top is its parent. */
let sub: string
/** A repository the session's `.code-workspace` file certifies. */
let ext: string
/** A linked checkout of `ext`. */
let extWt: string
/** A directory outside everything, with no `.git` of its own. */
let outside: string
/** A directory whose parent carries no `.git`: `primaryCheckout`'s fallback path. */
let gitdirOnly: string
/** A checkout of `hubrepo` whose realpath is made to fail. */
let ghost: string
/** A checkout of `hubrepo` whose realpath is made to answer elsewhere. */
let alias: string
/** Where `alias` resolves: a directory that is not a checkout. */
let aliasTarget: string
/** A checkout of `hubrepo` whose git dir carries no `HEAD` record. */
let incomplete: string

beforeAll(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-core-edges-')))
  hub = join(tmp, 'hub')
  writeWorkspaceFile(hub, 'lab.code-workspace', [{ path: '../ext' }, { path: '../ext-wt' }])

  hubrepo = makePrimaryCheckout(join(tmp, 'hubrepo'))
  hubrepoGit = join(hubrepo, '.git')
  hubrepoWt = makeLinkedCheckout(join(tmp, 'hubrepo-wt'), hubrepoGit, 'hubrepo-wt')
  sub = join(hubrepo, 'sub')
  mkdirSync(sub, { recursive: true })
  writeWorkspaceFile(sub, 'own.code-workspace', [{ path: hubrepo }])
  // A repository holds a worktree pool once this feature or the panel created
  // one; its presence is what tells the list the repository could hold more.
  mkdirSync(join(hubrepo, '.agents', 'worktrees'), { recursive: true })
  mkdirSync(join(hubrepo, 'project-a', '.git'), { recursive: true })
  mkdirSync(join(hubrepo, 'project-b', '.git'), { recursive: true })
  writeWorkspaceFile(sub, 'sub.code-workspace', [{ path: hubrepo, name: 'Hub repo' }])

  ext = makePrimaryCheckout(join(tmp, 'ext'))
  extWt = makeLinkedCheckout(join(tmp, 'ext-wt'), join(ext, '.git'), 'ext-wt')
  writeWorkspaceFile(sub, 'reach.code-workspace', [{ path: ext }])
  // The pool's presence is what tells the list a repository could hold a
  // checkout this feature created; without it the family probe is one `stat`.
  mkdirSync(join(ext, '.agents', 'worktrees'), { recursive: true })

  outside = join(tmp, 'outside')
  mkdirSync(outside, { recursive: true })
  mkdirSync(join(tmp, 'commonless', 'gitdir'), { recursive: true })
  gitdirOnly = join(tmp, 'commonless', 'gitdir')

  ghost = makeLinkedCheckout(join(tmp, 'ghost'), hubrepoGit, 'ghost')
  alias = makeLinkedCheckout(join(tmp, 'alias'), hubrepoGit, 'alias')
  aliasTarget = join(tmp, 'alias-target')
  mkdirSync(aliasTarget, { recursive: true })
  const incompleteGit = join(hubrepoGit, 'worktrees', 'incomplete')
  mkdirSync(incompleteGit, { recursive: true })
  writeFileSync(join(incompleteGit, 'commondir'), '../..\n')
  incomplete = join(tmp, 'incomplete')
  mkdirSync(incomplete, { recursive: true })
  writeFileSync(join(incomplete, '.git'), `gitdir: ${incompleteGit}\n`)
})

afterAll(() => {
  expect(realpathSync.native(tmp)).toBe(tmp)
  rmSync(tmp, { recursive: true, force: true })
})

/** The filesystem face one case hands the host. */
type SnapshotFs = TestDeps['fs']

/** Deps against `cwd` with every cache the production wiring provides. */
function depsAt (run: GitRunner, cwd: string, extra: Partial<TestDeps> = {}): TestDeps {
  return {
    ...depsFor(run, { cwd }),
    rootCache: new Map(),
    rootNegCache: new Map(),
    worktreeCache: new Map(),
    codeWorkspaceCache: new Map(),
    ...extra,
  }
}

/**
 * The production filesystem face with `realpath` refusing one path.
 * @param refused - the path whose realpath rejects.
 * @returns the filesystem face the host reads through.
 */
function refusingRealpath (refused: string): SnapshotFs {
  const base = createFsDeps()
  return {
    ...base,
    realpath: async (path) => {
      if (path === refused) throw Object.assign(new Error(`gone: ${path}`), { code: 'ENOENT' })
      return base.realpath(path)
    },
  }
}

/**
 * One `git worktree list --porcelain -z` record's NUL-terminated attributes.
 * @param path - the record's work-tree path.
 * @param attributes - extra attribute lines, such as `locked` or `bare`.
 * @returns the attribute list, including the record separator.
 */
function record (path: string, attributes: readonly string[] = []): string[] {
  return [`worktree ${path}`, `HEAD ${'a'.repeat(40)}`, 'branch refs/heads/main', ...attributes, '']
}

/**
 * Join record attribute lists into the porcelain stream git prints.
 * @param records - one attribute list per record.
 * @returns the NUL-separated stream.
 */
function porcelain (...records: readonly (readonly string[])[]): string {
  return records.flat().join('\0')
}

/** `git rev-parse --show-toplevel` answering git's own "not a repository". */
function notRepo (): ReturnType<typeof result> {
  return result(128, '', 'fatal: not a git repository (or any of the parent directories): .git\n')
}

/**
 * The repository rows of a list response.
 * @param list - the list answer to read.
 * @returns the rows, or none when the list was refused.
 */
function rowsOf (list: Awaited<ReturnType<typeof listSessionRepos>>): readonly GitRepoEntry[] {
  return list.ok ? list.value.repos : []
}

/**
 * A runner answering the fixture directories, with per-directory overrides.
 * @param records - what `hubrepo`'s `git worktree list` answers.
 * @param extra - per-cwd answers replacing the defaults.
 * @returns the scripted runner.
 */
function fixtureRunner (records: string, extra: Record<string, Record<string, RunAnswer>> = {}): GitRunner {
  const table: Record<string, Record<string, RunAnswer>> = {
    [hubrepo]: {
      'rev-parse --show-toplevel': result(0, `${hubrepo}\n`),
      'rev-parse --git-common-dir': result(0, `${hubrepoGit}\n`),
      'worktree list --porcelain -z': result(0, records),
    },
    [sub]: { 'rev-parse --show-toplevel': result(0, `${hubrepo}\n`) },
    [hubrepoWt]: { 'rev-parse --show-toplevel': result(0, `${hubrepoWt}\n`) },
    [hub]: { 'rev-parse --show-toplevel': notRepo() },
    [ext]: {
      'rev-parse --show-toplevel': result(0, `${ext}\n`),
      'rev-parse --git-common-dir': result(0, `${join(ext, '.git')}\n`),
      'worktree list --porcelain -z': result(0, porcelain(record(ext), record(extWt, ['branch refs/heads/linked']))),
    },
    [extWt]: { 'rev-parse --show-toplevel': result(0, `${extWt}\n`) },
  }
  for (const [cwd, answers] of Object.entries(extra)) table[cwd] = { ...table[cwd], ...answers }
  return tableRunner(table)
}

/**
 * Seed a worktree cache to its documented ceiling with keys no request asks for.
 * @param deps - the deps whose `worktreeCache` is filled.
 * @returns nothing; the map is mutated in place.
 */
function fillCache (deps: TestDeps): void {
  for (let i = 0; i < 32; i++) {
    deps.worktreeCache?.set(`filler-${i}`, { at: Date.now(), checkouts: [], anchors: [] })
  }
}

describe('the platform-dependent identity key', () => {
  afterEach(() => { vi.restoreAllMocks() })

  for (const platform of ['win32', 'linux'] as const) {
    it(`lists each checkout once with the ${platform} comparison rule`, async () => {
      // The identity key folds case on win32 and not on POSIX, so only one arm
      // runs on any one host; pinning the platform drives the other here.
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
      const run = fixtureRunner(porcelain(record(hubrepo), record(hubrepoWt, ['branch refs/heads/linked'])))
      const rows = rowsOf(await listSessionRepos(depsAt(run, hubrepo), SID, true, 10, 'off'))
      const paths = rows.map(row => row.path)
      expect(paths.filter(path => path === ''), 'the cwd checkout is one row').toHaveLength(1)
      expect(paths.filter(path => path === '../hubrepo-wt'), 'the linked checkout is a row of its own under either rule').toHaveLength(1)
    })
  }
})

describe('primaryCheckout: naming a repository primary work tree', () => {
  it('answers the directory beside the common git dir when it carries a .git entry', async () => {
    const run = stubRunner(() => result(0, `${join(ext, '.git')}\n`))
    expect(await primaryCheckout(depsAt(run, ext), ext)).toBe(ext)
  })

  it('asks git from the common dir when nothing sits beside it', async () => {
    const run = stubRunner(argv => argv.includes('--git-common-dir')
      ? result(0, `${gitdirOnly}\n`)
      : result(0, `${ext}\n`))
    expect(await primaryCheckout(depsAt(run, ext), ext)).toBe(ext)
  })

  it('answers null when git cannot name the primary checkout', async () => {
    const answers: RunAnswer[] = [cancelledResult(), timedOutResult(), result(2, '', 'dubious ownership'), result(0, '\n'), 'reject']
    for (const answer of answers) {
      const run = stubRunner(argv => argv.includes('--git-common-dir') ? result(0, `${gitdirOnly}\n`) : answer)
      expect(await primaryCheckout(depsAt(run, ext), ext), JSON.stringify(answer)).toBeNull()
    }
  })

  it('answers null when the directory beside the common dir cannot be realpath-ed', async () => {
    const run = stubRunner(() => result(0, `${join(ext, '.git')}\n`))
    expect(await primaryCheckout(depsAt(run, ext, { fs: refusingRealpath(ext) }), ext)).toBeNull()
  })

  it('answers null when the named top cannot be realpath-ed', async () => {
    const run = stubRunner(argv => argv.includes('--git-common-dir') ? result(0, `${gitdirOnly}\n`) : result(0, `${ext}\n`))
    expect(await primaryCheckout(depsAt(run, ext, { fs: refusingRealpath(ext) }), ext)).toBeNull()
  })
})

describe('gitCommonDir: the shared git dir', () => {
  it('answers null when git cannot name the common dir', async () => {
    const answers: RunAnswer[] = ['reject', cancelledResult(), timedOutResult(), result(128, ''), result(0, '\n')]
    for (const answer of answers) {
      expect(await gitCommonDir(depsAt(stubRunner(() => answer), ext), ext), JSON.stringify(answer)).toBeNull()
    }
  })

  it('answers null when the named common dir cannot be realpath-ed', async () => {
    const run = stubRunner(() => result(0, '.git\n'))
    expect(await gitCommonDir(depsAt(run, ext, { fs: refusingRealpath(join(ext, '.git')) }), ext)).toBeNull()
  })
})

describe('readWorktreeInfos: the two porcelain spellings', () => {
  it('falls back to the newline form when git refuses -z', async () => {
    const newline = ['worktree ' + ext, `HEAD ${'a'.repeat(40)}`, 'branch refs/heads/main', ''].join('\n')
    const run = stubRunner(argv => argv.includes('-z') ? result(129, '', 'error: unknown switch z') : result(0, newline))
    const infos = await readWorktreeInfos(depsAt(run, ext), ext)
    expect(infos?.map(info => info.path)).toEqual([ext])
  })

  it('answers nothing when neither spelling can be read', async () => {
    const answers: RunAnswer[] = ['reject', cancelledResult(), timedOutResult(), result(128, '', 'dubious ownership'), notRepo()]
    for (const answer of answers) {
      const run = stubRunner(argv => argv.includes('-z') ? result(129, '', 'error: unknown switch z') : answer)
      expect(await readWorktreeInfos(depsAt(run, ext), ext), JSON.stringify(answer)).toBeNull()
    }
  })
})

describe('listSessionRepos: the cwd repository and its family', () => {
  it('labels the checkout the workspace file names and keeps its locked records', async () => {
    const run = fixtureRunner(porcelain(
      record(hubrepo, ['locked']),
      record(join(hubrepo, '.agents', 'worktrees', 'feat'), ['branch refs/heads/feat', 'locked']),
      record(hubrepoWt, ['branch refs/heads/linked']),
    ))
    const rows = rowsOf(await listSessionRepos(depsAt(run, sub), SID, true, 10, 'sub.code-workspace'))
    expect(rows[0]).toMatchObject({ path: '', kind: 'workspace', label: 'Hub repo', locked: true, role: 'main' })
    expect(rows.some(row => row.path !== '' && row.locked === true), 'a locked worktree record stays locked in the list').toBe(true)
  })

  it('lists a family whose records never name the anchor checkout', async () => {
    const run = fixtureRunner(porcelain(record(hubrepoWt, ['branch refs/heads/linked'])))
    const rows = rowsOf(await listSessionRepos(depsAt(run, hubrepo), SID, true, 10, 'off'))
    expect(rows.find(row => row.kind === 'workspace')?.role, 'no record names the cwd checkout').toBeUndefined()
    expect(rows.some(row => row.root === hubrepoWt)).toBe(true)
  })

  it('reads an empty worktree list as a repository without a family', async () => {
    const list = await listSessionRepos(depsAt(fixtureRunner(''), hubrepo), SID, true, 10, 'off')
    const rows = rowsOf(list)
    expect(succeeded(list).value.worktrees).toBe('ok')
    expect(rows.find(row => row.kind === 'workspace')?.branch, 'an empty record set names no branch').toBeUndefined()
    expect(rows.filter(row => row.kind === 'nested')).toHaveLength(2)
  })

  it('keeps the anchor primary when the first record cannot be realpath-ed', async () => {
    const run = fixtureRunner(porcelain(record(hubrepoWt, ['branch refs/heads/linked'])))
    const rows = rowsOf(await listSessionRepos(depsAt(run, hubrepo, { fs: refusingRealpath(hubrepoWt) }), SID, true, 10, 'off'))
    expect(rows.find(row => row.root === hubrepoWt)?.disabled, 'an unresolvable record is stale, not selectable').toBe('stale')
  })

  it('certifies only the checkouts that prove they belong and are complete', async () => {
    const run = fixtureRunner(porcelain(
      record(hubrepo),
      record(join(tmp, 'bare'), ['bare']),
      record(hubrepoWt, ['branch refs/heads/linked']),
      record(ghost, ['branch refs/heads/ghost']),
      record(hubrepoWt, ['branch refs/heads/linked']),
      record(alias, ['branch refs/heads/alias']),
      record(incomplete, ['branch refs/heads/incomplete']),
    ))
    const base = createFsDeps()
    const fs: SnapshotFs = {
      ...base,
      realpath: async (path) => {
        if (path === ghost) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        if (path === alias) return base.realpath(aliasTarget)
        return base.realpath(path)
      },
    }
    const rows = rowsOf(await listSessionRepos(depsAt(run, hubrepo, { fs }), SID, true, 10, 'off'))
    expect(rows.find(row => row.root === hubrepoWt)?.disabled, 'a complete checkout the repository owns stays selectable').toBeUndefined()
    expect(rows.find(row => row.root === incomplete)?.disabled).toBe('uncertified')
    expect(rows.find(row => row.root === aliasTarget)?.disabled).toBe('uncertified')
    expect(rows.find(row => row.root === ghost)?.disabled).toBe('stale')
  })

  it('stops the scan at the ceiling the collected anchors leave', async () => {
    const run = fixtureRunner(porcelain(record(hubrepo)))
    const paths = rowsOf(await listSessionRepos(depsAt(run, hubrepo), SID, true, 2, 'off')).map(row => row.path)
    expect(paths, 'the ceiling leaves room for one scanned repository only').toEqual(['', 'project-a'])
  })

  it('reports cwd-unavailable when the session names no directory', async () => {
    const deps = depsAt(fixtureRunner(''), hubrepo, {
      sessions: { liveCwd: () => undefined, persistedMeta: async () => undefined },
    })
    expect(await listSessionRepos(deps, 'gone', true, 10, 'off')).toEqual({ ok: false, error: { code: 'cwd-unavailable' } })
  })

  it('keeps the raw cwd when it cannot be realpath-ed', async () => {
    const run = fixtureRunner(porcelain(record(hubrepo)))
    const rows = rowsOf(await listSessionRepos(depsAt(run, hubrepo, { fs: refusingRealpath(hubrepo) }), SID, true, 10, 'off'))
    expect(rows[0]?.root).toBe(hubrepo)
  })

  it('reports no recognition when discovery finds no workspace file', async () => {
    const list = succeeded(await listSessionRepos(depsAt(fixtureRunner(''), hubrepo), SID, true, 10, 'auto'))
    expect(list.value.codeWorkspace, 'nothing is configured for this session, so nothing is reported').toBeUndefined()
  })

  it('propagates a workspace-file failure that is not a cancellation', async () => {
    const controller = new AbortController()
    Object.defineProperty(controller.signal, 'throwIfAborted', {
      value: () => { throw new Error('unexpected workspace probe failure') },
    })
    const deps = depsAt(fixtureRunner(''), hub, { signal: controller.signal })
    await expect(listSessionRepos(deps, SID, true, 10, 'auto')).rejects.toThrow('unexpected workspace probe failure')
  })
})

describe('listSessionRepos: the anchor primary probe', () => {
  it('asks git for the primary when the anchor has no readable .git entry', async () => {
    const nested = makePrimaryCheckout(join(hub, 'nested'))
    const base = createFsDeps()
    const fs: SnapshotFs = {
      ...base,
      lstat: async (path) => {
        if (path === join(nested, '.git')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
        return base.lstat(path)
      },
    }
    const run = fixtureRunner('', {
      [nested]: {
        'rev-parse --show-toplevel': result(0, `${nested}\n`),
        'rev-parse --git-common-dir': result(0, '.git\n'),
      },
    })
    const rows = rowsOf(await listSessionRepos(depsAt(run, hub, { fs }), SID, true, 10, 'off'))
    expect(rows.some(row => row.root === nested), 'the nested repository is a row').toBe(true)
  })

  it('asks git for the primary when the anchor itself cannot be realpath-ed', async () => {
    const nested = makePrimaryCheckout(join(hub, 'nested-two'))
    const base = createFsDeps()
    let probed = false
    const fs: SnapshotFs = {
      ...base,
      lstat: async (path) => {
        if (path === join(nested, '.git')) probed = true
        return base.lstat(path)
      },
      // The scan resolves the directory to find it; the family probe then finds
      // it gone — the one order in which an anchor has a `.git` and no realpath.
      realpath: async (path) => {
        if (probed && path === nested) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return base.realpath(path)
      },
    }
    const run = fixtureRunner('', {
      [nested]: {
        'rev-parse --show-toplevel': result(0, `${nested}\n`),
        'rev-parse --git-common-dir': result(0, '.git\n'),
      },
    })
    const rows = rowsOf(await listSessionRepos(depsAt(run, hub, { fs }), SID, true, 10, 'off'))
    expect(rows.some(row => row.root === nested)).toBe(true)
  })
})

describe('resolveWorkspace: certification sets and the refusal verdict', () => {
  it('reads the workspace answer at the raw cwd and replaces a mismatched set', async () => {
    const deps = depsAt(fixtureRunner('', { [hub]: { 'worktree list --porcelain -z': notRepo() } }), hub, {
      fs: refusingRealpath(hub),
    })
    const key = `${hub}\u0000auto`
    deps.worktreeCache?.set(key, { at: Date.now(), checkouts: [], anchors: [extWt, ext] })
    const res = await resolveWorkspace(deps, SID, '../outside', 'auto')
    expect(failed(res).failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
    expect(deps.worktreeCache?.get(key)?.anchors, 'a set built from another allow-list is not reusable').toEqual([ext, extWt])
  })

  it('answers from a certification set whose checkouts still own their git dirs', async () => {
    const deps = depsAt(fixtureRunner('', { [hub]: { 'worktree list --porcelain -z': notRepo() } }), hub)
    const key = `${hub}\u0000ext\u0000auto`
    const cached = {
      at: Date.now(),
      anchors: [ext, extWt],
      checkouts: [{ root: hubrepoWt, gitdir: join(hubrepoGit, 'worktrees', 'hubrepo-wt'), primary: false, commonDir: hubrepoGit }],
    }
    deps.worktreeCache?.set(key, cached)
    const res = await resolveWorkspace(deps, SID, '../hubrepo-wt', 'auto')
    expect(res).toEqual({ ok: true, root: hubrepoWt })
    expect(deps.worktreeCache?.get(key), 'a reusable set answers without a second read').toBe(cached)
  })

  it('drops a certification set whose checkout no longer owns its git dir', async () => {
    const deps = depsAt(fixtureRunner('', { [hub]: { 'worktree list --porcelain -z': notRepo() } }), hub)
    const key = `${hub}\u0000ext\u0000auto`
    deps.worktreeCache?.set(key, {
      at: Date.now(),
      anchors: [ext, extWt],
      checkouts: [{ root: extWt, gitdir: join(tmp, 'never-created'), primary: false, commonDir: join(ext, '.git') }],
    })
    const res = await resolveWorkspace(deps, SID, '../hubrepo-wt', 'auto')
    expect(res.ok).toBe(false)
    expect(deps.worktreeCache?.get(key)?.checkouts.map(entry => entry.root), 'the fresh read replaces the set').toEqual([ext, extWt])
  })

  it('empties the external cache at its ceiling', async () => {
    const deps = depsAt(fixtureRunner('', { [hub]: { 'worktree list --porcelain -z': notRepo() } }), hub)
    fillCache(deps)
    const res = await resolveWorkspace(deps, SID, '../outside', 'auto')
    expect(res.ok).toBe(false)
    expect(deps.worktreeCache?.size, 'the ceiling clears the map instead of growing without end').toBeLessThan(32)
  })

  it('empties the union cache at its ceiling', async () => {
    const deps = depsAt(fixtureRunner(porcelain(record(hubrepo))), hubrepo)
    fillCache(deps)
    const res = await resolveWorkspace(deps, SID, '../outside', 'off')
    expect(res.ok).toBe(false)
    expect(deps.worktreeCache?.size).toBeLessThan(32)
  })

  it('leaves the external half unanswered when a certified root cannot be read', async () => {
    const run = fixtureRunner('', {
      [ext]: { 'worktree list --porcelain -z': 'reject' },
      [hub]: { 'worktree list --porcelain -z': notRepo() },
    })
    const res = await resolveWorkspace(depsAt(run, hub), SID, '../outside', 'auto')
    expect(failed(res).failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
  })

  it('calls a refusal definitive once the cwd is known to own no repository', async () => {
    const deps = depsAt(fixtureRunner('', { [hubrepo]: { 'worktree list --porcelain -z': 'reject' } }), hubrepo)
    deps.rootNegCache?.set(hubrepo, Date.now() + 15_000)
    const res = await resolveWorkspace(deps, SID, '../outside', 'off')
    expect(failed(res).failure.error, 'a remembered "no repository" settles the verdict').toEqual({ code: 'invalid-repo', cwd: hubrepo })
  })

  it('probes git once the remembered "no repository" answer expires', async () => {
    const deps = depsAt(fixtureRunner('', { [hubrepo]: { 'worktree list --porcelain -z': 'reject' } }), hubrepo)
    deps.rootNegCache?.set(hubrepo, Date.now() - 1)
    const res = await resolveWorkspace(deps, SID, '../outside', 'off')
    expect(failed(res).failure.error).toEqual({ code: 'invalid-repo', cwd: hubrepo, unverified: true })
  })

  it('lists a checkout once when both halves of the certified set own it', async () => {
    const records = porcelain(record(hubrepo), record(hubrepoWt, ['branch refs/heads/linked']))
    const run = fixtureRunner(records, {
      [sub]: {
        'rev-parse --git-common-dir': result(0, '../.git\n'),
        'worktree list --porcelain -z': result(0, records),
      },
    })
    const deps = depsAt(run, sub)
    const res = await resolveWorkspace(deps, SID, '../outside', 'own.code-workspace')
    expect(res.ok).toBe(false)
    expect(
      deps.worktreeCache?.get(`${sub}\u0000own.code-workspace`)?.checkouts.map(entry => entry.root),
      'the cwd half and the certified half name the same checkouts',
    ).toEqual([hubrepo, hubrepoWt])
  })

  it('refuses an admitted outward selector whose checkout git cannot place', async () => {
    const run = fixtureRunner(porcelain(record(hubrepo), record(hubrepoWt, ['branch refs/heads/linked'])), {
      [hubrepoWt]: { 'rev-parse --show-toplevel': result(0, '\n') },
    })
    const res = await resolveWorkspace(depsAt(run, hubrepo), SID, '../hubrepo-wt', 'off')
    expect(failed(res).failure.error).toEqual({ code: 'invalid-repo', cwd: hubrepo })
  })

  it('refuses an admitted outward selector git resolves to an ancestor', async () => {
    const run = fixtureRunner(porcelain(record(hubrepo), record(hubrepoWt, ['branch refs/heads/linked'])), {
      [hubrepoWt]: { 'rev-parse --show-toplevel': result(0, `${hubrepo}\n`) },
    })
    const res = await resolveWorkspace(depsAt(run, hubrepo), SID, '../hubrepo-wt', 'off')
    expect(failed(res).failure.error).toEqual({ code: 'invalid-repo', cwd: hubrepo })
  })

  it('answers from the certified set without sampling the requested path', async () => {
    const deps = depsAt(fixtureRunner(''), sub, { fs: refusingRealpath(hubrepoWt) })
    const key = `${sub}\u0000ext\u0000reach.code-workspace`
    deps.worktreeCache?.set(key, {
      at: Date.now(),
      anchors: [ext],
      checkouts: [{ root: hubrepoWt, gitdir: join(hubrepoGit, 'worktrees', 'hubrepo-wt'), primary: false, commonDir: hubrepoGit }],
    })
    expect(await canAddressCheckout(deps, sub, 'reach.code-workspace', hubrepoWt)).toBe(true)
  })
})

describe('canAddressCheckout: whether a proposed checkout is reachable', () => {
  it('treats a path inside the cwd as reachable without a git answer', async () => {
    const deps = depsAt(fixtureRunner(''), sub, { fs: refusingRealpath(sub) })
    expect(await canAddressCheckout(deps, sub, 'off', sub)).toBe(true)
  })
})

describe('snapshotForSession: degraded answers', () => {
  it('probes the filesystem for a .git when git is not installed', async () => {
    const deps = depsAt(stubRunner(() => 'reject'), hubrepo, { fs: refusingRealpath(hubrepo) })
    const res = await snapshotForSession(deps, DEFAULT_CONFIG, SID)
    expect(failed(res).error).toMatchObject({ code: 'git-unavailable', isGitRepo: true })
  })

  it('samples a repository whose every probe answered nothing', async () => {
    const run = tableRunner({
      [hubrepo]: {
        'rev-parse --show-toplevel': result(0, `${hubrepo}\n`),
        'symbolic-ref --quiet --short HEAD': result(0, '\n'),
        'rev-parse --short HEAD': result(0, '\n'),
        'rev-parse --git-dir --git-common-dir': result(0, '\n'),
        'status --porcelain=v1 -z --untracked-files=all': result(0, ''),
        'rev-list --count --left-right @{upstream}...HEAD': result(128, '', 'fatal: no upstream'),
        'log -1 --format=%H%x1f%h%x1f%s%x1f%an%x1f%aI': result(128, '', 'fatal: no commits'),
        'diff --numstat': result(2, '', 'dubious ownership'),
        'diff --numstat --cached': result(2, '', 'dubious ownership'),
        'remote -v': result(2, '', 'dubious ownership'),
      },
    })
    const value = succeeded(await snapshotForSession(depsAt(run, hubrepo), DEFAULT_CONFIG, SID)).value
    expect(value.branch).toBeNull()
    expect(value.head).toBeNull()
    expect(value.checkoutRole, 'an unanswered git-dir probe leaves the role unknown').toBeUndefined()
    expect(value.remote).toBeNull()
    expect(value.pushRemotes).toBeUndefined()
    expect(value.stats.insertions).toBe(0)
    expect(value.stats.deletions).toBe(0)
  })

  it('keeps the sampled list when the follow-up probes answer nothing', async () => {
    const status = '?? dir/nested.txt\0?? top.txt\0'
    const run = stubRunner((argv) => {
      const command = argv.slice(1).join(' ')
      if (command === 'rev-parse --show-toplevel') return result(0, `${hubrepo}\n`)
      if (command === 'status --porcelain=v1 -z --untracked-files=all') return result(0, status)
      if (command.startsWith('diff --numstat --no-index')) return 'reject'
      return result(128, '', 'unavailable')
    })
    const value = succeeded(await snapshotForSession(depsAt(run, hubrepo), { ...DEFAULT_CONFIG, maxChanges: 1 }, SID)).value
    expect(value.truncated).toBe(true)
    expect(value.changes).toHaveLength(1)
    expect(value.stats.untracked, 'the counts stay exact although the list is clipped').toBe(2)
    expect(value.stats.insertions, 'a line-count probe that never ran adds nothing').toBe(0)
    // The collapse fallback above never answered either, so the untracked
    // entries stayed file-level and this fan-out is the only line-count pass:
    // its missing probes must not read as a complete total.
    expect(value.stats.partial, 'the lines could not be read, so the stats are a lower bound').toBe(true)
  })

  it('reports a clipped status stream as the truncation reason', async () => {
    const run = stubRunner((argv) => {
      const command = argv.slice(1).join(' ')
      if (command === 'rev-parse --show-toplevel') return result(0, `${hubrepo}\n`)
      if (command === 'status --porcelain=v1 -z --untracked-files=all') return withField(result(0, ' M a.txt\0'), { stdoutLossy: true })
      return result(128, '', 'unavailable')
    })
    const value = succeeded(await snapshotForSession(depsAt(run, hubrepo), DEFAULT_CONFIG, SID)).value
    expect(value.truncated).toBe(true)
    expect(value.truncatedReason, 'the stream itself was clipped, not the list capped').toBe('lossy')
  })

  it('publishes the alias a case-insensitive filesystem shows for a changed path', async () => {
    writeFileSync(join(hubrepo, 'README.md'), 'hello\n')
    const fold = new Map([[join(hubrepo, 'readme.md'), join(hubrepo, 'README.md')]])
    const base = createFsDeps()
    // The host filesystem decides whether a case-differing spelling resolves at
    // all; folding it here is what makes this reachable on every platform.
    const fs: SnapshotFs = {
      ...base,
      realpath: async path => fold.get(path) ?? base.realpath(path),
      lstat: async path => base.lstat(fold.get(path) ?? path),
    }
    const run = stubRunner((argv) => {
      const command = argv.slice(1).join(' ')
      if (command === 'rev-parse --show-toplevel') return result(0, `${hubrepo}\n`)
      if (command === 'status --porcelain=v1 -z --untracked-files=all') return result(0, ' M readme.md\0')
      return result(128, '', 'unavailable')
    })
    const value = succeeded(await snapshotForSession(depsAt(run, hubrepo, { fs }), DEFAULT_CONFIG, SID)).value
    expect(value.worktreePathAliases).toEqual([{ gitPath: 'readme.md', worktreePath: 'README.md' }])
  })

  it('reports a spawn failure that carried no Error', async () => {
    const run: GitRunner = { run: () => Promise.reject('git could not be started') }
    const res = await resolveWorkspace(depsAt(run, hubrepo), SID)
    expect(failed(res).failure.error).toMatchObject({ code: 'git-unavailable', detail: 'git could not be started' })
  })
})
