/**
 * The repository row's and the pill's menus: pure builders, asserted without
 * React. Composition, order, gating (remote / no remote, detached HEAD) and the
 * fetch entry's run wiring are what these pin down; the reveal/copy group is
 * the platform's (menu-panel.test.mjs covers the target it is asked with).
 */
import { expect, it } from 'vitest'

import type { GitKey } from '../src/client/locales.ts'
import type { MenuEnv } from '../src/client/menu-actions.ts'
import type { ContextMenusService, MenuAction } from '../src/client/menu-types.ts'
import type { MenuIdentity } from '../src/client/menu-owners.ts'
import { repoRowMenuActions, pillMenuActions } from '../src/client/testkit.ts'

/** One toast the menu raised through the stand-in service. */
interface Notice {
  readonly text: string
  readonly success: boolean | undefined
}

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  if (params === undefined) return key
  return key + '?' + Object.entries(params).map(([k, v]) => `${k}=${v}`).join('&')
}

/** The translate, toast and Git facts the builders reach; the toast is what the
 * cases observe. */
function env (): { notices: Notice[]; face: MenuEnv } {
  const notices: Notice[] = []
  const menus: ContextMenusService = {
    register: () => () => {},
    resolve: () => { throw new Error('the menu stand-in resolves no target') },
    notify: (text, success) => { notices.push({ text, success }) },
    close: () => {},
  }
  return {
    notices,
    face: {
      t,
      menus,
      facts: { isGit: true, revDiff: false, pathHistory: false },
      writeClipboard: async () => true,
    },
  }
}

/** The captured identity every target here shares; each case names its own
 * repository. */
const identity: Omit<MenuIdentity, 'repo'> = { sessionId: 's', owner: 'p' }
const PLATFORM: MenuAction[] = [
  { id: 'open-in-app.directory/reveal', label: 'reveal' },
  { id: 'open-in-app.directory/copyPath', label: 'copyPath' },
]

it('a repository row keeps the platform group and adds the remote check', () => {
  const { face, notices } = env()
  const fetches: string[] = []
  const actions = repoRowMenuActions(
    { ...identity, repo: 'apps/cli', root: '/work/apps/cli' },
    face, PLATFORM, { fetch: tag => fetches.push(tag) }, { canFetch: true },
  )
  expect(actions.map(a => a.id)).toEqual([
    'open-in-app.directory/reveal', 'open-in-app.directory/copyPath', 'fetch-remote',
  ])
  void actions[2]!.run!()
  expect(fetches).toEqual(['apps/cli'])
  expect(notices).toEqual([])
})

it('the remote check disappears when the checkout cannot be asked', () => {
  const { face } = env()
  const actions = repoRowMenuActions(
    { ...identity, repo: '', root: '/work/repo' },
    face, PLATFORM, { fetch: () => {} }, { canFetch: false },
  )
  expect(actions.map(a => a.id)).toEqual(['open-in-app.directory/reveal', 'open-in-app.directory/copyPath'])
})

it('a repository row without a platform group still gets the fetch entry', () => {
  const { face } = env()
  const actions = repoRowMenuActions(
    { ...identity, repo: 'x', root: '/work/x' },
    face, [], { fetch: () => {} }, { canFetch: true },
  )
  expect(actions.map(a => a.id)).toEqual(['fetch-remote'])
})

it('the pill offers navigation, the copy answers, then the remote check', () => {
  const { face } = env()
  const tabs: Array<'overview' | 'changes' | 'files'> = []
  const actions = pillMenuActions(
    { ...identity, repo: '', root: '/work/repo', branch: 'main' },
    face,
    { openTab: tab => tabs.push(tab), fetch: () => {} },
    { canFetch: true },
  )
  expect(actions.map(a => a.id)).toEqual([
    'open-overview', 'open-changes', 'open-files', 'copy-branch', 'copy-root', 'fetch-remote',
  ])
  void actions[0]!.run!()
  expect(tabs).toEqual(['overview'])
})

it('a detached pill has no branch entry; the checkout answers stay', () => {
  const { face } = env()
  const actions = pillMenuActions(
    { ...identity, repo: '', root: '/work/repo', branch: null },
    face, { openTab: () => {}, fetch: () => {} }, { canFetch: true },
  )
  expect(actions.map(a => a.id), 'a detached HEAD can still be fetched; only the branch name is missing').toEqual([
    'open-overview', 'open-changes', 'open-files', 'copy-root', 'fetch-remote',
  ])
})

it('a checkout without a remote hides the fetch entry', () => {
  const { face } = env()
  const actions = pillMenuActions(
    { ...identity, repo: '', root: '/work/repo', branch: 'main' },
    face, { openTab: () => {}, fetch: () => {} }, { canFetch: false },
  )
  expect(actions.map(a => a.id)).toEqual(['open-overview', 'open-changes', 'open-files', 'copy-branch', 'copy-root'])
})

it('the fetch entry delegates to the run; the report is the caller’s job', async () => {
  const { face, notices } = env()
  const fetches: string[] = []
  const actions = pillMenuActions(
    { ...identity, repo: '', root: '/work/repo', branch: 'main' },
    face, { openTab: () => {}, fetch: tag => fetches.push(tag) }, { canFetch: true },
  )
  expect(actions[5]!.failureLabel).toBe('common.operationFailed')
  await actions[5]!.run!()
  expect(fetches).toEqual([''])
  expect(notices, 'the menu reports only what it runs itself (copies)').toEqual([])
})
