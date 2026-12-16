// @vitest-environment jsdom
/**
 * The travelling fill behind a list's active row: where it lands, when it
 * hides, how a zoomed host is divided out of the measurement, and the two
 * observers that keep the box current. Driven through a harness: the unit under
 * test is a hook, and the geometry it reads is stubbed on the elements it reads
 * it from.
 */
import { createElement as h } from 'react'
import type { JSX, RefObject } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useRowSlider } from '../src/client/row-slider.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** Rects are keyed by element: jsdom lays every box out at zero. */
const rects = new WeakMap<Element, { top: number; height: number }>()

function stubGeometry(): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element): DOMRect {
    const box = rects.get(this) ?? { top: 0, height: 0 }
    return new DOMRect(0, box.top, 0, box.height)
  })
}

interface HarnessProps {
  readonly rows: readonly string[]
  readonly collapsed?: boolean
  /** Caller-owned values that move the active row; the harness adds its own. */
  readonly deps?: readonly unknown[]
  readonly bump?: number
  readonly host?: RefObject<HTMLDivElement | null>
  readonly attachRef?: boolean
}

function Harness({ rows, collapsed = false, deps = [], bump = 0, host, attachRef = true }: HarnessProps): JSX.Element {
  const { attach, slider } = useRowSlider({
    activeSelector: '.row--active',
    deps: [bump, ...deps],
    ...(collapsed ? { collapsed: true } : {}),
    ...(host === undefined ? {} : { host }),
  })
  return h('div', { className: 'scroller', ref: attachRef ? attach : undefined }, [
    slider,
    ...rows.map(label => h('div', { key: label, className: label === 'active' ? 'row row--active' : 'row' }, label)),
  ])
}

/** Mounts the harness and lets a test ask for one more measurement pass. */
function mount(props: HarnessProps) {
  let bump = props.bump ?? 0
  const view = render(<Harness {...props} bump={bump} />)
  const scroller = (): HTMLElement => view.container.querySelector('.scroller') as HTMLElement
  const slider = (): HTMLElement => view.container.querySelector('.gp-rowslider') as HTMLElement
  const active = (): Element | null => view.container.querySelector('.row--active')
  /** Park the geometry, then re-measure the way a switch or a fold would. */
  const remeasure = (): void => {
    bump += 1
    view.rerender(<Harness {...props} bump={bump} />)
  }
  /** Size the scroller (300px tall at y=100) and its active row. */
  const size = (activeTop: number, activeHeight: number): void => {
    rects.set(scroller(), { top: 100, height: 300 })
    const row = active()
    if (row !== null) rects.set(row, { top: activeTop, height: activeHeight })
  }
  return { ...view, scroller, slider, active, remeasure, size }
}

it('stays hidden and unpositioned until an active row exists', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'two'] })
  expect(view.slider().className).toContain('gp-rowslider--off')
  expect(view.slider().getAttribute('style')).toBeNull()
  expect(view.slider().getAttribute('aria-hidden')).toBe('true')
})

it('starts following the first row to become active in a list that had none', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'two'] })
  expect(view.slider().className).toContain('gp-rowslider--off')
  view.rerender(<Harness rows={['one', 'active']} bump={9} />)
  view.size(148, 34)
  view.rerender(<Harness rows={['one', 'active']} bump={10} />)
  expect(view.slider().style.transform).toBe('translateY(48px)')
})

it('travels to the active row box and settles on the next frame', () => {
  stubGeometry()
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const view = mount({ rows: ['one', 'active', 'three'] })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().className).not.toContain('gp-rowslider--off')
  expect(view.slider().style.transform).toBe('translateY(48px)')
  expect(view.slider().style.height).toBe('34px')
  // Gliding in from a stale position would read as a glitch, so the first
  // frame carries no transition.
  expect(view.slider().className).not.toContain('gp-rowslider--settled')
  act(() => { for (const cb of frames.splice(0)) cb(0) })
  expect(view.slider().className).toContain('gp-rowslider--settled')
})

it('keeps the same box when nothing moved it', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'] })
  view.size(148, 34)
  view.remeasure()
  const first = view.slider().style.transform
  view.remeasure()
  expect(view.slider().style.transform).toBe(first)
  expect(view.slider().className).not.toContain('gp-rowslider--off')
})

it('adds back what the scroller has scrolled away above the row', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'] })
  view.size(148, 34)
  view.scroller().scrollTop = 60
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(108px)')
})

it('hides the fill but keeps its last box once the active row leaves the DOM', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'] })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.height).toBe('34px')
  view.rerender(<Harness rows={['one', 'two']} bump={9} />)
  const slider = view.slider()
  expect(slider.className).toContain('gp-rowslider--off')
  // The box survives, so unfolding does not glide in from nowhere.
  expect(slider.style.height).toBe('34px')
})

it('leaves a folded list alone until it unfolds', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'] })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(48px)')
  const row = view.active() as Element
  rects.set(row, { top: 200, height: 40 })
  view.rerender(<Harness rows={['one', 'active']} collapsed bump={9} />)
  // A folded list reports zero boxes, so the last position is kept.
  expect(view.slider().style.transform).toBe('translateY(48px)')
  view.rerender(<Harness rows={['one', 'active']} bump={10} />)
  expect(view.slider().style.transform).toBe('translateY(100px)')
})

