/**
 * The icons the plugin's menu entries name.
 *
 * The platform paints an action by looking its `icon.key` up in the
 * `contextMenu.icon` slot, and has no fallback: a key nobody registered is an
 * entry that silently loses its glyph. These tests pin the two halves together —
 * every action's key is declared, and every declared key gets a component.
 */
import { expect, it } from 'vitest'
import { createElement } from 'react'

import {
  MENU_ICONS, menuIcon, registerMenuIcons, fileMenuActions, fileBorrowedActions, directoryMenuActions, branchMenuActions,
  commitMenuActions, changeMenuActions, changeDirMenuActions, stashMenuActions,
  repoRowMenuActions, pillMenuActions,
} from '../src/client/testkit.ts'
import type { ChangesMenuCommands } from '../src/client/changes-menu.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { MenuCallbacks, MenuEnv, MenuFacts } from '../src/client/menu-actions.ts'
import type { MenuGlyph } from '../src/client/menu-icons.ts'
import type { ContextMenusService, MenuAction } from '../src/client/menu-types.ts'
import type { MenuIdentity, TreeTargetValue } from '../src/client/menu-owners.ts'
import type { OverviewMenuCommands } from '../src/client/overview-menu.ts'
import type { PillMenuCommands } from '../src/client/pill-menu.ts'
import type { ReposMenuCommands } from '../src/client/repos-menu.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

const t = (key: GitKey, params?: Record<string, string | number>): string =>
  (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
const FACTS: MenuFacts = { isGit: true, revDiff: true, pathHistory: true, canQuote: true }
const CALLBACKS: MenuCallbacks = { compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} }
/** The icon slot is the only service `registerMenuIcons` reaches; the toast the
 * copy entries use is inert here. */
const menus: ContextMenusService = {
  register: () => () => {},
  resolve: () => { throw new Error('the menu stand-in resolves no target') },
  notify: () => {},
  close: () => {},
}
const env: MenuEnv = { t, menus, writeClipboard: async () => true, facts: FACTS, callbacks: CALLBACKS }
const identity: MenuIdentity = { sessionId: 's', owner: 'o', repo: '' }
const value: TreeTargetValue = { ...identity, path: 'src/a.ts', root: '/work', ignored: false }

const overviewCommands: OverviewMenuCommands = {
  switchBranch: () => {}, filterRef: () => {}, openTagCreate: () => {}, openBranchDelete: () => {},
  openRemoteBranchDelete: () => {}, openBranchCreate: () => {}, openBranchMerge: () => {},
  openCherryPick: () => {}, openRevert: () => {}, openReset: () => {}, quote: () => {},
  pushTag: () => {}, openCheckout: () => {}, openFlowStart: () => {}, openFlowFinish: () => {}, openFlowIntegrate: () => {},
}
const changesCommands: ChangesMenuCommands = {
  openDiff: () => {}, openReview: () => {}, stage: () => {}, openDiscard: () => {},
  stashApply: () => {}, stashPop: () => {}, openStashDrop: () => {},
}
const reposCommands: ReposMenuCommands = { fetch: () => {} }
const pillCommands: PillMenuCommands = { openTab: () => {}, fetch: () => {} }

/** Every menu this plugin can offer, kept as separate families: the position of
 * an entry is only meaningful inside the menu it belongs to. */
