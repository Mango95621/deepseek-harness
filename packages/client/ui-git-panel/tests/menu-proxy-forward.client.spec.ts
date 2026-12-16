/**
 * Forwarding one proxied entry to the platform.
 *
 * The click re-resolves the platform's menu instead of reusing the occurrence
 * that built it, so the id is looked up in whatever the platform offers *now*:
 * a grouped submenu, a disabled entry and a withdrawn id all have to be honoured
 * rather than acted on.
 */
import { expect, it } from 'vitest'

import { FILE_VIEWS, platformActions } from '../src/client/testkit.ts'
import type { ContextMenusService, MenuAction, MenuActionView, MenuTrigger } from '../src/client/menu-types.ts'

/** A canned list per `resolve` call; a function sees the call number. */
type Canned = readonly MenuActionView[] | ((call: number) => readonly MenuActionView[])

/** A stand-in `contextMenus` service holding canned lists, one per resolution. */
function fakeService (views: Canned) {
  const calls: {
    resolve: number
    select: Array<{ id: string; target: MenuTrigger }>
    dispose: number
  } = { resolve: 0, select: [], dispose: 0 }
  const service: ContextMenusService = {
    register: () => () => {},
    notify: () => {},
    close: () => {},
    resolve: (target) => {
      calls.resolve += 1
      const state = { target, views: typeof views === 'function' ? views(calls.resolve) : views }
      return {
        source: { getSnapshot: () => state.views },
        ready: Promise.resolve(),
        select: (id) => { calls.select.push({ id, target: state.target }) },
        dispose: () => { calls.dispose += 1 },
      }
    },
  }
  return { service, calls }
}

const target: MenuTrigger = { kind: 'file', value: { sessionId: 's', path: '/work/a.ts' } }

/** The single action this proxy returned; every case here asks for one. */
async function onlyAction (service: ContextMenusService, allow = FILE_VIEWS): Promise<MenuAction> {
  const actions = await platformActions(service, target, allow, new AbortController().signal)
  const action = actions[0]
  if (action === undefined) throw new Error('expected one platform action')
  return action
}

/** The action's click handler; every case here asserts the proxy supplied one. */
async function runAction (action: MenuAction): Promise<void> {
  const run = action.run
  if (run === undefined) throw new Error('expected a runnable action')
  await run()
}

it('the destructive and separator flags survive the projection', async () => {
  const { service } = fakeService([
    { id: 'file-actions.file/download', label: 'Download', separatorBefore: true, danger: true },
  ])
  const action = await onlyAction(service)
  expect(action.separatorBefore).toBe(true)
  expect(action.danger).toBe(true)
})

it('a click on an entry the platform has since disabled runs nothing', async () => {
  const { service, calls } = fakeService([{ id: 'file-actions.file/download', label: 'Download', disabled: true }])
  const action = await onlyAction(service)
  await runAction(action)
  expect(calls.select, 'a disabled entry is never selected').toEqual([])
  expect(calls.dispose, 'the occurrence is released either way').toBe(2)
})

it('a click finds the id wherever the platform grouped it in the fresh menu', async () => {
  // The menu that opened offered the id at the top level; by the time the click
  // lands the platform has regrouped it under a parent, and the parent's own
  // children are searched rather than skipped.
  const { service, calls } = fakeService(call => (call === 1
    ? [{ id: 'open-in-app.file/float', label: 'Float' }]
    : [
      { id: 'open-in-app.directory/reveal', label: 'Reveal' },
      { id: 'file-actions.group', label: 'More', children: [{ id: 'open-in-app.file/float', label: 'Float' }] },
    ]))
  const action = await onlyAction(service)
  await runAction(action)
  expect(calls.select.map(s => s.id)).toEqual(['open-in-app.file/float'])
})
