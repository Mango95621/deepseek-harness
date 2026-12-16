/**
 * The changes list's menu entries.
 *
 * The cases that matter are the side ones: a path can be listed twice (edited
 * after being partly staged), and each direction must act on its own side only —
 * handing the other side's path to `git add` stages the whole file and wipes the
 * hunks `git add -p` left in the index.
 */
import { expect, it } from 'vitest'

import { changeMenuActions, changeDirMenuActions, changeRowOf, stashMenuActions, pickStageTargets, pickUnstageTargets } from '../src/client/testkit.ts'
import type { MenuCallbacks, MenuEnv, MenuFacts } from '../src/client/menu-actions.ts'
import type { ChangesMenuCommands } from '../src/client/changes-menu.ts'
import type { ContextMenusService, MenuAction } from '../src/client/menu-types.ts'
import type { ChangeTargetValue } from '../src/client/menu-owners.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitSnapshot } from '../src/types.ts'

const t = (key: GitKey, params?: Record<string, string | number>): string => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
const FACTS: MenuFacts = { isGit: true, revDiff: true, pathHistory: true }
const CALLBACKS: MenuCallbacks = { compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} }
/** Only `notify` is reached (the copy entries); the rest of the face stays inert. */
const MENUS: ContextMenusService = {
  register: () => () => {},
  resolve: () => { throw new Error('the menu stand-in resolves no target') },
  notify: () => {},
  close: () => {},
}
const env: MenuEnv = { t, menus: MENUS, writeClipboard: async () => true, facts: FACTS, callbacks: CALLBACKS }

/** The recorder's commands: every entry pushes its arguments instead of running.
 * `openReview` stays writable so a test can install it after the recorder. */
type RecordedCommands = { -readonly [K in keyof ChangesMenuCommands]: ChangesMenuCommands[K] }

/** A commands recorder: every entry pushes its arguments instead of running. */
function recorder(): { calls: unknown[][]; commands: RecordedCommands } {
  const calls: unknown[][] = []
  const record = (name: string) => (...args: unknown[]): void => { calls.push([name, ...args]) }
  return {
    calls,
    commands: {
      openDiff: record('openDiff'),
      stage: record('stage'),
      openDiscard: record('openDiscard'),
      stashApply: record('stashApply'),
      stashPop: record('stashPop'),
      openStashDrop: record('openStashDrop'),
    },
  }
}

const row = (path: string, staged = false): ChangeTargetValue => ({ sessionId: 's', owner: 'o', repo: '', path, staged, checkoutRoot: null })
const byId = (actions: readonly MenuAction[]): Map<string, MenuAction> => new Map(actions.map((a): [string, MenuAction] => [a.id, a]))

/** The built entry with `id`: every case below reads one it just produced. */
function entryOf (actions: readonly MenuAction[], id: string): MenuAction {
  const found = byId(actions).get(id)
  if (found === undefined) throw new Error(`no ${id} entry`)
  return found
}

/** Run the built entry with `id`. */
async function runEntry (actions: readonly MenuAction[], id: string): Promise<void> {
  const found = entryOf(actions, id)
  if (found.run === undefined) throw new Error(`the ${id} entry runs nothing`)
  await found.run()
}

it('a lone row acts on itself', async () => {
  const rec = recorder()
  const actions = changeMenuActions(row('src/a.ts'), env, rec.commands, { busy: false }, new Set(), false)
  expect(actions.map(a => a.id)).toEqual(['open-diff', 'stage', 'discard'])
  await runEntry(actions, 'stage')
  expect(rec.calls).toEqual([['stage', ['src/a.ts'], false]])
})

it('a row outside the pick still acts on itself', async () => {
  const rec = recorder()
  const pick = new Set(['src/b.ts:w', 'src/c.ts:w'])
  const actions = changeMenuActions(row('src/a.ts'), env, rec.commands, { busy: false }, pick, false)
  expect(actions[1]!.label, 'the label counts the row, not the pick').toBe('menu.stagePicked:{"n":1}')
  await runEntry(actions, 'stage')
  expect(rec.calls).toEqual([['stage', ['src/a.ts'], false]])
})

