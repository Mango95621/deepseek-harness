/**
 * The per-session controller registry: what creates a controller, what keeps
 * one alive, and what a surface with no session gets.
 *
 * The registry is a module singleton shared by the pill and both panel tabs, so
 * the promises here are about sharing and lifetime: one controller per session,
 * one checkout observer per session, a reference count that disposes only after
 * the last subscriber has been gone for the idle grace period, and — for a
 * surface that has no session yet — an empty view and a refetch that is safe to
 * call rather than a controller nobody will release.
 */
import { expect, it, onTestFinished, vi, describe } from 'vitest'

import { mount } from './hook-harness.ts'
import type { HookDriver } from './hook-harness.ts'
import { bindContext, controllerFor, disposeAll, resyncAll, useCheckouts, useGitQuerySignal, useGitView } from '../src/client/hookkit.ts'
import { pageVisibility } from '../src/client/visibility.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitSnapshot } from '../src/client/types.ts'

const IDLE_MS = 60_000
const drain = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve() }

/** A host sample as the controller publishes it. */
function sample(sessionId: string, overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: `/${sessionId}`, branch: 'main', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
    remote: null, lastCommit: null, changes: [], stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 300_000, showInputPill: true,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false,
    detectCheckouts: true, repoLimit: 50, followSessionCheckout: true,
    checkedAt: 1, stateFingerprint: 'same',
    ...overrides,
  }
}

/** A context whose only service is a connection answering snapshots. */
function ctxWithConnection(call: (endpoint: string, request: { sessionId: string }) => Promise<unknown>): ClientCtx {
  return {
    get: () => ({
      rpc: {
        call: (_channel: string, endpoint: string, payload: { args: { request: { sessionId: string } } }) =>
          call(endpoint, payload.args.request),
      },
    }),
    effect: () => {}, on: () => {}, inject: () => {},
    locale: { register: () => {}, bind: () => (key: string) => key },
    slots: { inject: () => undefined, register: () => undefined },
  }
}

function setup() {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const endpoints: string[] = []
  bindContext(ctxWithConnection(async (endpoint, request) => {
    endpoints.push(endpoint)
    return { ok: true, value: { ok: true, value: sample(request.sessionId) } }
  }))
  const mounts: Array<{ unmount: () => void }> = []
  onTestFinished(() => {
    for (const h of mounts) h.unmount()
    disposeAll()
    vi.useRealTimers()
  })
  return {
    endpoints,
    /** Mount a hook. Renders are scheduled after a state change, as React does. */
    mount<T>(hook: () => T): HookDriver<T> {
      const h = mount(hook, { autoRender: true })
      mounts.push(h)
      return h
    },
    async advance(ms: number) { vi.advanceTimersByTime(ms); await drain() },
  }
}

describe('a surface with no session', () => {
  it('gets the empty checkout state and a refetch that does nothing', () => {
    const f = setup()
    const checkouts = f.mount(() => useCheckouts(undefined, true, null, false))
    expect(checkouts.value.list).toBe(null)
    expect(checkouts.value.ready).toBe(false)
    expect(checkouts.value.working).toBe(false)
    expect(() => { checkouts.value.refetch() }, 'a pill with no session can still wire an onRefetch').not.toThrow()
  })

  it('renders the cold view rather than creating a controller', () => {
    const f = setup()
    const view = f.mount(() => useGitView(undefined))
    expect(view.value).toEqual({ state: 'cold' })
    expect(f.endpoints, 'no session means no host read').toEqual([])
  })

  it('passes no controller to the query gate', async () => {
    const f = setup()
    const gate = f.mount(() => useGitQuerySignal(undefined, true, ''))
    await drain()
    expect(f.endpoints).toEqual([])
    expect(gate.value.signal.root, 'a gate with no controller reports no root').not.toBe(undefined)
  })

  it('observes but never creates a controller for a hidden leaf', async () => {
    const f = setup()
    const hidden = f.mount(() => useGitQuerySignal('s', false, '/s'))
    await drain()
    expect(f.endpoints, 'a hidden leaf must not create an unretained controller').toEqual([])
    expect(hidden.value.queryVisible).toBe(false)
  })
})

