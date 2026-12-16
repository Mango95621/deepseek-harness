/**
 * Deferred mounting of the optional context-menu service.
 *
 * The menus are awaited through a deferred injection rather than this plugin's
 * own `inject` list, so a shell without the context-menu package never blocks
 * the panel. What the mount promises is that both contributions — the entries
 * and the glyphs those entries name — are held as effects for the plugin's
 * lifetime, and that a host which answers the injection with no usable service
 * contributes nothing rather than registering into a slot that does not exist.
 */
import { expect, it, describe } from 'vitest'

import { mountGitMenus } from '../src/client/menu-mount.ts'
import { BORROWED_CONTRIBUTION_IDS, MENU_CONTRIBUTION_IDS } from '../src/client/menu-register.ts'
import { MENU_ICONS } from '../src/client/menu-icons.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

/** What one mount did, as the platform would see it. */
interface Mounted {
  /** Dependency lists the deferred injection was asked for. */
  readonly deps: string[][]
  /** The effect labels the plugin held its registrations under. */
  readonly effects: Array<string | undefined>
  /** Contribution ids the menu service was given. */
  readonly menuIds: string[]
  /** Icon keys the platform's icon slot was given. */
  readonly iconKeys: string[]
}

/**
 * Mount against a host that answers the injection.
 * @param service - the `contextMenus` face to answer with; `'foreign'` stands
 *   for a service-like object without `register`.
 * @returns the recorded mount.
 */
function mount(service: 'none' | 'real' | 'foreign' = 'real'): Mounted {
  const mounted: Mounted = { deps: [], effects: [], menuIds: [], iconKeys: [] }
  const face = service === 'none'
    ? undefined
    : service === 'foreign'
      ? { notify() {}, close() {}, resolve() {} }
      : { register: (contribution: { id: string }) => { mounted.menuIds.push(contribution.id); return () => {} } }
  const ready: ClientCtx = {
    get: (key: string) => (key === 'contextMenus' ? face : undefined),
    effect: (cb: Parameters<ClientCtx['effect']>[0], label?: string) => { mounted.effects.push(label); cb() },
    on: () => {},
    inject: () => {},
    slots: {
      inject: (_name: string, provider: () => unknown) => provider(),
      register: (registration: Record<string, unknown>) => {
        if (registration.key !== undefined) mounted.iconKeys.push(String(registration.key))
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
  }
  const ctx: ClientCtx = {
    get: () => undefined,
    effect: () => {}, on: () => {},
    inject: (deps: readonly string[], cb: (c: ClientCtx) => void) => { mounted.deps.push([...deps]); cb(ready) },
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
  }
  mountGitMenus(ctx)
  return mounted
}

describe('mountGitMenus', () => {
  it('waits for the service through a deferred injection, not its own inject list', () => {
    expect(mount('none').deps).toEqual([['contextMenus']])
  })

  it('holds the entries and their glyphs as effects for the plugin\'s lifetime', () => {
    const mounted = mount('real')
    expect(mounted.effects, 'each contribution is its own disposable effect').toEqual([
      'dsh-git-panel: menus', 'dsh-git-panel: menu icons',
    ])
    const families = [...Object.values(MENU_CONTRIBUTION_IDS), ...Object.values(BORROWED_CONTRIBUTION_IDS)]
    expect([...new Set(mounted.menuIds)].sort(), 'every menu family is contributed once').toEqual([...new Set(families)].sort())
    expect(mounted.menuIds).toHaveLength(families.length)
    expect(mounted.iconKeys, 'every glyph an entry names is registered').toEqual(Object.values(MENU_ICONS))
  })

  it('contributes nothing where the host answers without a menu service', () => {
    const mounted = mount('none')
    expect(mounted.deps, 'the injection is still awaited').toEqual([['contextMenus']])
    expect(mounted.effects).toEqual([])
    expect(mounted.menuIds).toEqual([])
  })

  it('rejects a service-like face that cannot register', () => {
    const mounted = mount('foreign')
    expect(mounted.effects, 'a face without register is not the menu service').toEqual([])
    expect(mounted.menuIds).toEqual([])
  })
})
