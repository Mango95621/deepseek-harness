/**
 * Workspace resolution: the three doors out of the cwd, the two caches that
 * remember an answer, and the refusal classification the client reads to decide
 * whether a remembered pick may be forgotten.
 *
 * The fixtures are real directories (the doors decide by realpath), while every
 * git answer comes from a scripted runner, so an unreadable repository, a
 * cancelled probe and a git that is not installed are all reachable without a
 * real git.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canAddressCheckout, listSessionRepos, resolveBrowseRoot, resolveWorkspace, sessionExternalRoots } from '../src/host/core.ts'
import { PROJECT_ROOTS_MAX } from '../src/host/project-roots.ts'
import {
  makeLinkedCheckout,
  makePrimaryCheckout,
  result,
  tableRunner,
  writeWorkspaceFile,
  type RecordingRunner,
  type TestDeps,
} from './host-core-support.host.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'

let tmp: string
let hub: string
let nested: string
let ext: string
let wt: string
let plainout: string
let hubrepo: string
let hubrepoWt: string

beforeAll(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-core-workspace-')))
  hub = join(tmp, 'hub')
  nested = makePrimaryCheckout(join(hub, 'nested'))
  ext = makePrimaryCheckout(join(tmp, 'ext'))
  wt = makeLinkedCheckout(join(tmp, 'wt'), join(ext, '.git'), 'wt')
  plainout = join(tmp, 'plainout')
  mkdirSync(plainout, { recursive: true })
  hubrepo = makePrimaryCheckout(join(tmp, 'hubrepo'))
  hubrepoWt = makeLinkedCheckout(join(tmp, 'hubrepo-wt'), join(hubrepo, '.git'), 'hubrepo-wt')
  writeWorkspaceFile(hub, 'lab.code-workspace', [{ path: '../ext' }, { path: '../wt' }])
})
afterAll(() => {
  expect(realpathSync.native(tmp)).toBe(tmp)
  rmSync(tmp, { recursive: true, force: true })
})

/** The porcelain record set listing `hubrepo` and its linked worktree. */
function twoCheckoutRecords (): string {
  const fields = [
    `worktree ${hubrepo}`, 'HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'branch refs/heads/main', '',
    `worktree ${hubrepoWt}`, 'HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'branch refs/heads/linked', '',
  ]
  return fields.join('\0')
}

/** `git rev-parse --show-toplevel` answering git's own "not a repository". */
function notRepo (): ReturnType<typeof result> {
  return result(128, '', 'fatal: not a git repository (or any of the parent directories): .git\n')
}

/** A runner whose `git worktree list` reports the two-checkout hubrepo family. */
function familyRunner (overrides: Record<string, Record<string, ReturnType<typeof result>>> = {}): RecordingRunner {
  return tableRunner({
    [hubrepo]: {
      'rev-parse --show-toplevel': result(0, `${hubrepo}\n`),
      'rev-parse --git-common-dir': result(0, '.git\n'),
      'worktree list --porcelain -z': result(0, twoCheckoutRecords()),
      ...overrides[hubrepo],
    },
    [hubrepoWt]: {
      'rev-parse --show-toplevel': result(0, `${hubrepoWt}\n`),
      ...overrides[hubrepoWt],
    },
    [hub]: { 'rev-parse --show-toplevel': notRepo(), ...overrides[hub] },
    [nested]: { 'rev-parse --show-toplevel': result(0, `${nested}\n`), ...overrides[nested] },
    [ext]: { 'rev-parse --show-toplevel': result(0, `${ext}\n`), ...overrides[ext] },
    [wt]: { 'rev-parse --show-toplevel': result(0, `${wt}\n`), ...overrides[wt] },
  })
}

/** Deps against `cwd` with the caches the cases seed, plus the session lookups. */
function depsAt (run: RecordingRunner, cwd: string, extra: Partial<TestDeps> = {}): TestDeps {
  return {
    run,
    fs: createFsDeps(),
    sessions: { liveCwd: () => cwd, persistedMeta: async () => undefined },
    rootCache: new Map(),
    rootNegCache: new Map(),
    worktreeCache: new Map(),
    codeWorkspaceCache: new Map(),
    ...extra,
  }
}

