// @vitest-environment jsdom
/**
 * useElementWidth: the client width of the element a layout has to size its
 * columns from.
 *
 * The hook is the measurement adapter only — the column policy lives in
 * `commit-columns.ts` — so these cases pin the adapter's own promises: 0 means
 * "not measured yet" and never "measured as nothing", a new element replaces
 * the previous one (its observer included) rather than accumulating observers,
 * re-attaching the same element is free, a detached element drops back to
 * unmeasured, and a host without ResizeObserver still reports the width it can
 * read once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useElementWidth } from '../src/client/use-element-width.ts'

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
  /** Deliver one measure, as the platform does after a layout change. */
  fire (): void { this.callback([], this) }
}

/** A box whose `clientWidth` the test drives. */
function box (clientWidth: number): HTMLElement {
  const el = document.createElement('div')
  Object.defineProperty(el, 'clientWidth', { value: clientWidth, configurable: true })
  return el
}

const lastObserver = (): FakeResizeObserver => {
  const observer = FakeResizeObserver.live.at(-1)
  if (observer === undefined) throw new Error('no ResizeObserver was constructed')
  return observer
}

beforeEach(() => { FakeResizeObserver.live = [] })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useElementWidth measurement', () => {
  it('reports an unmeasured width until an element is attached', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const { result } = renderHook(() => useElementWidth())
    expect(result.current.width).toBe(0)
  })

  it('adopts the attached element\'s current width and observes it', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const el = box(403)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(el) })
    expect(result.current.width).toBe(403)
    expect(lastObserver().observed).toEqual([el])
  })

  it('publishes the width a later measure reports', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const el = box(403)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(el) })
    Object.defineProperty(el, 'clientWidth', { value: 900, configurable: true })
    act(() => { lastObserver().fire() })
    expect(result.current.width).toBe(900)
  })

  it('keeps the published width when a measure reports the same width', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(box(640)) })
    act(() => { lastObserver().fire() })
    expect(result.current.width).toBe(640)
  })

  it('treats a re-attach of the same element as no change', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const el = box(500)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(el) })
    act(() => { result.current.setEl(el) })
    expect(FakeResizeObserver.live, 'the same element keeps its single observer').toHaveLength(1)
  })

  it('moves to a new element and disconnects the previous observer', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const first = box(500)
    const second = box(240)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(first) })
    const previous = lastObserver()
    act(() => { result.current.setEl(second) })
    expect(previous.disconnected).toBe(1)
    expect(result.current.width).toBe(240)
    expect(lastObserver().observed).toEqual([second])
  })

  it('detaching drops back to unmeasured and releases the observer', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(box(500)) })
    const observer = lastObserver()
    act(() => { result.current.setEl(null) })
    expect(result.current.width).toBe(0)
    expect(observer.disconnected).toBe(1)
  })

  it('re-reports a width after the layout left the box and came back', () => {
    // The panel drops the box on a compact pane swap and re-attaches it when
    // the pane returns; the width must come back with it.
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const el = box(500)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(el) })
    act(() => { result.current.setEl(null) })
    act(() => { result.current.setEl(el) })
    expect(result.current.width).toBe(500)
  })

  it('reports the readable width on a host without ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const { result } = renderHook(() => useElementWidth())
    act(() => { result.current.setEl(box(712)) })
    expect(result.current.width).toBe(712)
    expect(FakeResizeObserver.live, 'no observer can be constructed without one').toHaveLength(0)
  })

  it('keeps setEl referentially stable, so it is usable as an effect dependency', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const { result, rerender } = renderHook(() => useElementWidth())
    const first = result.current.setEl
    rerender()
    expect(result.current.setEl).toBe(first)
  })
})