it('a working-tree pick stages only the working-tree side', async () => {
  const rec = recorder()
  // `src/a.ts` is listed on both sides (partly staged, then edited again) and
  // `src/b.ts` only on the index side. Staging the whole pick would hand
  // `src/b.ts` — already fully staged — to `git add`, which is harmless there
  // and destructive for a partly staged `src/a.ts`; the point is the index side
  // never enters the argv.
  const pick = new Set(['src/a.ts:w', 'src/a.ts:s', 'src/b.ts:s'])
  const actions = changeMenuActions(row('src/a.ts'), env, rec.commands, { busy: false }, pick, false)
  expect(actions[1]!.label, 'the count is the working-tree side').toBe('menu.stagePicked:{"n":1}')
  await runEntry(actions, 'stage')
  expect(rec.calls, 'the index-side pick never widens git add').toEqual([['stage', ['src/a.ts'], false]])
})

it('an index-side pick unstages only the index side', async () => {
  const rec = recorder()
  const pick = new Set(['src/a.ts:s', 'src/a.ts:w', 'src/c.ts:w'])
  const actions = changeMenuActions(row('src/a.ts', true), env, rec.commands, { busy: false }, pick, false)
  expect(actions[1]!.label).toBe('menu.unstagePicked:{"n":1}')
  expect(!actions.some(a => a.id === 'discard'), 'an index-side row has nothing to discard').toBeTruthy()
  await runEntry(actions, 'stage')
  expect(rec.calls, 'a working-tree pick never widens git reset').toEqual([['stage', ['src/a.ts'], true]])
})

it('discard counts only the working-tree side but opens on the captured set', async () => {
  const rec = recorder()
  const pick = new Set(['src/a.ts:w', 'src/a.ts:s', 'src/b.ts:s'])
  const actions = changeMenuActions(row('src/a.ts'), env, rec.commands, { busy: false }, pick, false)
  const discard = entryOf(actions, 'discard')
  expect(discard.label, 'index-only picks are not promised').toBe('menu.discardPicked:{"n":1}')
  expect(discard.danger).toBe(true)
  await runEntry(actions, 'discard')
  expect(rec.calls, 'the confirm receives the working-tree paths').toEqual([['openDiscard', ['src/a.ts']]])
})

it('a mixed pick whose working-tree side is empty hides discard', async () => {
  const pick = new Set(['src/a.ts:s', 'src/b.ts:s'])
  const actions = changeMenuActions(row('src/a.ts', true), env, recorder().commands, { busy: false }, pick, false)
  expect(!actions.some(a => a.id === 'discard')).toBeTruthy()
})

it('busy disables the write entries but keeps the diff', () => {
  const actions = changeMenuActions(row('src/a.ts'), env, recorder().commands, { busy: true }, new Set(), false)
  expect(entryOf(actions, 'open-diff').disabled).toBe(undefined)
  expect(entryOf(actions, 'stage').disabled).toBe(true)
  expect(entryOf(actions, 'discard').disabled).toBe(true)
})

it('a directory row acts on the paths the row carries', async () => {
  const rec = recorder()
  const value = {
    sessionId: 's', owner: 'o', repo: '', path: 'src/ui', staged: false,
    paths: ['src/ui/a.ts', 'src/ui/b.ts'], discardable: ['src/ui/a.ts'],
  }
  const actions = changeDirMenuActions(value, env, rec.commands, { busy: false })
  expect(actions.map(a => a.id)).toEqual(['stage-dir', 'discard-dir'])
  await runEntry(actions, 'stage-dir')
  await runEntry(actions, 'discard-dir')
  expect(rec.calls).toEqual([
    ['stage', ['src/ui/a.ts', 'src/ui/b.ts'], false],
    ['openDiscard', ['src/ui/a.ts']],
  ])
})