describe('resolveWorkspace: the default selector', () => {
  it('reports the cwd is not a repository and remembers the negative answer', async () => {
    const deps = depsAt(familyRunner(), hub)
    const res = await resolveWorkspace(deps, 's')
    expect(res).toEqual({ ok: false, failure: { ok: false, error: { code: 'not-a-git-repo', cwd: hub } } })
    expect(deps.rootNegCache?.has(hub)).toBe(true)
  })

  it('works without either cache wired up', async () => {
    const bare = { run: familyRunner(), fs: createFsDeps(), sessions: { liveCwd: () => hub, persistedMeta: async () => undefined } }
    const denied = await resolveWorkspace(bare, 's')
    expect(denied.ok).toBe(false)
    const ok = await resolveWorkspace({ ...bare, sessions: { liveCwd: () => ext, persistedMeta: async () => undefined } }, 's')
    expect(ok).toEqual({ ok: true, root: ext })
  })

  it('answers the cached root while its realpath is unchanged and drops it otherwise', async () => {
    const deps = depsAt(familyRunner(), ext)
    deps.rootCache?.set(ext, ext)
    expect(await resolveWorkspace(deps, 's')).toEqual({ ok: true, root: ext })
    // The cached path no longer resolves to itself, so resolution re-runs.
    deps.rootCache?.set(ext, join(ext, 'moved-away'))
    expect(await resolveWorkspace(deps, 's')).toEqual({ ok: true, root: ext })
    expect(deps.rootCache?.get(ext)).toBe(ext)
  })

  it('answers a live negative cache entry without spawning git', async () => {
    const runner = familyRunner()
    const deps = depsAt(runner, hub)
    deps.rootNegCache?.set(hub, Date.now() + 15_000)
    const res = await resolveWorkspace(deps, 's')
    expect(res.ok).toBe(false)
    expect(runner.calls.length, 'a cached refusal spawns nothing').toBe(0)
  })

  it('re-probes once an expired negative cache entry is dropped', async () => {
    const deps = depsAt(familyRunner({ [ext]: { 'rev-parse --show-toplevel': result(0, `${ext}\n`) } }), ext)
    deps.rootNegCache?.set(ext, Date.now() - 1)
    expect(await resolveWorkspace(deps, 's')).toEqual({ ok: true, root: ext })
    expect(deps.rootNegCache?.has(ext)).toBe(false)
  })
})