function everyMenu(): readonly (readonly [string, readonly MenuAction[]])[] {
  return [
    ['file', fileMenuActions(value, env, [{ id: 'open-in-app.file/float', label: 'x' }])],
    ['file-borrowed', fileBorrowedActions(value, env, [{ id: 'open-in-app.file/float', label: 'x' }])],
    ['directory', directoryMenuActions(value, env, [])],
    ['branch', branchMenuActions({ ...identity, name: 'main', isCurrent: false, isRemote: false }, env, overviewCommands, { busy: false, branchDelete: true, branchCreate: true, branchMerge: true, currentBranch: 'main' })],
    ['branch-remote', branchMenuActions({ ...identity, name: 'origin/x', isCurrent: false, isRemote: true, ref: 'refs/remotes/origin/x' }, env, overviewCommands, { busy: false, remoteBranchDelete: true, branchCreate: true, branchMerge: true, currentBranch: 'main' })],
    ['commit', commitMenuActions({ ...identity, hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 's' }, env, overviewCommands, { busy: false, branchCreate: true, cherryPick: true, currentBranch: 'main' })],
    ['change', changeMenuActions({ ...identity, path: 'a.ts', staged: false, checkoutRoot: '/work' }, env, changesCommands, { busy: false }, new Set(), true)],
    ['changeDir', changeDirMenuActions({ ...identity, path: 'src', staged: false, paths: ['src/a.ts'], discardable: ['src/a.ts'] }, env, changesCommands, { busy: false })],
    ['stash', stashMenuActions({ ...identity, sha: 'abc', label: 'WIP' }, env, changesCommands, { busy: false })],
    ['repos', repoRowMenuActions({ ...identity, root: '/work' }, env, [], reposCommands, { canFetch: true })],
    ['pill', pillMenuActions({ ...identity, root: '/work', branch: 'main' }, env, pillCommands, { canFetch: true })],
  ]
}

/** Every action this plugin can offer, across all families. */
function everyAction(): MenuAction[] {
  return everyMenu().flatMap(([, actions]) => actions.flatMap(action => [action, ...(action.children ?? [])]))
}

/** One glyph registration the stand-in slot received. */
interface Registration {
  readonly reg: { readonly name: string; readonly key: string }
  readonly component: unknown
}

const registrationFor = (registrations: readonly Registration[], key: string): Registration => {
  const found = registrations.find(r => r.reg.key === key)
  if (found === undefined) throw new Error(`no registration for ${key}`)
  return found
}

/** The client context `registerMenuIcons` reaches: the icon slot, plus the
 * unrelated members its interface declares. */
function iconSlotCtx (registrations: Registration[]): ClientCtx {
  return {
    get: () => undefined,
    effect: () => {},
    on: () => {},
    inject: () => {},
    locale: { register: () => {}, bind: () => (key: string) => key },
    slots: {
      inject: (_name: string, provider: () => unknown): unknown => provider(),
      register: (reg: { readonly name: string; readonly key: string }, component: unknown): unknown => {
        registrations.push({ reg, component })
        return () => {}
      },
    },
  }
}

it('every entry that copies, navigates or writes carries a glyph', () => {
  // The platform's own entries arrive with their icons from the platform; only
  // this plugin's have to declare one.
  const animated = everyAction()
    .filter(action => !action.id.includes('/'))
    .filter(action => action.icon === undefined)
  expect(animated.map(a => a.id), 'an entry without an icon would sit in a menu of icons').toEqual([])
})

it('every glyph a menu names is declared', () => {
  const declared = new Set<string>(Object.values(MENU_ICONS))
  for (const action of everyAction()) {
    if (action.icon === undefined) continue
    expect(declared.has(action.icon.key), `${action.id} names a declared key (${action.icon.key})`).toBeTruthy()
  }
})

it('each family uses its own glyph, not one shared blob', () => {
  const icons = new Map(everyAction().map((a): [string, string | undefined] => [a.id, a.icon?.key]))
  expect(icons.get('compare-revision')).toBe(MENU_ICONS.compare)
  expect(icons.get('compare-ref')).toBe(MENU_ICONS.compare)
  expect(icons.get('show-history')).toBe(MENU_ICONS.history)
  expect(icons.get('quote-path')).toBe(MENU_ICONS.quote)
  expect(icons.get('switch-branch')).toBe(MENU_ICONS.branch)
  expect(icons.get('delete-branch')).toBe(MENU_ICONS.delete)
  expect(icons.get('delete-remote-branch')).toBe(MENU_ICONS.delete)
  expect(icons.get('create-tag')).toBe(MENU_ICONS.tag)
  // Issue #118: create reuses the branch glyph, merge and pick draw their own.
  expect(icons.get('create-branch')).toBe(MENU_ICONS.branch)
  expect(icons.get('merge-branch')).toBe(MENU_ICONS.merge)
  expect(icons.get('cherry-pick')).toBe(MENU_ICONS.pick)
  expect(icons.get('reset')).toBe(MENU_ICONS.reset)
  expect(icons.get('discard')).toBe(MENU_ICONS.discard)
  expect(icons.get('stash-apply')).toBe(MENU_ICONS.stash)
  expect(icons.get('fetch-remote')).toBe(MENU_ICONS.fetch)
  // The review entry opens the sidebar's local-changes tab, so it wears that
  // tab's glyph; the plain diff entry next to it must not share it.
  expect(icons.get('open-review')).toBe(MENU_ICONS.review)
  expect(icons.get('open-diff')).toBe(MENU_ICONS.changes)
  expect(icons.get('open-review')).not.toBe(icons.get('open-diff'))
})

