// @vitest-environment jsdom
/**
 * The client plugin's `apply`: the slots it fills, the mounts it reconciles,
 * and everything it undoes on teardown.
 *
 * The panel's mount is a preference reduced to what the host can serve, and
 * the two mounts are registered and released independently — a preference
 * change is a release plus a registration, never a reload. What this spec pins
 * is that contract at its edges: a host without a right sidebar still gets the
 * conversation tab, a sidebar that arrives after the plugin takes effect
 * without a remount, a slot that answers with something other than a disposer
 * is reported rather than faked, and teardown releases every registration,
 * watcher and controller it took.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, inject as pluginInject, name as pluginName } from '../src/client/index.ts'
import { NS } from '../src/client/namespace.ts'
import { disposeAll } from '../src/client/registry.ts'
import { HIDE_COMPOSER_ATTR } from '../src/client/composer-hide.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

type AnyProps = Record<string, unknown>

/** What one `apply` did, as the platform would see it. */
interface Harness {
  readonly ctx: ClientCtx
  /** Every registration the plugin handed to a slot. */
  readonly registrations: Array<Record<string, unknown>>
  /** The slots whose registration has been released. */
  readonly released: string[]
  /** The labels of the effects the plugin holds. */
  readonly effects: string[]
  /** The services the plugin waited for through a deferred injection. */
  readonly injections: string[]
  readonly namespaces: string[]
  /** The component the platform would render for a registered slot. */
  component(name: string, index?: number): (props: AnyProps) => unknown
  /** Push a new value through the settings mirror the plugin follows. */
  put(value: Record<string, unknown>): void
  /** Run every deferred injection the plugin asked for. */
  deliver(): void
  /** Fire the connection-reset event the plugin subscribed to. */
  reset(): void
  /** Run the cleanup of every effect the plugin held. */
  teardown(): void
}

interface Options {
  /** The settings mirror's current namespace value. */
  value?: Record<string, unknown>
  /** Whether the host serves the right sidebar. */
  sidebar?: boolean
  /** Whether the host serves the context-menu package. */
  menus?: boolean
  /**
   * What `slots.inject` answers with: `'broken'` answers a non-function for
   * every slot, `'partial'` only for the ones `track` collects.
   */
  slotHandle?: 'ok' | 'broken' | 'partial'
  /** What `locale.register` answers with. */
  localeHandle?: 'ok' | 'none'
  /** What `ctx.on` answers with. */
  eventHandle?: 'ok' | 'none'
}

const t = (key: string): string => key

/** Whether a slot registration carried a component the platform could render. */
function isComponent(value: unknown): value is (props: AnyProps) => unknown {
  return typeof value === 'function'
}