describe('resolveWorkspace: nested and outward selectors', () => {
  it('resolves a nested repository through containment and caches the root', async () => {
    const deps = depsAt(familyRunner(), hub)
    expect(await resolveWorkspace(deps, 's', 'nested')).toEqual({ ok: true, root: nested })
    expect(deps.rootCache?.get(`${hub}\u0000nested`)).toBe(nested)
  })

  it('remembers an inward selector refusal in the negative cache', async () => {
    const runner = familyRunner()
    const deps = depsAt(runner, hub)
    deps.rootNegCache?.set(`${hub}\u0000nested`, Date.now() + 15_000)
    const res = await resolveWorkspace(deps, 's', 'nested')
    expect(res).toEqual({ ok: false, failure: { ok: false, error: { code: 'invalid-repo', cwd: hub } } })
    expect(runner.calls.length).toBe(0)
  })

  it('resolves a root the workspace file certifies and never caches it', async () => {
    const deps = depsAt(familyRunner(), hub)
    deps.rootCache?.set(`${hub}\u0000../ext`, ext)
    deps.rootNegCache?.set(`${hub}\u0000../ext`, Date.now() + 15_000)
    const res = await resolveWorkspace(deps, 's', '../ext', 'auto')
    expect(res).toEqual({ ok: true, root: ext })
    expect(deps.rootCache?.has(`${hub}\u0000../ext`), 'an editable allow-list must not be cached').toBe(true)
    expect(deps.rootNegCache?.has(`${hub}\u0000../ext`), 'a cached root is never consulted for outward selectors').toBe(true)
  })

  it('certifies a linked checkout of the cwd repository through the worktree records', async () => {
    const deps = depsAt(familyRunner(), hubrepo)
    const res = await resolveWorkspace(deps, 's', '../hubrepo-wt', 'off')
    expect(res).toEqual({ ok: true, root: hubrepoWt })
    expect(deps.worktreeCache?.size).toBe(1)
  })

  it('re-reads the records fresh when a cached certification set refuses the selector', async () => {
    const key = `${hubrepo}\u0000off`
    const deps = depsAt(familyRunner(), hubrepo)
    deps.worktreeCache?.set(key, { at: Date.now(), checkouts: [], anchors: [] })
    const res = await resolveWorkspace(deps, 's', '../hubrepo-wt', 'off')
    expect(res).toEqual({ ok: true, root: hubrepoWt })
    expect(deps.worktreeCache?.get(key)?.checkouts.map(entry => entry.root), 'the fresh read replaces the stale set')
      .toEqual([hubrepo, hubrepoWt])
  })

  it('drops a cached set whose checkouts no longer own their .git entry', async () => {
    const key = `${hubrepo}\u0000off`
    const stale = {
      at: Date.now(),
      anchors: [],
      checkouts: [{ root: plainout, gitdir: join(plainout, '.git'), primary: true, commonDir: join(hubrepo, '.git') }],
    }
    const deps = depsAt(familyRunner(), hubrepo)
    deps.worktreeCache?.set(key, stale)
    const res = await resolveWorkspace(deps, 's', '../hubrepo-wt', 'off')
    expect(res).toEqual({ ok: true, root: hubrepoWt })
    expect(deps.worktreeCache?.get(key)?.checkouts.map(entry => entry.root)).toEqual([hubrepo, hubrepoWt])
  })

  it('ignores a cached set built from a different workspace allow-list', async () => {
    const key = `${hub}\u0000auto`
    const deps = depsAt(familyRunner(), hub)
    deps.worktreeCache?.set(key, {
      at: Date.now(),
      anchors: ['/somewhere/else'],
      checkouts: [{ root: plainout, gitdir: join(plainout, '.git'), primary: true, commonDir: join(hubrepo, '.git') }],
    })
    const res = await resolveWorkspace(deps, 's', '../ext', 'auto')
    expect(res).toEqual({ ok: true, root: ext })
  })

  it('refuses an outward selector that no door admits', async () => {
    const deps = depsAt(familyRunner(), hub)
    const res = await resolveWorkspace(deps, 's', '../plainout', 'auto')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
    expect(deps.rootNegCache?.has(`${hub}\u0000../plainout`), 'an outward refusal is never cached').toBe(false)
  })

  it('calls a refusal unverified while the workspace allow-list is unknown', async () => {
    const deps = depsAt(familyRunner(), hub)
    const res = await resolveWorkspace(deps, 's', '../plainout', 'ghost.code-workspace')
    expect(res.ok).toBe(false)
    const error = res.ok ? undefined : res.failure.error
    expect(error).toEqual({ code: 'invalid-repo', cwd: hub, unverified: true })
  })

  it('calls a refusal unverified when the selector cannot be read at all', async () => {
    const base = createFsDeps()
    const unreadable = join(tmp, 'secret')
    mkdirSync(unreadable, { recursive: true })
    const deps = depsAt(familyRunner(), hub, {
      fs: { ...base, realpath: async (path) => {
        if (path === unreadable) throw Object.assign(new Error('denied'), { code: 'EACCES' })
        return base.realpath(path)
      } },
    })
    const res = await resolveWorkspace(deps, 's', '../secret', 'auto')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub, unverified: true })
  })

  it('calls a selector that resolves back inside the cwd definitive', async () => {
    const deps = depsAt(familyRunner(), hub)
    const res = await resolveWorkspace(deps, 's', '../hub', 'auto')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
  })

  it('calls a refusal definitive when the cwd owns no repository records', async () => {
    // `git worktree list` answers "not a repository" for the cwd, which settles
    // the certified door instead of leaving it unanswered.
    const runner = tableRunner({
      [hub]: {
        'rev-parse --show-toplevel': notRepo(),
        'worktree list --porcelain -z': notRepo(),
      },
      [ext]: { 'rev-parse --show-toplevel': result(0, `${ext}\n`) },
      [wt]: { 'rev-parse --show-toplevel': result(0, `${wt}\n`) },
    })
    const deps = depsAt(runner, hub)
    deps.rootNegCache?.set(hub, Date.now() + 15_000)
    const res = await resolveWorkspace(deps, 's', '../plainout', 'auto')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
  })

  it('leaves a refusal unverified when the certified door never answered', async () => {
    const runner = tableRunner({
      [hubrepo]: {
        'rev-parse --show-toplevel': result(0, `${hubrepo}\n`),
        'worktree list --porcelain -z': 'reject',
      },
    })
    const deps = depsAt(runner, hubrepo)
    const res = await resolveWorkspace(deps, 's', '../plainout', 'off')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hubrepo, unverified: true })
  })
})

