/**
 * useViewportTracker: the contract its callers' effect dependency arrays rest
 * on. `elRef` is handed to `CodePreview`'s Ctrl+F interceptor as an effect
 * dependency — that is only free because the ref object is referentially
 * stable across renders, so the effect never re-subscribes. Returning a fresh
 * object per render would turn that dependency into a resubscribe-on-every-
 * render loop, which no existing test would catch.
 */
import { expect, it } from 'vitest'

import { mount } from './hook-harness.ts'
import { useViewportTracker } from '../src/client/hookkit.ts'

/**
 * The element members the tracker reads and subscribes through. These cases run
 * without a DOM, so they drive it with a duck-typed scroll host.
 */
interface ScrollHost {
  scrollTop: number
  clientHeight: number
  addEventListener (type: string, listener: () => void, options?: AddEventListenerOptions): void
  removeEventListener (type: string, listener: () => void): void
}

/** The tracker is DOM glue; a scroll host stands in for the container element. */
const asElement = (host: ScrollHost): HTMLElement => host as HTMLElement

it('elRef keeps one identity across re-renders, so it is safe as an effect dependency', () => {
  const hook = () => useViewportTracker()
  const d = mount(hook)
  const first = d.value.elRef
  d.rerender()
  d.rerender()
  expect(d.value.elRef, 'elRef must not be a fresh object per render').toBe(first)
  d.unmount()
})

it('setEl stays referentially stable too (it drives listener re-attachment)', () => {
  const hook = () => useViewportTracker()
  const d = mount(hook)
  const first = d.value.setEl
  d.rerender()
  expect(d.value.setEl).toBe(first)
  d.unmount()
})

it('the viewport rect starts zeroed until an element is attached', () => {
  const hook = () => useViewportTracker()
  const d = mount(hook)
  expect(d.value.viewport).toEqual({ top: 0, height: 0 })
  d.unmount()
})

it('attaching an element adopts its current scroll position and height', () => {
  const el = asElement({ scrollTop: 120, clientHeight: 300, addEventListener () {}, removeEventListener () {} })
  const hook = () => useViewportTracker()
  const d = mount(hook)
  d.value.setEl(el)
  d.rerender()
  expect(d.value.viewport).toEqual({ top: 120, height: 300 })
  expect(d.value.elRef.current).toBe(el)
  d.unmount()
})

const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve))

it('an identical scroll position does not schedule a re-render', async () => {
  let rendered = 0
  const counting = () => { rendered++; return useViewportTracker() }
  const c = mount(counting, { autoRender: true })
  const captured: { scroll: (() => void) | null } = { scroll: null }
  const el = asElement({
    scrollTop: 40,
    clientHeight: 200,
    addEventListener (type: string, listener: () => void) { if (type === 'scroll') captured.scroll = listener },
    removeEventListener () {},
  })
  c.value.setEl(el)
  await flushMicrotasks()
  expect(c.value.viewport.top, 'attach adopts the current scroll position').toBe(40)
  expect(captured.scroll, 'the tracker registers a scroll listener').toBeTruthy()
  const scroll = captured.scroll
  if (scroll === null) throw new Error('the tracker registers no scroll listener')
  const before = rendered
  // Unchanged rect → the setter returns `prev`, so the state slot (and any
  // dependent memo) stays put and no render is scheduled.
  scroll()
  await flushMicrotasks()
  expect(rendered, 'no extra render when the rect is unchanged').toBe(before)
  el.scrollTop = 99
  scroll()
  await flushMicrotasks()
  expect(rendered, 'a moved rect schedules exactly one render').toBe(before + 1)
  c.unmount()
})
