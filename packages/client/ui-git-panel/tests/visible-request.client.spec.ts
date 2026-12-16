/**
 * useVisibleRequest: the single-flight, visibility-gated loader behind every
 * query surface (history, diff, branches, image diff).
 *
 * Its callers pass the same query key they render from, so these cases pin what
 * they rely on: a hidden surface (by prop or by the live page check) starts no
 * request, one key has at most one request in flight and both callers are
 * handed the same promise, the two currency checks it hands a loader stop being
 * true the moment the key is replaced or the component unmounts, a rejection is
 * reported once and only for the request it belongs to, and a settled request
 * frees the slot whether or not a newer one already took it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { mount } from './hook-harness.ts'
import { useVisibleRequest } from '../src/client/use-visible-request.ts'
import type { QueryKey } from '../src/client/query-key.ts'

/** One request the test settles by hand. */
function pending (): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  // Mark handled so an unhandled-rejection report never races the assertion.
  promise.catch(() => {})
  return { promise, resolve, reject }
}

/** A loader that records its calls and their currency checks. */
function loader () {
  const calls: { isCurrent: () => boolean; canContinue: () => boolean; request: ReturnType<typeof pending> }[] = []
  const load: Load = (isCurrent, canContinue) => {
    const request = pending()
    calls.push({ isCurrent, canContinue, request })
    return request.promise
  }
  return { calls, load }
}

/** What a surface asks for: a load, plus the two checks it may publish through. */
type Load = (isCurrent: () => boolean, canContinue: () => boolean) => Promise<void>

/** Drive the hook with props the test can change between renders. */
function surface (key: QueryKey, visible: boolean, load: Load, onError: () => void) {
  let props = { key, visible, load, onError }
  const driver = mount(() => useVisibleRequest(props.key, props.visible, props.load, props.onError))
  return { driver, set (next: Partial<typeof props>) { props = { ...props, ...next }; driver.rerender() } }
}

/** Let every pending promise chain (catch → finally) run out. */
const drain = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }

afterEach(() => { vi.unstubAllGlobals() })

describe('useVisibleRequest gating', () => {
  it('starts no request while its surface is hidden', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], false, l.load, () => {}))
    expect(l.calls, 'a hidden surface must not read').toHaveLength(0)
    await d.value()
    expect(l.calls).toHaveLength(0)
    d.unmount()
  })

  it('loads once when its surface is visible', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    expect(l.calls).toHaveLength(1)
    l.calls[0]!.request.resolve()
    await d.settle()
    d.unmount()
  })

  it('starts a request when a hidden surface becomes visible', async () => {
    const l = loader()
    const s = surface(['session', 'history'], false, l.load, () => {})
    expect(l.calls).toHaveLength(0)
    s.set({ visible: true })
    expect(l.calls).toHaveLength(1)
    s.driver.unmount()
  })

  it('starts no request while the page itself is hidden', async () => {
    vi.stubGlobal('document', { hidden: true })
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    expect(l.calls, 'the live page check covers the interval before React renders a visibility change').toHaveLength(0)
    await d.value()
    expect(l.calls).toHaveLength(0)
    d.unmount()
  })
})

describe('useVisibleRequest single flight', () => {
  it('hands the same promise to a second caller of the same key', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    const first = d.value()
    const second = d.value()
    expect(l.calls, 'one key has one request in flight').toHaveLength(1)
    expect(second).toBe(first)
    l.calls[0]!.request.resolve()
    await d.settle()
    d.unmount()
  })

  it('starts a fresh request once the previous one has settled', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    l.calls[0]!.request.resolve()
    await d.settle()
    void d.value()
    expect(l.calls, 'the settled request frees the slot').toHaveLength(2)
    l.calls[1]!.request.resolve()
    await d.settle()
    d.unmount()
  })

  it('starts a new request for a new key while the old one is still in flight', async () => {
    const l = loader()
    const s = surface(['session', 'history'], true, l.load, () => {})
    s.set({ key: ['session', 'branches'] })
    expect(l.calls).toHaveLength(2)
    // The superseded request settles first; it must not free the slot the new
    // request owns, so a later caller still joins the second request.
    l.calls[0]!.request.resolve()
    await drain()
    const joined = s.driver.value()
    expect(l.calls, 'the newer request keeps the slot').toHaveLength(2)
    expect(s.driver.value(), 'both callers share the newer request').toBe(joined)
    l.calls[1]!.request.resolve()
    await s.driver.settle()
    s.driver.unmount()
  })
})

describe('useVisibleRequest currency checks', () => {
  it('reports a request current while its key is still the rendered one', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    const call = l.calls[0]!
    expect(call.isCurrent()).toBe(true)
    expect(call.canContinue()).toBe(true)
    call.request.resolve()
    await d.settle()
    d.unmount()
  })

  it('retires the checks the moment the key is replaced', async () => {
    const l = loader()
    const s = surface(['session', 'history'], true, l.load, () => {})
    const call = l.calls[0]!
    s.set({ key: ['session', 'branches'] })
    expect(call.isCurrent(), 'a response for the previous key is no longer publishable').toBe(false)
    expect(call.canContinue()).toBe(false)
    l.calls[1]!.request.resolve()
    await s.driver.settle()
    s.driver.unmount()
  })

  it('stops a continuation once the page is hidden', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    const call = l.calls[0]!
    vi.stubGlobal('document', { hidden: true })
    expect(call.isCurrent(), 'the request is still the current one').toBe(true)
    expect(call.canContinue(), 'but it must not continue on a hidden page').toBe(false)
    call.request.resolve()
    await d.settle()
    d.unmount()
  })

  it('retires the checks when the surface unmounts', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    const call = l.calls[0]!
    d.unmount()
    expect(call.isCurrent()).toBe(false)
    expect(call.canContinue()).toBe(false)
    expect(l.calls, 'an unmounted surface starts no further request').toHaveLength(1)
    await d.value()
    expect(l.calls).toHaveLength(1)
  })
})

describe('useVisibleRequest failures', () => {
  it('reports a failed load to its owner once', async () => {
    let errors = 0
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => { errors++ }))
    l.calls[0]!.request.reject(new Error('transport'))
    await d.settle()
    expect(errors).toBe(1)
    d.unmount()
  })

  it('drops the failure of a request the surface has already left', async () => {
    let errors = 0
    const l = loader()
    const s = surface(['session', 'history'], true, l.load, () => { errors++ })
    s.set({ key: ['session', 'branches'] })
    l.calls[0]!.request.reject(new Error('transport'))
    await s.driver.settle()
    expect(errors, 'the stale request may not report on the new key').toBe(0)
    l.calls[1]!.request.resolve()
    await s.driver.settle()
    s.driver.unmount()
  })

  it('drops the failure of a load that settled after unmount', async () => {
    let errors = 0
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => { errors++ }))
    d.unmount()
    l.calls[0]!.request.reject(new Error('transport'))
    await Promise.resolve()
    await Promise.resolve()
    expect(errors).toBe(0)
  })

  it('loads again after a failure, so a retry is one call away', async () => {
    const l = loader()
    const d = mount(() => useVisibleRequest(['session', 'history'], true, l.load, () => {}))
    l.calls[0]!.request.reject(new Error('transport'))
    await d.settle()
    void d.value()
    expect(l.calls, 'a failed load stays eligible for the next tick').toHaveLength(2)
    l.calls[1]!.request.resolve()
    await d.settle()
    d.unmount()
  })
})