describe('resolveWorkspace: the session project as a source of roots', () => {
  it('admits a root the project configures with no workspace file involved', async () => {
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => ({ roots: [ext] }) })
    expect(await resolveWorkspace(deps, 's', '../ext', 'off')).toEqual({ ok: true, root: ext })
  })

  it('refuses a directory the project does not declare', async () => {
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => ({ roots: [ext] }) })
    const res = await resolveWorkspace(deps, 's', '../plainout', 'off')
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
  })

  it('calls a refusal unverified while the configured roots could not be read', async () => {
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => null })
    const res = await resolveWorkspace(deps, 's', '../plainout', 'off')
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub, unverified: true })
  })

  it('reaches the primary of a configured checkout before its pool exists', async () => {
    // A project may declare a linked checkout; its primary is then addressable
    // even though the pool (and so the certified set built from it) does not
    // exist yet. Without the project nothing names that repository.
    const runner = (): RecordingRunner => familyRunner({ [hubrepoWt]: { 'rev-parse --git-common-dir': result(0, `${join(hubrepo, '.git')}\n`) } })
    const declared = depsAt(runner(), hub, { projectRoots: async () => ({ roots: [hubrepoWt] }) })
    expect(await canAddressCheckout(declared, hub, 'off', hubrepo)).toBe(true)
    expect(await canAddressCheckout(declared, hub, 'off', plainout)).toBe(false)
    expect(await canAddressCheckout(depsAt(runner(), hub), hub, 'off', hubrepo)).toBe(false)
  })

  it('lists the configured root as an external row the project certified', async () => {
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => ({ roots: [ext] }) })
    const listed = await listSessionRepos(deps, 's', true, undefined, 'off')
    expect(listed.ok).toBe(true)
    const rows = listed.ok ? listed.value.repos : []
    expect(rows.map(row => [row.path, row.kind])).toEqual([['nested', 'nested'], ['../ext', 'external']])
    expect(rows[1]?.certifiedBy, 'the row says which configuration put it there').toBe('project')
    expect(rows[1]?.disabled).toBe(undefined)
  })

  it('reports the configured roots as unknown when their source could not be read', async () => {
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => null })
    const listed = await listSessionRepos(deps, 's', true, undefined, 'off')
    expect(listed.ok).toBe(true)
    expect(listed.ok ? listed.value.worktrees : undefined, 'a repository may exist that this list does not carry').toBe('failed')
    expect(listed.ok ? listed.value.rootsTruncated : undefined).toBe(undefined)
  })

  it('reports more configured roots than the list carries', async () => {
    const declared = Array.from({ length: PROJECT_ROOTS_MAX + 1 }, (_, index) => join(tmp, 'absent', String(index)))
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => ({ roots: declared }) })
    const listed = await listSessionRepos(deps, 's', true, undefined, 'off')
    expect(listed.ok).toBe(true)
    expect(listed.ok ? listed.value.rootsTruncated : undefined, 'a ceiling, not a failed probe').toBe(true)
    expect(listed.ok ? listed.value.worktrees : undefined).toBe('ok')
  })

  it('reports a cancelled root probe as cancelled on both endpoints', async () => {
    const controller = new AbortController()
    controller.abort()
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => ({ roots: [ext] }), signal: controller.signal })
    const resolved = await resolveWorkspace(deps, 's', '../ext', 'off')
    expect(resolved).toEqual({ ok: false, failure: { ok: false, error: { code: 'cancelled' } } })
    expect(await listSessionRepos(deps, 's', true, undefined, 'off')).toEqual({ ok: false, error: { code: 'cancelled' } })
  })

  it('propagates a root-probe failure that is not a cancellation', async () => {
    const controller = new AbortController()
    Object.defineProperty(controller.signal, 'throwIfAborted', {
      value: () => { throw new Error('unexpected probe failure') },
    })
    const deps = depsAt(familyRunner(), hub, { projectRoots: async () => ({ roots: [ext] }), signal: controller.signal })
    await expect(resolveWorkspace(deps, 's', '../ext', 'off')).rejects.toThrow('unexpected probe failure')
  })
})

