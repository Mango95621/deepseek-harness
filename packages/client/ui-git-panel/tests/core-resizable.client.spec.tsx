// @vitest-environment jsdom
/**
 * The drag-resizable column and the stacked layout's split.
 *
 * Both persist a user-set size across remounts and both clamp it so no pane
 * can be dragged out of existence; the stacked split is additionally one
 * shared value, so dragging any of the three stacked surfaces moves all of
 * them together — a per-surface value would let the bands drift apart again.
 * Storage is best-effort: a host that refuses to read or write must cost the
 * user nothing but persistence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { useResizableColumn } from '../src/client/resizable.ts'

const KEY = 'gp.test.col'
const SPLIT_KEY = 'gp.stacked.split'

/** A pointer event carrying the coordinates the handlers read. */
function pointer(type: string, at: { x?: number; y?: number } = {}): Event {
  const event = new Event(type, { bubbles: true })
  if (at.x !== undefined) Object.defineProperty(event, 'clientX', { value: at.x })
  if (at.y !== undefined) Object.defineProperty(event, 'clientY', { value: at.y })
  return event
}

beforeEach(() => { localStorage.clear() })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetModules()
  localStorage.clear()
})

describe('useResizableColumn', () => {
  it('starts at the default width and hands back a divider to place', () => {
    const { result } = renderHook(() => useResizableColumn({ storageKey: KEY, initial: 200, min: 100, reserve: 50, edge: 'end', resetTitle: 'Reset width' }))
    expect(result.current.width).toBe(200)
    const { divider } = result.current
    expect(divider.props.className).toBe('gp-resizer')
    expect(divider.props.role).toBe('separator')
    expect(divider.props['aria-orientation']).toBe('vertical')
    expect(divider.props.title, 'the double-click reset has to be discoverable').toBe('Reset width')
    expect(typeof divider.props.onPointerDown).toBe('function')
    expect(typeof divider.props.onDoubleClick).toBe('function')
  })

  it('restores the width it persisted, and ignores a stored value that is not a number', () => {
    localStorage.setItem(KEY, '321')
    const restored = renderHook(() => useResizableColumn({ storageKey: KEY, initial: 200, min: 100, reserve: 50, edge: 'end' }))
    expect(restored.result.current.width).toBe(321)
    expect(restored.result.current.divider.props.title, 'no reset hint was asked for').toBe(undefined)

    localStorage.setItem(KEY, 'not a width')
    const garbage = renderHook(() => useResizableColumn({ storageKey: KEY, initial: 200, min: 100, reserve: 50, edge: 'end' }))
    expect(garbage.result.current.width).toBe(200)
  })

  it('restores the default width on a double click and persists that choice', () => {
    localStorage.setItem(KEY, '321')
    const { result } = renderHook(() => useResizableColumn({ storageKey: KEY, initial: 200, min: 100, reserve: 50, edge: 'end' }))
    act(() => { (result.current.divider.props.onDoubleClick as () => void)() })
    expect(result.current.width).toBe(200)
    expect(localStorage.getItem(KEY)).toBe('200')
  })

  it('keeps working when the host refuses to read or write storage', () => {
    // Private mode and a locked-down webview both throw rather than returning
    // null; the column must still resize, just not remember.
    const hostile = {
      getItem: () => { throw new Error('storage disabled') },
      setItem: () => { throw new Error('storage disabled') },
    }
    vi.stubGlobal('localStorage', hostile)
    const { result } = renderHook(() => useResizableColumn({ storageKey: KEY, initial: 260, min: 100, reserve: 50, edge: 'end' }))
    expect(result.current.width).toBe(260)
    act(() => { (result.current.divider.props.onDoubleClick as () => void)() })
    expect(result.current.width).toBe(260)
  })

  it('does not persist at all on a host with no storage', () => {
    vi.stubGlobal('localStorage', undefined)
    const { result } = renderHook(() => useResizableColumn({ storageKey: KEY, initial: 240, min: 100, reserve: 50, edge: 'end' }))
    expect(result.current.width).toBe(240)
    act(() => { (result.current.divider.props.onDoubleClick as () => void)() })
    expect(result.current.width).toBe(240)
  })
})

/** A column with a resizable divider, for the drag cases. */
function Column({ edge }: { readonly edge: 'start' | 'end' }) {
  const { width, divider } = useResizableColumn({ storageKey: KEY, initial: 200, min: 100, reserve: 50, edge })
  return <div data-testid="row">{divider}<output data-testid="width">{width}</output></div>
}

/** Mount the column and give its container a measurable width. */
function mountColumn(edge: 'start' | 'end', clientWidth = 400) {
  const view = render(<Column edge={edge} />)
  const row = view.container.querySelector('[data-testid="row"]') as HTMLElement
  Object.defineProperty(row, 'clientWidth', { value: clientWidth, configurable: true })
  const width = (): string => view.container.querySelector('[data-testid="width"]')?.textContent ?? ''
  const divider = view.container.querySelector('.gp-resizer') as HTMLElement
  return { view, row, divider, width }
}

