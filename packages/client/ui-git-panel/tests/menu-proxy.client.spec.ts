/**
 * Platform action proxy: the whitelist decides which of the platform's own menu
 * entries appear under a git-panel target, and a click is forwarded by id to a
 * fresh resolution (the platform disposes the occurrence that built the menu
 * before it runs the action).
 */
import { expect, it } from 'vitest'

import { CHANGE_FILE_VIEWS, DIRECTORY_VIEWS, FILE_VIEWS, IMAGE_VIEWS, platformActions } from '../src/client/testkit.ts'
import type { ContextMenusService, MenuAction, MenuActionView, MenuTrigger } from '../src/client/menu-types.ts'

/** The canned action list: one fixed list, or one per `resolve` call. */
type CannedViews = readonly MenuActionView[] | ((call: number) => readonly MenuActionView[])

/** One recorded `select` call. */
interface SelectCall {
  readonly id: string
  readonly target: MenuTrigger
  readonly views: readonly MenuActionView[]
}

/** The `contextMenus` members the proxy never calls, over one `resolve`. */
function menusWith (resolve: ContextMenusService['resolve']): ContextMenusService {
  return { resolve, register: () => () => {}, notify: () => {}, close: () => {} }
}

/** A stand-in `contextMenus` service holding one canned action list. */
function fakeService (views: CannedViews, options: { readonly ready?: Promise<void> } = {}) {
  const calls: { resolve: number; select: SelectCall[]; dispose: number } = { resolve: 0, select: [], dispose: 0 }
  const service: ContextMenusService = menusWith((target) => {
    calls.resolve += 1
    const state = { target, views: typeof views === 'function' ? views(calls.resolve) : views }
    return {
      source: { getSnapshot: () => state.views },
      ready: options.ready ?? Promise.resolve(),
      select: (id) => { calls.select.push({ id, target: state.target, views: state.views }) },
      dispose: () => { calls.dispose += 1 },
    }
  })
  return { service, calls }
}

/** The single action `platformActions` returned; every case here asks for one. */
async function onlyAction (...args: Parameters<typeof platformActions>): Promise<MenuAction> {
  const action = (await platformActions(...args))[0]
  if (action === undefined) throw new Error('expected one platform action')
  return action
}

/** The action's click handler; every case here asserts the proxy supplied one. */
async function runAction (action: MenuAction): Promise<void> {
  const run = action.run
  if (run === undefined) throw new Error('expected a runnable action')
  await run()
}

/** The action's submenu; the case here asserts the nested action was kept whole. */
function actionChildren (action: MenuAction): readonly MenuAction[] {
  const children = action.children
  if (children === undefined) throw new Error('expected a submenu')
  return children
}

const target = { kind: 'file', value: { sessionId: 's', path: '/work/a.ts' } }

it('platformActions keeps the whitelisted ids and drops the rest', async () => {
  const { service } = fakeService([
    { id: 'open-in-app.file/sidebar', label: 'Open in sidebar' },
    { id: 'open-in-app.file/float', label: 'Open in floating pane' },
    { id: 'open-in-app.file/copyPath', label: 'Copy path' },
    { id: 'file-actions.file/download', label: 'Download' },
  ])
  const actions = await platformActions(service, target, FILE_VIEWS, new AbortController().signal)
  expect(actions.map(a => a.id)).toEqual([
    'open-in-app.file/float',
    'open-in-app.file/copyPath',
    'file-actions.file/download',
  ])
})

