/**
 * The changes list's remaining entry closures: the stash row's apply / pop /
 * copy, and a directory row whose side and whose discardability decide which
 * entries exist at all.
 */
import { expect, it } from 'vitest'

import type { MenuEnv } from '../src/client/menu-actions.ts'
import type { ContextMenusService, MenuAction } from '../src/client/menu-types.ts'
import type { ChangesMenuCommands } from '../src/client/changes-menu.ts'
import { changeDirMenuActions, stashMenuActions } from '../src/client/testkit.ts'

const t: MenuEnv['t'] = (key, params) => (params?.n === undefined ? key : `${key}:${params.n}`)

/** An environment whose clipboard and toast calls are recorded. */
function env () {
  const writes: string[] = []
  const notices: { text: string; success: boolean | undefined }[] = []
  const menus: ContextMenusService = {
    register: () => () => {},
    notify: (text, success) => notices.push({ text, success }),
    close: () => {},
    resolve: () => { throw new Error('the changes menu resolves no embedded occurrence') },
  }
  const face: MenuEnv = {
    t,
    menus,
    facts: { isGit: true, revDiff: false, pathHistory: false },
    callbacks: { compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} },
    writeClipboard: async (text) => { writes.push(text); return true },
  }
  return { writes, notices, face }
}

/** The tab's commands, recorded instead of run. */
function commands (): { calls: unknown[][]; cmds: ChangesMenuCommands } {
  const calls: unknown[][] = []
  return {
    calls,
    cmds: {
      openDiff: (...args) => calls.push(['openDiff', ...args]),
      stage: (...args) => calls.push(['stage', ...args]),
      openDiscard: (...args) => calls.push(['openDiscard', ...args]),
      stashApply: sha => calls.push(['stashApply', sha]),
      stashPop: sha => calls.push(['stashPop', sha]),
      openStashDrop: (...args) => calls.push(['openStashDrop', ...args]),
    },
  }
}

const SHA = 'a'.repeat(40)

/** One entry, by id; every case here asserts the entry was offered. */
function entryOf (actions: readonly MenuAction[], id: string): MenuAction {
  const found = actions.find(a => a.id === id)
  if (found === undefined) throw new Error(`no ${id} entry`)
  return found
}

it('the stash row applies, pops and copies its subject', async () => {
  const { writes, notices, face } = env()
  const { calls, cmds } = commands()
  const actions = stashMenuActions({ sessionId: 's', owner: 'o', repo: '', sha: SHA, label: 'wip: parser' }, face, cmds, { busy: false })
  await entryOf(actions, 'stash-apply').run!()
  await entryOf(actions, 'stash-pop').run!()
  await entryOf(actions, 'copy-message').run!()
  expect(calls).toEqual([['stashApply', SHA], ['stashPop', SHA]])
  expect(writes).toEqual(['wip: parser'])
  expect(notices).toEqual([{ text: 'menu.copied', success: true }])
})

it('a staged directory row unstages its own paths', async () => {
  const { face } = env()
  const { calls, cmds } = commands()
  const actions = changeDirMenuActions(
    { sessionId: 's', owner: 'o', repo: '', path: 'src', staged: true, paths: ['src/a.ts', 'src/b.ts'], discardable: ['src/b.ts'] },
    face, cmds, { busy: false },
  )
  expect(entryOf(actions, 'stage-dir').label).toBe('menu.unstagePicked:2')
  await entryOf(actions, 'stage-dir').run!()
  expect(calls).toEqual([['stage', ['src/a.ts', 'src/b.ts'], true]])
})

it('a directory row with nothing discardable hides the discard entry', async () => {
  const { face } = env()
  const { cmds } = commands()
  const actions = changeDirMenuActions(
    { sessionId: 's', owner: 'o', repo: '', path: 'src', staged: false, paths: ['src/a.ts'], discardable: [] },
    face, cmds, { busy: false },
  )
  expect(actions.map(a => a.id)).toEqual(['stage-dir'])
  expect(entryOf(actions, 'stage-dir').label).toBe('menu.stagePicked:1')
})
