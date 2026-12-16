/**
 * The file browser's own menu entries and the trigger binding the rows use.
 *
 * The platform group is passed in by the caller (menu-proxy.test.mjs pins its
 * projection); these tests pin what the panel adds and in what order, plus the
 * fallback that keeps the native menu on hosts without the menu package.
 */
import { expect, it } from 'vitest'

import { NO_MENU, menuTriggerFactory, fileMenuActions, fileBorrowedActions, directoryMenuActions } from '../src/client/testkit.ts'
import type { MenuCallbacks, MenuEnv, MenuFacts } from '../src/client/menu-actions.ts'
import type { MenuAction, MenuBindings } from '../src/client/menu-types.ts'
import type { TreeTargetValue } from '../src/client/menu-owners.ts'

/** A clipboard supplier the panel supplies in the real wiring. */
function stubClipboard(result = true): { writes: string[]; write: (text: string) => Promise<boolean> } {
  const writes: string[] = []
  const write = async (text: string): Promise<boolean> => { writes.push(text); return result }
  return { writes, write }
}

const t: MenuEnv['t'] = key => key

const FACTS: MenuFacts = { isGit: false, revDiff: false, pathHistory: false }
const CALLBACKS: MenuCallbacks = { compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} }

/** The env the row builders take, with the callbacks slot writable so a case can
 * install a composer recorder after construction. */
type MutableEnv = { -readonly [K in keyof MenuEnv]: MenuEnv[K] }

/** One captured `getTriggerProps` call: what the platform hook was handed. */
type TriggerTarget = Parameters<MenuBindings['getTriggerProps']>[0]
type TriggerHandlers = Parameters<MenuBindings['getTriggerProps']>[1]

const envWith = (
  menus: MenuEnv['menus'],
  facts: MenuFacts = FACTS,
  writeClipboard: (text: string) => Promise<boolean> = stubClipboard().write,
): MutableEnv => ({ t, menus, facts, callbacks: CALLBACKS, writeClipboard })

function value(overrides: Partial<TreeTargetValue> = {}): TreeTargetValue {
  return { sessionId: 's', owner: 'o', repo: '', path: 'src/a.ts', root: '/work', ignored: false, ...overrides }
}

const platform: MenuAction[] = [{ id: 'open-in-app.file/float', label: 'Float' }]

it('without a composer the browser adds nothing of its own', () => {
  // The absolute "copy path" is the platform's; a second, relative copy of the
  // same path was removed as a duplicate. What is left is the composer entry,
  // which the platform cannot offer.
  const actions = fileMenuActions(value(), envWith(undefined), platform)
  expect(actions.map(a => a.id)).toEqual(['open-in-app.file/float'])
})

it('the root row and a directory have no browser entries of their own', () => {
  expect(directoryMenuActions(value({ path: '' }), envWith(undefined), [])).toEqual([])
  expect(directoryMenuActions(value({ path: 'src/ui' }), envWith(undefined), [])).toEqual([])
})

it('the composer entry hands the path to the panel, not to the clipboard', async () => {
  const quoted: string[] = []
  const clipboard = stubClipboard()
  const env = envWith(undefined, { ...FACTS, canQuote: true }, clipboard.write)
  env.callbacks = { ...CALLBACKS, quote: text => quoted.push(text) }
  const [quote] = fileBorrowedActions(value(), env, [])
  await quote!.run!()
  expect(quoted).toEqual(['src/a.ts'])
  expect(clipboard.writes, 'the entry is not a copy').toEqual([])
})

it('NO_MENU hands the row its own handlers back untouched', () => {
  const onClick = () => {}
  const handlers = { tabIndex: -1, onKeyDown: onClick }
  expect(NO_MENU.bind('gitPanel.file', value(), handlers)).toEqual(handlers)
  expect(NO_MENU.bind('gitPanel.file', value())).toEqual({})
})

it('the factory without the platform hook is the no-menu fallback', () => {
  expect(menuTriggerFactory(undefined)).toBe(NO_MENU)
  expect(menuTriggerFactory(() => ({}) as MenuBindings)).toBe(NO_MENU)
})

it('the factory binds the captured kind and value and keeps the row handlers', () => {
  const seen: { target: TriggerTarget; handlers: TriggerHandlers }[] = []
  const factory = menuTriggerFactory(() => ({
    getTriggerProps: (target, handlers) => { seen.push({ target, handlers }); return { ...handlers, tabIndex: 0 } },
  }))
  const handlers = { tabIndex: -1 }
  const bound = factory.bind('gitPanel.directory', value({ path: 'src' }), handlers)
  expect(seen[0]!.target).toEqual({
    kind: 'gitPanel.directory',
    value: value({ path: 'src' }),
  })
  expect(seen[0]!.handlers).toBe(handlers)
  expect(bound.tabIndex, 'the platform decides the final tab stop').toBe(0)
})

it('a thunk value is handed to the platform as a function target', () => {
  const seen: TriggerTarget[] = []
  const factory = menuTriggerFactory(() => ({
    getTriggerProps: (target) => { seen.push(target); return {} },
  }))
  factory.bind('gitPanel.file', () => ({ sessionId: 's', owner: 'o', repo: '', path: 'a.ts', root: null, ignored: false }))
  expect(typeof seen[0], 'the platform must be able to defer the capture').toBe('function')
  const captured = seen[0]
  if (typeof captured !== 'function') throw new Error('the thunk must reach the platform as a target thunk')
  expect(captured()).toEqual({
    kind: 'gitPanel.file',
    value: { sessionId: 's', owner: 'o', repo: '', path: 'a.ts', root: null, ignored: false },
  })
})

it('a host without "Add to chat" gets the quote entry after the platform group', () => {
  const quoted: string[] = []
  const env = envWith(undefined, { ...FACTS, canQuote: true })
  env.callbacks = { ...CALLBACKS, quote: text => quoted.push(text) }
  const actions = fileBorrowedActions(value(), env, platform)
  expect(actions.map(a => a.id)).toEqual(['open-in-app.file/float', 'quote-path'])
  void actions[1]!.run!()
  expect(quoted).toEqual(['src/a.ts'])
})

it('the platform\'s "Add to chat" replaces the quote entry on a file row', () => {
  const env = envWith(undefined, { ...FACTS, canQuote: true })
  const withAdd = [...platform, { id: 'reference.file/addToChat', label: 'Add to chat' }]
  const actions = fileBorrowedActions(value(), env, withAdd)
  expect(actions.map(a => a.id)).toEqual(['open-in-app.file/float', 'reference.file/addToChat'])
})

it('the file row\'s own group never carries the quote entry', () => {
  const env = envWith(undefined, { ...FACTS, canQuote: true })
  expect(!fileMenuActions(value(), env, platform).some(a => a.id === 'quote-path')).toBeTruthy()
})

it('without a composer the quote entry is absent (not disabled)', () => {
  const actions = fileBorrowedActions(value(), envWith(undefined), platform)
  expect(!actions.some(a => a.id === 'quote-path')).toBeTruthy()
})

it('the root row quotes nothing: it has no path', () => {
  const env = envWith(undefined, { ...FACTS, canQuote: true })
  const actions = directoryMenuActions(value({ path: '' }), env, [])
  expect(actions).toEqual([])
})