describe('sharing one session', () => {
  it('gives every surface the same controller and the same checkout observer', async () => {
    const f = setup()
    const view = f.mount(() => useGitView('s'))
    const first = f.mount(() => useCheckouts('s', true, '/s', false))
    const second = f.mount(() => useCheckouts('s', true, '/s', false))
    await drain()
    expect(first.value.list).toBe(second.value.list)
    expect(f.endpoints.filter(e => e === 'dbGitPanel/snapshot'), 'one sample serves every surface').toHaveLength(1)
    expect(f.endpoints.filter(e => e === 'dbGitPanel/query'), 'the observer is created once per session').toHaveLength(1)
    expect(view.value.state).toBe('ready')

    // The second surface found the observer the first one registered, so it
    // never created a second one; releasing it alone leaves the first's alive.
    second.unmount()
    await f.advance(IDLE_MS * 2)
    expect(controllerFor('s').getSnapshot().state).toBe('ready')
  })

  it('disposes the controller once the last subscriber has been gone for the grace period', async () => {
    const f = setup()
    const h = f.mount(() => useGitView('s'))
    await drain()
    const controller = controllerFor('s')
    h.unmount()
    await f.advance(IDLE_MS - 1)
    expect(controllerFor('s'), 'a remount inside the grace period revives the same controller').toBe(controller)
    await f.advance(1)
    expect(controllerFor('s').getSnapshot().state, 'the replacement starts cold').toBe('cold')
  })

  it('revives a controller whose idle timer has not fired yet', async () => {
    const f = setup()
    const first = f.mount(() => useGitView('revive'))
    await drain()
    const controller = controllerFor('revive')
    first.unmount()
    await f.advance(IDLE_MS - 1)
    const again = f.mount(() => useGitView('revive'))
    await drain()
    expect(controllerFor('revive')).toBe(controller)
    await f.advance(IDLE_MS * 2)
    expect(controllerFor('revive'), 'the idle callback was cancelled by the remount').toBe(controller)
    again.unmount()
  })

  it('ignores a stale cleanup that outlived its controller', async () => {
    const f = setup()
    const stale = f.mount(() => useGitView('stale'))
    await drain()
    const old = controllerFor('stale')
    disposeAll()
    const replacement = controllerFor('stale')
    stale.unmount()
    await f.advance(IDLE_MS * 2)
    expect(replacement).not.toBe(old)
    expect(controllerFor('stale'), 'an unmount from before the teardown must not dispose a replacement').toBe(replacement)
  })

  it('keeps the controller while any other surface still subscribes', async () => {
    const f = setup()
    const view = f.mount(() => useGitView('s'))
    const query = f.mount(() => useGitQuerySignal('s', true, '/s'))
    await drain()
    const controller = controllerFor('s')
    query.unmount()
    await f.advance(IDLE_MS)
    expect(controllerFor('s')).toBe(controller)
    view.unmount()
    await f.advance(IDLE_MS)
    expect(controllerFor('s')).not.toBe(controller)
  })
})

describe('the render/subscribe race', () => {
  it('renders the snapshot that published between the render and the subscription', async () => {
    // A sibling surface's render publishes before this hook's effect installs
    // its subscription; without the post-subscribe comparison the view would
    // stay on the render-time baseline until the next unrelated rerender.
    const f = setup()
    let seeded = false
    const h = f.mount(() => {
      const view = useGitView('race')
      if (!seeded) {
        seeded = true
        controllerFor('race').accept(sample('race'))
      }
      return view
    })
    await drain()
    expect(h.value.state).toBe('ready')
  })
})

describe('resync and teardown', () => {
  it('resyncs every live controller and invalidates every checkout observer', async () => {
    const f = setup()
    const h = f.mount(() => useCheckouts('s', true, '/s', false))
    await drain()
    const before = f.endpoints.length
    resyncAll()
    await drain()
    expect(f.endpoints.length, 'a resync re-reads the snapshot and the repository list').toBeGreaterThan(before)
    expect(h.value.ready, 'the old list is not authoritative while the replacement is in flight').toBe(false)
  })

  it('teardown disposes every controller and cancels every idle callback', async () => {
    const f = setup()
    const h = f.mount(() => useGitView('teardown'))
    await drain()
    const controller = controllerFor('teardown')
    h.unmount()
    disposeAll()
    expect(controller.getSnapshot(), 'the disposed controller keeps its last published view').toBeDefined()
    await f.advance(IDLE_MS * 2)
    expect(controllerFor('teardown'), 'a cancelled idle callback cannot dispose a fresh controller').not.toBe(controller)
  })
})

describe('a controller created before the context is bound', () => {
  it('fails at the transport layer rather than claiming git is missing', async () => {
    // The pill and the panel can ask for a controller in the window before
    // apply() binds the context. Reporting `git-unavailable` there would
    // degrade a healthy host to file-only mode over a startup race.
    vi.resetModules()
    const registry = await import('../src/client/registry.ts')
    const controller = registry.controllerFor('unbound')
    controller.ensure()
    await drain()
    expect(controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'transport' } })

    // The checkout observer a panel surface would create fails the same way,
    // rather than claiming the host has no git.
    const checkouts = mount(() => registry.useCheckouts('unbound-panel', true, null, true), { autoRender: true })
    await drain()
    expect(checkouts.value.ready).toBe(false)
    checkouts.unmount()
  })
})

describe('the visibility source', () => {
  it('is the shared page visibility the registry controllers observe', () => {
    expect(typeof pageVisibility.isVisible()).toBe('boolean')
  })
})