describe('resolveWorkspace: failures at the top-level probe', () => {
  it('reports git-unavailable with the cwd when the spawn itself failed', async () => {
    const runner = tableRunner({ [hub]: { 'rev-parse --show-toplevel': 'reject' } })
    const res = await resolveWorkspace(depsAt(runner, hub), 's')
    expect(res.ok).toBe(false)
    const error = res.ok ? undefined : res.failure.error
    expect(error).toMatchObject({ code: 'git-unavailable', cwd: hub })
    expect(error?.code === 'git-unavailable' ? error.detail : '').toContain('spawn failed')
  })

  it('reports a cancelled probe as cancelled and a stalled one as timeout', async () => {
    const cancelled = tableRunner({ [hub]: { 'rev-parse --show-toplevel': { exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true, stdoutLossy: false } } })
    expect(await resolveWorkspace(depsAt(cancelled, hub), 's'))
      .toEqual({ ok: false, failure: { ok: false, error: { code: 'cancelled' } } })
    const stalled = tableRunner({ [hub]: { 'rev-parse --show-toplevel': { exitCode: null, stdout: '', stderr: '', timedOut: true, cancelled: false, stdoutLossy: false } } })
    expect(await resolveWorkspace(depsAt(stalled, hub), 's'))
      .toEqual({ ok: false, failure: { ok: false, error: { code: 'timeout' } } })
  })

  it('keeps the raw path when the answer cannot be realpath-ed', async () => {
    const answer = join(tmp, 'vanishing')
    const base = createFsDeps()
    const deps = depsAt(tableRunner({ [ext]: { 'rev-parse --show-toplevel': result(0, `${answer}\n`) } }), ext, {
      fs: { ...base, realpath: async (path) => {
        if (path === answer) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return base.realpath(path)
      } },
    })
    expect(await resolveWorkspace(deps, 's')).toEqual({ ok: true, root: answer })
  })

  it('refuses an inward selector that git resolves to an ancestor', async () => {
    const deps = depsAt(familyRunner({ [nested]: { 'rev-parse --show-toplevel': result(0, `${hub}\n`) } }), hub)
    const res = await resolveWorkspace(deps, 's', 'nested')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
    expect(deps.rootNegCache?.has(`${hub}\u0000nested`)).toBe(true)
  })

  it('refuses an inward selector git could not place, and remembers it', async () => {
    const deps = depsAt(familyRunner({ [nested]: { 'rev-parse --show-toplevel': result(128, '') } }), hub)
    const res = await resolveWorkspace(deps, 's', 'nested')
    expect(res.ok).toBe(false)
    expect(res.ok ? undefined : res.failure.error).toEqual({ code: 'invalid-repo', cwd: hub })
    expect(deps.rootNegCache?.has(`${hub}\u0000nested`)).toBe(true)
  })

  it('reports cancellation instead of an empty list when the workspace scan aborts', async () => {
    const controller = new AbortController()
    controller.abort()
    const deps = depsAt(familyRunner(), hub, { signal: controller.signal })
    const res = await resolveWorkspace(deps, 's', '../ext', 'auto')
    expect(res).toEqual({ ok: false, failure: { ok: false, error: { code: 'cancelled' } } })
  })

  it('propagates a scan failure that is not a cancellation', async () => {
    const controller = new AbortController()
    Object.defineProperty(controller.signal, 'throwIfAborted', {
      value: () => { throw new Error('unexpected probe failure') },
    })
    const deps = depsAt(familyRunner(), hub, { signal: controller.signal })
    await expect(resolveWorkspace(deps, 's', '../ext', 'auto')).rejects.toThrow('unexpected probe failure')
  })
})

