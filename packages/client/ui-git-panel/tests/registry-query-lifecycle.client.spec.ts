import { expect, it, onTestFinished, vi } from 'vitest'

import { mount } from './hook-harness.ts'
import type { HookDriver } from './hook-harness.ts'
import { bindContext, controllerFor, disposeAll, pageVisibility, useGitQuerySignal, useGitView } from '../src/client/hookkit.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

const drain = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const IDLE_MS = 60_000

/** The client context the registry binds: the connection, plus the unrelated
 * members `ClientCtx` declares. Only `connection` is read back. */
function ctxWithConnection (
  call: (channel: string, endpoint: string, payload: { args: { request: { sessionId: string } } }) => Promise<unknown>,
): ClientCtx {
  return {
    get: () => ({ rpc: { call } }),
    effect: () => {},
    on: () => {},
    inject: () => {},
    locale: { register: () => {}, bind: () => (key: string) => key },
    slots: { inject: () => undefined, register: () => undefined },
  }
}

function setup() {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  let calls = 0
  let subscriptions = 0
  const subscribe = pageVisibility.subscribe
  pageVisibility.subscribe = (listener: () => void) => {
    subscriptions++
    const unsubscribe = subscribe(listener)
    return () => { subscriptions--; unsubscribe() }
  }
  bindContext(ctxWithConnection(async (_channel, endpoint, { args: { request } }) => {
    expect(endpoint).toBe('dbGitPanel/snapshot')
    calls++
    return { ok: true, value: { ok: true, value: {
      root: `/${request.sessionId}`, checkedAt: calls, stateFingerprint: 'same',
      refreshIntervalMs: 300_000, changes: [],
    } } }
  }))
  const mounts: Array<HookDriver<unknown>> = []
  onTestFinished(() => {
    for (const h of mounts) h.unmount()
    disposeAll()
    pageVisibility.subscribe = subscribe
    vi.useRealTimers()
  })
  return {
    get calls() { return calls },
    get subscriptions() { return subscriptions },
    mount<T> (hook: () => T): HookDriver<T> { const h = mount(hook, { autoRender: true }); mounts.push(h); return h },
    async advance (ms: number) { vi.advanceTimersByTime(ms); await drain() },
  }
}

it('a visible query leaf alone starts and retains its controller beyond the idle deadline', async () => {
  const f = setup()
  const h = f.mount(() => useGitQuerySignal('s', true, '/s'))
  const controller = controllerFor('s')
  await drain()
  expect(f.calls, 'query hook does not depend on a Panel business subscription').toBe(1)
  expect(h.value.queryVisible).toBe(true)
  expect(h.value.signal.tick).toBe(1)
  await f.advance(IDLE_MS * 2)
  expect(controllerFor('s')).toBe(controller)
  h.unmount()
  await f.advance(IDLE_MS - 1)
  expect(controllerFor('s')).toBe(controller)
  await f.advance(1)
  expect(controllerFor('s'), 'last subscriber releases the controller after the grace period').not.toBe(controller)
})

it('visible toggles cancel idle disposal and hidden leaves release their reference', async () => {
  const f = setup()
  let visible = true
  const h = f.mount(() => useGitQuerySignal('s', visible, '/s'))
  await drain()
  const controller = controllerFor('s')
  visible = false; h.rerender()
  await f.advance(IDLE_MS - 1)
  visible = true; h.rerender()
  await f.advance(IDLE_MS)
  expect(controllerFor('s'), 'reactivation cancels the earlier idle timer').toBe(controller)
  visible = false; h.rerender()
  await f.advance(IDLE_MS)
  expect(controllerFor('s'), 'hidden query leaf no longer retains the controller').not.toBe(controller)
})

it('inactive leaves do not create orphan controllers before activation or after idle disposal', async () => {
  const f = setup()
  let visible = false
  const h = f.mount(() => useGitQuerySignal('s', visible, '/s'))
  await drain()
  expect(f.subscriptions, 'initial hidden leaf creates no controller visibility subscription').toBe(0)
  expect(f.calls).toBe(0)
  h.rerender(); await drain()
  expect(f.subscriptions).toBe(0)
  visible = true; h.rerender(); await drain()
  expect(f.subscriptions).toBe(1)
  expect(f.calls).toBe(1)
  visible = false; h.rerender()
  await f.advance(IDLE_MS)
  expect(f.subscriptions, 'idle controller releases its visibility subscription').toBe(0)
  h.rerender(); await drain()
  expect(f.subscriptions, 'hidden rerender cannot recreate an unretained controller').toBe(0)
  expect(f.calls).toBe(1)
  visible = true; h.rerender(); await drain()
  expect(f.subscriptions).toBe(1)
  expect(f.calls, 'activation starts exactly one replacement controller').toBe(2)
})

it('query and business subscribers share one fetch and balance their references independently', async () => {
  const f = setup()
  const view = f.mount(() => useGitView('s'))
  const query = f.mount(() => useGitQuerySignal('s', true, '/s'))
  await drain()
  expect(f.calls, 'two mounting hooks do not queue a duplicate initial snapshot').toBe(1)
  const controller = controllerFor('s')
  query.unmount()
  await f.advance(IDLE_MS)
  expect(controllerFor('s'), 'business subscriber still retains the controller').toBe(controller)
  view.unmount()
  await f.advance(IDLE_MS)
  expect(controllerFor('s')).not.toBe(controller)
})

it('switching session releases the old controller and retains only the new session', async () => {
  const f = setup()
  let sid = 'old'
  const h = f.mount(() => useGitQuerySignal(sid, true, `/${sid}`))
  await drain()
  const old = controllerFor('old')
  sid = 'next'; h.rerender(); await drain()
  const next = controllerFor('next')
  expect(h.value.signal.root).toBe('/next')
  await f.advance(IDLE_MS)
  expect(controllerFor('old')).not.toBe(old)
  expect(controllerFor('next')).toBe(next)
})

it('plugin teardown clears idle timers and stale hook cleanup cannot release a replacement controller', async () => {
  const f = setup()
  const idle = f.mount(() => useGitQuerySignal('idle', true, '/idle'))
  const stale = f.mount(() => useGitQuerySignal('s', true, '/s'))
  await drain()
  idle.unmount()
  disposeAll()
  const replacementIdle = controllerFor('idle')
  const current = f.mount(() => useGitQuerySignal('s', true, '/s'))
  await drain()
  const replacement = controllerFor('s')
  stale.unmount()
  await f.advance(IDLE_MS * 2)
  expect(controllerFor('idle'), 'teardown cancels an old idle callback').toBe(replacementIdle)
  expect(controllerFor('s'), 'stale cleanup cannot decrement the replacement reference').toBe(replacement)
  expect(current.value.queryVisible).toBe(true)
})
