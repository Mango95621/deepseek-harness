/**
 * What the pill's entries do when they run: open one of the panel's three
 * pages, copy the branch or the root, ask the checkout's remote. The pill is a
 * status marker reachable while the panel is off screen, so its entries are
 * navigation and answers only — nothing here may move the work tree.
 */
import { expect, it } from 'vitest'

import type { MenuEnv } from '../src/client/menu-actions.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { PillMenuCommands } from '../src/client/pill-menu.ts'
import type { PillTargetValue } from '../src/client/menu-owners.ts'
import type { ContextMenusService, MenuAction } from '../src/client/menu-types.ts'
import { pillMenuActions } from '../src/client/testkit.ts'

const t = (key: GitKey): string => key

/** An environment whose clipboard and toast calls are recorded. */
function env () {
  const writes: string[] = []
  const notices: Array<{ text: string; success: boolean | undefined }> = []
  const menus: ContextMenusService = {
    register: () => () => {},
    notify: (text, success) => notices.push({ text, success }),
    close: () => {},
    resolve: () => { throw new Error('the pill resolves no embedded occurrence') },
  }
  const face: MenuEnv = {
    t,
    menus,
    facts: { isGit: true, revDiff: false, pathHistory: false },
    writeClipboard: async (text: string): Promise<boolean> => { writes.push(text); return true },
  }
  return { writes, notices, face }
}

/** The pill's commands, recorded instead of run. */
function commands (): { calls: Array<[string, string]>; cmds: PillMenuCommands } {
  const calls: Array<[string, string]> = []
  const cmds: PillMenuCommands = {
    openTab: (tab) => { calls.push(['openTab', tab]) },
    fetch: (repo) => { calls.push(['fetch', repo]) },
  }
  return { calls, cmds }
}

const pill = (overrides: Partial<PillTargetValue> = {}): PillTargetValue => ({ sessionId: 's', owner: 'p', repo: 'linked', root: '/work/linked', branch: 'main', ...overrides })

/** One entry, by id; every case here asserts the entry was offered. */
function entryOf (actions: readonly MenuAction[], id: string): MenuAction {
  const found = actions.find(a => a.id === id)
  if (found === undefined) throw new Error(`no ${id} entry`)
  return found
}

it('the navigation entries open the panel page each one names', () => {
  const { face } = env()
  const { calls, cmds } = commands()
  const actions = pillMenuActions(pill({}), face, cmds, { canFetch: true })
  for (const id of ['open-overview', 'open-changes', 'open-files']) void entryOf(actions, id).run!()
  expect(calls).toEqual([['openTab', 'overview'], ['openTab', 'changes'], ['openTab', 'files']])
})

it('the copy entries put the branch and the root on the clipboard', async () => {
  const { writes, notices, face } = env()
  const actions = pillMenuActions(pill({}), face, commands().cmds, { canFetch: false })
  expect(actions.map(a => a.id)).toEqual(['open-overview', 'open-changes', 'open-files', 'copy-branch', 'copy-root'])
  await entryOf(actions, 'copy-branch').run!()
  await entryOf(actions, 'copy-root').run!()
  expect(writes).toEqual(['main', '/work/linked'])
  expect(notices).toEqual([{ text: 'menu.copied', success: true }, { text: 'menu.copied', success: true }])
})

it('a detached pill copies the root alone', async () => {
  const { writes, face } = env()
  const actions = pillMenuActions(pill({ branch: null }), face, commands().cmds, { canFetch: false })
  expect(actions.map(a => a.id)).not.toContain('copy-branch')
  await entryOf(actions, 'copy-root').run!()
  expect(writes).toEqual(['/work/linked'])
})
