/**
 * useViewportTracker attachment and release.
 *
 * Every virtualized list puts the returned callback ref on its scroll container,
 * and a compact-layout pane swap unmounts and remounts that container. So the
 * promises pinned here are the ones a re-attachment depends on: attaching a new
 * container first releases the previous one (its scroll listener and its
 * ResizeObserver), detaching leaves no listener behind, the scroll listener is
 * passive so a scroller's own scrolling is never blocked, a resize the observer
 * reports republishes the rect, and a host without ResizeObserver still tracks
 * scrolling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mount } from './hook-harness.ts'
import { useViewportTracker } from '../src/client/use-viewport.ts'

/** Stand-in for the platform observer: the test decides when a measure lands. */
class FakeResizeObserver {
  static live: FakeResizeObserver[] = []
  readonly observed: Element[] = []
  disconnected = 0
  readonly callback: ResizeObserverCallback

  constructor (callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.live.push(this)
  }

  observe (target: Element): void { this.observed.push(target) }
  unobserve (): void {}
  disconnect (): void { this.disconnected += 1 }
  fire (): void { this.callback([], this) }
}

/** The element members the tracker reads and subscribes through. */
interface ScrollHost {
  scrollTop: number
  clientHeight: number
  addEventListener (type: string, listener: () => void, options?: AddEventListenerOptions): void
  removeEventListener (type: string, listener: () => void): void
}

const asElement = (host: ScrollHost): HTMLElement => host as HTMLElement

/** A scroll container that records what the tracker attaches and removes. */
function container (top: number, height: number) {
  const handlers = new Map<string, () => void>()
  const added: { type: string; options?: AddEventListenerOptions }[] = []
  const removed: string[] = []
  const host: ScrollHost = {
    scrollTop: top,
    clientHeight: height,
    addEventListener (type, listener, options) {
      handlers.set(type, listener)
      added.push(options === undefined ? { type } : { type, options })
    },
    removeEventListener (type) { removed.push(type); handlers.delete(type) },
  }
  return {
    /** The mutable box, so the test can move the scroll position or resize it. */
    host,
    el: asElement(host), added, removed,
    scroll: () => handlers.get('scroll')?.(),
    hasScrollListener: () => handlers.has('scroll'),
  }
}

const lastObserver = (): FakeResizeObserver => {
  const observer = FakeResizeObserver.live.at(-1)
  if (observer === undefined) throw new Error('no ResizeObserver was constructed')
  return observer
}

beforeEach(() => { FakeResizeObserver.live = [] })
afterEach(() => { vi.unstubAllGlobals() })

describe('useViewportTracker attachment', () => {
  it('registers a passive scroll listener and observes the container', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const first = container(0, 400)
    const driver = mount(() => useViewportTracker())
    driver.value.setEl(first.el)
    expect(first.added).toEqual([{ type: 'scroll', options: { passive: true } }])
    expect(lastObserver().observed).toEqual([first.el])
    driver.unmount()
  })

  it('releases the previous container before taking a new one', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const first = container(0, 400)
    const second = container(120, 300)
    const driver = mount(() => useViewportTracker())
    driver.value.setEl(first.el)
    const previous = lastObserver()
    driver.value.setEl(second.el)
    expect(first.removed).toEqual(['scroll'])
    expect(first.hasScrollListener()).toBe(false)
    expect(previous.disconnected, 'the released container is no longer observed').toBe(1)
    expect(lastObserver().observed).toEqual([second.el])
    expect(driver.value.elRef.current).toBe(second.el)
    driver.rerender()
    expect(driver.value.viewport).toEqual({ top: 120, height: 300 })
    driver.unmount()
  })

  it('leaves the detached container with no listener and no element', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const host = container(40, 200)
    const driver = mount(() => useViewportTracker())
    driver.value.setEl(host.el)
    const observer = lastObserver()
    driver.value.setEl(null)
    expect(host.removed).toEqual(['scroll'])
    expect(observer.disconnected).toBe(1)
    expect(driver.value.elRef.current).toBe(null)
    driver.unmount()
  })

  it('republishes the rect when the observer reports a new height', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const view = container(0, 400)
    const driver = mount(() => useViewportTracker())
    driver.value.setEl(view.el)
    view.host.clientHeight = 640
    lastObserver().fire()
    driver.rerender()
    expect(driver.value.viewport).toEqual({ top: 0, height: 640 })
    driver.unmount()
  })

  it('keeps the published rect when a measure reports the same box', () => {
    // The object identity is the point: a resize callback that reports the
    // dimensions already published must not hand callers a new rect.
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const view = container(0, 400)
    const driver = mount(() => useViewportTracker())
    driver.value.setEl(view.el)
    driver.rerender()
    const published = driver.value.viewport
    lastObserver().fire()
    view.scroll()
    driver.rerender()
    expect(driver.value.viewport).toBe(published)
    driver.unmount()
  })

  it('still tracks scrolling on a host without ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const view = container(0, 400)
    const driver = mount(() => useViewportTracker())
    driver.value.setEl(view.el)
    expect(FakeResizeObserver.live, 'no observer can be constructed without one').toHaveLength(0)
    view.host.scrollTop = 250
    view.scroll()
    driver.rerender()
    expect(driver.value.viewport).toEqual({ top: 250, height: 400 })
    driver.unmount()
  })
})
