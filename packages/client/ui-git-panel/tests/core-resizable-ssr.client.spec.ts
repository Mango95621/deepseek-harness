/**
 * The resizable column and the stacked split on a host with no browser.
 *
 * Both hooks are reached during a server render and in a webview without
 * storage, so every browser-only affordance is guarded: no window to observe
 * pointer moves on, no document to style the drag cursor on, no storage to
 * persist into. None of that may stop the hook from rendering a size.
 */
import { afterEach, beforeEach, expect, it, describe, vi } from 'vitest'

import { mount } from './hook-harness.ts'
import { useResizableColumn } from '../src/client/resizable.ts'

/**
 * The stacked split keeps its ratio in module state, so each case needs its own
 * module instance: a shared one would carry the previous case's drag into the
 * next case's default.
 */
async function freshStackedSplit(): Promise<typeof import('../src/client/resizable.ts')['useStackedSplit']> {
  vi.resetModules()
  const mod = await import('../src/client/resizable.ts')
  return mod.useStackedSplit
}

const noop = (): void => {}

beforeEach(() => {
  // The server has no browser globals; storage may be absent even where some
  // of them exist (a webview with localStorage disabled).
  vi.stubGlobal('window', undefined)
  vi.stubGlobal('document', undefined)
  vi.stubGlobal('localStorage', undefined)
})

afterEach(() => { vi.unstubAllGlobals() })

describe('useResizableColumn without a browser', () => {
  it('renders its default width and never subscribes to pointer moves', () => {
    const driver = mount(() => useResizableColumn({ storageKey: 'gp.ssr.col', initial: 210, min: 100, reserve: 50, edge: 'end' }))
    expect(driver.value.width).toBe(210)
    driver.unmount()
  })

  it('records a press without a document to style', () => {
    const driver = mount(() => useResizableColumn({ storageKey: 'gp.ssr.col', initial: 210, min: 100, reserve: 50, edge: 'end' }))
    let prevented = 0
    expect(() => {
      driver.value.divider.props.onPointerDown({ clientX: 40, preventDefault: () => { prevented += 1 } })
    }).not.toThrow()
    expect(prevented, 'the divider still claims the gesture').toBe(1)
    driver.unmount()
  })

  it('resets to the default width on a double click without storage to write to', () => {
    const driver = mount(() => useResizableColumn({ storageKey: 'gp.ssr.col', initial: 210, min: 100, reserve: 50, edge: 'end' }))
    expect(() => { driver.value.divider.props.onDoubleClick() }).not.toThrow()
    expect(driver.value.width).toBe(210)
    driver.unmount()
  })
})

/** A window that only records the pointer listeners a drag installs. */
function fakeWindow() {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const setOf = (type: string): Set<(event: unknown) => void> => {
    const existing = listeners.get(type)
    if (existing !== undefined) return existing
    const created = new Set<(event: unknown) => void>()
    listeners.set(type, created)
    return created
  }
  return {
    addEventListener: (type: string, fn: (event: unknown) => void) => { setOf(type).add(fn) },
    removeEventListener: (type: string, fn: (event: unknown) => void) => { setOf(type).delete(fn) },
    fire(type: string, event: unknown) { for (const fn of [...setOf(type)]) fn(event) },
    count(type: string): number { return setOf(type).size },
  }
}

/**
 * A press target whose parent is the band container the hook measures against.
 * @param clientHeight - the height the hook reads off that parent.
 * @returns the event target a pointer-down carries.
 */
function targetOf(clientHeight: number): EventTarget {
  return Object.assign(new EventTarget(), { parentElement: { clientHeight } })
}

describe('a drag on a host with no document and no storage', () => {
  it('resizes the column and forgets the width on release', () => {
    const window = fakeWindow()
    vi.stubGlobal('window', window)
    const driver = mount(() => useResizableColumn({ storageKey: 'gp.ssr.col', initial: 210, min: 100, reserve: 50, edge: 'end' }))

    // A release with no press in flight is a no-op.
    window.fire('pointerup', {})
    expect(window.count('pointermove'), 'the listeners are installed once, on mount').toBe(1)

    driver.value.divider.props.onPointerDown({ clientX: 0, preventDefault: noop })
    window.fire('pointermove', { clientX: 40 })
    driver.rerender()
    expect(driver.value.width).toBe(250)

    window.fire('pointerup', {})
    driver.rerender()
    expect(driver.value.width, 'the width stays for the session even without storage').toBe(250)
    driver.unmount()
  })

  it('moves the stacked bands and keeps the ratio for the session', async () => {
    const window = fakeWindow()
    vi.stubGlobal('window', window)
    const useStackedSplit = await freshStackedSplit()
    const driver = mount(() => useStackedSplit())

    driver.value.dividerProps.onPointerDown({
      clientY: 0, preventDefault: noop,
      currentTarget: targetOf(200),
    })
    window.fire('pointermove', { clientY: 80 })
    driver.rerender()
    expect(driver.value.pct, 'a band cannot take the whole panel').toBe(75)

    window.fire('pointerup', {})
    driver.rerender()
    expect(driver.value.pct).toBe(75)
    expect(window.count('pointermove'), 'the release detaches the drag').toBe(0)
    driver.unmount()
  })
})

describe('useStackedSplit without a browser', () => {
  it('starts at the default share with no stored ratio to read', async () => {
    const useStackedSplit = await freshStackedSplit()
    const driver = mount(() => useStackedSplit())
    expect(driver.value.pct).toBe(55)
    driver.unmount()
  })

  it('ignores a press with no measurable divider', async () => {
    const useStackedSplit = await freshStackedSplit()
    const driver = mount(() => useStackedSplit('Reset split'))
    expect(() => {
      driver.value.dividerProps.onPointerDown({ clientY: 100, preventDefault: noop, currentTarget: null })
    }).not.toThrow()
    expect(driver.value.pct, 'a press with nothing to measure cannot move the bands').toBe(55)
    driver.unmount()
  })

  it('restores the default share on a double click without storage to write to', async () => {
    const useStackedSplit = await freshStackedSplit()
    const driver = mount(() => useStackedSplit('Reset split'))
    expect(() => { driver.value.dividerProps.onDoubleClick() }).not.toThrow()
    expect(driver.value.pct).toBe(55)
    driver.unmount()
  })

  it('hands the reset hint to whichever surface renders the divider', async () => {
    const useStackedSplit = await freshStackedSplit()
    const hinted = mount(() => useStackedSplit('Reset split'))
    const bare = mount(() => useStackedSplit())
    expect(hinted.value.dividerProps.title).toBe('Reset split')
    expect(bare.value.dividerProps.title).toBe(undefined)
    hinted.unmount()
    bare.unmount()
  })
})