describe('dragging a column divider', () => {
  it('grows the column when the divider sits on its right edge', () => {
    const { divider, width } = mountColumn('end')
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 100 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 160 })) })
    expect(width()).toBe('260')
    act(() => { window.dispatchEvent(pointer('pointerup')) })
    expect(localStorage.getItem(KEY), 'the width survives the remount').toBe('260')
  })

  it('shrinks the column when the divider sits on its left edge', () => {
    const { divider, width } = mountColumn('start')
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 100 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 160 })) })
    expect(width()).toBe('140')
    act(() => { window.dispatchEvent(pointer('pointerup')) })
  })

  it('never lets the column be dragged below its minimum', () => {
    const { divider, width } = mountColumn('end')
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 300 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 0 })) })
    expect(width()).toBe('100')
    act(() => { window.dispatchEvent(pointer('pointerup')) })
  })

  it('leaves the sibling columns their reserved space', () => {
    const { divider, width } = mountColumn('end')
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 0 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 1000 })) })
    expect(width(), 'a 400px row with 50px reserved caps the column at 350').toBe('350')
    act(() => { window.dispatchEvent(pointer('pointerup')) })
  })

  it('falls back to the minimum when the container cannot be measured', () => {
    const { divider, width } = mountColumn('end', 0)
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 0 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 1000 })) })
    expect(width(), 'an unmeasured container must not let the column run away').toBe('100')
    act(() => { window.dispatchEvent(pointer('pointerup')) })
  })

  it('stops following the pointer once it is released', () => {
    const { divider, width } = mountColumn('end')
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 100 })) })
    act(() => { window.dispatchEvent(pointer('pointerup')) })
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 300 })) })
    expect(width(), 'a move after the release must not resize anything').toBe('200')
  })

  it('ignores a move that never started with a press on this divider', () => {
    const { width } = mountColumn('end')
    act(() => { window.dispatchEvent(pointer('pointermove', { x: 300 })) })
    expect(width()).toBe('200')
  })

  it('detaches its window listeners when the column unmounts', () => {
    const { view, divider } = mountColumn('end')
    act(() => { divider.dispatchEvent(pointer('pointerdown', { x: 100 })) })
    view.unmount()
    expect(() => { act(() => { window.dispatchEvent(pointer('pointermove', { x: 300 })) }) }).not.toThrow()
    expect(localStorage.getItem(KEY), 'an unmounted column persists nothing further').toBe(null)
  })
})

/** Two stacked surfaces sharing one split. */
function Stacked({ title }: { readonly title?: string }) {
  const { pct, dividerProps } = useStackedSplitHook(title)
  return <div data-testid="stack"><output data-testid="pct">{pct}</output><div className="gp-split" {...dividerProps} /></div>
}

let useStackedSplitHook: typeof import('../src/client/resizable.ts')['useStackedSplit']

/** Load the module fresh: the shared split is module state with a cache. */
async function freshStackedSplit(): Promise<void> {
  vi.resetModules()
  const mod = await import('../src/client/resizable.ts')
  useStackedSplitHook = mod.useStackedSplit
}

function mountStacked(title?: string) {
  const view = render(title === undefined ? <Stacked /> : <Stacked title={title} />)
  const row = view.container.querySelector('[data-testid="stack"]') as HTMLElement
  Object.defineProperty(row, 'clientHeight', { value: 400, configurable: true })
  return {
    view,
    pct: () => view.container.querySelector('[data-testid="pct"]')?.textContent ?? '',
    divider: view.container.querySelector('.gp-split') as HTMLElement,
  }
}

describe('the stacked split', () => {
  it('starts at the default share when nothing was stored', async () => {
    await freshStackedSplit()
    const { pct, divider } = mountStacked('Reset split')
    expect(pct()).toBe('55')
    expect(divider.getAttribute('title')).toBe('Reset split')
  })

  it('restores a stored share, clamped to a usable band', async () => {
    localStorage.setItem(SPLIT_KEY, '80')
    await freshStackedSplit()
    expect(mountStacked().pct(), 'the top band cannot take the whole panel').toBe('75')
  })

  it('clamps a stored share from below too', async () => {
    localStorage.setItem(SPLIT_KEY, '10')
    await freshStackedSplit()
    expect(mountStacked().pct()).toBe('30')
  })

  it('ignores a stored value that is not a number', async () => {
    localStorage.setItem(SPLIT_KEY, 'half')
    await freshStackedSplit()
    expect(mountStacked().pct()).toBe('55')
  })

  it('falls back to the default when storage refuses the read', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('storage disabled') }, setItem: () => {} })
    await freshStackedSplit()
    expect(mountStacked().pct()).toBe('55')
  })

  it('moves every mounted stacked surface together', async () => {
    // Three stacked surfaces are mounted at once; a per-surface value would
    // let the bands drift apart as each one is dragged.
    await freshStackedSplit()
    localStorage.clear()
    const first = mountStacked()
    const second = mountStacked()
    expect(second.pct()).toBe('55')
    act(() => { first.divider.dispatchEvent(pointer('pointerdown', { y: 100 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { y: 160 })) })
    expect(first.pct()).toBe('70')
    expect(second.pct(), 'the other surface follows the same share').toBe('70')
    act(() => { window.dispatchEvent(pointer('pointerup')) })
    expect(localStorage.getItem(SPLIT_KEY)).toBe('70')
  })

  it('ignores a drag on a divider in a container with no measurable height', async () => {
    await freshStackedSplit()
    const { pct, divider } = mountStacked()
    const row = divider.parentElement as HTMLElement
    Object.defineProperty(row, 'clientHeight', { value: 0, configurable: true })
    act(() => { divider.dispatchEvent(pointer('pointerdown', { y: 100 })) })
    act(() => { window.dispatchEvent(pointer('pointermove', { y: 300 })) })
    expect(pct(), 'an unmeasured container has no ratio to compute').toBe('55')
  })

  it('restores the default share on a double click', async () => {
    await freshStackedSplit()
    localStorage.setItem(SPLIT_KEY, '70')
    const { pct, divider } = mountStacked()
    act(() => { divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(pct()).toBe('55')
    expect(localStorage.getItem(SPLIT_KEY)).toBe('55')
  })

  it('omits the reset hint when the caller supplies none', async () => {
    await freshStackedSplit()
    const { divider } = mountStacked()
    expect(divider.getAttribute('title')).toBe(null)
  })
})
