/**
 * What the overview's copy entries do when they run, and how the tag push hands
 * its report back to the platform toast. The labels and the composition of the
 * two row menus are pinned next door; this covers the closures themselves.
 */
import { expect, it } from 'vitest'

import type { MenuEnv } from '../src/client/menu-actions.ts'
import type { ContextMenusService, MenuAction } from '../src/client/menu-types.ts'
import type { BranchTargetValue, CommitTargetValue } from '../src/client/menu-owners.ts'
import type { OverviewMenuCommands } from '../src/client/overview-menu.ts'
import { branchMenuActions, commitMenuActions } from '../src/client/testkit.ts'

const t: MenuEnv['t'] = key => key

/** One recorded `pushTag` call and the toast callback it was handed. */
interface TagPushRun {
  readonly id: 'pushTag'
  readonly name: string
  readonly remotes: readonly string[]
  readonly notify: (text: string, success: boolean) => void
}

/** The overview's commands: one a case did not set up refuses, so no case can
 * pass by running an entry it never supplied. */
function menuCommands (overrides: Partial<OverviewMenuCommands> = {}): OverviewMenuCommands {
  const unused = (): never => { throw new Error('this case exercises no such command') }
  return {
    switchBranch: unused, filterRef: unused, openTagCreate: unused, pushTag: unused,
    openRevert: unused, openReset: unused, openCheckout: unused, openBranchDelete: unused,
    openRemoteBranchDelete: unused, openBranchCreate: unused, openBranchMerge: unused,
    openFlowStart: unused, openFlowFinish: unused, openFlowIntegrate: unused, openCherryPick: unused,
    quote: unused,
    ...overrides,
  }
}

/** An environment whose clipboard, toast and overview runs are recorded. */
function env () {
  const writes: string[] = []
  const notices: Array<{ text: string; success: boolean | undefined }> = []
  const ran: TagPushRun[] = []
  const menus: ContextMenusService = {
    register: () => () => {},
    notify: (text, success) => notices.push({ text, success }),
    close: () => {},
    resolve: () => { throw new Error('the overview resolves no embedded occurrence') },
  }
  const face: MenuEnv = {
    t,
    menus,
    facts: { isGit: true, revDiff: false, pathHistory: false },
    callbacks: { compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} },
    writeClipboard: async (text) => { writes.push(text); return true },
  }
  return { writes, notices, ran, face }
}

/** The overview's commands, recorded instead of run. */
function commands (ran: TagPushRun[]): OverviewMenuCommands {
  return menuCommands({
    pushTag: (_value, name, remotes, notify) => { ran.push({ id: 'pushTag', name, remotes, notify }) },
  })
}

const branch: BranchTargetValue = { sessionId: 's', owner: 'p', repo: '', name: 'feature/x', isCurrent: false, isRemote: false }
const tag: BranchTargetValue = { ...branch, name: 'v1', isTag: true, ref: 'refs/tags/v1', checkoutRoot: '/work/repo' }
const commit: CommitTargetValue = { sessionId: 's', owner: 'p', repo: '', hash: 'a1b2c3d4e5', shortHash: 'a1b2c3', subject: 'Fix the thing' }

/** One entry, by id; every case here asserts the entry was offered. */
function entryOf (actions: readonly MenuAction[], id: string): MenuAction {
  const found = actions.find(a => a.id === id)
  if (found === undefined) throw new Error(`no ${id} entry`)
  return found
}

/** Run one entry's callback; every case here asserts the builder supplied one. */
async function runEntry (actions: readonly MenuAction[], id: string): Promise<void> {
  const run = entryOf(actions, id).run
  if (run === undefined) throw new Error(`${id} entry has no callback`)
  await run()
}

it('the branch copy entry puts the branch name on the clipboard', async () => {
  const { writes, notices, face } = env()
  const actions = branchMenuActions(branch, face, menuCommands({ filterRef: () => {} }), { busy: false })
  await runEntry(actions, 'copy-branch')
  expect(writes).toEqual(['feature/x'])
  expect(notices).toEqual([{ text: 'menu.copied', success: true }])
})

it('a commit row copies its identities and its subject', async () => {
  const { writes, face } = env()
  const actions = commitMenuActions(commit, face, menuCommands(), { busy: false })
  for (const id of ['copy-hash', 'copy-short-hash', 'copy-subject']) await runEntry(actions, id)
  expect(writes).toEqual(['a1b2c3d4e5', 'a1b2c3', 'Fix the thing'])
})

it('the tag push entry reports its outcome through the platform toast', async () => {
  const { notices, ran, face } = env()
  const actions = branchMenuActions(tag, face, commands(ran), { busy: false, tagPushRemotes: ['origin'] })
  await runEntry(actions, 'push-tag')
  expect(ran.map(r => ({ id: r.id, name: r.name, remotes: r.remotes }))).toEqual([{ id: 'pushTag', name: 'v1', remotes: ['origin'] }])
  ran[0]!.notify('tag pushed', true)
  expect(notices).toEqual([{ text: 'tag pushed', success: true }])
})

it('a push entry built with no menu service reports nothing and still pushes', async () => {
  const { ran, face } = env()
  const withoutMenus = { ...face, menus: undefined }
  const actions = branchMenuActions(tag, withoutMenus, commands(ran), { busy: false, tagPushRemotes: ['origin', 'backup'] })
  const entry = entryOf(actions, 'push-tag')
  expect(entry.label, 'more than one destination opens the chooser').toBe('tag.pushChoose')
  await runEntry(actions, 'push-tag')
  ran[0]!.notify('tag pushed', false)
  expect(ran).toHaveLength(1)
})