function harness(options: Options = {}): Harness {
  const registrations: Array<Record<string, unknown>> = []
  const released: string[] = []
  const components = new Map<string, Array<(props: AnyProps) => unknown>>()
  const injections: Array<{ deps: string[]; cb: (ready: ClientCtx) => void }> = []
  const effects: Array<{ label: string; cleanup?: () => void }> = []
  const resetListeners: Array<() => void> = []
  const namespaces: string[] = []
  const listeners = new Set<() => void>()
  let current = options.value

  const mirror = {
    getSnapshot: () => (current === undefined
      ? { status: 'idle' }
      : { status: 'ready', view: { namespaces: [{ ns: NS, schema: { dict: { placement: {}, markerStyle: {}, hideComposer: {} } }, value: current }] } }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensure: async () => {},
  }

  const ctx: ClientCtx = {
    get: (key: string) => {
      if (key === 'configForms') return { describe: () => mirror, get: () => ({ set: async () => true }) }
      if (key === 'sidebarRightTabs') return options.sidebar === false ? undefined : { register: () => () => {} }
      if (key === 'contextMenus') return options.menus === false ? undefined : {
        register: () => () => {}, notify() {}, close() {}, resolve() {},
      }
      return undefined
    },
    effect: (cb: Parameters<ClientCtx['effect']>[0], label?: string) => {
      const entry: { label: string; cleanup?: () => void } = { label: label ?? '' }
      effects.push(entry)
      const cleanup = cb()
      if (typeof cleanup === 'function') entry.cleanup = cleanup
    },
    on: (event: string, listener: () => void) => {
      if (event === 'connection/reset') resetListeners.push(listener)
      return options.eventHandle === 'none' ? undefined : () => {}
    },
    inject: (deps: readonly string[], cb: (ready: ClientCtx) => void) => { injections.push({ deps: [...deps], cb }) },
    slots: {
      inject: (slot: string, provider: () => unknown) => {
        provider()
        // A platform that answers an injection with something other than a
        // disposer has broken the slot contract; the plugin must say so rather
        // than pretend it holds a release it cannot call.
        if (options.slotHandle === 'broken') return 'not a disposer'
        // `'partial'` keeps the panel's own mount working and withholds the
        // handle for the registrations collected by `track`.
        if (options.slotHandle === 'partial' && slot !== 'conversation.view' && !slot.startsWith('sidebar.')) return 'not a disposer'
        return () => { released.push(slot) }
      },
      register: (registration: Record<string, unknown>, component: unknown) => {
        registrations.push(registration)
        const name = String(registration.name)
        const list = components.get(name) ?? []
        if (isComponent(component)) list.push(component)
        components.set(name, list)
        return () => {}
      },
    },
    locale: {
      register: (ns: string) => { namespaces.push(ns); return options.localeHandle === 'none' ? undefined : () => {} },
      bind: () => t,
    },
  }

  return {
    ctx, registrations, released, namespaces,
    get effects() { return effects.map(effect => effect.label) },
    get injections() { return injections.map(({ deps }) => deps.join(',')) },
    component(nam, index = 0) {
      const component = components.get(nam)?.[index]
      if (component === undefined) throw new Error(`no component registered for ${nam}[${index}]`)
      return component
    },
    put(value) { current = value; for (const listener of listeners) listener() },
    deliver() { for (const { cb } of injections.splice(0)) cb(ctx) },
    reset() { for (const listener of [...resetListeners]) listener() },
    teardown() { for (const effect of [...effects].reverse()) effect.cleanup?.() },
  }
}

const namesOf = (registered: Array<Record<string, unknown>>): string[] => registered.map(entry => String(entry.name))

beforeEach(() => {
  disposeAll()
  document.documentElement.removeAttribute(HIDE_COMPOSER_ATTR)
})

afterEach(() => {
  disposeAll()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute(HIDE_COMPOSER_ATTR)
})

describe('the plugin object', () => {
  it('declares exactly the services apply() consumes', () => {
    expect(pluginName).toBe('dsh-git-panel')
    expect([...pluginInject].sort()).toEqual(['connection', 'locale', 'slots'])
  })
})

describe('apply', () => {
  it('fills the panel tab, the marker pill and both install-identity config keys', () => {
    const h = harness()
    apply(h.ctx)
    h.deliver()
    const names = namesOf(h.registrations)
    expect(names).toContain('conversation.view')
    expect(names).toContain('conversation.input.left')
    expect(names).toContain('sidebar.right.pane.tab')
    expect(names.filter(entry => entry === 'plugins.bundle.config'), 'both install identities get a form').toHaveLength(2)
    expect(h.registrations.filter(entry => entry.name === 'plugins.bundle.config').map(entry => entry.key))
      .toEqual(['dsh-git-panel', '@xbzbing/dsh-git-panel'])
  })

  it('registers its dictionaries under the host service key', () => {
    const h = harness()
    apply(h.ctx)
    expect([...new Set(h.namespaces)]).toEqual([NS])
  })

  it('holds every contribution as a disposable effect', () => {
    const h = harness()
    apply(h.ctx)
    h.deliver()
    expect(h.effects).toContain('dsh-git-panel: dictionaries')
    expect(h.effects).toContain('dsh-git-panel: menus')
    expect(h.effects).toContain('dsh-git-panel: menu icons')
    expect(h.effects).toContain('dsh-git-panel: lifecycle')
  })

  it('waits for the optional services through deferred injections', () => {
    const h = harness()
    apply(h.ctx)
    expect(h.injections).toContain('contextMenus')
    expect(h.injections).toContain('sidebarRightTabs')
  })

  it('passes the session-scoped props on to the panel and the pill', () => {
    const h = harness()
    apply(h.ctx)
    const tab = h.component('conversation.view')
    const pill = h.component('conversation.input.left')
    const props: AnyProps = { sessionId: 's', useContextMenu: () => {}, useProjection: () => {} }
    expect(tab(props), 'a panel mounted with every prop the shell offers').toBeTruthy()
    expect(pill(props), 'a pill mounted with every prop the shell offers').toBeTruthy()
    expect(tab({}), 'a shell that passes nothing still renders').toBeTruthy()
    expect(pill({})).toBeTruthy()
  })

  it('labels the conversation tab from the dictionary', () => {
    const h = harness()
    apply(h.ctx)
    const tab = h.registrations.find(entry => entry.name === 'conversation.view')
    expect((tab?.label as () => string)(), 'the shell renders this text next to Chat').toBe('panel.tab')
  })

  it('follows the composer switch from the settings mirror', () => {
    const h = harness({ value: { placement: 'all' } })
    apply(h.ctx)
    expect(document.documentElement.hasAttribute(HIDE_COMPOSER_ATTR)).toBe(false)
    h.put({ placement: 'all', hideComposer: true })
    expect(document.documentElement.hasAttribute(HIDE_COMPOSER_ATTR), 'the marker hides the composer seat').toBe(true)
    h.put({ placement: 'all', hideComposer: false })
    expect(document.documentElement.hasAttribute(HIDE_COMPOSER_ATTR)).toBe(false)
  })

  it('gives the detail page a summary line and a configuration form', () => {
    const h = harness()
    apply(h.ctx)
    const form = h.component('plugins.bundle.config')
    expect(form({ view: 'summary' })).toBe('cfg.title')
    expect(form({}), 'the non-summary view is the form itself').toBeTruthy()
  })
})

describe('what the host can serve', () => {
  it('keeps the conversation tab when the host has no right sidebar', () => {
    const h = harness({ value: { placement: 'sidebar' }, sidebar: false })
    apply(h.ctx)
    h.deliver()
    expect(namesOf(h.registrations), 'a sidebar-only preference must not leave the panel with no entry point').toContain('conversation.view')
    expect(namesOf(h.registrations)).not.toContain('sidebar.right.pane.tab')
  })

  it('takes the sidebar alone when the host serves it', () => {
    const h = harness({ value: { placement: 'sidebar' }, sidebar: true })
    apply(h.ctx)
    expect(namesOf(h.registrations)).not.toContain('conversation.view')
    expect(namesOf(h.registrations)).toContain('sidebar.right.pane.tab')
    h.deliver()
    expect(namesOf(h.registrations).filter(entry => entry === 'sidebar.right.pane.tab'), 'the arrival re-registers nothing').toHaveLength(1)
  })

  it('reports a slot that answers with no disposer instead of faking a release', () => {
    const h = harness({ slotHandle: 'broken' })
    expect(() => { apply(h.ctx) }).toThrow(/slots\.inject must return a disposer/)
  })

  it('collects only the registrations it was handed a handle for', () => {
    const h = harness({ slotHandle: 'partial' })
    apply(h.ctx)
    h.teardown()
    expect(h.released).toContain('conversation.view')
    expect(h.released, 'a registration the host gave no handle for cannot be released later').not.toContain('conversation.input.left')
  })
})

describe('following the placement preference', () => {
  it('releases one mount and registers the other without a reload', () => {
    const h = harness({ value: { placement: 'all' }, sidebar: true })
    apply(h.ctx)
    expect(h.released).toEqual([])

    h.put({ placement: 'tab' })
    expect(h.released.some(slot => slot.startsWith('sidebar.')), 'the sidebar is the one that goes').toBe(true)
    expect(h.released, 'the conversation tab stays mounted').not.toContain('conversation.view')
    const afterTab = h.registrations.length

    h.put({ placement: 'sidebar' })
    expect(h.released).toContain('conversation.view')
    expect(h.registrations.length).toBeGreaterThan(afterTab)

    h.put({ placement: 'all' })
    expect(namesOf(h.registrations).filter(entry => entry === 'conversation.view').length).toBeGreaterThan(1)
    expect(namesOf(h.registrations).filter(entry => entry === 'sidebar.right.pane.tab').length).toBeGreaterThan(1)
  })

  it('reports one preference once, however often the mirror repeats it', () => {
    const h = harness({ value: { placement: 'all' }, sidebar: true })
    apply(h.ctx)
    const before = h.registrations.length
    h.put({ placement: 'all' })
    expect(h.registrations.length, 'an unchanged value is not a change').toBe(before)
  })

  it('reconciles once for the sidebar service even when the preference did not move', () => {
    const h = harness({ value: { placement: 'all' }, sidebar: true })
    apply(h.ctx)
    h.deliver()
    const names = namesOf(h.registrations)
    expect(names.filter(entry => entry === 'conversation.view'), 'the arriving service must not double-register').toHaveLength(1)
    expect(names.filter(entry => entry === 'sidebar.right.pane.tab')).toHaveLength(1)
  })
})

describe('teardown', () => {
  it('clears the composer marker it set', () => {
    const h = harness({ value: { placement: 'all', hideComposer: true }, sidebar: true })
    apply(h.ctx)
    expect(document.documentElement.hasAttribute(HIDE_COMPOSER_ATTR), 'the switch is applied on mount').toBe(true)
    h.teardown()
    expect(document.documentElement.hasAttribute(HIDE_COMPOSER_ATTR), 'a teardown must not leave a stale flag').toBe(false)
  })

  it('releases every mount it registered', () => {
    const h = harness({ value: { placement: 'all' }, sidebar: true })
    apply(h.ctx)
    h.deliver()
    h.teardown()
    for (const slot of ['conversation.view', 'conversation.input.left', 'sidebar.right.pane.tab']) {
      expect(h.released, slot + ' is released on teardown').toContain(slot)
    }
  })

  it('survives a host that refuses the event subscription and the locale registration', () => {
    const h = harness({ eventHandle: 'none', localeHandle: 'none', menus: false })
    expect(() => { apply(h.ctx); h.deliver(); h.teardown() }).not.toThrow()
  })

  it('re-samples on a connection reset', () => {
    const h = harness()
    apply(h.ctx)
    expect(() => { h.reset() }).not.toThrow()
  })
})

describe('a host with no document', () => {
  it('applies the composer switch nowhere and still mounts the panel', () => {
    vi.stubGlobal('document', undefined)
    const h = harness()
    expect(() => { apply(h.ctx) }).not.toThrow()
    expect(namesOf(h.registrations)).toContain('conversation.view')
    expect(() => { h.teardown() }).not.toThrow()
  })
})
