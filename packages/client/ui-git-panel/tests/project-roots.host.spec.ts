/**
 * The repository roots a session's project configures: resolution, the checks
 * that keep a non-repository out of the list, the ceiling, and the two outcomes
 * that are not "no" — a probe that could not answer, and a root no relative
 * selector reaches.
 *
 * The fixtures are real directories (the resolver decides by realpath and a
 * `.git` probe) while the work-tree probe is scripted, so an unanswered git and
 * a directory that is a subdirectory of a repository are both reachable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configuredRoots, projectRootsFor, PROJECT_ROOTS_MAX } from '../src/host/project-roots.ts'
import type { ConfiguredRootsDeps } from '../src/host/project-roots.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { makePrimaryCheckout } from './host-core-support.host.ts'

let tmp: string
let hub: string
let site: string
let inside: string
let plain: string

beforeAll(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-project-roots-')))
  hub = join(tmp, 'hub')
  mkdirSync(hub, { recursive: true })
  site = makePrimaryCheckout(join(tmp, 'site'))
  inside = makePrimaryCheckout(join(hub, 'inside'))
  plain = join(tmp, 'plain')
  mkdirSync(plain, { recursive: true })
  // A directory that is a checkout marker and nothing else: its basename is
  // `.git`, so the resolver must refuse it without asking git.
  mkdirSync(join(tmp, '.git'), { recursive: true })
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** Deps declaring `paths`, over the production filesystem face. */
function depsWith (paths: readonly string[] | null, fs: ConfiguredRootsDeps['fs'] = createFsDeps()): ConfiguredRootsDeps {
  return { fs, projectRoots: async () => paths }
}

/** A work-tree probe answering per directory; anything else is unanswered. */
function toplevel (answers: Readonly<Record<string, string | false | null>>): (dir: string) => Promise<string | false | null> {
  return async dir => answers[dir] ?? null
}

/** The production face with one predicate's paths denied, so the non-missing
 * failure arms are reachable. */
function deniedFs (deny: (path: string) => boolean): ConfiguredRootsDeps['fs'] {
  const real = createFsDeps()
  const denied = (): never => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
  return {
    realpath: async path => deny(path) ? denied() : await real.realpath(path),
    stat: async path => deny(path) ? denied() : await real.stat(path),
  }
}

it('a deployment with no configured-root source lists nothing and answers completely', async () => {
  expect(await configuredRoots({ fs: createFsDeps() }, hub, toplevel({}))).toEqual({ roots: [], answered: true, truncated: false })
})

describe('projectRootsFor: which project a directory belongs to', () => {
  const alphaRoots = [join('/work', 'alpha')]
  const betaRoots = [join('/work', 'beta'), join('/work', 'beta', 'tools')]
  const alpha = { roots: alphaRoots }
  const beta = { roots: betaRoots }

  it('finds the project whose root is the directory itself', () => {
    expect(projectRootsFor(join('/work', 'alpha'), [alpha, beta])).toEqual(alphaRoots)
  })

  it('finds the project declaring a root above the directory', () => {
    // A session in a package directory, or one moved into a checkout, is still
    // working in its project; answering nothing would look like a deployment
    // that configured no repositories at all.
    expect(projectRootsFor(join('/work', 'beta', 'packages', 'api'), [alpha, beta])).toEqual(betaRoots)
  })

  it('lets the nearest declaring root win when projects nest', () => {
    const outerRoots = [join('/work')]
    const innerRoots = [join('/work', 'typescript')]
    const outer = { roots: outerRoots }
    const inner = { roots: innerRoots }
    expect(projectRootsFor(join('/work', 'typescript', 'api'), [outer, inner])).toEqual(innerRoots)
    // Order of the projects decides nothing: the rule is the root, not the scan.
    expect(projectRootsFor(join('/work', 'typescript', 'api'), [inner, outer])).toEqual(innerRoots)
    expect(projectRootsFor(join('/work', 'cobol'), [inner, outer])).toEqual(outerRoots)
  })

  it('matches a root by containment, not by prefix', () => {
    // `alpha-extra` shares the spelling of `alpha`: it is a different tree.
    expect(projectRootsFor(join('/work', 'alpha-extra', 'src'), [alpha])).toBe(undefined)
  })

  it('answers nothing for a directory no project covers', () => {
    expect(projectRootsFor(join('/elsewhere'), [alpha, beta])).toBe(undefined)
    expect(projectRootsFor(join('/work', 'alpha'), [])).toBe(undefined)
  })
})

it('a source that could not answer leaves the list incomplete rather than empty', async () => {
  expect(await configuredRoots(depsWith(null), hub, toplevel({}))).toEqual({ roots: [], answered: false, truncated: false })
})

it('resolves a declared repository outside the cwd to a relative selector', async () => {
  const answer = await configuredRoots(depsWith([site]), hub, toplevel({ [site]: site }))
  expect(answer).toEqual({
    roots: [{ path: '../site', root: site, name: 'site' }],
    answered: true,
    truncated: false,
  })
})

