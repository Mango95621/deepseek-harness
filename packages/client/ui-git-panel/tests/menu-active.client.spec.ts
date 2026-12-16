/**
 * useMenuActive: whether the platform's shared context-menu popup is open.
 *
 * Surfaces drawn at the cursor consult it so they are not painted underneath the
 * popup, so the promises are: a host with no menu package reports "closed"
 * without subscribing to anything, the popup's captured target decides the
 * answer (`null` = dismissed), the hook follows the store while it publishes,
 * and switching to another menu face re-subscribes instead of reading the old
 * one. `getSnapshot` is also the server-rendering read, so it must answer
 * without a subscription.
 */
import { expect, describe, it } from 'vitest'

import { mount } from './hook-harness.ts'
import { useMenuActive } from '../src/client/use-menu-active.ts'
import type { MenuSnapshot } from '../src/client/menu-types.ts'

/** The platform's popup store: the test publishes the captured target. */
function menuStore (initial: unknown): MenuSnapshot<unknown> & {
  publish: (next: unknown) => void
  subscribers: () => number
} {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe (listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish (next: unknown) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    subscribers: () => listeners.size,
  }
}

describe('useMenuActive', () => {
  it('reports closed and subscribes to nothing when the host has no menu package', () => {
    const driver = mount(() => useMenuActive(undefined))
    expect(driver.value).toBe(false)
    // The returned unsubscribe must be callable by the platform either way.
    expect(() => { driver.unmount() }).not.toThrow()
  })

  it('reports closed while the platform has no captured target', () => {
    const store = menuStore(null)
    const driver = mount(() => useMenuActive(store))
    expect(driver.value).toBe(false)
    expect(store.subscribers(), 'an open popup is what the store is watched for').toBe(1)
    driver.unmount()
    expect(store.subscribers()).toBe(0)
  })

  it('reports open once a target is captured, and closed again once it is dismissed', () => {
    const store = menuStore(null)
    const driver = mount(() => useMenuActive(store))
    store.publish({ kind: 'gitPanel.branch', value: {} })
    driver.rerender()
    expect(driver.value).toBe(true)
    store.publish(null)
    driver.rerender()
    expect(driver.value).toBe(false)
    driver.unmount()
  })

  it('moves to the new menu face when the panel is handed another one', () => {
    const first = menuStore({ kind: 'a' })
    const second = menuStore(null)
    let active: MenuSnapshot<unknown> | undefined = first
    const driver = mount(() => useMenuActive(active))
    expect(driver.value).toBe(true)
    active = second
    driver.rerender()
    expect(driver.value, 'the new face carries no popup').toBe(false)
    expect(first.subscribers(), 'the previous face is released').toBe(0)
    expect(second.subscribers()).toBe(1)
    driver.unmount()
    expect(second.subscribers()).toBe(0)
  })

  it('stops reading the previous menu face after switching', () => {
    const first = menuStore(null)
    const second = menuStore(null)
    let active: MenuSnapshot<unknown> | undefined = first
    const driver = mount(() => useMenuActive(active))
    active = second
    driver.rerender()
    first.publish({ kind: 'gitPanel.branch' })
    driver.rerender()
    expect(driver.value, 'a popup on the abandoned face is not this panel\'s').toBe(false)
    second.publish({ kind: 'gitPanel.branch' })
    driver.rerender()
    expect(driver.value).toBe(true)
    driver.unmount()
  })
})
