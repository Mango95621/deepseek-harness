/**
 * The panel's live mount state and the preference it is read from.
 *
 * `placement-state.ts` is what the pill reads outside any render to decide
 * where a click lands, and `placement-config.ts` is the one reader of the
 * settings mirror for that preference. The promises pinned here are the
 * degradation (a sidebar-only preference on a host with no sidebar is served
 * as `all`, never as nothing), the default that holds until the mirror
 * answers, and the follow: one report per real change, none after stop.
 */
import { afterEach, expect, it, describe } from 'vitest'

import { effectivePlacement, setChosenPlacement, setSidebarAvailable } from '../src/client/placement-state.ts'
import { readPlacementFromConfig, watchPlacement } from '../src/client/placement-config.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitPanelPlacement } from '../src/client/types.ts'

/** The mount state is a module singleton: every case starts from the default. */
function resetPlacement(): void {
  setSidebarAvailable(false)
  setChosenPlacement('all')
}

afterEach(() => { resetPlacement() })

describe('the live mount state', () => {
  it('starts at the default preference with the sidebar unavailable', () => {
    expect(effectivePlacement()).toBe('all')
  })

  it('serves the chosen preference once the host can', () => {
    setSidebarAvailable(true)
    expect(setChosenPlacement('sidebar')).toBe('sidebar')
    expect(effectivePlacement()).toBe('sidebar')
    setChosenPlacement('tab')
    expect(effectivePlacement()).toBe('tab')
  })

  it('coerces a raw stored value and reports what it stored', () => {
    // The value comes from the settings mirror, so it is `unknown` here: a
    // hand-edited profile must still land on a mount rather than on nothing.
    expect(setChosenPlacement('sidebar')).toBe('sidebar')
    expect(setChosenPlacement('nonsense'), 'the write reports the coerced value').toBe('all')
    expect(effectivePlacement()).toBe('all')
  })

  it('keeps the tab reachable when a sidebar-only preference meets a host without one', () => {
    setChosenPlacement('sidebar')
    setSidebarAvailable(false)
    expect(effectivePlacement(), 'the panel keeps an entry point rather than vanishing').toBe('all')
    setSidebarAvailable(true)
    expect(effectivePlacement(), 'and the preference takes effect when the sidebar arrives').toBe('sidebar')
  })
})

/** A settings mirror over one mutable namespace value. */
function mirrorWith(value: unknown, namespaces?: unknown[]) {
  const listeners = new Set<() => void>()
  let current = value
  const rows = (): unknown[] => namespaces ?? (current === undefined ? [] : [{ ns: 'dbGitPanel', schema: { dict: { placement: {} } }, value: current }])
  return {
    getSnapshot: () => ({ status: 'ready', view: { namespaces: rows() } }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensure: async () => {},
    listeners,
    put(next: unknown) { current = next; for (const listener of listeners) listener() },
  }
}

/** A client context whose only service is the settings form. */
function ctxWith(mirror: unknown): ClientCtx {
  return {
    get: (key: string) => (key === 'configForms' ? { describe: () => mirror } : undefined),
    effect() {}, on() {}, inject() {},
    slots: { inject() {}, register() {} },
    locale: { register() {}, bind: () => (s: string) => s },
  }
}

/** A client context with no settings form at all. */
function ctxWithoutSettings (): ClientCtx {
  return {
    get: () => undefined,
    effect () {}, on () {}, inject () {},
    slots: { inject () {}, register () {} },
    locale: { register () {}, bind: () => (s: string) => s },
  }
}

/** The tick `watchConfigValue` needs for its post-ensure report. */
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

describe('reading the preference from the mirror', () => {
  it('keeps the default until the mirror answers', () => {
    expect(readPlacementFromConfig(ctxWithoutSettings()), 'no settings surface').toBe('all')
    expect(readPlacementFromConfig(ctxWith(mirrorWith(undefined))), 'no answer yet').toBe('all')
  })

  it('reads the field this plugin stored', () => {
    expect(readPlacementFromConfig(ctxWith(mirrorWith({ placement: 'tab' })))).toBe('tab')
    expect(readPlacementFromConfig(ctxWith(mirrorWith({ placement: 'sidebar' })))).toBe('sidebar')
  })

  it('falls back for a value a newer or hand-edited profile wrote', () => {
    expect(readPlacementFromConfig(ctxWith(mirrorWith({ placement: 'nowhere' })))).toBe('all')
    expect(readPlacementFromConfig(ctxWith(mirrorWith({ placement: 3 })))).toBe('all')
    expect(readPlacementFromConfig(ctxWith(mirrorWith({ other: true }))), 'our namespace without the field').toBe('all')
  })
})

describe('following the preference', () => {
  it('reports a change once and ignores a rewrite of the same value', async () => {
    const mirror = mirrorWith({ placement: 'all' })
    const seen: GitPanelPlacement[] = []
    const stop = watchPlacement(ctxWith(mirror), (next) => { seen.push(next) })
    await flush()
    expect(seen, 'the value it started from is not a change').toEqual([])

    mirror.put({ placement: 'tab' })
    expect(seen).toEqual(['tab'])
    mirror.put({ placement: 'tab' })
    expect(seen, 'an unrelated rewrite reports nothing').toEqual(['tab'])
    mirror.put({ placement: 'sidebar' })
    expect(seen).toEqual(['tab', 'sidebar'])
    stop()
  })

  it('reports a value that arrives after the follow started', async () => {
    // The mirror holds no view yet; ensure() answers without notifying, so the
    // follow-up read is the only thing that can apply it.
    let view: unknown
    const mirror = {
      getSnapshot: () => ({ status: 'ready', view }),
      subscribe: () => () => {},
      ensure: async () => { view = { namespaces: [{ ns: 'dbGitPanel', schema: { dict: { placement: {} } }, value: { placement: 'tab' } }] } },
    }
    const seen: GitPanelPlacement[] = []
    const stop = watchPlacement(ctxWith(mirror), (next) => { seen.push(next) })
    await flush()
    expect(seen, 'the late answer is reported once').toEqual(['tab'])
    stop()
  })

  it('reports nothing more after stop, and stops watching the mirror', async () => {
    const mirror = mirrorWith({ placement: 'all' })
    const seen: GitPanelPlacement[] = []
    const stop = watchPlacement(ctxWith(mirror), (next) => { seen.push(next) })
    await flush()
    stop()
    const remaining = mirror.listeners.size
    mirror.put({ placement: 'tab' })
    await flush()
    expect(seen, 'a stopped follow reports nothing').toEqual([])
    expect(mirror.listeners.size, 'stop releases the mirror subscription').toBe(remaining)
  })

  it('keeps the default where the host has no settings surface at all', async () => {
    const seen: GitPanelPlacement[] = []
    const stop = watchPlacement(ctxWithoutSettings(), (next) => { seen.push(next) })
    await flush()
    expect(seen).toEqual([])
    stop()
  })
})
