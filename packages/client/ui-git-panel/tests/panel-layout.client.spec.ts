// @vitest-environment jsdom
/**
 * usePanelLayout: the panel's measured box and the device's phone fact.
 *
 * The hook is only the measurement adapter for the policy in `panel-fit.ts`, so
 * these cases pin the adapter's own promises: width is quantized to 8px buckets
 * so a sidebar drag does not re-render the panel per pixel, a collapsed box
 * reports width 0 ("not measured") rather than reading as compact, the phone
 * fact comes from the device screen and pointer rather than the panel box, and
 * every listener the effects add is removed again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { usePanelLayout } from '../src/client/layout.ts'
import { COMPACT_BP, SHORT_BP } from '../src/client/panel-fit.ts'

/** Stand-in for the platform observer: the test decides when a measure is delivered. */
class FakeResizeObserver {
  static live: FakeResizeObserver[] = []
  readonly observed: Element[] = []
  disconnected = false
  readonly callback: ResizeObserverCallback

  constructor (callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.live.push(this)
  }

  observe (target: Element): void { this.observed.push(target) }
  unobserve (): void {}
  disconnect (): void { this.disconnected = true }
  /** Deliver one measure, as the platform does after a layout change. */
  fire (): void { this.callback([], this) }
}

function makeBox (width: number, height: number): HTMLElement {
  const el = document.createElement('div')
  resizeEl(el, width, height)
  return el
}

function resizeEl (el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { value: width, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: height, configurable: true })
}

const stubPointer = (coarse: boolean): void => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query === '(pointer: coarse)' }))
}

const stubScreen = (width: number, height: number): void => {
  vi.stubGlobal('screen', { width, height })
}

const mount = (el: HTMLElement | null): ReturnType<typeof renderHook<ReturnType<typeof usePanelLayout>, { el: HTMLElement | null }>> =>
  renderHook(({ el: box }: { el: HTMLElement | null }) => usePanelLayout(box), { initialProps: { el } })

const lastObserver = (): FakeResizeObserver => {
  const observer = FakeResizeObserver.live.at(-1)
  if (observer === undefined) throw new Error('no ResizeObserver was constructed')
  return observer
}