describe('sessionExternalRoots', () => {
  const scanAt = async (run: RecordingRunner, setting: string, cwd = hub): Promise<Awaited<ReturnType<typeof sessionExternalRoots>>> => {
    const deps = depsAt(run, cwd)
    return await sessionExternalRoots(deps, cwd, setting)
  }

  it('certifies the folders a workspace file names', async () => {
    const scanned = await scanAt(familyRunner(), 'auto')
    expect(scanned.state).toBe('applied')
    expect(scanned.roots.map(root => root.root).sort()).toEqual([ext, wt].sort())
  })

  it('drops a folder git answers owns no work tree, without calling it unanswered', async () => {
    const runner = tableRunner({
      [hub]: { 'rev-parse --show-toplevel': notRepo() },
      [ext]: { 'rev-parse --show-toplevel': notRepo() },
      [wt]: { 'rev-parse --show-toplevel': result(0, `${wt}\n`) },
    })
    const scanned = await scanAt(runner, 'auto')
    expect(scanned.roots.map(root => root.root)).toEqual([wt])
    expect(scanned.partial).toBeUndefined()
  })

  it('marks the scan partial when a folder probe could not answer', async () => {
    const hanging = { exitCode: null, stdout: '', stderr: '', timedOut: true, cancelled: false, stdoutLossy: false }
    const runner = tableRunner({
      [hub]: { 'rev-parse --show-toplevel': notRepo() },
      [ext]: { 'rev-parse --show-toplevel': hanging },
      [wt]: { 'rev-parse --show-toplevel': result(0, `${wt}\n`) },
    })
    const scanned = await scanAt(runner, 'auto')
    expect(scanned.roots.map(root => root.root)).toEqual([wt])
    expect(scanned.partial).toBe(true)
  })

  it('marks the scan partial when the toplevel realpath cannot be taken', async () => {
    const alias = join(tmp, 'ext-alias')
    const base = createFsDeps()
    const deps = depsAt(familyRunner({ [ext]: { 'rev-parse --show-toplevel': result(0, `${alias}\n`) } }), hub, {
      fs: { ...base, realpath: async (path) => {
        if (path === alias) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return base.realpath(path)
      } },
    })
    const scanned = await sessionExternalRoots(deps, hub, 'auto')
    expect(scanned.roots.map(root => root.root)).toEqual([wt])
    expect(scanned.partial).toBe(true)
  })
})

describe('resolveBrowseRoot', () => {
  it('answers the resolved root and marks it a repository', async () => {
    expect(await resolveBrowseRoot(depsAt(familyRunner(), ext), 's')).toEqual({ ok: true, root: ext, isGitRepo: true })
    expect(await resolveBrowseRoot(depsAt(familyRunner(), hub), 's', 'nested', 'off')).toEqual({ ok: true, root: nested, isGitRepo: true })
  })

  it('reports an unresolvable selector instead of browsing something else', async () => {
    const deps = depsAt(familyRunner(), hub)
    const denied = await resolveBrowseRoot(deps, 's', '../plainout', 'off')
    expect(denied).toEqual({ ok: false, error: { code: 'invalid-repo' } })
  })

  it('browses the cwd when the cwd is not a repository', async () => {
    const deps = depsAt(familyRunner(), hub)
    expect(await resolveBrowseRoot(deps, 's')).toEqual({ ok: true, root: hub, isGitRepo: false })
  })

  it('browses the cwd when git is not installed, keeping the failure detail', async () => {
    const runner = tableRunner({ [hub]: { 'rev-parse --show-toplevel': 'reject' } })
    const deps = depsAt(runner, hub)
    expect(await resolveBrowseRoot(deps, 's')).toEqual({ ok: true, root: hub, isGitRepo: false })
  })

  it('reports git-error when even the cwd cannot be read', async () => {
    const base = createFsDeps()
    const deps = depsAt(familyRunner(), hub, {
      fs: { ...base, realpath: async (path) => {
        if (path === hub) throw Object.assign(new Error('denied'), { code: 'EACCES' })
        return base.realpath(path)
      } },
    })
    expect(await resolveBrowseRoot(deps, 's')).toEqual({ ok: false, error: { code: 'git-error' } })
  })

  it('refuses an outward selector when no door can answer it', async () => {
    const deps = depsAt(constantRunnerRejecting(), hub)
    const res = await resolveBrowseRoot(deps, 's', '../ext', 'auto')
    expect(res).toEqual({ ok: false, error: { code: 'invalid-repo' } })
  })

  it('reports the unresolved session as cwd-unavailable', async () => {
    const deps = depsAt(familyRunner(), hub, {
      sessions: { liveCwd: () => undefined, persistedMeta: async () => undefined },
    })
    expect(await resolveBrowseRoot(deps, 'gone')).toEqual({ ok: false, error: { code: 'cwd-unavailable' } })
  })
})

/** A runner that refuses every spawn, for the "git not installed" paths. */
function constantRunnerRejecting (): RecordingRunner {
  return tableRunner({}, () => 'reject')
}