it('every declared glyph is registered into the platform icon slot', () => {
  const registrations: Registration[] = []
  const ctx = iconSlotCtx(registrations)
  const released = registerMenuIcons(ctx)
  const keys = Object.values(MENU_ICONS)
  expect(registrations.length, 'one registration per declared key').toBe(keys.length)
  expect(registrations.map(r => r.reg.key).sort(), 'the slot receives exactly the declared keys').toEqual([...keys].sort())
  for (const { reg, component } of registrations) {
    expect(reg.name, 'the platform slot this plugin fills').toBe('contextMenu.icon')
    expect(typeof component, 'a glyph, not a placeholder').toBe('function')
  }
  // A shell that predates the icon slot must not take the menu down with it.
  const bare: ClientCtx = { ...iconSlotCtx([]), slots: { inject: () => { throw new Error('no slot') }, register: () => {} } }
  const noop = registerMenuIcons(bare)
  expect(() => noop()).not.toThrow()
  released()
})

it('a shell-owned glyph can replace one declared fallback', () => {
  const registrations: Registration[] = []
  const ctx = iconSlotCtx(registrations)
  registerMenuIcons(ctx)
  const fallback = registrationFor(registrations, MENU_ICONS.review).component
  registrations.length = 0
  /** Only its identity matters here; the review key is what it replaces. */
  const shellGlyph: MenuGlyph = () => createElement('span')
  registerMenuIcons(ctx, { review: shellGlyph })
  expect(registrationFor(registrations, MENU_ICONS.review).component, 'the review key takes the shell glyph').toBe(shellGlyph)
  expect(fallback, 'the table still holds a local guard for a shell without it').not.toBe(shellGlyph)
  expect(registrations.length, 'an override changes one glyph, not the key set').toBe(Object.values(MENU_ICONS).length)
})

it('the keys are namespaced and unique', () => {
  const keys = Object.values(MENU_ICONS)
  expect(new Set(keys).size, 'no two names share a key').toBe(keys.length)
  for (const key of keys) expect(key, `${key} cannot collide with a platform key`).toMatch(/^git-panel\./)
  expect(menuIcon('copy')).toEqual({ key: 'git-panel.copy' })
})

it('every menu family builds at least one entry', () => {
  // The icon and separator sweeps below walk whatever the builders return; an
  // empty family would make them silently pass without covering it.
  for (const [family, actions] of everyMenu()) {
    expect(actions.length > 0, `${family} builds a menu for this fixture`).toBeTruthy()
  }
})

it('each menu fences its destructive band with one separator', () => {
  let fenced = 0
  for (const [family, actions] of everyMenu()) {
    const first = actions.findIndex(a => a.danger === true)
    if (first === -1) continue
    fenced += 1
    expect(first, `${family}: the destructive band never opens the menu`).not.toBe(0)
    expect(actions[first]!.separatorBefore, `${family}: a separator opens the destructive band`).toBe(true)
    // One separator covers the band: a second one would split the rewrites
    // instead of fencing them off together.
    for (const action of actions.slice(first + 1)) {
      expect(action.separatorBefore, `${family}: ${action.id} adds no second separator`).toBe(undefined)
    }
    for (const action of actions.slice(0, first)) {
      expect(action.separatorBefore, `${family}: ${action.id} is not set off from the entry above`).toBe(undefined)
    }
  }
  expect(fenced >= 3, 'commit, change, changeDir and stash carry destructive entries').toBeTruthy()
  // The separator never rides on the entry that merely opens a diff.
  expect(everyAction().find(a => a.id === 'open-diff')?.separatorBefore).toBe(undefined)
})