it('a stash row opens the existing drop confirm', async () => {
  const rec = recorder()
  const value = { sessionId: 's', owner: 'o', repo: '', sha: 'abc123', label: 'WIP on main' }
  const actions = stashMenuActions(value, env, rec.commands, { busy: false })
  // The destructive entry is last, behind a separator: it never sits next to the
  // ones a slip would confuse it with.
  expect(actions.map(a => a.id)).toEqual(['stash-apply', 'stash-pop', 'copy-message', 'stash-drop'])
  expect(actions[3]!.separatorBefore).toBe(true)
  await runEntry(actions, 'stash-drop')
  expect(rec.calls, 'no drop from the menu itself').toEqual([['openStashDrop', 'abc123', 'WIP on main']])
})

it('the stage direction helpers ignore keys with no known side', () => {
  const keys = ['a:w', 'b:s', 'c', 'a:s']
  expect(pickStageTargets(keys)).toEqual(['a'])
  expect(pickUnstageTargets(keys)).toEqual(['a', 'b'])
})

it('official review opens only the right-clicked path, regardless of the checked batch or side', async () => {
  const rec = recorder()
  const reviewed: string[] = []
  rec.commands.openReview = path => reviewed.push(path)
  for (const staged of [false, true]) {
    const actions = changeMenuActions(row('src/a.ts', staged), env, rec.commands, { busy: true }, new Set(['src/a.ts:s', 'src/a.ts:w', 'src/b.ts:w']), true)
    expect(actions.slice(0, 2).map(a => a.id)).toEqual(['open-diff', 'open-review'])
    expect(entryOf(actions, 'open-review').label).toBe('menu.openReview')
    expect(entryOf(actions, 'open-review').disabled).toBe(undefined)
    await runEntry(actions, 'open-review')
  }
  expect(reviewed).toEqual(['src/a.ts', 'src/a.ts'])
  expect(rec.calls, 'no Git action is run by review navigation').toEqual([])
})

it('the review entry requires a live file row, not just the command', () => {
  const rec = recorder()
  rec.commands.openReview = () => {}
  expect(!changeMenuActions(row('src/a.ts'), env, rec.commands, { busy: false }, new Set(), false)
    .some(a => a.id === 'open-review'), 'a folded directory or a vanished row keeps the old entries only').toBeTruthy()
  expect(changeMenuActions(row('src/a.ts'), env, rec.commands, { busy: false }, new Set(), true)
    .some(a => a.id === 'open-review')).toBeTruthy()
})

it('the captured row lookup needs the same root, path and side', () => {
  // The lookup reads the root and the change list; the remaining fields are a
  // clean repository's defaults, present because the wire type declares them.
  const snapshot: GitSnapshot = {
    root: '/work/repo',
    changes: [
      { path: 'a.ts', status: 'modified', staged: false, isDirectory: false },
      { path: 'dir', status: 'modified', staged: false, isDirectory: true },
    ],
    branch: 'main', head: 'aaa1111', unborn: false, dirty: false, staged: 0, modified: 2, untracked: 0,
    ahead: 0, behind: 0, hasUpstream: true, remote: null, lastCommit: null,
    stats: {
      fileCount: 2, staged: 0, modified: 2, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
  }
  const target = (patch: Partial<ChangeTargetValue> = {}): ChangeTargetValue => ({ sessionId: 's', owner: 'o', repo: '', path: 'a.ts', staged: false, checkoutRoot: '/work/repo', ...patch })
  expect(changeRowOf(snapshot, target())?.path).toBe('a.ts')
  expect(changeRowOf(snapshot, target({ checkoutRoot: '/work/other' })), 'another checkout').toBe(undefined)
  expect(changeRowOf(snapshot, target({ checkoutRoot: null })), 'no root captured').toBe(undefined)
  expect(changeRowOf(snapshot, target({ staged: true })), 'the other side').toBe(undefined)
  expect(changeRowOf(snapshot, target({ path: 'missing.ts' })), 'not in the list').toBe(undefined)
  expect(changeRowOf(null, target()), 'no sample yet').toBe(undefined)
  expect(changeRowOf(snapshot, target({ path: 'dir' }))?.isDirectory).toBe(true)
})
