/**
 * The registration's two lifetimes: the borrowed group resolves against the
 * panel that raised the gesture (and contributes nothing once that panel has
 * unmounted), and releasing the registration is idempotent — a plugin that
 * unloads twice must not unregister a successor's contributions.
 */
import { expect, it } from 'vitest'

import { contextMenusOf, disposeMenuOwners, MENU_KIND, registerGitMenus, registerMenuOwner } from '../src/client/testkit.ts'
import type { GitMenuValue, MenuOwner } from '../src/client/menu-owners.ts'
import type { ContextMenusService, MenuContribution } from '../src/client/menu-types.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

/** A client context whose only interesting part is the service store. */
const ctxOf = (get: ClientCtx['get']): ClientCtx => ({
  get,
  effect: () => {},
  on: () => {},
  inject: () => {},
  slots: { inject: () => undefined, register: () => undefined },
  locale: { register: () => () => {}, bind: () => (key: string) => key },
})

/** A `contextMenus` stand-in that records what it was handed and what was released. */
function recorder () {
  const registered: MenuContribution[] = []
  const released: string[] = []
  const service: ContextMenusService = {
    register (contribution) {
      registered.push(contribution)
      return () => { released.push(contribution.id) }
    },
    notify: () => {},
    close: () => {},
    resolve: () => { throw new Error('the plugin registers no embedded occurrence') },
  }
  return { registered, released, service }
}

/**
 * Whether a recorded contribution is one this plugin registered, which is the
 * only kind that resolves the git values these cases raise.
 * @param contribution - the contribution the service was handed.
 * @returns whether it is a `git-panel` contribution.
 */
function isPanelContribution (contribution: MenuContribution): contribution is MenuContribution<GitMenuValue> {
  return contribution.id.startsWith('git-panel.')
}

/** The contribution registered under that id; the case here expects it to exist. */
function contributionFor (registered: readonly MenuContribution[], id: string): MenuContribution<GitMenuValue> {
  const found = registered.find(c => c.id === id)
  if (found === undefined) throw new Error(`no contribution registered as ${id}`)
  if (!isPanelContribution(found)) throw new Error(`not a git-panel contribution: ${id}`)
  return found
}

const fileTarget = (owner: string): GitMenuValue =>
  ({ sessionId: 's', owner, repo: '', path: 'a.ts', root: '/w', ignored: false })

it('the menu service is the host\'s, and only a face that can register counts', () => {
  const face = { register: () => () => {}, notify: () => {}, close: () => {}, resolve: () => {} }
  expect(contextMenusOf(ctxOf(key => (key === 'contextMenus' ? face : undefined)))).toBe(face)
  // A host that predates the menu package has no service at all; a face that
  // cannot register is one this plugin must not call.
  expect(contextMenusOf(ctxOf(() => undefined))).toBe(undefined)
  expect(contextMenusOf(ctxOf(() => ({ notify: () => {}, close: () => {}, resolve: () => {} })))).toBe(undefined)
})

it('the borrowed group answers from the panel that raised the gesture', async () => {
  disposeMenuOwners()
  const asked: { kind?: string; value?: GitMenuValue } = {}
  const owner: MenuOwner = {
    observe: () => [],
    own: () => [],
    borrowed: async (kind, value) => { asked.kind = kind; asked.value = value; return [{ id: 'platform', label: 'Float' }] },
  }
  registerMenuOwner('panel-9', owner)
  const { registered, service } = recorder()
  registerGitMenus(service)
  const value = fileTarget('panel-9')
  expect(await contributionFor(registered, 'git-panel.borrow.file').resolve(value, new AbortController().signal))
    .toEqual([{ id: 'platform', label: 'Float' }])
  expect(asked.kind).toBe(MENU_KIND.file)
  expect(asked.value).toBe(value)
})

it('a borrowed group whose panel unmounted contributes nothing', async () => {
  disposeMenuOwners()
  const { registered, service } = recorder()
  registerGitMenus(service)
  expect(await contributionFor(registered, 'git-panel.borrow.file').resolve(fileTarget('no-such-panel'), new AbortController().signal))
    .toEqual([])
})

it('releasing the registration twice unregisters each contribution once', () => {
  disposeMenuOwners()
  const { registered, released, service } = recorder()
  const release = registerGitMenus(service)
  expect(released).toEqual([])
  release()
  expect(released).toEqual(registered.map(c => c.id))
  release()
  expect(released, 'a second release is a no-op').toEqual(registered.map(c => c.id))
})