it('the file whitelist never carries "open in sidebar"', () => {
  expect(!FILE_VIEWS.includes('open-in-app.file/sidebar')).toBeTruthy()
  // Every kept id belongs to a contribution the platform registers for `file`.
  for (const id of FILE_VIEWS) expect(id).toMatch(/^(?:open-in-app\.file|file-actions\.file|reference\.file)\//)
  // The platform's "Add to chat" (dsh 0.2.3+) is borrowed, not reimplemented.
  expect(FILE_VIEWS.includes('reference.file/addToChat')).toBeTruthy()
  for (const id of DIRECTORY_VIEWS) expect(id).toMatch(/^open-in-app\.directory\//)
  for (const id of IMAGE_VIEWS) expect(id).toMatch(/^file-actions\.image\//)
})

it('platformActions copies the label, icon, disabled and danger flags', async () => {
  const { service } = fakeService([
    { id: 'open-in-app.file/open', label: 'Open with Code', disabled: true, danger: true, icon: { key: 'open-in-app.application', src: 'data:image/png;base64,AA' } },
  ])
  const action = await onlyAction(service, target, FILE_VIEWS, new AbortController().signal)
  expect(action.label).toBe('Open with Code')
  expect(action.disabled).toBe(true)
  expect(action.danger).toBe(true)
  expect(action.icon).toEqual({ key: 'open-in-app.application', src: 'data:image/png;base64,AA' })
})

it('a click forwards the id to a fresh resolution and disposes both occurrences', async () => {
  const { service, calls } = fakeService([{ id: 'open-in-app.file/float', label: 'Float' }])
  const action = await onlyAction(service, target, FILE_VIEWS, new AbortController().signal)
  await runAction(action)
  expect(calls.select.map(s => s.id)).toEqual(['open-in-app.file/float'])
  // One resolution for the menu, one for the click. The menu's own occurrence
  // cannot be reused: the platform disposes it (aborting this signal) before it
  // runs the chosen action.
  expect(calls.resolve).toBe(2)
  expect(calls.dispose).toBe(2)
})

it('a click on an id the platform no longer offers rejects instead of running another action', async () => {
  let n = 0
  const { service } = fakeService(() => (++n === 1 ? [{ id: 'open-in-app.file/float', label: 'Float' }] : []))
  const action = await onlyAction(service, target, FILE_VIEWS, new AbortController().signal)
  await expect(() => runAction(action)).rejects.toThrow(/menu action unavailable/)
})

it('platformActions returns what is ready when the platform misses the budget', async () => {
  const never = new Promise<void>(() => {})
  const { service, calls } = fakeService([], { ready: never })
  const started = Date.now()
  const actions = await platformActions(service, target, FILE_VIEWS, new AbortController().signal, { budgetMs: 20 })
  expect(actions).toEqual([])
  expect(Date.now() - started < 500, 'the budget bounds the wait').toBeTruthy()
  expect(calls.dispose, 'the abandoned occurrence is disposed').toBe(1)
})

it('an aborted lifetime returns no actions', async () => {
  const { service } = fakeService([{ id: 'open-in-app.file/float', label: 'Float' }])
  const aborted = new AbortController()
  aborted.abort()
  expect(await platformActions(service, target, FILE_VIEWS, aborted.signal)).toEqual([])
})

it('a rejected preparation degrades to no platform group', async () => {
  const { service } = fakeService([], { ready: Promise.reject(new Error('boom')) })
  expect(await platformActions(service, target, FILE_VIEWS, new AbortController().signal)).toEqual([])
})

it('a submenu is kept whole under a whitelisted parent', async () => {
  const { service } = fakeService([{
    id: 'open-in-app.file/open',
    label: 'Open with…',
    children: [{ id: 'open-in-app.file/open/code', label: 'Code' }],
  }])
  const action = await onlyAction(service, target, FILE_VIEWS, new AbortController().signal)
  expect(action.label).toBe('Open with…')
  expect(actionChildren(action).map(c => c.id)).toEqual(['open-in-app.file/open/code'])
})

it('the changes whitelist borrows only sidebar, without broadening the browser whitelist', async () => {
  const { service } = fakeService([
    { id: 'open-in-app.file/sidebar', label: 'Sidebar', disabled: true, icon: { key: 'open-in-app.sidebar' } },
    { id: 'open-in-app.file/float', label: 'Float' },
  ])
  const action = await onlyAction(service, target, CHANGE_FILE_VIEWS, new AbortController().signal)
  expect(CHANGE_FILE_VIEWS).toEqual(['open-in-app.file/sidebar'])
  expect(!FILE_VIEWS.includes(action.id)).toBeTruthy()
  expect(action.disabled).toBe(true)
  expect(action.icon).toEqual({ key: 'open-in-app.sidebar' })
})

it('a guarded action checks before and after its fresh async resolution', async () => {
  let valid = true
  let release: (() => void) | undefined
  const clicked = new Promise<void>((resolve) => { release = resolve })
  const calls: string[] = []
  let resolves = 0
  const sidebar = CHANGE_FILE_VIEWS[0]
  if (sidebar === undefined) throw new Error('expected a changes view id')
  const service = menusWith(() => ({
    ready: ++resolves === 1 ? Promise.resolve() : clicked,
    source: { getSnapshot: () => [{ id: sidebar, label: 'Sidebar' }] },
    select: id => calls.push(id), dispose: () => {},
  }))
  const action = await onlyAction(service, target, CHANGE_FILE_VIEWS, new AbortController().signal, { canRun: () => valid })
  const pending = runAction(action)
  valid = false
  if (release === undefined) throw new Error('expected the pending platform resolution')
  release()
  await pending
  expect(calls, 'the owner changed during the click resolution').toEqual([])
  await runAction(action)
  expect(resolves, 'a withdrawn target cannot even start another resolution').toBe(2)
})

it('a synchronous platform resolver failure degrades to no group', async () => {
  const service = menusWith(() => { throw new Error('withdrawn') })
  expect(await platformActions(service, target, CHANGE_FILE_VIEWS, new AbortController().signal)).toEqual([])
})