it('re-measures when the caller dependency moves', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'], deps: [1] })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(48px)')
  const row = view.active() as Element
  rects.set(row, { top: 200, height: 34 })
  view.rerender(<Harness rows={['one', 'active']} deps={[2]} />)
  expect(view.slider().style.transform).toBe('translateY(100px)')
})

it('divides the measurement by the host zoom the engine reports', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'] })
  Object.defineProperty(view.scroller(), 'currentCSSZoom', { value: 2, configurable: true })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(24px)')
  expect(view.slider().style.height).toBe('17px')
})

it('falls back to the ratio of visual to layout height on engines without it', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'] })
  Object.defineProperty(view.scroller(), 'offsetHeight', { value: 150, configurable: true })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(24px)')
  // An engine that reports no layout height at all is read as unzoomed.
  Object.defineProperty(view.scroller(), 'offsetHeight', { value: 0, configurable: true })
  const row = view.active() as Element
  rects.set(row, { top: 200, height: 34 })
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(100px)')
})

it('keeps the caller ref when the list already owns one', () => {
  stubGeometry()
  const shared: RefObject<HTMLDivElement | null> = { current: null }
  const view = mount({ rows: ['one', 'active'], host: shared })
  expect(shared.current).toBe(view.scroller())
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(48px)')
})

it('measures nothing before the scroller is attached to a node', () => {
  stubGeometry()
  const view = mount({ rows: ['one', 'active'], attachRef: false })
  expect(view.slider().style.transform).toBe('')
  expect(view.slider().className).toContain('gp-rowslider--off')
  view.remeasure()
  expect(view.slider().style.transform).toBe('')
})

it('follows the active row onto a new element and stops following the old one', () => {
  stubGeometry()
  const observed: Element[] = []
  const unobserved: Element[] = []
  class RecordingObserver implements ResizeObserver {
    private readonly targets = new Set<Element>()
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(target: Element): void {
      if (this.targets.has(target)) return
      this.targets.add(target)
      observed.push(target)
      const size = [{ inlineSize: 0, blockSize: 0 }]
      const entry = {
        target, contentRect: new DOMRectReadOnly(0, 0, 0, 0),
        borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
      }
      this.cb([entry], this)
    }
    unobserve(target: Element): void { this.targets.delete(target); unobserved.push(target) }
    disconnect(): void { this.targets.clear() }
  }
  vi.stubGlobal('ResizeObserver', RecordingObserver)
  const view = mount({ rows: ['one', 'active'] })
  expect(observed).toContain(view.scroller())
  const first = view.active() as Element
  expect(observed).toContain(first)
  // The row's own box can change while the scroller keeps its size, so the
  // fill follows the row it currently sits behind.
  const next = view.container.querySelectorAll('.row')[0] as Element
  next.className = 'row row--active'
  rects.set(view.scroller(), { top: 100, height: 300 })
  rects.set(next, { top: 200, height: 20 })
  view.remeasure()
  expect(unobserved).toContain(first)
  expect(observed).toContain(next)
  expect(view.slider().style.transform).toBe('translateY(100px)')
})

it('runs without an observer on a host that has none', () => {
  stubGeometry()
  vi.stubGlobal('ResizeObserver', undefined)
  const view = mount({ rows: ['one', 'active'] })
  view.size(148, 34)
  view.remeasure()
  expect(view.slider().style.transform).toBe('translateY(48px)')
})

it('re-attaches when a shared ref hands the hook another node', () => {
  stubGeometry()
  const shared: RefObject<HTMLDivElement | null> = { current: null }
  function Swapping({ swap, bump }: { readonly swap: boolean; readonly bump: number }): JSX.Element {
    const { attach, slider } = useRowSlider({ activeSelector: '.row--active', deps: [bump], host: shared })
    return h('div', null, [
      h('div', { key: 'a', className: 'scroller', ref: swap ? undefined : attach }, [slider, h('div', { key: 'r', className: 'row row--active' }, 'a')]),
      h('div', { key: 'b', className: 'other', ref: swap ? attach : undefined }, [h('div', { key: 'r2', className: 'row row--active' }, 'b')]),
    ])
  }
  const view = render(<Swapping swap={false} bump={0} />)
  const first = view.container.querySelector('.scroller') as HTMLElement
  rects.set(first, { top: 100, height: 300 })
  rects.set(first.querySelector('.row--active') as Element, { top: 148, height: 34 })
  view.rerender(<Swapping swap={false} bump={1} />)
  expect(view.container.querySelector('.gp-rowslider')?.getAttribute('style')).toContain('translateY(48px)')
  view.rerender(<Swapping swap bump={2} />)
  const second = view.container.querySelector('.other') as HTMLElement
  expect(shared.current).toBe(second)
  rects.set(second, { top: 100, height: 300 })
  rects.set(second.querySelector('.row--active') as Element, { top: 260, height: 30 })
  view.rerender(<Swapping swap bump={3} />)
  expect(view.container.querySelector('.gp-rowslider')?.getAttribute('style')).toContain('translateY(160px)')
})