it('keeps the project order and resolves every declared repository', async () => {
  const other = makePrimaryCheckout(join(tmp, 'api'))
  const answer = await configuredRoots(depsWith([site, other]), hub, toplevel({ [site]: site, [other]: other }))
  expect(answer.roots.map(root => root.path)).toEqual(['../site', '../api'])
})

it('drops the declared primary root, which is the cwd the workspace row already speaks for', async () => {
  expect(await configuredRoots(depsWith([hub]), hub, toplevel({}))).toEqual({ roots: [], answered: true, truncated: false })
})

it('drops a declared root inside the cwd, which the scan owns', async () => {
  const answer = await configuredRoots(depsWith([inside]), hub, toplevel({ [inside]: inside }))
  expect(answer).toEqual({ roots: [], answered: true, truncated: false })
})

it('drops a declared directory that no longer exists', async () => {
  expect(await configuredRoots(depsWith([join(tmp, 'gone')]), hub, toplevel({}))).toEqual({ roots: [], answered: true, truncated: false })
})

it('drops a declared directory that is not a checkout', async () => {
  const answer = await configuredRoots(depsWith([plain]), hub, toplevel({ [plain]: plain }))
  expect(answer).toEqual({ roots: [], answered: true, truncated: false })
})

it('drops the `.git` entry itself', async () => {
  expect(await configuredRoots(depsWith([join(tmp, '.git')]), hub, toplevel({}))).toEqual({ roots: [], answered: true, truncated: false })
})

it('drops a directory git answers is no work tree', async () => {
  expect(await configuredRoots(depsWith([site]), hub, toplevel({ [site]: false }))).toEqual({ roots: [], answered: true, truncated: false })
})

it('drops a subdirectory of a repository, whose top is its ancestor', async () => {
  const answer = await configuredRoots(depsWith([site]), hub, toplevel({ [site]: tmp }))
  expect(answer).toEqual({ roots: [], answered: true, truncated: false })
})

it('reports an unanswered work-tree probe as incomplete', async () => {
  expect(await configuredRoots(depsWith([site]), hub, toplevel({ [site]: null }))).toEqual({ roots: [], answered: false, truncated: false })
})

it('reports a realpath that failed for another reason as incomplete', async () => {
  const answer = await configuredRoots(depsWith([site], deniedFs(path => path === site)), hub, toplevel({ [site]: site }))
  expect(answer).toEqual({ roots: [], answered: false, truncated: false })
})

it('reports a `.git` probe that failed for another reason as incomplete', async () => {
  const answer = await configuredRoots(depsWith([site], deniedFs(path => path === join(site, '.git'))), hub, toplevel({ [site]: site }))
  expect(answer).toEqual({ roots: [], answered: false, truncated: false })
})

it('resolves against the cwd spelling when its own realpath fails', async () => {
  // The session directory came from the session header and is used as git's cwd
  // elsewhere, so a realpath that fails here is not a reason to answer nothing.
  const answer = await configuredRoots(depsWith([site], deniedFs(path => path === hub)), hub, toplevel({ [site]: site }))
  expect(answer.roots).toEqual([{ path: '../site', root: site, name: 'site' }])
})

it('caps the declared roots and reports that the list stopped there', async () => {
  const declared = Array.from({ length: PROJECT_ROOTS_MAX + 1 }, (_, index) => join(tmp, 'gone', String(index)))
  expect(await configuredRoots(depsWith(declared), hub, toplevel({}))).toEqual({ roots: [], answered: true, truncated: true })
})

it('keeps a root on another drive listed but unselectable', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('only a win32 host has a cross-drive relative path')
    return
  }
  const answer = await configuredRoots({ fs: { realpath: async path => path, stat: async () => ({}) }, projectRoots: async () => ['D:\\site'] }, 'C:\\hub', toplevel({ 'D:\\site': 'D:\\site' }))
  expect(answer.roots).toEqual([{ path: 'D:/site', root: 'D:\\site', name: 'site', disabled: 'outside' }])
})

it('stops before probing when the request was already cancelled', async () => {
  const controller = new AbortController()
  controller.abort()
  const deps: ConfiguredRootsDeps = { fs: createFsDeps(), projectRoots: async () => [site], signal: controller.signal }
  await expect(configuredRoots(deps, hub, toplevel({ [site]: site }))).rejects.toThrow(/abort/i)
})

it('stops at the next boundary when the request is cancelled mid-probe', async () => {
  const controller = new AbortController()
  const deps: ConfiguredRootsDeps = {
    fs: {
      realpath: async (path) => { controller.abort(); return path },
      stat: async () => ({}),
    },
    projectRoots: async () => [site],
    signal: controller.signal,
  }
  await expect(configuredRoots(deps, hub, toplevel({ [site]: site }))).rejects.toThrow(/abort/i)
})