beforeEach(() => {
  FakeResizeObserver.live = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  stubScreen(1024, 768)
  stubPointer(false)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('usePanelLayout box measurement', () => {
  it('reports an unmeasured panel until a box is given', () => {
    const { result } = mount(null)
    expect(result.current).toEqual({ compact: false, short: false, width: 0, phone: false })
  })

  it('observes the box it was given and quantizes its width to an 8px bucket', () => {
    const el = makeBox(403, 900)
    const { result } = mount(el)
    expect(lastObserver().observed).toEqual([el])
    expect(result.current.width).toBe(400)
    expect(result.current.compact).toBe(true)
    expect(result.current.short).toBe(false)
  })

  it('rounds a width past the halfway point up to the next bucket', () => {
    const { result } = mount(makeBox(405, 900))
    expect(result.current.width).toBe(408)
  })

  it('keeps a nonzero width for a box narrower than one bucket', () => {
    // 0 is reserved for "not measured"; quantizing 1-3px down to it would skip
    // every width breakpoint.
    const { result } = mount(makeBox(2, 900))
    expect(result.current.width).toBe(8)
    expect(result.current.compact).toBe(true)
  })

  it('treats a collapsed box as unmeasured in that axis', () => {
    const zeroWidth = mount(makeBox(0, 900))
    expect(zeroWidth.result.current.width).toBe(0)
    expect(zeroWidth.result.current.compact).toBe(false)

    const zeroHeight = mount(makeBox(900, 0))
    expect(zeroHeight.result.current.short).toBe(false)
  })

  it('splits compact and short at their breakpoints', () => {
    // Compact is decided on the BUCKETED width, so the pair straddles COMPACT_BP
    // from one bucket below it to the bucket above.
    expect(mount(makeBox(COMPACT_BP - 4, 900)).result.current.compact).toBe(true)
    expect(mount(makeBox(COMPACT_BP + 4, 900)).result.current.compact).toBe(false)
    // Height is not bucketed, so short straddles its breakpoint exactly.
    expect(mount(makeBox(900, SHORT_BP)).result.current.short).toBe(true)
    expect(mount(makeBox(900, SHORT_BP + 8)).result.current.short).toBe(false)
  })

  it('re-measures when the observer reports a new box', () => {
    const el = makeBox(400, 900)
    const { result } = mount(el)
    expect(result.current).toEqual({ compact: true, short: false, width: 400, phone: false })

    resizeEl(el, 904, 400)
    act(() => { lastObserver().fire() })
    expect(result.current).toEqual({ compact: false, short: true, width: 904, phone: false })
  })

  it('keeps the published object when a measure reports the same box', () => {
    const el = makeBox(400, 900)
    const { result } = mount(el)
    expect(lastObserver().observed).toEqual([el])
    const first = result.current
    act(() => { lastObserver().fire() })
    expect(result.current).toBe(first)
  })
})

describe('usePanelLayout phone fact', () => {
  it('reads a phone-sized screen driven by a coarse pointer as a phone', () => {
    stubScreen(390, 844)
    stubPointer(true)
    expect(mount(makeBox(900, 900)).result.current.phone).toBe(true)
  })

  it('leaves a small screen with a fine pointer on the desktop path', () => {
    stubScreen(390, 844)
    expect(mount(makeBox(900, 900)).result.current.phone).toBe(false)
  })

  it('leaves a tablet screen on the desktop path even with a coarse pointer', () => {
    stubScreen(768, 1024)
    stubPointer(true)
    expect(mount(makeBox(900, 900)).result.current.phone).toBe(false)
  })

  it('re-reads the screen on resize and orientationchange', () => {
    const { result } = mount(makeBox(900, 900))
    expect(result.current.phone).toBe(false)

    stubScreen(390, 844)
    stubPointer(true)
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(result.current.phone).toBe(true)

    stubScreen(1024, 768)
    stubPointer(false)
    act(() => { window.dispatchEvent(new Event('orientationchange')) })
    expect(result.current.phone).toBe(false)
  })

  it('answers without a screen object instead of throwing', () => {
    vi.stubGlobal('screen', undefined)
    stubPointer(true)
    expect(mount(makeBox(900, 900)).result.current.phone).toBe(false)
  })

  it('falls back to the screen size alone where matchMedia is missing', () => {
    stubScreen(390, 844)
    vi.stubGlobal('matchMedia', undefined)
    expect(mount(makeBox(900, 900)).result.current.phone).toBe(true)
  })

  it('does not read a zero-sized screen as a phone', () => {
    stubScreen(0, 0)
    stubPointer(true)
    expect(mount(makeBox(900, 900)).result.current.phone).toBe(false)
  })

  it('keeps the published object when the screen fact is unchanged', () => {
    const { result } = mount(makeBox(900, 900))
    const first = result.current
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(result.current).toBe(first)
  })

  it('carries the screen fact through a box measure', () => {
    stubScreen(390, 844)
    stubPointer(true)
    const el = makeBox(900, 900)
    const { result } = mount(el)
    expect(result.current.phone).toBe(true)

    // The box resize must not erase what the screen said.
    stubScreen(1024, 768)
    stubPointer(false)
    act(() => { lastObserver().fire() })
    expect(result.current.phone).toBe(true)
  })
})

describe('usePanelLayout environment gaps', () => {
  it('stays unsqueezed without a ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const { result } = mount(makeBox(400, 900))
    expect(result.current).toEqual({ compact: false, short: false, width: 0, phone: false })
  })

  it('disconnects the observer and drops its window listeners on unmount', () => {
    const removed = vi.spyOn(window, 'removeEventListener')
    const { unmount } = mount(makeBox(400, 900))
    unmount()
    expect(lastObserver().disconnected).toBe(true)
    expect(removed.mock.calls.filter(([type]) => type === 'resize')).toHaveLength(1)
    expect(removed.mock.calls.filter(([type]) => type === 'orientationchange')).toHaveLength(1)
    removed.mockRestore()
  })
})
